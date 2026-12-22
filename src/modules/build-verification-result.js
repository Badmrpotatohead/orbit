// Shared result vocabulary for every built-in Dispatch verifier (#7508).
//
// Part 1 of the per-kind verification sequence. Windows Authenticode and APK
// signing verifiers land later and must reuse these four values verbatim so a
// build row means the same thing regardless of which verifier produced it.
//
// The vocabulary is deliberately small and closed:
//   passed                        the verifier ran and every check succeeded
//   failed                        the verifier ran and at least one check failed
//   not-run:verifier-unavailable  the verifier could not run here (wrong host
//                                 platform, missing platform tooling, missing
//                                 script, or an artifact kind the verifier does
//                                 not claim to cover)
//   not-applicable                this verifier has no opinion about this build
//                                 (wrong project, wrong platform target)
//
// The single non-negotiable rule: 'not-run:verifier-unavailable' is never
// treated as, upgraded to, or displayed as a pass. A verifier that cannot run
// reports that it cannot run; it never guesses.

export const VERIFICATION_PASSED = 'passed';
export const VERIFICATION_FAILED = 'failed';
export const VERIFICATION_NOT_RUN = 'not-run:verifier-unavailable';
export const VERIFICATION_NOT_APPLICABLE = 'not-applicable';

// Rows written before #7508 carry the bare legacy token. It means the same
// thing and must normalize into the closed vocabulary, never into a pass.
export const LEGACY_VERIFICATION_NOT_RUN = 'not-run';

export const VERIFICATION_RESULTS = Object.freeze([
  VERIFICATION_PASSED,
  VERIFICATION_FAILED,
  VERIFICATION_NOT_RUN,
  VERIFICATION_NOT_APPLICABLE,
]);

// Reasons a verifier may report alongside not-run:verifier-unavailable. They
// are descriptive only; every one of them means "no verdict was produced".
export const VERIFIER_UNAVAILABLE_REASONS = Object.freeze({
  PLATFORM_TOOLING_UNAVAILABLE: 'platform-tooling-unavailable',
  VERIFIER_SCRIPT_MISSING: 'verifier-script-missing',
  UNSUPPORTED_ARTIFACT_KIND: 'unsupported-artifact-kind',
  ARTIFACT_NOT_LOCATED: 'artifact-not-located',
  VERIFIER_ERRORED: 'verifier-errored',
  // #7509: a policy check that has nothing configured to compare against, and
  // a policy check that had a policy but no signer to read from the artifact.
  // Both mean "no verdict was produced", same as every other reason here.
  SIGNER_POLICY_NOT_CONFIGURED: 'signer-policy-not-configured',
  NO_SIGNER_PRESENTED: 'no-signer-presented',
  // #7509: the build itself recorded that it never attempted to sign (signing
  // credentials were unavailable, which scripts/windows-sign-batch.cjs permits
  // outside CI). An unsigned artifact is then the build's own expected outcome,
  // not a signature that failed to verify — so it is a non-verdict, and like
  // every other reason here it can never read as a pass or be published.
  SIGNING_NOT_ATTEMPTED: 'signing-not-attempted',
});

/**
 * Map any stored or reported value into the closed vocabulary.
 * Unknown values normalize to null so callers must decide explicitly rather
 * than inheriting an accidental pass.
 */
export function normalizeVerificationResult(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw) return null;
  if (raw === VERIFICATION_PASSED || raw === 'pass') return VERIFICATION_PASSED;
  if (raw === VERIFICATION_FAILED || raw === 'fail') return VERIFICATION_FAILED;
  if (raw === VERIFICATION_NOT_APPLICABLE || raw === 'n/a') return VERIFICATION_NOT_APPLICABLE;
  if (raw === LEGACY_VERIFICATION_NOT_RUN || raw.startsWith('not-run')) return VERIFICATION_NOT_RUN;
  return null;
}

export function isVerificationPass(value) {
  return normalizeVerificationResult(value) === VERIFICATION_PASSED;
}

export function isVerificationFailure(value) {
  return normalizeVerificationResult(value) === VERIFICATION_FAILED;
}

export function isVerificationNotRun(value) {
  return normalizeVerificationResult(value) === VERIFICATION_NOT_RUN;
}

export function isVerificationNotApplicable(value) {
  return normalizeVerificationResult(value) === VERIFICATION_NOT_APPLICABLE;
}

/**
 * Human-facing label. Nothing here reads as a pass except an actual pass.
 */
export function verificationResultLabel(value) {
  switch (normalizeVerificationResult(value)) {
    case VERIFICATION_PASSED: return 'verified';
    case VERIFICATION_FAILED: return 'verification failed';
    case VERIFICATION_NOT_RUN: return 'not verified (verifier unavailable)';
    case VERIFICATION_NOT_APPLICABLE: return 'not applicable';
    default: return 'not verified';
  }
}

const SEVERITY = new Map([
  [VERIFICATION_FAILED, 3],
  [VERIFICATION_NOT_RUN, 2],
  [VERIFICATION_PASSED, 1],
  [VERIFICATION_NOT_APPLICABLE, 0],
]);

/**
 * Strict worst-of across results that are all required to hold.
 * failed > not-run > passed > not-applicable. Returns null when nothing in the
 * list carries a verdict at all.
 */
export function worstVerificationResult(values = []) {
  let worst = null;
  let worstRank = -1;
  for (const value of values) {
    const normalized = normalizeVerificationResult(value);
    if (!normalized) continue;
    const rank = SEVERITY.get(normalized) ?? -1;
    if (rank > worstRank) {
      worst = normalized;
      worstRank = rank;
    }
  }
  return worst;
}

/**
 * One verifier's outcome, carrying enough detail for a log line and for the
 * build row's verify_output.
 */
export function createVerificationOutcome({
  verifier,
  result,
  reason = '',
  detail = '',
  artifactKind = '',
  artifacts = [],
} = {}) {
  const normalized = normalizeVerificationResult(result);
  if (!normalized) throw new Error(`Unknown verification result: ${String(result)}`);
  if (normalized !== VERIFICATION_NOT_RUN && reason && normalized !== VERIFICATION_FAILED) {
    // A reason only qualifies a non-verdict or a failure; keep it out of a pass.
    reason = '';
  }
  return Object.freeze({
    verifier: String(verifier || 'verifier'),
    result: normalized,
    reason: String(reason || ''),
    detail: String(detail || ''),
    artifactKind: String(artifactKind || ''),
    artifacts: Object.freeze([...artifacts].map(String)),
    passed: normalized === VERIFICATION_PASSED,
    notRun: normalized === VERIFICATION_NOT_RUN,
    notApplicable: normalized === VERIFICATION_NOT_APPLICABLE,
  });
}

export function formatVerificationOutcome(outcome) {
  if (!outcome) return '';
  const head = `${outcome.verifier}: ${outcome.result}`;
  const qualifier = outcome.reason ? ` (${outcome.reason})` : '';
  const detail = outcome.detail ? ` — ${outcome.detail}` : '';
  return `${head}${qualifier}${detail}`;
}

/**
 * Fold a built-in verifier outcome into the build's overall verify_result.
 *
 * Gating rules, in order:
 *  - not-applicable never changes anything.
 *  - failed always wins: a built-in verifier that ran and found a real problem
 *    fails the build even when a project verifier passed.
 *  - not-run never upgrades. It cannot turn a null/not-run overall into a pass,
 *    and it does not silently demote an independent project verifier pass —
 *    instead it is recorded verbatim in the output so the gap is visible.
 *  - passed only upgrades a result that carried no verdict at all.
 */
export function applyBuiltInVerification(overall, outcome) {
  const current = normalizeVerificationResult(overall);
  if (!outcome || outcome.notApplicable) {
    return { result: current, changed: false, note: '' };
  }
  const note = formatVerificationOutcome(outcome);
  if (outcome.result === VERIFICATION_FAILED) {
    return { result: VERIFICATION_FAILED, changed: current !== VERIFICATION_FAILED, note };
  }
  if (outcome.result === VERIFICATION_NOT_RUN) {
    // Never an upgrade. A missing/absent overall result stays honest as not-run.
    if (current === null || current === VERIFICATION_NOT_RUN) {
      return { result: VERIFICATION_NOT_RUN, changed: current !== VERIFICATION_NOT_RUN, note };
    }
    return { result: current, changed: false, note };
  }
  // outcome.result === passed
  if (current === null) return { result: VERIFICATION_PASSED, changed: true, note };
  return { result: current, changed: false, note };
}
