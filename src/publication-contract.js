import { GIT_PUBLISH_MODES, normalizeGitPublishPolicy } from './git-publish-state.js';

export const PUBLICATION_AUTHORITIES = Object.freeze({
  LOCAL: 'local-canonical',
  REMOTE: 'remote-canonical',
});

function objectValue(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cleanRefPart(value) {
  return String(value || '').trim().replace(/^refs\/heads\//, '').replace(/[.`'";,]+$/g, '') || null;
}

export function reviewOnlyPublication(content) {
  return /^publication:\s*review-only\s*$/im.test(String(content || ''))
    || /^Use review-only branches and draft PRs with hooks enabled\./m.test(String(content || ''));
}

export function validReviewPublicationBranch(branch) {
  return /^codex\/[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(String(branch || ''))
    && !/(?:\.\.|\/\/|\/$|\.$|\.lock(?:\/|$)|\/\.)/.test(branch);
}

// The existing operator integration action may bind a legacy review-only run
// to its already-published review branch. It cannot change task scope/status.
export function reviewPublicationRecoveryIntent({ row, projectConfig, branch, expectedCommit }) {
  if (!reviewOnlyPublication(row?.content)
      || !['failed', 'partial', 'integrated_not_published', 'finalizing_blocked'].includes(row?.status)
      || !expectedCommit || expectedCommit !== row?.run_commit_hash) {
    throw new Error('Review publication recovery requires a terminal review-only run and its exact expected run commit');
  }
  const intent = { requirement: PUBLICATION_AUTHORITIES.REMOTE,
    remote: normalizeGitPublishPolicy(projectConfig || {}).remote || 'origin', branch,
    source: 'operator-review-publication-recovery', reviewOnly: true };
  const contract = resolvePublicationContract({ row: { ...row, metadata: { publicationIntent: intent } }, projectConfig });
  if (contract.actionable) throw new Error(contract.actionable);
  return Object.freeze(intent);
}

// An old deployment-target receipt cannot veto recovery to the review target.
// Require the exact same row, verified run and recorded integration identity;
// the existing integration transaction still owns replanning and Git proof.
export function reviewPublicationRetargetRequired({ row, contract, transaction } = {}) {
  return contract?.reviewOnly === true && !contract.actionable
    && validReviewPublicationBranch(contract.branch)
    && ['failed', 'partial', 'integrated_not_published', 'finalizing_blocked'].includes(row?.status)
    && Number(transaction?.queue_row_id) === Number(row?.id)
    && transaction?.project === row?.project
    && Boolean(row?.run_commit_hash) && Boolean(row?.integrated_commit_hash)
    && transaction?.run_commit_hash === row.run_commit_hash
    && row.commit_verified_hash === row.run_commit_hash
    && transaction?.integrated_commit_hash === row.integrated_commit_hash
    && Boolean(transaction?.canonical_ref)
    && transaction.canonical_ref !== `refs/heads/${contract.branch}`;
}

/** Extract only an operational publication instruction, not incidental prose about remotes. */
export function publicationIntentFromPrompt(content) {
  const text = String(content || '');
  const explicitMode = text.match(/^publication(?:_authority)?:\s*(local-canonical|remote-canonical|commit-only|push-upstream)\s*$/im)?.[1]?.toLowerCase();
  const gitPush = text.match(/\bgit\s+push\s+([^\s`'";]+)\s+HEAD:([^\s`'";]+)/i);
  if (reviewOnlyPublication(text)) {
    return Object.freeze({ requirement: PUBLICATION_AUTHORITIES.REMOTE,
      remote: cleanRefPart(text.match(/^publication_remote:\s*(\S+)\s*$/im)?.[1] || gitPush?.[1]),
      branch: cleanRefPart(text.match(/^publication_branch:\s*(\S+)\s*$/im)?.[1] || gitPush?.[2]),
      source: 'prompt-review-only', reviewOnly: true });
  }
  if (gitPush) {
    return Object.freeze({
      requirement: PUBLICATION_AUTHORITIES.REMOTE,
      remote: cleanRefPart(gitPush[1]),
      branch: cleanRefPart(gitPush[2]),
      source: 'prompt-explicit-push',
    });
  }
  if (explicitMode === PUBLICATION_AUTHORITIES.REMOTE || explicitMode === GIT_PUBLISH_MODES.PUSH_UPSTREAM) {
    return Object.freeze({ requirement: PUBLICATION_AUTHORITIES.REMOTE, remote: null, branch: null, source: 'prompt-explicit-publication' });
  }
  if (explicitMode === PUBLICATION_AUTHORITIES.LOCAL || explicitMode === GIT_PUBLISH_MODES.COMMIT_ONLY) {
    return Object.freeze({ requirement: PUBLICATION_AUTHORITIES.LOCAL, remote: null, branch: null, source: 'prompt-explicit-local' });
  }
  return Object.freeze({ requirement: null, remote: null, branch: null, source: 'project-policy' });
}

export function publicationIntentForRow(row = {}) {
  const metadata = objectValue(row?.metadata);
  const stored = objectValue(metadata.publicationIntent);
  if ([PUBLICATION_AUTHORITIES.LOCAL, PUBLICATION_AUTHORITIES.REMOTE].includes(stored.requirement)) {
    return Object.freeze({
      requirement: stored.requirement,
      remote: cleanRefPart(stored.remote),
      branch: cleanRefPart(stored.branch),
      source: String(stored.source || 'queue-metadata'),
      ...(stored.reviewOnly === true || reviewOnlyPublication(row?.content) ? { reviewOnly: true } : {}),
    });
  }
  return publicationIntentFromPrompt(row?.content);
}

/**
 * Resolve the one authority contract shared by finalization, verdicts and
 * dependency launch. An explicit push instruction is task authorization and
 * therefore overrides commit-only; disabled remains an administrative stop.
 */
export function resolvePublicationContract({ row = {}, projectConfig = {} } = {}) {
  const policy = normalizeGitPublishPolicy(projectConfig || {});
  const intent = publicationIntentForRow(row);
  const reviewOnly = intent.reviewOnly === true;
  const deploymentBranch = projectConfig?.publicationContract?.reviewOnly
    ? projectConfig.publicationContract.deploymentBranch : policy.branch;
  const invalidReviewTarget = reviewOnly && (!validReviewPublicationBranch(intent.branch)
    || [deploymentBranch, projectConfig?.settings?.worktree?.canonicalBranch,
      projectConfig?.worktree?.canonicalBranch, projectConfig?.canonicalBranch,
      projectConfig?.branch, projectConfig?.default_branch].filter(Boolean).map(cleanRefPart).includes(intent.branch));
  const explicitRemote = intent.requirement === PUBLICATION_AUTHORITIES.REMOTE;
  const disabledConflict = explicitRemote && policy.mode === GIT_PUBLISH_MODES.DISABLED;
  const promptOverridesCommitOnly = explicitRemote && policy.mode === GIT_PUBLISH_MODES.COMMIT_ONLY;
  const remoteRequired = explicitRemote || policy.mode === GIT_PUBLISH_MODES.PUSH_UPSTREAM;
  const mode = disabledConflict ? GIT_PUBLISH_MODES.DISABLED : (remoteRequired ? GIT_PUBLISH_MODES.PUSH_UPSTREAM : policy.mode);
  const policyConflict = promptOverridesCommitOnly
    ? {
        configuredMode: GIT_PUBLISH_MODES.COMMIT_ONLY,
        requiredMode: GIT_PUBLISH_MODES.PUSH_UPSTREAM,
        resolution: 'prompt-requirement-overrides-commit-only',
      }
    : disabledConflict
      ? {
          configuredMode: GIT_PUBLISH_MODES.DISABLED,
          requiredMode: GIT_PUBLISH_MODES.PUSH_UPSTREAM,
          resolution: 'administrative-disable-requires-attention',
        }
      : null;
  return Object.freeze({
    version: 1,
    mode: invalidReviewTarget ? GIT_PUBLISH_MODES.DISABLED : mode,
    authority: remoteRequired ? PUBLICATION_AUTHORITIES.REMOTE : PUBLICATION_AUTHORITIES.LOCAL,
    publicationRequired: remoteRequired,
    remote: intent.remote || policy.remote || 'origin',
    branch: reviewOnly ? intent.branch : intent.branch || policy.branch || null,
    ...(reviewOnly ? { reviewOnly: true, deploymentBranch } : {}),
    source: explicitRemote ? intent.source : 'project-policy',
    configuredMode: policy.mode,
    policyConflict,
    actionable: invalidReviewTarget
      ? 'Review-only publication requires an explicit non-deployment codex/ branch (publication_branch: codex/...).'
      : disabledConflict
      ? 'The prompt requires remote publication, but gitPublish.mode is disabled. Enable an authorized publication policy or revise the prompt contract.'
      : null,
  });
}

export function projectConfigForPublicationContract(projectConfig = {}, contract = null) {
  if (!contract) return projectConfig || {};
  assertReviewPublicationContract(contract);
  return {
    ...(projectConfig || {}),
    ...(contract.reviewOnly ? { publicationContract: contract } : {}),
    gitPublish: {
      ...((projectConfig || {}).gitPublish || {}),
      mode: contract.mode,
      remote: contract.remote || (projectConfig || {}).gitPublish?.remote || undefined,
      branch: contract.branch || (projectConfig || {}).gitPublish?.branch || undefined,
    },
  };
}

// A configuration error cannot improve on another automatic launch attempt.
// Admission, edits and legacy claims share the same validation and disposition.
export function assertReviewPublicationContract(contract) {
  if (contract?.reviewOnly && contract.actionable) {
    throw Object.assign(new Error(contract.actionable), {
      code: 'INVALID_REVIEW_PUBLICATION_TARGET', statusCode: 400,
      terminalReason: { state: 'LAUNCH_FAILED', reason: 'invalid_review_publication_target',
        headline: contract.actionable, retryable: false },
    });
  }
  return contract;
}
