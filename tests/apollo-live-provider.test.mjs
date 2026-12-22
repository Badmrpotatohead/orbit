import assert from 'node:assert/strict';
import test from 'node:test';
import providerModule from '../defaults/plugins/orbit-apollo-live/vexa-provider.js';

const { VexaProvider } = providerModule;
const baseUrl = 'http://127.0.0.1:18056';
const meetUrl = 'https://meet.google.com/abc-defg-hij';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('joins Meet without recording, normalizes drafts and finals, then stops', async () => {
  const calls = [];
  const responses = [json({ id: 19, status: 'requested' }, 201),
    json({ status: 'active', segments: [
      { segment_id: 's1', speaker: 'Alice Example', text: 'Hello', start: 1.25, end: 2,
        completed: false },
      { segment_id: 's2', speaker: '', text: 'Unknown', start_time: 3, end_time: 4,
        completed: true },
    ] }), json({ status: 'stopping', meeting_id: 19 })];
  const provider = new VexaProvider({ baseUrl, apiKey: 'test-key', fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return responses.shift();
  } });
  const joined = await provider.join(meetUrl);
  assert.equal(joined.state, 'requested');
  assert.equal(joined.admission, 'unknown');
  assert.equal(joined.confirmedHandle, true);
  assert.equal(joined.meetingRowId, '19');
  assert.equal(calls[0].url, `${baseUrl}/bots`);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers['X-API-Key'], 'test-key');
  assert.deepEqual(JSON.parse(calls[0].options.body), { platform: 'google_meet',
    native_meeting_id: 'abc-defg-hij', bot_name: 'Apollo (Sivants)', recording_enabled: false });
  const segments = await provider.poll();
  assert.deepEqual(segments, [
    { id: 's1', text: 'Hello', isFinal: false, speakerId: 'unverified:alice example',
      speakerLabel: 'Alice Example', audioSource: 'unknown', startMs: 1250, endMs: 2000 },
    { id: 's2', text: 'Unknown', isFinal: true, speakerId: null, speakerLabel: null,
      audioSource: 'unknown', startMs: 3000, endMs: 4000 },
  ]);
  assert.equal(provider.status.admission, 'admitted');
  assert.equal(calls[1].url, `${baseUrl}/transcripts/google_meet/abc-defg-hij`);
  await provider.leave();
  assert.equal(calls[2].url, `${baseUrl}/bots/google_meet/abc-defg-hij`);
  assert.equal(calls[2].options.method, 'DELETE');
  assert.equal(provider.status.state, 'stopping');
  assert.equal(provider.capabilities.speak, false);
  assert.equal(provider.capabilities.postChat, false);
  assert.equal(provider.capabilities.participantEvents, false);
});

test('rejects non-Meet URLs and unsafe gateway URLs before network access', async () => {
  for (const bad of ['http://example.com', 'http://127.0.0.1:18056/path',
    'https://user:pass@example.com', 'https://example.com?api_key=secret']) {
    assert.throws(() => new VexaProvider({ baseUrl: bad, apiKey: 'key' }));
  }
  let called = false;
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async () => {
    called = true; return json({});
  } });
  for (const bad of ['http://meet.google.com/abc-defg-hij',
    'https://meet.google.com.evil/abc-defg-hij',
    'https://meet.google.com/abc-defg-hij/extra',
    'https://meet.google.com/abc-defg-hij?authuser=1',
    'https://meet.google.com/abc-defg-hij#fragment']) {
    await assert.rejects(provider.join(bad), /Invalid Google Meet URL/);
  }
  assert.equal(called, false);
});

test('normalizes a Meet code accepted by the panel URL validator', async () => {
  let body;
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    body = JSON.parse(options.body);
    return json({ id: 7 }, 201);
  } });
  await provider.join('https://MEET.GOOGLE.COM/ABC-DEFG-HIJ');
  assert.equal(body.native_meeting_id, 'abc-defg-hij');
});

test('uncertain join keeps address for deliberate stop and never retries automatically', async () => {
  const calls = [];
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url) => {
    calls.push(url);
    if (calls.length === 1) throw new Error('socket reset with secret payload');
    return json({ status: 'stopping' });
  } });
  await assert.rejects(provider.join(meetUrl), /outcome may be unknown/);
  assert.equal(provider.status.nativeMeetingId, 'abc-defg-hij');
  assert.equal(provider.status.confirmedHandle, false);
  await assert.rejects(provider.join(meetUrl), /already attempted/);
  await provider.leave();
  assert.deepEqual(calls, [`${baseUrl}/bots`, `${baseUrl}/bots/google_meet/abc-defg-hij`]);
});

test('definitive join rejection never creates a stoppable handle', async () => {
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async () =>
    json({ detail: 'sensitive response' }, 409) });
  await assert.rejects(provider.join(meetUrl), /rejected \(HTTP 409\)/);
  assert.equal(provider.status.state, 'join_rejected');
  assert.equal(provider.status.confirmedHandle, false);
  assert.equal((await provider.leave()).state, 'not_started');
  assert.equal(await provider.checkStopped(), true);
});

test('server error after join attempt remains uncertain and stoppable', async () => {
  const calls = [];
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    calls.push(options.method);
    return options.method === 'POST' ? json({ detail: 'opaque' }, 503) : json({ status: 'stopping' });
  } });
  await assert.rejects(provider.join(meetUrl), /outcome may be unknown/);
  assert.equal(provider.status.state, 'join_outcome_unknown');
  assert.equal(provider.status.confirmedHandle, false);
  await provider.leave();
  assert.deepEqual(calls, ['POST', 'DELETE']);
});

test('restart restoration permits stop without joining or polling', async () => {
  const calls = [];
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    calls.push({ url, method: options.method });
    return json({ status: 'stopping' });
  } });
  assert.equal(provider.restore(meetUrl).state, 'recovery-required');
  assert.equal(provider.status.admission, 'unknown');
  assert.equal(provider.status.confirmedHandle, false);
  await assert.rejects(provider.join(meetUrl), /already attempted/);
  await assert.rejects(provider.poll(), /No confirmed Vexa session handle/);
  assert.deepEqual(calls, []);
  await provider.leave();
  assert.deepEqual(calls, [{ url: `${baseUrl}/bots/google_meet/abc-defg-hij`, method: 'DELETE' }]);
});

test('failed leave retains handle for retry and poll marks unexpected termination', async () => {
  let leaveCalls = 0;
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'POST') return json({ id: 2 }, 201);
    if (options.method === 'DELETE') {
      leaveCalls += 1;
      return leaveCalls === 1 ? json({ detail: 'do not surface' }, 503) : json({ status: 'stopping' });
    }
    return json({ status: 'completed', segments: [] });
  } });
  await provider.join(meetUrl);
  await assert.rejects(provider.leave(), /handle retained/);
  assert.equal(provider.status.confirmedHandle, true);
  assert.equal(provider.status.state, 'requested');
  await provider.poll();
  assert.equal(provider.status.termination, 'unexpected');
  await provider.leave();
  assert.equal(leaveCalls, 2);
});

test('poll rejects malformed or oversized transcript responses', async () => {
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) =>
    options.method === 'POST' ? json({ id: 2 }, 201) : json({ segments: 'wrong' }) });
  await provider.join(meetUrl);
  await assert.rejects(provider.poll(), /Invalid Vexa transcript shape/);

  const large = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) =>
    options.method === 'POST' ? json({ id: 2 }, 201) : json({ segments: Array(2001).fill({}) }) });
  await large.join(meetUrl);
  await assert.rejects(large.poll(), /Invalid Vexa transcript shape/);
});

test('stop is proven only after bot absence and terminal meeting status', async () => {
  let running = true;
  let status = 'requested';
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'POST') return json({ id: 2 }, 201);
    if (options.method === 'DELETE') return json({ status: 'stopping' });
    if (url.endsWith('/bots/status')) return json({ running_bots: running ? [
      { platform: 'google_meet', native_meeting_id: 'abc-defg-hij' }] : [], running: [], count: 0 });
    return json({ id: 2, status, segments: [] });
  } });
  await provider.join(meetUrl);
  await provider.leave();
  assert.equal(provider.status.state, 'stopping');
  assert.equal(await provider.checkStopped(), false);
  running = false;
  assert.equal(await provider.checkStopped(), false); // queued meeting can lack a container
  status = 'completed';
  assert.equal(await provider.checkStopped(), true);
  assert.equal(provider.status.state, 'stopped');
  assert.equal(provider.status.termination, 'deliberate');
});

test('old terminal meeting with reused Meet code cannot prove new bot stopped', async () => {
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'POST') return json({ id: 81 }, 201);
    if (options.method === 'DELETE') return json({ status: 'stopping' });
    if (url.endsWith('/bots/status')) return json({ running_bots: [] });
    return json({ id: 80, status: 'completed', segments: [] });
  } });
  await provider.join(meetUrl);
  await provider.leave();
  assert.equal(await provider.checkStopped(), false);
  assert.equal(provider.status.termination, 'unknown');
});

test('restored bot without meeting row identity cannot claim confirmed stop', async () => {
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'DELETE') return json({ status: 'stopping' });
    if (url.endsWith('/bots/status')) return json({ running_bots: [] });
    return json({ id: 80, status: 'completed', segments: [] });
  } });
  provider.restore(meetUrl);
  await provider.leave();
  assert.equal(await provider.checkStopped(), false);
});

test('restored bot with persisted meeting row identity can prove stop', async () => {
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'DELETE') return json({ status: 'stopping' });
    if (url.endsWith('/bots/status')) return json({ running_bots: [] });
    return json({ id: 80, status: 'completed', segments: [] });
  } });
  provider.restore(meetUrl, { meetingRowId: '80' });
  assert.equal(provider.status.meetingRowId, '80');
  await provider.leave();
  assert.equal(await provider.checkStopped(), true);
});

test('malformed status or terminal evidence keeps stop outcome unknown', async () => {
  let botsStatus = { running_bots: 'invalid' };
  const provider = new VexaProvider({ baseUrl, apiKey: 'key', fetchImpl: async (url, options) => {
    if (options.method === 'POST') return json({ id: 2 }, 201);
    if (options.method === 'DELETE') return json({ status: 'stopping' });
    if (url.endsWith('/bots/status')) return json(botsStatus);
    return json({ status: 'requested', segments: [] });
  } });
  await provider.join(meetUrl);
  await provider.leave();
  assert.equal(await provider.checkStopped(), false);
  assert.equal(provider.status.termination, 'unknown');
  botsStatus = { running_bots: [{ platform: 'google_meet' }] };
  assert.equal(await provider.checkStopped(), false);
  assert.equal(provider.status.state, 'stopping');
});
