const VALID_COMMIT_RE = /^[0-9a-f]{7,40}$/i;

function resultStatus(result) {
  return Number(result?.status ?? result?.code ?? -1);
}

function resultOutput(result) {
  return `${result?.stderr || ''}\n${result?.stdout || ''}`.trim();
}

function firstOutputLine(result, fallback) {
  return resultOutput(result)
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || fallback;
}

export function isNoopGitPushOutput(resultOrText) {
  const text = typeof resultOrText === 'string' ? resultOrText : resultOutput(resultOrText);
  return /(?:^|\r?\n)\s*Everything up-to-date\.?\s*(?=\r?\n|$)/i.test(text)
    || /(?:^|\r?\n)=\t[^\r\n]*\t\[up to date\]\s*(?=\r?\n|$)/i.test(text);
}

export async function verifyRemoteBranchContainsCommit({
  commit,
  branch,
  remote = 'origin',
  runGit,
  timeoutMs = 5000,
} = {}) {
  const normalizedCommit = String(commit || '').trim();
  const normalizedBranch = String(branch || '').trim();
  const normalizedRemote = String(remote || 'origin').trim() || 'origin';
  const checkedAt = new Date().toISOString();
  if (!VALID_COMMIT_RE.test(normalizedCommit)) {
    return { confirmed: false, reason: 'invalid attributed commit hash', checkedAt };
  }
  if (!normalizedBranch || normalizedBranch === 'HEAD') {
    return { confirmed: false, reason: 'remote branch could not be determined', checkedAt };
  }
  if (typeof runGit !== 'function') {
    return { confirmed: false, reason: 'git runner unavailable', checkedAt };
  }

  const remoteRef = `refs/heads/${normalizedBranch}`;
  const deadline = Date.now() + Math.max(250, Number(timeoutMs) || 5000);
  const runBounded = async (args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: -1, stdout: '', stderr: 'remote verification timed out' };
    try {
      return await runGit(args, { timeout: Math.max(1, remaining) });
    } catch (err) {
      return { status: -1, stdout: '', stderr: err?.message || String(err) };
    }
  };

  const lsRemote = await runBounded(['ls-remote', '--exit-code', '--heads', normalizedRemote, remoteRef]);
  if (resultStatus(lsRemote) !== 0) {
    return {
      confirmed: false,
      commit: normalizedCommit,
      branch: normalizedBranch,
      remote: normalizedRemote,
      remoteRef: `${normalizedRemote}/${normalizedBranch}`,
      reason: firstOutputLine(lsRemote, `could not read ${normalizedRemote}/${normalizedBranch}`),
      checkedAt,
    };
  }

  const remoteLine = String(lsRemote.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .find(parts => parts[1] === remoteRef && /^[0-9a-f]{40}$/i.test(parts[0] || ''));
  if (!remoteLine) {
    return {
      confirmed: false,
      commit: normalizedCommit,
      branch: normalizedBranch,
      remote: normalizedRemote,
      remoteRef: `${normalizedRemote}/${normalizedBranch}`,
      reason: `${normalizedRemote}/${normalizedBranch} was not returned by git ls-remote`,
      checkedAt,
    };
  }

  let remoteTip = remoteLine[0];
  const tipExists = await runBounded(['cat-file', '-e', `${remoteTip}^{commit}`]);
  if (resultStatus(tipExists) !== 0) {
    const fetchResult = await runBounded(['fetch', '--quiet', '--no-tags', normalizedRemote, remoteRef]);
    if (resultStatus(fetchResult) !== 0) {
      return {
        confirmed: false,
        commit: normalizedCommit,
        branch: normalizedBranch,
        remote: normalizedRemote,
        remoteRef: `${normalizedRemote}/${normalizedBranch}`,
        remoteTip,
        reason: firstOutputLine(fetchResult, `could not fetch ${normalizedRemote}/${normalizedBranch} for containment verification`),
        checkedAt,
      };
    }
    const fetchedTip = await runBounded(['rev-parse', 'FETCH_HEAD']);
    if (resultStatus(fetchedTip) === 0 && /^[0-9a-f]{40}$/i.test(String(fetchedTip.stdout || '').trim())) {
      remoteTip = String(fetchedTip.stdout || '').trim();
    }
  }

  const ancestor = await runBounded(['merge-base', '--is-ancestor', normalizedCommit, remoteTip]);
  if (resultStatus(ancestor) === 0) {
    return {
      confirmed: true,
      commit: normalizedCommit,
      branch: normalizedBranch,
      remote: normalizedRemote,
      remoteRef: `${normalizedRemote}/${normalizedBranch}`,
      remoteTip,
      checkedAt,
    };
  }
  const ancestorStatus = resultStatus(ancestor);
  return {
    confirmed: false,
    commitAbsent: ancestorStatus === 1,
    commit: normalizedCommit,
    branch: normalizedBranch,
    remote: normalizedRemote,
    remoteRef: `${normalizedRemote}/${normalizedBranch}`,
    remoteTip,
    reason: ancestorStatus === 1
      ? `attributed commit ${normalizedCommit.slice(0, 12)} is not contained in ${normalizedRemote}/${normalizedBranch}`
      : firstOutputLine(ancestor, `could not compare the attributed commit with ${normalizedRemote}/${normalizedBranch}`),
    checkedAt,
  };
}

export async function finalizeSuccessfulPush({
  runGit,
  initialPushResult,
  attributedCommit = null,
  branch,
  remote = 'origin',
  remoteBranch = branch,
  noVerify = false,
  verificationTimeoutMs = 5000,
  correctivePushTimeoutMs = 15000,
} = {}) {
  if (resultStatus(initialPushResult) !== 0) {
    return {
      ok: false,
      status: 'failed',
      skipped: false,
      reason: firstOutputLine(initialPushResult, 'git push failed'),
      pushResult: initialPushResult,
    };
  }

  const noOp = isNoopGitPushOutput(initialPushResult);
  const normalizedCommit = String(attributedCommit || '').trim();
  if (!normalizedCommit || normalizedCommit.toLowerCase() === 'none') {
    return {
      ok: true,
      status: noOp ? 'already_up_to_date' : 'pushed',
      skipped: noOp,
      noOp,
      pushResult: initialPushResult,
      remoteConfirmation: null,
    };
  }

  let remoteConfirmation = await verifyRemoteBranchContainsCommit({
    commit: normalizedCommit,
    branch: remoteBranch,
    remote,
    runGit,
    timeoutMs: verificationTimeoutMs,
  });
  if (remoteConfirmation.confirmed) {
    return {
      ok: true,
      status: noOp ? 'already_up_to_date' : 'pushed',
      skipped: noOp,
      noOp,
      pushResult: initialPushResult,
      remoteConfirmation,
    };
  }
  if (!remoteConfirmation.commitAbsent) {
    return {
      ok: false,
      status: 'failed',
      skipped: false,
      noOp,
      reason: `${remoteConfirmation.reason}; corrective push was not attempted because remote absence was not confirmed`,
      pushResult: initialPushResult,
      remoteConfirmation,
    };
  }

  const localBranchRef = `refs/heads/${branch}`;
  let branchLagsCommit;
  try {
    branchLagsCommit = await runGit(['merge-base', '--is-ancestor', localBranchRef, normalizedCommit], { timeout: 5000 });
  } catch (err) {
    branchLagsCommit = { status: -1, stdout: '', stderr: err?.message || String(err) };
  }
  if (resultStatus(branchLagsCommit) !== 0) {
    return {
      ok: false,
      status: 'failed',
      skipped: false,
      noOp,
      reason: `${remoteConfirmation.reason}; ${localBranchRef} is not an ancestor of the attributed commit, so corrective push was not attempted`,
      pushResult: initialPushResult,
      remoteConfirmation,
    };
  }

  const correctiveArgs = [
    'push',
    '--porcelain',
    ...(noVerify ? ['--no-verify'] : []),
    remote,
    `${normalizedCommit}:refs/heads/${remoteBranch}`,
  ];
  let correctivePushResult;
  try {
    correctivePushResult = await runGit(correctiveArgs, { timeout: correctivePushTimeoutMs });
  } catch (err) {
    correctivePushResult = { status: -1, stdout: '', stderr: err?.message || String(err) };
  }
  if (resultStatus(correctivePushResult) !== 0) {
    return {
      ok: false,
      status: 'failed',
      skipped: false,
      noOp,
      correctiveAttempted: true,
      correctiveArgs,
      reason: `attributed commit was absent from ${remote}/${remoteBranch}; safe corrective push failed: ${firstOutputLine(correctivePushResult, 'git push failed')}`,
      pushResult: correctivePushResult,
      initialPushResult,
      remoteConfirmation,
    };
  }

  remoteConfirmation = await verifyRemoteBranchContainsCommit({
    commit: normalizedCommit,
    branch: remoteBranch,
    remote,
    runGit,
    timeoutMs: verificationTimeoutMs,
  });
  if (!remoteConfirmation.confirmed) {
    return {
      ok: false,
      status: 'failed',
      skipped: false,
      noOp,
      correctiveAttempted: true,
      correctiveArgs,
      reason: `safe corrective push exited successfully, but remote verification failed: ${remoteConfirmation.reason}`,
      pushResult: correctivePushResult,
      initialPushResult,
      remoteConfirmation,
    };
  }

  const correctiveNoOp = isNoopGitPushOutput(correctivePushResult);
  return {
    ok: true,
    status: correctiveNoOp ? 'already_up_to_date' : 'pushed',
    skipped: correctiveNoOp,
    noOp: correctiveNoOp,
    correctiveAttempted: true,
    correctiveArgs,
    pushResult: correctivePushResult,
    initialPushResult,
    remoteConfirmation,
  };
}
