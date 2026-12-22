import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import recallModule from '../defaults/plugins/orbit-apollo-live/recall-provider.js';
import factoryModule from '../defaults/plugins/orbit-apollo-live/provider-factory.js';

const { RecallProvider } = recallModule;
const { createProvider } = factoryModule;
const origin = 'https://us-east-1.recall.ai';
const meet = 'https://meet.google.com/abc-defg-hij';
const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7B%7D';
const botId = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const recordingId = 'eaa85f64-5717-4562-b3fc-2c963f66afa6';
const secret = `whsec_${Buffer.from('test-verification-secret').toString('base64')}`;
const fixedNow = 1_700_000_000_000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function provider(fetchImpl, extras = {}) {
  return new RecallProvider({ baseUrl: origin, apiKey: 'dummy-key',
    realtimeEndpointUrl: 'https://hooks.example.test/recall', verificationSecret: secret,
    now: () => fixedNow, fetchImpl, ...extras });
}
function signed(event, id = 'msg_1', timestamp = '1700000000') {
  const raw = JSON.stringify(event);
  const key = Buffer.from(secret.slice(6), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  return [raw, { 'webhook-id': id, 'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature}` }];
}
function event(name, data = {}) { return { event: name, data: { bot: { id: botId }, ...data } }; }

test('factory pins provider choice and Recall refuses join without verified ingress', async () => {
  assert.equal(createProvider({ provider: 'recall', baseUrl: origin, apiKey: 'key' }) instanceof RecallProvider, true);
  assert.throws(() => createProvider({ provider: 'unknown', baseUrl: origin, apiKey: 'key' }), /Unsupported/);
  let calls = 0;
  const p = new RecallProvider({ baseUrl: origin, apiKey: 'key', fetchImpl: async () => { calls++; return json({ id: botId }, 201); } });
  await assert.rejects(p.join(meet), /signed realtime webhook/);
  assert.equal(calls, 0);
  assert.throws(() => new RecallProvider({ baseUrl: 'https://evil.example', apiKey: 'key' }), /region URL/);
});

test('Meet and Teams join configure finalized realtime events, not live transcript polling', async () => {
  for (const meetingUrl of [meet, teams]) {
    const calls = [];
    const p = provider(async (url, options) => { calls.push({ url, options }); return json({ id: botId }, 201); });
    await p.join(meetingUrl);
    assert.equal(p.status.state, 'requested');
    assert.equal(p.status.admission, 'unknown');
    assert.equal(p.status.botId, botId);
    assert.equal(calls[0].url, `${origin}/api/v1/bot/`);
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers.Authorization, 'dummy-key');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.meeting_url, meetingUrl);
    assert.equal(body.bot_name, 'Apollo (Sivants)');
    assert.deepEqual(body.recording_config.transcript.provider.recallai_streaming,
      { mode: 'prioritize_low_latency', language_code: 'en' });
    assert.deepEqual(body.recording_config.realtime_endpoints[0].events,
      ['transcript.data', 'participant_events.join', 'participant_events.leave']);
    assert.equal(body.recording_config.video_mixed_mp4, null);
    assert.deepEqual(await p.poll(), []);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.method, 'GET');
    assert.equal(calls[1].url, origin + '/api/v1/bot/' + botId + '/');
  }
});

test('signed event produces stable recording-scoped speaker ID and final timestamps', async () => {
  const p = provider(async () => json({ id: botId }, 201));
  await p.join(meet);
  const payload = event('transcript.data', { recording: { id: recordingId }, data: {
    participant: { id: 7, name: 'Jane', is_host: true }, words: [
      { text: 'Hello', start_timestamp: { relative: 1.2 }, end_timestamp: { relative: 1.5 } },
      { text: 'Apollo', start_timestamp: { relative: 1.5 }, end_timestamp: { relative: 2.1 } },
    ] } });
  const [raw, headers] = signed(payload);
  assert.equal(p.ingestWebhook(Buffer.from(raw, 'utf8'), headers), true);
  assert.equal(p.ingestWebhook(raw, headers), false);
  assert.deepEqual(await p.poll(), [{ id: `${recordingId}:msg_1`, text: 'Hello Apollo', isFinal: true,
    speakerId: `recall:${recordingId}:7`, speakerLabel: 'Jane', speakerIdentity: 'provider_participant_id',
    isHost: true, audioSource: 'unknown', startMs: 1200, endMs: 2100 }]);
  assert.deepEqual(await p.poll(), []);
  assert.equal(p.status.participants[0].isHost, true);
  const [badRaw, badHeaders] = signed(payload, 'msg_2');
  badHeaders['webhook-signature'] = 'v1,invalid';
  assert.throws(() => p.ingestWebhook(badRaw, badHeaders), /rejected/);
  assert.throws(() => p.ingestWebhook(raw, { ...headers, 'webhook-timestamp': '1600000000' }), /rejected/);
  assert.throws(() => p.ingestWebhook(...signed(event('transcript.data', { bot: { id: recordingId } }), 'msg_3')), /rejected/);
});

test('participant events and bot lifecycle are accepted only after verification', async () => {
  const p = provider(async () => json({ id: botId }, 201));
  await p.join(meet);
  const joined = event('participant_events.join', { recording: { id: recordingId },
    data: { participant: { id: 2, name: 'Guest', is_host: false } } });
  p.ingestWebhook(...signed(joined, 'msg_join'));
  assert.equal(p.status.participants[0].presence, 'joined');
  p.ingestWebhook(...signed(event('bot.in_call_recording'), 'msg_admit'));
  assert.equal(p.status.admission, 'admitted');
  p.ingestWebhook(...signed(event('bot.done'), 'msg_done'));
  assert.equal(await p.checkStopped(), true);
  assert.equal(p.status.termination, 'unexpected');
});

test('legacy dashboard status webhook needs its separate Svix signing secret', async () => {
  const legacy = `whsec_${Buffer.from('legacy-dashboard-secret').toString('base64')}`;
  const p = provider(async () => json({ id: botId }, 201), { legacyDashboardSecret: legacy });
  await p.join(meet);
  const raw = JSON.stringify(event('bot.done'));
  const signature = createHmac('sha256', Buffer.from(legacy.slice(6), 'base64'))
    .update(`legacy-1.1700000000.${raw}`).digest('base64');
  assert.equal(p.ingestWebhook(raw, { 'svix-id': 'legacy-1', 'svix-timestamp': '1700000000',
    'svix-signature': `v1,${signature}` }), true);
  assert.equal(await p.checkStopped(), true);
  const withoutLegacy = provider(async () => json({ id: botId }, 201));
  await withoutLegacy.join(meet);
  assert.throws(() => withoutLegacy.ingestWebhook(raw, { 'svix-id': 'legacy-1',
    'svix-timestamp': '1700000000', 'svix-signature': `v1,${signature}` }), /rejected/);
});

test('stop needs exact bot terminal evidence; chat acceptance and media deletion stay scoped', async () => {
  const calls = [];
  let terminal = false;
  const p = provider(async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'POST' && url.endsWith('/bot/')) return json({ id: botId }, 201);
    if (options.method === 'GET') return json({ id: botId,
      status_changes: [{ code: terminal ? 'done' : 'call_ended' }] });
    return json({ id: botId });
  });
  await p.join(meet);
  p.ingestWebhook(...signed(event('bot.in_call_recording'), 'msg_admit'));
  assert.deepEqual(await p.sendChat('Hello meeting'), { accepted: true, delivered: false });
  assert.equal(calls[1].url, `${origin}/api/v1/bot/${botId}/send_chat_message/`);
  assert.deepEqual(JSON.parse(calls[1].options.body), { to: 'everyone', message: 'Hello meeting', pin: false });
  await p.leave();
  assert.equal(calls[3].url, `${origin}/api/v1/bot/${botId}/leave_call/`);
  assert.equal(await p.checkStopped(), false);
  await assert.rejects(p.deleteData(), /confirmed bot shutdown/);
  terminal = true;
  assert.equal(await p.checkStopped(), true);
  assert.equal(p.status.termination, 'deliberate');
  assert.deepEqual(await p.deleteData(), { deleted: true, scope: 'recording-media', otherDataRetained: true });
  assert.equal(calls.at(-1).url, `${origin}/api/v1/bot/${botId}/delete_media/`);
});

test('Output Media voice requires host callbacks and acknowledges actual playback', async () => {
  const calls = [];
  const enqueued = [];
  const p = provider(async (url, options) => { calls.push({ url, options }); return json({ id: botId }, 201); }, {
    mediaPageUrl: 'https://hooks.example.test/media/secret-token/player',
    synthesizeSpeech: async text => { assert.equal(text, 'Hello'); return Buffer.from('fake-mp3'); },
    enqueueAudio: async (bytes, metadata) => { enqueued.push({ bytes, metadata }); return { confirmed: true, clipId: 'clip-1' }; },
  });
  await p.join(meet);
  const config = JSON.parse(calls[0].options.body);
  assert.deepEqual(config.output_media, { camera: { kind: 'webpage',
    config: { url: 'https://hooks.example.test/media/secret-token/player' } } });
  p.ingestWebhook(...signed(event('bot.in_call_recording'), 'msg_admit'));
  assert.deepEqual(await p.speak('Hello'), { accepted: true, played: true, confirmed: true, clipId: 'clip-1' });
  assert.equal(enqueued[0].metadata.botId, botId);
  assert.equal(p.capabilities.speak, true);
  const noVoice = provider(async () => json({ id: botId }, 201));
  await noVoice.join(meet);
  await assert.rejects(noVoice.speak('Hello'), /unavailable/);
});
test('Stop confirms an already-ended Recall bot even when its terminal webhook was missed',async()=>{
 const calls=[];const p=provider(async(url,options)=>{
  calls.push(options.method);
  return options.method==='POST'?json({id:botId},201):json({id:botId,status_changes:[{code:'done'}]});
 });
 await p.join(meet);await p.leave();
 assert.equal(p.status.state,'done');assert.deepEqual(calls,['POST','GET']);
 assert.equal(await p.checkStopped(),true);
});


test('poll detects terminal lifecycle without webhooks and bounds status reads', async () => {
  let now = fixedNow;
  let reads = 0;
  let code = 'in_call_recording';
  const p = provider(async (_url, options) => {
    if (options.method === 'POST') return json({ id: botId }, 201);
    reads++;
    return json({ id: botId, status_changes: [{ code }] });
  }, { now: () => now });
  await p.join(meet);
  await p.poll();
  assert.equal(reads, 1);
  assert.equal(p.status.termination, null);
  code = 'done';
  await p.poll();
  assert.equal(reads, 1);
  now += 30_000;
  p.queue.push({ id: 'final-segment', text: 'Final words' });
  assert.deepEqual(await p.poll(), [{ id: 'final-segment', text: 'Final words' }]);
  assert.equal(p.status.state, 'done');
  assert.equal(p.status.termination, 'unexpected');
  await p.poll();
  assert.equal(reads, 2);
});

test('status reconciliation retains queued transcript on unavailable or mismatched bot', async () => {
  for (const response of [() => { throw new Error('offline'); },
    () => json({ id: recordingId, status_changes: [{ code: 'done' }] })]) {
    const p = provider(async (_url, options) => options.method === 'POST'
      ? json({ id: botId }, 201) : response());
    await p.join(meet);
    p.queue.push({ id: 'retained' });
    assert.deepEqual(await p.poll(), [{ id: 'retained' }]);
    assert.equal(p.status.termination, null);
  }
});
