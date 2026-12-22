// ============================================================================
// #8670 — Replay self-check: the hidden tests must FAIL on base_commit and
// PASS on fix_commit, checked before any model is spent on the replay.
// ----------------------------------------------------------------------------
// Job #132 scored every model as failed because replay hereforit-1470's
// verify command could not even run; nobody learned that until a full
// 15-minute run had finished. This check uses the exact pieces a real replay
// run uses: a benchmark worktree at the commit, installHiddenTests from the
// fix commit, replayVerificationEnv (BENCH_NODE_MODULES_ROOT / NODE_PATH /
// resolve-fallback hook; nothing is ever installed) and runVerification.
//
// Results live beside tasks.json in self-checks.json, keyed by project and
// replay id, with a fingerprint of everything that decides the outcome. A
// changed replay therefore reads as "never checked" until it is checked again.
// ============================================================================

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBenchmarkWorktree, cleanupBenchmarkWorktree } from './queue.js';
import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { runVerification } from './benchmark-verify.js';
import { installHiddenTests, listSavedReplays, normalizeReplay, replayStorageDir, replayVerificationEnv } from './benchmark-replay.js';
import { redactFeedbackText } from './feedback-report.js';

export const REPLAY_CHECK_VERIFY_TIMEOUT_MS = 300_000;
const TAIL_LINES = 12;

export function replaySelfCheckPath(storageDir = replayStorageDir) {
  return join(storageDir, 'coding', 'self-checks.json');
}

export function replayFingerprint(replay) {
  const norm = normalizeReplay(replay) || {};
  const payload = JSON.stringify([norm.base_commit, norm.fix_commit, norm.hidden_tests, norm.verify_command,
    Object.entries(norm.verify_env || {}).sort(([a], [b]) => a.localeCompare(b))]);
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

const keyOf = (project, id) => `${project || ''}:${id || ''}`;

async function readAll(storageDir) {
  try { return JSON.parse(await readFile(replaySelfCheckPath(storageDir), 'utf8')) || {}; } catch { return {}; }
}

/** The stored check for this exact replay content, or null when never (or not since a change) checked. */
export async function readReplaySelfCheck(replay, { project = replay?.project, storageDir = replayStorageDir } = {}) {
  const id = replay?.replay_id || replay?.id;
  const entry = (await readAll(storageDir))[keyOf(project, id)];
  if (!entry) return null;
  return entry.fingerprint === replayFingerprint(replay) ? entry : { ...entry, stale: true };
}

export async function saveReplaySelfCheck(replay, result, { project = replay?.project, storageDir = replayStorageDir } = {}) {
  const path = replaySelfCheckPath(storageDir);
  await mkdir(join(storageDir, 'coding'), { recursive: true });
  const all = await readAll(storageDir);
  all[keyOf(project, replay?.replay_id || replay?.id)] = result;
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(all, null, 2));
  await rename(temp, path);
  return result;
}

/**
 * Remove node_modules links (junctions or symlinks) inside a disposable
 * worktree before `git worktree remove`: removing the tree through a junction
 * deletes the real packages it points at. Only the link is removed.
 */
export async function unlinkNodeModulesLinks(root, { depth = 3 } = {}) {
  const removed = [];
  const walk = async (dir, level) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const path = join(dir, entry.name);
      let info;
      try { info = await lstat(path); } catch { continue; }
      if (info.isSymbolicLink()) {
        if (entry.name === 'node_modules') {
          try { await rmdir(path); } catch { await unlink(path).catch(() => {}); }
          removed.push(path);
        }
        continue;
      }
      if (info.isDirectory() && entry.name !== 'node_modules' && level < depth) await walk(path, level + 1);
    }
  };
  await walk(root, 0);
  return removed;
}

function outputTail(verification) {
  const text = [verification?.stdout, verification?.stderr, verification?.error].filter(Boolean).join('\n');
  return redactFeedbackText(text).trimEnd().split('\n').slice(-TAIL_LINES).map(line => line.slice(0, 300));
}

function describeRun(verification) {
  if (!verification) return 'did not run';
  if (verification.timedOut) return `timed out after ${Math.round((verification.durationMs || 0) / 1000)} s`;
  if (verification.error && verification.exitCode == null) return `could not start (${verification.error})`;
  return `exit code ${verification.exitCode}`;
}

/** Plain-English verdict for a pair of verification results. */
export function judgeReplaySelfCheck({ base, fix, replayId, verifyCommand }) {
  const shell = fix?.shell || base?.shell || 'shell';
  if (!fix?.passed) {
    return { ok: false, reason: `Replay ${replayId}: the verify command \`${verifyCommand}\` fails on fix_commit (${describeRun(fix)}, ${shell}), so no model could ever pass. Make it pass on the fix commit first.` };
  }
  if (base?.passed) {
    return { ok: false, reason: `Replay ${replayId}: the verify command already passes on base_commit, so every model would pass without doing anything. Point hidden_tests at the tests the fix added and make verify_command run them.` };
  }
  return { ok: true, reason: `Replay ${replayId}: the hidden tests fail on base_commit (${describeRun(base)}) and pass on fix_commit, as a replay needs.` };
}

/**
 * Run the self-check and store the result.
 * @returns {Promise<{ checkedAt, ok, basePassed, fixPassed, reason, shell, fingerprint, base, fix, durationMs }>}
 */
export async function runReplaySelfCheck(replay, {
  project = replay?.project, projectRoot, storageDir = replayStorageDir, runGit = defaultRunGitAsync,
  createWorktree = createBenchmarkWorktree, cleanupWorktree = cleanupBenchmarkWorktree,
  verify = runVerification, timeoutMs = REPLAY_CHECK_VERIFY_TIMEOUT_MS, save = true, now = () => new Date(),
} = {}) {
  const started = Date.now();
  const norm = normalizeReplay(replay);
  const replayId = replay?.replay_id || replay?.id || 'replay';
  if (!norm?.hidden_tests?.length) throw new TypeError(`Replay ${replayId} has no hidden tests to check`);
  if (!projectRoot) throw new TypeError('projectRoot is required for a replay self-check');
  if (storageDir === replayStorageDir) await listSavedReplays(); // installs the resolve-fallback hook the env points at
  const env = replayVerificationEnv(norm, projectRoot, storageDir);
  const safeId = String(replayId).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
  const runAt = async (commit, label) => {
    const wt = await createWorktree(projectRoot, `replay-check-${safeId}-${label}-${Date.now().toString(36)}`, { runGit, baseCommit: commit });
    if (!wt.ok) return { ran: false, passed: false, exitCode: null, error: `worktree at ${label}_commit failed: ${wt.error}` };
    try {
      await installHiddenTests(wt.path, norm, { projectRoot, runGit });
      return await verify(wt.path, norm.verify_command, { env, timeoutMs, runId: `replay-check-${label}` });
    } catch (error) {
      return { ran: false, passed: false, exitCode: null, error: String(error?.message || error) };
    } finally {
      if (existsSync(wt.path)) await unlinkNodeModulesLinks(wt.path).catch(() => {});
      await cleanupWorktree(projectRoot, wt.path, { runGit }).catch(() => {});
    }
  };
  const base = await runAt(norm.base_commit, 'base');
  const fix = await runAt(norm.fix_commit, 'fix');
  const verdict = judgeReplaySelfCheck({ base, fix, replayId, verifyCommand: norm.verify_command });
  const result = {
    replayId, project: project || null, checkedAt: now().toISOString(), fingerprint: replayFingerprint(replay),
    ok: verdict.ok, basePassed: !!base.passed, fixPassed: !!fix.passed, reason: verdict.reason,
    shell: fix.shell || base.shell || null, durationMs: Date.now() - started,
    base: { exitCode: base.exitCode ?? null, timedOut: !!base.timedOut, tail: outputTail(base) },
    fix: { exitCode: fix.exitCode ?? null, timedOut: !!fix.timedOut, tail: outputTail(fix) },
  };
  if (save) await saveReplaySelfCheck(replay, result, { project, storageDir });
  return result;
}
