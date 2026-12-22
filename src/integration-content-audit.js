// Durable, content-based proof that every commit owned by a finished prompt is
// represented in its integration target. Reachability distinguishes later
// edits/reverts; patch equivalence also handles rewritten hashes. Each commit's
// patch is replayed against a temporary index loaded from the target tree.

import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runGitInWorker } from './git-executor.js';

export const INTEGRATION_CONTENT_STATES = Object.freeze({
  MERGED: 'merged',
  UNMERGED: 'unmerged',
  UNDETERMINED: 'undetermined',
});

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const TERMINAL_STATUSES = Object.freeze([
  'completed', 'partial', 'failed', 'cancelled', 'superseded',
  'evidence_incomplete', 'evidence_conflict', 'integrated_not_published',
]);

// Mirrors TERMINAL_VERDICTS in run-branch-reconciler.js — that module owns the
// authoritative set but does not export it, so this list is kept in lockstep
// by hand. A verdict outside this set (including null/empty, i.e. no verdict
// recorded at all) is "no terminal verdict" for the absence audit below.
const TERMINAL_VERDICTS = Object.freeze([
  'shipped', 'integrated_not_published', 'partial', 'failed',
  'unchanged', 'cancelled', 'superseded',
]);
const TERMINAL_VERDICT_SET = new Set(TERMINAL_VERDICTS);

// Absence-audit age buckets: how long a MERGED-content row has sat without a
// terminal verdict. Order matters — first bucket whose ceiling exceeds the
// row's age wins.
export const CONTENT_ABSENCE_AGE_BUCKETS = Object.freeze([
  Object.freeze({ key: 'under_1h', label: '<1h', maxMs: 60 * 60 * 1000 }),
  Object.freeze({ key: '1h_to_6h', label: '1-6h', maxMs: 6 * 60 * 60 * 1000 }),
  Object.freeze({ key: '6h_to_24h', label: '6-24h', maxMs: 24 * 60 * 60 * 1000 }),
  Object.freeze({ key: 'over_24h', label: '>24h', maxMs: Infinity }),
]);

const DEFAULT_AUDIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Exported so queue.js's prompts_updated_at trigger can exclude exactly these
// columns from its OF-list (#7634) — persistResult() below only ever SETs
// this set, and a single source of truth keeps the two from drifting apart.
export const AUDIT_COLUMNS = Object.freeze([
  'integration_content_state',
  'integration_content_checked_at',
  'integration_content_target_ref',
  'integration_content_target_hash',
  'integration_content_input_hash',
  'integration_content_evidence',
  'integration_content_attempts',
  'integration_content_undetermined_attempts',
  'integration_content_next_retry_at',
  'integration_content_parked_at',
]);

// #8407 replaces retry-on-every-advance. The reported 25-row/~390-spawn
// batches repeat every few minutes; use the task's 10m/1h/6h/24h schedule
// and five inconclusive attempts rather than consuming the two-worker pool.
export const CONTENT_RETRY_DELAYS_MS = Object.freeze([600_000, 3_600_000, 21_600_000, 86_400_000]);
export const CONTENT_UNDETERMINED_PARK_AFTER = 5;

// #7634 — bounded, low-frequency revert backstop. A MERGED row is trusted
// once proven (see staleForKnownTarget below) and is never re-checked again
// merely because the target advanced; only this backstop can still catch a
// force-push/history-rewrite that strips previously-merged content back out.
// 50 matches the per-hour rate this system ran cleanly at before the #7634
// incident (measured 2026-09-18, pre-burst: 9/17 20Z-22Z was 24-50 rows/hour
// re-checked from genuine input changes) — the backstop adds no more load
// per hour than the organic rate already produced.
export const INTEGRATION_CONTENT_REVERT_BACKSTOP_LIMIT = 50;

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db, name) {
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name));
}

function selectedAuditColumns(columns) {
  return AUDIT_COLUMNS.map(name => (
    columns.has(name) ? name : `NULL AS ${name}`
  )).join(', ');
}

function promptRowsFromTable(db, table, { project = null, rowIds = null } = {}) {
  if (!tableExists(db, table)) return [];
  const columns = tableColumns(db, table);
  if (!columns.has('reported_commit_hash')) return [];
  const clauses = [
    "completed_at IS NOT NULL",
    "TRIM(COALESCE(reported_commit_hash, '')) <> ''",
    `(verdict IS NOT NULL OR LOWER(COALESCE(status, '')) IN (${TERMINAL_STATUSES.map(() => '?').join(',')}))`,
  ];
  const params = [...TERMINAL_STATUSES];
  if (project) {
    clauses.push('project = ?');
    params.push(project);
  }
  const ids = Array.isArray(rowIds)
    ? [...new Set(rowIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
    : [];
  if (ids.length) {
    clauses.push(`id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  return db.prepare(`
    SELECT id, project, prompt_number, status, verdict, completed_at,
           reported_commit_hash, commit_verified_hash, run_commit_hash,
           integrated_commit_hash, integration_method,
           ${selectedAuditColumns(columns)}
      FROM ${table}
     WHERE ${clauses.join(' AND ')}
     ORDER BY id DESC
  `).all(...params).map(row => ({ ...row, __source_table: table }));
}

function readOwnedCommits(db, rows) {
  const byRow = new Map(rows.map(row => [Number(row.id), []]));
  if (!rows.length || !tableExists(db, 'prompt_run_commits')) return byRow;
  const ids = [...byRow.keys()];
  // SQLite builds differ in their host-parameter ceiling. Keep the history
  // audit bounded below the conservative 999-variable floor.
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const commits = db.prepare(`
      SELECT queue_row_id, commit_hash, commit_sequence, run_branch,
             baseline_commit, record_source, recorded_at
        FROM prompt_run_commits
       WHERE queue_row_id IN (${chunk.map(() => '?').join(',')})
       ORDER BY queue_row_id, commit_sequence, id
    `).all(...chunk);
    for (const commit of commits) {
      const list = byRow.get(Number(commit.queue_row_id));
      if (list) list.push(commit);
    }
  }
  return byRow;
}

function normalizedCommit(value) {
  const hash = String(value || '').trim().toLowerCase();
  return hash || null;
}

export function promptOwnedCommits(row, ledgerCommits = []) {
  const commits = [];
  const seen = new Set();
  const add = (hash, source, extra = {}) => {
    const normalized = normalizedCommit(hash);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    commits.push({ hash: normalized, source, ...extra });
  };
  for (const commit of ledgerCommits) {
    add(commit.commit_hash, 'prompt-run-ledger', {
      sequence: Number(commit.commit_sequence) || null,
      runBranch: commit.run_branch || null,
      baselineCommit: commit.baseline_commit || null,
      recordSource: commit.record_source || null,
    });
  }
  // The report is an explicit ownership claim and remains auditable even when
  // the commit-time hook was unavailable or its ledger predates this feature.
  add(row?.reported_commit_hash, 'reported-commit');
  return commits;
}

export function integrationContentInputHash(row, commits) {
  const payload = {
    reportedCommit: normalizedCommit(row?.reported_commit_hash),
    verifiedCommit: normalizedCommit(row?.commit_verified_hash),
    runCommit: normalizedCommit(row?.run_commit_hash),
    integratedCommit: normalizedCommit(row?.integrated_commit_hash),
    integrationMethod: String(row?.integration_method || '').trim().toLowerCase() || null,
    commits: commits.map(commit => commit.hash),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function collectIntegrationContentCandidates(db, options = {}) {
  const rows = [
    ...promptRowsFromTable(db, 'prompts', options),
    ...promptRowsFromTable(db, 'prompts_archive', options),
  ];
  const ledger = readOwnedCommits(db, rows);
  return rows.map(row => {
    const commits = promptOwnedCommits(row, ledger.get(Number(row.id)) || []);
    return {
      ...row,
      owned_commits: commits,
      current_input_hash: integrationContentInputHash(row, commits),
    };
  });
}

function hasTerminalVerdict(row) {
  const verdict = String(row?.verdict || '').trim().toLowerCase();
  return TERMINAL_VERDICT_SET.has(verdict);
}

function ageBucketKey(ageMs) {
  for (const bucket of CONTENT_ABSENCE_AGE_BUCKETS) {
    if (ageMs < bucket.maxMs) return bucket.key;
  }
  return CONTENT_ABSENCE_AGE_BUCKETS[CONTENT_ABSENCE_AGE_BUCKETS.length - 1].key;
}

// Same "how long has this row been sitting" precedence queue.js uses for its
// default ordering: COALESCE(completed_at, updated_at, started_at, created_at).
// A running row (no completed_at) falls back to started_at/created_at, which
// is what lets a still-running row be bucketed by age at all.
function rowReferenceMs(row) {
  const value = row?.completed_at || row?.updated_at || row?.started_at || row?.created_at || null;
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

const WINDOW_ROW_COLUMNS = Object.freeze([
  'project', 'prompt_number', 'status', 'verdict', 'verdict_source', 'verdict_rank',
  'completed_at', 'updated_at', 'started_at', 'created_at',
  'integration_content_state',
]);

// Provenance buckets over the persisted verdict_rank (see PERSISTED_VERDICT_RANK
// in queue.js). verdict_source alone cannot distinguish these: every
// git-evidence source collapses to the legacy 'inferred' string via
// CANONICAL_SOURCE_TO_LEGACY_SOURCE in queue.js, so rank is the only signal
// that separates an observed git fact from a guessed classifier outcome.
// Order matters: earlier entries take precedence over later, broader ones.
export const VERDICT_PROVENANCE_BUCKETS = Object.freeze([
  Object.freeze({ key: 'manual', label: 'Manual' }),
  Object.freeze({ key: 'git_evidence', label: 'Git evidence' }),
  Object.freeze({ key: 'agent_report', label: 'Agent report' }),
  Object.freeze({ key: 'recovery', label: 'Recovery' }),
  Object.freeze({ key: 'timeout', label: 'Timeout' }),
  Object.freeze({ key: 'stall_sweep', label: 'Stall sweep' }),
  Object.freeze({ key: 'completion_log', label: 'Completion log' }),
  Object.freeze({ key: 'guessed', label: 'Guessed' }),
  Object.freeze({ key: 'unranked', label: 'Unranked' }),
]);

function normalizedVerdictRank(row) {
  const raw = row?.verdict_rank;
  if (raw === null || raw === undefined || raw === '') return null;
  const rank = Number(raw);
  return Number.isFinite(rank) ? rank : null;
}

function isManualRow(row) {
  const verdictSource = String(row?.verdict_source || '').trim().toLowerCase();
  return verdictSource === 'manual' || normalizedVerdictRank(row) === 50;
}

// Mirrors PERSISTED_VERDICT_RANK in queue.js: manual=50, git_truth_reconciler=45,
// integration_evidence/git_commit/phantom_reconcile=44, agent_report=40,
// result_file_recovery=35, evidence_timeout=15, classifier/inferred=10,
// stall_sweep=5, completion_log=1.
function verdictProvenanceBucket(row) {
  const rank = normalizedVerdictRank(row);
  if (isManualRow(row)) return 'manual';
  if (rank === null) return 'unranked';
  if (rank >= 44 && rank <= 45) return 'git_evidence';
  if (rank === 40) return 'agent_report';
  if (rank === 35) return 'recovery';
  if (rank === 15) return 'timeout';
  if (rank === 5) return 'stall_sweep';
  if (rank === 1) return 'completion_log';
  if (rank <= 10) return 'guessed';
  // An unexpected rank outside the known ladder is, by construction, not an
  // observed git fact or an explicit human decision — treat it as low
  // confidence rather than inventing a new bucket.
  return 'guessed';
}

// Bounded on purpose: this runs on the audit timer, so the window filter is
// pushed into SQL (rows that neither settled nor were created after the window
// start are never read) and a hard row cap protects the poll path if the
// timestamp columns are absent on an old schema.
const WINDOW_ROW_LIMIT = 20000;

function windowRowsFromTable(db, table, { project = null, windowStartIso = null } = {}) {
  if (!tableExists(db, table)) return [];
  const columns = tableColumns(db, table);
  const select = WINDOW_ROW_COLUMNS.map(name => (
    columns.has(name) ? name : `NULL AS ${name}`
  )).join(', ');
  const clauses = [];
  const params = [];
  if (project) {
    clauses.push('project = ?');
    params.push(project);
  }
  if (windowStartIso) {
    const stamps = ['completed_at', 'created_at'].filter(name => columns.has(name));
    if (stamps.length) {
      clauses.push(`(${stamps.map(name => `${name} >= ?`).join(' OR ')})`);
      for (const _ of stamps) params.push(windowStartIso);
    }
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT id, ${select} FROM ${table} ${where} LIMIT ${WINDOW_ROW_LIMIT}`).all(...params)
    .map(row => ({ ...row, __source_table: table }));
}

/**
 * Read-only companion to runIntegrationContentAudit. Neither writes a verdict
 * nor mutates any row. Reports, over the same prompts/prompts_archive tables,
 * two facts the merged/unmerged/undetermined tally does not surface:
 *
 *  - contentAbsence: rows whose *persisted* integration_content_state is
 *    MERGED but that carry no terminal verdict — an absence of a decision,
 *    not a disagreement with one. Deliberately includes rows still in status
 *    'running' (they have no completed_at, so the ordinary candidate query in
 *    collectIntegrationContentCandidates never selects them), bucketed by how
 *    long they have sat.
 *  - manualVerdict: rows whose verdict_source is 'manual' (or, since a
 *    manually-set verdict is always persisted at rank 50, whose verdict_rank
 *    is 50).
 *  - verdictProvenance: the same population broken out by verdict_rank
 *    bucket (manual/git_evidence/agent_report/recovery/timeout/stall_sweep/
 *    completion_log/guessed/unranked). verdict_source alone cannot make this
 *    distinction — every git-evidence source collapses to the legacy
 *    'inferred' string on write (CANONICAL_SOURCE_TO_LEGACY_SOURCE in
 *    queue.js) — so this reads the persisted rank instead.
 *
 * All three are reported as a count and as a share of the "audit window"
 * population: every row that either settled (completed_at falls in the
 * window) or was created (created_at falls in the window) during that
 * window.
 */
export function auditContentAbsenceAndManualVerdicts(db, {
  project = null,
  windowMs = DEFAULT_AUDIT_WINDOW_MS,
  now = () => new Date().toISOString(),
} = {}) {
  if (!db) throw new TypeError('auditContentAbsenceAndManualVerdicts requires a database');
  const nowIso = typeof now === 'function' ? now() : now;
  const nowMs = Date.parse(nowIso);
  const windowStartMs = nowMs - windowMs;

  const windowStartIso = new Date(windowStartMs).toISOString();
  const rows = [
    ...windowRowsFromTable(db, 'prompts', { project, windowStartIso }),
    ...windowRowsFromTable(db, 'prompts_archive', { project, windowStartIso }),
  ];

  const population = rows.filter(row => {
    const completedMs = row.completed_at ? Date.parse(row.completed_at) : NaN;
    const createdMs = row.created_at ? Date.parse(row.created_at) : NaN;
    const settledInWindow = Number.isFinite(completedMs) && completedMs >= windowStartMs && completedMs <= nowMs;
    const createdInWindow = Number.isFinite(createdMs) && createdMs >= windowStartMs && createdMs <= nowMs;
    return settledInWindow || createdInWindow;
  });

  const buckets = {};
  for (const bucket of CONTENT_ABSENCE_AGE_BUCKETS) buckets[bucket.key] = 0;
  const absenceRows = [];
  for (const row of population) {
    const state = String(row.integration_content_state || '').trim().toLowerCase();
    if (state !== INTEGRATION_CONTENT_STATES.MERGED) continue;
    if (hasTerminalVerdict(row)) continue;
    const referenceMs = rowReferenceMs(row);
    const ageMs = referenceMs != null ? Math.max(0, nowMs - referenceMs) : 0;
    const bucketKey = ageBucketKey(ageMs);
    buckets[bucketKey] += 1;
    absenceRows.push({
      queueRowId: Number(row.id), project: row.project, promptNumber: row.prompt_number || null,
      sourceTable: row.__source_table, status: row.status || null, ageMs, bucket: bucketKey,
    });
  }

  const manualRows = population
    .filter(row => isManualRow(row))
    .map(row => ({
      queueRowId: Number(row.id), project: row.project, promptNumber: row.prompt_number || null,
      sourceTable: row.__source_table,
    }));

  const provenanceBuckets = {};
  for (const bucket of VERDICT_PROVENANCE_BUCKETS) provenanceBuckets[bucket.key] = 0;
  for (const row of population) {
    provenanceBuckets[verdictProvenanceBucket(row)] += 1;
  }

  const populationCount = population.length;
  const share = count => (populationCount > 0 ? count / populationCount : 0);
  const shareBuckets = countBuckets => Object.fromEntries(
    Object.entries(countBuckets).map(([key, count]) => [key, share(count)]),
  );

  return {
    windowMs,
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: nowIso,
    populationCount,
    contentAbsence: {
      count: absenceRows.length,
      share: share(absenceRows.length),
      buckets,
      rows: absenceRows,
    },
    manualVerdict: {
      count: manualRows.length,
      share: share(manualRows.length),
      rows: manualRows,
    },
    verdictProvenance: {
      populationCount,
      buckets: provenanceBuckets,
      shares: shareBuckets(provenanceBuckets),
    },
  };
}

function configuredIntegrationBranch(project = {}) {
  return String(
    project?.settings?.worktree?.canonicalBranch
      || project?.canonicalBranch
      || project?.branch
      || project?.default_branch
      || '',
  ).trim().replace(/^refs\/heads\//, '');
}

export function canonicalIntegrationRef(project = {}) {
  return `refs/remotes/origin/${configuredIntegrationBranch(project) || 'master'}`;
}

function refsForBranch(branch) {
  return [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
}

// A project with no configured branch integrates onto whatever origin/HEAD
// names (Cadenze API and Sivants API are `main` repos); `main` then `master`
// only back that up when the remote HEAD symref was never fetched. Assuming
// `master` alone left every `main` repo's rows permanently inconclusive.
async function resolveIntegrationTarget(runGit, projectRoot, project, spawns, { timeoutMs, label }) {
  const configured = configuredIntegrationBranch(project);
  const branches = [];
  if (configured) {
    branches.push(configured);
  } else {
    const remoteHead = await git(runGit, projectRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
      timeout: timeoutMs,
      coalesce: false,
      label,
    }, spawns);
    const headBranch = remoteHead.status === 0 ? remoteHead.stdout.trim().replace(/^origin\//, '') : '';
    if (headBranch && headBranch !== 'HEAD') branches.push(headBranch);
    branches.push('main', 'master');
  }
  const candidates = [...new Set(branches)].flatMap(refsForBranch);
  for (const candidateRef of candidates) {
    const resolved = await git(runGit, projectRoot, ['rev-parse', '--verify', `${candidateRef}^{commit}`], {
      timeout: timeoutMs,
      coalesce: false,
      label,
    }, spawns);
    if (resolved.status !== 0) continue;
    return { targetRef: candidateRef, targetHash: normalizedCommit(resolved.stdout) };
  }
  return { targetRef: candidates[0], targetHash: null };
}

function isolatedGitEnv(indexPath) {
  const env = { ...process.env, GIT_INDEX_FILE: indexPath };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS',
  ]) delete env[key];
  const count = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(count) && i < count; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
}

async function git(runGit, cwd, args, options, spawns) {
  spawns.total += 1;
  spawns.byCommand[args[0]] = (spawns.byCommand[args[0]] || 0) + 1;
  try {
    const result = await runGit(cwd, args, options);
    return {
      status: Number(result?.status ?? result?.code ?? (result?.ok === true ? 0 : 1)),
      stdout: String(result?.stdout || ''),
      stderr: String(result?.stderr || result?.error?.message || ''),
    };
  } catch (error) {
    return { status: Number(error?.code) || 1, stdout: String(error?.stdout || ''), stderr: String(error?.stderr || error?.message || error) };
  }
}

function briefError(result) {
  return String(result?.stderr || result?.stdout || 'Git replay failed')
    .replace(/\s+/g, ' ').trim().slice(0, 400);
}

// One reverse-then-forward `git apply --check` pass against whatever tree is
// currently loaded into `indexEnv`'s GIT_INDEX_FILE. A clean reverse-apply
// means the patch's content already exists in that tree; a clean
// forward-apply (only tried when the reverse conflicted) means it does not
// yet exist there but would land cleanly. Both conflicting is the caller's
// cue to look at a different base tree, if one is available.
async function replayAtIndex({ runGit, projectRoot, patch, indexEnv, spawns, timeoutMs, label }) {
  const reverse = await git(runGit, projectRoot, [
    'apply', '--cached', '--check', '--reverse', '--binary', '--whitespace=nowarn', '-',
  ], { timeout: timeoutMs, label: `integration-content:${label}-reverse-replay`, env: indexEnv, input: patch }, spawns);
  if (reverse.status === 0) {
    return { state: INTEGRATION_CONTENT_STATES.MERGED };
  }
  const forward = await git(runGit, projectRoot, [
    'apply', '--cached', '--check', '--binary', '--whitespace=nowarn', '-',
  ], { timeout: timeoutMs, label: `integration-content:${label}-forward-replay`, env: indexEnv, input: patch }, spawns);
  if (forward.status === 0) {
    return { state: INTEGRATION_CONTENT_STATES.UNMERGED };
  }
  return { state: INTEGRATION_CONTENT_STATES.UNDETERMINED, conflict: forward };
}

async function replayCommit({ runGit, projectRoot, commit, targetHash, indexEnv, tempRoot, spawns, timeoutMs }) {
  if (!COMMIT_RE.test(commit.hash || '')) {
    return { ...commit, state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: 'reported commit is not a valid Git object name' };
  }
  const shown = await git(runGit, projectRoot, [
    'show', '--format=', '--binary', '--first-parent', commit.hash,
  ], { timeout: timeoutMs, label: 'integration-content:show' }, spawns);
  if (shown.status !== 0) {
    return { ...commit, state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: `commit missing or unreadable: ${briefError(shown)}` };
  }
  commit = { ...commit, writtenPaths: writtenPathsFromPatch(shown.stdout) };
  if (!shown.stdout.trim()) {
    return { ...commit, state: INTEGRATION_CONTENT_STATES.MERGED, reason: 'commit has an empty patch' };
  }

  const ancestry = await git(runGit, projectRoot, ['merge-base', '--is-ancestor', commit.hash, targetHash], {
    timeout: timeoutMs, label: 'integration-content:reachability',
  }, spawns);
  const reachable = ancestry.status === 0;
  const atTarget = await replayAtIndex({ runGit, projectRoot, patch: shown.stdout, indexEnv, spawns, timeoutMs, label: 'target' });
  if (atTarget.state === INTEGRATION_CONTENT_STATES.MERGED) {
    return { ...commit, reachable, state: INTEGRATION_CONTENT_STATES.MERGED, reason: `content is present in ${targetHash.slice(0, 12)}` };
  }
  if (reachable) {
    return {
      ...commit, reachable,
      state: atTarget.state === INTEGRATION_CONTENT_STATES.UNMERGED
        ? INTEGRATION_CONTENT_STATES.UNDETERMINED : INTEGRATION_CONTENT_STATES.MERGED,
      reason: atTarget.state === INTEGRATION_CONTENT_STATES.UNMERGED
        ? 'exact commit is reachable from target, but its content was subsequently reverted or removed'
        : 'exact commit is reachable from target; its content was subsequently modified (current replay conflicts)',
    };
  }
  if (ancestry.status !== 1) {
    return { ...commit, state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: `reachability could not be established: ${briefError(ancestry)}` };
  }
  // Unlike replay at the merge-base, cherry compares this patch with patches
  // actually reachable from the target, allowing ordinary rebase/cherry-pick.
  const equivalent = await git(runGit, projectRoot, ['cherry', targetHash, commit.hash, `${commit.hash}^`], {
    timeout: timeoutMs, label: 'integration-content:patch-equivalence',
  }, spawns);
  if (equivalent.status === 0 && equivalent.stdout.trim().startsWith('- ')) {
    return { ...commit, reachable, state: atTarget.state === INTEGRATION_CONTENT_STATES.UNMERGED
      ? INTEGRATION_CONTENT_STATES.UNDETERMINED : INTEGRATION_CONTENT_STATES.MERGED,
    reason: atTarget.state === INTEGRATION_CONTENT_STATES.UNMERGED
      ? 'equivalent patch is reachable from target, but its content was subsequently reverted or removed'
      : 'equivalent patch is reachable from target; current replay conflicts after subsequent edits' };
  }
  if (atTarget.state === INTEGRATION_CONTENT_STATES.UNMERGED && equivalent.status === 0) {
    return { ...commit, reachable, state: INTEGRATION_CONTENT_STATES.UNMERGED, reason: `clean non-empty replay onto target ${targetHash.slice(0, 12)}; no reachable equivalent patch` };
  }
  return { ...commit, reachable, state: INTEGRATION_CONTENT_STATES.UNDETERMINED,
    reason: `target replay conflicts or patch equivalence is unavailable; replay at the commit's merge-base cannot establish absence` };
}

// Hooks can record both sides of an amend/rebase. Retain all evidence, but do
// not count the discarded version as missing when a later version from this
// same run landed. Author identity/date and Git's content-based range-diff
// pairing corroborate the rewrite; sequence or a merged run tip alone cannot.
async function reconcileSupersededCommits({ commits, runGit, projectRoot, tempRoot, spawns, timeoutMs }) {
  const identities = new Map();
  const identity = async hash => {
    if (!identities.has(hash)) {
      const result = await git(runGit, projectRoot, ['show', '-s', '--format=%an%x00%ae%x00%aI', hash], {
        timeout: timeoutMs, label: 'integration-content:rewrite-identity',
      }, spawns);
      identities.set(hash, result.status === 0 ? result.stdout.trim() : null);
    }
    return identities.get(hash);
  };
  for (const commit of commits) {
    if (commit.state === INTEGRATION_CONTENT_STATES.MERGED || commit.reachable !== false
      || commit.source !== 'prompt-run-ledger' || !commit.runBranch || !commit.sequence) continue;
    for (const later of commits) {
      if (later.state !== INTEGRATION_CONTENT_STATES.MERGED || !later.reachable
        || later.source !== 'prompt-run-ledger' || later.runBranch !== commit.runBranch
        || later.baselineCommit !== commit.baselineCommit || later.sequence <= commit.sequence) continue;
      const oldIdentity = await identity(commit.hash);
      if (!oldIdentity || oldIdentity !== await identity(later.hash)) continue;
      const indexEnv = isolatedGitEnv(join(tempRoot, 'rewrite-index'));
      const loaded = await git(runGit, projectRoot, ['read-tree', later.hash], {
        timeout: timeoutMs, label: 'integration-content:rewrite-tree', env: indexEnv,
      }, spawns);
      const patch = await git(runGit, projectRoot, ['show', '--format=', '--binary', '--first-parent', commit.hash], {
        timeout: timeoutMs, label: 'integration-content:rewrite-patch',
      }, spawns);
      const contained = loaded.status === 0 && patch.status === 0 && patch.stdout.trim()
        ? await replayAtIndex({ runGit, projectRoot, patch: patch.stdout, indexEnv, spawns, timeoutMs, label: 'rewrite' }) : null;
      if (contained?.state === INTEGRATION_CONTENT_STATES.MERGED) {
        commit.state = INTEGRATION_CONTENT_STATES.MERGED;
        commit.supersededBy = later.hash;
        commit.reason = `content is present in merged same-run rewrite ${later.hash}; current target has subsequent edits`;
        break;
      }
      const comparison = await git(runGit, projectRoot, [
        'range-diff', '--no-color', '--no-dual-color', `${commit.hash}^!`, `${later.hash}^!`,
      ], { timeout: timeoutMs, label: 'integration-content:rewrite-pair' }, spawns);
      if (comparison.status !== 0 || !/^1:\s+[0-9a-f]+\s+[!=]\s+1:\s+[0-9a-f]+ /m.test(comparison.stdout)) continue;
      commit.state = INTEGRATION_CONTENT_STATES.MERGED;
      commit.supersededBy = later.hash;
      commit.reason = `superseded by merged same-run rewrite ${later.hash}; author identity/date and range-diff pairing agree`;
      break;
    }
  }
}

function aggregateCommitStates(commits) {
  if (commits.some(commit => commit.state === INTEGRATION_CONTENT_STATES.UNMERGED)) {
    return INTEGRATION_CONTENT_STATES.UNMERGED;
  }
  if (commits.some(commit => commit.state === INTEGRATION_CONTENT_STATES.UNDETERMINED)) {
    return INTEGRATION_CONTENT_STATES.UNDETERMINED;
  }
  return INTEGRATION_CONTENT_STATES.MERGED;
}

/**
 * Ad-hoc single-commit content-replay check against a project's canonical
 * branch, independent of the `prompts` table row shape above. Used by the
 * report-time settler (completion-report-ingestion.js) to decide whether a
 * "Shipped" report's named commit is genuinely present on master BEFORE any
 * process/session/ownership/liveness state is consulted. Reuses the exact
 * replayCommit/aggregateCommitStates predicate the scheduled audit uses —
 * content replay, reachability, and patch equivalence.
 */
export async function checkCommitAgainstCanonicalBranch({
  projectRoot,
  commitHash,
  project = {},
  runGit = runGitInWorker,
  timeoutMs = 20_000,
} = {}) {
  const hash = normalizedCommit(commitHash);
  if (!projectRoot) {
    return { state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: 'project repository is unavailable', targetRef: null, targetHash: null };
  }
  if (!hash || !COMMIT_RE.test(hash)) {
    return { state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: 'reported commit is not a valid Git object name', targetRef: null, targetHash: null };
  }
  const spawns = { total: 0, byCommand: {} };
  const { targetRef, targetHash } = await resolveIntegrationTarget(runGit, projectRoot, project, spawns, {
    timeoutMs,
    label: 'report-settle:target-head',
  });
  if (!targetHash) {
    return { state: INTEGRATION_CONTENT_STATES.UNDETERMINED, reason: 'integration target is missing', targetRef, targetHash: null };
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'orbit-report-settle-'));
  const indexPath = join(tempRoot, 'index');
  const indexEnv = isolatedGitEnv(indexPath);
  try {
    const loaded = await git(runGit, projectRoot, ['read-tree', targetHash], {
      timeout: timeoutMs,
      label: 'report-settle:read-target-tree',
      env: indexEnv,
    }, spawns);
    if (loaded.status !== 0) {
      return {
        state: INTEGRATION_CONTENT_STATES.UNDETERMINED,
        reason: `target tree could not be loaded: ${briefError(loaded)}`,
        targetRef,
        targetHash,
      };
    }
    const replayed = await replayCommit({
      runGit, projectRoot, commit: { hash }, targetHash, indexEnv, tempRoot, spawns, timeoutMs,
    });
    const state = aggregateCommitStates([replayed]);
    return { state, reason: replayed.reason, targetRef, targetHash, commit: replayed };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function persistResult(db, result) {
  const table = result.sourceTable === 'prompts_archive' ? 'prompts_archive' : 'prompts';
  const columns = tableColumns(db, table);
  if (!AUDIT_COLUMNS.every(column => columns.has(column))) return false;
  const previous = db.prepare(`SELECT ${AUDIT_COLUMNS.join(', ')} FROM ${table} WHERE id = ?`).get(result.queueRowId);
  // MERGED no-op checks stay quiet. Unsettled checks must advance retry state,
  // even if a forced/backstop retry saw identical state/input/target evidence.
  if (previous?.integration_content_state === result.state
    && result.state === INTEGRATION_CONTENT_STATES.MERGED
    && previous.integration_content_input_hash === result.inputHash
    && previous.integration_content_target_hash === result.targetHash
    && previous.integration_content_target_ref === result.targetRef) return false;
  const sameInput = previous?.integration_content_input_hash === result.inputHash;
  const unsettled = result.state !== INTEGRATION_CONTENT_STATES.MERGED;
  const attempts = unsettled ? (sameInput ? Number(previous?.integration_content_attempts) || 0 : 0) + 1 : 0;
  const undeterminedAttempts = result.state === INTEGRATION_CONTENT_STATES.UNDETERMINED
    ? (sameInput ? Number(previous?.integration_content_undetermined_attempts) || 0 : 0) + 1 : 0;
  const parkedAt = undeterminedAttempts >= CONTENT_UNDETERMINED_PARK_AFTER ? result.checkedAt : null;
  const nextRetryAt = unsettled && !parkedAt
    ? new Date(Date.parse(result.checkedAt) + CONTENT_RETRY_DELAYS_MS[Math.min(attempts - 1, CONTENT_RETRY_DELAYS_MS.length - 1)]).toISOString()
    : null;
  const persisted = db.prepare(`
    UPDATE ${table}
       SET integration_content_state = ?,
           integration_content_checked_at = ?,
           integration_content_target_ref = ?,
           integration_content_target_hash = ?,
           integration_content_input_hash = ?,
           integration_content_evidence = ?,
           integration_content_attempts = ?,
           integration_content_undetermined_attempts = ?,
           integration_content_next_retry_at = ?,
           integration_content_parked_at = ?
     WHERE id = ?
  `).run(
    result.state,
    result.checkedAt,
    result.targetRef,
    result.targetHash,
    result.inputHash,
    JSON.stringify(result.evidence),
    attempts,
    undeterminedAttempts,
    nextRetryAt,
    parkedAt,
    result.queueRowId,
  ).changes > 0;
  result.stateChanged = persisted && previous?.integration_content_state !== result.state;
  return persisted;
}

function retrySkipReason(row, nowMs) {
  if (row.integration_content_input_hash !== row.current_input_hash) return null;
  if (row.integration_content_state === INTEGRATION_CONTENT_STATES.MERGED) return null;
  if (row.integration_content_parked_at) return 'parked';
  if (Date.parse(row.integration_content_next_retry_at) > nowMs) return 'backoff';
  return null;
}

// Only use unambiguous patch headers; quoted/unusual paths fall back to replay.
// Reuse the patch already fetched for classification, adding no Git process.
function writtenPathsFromPatch(patch) {
  const headers = String(patch).split('\n').filter(line => line.startsWith('diff --git '));
  if (!headers.length) return null;
  const paths = new Set();
  for (const header of headers) {
    const match = /^diff --git a\/([^\s"\\]+) b\/([^\s"\\]+)$/.exec(header);
    if (!match) return null;
    paths.add(match[1]); paths.add(match[2]);
  }
  return [...paths];
}

async function targetTouchesWrittenPaths(row, targetHash, context, cache) {
  let evidence;
  try { evidence = JSON.parse(row.integration_content_evidence); } catch { return true; }
  const commits = evidence?.commits;
  if (!Array.isArray(commits) || !commits.length
    || commits.some(commit => !Array.isArray(commit.writtenPaths) || !commit.writtenPaths.length)) return true;
  const oldHash = normalizedCommit(row.integration_content_target_hash);
  if (!COMMIT_RE.test(oldHash || '') || !COMMIT_RE.test(targetHash || '')) return true;
  if (!cache.has(oldHash)) {
    // Inspect commits, not just the net tree diff: a change followed by a
    // revert still touches the path. Symmetric difference also covers removed
    // history after a rewrite; -m includes paths introduced by merge commits.
    const diff = await git(context.runGit, context.projectRoot,
      ['log', '--format=', '--name-only', '--no-renames', '-z', '--full-history', '-m', `${oldHash}...${targetHash}`, '--'],
      { timeout: context.timeoutMs, label: 'integration-content:changed-paths' }, context.spawns);
    cache.set(oldHash, diff.status === 0 ? new Set(diff.stdout.split('\0').filter(Boolean)) : null);
  }
  const changed = cache.get(oldHash);
  return !changed || commits.some(commit => commit.writtenPaths.some(path => changed.has(path)));
}

// #7634: proven MERGED rows remain trusted until input change/force/backstop.
function staleForKnownTarget(row, targetHash, force, nowMs) {
  if (force) return true;
  if (!row.integration_content_state) return true;
  if (row.integration_content_input_hash !== row.current_input_hash) return true;
  if (row.integration_content_state === INTEGRATION_CONTENT_STATES.MERGED) return false;
  if (retrySkipReason(row, nowMs)) return false;
  // A scheduled retry is eligible once its window expires, even if the tip
  // has not moved (timeouts/pressure can clear without a new commit).
  if (row.integration_content_next_retry_at) return true;
  return normalizedCommit(row.integration_content_target_hash) !== normalizedCommit(targetHash);
}

/**
 * Audit finished rows. targetHeads are hints to check for target movement;
 * each admitted batch resolves the live ref before selecting stale rows.
 *
 * `revertBackstopLimit` (#7634) additionally forces a re-check of up to that
 * many of the most-recently-completed MERGED rows per project, regardless of
 * whether their target_hash still matches — the only way a revert (a
 * force-push/history-rewrite, as opposed to an ordinary forward advance) gets
 * caught once staleForKnownTarget stops re-checking proven-MERGED rows.
 */
export async function runIntegrationContentAudit({
  db,
  projects = {},
  project = null,
  rowIds = null,
  limit = 25,
  force = false,
  persist = true,
  checkTargets = false,
  targetHeads = {},
  revertBackstopLimit = 0,
  runGit = runGitInWorker,
  timeoutMs = 20_000,
  now = () => new Date().toISOString(),
  log = () => {},
  auditWindowMs = DEFAULT_AUDIT_WINDOW_MS,
} = {}) {
  if (!db) throw new TypeError('runIntegrationContentAudit requires a database');
  const candidates = collectIntegrationContentCandidates(db, { project, rowIds });
  const nowMs = Date.parse(now());
  const byProject = new Map();
  for (const row of candidates) {
    const knownHead = normalizedCommit(targetHeads?.[row.project]);
    const inputChanged = !row.integration_content_state
      || row.integration_content_input_hash !== row.current_input_hash;
    // A MERGED row is otherwise never re-selected by target movement alone
    // (see staleForKnownTarget), so the bounded revert backstop must admit it
    // to this project's candidate pool itself; the per-project stage below
    // caps how many of these actually get force-rechecked.
    const revertEligible = revertBackstopLimit > 0
      && (row.integration_content_state === INTEGRATION_CONTENT_STATES.MERGED || row.integration_content_parked_at);
    if (!force && !inputChanged && !checkTargets && !knownHead && !revertEligible) continue;
    if (!force && !revertEligible && row.integration_content_state === INTEGRATION_CONTENT_STATES.MERGED && !inputChanged) continue;
    if (!byProject.has(row.project)) byProject.set(row.project, []);
    byProject.get(row.project).push(row);
  }

  const spawns = { total: 0, byProject: {}, byCommand: {} };
  const results = [];
  const skipped = { backoff: 0, parked: 0, paths: 0 };
  const remainingRowIds = [];
  for (const [slug, projectRows] of byProject) {
    const eligible = projectRows.filter(row => {
      if (force || (revertBackstopLimit > 0 && row.integration_content_parked_at)) return true;
      const reason = retrySkipReason(row, nowMs);
      if (reason) skipped[reason] += 1;
      return !reason;
    });
    if (!eligible.length) { spawns.byProject[slug] = 0; continue; }
    const projectConfig = projects?.[slug] || null;
    const projectRoot = projectConfig?.path || null;
    let targetRef = canonicalIntegrationRef(projectConfig || {});
    const before = spawns.total;
    let targetHash = null;
    // Supplied heads are scheduling hints, never authority for a batch.
    if (projectRoot) {
      ({ targetRef, targetHash } = await resolveIntegrationTarget(runGit, projectRoot, projectConfig || {}, spawns, {
        timeoutMs,
        label: 'integration-content:target-head',
      }));
    }
    let rows = eligible.filter(row => staleForKnownTarget(row, targetHash, force, nowMs));
    if (!force && targetHash && projectRoot) {
      const pathCache = new Map();
      const relevant = [];
      for (const row of rows) {
        const unchangedInput = row.integration_content_input_hash === row.current_input_hash;
        const moved = normalizedCommit(row.integration_content_target_hash) !== targetHash;
        if (unchangedInput && moved && !await targetTouchesWrittenPaths(row, targetHash,
          { runGit, projectRoot, spawns, timeoutMs }, pathCache)) skipped.paths += 1;
        else relevant.push(row);
      }
      rows = relevant;
    }
    if (!force && revertBackstopLimit > 0) {
      // `prompts` and `prompts_archive` have independent id sequences, so the
      // dedup key must include the source table — a bare row.id can collide
      // across the two.
      const rowKey = row => `${row.__source_table}:${row.id}`;
      const scheduled = new Set(rows.map(rowKey));
      let budget = revertBackstopLimit;
      let parkedBudget = revertBackstopLimit;
      // projectRows preserves collectIntegrationContentCandidates' ORDER BY id
      // DESC, so this is the most-recently-completed MERGED rows first.
      for (const row of projectRows) {
        if (scheduled.has(rowKey(row))) continue;
        if (row.integration_content_state === INTEGRATION_CONTENT_STATES.MERGED && budget > 0) budget -= 1;
        else if (row.integration_content_parked_at && parkedBudget > 0) parkedBudget -= 1;
        else continue;
        rows.push(row);
        scheduled.add(rowKey(row));
      }
    }
    if (Number.isInteger(limit) && limit > 0 && rows.length > limit) {
      remainingRowIds.push(...rows.slice(limit).map(row => Number(row.id)));
      rows = rows.slice(0, limit);
    }
    if (!rows.length) {
      spawns.byProject[slug] = spawns.total - before;
      continue;
    }

    if (!projectRoot || !targetHash) {
      for (const row of rows) {
        const checkedAt = now();
        const commits = row.owned_commits.map(commit => ({
          ...commit,
          state: INTEGRATION_CONTENT_STATES.UNDETERMINED,
          reason: projectRoot ? `integration target ${targetRef} is missing` : 'project repository is unavailable',
        }));
        const state = INTEGRATION_CONTENT_STATES.UNDETERMINED;
        const evidence = {
          method: 'content-replay', state, checkedAt, targetRef, targetHash: null,
          reportedCommit: normalizedCommit(row.reported_commit_hash),
          integratedCommit: normalizedCommit(row.integrated_commit_hash), commits,
        };
        const result = {
          queueRowId: Number(row.id), project: slug, promptNumber: row.prompt_number || null,
          sourceTable: row.__source_table, state, checkedAt, targetRef, targetHash: null,
          inputHash: row.current_input_hash, evidence,
        };
        if (persist) result.persisted = persistResult(db, result);
        results.push(result);
      }
      spawns.byProject[slug] = spawns.total - before;
      continue;
    }

    const tempRoot = await mkdtemp(join(tmpdir(), 'orbit-integration-content-'));
    const indexPath = join(tempRoot, 'index');
    const indexEnv = isolatedGitEnv(indexPath);
    const replayCache = new Map();
    try {
      const loaded = await git(runGit, projectRoot, ['read-tree', targetHash], {
        timeout: timeoutMs,
        label: 'integration-content:read-target-tree',
        env: indexEnv,
      }, spawns);
      for (const row of rows) {
        const checkedAt = now();
        const commits = [];
        if (loaded.status === 0) {
          // Deliberately serial even though the outer task already owns a
          // governor slot: a historical batch must not create a Git burst.
          for (const commit of row.owned_commits) {
            let replay = replayCache.get(commit.hash);
            if (!replay) {
              const checked = await replayCommit({
                runGit, projectRoot, commit, targetHash, indexEnv, tempRoot, spawns, timeoutMs,
              });
              replay = { state: checked.state, reason: checked.reason, reachable: checked.reachable, writtenPaths: checked.writtenPaths };
              replayCache.set(commit.hash, replay);
            }
            commits.push({ ...commit, ...replay });
          }
        } else {
          commits.push(...row.owned_commits.map(commit => ({
            ...commit,
            state: INTEGRATION_CONTENT_STATES.UNDETERMINED,
            reason: `target tree could not be loaded: ${briefError(loaded)}`,
          })));
        }
        await reconcileSupersededCommits({ commits, runGit, projectRoot, tempRoot, spawns, timeoutMs });
        const state = aggregateCommitStates(commits);
        const evidence = {
          method: 'content-replay', state, checkedAt, targetRef, targetHash,
          reportedCommit: normalizedCommit(row.reported_commit_hash),
          integratedCommit: normalizedCommit(row.integrated_commit_hash),
          integrationMethod: row.integration_method || null,
          commits,
          unmergedCommits: commits.filter(commit => commit.state === INTEGRATION_CONTENT_STATES.UNMERGED).map(commit => commit.hash),
          undeterminedCommits: commits.filter(commit => commit.state === INTEGRATION_CONTENT_STATES.UNDETERMINED).map(commit => commit.hash),
        };
        const result = {
          queueRowId: Number(row.id), project: slug, promptNumber: row.prompt_number || null,
          sourceTable: row.__source_table, state, checkedAt, targetRef, targetHash,
          inputHash: row.current_input_hash, evidence,
        };
        if (persist) result.persisted = persistResult(db, result);
        results.push(result);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
    spawns.byProject[slug] = spawns.total - before;
  }

  const tally = {
    merged: results.filter(result => result.state === INTEGRATION_CONTENT_STATES.MERGED).length,
    unmerged: results.filter(result => result.state === INTEGRATION_CONTENT_STATES.UNMERGED).length,
    undetermined: results.filter(result => result.state === INTEGRATION_CONTENT_STATES.UNDETERMINED).length,
  };
  const absenceAndManual = auditContentAbsenceAndManualVerdicts(db, { project, windowMs: auditWindowMs, now });
  return {
    results,
    tally,
    spawns,
    skipped,
    candidateCount: candidates.length,
    remainingRowIds,
    remainingCount: remainingRowIds.length,
    hasMore: remainingRowIds.length > 0,
    contentAbsence: absenceAndManual.contentAbsence,
    manualVerdict: absenceAndManual.manualVerdict,
    verdictProvenance: absenceAndManual.verdictProvenance,
    auditWindow: {
      windowMs: absenceAndManual.windowMs,
      windowStart: absenceAndManual.windowStart,
      windowEnd: absenceAndManual.windowEnd,
      populationCount: absenceAndManual.populationCount,
    },
  };
}
