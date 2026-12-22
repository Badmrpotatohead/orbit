import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { submissionIdentity, findQueueSubmission, QUEUE_SUBMISSION_WINDOW_MS, waitForSubmissionGit } from '../src/queue-submission.js';

const root = join(process.cwd(), '.orbit', 'tmp', `queue-submission-8408-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root;
const project = 'canary';
writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n');
const config = { settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: { [project]: { path: root, completion_log: 'COMPLETION_LOG.md', settings: {} } } };
writeFileSync(join(root, 'config.json'), JSON.stringify(config));
const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
await queue.initQueue();
const db = queue.getDb();
const PRIMARY = '11111111-1111-4111-8111-111111111111';
queue.configurePromptNumberAssignments({ localNodeId: PRIMARY, authorityNodeId: PRIMARY, authorityReady: true,
  inspectAuthorityEvidence: async () => ({ ok: true, repo: { logNums: [], gitNums: [] } }) });
let prime = async () => {};
let nextNumber = 1;
function noopApp() { return { get() {}, post() {}, use() {}, delete() {} }; }
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const content = label => `[Orbit] Prompt #NEXT — ${label}\ncomplexity: low\naudit: false\n\nCanary only; do not execute.`;
const payload = result => JSON.parse(result.content[0].text);
const opts = { mcpSessionId: 'caller-one' };
const count = () => db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
function mount() { return mountMcpServer({
  app: noopApp(),
  config,
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {},
  _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(),
  killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false,
  _primeGitTagNumberCache: (...args) => prime(...args),
  _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null,
  memtraceProxy: null,
  callSivants: async () => ({}),
  callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}),
  computePrimaryIsDeepSeek: () => false,
  parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'integration-test-node',
  isLocalhost: () => true,
  enrichWithColor: (value) => value,
  getProjectColor: () => null,
  applyPromptNumberToContent: (content, number) => content.replace(/#NEXT/i, `#${number}`),
  detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}),
  getClaudePath: () => null,
  getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: (settings) => settings || {},
  promptReviewTierForComplexity: () => 'low',
  LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => nextNumber,
  reserveNextPromptNumber: () => nextNumber++,
  executeShellExec: async () => ({}),
  setQueuePauseState: () => {},
  deployFns: {},
  notifyFns: {},
  requireDestructiveOpApproval: async () => ({ approved: false }),
  uiActionQueue: new Map(),
}); }
const { executeMcpTool } = mount();
const submit = (label, options = opts, extra = {}) => executeMcpTool('orbit_queue_prompt', { project, content: content(label), ...extra }, options);
test.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test('parallel identical MCP submissions join before Git; restart replays the persisted row', async () => {
  const gate = deferred();
  let primes = 0;
  prime = () => { primes++; return gate.promise; };
  const before = count();
  const first = submit('parallel');
  const second = submit('parallel');
  await new Promise(r => setImmediate(r));
  assert.equal(primes, 1);
  assert.equal(count(), before);
  gate.resolve();
  const [a, b] = (await Promise.all([first, second])).map(payload);
  assert.equal(a.queued, true, JSON.stringify(a));
  assert.equal(a.id, b.id);
  assert.equal(a.assignedNumber, b.assignedNumber);
  assert.equal(b.duplicate, true);
  assert.equal(count(), before + 1);
  prime = async () => { throw new Error('replay must not inspect Git'); };
  const restarted = mount();
  const retry = payload(await restarted.executeMcpTool('orbit_queue_prompt', { project, content: content('parallel'), idempotency_key: a.idempotency_key }, opts));
  assert.equal(retry.id, a.id);
  assert.equal(retry.duplicate, true);
  assert.equal(count(), before + 1);
  assert.ok(retry.actingNode.nodeId);
  assert.equal(retry.actingNode.nodeId, a.actingNode.nodeId);
  console.log(`CANARY restart parallel: rows=1 firstId=${a.id} secondId=${b.id} duplicate=${b.duplicate}`);
  const { getLogPath } = await import('../src/logger.js');
  const line = readFileSync(getLogPath(), 'utf8').split('\n').findLast(line => line.includes('[mcp/queue-tools] phase-breakdown tool=orbit_queue_prompt'));
  assert.match(line, /gitTagPrimeMs=\d/);
  assert.match(line, /authorityEvidenceMs=\d/);
  console.log(line.slice(line.indexOf('[mcp/queue-tools]')));
});

test('different content and different caller create separate rows; CRLF retries normalize', async () => {
  prime = async () => {};
  const before = count();
  const a = payload(await submit('distinct'));
  const b = payload(await submit('distinct-other'));
  const c = payload(await submit('distinct', { mcpSessionId: 'caller-two' }));
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(count(), before + 3);
  const retry = payload(await executeMcpTool('orbit_queue_prompt', { project, content: `  ${content('distinct').replace(/\n/g, '\r\n')}  ` }, opts));
  assert.equal(retry.id, a.id);
  assert.equal(retry.duplicate, true);
});

test('explicit client keys persist and implicit retry window rolls without time buckets', async () => {
  const args = { project, content: content('window'), idempotency_key: 'client-request' };
  const a = payload(await executeMcpTool('orbit_queue_prompt', args, opts));
  const b = payload(await mount().executeMcpTool('orbit_queue_prompt', args, opts));
  assert.equal(a.id, b.id);
  assert.equal(b.duplicate, true);
  const identity = submissionIdentity({ project, content: content('window-auto') }, { sessionId: opts.mcpSessionId });
  const auto = payload(await submit('window-auto'));
  const created = db.prepare('SELECT created_at FROM prompts WHERE id = ?').get(auto.id).created_at;
  const createdMs = Date.parse(created.replace(' ', 'T') + 'Z');
  assert.equal(findQueueSubmission(db, project, identity, createdMs + QUEUE_SUBMISSION_WINDOW_MS - 1).id, auto.id);
  assert.equal(findQueueSubmission(db, project, identity, createdMs + QUEUE_SUBMISSION_WINDOW_MS + 1), undefined);
  db.prepare("UPDATE prompts SET created_at = datetime('now', '-16 minutes') WHERE id = ?").run(auto.id);
  const later = payload(await submit('window-auto'));
  assert.notEqual(later.id, auto.id);
});

test('MCP timeout before insert cancels the continuation and retry cannot duplicate a late row', async () => {
  const gate = deferred();
  prime = () => gate.promise;
  const before = count();
  const timedOut = payload(await submit('timeout-before', { ...opts, toolTimeoutMs: 10 }));
  assert.equal(timedOut.classification, 'timeout');
  assert.equal(timedOut.rowMayStillBeCreated, false);
  assert.equal(timedOut.rowCreated, false);
  assert.ok(timedOut.idempotency_key);
  gate.resolve();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(count(), before);
  prime = async () => {};
  const retry = payload(await submit('timeout-before', opts, { idempotency_key: timedOut.idempotency_key }));
  const again = payload(await submit('timeout-before'));
  assert.equal(retry.id, again.id);
  assert.equal(again.duplicate, true);
});

test('lost MCP response after insertion returns the original row on retry', async () => {
  prime = async () => {};
  // The insertion is synchronous after microtask-only authority work. The
  // asynchronous status projection yields to the real MCP response timer.
  const before = count();
  const response = payload(await submit('timeout-after', { ...opts, toolTimeoutMs: 0 }));
  assert.equal(count(), before + 1);
  assert.equal(response.classification, 'timeout');
  assert.equal(response.rowCreated, true);
  assert.equal(response.rowMayStillBeCreated, false);
  const retry = payload(await submit('timeout-after', opts, { idempotency_key: response.idempotency_key }));
  assert.equal(retry.duplicate, true);
  assert.equal(count(), before + 1);
  const original = db.prepare('SELECT id FROM prompts WHERE content LIKE ?').get('%timeout-after%');
  assert.equal(retry.id, original.id);
});

test('the second Git phase consumes the remaining shared budget and late evidence is harmless', async () => {
  const context = { controller: new AbortController() };
  await waitForSubmissionGit(context, () => Promise.resolve(), { budgetMs: 30 });
  const firstDeadline = context.gitDeadline;
  const gate = deferred();
  await assert.rejects(waitForSubmissionGit(context, () => gate.promise, { budgetMs: 500 }),
    error => error.code === 'QUEUE_GIT_BUDGET_EXCEEDED');
  assert.equal(context.gitDeadline, firstDeadline);
  gate.resolve();
  await assert.rejects(waitForSubmissionGit(context, () => Promise.resolve()),
    error => error.code === 'QUEUE_GIT_BUDGET_EXCEEDED');
});

test('independent dispatchers converge inside the insertion transaction', async () => {
  const gate = deferred();
  prime = () => gate.promise;
  const other = mount();
  const args = { project, content: content('independent') };
  const before = count();
  const a = executeMcpTool('orbit_queue_prompt', args, opts);
  const b = other.executeMcpTool('orbit_queue_prompt', args, opts);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const rows = (await Promise.all([a, b])).map(payload);
  assert.equal(count(), before + 1);
  assert.equal(rows[0].id, rows[1].id);
  assert.equal(rows.filter(row => row.duplicate).length, 1);
  prime = async () => {};
});

test('MCP cancellation while awaiting authority evidence cannot enqueue on late completion', async () => {
  const gate = deferred();
  queue.configurePromptNumberAssignments({ localNodeId: PRIMARY, authorityNodeId: PRIMARY, authorityReady: true,
    inspectAuthorityEvidence: () => gate.promise });
  const before = count();
  const failed = payload(await submit('authority-late', { ...opts, toolTimeoutMs: 10 }));
  assert.equal(failed.classification, 'timeout');
  assert.ok(failed.timings.authorityEvidenceMs > 0);
  gate.resolve({ ok: true, repo: { logNums: [], gitNums: [] } });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(count(), before);
  queue.configurePromptNumberAssignments({ localNodeId: PRIMARY, authorityNodeId: PRIMARY, authorityReady: true,
    inspectAuthorityEvidence: async () => ({ ok: true, repo: { logNums: [], gitNums: [] } }) });
  const retry = payload(await submit('authority-late', opts, { idempotency_key: failed.idempotency_key }));
  assert.equal(retry.queued, true);
  assert.equal(count(), before + 1);
});

test('archiving preserves retry identity and an invalid client key creates no row', async () => {
  const a = payload(await submit('archived', opts, { idempotency_key: 'archive-retry' }));
  db.transaction(() => {
    db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(a.id);
    db.prepare('DELETE FROM prompts WHERE id = ?').run(a.id);
  })();
  const b = payload(await submit('archived', opts, { idempotency_key: 'archive-retry' }));
  assert.equal(b.id, a.id);
  assert.equal(b.duplicate, true);
  const before = count();
  const invalid = await submit('bad-key', opts, { idempotency_key: '' });
  assert.equal(invalid.isError, true);
  assert.match(payload(invalid).error, /idempotency_key/);
  assert.equal(count(), before);
});

test('the combined production Git budget expires and a late first call never inserts', async () => {
  const gate = deferred();
  prime = () => gate.promise;
  const before = count();
  const failed = await submit('budget');
  const error = payload(failed);
  assert.equal(failed.isError, true);
  assert.equal(error.code, 'QUEUE_GIT_BUDGET_EXCEEDED');
  assert.equal(error.retryable, true);
  assert.ok(error.timings.gitTagPrimeMs >= 19_000);
  gate.resolve();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(count(), before);
  prime = async () => {};
  const retry = payload(await submit('budget', opts, { idempotency_key: error.idempotency_key }));
  assert.equal(retry.queued, true, JSON.stringify(retry));
  assert.equal(count(), before + 1);
});
