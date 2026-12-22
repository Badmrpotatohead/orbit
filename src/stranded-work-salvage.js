// A run that reaches a terminal FAILED/PARTIAL state without committing leaves its file
// edits sitting in the shared worktree. Nothing owns them afterwards, so the next run to
// commit sweeps them in under its own prompt number — or a reset discards them entirely.
// Either way the work is lost as work: unattributed or gone.
//
// Observed on BLC 2026-07-26. #1034, #1035 and #1038 all reached FAILED with no commit
// inside ~20 minutes, while #1037 and #1039 kept running in the same tree. HEAD stayed
// at #1033 while 27 files and 859 insertions accumulated uncommitted — booking API work
// from #1035, contrast tokens from #1034, admin work from #1037 — all mixed together
// with no record of which run produced what.
//
// None of those runs actually failed at the work. Their verdict headlines were scraped
// terminal fragments ("Failed: [15:16:38] </completion_report>") with entirely null
// evidence — the report could not be parsed, so the run was called failed while its
// edits sat on disk.
//
// This plans a NON-DESTRUCTIVE capture: when the tree is quiet, write the uncommitted
// work (tracked edits and new untracked files) to .orbit/salvage/ as a patch, with a
// manifest naming the runs that plausibly produced it. It never commits, resets, or
// stages anything in the project's index. Losing work must be impossible; deciding
// what the work belongs to is a judgement the operator makes with the manifest in hand.
//
// Modelled on runIndexJanitor, which already refuses to act while a live run owns the
// paths and writes its patch before touching the index.

import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';

// Any of these means a run may still be writing, so the tree is not ours to read as
// finished. Fail closed exactly like indexJanitorOwnership.
export const SALVAGE_LIVE_STATUSES = Object.freeze(new Set([
  'running', 'launching', 'awaiting_input', 'needs_input', 'finalizing', 'pending_confirmation',
]));

// A run is a salvage candidate only once it is terminal AND produced no commit.
export const SALVAGE_STRANDED_STATUSES = Object.freeze(new Set(['failed', 'partial', 'cancelled']));

// How far back a terminal run stays a plausible author of uncommitted bytes.
export const SALVAGE_LOOKBACK_MS = 6 * 60 * 60_000;

// The patch is built in a COPY of the index. `git diff HEAD` alone omits files a
// run created but never added, so the copy first records the working tree:
//   1. tracked edits and deletions, including tracked files under .orbit/ other
//      than runs/ (the scope `git diff HEAD` always had);
//   2. untracked, non-ignored files outside .orbit/, which holds Orbit's own
//      scratch and this salvage output (a later capture must not nest earlier
//      patches).
const STRANDED_ADD_STEPS = Object.freeze([
  Object.freeze(['add', '-u', '--', '.', ':(exclude).orbit/runs/**']),
  Object.freeze(['add', '-A', '--', '.', ':(exclude).orbit/**']),
]);
// Git writes the patch file itself (--output): routed through a runner's stdout it
// was clamped at 64K mid-hunk, trimmed of its final newline, and decoded as UTF-8,
// and any of those leaves a patch `git apply` rejects. The remaining flags keep
// user diff config (textconv, noprefix, external diff, color) out of the patch.
const STRANDED_DIFF_ARGS = Object.freeze([
  'diff', '--cached', 'HEAD', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color',
  '--src-prefix=a/', '--dst-prefix=b/',
]);
const STRANDED_DIFF_PATHS = Object.freeze(['--', '.', ':(exclude).orbit/runs/**']);

function parseTime(value) {
  if (!value) return null;
  const normalized = typeof value === 'string' ? value.replace(' ', 'T') : value;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function hasCommit(row) {
  const candidates = [row?.commit_verified_hash, row?.reported_commit_hash, row?.commit];
  return candidates.some(value => typeof value === 'string' && value.trim().length >= 7);
}

/**
 * Decide whether to capture stranded work, and which runs plausibly authored it.
 * Pure: it decides, the caller writes.
 *
 * @param {Array<object>} rows      prompt rows for one project
 * @param {string[]} changedPaths   uncommitted paths (git status)
 * @param {number} now
 * @param {number} lookbackMs
 */
export function planStrandedWorkSalvage({
  rows = [],
  changedPaths = [],
  now = Date.now(),
  lookbackMs = SALVAGE_LOOKBACK_MS,
} = {}) {
  const paths = (Array.isArray(changedPaths) ? changedPaths : [])
    .map(value => String(value || '').trim())
    .filter(path => path && !path.replace(/\\/g, '/').startsWith('.orbit/runs/'));
  if (!paths.length) return { salvage: false, reason: 'tree-clean' };

  const all = Array.isArray(rows) ? rows : [];

  // Fail closed: a live run may be mid-write, and its bytes are not stranded.
  const live = all.filter(row => SALVAGE_LIVE_STATUSES.has(String(row?.status || '').toLowerCase()));
  if (live.length) {
    return {
      salvage: false,
      reason: 'live-run',
      liveRunIds: live.map(row => Number(row.id)).filter(Number.isSafeInteger),
    };
  }

  const window = Number.isFinite(Number(lookbackMs)) && Number(lookbackMs) > 0
    ? Number(lookbackMs)
    : SALVAGE_LOOKBACK_MS;

  const candidates = all
    .filter(row => SALVAGE_STRANDED_STATUSES.has(String(row?.status || '').toLowerCase()))
    .filter(row => !hasCommit(row))
    .map(row => ({
      rowId: Number(row.id),
      promptNumber: row.prompt_number != null ? String(row.prompt_number) : null,
      status: String(row.status || '').toLowerCase(),
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null,
      completedMs: parseTime(row.completed_at),
    }))
    .filter(row => Number.isSafeInteger(row.rowId))
    .filter(row => row.completedMs != null && now - row.completedMs <= window)
    .sort((a, b) => (b.completedMs || 0) - (a.completedMs || 0));

  if (!candidates.length) return { salvage: false, reason: 'no-stranded-runs', changedPaths: paths };

  return { salvage: true, candidates, changedPaths: paths };
}

/**
 * Capture stranded work as a patch plus manifest. Writes only: the project's index,
 * HEAD and working tree are never touched. `git add` runs against a temporary copy of
 * the index (GIT_INDEX_FILE) that is deleted afterwards, and git writes the patch file
 * itself. The worst case is a redundant patch on disk; work cannot be lost.
 *
 * Runs on the launch path. A stranded diff can be very large under a contended
 * repository, so Git runs through the injected worker-backed io.git and every file
 * operation is async.
 *
 * IO is injected so the decision and the writing can be tested apart. The file hooks
 * default to node:fs/promises.
 *
 * @param {object} io
 * @param {(args: string[], options?: {env?: object}) => Promise<{ok: boolean, stdout: string}>} io.git
 *   runs in the project root and must apply options.env (GIT_INDEX_FILE)
 * @param {(dir: string) => Promise<void>} [io.mkdir]
 * @param {(path: string, data: string) => Promise<void>} [io.writeFile]
 * @param {(from: string, to: string) => Promise<void>} [io.copyFile]
 * @param {(path: string) => Promise<void>} [io.removeFile]
 * @param {(path: string) => Promise<number>} [io.fileSize]
 * @param {() => string} [io.now]  ISO timestamp
 */
export async function captureStrandedWorkAsync({ project, plan, salvageDir, io, log = () => {} } = {}) {
  if (!plan?.salvage) return { captured: false, reason: plan?.reason || 'no-plan' };
  if (!io?.git) return { captured: false, reason: 'io-unavailable' };
  const fsio = {
    mkdir: dir => mkdir(dir, { recursive: true }),
    writeFile: (path, data) => writeFile(path, data, { encoding: 'utf8', mode: 0o600 }),
    copyFile: (from, to) => copyFile(from, to),
    removeFile: path => rm(path, { force: true }),
    fileSize: async path => (await stat(path)).size,
    ...io,
  };
  const writeFailed = err => ({ captured: false, reason: 'write-failed', error: String(err?.message || err) });

  const capturedAt = io.now ? io.now() : new Date().toISOString();
  const stamp = capturedAt.replace(/[:.]/g, '-');
  const patchFile = `stranded-${stamp}.patch`;
  const patchPath = `${salvageDir}/${patchFile}`;
  const indexPath = `${patchPath}.index`;

  const realIndex = await io.git(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  if (!realIndex?.ok) return { captured: false, reason: 'diff-failed' };
  try {
    await fsio.mkdir(salvageDir);
    // Starting from the real index keeps staged and force-added paths in scope.
    await fsio.copyFile(String(realIndex.stdout || '').trim(), indexPath);
    // Created first so the patch keeps the restrictive mode when git fills it.
    await fsio.writeFile(patchPath, '');
  } catch (err) {
    await discardFiles(fsio, [indexPath, patchPath]);
    return writeFailed(err);
  }

  let keepPatch = false;
  try {
    const env = { GIT_INDEX_FILE: indexPath };
    for (const args of STRANDED_ADD_STEPS) {
      if (!(await io.git([...args], { env }))?.ok) return { captured: false, reason: 'diff-failed' };
    }
    const diff = await io.git([...STRANDED_DIFF_ARGS, `--output=${patchPath}`, ...STRANDED_DIFF_PATHS], { env });
    if (!diff?.ok) return { captured: false, reason: 'diff-failed' };
    try {
      if (!(await fsio.fileSize(patchPath))) return { captured: false, reason: 'empty-diff' };
      keepPatch = true;
      await fsio.writeFile(
        `${patchPath}.json`,
        `${JSON.stringify(buildStrandedSalvageManifest({ project, plan, patchFile, capturedAt }), null, 2)}\n`,
      );
    } catch (err) {
      return writeFailed(err);
    }
  } finally {
    await discardFiles(fsio, keepPatch ? [indexPath] : [indexPath, patchPath]);
  }

  const numbers = plan.candidates.map(c => `#${c.promptNumber ?? `q${c.rowId}`}`).join(', ');
  log(`[stranded-salvage] ${project}: captured ${plan.changedPaths.length} uncommitted path(s) left by ${numbers} -> ${patchFile}`);
  return { captured: true, patchFile, candidates: plan.candidates, changedPaths: plan.changedPaths };
}

async function discardFiles(fsio, paths) {
  for (const path of paths) {
    try { await fsio.removeFile(path); } catch { /* a leftover temp file loses no work */ }
  }
}

/**
 * Manifest recorded beside the patch. Deliberately records that attribution is a
 * best-effort ordering, not a claim: several runs commonly overlap in one shared tree.
 */
export function buildStrandedSalvageManifest({ project, plan, patchFile, capturedAt }) {
  return {
    project: project || null,
    capturedAt: capturedAt || null,
    patchFile: patchFile || null,
    changedPaths: plan?.changedPaths || [],
    note: 'Candidates are terminal runs with no commit, most recent first. Several runs '
      + 'can share one worktree, so this is an ordering of plausible authors rather than '
      + 'an attribution. Apply with: git apply <patch>',
    candidates: (plan?.candidates || []).map(candidate => ({
      queueRowId: candidate.rowId,
      promptNumber: candidate.promptNumber,
      status: candidate.status,
      startedAt: candidate.startedAt,
      completedAt: candidate.completedAt,
    })),
  };
}
