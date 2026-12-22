// Recovery for commits Orbit HELD because another run owned the same file.
//
// The guard is correct to refuse the commit. The important invariant after that
// refusal is that the held run's bytes must no longer remain in the shared
// checkout. We preserve the exact staged tree behind a private git ref and a
// .orbit/salvage manifest/patch, then restore only worktree paths whose bytes
// still exactly match the held tree. If another run has already replaced a path,
// we leave those newer bytes alone.
//
// The #1035/#1037 anti-clobber rule remains absolute:
//   * unchanged baseline -> commit the parked tree
//   * moved baseline     -> re-run the prompt against current HEAD
// Parked bytes are never applied after a moved baseline.

import { withRunTrailer } from './orbit-run-trailer.js';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from './instrumented-child-process.js';
import { dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';

export const HELD_RETRY_REASONS = Object.freeze({
  STILL_HELD: 'still-held',
  NO_HELD_PATHS: 'no-held-paths',
  BASELINE_MOVED: 'baseline-moved',
  NOTHING_TO_COMMIT: 'nothing-to-commit',
  READY: 'ready',
  REDISPATCH: 'redispatch',
  RETRY_CAP_REACHED: 'retry-cap-reached',
});

export const HELD_COMMIT_RETRY_CAP = 3;

function normalizePaths(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(value => String(value?.path ?? value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(path => path && path !== '.' && !path.startsWith('../') && !path.includes('/../')))];
}

function defaultGit(repositoryRoot, args, { input = undefined, env = {}, binary = false } = {}) {
  const childEnv = { ...process.env, ...env };
  if (!Object.prototype.hasOwnProperty.call(env, 'GIT_INDEX_FILE')) delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', args, {
    cwd: repositoryRoot,
    input,
    env: childEnv,
    encoding: binary ? null : 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: binary ? (result.stdout || Buffer.alloc(0)) : String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function safePath(repositoryRoot, path) {
  const root = resolve(repositoryRoot);
  const target = resolve(root, path);
  if (target === root || (!target.startsWith(`${root}/`) && !target.startsWith(`${root}\\`))) {
    throw new Error(`Held-commit path escapes repository: ${path}`);
  }
  return target;
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* inherited ACLs on Windows */ }
  renameSync(temp, path);
}

function ensureSalvageIgnored(repositoryRoot, io) {
  const gitPath = io.git(['rev-parse', '--git-path', 'info/exclude']);
  if (!gitPath?.ok) return false;
  const rawPath = String(gitPath.stdout || '').trim();
  if (!rawPath) return false;
  const excludePath = resolve(repositoryRoot, rawPath);
  const marker = '.orbit/salvage/commit-held/';
  let current = '';
  try { current = readFileSync(excludePath, 'utf8'); } catch { current = ''; }
  if (current.split(/\r?\n/).includes(marker)) return true;
  mkdirSync(dirname(excludePath), { recursive: true });
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  writeFileSync(excludePath, `${current}${prefix}${marker}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}

function treeEntry(io, treeish, path) {
  const result = io.git(['ls-tree', '-z', treeish, '--', path]);
  if (!result?.ok || !result.stdout) return null;
  const match = String(result.stdout).replace(/\0+$/, '').match(/^(\d{6})\s+\w+\s+([0-9a-f]{40,64})\t/);
  return match ? { mode: match[1], blob: match[2] } : null;
}

function worktreeMatchesEntry(repositoryRoot, io, path, expected) {
  const target = safePath(repositoryRoot, path);
  if (!expected) return !existsSync(target);
  if (!existsSync(target)) return false;
  let mode = '100644';
  try {
    const stat = statSync(target);
    if (stat.isSymbolicLink()) mode = '120000';
    else if (stat.isDirectory()) return false;
    else if ((stat.mode & 0o111) !== 0) mode = '100755';
  } catch {
    return false;
  }
  const hash = io.git(['hash-object', `--path=${path}`, '--', path]);
  return !!hash?.ok && String(hash.stdout || '').trim() === expected.blob
    && (expected.mode === mode || (expected.mode === '100644' && mode === '100755'));
}

function committedHeadContentProtection(repositoryRoot, io, path, replacementEntry) {
  const headEntry = treeEntry(io, 'HEAD', path);
  if (!headEntry || !worktreeMatchesEntry(repositoryRoot, io, path, headEntry)) return null;
  if (replacementEntry?.blob === headEntry.blob && replacementEntry?.mode === headEntry.mode) return null;
  return { path, headEntry };
}

function removeParkedOnlyPath(repositoryRoot, io, path, log = () => {}) {
  const protectedContent = committedHeadContentProtection(repositoryRoot, io, path, null);
  if (protectedContent) {
    log(`[commit-held] STALE CLEANUP PLAN ABORTED: refusing to delete ${path}; its current worktree content matches HEAD (${protectedContent.headEntry.blob.slice(0, 12)}) and is committed history`);
    return {
      ok: false,
      reason: 'committed-head-content-protected',
      staleCleanupAborted: true,
      ...protectedContent,
    };
  }
  const target = safePath(repositoryRoot, path);
  rmSync(target, { recursive: true, force: true });
  let parent = dirname(target);
  const root = resolve(repositoryRoot);
  while (parent !== root && parent.startsWith(root)) {
    try {
      rmSync(parent, { recursive: false });
      parent = dirname(parent);
    } catch {
      break;
    }
  }
  return { ok: true };
}

function restoreExactTreeEntry(repositoryRoot, io, treeish, path, entry, log = () => {}) {
  if (!entry) {
    return removeParkedOnlyPath(repositoryRoot, io, path, log);
  }
  const protectedContent = committedHeadContentProtection(repositoryRoot, io, path, entry);
  if (protectedContent) {
    log(`[commit-held] STALE CLEANUP PLAN ABORTED: refusing to replace ${path}; its current worktree content matches HEAD (${protectedContent.headEntry.blob.slice(0, 12)}) and is committed history`);
    return {
      ok: false,
      reason: 'committed-head-content-protected',
      staleCleanupAborted: true,
      ...protectedContent,
    };
  }
  if (entry.mode === '120000') {
    return io.git(['restore', '--source', treeish, '--worktree', '--', path]);
  }
  const blob = io.git(['cat-file', 'blob', entry.blob], { binary: true });
  if (!blob?.ok) return blob || { ok: false, stderr: 'tree blob could not be read' };
  const target = safePath(repositoryRoot, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, blob.stdout);
  try { chmodSync(target, entry.mode === '100755' ? 0o755 : 0o644); } catch { /* Windows ACLs */ }
  return { ok: true };
}

/**
 * Preserve a held run without leaving its work in the shared checkout.
 *
 * The source tree is the protected run's isolated staged index tree. Creating a
 * commit with `commit-tree` and moving a private ref does not touch HEAD, the
 * shared index, or worktree. A binary patch and manifest provide a stable,
 * human-readable recovery location even if stash numbering changes.
 */
export function parkHeldCommit({
  repositoryRoot,
  queueRowId,
  promptNumber,
  launchAttemptId = null,
  baseline,
  sourceTree,
  paths = [],
  ownerQueueRowIds = [],
  ownerPrompts = [],
  retryAttempt = 0,
  io = null,
  log = () => {},
} = {}) {
  const root = resolve(repositoryRoot || '.');
  const heldPaths = normalizePaths(paths);
  if (!queueRowId || !baseline || !sourceTree || !heldPaths.length) {
    return { parked: false, reason: 'parking-evidence-incomplete', paths: heldPaths };
  }
  const gitIo = io?.git
    ? io
    : { git: (args, options) => defaultGit(root, args, options) };
  const salvageDir = join(root, '.orbit', 'salvage', 'commit-held', `q${Number(queueRowId)}`);
  const manifestPath = join(salvageDir, `attempt-${Number(retryAttempt) || 0}.json`);
  const patchPath = join(salvageDir, `attempt-${Number(retryAttempt) || 0}.patch`);

  if (existsSync(manifestPath)) {
    try {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const refCheck = gitIo.git(['rev-parse', '--verify', `${existing.ref}^{commit}`]);
      if (existing?.parkedCommit && refCheck?.ok
        && String(refCheck.stdout || '').trim() === existing.parkedCommit) {
        return { parked: true, ...existing, manifestPath, patchPath, reused: true };
      }
    } catch { /* rebuild an incomplete/corrupt parking record */ }
  }

  const treeCheck = gitIo.git(['cat-file', '-e', `${sourceTree}^{tree}`]);
  const baseCheck = gitIo.git(['cat-file', '-e', `${baseline}^{commit}`]);
  if (!treeCheck?.ok || !baseCheck?.ok) {
    return { parked: false, reason: 'parking-git-object-missing', paths: heldPaths };
  }

  const actualDiff = gitIo.git(['diff', '--name-only', baseline, sourceTree, '--', ...heldPaths]);
  const parkedPaths = actualDiff?.ok
    ? normalizePaths(String(actualDiff.stdout || '').split(/\r?\n/))
    : [];
  if (!parkedPaths.length) return { parked: false, reason: HELD_RETRY_REASONS.NOTHING_TO_COMMIT, paths: heldPaths };

  const ref = `refs/orbit/held/q${Number(queueRowId)}/attempt-${Number(retryAttempt) || 0}`;
  const subject = `[orbit-held] Prompt #${promptNumber || queueRowId} q${Number(queueRowId)} attempt ${Number(retryAttempt) || 0}`;
  const commit = gitIo.git(['commit-tree', sourceTree, '-p', baseline, '-m', withRunTrailer(subject, launchAttemptId)]);
  const parkedCommit = String(commit?.stdout || '').trim();
  if (!commit?.ok || !/^[0-9a-f]{40,64}$/.test(parkedCommit)) {
    return { parked: false, reason: 'parking-commit-tree-failed', detail: commit?.stderr || null, paths: parkedPaths };
  }
  const updateRef = gitIo.git(['update-ref', ref, parkedCommit]);
  if (!updateRef?.ok) {
    return { parked: false, reason: 'parking-ref-failed', detail: updateRef?.stderr || null, paths: parkedPaths };
  }

  ensureSalvageIgnored(root, gitIo);
  mkdirSync(salvageDir, { recursive: true, mode: 0o700 });
  const patch = gitIo.git(['diff', '--binary', '--full-index', baseline, parkedCommit, '--', ...parkedPaths]);
  if (!patch?.ok) {
    return { parked: false, reason: 'parking-patch-failed', detail: patch?.stderr || null, paths: parkedPaths, ref, parkedCommit };
  }
  writeFileSync(patchPath, patch.stdout, { encoding: 'utf8', mode: 0o600 });

  const restoredPaths = [];
  const alreadyReplacedPaths = [];
  for (const path of parkedPaths) {
    const parkedEntry = treeEntry(gitIo, parkedCommit, path);
    if (!worktreeMatchesEntry(root, gitIo, path, parkedEntry)) {
      alreadyReplacedPaths.push(path);
      continue;
    }
    const baselineEntry = treeEntry(gitIo, baseline, path);
    const restore = restoreExactTreeEntry(root, gitIo, baseline, path, baselineEntry, log);
    if (!restore?.ok) {
      return {
        parked: false,
        reason: restore?.staleCleanupAborted ? 'stale-cleanup-plan-aborted' : 'parking-restore-failed',
        detail: restore?.stderr || null,
        paths: parkedPaths,
        restoredPaths,
        protectedPaths: restore?.path ? [restore.path] : [],
        staleCleanupAborted: restore?.staleCleanupAborted === true,
        ref,
        parkedCommit,
        patchPath,
      };
    }
    restoredPaths.push(path);
  }

  const record = {
    schemaVersion: 1,
    queueRowId: Number(queueRowId),
    promptNumber: String(promptNumber || queueRowId),
    retryAttempt: Number(retryAttempt) || 0,
    baseline,
    sourceTree,
    parkedCommit,
    ref,
    paths: parkedPaths,
    ownerQueueRowIds: [...new Set((ownerQueueRowIds || []).map(Number).filter(Number.isSafeInteger))],
    ownerPrompts: [...new Set((ownerPrompts || []).map(String).filter(Boolean))],
    restoredPaths,
    alreadyReplacedPaths,
    patchPath: relative(root, patchPath).replace(/\\/g, '/'),
    manifestPath: relative(root, manifestPath).replace(/\\/g, '/'),
    recoverable: true,
    parkedAt: new Date().toISOString(),
    status: 'parked',
  };
  atomicJson(manifestPath, record);
  log(`[commit-held] Prompt #${record.promptNumber} q${record.queueRowId}: parked ${parkedPaths.length} path(s) at ${record.manifestPath}; shared tree restored`);
  return { parked: true, ...record, manifestPath, patchPath };
}

/**
 * Decide how a parked held run resolves after its owner exits.
 */
export function planHeldCommitRetry({
  heldPaths = [],
  liveOwnedPaths = [],
  pathsCommittedSinceBase = [],
  dirtyPaths = [],
  parkedWork = null,
  retryAttempt = 0,
  retryCap = HELD_COMMIT_RETRY_CAP,
} = {}) {
  const held = normalizePaths(parkedWork?.paths?.length ? parkedWork.paths : heldPaths);
  if (!held.length) return { retry: false, reason: HELD_RETRY_REASONS.NO_HELD_PATHS, paths: [] };

  const live = normalizePaths(liveOwnedPaths).filter(path => held.includes(path));
  if (live.length) {
    return { retry: false, reason: HELD_RETRY_REASONS.STILL_HELD, paths: held, conflicts: live };
  }

  const moved = normalizePaths(pathsCommittedSinceBase).filter(path => held.includes(path));
  if (moved.length) {
    const capReached = Number(retryAttempt) >= Number(retryCap);
    return {
      retry: false,
      redispatch: !capReached,
      escalate: capReached,
      reason: capReached ? HELD_RETRY_REASONS.RETRY_CAP_REACHED : HELD_RETRY_REASONS.BASELINE_MOVED,
      action: capReached ? HELD_RETRY_REASONS.RETRY_CAP_REACHED : HELD_RETRY_REASONS.REDISPATCH,
      paths: held,
      conflicts: moved,
      parkedWork,
    };
  }

  if (parkedWork?.parkedCommit || parkedWork?.ref) {
    return { retry: true, reason: HELD_RETRY_REASONS.READY, paths: held, parkedWork };
  }

  const dirty = normalizePaths(dirtyPaths).filter(path => held.includes(path));
  if (!dirty.length) {
    return { retry: false, reason: HELD_RETRY_REASONS.NOTHING_TO_COMMIT, paths: held };
  }
  return { retry: true, reason: HELD_RETRY_REASONS.READY, paths: dirty };
}

/**
 * Commit parked work only after the caller proved the held paths did not move.
 * A temporary index is built from the configured canonical ref, then receives the parked patch.
 * The shared index and unrelated worktree files are never staged.
 */
export function completeParkedHeldCommit({
  plan,
  repositoryRoot,
  canonicalRef,
  promptNumber,
  launchAttemptId = null,
  description = '',
  io = null,
  log = () => {},
} = {}) {
  if (!plan?.retry || !plan?.parkedWork) return { committed: false, reason: plan?.reason || 'no-parked-plan' };
  const root = resolve(repositoryRoot || '.');
  const gitIo = io?.git
    ? io
    : { git: (args, options) => defaultGit(root, args, options) };
  const parked = plan.parkedWork;
  const parkedRef = parked.parkedCommit || parked.ref;
  const paths = normalizePaths(plan.paths);
  const patch = gitIo.git(['diff', '--binary', '--full-index', parked.baseline, parkedRef, '--', ...paths]);
  if (!patch?.ok || !String(patch.stdout || '').trim()) {
    return { committed: false, reason: HELD_RETRY_REASONS.NOTHING_TO_COMMIT };
  }

  const tempDir = join(root, '.orbit', 'tmp');
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const indexPath = join(tempDir, `held-index-q${parked.queueRowId || 'unknown'}-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const ref = String(canonicalRef || '').trim();
    if (!/^refs\/heads\/.+/.test(ref)) {
      return { committed: false, reason: 'canonical-head-unresolvable' };
    }
    const canonicalTip = gitIo.git(['rev-parse', '--verify', `${ref}^{commit}`]);
    const expectedHead = String(canonicalTip?.stdout || '').trim();
    if (!canonicalTip?.ok || !/^[0-9a-f]{40,64}$/.test(expectedHead)) {
      return { committed: false, reason: 'canonical-head-unresolvable', canonicalRef: ref };
    }
    const readTree = gitIo.git(['read-tree', expectedHead], { env });
    if (!readTree?.ok) return { committed: false, reason: 'index-init-failed', detail: readTree?.stderr || null };
    const apply = gitIo.git(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], { env, input: patch.stdout });
    if (!apply?.ok) return { committed: false, reason: 'parked-apply-failed', detail: apply?.stderr || null };
    const subject = `[held] Prompt #${promptNumber}${description ? ` — ${description}` : ''}`;
    const tree = gitIo.git(['write-tree'], { env });
    const treeHash = String(tree?.stdout || '').trim();
    if (!tree?.ok || !/^[0-9a-f]{40,64}$/.test(treeHash)) {
      return { committed: false, reason: 'write-tree-failed', detail: tree?.stderr || null };
    }
    const commit = gitIo.git(['commit-tree', treeHash, '-p', expectedHead, '-m', withRunTrailer(subject, launchAttemptId)]);
    const hash = String(commit?.stdout || '').trim();
    if (!commit?.ok || !/^[0-9a-f]{40,64}$/.test(hash)) {
      return { committed: false, reason: 'commit-tree-failed', detail: commit?.stderr || null };
    }
    // Publication keeps the compare-and-swap boundary while advancing a
    // checked-out canonical ref, index, and worktree together. Ref-only
    // publication here used to manufacture a reverse overlay for every path
    // outside this held commit.
    const publish = publishCanonicalCommit({
      projectRoot: root,
      canonicalRef: ref,
      newCommit: hash,
      expectedOldCommit: expectedHead,
      caller: `commit-held-retry:q${Number(parked.queueRowId) || 'unknown'}`,
      runGit: (_cwd, args, options) => gitIo.git(args, options),
    });
    if (!publish?.ok) {
      return {
        committed: false,
        reason: 'canonical-head-moved',
        detail: publish?.stderr || null,
        candidateCommit: hash,
        expectedHead,
      };
    }
    log(`[commit-held] Prompt #${promptNumber}: committed parked work ${hash?.slice(0, 8) || '(unknown)'} from ${parked.manifestPath || parked.ref}`);
    return { committed: true, commit: hash, paths, parkedWork: parked };
  } finally {
    rmSync(indexPath, { force: true });
  }
}

/**
 * Legacy in-tree completion retained for old artifacts written before parking
 * existed. New holds must use completeParkedHeldCommit.
 */
export function completeHeldCommit({ plan, promptNumber, description = '', io, log = () => {} } = {}) {
  if (!plan?.retry) return { committed: false, reason: plan?.reason || 'no-plan' };
  if (typeof io?.git !== 'function') return { committed: false, reason: 'io-unavailable' };
  const paths = normalizePaths(plan.paths);
  const subject = `[held] Prompt #${promptNumber}${description ? ` — ${description}` : ''}`;
  const operatorAction = {
    kind: 'manual-commit',
    command: `git add -- ${paths.join(' ')} && git commit -m ${JSON.stringify(subject)}`,
    paths,
  };
  log(`[commit-held] #${promptNumber}: legacy in-tree retry requires an explicit operator action; automated finalization left the index untouched`);
  return {
    committed: false,
    reason: 'legacy-index-write-disabled',
    paths,
    operatorAction,
  };
}
