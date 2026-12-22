const DEFAULT_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 120_000;

function resultCode(result) {
  if (typeof result?.code === 'number') return result.code;
  if (typeof result?.status === 'number') return result.status;
  if (result?.ok === true) return 0;
  return -1;
}

function diagnostic(result) {
  return [result?.stderr, result?.stdout]
    .map(value => String(value || '').trim())
    .filter(Boolean)
    .join('\n');
}

export class ShipGroupGitError extends Error {
  constructor(message, { stage = 'ship-git', result = null, code = 'SHIP_GIT_FAILED' } = {}) {
    const gitDetail = diagnostic(result);
    super(gitDetail ? `${message}: ${gitDetail}` : message);
    this.name = 'ShipGroupGitError';
    this.code = code;
    this.stage = stage;
    this.gitResult = result;
    this.operatorVisible = true;
  }
}

export function formatShipGitOperatorFailure(error) {
  const detail = String(error?.message || error || 'unknown Git failure').trim();
  return `Ship publication failed during ${error?.stage || 'ship-git'}: ${detail}`;
}

export function formatShipIntegrationRequired({ shipBranch, version, error } = {}) {
  const branch = String(shipBranch || 'the ship branch');
  const release = String(version || 'this version');
  return `${formatShipGitOperatorFailure(error)} Integration is still required: ${branch} is not integrated into the configured default branch, so version ${release} is not fully shipped.`;
}

function configuredBranchRef(project) {
  const raw = String(project?.gitPublish?.branch || '').trim();
  if (!raw) {
    throw new ShipGroupGitError('gitPublish.branch is required; Orbit will not guess the canonical branch', {
      stage: 'resolve-canonical-ref',
      code: 'SHIP_CANONICAL_REF_UNSET',
    });
  }
  if (raw.startsWith('refs/') && !raw.startsWith('refs/heads/')) {
    throw new ShipGroupGitError(`gitPublish.branch must name a local branch, received ${raw}`, {
      stage: 'resolve-canonical-ref',
      code: 'SHIP_CANONICAL_REF_INVALID',
    });
  }
  const branch = raw.replace(/^refs\/heads\//, '');
  return { branch, ref: `refs/heads/${branch}` };
}

function worktreeHasBranch(output, ref) {
  return String(output || '')
    .split(/\r?\n/)
    .some(line => line === `branch ${ref}`);
}

/**
 * Coordinate the Git half of a completed ship group without moving HEAD.
 * The configured canonical branch is advanced with update-ref CAS only after
 * the ship branch is proven to be a fast-forward. The source branch is removed
 * only after merge, tag, and remote publication are confirmed, and never while
 * it remains attached to a worktree.
 */
export async function coordinateShipGroupGit({
  projectRoot,
  project,
  shipBranch,
  version,
  allSucceeded,
  runGit,
} = {}) {
  if (!allSucceeded) {
    return { ok: true, published: false, branchDeleted: false, reason: 'ship-group-partial' };
  }
  if (!String(projectRoot || '').trim() || typeof runGit !== 'function') {
    throw new ShipGroupGitError('ship publication requires a project root and Git runner', {
      stage: 'validate-input',
      code: 'SHIP_GIT_INPUT_INVALID',
    });
  }

  const sourceBranch = String(shipBranch || '').trim().replace(/^refs\/heads\//, '');
  const releaseVersion = String(version || '').trim();
  if (!sourceBranch || !releaseVersion) {
    throw new ShipGroupGitError('ship publication requires shipBranch and version', {
      stage: 'validate-input',
      code: 'SHIP_GIT_INPUT_INVALID',
    });
  }
  const sourceRef = `refs/heads/${sourceBranch}`;
  const canonical = configuredBranchRef(project);
  const workspaceBranch = String(project?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  if (workspaceBranch && sourceBranch === workspaceBranch) {
    throw new ShipGroupGitError(`refusing to promote the reserved workspace branch ${sourceBranch}`, {
      stage: 'resolve-ship-ref', code: 'SHIP_WORKSPACE_BRANCH_RESERVED',
    });
  }
  if (canonical.ref === sourceRef) {
    throw new ShipGroupGitError('the ship branch cannot also be the configured canonical branch', {
      stage: 'validate-input',
      code: 'SHIP_GIT_INPUT_INVALID',
    });
  }
  const remote = String(project?.gitPublish?.remote || '').trim() || 'origin';
  const tagName = `v${releaseVersion}`;
  const tagRef = `refs/tags/${tagName}`;

  const run = async (args, stage, { timeoutMs = DEFAULT_TIMEOUT_MS, allowCodes = [0] } = {}) => {
    let result;
    try {
      result = await runGit(args, stage, timeoutMs, projectRoot);
    } catch (error) {
      throw new ShipGroupGitError(`git ${args.join(' ')} could not run`, {
        stage,
        result: { code: -1, stderr: error?.message || String(error) },
      });
    }
    const code = resultCode(result);
    if (!allowCodes.includes(code)) {
      throw new ShipGroupGitError(`git ${args.join(' ')} failed with exit ${code}`, { stage, result });
    }
    return { ...result, code };
  };

  await run(['check-ref-format', '--branch', canonical.branch], 'validate-canonical-ref');
  await run(['check-ref-format', '--branch', sourceBranch], 'validate-ship-ref');
  await run(['check-ref-format', tagRef], 'validate-tag-ref');

  const status = await run(
    ['status', '--porcelain=v1', '--untracked-files=all'],
    'canonical-status',
  );
  const dirty = String(status.stdout || '').trim();
  if (dirty) {
    throw new ShipGroupGitError(`canonical checkout is dirty; refusing ship publication\n${dirty}`, {
      stage: 'canonical-status',
      code: 'SHIP_CANONICAL_DIRTY',
    });
  }

  const initialWorktrees = await run(
    ['worktree', 'list', '--porcelain'],
    'inspect-canonical-attachment',
  );
  if (worktreeHasBranch(initialWorktrees.stdout, canonical.ref)) {
    throw new ShipGroupGitError(`configured canonical ref ${canonical.ref} is attached to a worktree; refusing a ref-only update`, {
      stage: 'inspect-canonical-attachment',
      code: 'SHIP_CANONICAL_REF_ATTACHED',
    });
  }

  const canonicalTipResult = await run(
    ['rev-parse', '--verify', `${canonical.ref}^{commit}`],
    'resolve-canonical-tip',
  );
  const sourceTipResult = await run(
    ['rev-parse', '--verify', `${sourceRef}^{commit}`],
    'resolve-ship-tip',
  );
  const canonicalTip = String(canonicalTipResult.stdout || '').trim().toLowerCase();
  const sourceTip = String(sourceTipResult.stdout || '').trim().toLowerCase();

  await run(
    ['merge-base', '--is-ancestor', canonicalTip, sourceTip],
    'verify-fast-forward',
  );
  await run(
    ['update-ref', canonical.ref, sourceTip, canonicalTip],
    'merge-canonical-ref',
  );
  const mergedTipResult = await run(
    ['rev-parse', '--verify', `${canonical.ref}^{commit}`],
    'confirm-merge',
  );
  const mergedTip = String(mergedTipResult.stdout || '').trim().toLowerCase();
  if (mergedTip !== sourceTip) {
    throw new ShipGroupGitError(`configured canonical ref did not land on ${sourceTip}`, {
      stage: 'confirm-merge',
      code: 'SHIP_MERGE_UNCONFIRMED',
    });
  }

  const existingTag = await run(
    ['rev-parse', '--verify', '--quiet', `${tagRef}^{commit}`],
    'inspect-tag',
    { allowCodes: [0, 1] },
  );
  if (existingTag.code === 0) {
    if (String(existingTag.stdout || '').trim().toLowerCase() !== sourceTip) {
      throw new ShipGroupGitError(`${tagRef} already exists at a different commit`, {
        stage: 'create-tag',
        code: 'SHIP_TAG_CONFLICT',
      });
    }
  } else {
    await run(['tag', tagName, sourceTip], 'create-tag');
  }

  await run(
    ['push', remote, `${sourceTip}:${canonical.ref}`, `${tagRef}:${tagRef}`],
    'push',
    { timeoutMs: PUSH_TIMEOUT_MS },
  );

  const worktrees = await run(
    ['worktree', 'list', '--porcelain'],
    'inspect-worktrees',
  );
  let branchDeleted = false;
  if (!worktreeHasBranch(worktrees.stdout, sourceRef)) {
    const confirmedBeforeDelete = await run(
      ['rev-parse', '--verify', `${canonical.ref}^{commit}`],
      'confirm-merge-before-delete',
    );
    if (String(confirmedBeforeDelete.stdout || '').trim().toLowerCase() !== sourceTip) {
      throw new ShipGroupGitError('configured canonical ref moved before ship-branch cleanup', {
        stage: 'confirm-merge-before-delete',
        code: 'SHIP_MERGE_UNCONFIRMED',
      });
    }
    await run(['update-ref', '-d', sourceRef, sourceTip], 'delete-ship-ref');
    branchDeleted = true;
  }

  return {
    ok: true,
    published: true,
    canonicalBranch: canonical.branch,
    canonicalRef: canonical.ref,
    commit: sourceTip,
    tag: tagName,
    remote,
    branchDeleted,
  };
}
