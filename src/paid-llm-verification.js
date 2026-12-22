// Per-project policy for paid LLM verification. This intentionally covers only
// the billable verification passes; deterministic queue and integrity behavior
// must never consult this setting.
export const PAID_LLM_VERIFICATION_CALL_TYPES = Object.freeze([
  'presence_check',
  'apollo_review',
  'semantic_diff',
  'reference_delta',
]);

const PAID_LLM_VERIFICATION_CALL_TYPE_SET = new Set(PAID_LLM_VERIFICATION_CALL_TYPES);

export function isPaidLlmVerificationDisabled(config, projectSlug, callType) {
  if (!PAID_LLM_VERIFICATION_CALL_TYPE_SET.has(callType)) return false;
  const slug = typeof projectSlug === 'string' ? projectSlug.trim() : '';
  const settings = slug && config?.projects?.[slug]?.settings;
  return !!settings
    && typeof settings === 'object'
    && !Array.isArray(settings)
    && settings.paidLlmVerification === false;
}

export function shouldDispatchPaidLlmVerification(config, projectSlug, callType) {
  return !isPaidLlmVerificationDisabled(config, projectSlug, callType);
}
