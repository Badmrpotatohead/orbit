// The verdict-heal split: rows whose stored report_status cannot be read as a
// status at all.
//
// This healer was built when report_status was a mirror of the verdict, so any
// disagreement between the two meant corrupt data. As of 2026-08-29 it is not:
// report_status records what the AGENT reported and no grader rewrites it
// (Chris's decision, §1.4). A row that reports Shipped and grades partial is
// now the ordinary, honest shape of a demoted row -- round 7 produced seven of
// them in one batch. Sweeping those would re-decide every honestly demoted row
// from git reachability, which is the lying-verdict class this program exists
// to remove, pointed the other way.
//
// What remains genuinely broken, and all this now selects, is a stored
// report_status that is not a recognizable status: legacy blobs and truncated
// writes. Disagreement is evidence; unreadable data is corruption.
import { spawnSync } from './instrumented-child-process.js';
import { existsSync } from 'node:fs';

import { getProject } from './config.js';
import { isChoreCommit, parsePromptNumber } from './completion-projection.js';

const STATUS_VERDICT_SQL = `CASE LOWER(TRIM(status))
  WHEN 'completed' THEN 'shipped'
  WHEN 'shipped' THEN 'shipped'
  WHEN 'partial' THEN 'partial'
  WHEN 'failed' THEN 'failed'
  ELSE NULL END`;
const REPORT_VERDICT_SQL = `CASE
  WHEN LENGTH(report_status) > 32 THEN NULL
  ELSE CASE LOWER(TRIM(report_status))
    WHEN 'completed' THEN 'shipped'
    WHEN 'shipped' THEN 'shipped'
    WHEN 'partial' THEN 'partial'
    WHEN 'failed' THEN 'failed'
    ELSE NULL END
  END`;

export const VERDICT_HEAL_CANDIDATE_SQL = `
  SELECT id, project, prompt_number, status, report_status, terminal_reason,
         commit_verified_hash, reported_commit_hash, push_confirmed_at,
         error, stderr, verdict,
         ${STATUS_VERDICT_SQL} AS normalized_status,
         ${REPORT_VERDICT_SQL} AS normalized_report_status
    FROM prompts
   WHERE report_status IS NOT NULL
     AND ${REPORT_VERDICT_SQL} IS NULL
   ORDER BY project, CAST(prompt_number AS INTEGER), prompt_number, id
`;

function normalizeVerdictValue(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'shipped' || normalized === 'completed') return 'shipped';
  if (normalized === 'partial') return 'partial';
  if (normalized === 'failed') return 'failed';
  return null;
}

function promptNumberKey(value) {
  return String(value || '').replace(/^#/, '').trim().toLowerCase();
}

function runGit(repoPath, args) {
  const result = spawnSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return '';
  return String(result.stdout || '');
}

export function createGitEvidenceResolver() {
  const commitsByRepo = new Map();

  return (row, repoPath) => {
    if (!repoPath || !existsSync(repoPath)) return null;
    let repoEvidence = commitsByRepo.get(repoPath);
    if (!repoEvidence) {
      const commitsByPrompt = new Map();
      const canonicalTip = runGit(repoPath, ['rev-parse', 'HEAD']).trim();
      const output = runGit(repoPath, ['log', 'HEAD', '--format=%H%x09%s']);
      for (const line of output.split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const hash = line.slice(0, tab).trim();
        const subject = line.slice(tab + 1).trim();
        const number = parsePromptNumber(subject);
        if (!hash || !number || isChoreCommit(subject) || commitsByPrompt.has(number)) continue;
        commitsByPrompt.set(number, { hash, subject });
      }
      const remoteHashes = new Set(runGit(repoPath, ['log', '--remotes', '--format=%H'])
        .split(/\r?\n/).map(value => value.trim().toLowerCase()).filter(Boolean));
      repoEvidence = { commitsByPrompt, canonicalTip, remoteHashes };
      commitsByRepo.set(repoPath, repoEvidence);
    }

    const commit = repoEvidence.commitsByPrompt.get(promptNumberKey(row.prompt_number));
    if (!commit) return null;
    return {
      hash: commit.hash,
      shortHash: commit.hash.slice(0, 7),
      subject: commit.subject,
      remoteReachable: repoEvidence.remoteHashes.has(commit.hash.toLowerCase()),
      canonicalTip: repoEvidence.canonicalTip,
      reachableFromHead: true,
    };
  };
}

export function defaultProjectPathResolver(projectSlug) {
  return getProject(projectSlug)?.path || null;
}

export function collectVerdictHealCandidates(db) {
  return db.prepare(VERDICT_HEAL_CANDIDATE_SQL).all().map(row => ({
    ...row,
    contradictionClass: row.normalized_report_status == null
      ? `${String(row.status || '(null)').trim()} / blob`
      : `${String(row.status || '(null)').trim()} / ${String(row.report_status || '(null)').trim()}`,
    blob: row.normalized_report_status == null,
  }));
}

export function resolveVerdictHealCandidate(row, {
  projectPathResolver = defaultProjectPathResolver,
  gitEvidenceResolver = createGitEvidenceResolver(),
} = {}) {
  const repoPath = projectPathResolver(row.project, row);
  const git = gitEvidenceResolver(row, repoPath);
  if (!/^[0-9a-f]{40,64}$/i.test(String(git?.hash || ''))
      || !/^[0-9a-f]{40,64}$/i.test(String(git?.canonicalTip || ''))
      || git?.reachableFromHead !== true) {
    return {
      verdict: null,
      evidence: 'git_unproven',
      source: null,
      git: null,
      repoPath,
      proven: false,
    };
  }

  return {
    verdict: git.remoteReachable ? 'shipped' : 'partial',
    evidence: `${git.remoteReachable ? 'git' : 'git_local'}:${git.shortHash || String(git.hash).slice(0, 7)}`,
    source: 'git_commit',
    git,
    repoPath,
    proven: true,
  };
}

function ensureHealSchema(db) {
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

function withTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn)();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

function isStillCandidate(row, normalizeVerdict) {
  if (!row || row.report_status == null) return false;
  return normalizeVerdict(row.report_status) == null;
}

export function verdictHealClassCounts(rows) {
  const counts = {};
  for (const row of rows) counts[row.contradictionClass] = (counts[row.contradictionClass] || 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

export function verdictHealSamples(rows, perClass = 3) {
  const bounded = Math.max(1, Math.min(20, Number(perClass) || 3));
  const counts = new Map();
  return rows.filter(row => {
    const seen = counts.get(row.contradictionClass) || 0;
    counts.set(row.contradictionClass, seen + 1);
    return seen < bounded;
  });
}

function unresolvedVerdictHealFinding(row) {
  return {
    kind: 'verdict_split_unproved',
    project: row.project || null,
    promptNumber: row.prompt_number || null,
    queueRowId: row.id || null,
    reason: 'Verdict fields disagree, but Git cannot prove which persisted side is correct. Orbit refused to heal it.',
    recordedStatus: row.status || null,
    recordedReportStatus: row.report_status || null,
    recordedVerdict: row.verdict || null,
    contradictionClass: row.contradictionClass,
  };
}

function declinedVerdictHealFinding(row, reason) {
  return {
    kind: 'verdict_split_writer_declined',
    project: row.project || null,
    promptNumber: row.prompt_number || null,
    queueRowId: row.id || null,
    reason,
    recordedStatus: row.status || null,
    recordedReportStatus: row.report_status || null,
    recordedVerdict: row.verdict || null,
    contradictionClass: row.contradictionClass,
  };
}

function verdictHealWriteOptions(row, resolution, healedAt) {
  const commit = String(resolution.git.hash);
  const shipped = resolution.verdict === 'shipped';
  const terminalReason = {
    state: shipped ? 'SHIPPED' : 'COMMITTED_LOCAL_UNPUSHED',
    headline: shipped
      ? `Git proves prompt #${row.prompt_number || '?'} shipped at ${commit.slice(0, 8)}.`
      : `Git proves prompt #${row.prompt_number || '?'} is committed locally at ${commit.slice(0, 8)}.`,
    evidence: { writer: 'verdict-split-healer', commit },
  };
  if (shipped && /^[0-9a-f]{40,64}$/i.test(String(resolution.git.canonicalTip || ''))) {
    const canonicalTip = String(resolution.git.canonicalTip);
    const canonicalVerdict = {
      terminalState: 'SHIPPED',
      commitEvidence: { commit, attributed: true, reachable: true, hash: commit },
    };
    const gitTruthVerification = {
      projectRoot: resolution.repoPath,
      canonicalRef: 'HEAD',
      attribution: { proven: true, queueRowId: Number(row.id), promptNumber: row.prompt_number },
      fullHashReachability: { hash: commit, reachable: true },
      canonicalTip,
      candidateSource: 'verdict-split-healer',
      verifiedAt: healedAt,
    };
    return {
      source: 'git_truth_reconciler',
      evidence: { writer: 'verdict-split-healer', commit, gitTruthVerification, canonicalVerdict },
      terminalReason,
      correctionReason: 'canonical_git_contradiction',
      correction: {
        key: `${row.id}:canonical_git_contradiction:${commit}:${canonicalTip}`,
        oldVerdict: row.verdict || row.status,
        newVerdict: 'shipped',
        expectedPreviousVerdict: normalizeVerdictValue(row.verdict || row.status)
          || row.verdict || row.status,
        message: `Verdict split healer proved ${commit} is on canonical HEAD.`,
      },
    };
  }
  return {
    source: 'git_commit',
    evidence: { writer: 'verdict-split-healer', commit },
    terminalReason,
    correctionReason: 'late_commit_attribution',
  };
}

export function formatVerdictHealTable(rows) {
  const header = ['row_id', 'project', 'prompt', 'class', 'resolved', 'evidence'];
  const lines = [header.join('\t')];
  for (const row of rows) {
    lines.push([
      row.id,
      row.project,
      row.prompt_number ?? '',
      row.contradictionClass,
      row.resolution?.verdict || '',
      row.resolution?.evidence || '',
    ].map(value => String(value).replace(/[\t\r\n]+/g, ' ')).join('\t'));
  }
  return lines.join('\n');
}

export function healVerdictSplit({
  db,
  setVerdict,
  normalizeVerdict = normalizeVerdictValue,
  dryRun = true,
  limit = null,
  projectPathResolver = defaultProjectPathResolver,
  gitEvidenceResolver = createGitEvidenceResolver(),
  now = () => new Date().toISOString(),
} = {}) {
  if (!db) throw new Error('healVerdictSplit requires a database');
  if (!dryRun && typeof setVerdict !== 'function') throw new Error('healVerdictSplit requires setVerdict for writes');
  const boundedLimit = limit == null ? null : Number(limit);
  if (boundedLimit != null && (!Number.isSafeInteger(boundedLimit) || boundedLimit <= 0)) {
    throw new Error('healVerdictSplit limit must be a positive integer');
  }
  if (!dryRun && boundedLimit == null) {
    throw new Error('healVerdictSplit requires a positive limit for writes');
  }
  if (!dryRun) ensureHealSchema(db);

  const candidates = collectVerdictHealCandidates(db).map(row => ({
    ...row,
    resolution: resolveVerdictHealCandidate(row, { projectPathResolver, gitEvidenceResolver }),
  }));
  const classCounts = verdictHealClassCounts(candidates);
  const samples = verdictHealSamples(candidates);
  const unresolved = candidates.filter(row => !row.resolution.proven).map(unresolvedVerdictHealFinding);
  if (dryRun) {
    return {
      candidates,
      samples,
      unresolved,
      healed: [],
      classCounts,
      healedCount: 0,
      evaluatedCount: candidates.length,
    };
  }

  const healed = [];
  const selectedCandidates = boundedLimit == null ? candidates : candidates.slice(0, boundedLimit);
  for (const candidate of selectedCandidates) {
    if (!candidate.resolution.proven) continue;
    const applied = withTransaction(db, () => {
      const current = db.prepare(`
        SELECT id, project, prompt_number, status, report_status, terminal_reason,
               commit_verified_hash, reported_commit_hash, push_confirmed_at,
               error, stderr, verdict
          FROM prompts WHERE id = ?
      `).get(candidate.id);
      if (!isStillCandidate(current, normalizeVerdict)) return null;

      const normalizedStatus = normalizeVerdict(current.status);
      const normalizedReport = normalizeVerdict(current.report_status);
      const row = {
        ...current,
        normalized_status: normalizedStatus,
        normalized_report_status: normalizedReport,
        contradictionClass: normalizedReport == null
          ? `${String(current.status || '(null)').trim()} / blob`
          : `${String(current.status || '(null)').trim()} / ${String(current.report_status || '(null)').trim()}`,
        blob: normalizedReport == null,
      };
      const resolution = resolveVerdictHealCandidate(row, { projectPathResolver, gitEvidenceResolver });
      if (!resolution.proven || !resolution.git?.hash) return null;
      const healedAt = now();
      db.prepare(`
        INSERT INTO prompt_verdict_heal_audit
          (prompt_row_id, project, prompt_number, old_status, old_report_status,
           old_terminal_reason, contradiction_class, resolved_verdict, evidence, healed_at,
           proving_commit_sha, heal_source, applied, failure_detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verdict-split-healer', 0, NULL)
        ON CONFLICT(prompt_row_id) DO UPDATE SET
          old_status = excluded.old_status,
          old_report_status = excluded.old_report_status,
          old_terminal_reason = excluded.old_terminal_reason,
          contradiction_class = excluded.contradiction_class,
          resolved_verdict = excluded.resolved_verdict,
          evidence = excluded.evidence,
          healed_at = excluded.healed_at,
          proving_commit_sha = excluded.proving_commit_sha,
          heal_source = excluded.heal_source,
          applied = 0,
          failure_detail = NULL
      `).run(
        row.id, row.project, row.prompt_number, row.status, row.report_status,
        row.terminal_reason, row.contradictionClass, resolution.verdict, resolution.evidence, healedAt,
        resolution.git.hash,
      );

      // The stored report_status is unreadable -- that is the entire reason
      // this row is a candidate. Clearing it here is the repair, and it is what
      // lets the canonical writer supply the derived value: applyCanonicalVerdict
      // COALESCEs report_status so it never overwrites an agent's report, and a
      // corrupt blob is not an agent's report. Both statements share this
      // transaction, so a refused write rolls the clear back with it.
      db.prepare('UPDATE prompts SET report_status = NULL WHERE id = ?').run(row.id);
      const verdictWrite = setVerdict(row.id, resolution.verdict, {
        ...verdictHealWriteOptions(row, resolution, healedAt),
        error: row.error,
        stderr: row.stderr,
      });
      const after = db.prepare('SELECT verdict, status, report_status FROM prompts WHERE id = ?').get(row.id);
      const expectedStatus = resolution.verdict === 'shipped' ? 'completed' : resolution.verdict;
      const expectedReport = resolution.verdict === 'shipped' ? 'Shipped'
        : resolution.verdict === 'partial' ? 'Partial' : 'Failed';
      if (verdictWrite?.rejected === true) {
        // A refusal is a supported writer outcome, but it must be a true no-op.
        // If a purported refusal changed any canonical field, preserve the hard
        // consistency failure instead of misclassifying a partial write.
        // The cleared blob is this transaction's own doing, not the writer's,
        // so a true no-op refusal leaves report_status NULL here.
        if (after?.verdict !== row.verdict
            || after?.status !== row.status
            || after?.report_status !== null) {
          const writeDetail = verdictWrite.reason ? ` (${verdictWrite.reason})` : '';
          throw new Error(`setVerdict did not leave q${row.id} mutually consistent${writeDetail}`);
        }
        const reason = verdictWrite.reason || 'canonical-verdict-writer-declined';
        db.prepare(`UPDATE prompt_verdict_heal_audit
          SET applied = 0, failure_detail = ? WHERE prompt_row_id = ?`).run(reason, row.id);
        return { outcome: 'unresolved', finding: declinedVerdictHealFinding(row, reason) };
      }
      if (after?.verdict !== resolution.verdict
          || after?.status !== expectedStatus
          || after?.report_status !== expectedReport) {
        const writeDetail = verdictWrite?.reason ? ` (${verdictWrite.reason})` : '';
        throw new Error(`setVerdict did not leave q${row.id} mutually consistent${writeDetail}`);
      }
      db.prepare(`UPDATE prompt_verdict_heal_audit
        SET applied = 1, failure_detail = NULL WHERE prompt_row_id = ?`).run(row.id);
      return { outcome: 'healed', row: { ...row, resolution, healedAt } };
    });
    if (applied?.outcome === 'healed') healed.push(applied.row);
    else if (applied?.outcome === 'unresolved') unresolved.push(applied.finding);
  }

  return {
    candidates,
    samples,
    unresolved,
    healed,
    classCounts,
    healedCount: healed.length,
    evaluatedCount: selectedCandidates.length,
  };
}
