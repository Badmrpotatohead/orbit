const SAFE_MERGE_MODE = 'pause-merge-resume';

function result(status, code, message, extra = {}) {
  return {
    ok: false,
    status,
    code,
    message,
    ...extra,
  };
}

function gitFailureDetail(command, gitResult) {
  const detail = String(gitResult?.stderr || gitResult?.stdout || '').trim();
  return detail ? `${command} failed: ${detail}` : `${command} failed with exit code ${gitResult?.code ?? 'unknown'}.`;
}

function isPullReady(pull) {
  return pull?.state === 'open' && pull?.draft !== true && pull?.mergeable === true;
}

/**
 * Freshly inspects a pull request and the live queue. The list endpoint cache is
 * deliberately not involved: both the first click and the confirmed mutation
 * call this function against GitHub's pull-detail endpoint.
 */
export async function inspectGuardedPullMerge({
  getPull,
  getActiveRunCount,
  getQueuePauseState,
  log = () => {},
}) {
  log('re-checking pull request mergeability');
  let pull;
  try {
    pull = await getPull();
  } catch (error) {
    const message = error?.message || 'GitHub could not re-check this pull request.';
    log(`mergeability re-check failed: ${message}`);
    return result(error?.code === 'AUTH_FAILED' ? 401 : 502, error?.code || 'API_ERROR', message);
  }

  if (pull?.state !== 'open') {
    log(`refused: pull request state is ${pull?.state || 'unknown'}`);
    return result(409, 'PULL_NOT_OPEN', 'This pull request is no longer open.', { pull });
  }
  if (pull?.draft === true) {
    log('refused: pull request is still a draft');
    return result(409, 'PULL_IS_DRAFT', 'Draft pull requests cannot be merged from Orbit.', { pull });
  }
  if (!isPullReady(pull)) {
    const state = pull?.mergeable_state || 'unknown';
    log(`refused: GitHub mergeable=${String(pull?.mergeable)} mergeable_state=${state}`);
    return result(
      409,
      'PULL_NOT_MERGEABLE',
      pull?.mergeable == null
        ? 'GitHub is still calculating whether this pull request can be merged. Refresh and try again.'
        : `GitHub reports this pull request is not mergeable (state: ${state}).`,
      { pull },
    );
  }

  let activeRuns;
  let queueState;
  try {
    activeRuns = Number(await getActiveRunCount()) || 0;
    queueState = await getQueuePauseState();
  } catch (error) {
    const message = `The live queue state could not be read: ${error?.message || error}`;
    log(`refused: ${message}`);
    return result(500, 'QUEUE_STATE_UNAVAILABLE', message, { pull });
  }

  log(`live queue inspected: active_runs=${activeRuns} paused=${queueState?.paused === true}`);
  return {
    ok: true,
    status: 200,
    pull,
    activeRuns,
    queuePaused: queueState?.paused === true,
    confirmationRequired: true,
    safeMode: SAFE_MERGE_MODE,
  };
}

/**
 * Performs the only supported merge path. It never rebases, force-pushes, or
 * resumes a queue after any failed local synchronization step.
 */
export async function performGuardedPullMerge({
  confirmed,
  mode,
  getPull,
  mergePull,
  getActiveRunCount,
  getQueuePauseState,
  setQueuePaused,
  validateBaseBranch,
  runGit,
  log = () => {},
}) {
  if (confirmed !== true) {
    log('confirmation required before any merge mutation');
    const readiness = await inspectGuardedPullMerge({
      getPull,
      getActiveRunCount,
      getQueuePauseState,
      log,
    });
    if (!readiness.ok) return readiness;
    return result(409, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required before merging.', {
      confirmation_required: true,
      pull: readiness.pull,
      activeRuns: readiness.activeRuns,
      queuePaused: readiness.queuePaused,
      safeMode: SAFE_MERGE_MODE,
    });
  }

  if (mode !== SAFE_MERGE_MODE) {
    log(`refused confirmed request with unsupported mode=${String(mode || '')}`);
    return result(
      409,
      'SAFE_MODE_REQUIRED',
      'Use the pause queue, merge, then resume path for this pull request.',
      { safeMode: SAFE_MERGE_MODE },
    );
  }

  // Re-check again after confirmation so stale dialog data can never authorize a merge.
  const readiness = await inspectGuardedPullMerge({
    getPull,
    getActiveRunCount,
    getQueuePauseState,
    log,
  });
  if (!readiness.ok) return readiness;

  const pull = readiness.pull;
  const baseRef = String(pull?.base_ref || '').trim();
  const branchValidation = await validateBaseBranch(baseRef);
  if (!branchValidation?.ok) {
    log(`refused: invalid base branch ${baseRef || '(empty)'}`);
    return result(409, 'INVALID_BASE_BRANCH', branchValidation?.error || 'The pull request base branch is invalid.');
  }

  const queueWasPaused = readiness.queuePaused;
  try {
    log('pausing queue before GitHub merge');
    await setQueuePaused(true);
  } catch (error) {
    const message = `The queue could not be paused: ${error?.message || error}`;
    log(`stopped before merge: ${message}`);
    return result(500, 'QUEUE_PAUSE_FAILED', message);
  }

  let remoteMerge;
  try {
    log('performing confirmed GitHub merge');
    remoteMerge = await mergePull();
  } catch (error) {
    const message = error?.message || 'GitHub rejected the merge request.';
    log(`GitHub merge failed; queue remains paused: ${message}`);
    return result(error?.code === 'AUTH_FAILED' ? 401 : 502, error?.code || 'GITHUB_MERGE_FAILED', message, {
      queuePaused: true,
      originMerged: false,
    });
  }

  if (remoteMerge?.merged !== true) {
    const message = remoteMerge?.message || 'GitHub did not merge the pull request.';
    log(`GitHub merge did not complete; queue remains paused: ${message}`);
    return result(409, 'GITHUB_MERGE_REJECTED', message, {
      queuePaused: true,
      originMerged: false,
    });
  }

  log(`GitHub merge completed at ${remoteMerge.sha || 'unknown commit'}; starting local fast-forward sync`);

  const fetchResult = await runGit(['fetch', 'origin', baseRef]);
  if (fetchResult?.code !== 0) {
    const message = gitFailureDetail(`git fetch origin ${baseRef}`, fetchResult);
    log(`local sync blocked after origin merge; queue remains paused: ${message}`);
    return result(409, 'LOCAL_FETCH_FAILED', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }
  log('local fetch completed');

  const statusResult = await runGit(['status', '--porcelain=v1', '--untracked-files=normal']);
  if (statusResult?.code !== 0) {
    const message = gitFailureDetail('git status --porcelain=v1', statusResult);
    log(`local sync blocked after origin merge; queue remains paused: ${message}`);
    return result(409, 'LOCAL_STATUS_FAILED', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }
  if (String(statusResult.stdout || '').trim()) {
    const message = 'Local working tree is dirty. Origin was merged, but Orbit did not modify, rebase, or force the local branch.';
    log(`local sync blocked after origin merge; queue remains paused: dirty working tree`);
    return result(409, 'LOCAL_DIRTY', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }
  log('local working tree is clean');

  const branchResult = await runGit(['branch', '--show-current']);
  if (branchResult?.code !== 0) {
    const message = gitFailureDetail('git branch --show-current', branchResult);
    log(`local sync blocked after origin merge; queue remains paused: ${message}`);
    return result(409, 'LOCAL_BRANCH_UNAVAILABLE', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }
  const currentBranch = String(branchResult.stdout || '').trim();
  if (currentBranch !== baseRef) {
    const message = `Local branch is "${currentBranch || 'detached HEAD'}", not the pull request base "${baseRef}". Origin was merged; switch branches and fast-forward manually.`;
    log(`local sync blocked after origin merge; queue remains paused: current_branch=${currentBranch || 'detached'} base=${baseRef}`);
    return result(409, 'LOCAL_BRANCH_MISMATCH', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }

  const ffResult = await runGit(['merge', '--ff-only', `origin/${baseRef}`]);
  if (ffResult?.code !== 0) {
    const message = `${gitFailureDetail(`git merge --ff-only origin/${baseRef}`, ffResult)} Orbit did not rebase or force the branch.`;
    log(`local sync blocked after origin merge; queue remains paused: ${message}`);
    return result(409, 'LOCAL_FAST_FORWARD_FAILED', message, {
      queuePaused: true,
      originMerged: true,
      mergeSha: remoteMerge.sha || null,
    });
  }
  log('local branch fast-forward completed');

  if (!queueWasPaused) {
    try {
      log('clean local sync confirmed; resuming queue');
      await setQueuePaused(false);
    } catch (error) {
      const message = `The merge and local fast-forward succeeded, but the queue could not be resumed: ${error?.message || error}`;
      log(`${message}; queue remains paused`);
      return result(500, 'QUEUE_RESUME_FAILED', message, {
        queuePaused: true,
        originMerged: true,
        localSynced: true,
        mergeSha: remoteMerge.sha || null,
      });
    }
  } else {
    log('queue was already paused before merge; preserving paused state');
  }

  return {
    ok: true,
    status: 200,
    merged: true,
    originMerged: true,
    localSynced: true,
    queuePaused: queueWasPaused,
    queueResumed: !queueWasPaused,
    activeRunsAtConfirmation: readiness.activeRuns,
    mergeSha: remoteMerge.sha || null,
    message: queueWasPaused
      ? 'Pull request merged and local branch fast-forwarded. The queue was already paused and remains paused.'
      : 'Pull request merged, local branch fast-forwarded, and queue resumed.',
  };
}

export { SAFE_MERGE_MODE };
