// src/sandbox-lifecycle.js
// Shared sandbox lifecycle operations called from server.js route handlers
// and Apollo bindings. Accepts injected dependencies for testability.
//
// Extracted verbatim from the POST/DELETE/POST-promote /api/sandbox/sessions
// route handlers in server.js (Audit #2115, Apollo Phase 3). The route
// handlers now delegate here; HTTP response shapes are unchanged.
//
// NOTE: pluginEvents is NOT in deps — it is imported directly from
// './plugins/plugin-events.js' and called as pluginEvents.emit(...).
// This matches server.js's existing pattern.

import { join, resolve, sep } from 'node:path';
import { existsSync as fsExistsSync, rmSync, readdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { SANDBOX_WORKTREE_ROOT, sandboxSafeBranchName, sandboxWorktreePath } from './sandbox-paths.js';
import { pluginEvents } from './plugins/plugin-events.js';
import { enqueue as queueEnqueue, setVerdict as queueSetVerdict } from './queue.js';
import { releaseFileLocksByQueueRow } from './file-locks.js';
import { tryResolveExemptMergeConflict } from './completion-log-exempt-merge.js';
import { protectedAppend } from './protected-write.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';

// ── Constants (mirrored verbatim from server.js) ────────────────────────────
const SANDBOX_NAME_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
const PROMPT_NUM_RE = /(?:PROMPT\s*)?#(\d+[a-z]*)\s*[-—:]\s*(.*)/i;

const SANDBOX_TERMINAL_STATUSES = new Set(['promoted', 'discarded']);
const SANDBOX_STATUS_TRANSITIONS = {
  active: new Set(['healthy', 'preview_ready', 'setup_failed', 'preview_failed', 'paused', 'conflict', 'promoting', 'discarded']),
  healthy: new Set(['active', 'preview_ready', 'setup_failed', 'preview_failed', 'paused', 'conflict', 'promoting', 'discarded']),
  preview_ready: new Set(['active', 'healthy', 'setup_failed', 'preview_failed', 'paused', 'conflict', 'promoting', 'discarded']),
  setup_failed: new Set(['active', 'discarded']),
  preview_failed: new Set(['active', 'discarded']),
  paused: new Set(['active', 'healthy', 'preview_ready', 'conflict', 'discarded']),
  promoting: new Set(['promoted', 'conflict']),
  conflict: new Set(['active', 'preview_ready', 'paused', 'promoted', 'discarded']),
};

function removeSandboxWorktree(projectRoot, worktreePath, { runGit, log = () => {}, rowState = 'sandbox-cleanup' } = {}) {
  return removeOwnedWorktree({
    projectRoot,
    worktreePath,
    force: true, // sandbox branch commits are retained before physical teardown
    ownership: { rowActive: false, rowState, ownerPid: null, ownerProcessStartedAt: null },
    runGit,
    log,
  });
}

// ── Internal helpers (mirrored verbatim from server.js) ─────────────────────

function _getLocalNodeName(config) {
  return config?.settings?.nodeName || hostname();
}

function _sandboxSessionById(db, id) {
  return db.prepare(`SELECT * FROM sandbox_sessions WHERE id = ?`).get(id);
}

function _isUniqueConstraintError(err) {
  return err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err?.message || '');
}

function _setSandboxSessionStatus(deps, id, nextStatus, opts = {}) {
  const db = deps.getDb();
  const log = deps.log || (() => {});
  const current = _sandboxSessionById(db, id);
  if (!current) return { ok: false, status: 404, error: 'Sandbox session not found' };
  const currentStatus = current.status || 'active';
  if (SANDBOX_TERMINAL_STATUSES.has(currentStatus)) {
    const error = `Cannot update a ${currentStatus} sandbox session - terminal state`;
    log(`[sandbox] ERROR: attempted ${currentStatus} -> ${nextStatus} on terminal session #${id}; aborted`);
    return { ok: false, status: 409, error };
  }
  if (!SANDBOX_STATUS_TRANSITIONS[currentStatus]?.has(nextStatus)) {
    const error = `Invalid sandbox status transition ${currentStatus} -> ${nextStatus}`;
    log(`[sandbox] ERROR: ${error} for session #${id}; aborted`);
    return { ok: false, status: 409, error };
  }
  const promotedAt = opts.promotedAt || (nextStatus === 'promoted' ? 'CURRENT_TIMESTAMP' : 'promoted_at');
  const discardedAt = opts.discardedAt || (nextStatus === 'discarded' ? 'CURRENT_TIMESTAMP' : 'discarded_at');
  db.prepare(`
    UPDATE sandbox_sessions
    SET status = ?, promoted_at = ${promotedAt}, discarded_at = ${discardedAt}
    WHERE id = ?
  `).run(nextStatus, id);
  log(`[sandbox] session #${id} status ${currentStatus} -> ${nextStatus}`);
  return { ok: true, session: _sandboxSessionById(db, id) };
}

function _isPreviewPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function _killSandboxPreviewForSession(deps, session) {
  const db = deps.getDb();
  const spawnSync = deps.spawnSync;
  const log = deps.log || (() => {});
  const pid = Number(session?.preview_pid);
  if (Number.isInteger(pid) && pid > 0 && _isPreviewPidAlive(pid)) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
          stdio: 'ignore',
          timeout: 5_000,
          windowsHide: true,
        });
      } else {
        process.kill(pid, 'SIGTERM');
      }
      log(`[sandbox] killed preview server PID ${pid} for session #${session.id}`);
    } catch (err) {
      log(`[sandbox] preview server kill failed for session #${session.id}: ${err.message}`);
    }
  }
  try {
    db.prepare(`
      UPDATE sandbox_sessions
      SET preview_port = NULL,
          preview_pid = NULL,
          preview_started_at = NULL,
          preview_url = NULL,
          preview_status = NULL,
          preview_error = NULL
      WHERE id = ?
    `).run(session.id);
  } catch (err) {
    log(`[sandbox] preview state clear failed for session #${session.id}: ${err.message}`);
  }
}

// Detect a project's default branch the same way sandbox-runner.js does:
// origin/HEAD first, then master/main fallback. Used by Promote.
function _sandboxDetectDefaultBranch(spawnSync, projectRoot, projectConfig = null) {
  if (projectConfig?.settings?.worktree?.workspaceBranch) {
    const configured = String(projectConfig?.gitPublish?.branch || '').trim().replace(/^refs\/heads\//, '');
    if (configured) return configured;
    throw new Error('Configured workspace projects require gitPublish.branch for sandbox promotion');
  }
  try {
    const r = spawnSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: projectRoot, encoding: 'utf8', timeout: 5_000, windowsHide: process.platform === 'win32' });
    if (r.status === 0 && r.stdout) {
      const ref = r.stdout.trim().replace(/^origin\//, '');
      if (ref) return ref;
    }
  } catch { /* ignore */ }
  try {
    const locals = spawnSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: projectRoot, encoding: 'utf8', timeout: 5_000, windowsHide: process.platform === 'win32' });
    const list = (locals.stdout || '').split(/\r?\n/).map(s => s.trim());
    if (list.includes('master') && !list.includes('main')) return 'master';
    if (list.includes('main')) return 'main';
  } catch { /* ignore */ }
  return 'master';
}

// Enumerate every worktree path that belongs to a session: the session-branch
// worktree and every per-prompt sub-branch worktree (`<branch>-q<id>`). Used
// by Discard to tear down all children before deleting the session branch.
function _sandboxEnumerateSessionWorktrees(spawnSync, projectRoot, sessionBranch) {
  const out = [];
  try {
    const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: projectRoot, encoding: 'utf8', timeout: 5_000, windowsHide: process.platform === 'win32' });
    if (r.status !== 0) return out;
    const lines = (r.stdout || '').split(/\r?\n/);
    let cur = null;
    for (const ln of lines) {
      const wm = ln.match(/^worktree\s+(.*)$/);
      if (wm) { cur = { path: wm[1].trim(), branch: null }; continue; }
      const bm = ln.match(/^branch\s+(.*)$/);
      if (bm && cur) {
        cur.branch = bm[1].replace(/^refs\/heads\//, '').trim();
      }
      if (ln.trim() === '' && cur) {
        out.push(cur);
        cur = null;
      }
    }
    if (cur) out.push(cur);
  } catch { /* ignore */ }
  return out.filter(wt => {
    if (!wt.branch) return false;
    return wt.branch === sessionBranch || wt.branch.startsWith(`${sessionBranch}-q`);
  });
}

function _sandboxBranchExists(spawnSync, projectRoot, branch) {
  try {
    const r = spawnSync('git', ['branch', '--list', branch, '--format=%(refname:short)'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
    });
    return r.status === 0 && (r.stdout || '').split(/\r?\n/).map(s => s.trim()).includes(branch);
  } catch {
    return false;
  }
}

function _sandboxRevParse(spawnSync, cwd, ref) {
  try {
    const r = spawnSync('git', ['rev-parse', '--verify', ref], {
      cwd,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
    });
    if (r.status !== 0) return null;
    return (r.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

function _sandboxIsAncestor(spawnSync, projectRoot, ancestorRef, descendantRef) {
  try {
    const r = spawnSync('git', ['merge-base', '--is-ancestor', ancestorRef, descendantRef], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: process.platform === 'win32',
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

function _sandboxListBranches(spawnSync, projectRoot) {
  try {
    const r = spawnSync('git', ['branch', '--list', '--format=%(refname:short)'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
    });
    if (r.status !== 0) return [];
    return (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function _sandboxPromoteIntegrityPreflight({ db, spawnSync, projectRoot, session, sessionBranch, defaultBranch, log = () => {} }) {
  const sessionHead = _sandboxRevParse(spawnSync, projectRoot, sessionBranch);
  if (!sessionHead) {
    return { ok: false, status: 409, error: `Session branch '${sessionBranch}' cannot be resolved.` };
  }

  const defaultHead = _sandboxRevParse(spawnSync, projectRoot, defaultBranch);
  if (!defaultHead) {
    return { ok: false, status: 409, error: `Default branch '${defaultBranch}' cannot be resolved.` };
  }

  const completedRows = db.prepare(`
    SELECT id
    FROM prompts
    WHERE sandbox_session_id = ?
      AND status = 'completed'
    ORDER BY id ASC
  `).all(session.id);

  const unmerged = [];
  const legacyMissing = [];
  for (const row of completedRows) {
    const subBranch = `${sessionBranch}-q${row.id}`;
    if (!_sandboxBranchExists(spawnSync, projectRoot, subBranch)) {
      legacyMissing.push(subBranch);
      continue;
    }
    if (!_sandboxIsAncestor(spawnSync, projectRoot, subBranch, sessionHead)) {
      unmerged.push(subBranch);
    }
  }

  if (legacyMissing.length) {
    log(`[sandbox] promote integrity legacy guard: ${legacyMissing.length} completed sub-branch(es) already deleted for session #${session.id}`);
  }
  if (unmerged.length) {
    db.prepare(`UPDATE sandbox_sessions SET accumulation_failed = 1 WHERE id = ?`).run(session.id);
    return {
      ok: false,
      status: 409,
      error: `Session has unmerged prompt branches: ${unmerged.join(', ')}. Accumulate or resolve before promoting.`,
      unmerged,
    };
  }
  if (completedRows.length > 0 && sessionHead === defaultHead) {
    db.prepare(`UPDATE sandbox_sessions SET accumulation_failed = 1 WHERE id = ?`).run(session.id);
    return {
      ok: false,
      status: 409,
      error: 'Session branch has not advanced beyond the default branch, but completed sandbox prompts exist. Accumulate or resolve before promoting.',
    };
  }
  if (Number(session.accumulation_failed || 0) === 1) {
    db.prepare(`UPDATE sandbox_sessions SET accumulation_failed = 0 WHERE id = ?`).run(session.id);
    log(`[sandbox] cleared accumulation_failed for session #${session.id} after promote integrity preflight passed`);
  }

  return { ok: true, sessionHead, defaultHead, completedCount: completedRows.length };
}

function _sandboxWorktreeListed(spawnSync, projectRoot, path) {
  try {
    const r = spawnSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
    });
    if (r.status !== 0) return false;
    const norm = resolve(path).toLowerCase();
    return (r.stdout || '').split(/\r?\n/).some(line => {
      const m = line.match(/^worktree\s+(.*)$/);
      return !!m && resolve(m[1]).toLowerCase() === norm;
    });
  } catch {
    return false;
  }
}

export function sandboxBranchExists({ project, branch } = {}, deps) {
  const config = deps.getConfig();
  const projectInfo = config.projects?.[project];
  if (!projectInfo?.path || !branch) return false;
  return _sandboxBranchExists(deps.spawnSync, projectInfo.path, branch);
}

function _buildSandboxConflictResolveContent(spawnSync, { session, conflictWorktree, mergeSource, conflictType }) {
  let conflictedFiles = [];
  try {
    const st = spawnSync('git', ['status', '--porcelain'], { cwd: conflictWorktree, encoding: 'utf8', timeout: 10_000, windowsHide: process.platform === 'win32' });
    if (st.status === 0 && (st.stdout || '').trim()) {
      conflictedFiles = (st.stdout || '').split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .filter(s => /^(UU|AA|DD|AU|UA|DU|UD)\s+/.test(s))
        .map(s => s.replace(/^(UU|AA|DD|AU|UA|DU|UD)\s+/, '').trim());
    }
  } catch { /* ignore */ }
  const fileList = conflictedFiles.length ? conflictedFiles.join(', ') : '(run `git status --porcelain` to find them)';
  const addList = conflictedFiles.length ? conflictedFiles.map(f => `"${f}"`).join(' ') : '<resolved-files>';
  const ctxLine = conflictType === 'promote'
    ? `This conflict occurred during Promote (merging ${mergeSource} into the default branch).`
    : `This conflict occurred during accumulation merge (merging ${mergeSource} into the session branch).`;
  return [
    `[Orbit] Prompt #NEXT — Resolve merge for session '${session.name}'`,
    'complexity: medium',
    'audit: false',
    '',
    '## Context',
    `Sandbox session '${session.name}' (branch ${session.branch}) has a merge conflict. ${ctxLine}`,
    `Conflicted worktree: ${conflictWorktree}`,
    `Conflicted files:\n${fileList}`,
    '',
    '## Task',
    `Resolve all merge conflicts in: ${conflictWorktree}`,
    `1. Run \`git -C "${conflictWorktree}" diff --name-only --diff-filter=U\` to confirm conflicted files.`,
    '2. For each conflicted file: open it, resolve the conflict markers (<<<<<<<, =======, >>>>>>>), keeping changes from both sides where possible.',
    `3. After resolving: run \`git -C "${conflictWorktree}" add -A\``,
    `4. Complete the pending merge: \`git -C "${conflictWorktree}" commit --no-edit\``,
    '',
    '## Verification',
    `- \`git -C "${conflictWorktree}" status\` shows a clean working tree`,
    `- \`git -C "${conflictWorktree}" log -1 --pretty=%s\` shows the merge commit`,
    '',
    'Do NOT commit anything else. Do NOT run npm, tests, or migrations. Resolve conflicts only.',
    'Do NOT run database migrations. Do NOT write to external services.',
  ].slice(0, 3).concat([
    `Resolve git merge conflicts in the following files: ${fileList}. The conflicted files are in ${conflictWorktree}. Resolve each conflict marker, keeping the intended changes from both sides where possible. Run \`git add ${addList}\` after resolving. Do not run \`git commit\` - Orbit handles the commit.`,
  ]).join('\n');
}

// ── createSandboxSession ────────────────────────────────────────────────────
// Extracted from POST /api/sandbox/sessions. DB-only; no git/worktree work,
// no broadcast, no plugin emit.
//
// @param {{ project: string, name: string }} args
// @param {object} deps  — { getDb, getConfig, spawnSync, broadcastDeployEvent?, log? }
// @returns {{ ok: true, session } | { ok: false, status, error, available? }}
export function createSandboxSession({ project, name } = {}, deps) {
  try {
    const config = deps.getConfig();
    const db = deps.getDb();
    if (!project || typeof project !== 'string') return { ok: false, status: 400, error: 'project is required' };
    if (!config.projects[project]) {
      return { ok: false, status: 404, error: `Project '${project}' not found.`, available: Object.keys(config.projects) };
    }
    if (!name || typeof name !== 'string' || !SANDBOX_NAME_RE.test(name)) {
      return { ok: false, status: 400, error: 'name may contain only letters, numbers, hyphens, underscores, and single forward slashes between path segments' };
    }

    const branch = `sandbox/${name}`;
    try {
      const info = db.prepare(`
        INSERT INTO sandbox_sessions (project, name, branch, node)
        VALUES (?, ?, ?, ?)
      `).run(project, name, branch, _getLocalNodeName(config));
      return { ok: true, session: _sandboxSessionById(db, info.lastInsertRowid) };
    } catch (err) {
      if (_isUniqueConstraintError(err)) return { ok: false, status: 409, error: 'Sandbox session already exists for this project/name or project/branch' };
      return { ok: false, status: 500, error: err.message };
    }
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  }
}

// ── discardSandboxSession ───────────────────────────────────────────────────
// Extracted from DELETE /api/sandbox/sessions/:id. Tears down every worktree
// owned by the session, removes .orbit-sandbox detritus, deletes branches,
// cancels pending prompts, and stamps the session row discarded.
//
// @param {{ sessionId: number|string }} args
// @param {object} deps  — { getDb, getConfig, spawnSync, broadcastDeployEvent?, log? }
// @returns {{ ok: true, session, removedPaths, removedBranches, cleanup_errors }
//           | { ok: false, status, error, partial? }}
export function discardSandboxSession({ sessionId } = {}, deps) {
  try {
    const config = deps.getConfig();
    const db = deps.getDb();
    const spawnSync = deps.spawnSync;
    const log = deps.log || (() => {});
    const broadcastDeployEvent = deps.broadcastDeployEvent || (() => {});

    const id = parseInt(sessionId, 10);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, status: 400, error: 'invalid session id' };
    const session = _sandboxSessionById(db, id);
    if (!session) return { ok: false, status: 404, error: 'Sandbox session not found' };

    if (session.status === 'discarded' || session.status === 'promoted') {
      return { ok: false, status: 409, error: `Sandbox session is already ${session.status}` };
    }
    if (session.status === 'promoting') {
      return { ok: false, status: 409, error: 'A promote is in progress — wait for it to complete before discarding.' };
    }
    const running = db.prepare(`
      SELECT COUNT(*) AS count FROM prompts WHERE sandbox_session_id = ? AND status = 'running'
    `).get(id);
    if ((running?.count || 0) > 0) {
      return { ok: false, status: 409, error: 'A prompt is currently running — wait for it to finish before discarding.' };
    }
    _killSandboxPreviewForSession(deps, session);

    const projectInfo = config.projects[session.project];
    if (!projectInfo?.path) return { ok: false, status: 500, error: `Project '${session.project}' has no registered path; cannot discard.` };
    const projectRoot = projectInfo.path;
    const workspaceBranch = String(projectInfo?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
    // Canonical session worktree root (audit #3459 item 3) — same root the
    // sandbox server registers under, so discard/promote/resume actually
    // find and remove the real worktrees instead of an empty /sessions dir.
    const sandboxRoot = SANDBOX_WORKTREE_ROOT;
    const legacySandboxRoot = join(projectRoot, '.orbit-sandbox');
    const sessionBranch = session.branch; // e.g. sandbox/server-3.0-rewrite
    if (workspaceBranch && sessionBranch === workspaceBranch) {
      return { ok: false, status: 409, error: `Sandbox branch '${workspaceBranch}' is reserved as the configured workspace branch.` };
    }

    const errors = [];
    const removedPaths = [];
    const removedBranches = [];
    const retainedPaths = new Set();
    const pathKey = value => resolve(value).replace(/\\/g, '/').toLowerCase();
    const touchesRetainedPath = value => {
      const candidate = pathKey(value);
      return [...retainedPaths].some(retained => retained === candidate
        || retained.startsWith(`${candidate}${sep}`.replace(/\\/g, '/'))
        || candidate.startsWith(`${retained}${sep}`.replace(/\\/g, '/')));
    };

    // 1. Enumerate worktrees owned by this session and remove each with --force.
    //    We also explicitly target .orbit-sandbox/.promote-tmp/<name> in case a
    //    previous Promote attempt left a tmp worktree behind on conflict —
    //    that path won't appear under sessionBranch enumeration since it's
    //    checked out on the default branch.
    const sessionWorktrees = _sandboxEnumerateSessionWorktrees(spawnSync, projectRoot, sessionBranch);
    const promoteTmpPath = join(sandboxRoot, '.promote-tmp', session.name);
    if (fsExistsSync(promoteTmpPath) && !sessionWorktrees.some(w => resolve(w.path).toLowerCase() === resolve(promoteTmpPath).toLowerCase())) {
      sessionWorktrees.push({ path: promoteTmpPath, branch: null });
    }
    for (const wt of sessionWorktrees) {
      if (workspaceBranch && wt.branch === workspaceBranch) {
        retainedPaths.add(pathKey(wt.path));
        errors.push(`worktree retained for reserved workspace branch ${workspaceBranch}`);
        continue;
      }
      try {
        const r = removeSandboxWorktree(projectRoot, wt.path, {
          rowState: 'discarding',
          log,
          runGit: (cwd, argv, { timeout } = {}) => {
            const result = spawnSync('git', argv, { cwd, encoding: 'utf8', timeout, windowsHide: process.platform === 'win32' });
            return { ...result, ok: result.status === 0 && !result.error };
          },
        });
        if (!r.ok) {
          retainedPaths.add(pathKey(wt.path));
          errors.push(`worktree retained ${wt.path}: ${r.error || r.reason || 'unknown error'}`);
        } else {
          removedPaths.push(wt.path);
        }
      } catch (e) {
        retainedPaths.add(pathKey(wt.path));
        errors.push(`worktree remove ${wt.path}: ${e.message}`);
      }
    }
    spawnSync('git', ['worktree', 'prune'], { cwd: projectRoot, encoding: 'utf8', timeout: 10_000, windowsHide: process.platform === 'win32' });
    // Final sweep: if .promote-tmp/<name> still exists on disk after the
    // worktree-remove pass (e.g. it wasn't registered), nuke the directory.
    if (fsExistsSync(promoteTmpPath) && !touchesRetainedPath(promoteTmpPath)) {
      try { rmSync(promoteTmpPath, { recursive: true, force: true }); removedPaths.push(promoteTmpPath); } catch (e) { errors.push(`rm -rf ${promoteTmpPath}: ${e.message}`); }
    }

    // 2. Sweep .orbit-sandbox/ for any leftover directory that matches this
    //    session's prefix but git no longer tracks (out-of-band detritus).
    try {
      if (fsExistsSync(sandboxRoot)) {
        const entries = readdirSync(sandboxRoot, { withFileTypes: true });
        const slugged = sessionBranch.replace(/\\/g, '/').split('/').slice(1).join('/'); // strip leading "sandbox/"
        // Canonical layout: dirs are named with the safe-name sanitizer the
        // sandbox server registers under (e.g. `sandbox_foo`, or a bare
        // `orbit-sandbox-2026-06-09` for server sessions with no `sandbox/`
        // prefix). This is what sweeps the leaked /worktrees dirs (#3459 item 3).
        const safeSession = sandboxSafeBranchName(sessionBranch);
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const name = ent.name;
          // We may see legacy paths that flatten "sandbox/<name>" into a single
          // directory or expand it into a "sandbox" parent. Match either form,
          // plus the canonical safe-name form.
          const isSession = name === safeSession || (slugged && name === slugged) || name === sessionBranch.replace(/\\/g, '/').replace(/\//g, '__');
          const isSubBranch = name.startsWith(`${safeSession}-q`) || (slugged && name.startsWith(`${slugged}-q`));
          if (!isSession && !isSubBranch) continue;
          const full = join(sandboxRoot, name);
          if (touchesRetainedPath(full)) continue;
          try {
            rmSync(full, { recursive: true, force: true });
            removedPaths.push(full);
          } catch (e) {
            errors.push(`rm -rf ${full}: ${e.message}`);
          }
        }
        // Some installs lay out .orbit-sandbox/sandbox/<name>/... — handle that
        // nested form for backwards compatibility.
        const nested = join(sandboxRoot, 'sandbox');
        if (fsExistsSync(nested)) {
          try {
            const sub = readdirSync(nested, { withFileTypes: true });
            for (const ent of sub) {
              if (!ent.isDirectory()) continue;
              const n = ent.name;
              const matchesSession = n === slugged.split('/').pop();
              const matchesSubBranch = n.startsWith(`${slugged.split('/').pop()}-q`);
              if (!matchesSession && !matchesSubBranch) continue;
              const full = join(nested, n);
              if (touchesRetainedPath(full)) continue;
              try {
                rmSync(full, { recursive: true, force: true });
                removedPaths.push(full);
              } catch (e) {
                errors.push(`rm -rf ${full}: ${e.message}`);
              }
            }
          } catch { /* ignore */ }
        }
      }
    } catch (e) {
      errors.push(`scan .orbit-sandbox: ${e.message}`);
    }

    // 2b. Legacy sweep: clean up any residual dirs from the old project-relative
    //     .orbit-sandbox/ path that may have been left before the home-dir migration.
    try {
      if (fsExistsSync(legacySandboxRoot)) {
        const slugged = sessionBranch.replace(/\\/g, '/').split('/').slice(1).join('/');
        for (const ent of readdirSync(legacySandboxRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const n = ent.name;
          if (n === slugged || n === sessionBranch.replace(/\\/g, '/').replace(/\//g, '__') || n.startsWith(`${slugged}-q`)) {
            const full = join(legacySandboxRoot, n);
            if (touchesRetainedPath(full)) continue;
            try { rmSync(full, { recursive: true, force: true }); removedPaths.push(full); } catch (e2) { errors.push(`rm legacy ${full}: ${e2.message}`); }
          }
        }
      }
    } catch { /* best-effort legacy cleanup */ }

    // 3. Delete every branch matching this session: the session branch and
    //    every per-prompt sub-branch (`<sessionBranch>-q<id>`).
    try {
      const branchList = spawnSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: projectRoot, encoding: 'utf8', timeout: 5_000, windowsHide: process.platform === 'win32' });
      const branches = (branchList.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      for (const br of branches) {
        if (br !== sessionBranch && !br.startsWith(`${sessionBranch}-q`)) continue;
        if (workspaceBranch && br === workspaceBranch) {
          errors.push(`preserved reserved workspace branch ${br}`);
          continue;
        }
        const del = spawnSync('git', ['branch', '-D', br], { cwd: projectRoot, encoding: 'utf8', timeout: 10_000, windowsHide: process.platform === 'win32' });
        if (del.status !== 0) {
          errors.push(`branch -D ${br}: ${(del.stderr || '').trim() || 'unknown error'}`);
        } else {
          removedBranches.push(br);
        }
      }
    } catch (e) {
      errors.push(`enumerate branches: ${e.message}`);
    }

    // 4. Cancel any pending prompts so they don't hang around forever pointing
    //    at a now-discarded session. Running prompts were already blocked above.
    try {
      const pendingRows = db.prepare(`
        SELECT id, verdict FROM prompts
         WHERE sandbox_session_id = ?
           AND status IN ('pending', 'pending_approval', 'pending_review', 'waiting', 'staged', 'staged-approved')
      `).all(id);
      for (const row of pendingRows) {
        db.prepare('UPDATE prompts SET cancelled_by_user = 1 WHERE id = ?').run(row.id);
        queueSetVerdict(row.id, 'cancelled', {
          source: 'manual',
          verdictSource: 'manual',
          evidence: { writer: 'discardSandboxSession', sandboxSessionId: id },
          terminalReason: {
            state: 'CANCELLED',
            headline: 'Cancelled because the sandbox session was discarded',
            evidence: { source: 'sandbox-session-discard', sandboxSessionId: id },
          },
          correctionReason: row.verdict ? 'manual_override' : null,
          error: null,
          stderr: null,
        });
      }
    } catch (e) {
      errors.push(`cancel pending prompts: ${e.message}`);
    }

    // 4b. #3358 — release all file locks created by prompts in this session.
    try {
      const sessionPromptIds = db.prepare(`SELECT id FROM prompts WHERE sandbox_session_id = ?`).all(id);
      let _lockReleased = 0;
      for (const { id: promptId } of sessionPromptIds) {
        const r = releaseFileLocksByQueueRow(promptId, { log });
        _lockReleased += r.released;
      }
      if (_lockReleased > 0) log(`[sandbox] Released ${_lockReleased} file lock(s) on session exit for session ${id}`);
      if (_lockReleased > 0) broadcastDeployEvent({ type: 'locks-updated' });
    } catch (e) {
      errors.push(`release file locks: ${e.message}`);
    }

    // 5. Stamp the session row terminal: discarded.
    const discardedUpdate = _setSandboxSessionStatus(deps, id, 'discarded');
    if (!discardedUpdate.ok) {
      return { ok: false, status: discardedUpdate.status || 500, error: discardedUpdate.error || 'Failed to stamp session discarded', partial: { removedPaths, removedBranches, errors } };
    }

    log(`[sandbox] Discarded session #${id} '${session.name}': removed ${removedPaths.length} paths, ${removedBranches.length} branches${errors.length ? `, ${errors.length} errors` : ''}`);
    if (errors.length) log(`[sandbox] Discard errors: ${errors.join('; ')}`);
    broadcastDeployEvent({ type: 'sandbox-session-discarded', project: session.project, sessionId: id });

    return {
      ok: true,
      session: _sandboxSessionById(db, id),
      removedPaths,
      removedBranches,
      cleanup_errors: errors,
    };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  }
}

// ── resumeSandboxSession ───────────────────────────────────────────────────
// Startup recovery for sandbox sessions whose DB row and branch still exist
// but whose session worktree/server state was interrupted by an Orbit restart.
//
// @param {{ sessionId: number|string }} args
// @param {object} deps  — { getDb, getConfig, spawnSync, broadcastDeployEvent?, log? }
// @returns {{ ok: true, session, branch_exists, worktreePath, resumed }
//           | { ok: false, status, error, branch_exists? }}
export function resumeSandboxSession({ sessionId } = {}, deps) {
  try {
    const config = deps.getConfig();
    const db = deps.getDb();
    const spawnSync = deps.spawnSync;
    const log = deps.log || (() => {});
    const broadcastDeployEvent = deps.broadcastDeployEvent || (() => {});

    const id = parseInt(sessionId, 10);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, status: 400, error: 'invalid session id' };
    const session = _sandboxSessionById(db, id);
    if (!session) return { ok: false, status: 404, error: 'Sandbox session not found' };
    if (SANDBOX_TERMINAL_STATUSES.has(session.status)) {
      return { ok: false, status: 409, error: `Sandbox session is ${session.status}`, branch_exists: false };
    }

    const projectInfo = config.projects?.[session.project];
    if (!projectInfo?.path) return { ok: false, status: 500, error: `Project '${session.project}' has no registered path; cannot resume.` };
    const projectRoot = projectInfo.path;
    // Canonical session worktree root (audit #3459 item 3) — same root the
    // sandbox server registers under, so discard/promote/resume actually
    // find and remove the real worktrees instead of an empty /sessions dir.
    const sandboxRoot = SANDBOX_WORKTREE_ROOT;
    const sessionBranch = session.branch || `sandbox/${session.name}`;
    const sessionWorktree = sandboxWorktreePath(sessionBranch);

    if (!_sandboxBranchExists(spawnSync, projectRoot, sessionBranch)) {
      return { ok: false, status: 404, error: `Sandbox branch '${sessionBranch}' does not exist`, branch_exists: false };
    }

    const originalStatus = session.status || 'active';
    if (originalStatus !== 'paused' && originalStatus !== 'conflict' && SANDBOX_STATUS_TRANSITIONS[originalStatus]?.has('paused')) {
      _setSandboxSessionStatus(deps, id, 'paused');
    }

    let resumed = false;
    if (!_sandboxWorktreeListed(spawnSync, projectRoot, sessionWorktree)) {
      const addRes = spawnSync('git', ['worktree', 'add', sessionWorktree, sessionBranch], {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: process.platform === 'win32',
      });
      if (addRes.status !== 0) {
        spawnSync('git', ['worktree', 'prune'], { cwd: projectRoot, encoding: 'utf8', timeout: 10_000, windowsHide: process.platform === 'win32' });
        const retry = spawnSync('git', ['worktree', 'add', sessionWorktree, sessionBranch], {
          cwd: projectRoot,
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: process.platform === 'win32',
        });
        if (retry.status !== 0) {
          return { ok: false, status: 500, error: `Failed to resume sandbox worktree at ${sessionWorktree}: ${(retry.stderr || addRes.stderr || '').trim() || 'unknown'}`, branch_exists: true };
        }
      }
      resumed = true;
      log(`[sandbox] resumed session #${id} worktree at ${sessionWorktree}`);
    }

    const current = _sandboxSessionById(db, id);
    if (current?.status !== 'conflict') {
      if (current?.status !== 'healthy' && SANDBOX_STATUS_TRANSITIONS[current?.status || 'active']?.has('healthy')) {
        _setSandboxSessionStatus(deps, id, 'healthy');
      } else if (current?.status === 'active') {
        _setSandboxSessionStatus(deps, id, 'healthy');
      }
    }
    broadcastDeployEvent({ type: 'sandbox-session-resumed', project: session.project, sessionId: id, status: _sandboxSessionById(db, id)?.status || 'healthy' });

    return { ok: true, session: _sandboxSessionById(db, id), branch_exists: true, worktreePath: sessionWorktree, resumed };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  }
}

// ── promoteSandboxSession ───────────────────────────────────────────────────
// Extracted from POST /api/sandbox/sessions/:id/promote. Runs the merge in a
// dedicated promote-tmp worktree, sets status promoting → promoted/conflict,
// cleans up worktrees, appends a COMPLETION_LOG entry, broadcasts, and emits
// the load-bearing pluginEvents 'sandbox:promoted' on success.
//
// @param {{ sessionId: number|string }} args
// @param {object} deps  — { getDb, getConfig, spawnSync, broadcastDeployEvent?, log? }
// @returns {{ ok: true, session, default_branch, live_status_warning }
//           | { ok: false, status, error, conflict?, promoteTmp? }}
export async function promoteSandboxSession({ sessionId } = {}, deps) {
  try {
    const config = deps.getConfig();
    const db = deps.getDb();
    const spawnSync = deps.spawnSync;
    const log = deps.log || (() => {});
    const broadcastDeployEvent = deps.broadcastDeployEvent || (() => {});

    const id = parseInt(sessionId, 10);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, status: 400, error: 'invalid session id' };
    const session = _sandboxSessionById(db, id);
    if (!session) return { ok: false, status: 404, error: 'Sandbox session not found' };

    // Gates (per spec, in order):
    if (session.status === 'conflict') return { ok: false, status: 409, error: 'Resolve the conflict before promoting.' };
    if (session.status === 'promoting') return { ok: false, status: 409, error: 'A promote is already in progress.' };
    if (!['active', 'healthy', 'preview_ready'].includes(session.status)) return { ok: false, status: 409, error: `Sandbox session is ${session.status} and cannot be promoted.` };
    const running = db.prepare(`
      SELECT COUNT(*) AS count FROM prompts WHERE sandbox_session_id = ? AND status = 'running'
    `).get(id);
    if ((running?.count || 0) > 0) return { ok: false, status: 409, error: 'A prompt is currently running — wait for it to finish.' };
    _killSandboxPreviewForSession(deps, session);

    const projectInfo = config.projects[session.project];
    if (!projectInfo?.path) return { ok: false, status: 500, error: `Project '${session.project}' has no registered path; cannot promote.` };
    const projectRoot = projectInfo.path;
    // Canonical session worktree root (audit #3459 item 3) — same root the
    // sandbox server registers under, so discard/promote/resume actually
    // find and remove the real worktrees instead of an empty /sessions dir.
    const sandboxRoot = SANDBOX_WORKTREE_ROOT;
    const sessionBranch = session.branch;
    const workspaceBranch = String(projectInfo?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
    if (workspaceBranch && sessionBranch === workspaceBranch) {
      return { ok: false, status: 409, error: `Sandbox branch '${workspaceBranch}' is reserved as the configured workspace branch.` };
    }
    const defaultBranch = _sandboxDetectDefaultBranch(spawnSync, projectRoot, projectInfo);
    const promoteTmp = join(sandboxRoot, '.promote-tmp', session.name);

    const _gitArgs = (args, cwd, timeout = 60_000) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout, windowsHide: process.platform === 'win32' });
    const preflight = _sandboxPromoteIntegrityPreflight({ db, spawnSync, projectRoot, session, sessionBranch, defaultBranch, log });
    if (!preflight.ok) return preflight;

    let completingResolvedPromote = false;
    if (fsExistsSync(promoteTmp)) {
      try {
        const mh = _gitArgs(['rev-parse', '--verify', 'MERGE_HEAD'], promoteTmp, 5_000);
        const unresolved = _gitArgs(['diff', '--name-only', '--diff-filter=U'], promoteTmp, 5_000);
        completingResolvedPromote = mh.status === 0 && !(unresolved.stdout || '').trim();
      } catch { /* ignore */ }
    }

    // Create the promote-tmp worktree pointing at the default branch — this is
    // the merge target. We never run `git merge` from the session-branch worktree
    // (that would reverse the direction) or from the live project root (which
    // could leave the user mid-merge in their working tree).
    try {
      if (!completingResolvedPromote && fsExistsSync(promoteTmp)) {
        removeSandboxWorktree(projectRoot, promoteTmp, {
          rowState: 'promote-retry',
          log,
          runGit: (cwd, argv, { timeout } = {}) => _gitArgs(argv, cwd, timeout),
        });
      }
      if (!completingResolvedPromote) {
        const add = _gitArgs(['worktree', 'add', '--detach', promoteTmp, defaultBranch], projectRoot, 60_000);
        if (add.status !== 0) {
          const fallback = workspaceBranch
            ? add
            : _gitArgs(['worktree', 'add', '--detach', promoteTmp, 'origin/main'], projectRoot, 60_000);
          if (fallback.status !== 0) {
            return { ok: false, status: 500, error: `Failed to create promote-tmp worktree at ${promoteTmp}: ${(fallback.stderr || add.stderr || '').trim() || 'unknown'}` };
          }
        }
      }
    } catch (e) {
      return { ok: false, status: 500, error: `Promote-tmp setup failed: ${e.message}` };
    }

    const defaultHeadBeforeMerge = _sandboxRevParse(spawnSync, promoteTmp, 'HEAD');
    if (!defaultHeadBeforeMerge) {
      return { ok: false, status: 500, error: 'Failed to read default branch HEAD before promote merge.' };
    }

    // Flip to 'promoting' immediately before the merge starts.
    const promotingUpdate = _setSandboxSessionStatus(deps, id, 'promoting');
    if (!promotingUpdate.ok) return { ok: false, status: promotingUpdate.status || 409, error: promotingUpdate.error };

    // Run the merge in promote-tmp. cwd MUST be the promote-tmp worktree.
    const mergeMsg = `Promote: ${sessionBranch} → ${defaultBranch} (#ORBIT)`;
    const merge = completingResolvedPromote
      ? (() => {
          const add = _gitArgs(['add', '-A'], promoteTmp, 30_000);
          if (add.status !== 0) return add;
          return _gitArgs(['commit', '--no-edit'], promoteTmp, 60_000);
        })()
      : _gitArgs(['merge', sessionBranch, '--no-ff', '-m', mergeMsg], promoteTmp, 120_000);
    if (merge.status !== 0) {
      const out = (merge.stderr || '') + (merge.stdout || '');
      const isConflict = /CONFLICT|automatic merge failed|Merge conflict/i.test(out);
      // #4367 — a promote conflict confined to the append-only completion logs
      // auto-resolves (accept default-branch/destination version) and completes
      // the merge instead of pausing the session. Non-exempt conflicts make
      // resolved=false and fall through to the normal conflict flow below — the
      // exemption never masks a real conflict.
      const exemptResolve = isConflict
        ? tryResolveExemptMergeConflict((args, timeout = 10_000) => _gitArgs(args, promoteTmp, timeout))
        : { resolved: false, exempt: [] };
      if (isConflict && !exemptResolve.resolved) {
        log(`[sandbox] Promote conflict on session #${id} '${session.name}' merging into ${defaultBranch}`);
        _setSandboxSessionStatus(deps, id, 'conflict');
        broadcastDeployEvent({ type: 'sandbox-promote', project: session.project, sessionId: id, status: 'conflict' });
        // #2261 — typed sibling event for Apollo notification cards. Additive: the
        // existing 'sandbox-promote' shape above is untouched.
        broadcastDeployEvent({ type: 'sandbox-conflict', project: session.project, sessionId: id, conflictingBranch: sessionBranch });
        // Auto-queue conflict resolution (complexity:medium → Anthropic tier, never Gemini Flash).
        // Leave promote-tmp intact — Try Again and the resolution prompt target it.
        try {
          const _conflictContent = _buildSandboxConflictResolveContent(spawnSync, { session, conflictWorktree: promoteTmp, mergeSource: sessionBranch, conflictType: 'promote' });
          const _conflictPromptId = queueEnqueue(session.project, _conflictContent, { sandbox_conflict_for_session: id });
          log(`[sandbox] Promote conflict auto-queued resolution prompt #${_conflictPromptId} for session #${id}`);
        } catch (_qErr) {
          log(`[sandbox] Promote conflict auto-queue failed (non-fatal): ${_qErr.message}`);
        }
        return { ok: false, status: 409, conflict: true, error: 'Two versions of this code conflict.', promoteTmp };
      }
      if (exemptResolve.resolved) {
        log(`[sandbox] Promote conflict on session #${id} confined to completion logs (${exemptResolve.exempt.join(', ')}); auto-resolved and committed`);
        // Merge commit landed via the exemption helper — fall through to the
        // post-merge HEAD verification below as a successful promote.
      } else {
        log(`[sandbox] Promote merge failed (non-conflict) for session #${id}: ${out.trim().slice(0, 600)}`);
        _setSandboxSessionStatus(deps, id, 'conflict');
        removeSandboxWorktree(projectRoot, promoteTmp, {
          rowState: 'promote-failed',
          log,
          runGit: (cwd, argv, { timeout } = {}) => _gitArgs(argv, cwd, timeout),
        });
        return { ok: false, status: 500, error: `Merge failed: ${out.trim().slice(0, 400)}` };
      }
    }

    const defaultHeadAfterMerge = _sandboxRevParse(spawnSync, promoteTmp, 'HEAD');
    if (!defaultHeadAfterMerge) {
      _setSandboxSessionStatus(deps, id, 'conflict');
      return { ok: false, status: 500, error: 'Failed to verify default branch HEAD after promote merge; cleanup skipped.' };
    }
    if (defaultHeadAfterMerge === defaultHeadBeforeMerge) {
      _setSandboxSessionStatus(deps, id, 'conflict');
      return { ok: false, status: 409, error: 'Promote merge did not advance the default branch HEAD; cleanup skipped.' };
    }
    db.prepare(`
      UPDATE sandbox_sessions
      SET promoted_commit = ?,
          accumulation_failed = 0
      WHERE id = ?
    `).run(defaultHeadAfterMerge, id);
    const promotedUpdate = _setSandboxSessionStatus(deps, id, 'promoted');
    if (!promotedUpdate.ok) {
      return { ok: false, status: promotedUpdate.status || 500, error: promotedUpdate.error || 'Failed to stamp session promoted; cleanup skipped.' };
    }

    log(`[sandbox] Promote merge succeeded — '${sessionBranch}' → '${defaultBranch}' for session #${id}`);

    // Spec §3 requires running COMPLETION_LOG append + drift detection here,
    // since sandbox prompts skip those at exec time (#1759). Implementation:
    //  - Capture the merge commit hash so the session-level entry references it
    //  - Append one combined session entry summarizing the promote (the safest
    //    and least error-prone option; per-prompt entries would need to faith-
    //    fully reconstruct each sub-branch's git.files which is brittle — Phase
    //    1e can revisit if individual entries are needed)
    //  - Drift detection runs automatically on a timer for every project, so
    //    no explicit kick is needed here (the next scheduled scan picks up the
    //    new commit on default branch)
    let _promoteCommitHash = defaultHeadAfterMerge;
    try {
      const promotedPrompts = db.prepare(`
        SELECT id, prompt_number, content, sandbox_diff_stat
        FROM prompts
        WHERE sandbox_session_id = ? AND status IN ('completed', 'done', 'failed')
        ORDER BY id ASC
      `).all(id);
      const promotedNumbers = promotedPrompts
        .map(p => p.prompt_number || (() => { const m = (p.content || '').match(PROMPT_NUM_RE); return m ? m[1] : `q${p.id}`; })())
        .filter(Boolean);
      const projectInfo2 = config.projects[session.project];
      const logPath = join(projectInfo2.path, projectInfo2.completion_log || 'COMPLETION_LOG.md');
      const date = new Date().toISOString().slice(0, 10);
      const entry = [
        '',
        `## Sandbox Promote — ${session.name}`,
        `**Status:** ✅ Promoted`,
        `**Date:** ${date}`,
        `**Commit:** ${_promoteCommitHash || '(unknown)'}`,
        `**Default branch:** ${defaultBranch}`,
        `**Prompts in session:** ${promotedNumbers.length ? promotedNumbers.map(n => `#${n}`).join(', ') : '(none)'}`,
        `**Notes:** Sandbox session '${session.name}' promoted into '${defaultBranch}'.`,
        '',
        '---',
        '',
      ].join('\n');
      try {
        protectedAppend({ path: logPath, content: entry, classification: 'completion_log' });
        log(`[sandbox] COMPLETION_LOG appended for promote of session #${id}`);
      } catch (e) {
        log(`[sandbox] COMPLETION_LOG append failed (non-fatal): ${e.message}`);
      }
    } catch (e) {
      log(`[sandbox] post-promote completion-log append errored (non-fatal): ${e.message}`);
    }

    // Clean up worktrees: promote-tmp first, then verified session-owned worktrees.
    const sessionWorktree = sandboxWorktreePath(sessionBranch);
    removeSandboxWorktree(projectRoot, promoteTmp, {
      rowState: 'promoted',
      log,
      runGit: (cwd, argv, { timeout } = {}) => _gitArgs(argv, cwd, timeout),
    });
    if (fsExistsSync(sessionWorktree)) {
      removeSandboxWorktree(projectRoot, sessionWorktree, {
        rowState: 'promoted',
        log,
        runGit: (cwd, argv, { timeout } = {}) => _gitArgs(argv, cwd, timeout),
      });
    }
    for (const wt of _sandboxEnumerateSessionWorktrees(spawnSync, projectRoot, sessionBranch)) {
      if (workspaceBranch && wt.branch === workspaceBranch) {
        log(`[sandbox] cleanup retained worktree for reserved workspace branch '${workspaceBranch}'`);
        continue;
      }
      if (wt.branch?.startsWith(`${sessionBranch}-q`) && !_sandboxIsAncestor(spawnSync, projectRoot, wt.branch, defaultHeadAfterMerge)) {
        log(`[sandbox] cleanup skipped unsafe sub-branch worktree '${wt.branch}' because it is not an ancestor of promoted_commit ${defaultHeadAfterMerge}`);
        continue;
      }
      if (fsExistsSync(wt.path)) {
        removeSandboxWorktree(projectRoot, wt.path, {
          rowState: 'promoted',
          log,
          runGit: (cwd, argv, { timeout } = {}) => _gitArgs(argv, cwd, timeout),
        });
      }
    }
    _gitArgs(['worktree', 'prune'], projectRoot, 10_000);
    // Delete the session branch + any leftover sub-branches (sub-branches
    // should normally have been removed by accumulation merges, but we sweep
    // again for safety).
    try {
      const promotedSession = _sandboxSessionById(db, id);
      const promotedCommit = promotedSession?.promoted_commit || null;
      const branches = _sandboxListBranches(spawnSync, projectRoot);
      for (const br of branches) {
        if (workspaceBranch && br === workspaceBranch) {
          log(`[sandbox] cleanup preserved reserved workspace branch '${br}'`);
          continue;
        }
        if (br === sessionBranch) {
          _gitArgs(['branch', '-D', br], projectRoot, 10_000);
        } else if (br.startsWith(`${sessionBranch}-q`)) {
          if (!promotedCommit) {
            log(`[sandbox] cleanup skipped unsafe sub-branch '${br}' because promoted_commit is not set`);
            continue;
          }
          if (!_sandboxIsAncestor(spawnSync, projectRoot, br, promotedCommit)) {
            log(`[sandbox] cleanup skipped unsafe sub-branch '${br}' because it is not an ancestor of promoted_commit ${promotedCommit}`);
            continue;
          }
          _gitArgs(['branch', '-D', br], projectRoot, 10_000);
        }
      }
    } catch { /* ignore */ }

    // #3358 — release all file locks created by prompts in this session.
    try {
      const sessionPromptIds = db.prepare(`SELECT id FROM prompts WHERE sandbox_session_id = ?`).all(id);
      let _lockReleased = 0;
      for (const { id: promptId } of sessionPromptIds) {
        const r = releaseFileLocksByQueueRow(promptId, { log });
        _lockReleased += r.released;
      }
      if (_lockReleased > 0) log(`[sandbox] Released ${_lockReleased} file lock(s) on session exit for session ${id}`);
      if (_lockReleased > 0) broadcastDeployEvent({ type: 'locks-updated' });
    } catch { /* non-fatal — session is already promoted */ }

    // Post-Promote sanity check: make sure the live project root isn't sitting
    // on unexpected modifications. The merge ran in promote-tmp, but if anything
    // leaked we want a visible warning.
    let liveStatusWarning = null;
    try {
      const st = _gitArgs(['status', '--porcelain'], projectRoot, 5_000);
      if (st.status === 0 && (st.stdout || '').trim()) {
        liveStatusWarning = 'Promote may have affected the live working tree — check git status.';
        log(`[sandbox] WARNING (#${id}): ${liveStatusWarning} Live status:\n${(st.stdout || '').trim().slice(0, 800)}`);
      }
    } catch { /* ignore */ }

    broadcastDeployEvent({ type: 'sandbox-promote', project: session.project, sessionId: id, status: 'promoted', defaultBranch });
    // #2056 — fan sandbox promotion out to loaded plugins.
    try {
      pluginEvents.emit('sandbox:promoted', { project: session.project, sessionId: id, name: session.name, defaultBranch });
    } catch (_peErr) {
      log(`[plugin-events] emit sandbox:promoted failed — ${_peErr.message}`);
    }

    return {
      ok: true,
      session: _sandboxSessionById(db, id),
      default_branch: defaultBranch,
      live_status_warning: liveStatusWarning,
    };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  }
}
