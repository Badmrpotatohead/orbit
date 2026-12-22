import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { attachVerificationRunOutcomes, buildVerificationRequest, recordVerificationAnswers } from '../src/verification-answers.js';
import { completionReportIntegrity, applyPromptVerificationVerdictGate, evaluatePromptVerification } from '../src/completion-report-integrity.js';
import { persistCompletionDimensions } from '../src/completion-dimensions.js';

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, verdict TEXT, content TEXT,
    report_status TEXT, terminal_reason TEXT, metadata TEXT, commit_verified_hash TEXT);
    CREATE TABLE autonomy_stall_incidents (condition_id TEXT, instance_key TEXT, cleared_at TEXT);
    INSERT INTO autonomy_stall_incidents VALUES ('verification-unreported', 'q1:verification_unreported', NULL),
      ('verification-unreported', 'q9:verification_unreported', NULL);`);
  const reason = { state: 'SHIPPED', evidence: { verificationContractVersion: 1,
    verificationState: 'verification_unreported', verificationReviewRequired: true,
    verificationChecklist: ['First check', 'Second check'].map(item => ({ item, status: 'unreported', answered: false })) } };
  db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)').run('orbit', '8000', 'shipped',
    '## Verification\n- First check\n- Second check', 'Shipped', JSON.stringify(reason), '{}', 'abcdef123');
  const row = () => db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  return { db, row };
}

test('agent request is read-only, contains only missing items and implementation commits; agent results attach to original row', t => {
  const { db, row } = fixture(t);
  recordVerificationAnswers(db, 1, [{ item: 'First check', status: 'pass' }], { provenance: 'operator' });
  const request = buildVerificationRequest(row());
  assert.match(request.content, /complexity: low\naudit: false\nexpected_outcome: none/);
  assert.match(request.content, /Change no code and make no commits/);
  assert.match(request.content, /abcdef123/);
  assert.doesNotMatch(request.content, /- First check/);
  db.prepare('INSERT INTO prompts (id, project, content, metadata) VALUES (2, ?, ?, ?)').run('orbit', request.content, JSON.stringify(request.metadata));
  const result = attachVerificationRunOutcomes(db, 2, { verification: 'PASS | Second check | command: npm test; result: check passed' });
  assert.equal(result.verificationState, 'verification_passed');
  const contract = completionReportIntegrity(row()).verificationContract;
  assert.equal(contract.items[0].provenance, 'operator');
  assert.equal(contract.items[1].provenance, 'agent');
  assert.equal(contract.items[1].verifyingRunId, 2);
  assert.equal(db.prepare('SELECT terminal_reason FROM prompts WHERE id = 2').get().terminal_reason, null);
  attachVerificationRunOutcomes(db, 2, { verification: 'FAIL | Second check | command: retry; result: later failure' });
  assert.equal(completionReportIntegrity(row()).verificationContract.items[1].status, 'pass');
});

test('operator attribution and optional note persist through integrity projection and repeated settlement', t => {
  const { db, row } = fixture(t);
  recordVerificationAnswers(db, 1, [{ item: 'First check', status: 'pass', evidence: 'Observed locally' }],
    { provenance: 'operator', actor: 'dashboard-operator', at: 'recorded-time' });
  const answer = completionReportIntegrity(row()).verificationContract.items[0];
  assert.equal(answer.provenance, 'operator');
  assert.equal(answer.checkedBy, 'dashboard-operator');
  assert.equal(answer.checkedAt, 'recorded-time');
  assert.equal(answer.evidence, 'Observed locally');
  const gated = applyPromptVerificationVerdictGate({ verdict: 'shipped', promptText: row().content, existingTerminalReason: row().terminal_reason });
  assert.equal(gated.checklist[0].provenance, 'operator');
  assert.equal(gated.checklist[0].checkedAt, 'recorded-time');
});

test('last answer clears only matching verification Needs You incident; failed answer remains flagged', t => {
  const { db, row } = fixture(t);
  recordVerificationAnswers(db, 1, [{ item: 'First check', status: 'fail' }], { provenance: 'operator', at: 'first' });
  assert.equal(db.prepare("SELECT cleared_at FROM autonomy_stall_incidents WHERE instance_key = 'q1:verification_unreported'").get().cleared_at, null);
  recordVerificationAnswers(db, 1, [{ item: 'Second check', status: 'not-run' }], { provenance: 'operator', at: 'last' });
  const contract = completionReportIntegrity(row()).verificationContract;
  assert.equal(contract.needsOperatorCount, 0);
  assert.equal(contract.state, 'verification_failed');
  assert.equal(contract.reviewRequired, true);
  assert.equal(db.prepare("SELECT cleared_at FROM autonomy_stall_incidents WHERE instance_key = 'q1:verification_unreported'").get().cleared_at, 'last');
  assert.equal(db.prepare("SELECT cleared_at FROM autonomy_stall_incidents WHERE instance_key = 'q9:verification_unreported'").get().cleared_at, null);
});

test('unrelated projects, unanswered agent reports, and already answered items cannot alter original evidence', t => {
  const { db, row } = fixture(t);
  const request = buildVerificationRequest(row());
  db.prepare('INSERT INTO prompts (id, project, content, metadata) VALUES (2, ?, ?, ?)').run('other', request.content, JSON.stringify(request.metadata));
  assert.equal(attachVerificationRunOutcomes(db, 2, { verification: 'PASS | First check | result: okay' }), null);
  db.prepare("UPDATE prompts SET project = 'orbit' WHERE id = 2").run();
  assert.equal(attachVerificationRunOutcomes(db, 2, { verification: 'PASS | First check' }), null);
  assert.equal(completionReportIntegrity(row()).verificationContract.answeredCount, 0);
});

test('agent reports cannot impersonate operator answers or manufacture verifying run links', () => {
  const result = evaluatePromptVerification({ promptText: '## Verification\n- Check', report: {
    verification: [{ item: 'Check', status: 'pass', evidence: 'Observed', provenance: 'operator', checkedBy: 'you', checkedAt: 'fake', verifyingRunId: 55 }],
  } });
  assert.equal(result.items[0].provenance, 'agent');
  assert.equal(result.items[0].checkedBy, undefined);
  assert.equal(result.items[0].verifyingRunId, undefined);
});

test('normal completion ingestion attaches outcomes, including a quoted run marker, to the original checklist', t => {
  const { db, row } = fixture(t);
  const item = '[run: npm test] Tests pass';
  const original = row();
  const reason = JSON.parse(original.terminal_reason);
  reason.evidence.verificationChecklist = [{ item, runnable: true, status: 'unreported', answered: false }];
  db.prepare('UPDATE prompts SET content = ?, terminal_reason = ? WHERE id = 1').run(`## Verification\n- ${item}`, JSON.stringify(reason));
  const request = buildVerificationRequest(row());
  db.prepare('INSERT INTO prompts (id, project, content, metadata) VALUES (2, ?, ?, ?)').run('orbit', request.content, JSON.stringify(request.metadata));
  for (const column of ['implementation_completeness', 'verification_status', 'missing_scope', 'delivery_status', 'completion_original_report', 'completion_dimension_evidence']) {
    db.exec(`ALTER TABLE prompts ADD COLUMN ${column} TEXT`);
  }
  persistCompletionDimensions(db, 2, { report: { status: 'Shipped', verification: `PASS | ${item} | command: npm test; result: all passed` } });
  const answer = completionReportIntegrity(row()).verificationContract.items[0];
  assert.equal(answer.answered, true);
  assert.equal(answer.provenance, 'agent');
  assert.equal(answer.verifyingRunId, 2);
});

test('both renderers remain collapsed and expose identical missing-item actions, operator copy, and agent links', () => {
  const ctx = vm.createContext({ Number, Set });
  vm.runInContext(readFileSync(new URL('../src/modules/verification-actions.js', import.meta.url), 'utf8'), ctx);
  ctx.esc = value => String(value || '');
  ctx.escJsAttr = ctx.esc;
  ctx._rpPipelineCardStateKey = item => String(item.queueRowId);
  ctx._rpVerificationContractOpen = new Set();
  ctx._openCompletionVerifications = new Set();
  for (const [file, name, end] of [['../src/modules/pipeline.js', '_rpVerificationContractHtml', 'function _rpSameCommitRef'],
    ['../src/dashboard.html', '_completionVerificationContractHtml', '// The queue\'s finalization report']]) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    const start = text.indexOf(`function ${name}(`);
    vm.runInContext(text.slice(start, text.indexOf(end, start)), ctx);
    const row = { project: 'orbit', queueRowId: 1, reportIntegrity: { verificationContract: { required: true,
      items: [{ item: 'Missing', status: 'unreported', answered: false },
        { item: 'Answered', status: 'pass', answered: true, provenance: 'operator' },
        { item: 'Agent', status: 'pass', answered: true, provenance: 'agent', verifyingRunId: 2 }] } } };
    const html = ctx[name](row, 'card');
    assert.match(html, /Ask an agent to verify/);
    assert.equal((html.match(/Mark as…/g) || []).length, 1);
    assert.match(html, /checked by you/);
    assert.match(html, /data-verification-provenance="operator"/);
    assert.match(html, /Verifying run q2/);
    assert.doesNotMatch(html, /<details[^>]* open/);
    row.reportIntegrity.verificationContract.items.shift();
    assert.doesNotMatch(ctx[name](row, 'card'), /Ask an agent to verify|Mark as…/);
  }
});
