import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { notifySalvageRefChanged } from './salvage-ref-events.js';

const ZERO_OID = '0000000000000000000000000000000000000000';
const COMMIT_ID_RE = /^[0-9a-f]{40,64}$/;

function cleanSegment(value, fallback) {
  return String(value || fallback).replace(/[^A-Za-z0-9._-]/g, '-');
}

function status(result) {
  return Number.isInteger(result?.status) ? result.status : (Number.isInteger(result?.exitCode) ? result.exitCode : -1);
}

function text(result, key = 'stdout') {
  return Buffer.isBuffer(result?.[key]) ? result[key].toString('utf8') : String(result?.[key] || '');
}

function salvageRefPrefix(namespace, nowIso) {
  return `refs/salvage/${cleanSegment(namespace, 'recovery')}-${String(nowIso).replace(/[:.]/g, '-')}`;
}

function operatorAction(refName) {
  return { kind: 'cherry-pick', command: `git cherry-pick ${refName}`, refName };
}

function parkablePaths(paths) {
  return [...new Set((paths || []).map(path => String(path).replace(/\\/g, '/')).filter(Boolean))];
}

/**
 * Allocate the next free refs/salvage/<namespace>-<stamp> name and point it at
 * `commit`. Every park in this module ends here, so the ref namespace, the
 * no-overwrite CAS, and the cache notification exist once.
 */
async function allocateSalvageRef({ root, runGit, namespace, nowIso, commit }) {
  const prefix = salvageRefPrefix(namespace, nowIso);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const refName = attempt === 0 ? prefix : `${prefix}-${attempt + 1}`;
    // update-ref does not consult the alternate index; omit it for clarity.
    const parked = await runGit(['update-ref', refName, commit, ZERO_OID], {
      cwd: root, timeoutMs: 10_000, timeout: 10_000, env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    if (status(parked) === 0) {
      notifySalvageRefChanged(root);
      return refName;
    }
  }
  return null;
}

/**
 * Build a parked commit from HEAD plus live worktree paths using an isolated
 * temporary index. The canonical checkout's index is never opened for write.
 *
 * #7620 — `includeTip` parks a commit that is NOT reachable from the canonical
 * ref when the worktree has no dirty paths to overlay: a run whose process died
 * after committing everything leaves a clean tree, and the only copy of its work
 * is the tip itself. Without it a caller had to skip parking entirely, and the
 * commits became unreachable as soon as the run branch was retired.
 */
export async function parkWorktreePaths({
  projectRoot,
  paths,
  runGit,
  namespace = 'recovery',
  message = 'Orbit parked worktree recovery',
  now = () => new Date().toISOString(),
  includeTip = false,
  baseCommit: explicitBaseCommit = null,
} = {}) {
  const root = resolve(projectRoot || '');
  const wanted = parkablePaths(paths);
  if (!root || (!wanted.length && includeTip !== true) || typeof runGit !== 'function') {
    return { ok: false, reason: 'missing-parking-context' };
  }
  const nowIso = String(now());
  if (!wanted.length) {
    // Tip-only park. The worktree is clean, so there is no overlay to build and
    // no index to open: a ref pointing at the commit IS the durable copy, and
    // the history it carries is exactly what the canonical ref does not contain.
    const tip = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: root, timeoutMs: 30_000, timeout: 30_000, env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    if (status(tip) !== 0) return { ok: false, reason: 'head-unreadable', error: text(tip, 'stderr') };
    const tipCommit = text(tip).trim().toLowerCase();
    if (!COMMIT_ID_RE.test(tipCommit)) return { ok: false, reason: 'head-unreadable', error: tipCommit };
    const tipRef = await allocateSalvageRef({ root, runGit, namespace, nowIso, commit: tipCommit });
    if (!tipRef) return { ok: false, reason: 'park-ref-failed' };
    return {
      ok: true,
      refName: tipRef,
      commit: tipCommit,
      baseCommit: tipCommit,
      paths: [],
      tipOnly: true,
      operatorAction: operatorAction(tipRef),
    };
  }
  const scratchRoot = join(root, '.orbit', 'tmp');
  const scratchRootExisted = existsSync(scratchRoot);
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'parked-ref-'));
  const indexPath = join(scratch, 'index');
  const git = async (args, options = {}) => runGit(args, {
    cwd: root,
    timeoutMs: options.timeoutMs || 30_000,
    timeout: options.timeoutMs || 30_000,
    env: { ...(options.env || {}), GIT_INDEX_FILE: indexPath, GIT_OPTIONAL_LOCKS: '0' },
    input: options.input,
  });
  try {
    const base = await git(['rev-parse', '--verify', `${explicitBaseCommit || 'HEAD'}^{commit}`]);
    if (status(base) !== 0) return { ok: false, reason: 'head-unreadable', error: text(base, 'stderr') };
    const baseCommit = text(base).trim().toLowerCase();
    const readTree = await git(['read-tree', baseCommit]);
    if (status(readTree) !== 0) return { ok: false, reason: 'temporary-index-init-failed', error: text(readTree, 'stderr') };
    // A partial content sweep can leave thousands of long paths. Passing them
    // in argv exceeds Windows' process command-line limit before Git starts.
    // Keep exact filenames (including pathspec metacharacters) in a NUL list.
    const pathspecPath = join(scratch, 'paths');
    writeFileSync(pathspecPath, wanted.join('\0') + '\0', 'utf8');
    const add = await git(['add', '-A', '--pathspec-file-nul', `--pathspec-from-file=${pathspecPath}`], {
      env: { GIT_LITERAL_PATHSPECS: '1' },
    });
    if (status(add) !== 0) return { ok: false, reason: 'temporary-index-add-failed', error: text(add, 'stderr') };
    const tree = await git(['write-tree']);
    if (status(tree) !== 0) return { ok: false, reason: 'park-tree-failed', error: text(tree, 'stderr') };
    const commit = await git(['commit-tree', text(tree).trim(), '-p', baseCommit, '-m', message]);
    if (status(commit) !== 0) return { ok: false, reason: 'park-commit-failed', error: text(commit, 'stderr') };
    const parkedCommit = text(commit).trim().toLowerCase();
    const refName = await allocateSalvageRef({ root, runGit, namespace, nowIso, commit: parkedCommit });
    if (!refName) return { ok: false, reason: 'park-ref-failed' };
    return {
      ok: true,
      refName,
      commit: parkedCommit,
      baseCommit,
      paths: wanted,
      operatorAction: operatorAction(refName),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    // Do not leave a newly-created empty scratch root behind: pool reuse
    // correctly requires a proven terminal owner before deleting scratch.
    if (!scratchRootExisted) {
      try { rmdirSync(scratchRoot); } catch { /* preserve any concurrent files */ }
    }
  }
}
