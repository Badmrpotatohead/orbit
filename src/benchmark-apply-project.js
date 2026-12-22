// ============================================================================
// Benchmark Mode — Apply Winner to the REAL project (#4724)
// ----------------------------------------------------------------------------
// The last mile of the product promise: after a bake-off picks a winner, land
// that run's change in the actual project — honestly and safely.
//
// This module is DELIBERATELY separate from benchmark-apply.js. That file is
// the frozen worktree apply contract (#3862); its applyToWorktree() full-file
// write loop is NOT atomic and was designed for disposable per-run worktrees.
// It must never run directly against the real project. Here we apply ONLY a
// persisted unified diff, guarded by:
//   1. a hard refusal on a dirty tree (staged/unstaged/untracked/renamed all
//      count) BEFORE reading or applying the patch,
//   2. a disposable preflight worktree at the target HEAD — the exact apply
//      mode is rehearsed there first, so the real tree is only touched once the
//      patch is proven to apply,
//   3. a clean revert on any unexpected failure (never a half-applied tree),
//   4. NEVER an auto-commit — the result lands as uncommitted working changes.
//
// Applyability is derived only from PERSISTED artifacts on the job's run
// records (benchmark_jobs.runs — record.diff / diffTruncated / sec). Agentic
// runs persist a unified diff; API-mode runs persist apply METADATA only
// (record.apply.kind/filesChanged) and are therefore NOT applyable here.
// ============================================================================

import { spawnSync } from './instrumented-child-process.js';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getBenchmarkJob } from './benchmark-store.js';
import { filesFromDiff } from './benchmark-apply.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';

// Not-applyable reason codes — stable strings the UI/MCP branch on.
export const NOT_APPLYABLE = Object.freeze({
  NO_WINNER: 'no-winner',
  RUN_NOT_FOUND: 'run-not-found',
  ABANDONED: 'abandoned',
  DISQUALIFIED: 'disqualified',
  TRUNCATED: 'truncated',
  NO_ARTIFACT: 'no-artifact',
  API_METADATA_ONLY: 'api-metadata-only',
  FILE_BLOCKS: 'file-blocks-not-yet-supported',
});

// Apply outcome states — the shape the verdict UI renders.
export const APPLY_STATE = Object.freeze({
  APPLIED: 'applied',
  REFUSED_DIRTY: 'refused-dirty',
  CONFLICT: 'conflict',
  NOT_APPLYABLE: 'not-applyable',
  ERROR: 'error',
});

function git(cwd, args, timeout = 30_000) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout, windowsHide: process.platform === 'win32',
  });
}

/** Porcelain paths → the human-facing list of what makes the tree dirty. */
function parsePorcelain(out) {
  return String(out || '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter(Boolean)
    .map((l) => {
      const p = l.length > 3 ? l.slice(3) : l;
      const arrow = p.indexOf(' -> ');
      return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, '');
    });
}

/**
 * Is the working tree dirty? Staged, unstaged, untracked, deleted, renamed and
 * conflicted all count — `git status --porcelain` reports every one of them.
 * @returns {{ dirty:boolean, paths:string[], error:string|null }}
 */
export function getTreeDirtyState(projectRoot) {
  const r = git(projectRoot, ['status', '--porcelain']);
  if (r.status !== 0) {
    return { dirty: true, paths: [], error: (r.stderr || r.stdout || 'git status failed').trim() };
  }
  const paths = parsePorcelain(r.stdout);
  return { dirty: paths.length > 0, paths, error: null };
}

// ── Applyability gate (server-side, from persisted run records) ──────────────

function verifyPassed(record) {
  return !!(record && record.verification && record.verification.passed === true);
}

/**
 * Gate one persisted run record. Never reconstructs assumptions — reads only
 * the persisted artifact fields (diff / diffTruncated / sec / apply / outcome).
 * @returns {{ applyable:boolean, reason:string|null }}
 */
export function gateRunRecord(record) {
  if (!record) return { applyable: false, reason: NOT_APPLYABLE.RUN_NOT_FOUND };

  // Secret-scan confirmed-disqualifying → never applyable (walls, not weights).
  const sec = record.sec || null;
  if (sec && sec.tier === 'confirmed' && sec.disqualify) {
    return { applyable: false, reason: NOT_APPLYABLE.DISQUALIFIED };
  }

  // Terminal only — an abandoned run never produced a real change.
  if (record.outcome === 'abandoned' || record.failureMode === 'abandoned') {
    return { applyable: false, reason: NOT_APPLYABLE.ABANDONED };
  }

  const diff = typeof record.diff === 'string' ? record.diff : '';
  const hasDiff = !!diff.trim();

  if (!hasDiff) {
    // API-mode runs persist apply metadata but not the original diff/blocks.
    const apply = record.apply || null;
    if (apply && (apply.kind || (Array.isArray(apply.filesChanged) && apply.filesChanged.length))) {
      return {
        applyable: false,
        reason: apply.kind === 'full_file' ? NOT_APPLYABLE.FILE_BLOCKS : NOT_APPLYABLE.API_METADATA_ONLY,
      };
    }
    return { applyable: false, reason: NOT_APPLYABLE.NO_ARTIFACT };
  }

  // A diff captured past the byte cap cannot be trusted to apply whole.
  if (record.diffTruncated === true) {
    return { applyable: false, reason: NOT_APPLYABLE.TRUNCATED };
  }

  return { applyable: true, reason: null };
}

/** The canonical winner model from stored server-side results (never client). */
export function winnerModelFromJob(job) {
  const pick = job && job.results && job.results.verdict && job.results.verdict.picks
    ? job.results.verdict.picks.bestOverall
    : null;
  if (!pick) return null;
  return { model: pick.model || null, label: pick.label || pick.model || null };
}

function jobRunRecords(job) {
  return Array.isArray(job && job.runs) ? job.runs.filter(Boolean) : [];
}

function recordsForModel(records, wm) {
  if (!wm) return [];
  return records.filter((r) => {
    if (wm.model != null && r.model !== wm.model) return false;
    if (wm.label != null && (r.label || r.model) !== wm.label) return false;
    return true;
  });
}

/**
 * Among a model's runs, the representative one to apply: applyable first, then
 * a run whose verification passed, then the lowest sample index for stability.
 */
function representativeRun(records) {
  const applyable = records.filter((r) => gateRunRecord(r).applyable);
  if (!applyable.length) return null;
  applyable.sort((a, b) => {
    const av = verifyPassed(a) ? 0 : 1;
    const bv = verifyPassed(b) ? 0 : 1;
    if (av !== bv) return av - bv;
    return (a.runIndex || 0) - (b.runIndex || 0);
  });
  return applyable[0];
}

/**
 * Resolve which run to apply — fully server-side.
 * @param {object} job
 * @param {number|string|null} runId  omitted → the canonical winner
 * @returns {{ ok:boolean, runId:number|null, record:object|null, reason:string|null,
 *             winner:{model,label}|null }}
 */
export function resolveApplyTarget(job, runId = null) {
  const records = jobRunRecords(job);
  const winner = winnerModelFromJob(job);

  if (runId != null && runId !== '') {
    const id = Number(runId);
    const rec = records.find((r) => Number(r.benchmarkRunId) === id) || null;
    if (!rec) return { ok: false, runId: id, record: null, reason: NOT_APPLYABLE.RUN_NOT_FOUND, winner };
    const gate = gateRunRecord(rec);
    return { ok: gate.applyable, runId: id, record: rec, reason: gate.reason, winner };
  }

  if (!winner) return { ok: false, runId: null, record: null, reason: NOT_APPLYABLE.NO_WINNER, winner: null };
  const modelRecs = recordsForModel(records, winner);
  const rep = representativeRun(modelRecs);
  if (!rep) {
    // Surface a specific reason from the winner's best-known record.
    const reason = modelRecs.length ? gateRunRecord(modelRecs[0]).reason : NOT_APPLYABLE.NO_ARTIFACT;
    return { ok: false, runId: null, record: null, reason, winner };
  }
  return { ok: true, runId: Number(rep.benchmarkRunId), record: rep, reason: null, winner };
}

/**
 * Per-run applyability introspection for the verdict UI. Returns a real runId
 * for every persisted run so "Apply this one instead" can pass one — the same
 * server-side gates decide whether each is applyable.
 */
export function resolveApplyCandidates(job) {
  const records = jobRunRecords(job);
  const winner = winnerModelFromJob(job);
  const target = resolveApplyTarget(job, null);
  const winnerRunId = target.ok ? target.runId : null;
  const candidates = records
    .filter((r) => r.benchmarkRunId != null)
    .map((r) => {
      const gate = gateRunRecord(r);
      return {
        runId: Number(r.benchmarkRunId),
        model: r.model || null,
        label: r.label || r.model || null,
        provider: r.provider || null,
        sampleIndex: r.runIndex ?? null,
        applyable: gate.applyable,
        reason: gate.reason,
        verifyPassed: verifyPassed(r),
        diffTruncated: r.diffTruncated === true,
        isWinnerRun: winnerRunId != null && Number(r.benchmarkRunId) === winnerRunId,
      };
    });
  return { winner, winnerRunId, candidates };
}

// ── Preflight worktree + real-project apply ──────────────────────────────────

const STRATEGY_ARGS = {
  strict: (patch) => ['apply', '--whitespace=nowarn', patch],
  '3way': (patch) => ['apply', '--3way', '--whitespace=nowarn', patch],
};

function tmpPath(suffix) {
  return join(tmpdir(), `orbit-bench-apply-${process.pid}-${Date.now()}-${suffix}`);
}

function removeWorktree(projectRoot, wtPath) {
  return removeOwnedWorktree({
    projectRoot,
    worktreePath: wtPath,
    force: true, // disposable benchmark preflight tree
    ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
  });
}

/**
 * Rehearse the apply in a disposable worktree at the target HEAD and report the
 * strategy that lands it cleanly. The real tree is never touched here.
 * @returns {{ ok:boolean, strategy:string|null, error:string|null }}
 */
function preflightApply(projectRoot, patchPath) {
  const head = git(projectRoot, ['rev-parse', 'HEAD']);
  const baseRef = head.status === 0 ? head.stdout.trim() : 'HEAD';
  const wtPath = tmpPath('preflight');
  const add = git(projectRoot, ['worktree', 'add', '--detach', wtPath, baseRef]);
  if (add.status !== 0) {
    return { ok: false, strategy: null, error: `preflight worktree failed: ${(add.stderr || add.stdout || '').trim()}` };
  }
  try {
    for (const strategy of ['strict', '3way']) {
      const r = git(wtPath, STRATEGY_ARGS[strategy](patchPath));
      if (r.status === 0) return { ok: true, strategy, error: null };
    }
    return { ok: false, strategy: null, error: 'patch does not apply onto the current HEAD' };
  } finally {
    removeWorktree(projectRoot, wtPath);
  }
}

/** Restore just the diff's paths to HEAD; remove files that HEAD never had. */
function revertPaths(projectRoot, paths) {
  for (const p of paths) {
    const co = git(projectRoot, ['checkout', 'HEAD', '--', p]);
    if (co.status !== 0) {
      try { rmSync(join(projectRoot, p), { force: true }); } catch { /* best effort */ }
    }
  }
}

/**
 * Apply a persisted unified diff to the real project as UNCOMMITTED changes.
 * Refuses a dirty tree, rehearses in a preflight worktree, and reverts cleanly
 * on any unexpected failure. Never commits.
 * @returns {{ ok:boolean, state:string, filesChanged:string[], paths:string[],
 *             strategy:string|null, error:string|null }}
 */
export function applyDiffToProject(projectRoot, diff) {
  if (!projectRoot) {
    return { ok: false, state: APPLY_STATE.ERROR, filesChanged: [], paths: [], strategy: null, error: 'projectRoot required' };
  }
  const patch = typeof diff === 'string' ? diff : '';
  if (!patch.trim()) {
    return { ok: false, state: APPLY_STATE.ERROR, filesChanged: [], paths: [], strategy: null, error: 'empty diff' };
  }

  // (1) Refuse a dirty tree BEFORE reading/applying anything.
  const dirt = getTreeDirtyState(projectRoot);
  if (dirt.error) {
    return { ok: false, state: APPLY_STATE.ERROR, filesChanged: [], paths: [], strategy: null, error: dirt.error };
  }
  if (dirt.dirty) {
    return { ok: false, state: APPLY_STATE.REFUSED_DIRTY, filesChanged: [], paths: dirt.paths, strategy: null, error: null };
  }

  const paths = filesFromDiff(patch);
  const patchPath = tmpPath('patch.diff');
  let normalized = patch.replace(/\r\n/g, '\n');
  if (!normalized.endsWith('\n')) normalized += '\n';

  try {
    writeFileSync(patchPath, normalized, 'utf8');

    // (2) Rehearse in a disposable worktree at HEAD — never the real tree.
    const pre = preflightApply(projectRoot, patchPath);
    if (!pre.ok) {
      return { ok: false, state: APPLY_STATE.CONFLICT, filesChanged: [], paths, strategy: null, error: pre.error };
    }

    // (3) Apply for real with the exact rehearsed mode → uncommitted changes.
    const r = git(projectRoot, STRATEGY_ARGS[pre.strategy](patchPath));
    if (r.status === 0) {
      return { ok: true, state: APPLY_STATE.APPLIED, filesChanged: paths, paths: [], strategy: pre.strategy, error: null };
    }
    // Unexpected (preflight succeeded identically) — leave no half-applied tree.
    revertPaths(projectRoot, paths);
    return { ok: false, state: APPLY_STATE.CONFLICT, filesChanged: [], paths, strategy: pre.strategy, error: (r.stderr || r.stdout || '').trim() };
  } catch (err) {
    return { ok: false, state: APPLY_STATE.ERROR, filesChanged: [], paths, strategy: null, error: err.message };
  } finally {
    try { rmSync(patchPath, { force: true }); } catch { /* best effort */ }
  }
}

// ── Apply-event audit trail (additive column benchmark_jobs.apply_events) ─────

function ensureApplyEventsColumn(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(benchmark_jobs)').all().map((c) => c.name));
  if (!cols.has('apply_events')) {
    try { db.exec('ALTER TABLE benchmark_jobs ADD COLUMN apply_events TEXT'); }
    catch (err) { console.warn('[benchmark] add column apply_events skipped:', err.message); }
  }
}

/** Actor is NEVER omitted — user > mcp tool > system/unknown. */
export function normalizeApplyActor(actor) {
  if (actor && typeof actor === 'object' && actor.type) {
    return { type: String(actor.type), name: actor.name != null ? String(actor.name) : null };
  }
  if (typeof actor === 'string' && actor.trim()) {
    return { type: 'user', name: actor.trim() };
  }
  return { type: 'system', name: 'unknown' };
}

export function recordApplyEvent(db, jobId, event = {}) {
  ensureApplyEventsColumn(db);
  const row = db.prepare('SELECT apply_events FROM benchmark_jobs WHERE id = ?').get(jobId);
  if (!row) return { ok: false };
  let arr = [];
  try { arr = JSON.parse(row.apply_events || '[]') || []; } catch { arr = []; }
  arr.push({
    actor: normalizeApplyActor(event.actor),
    at: event.at || new Date().toISOString(),
    runId: event.runId ?? null,
    outcome: event.outcome || null,
    reason: event.reason || null,
    filesChanged: Array.isArray(event.filesChanged) ? event.filesChanged : [],
  });
  db.prepare('UPDATE benchmark_jobs SET apply_events = ? WHERE id = ?').run(JSON.stringify(arr.slice(-100)), jobId);
  return { ok: true };
}

export function getApplyEvents(db, jobId) {
  ensureApplyEventsColumn(db);
  const row = db.prepare('SELECT apply_events FROM benchmark_jobs WHERE id = ?').get(jobId);
  if (!row) return [];
  try { return JSON.parse(row.apply_events || '[]') || []; } catch { return []; }
}

/**
 * Orchestrate an apply request — the ONE source of truth shared by the HTTP
 * route and the MCP tool. Resolves the run server-side, applies safely, records
 * the event, and returns a { statusCode, body } pair.
 *
 * @param {object} p
 * @param {object}   p.db
 * @param {number}   p.jobId
 * @param {string}   p.projectRoot   resolved FROM THE JOB, never client input
 * @param {number|string|null} [p.runId]
 * @param {object}   [p.actor]
 * @param {(root:string,diff:string)=>object} [p.applyImpl]  test seam
 */
export function applyBenchmarkResult({ db, jobId, projectRoot, runId = null, actor = null, applyImpl = applyDiffToProject } = {}) {
  const id = Number(jobId);
  const job = getBenchmarkJob(db, id);
  if (!job) return { statusCode: 404, body: { ok: false, error: `benchmark job #${jobId} not found` } };
  if (!projectRoot) return { statusCode: 400, body: { ok: false, error: 'project has no path' } };

  const at = new Date().toISOString();
  const act = normalizeApplyActor(actor);

  const target = resolveApplyTarget(job, runId);
  if (!target.ok) {
    recordApplyEvent(db, id, { actor: act, at, runId: target.runId ?? null, outcome: APPLY_STATE.NOT_APPLYABLE, reason: target.reason });
    return {
      statusCode: 200,
      body: {
        ok: false,
        state: APPLY_STATE.NOT_APPLYABLE,
        reason: target.reason,
        runId: target.runId ?? null,
        winner: target.winner || null,
      },
    };
  }

  const result = applyImpl(projectRoot, target.record.diff);
  recordApplyEvent(db, id, {
    actor: act, at, runId: target.runId, outcome: result.state,
    reason: result.error || null, filesChanged: result.filesChanged || [],
  });

  const verificationCommand = job.verificationCmd || job.config?.verification || null;
  return {
    statusCode: result.ok ? 200 : 409,
    body: {
      ok: result.ok,
      state: result.state,
      runId: target.runId,
      winner: target.winner || null,
      filesChanged: result.filesChanged || [],
      paths: result.paths || [],
      strategy: result.strategy || null,
      verificationCommand,
      error: result.error || null,
    },
  };
}
