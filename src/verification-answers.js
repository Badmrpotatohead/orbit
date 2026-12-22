import { completionReportIntegrity, evaluatePromptVerification } from './completion-report-integrity.js';

function object(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

export function unansweredVerification(row) {
  return completionReportIntegrity(row).verificationContract?.items.filter(item => !item.answered) || [];
}

export function buildVerificationRequest(row) {
  const items = unansweredVerification(row);
  if (!items.length) throw new Error('No unanswered verification items remain.');
  const commits = [...new Set([row.integrated_commit_hash, row.commit_verified_hash, row.reported_commit_hash,
    object(row.terminal_reason).evidence?.commit].filter(Boolean))];
  return {
    content: [`[${row.project}] Prompt #NEXT — Verify unanswered checks for #${row.prompt_number || row.id}`,
      'complexity: low', 'audit: false', 'expected_outcome: none', '', '## Context',
      `Original queue row: q${row.id}. Implementation commits: ${commits.join(', ') || 'No commit recorded'}.`,
      '', '## Task', 'Change no code and make no commits. Run exactly the checks below against the referenced implementation. Report one PASS, FAIL or NOT-RUN per item, in order, with command and observed evidence (or a concrete NOT-RUN reason). Do not infer success from the original report.',
      // Quote run markers so this read-only agent performs the check itself;
      // the normalized ledger still keys to the exact original item.
      '', '## Verification', ...items.map(item => `- ${item.runnable ? `\`${item.item}\`` : item.item}`)].join('\n'),
    metadata: { verificationTarget: { queueRowId: Number(row.id), project: row.project, commits, items: items.map(item => item.item) } },
  };
}

export function recordVerificationAnswers(db, id, answers, { provenance, actor = 'dashboard-operator', verifyingRunId = null, at = new Date().toISOString() } = {}) {
  if (!['operator', 'agent'].includes(provenance)) throw new Error('Invalid answer provenance.');
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id));
    if (!row) throw new Error('Queue row not found.');
    const contract = completionReportIntegrity(row).verificationContract;
    if (!contract?.items?.length) throw new Error('No verification checklist available.');
    const items = contract.items.map(item => ({ ...item }));
    let changed = 0;
    for (const answer of answers) {
      const item = items.find(candidate => candidate.item === answer.item && !candidate.answered);
      if (!item) continue; // Another answer wins; never overwrite answered evidence.
      if (!['pass', 'fail', 'not-run'].includes(answer.status)) throw new Error('Invalid verification outcome.');
      const note = String(answer.evidence || '').trim();
      if (provenance !== 'operator' && !note) continue;
      Object.assign(item, { status: answer.status, answered: true,
        evidence: note || (answer.status === 'not-run' ? 'Skipped by you' : `${answer.status === 'pass' ? 'Passed' : 'Failed'} by you`),
        provenance, checkedBy: actor, checkedAt: at, ...(verifyingRunId ? { verifyingRunId } : {}) });
      changed++;
    }
    if (!changed) return { ok: false, error: 'Item already answered or no valid outcomes supplied.' };
    const missing = items.some(item => !item.answered);
    const failed = items.some(item => item.answered && ['fail', 'timeout', 'spawn-failure', 'queue-starvation'].includes(item.status));
    const state = failed ? 'verification_failed' : missing ? 'verification_unreported'
      : items.some(item => item.status === 'not-run') ? 'verification_reported' : 'verification_passed';
    const reason = object(row.terminal_reason);
    reason.evidence = { ...reason.evidence, verificationChecklist: items, verificationComplete: !missing,
      verificationState: state, verificationReviewRequired: failed || missing, verificationAccepted: false };
    // Retire the legacy verification terminal headline without changing the Git verdict.
    if (!missing && !failed && ['VERIFICATION_UNREPORTED', 'VERIFICATION_FAILED'].includes(reason.state)) {
      reason.state = reason.evidence.canonicalVerdict?.terminalState || (row.verdict === 'shipped' ? 'SHIPPED' : 'COMPLETED');
      reason.headline = 'Verification answered';
    }
    db.prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ?').run(JSON.stringify(reason), row.id);
    if (!missing) {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'autonomy_stall_incidents'").get();
      if (table) db.prepare("UPDATE autonomy_stall_incidents SET cleared_at = ? WHERE condition_id = 'verification-unreported' AND instance_key = ? AND cleared_at IS NULL")
        .run(at, `q${row.id}:verification_unreported`);
    }
    return { ok: true, queueRowId: row.id, project: row.project, verificationState: state, items };
  })();
}

export function attachVerificationRunOutcomes(db, runId, report, rawReport = '') {
  const run = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(runId));
  const target = object(run?.metadata).verificationTarget;
  if (!target || !Array.isArray(target.items) || target.project !== run.project || Number(target.queueRowId) === Number(runId)) return null;
  const original = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(target.queueRowId));
  if (!original || original.project !== run.project) return null;
  if (!unansweredVerification(original).length) return null;
  const evaluation = evaluatePromptVerification({ promptText: run.content, report, rawReport });
  const answers = evaluation.items.filter(item => item.answered).flatMap(answer => {
    const item = target.items.find(candidate => candidate === answer.item || `\`${candidate}\`` === answer.item);
    return item ? [{ ...answer, item }] : [];
  });
  if (!answers.length) return null;
  return recordVerificationAnswers(db, original.id, answers, { provenance: 'agent', actor: `run:q${runId}`, verifyingRunId: Number(runId) });
}
