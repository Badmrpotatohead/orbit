// Proof-only reconciliation for terminal rows whose labels lag canonical Git
// truth. This module never fetches, pushes, checks out, or mutates a ref: all
// Git commands are read-only and every database write is guarded by positive
// containment evidence.

import { existsSync } from 'node:fs';

import { promptCommitSubjectScanRegex } from './git-truth-reconciler.js';

const ATTRIBUTED_COMMIT_COLUMNS = Object.freeze([
  'integrated_commit_hash',
  'commit_verified_hash',
  'reported_commit_hash',
  'run_commit_hash',
]);

export const CANONICAL_CONTAINMENT_TERMINAL_STATUSES = Object.freeze([
  'completed',
  'partial',
  'failed',
  'evidence_incomplete',
  'evidence_conflict',
  'failed_setup',
  'launch_failed',
  'guard_dead',
  'cancelled',
  'superseded',
  'replaced',
  'cleared_error',
  'needs_input',
  'stuck',
  'timeout',
  'failed_to_cancel',
  'detachment_failed',
  'orphaned',
  'canceled-by-parent',
]);

function normalizeGitResult(result) {
  const ok = result?.ok === true || result?.status === 0;
  return {
    ok,
    status: Number.isInteger(result?.status) ? result.status : (ok ? 0 : -1),
    stdout: String(result?.stdout || '').trim(),
    stderr: String(result?.stderr || result?.error?.message || '').trim(),
  };
}

function normalizedCommit(value) {
  const commit = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(commit) ? commit : null;
}

function attributedCommits(row) {
  const seen = new Set();
  const commits = [];
  for (const column of ATTRIBUTED_COMMIT_COLUMNS) {
    const commit = normalizedCommit(row?.[column]);
    if (!commit || seen.has(commit)) continue;
    seen.add(commit);
    commits.push({ commit, source: column });
  }
  return commits;
}

function canonicalRefFor(project = {}) {
  const configured = String(
    project?.gitPublish?.branch
      || project?.settings?.worktree?.canonicalBranch
      || project?.worktree?.canonicalBranch
      || project?.canonicalBranch
      || project?.canonical_branch
      || project?.defaultBranch
      || project?.default_branch
      || 'master',
  ).trim();
  if (!configured) return 'refs/heads/master';
  return configured.startsWith('refs/') ? configured : `refs/heads/${configured}`;
}

export function listCanonicalContainmentCandidates(db, { projectFilter = null } = {}) {
  const statuses = CANONICAL_CONTAINMENT_TERMINAL_STATUSES.map(() => '?').join(', ');
  const attributed = ATTRIBUTED_COMMIT_COLUMNS
    .map(column => `${column} IS NOT NULL AND TRIM(${column}) <> ''`)
    .join(' OR ');
  const projectClause = projectFilter ? 'AND project = ?' : '';
  const args = [...CANONICAL_CONTAINMENT_TERMINAL_STATUSES, ...(projectFilter ? [projectFilter] : [])];
  return db.prepare(`
    SELECT id, project, prompt_number, authoritative_prompt_number, status,
           report_status, integration_push_state, push_error,
           ${ATTRIBUTED_COMMIT_COLUMNS.join(', ')}
      FROM prompts
     WHERE LOWER(status) IN (${statuses})
       AND (${attributed})
       AND (
         LOWER(COALESCE(integration_push_state, '')) <> 'pushed'
         OR push_error IS NOT NULL
       )
       ${projectClause}
     ORDER BY project, id
  `).all(...args);
}

async function resolveCommit(runGit, projectRoot, candidate) {
  const result = normalizeGitResult(await runGit(
    projectRoot,
    ['rev-parse', '--verify', `${candidate.commit}^{commit}`],
    { timeout: 15_000, label: 'canonical-containment-resolve' },
  ));
  const fullHash = result.stdout.split(/\r?\n/)[0]?.trim().toLowerCase();
  if (!result.ok || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fullHash || '')) return null;
  return { ...candidate, fullHash };
}

async function loadCanonicalSubjects(runGit, projectRoot, canonicalRef) {
  const result = normalizeGitResult(await runGit(
    projectRoot,
    ['log', '--format=%H%x09%s', canonicalRef],
    { timeout: 60_000, label: 'canonical-containment-subjects' },
  ));
  if (!result.ok) return { ok: false, reason: result.stderr || 'canonical history could not be read', entries: [] };
  const entries = result.stdout.split(/\r?\n/).map((line) => {
    const tab = line.indexOf('\t');
    if (tab <= 0) return null;
    return { commit: line.slice(0, tab).trim().toLowerCase(), subject: line.slice(tab + 1) };
  }).filter(Boolean);
  return { ok: true, entries };
}

async function patchProof(runGit, projectRoot, canonicalRef, candidate) {
  const cherry = normalizeGitResult(await runGit(
    projectRoot,
    ['cherry', canonicalRef, candidate.fullHash],
    { timeout: 30_000, label: 'canonical-containment-patch-id' },
  ));
  if (!cherry.ok) return null;
  const equivalent = cherry.stdout.split(/\r?\n/).map(line => line.trim()).find((line) => {
    const match = line.match(/^([-+])\s+([0-9a-f]{7,64})(?:\s|$)/i);
    return match?.[1] === '-' && candidate.fullHash.startsWith(match[2].toLowerCase());
  });
  return equivalent
    ? { method: 'equivalent-patch-id', commit: candidate.fullHash, source: candidate.source }
    : null;
}

function promptSubjectProof(row, subjects) {
  const promptNumber = row?.authoritative_prompt_number || row?.prompt_number;
  const matcher = promptCommitSubjectScanRegex(promptNumber);
  if (!matcher) return null;
  const match = subjects.find(entry => matcher.test(entry.subject));
  return match ? {
    method: 'prompt-subject-token',
    commit: match.commit,
    source: 'canonical_commit_subject',
    subject: match.subject,
  } : null;
}

/**
 * REPORT ONLY. #7240 removed this module's prompt-row writer
 * (`applyContainedLabel`). Containment is now observed and reported; the only
 * writer of a prompt row's settlement state is `applyCanonicalVerdict` in
 * src/queue.js, reached through the exit-settlement path and its single
 * periodic ancestry recheck. Nothing here mutates the database or a
 * repository.
 */
export async function reconcileCanonicalContainment({
  db,
  projects = {},
  runGit,
  projectFilter = null,
  log = () => {},
} = {}) {
  if (!db?.prepare) throw new TypeError('canonical containment reconciliation requires a database');
  if (typeof runGit !== 'function') throw new TypeError('canonical containment reconciliation requires runGit');

  const rows = listCanonicalContainmentCandidates(db, { projectFilter });
  const byProject = new Map();
  for (const row of rows) {
    if (!byProject.has(row.project)) byProject.set(row.project, []);
    byProject.get(row.project).push(row);
  }
  const summary = {
    scanned: rows.length,
    contained: 0,
    notContained: 0,
    diagnostics: 0,
    rows: [],
  };

  for (const [slug, projectRows] of byProject) {
    const project = projects?.[slug];
    const projectRoot = String(project?.path || '').trim();
    const canonicalRef = canonicalRefFor(project);
    if (!projectRoot || !existsSync(projectRoot)) {
      summary.diagnostics += projectRows.length;
      for (const row of projectRows) {
        summary.rows.push({ id: row.id, project: slug, outcome: 'diagnostic', reason: 'missing-project-root' });
      }
      continue;
    }

    const canonical = normalizeGitResult(await runGit(
      projectRoot,
      ['rev-parse', '--verify', `${canonicalRef}^{commit}`],
      { timeout: 15_000, label: 'canonical-containment-ref' },
    ));
    if (!canonical.ok) {
      summary.diagnostics += projectRows.length;
      for (const row of projectRows) {
        summary.rows.push({ id: row.id, project: slug, outcome: 'diagnostic', reason: 'missing-canonical-ref', canonicalRef });
      }
      continue;
    }

    const subjects = await loadCanonicalSubjects(runGit, projectRoot, canonicalRef);
    if (!subjects.ok) {
      summary.diagnostics += projectRows.length;
      for (const row of projectRows) {
        summary.rows.push({ id: row.id, project: slug, outcome: 'diagnostic', reason: subjects.reason, canonicalRef });
      }
      continue;
    }
    const canonicalCommits = new Set(subjects.entries.map(entry => entry.commit));
    const candidatesByRow = new Map();
    for (const row of projectRows) {
      const resolved = [];
      for (const candidate of attributedCommits(row)) {
        const commit = await resolveCommit(runGit, projectRoot, candidate);
        if (!commit) continue;
        resolved.push(commit);
      }
      candidatesByRow.set(Number(row.id), resolved);
    }

    for (const row of projectRows) {
      const candidates = candidatesByRow.get(Number(row.id)) || [];
      const ancestor = candidates.find(candidate => canonicalCommits.has(candidate.fullHash));
      let proof = ancestor ? {
        method: 'commit-ancestor',
        commit: ancestor.fullHash,
        source: ancestor.source,
      } : promptSubjectProof(row, subjects.entries);
      if (!proof) {
        for (const candidate of candidates) {
          proof = await patchProof(runGit, projectRoot, canonicalRef, candidate);
          if (proof) break;
        }
      }

      if (!proof) {
        summary.notContained += 1;
        summary.rows.push({ id: row.id, project: slug, outcome: 'not-contained', canonicalRef });
        continue;
      }

      summary.contained += 1;
      summary.rows.push({
        id: row.id,
        project: slug,
        promptNumber: row.authoritative_prompt_number || row.prompt_number || null,
        outcome: 'contained',
        canonicalRef,
        proof,
      });
      log(`[canonical-containment] ${slug} q${row.id} contained proof=${proof.method} commit=${proof.commit}`);
    }
  }

  return summary;
}
