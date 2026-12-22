// Failed-ship audit — re-audits TERMINAL failed queue rows whose work may have
// shipped anyway (2026-08-19: eleven blc rows killed by the marker-watcher OOM
// crash loop were honestly failed by dead-run recovery, yet their commits were
// verifiably integrated into canonical master; nothing re-audits a terminal
// row, so they stayed failed forever).
//
// FLAG-ONLY BY DESIGN. This module never writes verdict/status — auto-rewriting
// terminal verdicts is exactly the trust bug #5992 closed down to three
// sanctioned writers. A finding points the operator at the sanctioned manual
// correction path (POST /api/queue/:id/resolve-shipped) and nothing else.
//
// Batched by construction (needs-you reconciler precedent, 2026-08-08): git
// spawn count is a function of the number of projects with candidates, never
// the number of rows — one for-each-ref for every local branch tip, one
// batched rev-list containment query, plus a bounded number of
// patch-equivalence probes for cherry-picked twins. Never called from poll().

import { runGitInWorker } from './git-executor.js';
import { findCanonicalPatchEquivalent } from './canonical-patch-equivalence.js';
import { namedCommitCandidates, runBranchNamesFor, commitsMissingFrom } from './run-truth.js';

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
// Operator cap (2026-08-19): a failed row older than a week is history, not an
// actionable audit target. windowDays is clamped to this, never raised.
export const FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS = 7;
export const FAILED_SHIP_AUDIT_FINDING_KIND = 'failed_ship_audit_integrated';
// Patch-equivalence costs three git calls per probe; ancestry answers almost
// every real case, so the twin search is a bounded tail, not a second sweep.
const DEFAULT_PATCH_EQUIVALENCE_LIMIT = 10;

let _findings = [];

export function getFailedShipAuditFindings() {
  return _findings.map(finding => ({ ...finding }));
}

export function replaceFailedShipAuditFindings(findings = []) {
  _findings = Array.isArray(findings) ? findings.map(finding => ({ ...finding })) : [];
  return getFailedShipAuditFindings();
}

export function clearFailedShipAuditFindingsForTests() {
  _findings = [];
}

export function clampFailedShipAuditWindowDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS;
  return Math.min(FAILED_SHIP_AUDIT_MAX_WINDOW_DAYS, Math.max(1, Math.floor(days)));
}

/**
 * Terminal failed rows inside the audit window. The verdict column is the
 * canonical judgment post-#5992; rows predating the verdict migration fall
 * back to status. Rows without any named commit still qualify — a surviving
 * run branch (orbit/agy/q<id>-*) is discovered by name against the branch
 * list, so the SQL cannot pre-filter it away.
 */
export function collectFailedShipAuditCandidates(db, { windowDays, now = () => Date.now() } = {}) {
  const days = clampFailedShipAuditWindowDays(windowDays);
  const cutoff = new Date(now() - days * 86_400_000).toISOString();
  const hasRunCommits = (() => {
    try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_run_commits'").get()); }
    catch { return false; }
  })();
  const runBranchSelect = hasRunCommits
    ? `(SELECT run_branch FROM prompt_run_commits
         WHERE queue_row_id = prompts.id AND run_branch IS NOT NULL
         ORDER BY id DESC LIMIT 1) AS run_branch`
    : 'NULL AS run_branch';
  return db.prepare(`
    SELECT id, project, prompt_number, status, verdict, completed_at,
           commit_verified_hash, reported_commit_hash,
           run_commit_hash, integrated_commit_hash,
           terminal_reason, verdict_evidence,
           ${runBranchSelect}
      FROM prompts
     WHERE (verdict = 'failed' OR (verdict IS NULL AND status = 'failed'))
       AND completed_at IS NOT NULL
       AND completed_at >= ?
     ORDER BY project, id
  `).all(cutoff);
}

function canonicalRefForProject(project) {
  const branch = String(
    project?.settings?.worktree?.canonicalBranch || project?.canonicalBranch || '',
  ).trim() || 'master';
  return branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
}

function findingFor(row, canonicalRef, proof) {
  const shortProving = String(proof.provingCommit).slice(0, 8);
  const integratedNote = proof.integratedAs
    ? ` (integrated as ${String(proof.integratedAs).slice(0, 8)})`
    : '';
  return {
    kind: FAILED_SHIP_AUDIT_FINDING_KIND,
    project: row.project,
    promptNumber: row.prompt_number || null,
    queueRowId: Number(row.id),
    provingCommit: proof.provingCommit,
    integratedAs: proof.integratedAs || null,
    method: proof.method,
    sourceBranch: proof.sourceBranch || null,
    canonicalRef,
    recordedVerdict: row.verdict || row.status || null,
    reason: `Row q${row.id} is recorded failed, but commit ${shortProving}${integratedNote} is on ${canonicalRef}. If the work truly shipped, correct it with Resolve Shipped (POST /api/queue/${row.id}/resolve-shipped); Orbit will not rewrite a terminal verdict on its own.`,
    resolveShippedCommit: proof.integratedAs || proof.provingCommit,
    flaggedAt: new Date().toISOString(),
  };
}

/**
 * Audit candidate rows against each project's canonical branch. Returns
 * findings only; persisting/surfacing them is the caller's concern.
 */
export async function auditFailedShipCandidates({
  candidates = [],
  projects = {},
  runGit = runGitInWorker,
  findEquivalent = findCanonicalPatchEquivalent,
  patchEquivalenceLimit = DEFAULT_PATCH_EQUIVALENCE_LIMIT,
  timeoutMs = 15_000,
  log = () => {},
} = {}) {
  const byProject = new Map();
  for (const row of candidates) {
    const slug = String(row?.project || '').trim();
    if (!slug) continue;
    if (!byProject.has(slug)) byProject.set(slug, []);
    byProject.get(slug).push(row);
  }

  const findings = [];
  const spawns = { total: 0, byProject: {} };
  let equivalenceBudget = Math.max(0, Number(patchEquivalenceLimit) || 0);

  for (const [slug, rows] of byProject) {
    const project = projects?.[slug] || null;
    const projectRoot = project?.path || null;
    if (!projectRoot) {
      spawns.byProject[slug] = 0;
      continue;
    }
    const canonicalRef = canonicalRefForProject(project);
    let projectSpawns = 0;

    // 1 spawn: every local branch tip, covering orbit/agy/q<id>-* run branches
    // that no stored column ever named.
    const listed = await runGit(projectRoot, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads'], { timeout: timeoutMs });
    projectSpawns += 1;
    const tips = new Map();
    if (listed?.status === 0 || listed?.ok === true) {
      for (const line of String(listed.stdout || '').split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab < 1) continue;
        tips.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim().toLowerCase());
      }
    }
    const branchNames = [...tips.keys()];

    const perRow = rows.map(row => {
      const named = namedCommitCandidates(row);
      const branchTips = runBranchNamesFor(row, branchNames)
        .map(name => ({ branch: name, tip: tips.get(name) || null }))
        .filter(entry => COMMIT_RE.test(entry.tip || ''));
      const candidateCommits = [...new Set([...named, ...branchTips.map(entry => entry.tip)])];
      return { row, branchTips, candidateCommits };
    });

    const allCommits = [...new Set(perRow.flatMap(entry => entry.candidateCommits))];
    // 2 spawns: verify the ref, then one batched containment query answering
    // every commit any row in this project names.
    const missing = await commitsMissingFrom(runGit, projectRoot, allCommits, canonicalRef, timeoutMs);
    projectSpawns += allCommits.length ? 2 : 0;

    for (const { row, branchTips, candidateCommits } of perRow) {
      if (!candidateCommits.length || missing === null) continue;
      const contained = candidateCommits.find(commit => !missing.has(commit.toLowerCase()));
      if (contained) {
        const viaBranch = branchTips.find(entry => entry.tip === contained) || null;
        findings.push(findingFor(row, canonicalRef, {
          provingCommit: contained,
          method: 'canonical-ancestry',
          sourceBranch: viaBranch?.branch || null,
        }));
        continue;
      }
      // Ancestry said no for every candidate. The integration path may have
      // cherry-picked the run commit — patch identity sees that twin, hash
      // ancestry cannot (#6312). Bounded: one probe per row, budgeted per sweep.
      if (equivalenceBudget <= 0) continue;
      const probe = candidateCommits[0];
      equivalenceBudget -= 1;
      projectSpawns += 3;
      const integratedAs = await findEquivalent(projectRoot, probe, canonicalRef);
      if (integratedAs) {
        findings.push(findingFor(row, canonicalRef, {
          provingCommit: probe,
          integratedAs,
          method: 'patch-equivalence',
          sourceBranch: branchTips.find(entry => entry.tip === probe)?.branch || null,
        }));
      }
    }

    spawns.byProject[slug] = projectSpawns;
    spawns.total += projectSpawns;
    log(`[failed-ship-audit] ${slug}: audited ${rows.length} failed row(s) with ${projectSpawns} git spawn(s)`);
  }

  return { findings, spawns, evaluatedCount: candidates.length };
}

/** Collect + audit + publish findings to the in-memory store. */
export async function runFailedShipAudit({
  db,
  projects = {},
  windowDays,
  runGit = runGitInWorker,
  findEquivalent = findCanonicalPatchEquivalent,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!db) throw new Error('runFailedShipAudit requires a database');
  const candidates = collectFailedShipAuditCandidates(db, { windowDays, now });
  const result = await auditFailedShipCandidates({ candidates, projects, runGit, findEquivalent, log });
  replaceFailedShipAuditFindings(result.findings);
  return { ...result, windowDays: clampFailedShipAuditWindowDays(windowDays) };
}
