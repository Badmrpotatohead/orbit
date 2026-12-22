// Request metadata never establishes human authority. Native authority is consumed
// only by the in-process service; network requests are policy automation.
import {
  DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING,
  isDispatchWithoutHumanApprovalEnabled,
} from './dispatch-approval-authority.js';

export const AUTOMATION_SURFACE = 'automation';
export const HUMAN_SURFACE = 'dashboard';

export const APPROVAL_AUTHORITY_HUMAN = 'human_approved';
export const APPROVAL_AUTHORITY_POLICY = 'auto_approved_by_policy';

// The opt-in reuses the project setting that already exists for exactly this
// purpose rather than introducing a second key that means the same thing:
// dispatchWithoutHumanApproval, "Allow this project to run prompts without
// asking first. Orbit will record each automatic approval. This applies only to
// this project." Off by default. It already governs DISPATCH; the hole was that
// the approve ENDPOINT was an unguarded way around it.
export const AUTOMATED_APPROVAL_SETTING = DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING;

export function classifyApprovalSurface(headers = {}) {
  return { surface: AUTOMATION_SURFACE, declared: headers['x-orbit-surface'] || null,
    actor: headers['x-orbit-actor'] || null, basis: 'unverified-request-metadata', signals: {} };
}

/**
 * Read the per-project opt-in through the SAME resolver dispatch already uses,
 * so the endpoint gate and the dispatch gate can never disagree about whether a
 * project permits automatic approval.
 */
export function projectPermitsAutomatedApproval(projectConfig, project = null) {
  if (!projectConfig) return false;
  return isDispatchWithoutHumanApprovalEnabled(project || '__inline__', {
    projects: { [project || '__inline__']: projectConfig },
  });
}

export function isApprovalReceiptRepair() { return false; }

/**
 * Decide whether this approval may proceed, and with what authority.
 * Network callers proceed ONLY where the project opted in, and never claim
 * human authority. Permitted requests are recorded as
 * `auto_approved_by_policy` so the receipt says what really happened.
 */
export function resolveApprovalPolicy({
  headers = {}, project = null, projectConfig = null, row = null, receiptCount = 0,
} = {}) {
  const classification = classifyApprovalSurface(headers);
  if (projectPermitsAutomatedApproval(projectConfig, project)) {
    return {
      allowed: true,
      classification,
      authority: APPROVAL_AUTHORITY_POLICY,
      surface: AUTOMATION_SURFACE,
      actor: classification.actor || 'automation',
      reason: `Automated approval permitted: project '${project}' has ${AUTOMATED_APPROVAL_SETTING} enabled.`,
      code: 'automated_approval_permitted',
    };
  }
  return {
    allowed: false,
    classification,
    authority: null,
    surface: AUTOMATION_SURFACE,
    actor: classification.actor || 'automation',
    reason: `Approval must be granted by a person. This request has no verified native confirmation (${classification.basis}), and project '${project}' does not have ${AUTOMATED_APPROVAL_SETTING} enabled. Turn on "run prompts without asking first" in that project's settings to let automation approve there.`,
    code: 'automated_approval_not_permitted',
  };
}

/** One log line per decision, so an approval can always be traced to an actor. */
export function describeApprovalDecision(decision, { project, queueRowId } = {}) {
  return `[approval-actor] project=${project} q=${queueRowId} allowed=${decision.allowed} `
    + `surface=${decision.surface} actor=${decision.actor} authority=${decision.authority || 'none'} `
    + `basis=${decision.classification.basis} code=${decision.code || 'human'}`;
}
