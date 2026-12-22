import { execGitInWorker } from './git-executor.js';

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const AGE_SQL = "COALESCE(integrated_at, completed_at, updated_at, created_at, '1970-01-01')";
const WORKING_SET_SQL = `
  (status IN ('partial', 'verification_failed')
    OR (integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL))
  AND COALESCE(integration_push_state, '') NOT IN ('pushed', 'not-required', 'publication-abandoned-local-only')
`;

export const PUBLICATION_ABANDONED_LOCAL_ONLY = 'publication-abandoned-local-only';
export const NEEDS_YOU_CANONICAL_EVIDENCE_POLICY = Object.freeze({
  // Rows at or below this age stay in the minute evidence refresh. Older rows
  // belong exclusively to the expiry/backfill pass below.
  activeMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  activeBatchLimit: 20,
  expiryBatchLimit: 12,
  refreshIntervalMs: 60_000,
  expiryIntervalMs: 60_000,
  ageTimestampSql: AGE_SQL,
});

function cutoffIso(now, maxAgeMs) {
  return new Date(Number(now()) - maxAgeMs).toISOString();
}

function positiveLimit(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeBranch(value) {
  return String(value || '').trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^[^/]+\//, '');
}

function candidateCommit(row) {
  return String(row?.integrated_commit_hash || row?.run_commit_hash
    || row?.commit_verified_hash || row?.reported_commit_hash || '').trim().toLowerCase();
}

function succeeded(result) {
  if (!result || result?.error) return false;
  if (typeof result.ok === 'boolean') return result.ok;
  if (Number.isInteger(result.status)) return result.status === 0;
  return true;
}

function statusOf(result) {
  if (Number.isInteger(result?.status)) return result.status;
  return succeeded(result) ? 0 : 1;
}

function outputOf(result) {
  return String(result?.stdout ?? result?.output ?? result ?? '').trim();
}

function diagnosticOf(result) {
  return String(result?.stderr || result?.error?.message || '').trim().slice(0, 1000);
}

async function runExpected(runGit, cwd, args, options = {}) {
  try {
    return await runGit(cwd, args, options);
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error?.status) ? error.status : 1,
      stdout: error?.stdout || '',
      stderr: error?.stderr || error?.message || '',
    };
  }
}

async function defaultRunGit(cwd, args, options = {}) {
  return execGitInWorker(cwd, args, {
    encoding: 'utf8',
    timeout: options.timeout || 30_000,
    maxBuffer: options.maxBuffer || 8 * 1024 * 1024,
    label: options.label || 'needs-you-canonical-evidence-expiry',
  });
}

export function ensureNeedsYouCanonicalEvidenceExpirySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS needs_you_canonical_evidence_expiry_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      prompt_number TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('published', 'publication-abandoned-local-only')),
      reason TEXT NOT NULL,
      commit_hash TEXT,
      remote TEXT,
      remote_ref TEXT,
      evidence_json TEXT NOT NULL,
      settled_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_needs_you_evidence_expiry_outcome
      ON needs_you_canonical_evidence_expiry_log(outcome, settled_at);
    CREATE INDEX IF NOT EXISTS idx_needs_you_evidence_expiry_row
      ON needs_you_canonical_evidence_expiry_log(queue_row_id, settled_at);
    CREATE INDEX IF NOT EXISTS idx_prompts_needs_you_evidence_age
      ON prompts(status, integration_push_state, push_confirmed_at, completed_at, updated_at, id);
  `);
}

function listRows(db, { now = Date.now, maxAgeMs, limit, expired }) {
  ensureNeedsYouCanonicalEvidenceExpirySchema(db);
  const comparison = expired ? '<=' : '>';
  return db.prepare(`
    SELECT id, project, prompt_number, authoritative_prompt_number, status,
           run_commit_hash, commit_verified_hash, reported_commit_hash,
           integrated_commit_hash, integration_push_state, push_confirmed_at,
           push_error, push_result, integrated_at, completed_at, updated_at, created_at
     FROM prompts
     WHERE (status IN ('partial', 'verification_failed')
        OR (integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL))
       AND COALESCE(integration_push_state, '') NOT IN ('pushed', 'not-required', 'publication-abandoned-local-only')
       AND julianday(${AGE_SQL}) ${comparison} julianday(?)
     ORDER BY julianday(${AGE_SQL}) ASC, id ASC
     LIMIT ?
  `).all(cutoffIso(now, maxAgeMs), positiveLimit(limit, 1));
}

export function listActiveNeedsYouCanonicalEvidenceRows(db, {
  now = Date.now,
  maxAgeMs = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeMaxAgeMs,
  limit = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeBatchLimit,
} = {}) {
  return listRows(db, { now, maxAgeMs, limit, expired: false });
}

export function listExpiredNeedsYouCanonicalEvidenceRows(db, {
  now = Date.now,
  maxAgeMs = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeMaxAgeMs,
  limit = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.expiryBatchLimit,
} = {}) {
  return listRows(db, { now, maxAgeMs, limit, expired: true });
}

export function countNeedsYouCanonicalEvidenceWorkingSet(db) {
  ensureNeedsYouCanonicalEvidenceExpirySchema(db);
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM prompts WHERE ${WORKING_SET_SQL}`).get()?.count || 0);
}

export async function refreshBoundedNeedsYouCanonicalEvidence({
  db,
  cache,
  now = Date.now,
  maxAgeMs = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeMaxAgeMs,
  limit = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeBatchLimit,
} = {}) {
  if (!db || typeof cache?.refreshRows !== 'function') throw new TypeError('db and cache.refreshRows are required');
  const rows = listActiveNeedsYouCanonicalEvidenceRows(db, { now, maxAgeMs, limit });
  const states = await cache.refreshRows(rows);
  return { selected: rows.length, rows, states };
}

async function resolveRemoteBranch({ projectRoot, project, runGit }) {
  const remote = String(project?.gitPublish?.remote || '').trim() || 'origin';
  let branch = normalizeBranch(project?.gitPublish?.branch);
  if (!branch) {
    const symbolic = await runExpected(runGit, projectRoot, [
      'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`,
    ]);
    if (succeeded(symbolic)) branch = normalizeBranch(outputOf(symbolic));
  }
  if (!branch) {
    return { ok: false, remote, branch: null, remoteRef: null, reason: `${remote}/HEAD could not be resolved.` };
  }
  const fetched = await runExpected(runGit, projectRoot, ['fetch', '--quiet', remote, branch], { timeout: 30_000 });
  if (!succeeded(fetched)) {
    return {
      ok: false, remote, branch, remoteRef: `refs/remotes/${remote}/${branch}`,
      reason: `fetch of ${remote}/${branch} failed`, gitStatus: statusOf(fetched), diagnostic: diagnosticOf(fetched),
    };
  }
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const resolved = await runExpected(runGit, projectRoot, ['rev-parse', '--verify', `${remoteRef}^{commit}`]);
  if (!succeeded(resolved) || !COMMIT_RE.test(outputOf(resolved))) {
    return {
      ok: false, remote, branch, remoteRef,
      reason: `${remoteRef} could not be resolved after fetch`, gitStatus: statusOf(resolved), diagnostic: diagnosticOf(resolved),
    };
  }
  return { ok: true, remote, branch, remoteRef, remoteTip: outputOf(resolved).toLowerCase() };
}

function rowStillEligible(row) {
  const status = String(row?.status || '').trim().toLowerCase();
  const pushState = String(row?.integration_push_state || '').trim().toLowerCase();
  return !['pushed', 'not-required', PUBLICATION_ABANDONED_LOCAL_ONLY].includes(pushState)
    && (status === 'partial' || status === 'verification_failed'
      || (pushState === 'integrated-awaiting-push' && !row?.push_confirmed_at));
}

function settleExpiredRow(db, row, decision, now) {
  const settledAt = new Date(now()).toISOString();
  const current = db.prepare(`
    SELECT id, status, integration_push_state, push_confirmed_at
      FROM prompts WHERE id = ? LIMIT 1
  `).get(Number(row.id));
  if (!rowStillEligible(current)) return false;

  const evidenceJson = JSON.stringify(decision.evidence || {});
  const pushResult = JSON.stringify({
    attempted: false,
    confirmed: decision.outcome === 'published',
    category: decision.outcome === 'published'
      ? 'needs-you-expiry-remote-ancestry-confirmed'
      : PUBLICATION_ABANDONED_LOCAL_ONLY,
    reason: decision.reason,
    evidence: decision.evidence || {},
  });
  const tx = db.transaction(() => {
    const changed = decision.outcome === 'published'
      ? db.prepare(`
          UPDATE prompts
             SET integration_push_state = 'pushed', push_confirmed_at = ?,
                 push_ref = ?, push_remote = ?, push_error = NULL, push_result = ?
           WHERE id = ?
             AND COALESCE(integration_push_state, '') NOT IN ('pushed', 'not-required', ?)
        `).run(settledAt, decision.remoteRef, decision.remote, pushResult, Number(row.id), PUBLICATION_ABANDONED_LOCAL_ONLY)
      : db.prepare(`
          UPDATE prompts
             SET integration_push_state = ?, push_confirmed_at = NULL,
                 push_ref = ?, push_remote = ?, push_error = ?, push_result = ?
           WHERE id = ?
             AND COALESCE(integration_push_state, '') NOT IN ('pushed', 'not-required', ?)
        `).run(
          PUBLICATION_ABANDONED_LOCAL_ONLY,
          decision.remoteRef || null,
          decision.remote || null,
          decision.reason.slice(0, 4000),
          pushResult,
          Number(row.id),
          PUBLICATION_ABANDONED_LOCAL_ONLY,
        );
    if (changed.changes !== 1) return false;
    db.prepare(`
      INSERT INTO needs_you_canonical_evidence_expiry_log (
        queue_row_id, project, prompt_number, outcome, reason, commit_hash,
        remote, remote_ref, evidence_json, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(row.id), row.project, row.authoritative_prompt_number || row.prompt_number || null,
      decision.outcome, decision.reason, decision.commit || null,
      decision.remote || null, decision.remoteRef || null, evidenceJson, settledAt,
    );
    return true;
  });
  return tx();
}

/**
 * Terminalize one bounded old-row batch. Exact ancestry on a freshly fetched
 * remote-tracking branch is the only path to `pushed`; every negative or
 * unavailable evaluation is preserved as explicitly local-only work.
 */
export async function expireNeedsYouCanonicalEvidenceRows({
  db,
  projects = {},
  runGit = defaultRunGit,
  now = Date.now,
  maxAgeMs = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.activeMaxAgeMs,
  limit = NEEDS_YOU_CANONICAL_EVIDENCE_POLICY.expiryBatchLimit,
  log = () => {},
} = {}) {
  if (!db || typeof runGit !== 'function') throw new TypeError('db and runGit are required');
  const rows = listExpiredNeedsYouCanonicalEvidenceRows(db, { now, maxAgeMs, limit });
  const byProject = new Map();
  for (const row of rows) {
    if (!byProject.has(row.project)) byProject.set(row.project, []);
    byProject.get(row.project).push(row);
  }

  const summary = { selected: rows.length, published: 0, abandoned: 0, skipped: 0, rows: [] };
  for (const [slug, projectRows] of byProject) {
    const project = projects?.[slug] || null;
    const projectRoot = String(project?.path || '').trim();
    const remoteState = projectRoot
      ? await resolveRemoteBranch({ projectRoot, project, runGit })
      : { ok: false, remote: String(project?.gitPublish?.remote || '').trim() || 'origin', remoteRef: null, reason: 'project root is not configured' };

    for (const row of projectRows) {
      const commit = candidateCommit(row);
      let decision;
      if (!COMMIT_RE.test(commit)) {
        decision = {
          outcome: PUBLICATION_ABANDONED_LOCAL_ONLY,
          reason: 'Publication abandoned: no valid commit hash exists, so remote reachability cannot be evaluated.',
          commit: commit || null,
          remote: remoteState.remote,
          remoteRef: remoteState.remoteRef,
          evidence: { determination: 'unavailable', cause: 'missing-valid-commit' },
        };
      } else if (!remoteState.ok) {
        decision = {
          outcome: PUBLICATION_ABANDONED_LOCAL_ONLY,
          reason: `Publication abandoned with work local only: ${remoteState.reason}.`,
          commit,
          remote: remoteState.remote,
          remoteRef: remoteState.remoteRef,
          evidence: { determination: 'unavailable', ...remoteState },
        };
      } else {
        const ancestry = await runExpected(runGit, projectRoot, [
          'merge-base', '--is-ancestor', commit, remoteState.remoteRef,
        ]);
        if (succeeded(ancestry)) {
          decision = {
            outcome: 'published',
            reason: `Commit ${commit} is reachable from ${remoteState.remoteRef}.`,
            commit,
            remote: remoteState.remote,
            remoteRef: remoteState.remoteRef,
            evidence: { determination: 'reachable', remoteTip: remoteState.remoteTip, gitStatus: statusOf(ancestry) },
          };
        } else if (statusOf(ancestry) === 1) {
          decision = {
            outcome: PUBLICATION_ABANDONED_LOCAL_ONLY,
            reason: `Publication abandoned with work local only: commit ${commit} is not reachable from ${remoteState.remoteRef}.`,
            commit,
            remote: remoteState.remote,
            remoteRef: remoteState.remoteRef,
            evidence: { determination: 'unreachable', remoteTip: remoteState.remoteTip, gitStatus: 1 },
          };
        } else {
          decision = {
            outcome: PUBLICATION_ABANDONED_LOCAL_ONLY,
            reason: `Publication abandoned with work local only: reachability of ${commit} from ${remoteState.remoteRef} could not be evaluated.`,
            commit,
            remote: remoteState.remote,
            remoteRef: remoteState.remoteRef,
            evidence: {
              determination: 'unavailable', remoteTip: remoteState.remoteTip,
              gitStatus: statusOf(ancestry), diagnostic: diagnosticOf(ancestry),
            },
          };
        }
      }

      const changed = settleExpiredRow(db, row, decision, now);
      if (!changed) {
        summary.skipped += 1;
        continue;
      }
      if (decision.outcome === 'published') summary.published += 1;
      else summary.abandoned += 1;
      summary.rows.push({ id: Number(row.id), project: slug, outcome: decision.outcome, reason: decision.reason });
      log(`[needs-you-expiry] ${slug} q${row.id}: ${decision.outcome} — ${decision.reason}`);
    }
  }
  return summary;
}
