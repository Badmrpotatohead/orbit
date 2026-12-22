import { ALLOW_SIVANTS_ROUTE_GATE } from './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claimStandardReview, settleStandardReview, readStandardReview, runIncludedPromptReview,
  localReviewAuthFailure, reserveStandardReviewRetry, reportLegacyReviewRecovery,
  recoverLegacyReviewReceipt, reconcileStandardReviewOutcome, MISSING_REVIEW_SESSION } from '../src/prompt-review-store.js';
import { performQueuedPromptReview } from '../src/prompt-review-flow.js';

mkdirSync(resolve('.orbit/tmp'), { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/review-7333-'));
process.env.ORBIT_CONFIG_DIR = root;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {} }));
const content = 'Synthetic task without headings';
function fixture(t, file = ':memory:') {
  const db = new Database(file);
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT,
    review_text TEXT, review_verdict TEXT, review_status TEXT, review_ack INTEGER, review_skipped INTEGER);
    INSERT INTO prompts (id, project, content, status) VALUES (1, 'fixture', 'Synthetic task without headings', 'pending_review');`);
  t.after(() => { if (db.open) db.close(); });
  return db;
}
function flow(db, generate, retryInvocationId) {
  const row = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  return performQueuedPromptReview({ promptId: 1, promptContent: row.content, project: 'fixture', retryInvocationId,
    callGeminiReview: (text, cfg, options) => runIncludedPromptReview(db, {
      promptId: 1, content: text, generate, retryInvocationId: options.retryInvocationId }),
    getQueueEntry: () => db.prepare('SELECT * FROM prompts WHERE id = 1').get(),
    queueUpdateStatus: (id, status) => db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, id),
    updatePromptReview: (id, verdict, text) => db.prepare('UPDATE prompts SET review_verdict = ?, review_text = ? WHERE id = ?').run(verdict, text, id),
  });
}
const retry = (db, hasSession = true, text = content) => reserveStandardReviewRetry(db, { promptId: 1, content: text, hasSession });

test('auth failure, persisted serializer/card, sign-in retry, double clicks, successful edit refusal', async t => {
  const db = fixture(t);
  let callbacks = 0;
  let signedIn = false;
  const generate = async () => {
    if (!signedIn) return localReviewAuthFailure();
    callbacks++;
    return { verdict: 'READY', findings: [], fullText: 'Complete' };
  };
  await flow(db, generate);
  assert.equal(callbacks, 0);
  const failed = readStandardReview(db, 1);
  assert.equal(failed.state, 'recoverable');
  const payloadText = db.prepare('SELECT review_text FROM prompts').get().review_text;
  const payload = JSON.parse(payloadText);
  assert.equal(payload.verdict, 'REVIEW_UNAVAILABLE');
  assert.equal(payload.reasonCode, 'SIVANTS_SESSION_REQUIRED');
  assert.equal(payload.recoveryAction, 'sign_in');
  assert.equal(payload.includedReviewSpent, false);
  assert.equal(payload.structuralLint.hasFailureConditionsSection, false);
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const parse = source.slice(source.indexOf('function _rpParseFusedReview('), source.indexOf('\nfunction ', source.indexOf('function _rpParseFusedReview(') + 10));
  const render = source.slice(source.indexOf('function _rpUnavailableReviewTextHtml('), source.indexOf('\n// Complexity recommendations', source.indexOf('function _rpUnavailableReviewTextHtml(')));
  const sandbox = { esc: text => String(text).replaceAll('<', '&lt;'), payloadText };
  vm.createContext(sandbox);
  const html = vm.runInContext(parse + '\n' + render + '\n_rpUnavailableReviewTextHtml(payloadText)', sandbox);
  assert.match(html, /Sign in to resume review/);
  assert.doesNotMatch(html, /"findings"/);
  assert.equal(retry(db, false).queued, false);
  assert.equal(readStandardReview(db, 1).invocation_id, failed.invocation_id);
  signedIn = true;
  const reservation = retry(db);
  assert.equal(reservation.queued, true);
  assert.equal(retry(db).queued, false);
  assert.equal(readStandardReview(db, 1).state, 'queued');
  await Promise.all([flow(db, generate, reservation.invocationId), runIncludedPromptReview(db, {
    promptId: 1, content, generate, retryInvocationId: reservation.invocationId })]);
  assert.equal(callbacks, 1);
  assert.equal(readStandardReview(db, 1).state, 'settled');
  const history = db.prepare('SELECT * FROM prompt_standard_review_history').all();
  assert.equal(history.length, 1);
  assert.equal(history[0].receipt_json, failed.receipt_json);
  assert.equal(history[0].successor_id, reservation.invocationId);
  db.prepare('UPDATE prompts SET content = ?').run(content + ' edit');
  await runIncludedPromptReview(db, { promptId: 1, content: content + ' edit', generate });
  assert.equal(callbacks, 1);
  assert.equal(retry(db, true, content + ' edit').reviewState, 'finished');
});

test('auth recovery survives reopen and content revision; conflicting revision cannot reserve', async t => {
  const file = join(root, 'restart.sqlite');
  let db = fixture(t, file);
  await flow(db, async () => localReviewAuthFailure());
  db.close();
  db = new Database(file);
  t.after(() => db.close());
  db.prepare('UPDATE prompts SET content = ?').run(content + ' revised');
  assert.throws(() => retry(db), /REVIEW_REVISION_CONFLICT/);
  const reservation = retry(db, true, content + ' revised');
  let calls = 0;
  await flow(db, async () => { calls++; return { verdict: 'READY' }; }, reservation.invocationId);
  assert.equal(calls, 1);
});

test('network errors, unavailable without dispatch proof, and orphaned claims cannot rerun', async t => {
  for (const mode of ['network', 'unavailable', 'crash']) {
    const db = fixture(t);
    let calls = 0;
    const generate = async () => { calls++; if (mode === 'network') throw new Error('ECONNRESET'); return { verdict: 'REVIEW_UNAVAILABLE' }; };
    if (mode === 'crash') {
      claimStandardReview(db, { promptId: 1, content });
      db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
    } else await flow(db, generate);
    assert.equal(retry(db).queued, false);
    await runIncludedPromptReview(db, { promptId: 1, content, generate });
    assert.equal(calls, mode === 'crash' ? 0 : 1);
    assert.equal(readStandardReview(db, 1).state, mode === 'crash' ? 'claimed' : 'unknown');
  }
});

test('legacy dry-run is narrow, explicit repair preserves original receipts and rejects stale evidence', async t => {
  const db = fixture(t);
  const claim = claimStandardReview(db, { promptId: 1, content });
  const receipt = { verdict: 'REVIEW_UNAVAILABLE', skipReason: MISSING_REVIEW_SESSION,
    fullText: `Review unavailable: ${MISSING_REVIEW_SESSION}` };
  db.prepare("UPDATE prompt_standard_review_invocations SET state = 'settled', receipt_json = ?").run(JSON.stringify(receipt));
  db.prepare("UPDATE prompts SET status = 'pending_approval'").run();
  const before = readStandardReview(db, 1);
  const report = reportLegacyReviewRecovery(db);
  assert.equal(report.length, 1);
  const copy = join(root, 'legacy-dry-run.sqlite');
  await db.backup(copy);
  const dryRun = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/review-recovery-dry-run.mjs', import.meta.url)), '--database', copy],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout), { dryRun: true, candidates: report });
  assert.deepEqual(readStandardReview(db, 1), before);
  assert.equal(retry(db).queued, false);
  assert.throws(() => recoverLegacyReviewReceipt(db, { ...report[0], receiptHash: 'stale' }), /EVIDENCE_CONFLICT/);
  assert.equal(recoverLegacyReviewReceipt(db, report[0]), true);
  assert.equal(readStandardReview(db, 1).receipt_json, before.receipt_json);
  assert.throws(() => recoverLegacyReviewReceipt(db, report[0]), /EVIDENCE_CONFLICT/);
  const reservation = retry(db);
  let calls = 0;
  await flow(db, async () => { calls++; return { verdict: 'READY' }; }, reservation.invocationId);
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT invocation_id FROM prompt_standard_review_history').get().invocation_id, claim.invocationId);
  assert.deepEqual(reportLegacyReviewRecovery(db), []);
});

test('legacy spent evidence and valid completed review cannot be released by auth recovery', t => {
  const db = fixture(t);
  db.prepare("UPDATE prompts SET review_text = 'Historical successful review', status = 'pending_approval'").run();
  assert.equal(claimStandardReview(db, { promptId: 1, content }).state, 'legacy_spent');
  assert.equal(retry(db).queued, false);
  assert.deepEqual(reportLegacyReviewRecovery(db), []);
});

test('independent SQLite connections cannot both claim; losing flow cannot overwrite active review', async t => {
  const file = join(root, 'concurrent.sqlite');
  const db = fixture(t, file);
  const other = new Database(file);
  t.after(() => other.close());
  let finish;
  let calls = 0;
  const first = flow(db, () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  const second = await flow(other, async () => { calls++; return { verdict: 'READY' }; });
  assert.equal(second.reason, 'already-running');
  assert.equal(other.prepare('SELECT status FROM prompts').get().status, 'pending_review');
  finish({ verdict: 'READY', fullText: 'Original result' });
  await first;
  assert.equal(calls, 1);
  assert.equal(readStandardReview(other, 1).receipt.fullText, 'Original result');
});

test('unknown provider outcome reconciles with revision-bound evidence without another dispatch', async t => {
  const db = fixture(t);
  let calls = 0;
  await flow(db, async () => { calls++; throw new Error('lost response'); });
  const saved = readStandardReview(db, 1);
  const input = { invocationId: saved.invocation_id, contentHash: saved.content_hash,
    receipt: { verdict: 'READY', fullText: 'Recovered synthetic provider result' }, evidence: 'synthetic provider receipt reference' };
  assert.throws(() => reconcileStandardReviewOutcome(db, { ...input, evidence: '' }), /EVIDENCE_REQUIRED/);
  assert.throws(() => reconcileStandardReviewOutcome(db, { ...input, contentHash: 'other revision' }), /CONFLICT/);
  assert.equal(reconcileStandardReviewOutcome(db, input).state, 'settled');
  assert.equal(retry(db).queued, false);
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT original_receipt_json FROM prompt_standard_review_reconciliations').get().original_receipt_json, saved.receipt_json);
});

test('thrown failure with missing headings remains unavailable', async t => {
  const db = fixture(t);
  const result = await performQueuedPromptReview({ promptId: 1, promptContent: content,
    callGeminiReview: async () => { throw new Error('connection lost'); },
    queueUpdateStatus() {}, updatePromptReview(id, verdict, text) {
      assert.equal(verdict, 'REVIEW_UNAVAILABLE'); assert.match(text, /connection lost/);
    } });
  assert.equal(result.ok, false);
});

test('production retry route reserves the same authority and dispatches once after sign-in', async () => {
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const db = queue.getDb();
  const { mountQueueRoutes } = await import('../src/routes/queue.js');
  const id = queue.enqueue('fixture', content, null, 'pending_review');
  let signedIn = false;
  let providerCalls = 0;
  let background;
  let enqueueWorks = true;
  const callGeminiReview = (text, cfg, options) => runIncludedPromptReview(db, {
    promptId: id, content: text, retryInvocationId: options.retryInvocationId,
    generate: async () => {
      if (!signedIn) return localReviewAuthFailure();
      providerCalls++;
      return { verdict: 'READY', findings: [], fullText: 'Successful synthetic review' };
    },
  });
  await performQueuedPromptReview({ promptId: id, promptContent: content, project: 'fixture', callGeminiReview,
    queueUpdateStatus: queue.updateStatus, updatePromptReview: queue.updatePromptReview, getQueueEntry: queue.getById });
  assert.equal(readStandardReview(db, id).state, 'recoverable');
  let handler;
  mountQueueRoutes({
    app: { get() {}, patch() {}, put() {}, delete() {}, post(path, ...handlers) {
      if (path === '/api/queue/:queueRowId/retry-review') handler = handlers.at(-1);
    } },
    config: { projects: {}, settings: {}, modelTiers: {} },
    requireLocalhost() {}, requireLocalhostOrToken() {}, requireLocalhostOrTokenOrSivantsJwt() {},
    activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(), markDashboardReady() {},
    getExecutionSlotStatus() { return { available: true }; },
    shouldEscalateLowPromptReview() { return false; },
    getAiAccessGate: () => ALLOW_SIVANTS_ROUTE_GATE, resolveSivantsJwt: () => signedIn ? 'synthetic-session' : null,
    hasPromptReviewRetryBackgroundTask: () => false,
    queuePromptReviewRetryBackgroundTask: (promptId, task) => { if (!enqueueWorks) return false; background = task; return true; },
    normalizePromptReviewSettings: settings => settings,
    performQueuedPromptReview, callGeminiReview, broadcastDeployEvent() {},
  });
  const invoke = async () => {
    let code = 200;
    let body;
    await handler({ params: { queueRowId: String(id) }, body: {}, query: {} }, {
      status(value) { code = value; return this; }, json(value) { body = value; return this; },
    });
    return { code, body };
  };
  assert.equal((await invoke()).body.recoveryAction, 'sign_in');
  assert.equal(providerCalls, 0);
  signedIn = true;
  enqueueWorks = false;
  assert.equal((await invoke()).code, 500);
  assert.equal(readStandardReview(db, id).state, 'recoverable');
  enqueueWorks = true;
  const responses = await Promise.all([invoke(), invoke()]);
  assert.deepEqual(responses.map(r => r.code), [200, 409]);
  assert.equal(responses[0].body.reviewState, 'queued');
  assert.equal(readStandardReview(db, id).state, 'queued');
  await background();
  assert.equal(providerCalls, 1);
  assert.equal(readStandardReview(db, id).state, 'settled');
  assert.equal(queue.getById(id).review_verdict, 'READY');
  assert.equal((await invoke()).body.reviewState, 'finished');
  assert.equal(providerCalls, 1);
});

test('production OpenAI boundary proves missing session before fetch and classifies transport errors', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function callOpenAiSivants(');
  const end = source.indexOf('\nasync function ', start + 10);
  let calls = 0;
  let session = null;
  const sandbox = {
    getAiAccessGate: () => ALLOW_SIVANTS_ROUTE_GATE, resolveSivantsJwt: () => session,
    normalizeApiUsageCallType: () => 'apollo_review',
    buildOpenAiSivantsProxyPayload: () => ({}),
    buildSivantsProxyErrorDetails: ({ provider, model, callType }) => ({
      reasonCode: 'REVIEW_PROXY_NETWORK_ERROR', provider, model, callType,
      executionPhase: 'dispatched_outcome_unknown', retryable: true,
      message: 'Review service temporarily unavailable. Your prompt is safe. Retry the review.',
    }),
    createSivantsProxyError: details => Object.assign(new Error(details.message), details),
    log() {}, fetch: async () => { calls++; throw new Error('connection reset'); },
  };
  vm.createContext(sandbox);
  const transport = vm.runInContext(source.slice(start, end) + '\ncallOpenAiSivants', sandbox);
  await assert.rejects(transport('gpt-5.6-luna', {}), err => err.code === 'SIVANTS_SESSION_REQUIRED' && err.executionPhase === 'not_dispatched');
  assert.equal(calls, 0);
  session = 'synthetic';
  await assert.rejects(transport('gpt-5.6-luna', {}), err => err.reasonCode === 'REVIEW_PROXY_NETWORK_ERROR'
    && err.executionPhase === 'dispatched_outcome_unknown' && err.retryable === true);
  assert.equal(calls, 1);
});

test('static UI retry reports actual failure, permits sign-in recovery after repeated clicks, and requires queued acknowledgement', async () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function retryPromptReview(');
  const fn = source.slice(start, source.indexOf('\nasync function rpRunDeepPromptReview', start));
  const messages = [];
  let retryState;
  let response = { ok: false, json: async () => ({ queued: false, fullText: 'Sign in to resume review' }) };
  const sandbox = { _rpPipelineData: [{ queueRowId: 1, project: 'fixture' }],
    _rpGetPromptReviewRetryState: () => retryState, _rpSetPromptReviewRetryState: (key, value) => { retryState = value; },
    document: { getElementById: () => null }, _rpSetApolloReviewError() {}, rpPipelineRefresh() {}, rpPipelineRender() {},
    fetch: async () => response, showToast: (message, kind) => messages.push({ message, kind }),
  };
  vm.createContext(sandbox);
  const retryUi = vm.runInContext(fn + '\nretryPromptReview', sandbox);
  for (let i = 0; i < 5; i++) await retryUi(1);
  assert.equal(messages.length, 5);
  assert.ok(messages.every(m => m.kind === 'error' && m.message === 'Sign in to resume review'));
  response = { ok: true, json: async () => ({ queued: false, reviewState: 'already-consumed', error: 'Included review consumed' }) };
  await retryUi(1);
  assert.equal(messages.at(-1).message, 'Included review consumed');
  response = { ok: true, json: async () => ({ queued: true, reviewState: 'queued' }) };
  await Promise.all([retryUi(1), retryUi(1)]);
  assert.equal(messages.filter(m => m.kind === 'success').length, 1);
  for (const ui of [source, readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8')]) {
    assert.match(ui, /Sign in to resume review/);
    assert.match(ui, /signInToResumeReview\(\$\{item.queueRowId\}/);
    assert.doesNotMatch(ui, /Reconciliation required/);
  }
  assert.match(source, /Retrying review…/);
});
