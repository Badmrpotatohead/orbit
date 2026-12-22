import { spawnSync } from './instrumented-child-process.js';
import { redactGitCredentials } from './redact.js';
import { pushFromPublicationCheckout } from './publication-checkout.js';
import { recoverNonFastForwardPush } from './auto-push-divergence-recovery.js';

export const PUBLISH_STATES = Object.freeze({
  SHIPPED: 'SHIPPED',
  COMMITTED_NOT_PUSHED: 'COMMITTED_NOT_PUSHED',
  COMMITTED_NO_UPSTREAM: 'COMMITTED_NO_UPSTREAM',
  REMOTE_STATUS_UNKNOWN: 'REMOTE_STATUS_UNKNOWN',
  WORK_NOT_COMMITTED: 'WORK_NOT_COMMITTED',
  LOCAL_ONLY_COMPLETE: 'LOCAL_ONLY_COMPLETE',
});

export const GIT_PUBLISH_MODES = Object.freeze({
  PUSH_UPSTREAM: 'push-upstream',
  COMMIT_ONLY: 'commit-only',
  DISABLED: 'disabled',
});

const VALID_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const DEFAULT_CACHE_TTL_MS = 30_000;
export const DEFAULT_GIT_REMOTE_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = DEFAULT_GIT_REMOTE_TIMEOUT_MS;
const STDERR_LIMIT = 1_000;
const healthCache = new Map();
const healthFlights = new Map();

function exitCode(result) {
  if (typeof result?.status === 'number') return result.status;
  if (typeof result?.code === 'number') return result.code;
  return result?.error ? -1 : null;
}

function output(result) {
  return `${result?.stderr || ''}\n${result?.stdout || ''}`.trim();
}

function normalizeResult(result) {
  return {
    ...result,
    status: exitCode(result),
    stdout: String(result?.stdout || ''),
    stderr: String(result?.stderr || result?.error?.message || ''),
    signal: result?.signal || null,
    timedOut: result?.error?.code === 'ETIMEDOUT' || /timed?\s*out/i.test(output(result)),
  };
}

export function normalizeGitPublishPolicy(project = {}) {
  const raw = project?.gitPublish && typeof project.gitPublish === 'object'
    ? project.gitPublish
    : {};
  const mode = Object.values(GIT_PUBLISH_MODES).includes(raw.mode)
    ? raw.mode
    : GIT_PUBLISH_MODES.COMMIT_ONLY;
  return {
    mode,
    remote: String(raw.remote || '').trim() || null,
    branch: String(raw.branch || '').trim() || null,
    warningAhead: 1,
    criticalAhead: Math.max(1, Number(raw.criticalAhead) || 5),
    refreshIntervalMs: Math.max(1_000, Number(raw.refreshIntervalMs) || DEFAULT_CACHE_TTL_MS),
    fetchTimeoutMs: Math.max(250, Number(raw.fetchTimeoutMs) || DEFAULT_TIMEOUT_MS),
  };
}

function configuredPublishUpstream(policy) {
  const branch = String(policy?.branch || '').trim();
  if (!branch) {
    return { ok: false, detached: false, localBranch: null, reason: 'canonical-branch-unconfigured' };
  }
  const remote = String(policy?.remote || '').trim() || 'origin';
  return {
    ok: true,
    localBranch: branch,
    localRef: `refs/heads/${branch}`,
    upstreamRemote: remote,
    upstreamBranch: branch,
    upstreamRef: `${remote}/${branch}`,
    upstreamFullRef: `refs/remotes/${remote}/${branch}`,
    detached: false,
    source: 'gitPublish.branch',
  };
}

/**
 * #5443 STEP 3 — the single source of truth for "is an upstream push REQUIRED for
 * completion?". Push reachability is a completion requirement ONLY for projects
 * whose git-publish policy mode is 'push-upstream'. Commit-only (the default) and
 * disabled projects treat an integrated local commit as terminal success, so an
 * unproven/absent upstream must never hold their verdict below Shipped. Accepts a
 * normalized policy object, a raw project, or a bare mode string.
 */
export function upstreamPushRequired(policyOrProjectOrMode) {
  const value = policyOrProjectOrMode;
  let mode;
  if (typeof value === 'string') {
    mode = value;
  } else if (value && typeof value === 'object') {
    mode = typeof value.mode === 'string' ? value.mode : normalizeGitPublishPolicy(value).mode;
  } else {
    mode = GIT_PUBLISH_MODES.COMMIT_ONLY;
  }
  return mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM;
}

export function redactGitDiagnostic(value, { secrets = [], maxLength = STDERR_LIMIT } = {}) {
  let text = redactGitCredentials(String(value || '')).replace(/\r\n?/g, '\n');
  text = text.replace(/\b(https?|ssh):\/\/[^\s/@]+(?::[^\s/@]*)?@/gi, '$1://[redacted]@');
  text = text.replace(/\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|x-access-token:[^\s@]+|Bearer\s+[^\s]+)/gi, '[redacted]');
  for (const secret of secrets) {
    const token = String(secret || '');
    if (token.length >= 4) text = text.split(token).join('[redacted]');
  }
  text = text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length <= maxLength) return text;
  const importantLines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => /(?:failing required checks?|push blocked|\bfailed\b)/i.test(line));
  const important = [...new Set(importantLines)].join('\n');
  if (!important) return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
  const suffix = `\n...\n${important}`;
  if (suffix.length >= maxLength) return `${important.slice(0, Math.max(0, maxLength - 3))}...`;
  return `${text.slice(0, Math.max(0, maxLength - suffix.length))}${suffix}`;
}

export function extractPrePushHookFailures(result) {
  const text = output(result);
  if (!/(?:\[pre-push\]|pre-push hook)/i.test(text)
    || !/(?:push blocked|failing required checks?|hook (?:refused|declined)|failed)/i.test(text)) return [];
  const checks = [];
  for (const match of text.matchAll(/failing required checks?:\s*([^\r\n]+)/gi)) {
    checks.push(...match[1].split(/\s*,\s*|\s*;\s*/));
  }
  const lines = text.split(/\r?\n/);
  let readingCheckList = false;
  for (const line of lines) {
    if (/failing required checks?:\s*$/i.test(line)) {
      readingCheckList = true;
      continue;
    }
    if (readingCheckList) {
      const bullet = line.match(/^\s*[-*]\s+(.+?)\s*$/);
      if (bullet) checks.push(bullet[1]);
      else if (line.trim()) readingCheckList = false;
    }
    const match = line.match(/^\s*\[pre-push\]\s+(.+?)\.{3}\s*FAILED\s*$/i);
    if (match) checks.push(match[1]);
  }
  return [...new Set(checks.map(check => check.trim()).filter(Boolean))];
}

export function classifyPushFailure(result) {
  const text = output(result).toLowerCase();
  if (result?.timedOut || /timed?\s*out/.test(text)) return 'timeout';
  if (extractPrePushHookFailures(result).length > 0) return 'hook-refused';
  if (/authentication failed|permission denied|could not read username|terminal prompts disabled|invalid credentials|access denied/.test(text)) return 'auth-failed';
  if (/non-fast-forward|fetch first|rejected.*behind|failed to push some refs/.test(text)) return 'non-fast-forward';
  if (/protected branch|pre-receive hook declined|branch is protected/.test(text)) return 'branch-protected';
  if (/could not resolve host|network is unreachable|connection (?:refused|reset)|unable to access|remote end hung up|temporary failure/.test(text)) return 'remote-unavailable';
  if (/no upstream|has no upstream branch|does not appear to be a git repository/.test(text)) return 'no-upstream';
  if (/detached head|not currently on a branch/.test(text)) return 'detached-head';
  return 'unknown';
}

export function describeRemoteHealthFailure(health, fallback = 'remote status unavailable') {
  const status = health?.fetchStatus || health?.upstream?.fetchStatus || null;
  const category = String(status?.category || '').trim();
  const detail = redactGitDiagnostic(status?.stderrSummary || '');
  const parts = [];
  if (category && category !== 'unknown') parts.push(category);
  if (status?.timedOut === true) {
    const timeoutMs = Number(status?.timeoutMs);
    parts.push(Number.isFinite(timeoutMs) && timeoutMs > 0
      ? `git fetch exceeded ${timeoutMs}ms`
      : 'git fetch timed out');
  } else if (Number.isInteger(status?.exitCode) && status.exitCode !== 0) {
    parts.push(`git fetch exited ${status.exitCode}`);
  }
  if (detail) parts.push(detail);
  return parts.length > 0 ? [...new Set(parts)].join(': ') : fallback;
}

export function assertAutomaticGitArgsSafe(args) {
  const parts = Array.isArray(args) ? args.map(value => String(value)) : [];
  const command = parts[0]?.toLowerCase();
  const forbiddenCommands = new Set(['reset', 'rebase', 'merge', 'pull', 'stash', 'cherry-pick']);
  if (forbiddenCommands.has(command)) {
    throw new Error(`Automatic Git operation rejected: git ${command}`);
  }
  if (command === 'push' && parts.some(arg => /^--force(?:-with-lease)?(?:=|$)/i.test(arg) || arg === '-f')) {
    throw new Error('Automatic Git operation rejected: force push');
  }
  return true;
}

export function defaultPublishRunGit(cwd, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  assertAutomaticGitArgsSafe(args);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/i.test(key)) delete env[key];
  }
  return normalizeResult(spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env,
    maxBuffer: 256 * 1024,
  }));
}

async function run(runGit, cwd, args, timeoutMs) {
  assertAutomaticGitArgsSafe(args);
  try {
    return normalizeResult(await runGit(args, cwd, { timeoutMs, timeout: timeoutMs }));
  } catch (error) {
    return normalizeResult({ status: -1, stderr: error?.message || String(error), error });
  }
}

function parseUpstream({ localBranch, abbreviated, fullRef, remote, mergeRef }) {
  const upstreamBranch = String(mergeRef || '').replace(/^refs\/heads\//, '')
    || (remote && abbreviated.startsWith(`${remote}/`) ? abbreviated.slice(remote.length + 1) : '');
  return {
    localBranch,
    localRef: `refs/heads/${localBranch}`,
    upstreamRemote: remote || null,
    upstreamBranch: upstreamBranch || null,
    upstreamRef: abbreviated || null,
    upstreamFullRef: fullRef || null,
    detached: false,
  };
}

export async function resolveTrackedUpstream({ cwd, runGit = (args, dir, options) => defaultPublishRunGit(dir, args, options), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const branchResult = await run(runGit, cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], timeoutMs);
  if (branchResult.status !== 0 || !branchResult.stdout.trim()) {
    return { ok: false, detached: true, localBranch: null, reason: 'detached-head' };
  }
  const localBranch = branchResult.stdout.trim();
  const [abbreviatedResult, fullRefResult, remoteResult, mergeResult] = await Promise.all([
    run(runGit, cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], timeoutMs),
    run(runGit, cwd, ['rev-parse', '--symbolic-full-name', '@{upstream}'], timeoutMs),
    run(runGit, cwd, ['config', '--get', `branch.${localBranch}.remote`], timeoutMs),
    run(runGit, cwd, ['config', '--get', `branch.${localBranch}.merge`], timeoutMs),
  ]);
  const abbreviated = abbreviatedResult.stdout.trim();
  const remote = remoteResult.stdout.trim();
  if (abbreviatedResult.status !== 0 || !abbreviated || !remote || remote === '.') {
    return { ok: false, detached: false, localBranch, reason: 'no-upstream' };
  }
  return {
    ok: true,
    ...parseUpstream({
      localBranch,
      abbreviated,
      fullRef: fullRefResult.stdout.trim(),
      remote,
      mergeRef: mergeResult.stdout.trim(),
    }),
  };
}

// When HEAD is detached (the Orbit runtime's normal state) there is no branch
// config to resolve an upstream from — but an explicit commit refspec still
// needs a target remote+branch. Derive them: the remote is the preferred one,
// else the single configured remote (usually 'origin'); the branch is that
// remote's default HEAD (refs/remotes/<remote>/HEAD -> master/main). Returns
// { remote, branch } with nulls when nothing can be determined.
export async function resolveRemoteDefaultBranch({ cwd, runGit = (args, dir, options) => defaultPublishRunGit(dir, args, options), timeoutMs = DEFAULT_TIMEOUT_MS, preferredRemote = null } = {}) {
  let remote = String(preferredRemote || '').trim() || null;
  if (!remote) {
    const remotesResult = await run(runGit, cwd, ['remote'], timeoutMs);
    const remotes = String(remotesResult.stdout || '').split(/\r?\n/).map(r => r.trim()).filter(Boolean);
    remote = remotes.includes('origin') ? 'origin' : (remotes[0] || null);
  }
  if (!remote) return { remote: null, branch: null };
  // refs/remotes/<remote>/HEAD -> <remote>/<defaultBranch>
  const headRef = await run(runGit, cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], timeoutMs);
  let branch = null;
  const headOut = String(headRef.stdout || '').trim();
  if (headRef.status === 0 && headOut.startsWith(`${remote}/`)) {
    branch = headOut.slice(remote.length + 1) || null;
  }
  if (!branch) {
    // Fallback: probe the conventional defaults against the remote's known refs.
    for (const candidate of ['master', 'main']) {
      const exists = await run(runGit, cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`], timeoutMs);
      if (exists.status === 0) { branch = candidate; break; }
    }
  }
  return { remote, branch: branch || null };
}

function resolveTrackedUpstreamSync(cwd, timeoutMs) {
  const branchResult = defaultPublishRunGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs });
  if (branchResult.status !== 0 || !branchResult.stdout.trim()) return { ok: false, detached: true, localBranch: null, reason: 'detached-head' };
  const localBranch = branchResult.stdout.trim();
  const abbreviatedResult = defaultPublishRunGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { timeoutMs });
  const fullRefResult = defaultPublishRunGit(cwd, ['rev-parse', '--symbolic-full-name', '@{upstream}'], { timeoutMs });
  const remoteResult = defaultPublishRunGit(cwd, ['config', '--get', `branch.${localBranch}.remote`], { timeoutMs });
  const mergeResult = defaultPublishRunGit(cwd, ['config', '--get', `branch.${localBranch}.merge`], { timeoutMs });
  const abbreviated = abbreviatedResult.stdout.trim();
  const remote = remoteResult.stdout.trim();
  if (abbreviatedResult.status !== 0 || !abbreviated || !remote || remote === '.') return { ok: false, detached: false, localBranch, reason: 'no-upstream' };
  return { ok: true, ...parseUpstream({ localBranch, abbreviated, fullRef: fullRefResult.stdout.trim(), remote, mergeRef: mergeResult.stdout.trim() }) };
}

function cacheKey(cwd, upstream) {
  return `${String(cwd || '').toLowerCase()}\0${upstream.upstreamRemote}\0${upstream.upstreamBranch}`;
}

async function refreshHealth({ cwd, upstream, runGit, timeoutMs }) {
  const checkedAt = new Date().toISOString();
  const refspec = `refs/heads/${upstream.upstreamBranch}:refs/remotes/${upstream.upstreamRemote}/${upstream.upstreamBranch}`;
  const fetchResult = await run(runGit, cwd, ['fetch', '--quiet', '--no-tags', upstream.upstreamRemote, refspec], timeoutMs);
  if (fetchResult.status !== 0) {
    return {
      checkedAt,
      lastSuccessfulCheckAt: healthCache.get(cacheKey(cwd, upstream))?.value?.lastSuccessfulCheckAt || null,
      upstreamRef: upstream.upstreamRef,
      upstreamOid: null,
      ahead: null,
      behind: null,
      fetchStatus: {
        ok: false,
        exitCode: fetchResult.status,
        timedOut: fetchResult.timedOut,
        category: classifyPushFailure(fetchResult),
        stderrSummary: redactGitDiagnostic(output(fetchResult)),
        operation: 'fetch',
        remote: upstream.upstreamRemote,
        branch: upstream.upstreamBranch,
        timeoutMs,
      },
    };
  }
  const localRef = upstream.localRef || 'HEAD';
  const [oidResult, aheadResult, behindResult] = await Promise.all([
    run(runGit, cwd, ['rev-parse', upstream.upstreamRef], timeoutMs),
    run(runGit, cwd, ['rev-list', '--count', `${upstream.upstreamRef}..${localRef}`], timeoutMs),
    run(runGit, cwd, ['rev-list', '--count', `${localRef}..${upstream.upstreamRef}`], timeoutMs),
  ]);
  const ok = oidResult.status === 0 && VALID_COMMIT_RE.test(oidResult.stdout.trim());
  return {
    checkedAt,
    lastSuccessfulCheckAt: ok ? checkedAt : null,
    upstreamRef: upstream.upstreamRef,
    upstreamOid: ok ? oidResult.stdout.trim() : null,
    ahead: aheadResult.status === 0 ? Number.parseInt(aheadResult.stdout.trim(), 10) || 0 : null,
    behind: behindResult.status === 0 ? Number.parseInt(behindResult.stdout.trim(), 10) || 0 : null,
    fetchStatus: {
      ok,
      exitCode: ok ? 0 : oidResult.status,
      timedOut: false,
      category: ok ? null : 'unknown',
      stderrSummary: ok ? '' : redactGitDiagnostic(output(oidResult)),
      operation: ok ? 'fetch' : 'resolve-upstream-ref',
      remote: upstream.upstreamRemote,
      branch: upstream.upstreamBranch,
      timeoutMs,
    },
  };
}

export async function getProjectRemoteHealth({
  cwd,
  project = {},
  runGit = (args, dir, options) => defaultPublishRunGit(dir, args, options),
  forceRefresh = false,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  upstream: suppliedUpstream = null,
} = {}) {
  const policy = normalizeGitPublishPolicy(project);
  const upstream = suppliedUpstream || (policy.mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM
    ? configuredPublishUpstream(policy)
    : await resolveTrackedUpstream({ cwd, runGit, timeoutMs }));
  if (!upstream.ok) {
    return {
      checkedAt: new Date().toISOString(),
      upstream,
      upstreamRef: null,
      upstreamOid: null,
      ahead: null,
      behind: null,
      fetchStatus: { ok: false, skipped: true, category: upstream.detached ? 'detached-head' : 'no-upstream', stderrSummary: '' },
    };
  }
  const key = cacheKey(cwd, upstream);
  const cached = healthCache.get(key);
  if (!forceRefresh && cached && Date.now() - cached.cachedAt < cacheTtlMs) return cached.value;
  if (healthFlights.has(key)) return healthFlights.get(key);
  const flight = refreshHealth({ cwd, upstream, runGit, timeoutMs }).then(value => {
    const prior = healthCache.get(key)?.value;
    const normalized = {
      ...value,
      upstream,
      lastSuccessfulCheckAt: value.lastSuccessfulCheckAt || prior?.lastSuccessfulCheckAt || null,
    };
    healthCache.set(key, { cachedAt: Date.now(), value: normalized });
    return normalized;
  }).finally(() => healthFlights.delete(key));
  healthFlights.set(key, flight);
  return flight;
}

export function invalidateProjectRemoteHealth(cwd) {
  const prefix = `${String(cwd || '').toLowerCase()}\0`;
  for (const key of healthCache.keys()) if (key.startsWith(prefix)) healthCache.delete(key);
}

export function inspectCommitPublishStateSync({ cwd, commit, project = {}, forceRefresh = false } = {}) {
  const policy = normalizeGitPublishPolicy(project);
  const normalizedCommit = String(commit || '').trim();
  const base = {
    state: PUBLISH_STATES.WORK_NOT_COMMITTED,
    commit: normalizedCommit || null,
    local: { exists: false, reachableFromHead: false },
    upstream: { ref: null, fetchedAt: null, fetchOk: false, containsCommit: false, ahead: null, behind: null },
    push: null,
    policy,
  };
  if (!VALID_COMMIT_RE.test(normalizedCommit)) return base;
  const tracked = policy.mode === GIT_PUBLISH_MODES.DISABLED
    ? null
    : (policy.mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM
      ? configuredPublishUpstream(policy)
      : resolveTrackedUpstreamSync(cwd, policy.fetchTimeoutMs));
  const exists = defaultPublishRunGit(cwd, ['cat-file', '-e', `${normalizedCommit}^{commit}`], { timeoutMs: policy.fetchTimeoutMs });
  if (exists.status !== 0) return base;
  const localTruthRef = tracked?.localRef || 'HEAD';
  const reachable = defaultPublishRunGit(cwd, ['merge-base', '--is-ancestor', normalizedCommit, localTruthRef], { timeoutMs: policy.fetchTimeoutMs });
  base.local = { exists: true, reachableFromHead: reachable.status === 0 };
  if (policy.mode === GIT_PUBLISH_MODES.DISABLED) return { ...base, state: PUBLISH_STATES.LOCAL_ONLY_COMPLETE };
  if (!tracked.ok) return { ...base, state: PUBLISH_STATES.COMMITTED_NO_UPSTREAM, upstream: { ...base.upstream, detached: tracked.detached, localBranch: tracked.localBranch || null, reason: tracked.reason } };
  const key = cacheKey(cwd, tracked);
  const cached = healthCache.get(key);
  let health = !forceRefresh && cached && Date.now() - cached.cachedAt < policy.refreshIntervalMs ? cached.value : null;
  if (!health) {
    const checkedAt = new Date().toISOString();
    const refspec = `refs/heads/${tracked.upstreamBranch}:refs/remotes/${tracked.upstreamRemote}/${tracked.upstreamBranch}`;
    const fetchResult = defaultPublishRunGit(cwd, ['fetch', '--quiet', '--no-tags', tracked.upstreamRemote, refspec], { timeoutMs: policy.fetchTimeoutMs });
    if (fetchResult.status !== 0) {
      health = {
        checkedAt,
        lastSuccessfulCheckAt: cached?.value?.lastSuccessfulCheckAt || null,
        upstream: tracked,
        upstreamRef: tracked.upstreamRef,
        upstreamOid: null,
        ahead: null,
        behind: null,
        fetchStatus: {
          ok: false,
          exitCode: fetchResult.status,
          timedOut: fetchResult.timedOut,
          category: classifyPushFailure(fetchResult),
          stderrSummary: redactGitDiagnostic(output(fetchResult)),
          operation: 'fetch',
          remote: tracked.upstreamRemote,
          branch: tracked.upstreamBranch,
          timeoutMs: policy.fetchTimeoutMs,
        },
      };
    } else {
      const oid = defaultPublishRunGit(cwd, ['rev-parse', tracked.upstreamRef], { timeoutMs: policy.fetchTimeoutMs });
      const ahead = defaultPublishRunGit(cwd, ['rev-list', '--count', `${tracked.upstreamRef}..${tracked.localRef || 'HEAD'}`], { timeoutMs: policy.fetchTimeoutMs });
      const behind = defaultPublishRunGit(cwd, ['rev-list', '--count', `${tracked.localRef || 'HEAD'}..${tracked.upstreamRef}`], { timeoutMs: policy.fetchTimeoutMs });
      const ok = oid.status === 0 && VALID_COMMIT_RE.test(oid.stdout.trim());
      health = {
        checkedAt,
        lastSuccessfulCheckAt: ok ? checkedAt : cached?.value?.lastSuccessfulCheckAt || null,
        upstream: tracked,
        upstreamRef: tracked.upstreamRef,
        upstreamOid: ok ? oid.stdout.trim() : null,
        ahead: ahead.status === 0 ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : null,
        behind: behind.status === 0 ? Number.parseInt(behind.stdout.trim(), 10) || 0 : null,
        fetchStatus: {
          ok,
          exitCode: ok ? 0 : oid.status,
          timedOut: false,
          category: ok ? null : 'unknown',
          stderrSummary: ok ? '' : redactGitDiagnostic(output(oid)),
          operation: ok ? 'fetch' : 'resolve-upstream-ref',
          remote: tracked.upstreamRemote,
          branch: tracked.upstreamBranch,
          timeoutMs: policy.fetchTimeoutMs,
        },
      };
    }
    healthCache.set(key, { cachedAt: Date.now(), value: health });
  }
  const upstream = {
    ref: tracked.upstreamRef,
    remote: tracked.upstreamRemote,
    branch: tracked.upstreamBranch,
    fetchedAt: health.checkedAt,
    lastSuccessfulCheckAt: health.lastSuccessfulCheckAt || null,
    fetchOk: health.fetchStatus?.ok === true,
    fetchStatus: health.fetchStatus,
    containsCommit: false,
    upstreamOid: health.upstreamOid,
    ahead: health.ahead,
    behind: health.behind,
  };
  if (!upstream.fetchOk) return { ...base, state: PUBLISH_STATES.REMOTE_STATUS_UNKNOWN, upstream };
  const ancestor = defaultPublishRunGit(cwd, ['merge-base', '--is-ancestor', normalizedCommit, tracked.upstreamRef], { timeoutMs: policy.fetchTimeoutMs });
  if (ancestor.status === 0) return { ...base, state: PUBLISH_STATES.SHIPPED, upstream: { ...upstream, containsCommit: true } };
  if (ancestor.status === 1) return { ...base, state: PUBLISH_STATES.COMMITTED_NOT_PUSHED, upstream };
  return { ...base, state: PUBLISH_STATES.REMOTE_STATUS_UNKNOWN, upstream: { ...upstream, fetchOk: false } };
}

export async function inspectCommitPublishState({
  cwd,
  commit,
  project = {},
  runGit = (args, dir, options) => defaultPublishRunGit(dir, args, options),
  forceRefresh = false,
  health = null,
} = {}) {
  const policy = normalizeGitPublishPolicy(project);
  const normalizedCommit = String(commit || '').trim();
  const base = {
    state: PUBLISH_STATES.WORK_NOT_COMMITTED,
    commit: normalizedCommit || null,
    local: { exists: false, reachableFromHead: false },
    upstream: { ref: null, fetchedAt: null, fetchOk: false, containsCommit: false, ahead: null, behind: null },
    push: null,
    policy,
  };
  if (!VALID_COMMIT_RE.test(normalizedCommit)) return base;
  const upstream = policy.mode === GIT_PUBLISH_MODES.DISABLED
    ? null
    : (policy.mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM
      ? configuredPublishUpstream(policy)
      : await resolveTrackedUpstream({ cwd, runGit, timeoutMs: policy.fetchTimeoutMs }));
  const exists = await run(runGit, cwd, ['cat-file', '-e', `${normalizedCommit}^{commit}`], policy.fetchTimeoutMs);
  if (exists.status !== 0) return base;
  const localTruthRef = upstream?.localRef || 'HEAD';
  const reachable = await run(runGit, cwd, ['merge-base', '--is-ancestor', normalizedCommit, localTruthRef], policy.fetchTimeoutMs);
  base.local = { exists: true, reachableFromHead: reachable.status === 0 };
  if (policy.mode === GIT_PUBLISH_MODES.DISABLED) {
    return { ...base, state: PUBLISH_STATES.LOCAL_ONLY_COMPLETE };
  }
  if (!upstream.ok) {
    return {
      ...base,
      state: PUBLISH_STATES.COMMITTED_NO_UPSTREAM,
      upstream: { ...base.upstream, detached: upstream.detached, localBranch: upstream.localBranch || null, reason: upstream.reason },
    };
  }
  const refreshed = health || await getProjectRemoteHealth({
    cwd,
    runGit,
    forceRefresh,
    cacheTtlMs: policy.refreshIntervalMs,
    timeoutMs: policy.fetchTimeoutMs,
    upstream,
  });
  const upstreamState = {
    ref: upstream.upstreamRef,
    remote: upstream.upstreamRemote,
    branch: upstream.upstreamBranch,
    fetchedAt: refreshed.checkedAt,
    lastSuccessfulCheckAt: refreshed.lastSuccessfulCheckAt || null,
    fetchOk: refreshed.fetchStatus?.ok === true,
    fetchStatus: refreshed.fetchStatus,
    containsCommit: false,
    upstreamOid: refreshed.upstreamOid,
    ahead: refreshed.ahead,
    behind: refreshed.behind,
  };
  if (!upstreamState.fetchOk) return { ...base, state: PUBLISH_STATES.REMOTE_STATUS_UNKNOWN, upstream: upstreamState };
  const ancestor = await run(runGit, cwd, ['merge-base', '--is-ancestor', normalizedCommit, upstream.upstreamRef], policy.fetchTimeoutMs);
  if (ancestor.status === 0) {
    return { ...base, state: PUBLISH_STATES.SHIPPED, upstream: { ...upstreamState, containsCommit: true } };
  }
  if (ancestor.status === 1) return { ...base, state: PUBLISH_STATES.COMMITTED_NOT_PUSHED, upstream: upstreamState };
  return {
    ...base,
    state: PUBLISH_STATES.REMOTE_STATUS_UNKNOWN,
    upstream: {
      ...upstreamState,
      fetchOk: false,
      fetchStatus: { ok: false, category: 'unknown', stderrSummary: redactGitDiagnostic(output(ancestor)) },
    },
  };
}

export async function pushCommitForPolicy({
  cwd,
  commit,
  project = {},
  runGit = (args, dir, options) => defaultPublishRunGit(dir, args, options),
  maxTransientRetries = 1,
  pushTimeoutMs = null,
} = {}) {
  const policy = normalizeGitPublishPolicy(project);
  const startedAt = new Date().toISOString();
  const skipped = (category, detail = {}) => ({
    attempted: false,
    startedAt,
    finishedAt: new Date().toISOString(),
    remote: detail.remote || policy.remote,
    branch: detail.branch || policy.branch,
    refspec: null,
    exitCode: null,
    signal: null,
    timedOut: false,
    category,
    stderrSummary: '',
  });
  if (policy.mode !== GIT_PUBLISH_MODES.PUSH_UPSTREAM) return skipped('no-upstream');
  const normalizedCommit = String(commit || '').trim();
  if (!VALID_COMMIT_RE.test(normalizedCommit)) return skipped('unknown');
  // A detached HEAD is the Orbit runtime's NORMAL operating state. It does NOT
  // prevent pushing an explicit commit: the refspec below names the commit and
  // the configured canonical branch directly, so
  // `git push <remote> <commit>:refs/heads/<branch>` lands regardless of what
  // HEAD points at. Fail closed when the policy does not name that branch.
  //
  // Fixed 2026-07-19: the old `if (tracked.detached) return skipped('detached-head')`
  // meant the detached-HEAD runtime NEVER pushed its own commits — every finished
  // run piled up local-only and read as COMMITTED_NOT_PUSHED. This was the root of
  // the 6-day "unpushed backlog" (#5116) that repeated "fixes" never actually
  // reached because they chased no-op detection, not this skip.
  const target = configuredPublishUpstream(policy);
  if (!target.ok) return skipped('no-upstream', { remote: policy.remote, branch: policy.branch });
  const remote = target.upstreamRemote;
  const branch = target.upstreamBranch;
  const refspec = `${normalizedCommit}:refs/heads/${branch}`;
  const args = ['push', '--porcelain', remote, refspec];
  let result = null;
  let attempts = 0;
  const pushTimeout = Math.max(15_000, Number(pushTimeoutMs) || policy.fetchTimeoutMs);
  do {
    result = await run(runGit, cwd, args, pushTimeout);
    attempts += 1;
    if (result.status === 0) break;
    const category = classifyPushFailure(result);
    if (!['remote-unavailable', 'timeout'].includes(category) || attempts > maxTransientRetries) break;
  } while (true);
  const category = result.status === 0 ? null : classifyPushFailure(result);
  const push = {
    attempted: true,
    startedAt,
    finishedAt: new Date().toISOString(),
    remote,
    branch,
    refspec,
    exitCode: result.status,
    signal: result.signal,
    timedOut: result.timedOut,
    category,
    stderrSummary: redactGitDiagnostic(output(result)),
    failingChecks: category === 'hook-refused' ? extractPrePushHookFailures(result) : [],
    attempts,
  };
  if (result.status === 0) invalidateProjectRemoteHealth(cwd);
  return push;
}

export async function publishAndInspectCommit(options = {}) {
  const policy = normalizeGitPublishPolicy(options.project || {});
  if (policy.mode !== GIT_PUBLISH_MODES.PUSH_UPSTREAM) {
    const push = await pushCommitForPolicy(options);
    const inspected = await inspectCommitPublishState({ ...options, forceRefresh: true });
    return { ...inspected, push };
  }

  const cwd = options.cwd;
  const runGit = options.runGit || ((args, dir, runOptions) => defaultPublishRunGit(dir, args, runOptions));
  const commit = String(options.commit || '').trim();
  const target = configuredPublishUpstream(policy);
  const remote = target.ok ? target.upstreamRemote : null;
  const branch = target.ok ? target.upstreamBranch : null;

  if (!remote || !branch || !VALID_COMMIT_RE.test(commit)) {
    const push = await pushCommitForPolicy(options);
    const inspected = await inspectCommitPublishState({ ...options, forceRefresh: true });
    return { ...inspected, push };
  }

  // A new review branch has no remote commit to fetch/reconcile yet. Confirm
  // absence with Git (exit 2, never a transport error), then reuse the normal
  // non-force, hook-enabled exact-commit publisher. All existing branches keep
  // the bounded reconciliation path below.
  if (options.project?.publicationContract?.reviewOnly && branch.startsWith('codex/')) {
    const tracking = await run(runGit, cwd, ['show-ref', '--verify', '--quiet', target.upstreamFullRef], policy.fetchTimeoutMs);
    if (tracking.status === 1) {
      const remoteProbe = await run(runGit, cwd, ['ls-remote', '--exit-code', remote, `refs/heads/${branch}`], policy.fetchTimeoutMs);
      if (remoteProbe.status === 2) {
        const push = await pushCommitForPolicy({ ...options, runGit: (args, dir, runOptions) => args[0] === 'push'
          ? pushFromPublicationCheckout({ cwd, tip: commit, args, project: options.project, runGit,
            options: runOptions, provision: options.provisionPublicationCheckout })
          : runGit(args, dir, runOptions) });
        const inspected = await inspectCommitPublishState({ ...options, forceRefresh: true });
        return { ...inspected, push };
      }
    }
  }

  // #6271: publication must enter the existing bounded recovery boundary
  // before its first push. Finalization enqueues this work durably and returns
  // from settlement first; failures remain retry_pending in that queue.
  const startedAt = new Date().toISOString();
  const recovery = await recoverNonFastForwardPush({
    runGit: (args, recoveryOptions = {}) => runGit(args, cwd, recoveryOptions),
    commit,
    publishTip: options.publishTip ?? null,
    advanceLocalRef: options.advanceLocalRef !== false,
    remote,
    branch,
    upstreamRef: `${remote}/${branch}`,
    wait: options.recoveryWait,
    delaysMs: options.recoveryDelaysMs,
    pushTimeoutMs: options.pushTimeoutMs ?? (options.project?.settings?.worktree?.isolation === 'required' ? 900_000 : undefined),
    pushCommit: options.project?.settings?.worktree?.isolation === 'required'
      ? async ({ tip, args, timeoutMs }) => {
          try {
            return await pushFromPublicationCheckout({ cwd, tip, args, project: options.project, runGit,
              options: { timeoutMs, timeout: timeoutMs }, provision: options.provisionPublicationCheckout });
          } catch (error) {
            return { status: -1, attempted: false, stderr: `Publication checkout verification failed: ${error.message}` };
          }
        }
      : null,
    now: options.now,
    log: options.log,
  });
  const push = recovery.ok
    ? { ...recovery.push, startedAt, finishedAt: recovery.publishedAt || new Date().toISOString() }
    : {
        attempted: recovery.pushAttempted === true,
        startedAt,
        finishedAt: new Date().toISOString(),
        remote,
        branch,
        refspec: `HEAD:refs/heads/${branch}`,
        exitCode: recovery.pushAttempted === true ? 1 : null,
        signal: null,
        timedOut: recovery.category === 'timeout',
        category: recovery.category || 'unknown',
        stderrSummary: redactGitDiagnostic(recovery.reason || ''),
        reason: recovery.reason || 'bounded reconcile-and-push failed',
        attempts: recovery.attempts || 0,
      };
  const inspected = await inspectCommitPublishState({ ...options, forceRefresh: true });
  return { ...inspected, push, recovery };
}

export const _internal = {
  exitCode,
  normalizeResult,
  healthCache,
  healthFlights,
  refreshHealth,
};
