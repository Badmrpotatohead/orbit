import { resolve, relative, isAbsolute } from 'node:path';

export function normalizePathForContainment(value) {
  if (!value) return '';
  let out = resolve(String(value)).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') out = out.toLowerCase();
  return out;
}

export function isSameOrInsidePath(candidate, root) {
  const cand = normalizePathForContainment(candidate);
  const base = normalizePathForContainment(root);
  if (!cand || !base) return false;
  if (cand === base) return true;
  const rel = relative(base, cand);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

function _isCoordinatorSubtask(row) {
  return !!row?.coordinator_id && !/^COORDINATOR EXECUTION:/i.test(String(row.content || '').trim());
}

function _mentionsPath(text, pathValue) {
  const haystack = String(text || '').replace(/\//g, '\\').toLowerCase();
  const needle = String(pathValue || '').replace(/\//g, '\\').replace(/[\\]+$/, '').toLowerCase();
  return !!needle && haystack.includes(needle);
}

export function validateCoordinatorChildContainment({ row, projectRoot, assignedWorktree, spawnCwd, commandText = '' } = {}) {
  if (!_isCoordinatorSubtask(row)) return { ok: true };
  const root = normalizePathForContainment(projectRoot);
  const worktree = normalizePathForContainment(assignedWorktree || row?.expected_worktree || row?.cwd_override);
  const cwd = normalizePathForContainment(spawnCwd);
  if (!worktree) {
    return { ok: false, code: 'COORDINATOR_WORKTREE_REQUIRED', reason: `Coordinator child q${row?.id || '?'} has no assigned worktree` };
  }
  if (!cwd) {
    return { ok: false, code: 'COORDINATOR_CWD_REQUIRED', reason: `Coordinator child q${row?.id || '?'} has no spawn cwd` };
  }
  if (root && cwd === root) {
    return { ok: false, code: 'COORDINATOR_MAIN_ROOT_CWD', reason: `Coordinator child q${row?.id || '?'} attempted to launch from the main project root` };
  }
  if (!isSameOrInsidePath(cwd, worktree)) {
    return { ok: false, code: 'COORDINATOR_CWD_ESCAPE', reason: `Coordinator child q${row?.id || '?'} cwd is outside its assigned worktree` };
  }
  if (root && worktree === root) {
    return { ok: false, code: 'COORDINATOR_WORKTREE_IS_MAIN_ROOT', reason: `Coordinator child q${row?.id || '?'} assigned worktree resolves to the main project root` };
  }
  if (root && _mentionsPath(commandText, root) && !_mentionsPath(commandText, worktree)) {
    return { ok: false, code: 'COORDINATOR_ABSOLUTE_PATH_ESCAPE', reason: `Coordinator child q${row?.id || '?'} command/prompt references the main project root outside the assigned worktree` };
  }
  return { ok: true, worktree, cwd };
}

export function detectCoordinatorMainBranchEscape({ row, branch } = {}) {
  if (!_isCoordinatorSubtask(row)) return { ok: true };
  const b = String(branch || '').trim().toLowerCase();
  if (b === 'main' || b === 'master') {
    return { ok: false, code: 'COORDINATOR_MAIN_BRANCH_COMMIT', reason: `Coordinator child q${row?.id || '?'} produced work on ${branch}` };
  }
  return { ok: true };
}
