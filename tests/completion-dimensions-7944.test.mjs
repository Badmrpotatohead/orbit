import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const fixtureDir = join(tmpdir(), `orbit-dimensions-7944-${randomUUID()}`);
mkdirSync(fixtureDir, { recursive: true });
writeFileSync(join(fixtureDir, 'config.json'), JSON.stringify({ projectsRoot: fixtureDir, projects: {} }));
process.env.ORBIT_CONFIG_DIR = fixtureDir;

const { completionVerdictForRow } = await import('../src/completion-verdict-authority.js');
const { normalizeCompletionReport } = await import('../src/completion-report-ingestion.js');
const { parseCompletionReport } = await import('../src/completion-log.js');
const { checkRunReportForDelivery } = await import('../src/run-report-file.js');
const { deriveCompletionDecision } = await import('../src/completion-decision.js');
const { knownVerificationOnlyReconciliation, persistCompletionDimensions, reconcileVerificationOnlyCompletions } = await import('../src/completion-dimensions.js');
const { toViewEntry, buildProjection } = await import('../src/completion-projection.js');
const { buildQueueAllPayload, createQueueAllRowBuildToken } = await import('../src/queue-all-builder.js');

const hash = 'a'.repeat(40);
const base = { id: 7944, project: 'fixture', prompt_number: '7944', status: 'completed', verdict: 'shipped',
  report_status: 'Shipped', implementation_completeness: 'complete', missing_scope: 'none',
  commit_verified_hash: hash, integrated_commit_hash: hash, integration_push_state: 'pushed', push_confirmed_at: 'confirmed',
  content: '[Fixture] Prompt #7944 — delivery dimensions', section: 'history' };

for (const status of ['blocked', 'pending', 'failed', 'verified']) {
  test(`complete integrated implementation is shipped with verification ${status}`, () => {
    const row = { ...base, verification_status: status };
    const result = completionVerdictForRow(row);
    assert.equal(result.verdict, 'shipped');
    assert.equal(result.deliveryStatus, 'shipped');
    assert.equal(result.verificationStatus, status);
    assert.match(result.outcomeLabel, /^Shipped · /);
    const payload = buildQueueAllPayload({ dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
      params: { activeOnly: false, showAll: true, days: 0, limit: 100 }, config: { projects: {} } });
    const item = JSON.parse(payload.body).items[0];
    assert.equal(item.deliveryStatus, 'shipped');
    assert.equal(item.verificationStatus, status);
    assert.equal(item.status, 'completed');
    assert.equal(item.pipelineOutcome.kind, 'resolved');
    const context = vm.createContext({ console });
    for (const file of ['completion-verdict-reader.cjs', 'modules/pipeline-item-contract.js', 'modules/pipeline-store.js']) {
      vm.runInContext(readFileSync(join('src', file), 'utf8'), context);
    }
    assert.equal(context.OrbitPipelineStore.derivePresentation(item).badge.label, result.outcomeLabel);
    const projection = buildProjection({ commits: [{ hash, shortHash: hash.slice(0, 8), message: '[Fixture] Prompt #7944 — dimensions', committedAt: 'fixture' }], promptRows: [row] });
    const view = toViewEntry(projection[0]);
    assert.equal(view.deliveryStatus, 'shipped');
    assert.equal(view.verificationStatus, status);
  });
}

test('every reported Partial survives integration, including complete implementation', () => {
  assert.equal(completionVerdictForRow({ ...base, report_status: 'Partial', implementation_completeness: 'incomplete', missing_scope: 'restore flow', verification_status: 'blocked' }).outcomeLabel,
    'Partial implementation · Verification blocked');
  const legacy = completionVerdictForRow({ ...base, report_status: 'Partial', implementation_completeness: null });
  assert.equal(legacy.verdict, 'partial');
  assert.match(legacy.legacyStatusExplanation, /Legacy Partial retained/);
  assert.equal(completionVerdictForRow({ ...base, report_status: 'Partial', verdict: 'partial', verification_status: 'blocked' }).outcomeLabel,
    'Not shipped · Verification blocked');
  assert.equal(completionVerdictForRow({ ...base, verdict: 'cancelled' }).deliveryStatus, 'cancelled');
  assert.equal(completionVerdictForRow({ ...base, verdict: 'superseded' }).deliveryStatus, 'superseded');
  assert.equal(completionVerdictForRow({ ...base, push_confirmed_at: null }).deliveryStatus, 'not_shipped');
  assert.equal(completionVerdictForRow({ ...base, canonicalCommitReachable: true, integrationPushState: 'POLICY_NOT_REQUIRED', push_confirmed_at: null }).deliveryStatus, 'shipped');
});

test('executed failures, environment blockers, and future observation have distinct evidence', () => {
  const checked = items => ({ ...base, terminal_reason: JSON.stringify({ evidence: { promptVerification: { items } } }) });
  assert.equal(completionVerdictForRow(checked([{ status: 'fail', answered: true, evidence: 'command failed', executed: true }])).verificationStatus, 'failed');
  assert.equal(completionVerdictForRow(checked([{ status: 'spawn-failure', answered: true, executed: false }])).verificationStatus, 'blocked');
  assert.equal(completionVerdictForRow(checked([{ status: 'not-run', answered: true, evidence: 'sandbox blocked network' }])).verificationStatus, 'blocked');
  assert.equal(completionVerdictForRow(checked([{ status: 'not-run', answered: true, evidence: 'later operator runtime observation' }])).verificationStatus, 'pending');
  assert.equal(completionVerdictForRow(checked([{ status: 'pass', answered: true, evidence: 'passed' }])).verificationStatus, 'verified');
});

test('the existing decision authority separates acceptance from delivery', () => {
  const facts = { implementation: { status: 'present', sourceCommit: hash }, integration: { status: 'present', sourceCommit: hash }, publication: { status: 'present', sourceCommit: hash } };
  for (const [status, expected] of [['present', 'verified'], ['unavailable', 'blocked'], ['absent', 'pending'], ['failed', 'failed']]) {
    const decision = deriveCompletionDecision({ facts: { ...facts, acceptance: { status } }, destination: { pushRequired: true }, row: base });
    assert.equal(decision.verdict, 'shipped');
    assert.equal(decision.verificationStatus, expected);
  }
  assert.equal(deriveCompletionDecision({ facts, destination: { pushRequired: true }, row: { ...base, implementation_completeness: 'incomplete' } }).verdict, 'partial');
});

test('report parser, intake, and delivery enforce the dimensioned contract while retaining legacy reports', () => {
  const report = `<completion_report>\nSTATUS: Shipped\nIMPLEMENTATION: complete\nMISSING_SCOPE: none\nVERIFICATION_STATUS: blocked\nSUMMARY: Implemented all requested work.\nFILES: src/fixture.js\nCOMMIT: ${hash}\nNOTES: Sandbox prevents network acceptance.\nVERIFICATION: NOT-RUN | acceptance | reason: sandbox network blocked\n</completion_report>`;
  const parsed = parseCompletionReport(report);
  assert.equal(parsed.partial, false);
  assert.equal(checkRunReportForDelivery(report).ok, true);
  const normalized = normalizeCompletionReport(parsed);
  assert.equal(normalized.implementationCompleteness, 'complete');
  assert.equal(normalized.verificationStatus, 'blocked');
  assert.equal(normalized.originalReport.NOTES, 'Sandbox prevents network acceptance.');
  assert.equal(checkRunReportForDelivery(report.replace('STATUS: Shipped', 'STATUS: Partial')).ok, false);
  assert.equal(checkRunReportForDelivery(report.replace('IMPLEMENTATION: complete', 'IMPLEMENTATION: incomplete')).ok, false);
  assert.equal(checkRunReportForDelivery(report.replace('VERIFICATION_STATUS: blocked', 'VERIFICATION_STATUS: nonsense')).ok, false);
  assert.equal(parseCompletionReport(report.replace('IMPLEMENTATION: complete\nMISSING_SCOPE: none\nVERIFICATION_STATUS: blocked\n', '')).partial, false);
});

let queue;
let db;
test('structured fields and original reports are persisted in the report transaction and retained after Git settlement', async () => {
  queue = await import('../src/queue.js');
  await queue.initQueue();
  db = queue.getDb();
  db.prepare(`INSERT INTO prompts (id, project, content, prompt_number, status, started_at, metadata, expected_outcome)
    VALUES (7944, 'fixture', ?, '7944', 'partial', 'fixture', '{}', 'commit')`).run(base.content);
  queue.setPtyReportSignal(7944, { report: { STATUS: 'Shipped', IMPLEMENTATION: 'complete', MISSING_SCOPE: 'none', VERIFICATION_STATUS: 'blocked', SUMMARY: 'Complete implementation', COMMIT: hash, NOTES: 'Sandbox network unavailable' } });
  db.prepare(`UPDATE prompts SET verdict = 'partial', integrated_commit_hash = ?, commit_verified_hash = ?, push_confirmed_at = 'confirmed' WHERE id = 7944`).run(hash, hash);
  const outcome = persistCompletionDimensions(db, 7944);
  assert.equal(outcome.deliveryStatus, 'shipped');
  const persisted = db.prepare('SELECT * FROM prompts WHERE id = 7944').get();
  assert.equal(persisted.implementation_completeness, 'complete');
  assert.equal(persisted.verification_status, 'blocked');
  assert.equal(persisted.delivery_status, 'shipped');
  assert.match(persisted.completion_original_report, /Sandbox network unavailable/);
  assert.equal(persisted.report_status, 'Shipped');
  const canonicalVerdict = { terminalState: 'SHIPPED', publishState: 'PUSHED', commitEvidence: { hash, attributed: true, reachable: true } };
  const written = queue.applyCanonicalVerdict(7944, { verdict: 'shipped', source: 'git_commit', correctionReason: 'remote_reverification',
    evidence: { remoteReverification: true, commit: hash, canonicalVerdict },
    terminalReason: { state: 'SHIPPED', evidence: { canonicalVerdict } } });
  assert.equal(written.rejected, undefined);
  assert.equal(written.row.verdict, 'shipped');
  assert.equal(written.row.verification_status, 'blocked');
  assert.equal(written.row.completion_original_report, persisted.completion_original_report);
});

test('Store #254e and People #45z reconcile only their exact published commit and retain original evidence', () => {
  const cases = [['store', '254e', '12d28f3590057188ef79ebacdb83810bec5dc38c'], ['people', '45z', '877d09d7deac8ed7743d4713888f96e0f599e152']];
  for (const [project, number, commit] of cases) {
    const id = project === 'store' ? 7945 : 7946;
    db.prepare(`INSERT INTO prompts (id, project, content, prompt_number, status, verdict, report_status, report_summary, integrated_commit_hash, push_confirmed_at, terminal_reason, metadata)
      VALUES (?, ?, 'legacy report', ?, 'partial', 'partial', 'Partial', 'Acceptance sandbox blocked', ?, 'confirmed', ?, '{}')`).run(id, project, number, commit, JSON.stringify({ state: 'PARTIAL', evidence: { blockedChecks: 'sandbox' } }));
    db.prepare("UPDATE prompts SET started_at = 'fixture', report_seen_at = 'reported', commit_verified_hash = ? WHERE id = ?").run(commit, id);
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    assert.equal(knownVerificationOnlyReconciliation({ ...row, integrated_commit_hash: hash }), null);
    assert.equal(knownVerificationOnlyReconciliation({ ...row, push_confirmed_at: null }), null);
    assert.equal(persistCompletionDimensions(db, id).outcomeLabel, 'Not shipped · Verification blocked');
    const corrected = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    assert.equal(corrected.report_status, 'Partial');
    assert.match(corrected.completion_original_report, /blockedChecks/);
    assert.equal(completionVerdictForRow(corrected).outcomeLabel, 'Not shipped · Verification blocked');
    const result = reconcileVerificationOnlyCompletions(db, queue.applyCanonicalVerdict).find(item => item.project === project);
    assert.equal(result.result.row.verdict, 'partial', JSON.stringify({ reason: result.result.reason, rejected: result.result.rejected }));
    assert.equal(result.result.row.report_status, 'Partial');
    assert.equal(result.result.row.verification_status, 'blocked');
    assert.equal(result.result.row.delivery_status, 'not_shipped');
    const original = result.result.row.completion_original_report;
    persistCompletionDimensions(db, id, { report: { IMPLEMENTATION: 'complete', VERIFICATION_STATUS: 'verified' } });
    reconcileVerificationOnlyCompletions(db, queue.applyCanonicalVerdict);
    const observed = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    assert.equal(observed.verification_status, 'verified');
    assert.equal(observed.completion_original_report, original);
  }
  db.prepare(`INSERT INTO prompts_archive (id, project, content, prompt_number, status, verdict, report_status, integrated_commit_hash, push_confirmed_at)
    VALUES (7947, 'studioanchor-store', 'cold legacy report', '254e', 'partial', 'partial', 'Partial', ?, 'confirmed')`).run(cases[0][2]);
  assert.ok(reconcileVerificationOnlyCompletions(db, queue.applyCanonicalVerdict).some(item => item.archived));
  const archived = db.prepare('SELECT * FROM prompts_archive WHERE id = 7947').get();
  assert.equal(archived.verdict, 'partial'); // original terminal snapshot survives
  assert.equal(completionVerdictForRow(archived).outcomeLabel, 'Not shipped · Verification blocked');
  assert.match(archived.completion_original_report, /Partial/);
});

test('verification-only updates invalidate both Pipeline caches without changing delivery', () => {
  const before = { ...base, verification_status: 'blocked' };
  const after = { ...base, verification_status: 'verified' };
  assert.notEqual(createQueueAllRowBuildToken(before), createQueueAllRowBuildToken(after));
  assert.notEqual(queue.queueRowChangeFingerprint(before), queue.queueRowChangeFingerprint(after));
  assert.equal(completionVerdictForRow(before).deliveryStatus, completionVerdictForRow(after).deliveryStatus);
});

test.after(() => { db?.close(); rmSync(fixtureDir, { recursive: true, force: true }); });

test('configured flow-test failure overrides the reported verification until a successful retry', () => {
  const row = { verification_status: 'verified', metadata: JSON.stringify({
    worktreeIntegrationVerification: { command: 'npm', args: ['run', 'test:e2e'], status: 7 },
  }) };
  const outcome = completionVerdictForRow(row);
  assert.equal(outcome.verificationStatus, 'failed');
  assert.match(outcome.outcomeLabel, /Verification failed .*npm run test:e2e, exit 7/);
  row.metadata = JSON.stringify({ worktreeIntegrationVerification: { command: 'npm', args: [], status: 0 } });
  assert.equal(completionVerdictForRow(row).verificationStatus, 'verified');
});
