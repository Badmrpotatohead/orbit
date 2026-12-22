import { execFileSync } from './instrumented-child-process.js';

import { notifySalvageRefChanged } from './salvage-ref-events.js';
import { isOrbitWorktreeScaffoldPath, ORBIT_WORKTREE_SCAFFOLD_PATHS } from './worktree-scaffold-paths.js';

const ZERO_OID = '0000000000000000000000000000000000000000';

// Backward-compatible Set view for recovery callers. Its source is the same
// declarations the rule-file and owner-marker writers consume.
export const RECOVERY_SCAFFOLDING_PATHS = new Set(ORBIT_WORKTREE_SCAFFOLD_PATHS);

function git(projectRoot, args, options = {}) {
  try {
    return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options });
  } catch (error) {
    const detail = error?.stderr?.toString() || error?.message || 'git command failed';
    throw new Error(detail.trim());
  }
}

function nonScaffolding(paths) {
  return [...new Set(paths.map(path => String(path).replace(/\\/g, '/')).filter(path => path && !isOrbitWorktreeScaffoldPath(path)))].sort();
}

function recoveryBase(projectRoot, ref) {
  return git(projectRoot, ['rev-parse', '--verify', `${ref}^1^{commit}`]).trim().toLowerCase();
}

function parkRecoveryRef(projectRoot, queueRowId, recovery, {
  now = () => new Date(),
  notify = null,
} = {}) {
  const headCommit = git(projectRoot, ['rev-parse', '--verify', 'HEAD^{commit}']).trim().toLowerCase();
  const baseCommit = recovery.baseCommit || recoveryBase(projectRoot, recovery.ref);
  const stale = headCommit !== baseCommit;

  const ahead = Number(git(projectRoot, ['rev-list', '--count', `${baseCommit}..${headCommit}`])) || 0;
  const behind = Number(git(projectRoot, ['rev-list', '--count', `${headCommit}..${baseCommit}`])) || 0;
  const timestamp = now().toISOString().replace(/[:.]/g, '-');
  const prefix = `refs/salvage/recovery-q${Number(queueRowId)}-${timestamp}`;
  let refName = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? prefix : `${prefix}-${attempt + 1}`;
    try {
      git(projectRoot, ['update-ref', candidate, recovery.commit, ZERO_OID]);
      refName = candidate;
      break;
    } catch {
      try { git(projectRoot, ['rev-parse', '--verify', candidate]); }
      catch { throw new Error(`could not park stale recovery overlay at ${candidate}`); }
    }
  }
  if (!refName) throw new Error(`could not allocate a salvage ref under ${prefix}`);
  notifySalvageRefChanged(projectRoot);

  const result = {
    ok: false,
    code: stale ? 'STALE_OVERLAY_PARKED' : 'RECOVERY_REF_PARKED',
    apply: false,
    stale,
    parked: true,
    refName,
    sourceRef: recovery.ref,
    overlayCommit: recovery.commit,
    baseCommit,
    headCommit,
    ahead,
    behind,
    recovery,
    operatorAction: {
      kind: 'cherry-pick',
      command: `git cherry-pick ${refName}`,
      refName,
      baseCommit,
      overlayCommit: recovery.commit,
    },
    error: stale
      ? `Recovery overlay was captured at ${baseCommit.slice(0, 12)} but HEAD is ${headCommit.slice(0, 12)}; it was parked without being applied. Recover explicitly with: git cherry-pick ${refName}`
      : `Recovery work was parked without touching the index. Recover explicitly with: git cherry-pick ${refName}`,
  };
  try { notify?.(result); } catch { /* notification failure must never permit an automated apply */ }
  return result;
}

export function listRecoveryRefs(projectRoot, queueRowId) {
  const prefix = `refs/orbit/recovery/q${Number(queueRowId)}/`;
  // Do not use git log --all: refs/orbit/* is not included by --all.
  return git(projectRoot, ['for-each-ref', '--format=%(refname)', prefix]).trim().split(/\r?\n/).filter(Boolean);
}

export function inspectRecoveryRef(projectRoot, queueRowId) {
  const refs = listRecoveryRefs(projectRoot, queueRowId);
  const candidates = refs.map(ref => {
    const baseCommit = recoveryBase(projectRoot, ref);
    const commit = git(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`]).trim().toLowerCase();
    // A recovery ref carries only its own base-to-result delta. Comparing it to
    // current HEAD launders every later canonical commit into a reverse overlay.
    const paths = nonScaffolding(git(projectRoot, ['diff', '--name-only', baseCommit, commit, '--']).trim().split(/\r?\n/).filter(Boolean));
    if (!paths.length) return null;
    const numstat = git(projectRoot, ['diff', '--numstat', baseCommit, commit, '--', ...paths]).trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [added, deleted, path] = line.split('\t');
      return { path, added: added === '-' ? null : Number(added), deleted: deleted === '-' ? null : Number(deleted) };
    });
    return { ref, commit, baseCommit, paths, diffstat: numstat };
  }).filter(Boolean);
  return candidates.at(-1) || null;
}

export function applyRecoveryRef(projectRoot, queueRowId, options = {}) {
  const recovery = inspectRecoveryRef(projectRoot, queueRowId);
  if (!recovery) return { ok: false, code: 'NO_RECOVERABLE_WORK', error: 'No recoverable work exists for this run.' };
  // Recovery is a finalization/cleanup concern. It may preserve and explain
  // work, but it must never stage into the canonical checkout. Cherry-picking
  // the one-parent parked commit is the explicit operator action and naturally
  // applies only the overlay's real base-to-result delta.
  return parkRecoveryRef(projectRoot, queueRowId, recovery, options);
}
