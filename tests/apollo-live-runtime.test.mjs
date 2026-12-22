import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { activate, ApolloLiveRuntime, pluginTools } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { VexaProvider } = require('../defaults/plugins/orbit-apollo-live/vexa-provider.js');
const meetingUrl = 'https://meet.google.com/abc-defg-hij';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness(t, overrides = {}) {
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'private-key-value']]);
  const api = { getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value), log() {} };
  const timers = new Set();
  const providers = [];
  const joinStarted = deferred();
  const instances = [];
  const pending = mkdtemp(path.join(tmpdir(), 'apollo-live-test-'));
  t.after(async () => { for (const instance of instances) { await instance.pending; await instance.endSummaryPending; await instance.write; } await rm(await pending, { recursive: true, force: true }); });
  const providerFactory = config => {
    const provider = {
      config, status: {}, joins: [], leaves: 0, polls: 0, restores: [], outbound: 0,
      join(url) { this.joins.push(url); joinStarted.resolve(); return overrides.join ? overrides.join(url) : Promise.resolve(); },
      leave() { this.leaves++; return overrides.leave ? overrides.leave() : Promise.resolve({ state: 'stopping' }); },
      checkStopped() { return overrides.checkStopped ? overrides.checkStopped() : Promise.resolve(true); },
      poll() { this.polls++; return overrides.poll ? overrides.poll() : Promise.resolve([]); },
      restore(url) { this.restores.push(url); },
      send() { this.outbound++; throw new Error('outbound action attempted'); },
    };
    providers.push(provider);
    return provider;
  };
  const schedule = fn => { const timer = { fn, unref() {} }; timers.add(timer); return timer; };
  const unschedule = timer => timers.delete(timer);
  async function runtime(now = 1000) {
    const dataDir = await pending;
    const instance = new ApolloLiveRuntime(api, { dataDir, providerFactory,
      clock: () => now, schedule, unschedule,
      ...(overrides.decisionEngineFactory ? { decisionEngineFactory: overrides.decisionEngineFactory } : {}) });
    instances.push(instance);
    await instance.ready;
    return instance;
  }
  return { api, secrets, timers, providers, runtime, dir: pending, joinStarted };
}

const joinArgs = { meetingUrl, hostSpeakerId: 'Host', consentConfirmed: true };

test('#8391 legacy transcript dates and elapsed times are not invented', () => {
  const { readableTranscript } = require('../defaults/plugins/orbit-apollo-live/readable-transcript.js');
  const legacy = { id: 'legacy', savedAtMs: 1000, transcript: [{ speaker: 'Speaker', text: 'Original words' }], historyTruncated: true };
  const exported = readableTranscript(legacy);
  assert.match(exported.text, /Saved:/); assert.doesNotMatch(exported.text, /Started:|\[0:00\]/);
  assert.match(exported.text, /Partial transcript/);
  assert.match(exported.filename, /Z-legacy-transcript.txt$/);
  assert.notEqual(exported.filename, readableTranscript({ ...legacy, id: 'other' }).filename);
});

test('#8391 preview is bounded but readable exports and archives keep every segment', async t => {
  const h = harness(t), runtime = await h.runtime();
  await runtime.join(joinArgs); await runtime.pending;
  runtime.record.segments = Array.from({ length: 350 }, (_, i) => ({
    id: 'segment-' + i, text: 'Spoken line ' + i, startMs: i * 1000, endMs: i * 1000 + 900,
    speakerLabel: 'Participant', speakerId: 'private-provider-id', isFinal: true
  }));
  const status = await runtime.status();
  assert.equal(status.session.segments.length, 200); assert.equal(status.session.totalSegments, 350);
  const exported = await runtime.exportTranscript();
  assert.equal(exported.session.segments.length, 350);
  assert.match(exported.text, /\[0:00\] Participant\nSpoken line 0/);
  assert.match(exported.text, /Spoken line 349/);
  assert.doesNotMatch(exported.text, /private-provider-id|speakerIdentity|"isFinal"/);
  assert.match(exported.filename, /-transcript\.txt$/);
  await runtime.leave(); await runtime.pending; await runtime.endSummaryPending;
  const rows = await runtime.savedMeeting();
  assert.equal(rows[0].startedAtMs, runtime.record.startedAtMs);
  assert.equal(rows[0].segmentCount, 350);
  const saved = await runtime.savedMeeting({ id: rows[0].id });
  assert.equal(saved.transcript[0].startMs, 0);
  assert.match(saved.text, /Spoken line 0/); assert.match(saved.text, /Spoken line 349/);
  await runtime.join(joinArgs); await runtime.pending;
  assert.notEqual((await runtime.exportTranscript()).filename, exported.filename);
});

test('#8384 repeated link-only joins preserve history without requiring a name or trusting a guessed host', async t => {
  const h = harness(t);
  const runtime = await h.runtime();
  await assert.rejects(runtime.join({ meetingUrl }), /permission/);
  for (let i = 0; i < 8; i++) {
    await runtime.join({ meetingUrl, consentConfirmed: true });
    await runtime.pending;
    assert.match(runtime.record.hostSpeakerId, /^unverified:unassigned-/);
    assert.equal(runtime.record.hostVerified, false);
    runtime.record.segments.push({ id: 'retained-' + i, text: 'Keep this meeting', isFinal: true });
    await runtime.leave(); await runtime.pending; await runtime.endSummaryPending;
  }
  assert.equal((await runtime.savedMeeting()).length, 8);
  assert.equal(runtime.preferences().meetingDisplayName, '');
});

test('#8384 missing submitted name reuses the saved name without conferring host authority', async t => {
  const h = harness(t), runtime = await h.runtime();
  await runtime.join({ ...joinArgs, hostSpeakerId: 'Saved Name' }); await runtime.pending;
  await runtime.leave(); await runtime.pending; await runtime.endSummaryPending;
  const restored = await h.runtime();
  assert.equal(restored.preferences().meetingDisplayName, 'Saved Name');
  await restored.join({ meetingUrl, consentConfirmed: true }); await restored.pending;
  assert.equal(restored.record.hostSpeakerId, 'unverified:saved name');
  assert.equal(restored.record.hostVerified, false);
  assert.equal(restored.preferences().meetingDisplayName, 'Saved Name');
});

test('local initial connection selects US West without copying credentials or joining', async t => {
  const h = harness(t);
  const initial = { provider: 'recall', recallBaseUrl: 'https://us-west-2.recall.ai', publicBaseUrl: 'https://apollo.example' };
  await writeFile(path.join(await h.dir, 'initial-connection.json'), JSON.stringify(initial));
  h.secrets.set('RECALL_API_KEY', 'fixture-recall-key');
  h.secrets.set('RECALL_WEBHOOK_SECRET', 'fixture-signing-secret');
  const runtime = await h.runtime();
  const status = await runtime.status();
  assert.equal(status.error, null);
  assert.equal(status.configured.provider, 'recall');
  assert.equal(status.configured.recallBaseUrl, initial.recallBaseUrl);
  assert.equal(status.configured.phase, 'shadow');
  assert.equal(status.configured.voiceEnabled, false);
  assert.equal(status.configured.hasRecallApiKey, true);
  assert.equal(status.configured.hasRecallWebhookSecret, true);
  assert.equal(runtime.providerConfig().realtimeEndpointUrl, 'https://apollo.example/api/plugins/orbit-apollo-live/webhooks/recall');
  assert.equal(h.providers.length, 0);
  assert.equal(h.secrets.has('PREFERENCES'), false);
  assert.equal(JSON.stringify(status).includes('fixture-'), false);
  await runtime.configure({ voiceEnabled: false });
  assert.equal(JSON.parse(h.secrets.get('PREFERENCES')).recallBaseUrl, initial.recallBaseUrl);
});

test('saved preferences take priority over an invalid initial connection file', async t => {
  const h = harness(t);
  h.secrets.set('PREFERENCES', JSON.stringify({ provider: 'vexa' }));
  await writeFile(path.join(await h.dir, 'initial-connection.json'), '{bad json');
  const runtime = await h.runtime();
  const status = await runtime.status();
  assert.equal(status.error, null);
  assert.equal(status.configured.provider, 'vexa');
  assert.equal(h.providers.length, 0);
});

test('invalid installation settings block joins and can be corrected in the panel', async t => {
  for (const initial of [
    { provider: 'recall', phase: 'actions' },
    { provider: 'recall', voiceEnabled: true },
    { provider: 'recall', recallApiKey: 'fixture-must-not-be-read' },
    { provider: 'recall', recallBaseUrl: 'https://untrusted.example' },
    { provider: 'recall', publicBaseUrl: 'http://apollo.example' },
    [],
  ]) {
    const h = harness(t);
    await writeFile(path.join(await h.dir, 'initial-connection.json'), JSON.stringify(initial));
    const runtime = await h.runtime();
    assert.match((await runtime.status()).error, /Initial connection/);
    await assert.rejects(runtime.join(joinArgs), /Initial connection/);
    assert.equal(h.providers.length, 0);
    assert.equal(h.secrets.has('PREFERENCES'), false);
    const saved = await runtime.configure({ provider: 'recall', recallBaseUrl: 'https://us-west-2.recall.ai' });
    assert.equal(saved.error, null);
    assert.equal(saved.configured.provider, 'recall');
    assert.equal(saved.configured.phase, 'shadow');
  }
});

test('construction is idle, consent is mandatory, and concurrent joins share one bot', async t => {
  const gate = deferred();
  const h = harness(t, { join: () => gate.promise });
  const runtime = await h.runtime();
  assert.equal(h.providers.length, 0);
  assert.equal((await runtime.status()).session, null);
  await assert.rejects(runtime.join({ ...joinArgs, consentConfirmed: false }), /permission/i);
  assert.equal(h.providers.length, 0);
  const first = runtime.join(joinArgs);
  const second = assert.rejects(runtime.join(joinArgs), /previous session/i);
  const result = await first;
  await second;
  await h.joinStarted.promise;
  assert.equal(h.providers.length, 1);
  assert.deepEqual(h.providers[0].joins, [meetingUrl]);
  assert.equal(result.session.status, 'joining');
  gate.resolve();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'waiting_for_transcript');
});

test('poll upserts revised segments and never invokes outbound actions', async t => {
  const batches = [
    [{ id: 'a', text: 'Hey Apo', isFinal: false, speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 100 }],
    [{ id: 'a', text: 'Hey Apollo, deploy the app', isFinal: true, speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 200 }],
    [{ id: 'a', text: 'Hey Apollo, publish the report', isFinal: true, speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 250 }],
  ];
  const h = harness(t, { poll: () => Promise.resolve(batches.shift() || []) });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  await runtime.poll();
  assert.equal((await runtime.status()).session.decisions.length, 0);
  await runtime.poll();
  await runtime.poll();
  const session = (await runtime.status()).session;
  assert.equal(session.segments.length, 1);
  assert.equal(session.segments[0].text, 'Hey Apollo, publish the report');
  assert.equal(session.decisions.length, 1);
  assert.equal(session.decisions[0].intent, 'outward');
  assert.equal(session.decisions[0].needsApproval, true);
  assert.equal(session.decisions[0].executable, false);
  assert.equal(h.providers[0].outbound, 0);
});

test('stop during join or poll suppresses late transcript data', async t => {
  const joinGate = deferred();
  const h = harness(t, { join: () => joinGate.promise });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await h.joinStarted.promise;
  const leaving = await runtime.leave();
  assert.equal(leaving.session.status, 'stopping');
  joinGate.resolve();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'stopped');
  assert.equal(h.providers[0].polls, 0);

  const pollGate = deferred();
  const h2 = harness(t, { poll: () => pollGate.promise });
  const runtime2 = await h2.runtime();
  await runtime2.join(joinArgs);
  await runtime2.pending;
  const polling = runtime2.poll();
  await runtime2.leave();
  pollGate.resolve([{ id: 'late', text: 'Hey Apollo, send this', isFinal: true,
    speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 100 }]);
  await polling;
  await runtime2.pending;
  const stopped = (await runtime2.status()).session;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.segments.length, 0);
  assert.equal(stopped.decisions.length, 0);
});

test('stop before the initial durable save prevents any bot creation', async t => {
  const h = harness(t);
  const runtime = await h.runtime();
  const saving = deferred();
  const originalPersist = runtime.persist.bind(runtime);
  let first = true;
  runtime.persist = async () => {
    if (first) { first = false; await saving.promise; }
    return originalPersist();
  };
  await runtime.join(joinArgs);
  const leaving = runtime.leave();
  saving.resolve();
  await leaving;
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'stopped');
  assert.equal(h.providers[0].joins.length, 0);
  assert.equal(h.providers[0].leaves, 0);
});

test('late transcript from a deleted meeting never enters the next meeting', async t => {
  const oldPoll = deferred();
  let count = 0;
  const h = harness(t, { poll: () => ++count === 1 ? oldPoll.promise : Promise.resolve([]) });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  const polling = runtime.poll();
  await runtime.leave();
  await runtime.pending;
  await runtime.clear();
  await runtime.join({ ...joinArgs, meetingUrl: 'https://meet.google.com/xyz-abcd-efg' });
  await runtime.pending;
  oldPoll.resolve([{ id: 'old', text: 'private old meeting', isFinal: true,
    speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 100 }]);
  await polling;
  await runtime.poll();
  const result = await runtime.status();
  assert.equal(result.session.meetingUrl, 'https://meet.google.com/xyz-abcd-efg');
  assert.deepEqual(result.session.segments, []);
  assert.equal(h.providers[1].polls, 1);
});

test('failed stop remains retryable', async t => {
  let attempts = 0;
  const h = harness(t, { leave: () => ++attempts === 1
    ? Promise.reject(new Error('temporary failure')) : Promise.resolve() });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  await runtime.leave();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'leave_failed');
  await runtime.leave();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'stopped');
  assert.equal(attempts, 2);
});

test('unconfirmed stop blocks deletion and can be confirmed by retry', async t => {
  let checks = 0;
  const h = harness(t, { checkStopped: () => Promise.resolve(++checks > 1) });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  await runtime.leave();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'stop_unconfirmed');
  await assert.rejects(runtime.clear(), /stop the bot/i);
  await assert.rejects(runtime.join(joinArgs), /previous session/i);
  await runtime.leave();
  await runtime.pending;
  assert.equal((await runtime.status()).session.status, 'stopped');
  assert.equal(checks, 2);
});

test('restart requires recovery and only restores a stop handle', async t => {
  const h = harness(t);
  const first = await h.runtime();
  await first.join(joinArgs);
  await first.pending;
  const restarted = await h.runtime();
  assert.equal((await restarted.status()).session.status, 'recovery_required');
  await assert.rejects(restarted.join(joinArgs), /previous session/i);
  await restarted.leave();
  await restarted.pending;
  assert.equal(h.providers.at(-1).restores[0], meetingUrl);
  assert.equal(h.providers.at(-1).joins.length, 0);
  assert.equal((await restarted.status()).session.status, 'stopped');
});

test('manual removal recovery requires an explicit host assertion and preserves its provenance', async t => {
  const h = harness(t, { checkStopped: () => Promise.resolve(false) });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  await assert.rejects(runtime.confirmRemoved({ confirmed: true }), /personally removing/i);
  await runtime.leave();
  await runtime.pending;
  await assert.rejects(runtime.confirmRemoved({}), /personally removing/i);
  const result = await runtime.confirmRemoved({ confirmed: true });
  assert.equal(result.session.status, 'stopped');
  assert.equal(result.session.stopVerifiedBy, 'host');
  await runtime.clear();
  assert.equal((await runtime.status()).session, null);
});

test('expired active data is purged and a late provider response cannot repopulate it', async t => {
  const pollGate = deferred();
  const h = harness(t, { poll: () => pollGate.promise });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  const polling = runtime.poll();
  runtime.record.expiresAt = 1;
  pollGate.resolve([{ id: 'expired', text: 'private expired content', isFinal: true,
    speakerId: 'unverified:host', audioSource: 'unknown', startMs: 0, endMs: 100 }]);
  await polling;
  await runtime.pending;
  const result = await runtime.exportTranscript();
  assert.equal(JSON.stringify(result).includes('private expired content'), false);
  assert.equal(h.providers[0].leaves, 1);
});

test('a terminal transcript alone never enables deletion while the bot may still be present', async t => {
  const h = harness(t, { checkStopped: () => Promise.resolve(false) });
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  h.providers[0].status.termination = 'unexpected';
  await runtime.poll();
  assert.equal((await runtime.status()).session.status, 'stop_unconfirmed');
  await assert.rejects(runtime.clear(), /stop the bot/i);
});

test('retention and delete remove files; queued writes cannot resurrect them', async t => {
  const h = harness(t);
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  await runtime.leave();
  await runtime.pending;
  const dir = await h.dir;
  const file = path.join(dir, 'session.json');
  const queuedWrite = runtime.persist();
  const cleared = runtime.clear();
  await Promise.all([queuedWrite, cleared]);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  assert.equal((await runtime.status()).session, null);

  const expired = { version: 1, session: { id: 'old', status: 'stopped', expiresAt: 1,
    segments: [{ id: 'private', text: 'remove me' }], decisions: [] } };
  await writeFile(file, JSON.stringify(expired));
  const restarted = await h.runtime(1000);
  assert.equal((await restarted.status()).session, null);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

test('credentials never enter persisted transcript or status/export responses', async t => {
  const h = harness(t);
  const runtime = await h.runtime();
  await runtime.join(joinArgs);
  await runtime.pending;
  const file = path.join(await h.dir, 'session.json');
  for (const value of [await readFile(file, 'utf8'), JSON.stringify(await runtime.status()),
    JSON.stringify(await runtime.exportTranscript())]) {
    assert.equal(value.includes('private-key-value'), false);
  }
});

test('malformed persistence fails closed until local data is cleared', async t => {
  const h = harness(t);
  const file = path.join(await h.dir, 'session.json');
  await writeFile(file, '{malformed');
  const runtime = await h.runtime();
  assert.match((await runtime.status()).error, /could not be read/i);
  await assert.rejects(runtime.join(joinArgs), /could not be read/i);
  await runtime.clear();
  assert.equal((await runtime.status()).error, null);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

test('manifest exposes panel-only controls with narrow declared host capabilities', async () => {
  const manifest = JSON.parse(await readFile(new URL('../defaults/plugins/orbit-apollo-live/manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.permissions, ['connected-tools', 'meeting-assistant']);
  assert.deepEqual(manifest.approvalOperations, ['apollo_live_action']);
  assert.deepEqual(manifest.webhooks, ['recall']);
  assert.equal(manifest.media, true);
  assert.deepEqual(manifest.mcp.tools, []);
  assert.deepEqual(new Set(manifest.panelTools), new Set(Object.keys(pluginTools)));
  for (const [name, tool] of Object.entries(pluginTools)) {
    assert.equal(tool.panelOnly, true, name);
    assert.equal(tool.name, name);
    assert.equal(typeof tool.handler, 'function');
  }
});

test('activation leaves meeting joining under an explicit panel request', async () => {
  let joins = 0;
  const original = VexaProvider.prototype.join;
  VexaProvider.prototype.join = async function () { joins++; };
  try {
    const logs = [];
    activate({ getSecret: () => '', setSecret() {}, log: message => logs.push(message) });
    await Promise.resolve();
    assert.equal(joins, 0);
    assert.match(logs[0], /shadow mode/i);
  } finally {
    VexaProvider.prototype.join = original;
  }
});

const commandSegment = (text = 'Hey Apollo, email Jane the agenda', extra = {}) => ({
  id: 'command', text, isFinal: true, speakerId: 'unverified:host', speakerLabel: 'Host',
  audioSource: 'unknown', startMs: 0, endMs: 100, ...extra,
});
const modelResult = (extra = {}) => ({ model: 'gpt-6-luna',
  usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
  decision: { intent: 'outward', summary: 'Email the agenda', target: 'Jane', body: 'The agenda',
    clarification: null, addressedConfidence: 0.99, intentConfidence: 0.98, referentConfidence: 0.97, ...extra },
});
async function modelIdle(runtime) {
  for (let n = 0; n < 30; n++) {
    await runtime.modelSession?.pending;
    if (!runtime.modelSession?.current && !runtime.modelSession?.queue.length) {
      await runtime.modelSession?.pending;
      await runtime.write;
      return;
    }
  }
  assert.fail('model queue did not settle');
}

test('model key is vault-only, blank preserves it, explicit clear removes it, and consent is per meeting', async t => {
  let constructed = 0;
  const h = harness(t, { decisionEngineFactory: () => { constructed++; return { decide: async () => modelResult() }; } });
  const runtime = await h.runtime();
  await assert.rejects(runtime.join({ ...joinArgs, modelConsentConfirmed: true }), /OpenAI API key/);
  await runtime.configure({ baseUrl: 'https://vexa.example', openAiApiKey: 'fixture-model-secret' });
  await runtime.configure({ baseUrl: 'https://vexa.example', openAiApiKey: '' });
  assert.equal(h.secrets.get('OPENAI_API_KEY'), 'fixture-model-secret');
  await runtime.join(joinArgs);
  await runtime.pending;
  assert.equal(constructed, 0);
  assert.equal(runtime.record.modelEnabled, false);
  for (const text of [JSON.stringify(await runtime.status()), JSON.stringify(await runtime.exportTranscript()),
    await readFile(path.join(await h.dir, 'session.json'), 'utf8')]) {
    assert.equal(text.includes('fixture-model-secret'), false);
  }
  await runtime.leave(); await runtime.pending;
  await runtime.configure({ baseUrl: 'https://vexa.example', clearOpenAiKey: true });
  assert.equal((await runtime.status()).configured.hasOpenAiKey, false);
});

test('opted-in commands produce editable content-bound rehearsal drafts and a local recap', async t => {
  const calls = [];
  const h = harness(t, { poll: async () => [commandSegment()], decisionEngineFactory: () => ({
    decide: async input => { calls.push(input); return modelResult(); },
  }) });
  h.secrets.set('OPENAI_API_KEY', 'model-secret');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await modelIdle(runtime);
  await runtime.poll(); await modelIdle(runtime);
  assert.equal(calls.length, 1);
  assert.equal(runtime.record.modelState.totalTokens, 70);
  const draft = runtime.record.drafts[0];
  const request = { sessionId: runtime.record.id, draftId: draft.id,
    expectedRevision: draft.revision, expectedDigest: draft.digest, verdict: 'approve' };
  await runtime.updateDraft(request, true);
  assert.equal(runtime.record.drafts[0].status, 'approved_for_rehearsal');
  assert.equal(runtime.record.drafts[0].executable, false);
  await runtime.updateDraft({ ...request, target: 'Jane', body: 'Revised agenda' });
  assert.equal(runtime.record.drafts[0].status, 'pending');
  await assert.rejects(runtime.updateDraft(request, true), /Stale/);
  const recap = await runtime.recap();
  assert.equal(recap.draftCount, 1);
  assert.match(recap.markdown, /completed no actions/);
  assert.equal(h.providers[0].outbound, 0);
  await runtime.leave(); await runtime.pending;
  assert.equal(runtime.record.drafts[0].status, 'cancelled');
  await assert.rejects(runtime.updateDraft(request, true), /no longer open/);
});

test('guests, media, quoted wake phrases, and interim segments never request model decisions', async t => {
  let calls = 0;
  const h = harness(t, { poll: async () => [
    commandSegment(undefined, { id: 'guest', speakerId: 'unverified:guest' }),
    commandSegment(undefined, { id: 'video', audioSource: 'video' }),
    commandSegment('"Hey Apollo, send this"', { id: 'quote' }),
    commandSegment(undefined, { id: 'interim', isFinal: false }),
  ], decisionEngineFactory: () => ({ decide: async () => { calls++; return modelResult(); } }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await modelIdle(runtime);
  assert.equal(calls, 0);
  assert.equal(runtime.record.drafts.length, 0);
});

test('corrections abort stale model work and only the latest final text can create a draft', async t => {
  const old = deferred(); const calls = [];
  const batches = [[commandSegment()], [commandSegment('Hey Apollo, email Jane the new agenda')]];
  const h = harness(t, { poll: async () => batches.shift() || [], decisionEngineFactory: () => ({
    decide: async (input, options) => { calls.push({ input, options }); return calls.length === 1 ? old.promise : modelResult(); },
  }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await runtime.poll();
  assert.equal(calls[0].options.signal.aborted, true);
  old.resolve(modelResult());
  await modelIdle(runtime);
  assert.equal(runtime.record.drafts.length, 1);
  assert.match(runtime.record.drafts[0].sourceText, /new agenda/);
});

test('multiple revisions inside one provider batch cannot send a guest correction or duplicate a command', async t => {
  let calls = 0;
  const batches = [
    [commandSegment(), commandSegment('Hey Apollo, email a guest request', { speakerId: 'unverified:guest' })],
    [commandSegment('Hey Apollo, email a first request'), commandSegment('Hey Apollo, email the final request')],
  ];
  const h = harness(t, { poll: async () => batches.shift() || [], decisionEngineFactory: () => ({
    decide: async () => { calls++; return modelResult(); },
  }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await modelIdle(runtime);
  assert.equal(calls, 0);
  await runtime.poll(); await modelIdle(runtime);
  assert.equal(calls, 1);
  assert.equal(runtime.record.drafts.length, 1);
  assert.match(runtime.record.drafts[0].sourceText, /final request/);
});

test('stop, delete, and a new meeting discard late model responses from the prior meeting', async t => {
  const gate = deferred(); let signal;
  const h = harness(t, { poll: async () => [commandSegment()], decisionEngineFactory: () => ({
    decide: (input, options) => { signal = options.signal; return gate.promise; },
  }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll();
  const modelWork = runtime.modelSession.pending;
  await runtime.leave(); await runtime.pending;
  assert.equal(signal.aborted, true);
  await runtime.clear();
  await runtime.join(joinArgs); await runtime.pending;
  gate.resolve(modelResult()); await modelWork;
  assert.equal(runtime.record.drafts.length, 0);
  assert.equal(runtime.record.modelState.totalTokens, 0);
});

test('model failure does not stop transcript polling or leak a provider error', async t => {
  const h = harness(t, { poll: async () => [commandSegment()], decisionEngineFactory: () => ({
    decide: async () => { throw new Error('key=private-model-secret'); },
  }) });
  h.secrets.set('OPENAI_API_KEY', 'private-model-secret');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await modelIdle(runtime);
  const result = await runtime.status();
  assert.equal(result.session.status, 'transcribing');
  assert.equal(result.session.modelState.failed, 1);
  assert.equal(JSON.stringify(result).includes('private-model-secret'), false);
  assert.equal(result.session.drafts.length, 0);
});

test('rejected drafts survive restart without reopening review or preventing bot removal', async t => {
  const h = harness(t, { poll: async () => [commandSegment()],
    decisionEngineFactory: () => ({ decide: async () => modelResult() }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll(); await modelIdle(runtime);
  const draft = runtime.record.drafts[0];
  await runtime.updateDraft({ sessionId: runtime.record.id, draftId: draft.id,
    expectedRevision: 1, expectedDigest: draft.digest, verdict: 'reject' }, true);
  const restored = await h.runtime();
  assert.equal(restored.storageError, null);
  assert.equal(restored.record.drafts[0].status, 'rejected');
  assert.equal(restored.record.status, 'recovery_required');
  await restored.leave(); await restored.pending;
  assert.equal(restored.record.status, 'stopped');
});

test('retention expires model drafts and cannot be repopulated by an in-flight reply', async t => {
  const gate = deferred();
  const h = harness(t, { poll: async () => [commandSegment()],
    decisionEngineFactory: () => ({ decide: async () => gate.promise }) });
  h.secrets.set('OPENAI_API_KEY', 'key');
  const runtime = await h.runtime();
  await runtime.join({ ...joinArgs, modelConsentConfirmed: true }); await runtime.pending;
  await runtime.poll();
  const work = runtime.modelSession.pending;
  runtime.record.expiresAt = 1;
  await runtime.status(); await runtime.pending;
  gate.resolve(modelResult()); await work;
  assert.equal(JSON.stringify(await runtime.exportTranscript()).includes('agenda'), false);
});
