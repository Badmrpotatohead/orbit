import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const root = join(process.cwd(), '.orbit', 'tmp', `submission-8162-${randomUUID()}`);
const orbitDir = join(root, 'config'), projectRoot = join(root, 'project');
mkdirSync(orbitDir, { recursive: true }); mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const project = 'submission-test';
const config = { settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } } };
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify(config));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
const { readPromptSubmissionRevision, pendingPromptRevisionNotices, acknowledgePromptRevision, submittedPromptDiff }
  = await import('../src/prompt-submission-revisions.js');
const { deliberatePreconditionStopFromReport, deliberatePreconditionStopFromRow } = await import('../src/deliberate-precondition-stop.js');
const { createRetrySuccessorWithDb } = await import('../src/retry-successor.js');
const { createRetryModelFixtureDb } = await import('./helpers/retry-successor-model-fixture.mjs');
const { runAutoRelaunchRecoveryCycle } = await import('../src/auto-relaunch-recovery.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
queue.configurePromptNumberAssignments({ localNodeId: 'local-only', authorityNodeId: 'local-only', authorityReady: true });
const { createDeepReviewStore } = await import('../src/prompt-review-store.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { openQueueAllReadOnlyDb, createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
const { buildQueueAllPayload } = await import('../src/queue-all-builder.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { nativeConfigAuthority } = await import('../src/config.js');

const { executeMcpTool } = mountMcpServer({
  app: { get() {}, post() {}, use() {}, delete() {} }, config, pkg: { version: '0.0.0-test' },
  _qaRegistry: {}, _internalServerToken: 'test-token', broadcastDeployEvent() {}, spawnClaudeCode() {},
  _kickOffMemtracePreflight() {},
  getRemoteMcpDevBypassStatus: () => ({}), getLocalNodeName: () => 'test-node',
  _getMcpDiscoveryUrls: () => ({}), getCachedOauthSecret: () => null,
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false, _findAvailablePromptSuffix: () => null,
  memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'high',
  isLocalhost: () => true, enrichWithColor: value => value, getProjectColor: () => null,
  applyPromptNumberToContent: (content, number) => content.replace(/#NEXT/i, `#${number}`),
  normalizePromptReviewSettings: value => value || {}, promptReviewTierForComplexity: () => 'high',
  executeShellExec: async () => ({}), setQueuePauseState() {}, uiActionQueue: new Map(),
});
const options = { mcpSessionId: 'submitter-agent' };
const caller = { sessionId: 'submitter-agent', callerKey: 'unauthenticated:unknown', taskId: null, sourceNode: 'test-node' };
const payload = result => JSON.parse(result.content[0].text);
const notice = result => result.content.find(block => block.type === 'text' && block.text.includes('prompt_revision_notice'));
let number = 816200;
function createRow() {
  const label = String(number++);
  const content = `[Orbit] Prompt #${label} — Revision\ncomplexity: high\n\n## Task\nOriginal instructions.`;
  const id = Number(queue.enqueue(project, content, { promptSubmitter: caller }, 'pending_approval'));
  queue.getDb().prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(label, id);
  return { id, label, content };
}
function seedRetryPredecessor(db, { content, promptNumber = '42', metadata = {}, terminalStatus = 'failed' }) {
  const id = Number(db.prepare(`INSERT INTO prompts (project, content, prompt_number, authoritative_prompt_number, metadata, status)
    VALUES (?, ?, ?, ?, ?, ?)`).run(project, content, promptNumber, promptNumber, JSON.stringify(metadata), terminalStatus).lastInsertRowid);
  db.prepare('UPDATE prompts SET root_queue_row_id = ? WHERE id = ?').run(id, id);
  return id;
}
function integrate(row, extra = '\nPrecondition: required baseline must exist; otherwise stop and report.') {
  const store = createDeepReviewStore(queue.getDb(), { editPrompt: queue.editPendingPrompt });
  const session = store.start({ promptId: row.id, runnerId: 'claude', model: 'test-model', authSource: 'subscription' }).session;
  store.bindAgentSession(session.id, `review-${row.id}`);
  const baseHash = queue.pendingPromptContentHash(row.content);
  const review = store.claimTurn(session.id, { actionKey: 'review', kind: 'review', baseHash });
  store.recordReview(session.id, review.turn.id, { reviewedContentHash: baseHash, verdict: 'NEEDS_CHANGES',
    findings: [{ id: 'f1', message: 'Missing precondition', evidence: 'Task text', correction: 'Add precondition' }] });
  const turn = store.claimTurn(session.id, { actionKey: 'integrate', kind: 'integration', baseHash }).turn;
  store.integrate(session.id, { integrationNonce: turn.id, baseContentHash: baseHash,
    finalPrompt: row.content + extra, integratedFindingIds: ['f1'], unresolvedFindingIds: [], summary: 'Added precondition' });
  return session;
}
const pipeline = readFileSync('src/modules/pipeline.js', 'utf8');
const renderer = vm.runInNewContext(`(${pipeline.match(/function _rpPromptSubmissionRevisionHtml\(item\) \{[\s\S]*?\n\}/)[0]})`);

test('orbit_queue_prompt captures the submitting MCP identity and assigned submission atomically', async () => {
  const response = await executeMcpTool('orbit_queue_prompt', {
    project, content: '[Orbit] Prompt #NEXT — Submitted via MCP\ncomplexity: high\naudit: false\n\n## Task\nRead task context.',
  }, options);
  const queued = payload(response);
  assert.ok(queued.id, response.content[0].text);
  const row = queue.getById(queued.id);
  assert.deepEqual(row.metadata.promptSubmitter, caller);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), row).submittedHash, queue.pendingPromptContentHash(row.content));
});

test('Deep Review integration retains submitted text and renders actor, diff and unseen copy before owner approval', () => {
  const row = createRow(); integrate(row);
  const revision = readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id));
  assert.equal(revision.actor, 'deep-review');
  assert.ok(revision.revisedAt);
  assert.equal(revision.submitterHasSeenRevision, false);
  assert.equal(revision.submittedHash, queue.pendingPromptContentHash(row.content));
  assert.match(revision.diff.text, /\+Precondition:/);
  assert.equal(revision.revisions[0].previous_hash, revision.submittedHash);
  const html = renderer({ contentRevisions: revision });
  assert.match(html, /Revised after submission by deep-review at/);
  assert.match(html, /The submitting agent has not seen this revision/);
  assert.match(html, /Diff against submitted text/);
  assert.equal(queue.getById(row.id).status, 'pending_approval');
  assert.equal(queue.getById(row.id).approval_receipt_id, null);
});

test('the owner can approve an unseen revision without waiting for the submitting agent', async () => {
  const row = createRow(); integrate(row);
  const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: nativeConfigAuthority, confirmNative: async () => true });
  const result = await native.execute(native.prepare({ action: 'approve', project, rowIds: [row.id] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(queue.getById(row.id).status, 'pending');
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, false);
});

test('a later model-only edit cannot take credit for the Deep Review content rewrite', () => {
  const row = createRow(); integrate(row);
  const result = queue.editPendingPrompt({ id: row.id, model: 'other-model', actor: 'model-editor' });
  assert.equal(result.ok, true);
  const revision = readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id));
  assert.equal(revision.actor, 'deep-review');
  assert.equal(revision.revisions.at(-1).actor, 'model-editor');
  assert.equal(pendingPromptRevisionNotices(queue.getDb(), caller).find(notice => notice.queueRowId === row.id).actor, 'deep-review');
});

test('MCP next call notices the submitter; another agent cannot clear it; full review read clears it', async () => {
  const row = createRow(); integrate(row);
  const next = await executeMcpTool('orbit_list_sandbox_sessions', { project }, options);
  assert.ok(notice(next)); assert.match(notice(next).text, /deep-review/);
  const other = payload(await executeMcpTool('orbit_get_review_detail', { project, promptNumber: row.label }, { mcpSessionId: 'other-agent' }));
  assert.equal(other.status, 'deep_reviewed');
  assert.match(other.message, /Deep Review/);
  assert.equal(other.deepReviews[0].integration.promptRevision, 1);
  assert.equal(other.deepReviews[0].turns.at(-1).kind, 'integration');
  assert.ok(pendingPromptRevisionNotices(queue.getDb(), caller).find(n => n.queueRowId === row.id));
  const own = await executeMcpTool('orbit_get_review_detail', { project, promptNumber: row.label }, options);
  assert.equal(own.isError, false);
  assert.ok(!pendingPromptRevisionNotices(queue.getDb(), caller).find(n => n.queueRowId === row.id));
  assert.match(renderer({ contentRevisions: readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)) }), /has seen this revision/);
  queue.editPendingPrompt({ id: row.id, content: row.content + '\nDashboard change', actor: 'operator' });
  assert.ok(pendingPromptRevisionNotices(queue.getDb(), caller).find(n => n.queueRowId === row.id));
});

test('queue list carries revision actors, hashes and submitted-to-current diff; reading a complete diff acknowledges', async () => {
  const row = createRow(); integrate(row);
  const list = payload(await executeMcpTool('orbit_queue_list', { project, limit: 1 }, options));
  assert.equal(list.entries[0].id, row.id);
  assert.equal(list.entries[0].contentRevisions.revisions[0].actor, 'deep-review');
  assert.match(list.entries[0].contentRevisions.diff.text, /\+Precondition:/);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, true);
});

test('paged reads must cover the full diff, survive transport truncation, and never acknowledge a newer revision', async () => {
  const row = createRow(); integrate(row, '\n' + 'changed line\n'.repeat(1400));
  let offset = 0, pages = 0;
  do {
    const response = await executeMcpTool('orbit_get_review_detail', { project, promptNumber: row.label, revision_diff_offset: offset }, options);
    const revision = payload(response).contentRevisions;
    assert.ok(revision, response.content[0].text);
    assert.ok(revision.diff.text.length);
    if (pages === 0) assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, false);
    offset = revision.diff.nextOffset;
    pages++;
    assert.ok(pages < 20);
  } while (offset !== null);
  assert.ok(pages > 1);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, true);
  const stale = readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id));
  queue.editPendingPrompt({ id: row.id, content: row.content + '\nNew revision', actor: 'operator' });
  assert.equal(acknowledgePromptRevision(queue.getDb(), row.id, caller, stale), false);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, false);
});

test('read-only worker uses complete prompt text for approval diff and durable submitter read state', () => {
  const row = createRow(); integrate(row, '\n' + 'context\n'.repeat(250) + '<script>unsafe</script>');
  const db = openQueueAllReadOnlyDb(join(orbitDir, 'queue.db'));
  try {
    const reader = createQueueAllDbReader(db);
    const revision = reader.readPromptSubmissionRevisions({ promptIds: [row.id] }).get(row.id);
    assert.match(revision.diff.text, /<script>unsafe<\/script>/);
    assert.doesNotMatch(renderer({ contentRevisions: revision }), /<script>/);
    assert.match(renderer({ contentRevisions: revision }), /&lt;script&gt;/);
    const response = buildQueueAllPayload({ dbReader: reader, config, params: { project, activeOnly: true } });
    const item = JSON.parse(response.body).items.find(item => Number(item.queueRowId) === row.id);
    assert.ok(item?.contentRevisions, 'the final approval payload must retain revision evidence');
    assert.equal(item.contentRevisions.currentHash, revision.currentHash);
  } finally { db.close(); }
});

test('large review histories retain the revision notice and revision-only pages remain readable', async () => {
  const row = createRow(); const session = integrate(row);
  queue.getDb().prepare('UPDATE prompt_deep_review_sessions SET review_json = ? WHERE id = ?')
    .run(JSON.stringify({ findings: [{ message: 'large finding'.repeat(1500) }] }), session.id);
  const detail = payload(await executeMcpTool('orbit_get_review_detail', { project, promptNumber: row.label }, options));
  assert.match(detail.message, /revision_only/);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, false);
  let offset = 0;
  do {
    const revision = payload(await executeMcpTool('orbit_get_review_detail', {
      project, promptNumber: row.label, revision_only: true, revision_diff_offset: offset,
    }, options)).contentRevisions;
    offset = revision.diff.nextOffset;
  } while (offset !== null);
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).submitterHasSeenRevision, true);
});

test('sharing a transport session does not let another authenticated caller or task clear a notice', () => {
  const row = createRow(); integrate(row);
  const revision = readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id));
  assert.equal(acknowledgePromptRevision(queue.getDb(), row.id, { ...caller, callerKey: 'other-principal' }, revision), false);
  assert.equal(acknowledgePromptRevision(queue.getDb(), row.id, { ...caller, taskId: 'other-task' }, revision), false);
});

test('card fingerprints and Basic approval markup include revision and submitter read state', () => {
  const fingerprint = vm.runInNewContext(`(${pipeline.match(/function _rpCardFingerprint\(item\) \{[\s\S]*?\n\}/)[0]})`, {
    _rpItemTimestampMs: () => 0,
  });
  const item = { id: 'row', contentRevisions: { currentHash: 'one', changedAfterSubmission: true, submitterHasSeenRevision: false } };
  assert.notEqual(fingerprint(item), fingerprint({ ...item, contentRevisions: { ...item.contentRevisions, submitterHasSeenRevision: true } }));
  assert.notEqual(fingerprint(item), fingerprint({ ...item, contentRevisions: { ...item.contentRevisions, currentHash: 'two' } }));
  assert.match(pipeline, /\$\{_basicWarningPillsHtml\}\s*\$\{_rpPromptSubmissionRevisionHtml\(item\)\}/);
});

test('diff returns to submitted content without a false revision warning and handles several edits', () => {
  assert.equal(submittedPromptDiff('a', 'a'), '');
  assert.match(submittedPromptDiff('a\nb\nc\nd', 'a\nx\nc\ny'), /-b\n-c\n-d\n\+x\n\+c\n\+y/);
  const row = createRow(); integrate(row);
  queue.editPendingPrompt({ id: row.id, content: row.content, actor: 'operator' });
  assert.equal(readPromptSubmissionRevision(queue.getDb(), queue.getById(row.id)).changedAfterSubmission, false);
});

test('deliberate precondition stop is persisted from report notes and refuses automatic fallback', () => {
  const row = createRow(); integrate(row);
  const report = { status: 'Failed', implementation: 'none', summary: 'Stopped without changes.',
    notes: 'Required precondition failed: baseline is absent.', commit: 'none', files: [] };
  assert.ok(queue.setPtyReportSignal(row.id, { report }));
  const stored = queue.getById(row.id);
  assert.equal(deliberatePreconditionStopFromRow(stored).code, 'DELIBERATE_PRECONDITION_STOP');
  assert.equal(queue.enqueueFallback(stored, 'test-model').code, 'DELIBERATE_PRECONDITION_STOP');
});

test('automatic successor does not retire or clone a deliberate stop, while an explicit operator retry remains available', () => {
  const db = createRetryModelFixtureDb();
  try {
    const stop = deliberatePreconditionStopFromReport({ summary: 'Stopped: precondition failed. No changes made.' });
    const id = seedRetryPredecessor(db, { content: '[Orbit] Prompt #42 — Stop\ncomplexity: high', promptNumber: '42', metadata: { deliberatePreconditionStop: stop } });
    const refused = createRetrySuccessorWithDb(db, id, { automatic: true, reason: 'automatic maintenance' });
    assert.equal(refused.code, 'DELIBERATE_PRECONDITION_STOP');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, 1);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'failed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_retry_successor_audit').get().n, 0);
    const manual = createRetrySuccessorWithDb(db, id, { reason: 'operator-retry' });
    assert.equal(manual.ok, true);
    assert.equal(JSON.parse(manual.successor.metadata).deliberatePreconditionStop, undefined);
  } finally { db.close(); }
});

test('unattended recovery refuses deliberate stops before classifier, mutation or spawn', async () => {
  const db = createRetryModelFixtureDb();
  try {
    const stop = deliberatePreconditionStopFromReport({ summary: 'Stopped: failed precondition. Made no changes.' });
    const id = seedRetryPredecessor(db, { content: 'stop and report', terminalStatus: 'launch_failed', metadata: { deliberatePreconditionStop: stop } });
    const logs = [];
    const result = await runAutoRelaunchRecoveryCycle({ db, classify: () => assert.fail('classifier called'),
      retrySameRow: () => assert.fail('mutation called'),
      spawn: () => assert.fail('spawn called'), log: text => logs.push(text) });
    assert.equal(result.refused[0].queueRowId, id);
    assert.equal(result.refused[0].code, 'DELIBERATE_PRECONDITION_STOP');
    assert.match(logs[0], /requiresHumanDecision=true/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n, 1);
  } finally { db.close(); }
});

test('ordinary transient failures, prompt instructions alone and runs with work remain retryable', () => {
  assert.equal(deliberatePreconditionStopFromReport({ summary: 'Network timeout; no changes made.' }, 'Stop and report'), null);
  assert.equal(deliberatePreconditionStopFromReport({ summary: 'Stopped: failed precondition. Made no changes.', commit: 'abc1234' }), null);
  assert.equal(deliberatePreconditionStopFromReport({ summary: 'Stopped: failed precondition. Made no changes.', files: ['src/a.js'] }), null);
  assert.equal(deliberatePreconditionStopFromRow({ content: 'Stop and report if precondition failed.' }), null);
  assert.ok(deliberatePreconditionStopFromReport({ summary: 'Stopped with no changes per stop and report instruction.' }, 'If absent, stop and report.'));
});
