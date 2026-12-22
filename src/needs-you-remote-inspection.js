import { spawnSync } from './instrumented-child-process.js';

const GIT_TIMEOUT_MS = 15_000;

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' } });
}

// Cold-path only: the Needs You request consumes this result from a cache.
export function inspectProjectRemoteBackup({ projectSlug, project } = {}) {
  const cwd = String(project?.path || '').trim();
  if (!cwd) throw new Error(`Project '${projectSlug || 'unknown'}' has no path.`);
  if (runGit(cwd, ['rev-parse', '--verify', 'HEAD']).status !== 0) return { hasCommit: false, hasRemote: false, reachable: false, state: 'no-commit' };
  const remoteResult = runGit(cwd, ['remote']);
  if (remoteResult.status !== 0) throw new Error(String(remoteResult.stderr || 'Could not inspect Git remotes.').trim());
  const remotes = String(remoteResult.stdout || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (!remotes.length) return { hasCommit: true, hasRemote: false, reachable: false, state: 'no-remote', remotes: [] };
  // Keep an unreachable HTTP remote from holding a cache worker for the full
  // transport retry window. This remains a cold-path check, but bounded cold
  // work avoids a fleet-wide refresh pile-up after a network outage.
  const reachableRemotes = remotes.filter(remote => runGit(cwd, ['-c', 'http.connectTimeout=3', '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=3', 'ls-remote', '--quiet', remote]).status === 0);
  return { hasCommit: true, hasRemote: true, reachable: reachableRemotes.length > 0, state: reachableRemotes.length > 0 ? 'healthy-remote' : 'unreachable-remote', remotes, reachableRemotes };
}
