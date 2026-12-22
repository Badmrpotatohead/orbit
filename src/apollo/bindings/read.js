// ============================================================
// Orbit — Apollo Read Bindings (Phase 1a + 1c-a-4 + 1d withAudit)
// ============================================================
// 8 read-only bindings that call Orbit server internals directly.
// No MCP round-trip. Each returns a ServiceResult envelope.
// Security layers (Phase 1c-a-4): scope → blocklist → content scan.
// Audit logging handled by withAudit wrapper (Phase 1d).

import { join } from 'node:path';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { ok, failedRecoverable, failedTerminal } from '../envelope.js';
import { assertAllBindingsDeclared } from '../registry.js';
import { withAudit } from '../audit-wrapper.js';
import { isPathSafeStrict } from '../path-safety.js';
import { scanForSecrets } from '../secret-scan.js';
import { isBlocked } from '../blocklist.js';
import { buildStatusForProjectAsync, buildAllStatusesAsync } from '../../parser.js';
import { listActive as queueListActive, getDb, getRecentCompletionRecords } from '../../queue.js';
import { getServerStatuses } from '../../servers.js';
import { listContextFiles } from '../../context.js';
import { execGitInWorker } from '../../git-executor.js';
import { APOLLO_COMPLETIONS_MAX, buildRecentCompletionSnapshot } from '../recent-completions.js';

assertAllBindingsDeclared([
  'orbit.status', 'orbit.completions', 'orbit.queueList',
  'orbit.serverStatus', 'orbit.sandboxStatus', 'orbit.readFile',
  'orbit.listFiles', 'orbit.getContextFiles', 'orbit.gitStatus',
]);

function resolveProject(config, slug) {
  if (!slug) return { error: '"projectSlug" is required' };
  const p = config.projects[slug];
  if (!p) return { error: `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}` };
  return { project: p };
}

// ── orbit.status ──────────────────────────────────────────────────────────

export const status = withAudit('orbit.status', async function status(config, { projectSlug } = {}) {
  try {
    if (projectSlug) {
      const { project, error } = resolveProject(config, projectSlug);
      if (error) {
        return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
      }
      const getCachedStatus = config._helpers?.getCachedStatus;
      if (typeof getCachedStatus === 'function') {
        const cached = await getCachedStatus(projectSlug);
        if (cached) return ok(cached, `Cached status for ${projectSlug}`);
      }
      const data = await buildStatusForProjectAsync(projectSlug, project);
      return ok(data, `Status for ${projectSlug}`);
    }
    const getCachedStatuses = config._helpers?.getCachedStatuses;
    if (typeof getCachedStatuses === 'function') {
      const cached = await getCachedStatuses();
      if (Array.isArray(cached)) return ok(cached, `Cached status for all ${cached.length} projects`);
    }
    const data = await buildAllStatusesAsync(config.projects);
    return ok(data, `Status for all ${data.length} projects`);
  } catch (err) {
    return failedTerminal(err.message, 'Failed to retrieve status');
  }
});

// ── orbit.completions ────────────────────────────────────────────────────

export const completions = withAudit('orbit.completions', async function completions(config, { projectSlug, count = 20 } = {}) {
  const { error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }
  try {
    const capped = Math.min(Math.max(Math.floor(Number(count) || 1), 1), APOLLO_COMPLETIONS_MAX);
    const getCachedCompletionEntries = config._helpers?.getCachedCompletionEntries;
    let rows;
    if (typeof getCachedCompletionEntries === 'function') {
      rows = await getCachedCompletionEntries(projectSlug, capped);
    } else {
      // Keep the read binding's historical empty-project behavior when a local
      // queue database is unavailable. The production server supplies the
      // queue helper above; a DB error must never revive the markdown reader.
      try { rows = getRecentCompletionRecords(projectSlug, capped); } catch { rows = []; }
    }
    const entries = buildRecentCompletionSnapshot(rows, capped);
    return ok(
      { showing: entries.length, entries },
      `${entries.length} queue completion entries for ${projectSlug}`,
    );
  } catch (err) {
    return failedTerminal(err.message, `Failed to read queue completions for ${projectSlug}`);
  }
});

// ── orbit.queueList ──────────────────────────────────────────────────────

export const queueList = withAudit('orbit.queueList', function queueList(config, { projectSlug } = {}) {
  const { error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }
  try {
    // Apollo only needs a bounded advisory queue window; a full active history
    // can make a routine turn pay for an unbounded SQLite materialization.
    const rows = queueListActive(projectSlug, null, { limit: 50, newestFirst: true });
    const entries = rows.map(r => ({
      id: r.id,
      project: r.project,
      status: r.status,
      promptNumber: ((r.content || '').match(/Prompt\s*#(\d+)/i) || [])[1]
        ? parseInt(((r.content || '').match(/Prompt\s*#(\d+)/i))[1], 10)
        : null,
      description: (r.content || '').split('\n')[0].substring(0, 120),
      createdAt: r.created_at,
    }));
    return ok(entries, `${entries.length} active queue entries for ${projectSlug}`);
  } catch (err) {
    return failedTerminal(err.message, `Failed to list queue for ${projectSlug}`);
  }
});

// ── orbit.serverStatus ───────────────────────────────────────────────────

export const serverStatus = withAudit('orbit.serverStatus', function serverStatus(config, { projectSlug } = {}) {
  if (projectSlug) {
    const { project, error } = resolveProject(config, projectSlug);
    if (error) {
      return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
    }
    const statuses = getServerStatuses(projectSlug);
    for (const sc of (project.servers || [])) {
      if (!statuses.find(s => s.name === sc.name)) {
        statuses.push({ slug: projectSlug, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, uptime: null, command: sc.command });
      }
    }
    return ok(statuses, `${statuses.length} server(s) for ${projectSlug}`);
  }
  try {
    const statuses = getServerStatuses(null);
    for (const [slug, proj] of Object.entries(config.projects)) {
      for (const sc of (proj.servers || [])) {
        if (!statuses.find(s => s.slug === slug && s.name === sc.name)) {
          statuses.push({ slug, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, uptime: null, command: sc.command });
        }
      }
    }
    return ok(statuses, `${statuses.length} server(s) across all projects`);
  } catch (err) {
    return failedTerminal(err.message, 'Failed to retrieve server status');
  }
});

// ── orbit.sandboxStatus ──────────────────────────────────────────────────

export const sandboxStatus = withAudit('orbit.sandboxStatus', function sandboxStatus(config, { projectSlug } = {}) {
  const { error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }
  try {
    const db = getDb();
    const sessions = db.prepare(
      `SELECT * FROM sandbox_sessions WHERE project = ? ORDER BY created_at DESC LIMIT 100`
    ).all(projectSlug);
    const active = sessions.filter(s => s.status === 'active');
    return ok(
      { active, all: sessions },
      active.length
        ? `${active.length} active sandbox session(s) for ${projectSlug}`
        : `No active sandbox sessions for ${projectSlug}`,
    );
  } catch (err) {
    return failedTerminal(err.message, `Failed to query sandbox status for ${projectSlug}`);
  }
});

// ── orbit.readFile ───────────────────────────────────────────────────────

export const readFile = withAudit('orbit.readFile', function readFile(config, { projectSlug, relativePath } = {}) {
  const { project, error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }
  if (!relativePath || typeof relativePath !== 'string') {
    return failedRecoverable('"relativePath" is required', 'Missing relativePath parameter');
  }

  const scope = isPathSafeStrict(project.path, relativePath);
  if (!scope.safe) {
    return failedTerminal(
      `Path traversal rejected — ${scope.reason}`,
      `Access denied: path escapes project root`,
    );
  }

  const block = isBlocked(relativePath, project.apolloUnlocks ?? []);
  if (block.blocked) {
    return failedTerminal(
      `blocked by pattern: ${block.pattern}`,
      `Read denied: matches ${block.pattern} (unlock in Apollo settings if intended)`,
    );
  }

  try {
    const absPath = scope.resolvedAbsolutePath;
    const st = statSync(absPath);
    if (st.isDirectory()) {
      return failedRecoverable('Path is a directory, not a file', 'Use orbit.listFiles to browse directories');
    }
    const content = readFileSync(absPath, 'utf8');

    const scan = scanForSecrets(content);
    if (scan.scanned === false) {
      return failedTerminal(
        'file could not be scanned safely (work limit exceeded)',
        'Read denied: content scan reached its bounded work limit',
      );
    }
    if (scan.found) {
      const firstMatch = scan.matches[0];
      return failedTerminal(
        `content scan rejected: matched ${firstMatch.label} at line ${firstMatch.line}`,
        `Read denied: file appears to contain secrets (${firstMatch.label} at line ${firstMatch.line})`,
      );
    }

    return ok(
      { path: relativePath, size: st.size, content },
      `Read ${relativePath} (${Math.round(st.size / 1024) || '<1'}KB)`,
    );
  } catch (err) {
    if (err.code === 'ENOENT') {
      return failedRecoverable('File not found', `${relativePath} does not exist`);
    }
    return failedTerminal(err.message, `Failed to read ${relativePath}`);
  }
});

// ── orbit.listFiles ──────────────────────────────────────────────────────

export const listFiles = withAudit('orbit.listFiles', function listFiles(config, { projectSlug, relativePath = '.' } = {}) {
  const { project, error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }

  const scope = isPathSafeStrict(project.path, relativePath);
  if (!scope.safe) {
    return failedTerminal(
      `Path traversal rejected — ${scope.reason}`,
      'Access denied: path escapes project root',
    );
  }

  const unlocks = project.apolloUnlocks ?? [];
  const dirBlock = isBlocked(join(relativePath, '__probe__'), unlocks);
  if (dirBlock.blocked) {
    return failedTerminal(
      `blocked by pattern: ${dirBlock.pattern}`,
      `List denied: directory matches ${dirBlock.pattern} (unlock in Apollo settings if intended)`,
    );
  }

  try {
    const absPath = scope.resolvedAbsolutePath;
    const st = statSync(absPath);
    if (!st.isDirectory()) {
      return failedRecoverable('Path is not a directory', 'Use orbit.readFile for files');
    }
    const entries = readdirSync(absPath, { withFileTypes: true })
      .filter(e => {
        const checkPath = e.isDirectory()
          ? join(relativePath, e.name, '__probe__')
          : join(relativePath, e.name);
        return !isBlocked(checkPath, unlocks).blocked;
      })
      .map(e => {
        const item = { name: e.name, type: e.isDirectory() ? 'directory' : 'file' };
        if (!e.isDirectory()) {
          try { item.size = statSync(join(absPath, e.name)).size; } catch { item.size = null; }
        }
        return item;
      });
    return ok(
      { path: relativePath, entries },
      `${entries.length} entries in ${relativePath}`,
    );
  } catch (err) {
    if (err.code === 'ENOENT') {
      return failedRecoverable('Directory not found', `${relativePath} does not exist`);
    }
    return failedTerminal(err.message, `Failed to list ${relativePath}`);
  }
});

// ── orbit.getContextFiles ────────────────────────────────────────────────

export const getContextFiles = withAudit('orbit.getContextFiles', function getContextFiles(config, { projectSlug } = {}) {
  const { project, error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }
  try {
    const contextDir = join(project.path, project.context_dir || 'context');
    const allGlobal = listContextFiles(config.globalContextDir).map(f => ({ ...f, source: 'global' }));
    const allProject = listContextFiles(contextDir).map(f => ({ ...f, source: 'project' }));
    const unlocks = project.apolloUnlocks ?? [];
    const files = [...allGlobal, ...allProject].filter(f => !isBlocked(f.filename, unlocks).blocked);
    const globalCount = files.filter(f => f.source === 'global').length;
    const projectCount = files.filter(f => f.source === 'project').length;
    return ok(
      { project: project.display_name || projectSlug, files },
      `${files.length} context files for ${projectSlug} (${globalCount} global, ${projectCount} project)`,
    );
  } catch (err) {
    return failedTerminal(err.message, `Failed to list context files for ${projectSlug}`);
  }
});

// ── orbit.gitStatus ──────────────────────────────────────────────────────

// Injectable git runner. Real runs use execFileSync with an arg array — no
// shell interpolation, ever. Tests override this via _setRunGit so no test
// shells out to a real repository.
export let _runGit = async (args, cwd) => {
  const result = await execGitInWorker(cwd, args, { encoding: 'utf8', label: 'apollo-read' });
  return result.stdout;
};

/** Test injection only — replace the git runner with a mock. */
export function _setRunGit(fn) { _runGit = fn; }

export const gitStatus = withAudit('orbit.gitStatus', async function gitStatus(config, { projectSlug } = {}) {
  const { project, error } = resolveProject(config, projectSlug);
  if (error) {
    return failedRecoverable(error, `Could not resolve project '${projectSlug}'`);
  }

  let raw;
  try {
    raw = await _runGit(['status', '--porcelain=v1', '-z'], project.path);
  } catch (err) {
    return failedRecoverable(
      err.message || 'git status failed',
      `Could not read git status for ${projectSlug} (git unavailable or not a repository)`,
    );
  }

  const untracked = [];
  const modified = [];
  const staged = [];

  // --porcelain=v1 -z emits NUL-separated records: "XY PATH\0".
  // Renamed/copied entries carry the original path in a second NUL field
  // immediately after: "XY NEWPATH\0ORIGPATH\0". Paths are never quoted in
  // -z mode, so a space inside a path is preserved literally.
  const tokens = String(raw ?? '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue; // trailing empty token after final NUL
    const xy = token.slice(0, 2);
    const x = token[0];
    const y = token[1];
    const path = token.slice(3);

    // Rename/copy: the next NUL field is the original path — consume and
    // discard it; only the new path is surfaced for display.
    if (x === 'R' || x === 'C') {
      i++;
    }

    if (xy === '??') {
      untracked.push(path);
      continue;
    }
    if (x !== ' ' && x !== '?') staged.push(path);
    if (y !== ' ') modified.push(path);
  }

  const summary = `${projectSlug}: ${untracked.length} untracked, ${modified.length} modified, ${staged.length} staged`;
  return ok({ untracked, modified, staged }, summary);
});
