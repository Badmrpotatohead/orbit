// ============================================================
// Orbit — Agent Sessions outcome matrix and aggregate gates
// ============================================================
// Spec v0.4 section 4.5. This module is the single place that decides whether an
// Agent Session may launch at all, and what the product is allowed to CALL itself
// when it does.
//
// It exists because the spec makes a distinction that is easy to lose in code: a
// Phase 0 decision authorises IMPLEMENTATION, it does not award a runtime outcome.
// An axis value like `EMBED_ALLOWED` is earned by evidence, recorded by the
// product owner, and re-read before every launch — never inferred, never defaulted
// to, and never remembered by a window that has been open since before the value
// changed.
//
// FAIL-CLOSED IS THE WHOLE DESIGN. Every axis defaults to its blocking value. An
// unknown axis, an unrecognised axis name, or a missing record is treated exactly
// like a recorded refusal. "Unknown policy is not converted into permission" is
// section 5.2's rule for the vendor question; this module applies it to all ten
// axes.
//
// CURRENT REALITY WORTH KNOWING WHILE READING THIS: audit-006 recommends the
// vendor-policy axis be recorded `BLOCKED` pending written answers from Anthropic,
// because no published source affirmatively permits a redistributed third-party
// product to embed the official CLI. With that value recorded, both aggregates are
// false and no Agent Session can start — which is the correct, honest behaviour,
// and is why the authority layer is built behind this gate rather than shipped
// around it.

export const AXES = Object.freeze({
  VENDOR_POLICY: 'vendorPolicy',
  INTERACTION: 'interaction',
  PROJECT_ACCESS: 'projectAccess',
  FULL_ACCESS: 'fullAccess',
  AUTH_BOUNDARY: 'authBoundary',
  DEVELOPER_PARITY: 'developerParity',
  TRANSCRIPT: 'transcript',
  SAVE_AS: 'saveAs',
  PIPELINE_CANDIDATE_UI: 'pipelineCandidateUi',
  AGENT_CANDIDATE_TOOL: 'agentCandidateTool',
});

/**
 * The closed value set for each axis, plus the value used when nothing is
 * recorded. The default is always the most restrictive value the axis offers.
 */
export const AXIS_VALUES = Object.freeze({
  [AXES.VENDOR_POLICY]: Object.freeze({
    values: Object.freeze(['EMBED_ALLOWED', 'EXTERNAL_ONLY', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.INTERACTION]: Object.freeze({
    values: Object.freeze(['COMPOSER_AND_RAW', 'RAW_ONLY', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.PROJECT_ACCESS]: Object.freeze({
    values: Object.freeze(['PROJECT_ACCESS_PROVED', 'NOT_PROVED']),
    fallback: 'NOT_PROVED',
  }),
  [AXES.FULL_ACCESS]: Object.freeze({
    values: Object.freeze(['FULL_ACCESS_ALLOWED', 'NOT_OFFERED']),
    fallback: 'NOT_OFFERED',
  }),
  [AXES.AUTH_BOUNDARY]: Object.freeze({
    values: Object.freeze(['AUTH_BOUNDARY_PROVED', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.DEVELOPER_PARITY]: Object.freeze({
    values: Object.freeze(['DEVELOPER_PARITY_PASS', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.TRANSCRIPT]: Object.freeze({
    values: Object.freeze(['LOCAL_TRANSCRIPT_APPROVED', 'RAW_UNRECORDED_ONLY', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.SAVE_AS]: Object.freeze({
    values: Object.freeze(['SAVE_AS_APPROVED', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.PIPELINE_CANDIDATE_UI]: Object.freeze({
    values: Object.freeze(['UI_CANDIDATE_APPROVED', 'BLOCKED']),
    fallback: 'BLOCKED',
  }),
  [AXES.AGENT_CANDIDATE_TOOL]: Object.freeze({
    values: Object.freeze(['AGENT_TOOL_APPROVED', 'NO_AGENT_TOOL']),
    fallback: 'NO_AGENT_TOOL',
  }),
});

/**
 * The four implementation gates RAW_PARITY_FOUNDATION additionally requires. These
 * are not vendor or policy questions — they are properties of the shipped code,
 * proved by the acceptance fixtures.
 */
export const IMPLEMENTATION_GATES = Object.freeze([
  'soleWriter',
  'exactProcessIdentity',
  'terminalRenderer',
  'profileLabel',
]);

/**
 * Capabilities the spec marks non-waivable (sections 2.3 and 4.5). Turning any of
 * these off makes DEVELOPER_PARITY_PASS false, which blocks BOTH aggregates — a
 * feature flag cannot be used to quietly ship a narrower product under the same
 * name.
 */
export const NON_WAIVABLE_PARITY_CAPABILITIES = Object.freeze([
  'rawTerminal',
  'explicitCopyPaste',
  'multilineAndBracketedPaste',
  'liveProjectWorkspace',
  'shellGitBuildTest',
  'childProcesses',
  'networkAndLoopback',
  'normalCliConfiguration',
  'fullAccessAuthorityParity',
]);

export const AGGREGATES = Object.freeze({
  RAW_PARITY_FOUNDATION: 'RAW_PARITY_FOUNDATION',
  DEVELOPER_V1_RELEASE: 'DEVELOPER_V1_RELEASE',
});

export const PRODUCT_LABELS = Object.freeze({
  DEVELOPER_V1: 'Developer V1',
  RAW_FOUNDATION_PREVIEW: 'Raw Foundation Preview',
  NONE: null,
});

function normaliseAxis(axis, recorded) {
  const spec = AXIS_VALUES[axis];
  if (!spec) return { value: null, recognised: false };
  const value = String(recorded ?? '');
  // An unrecognised value is treated exactly like a recorded refusal. Silently
  // accepting an unknown string would let a typo grant authority.
  if (!spec.values.includes(value)) return { value: spec.fallback, recognised: false };
  return { value, recognised: true };
}

/**
 * Resolve the recorded outcome set for an exact tuple into normalised axis values.
 *
 * @param {object} recorded - the recorded Phase 0 / release-evidence values
 * @returns {{axes: object, unrecognised: string[]}}
 */
export function resolveAxes(recorded = {}) {
  const axes = {};
  const unrecognised = [];
  for (const axis of Object.values(AXES)) {
    const result = normaliseAxis(axis, recorded[axis]);
    axes[axis] = result.value;
    if (!result.recognised) unrecognised.push(axis);
  }
  return { axes: Object.freeze(axes), unrecognised };
}

/**
 * Apply feature flags to the recorded axes.
 *
 * Section 4.5 gives flags asymmetric power on purpose: a flag may only ever make
 * an axis MORE restrictive. It can never grant an outcome that was not recorded,
 * which is what stops a local config edit from standing in for product-owner
 * approval.
 */
export function applyFeatureFlags(axes, flags = {}) {
  const next = { ...axes };
  const applied = [];

  if (flags.newSessionsDisabled === true) {
    applied.push('newSessionsDisabled');
  }
  if (flags.fullAccessDisabled === true) {
    next[AXES.FULL_ACCESS] = 'NOT_OFFERED';
    applied.push('fullAccessDisabled');
  }
  if (flags.projectAccessDisabled === true) {
    next[AXES.PROJECT_ACCESS] = 'NOT_PROVED';
    applied.push('projectAccessDisabled');
  }
  if (flags.transcriptDisabled === true) {
    next[AXES.TRANSCRIPT] = 'RAW_UNRECORDED_ONLY';
    applied.push('transcriptDisabled');
  }
  if (flags.saveAsDisabled === true) {
    next[AXES.SAVE_AS] = 'BLOCKED';
    applied.push('saveAsDisabled');
  }
  if (flags.pipelineCandidateUiDisabled === true) {
    next[AXES.PIPELINE_CANDIDATE_UI] = 'BLOCKED';
    applied.push('pipelineCandidateUiDisabled');
  }
  if (flags.composerDisabled === true && next[AXES.INTERACTION] === 'COMPOSER_AND_RAW') {
    // Degrading composer to raw is explicitly allowed and changes no aggregate.
    next[AXES.INTERACTION] = 'RAW_ONLY';
    applied.push('composerDisabled');
  }
  if (flags.agentCandidateToolDisabled === true) {
    next[AXES.AGENT_CANDIDATE_TOOL] = 'NO_AGENT_TOOL';
    applied.push('agentCandidateToolDisabled');
  }

  // A disabled non-waivable parity capability is not a degradation, it is a
  // failure of the parity axis itself.
  const disabledNonWaivable = NON_WAIVABLE_PARITY_CAPABILITIES
    .filter(capability => flags.disabledCapabilities?.includes?.(capability));
  if (disabledNonWaivable.length) {
    next[AXES.DEVELOPER_PARITY] = 'BLOCKED';
    applied.push(`nonWaivableCapabilityDisabled:${disabledNonWaivable.join(',')}`);
  }

  return { axes: Object.freeze(next), applied, disabledNonWaivable };
}

function foundationFailures(axes, gates) {
  const failures = [];
  if (axes[AXES.VENDOR_POLICY] !== 'EMBED_ALLOWED') {
    failures.push(`vendorPolicy:${axes[AXES.VENDOR_POLICY]}`);
  }
  if (axes[AXES.AUTH_BOUNDARY] !== 'AUTH_BOUNDARY_PROVED') {
    failures.push(`authBoundary:${axes[AXES.AUTH_BOUNDARY]}`);
  }
  if (axes[AXES.INTERACTION] === 'BLOCKED') {
    failures.push('interaction:BLOCKED');
  }
  if (axes[AXES.FULL_ACCESS] !== 'FULL_ACCESS_ALLOWED') {
    failures.push(`fullAccess:${axes[AXES.FULL_ACCESS]}`);
  }
  if (axes[AXES.DEVELOPER_PARITY] !== 'DEVELOPER_PARITY_PASS') {
    failures.push(`developerParity:${axes[AXES.DEVELOPER_PARITY]}`);
  }
  for (const gate of IMPLEMENTATION_GATES) {
    if (gates?.[gate] !== true) failures.push(`implementationGate:${gate}`);
  }
  return failures;
}

function releaseFailures(axes) {
  const failures = [];
  if (axes[AXES.TRANSCRIPT] !== 'LOCAL_TRANSCRIPT_APPROVED') {
    failures.push(`transcript:${axes[AXES.TRANSCRIPT]}`);
  }
  if (axes[AXES.SAVE_AS] !== 'SAVE_AS_APPROVED') {
    failures.push(`saveAs:${axes[AXES.SAVE_AS]}`);
  }
  if (axes[AXES.PIPELINE_CANDIDATE_UI] !== 'UI_CANDIDATE_APPROVED') {
    failures.push(`pipelineCandidateUi:${axes[AXES.PIPELINE_CANDIDATE_UI]}`);
  }
  return failures;
}

/**
 * Recompute the complete launch decision for one exact tuple.
 *
 * Section 4.5 requires this run before EVERY new launch and whenever a
 * compatibility decision, configuration revision, approval or feature flag
 * changes. Callers must not cache the result across a launch boundary — the whole
 * point is that a stale client cannot retain authority the tuple no longer has.
 *
 * @returns {{
 *   canLaunch: boolean, label: string|null, aggregates: object,
 *   axes: object, failures: object, reasons: string[]
 * }}
 */
export function recomputeOutcome({ recorded = {}, flags = {}, gates = {} } = {}) {
  const { axes: resolved, unrecognised } = resolveAxes(recorded);
  const { axes, applied, disabledNonWaivable } = applyFeatureFlags(resolved, flags);

  const foundation = foundationFailures(axes, gates);
  const release = [...foundation, ...releaseFailures(axes)];

  const rawParityFoundation = foundation.length === 0;
  const developerV1Release = release.length === 0;

  // Project Access is included only when proved. Its absence never blocks a
  // truthful Full Access release, and must never be disguised as scoped operation.
  const projectAccessOffered = axes[AXES.PROJECT_ACCESS] === 'PROJECT_ACCESS_PROVED';

  const newSessionsDisabled = flags.newSessionsDisabled === true;
  const canLaunch = !newSessionsDisabled && rawParityFoundation;

  let label = PRODUCT_LABELS.NONE;
  if (developerV1Release && !newSessionsDisabled) {
    label = PRODUCT_LABELS.DEVELOPER_V1;
  } else if (rawParityFoundation && !newSessionsDisabled) {
    // A truthfully labelled internal preview is permitted only while the COMPLETE
    // foundation formula still passes — never as a consolation prize for a failed
    // release check.
    label = PRODUCT_LABELS.RAW_FOUNDATION_PREVIEW;
  }

  const reasons = [];
  if (newSessionsDisabled) reasons.push('new-sessions-disabled');
  if (unrecognised.length) reasons.push(`unrecorded-or-unrecognised-axes:${unrecognised.join(',')}`);
  if (disabledNonWaivable.length) reasons.push(`non-waivable-capability-disabled:${disabledNonWaivable.join(',')}`);
  if (!rawParityFoundation) reasons.push(`raw-parity-foundation-failed:${foundation.join('|')}`);
  else if (!developerV1Release) reasons.push(`developer-v1-release-failed:${releaseFailures(axes).join('|')}`);

  return Object.freeze({
    canLaunch,
    label,
    projectAccessOffered,
    composerOffered: axes[AXES.INTERACTION] === 'COMPOSER_AND_RAW',
    transcriptRecorded: axes[AXES.TRANSCRIPT] === 'LOCAL_TRANSCRIPT_APPROVED',
    aggregates: Object.freeze({
      [AGGREGATES.RAW_PARITY_FOUNDATION]: rawParityFoundation,
      [AGGREGATES.DEVELOPER_V1_RELEASE]: developerV1Release,
    }),
    axes,
    failures: Object.freeze({
      rawParityFoundation: Object.freeze(foundation),
      developerV1Release: Object.freeze(release),
    }),
    appliedFlags: Object.freeze(applied),
    unrecognisedAxes: Object.freeze(unrecognised),
    reasons: Object.freeze(reasons),
  });
}

/**
 * A short, honest sentence for the UI when a launch is refused. Never speculates
 * about when the block will lift and never implies the user did something wrong.
 */
export function launchRefusalMessage(outcome) {
  if (outcome?.canLaunch) return null;
  if (outcome?.reasons?.some(reason => reason.startsWith('new-sessions-disabled'))) {
    return 'New Agent Sessions are turned off in this build.';
  }
  const foundation = outcome?.failures?.rawParityFoundation || [];
  if (foundation.some(entry => entry.startsWith('vendorPolicy:'))) {
    return 'Agent Sessions cannot start: embedding the agent CLI has not been confirmed as permitted by the vendor. See the Phase 0 vendor-policy record.';
  }
  if (foundation.some(entry => entry.startsWith('authBoundary:'))) {
    return 'Agent Sessions cannot start: the authentication boundary is not proved for this CLI and operating system.';
  }
  if (foundation.some(entry => entry.startsWith('developerParity:'))) {
    return 'Agent Sessions cannot start: the developer-parity suite has not passed for this build.';
  }
  if (foundation.some(entry => entry.startsWith('fullAccess:'))) {
    return 'Agent Sessions cannot start: no access profile is currently offered.';
  }
  if (foundation.some(entry => entry.startsWith('implementationGate:'))) {
    return 'Agent Sessions cannot start: a required safety gate is not satisfied in this build.';
  }
  return 'Agent Sessions cannot start for this project and CLI right now.';
}
