import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

import { runGitInWorker } from './git-executor.js';
import { physicalPathKey } from './physical-path-identity.js';

const GIT_TIMEOUT_MS = 15_000;

function isAncestorPath(parentPath, childPath) {
  const relation = relative(parentPath, childPath);
  return relation !== ''
    && relation !== '..'
    && !relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(relation);
}

function gitMetadataPresence(projectPath) {
  try {
    lstatSync(resolve(projectPath, '.git'));
    return 'present';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

function safeErrorCode(error) {
  return typeof error?.code === 'string' ? error.code : null;
}

async function runReadOnlyGit(projectPath, args, {
  runGit = runGitInWorker,
  env,
  label = 'project-registration-git-inspection',
} = {}) {
  try {
    const result = await runGit(projectPath, args, {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      label,
      ...(env ? { env } : {}),
    });
    return {
      status: Number.isInteger(result?.status) ? result.status : -1,
      stdout: String(result?.stdout || ''),
      errorCode: safeErrorCode(result?.error),
    };
  } catch (error) {
    return { status: -1, stdout: '', errorCode: safeErrorCode(error) || 'EXECUTOR_REJECTED' };
  }
}

function gitUnavailable(...results) {
  return results.some((result) => result?.errorCode === 'ENOENT');
}

/**
 * Discover the repository boundary without mutating Git state. A failed
 * rev-parse is classified from the root .git entry only after Git availability
 * has been established; repository presence is never inferred from .git alone.
 */
export async function discoverProjectGit(projectPath, options = {}) {
  const root = resolve(projectPath);
  const [inside, topLevel] = await Promise.all([
    runReadOnlyGit(root, ['rev-parse', '--is-inside-work-tree'], options),
    runReadOnlyGit(root, ['rev-parse', '--show-toplevel'], options),
  ]);

  if (gitUnavailable(inside, topLevel)) {
    return { classification: 'git_unavailable' };
  }

  const commandErrored = [inside, topLevel].some(
    (result) => result.status < 0 || result.errorCode,
  );
  if (commandErrored) {
    return { classification: 'discovery_failed' };
  }

  if (inside.status === 0 && inside.stdout.trim() === 'true' && topLevel.status === 0) {
    const registeredRoot = physicalPathKey(root);
    const repositoryRoot = physicalPathKey(topLevel.stdout.trim());
    if (!registeredRoot || !repositoryRoot) return { classification: 'discovery_failed' };
    if (repositoryRoot === registeredRoot) {
      return { classification: 'repo_at_root' };
    }
    if (isAncestorPath(repositoryRoot, registeredRoot)) {
      return { classification: 'parent_repo' };
    }
    return { classification: 'discovery_failed' };
  }

  const metadata = gitMetadataPresence(root);
  if (metadata === 'present' || metadata === 'unreadable') {
    return { classification: 'malformed' };
  }
  if (inside.status !== 0 && topLevel.status !== 0) {
    return { classification: 'no_repo' };
  }
  return { classification: 'discovery_failed' };
}

function withoutQueryOrFragment(value) {
  const queryAt = value.indexOf('?');
  const fragmentAt = value.indexOf('#');
  const cutAt = [queryAt, fragmentAt]
    .filter((index) => index >= 0)
    .reduce((lowest, index) => Math.min(lowest, index), value.length);
  return value.slice(0, cutAt);
}

function safelyDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Remove credentials from stored remote URLs. This covers standard URL
 * userinfo (including percent-encoded separators), scp-like SSH user prefixes,
 * query strings, and fragments.
 */
export function redactGitRemoteUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const stripped = withoutQueryOrFragment(value.trim());
  const schemeMatch = stripped.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/\\]*)([\s\S]*)$/i);
  if (schemeMatch) {
    const decodedAuthority = safelyDecode(schemeMatch[2]);
    const at = decodedAuthority.lastIndexOf('@');
    const safeAuthority = at >= 0 ? decodedAuthority.slice(at + 1) : decodedAuthority;
    return `${schemeMatch[1]}${safeAuthority}${schemeMatch[3]}`;
  }

  const decoded = safelyDecode(stripped);
  const scpMatch = decoded.match(/^[^/@:\s]+@([^:\s]+):([\s\S]+)$/);
  if (scpMatch) return `${scpMatch[1]}:${scpMatch[2]}`;
  return stripped;
}

function outputLines(result) {
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function remoteRows(name, fetchUrls, configuredPushUrls) {
  const pushUrls = configuredPushUrls.length ? configuredPushUrls : fetchUrls;
  const rowCount = Math.max(fetchUrls.length, pushUrls.length, 1);
  return Array.from({ length: rowCount }, (_, index) => ({
    name,
    fetchUrl: fetchUrls[index] ?? (fetchUrls.length === 1 ? fetchUrls[0] : null),
    pushUrl: pushUrls[index] ?? (pushUrls.length === 1 ? pushUrls[0] : null),
  }));
}

/**
 * Read adoption metadata from a repository already confirmed at the registered
 * root. Raw command output is reduced to sanitized fields before this helper
 * returns and is never included in errors.
 */
export async function readProjectGitAdoption(projectPath, options = {}) {
  const root = resolve(projectPath);
  const [remotesResult, remoteConfigResult, head, symbolic] = await Promise.all([
    runReadOnlyGit(root, ['remote'], options),
    runReadOnlyGit(root, ['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'], options),
    runReadOnlyGit(root, ['rev-parse', '--verify', 'HEAD'], options),
    runReadOnlyGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options),
  ]);
  if (
    remotesResult.status !== 0
    || remotesResult.errorCode
    || remoteConfigResult.status < 0
    || remoteConfigResult.errorCode
  ) {
    return { ok: false, failureReason: 'Git repository details could not be read.' };
  }

  const remoteNames = outputLines(remotesResult);
  const urlsByRemote = new Map(remoteNames.map((name) => [name, { fetch: [], push: [] }]));
  for (const line of outputLines(remoteConfigResult)) {
    const match = line.match(/^remote\.(.+)\.(url|pushurl)\s+([\s\S]+)$/);
    if (!match || !urlsByRemote.has(match[1])) continue;
    const safeUrl = redactGitRemoteUrl(match[3]);
    if (!safeUrl) continue;
    urlsByRemote.get(match[1])[match[2] === 'pushurl' ? 'push' : 'fetch'].push(safeUrl);
  }

  const remotes = remoteNames.flatMap((name) => {
    const urls = urlsByRemote.get(name);
    return remoteRows(name, urls.fetch, urls.push);
  });
  const branch = head.status === 0 && !head.errorCode && symbolic.status === 0 && !symbolic.errorCode
    ? symbolic.stdout.trim() || null
    : null;

  return {
    ok: true,
    branch,
    remotes,
    primaryRemote: remoteNames.includes('origin') ? 'origin' : null,
  };
}

function primaryRemote(remoteNames) {
  return remoteNames.includes('origin') ? 'origin' : remoteNames[0] || 'origin';
}

function configuredRemoteNames(configText) {
  return [...String(configText || '').matchAll(/^\s*\[remote\s+"([^"]+)"\]/gmi)]
    .map((match) => match[1].trim())
    .filter(Boolean);
}

function gitDirectoryForProject(projectPath) {
  try { return projectRepositoryBoundary(projectPath); }
  catch { return null; }
}

function branchFromHeadText(headText) {
  return String(headText || '').match(/^ref:\s*refs\/heads\/(.+)\s*$/m)?.[1]?.trim() || null;
}

function branchFromRemoteHead(gitDir, remote) {
  try {
    const ref = readFileSync(resolve(gitDir, 'refs', 'remotes', remote, 'HEAD'), 'utf8');
    const match = ref.match(/^ref:\s*refs\/remotes\/[^/]+\/(.+)\s*$/m);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Resolve the publish target from local Git metadata without invoking Git. This
 * is intentionally synchronous for config migrations, which run while holding
 * the config write lifecycle and cannot await the Git worker pool.
 */
export function readProjectGitPublishMetadataSync(projectPath) {
  const authority = gitDirectoryForProject(projectPath);
  const gitDir = authority?.commonDir;
  if (!gitDir || !existsSync(gitDir)) return { ok: false, remote: null, branch: null };
  try {
    const remote = primaryRemote(configuredRemoteNames(readFileSync(resolve(gitDir, 'config'), 'utf8')));
    const branch = branchFromHeadText(readFileSync(resolve(authority.gitDir, 'HEAD'), 'utf8'))
      || branchFromRemoteHead(gitDir, remote);
    return { ok: true, remote, branch };
  } catch {
    return { ok: false, remote: null, branch: null };
  }
}

/**
 * Resolve the configured publish target for a registered repository. Current
 * checkout branch wins; detached worktrees fall back to the remote's recorded
 * default branch when present. The remote is deliberately defaulted to origin
 * for a repository that has not yet configured one.
 */
export async function resolveProjectGitPublishMetadata(projectPath, { existing = {} } = {}) {
  const configuredRemote = typeof existing.remote === 'string' && existing.remote.trim()
    ? existing.remote.trim()
    : null;
  const configuredBranch = typeof existing.branch === 'string' && existing.branch.trim()
    ? existing.branch.trim().replace(/^refs\/heads\//, '')
    : null;
  const discovery = await discoverProjectGit(projectPath);
  if (!['repo_at_root', 'parent_repo'].includes(discovery.classification)) {
    return { ok: false, remote: configuredRemote, branch: configuredBranch, classification: discovery.classification };
  }
  const adoption = await readProjectGitAdoption(projectPath);
  if (!adoption.ok) return { ok: false, remote: configuredRemote, branch: configuredBranch, classification: 'metadata_unavailable' };
  const remote = configuredRemote || adoption.primaryRemote || primaryRemote([...new Set(adoption.remotes.map((entry) => entry.name))]);
  let branch = configuredBranch || adoption.branch;
  if (!branch) {
    const remoteHead = await runReadOnlyGit(projectPath, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], {
      label: 'project-publish-metadata',
    });
    if (remoteHead.status === 0 && !remoteHead.errorCode) {
      const prefix = `${remote}/`;
      const value = remoteHead.stdout.trim();
      branch = value.startsWith(prefix) ? value.slice(prefix.length) : value || null;
    }
  }
  return { ok: true, remote, branch: branch || null, classification: discovery.classification };
}
