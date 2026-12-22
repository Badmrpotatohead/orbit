import { resolve } from 'node:path';
import { MEMTRACE_EXCLUDE_PATTERNS, MemtraceProxy } from './memtrace-proxy.js';
import { REPO_ID_MAP } from './config.js';
import { log } from './logger.js';

const DEFAULT_WAIT_MS = 5000;
const RETRY_DELAY_MS = 250;

let _proxy = null;
let _proxyInitPromise = null;

function _sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function _isReady(proxy) {
  return !!proxy?.getHealth?.().ready;
}

async function _getReadyProxy(waitMs = DEFAULT_WAIT_MS) {
  if (_isReady(_proxy)) return _proxy;
  if (_proxyInitPromise) return _proxyInitPromise;

  _proxyInitPromise = (async () => {
    const deadline = Date.now() + waitMs;
    let lastProxy = null;

    while (Date.now() <= deadline) {
      const proxy = new MemtraceProxy({ log: (msg) => log(msg) });
      await proxy.ready();
      lastProxy = proxy;

      if (_isReady(proxy)) {
        _proxy = proxy;
        return proxy;
      }

      try { proxy.shutdown(); } catch { /* ignore */ }
      await _sleep(RETRY_DELAY_MS);
    }

    return lastProxy;
  })().finally(() => {
    _proxyInitPromise = null;
  });

  return _proxyInitPromise;
}

function _failureLabel(projectSlug, repoId, projectPath) {
  return projectSlug || repoId || projectPath || 'unknown project';
}

function _logFailure(projectSlug, repoId, projectPath, resultOrError) {
  const detail = resultOrError?.error?.message
    || resultOrError?.error
    || resultOrError?.message
    || (typeof resultOrError?.content?.[0]?.text === 'string' ? resultOrError.content[0].text : null)
    || 'unknown error';
  log(`[memtrace] warning: watch_directory failed for ${_failureLabel(projectSlug, repoId, projectPath)}: ${detail}`);
}

function _repoIdForProject(projectSlug, explicitRepoId = null) {
  if (explicitRepoId) return explicitRepoId;
  if (!projectSlug) return null;
  return REPO_ID_MAP[projectSlug] || null;
}

export async function watchMemtraceProject(projectPath, {
  projectSlug = null,
  repoId = null,
  waitMs = DEFAULT_WAIT_MS,
  excludePatterns = MEMTRACE_EXCLUDE_PATTERNS,
} = {}) {
  if (!projectPath) {
    log(`[memtrace] warning: watch_directory skipped for ${projectSlug || 'unknown project'}: missing path`);
    return false;
  }

  const resolvedPath = resolve(projectPath);
  const effectiveRepoId = _repoIdForProject(projectSlug, repoId);
  if (!effectiveRepoId) {
    log(`[memtrace] warning: watch_directory skipped for ${projectSlug || resolvedPath}: no REPO_ID_MAP entry`);
    return false;
  }

  try {
    const proxy = await _getReadyProxy(waitMs);
    if (!_isReady(proxy)) {
      _logFailure(projectSlug, effectiveRepoId, resolvedPath, new Error('Memtrace daemon not reachable'));
      return false;
    }

    const result = await proxy.watchDirectory({ path: resolvedPath, repo_id: effectiveRepoId, excludePatterns });
    if (result?.error || result?.isError) {
      _logFailure(projectSlug, effectiveRepoId, resolvedPath, result);
      return false;
    }
    return true;
  } catch (err) {
    _logFailure(projectSlug, effectiveRepoId, resolvedPath, err);
    return false;
  }
}

export async function watchRegisteredProjects(projects, options = {}) {
  const entries = Array.isArray(projects) ? projects : Object.entries(projects || {});
  await Promise.allSettled(
    entries.map(([slug, project]) => watchMemtraceProject(project?.path, {
      projectSlug: slug,
      repoId: _repoIdForProject(slug),
      waitMs: options.waitMs,
      excludePatterns: options.excludePatterns || MEMTRACE_EXCLUDE_PATTERNS,
    })),
  );
}
