import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize, resolve, sep } from 'node:path';

import { defaultPublishRunGit } from './git-publish-state.js';
import { WINDOWS_CWD_DECISIONS } from './windows-publication-cwd-observer.js';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};
const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');

function normalizedRef(value, field) {
  const ref = String(value || '').trim();
  if (!ref.startsWith('refs/heads/')) throw new TypeError(`${field} must be a full refs/heads ref`);
  return ref;
}

function comparablePath(value) {
  const path = normalize(resolve(String(value || ''))).replaceAll(sep, '/').replace(/\/$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
}

function samePath(left, right) {
  return Boolean(left && right) && comparablePath(left) === comparablePath(right);
}

function migrationCommandDefault(cwd, args, options = {}) {
  const result = defaultPublishRunGit(cwd, args, {
    timeoutMs: Math.max(1, Number(options.timeout) || 20_000),
    retainFullOutput: true,
    trimOutput: options.trimOutput !== false,
  });
  return { ...result, ok: result?.ok ?? result?.status === 0 };
}

function runMigrationCommand(commandRunner, cwd, args, options = {}) {
  try { return commandRunner(cwd, args, options); } catch (error) {
    return { ok: false, stdout: '', stderr: error?.message || String(error), error };
  }
}

function parseNullList(value) {
  return String(value || '').split('\0').filter(Boolean).sort();
}

function parseWorktrees(value) {
  const records = [];
  let current = null;
  for (const line of String(value || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { path: line.slice(9), branch: null, head: null, detached: false };
    } else if (current && line.startsWith('branch ')) current.branch = line.slice(7);
    else if (current && line.startsWith('HEAD ')) current.head = line.slice(5).trim().toLowerCase();
    else if (current && line === 'detached') current.detached = true;
  }
  if (current) records.push(current);
  return records.sort((left, right) => comparablePath(left.path).localeCompare(comparablePath(right.path)));
}

function hashFiles(root, paths) {
  return paths.map(path => {
    const absolute = resolve(root, path);
    try {
      const stat = lstatSync(absolute);
      if (!stat.isFile() && !stat.isSymbolicLink()) return { path, kind: 'unsupported', hash: null };
      return { path, kind: stat.isSymbolicLink() ? 'symlink' : 'file', hash: digest(readFileSync(absolute)) };
    } catch (error) {
      return { path, kind: 'unreadable', hash: null, error: error?.code || error?.name || 'unknown' };
    }
  });
}

function repositorySnapshot({ repositoryRoot, runGit: commandRunner = migrationCommandDefault } = {}) {
  const root = resolve(String(repositoryRoot || ''));
  const commands = {
    head: runMigrationCommand(commandRunner, root, ['rev-parse', '--verify', 'HEAD']),
    branch: runMigrationCommand(commandRunner, root, ['symbolic-ref', '-q', 'HEAD']),
    status: runMigrationCommand(commandRunner, root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], { trimOutput: false }),
    index: runMigrationCommand(commandRunner, root, ['ls-files', '-s', '-z'], { trimOutput: false }),
    staged: runMigrationCommand(commandRunner, root, ['diff', '--binary', '--cached'], { trimOutput: false }),
    unstaged: runMigrationCommand(commandRunner, root, ['diff', '--binary'], { trimOutput: false }),
    untracked: runMigrationCommand(commandRunner, root, ['ls-files', '--others', '--exclude-standard', '-z'], { trimOutput: false }),
    ignored: runMigrationCommand(commandRunner, root, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { trimOutput: false }),
    worktrees: runMigrationCommand(commandRunner, root, ['worktree', 'list', '--porcelain'], { trimOutput: false }),
    commonDir: runMigrationCommand(commandRunner, root, ['rev-parse', '--git-common-dir']),
  };
  const failures = Object.entries(commands).filter(([, result]) => !result.ok).map(([name, result]) => ({ name, error: String(result.stderr || '').trim() || 'git-read-failed' }));
  const untrackedPaths = commands.untracked.ok ? parseNullList(commands.untracked.stdout) : [];
  const ignoredPaths = commands.ignored.ok ? parseNullList(commands.ignored.stdout) : [];
  const commonName = String(commands.commonDir.stdout || '').trim();
  let gitCommonDir = null;
  try {
    gitCommonDir = realpathSync.native(isAbsolute(commonName) ? commonName : resolve(root, commonName));
  } catch { /* named blocker is emitted from failures/unreadable common dir */ }
  return stableValue({
    repositoryRoot: root,
    gitCommonDir,
    head: commands.head.ok ? String(commands.head.stdout || '').trim().toLowerCase() : null,
    branch: commands.branch.ok ? String(commands.branch.stdout || '').trim() : null,
    statusHash: commands.status.ok ? digest(commands.status.stdout || '') : null,
    indexHash: commands.index.ok ? digest(commands.index.stdout || '') : null,
    stagedDiffHash: commands.staged.ok ? digest(commands.staged.stdout || '') : null,
    unstagedDiffHash: commands.unstaged.ok ? digest(commands.unstaged.stdout || '') : null,
    untrackedFiles: hashFiles(root, untrackedPaths),
    ignoredFiles: hashFiles(root, ignoredPaths),
    worktrees: commands.worktrees.ok ? parseWorktrees(commands.worktrees.stdout) : [],
    worktreeEnumerationComplete: commands.worktrees.ok,
    failures,
  });
}

function preservationModel(snapshot) {
  return stableValue({
    head: snapshot.head,
    statusHash: snapshot.statusHash,
    indexHash: snapshot.indexHash,
    stagedDiffHash: snapshot.stagedDiffHash,
    unstagedDiffHash: snapshot.unstagedDiffHash,
    untrackedFiles: snapshot.untrackedFiles,
    ignoredFiles: snapshot.ignoredFiles,
  });
}

function processProofEligible(processEvidence, repositoryRoot) {
  return processEvidence?.platformContract === 'windows-native-peb-current-directory-v1'
    && processEvidence?.complete === true
    && processEvidence?.decision === WINDOWS_CWD_DECISIONS.EXCLUDED
    && samePath(processEvidence?.workspacePath, repositoryRoot);
}

export async function planCanonicalRefOwnershipMigration({
  repositoryRoot,
  canonicalRef,
  workspaceBranch,
  processEvidence,
  runGit: commandRunner = migrationCommandDefault,
} = {}) {
  const root = resolve(String(repositoryRoot || ''));
  const canonical = normalizedRef(canonicalRef, 'canonicalRef');
  const workspace = normalizedRef(workspaceBranch, 'workspaceBranch');
  if (canonical === workspace) throw new TypeError('workspaceBranch must differ from canonicalRef');
  const before = repositorySnapshot({ repositoryRoot: root, runGit: commandRunner });
  const blockers = [];
  if (before.failures.length > 0 || !before.gitCommonDir) blockers.push({ code: 'migration-observation-incomplete', failures: before.failures });
  if (!FULL_COMMIT_RE.test(String(before.head || ''))) blockers.push({ code: 'canonical-head-unreadable' });
  if (!before.worktreeEnumerationComplete) blockers.push({ code: 'worktree-enumeration-failed' });
  const canonicalOwners = before.worktrees.filter(item => item.branch === canonical);
  const workspaceOwners = before.worktrees.filter(item => item.branch === workspace);
  if (canonicalOwners.length !== 1 || !samePath(canonicalOwners[0]?.path, root) || before.branch !== canonical) {
    blockers.push({ code: 'canonical-branch-identity-moved', expected: canonical, observedBranch: before.branch, owners: canonicalOwners });
  }
  if (workspaceOwners.length > 0 && !samePath(workspaceOwners[0]?.path, root)) {
    blockers.push({ code: 'workspace-branch-checked-out-elsewhere', owners: workspaceOwners });
  }
  const workspaceTip = runMigrationCommand(commandRunner, root, ['rev-parse', '--verify', `${workspace}^{commit}`]);
  if (workspaceTip.ok && String(workspaceTip.stdout || '').trim().toLowerCase() !== before.head) {
    blockers.push({ code: 'workspace-branch-identity-contradiction', expected: before.head, actual: String(workspaceTip.stdout || '').trim().toLowerCase() });
  }
  if (!processProofEligible(processEvidence, root)) {
    blockers.push({
      code: processEvidence?.decision === WINDOWS_CWD_DECISIONS.OCCUPIED ? 'canonical-checkout-process-owned' : 'canonical-checkout-process-proof-incomplete',
      processEvidence: stableValue(processEvidence || {}),
    });
  }
  const model = stableValue({
    schemaVersion: 1,
    readOnly: true,
    repositoryRoot: root,
    gitCommonDir: before.gitCommonDir,
    canonicalRef: canonical,
    workspaceBranch: workspace,
    expectedHead: before.head,
    beforeSnapshot: before,
    processEvidence: stableValue(processEvidence || {}),
    blockers,
    eligible: blockers.length === 0,
    worktreeEnumerationComplete: before.worktreeEnumerationComplete,
  });
  return { ...model, planId: `pcm_${digest(stableJson(model))}` };
}

export async function executeCanonicalRefOwnershipMigration({
  plan,
  processEvidence = plan?.processEvidence,
  runGit: commandRunner = migrationCommandDefault,
} = {}) {
  if (!plan?.planId || plan?.readOnly !== true || plan?.eligible !== true) {
    return { ok: false, paused: true, reason: 'eligible-read-only-migration-plan-required' };
  }
  if (!processProofEligible(processEvidence, plan.repositoryRoot)) {
    return { ok: false, paused: true, reason: 'fresh-canonical-process-proof-required' };
  }
  const current = repositorySnapshot({ repositoryRoot: plan.repositoryRoot, runGit: commandRunner });
  const currentPreservation = preservationModel(current);
  const plannedPreservation = preservationModel(plan.beforeSnapshot);
  const workspaces = current.worktrees.filter(item => item.branch === plan.workspaceBranch);
  const canonicalOwnersBefore = current.worktrees.filter(item => item.branch === plan.canonicalRef);

  if (current.branch === plan.workspaceBranch && current.head === plan.expectedHead) {
    const canonicalRefCheckedOut = current.worktrees.some(item => item.branch === plan.canonicalRef);
    const preserved = stableJson(currentPreservation) === stableJson(plannedPreservation);
    return {
      ok: preserved && !canonicalRefCheckedOut,
      replay: true,
      paused: !preserved || canonicalRefCheckedOut,
      preservationVerified: preserved,
      canonicalRefCheckedOut,
      beforeSnapshot: plan.beforeSnapshot,
      afterSnapshot: current,
      reason: preserved && !canonicalRefCheckedOut ? null : 'restart-reproof-failed',
    };
  }

  if (current.branch !== plan.canonicalRef || current.head !== plan.expectedHead
      || canonicalOwnersBefore.length !== 1 || !samePath(canonicalOwnersBefore[0]?.path, plan.repositoryRoot)
      || stableJson(currentPreservation) !== stableJson(plannedPreservation)) {
    return { ok: false, paused: true, reason: 'migration-plan-stale-or-checkout-changed', current };
  }
  if (workspaces.length > 0 && !samePath(workspaces[0]?.path, plan.repositoryRoot)) {
    return { ok: false, paused: true, reason: 'workspace-branch-checked-out-elsewhere', current };
  }

  const workspaceTip = runMigrationCommand(commandRunner, plan.repositoryRoot, ['rev-parse', '--verify', `${plan.workspaceBranch}^{commit}`]);
  if (!workspaceTip.ok) {
    const created = runMigrationCommand(commandRunner, plan.repositoryRoot, ['update-ref', plan.workspaceBranch, plan.expectedHead, '0'.repeat(40)]);
    if (!created.ok) return { ok: false, paused: true, reason: 'workspace-branch-create-failed', detail: created };
  } else if (String(workspaceTip.stdout || '').trim().toLowerCase() !== plan.expectedHead) {
    return { ok: false, paused: true, reason: 'workspace-branch-identity-contradiction' };
  }
  const moved = runMigrationCommand(commandRunner, plan.repositoryRoot, ['symbolic-ref', 'HEAD', plan.workspaceBranch]);
  if (!moved.ok) return { ok: false, paused: true, reason: 'canonical-head-release-failed', detail: moved };

  const after = repositorySnapshot({ repositoryRoot: plan.repositoryRoot, runGit: commandRunner });
  const preserved = stableJson(preservationModel(after)) === stableJson(plannedPreservation);
  const canonicalRefCheckedOut = after.worktrees.some(item => item.branch === plan.canonicalRef);
  const branchVerified = after.branch === plan.workspaceBranch && after.head === plan.expectedHead;
  return {
    ok: preserved && !canonicalRefCheckedOut && branchVerified,
    replay: false,
    paused: !preserved || canonicalRefCheckedOut || !branchVerified,
    preservationVerified: preserved,
    canonicalRefCheckedOut,
    branchVerified,
    beforeSnapshot: plan.beforeSnapshot,
    afterSnapshot: after,
    reason: preserved && !canonicalRefCheckedOut && branchVerified ? null : 'post-migration-proof-failed',
  };
}

export const _publicationCanonicalMigrationInternals = Object.freeze({
  parseWorktrees,
  preservationModel,
  repositorySnapshot,
});
