import { basename, resolve } from 'node:path';

function repoRows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.repos)) return payload.repos;
  if (Array.isArray(payload?.repositories)) return payload.repositories;
  return [];
}

function numeric(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function newest(values) {
  return values.filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;
}

export function summarizeMemtraceRepos(payload, { projectRoot = '', previous = {} } = {}) {
  const repos = repoRows(payload);
  const normalizedRoot = projectRoot ? resolve(projectRoot).toLowerCase() : '';
  const activeRepo = repos.find((repo) => {
    const repoPath = repo?.path || repo?.root || repo?.project_path;
    return repoPath && resolve(String(repoPath)).toLowerCase() === normalizedRoot;
  }) || null;
  const nodeCount = repos.reduce((sum, repo) => sum + numeric(repo?.node_count ?? repo?.nodeCount ?? repo?.nodes), 0);
  const edgeCount = repos.reduce((sum, repo) => sum + numeric(repo?.edge_count ?? repo?.edgeCount ?? repo?.edges), 0);
  const indexing = repos.some(repo => repo?.indexing === true || ['indexing', 'queued', 'parsing'].includes(String(repo?.status || repo?.state || '').toLowerCase()));

  return {
    state: indexing ? 'indexing' : (nodeCount > 0 ? 'indexed' : 'starting'),
    nodeCount,
    edgeCount,
    lastIndexedAt: newest(repos.map(repo => repo?.last_indexed_at ?? repo?.lastIndexedAt ?? repo?.last_indexed)),
    activeProject: activeRepo?.repo_id ?? activeRepo?.id ?? previous.activeProject ?? null,
    repoCount: repos.length,
  };
}

export function createMemtraceStatusFallbackBackoff({ baseDelayMs = 5 * 60_000, maxDelayMs = 30 * 60_000 } = {}) {
  let failures = 0;
  let nextAttemptAt = 0;
  return {
    noteHttpSuccess() {
      failures = 0;
      nextAttemptAt = 0;
    },
    claimFallback(nowMs = Date.now()) {
      if (nowMs < nextAttemptAt) return { allowed: false, retryAfterMs: nextAttemptAt - nowMs, failures };
      failures += 1;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (failures - 1)));
      nextAttemptAt = nowMs + delayMs;
      return { allowed: true, retryAfterMs: delayMs, failures };
    },
    snapshot(nowMs = Date.now()) {
      return { failures, nextAttemptAt, retryAfterMs: Math.max(0, nextAttemptAt - nowMs) };
    },
  };
}

export function isWindowlessMemtraceStatusCommand(command, {
  platform = process.platform,
  electronExecPath = process.execPath,
} = {}) {
  if (platform !== 'win32') return true;
  const normalized = resolve(String(command || '')).toLowerCase();
  if (!normalized || normalized === resolve(String(electronExecPath || '')).toLowerCase()) return false;
  return basename(normalized) === 'memtrace.exe';
}
