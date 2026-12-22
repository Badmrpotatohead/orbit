// Prompt #6516 — origin-sync build gate.
//
// A mobile build compiles whatever is in the checkout. Until this check
// existed, nothing on any build path compared that checkout against origin, so
// a node that was ahead (unpushed work) or behind (unpulled work) shipped the
// wrong code silently. This module is the single primitive every build-trigger
// path calls before a build starts:
//
//   ahead 0 / behind 0  -> proceed
//   ahead 0 / behind >0 -> fast-forward to the fetched upstream OID, proceed
//   ahead >0            -> BLOCK (never auto-push; pushing is a deliberate act)
//   fetch failed        -> BLOCK (never proceed as if synced)
//   dirty working tree  -> BLOCK before touching the repo at all
//
// The dirty check runs FIRST, before any fetch or merge, so this check never
// mutates — or even reads the network for — a checkout with uncommitted work.
import {
  DEFAULT_GIT_REMOTE_TIMEOUT_MS,
  defaultPublishRunGit,
  describeRemoteHealthFailure,
  getProjectRemoteHealth,
  invalidateProjectRemoteHealth,
  redactGitDiagnostic,
  resolveTrackedUpstream,
} from './git-publish-state.js';
import { runGitInWorker } from './git-executor.js';
import { isCompletionLogPath } from './git-exclude.js';

const MAX_LISTED_COMMITS = 10;
const COMMIT_SUBJECT_LIMIT = 120;

function normalizeGitResult(result) {
  const status = typeof result?.status === 'number'
    ? result.status
    : (typeof result?.code === 'number' ? result.code : (result?.error ? -1 : null));
  return {
    status,
    stdout: String(result?.stdout || ''),
    stderr: String(result?.stderr || result?.error?.message || ''),
  };
}

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/i.test(key)) delete env[key];
  }
  return env;
}

/**
 * Read-only git runner, shaped like the runner `git-publish-state` expects:
 * `(args, cwd, options)`. Routed through the shared hardened runner so the
 * automatic-git safety assertions apply to every read this module performs.
 */
export function defaultOriginSyncRunGit(args, cwd, { timeoutMs = DEFAULT_GIT_REMOTE_TIMEOUT_MS } = {}) {
  return normalizeGitResult(defaultPublishRunGit(cwd, args, { timeoutMs }));
}

/**
 * The ONLY mutating git call this module makes. It is separate from the
 * read-only runner because `git-publish-state`'s hardened runner rejects
 * merges outright — a deliberate blanket ban that this one narrowly-scoped,
 * `--ff-only`, clean-tree-gated call opts out of on purpose. It still goes
 * through the git executor worker, the sanctioned transport for git.
 */
export async function defaultFastForwardGit(args, cwd, { timeoutMs = DEFAULT_GIT_REMOTE_TIMEOUT_MS } = {}) {
  return normalizeGitResult(await runGitInWorker(cwd, args, {
    label: 'origin-sync-fast-forward',
    timeout: timeoutMs,
    env: gitEnv(),
    windowsHide: true,
    maxBuffer: 256 * 1024,
  }));
}

function sanitizeSubject(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, COMMIT_SUBJECT_LIMIT);
}

async function listCommitSubjects(runGit, cwd, range, timeoutMs) {
  const result = normalizeGitResult(await runGit(
    ['log', `--max-count=${MAX_LISTED_COMMITS}`, '--format=%h %s', range],
    cwd,
    { timeoutMs },
  ));
  if (result.status !== 0) return [];
  return result.stdout
    .split('\n')
    .map(sanitizeSubject)
    .filter(Boolean);
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function porcelainPaths(output) {
  return String(output || '').split(/\r?\n/)
    .map(line => line.slice(3).trim())
    .filter(Boolean)
    .map(path => path.includes(' -> ') ? path.split(' -> ').at(-1).trim() : path);
}

/**
 * Verify the checkout that is about to be built matches origin.
 *
 * @returns {Promise<{ok: boolean, kind: string, ahead?: number|null, behind?: number|null, error?: string, message?: string}>}
 *   `ok:false` means the caller MUST refuse to start the build and surface `error`.
 */
export async function checkOriginSync({
  cwd,
  project = {},
  node = 'this node',
  runGit = defaultOriginSyncRunGit,
  fastForwardGit = defaultFastForwardGit,
  timeoutMs = DEFAULT_GIT_REMOTE_TIMEOUT_MS,
  requireCleanTree = true,
  autoPull = true,
} = {}) {
  const checkoutPath = String(cwd || '').trim();
  if (!checkoutPath) {
    return { ok: false, kind: 'origin-sync-error', error: 'Origin-sync check could not run: no checkout path was resolved for this build.' };
  }

  // FIRST, before any fetch or merge: never touch a repo with uncommitted work.
  if (requireCleanTree) {
    const status = normalizeGitResult(await runGit(
      ['status', '--porcelain=v1', '--ignore-submodules=all'],
      checkoutPath,
      { timeoutMs },
    ));
    if (status.status !== 0) {
      return {
        ok: false,
        kind: 'origin-sync-error',
        error: `Unable to verify the Git working tree before the origin-sync check (exit ${status.status}).`,
      };
    }
    const paths = porcelainPaths(status.stdout);
    const blockingPaths = paths.filter(path => !isCompletionLogPath(path));
    if (blockingPaths.length) {
      return {
        ok: false,
        kind: 'dirty',
        paths: blockingPaths,
        ignoredPaths: paths.filter(isCompletionLogPath),
        error: `The working tree on ${node} has uncommitted changes in ${blockingPaths.join(', ')}, so the origin-sync check cannot run. Commit or stash them before building.`,
      };
    }
  }

  const upstream = await resolveTrackedUpstream({ cwd: checkoutPath, runGit, timeoutMs });
  if (!upstream.ok) {
    // Nothing to compare against: a detached HEAD or a branch with no tracking
    // remote cannot be out of sync with origin. Skipped, and reported as such.
    return {
      ok: true,
      kind: 'no-upstream',
      reason: upstream.reason || (upstream.detached ? 'detached-head' : 'no-upstream'),
      ahead: null,
      behind: null,
      message: `Origin-sync check skipped on ${node}: ${upstream.detached ? 'HEAD is detached' : 'the current branch has no upstream'}.`,
    };
  }

  invalidateProjectRemoteHealth(checkoutPath);
  const health = await getProjectRemoteHealth({
    cwd: checkoutPath,
    project,
    runGit,
    forceRefresh: true,
    timeoutMs,
    upstream,
  });

  if (!health?.fetchStatus?.ok) {
    // describeRemoteHealthFailure runs the git diagnostic through
    // redactGitDiagnostic, so credential-bearing URLs and tokens never survive
    // into the message the operator sees.
    return {
      ok: false,
      kind: 'fetch-failed',
      ahead: null,
      behind: null,
      upstreamRef: upstream.upstreamRef,
      error: `Origin-sync check failed on ${node}: could not reach ${upstream.upstreamRef} (${describeRemoteHealthFailure(health, 'git fetch failed')}). Fix the Git remote access and retry the build.`,
    };
  }

  const ahead = Number.isInteger(health.ahead) ? health.ahead : null;
  const behind = Number.isInteger(health.behind) ? health.behind : null;
  if (ahead === null || behind === null) {
    return {
      ok: false,
      kind: 'fetch-failed',
      ahead,
      behind,
      upstreamRef: upstream.upstreamRef,
      error: `Origin-sync check failed on ${node}: ${upstream.upstreamRef} was fetched but the local branch could not be compared against it. Fix the Git state and retry the build.`,
    };
  }

  if (ahead > 0) {
    const unpushed = await listCommitSubjects(runGit, checkoutPath, `${upstream.upstreamRef}..${upstream.localRef || 'HEAD'}`, timeoutMs);
    const listed = unpushed.length ? ` Unpushed: ${unpushed.join('; ')}${ahead > unpushed.length ? `, and ${ahead - unpushed.length} more` : ''}.` : '';
    return {
      ok: false,
      kind: 'ahead',
      ahead,
      behind,
      upstreamRef: upstream.upstreamRef,
      commits: unpushed,
      error: `${plural(ahead, 'unpushed commit')} on ${node}; ${plural(behind, 'commit')} behind origin — push to origin before building.${listed}`,
    };
  }

  if (behind > 0) {
    const incoming = await listCommitSubjects(runGit, checkoutPath, `${upstream.localRef || 'HEAD'}..${upstream.upstreamRef}`, timeoutMs);
    if (!autoPull) {
      // Read-only callers (the ship-preflight probe the modal opens) report the
      // gap instead of mutating the checkout; the build path does the pull.
      return {
        ok: true,
        kind: 'behind',
        ahead: 0,
        behind,
        upstreamRef: upstream.upstreamRef,
        upstreamOid: health.upstreamOid || null,
        pending: incoming,
        message: `${plural(behind, 'commit')} behind ${upstream.upstreamRef} on ${node}; the build will fast-forward first.`,
      };
    }
    // Fast-forward to the exact OID the health check just fetched rather than
    // re-running `git pull --ff-only`: identical outcome, no second network
    // round trip, and no window where origin moves between fetch and merge.
    const target = health.upstreamOid || upstream.upstreamRef;
    const merged = normalizeGitResult(await fastForwardGit(['merge', '--ff-only', target], checkoutPath, { timeoutMs }));
    if (merged.status !== 0) {
      return {
        ok: false,
        kind: 'pull-failed',
        ahead,
        behind,
        upstreamRef: upstream.upstreamRef,
        error: `Origin-sync check could not fast-forward ${upstream.localBranch || 'HEAD'} to ${upstream.upstreamRef} on ${node}: ${redactGitDiagnostic(`${merged.stderr}\n${merged.stdout}`) || `git merge --ff-only exited ${merged.status}`}. Resolve it before building.`,
      };
    }
    invalidateProjectRemoteHealth(checkoutPath);
    const headResult = normalizeGitResult(await runGit(['rev-parse', 'HEAD'], checkoutPath, { timeoutMs }));
    const head = headResult.status === 0 ? headResult.stdout.trim() : null;
    return {
      ok: true,
      kind: 'pulled',
      ahead: 0,
      behind,
      upstreamRef: upstream.upstreamRef,
      upstreamOid: health.upstreamOid || null,
      head,
      pulled: incoming,
      message: `Origin-sync fast-forwarded ${upstream.localBranch || 'HEAD'} on ${node} to ${upstream.upstreamRef} (${plural(behind, 'commit')})${incoming.length ? `: ${incoming.join('; ')}` : ''}.`,
    };
  }

  return {
    ok: true,
    kind: 'in-sync',
    ahead: 0,
    behind: 0,
    upstreamRef: upstream.upstreamRef,
    upstreamOid: health.upstreamOid || null,
    message: `Origin-sync check passed on ${node}: in sync with ${upstream.upstreamRef}.`,
  };
}
