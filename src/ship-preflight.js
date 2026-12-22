import { checkOriginSync } from './origin-sync-preflight.js';
import { isCompletionLogPath } from './git-exclude.js';

const DEFAULT_MAX_PATHS = 20;
const MAX_PATH_LENGTH = 300;

function sanitizeStatusText(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, '?')
    .slice(0, MAX_PATH_LENGTH);
}

export function parseShipPorcelain(output, maxPaths = DEFAULT_MAX_PATHS) {
  const fields = String(output || '').split('\0');
  const entries = [];
  let totalPaths = 0;

  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field) continue;
    const status = sanitizeStatusText(field.slice(0, 2));
    const path = sanitizeStatusText(field.slice(3));
    if (!path) continue;

    const entry = { status, path };
    if (status.includes('R') || status.includes('C')) {
      const originalPath = sanitizeStatusText(fields[index + 1]);
      if (originalPath) {
        entry.originalPath = originalPath;
        index += 1;
      }
    }

    totalPaths += 1;
    if (entries.length < maxPaths) entries.push(entry);
  }

  return {
    entries,
    paths: entries.map(entry => entry.path),
    totalPaths,
    truncated: totalPaths > entries.length,
  };
}

function dirtyMessage(result) {
  const noun = result.totalPaths === 1 ? 'path' : 'paths';
  const remainder = result.totalPaths - result.paths.length;
  const suffix = remainder > 0 ? `, and ${remainder} more` : '';
  return `Shipping paused because Git reported ${result.totalPaths} changed ${noun}: ${result.paths.join(', ')}${suffix}.`;
}

function dispatchRelevantPorcelain(output, maxPaths) {
  const parsed = parseShipPorcelain(output, Number.MAX_SAFE_INTEGER);
  const relevantEntries = parsed.entries.filter(entry => !isCompletionLogPath(entry.path));
  const entries = relevantEntries.slice(0, maxPaths);
  const ignoredPaths = parsed.entries.filter(entry => isCompletionLogPath(entry.path)).map(entry => entry.path);
  const totalPaths = relevantEntries.length;
  return {
    ...parsed,
    entries,
    paths: entries.map(entry => entry.path),
    totalPaths,
    truncated: totalPaths > entries.length,
    ignoredPaths,
  };
}

// #6516 — a clean working tree is not enough: a checkout that is ahead of or
// behind origin builds the wrong code. Runs only AFTER the dirty-tree check
// above has passed, so the origin check never touches a dirty repo.
async function originSyncGate({ cwd, project, node, originSync, autoPull }) {
  if (!cwd) return null;
  return originSync({ cwd, project, node, autoPull });
}

export async function checkShipPreflight({
  runGit,
  maxPaths = DEFAULT_MAX_PATHS,
  cwd = null,
  project = {},
  node = 'this node',
  originSync = checkOriginSync,
  autoPull = true,
}) {
  const statusArgs = ['status', '--porcelain=v1', '-z', '--ignore-submodules=all'];
  const first = await runGit(statusArgs, 'git-status-first');
  if (first.code !== 0) {
    return { ok: false, kind: 'git-error', error: `Unable to verify the Git working tree (exit ${first.code}).` };
  }

  const firstStatus = dispatchRelevantPorcelain(first.stdout, maxPaths);
  if (firstStatus.totalPaths === 0) {
    const sync = await originSyncGate({ cwd, project, node, originSync, autoPull });
    if (sync && !sync.ok) return { ok: false, kind: 'origin-sync', originSync: sync, checks: 1, error: sync.error };
    return { ok: true, ...firstStatus, checks: 1, originSync: sync };
  }

  const second = await runGit(statusArgs, 'git-status-reverify');
  if (second.code !== 0) {
    return { ok: false, kind: 'git-error', error: `Unable to re-verify the Git working tree (exit ${second.code}).` };
  }

  const currentStatus = dispatchRelevantPorcelain(second.stdout, maxPaths);
  if (currentStatus.totalPaths === 0) {
    const sync = await originSyncGate({ cwd, project, node, originSync, autoPull });
    if (sync && !sync.ok) return { ok: false, kind: 'origin-sync', originSync: sync, checks: 2, transientDirty: true, error: sync.error };
    return { ok: true, ...currentStatus, checks: 2, transientDirty: true, originSync: sync };
  }

  return {
    ok: false,
    kind: 'dirty',
    ...currentStatus,
    checks: 2,
    error: dirtyMessage(currentStatus),
  };
}
