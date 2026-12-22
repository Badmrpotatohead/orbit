import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRetainedReviewApi, REVIEW_API_RUNNER } from '../src/agent-sessions/review-api-adapter.js';
import { createRetainedReviewCoordinator, deepReviewReadiness } from '../src/retained-review.js';

const prompt = '[Orbit] Prompt #42 — Test\ncomplexity: high\n\n## Task\nDo the work.';
const hash = text => createHash('sha256').update(text).digest('hex');

test('API adapter retains messages across explicit turns, exposes only a result tool, and never retries', async () => {
  const calls = [];
  const api = createRetainedReviewApi({ apiKey: 'test-secret', model: 'claude-test', fetchImpl: async (url, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(body.tools.length, 1);
    assert.equal(body.tools[0].name, 'submit_review_result');
    assert.equal(JSON.stringify(body).includes('test-secret'), false);
    return { ok: true, json: async () => ({ content: [{ type: 'tool_use', id: 'tool-' + calls.length, name: 'submit_review_result', input: { test: true } }] }) };
  } });
  const first = await api.turn(JSON.stringify({ kind: 'review', content: prompt }));
  const second = await api.turn(JSON.stringify({ kind: 'integration', content: prompt }));
  assert.equal(first.conversationId, second.conversationId);
  assert.equal(calls[1].messages[0].content, calls[0].messages[0].content);
  assert.equal(calls[1].messages.length, 4);
  api.close();
  await assert.rejects(api.turn('{}'), /UNAVAILABLE/);
  let failures = 0;
  const failing = createRetainedReviewApi({ apiKey: 'test-secret', model: 'claude-test', fetchImpl: async () => { failures++; throw new Error('test-secret'); } });
  await assert.rejects(failing.turn(JSON.stringify({ kind: 'review' })), error => !error.message.includes('test-secret'));
  assert.equal(failures, 1);
  failing.close();
});

function fixture(t, auto = {}) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, content TEXT, approval_receipt_id TEXT, approval_subject_hash TEXT);
    CREATE TABLE revisions (id INTEGER PRIMARY KEY, content TEXT);`);
  db.prepare("INSERT INTO prompts(id,project,status,content) VALUES(42,'orbit','pending_approval',?)").run(prompt);
  const sent = []; let result; let launches = 0; let ends = 0;
  const coordinator = createRetainedReviewCoordinator({ db,
    settings: () => ({ runnerId: REVIEW_API_RUNNER, model: 'claude-test', authSource: 'byok_api', auto }),
    readiness: () => ({ supported: true }),
    launch: async () => { launches++; return { ok: true, sessionId: 'owned-session' }; },
    bind: (sessionId, reviewId, callbacks) => { assert.equal(sessionId, 'owned-session'); result = callbacks.onResult;
      return { send: text => sent.push(JSON.parse(text)), detach() {} }; },
    end: async id => { assert.equal(id, 'owned-session'); ends++; return { ok: true }; }, isLive: () => true,
    editPrompt: edit => {
      const row = db.prepare('SELECT * FROM prompts WHERE id=?').get(edit.id);
      assert.equal(hash(row.content), edit.expectedContentHash);
      db.prepare('UPDATE prompts SET content=? WHERE id=?').run(edit.content, edit.id);
      const revision = db.prepare('INSERT INTO revisions(content) VALUES(?)').run(edit.content);
      return { ok: true, currentContentHash: hash(edit.content), currentContentRevision: Number(revision.lastInsertRowid) };
    },
  });
  return { db, coordinator, sent, result: event => result(event), launches: () => launches, ends: () => ends };
}

test('retained review to integration uses one session and duplicate action produces one edit', async t => {
  const f = fixture(t);
  await f.coordinator.start(42); await f.coordinator.start(42);
  assert.equal(f.launches(), 1); assert.equal(f.sent.length, 1);
  f.result({ turn_id: f.sent[0].turnId, structured_output: { reviewedContentHash: hash(prompt), verdict: 'NEEDS_CHANGES', findings: [{ id: 'f1', message: 'Missing verification', evidence: 'Task omits a check', correction: 'Add verification' }] } });
  assert.equal(f.coordinator.get(42).state, 'awaiting_user_decision');
  await f.coordinator.action(42, { action: 'integration', actionKey: 'accept-once' });
  await f.coordinator.action(42, { action: 'integration', actionKey: 'accept-once' });
  assert.equal(f.sent.length, 2);
  const event = { turn_id: f.sent[1].turnId, structured_output: { baseContentHash: hash(prompt), integrationNonce: f.sent[1].turnId,
    finalPrompt: prompt + '\nVerify the result.', integratedFindingIds: ['f1'], unresolvedFindingIds: [], summary: 'Added verification.' } };
  f.result(event); f.result(event);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM revisions').get().n, 1);
  assert.equal(f.coordinator.get(42).state, 'awaiting_prompt_approval');
  assert.equal(f.db.prepare('SELECT status FROM prompts').get().status, 'pending_approval');
  assert.equal(f.launches(), 1);
});

test('an unchanged integration cannot claim that selected changes were applied', async t => {
  const f = fixture(t);
  await f.coordinator.start(42);
  f.result({ turn_id: f.sent[0].turnId, structured_output: {
    reviewedContentHash: hash(prompt), verdict: 'NEEDS_CHANGES',
    findings: [{ id: 'f1', message: 'Missing verification', evidence: 'No check', correction: 'Add a check' }],
  } });
  await f.coordinator.action(42, { action: 'integration', actionKey: 'unchanged' });
  f.result({ turn_id: f.sent[1].turnId, structured_output: {
    baseContentHash: hash(prompt), integrationNonce: f.sent[1].turnId,
    finalPrompt: prompt, integratedFindingIds: ['f1'], unresolvedFindingIds: [], summary: 'No actual edit',
  } });
  assert.equal(f.coordinator.get(42).state, 'format_error');
  assert.equal(f.db.prepare('SELECT content FROM prompts WHERE id=42').get().content, prompt);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n, 0);
});

test('close while provider request is in flight blocks late output and keeps prompt unchanged', async t => {
  const f = fixture(t); await f.coordinator.start(42);
  await f.coordinator.action(42, { action: 'cancelled' });
  f.result({ turn_id: f.sent[0].turnId, structured_output: { reviewedContentHash: hash(prompt), verdict: 'READY', findings: [] } });
  assert.equal(f.coordinator.get(42).state, 'closed'); assert.equal(f.ends(), 1);
  assert.equal(f.db.prepare('SELECT content FROM prompts').get().content, prompt);
});

// #7585 — 'reconcile' was a second name for 'integration': the server built the
// same instructions and prompt content for both, so the button was a duplicate.
// The action() allowlist no longer accepts it, and a refusal must change nothing.
test('the duplicate reconcile action is refused and leaves the session untouched', async t => {
  const f = fixture(t);
  await f.coordinator.start(42);
  f.result({ turn_id: f.sent[0].turnId, structured_output: { reviewedContentHash: hash(prompt), verdict: 'NEEDS_CHANGES',
    findings: [{ id: 'f1', message: 'Missing verification', evidence: 'Task omits a check', correction: 'Add verification' }] } });
  assert.equal(f.coordinator.get(42).state, 'awaiting_user_decision');
  assert.throws(() => f.coordinator.action(42, { action: 'reconcile', actionKey: 'reconcile-once' }), /REVIEW_ACTION_INVALID/);
  assert.equal(f.sent.length, 1, 'a refused action sends no turn to the reviewer');
  assert.equal(f.db.prepare('SELECT content FROM prompts').get().content, prompt, 'the prompt text is untouched');
  assert.equal(f.coordinator.get(42).state, 'awaiting_user_decision', 'the session stays where it was');
});

// #7585 — the API adapter's own allowlist drops the same vocabulary, before any
// provider request can be paid for.
test('the retained review API adapter refuses a reconcile turn before calling the provider', async () => {
  let providerCalls = 0;
  const api = createRetainedReviewApi({ apiKey: 'test-secret', model: 'claude-test',
    fetchImpl: async () => { providerCalls++; return { ok: true, json: async () => ({ content: [] }) }; } });
  await assert.rejects(api.turn(JSON.stringify({ kind: 'reconcile', content: prompt })), /REVIEW_API_ACTION_INVALID/);
  assert.equal(providerCalls, 0, 'the refusal happens before the provider request');
  api.close();
});

// #7585 — the coordinator's lifecycle reconcile() sweep is unrelated to the
// removed action. It still closes sessions whose prompt the queue has already
// resolved, so no reviewer session outlives its prompt.
test('the lifecycle reconcile() sweep still closes sessions for approved and cancelled prompts', async t => {
  const { computeApprovalSubjectHash } = await import('../src/dispatch-approval-authority.js');

  const cancelled = fixture(t);
  await cancelled.coordinator.start(42);
  cancelled.db.prepare("UPDATE prompts SET status='cancelled' WHERE id=42").run();
  await cancelled.coordinator.reconcile();
  assert.equal(cancelled.coordinator.get(42).state, 'closed');
  assert.equal(cancelled.coordinator.get(42).disposition, 'cancelled');
  assert.equal(cancelled.ends(), 1, 'the reviewer session is ended, not leaked');

  const approved = fixture(t);
  await approved.coordinator.start(42);
  const row = approved.db.prepare('SELECT * FROM prompts WHERE id=42').get();
  approved.db.prepare('UPDATE prompts SET approval_receipt_id=?, approval_subject_hash=? WHERE id=42')
    .run('receipt-7585', computeApprovalSubjectHash(row));
  await approved.coordinator.reconcile();
  assert.equal(approved.coordinator.get(42).state, 'closed');
  assert.equal(approved.coordinator.get(42).disposition, 'approved');
  assert.equal(approved.ends(), 1);
});

test('readiness rejects subscription fallback, unverified agents and unsupported effort', () => {
  const config = { runnerId: REVIEW_API_RUNNER, authSource: 'byok_api', model: 'claude-test', hasApiKey: true, sessionsAvailable: true };
  assert.equal(deepReviewReadiness(config).supported, true);
  for (const change of [{ authSource: 'subscription' }, { runnerId: 'claude-code' }, { hasApiKey: false }, { effort: 'high' }]) {
    assert.equal(deepReviewReadiness({ ...config, ...change }).supported, false);
  }
});

// #7234 — an unset reviewer must not read as "this agent is unsupported"
// (the pre-existing generic nativeReviewSupport() fallback message); the
// modal has to explain the actual, fixable cause: no reviewer was chosen.
test('readiness gives a setup-specific reason when no reviewer is configured, not a generic unsupported-agent message', () => {
  for (const runnerId of [undefined, '']) {
    const result = deepReviewReadiness({ runnerId, sessionsAvailable: true });
    assert.equal(result.supported, false);
    assert.match(result.reason, /Choose a reviewer in Settings → Reviews/);
    assert.doesNotMatch(result.reason, /has not been verified for this agent/);
  }
});

test('automatic start is claimed once across repeated creation and mutation events', async t => {
  const f = fixture(t, { high: true });
  await f.coordinator.observe({ type: 'queue:changed', id: 42, created: true });
  await f.coordinator.observe({ type: 'queue:changed', id: 42, created: true });
  await f.coordinator.observe({ type: 'queue:changed', id: 42 });
  assert.equal(f.launches(), 1); assert.equal(f.sent.length, 1);
  assert.equal(f.coordinator.automaticStatus(42).state, 'started');
});

test('editing before the automatic review starts cancels that automatic start', async t => {
  const f = fixture(t, { high: true });
  f.db.prepare("UPDATE prompts SET status='pending_review' WHERE id=42").run();
  await f.coordinator.observe({ type: 'queue:changed', id: 42, created: true });
  f.db.prepare("UPDATE prompts SET status='pending_approval', content=? WHERE id=42").run(prompt + '\nEdited');
  await f.coordinator.observe({ type: 'queue:changed', id: 42 });
  assert.equal(f.launches(), 0); assert.equal(f.coordinator.automaticStatus(42).state, 'edited');
});

test('ordinary existing queue entries do not gain automatic reviews after settings change', async t => {
  const f = fixture(t, { high: true, ludicrous: true });
  await f.coordinator.observe({ type: 'queue:changed', id: 42 });
  assert.equal(f.launches(), 0); assert.equal(f.coordinator.automaticStatus(42), null);
});

test('idle sweep exempts only retained reviews whose durable state is waiting', async () => {
  const { computeIdleSessionIds } = await import('../src/agent-sessions/session-runtime.js');
  const records = [
    { sessionId: 'waiting', reviewSessionId: 'r1', lastActivityAt: 1, readReviewState: () => 'awaiting_user_decision' },
    { sessionId: 'active', reviewSessionId: 'r2', lastActivityAt: 1, readReviewState: () => 'reviewing' },
    { sessionId: 'ordinary', lastActivityAt: 1 },
  ];
  assert.deepEqual(computeIdleSessionIds(records, { now: 1000, idleTimeoutMs: 100 }), ['active', 'ordinary']);
});

test('API worker uses real Agent Sessions broker and exact child cleanup without a provider call', async t => {
  process.env.ORBIT_AGENT_SESSIONS = '1';
  const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
  const { startAgentSession, endAgentSession, bindRetainedReview, getLiveSession } = await import('../src/agent-sessions/session-runtime.js');
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/review-runtime-'));
  const db = openAgentSessionsDatabase(':memory:'); ensureAgentSessionsSchema(db);
  const started = startAgentSession(db, { projectId: 'test-review', workspaceRoot: root, orbitDir: root,
    agentId: REVIEW_API_RUNNER, modelId: 'claude-test', channelMode: 'structured', confirmationReceiptId: 'test-explicit-action',
    contentKey: Buffer.alloc(32, 7), reviewApi: { reviewSessionId: 'review-test', apiKey: 'never-sent-to-provider' } });
  assert.equal(started.ok, true, JSON.stringify(started));
  t.after(async () => { await endAgentSession(db, started.sessionId); db.close(); });
  const event = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No response from retained worker')), 5000);
    const binding = bindRetainedReview(started.sessionId, 'review-test', {
      readState: () => 'reviewing', onResult: value => { clearTimeout(timer); resolve(value); },
    });
    // Invalid kind is rejected before fetch. This probes the real fenced pipe,
    // worker decoder and result callback without even attempting a paid request.
    binding.send(JSON.stringify({ kind: 'invalid-local-probe', turnId: 'probe' }));
  });
  assert.equal(event.turn_id, 'probe'); assert.equal(event.is_error, true);
  assert.equal(getLiveSession(started.sessionId).profileKind, 'project_access');
});


test('Claude review disables executable surfaces and excludes alternate billing credentials', async () => {
  const { buildNativeReviewLaunch, nativeReviewResult } = await import('../src/agent-sessions/review-native.js');
  const launch = buildNativeReviewLaunch({ runnerId: 'claude-code', reviewSessionId: 'test', model: 'claude-test',
    authSource: 'subscription', effort: 'high', baseEnv: { USERPROFILE: 'vendor-home', ANTHROPIC_API_KEY: 'secret',
      CLAUDE_CODE_OAUTH_TOKEN: 'alternate-account', ANTHROPIC_BASE_URL: 'https://wrong.invalid', CLAUDE_CONFIG_DIR: 'wrong-home' } });
  assert.deepEqual(launch.env, { USERPROFILE: 'vendor-home' });
  assert.equal(launch.args[launch.args.indexOf('--tools') + 1], '');
  assert.equal(launch.args[launch.args.indexOf('--setting-sources') + 1], '');
  assert.ok(launch.args.includes('--safe-mode'));
  assert.ok(launch.args.includes('--strict-mcp-config'));
  assert.equal(launch.args.includes('--print'), false);
  assert.equal(launch.args.includes('--dangerously-skip-permissions'), false);
  assert.equal(launch.args[launch.args.indexOf('--effort') + 1], 'high');
  const pending = { turnId: 'owned-turn', kind: 'review' };
  assert.equal(nativeReviewResult({ structured_output: { review: {}, integration: {} } }, pending).is_error, true);
  assert.equal(nativeReviewResult({ structured_output: { review: {}, integration: null, extra: true } }, pending).is_error, true);
  assert.equal(nativeReviewResult({}, null), null);
  assert.equal(deepReviewReadiness({ runnerId: 'claude-code', model: 'claude-test', effort: 'high', authSource: 'subscription', sessionsAvailable: true }).supported, true);
});

test('Claude review and integration traverse the existing broker in one owned process', async t => {
  process.env.ORBIT_AGENT_SESSIONS = '1';
  const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
  const { startAgentSession, endAgentSession, bindRetainedReview, getLiveSession } = await import('../src/agent-sessions/session-runtime.js');
  const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/review-native-'));
  const worker = join(root, 'mock-claude.cjs');
  writeFileSync(worker, String.raw`const readline = require('node:readline');
    process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'same-vendor-conversation',apiKeySource:'none'})+'\n');
    readline.createInterface({input:process.stdin}).on('line', line => {
      const request = JSON.parse(JSON.parse(line).message.content[0].text);
      const review = request.kind === 'review';
      const output = review ? {review:{reviewedContentHash:request.reviewedContentHash,verdict:'READY',findings:[]},integration:null}
        : {review:null,integration:{baseContentHash:request.baseContentHash,integrationNonce:request.turnId,finalPrompt:request.content,integratedFindingIds:[],unresolvedFindingIds:[],summary:'No changes'}};
      process.stdout.write(JSON.stringify({type:'result',subtype:'success',session_id:'same-vendor-conversation',structured_output:output})+'\n');
    });`);
  const db = openAgentSessionsDatabase(':memory:'); ensureAgentSessionsSchema(db);
  const started = startAgentSession(db, { projectId: 'test-review', workspaceRoot: root, orbitDir: root,
    command: 'node', args: [worker], agentId: 'claude-code', modelId: 'claude-test', channelMode: 'structured',
    confirmationReceiptId: 'explicit-review', contentKey: Buffer.alloc(32, 8),
    reviewNative: { reviewSessionId: 'native-test', authSource: 'subscription', effort: 'high' } });
  assert.equal(started.ok, true, JSON.stringify(started));
  t.after(async () => { await endAgentSession(db, started.sessionId); db.close(); });
  const originalPid = getLiveSession(started.sessionId).child.pid;
  const events = [];
  let deliver;
  const binding = bindRetainedReview(started.sessionId, 'native-test', {
    readState: () => 'awaiting_user_decision', onResult: event => { events.push(event); deliver?.(event); },
  });
  async function turn(kind, turnId) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Native fixture failed: ' + getLiveSession(started.sessionId).channel.stderrTail)), 5000);
      deliver = event => { clearTimeout(timeout); resolve(event); };
      binding.send(JSON.stringify({ kind, turnId, reviewedContentHash: hash(prompt), baseContentHash: hash(prompt), content: prompt }));
    });
  }
  const review = await turn('review', 'review-one');
  assert.equal(review.turn_id, 'review-one'); assert.equal(review.structured_output.verdict, 'READY');
  const integration = await turn('integration', 'integrate-one');
  assert.equal(integration.turn_id, 'integrate-one');
  assert.equal(integration.structured_output.integrationNonce, 'integrate-one');
  assert.equal(getLiveSession(started.sessionId).child.pid, originalPid);
  assert.equal(events.length, 2);
  // #7585 — the session-runtime allowlist no longer carries 'reconcile', so the
  // refused turn never reaches the owned process.
  assert.throws(() => binding.send(JSON.stringify({ kind: 'reconcile', turnId: 'reconcile-one' })), /REVIEW_ACTION_INVALID/);
  assert.equal(events.length, 2, 'a refused turn is never delivered to the reviewer');
  assert.equal(Object.hasOwn(getLiveSession(started.sessionId), 'authConfigSeeded'), false, '#7936: no Session is seeded from the operator login');
  assert.equal(getLiveSession(started.sessionId).profileKind, 'project_access');
  await endAgentSession(db, started.sessionId);
  assert.throws(() => binding.send('{}'), /ENDED/);
});
