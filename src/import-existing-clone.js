import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { samePhysicalPath } from './physical-path-identity.js';

const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_DIRECTORIES = 4_000;
const SKIPPED_DIRECTORY_NAMES = new Set(['node_modules', '.git']);

function commandOutput(result) {
  return String(result?.stdout ?? result ?? '').trim();
}

function comparablePath(value) {
  const normalized = resolve(String(value || ''));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Convert common HTTPS, SSH URL, and SCP-style Git remotes to host/path.
 * Remote identity is intentionally case-insensitive and ignores transport,
 * credentials, a trailing slash, and the conventional .git suffix.
 */
export function normalizeImportGitRemote(value) {
  let remote = String(value || '').trim();
  if (!remote) return null;

  remote = remote.replace(/\\/g, '/');
  const scpStyle = remote.match(/^(?:[^@/:]+@)?([^/:]+):(.+)$/);
  if (scpStyle && !/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    remote = `${scpStyle[1]}/${scpStyle[2]}`;
  } else {
    try {
      const parsed = new URL(remote);
      remote = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname}`;
    } catch {
      remote = remote.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]+@/, '');
    }
  }

  remote = remote
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return remote || null;
}

async function isDirectory(path) {
  try {
    return (await fs.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function collectRepositoryRoots(root, {
  maxDepth,
  maxDirectories,
  seenDirectories,
  repositoryPaths,
}) {
  if (!root) return;
  const rootPath = resolve(root);
  if (!await isDirectory(rootPath)) return;

  const queue = [{ path: rootPath, depth: 0 }];
  let visitedForRoot = 0;
  while (queue.length && visitedForRoot < maxDirectories) {
    const current = queue.shift();
    const key = comparablePath(current.path);
    if (seenDirectories.has(key)) continue;
    seenDirectories.add(key);
    visitedForRoot += 1;

    let entries;
    try {
      entries = await fs.readdir(current.path, { withFileTypes: true });
    } catch {
      continue;
    }

    if (entries.some(entry => entry.name === '.git')) {
      repositoryPaths.set(key, current.path);
    }
    if (current.depth >= maxDepth) continue;

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.') || SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue;
      queue.push({ path: resolve(current.path, entry.name), depth: current.depth + 1 });
    }
  }
}

async function optionalGit(runGit, path, args) {
  try {
    return commandOutput(await runGit(path, args));
  } catch {
    return null;
  }
}

export async function inspectImportGitDirectory(path, { runGit }) {
  const projectPath = resolve(path);
  const inside = await optionalGit(runGit, projectPath, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { path: projectPath, kind: 'not_git_repo' };

  const gitRoot = await optionalGit(runGit, projectPath, ['rev-parse', '--show-toplevel']);
  if (!gitRoot || !samePhysicalPath(gitRoot, projectPath)) {
    return { path: projectPath, kind: 'not_git_repo' };
  }

  const remote = await optionalGit(runGit, projectPath, ['remote', 'get-url', 'origin']);
  const normalizedRemote = normalizeImportGitRemote(remote);
  if (!remote || !normalizedRemote) {
    return { path: projectPath, kind: 'git_repo', remote: null, normalizedRemote: null };
  }

  const [branchName, shortHead, headSubject, status, upstream] = await Promise.all([
    optionalGit(runGit, projectPath, ['branch', '--show-current']),
    optionalGit(runGit, projectPath, ['rev-parse', '--short', 'HEAD']),
    optionalGit(runGit, projectPath, ['log', '-1', '--pretty=%s']),
    optionalGit(runGit, projectPath, ['status', '--porcelain', '--untracked-files=normal']),
    optionalGit(runGit, projectPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
  ]);
  let ahead = null;
  let behind = null;
  if (upstream) {
    const counts = await optionalGit(runGit, projectPath, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    const match = counts?.match(/^(\d+)\s+(\d+)$/);
    if (match) {
      ahead = Number(match[1]);
      behind = Number(match[2]);
    }
  }

  return {
    path: projectPath,
    kind: 'git_repo',
    remote,
    normalizedRemote,
    branch: branchName || (shortHead ? `detached at ${shortHead}` : 'unknown'),
    headSubject: headSubject || '(no commits)',
    upstream: upstream || null,
    ahead,
    behind,
    dirty: Boolean(status),
    requiresExplicitConfirmation: Boolean(status) || (Number.isInteger(ahead) && ahead > 0),
  };
}

export async function discoverImportGitDirectories({
  projectsRoot,
  homeDirectory,
  registeredPaths = [],
  runGit,
  maxDepth = DEFAULT_MAX_DEPTH,
  maxDirectories = DEFAULT_MAX_DIRECTORIES,
}) {
  if (typeof runGit !== 'function') throw new TypeError('runGit is required');
  const repositoryPaths = new Map();
  const seenDirectories = new Set();
  for (const root of [projectsRoot, homeDirectory]) {
    await collectRepositoryRoots(root, {
      maxDepth,
      maxDirectories,
      seenDirectories,
      repositoryPaths,
    });
  }
  for (const path of registeredPaths) {
    if (!path) continue;
    repositoryPaths.set(comparablePath(path), resolve(path));
  }

  const repositories = [];
  for (const path of repositoryPaths.values()) {
    const inspected = await inspectImportGitDirectory(path, { runGit });
    if (inspected.kind === 'git_repo') repositories.push(inspected);
  }
  return repositories;
}

export function matchingImportGitDirectories(repositories, remote) {
  const expected = normalizeImportGitRemote(remote);
  if (!expected) return [];
  return repositories.filter(candidate => candidate.normalizedRemote === expected);
}

export const IMPORT_EXISTING_CLONE_SCAN_DEFAULTS = Object.freeze({
  maxDepth: DEFAULT_MAX_DEPTH,
  maxDirectories: DEFAULT_MAX_DIRECTORIES,
});
