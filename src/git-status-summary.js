import { projectRepositoryBoundary } from './project-repository-boundary.js';
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function _normalizePath(path) {
  return String(path || '').replace(/\\/g, '/');
}

function _exitCode(result) {
  if (typeof result?.code === 'number') return result.code;
  if (typeof result?.status === 'number') return result.status;
  return null;
}

function _parsePorcelainV1Z(stdout) {
  const records = [];
  const tokens = String(stdout || '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3);
    if (!xy || !path) continue;

    if (xy === '??') {
      records.push({ xy, path: _normalizePath(path) });
      continue;
    }

    const x = xy[0];
    if (x === 'R' || x === 'C') {
      i++; // consume the original path token that follows the renamed/copied path
    }

    records.push({ xy, path: _normalizePath(path) });
  }
  return records;
}

async function _readAheadBehind(runGit, cwd, branch) {
  if (!branch || branch === 'HEAD') return { ahead: null, behind: null, upstreamRef: null, hasUpstream: false };

  const upstreamResult = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
  if (_exitCode(upstreamResult) !== 0) {
    return { ahead: null, behind: null, upstreamRef: null, hasUpstream: false };
  }

  const upstream = String(upstreamResult.stdout || '').trim();
  if (!upstream) return { ahead: null, behind: null, upstreamRef: null, hasUpstream: false };

  const aheadBehindResult = await runGit(['rev-list', '--left-right', '--count', `HEAD...${upstream}`], cwd);
  if (_exitCode(aheadBehindResult) !== 0) return { ahead: null, behind: null, upstreamRef: upstream, hasUpstream: true };
  const parts = String(aheadBehindResult.stdout || '').trim().split(/\s+/);
  return {
    ahead: parseInt(parts[0], 10) || 0,
    behind: parseInt(parts[1], 10) || 0,
    upstreamRef: upstream,
    hasUpstream: true,
  };
}

export async function summarizeGitStatus(runGit, cwd, { includeAheadBehind = true } = {}) {
  const gitDirResult = await runGit(['rev-parse', '--git-dir'], cwd);
  if (_exitCode(gitDirResult) !== 0) {
    return { isRepo: false };
  }

  const [branchResult, statusResult, shallowResult] = await Promise.all([
    runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd),
    runGit(['status', '--porcelain=v1', '-z', '--ignore-submodules=all'], cwd),
    runGit(['rev-parse', '--is-shallow-repository'], cwd),
  ]);

  const isShallow = String(shallowResult.stdout || '').trim() === 'true';
  const branch = _exitCode(branchResult) === 0 ? String(branchResult.stdout || '').trim() : 'HEAD';
  const detachedHead = _exitCode(branchResult) !== 0 && !isShallow;

  const staged = [];
  const modified = [];
  const untracked = [];
  const conflicts = [];
  const entries = [];

  for (const record of _parsePorcelainV1Z(statusResult.stdout)) {
    const { xy, path } = record;
    if (!xy || !path) continue;
    if (xy === '??') {
      const entry = { file: path, status: '?' };
      untracked.push(entry);
      entries.push({ ...entry, kind: 'untracked' });
      continue;
    }
    if (UNMERGED_CODES.has(xy)) {
      const entry = { file: path, status: xy };
      conflicts.push(entry);
      entries.push({ ...entry, kind: 'conflict' });
      continue;
    }

    const x = xy[0];
    const y = xy[1];
    if (x !== ' ' && x !== '?') staged.push({ file: path, status: x });
    if (y !== ' ' && y !== '?') modified.push({ file: path, status: y });
    entries.push({
      file: path,
      status: xy,
      staged: x !== ' ' && x !== '?',
      modified: y !== ' ' && y !== '?',
      kind: x !== ' ' && y !== ' '
        ? 'staged+modified'
        : (x !== ' ' && x !== '?' ? 'staged' : 'modified'),
    });
  }

  const dirty = detachedHead
    || conflicts.length > 0
    || staged.length > 0
    || modified.length > 0
    || untracked.length > 0;
  const result = {
    isRepo: true,
    branch,
    detachedHead,
    shallow: isShallow,
    dirty,
    staged,
    modified,
    untracked,
    conflictStatus: conflicts.length > 0 ? 'conflict' : 'clean',
    conflicts,
    entries,
    changedFiles: entries.map(({ file, status }) => ({ file, status })),
    changedCount: entries.length,
    stagedCount: staged.length,
    modifiedCount: modified.length,
    untrackedCount: untracked.length,
    conflictCount: conflicts.length,
    totalDirtyFiles: new Set(entries.map(entry => entry.file)).size,
  };

  let authority = null;
  try { authority = projectRepositoryBoundary(cwd); } catch { /* injected/non-filesystem Git observers retain their existing fields */ }
  if (authority?.projectRelativePath) {
    const head = await runGit(['rev-parse', '--verify', 'HEAD'], cwd);
    Object.assign(result, { gitRelationship: 'nested_parent_repo', repositoryRoot: authority.repositoryRoot,
      commonDir: authority.commonDir, projectRelativePath: authority.projectRelativePath,
      head: _exitCode(head) === 0 ? String(head.stdout || '').trim() : null });
  }
  if (includeAheadBehind) {
    Object.assign(result, await _readAheadBehind(runGit, cwd, branch));
  }

  return result;
}

export { _parsePorcelainV1Z };
