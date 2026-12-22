import { runGitInWorker } from './git-executor.js';
import { findCanonicalPatchEquivalent } from './canonical-patch-equivalence.js';

let unresolvedFindings = [];

function canonicalPromptLabel(value) {
  const match = String(value ?? '').trim().toLowerCase().replace(/^#/, '').match(/^(\d+)([a-z]*)$/);
  if (!match) return String(value ?? '').trim().toLowerCase().replace(/^#/, '');
  return `${Number(match[1])}${match[2]}`;
}

function ensureProofAuditSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_verdict_heal_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_row_id INTEGER NOT NULL UNIQUE,
      project TEXT NOT NULL,
      prompt_number TEXT,
      old_status TEXT,
      old_report_status TEXT,
      old_terminal_reason TEXT,
      contradiction_class TEXT NOT NULL,
      resolved_verdict TEXT NOT NULL,
      evidence TEXT NOT NULL,
      healed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_verdict_heal_audit_number
      ON prompt_verdict_heal_audit(project, prompt_number);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(prompt_verdict_heal_audit)').all().map(column => column.name));
  if (!columns.has('proving_commit_sha')) db.exec('ALTER TABLE prompt_verdict_heal_audit ADD COLUMN proving_commit_sha TEXT');
  if (!columns.has('heal_source')) db.exec('ALTER TABLE prompt_verdict_heal_audit ADD COLUMN heal_source TEXT');
  if (!columns.has('applied')) db.exec('ALTER TABLE prompt_verdict_heal_audit ADD COLUMN applied INTEGER NOT NULL DEFAULT 1');
  if (!columns.has('failure_detail')) db.exec('ALTER TABLE prompt_verdict_heal_audit ADD COLUMN failure_detail TEXT');
}

function normalizeFindings(findings) {
  return {
    falseFails: Array.isArray(findings?.falseFails) ? findings.falseFails : [],
    ghosts: Array.isArray(findings?.ghosts) ? findings.ghosts : [],
    statusDesyncs: Array.isArray(findings?.statusDesyncs) ? findings.statusDesyncs : [],
  };
}

function unresolvedFalseFail(finding, reason, extra = {}) {
  return {
    kind: 'false_fail_unproved',
    project: finding.project || null,
    promptNumber: finding.number || finding.promptNumber || null,
    queueRowId: extra.queueRowId || null,
    reason,
    recordedStatus: finding.status || null,
    candidateCommits: (finding.taggedCommits || []).map(commit => commit?.hash).filter(Boolean),
    ...extra,
  };
}

async function provingCommitForFinding(finding, projectPath, runGit) {
  for (const candidate of Array.isArray(finding?.taggedCommits) ? finding.taggedCommits : []) {
    const sha = String(candidate?.hash || '').trim();
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) continue;
    try {
      const tipResult = await runGit(projectPath, ['rev-parse', 'HEAD'], {
        timeout: 8_000,
        label: 'verdict-integrity-canonical-tip',
        discardStderr: true,
      });
      const canonicalTip = tipResult.status === 0 ? String(tipResult.stdout || '').trim() : '';
      if (!/^[0-9a-f]{40,64}$/i.test(canonicalTip)) continue;
      const result = await runGit(projectPath, ['merge-base', '--is-ancestor', sha, canonicalTip], {
        timeout: 10_000,
        label: 'verdict-integrity-prove-head',
        discardStdout: true,
        discardStderr: true,
      });
      if (result.status === 0) return { sha, canonicalTip };
      // The run commit may have been cherry-picked by the integration path.
      // Hash ancestry cannot see that twin, while patch identity can.
      const integratedAs = await findCanonicalPatchEquivalent(projectPath, sha, 'HEAD');
      if (integratedAs) return { sha, canonicalTip, integratedAs };
    } catch {
      // A failed proof is unresolved, never permission to heal.
    }
  }
  return null;
}

function matchingPromptRows(db, finding) {
  const label = canonicalPromptLabel(finding.number || finding.promptNumber);
  return db.prepare(`SELECT id, project, prompt_number, status, report_status, terminal_reason, verdict
    FROM prompts WHERE project = ? AND prompt_number IS NOT NULL ORDER BY id DESC`).all(finding.project)
    .filter(row => canonicalPromptLabel(row.prompt_number) === label);
}

export function getVerdictIntegrityNeedsYouFindings() {
  return unresolvedFindings.map(finding => ({ ...finding }));
}

export function replaceVerdictIntegrityNeedsYouFindings(findings = []) {
  unresolvedFindings = Array.isArray(findings) ? findings.map(finding => ({ ...finding })) : [];
  return getVerdictIntegrityNeedsYouFindings();
}

export function clearVerdictIntegrityNeedsYouFindingsForTests() {
  unresolvedFindings = [];
}

export async function reconcileScheduledVerdictIntegrity({
  db,
  setVerdict,
  findings,
  projectPathResolver = () => null,
  runGit = runGitInWorker,
  now = () => new Date().toISOString(),
  logger = () => {},
} = {}) {
  if (!db) throw new Error('reconcileScheduledVerdictIntegrity requires a database');
  if (typeof setVerdict !== 'function') throw new Error('reconcileScheduledVerdictIntegrity requires setVerdict');
  const normalized = normalizeFindings(findings);
  ensureProofAuditSchema(db);
  const healed = [];
  const unresolved = [];

  for (const finding of normalized.falseFails) {
    const rows = matchingPromptRows(db, finding);
    if (rows.some(row => row.status === 'completed' && row.verdict === 'shipped')) continue;
    const candidateRows = rows.filter(row => ['failed', 'partial'].includes(row.status) || ['failed', 'partial'].includes(row.verdict));
    if (candidateRows.length !== 1) {
      unresolved.push(unresolvedFalseFail(
        finding,
        candidateRows.length === 0
          ? 'The scanner found a possible false failure, but no matching failed queue row can be changed safely.'
          : `The scanner found ${candidateRows.length} matching failed queue rows; Orbit refused to guess which row to heal.`,
      ));
      continue;
    }
    const row = candidateRows[0];
    const projectPath = finding.projectPath || projectPathResolver(finding.project);
    if (!projectPath) {
      unresolved.push(unresolvedFalseFail(finding, 'The project checkout could not be resolved, so Git proof was unavailable.', { queueRowId: row.id }));
      continue;
    }
    const proof = await provingCommitForFinding(finding, projectPath, runGit);
    if (!proof) {
      unresolved.push(unresolvedFalseFail(
        finding,
        'Tagged work was found, but no candidate commit is an ancestor of canonical HEAD. Orbit refused to heal it.',
        { queueRowId: row.id },
      ));
      continue;
    }
    const { sha: provingCommitSha, canonicalTip, integratedAs = null } = proof;

    const healedAt = now();
    const canonicalVerdict = {
      terminalState: 'SHIPPED',
      commitEvidence: { commit: integratedAs || provingCommitSha, attributed: true, reachable: true, hash: integratedAs || provingCommitSha, ...(integratedAs ? { integratedAs, runCommit: provingCommitSha } : {}) },
    };
    const gitTruthVerification = {
      projectRoot: projectPath,
      canonicalRef: 'HEAD',
      attribution: { proven: true, queueRowId: Number(row.id), promptNumber: row.prompt_number },
      fullHashReachability: { hash: integratedAs || provingCommitSha, reachable: true },
      ...(integratedAs ? { patchEquivalence: { runCommit: provingCommitSha, integratedAs, proven: true } } : {}),
      canonicalTip,
      candidateSource: 'verdict-integrity-scan',
      verifiedAt: healedAt,
    };
    const terminalReason = {
      state: 'SHIPPED',
      headline: `Git proves prompt #${row.prompt_number} is present on canonical HEAD.`,
      evidence: { commit: provingCommitSha, writer: 'scheduled-verdict-integrity', canonicalVerdict, ...(integratedAs ? { integratedAs } : {}) },
    };
    const evidence = JSON.stringify({ commit: provingCommitSha, writer: 'scheduled-verdict-integrity' });
    try {
      // Persist the proof before the verdict write. If the process stops between
      // these two statements, `applied=0` says exactly what remains to reconcile.
      db.prepare(`INSERT INTO prompt_verdict_heal_audit
        (prompt_row_id, project, prompt_number, old_status, old_report_status,
         old_terminal_reason, contradiction_class, resolved_verdict, evidence, healed_at,
         proving_commit_sha, heal_source, applied, failure_detail)
        VALUES (?, ?, ?, ?, ?, ?, 'scheduled_false_fail', 'shipped', ?, ?, ?, 'scheduled-verdict-integrity', 0, NULL)
        ON CONFLICT(prompt_row_id) DO UPDATE SET
          resolved_verdict = excluded.resolved_verdict,
          evidence = excluded.evidence,
          healed_at = excluded.healed_at,
          proving_commit_sha = excluded.proving_commit_sha,
          heal_source = excluded.heal_source,
          applied = 0,
          failure_detail = NULL`).run(
        row.id, row.project, row.prompt_number, row.status, row.report_status,
        row.terminal_reason, evidence, healedAt, provingCommitSha,
      );
      const writeResult = setVerdict(row.id, 'shipped', {
        source: 'git_truth_reconciler',
        evidence: {
          writer: 'scheduled-verdict-integrity',
          commit: provingCommitSha,
          gitTruthVerification,
          canonicalVerdict,
        },
        terminalReason,
        correctionReason: 'canonical_git_contradiction',
        correction: {
          key: `${row.id}:canonical_git_contradiction:${provingCommitSha}:${canonicalTip}`,
          oldVerdict: row.verdict || row.status,
          newVerdict: 'shipped',
          expectedPreviousVerdict: row.verdict || row.status,
          message: `Verdict integrity proved ${provingCommitSha} is on canonical HEAD.`,
        },
      });
      const after = db.prepare('SELECT status, verdict, report_status FROM prompts WHERE id = ?').get(row.id);
      const accepted = after?.status === 'completed' && after?.verdict === 'shipped';
      if (!accepted) throw new Error(`canonical verdict writer did not accept the repair (${writeResult?.reason || JSON.stringify(writeResult || null)})`);
      db.prepare(`UPDATE prompt_verdict_heal_audit
        SET applied = 1, failure_detail = NULL, healed_at = ? WHERE prompt_row_id = ?`).run(healedAt, row.id);
      healed.push({ project: row.project, promptNumber: row.prompt_number, queueRowId: row.id, provingCommitSha });
    } catch (error) {
      try {
        db.prepare('UPDATE prompt_verdict_heal_audit SET failure_detail = ? WHERE prompt_row_id = ?')
          .run(String(error?.message || error), row.id);
      } catch { /* the original failure is the actionable evidence */ }
      unresolved.push(unresolvedFalseFail(
        finding,
        `Git proof was found at ${provingCommitSha}, but the canonical verdict update failed: ${error?.message || error}`,
        { queueRowId: row.id, provingCommitSha },
      ));
      logger(`[verdict-integrity] q${row.id} proof-only heal failed: ${error?.message || error}`);
    }
  }

  for (const finding of normalized.ghosts) {
    unresolved.push({
      kind: 'ghost_shipped_entry',
      project: finding.project || null,
      promptNumber: finding.number || null,
      queueRowId: null,
      reason: `Completion history says SHIPPED, but recorded commit ${finding.commit || 'unknown'} does not exist in the project repository.`,
      recordedCommit: finding.commit || null,
    });
  }
  for (const finding of normalized.statusDesyncs) {
    unresolved.push({
      kind: 'status_desync',
      project: finding.project || null,
      promptNumber: finding.promptNumber || null,
      queueRowId: finding.queueRowId || null,
      reason: `Queue status ${finding.status || 'unknown'} contradicts terminal evidence ${finding.terminalReasonState || 'unknown'}; no canonical Git proof was available for automatic repair.`,
      terminalReasonCommit: finding.terminalReasonCommit || null,
    });
  }

  unresolvedFindings = unresolved;
  return { healed, healedCount: healed.length, unresolved, unresolvedCount: unresolved.length };
}
