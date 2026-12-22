import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHarnessFallbackContinuationScanner, continueCodexCapacityPause } from '../src/provider-usage-block.js';
import { extractCodexFinalMessageFromJsonlAsync, findCodexSessionMessageByAnchorAsync } from '../src/codex-clean-report-recovery.js';

const banner = 'Selected model is at capacity. Please try a different model.';
const at = '2026-10-19T01:05:29.195Z';
const anchor = 'ORBIT_CODEX_RUN_ANCHOR:danceos:1507:capacity-fixture';
const event = (type, payload, timestamp = at) => JSON.stringify({ type, payload, timestamp });
const failed = event('event_msg', { type: 'task_complete', turn_id: 'turn-1', error: { message: banner, codex_error_info: 'server_overloaded' } });
const started = event('event_msg', { type: 'task_started', turn_id: 'turn-2' }, '2026-10-19T04:18:09.934Z');
const raw = lines => lines.join('\n') + '\n';

test('capacity hint requires both the full banner and the idle composer, including split ANSI chunks', () => {
  const scan = createHarnessFallbackContinuationScanner();
  assert.equal(scan('Ask Codex to do anything'), null);
  assert.equal(scan('\x1b[31mSelected model is at capa'), null);
  assert.equal(scan('city. Please try a different model.\x1b[0m\n'), null);
  assert.equal(scan('Ask Codex to do any'), null);
  assert.equal(scan('thing').fallback.reason, 'model-capacity');
  assert.equal(scan('Ask Codex to do anything'), null);
});

test('a later capacity failure takes precedence over a historical usage-fallback notice', () => {
  const scan = createHarnessFallbackContinuationScanner();
  const result = scan(`Automatically switched to Reserve high due to usage limits.\n${banner}\nAsk Codex to do anything`);
  assert.equal(result.fallback.reason, 'model-capacity');
});

test('only a latest structured runtime capacity failure qualifies; quotations, quotas and resumed turns do not', async () => {
  const parse = lines => extractCodexFinalMessageFromJsonlAsync(raw(lines), { includeTaskFailure: true });
  assert.equal((await parse([failed])).taskFailure.code, 'server_overloaded');
  assert.equal((await parse([failed, started])).taskFailure, null);
  assert.equal((await parse([failed, event('event_msg', { type: 'task_complete' })])).taskFailure, null);
  assert.equal((await parse([event('response_item', { type: 'message', role: 'assistant', content: [{ text: failed }] })])).taskFailure, null);
  assert.equal((await parse([event('event_msg', { type: 'task_complete', error: { codex_error_info: 'usage_limit_reached', message: banner } })])).taskFailure, null);
  assert.equal((await parse([failed.replace(at, 'invalid-date')])).taskFailure, null);
});

test('capacity proof requires a unique current run anchor and carries a file version fence', async t => {
  const dir = await mkdtemp(resolve('.orbit/tmp/7017/capacity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'rollout-one.jsonl');
  await writeFile(path, raw([event('session_meta', { id: 'codex-session' }), event('response_item', { type: 'message', role: 'user', content: [{ text: anchor }] }), failed]));
  const options = { sessionDirs: [dir], expectedQueueRowId: 1507, expectedSlug: 'danceos', includeTaskFailure: true };
  const proof = await findCodexSessionMessageByAnchorAsync(anchor, options);
  assert.equal(proof.ok, true);
  assert.equal(proof.taskFailure.timestamp, at);
  assert.equal(proof.sessionId, 'codex-session');
  assert.equal(proof.fileVersion.size, (await stat(path)).size);
  assert.equal((await findCodexSessionMessageByAnchorAsync(anchor, { ...options, expectedQueueRowId: 1511 })).ok, false);
  assert.equal((await findCodexSessionMessageByAnchorAsync(anchor, { ...options, includeTaskFailure: false })).ok, false, 'a capacity error never becomes a completion report');
  await writeFile(join(dir, 'rollout-two.jsonl'), await readFile(path));
  assert.equal((await findCodexSessionMessageByAnchorAsync(anchor, options)).ok, false, 'ambiguous anchors refuse continuation');
});

function fixture() {
  const row = { id: 1507, status: 'running', metadata: {} };
  const entry = { sessionId: 'danceos--q1507', launchAttemptId: 'attempt-a' };
  const observation = { ok: true, sessionId: 'codex-session', taskFailure: { code: 'server_overloaded', timestamp: at, turnId: 'turn-1' } };
  const writes = [], questions = [], saved = [];
  let live = true;
  const options = { row, entry, observation, isLive: () => live,
    save: async record => { row.metadata.codexCapacityRecovery = { ...record }; saved.push(record); },
    park: question => { questions.push(question); row.status = 'awaiting_input'; return true; },
    submit: async message => writes.push(message),
  };
  return { row, entry, observation, writes, questions, saved, options, end: () => { live = false; } };
}

test('first capacity pause continues the same session once, persists before input, and deduplicates redraw/reconnect', async () => {
  const f = fixture();
  f.options.submit = async text => { assert.equal(f.saved.at(-1).autoContinueCount, 1); assert.equal(f.saved.at(-1).state, 'sending'); f.writes.push(text); };
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'continued');
  assert.equal(f.writes.length, 1);
  assert.equal(f.row.status, 'running');
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'duplicate');
  assert.equal((await continueCodexCapacityPause({ ...f.options, entry: { ...f.entry } })).state, 'duplicate');
  assert.equal(f.writes.length, 1);
  assert.equal(f.questions.length, 0);
});

test('second distinct capacity failure parks in existing Needs Attention; manual resume never resets the budget', async () => {
  const f = fixture();
  await continueCodexCapacityPause(f.options);
  f.observation.taskFailure = { ...f.observation.taskFailure, timestamp: '2026-10-19T01:06:00Z', turnId: 'turn-2' };
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'attention');
  assert.equal(f.writes.length, 1);
  assert.match(f.questions[0], /one automatic continuation has been used/);
  assert.equal(f.row.status, 'awaiting_input');
  f.row.status = 'running';
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'duplicate');
  f.observation.taskFailure = { ...f.observation.taskFailure, timestamp: '2026-10-19T01:07:00Z', turnId: 'turn-3' };
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'attention');
  assert.equal(f.writes.length, 1);
  assert.notEqual(f.questions[0], f.questions[1], 'existing same-question suppression must not hide a new failure');
});

test('delivery failure alerts and never replenishes the single automatic send', async () => {
  const f = fixture();
  f.options.submit = async () => { throw new Error('echo missing'); };
  assert.equal((await continueCodexCapacityPause(f.options)).state, 'attention');
  assert.equal(f.saved.at(-1).autoContinueCount, 1);
  assert.match(f.saved.at(-1).reason, /delivery-failed/);
  assert.equal(f.questions.length, 1);
});

test('proof changes, owner changes, unrelated questions, and failed budget persistence prevent input', async () => {
  for (const alter of [
    f => { f.observation.ok = false; },
    f => { f.row.status = 'awaiting_input'; },
    f => { f.end(); },
    f => { f.options.isCurrent = async () => false; },
    f => { f.options.save = async () => f.end(); },
  ]) {
    const f = fixture(); alter(f);
    await continueCodexCapacityPause(f.options);
    assert.equal(f.writes.length, 0); assert.equal(f.questions.length, 0);
  }
  const drift = fixture();
  let currentChecks = 0;
  drift.options.isCurrent = async () => ++currentChecks === 1;
  assert.equal((await continueCodexCapacityPause(drift.options)).state, 'stale');
  assert.equal(drift.writes.length, 0);
  assert.equal(drift.questions.length, 0);
  const f = fixture(); f.options.save = async () => { throw new Error('write refused'); };
  await assert.rejects(continueCodexCapacityPause(f.options), /write refused/);
  assert.equal(f.writes.length, 0);
});
