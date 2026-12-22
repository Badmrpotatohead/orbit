/**
 * Sandbox Runner — Phase 1c (Prompt #1759)
 *
 * Owns the per-prompt sub-branch lifecycle for Sandbox Mode sessions:
 *   1. Ensure session branch + persistent session-branch worktree exist
 *   2. Create per-prompt sub-branch worktree under .orbit-sandbox/<sub-branch>/
 *   3. After successful execution: auto-commit, accumulation merge, cleanup
 *   4. On merge conflict: flip session.status='conflict' and auto-queue a
 *      conflict-resolution prompt (complexity:medium → routes to Anthropic)
 *
 * Architecture: per-prompt sub-branch within session (Option A, spec v1.3).
 */

import { withRunTrailer } from './orbit-run-trailer.js';
import { spawnSync } from './instrumented-child-process.js';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getDb, enqueue as queueEnqueueFn } from './queue.js';
import { sandboxWorktreePath } from './sandbox-paths.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';

export const SANDBOX_PREAMBLE = [
  '⚠ SANDBOX MODE ACTIVE: This execution is isolated from the live project.',
  '- Do NOT run database migrations',
  '- Do NOT write to Firestore, Supabase, or any external database',
  '- Do NOT make external API calls (webhooks, push notifications, third-party mutations)',
  '- File writes only — isolated to a git worktree, will not affect main until Promote',
  '',
].join('\n');

function _git(args, cwd, timeout = 30_000) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: process.platform === 'win32',
  });
}

function _removeSandboxWorktree(projectRoot, worktreePath, reason) {
  return removeOwnedWorktree({
    projectRoot,
    worktreePath,
    force: true, // sandbox branches retain the durable source before teardown
    ownership: { rowActive: false, rowState: reason, ownerPid: null, ownerProcessStartedAt: null },
  });
}

const SANDBOX_TERMINAL_STATUSES = new Set(['promoted', 'discarded']);
const SANDBOX_STATUS_TRANSITIONS = {
  active: new Set(['healthy', 'paused', 'conflict', 'promoting', 'discarded']),
  healthy: new Set(['active', 'paused', 'conflict', 'promoting', 'discarded']),
  paused: new Set(['active', 'healthy', 'conflict', 'discarded']),
  promoting: new Set(['promoted', 'conflict']),
  conflict: new Set(['active', 'paused', 'discarded']),
};

function _setSandboxSessionStatus(sessionId, nextStatus, log = () => {}) {
  try {
    const row = getDb().prepare(`SELECT status FROM sandbox_sessions WHERE id = ?`).get(sessionId);
    if (!row) {
      log(`[sandbox] status update aborted: session ${sessionId} not found`);
      return false;
    }
    const current = row.status || 'active';
    if (SANDBOX_TERMINAL_STATUSES.has(current)) {
      log(`[sandbox] ERROR: attempted ${current} -> ${nextStatus} on terminal sandbox session ${sessionId}; aborted`);
      return false;
    }
    if (!SANDBOX_STATUS_TRANSITIONS[current]?.has(nextStatus)) {
      log(`[sandbox] ERROR: invalid sandbox status transition ${current} -> ${nextStatus} for session ${sessionId}; aborted`);
      return false;
    }
    getDb().prepare(`UPDATE sandbox_sessions SET status = ? WHERE id = ?`).run(nextStatus, sessionId);
    log(`[sandbox] sandbox_sessions.id=${sessionId} status ${current} -> ${nextStatus}`);
    return true;
  } catch (e) {
    log(`[sandbox] failed to set session ${sessionId} to ${nextStatus}: ${e.message}`);
    return false;
  }
}

export function detectSandboxDefaultBranch(projectRoot, projectConfig = null) {
  if (projectConfig?.settings?.worktree?.workspaceBranch) {
    const configured = String(projectConfig?.gitPublish?.branch || '').trim().replace(/^refs\/heads\//, '');
    if (!configured || !_branchExists(projectRoot, configured)) {
      throw new Error('Configured workspace projects require a resolvable gitPublish.branch for sandbox defaults');
    }
    return configured;
  }
  try {
    const r = _git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], projectRoot, 5_000);
    if (r.status === 0 && r.stdout) {
      const ref = r.stdout.trim().replace(/^origin\//, '');
      if (ref) return ref;
    }
  } catch { /* ignore */ }
  try {
    const locals = _git(['branch', '--list', '--format=%(refname:short)'], projectRoot, 5_000);
    const list = (locals.stdout || '').split(/\r?\n/).map(s => s.trim());
    if (list.includes('master') && !list.includes('main')) return 'master';
    if (list.includes('main')) return 'main';
  } catch { /* ignore */ }
  return 'master';
}

function _branchExists(projectRoot, branch) {
  const r = _git(['branch', '--list', branch], projectRoot, 5_000);
  return r.status === 0 && (r.stdout || '').trim().length > 0;
}

function _revParse(cwd, ref) {
  const r = _git(['rev-parse', '--verify', ref], cwd, 5_000);
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

function _isAncestor(cwd, ancestorRef, descendantRef) {
  const r = _git(['merge-base', '--is-ancestor', ancestorRef, descendantRef], cwd, 10_000);
  return r.status === 0;
}

function _flagSandboxAccumulationFailed(sessionId, log = () => {}) {
  try {
    const db = getDb();
    const row = db.prepare(`SELECT status FROM sandbox_sessions WHERE id = ?`).get(sessionId);
    if (!row) return;
    db.prepare(`UPDATE sandbox_sessions SET accumulation_failed = 1 WHERE id = ?`).run(sessionId);
    if (['active', 'healthy'].includes(row.status || 'active')) {
      _setSandboxSessionStatus(sessionId, 'paused', log);
    }
  } catch (e) {
    log(`[sandbox] failed to flag accumulation_failed for session ${sessionId}: ${e.message}`);
  }
}

function _validatePriorSandboxAccumulation({ row, sessionRow, sessionBranch, projectRoot, log = () => {} }) {
  const sessionHead = _revParse(projectRoot, sessionBranch);
  if (!sessionHead) {
    return { ok: false, error: `Sandbox session branch '${sessionBranch}' cannot be resolved` };
  }

  let completedRows = [];
  try {
    completedRows = getDb().prepare(`
      SELECT id
      FROM prompts
      WHERE sandbox_session_id = ?
        AND status = 'completed'
        AND id < ?
      ORDER BY id ASC
    `).all(sessionRow.id, row.id);
  } catch (e) {
    return { ok: false, error: `Failed to verify prior sandbox prompts: ${e.message}` };
  }

  const unmerged = [];
  const legacyMissing = [];
  for (const completed of completedRows) {
    const priorSubBranch = `${sessionBranch}-q${completed.id}`;
    if (!_branchExists(projectRoot, priorSubBranch)) {
      legacyMissing.push(priorSubBranch);
      continue;
    }
    if (!_isAncestor(projectRoot, priorSubBranch, sessionHead)) {
      unmerged.push(priorSubBranch);
    }
  }

  if (legacyMissing.length) {
    log(`[sandbox] legacy accumulation guard: ${legacyMissing.length} prior sub-branch(es) already deleted for session '${sessionRow.name}'; not blocking launch`);
  }
  if (unmerged.length) {
    _flagSandboxAccumulationFailed(sessionRow.id, log);
    return {
      ok: false,
      error: `Sandbox session has unmerged completed prompt branches: ${unmerged.join(', ')}. Accumulate or resolve before running another prompt.`,
      unmerged,
    };
  }
  if (Number(sessionRow.accumulation_failed || 0) === 1) {
    try {
      getDb().prepare(`UPDATE sandbox_sessions SET accumulation_failed = 0 WHERE id = ?`).run(sessionRow.id);
      log(`[sandbox] cleared accumulation_failed for session '${sessionRow.name}' after integrity check passed`);
    } catch (e) {
      return { ok: false, error: `Failed to clear resolved accumulation_failed flag: ${e.message}` };
    }
  }
  return { ok: true };
}

function _worktreeListed(projectRoot, path) {
  const r = _git(['worktree', 'list', '--porcelain'], projectRoot, 5_000);
  if (r.status !== 0) return false;
  const norm = resolve(path).toLowerCase();
  return (r.stdout || '').split(/\r?\n/).some(line => {
    const m = line.match(/^worktree\s+(.*)$/);
    if (!m) return false;
    return resolve(m[1]).toLowerCase() === norm;
  });
}

/**
 * Look up a sandbox_sessions row and return paths/branch info.
 * Returns null if session is missing or not active.
 */
export function loadSandboxSession(sessionId) {
  if (!sessionId) return null;
  const row = getDb().prepare(`SELECT * FROM sandbox_sessions WHERE id = ?`).get(sessionId);
  if (!row) return null;
  return row;
}

/**
 * Prepare a sandbox sub-branch worktree for a queued prompt.
 *
 * Returns { ok: true, sessionRow, sessionBranch, sessionWorktree,
 *           subBranch, subBranchWorktree, memtraceWarning?, projectRoot }
 * or { ok: false, error }
 */
export function prepareSandboxExecution({ row, projectRoot, projectConfig = null, log = () => {} }) {
  const sessionRow = loadSandboxSession(row.sandbox_session_id);
  if (!sessionRow) {
    return { ok: false, error: `Sandbox session #${row.sandbox_session_id} not found` };
  }
  if (!['active', 'healthy'].includes(sessionRow.status)) {
    return { ok: false, error: `Sandbox session '${sessionRow.name}' is ${sessionRow.status}; cannot run new prompts` };
  }

  const sessionBranch = sessionRow.branch; // e.g. sandbox/server-3.0-rewrite
  const subBranch = `${sessionBranch}-q${row.id}`;
  const workspaceBranch = String(projectConfig?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  if (workspaceBranch && [sessionBranch, subBranch].includes(workspaceBranch)) {
    return { ok: false, error: `Sandbox branch '${workspaceBranch}' is reserved as the configured workspace branch` };
  }
  // Resolve session + sub-branch worktrees via the shared helper so prep lands
  // on the SAME canonical ~/.orbit-sandbox/worktrees/ root that session-create
  // registered under. Previously this used a divergent /sessions root, so the
  // reuse guard below never matched and `git worktree add` collided with the
  // already-checked-out branch (audit #3459 items 1–2).
  const sessionWorktree = sandboxWorktreePath(sessionBranch);
  const subBranchWorktree = sandboxWorktreePath(subBranch);

  // 3a. Ensure session branch exists. Branch from configured default branch,
  // never from current HEAD (live checkout may be on a feature branch).
  if (!_branchExists(projectRoot, sessionBranch)) {
    const defaultBranch = detectSandboxDefaultBranch(projectRoot, projectConfig);
    const r = _git(['branch', sessionBranch, defaultBranch], projectRoot, 10_000);
    if (r.status !== 0) {
      return { ok: false, error: `Failed to create session branch '${sessionBranch}' from '${defaultBranch}': ${(r.stderr || '').trim() || 'unknown error'}` };
    }
    log(`[sandbox] created session branch '${sessionBranch}' from '${defaultBranch}'`);
  }

  const integrity = _validatePriorSandboxAccumulation({ row, sessionRow, sessionBranch, projectRoot, log });
  if (!integrity.ok) return integrity;

  // 3b. Ensure session-branch persistent worktree exists.
  let sessionWorktreeWasMissing = false;
  if (!_worktreeListed(projectRoot, sessionWorktree)) {
    if (existsSync(sessionWorktree)) {
      // Out-of-band deletion or stale dir — prune and recreate, log a warning.
      sessionWorktreeWasMissing = true;
      log(`[sandbox] session worktree path exists on disk but is not registered with git — pruning and recreating: ${sessionWorktree}`);
      _git(['worktree', 'prune'], projectRoot, 10_000);
    }
    const addRes = _git(['worktree', 'add', sessionWorktree, sessionBranch], projectRoot, 30_000);
    if (addRes.status !== 0) {
      // Maybe an out-of-band deletion left a stale lock — try one prune+retry.
      _git(['worktree', 'prune'], projectRoot, 10_000);
      const retry = _git(['worktree', 'add', sessionWorktree, sessionBranch], projectRoot, 30_000);
      if (retry.status !== 0) {
        return { ok: false, error: `Failed to create session worktree at ${sessionWorktree}: ${(retry.stderr || addRes.stderr || '').trim() || 'unknown error'}` };
      }
    }
    log(`[sandbox] created session worktree at ${sessionWorktree}`);
  }

  // 3c. Create per-prompt sub-branch worktree from tip of session branch.
  // Handle collisions: prune stale worktrees, drop stale branch, retry.
  // Now that sub-worktrees share the canonical root, a same-named stale
  // sub-worktree dir from a prior run of the same prompt can sit on disk even
  // when git no longer tracks it — `git worktree add` then fails on the
  // non-empty target. So we also trigger cleanup when the dir merely exists
  // (audit #3459 item 2: per-prompt sub-worktree collision cleanup).
  if (_worktreeListed(projectRoot, subBranchWorktree) || _branchExists(projectRoot, subBranch) || existsSync(subBranchWorktree)) {
    log(`[sandbox] sub-branch '${subBranch}' or worktree exists from a prior run — pruning and recreating`);
    _removeSandboxWorktree(projectRoot, subBranchWorktree, 'collision-recovery');
    const del = _git(['branch', '-D', subBranch], projectRoot, 5_000);
    if (del.status !== 0 && _branchExists(projectRoot, subBranch)) {
      const wtList = _git(['worktree', 'list'], projectRoot, 5_000);
      log(`[sandbox] git branch -D ${subBranch} failed (${(del.stderr || '').trim()}). worktree list: ${(wtList.stdout || '').trim().slice(0, 500)}`);
    }
    // Unsafe or locked trees remain quarantined; the add below reports the
    // collision instead of bypassing the authority with recursive deletion.
  }

  const subAdd = _git(['worktree', 'add', subBranchWorktree, '-b', subBranch, sessionBranch], projectRoot, 30_000);
  if (subAdd.status !== 0) {
    const wtList = _git(['worktree', 'list'], projectRoot, 5_000);
    return {
      ok: false,
      error: `Failed to create sub-branch worktree at ${subBranchWorktree}: ${(subAdd.stderr || '').trim() || 'unknown error'}`,
      diagnostics: (wtList.stdout || '').trim(),
    };
  }
  log(`[sandbox] created sub-branch worktree '${subBranch}' at ${subBranchWorktree}`);

  // 3d. Memtrace pre-flight check (warning only).
  let memtraceWarning = null;
  try {
    memtraceWarning = _checkMemtraceVersion(log);
  } catch (e) {
    log(`[sandbox] memtrace version check failed (non-fatal): ${e.message}`);
  }

  if (sessionWorktreeWasMissing) {
    memtraceWarning = (memtraceWarning ? memtraceWarning + ' ' : '')
      + 'Session worktree was missing and has been recreated. Prior uncommitted work may be lost.';
  }

  return {
    ok: true,
    sessionRow,
    sessionBranch,
    sessionWorktree,
    subBranch,
    subBranchWorktree,
    projectRoot,
    memtraceWarning,
  };
}

function _checkMemtraceVersion(log) {
  let raw;
  try {
    const r = spawnSync('memtrace', ['--version'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
    });
    raw = (r.stdout || r.stderr || '').trim();
  } catch {
    return null; // memtrace not installed — sandbox doesn't require it
  }
  if (!raw) return null;
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const [, mj, mn, pt] = m.map(Number);
  // 0.3.73 is the minimum that ships proper worktree support.
  const tooOld = mj < 0 || (mj === 0 && (mn < 3 || (mn === 3 && pt < 73)));
  if (tooOld) {
    const msg = `Memtrace ${mj}.${mn}.${pt} < 0.3.73 — code search results in this sandbox may be inaccurate. Run \`memtrace install\` to upgrade.`;
    log(`[sandbox] ${msg}`);
    return msg;
  }
  return null;
}

/**
 * Append a warning string to sandbox_sessions.warnings (JSON array).
 * Idempotent — does not append duplicate messages. Safe to call repeatedly.
 */
export function addSessionWarning(sessionId, warning) {
  if (!sessionId || !warning) return;
  try {
    const row = getDb().prepare(`SELECT warnings FROM sandbox_sessions WHERE id = ?`).get(sessionId);
    if (!row) return;
    let list = [];
    if (row.warnings) {
      try {
        const parsed = JSON.parse(row.warnings);
        if (Array.isArray(parsed)) list = parsed.filter(s => typeof s === 'string');
      } catch { /* malformed JSON — start fresh */ }
    }
    if (list.includes(warning)) return; // idempotent
    list.push(warning);
    getDb().prepare(`UPDATE sandbox_sessions SET warnings = ? WHERE id = ?`).run(JSON.stringify(list), sessionId);
  } catch { /* ignore — warnings are diagnostic, never block execution */ }
}

/**
 * Persist a memtrace_warning on the session row so the session panel can surface it.
 * Backwards-compatible wrapper around addSessionWarning.
 */
export function recordSessionMemtraceWarning(sessionId, warning) {
  addSessionWarning(sessionId, warning);
}

/**
 * Run the accumulation merge after a successful sandbox prompt:
 *   1. Auto-commit any uncommitted changes in the sub-branch worktree
 *   2. Merge sub-branch into session branch (in session-branch worktree)
 *   3. On success: remove sub-branch worktree + branch
 *   4. On conflict: flip session.status='conflict', auto-queue resolution prompt
 *
 * @param {object} ctx — value returned from prepareSandboxExecution
 * @param {object} row — queue row (need id, content for title)
 * @param {function} log
 * @param {function} enqueueFn — optional override for enqueue (for tests/DI)
 * @returns {{ok: boolean, conflict?: boolean, error?: string}}
 */
export function runSandboxAccumulationMerge({ ctx, row, projectSlug, log = () => {}, enqueueFn = queueEnqueueFn }) {
  const { sessionRow, sessionBranch, sessionWorktree, subBranch, subBranchWorktree, projectRoot } = ctx;
  const title = _extractPromptTitle(row.content || '');

  // 2a. Auto-commit anything left uncommitted in the sub-branch worktree.
  try {
    const status = _git(['status', '--porcelain'], subBranchWorktree, 10_000);
    if (status.status === 0 && (status.stdout || '').trim()) {
      const add = _git(['add', '-A'], subBranchWorktree, 30_000);
      if (add.status !== 0) {
        return { ok: false, error: `git add -A failed in ${subBranchWorktree}: ${(add.stderr || '').trim()}` };
      }
      const commitMsg = `sandbox: prompt #${row.id} — ${title} (${sessionRow.name})`;
      const commit = _git(['commit', '-m', withRunTrailer(commitMsg, row.launch_attempt_id)], subBranchWorktree, 30_000);
      if (commit.status !== 0) {
        return { ok: false, error: `git commit failed in ${subBranchWorktree}: ${(commit.stderr || '').trim()}` };
      }
      log(`[sandbox] auto-committed pending changes in ${subBranch}`);
    }
  } catch (e) {
    return { ok: false, error: `auto-commit failed: ${e.message}` };
  }

  // 2b. Merge sub-branch into session branch — ALWAYS run with cwd = session-branch worktree.
  const beforeHead = _revParse(sessionWorktree, 'HEAD');
  const changedFiles = beforeHead
    ? (_git(['diff', '--name-only', `${beforeHead}..${subBranch}`], sessionWorktree, 30_000).stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    : [];
  const mergeMsg = `sandbox: prompt #${row.id} — ${title} (${sessionRow.name})`;
  const merge = _git(['merge', subBranch, '--no-ff', '-m', withRunTrailer(mergeMsg, row.launch_attempt_id)], sessionWorktree, 60_000);
  if (merge.status !== 0) {
    // Determine if this is a real conflict.
    const stderr = (merge.stderr || '') + (merge.stdout || '');
    const isConflict = /CONFLICT|automatic merge failed|Merge conflict/i.test(stderr);
    if (isConflict) {
      log(`[sandbox] accumulation merge CONFLICT for prompt #${row.id} in session '${sessionRow.name}'`);
      _flipSessionToConflict(sessionRow.id, log);
      _autoQueueConflictResolution({
        sessionRow,
        promptRow: row,
        projectSlug,
        sessionWorktree,
        subBranch,
        log,
        enqueueFn,
      });
      return { ok: false, conflict: true, error: 'merge conflict — session paused, conflict resolution prompt queued' };
    }
    log(`[sandbox] accumulation merge failed (non-conflict) for prompt #${row.id}: ${stderr.trim().slice(0, 800)}`);
    _flagSandboxAccumulationFailed(sessionRow.id, log);
    return { ok: false, error: `accumulation merge failed: ${stderr.trim().slice(0, 400)}` };
  }
  const afterHead = _revParse(sessionWorktree, 'HEAD');
  if (beforeHead && afterHead === beforeHead && changedFiles.length > 0) {
    const error = `accumulation merge did not advance session branch '${sessionBranch}' despite ${changedFiles.length} changed file(s) on '${subBranch}'`;
    log(`[sandbox] ${error}`);
    _flagSandboxAccumulationFailed(sessionRow.id, log);
    return { ok: false, error };
  }
  try {
    getDb().prepare(`UPDATE sandbox_sessions SET accumulation_failed = 0 WHERE id = ?`).run(sessionRow.id);
  } catch { /* non-fatal; pre-launch integrity can clear it later */ }
  log(`[sandbox] accumulation merge succeeded — '${subBranch}' → '${sessionBranch}'`);

  // 2b.1. Compute per-prompt diff stat from the merge commit and stamp it on
  // prompts.sandbox_diff_stat so the post-execution card can show "+412/-89".
  // Best-effort — failure here doesn't fail the merge.
  try {
    const headRes = _git(['rev-parse', 'HEAD'], sessionWorktree, 5_000);
    const mergeHash = (headRes.stdout || '').trim();
    if (headRes.status === 0 && mergeHash) {
      const stat = _git(['show', '--stat', '--format=', mergeHash], sessionWorktree, 10_000);
      if (stat.status === 0 && stat.stdout) {
        const parsed = _parseDiffStatSummary(stat.stdout);
        if (parsed) {
          try {
            getDb().prepare(`UPDATE prompts SET sandbox_diff_stat = ? WHERE id = ?`).run(parsed, row.id);
            log(`[sandbox] stamped sandbox_diff_stat='${parsed}' on prompt #${row.id}`);
          } catch (e) {
            log(`[sandbox] failed to write sandbox_diff_stat for prompt #${row.id}: ${e.message}`);
          }
        }
      }
    }
  } catch (e) {
    log(`[sandbox] diff stat computation failed (non-fatal): ${e.message}`);
  }

  // 2c. Cleanup sub-branch + worktree.
  const wtRemove = _removeSandboxWorktree(projectRoot, subBranchWorktree, 'accumulation-complete');
  if (!wtRemove.ok) {
    log(`[sandbox] worktree retained (non-fatal): ${wtRemove.error || wtRemove.reason}`);
  }
  const branchDel = _git(['branch', '-D', subBranch], projectRoot, 10_000);
  if (branchDel.status !== 0) {
    log(`[sandbox] git branch -D ${subBranch} failed (non-fatal): ${(branchDel.stderr || '').trim()}`);
  }

  // Verify cleanup.
  const stillListed = _worktreeListed(projectRoot, subBranchWorktree);
  const stillExists = _branchExists(projectRoot, subBranch);
  if (stillListed || stillExists) {
    log(`[sandbox] post-merge cleanup incomplete: worktree_listed=${stillListed} branch_exists=${stillExists}`);
  }

  return { ok: true };
}

/**
 * Parse the trailing summary line from `git show --stat` output.
 * Examples:
 *   " 3 files changed, 412 insertions(+), 89 deletions(-)"   → "+412/-89"
 *   " 1 file changed, 7 insertions(+)"                       → "+7/-0"
 *   " 1 file changed, 4 deletions(-)"                        → "+0/-4"
 * Returns null if no recognizable summary line is found.
 */
function _parseDiffStatSummary(text) {
  if (!text) return null;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // The summary is always the last non-empty line.
  const summary = lines[lines.length - 1];
  if (!/files? changed/.test(summary)) return null;
  const insMatch = summary.match(/(\d+)\s+insertion/);
  const delMatch = summary.match(/(\d+)\s+deletion/);
  const ins = insMatch ? Number(insMatch[1]) : 0;
  const del = delMatch ? Number(delMatch[1]) : 0;
  if (!insMatch && !delMatch) return null;
  return `+${ins}/-${del}`;
}

function _extractPromptTitle(content) {
  const firstLine = (content || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  // Strip a leading [Project] tag and the "Prompt #N — " prefix.
  const stripped = firstLine
    .replace(/^\[[^\]]+\]\s*/i, '')
    .replace(/^prompt\s*#?\d+[a-z]?\s*[—-]\s*/i, '')
    .trim();
  const t = stripped || firstLine || `prompt-${Date.now()}`;
  return t.length > 72 ? t.slice(0, 72) : t;
}

function _flipSessionToConflict(sessionId, log) {
  _setSandboxSessionStatus(sessionId, 'conflict', log);
  return;
  try {
    getDb().prepare(`UPDATE sandbox_sessions SET status = 'conflict' WHERE id = ?`).run(sessionId);
    log(`[sandbox] sandbox_sessions.id=${sessionId} status → conflict`);
  } catch (e) {
    log(`[sandbox] failed to flip session ${sessionId} to conflict: ${e.message}`);
  }
}

function _autoQueueConflictResolution({ sessionRow, promptRow, projectSlug, sessionWorktree, subBranch, log, enqueueFn }) {
  const title = _extractPromptTitle(promptRow.content || '');
  let conflictedFiles = [];
  try {
    const st = _git(['status', '--porcelain'], sessionWorktree, 10_000);
    conflictedFiles = (st.stdout || '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .filter(line => /^(UU|AA|DD|AU|UA|DU|UD)\s+/.test(line))
      .map(line => line.replace(/^(UU|AA|DD|AU|UA|DU|UD)\s+/, '').trim());
  } catch { /* ignore */ }
  const fileText = conflictedFiles.length ? conflictedFiles.join(', ') : '(see git status --porcelain)';
  const addText = conflictedFiles.length ? conflictedFiles.map(f => `"${f}"`).join(' ') : '<resolved-files>';
  // complexity: medium routes through Model Tiers UI. Per spec v1.3 / Phase 1c §2d
  // we use complexity:medium so that:
  //   1. it cannot collapse to Gemini Flash (complexity:low does), which can't
  //      reliably resolve merge conflicts headlessly.
  //   2. no `model:` tag is added — the medium tier is the supported route.
  const content = [
    `[Orbit] Prompt #NEXT — Resolve merge for prompt #${promptRow.id} (${sessionRow.name})`,
    'complexity: medium',
    'audit: false',
    '',
    '## Context',
    `Sandbox session '${sessionRow.name}' (branch ${sessionRow.branch}) hit a merge conflict while accumulating prompt #${promptRow.id} — "${title}".`,
    `Conflicted worktree: ${sessionWorktree}`,
    `Sub-branch with the new change: ${subBranch}`,
    '',
    '## Task',
    'Resolve the conflict in the session-branch worktree:',
    `1. cd ${sessionWorktree}`,
    '2. Inspect each conflicted file (git status --porcelain).',
    '3. Resolve so both the prior session work and the new sub-branch change are preserved.',
    `4. git add the resolved files and \`git commit\` (no extra args — the merge is in progress).`,
    `5. After the commit lands, set sandbox_sessions.id=${sessionRow.id} status back to 'active' (Orbit auto-detects on next sandbox prompt).`,
    '',
    'Do NOT discard either side without explicit reason. If the conflict is unresolvable, leave the session paused and document the blocker in the completion notes.',
    'Completion log notes must be a meaningful summary of the resolution with at least 50 characters. Do not write filler like "Done" or "Run completed.".',
    '',
    '## Verification',
    `- \`git -C "${sessionWorktree}" status\` shows a clean working tree on branch ${sessionRow.branch}.`,
    `- \`git -C "${sessionWorktree}" log -1 --pretty=%s\` shows the merge commit.`,
    '- Append a brief entry to COMPLETION_LOG.md describing the resolution.',
  ].slice(0, 3).concat([
    `Resolve git merge conflicts in the following files: ${fileText}. The conflicted files are in ${sessionWorktree}. Resolve each conflict marker, keeping the intended changes from both sides where possible. Run \`git add ${addText}\` after resolving. Do not run \`git commit\` - Orbit handles the commit.`,
  ]).join('\n');

  try {
    const newId = enqueueFn(projectSlug, content, { sandbox_conflict_for_session: sessionRow.id });
    log(`[sandbox] queued conflict-resolution prompt id=${newId} for session ${sessionRow.id}`);
    return newId;
  } catch (e) {
    log(`[sandbox] failed to auto-queue conflict resolution prompt: ${e.message}`);
    return null;
  }
}
