// Compatibility refusal for callers predating the retirement of provisional issuance.
export function retiredProvisionalNumberOverrideError(options = {}) {
  if (options.provisional_number_override !== true
    && options.provisionalNumberOverride !== true
    && options.provisionalOverride !== true) return null;
  return {
    success: false,
    code: 'PROVISIONAL_PROMPT_NUMBERS_RETIRED',
    error: 'Provisional prompt numbers were retired in #8406. Remove provisional_number_override and retry when the prompt-number authority is reachable.',
  };
}

export function assertNoRetiredProvisionalNumberOverride(options) {
  const refusal = retiredProvisionalNumberOverrideError(options);
  if (refusal) throw Object.assign(new Error(refusal.error), { code: refusal.code });
}
