/**
 * The one funnel for an Orbit-authored change to a tracked file that belongs on
 * a project's canonical branch.
 *
 * Measured 2026-09-16/17 in the Orbit canonical checkout (branch master):
 *
 *   - `git reflog show master` showed Orbit itself committing there —
 *     449e8149f, "[vercel skip] orbit-reference-delta — curated review …" —
 *     written by `_executeReferenceCuration` (`writeFileSync(deltaPath, …)` on
 *     `project.path`, then `_referenceCurationCommit`'s `git add`/`git commit`).
 *   - `git status` showed COMPLETION_LOG.archive.md modified but uncommitted
 *     (+13/−16), from `updateCompletionLogEntryUnlocked` /
 *     `deleteCompletionLogEntryUnlocked` editing the archive in the checkout
 *     they were handed (`commitCompletionLogEdit(project.path, …)`, and the
 *     verdict-authority correction after a terminal transition).
 *
 * The effect was mechanical, not cosmetic: the next launch found the canonical
 * checkout dirty and/or ahead of origin, so it could not be fast-forwarded
 * (server.log `[dev-launch]` warnings 09-13, 09-14 ×2, 09-15, 09-17 ×2).
 *
 * #7636 replaced step 2 below. Until 2026-09-18 it built the change in a
 * detached `git worktree add` at the publication base — a full checkout of the
 * project. Measured that day on ChrisPC: two concurrent
 * `git worktree add --detach %TEMP%\orbit-canonical-write-{imagestudio,worldgen}-*`
 * each materialized 10-12k files (~3 GB RSS per git process) to write ONE
 * tracked file. That mechanism — SCRATCH_PREFIX under `%TEMP%`, the
 * `worktree add`/`worktree remove --force`/`worktree prune` trio — is deleted
 * entirely. What replaced it never checks anything out: it builds the commit
 * with git plumbing (`read-tree`, `hash-object -w`, `update-index --cacheinfo`,
 * `write-tree`, `commit-tree`) against an isolated `GIT_INDEX_FILE` under the
 * project's own `.orbit/tmp/`, extracting only the declared `paths` from the
 * publication base — never the whole tree.
 *
 * This module adds no publisher, timer, sweep or durable state. It composes the
 * primitives the run-integration and completion-projection paths already use,
 * in the order they use them:
 *
 *   1. read the publication base (the upstream tip when the project publishes
 *      upstream, otherwise the canonical ref),
 *   2. build the change with git plumbing against an isolated temporary index —
 *      the canonical checkout's real working tree AND index are never opened
 *      for write, and nothing is checked out,
 *   3. commit there (`commit-tree`, no working tree involved),
 *   4. publish that commit — `pushCommitForPolicy` (the same bounded push
 *      `runAutoPushWithRetry` performs, pre-push hook included) when the
 *      project's policy publishes upstream, otherwise `publishCanonicalCommit`'s
 *      expected-old-value CAS on the canonical ref,
 *   5. let the EXISTING canonical checkout sync fast-forward the registered
 *      checkout, which it only does when that checkout is clean and behind.
 *
 * Every step is serialized by the existing repository publication turn lock, so
 * these writers cannot interleave with one another or with run integration.
 *
 * The push deliberately does NOT pass `--no-verify`: the repo's own
 * `.githooks/pre-push` says the queue runner must not bypass it, and
 * `safeFinalizeGitPush` documents `noVerify` as ignored for the same reason. The
 * push therefore runs from the registered checkout (where the hook resolves)
 * with the measured 3-minute budget reference curation established.
 *
 * A hook that verifies the working tree can refuse that push before Git ever
 * reaches the remote, because the registered checkout is not at the commit
 * being pushed. Measured 2026-12-15 on ChrisPC: Reach's `.githooks/pre-push`
 * (df583931, 2026-11-25) refuses any ref that is not the checked-out HEAD, so
 * every studioanchor-reach completion-log publication since then failed
 * (last landed Orbit write: e38d7971, 2026-11-17). Git reports that refusal only
 * as `failed to push some refs`, which `isContention` read as a race, so each
 * turn rebuilt and re-pushed three times, and the next trigger did it again:
 * 30 self-heals and 40 refused pushes in the 3h11m log rotated at 19:18, each
 * rebuild parsing ~12.6 MB of completion logs. For a project whose run
 * integration already publishes from a publication checkout (worktree
 * isolation `required`), such a local refusal now gets one retry from that
 * same checkout at the exact tip, where the hook can verify what is pushed.
 * The cheap direct push stays first, so projects whose hooks accept it never
 * pay for a checkout.
 *
 * Failure is deliberately quiet on disk: when publication fails the canonical
 * checkout is untouched and the caller is told `retryable: true`, so the writer
 * retries on its own schedule exactly as it did before (curation's next sweep,
 * the next verdict pass, the operator's next completion edit).
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';

import { runSerializedPublication } from './repository-publication-queue.js';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';
import { normalizeGitPublishPolicy, pushCommitForPolicy, upstreamPushRequired } from './git-publish-state.js';
import { reconcileCanonicalWorkspace } from './canonical-worktree-sync.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { pushFromPublicationCheckout } from './publication-checkout.js';

// The pre-push hook documents a three-minute budget with warm node_modules for
// a whole-tree gate run, and it is the same budget reference curation measured
// (#7230: 580s of headroom, because the 30s default killed every push before
// the hook could finish and discarded paid review batches). The value is scoped
// to these publication calls; it is not DEFAULT_GIT_REMOTE_TIMEOUT_MS.
export const DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS = 580_000;
export const DEFAULT_CANONICAL_WRITE_ATTEMPTS = 3;
// Named for continuity with the retired `%TEMP%\orbit-canonical-write-*`
// worktrees this replaces (see `pruneLegacyCanonicalWriteWorktrees` below); the
// live scratch space this prefixes now lives under the project's own
// `.orbit/tmp/` and holds a handful of extracted text files plus a temporary
// index, never a checkout.
const SCRATCH_PREFIX = 'orbit-canonical-write-';

function resultOk(result) {
  return result?.ok === true || result?.status === 0;
}

function outputOf(result) {
  return String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
}

// `failed to push some refs` is not evidence of contention: Git prints it for
// every refused push, including a local pre-push hook refusal that never
// reached the remote. A real race always names the rejected ref.
function isContention(text) {
  return /\[rejected\]|non-fast-forward|fetch first|stale info|cannot lock ref/i.test(text);
}

// A push refused before Git reached the remote: it failed, yet `--porcelain`
// printed no per-ref status line (a remote outcome always prints one, e.g.
// `!\trefs/...\t[rejected] (fetch first)`). In practice that is a pre-push
// hook refusal.
function refusedBeforeRemote(result) {
  if (resultOk(result)) return false;
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  return /failed to push some refs/i.test(text) && !/^[ +\-*=!]\t/m.test(String(result?.stdout || ''));
}

async function git(runGit, cwd, args, options = {}) {
  try {
    const result = await runGit(cwd, args, {
      timeout: options.timeout || 30_000,
      env: { ...(options.env || {}), GIT_TERMINAL_PROMPT: '0' },
      ...options,
    });
    return result && typeof result === 'object' ? result : { status: -1, stdout: '', stderr: 'git returned no result' };
  } catch (error) {
    return { status: -1, stdout: '', stderr: error?.message || String(error) };
  }
}

/**
 * Resolve the commit the change must be built on, plus the tip the registered
 * checkout currently sits at (the sync's expected-old-value).
 */
async function resolvePublicationBase({ runGit, projectRoot, canonicalRef, remote, branch, upstreamRequired }) {
  const localTipResult = canonicalRef
    ? await git(runGit, projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 })
    : { status: -1 };
  const localTip = resultOk(localTipResult) ? String(localTipResult.stdout || '').trim().toLowerCase() : null;

  if (!upstreamRequired) {
    if (!localTip) return { ok: false, reason: 'canonical_ref_unresolved' };
    return { ok: true, tip: localTip, localTip, trackingRef: canonicalRef };
  }

  const trackingRef = `refs/remotes/${remote}/${branch}`;
  const fetch = await git(runGit, projectRoot, [
    'fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}:${trackingRef}`,
  ], { timeout: 60_000 });
  if (!resultOk(fetch)) {
    return { ok: false, reason: 'remote_status_unavailable', detail: outputOf(fetch), trackingRef };
  }
  const tipResult = await git(runGit, projectRoot, ['rev-parse', '--verify', `${trackingRef}^{commit}`], { timeout: 10_000 });
  const tip = resultOk(tipResult) ? String(tipResult.stdout || '').trim().toLowerCase() : null;
  if (!tip) return { ok: false, reason: 'publication_ref_unresolved', trackingRef };
  return { ok: true, tip, localTip, trackingRef };
}

function scratchRoot(projectRoot) {
  return join(projectRoot, '.orbit', 'tmp');
}

/**
 * A plain (non-git) scratch directory under the project's own `.orbit/tmp/` —
 * not a checkout, not a worktree. It holds only the declared `paths`,
 * extracted from the publication base, plus (later) an isolated index file.
 */
function createScratchSpace({ projectRoot, tag }) {
  try {
    const root = scratchRoot(projectRoot);
    mkdirSync(root, { recursive: true });
    const path = mkdtempSync(join(root, `${SCRATCH_PREFIX}${tag}-`));
    return { ok: true, path, indexPath: join(path, 'index') };
  } catch (error) {
    return { ok: false, detail: error?.message || String(error) };
  }
}

function removeScratchSpace({ path, log }) {
  if (!path) return;
  try {
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  } catch (error) {
    // A leftover here is a handful of small text files under the project's own
    // .orbit/tmp/, not a checkout — harmless to leave for manual cleanup.
    log(`[canonical-write] scratch cleanup failed (${path}): ${error?.message || error}`);
  }
}

/** Full environment for a plumbing call: process.env plus explicit overrides,
 * with any inherited git-repository-location variables stripped first so a
 * caller's own GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE never leaks in. */
function gitEnv(overrides = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

function isolatedIndexEnv(indexPath) {
  return gitEnv({ GIT_INDEX_FILE: indexPath, GIT_OPTIONAL_LOCKS: '0' });
}

/**
 * Extract the current content of each declared path from the publication
 * base into the scratch directory, byte-for-byte (trimOutput disabled — a
 * trimmed `git show` would silently drop a file's trailing newline and
 * corrupt every unchanged path's blob on the next write-tree). A path with no
 * entry at this base is left absent: `mutate` is free to create it.
 */
async function extractBasePaths({ runGit, projectRoot, base, paths, scratchDir }) {
  const presence = new Map();
  for (const path of paths) {
    const shown = await git(runGit, projectRoot, ['show', `${base}:${path}`], {
      timeout: 30_000, trimOutput: false, retainFullOutput: true, env: gitEnv(),
    });
    if (!resultOk(shown)) {
      presence.set(path, { existed: false });
      continue;
    }
    const target = join(scratchDir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, shown.stdout ?? '', 'utf8');
    presence.set(path, { existed: true });
  }
  return presence;
}

/**
 * Overlay the scratch directory's current state for each declared path onto
 * the isolated index: hash and stage a path that exists on disk (reading the
 * file directly, so content is staged byte-for-byte regardless of what
 * produced it), or remove one that existed at the base but is now gone. A
 * path that never existed and was never created is not this change's to own
 * (mirrors the old `ownedPaths` filter, which skipped a pathspec matching
 * nothing rather than fail `git add` outright).
 */
async function stageOwnedPaths({ runGit, projectRoot, base, paths, scratchDir, presence, indexEnv }) {
  let touched = 0;
  for (const path of paths) {
    const onDisk = join(scratchDir, path);
    const existsNow = existsSync(onDisk);
    const existedBefore = presence.get(path)?.existed === true;
    if (!existsNow && !existedBefore) continue;
    if (existsNow) {
      const hashed = await git(runGit, projectRoot, ['hash-object', '-w', '--', onDisk], { timeout: 30_000, env: indexEnv });
      if (!resultOk(hashed)) return { ok: false, reason: 'hash_object_failed', detail: outputOf(hashed) };
      const blob = String(hashed.stdout || '').trim();
      const modeResult = await git(runGit, projectRoot, ['ls-tree', base, '--', path], { timeout: 15_000, env: gitEnv() });
      const parsedMode = resultOk(modeResult) ? String(modeResult.stdout || '').trim().split(/\s+/)[0] : '';
      const mode = /^\d{6}$/.test(parsedMode) ? parsedMode : '100644';
      const updated = await git(runGit, projectRoot, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`], { timeout: 15_000, env: indexEnv });
      if (!resultOk(updated)) return { ok: false, reason: 'update_index_failed', detail: outputOf(updated) };
    } else {
      const removed = await git(runGit, projectRoot, ['update-index', '--force-remove', '--', path], { timeout: 15_000, env: indexEnv });
      if (!resultOk(removed)) return { ok: false, reason: 'update_index_remove_failed', detail: outputOf(removed) };
    }
    touched += 1;
  }
  return { ok: true, touched };
}

/**
 * Build the commit entirely with git plumbing against an isolated temporary
 * index: `read-tree` the base, overlay the declared paths, `write-tree`,
 * `commit-tree`. No `git add`, no `git commit`, no working-tree checkout, and
 * the canonical checkout's own index (`<projectRoot>/.git/index`) is never
 * opened — every call below is pinned to `indexPath` via GIT_INDEX_FILE.
 */
async function buildCommitViaPlumbing({ runGit, projectRoot, base, scratchDir, indexPath, paths, presence, message }) {
  const indexEnv = isolatedIndexEnv(indexPath);
  const readTree = await git(runGit, projectRoot, ['read-tree', base], { timeout: 30_000, env: indexEnv });
  if (!resultOk(readTree)) return { ok: false, reason: 'read_tree_failed', detail: outputOf(readTree) };

  const staged = await stageOwnedPaths({ runGit, projectRoot, base, paths, scratchDir, presence, indexEnv });
  if (!staged.ok) return staged;
  if (staged.touched === 0) return { ok: true, changed: false };

  const writeTree = await git(runGit, projectRoot, ['write-tree'], { timeout: 30_000, env: indexEnv });
  if (!resultOk(writeTree)) return { ok: false, reason: 'write_tree_failed', detail: outputOf(writeTree) };
  const newTree = String(writeTree.stdout || '').trim();

  const baseTreeResult = await git(runGit, projectRoot, ['rev-parse', '--verify', `${base}^{tree}`], { timeout: 10_000, env: gitEnv() });
  const baseTree = resultOk(baseTreeResult) ? String(baseTreeResult.stdout || '').trim() : null;
  // The overlay reproduced the base tree exactly (every owned path re-hashed to
  // its existing blob) — content is already recorded on this base, which is
  // success with nothing to publish, not a failure.
  if (baseTree && newTree === baseTree) return { ok: true, changed: false };

  const commitTree = await git(runGit, projectRoot, ['commit-tree', newTree, '-p', base], {
    timeout: 30_000, env: gitEnv(), input: `${message}\n`,
  });
  if (!resultOk(commitTree)) return { ok: false, reason: 'commit_tree_failed', detail: outputOf(commitTree) };
  const commitHash = String(commitTree.stdout || '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(commitHash)) {
    return { ok: false, reason: 'commit_hash_unavailable', detail: outputOf(commitTree) };
  }
  return { ok: true, changed: true, commitHash };
}

/**
 * Recursively remove a directory tree without ever descending into a reparse
 * point (a Windows junction/symlink appears to `lstat` as a symbolic link):
 * the link itself is removed, its target is never touched. This is the
 * cleanup path for #7636's leftover `%TEMP%\orbit-canonical-write-*`
 * directories, which were full checkouts of arbitrary projects and may
 * contain a linked `node_modules` junction pointing back at a real dependency
 * tree — recursing through it would delete that tree, not the leftover.
 */
function removeTreeSafely(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    try { rmSync(path, { force: true }); } catch { /* best effort */ }
    return;
  }
  let entries = [];
  try {
    entries = readdirSync(path);
  } catch {
    entries = [];
  }
  for (const entry of entries) removeTreeSafely(join(path, entry));
  try { rmdirSync(path); } catch { /* best effort */ }
}

async function removeLegacyWorktreeDirectory({ runGit, projectRoot, path, log }) {
  // Through the removal authority (#8045): it detaches a verified dependency
  // junction before anything is deleted. A bare `git worktree remove --force`
  // follows junctions inside the worktree and empties their targets.
  const removed = await removeOwnedWorktree({
    projectRoot,
    worktreePath: path,
    force: true,
    ownership: { rowActive: false, rowState: 'retired-legacy-scratch', ownerPid: null, ownerProcessStartedAt: null, worktreePath: path },
    runGit: (cwd, argv, options = {}) => git(runGit, cwd, argv, { ...options, timeout: options.timeout || 60_000, env: gitEnv() }),
    log,
  });
  if (!removed.ok) {
    await git(runGit, projectRoot, ['worktree', 'prune'], { timeout: 30_000, env: gitEnv() });
  }
  if (existsSync(path)) removeTreeSafely(path);
  log(`[canonical-write] pruned leftover legacy scratch worktree ${path}`);
}

/**
 * One-time cleanup of the retired `%TEMP%\orbit-canonical-write-*` worktrees
 * (see the module header): `git worktree remove` the ones git still has
 * registered, `git worktree prune` to clear stale admin records for the ones
 * whose directory is already gone, then remove whatever directory remains on
 * disk. `tempRoot` defaults to the real OS temp directory but is injectable so
 * tests never have to touch it.
 */
export async function pruneLegacyCanonicalWriteWorktrees({ runGit, projectRoot, log = () => {}, tempRoot = tmpdir() } = {}) {
  if (typeof runGit !== 'function' || !projectRoot) return { ok: false, reason: 'missing_context', removed: [] };
  let entries = [];
  try {
    entries = readdirSync(tempRoot);
  } catch (error) {
    return { ok: false, reason: 'temp_root_unreadable', detail: error?.message || String(error), removed: [] };
  }
  const stale = entries.filter(name => name.startsWith(SCRATCH_PREFIX)).map(name => join(tempRoot, name));
  for (const path of stale) {
    try {
      await removeLegacyWorktreeDirectory({ runGit, projectRoot, path, log });
    } catch (error) {
      log(`[canonical-write] legacy scratch prune failed for ${path}: ${error?.message || error}`);
    }
  }
  return { ok: true, removed: stale };
}

// Runs at most once per registered checkout per process — this is retired-path
// cleanup, not a step every publication needs to repeat.
const _legacyScratchPruned = new Set();
async function pruneLegacyCanonicalWriteWorktreesOnce({ runGit, projectRoot, log }) {
  const key = resolvePath(projectRoot);
  if (_legacyScratchPruned.has(key)) return;
  _legacyScratchPruned.add(key);
  try {
    await pruneLegacyCanonicalWriteWorktrees({ runGit, projectRoot, log });
  } catch (error) {
    log(`[canonical-write] legacy scratch prune threw: ${error?.message || error}`);
  }
}

async function publishCommit({
  runGit, projectRoot, project, commitHash, expectedOldCommit, remote, branch, pushTimeoutMs, upstreamRequired,
  pushCwd = projectRoot, log = () => {},
}) {
  if (upstreamRequired) {
    const fromPublicationCheckout = async (dir, args, options) => {
      try {
        return await pushFromPublicationCheckout({ cwd: dir, tip: commitHash, args, project,
          runGit: (command, cwd, opts) => runGit(cwd, command, opts), options });
      } catch (error) {
        return { status: -1, stdout: '', stderr: `Publication checkout verification failed: ${error?.message || error}` };
      }
    };
    const push = await pushCommitForPolicy({
      cwd: pushCwd,
      commit: commitHash,
      project,
      // git-publish-state's runner contract is (args, cwd, options).
      runGit: async (args, cwd, options = {}) => {
        const dir = cwd || projectRoot;
        if (args[0] !== 'push') return runGit(dir, args, options);
        if (project?.publicationContract?.reviewOnly) return fromPublicationCheckout(dir, args, options);
        const direct = await runGit(dir, args, options);
        // Same condition run integration uses to publish from a publication
        // checkout (git-publish-state.publishAndInspectCommit).
        if (project?.settings?.worktree?.isolation !== 'required' || !refusedBeforeRemote(direct)) return direct;
        log(`[canonical-write] push of ${commitHash.slice(0, 12)} was refused before reaching the remote; retrying once from a publication checkout at that commit`);
        return fromPublicationCheckout(dir, args, options);
      },
      pushTimeoutMs,
    });
    if (push?.exitCode === 0) return { ok: true, publishedTo: `refs/remotes/${remote}/${branch}`, push };
    return {
      ok: false,
      reason: 'push_failed',
      retryable: push?.category !== 'hook-refused',
      contention: isContention(`${push?.stderrSummary || ''} ${push?.failingChecks || ''}`),
      push,
    };
  }
  const canonicalRef = `refs/heads/${branch}`;
  // canonical-ref-publisher uses the shared `{ ok }` Git-result contract,
  // while the worker executor's native success signal is `{ status: 0 }`.
  // Normalize only at this boundary so the funnel works with either runner.
  const runGitForPublisher = async (cwd, args, options = {}) => {
    const result = await runGit(cwd, args, options);
    return { ...result, ok: resultOk(result) };
  };
  const cas = await publishCanonicalCommit({
    projectRoot,
    canonicalRef,
    newCommit: commitHash,
    // The shared publisher is a compare-and-swap authority. Passing the base
    // used to build this commit is what lets it distinguish our fast-forward
    // from a concurrent publication; a missing expected tip is an invalid
    // publication identity and made local-only documentation writes fail.
    expectedOldCommit,
    caller: 'canonical-tracked-publication',
    runGit: runGitForPublisher,
  });
  if (resultOk(cas)) return { ok: true, publishedTo: canonicalRef, publication: cas };
  return {
    ok: false,
    reason: cas?.code === 'CANONICAL_PUBLISH_CONTENTION' ? 'canonical_contention' : 'canonical_publish_failed',
    contention: cas?.code === 'CANONICAL_PUBLISH_CONTENTION',
    retryable: true,
    publication: cas,
  };
}

/**
 * @param {object} options
 * @param {string} options.projectRoot        registered canonical checkout
 * @param {object} options.project            project config (for gitPublish policy)
 * @param {string} options.canonicalRef       e.g. 'refs/heads/master'
 * @param {string[]} options.paths            repo-relative paths the change owns
 * @param {string} options.message            commit subject
 * @param {(worktreePath: string, info: object) => Promise<{changed: boolean}>|{changed: boolean}} options.mutate
 * @param {Function} [options.prepareCommit] Owned session preparation in the same publication turn, instead of plumbing extracted paths.
 * @param {(cwd: string, args: string[], options?: object) => Promise<object>} options.runGit
 */
export async function publishCanonicalTrackedChange({
  projectSlug = null,
  project = {},
  projectRoot,
  canonicalRef = null,
  paths = [],
  message,
  mutate,
  prepareCommit = null,
  runGit,
  log = () => {},
  maxAttempts = DEFAULT_CANONICAL_WRITE_ATTEMPTS,
  pushTimeoutMs = DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS,
  syncCanonicalCheckout = reconcileCanonicalWorkspace,
  serialize = null,
  isCurrent = () => true,
} = {}) {
  if (!projectRoot) throw new TypeError('publishCanonicalTrackedChange: projectRoot is required');
  if (typeof mutate !== 'function' && typeof prepareCommit !== 'function') throw new TypeError('publishCanonicalTrackedChange: mutate is required');
  if (typeof runGit !== 'function') throw new TypeError('publishCanonicalTrackedChange: runGit is required');
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError('publishCanonicalTrackedChange: paths is required');
  if (!String(message || '').trim()) throw new TypeError('publishCanonicalTrackedChange: message is required');

  const policy = normalizeGitPublishPolicy(project);
  let branch = policy.branch || String(canonicalRef || '').replace(/^refs\/heads\//, '');
  if (!branch) {
    // No configured canonical branch: ask the checkout which branch it is on —
    // unless that CHECKOUT is a configured operator workspace branch (a
    // separate local branch for local edits), which is not the canonical branch
    // anything may be published to.
    const head = await git(runGit, projectRoot, ['symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 });
    const headBranch = resultOk(head) ? String(head.stdout || '').trim().replace(/^refs\/heads\//, '') : '';
    const workspaceBranch = String(
      project?.settings?.worktree?.workspaceBranch || project?.worktree?.workspaceBranch || '',
    ).trim();
    branch = headBranch && headBranch !== workspaceBranch
      ? headBranch
      : String(project?.settings?.worktree?.canonicalBranch || project?.canonicalBranch || '').trim();
  }
  const ref = canonicalRef || (branch ? `refs/heads/${branch}` : null);
  if (!ref) return { ok: false, reason: 'canonical_branch_unconfigured', retryable: false, changed: false };
  const remote = policy.remote || 'origin';
  const upstreamRequired = upstreamPushRequired(policy);
  const attempts = Math.max(1, Number(maxAttempts) || DEFAULT_CANONICAL_WRITE_ATTEMPTS);
  const tag = String(projectSlug || 'project').replace(/[^a-z0-9.-]/gi, '-').slice(0, 24);

  const run = async () => {
    await pruneLegacyCanonicalWriteWorktreesOnce({ runGit, projectRoot, log });
    let lastReason = 'publication_failed';
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const base = await resolvePublicationBase({
        runGit, projectRoot, canonicalRef: ref, remote, branch, upstreamRequired,
      });
      if (!base.ok) {
        log(`[canonical-write] ${tag}: ${base.reason}${base.detail ? ` (${base.detail})` : ''}; nothing published, the writer retries later`);
        return { ok: false, reason: base.reason, retryable: true, changed: false, attempts: attempt };
      }
      let mutationOutcome;
      if (prepareCommit) {
        mutationOutcome = await prepareCommit({ attempt, base: base.tip, trackingRef: base.trackingRef });
        if (mutationOutcome?.ok === false) return mutationOutcome;
      } else {
        const scratch = createScratchSpace({ projectRoot, tag });
        if (!scratch.ok) {
          log(`[canonical-write] ${tag}: scratch space unavailable (${scratch.detail || 'create failed'}); nothing published, the writer retries later`);
          return { ok: false, reason: 'scratch_unavailable', detail: scratch.detail, retryable: true, changed: false, attempts: attempt };
        }
        // The scratch space (extracted paths plus the temporary index) is torn
        // down as soon as the commit is built — well before publish and the
        // sync's clean-checkout check run — rather than held for the rest of the
        // attempt. It is scoped under the project's own `.orbit/tmp/`, which real
        // projects gitignore, but there is no reason to keep it around once
        // write-tree/commit-tree are done with it.
        try {
          const presence = await extractBasePaths({ runGit, projectRoot, base: base.tip, paths, scratchDir: scratch.path });
          const mutation = await mutate(scratch.path, { attempt, base: base.tip, trackingRef: base.trackingRef });
          mutationOutcome = !mutation?.changed
            ? { changed: false }
            : { changed: true, commit: await buildCommitViaPlumbing({
              runGit, projectRoot, base: base.tip, scratchDir: scratch.path, indexPath: scratch.indexPath, paths, presence, message,
            }) };
        } finally {
          removeScratchSpace({ path: scratch.path, log });
        }
      }
      if (!mutationOutcome.changed) {
        const sync = await syncCanonicalCheckout({ projectRoot, project, canonicalRef: ref,
          previousTip: base.localTip, newTip: base.tip, log });
        return { ok: true, changed: false, commit: base.tip, sync, reason: 'no_change', attempts: attempt };
      }
      const commit = mutationOutcome.commit;
      if (!commit.ok) {
        log(`[canonical-write] ${tag}: ${commit.reason}${commit.detail ? ` (${commit.detail})` : ''}; nothing published`);
        return { ok: false, reason: commit.reason, detail: commit.detail, retryable: false, changed: false, attempts: attempt };
      }
      if (!commit.changed) {
        const sync = await syncCanonicalCheckout({ projectRoot, project, canonicalRef: ref,
          previousTip: base.localTip, newTip: base.tip, log });
        return { ok: true, changed: false, commit: base.tip, sync, reason: 'already_committed', attempts: attempt };
      }
      // Check the source revision after asynchronous preparation/plumbing, at
      // the existing serialized publication boundary. Superseded bytes never
      // reach the target; the caller retains the next real change.
      if (!isCurrent()) return { ok: false, reason: 'source_revision_changed', changed: false, retryable: false };
      const publication = await publishCommit({
        runGit, projectRoot, project, commitHash: commit.commitHash,
        expectedOldCommit: base.tip,
        remote, branch, pushTimeoutMs, upstreamRequired,
        pushCwd: commit.publicationCwd || projectRoot, log,
      });
      if (!publication.ok) {
        lastReason = publication.reason;
        log(`[canonical-write] ${tag}: ${publication.reason} for ${commit.commitHash.slice(0, 12)}; the canonical checkout is untouched and the writer retries later`);
        if (publication.contention && attempt < attempts) continue;
        return {
          ok: false, reason: publication.reason, retryable: publication.retryable !== false,
          contention: publication.contention === true,
          changed: false, attempts: attempt, commit: commit.commitHash,
        };
      }
      // The change is on the publication ref. The registered checkout is
      // fast-forwarded by the existing sync, and only when it is clean.
      let sync = null;
      try {
        sync = await syncCanonicalCheckout({
          projectRoot,
          project,
          canonicalRef: ref,
          previousTip: base.localTip,
          newTip: commit.commitHash,
          log,
        });
      } catch (error) {
        log(`[canonical-write] ${tag}: canonical checkout sync failed after publication: ${error?.message || error}`);
      }
      return {
        ok: true,
        changed: true,
        commit: commit.commitHash,
        publishedTo: publication.publishedTo,
        attempts: attempt,
        sync,
      };
    }
    return { ok: false, reason: lastReason, retryable: true, changed: false, attempts };
  };

  const serialized = serialize
    ? await serialize(run)
    : await runSerializedPublication({ repositoryRoot: projectRoot, publish: run });
  if (serialized.ok) return serialized.result;
  log(`[canonical-write] ${tag}: ${serialized.reason || 'publication turn unavailable'}; nothing published, the writer retries later`);
  return {
    ok: false,
    reason: serialized.reason || 'publication_turn_timeout',
    retryable: serialized.retryable === true,
    changed: false,
  };
}

/**
 * Batched publication for the writers that produce many small tracked-file
 * corrections in bursts.
 *
 * Measured 2026-09-17 with tests/canonical-writer-publication-7607.test.mjs
 * ("N corrections in one turn produce one commit and one push"): before this,
 * ten queued verdict corrections for one project each took their own
 * publication turn — ten commits and ten pushes, each paying the pre-push gate
 * (#7589 measured that gate at up to ~3 min). #7589's own report named this as
 * the cost it introduced. After: the same ten corrections publish as one commit
 * and one push.
 *
 * No timer, no sweep and no durable state are added. The batching IS the
 * existing turn lock: while turn N runs, everything enqueued behind it
 * accumulates in one in-process list, and turn N+1 drains that whole list
 * through a single `publishCanonicalTrackedChange` call. A burst therefore
 * costs one push per turn instead of one push per correction, and a lone
 * correction still publishes immediately in its own turn.
 *
 * Every item's `mutate` runs against the same publication worktree, in
 * enqueue order, and must be idempotent for a fresh worktree at the
 * publication base — the funnel may rebuild and replay the turn on contention.
 */
const _pendingCanonicalBatches = new Map();

function batchSubject(items) {
  const subjects = [...new Set(items.map(item => String(item.message || '').trim()).filter(Boolean))];
  if (subjects.length === 1) return subjects[0];
  const first = subjects[0] || '[orbit skip] canonical tracked publication';
  return `${first} (+${subjects.length - 1} more in this publication turn)`;
}

async function drainCanonicalBatch(key, state) {
  // Yield one microtask before the first take so every change enqueued in the
  // same synchronous burst joins the SAME turn. This is a microtask, not a
  // timer or a sweep: it adds no schedule and no state.
  await Promise.resolve();
  while (state.items.length > 0) {
    const taken = state.items.splice(0, state.items.length);
    const paths = [...new Set(taken.flatMap(item => item.paths))];
    let outcome;
    try {
      outcome = await publishCanonicalTrackedChange({
        ...state.publication,
        paths,
        message: batchSubject(taken),
        mutate: async (worktreePath, info) => {
          let changed = false;
          for (const item of taken) {
            try {
              const mutation = await item.mutate(worktreePath, info);
              if (mutation?.changed) changed = true;
            } catch (error) {
              item.error = error;
            }
          }
          return { changed };
        },
      });
    } catch (error) {
      outcome = { ok: false, reason: 'publication_threw', detail: error?.message || String(error), retryable: true, changed: false };
    }
    for (const item of taken) {
      if (item.error) item.reject(item.error);
      else item.resolve(outcome);
    }
  }
  _pendingCanonicalBatches.delete(key);
}

/**
 * Enqueue one tracked-file change for the next publication turn on this
 * repository. Resolves with the same result shape `publishCanonicalTrackedChange`
 * returns for the turn that carried it.
 *
 * `batchKey` separates changes that must not share a commit subject; the
 * default groups everything for one repository.
 */
export function enqueueCanonicalTrackedChange({
  projectRoot,
  paths = [],
  message,
  mutate,
  batchKey = 'default',
  ...publication
} = {}) {
  if (!projectRoot) throw new TypeError('enqueueCanonicalTrackedChange: projectRoot is required');
  if (typeof mutate !== 'function') throw new TypeError('enqueueCanonicalTrackedChange: mutate is required');
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError('enqueueCanonicalTrackedChange: paths is required');
  if (!String(message || '').trim()) throw new TypeError('enqueueCanonicalTrackedChange: message is required');

  const key = `${join(String(projectRoot))}|${batchKey}`;
  let state = _pendingCanonicalBatches.get(key);
  if (!state) {
    state = { items: [], publication: { projectRoot, ...publication }, draining: null };
    _pendingCanonicalBatches.set(key, state);
  } else {
    // The newest caller's policy/runner wins for the turn it joins; they are the
    // same project's configuration in every production caller.
    state.publication = { projectRoot, ...publication };
  }
  const settled = new Promise((resolve, reject) => {
    state.items.push({ paths, message, mutate, resolve, reject, error: null });
  });
  if (!state.draining) {
    state.draining = drainCanonicalBatch(key, state).catch(() => { /* per-item settlement already reported */ });
  }
  return settled;
}

/** Test seam: wait for every in-flight batch drain to settle. */
export async function awaitCanonicalBatchDrain() {
  const drains = [..._pendingCanonicalBatches.values()].map(state => state.draining).filter(Boolean);
  await Promise.allSettled(drains);
}
