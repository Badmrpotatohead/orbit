// One bounded correction turn for a live agent that emitted a terminal report
// without the mandatory VERIFICATION section. Settlement stays Git-authoritative;
// this only gives the still-running agent one chance to supply missing process
// evidence before Orbit records the omission for the operator.

export function buildMissingVerificationReprompt(evaluation = {}) {
  const missing = Array.isArray(evaluation.missing)
    ? evaluation.missing.map(item => String(item?.item || '').trim()).filter(Boolean)
    : [];
  if (evaluation.state !== 'verification_unreported'
      || evaluation.reportContentMissing !== true
      || missing.length === 0) return null;
  const ledger = missing.map(item => `- PASS | ${item} | command: <actual command>; result: <observed result>\n`
    + `  or FAIL | ${item} | command: <actual command>; result: <observed result>\n`
    + `  or NOT-RUN | ${item} | reason: <concrete reason>`).join('\n');
  return `Orbit could not find the mandatory VERIFICATION section in your completion report. `
    + `Do not redo the implementation. Emit one corrected <completion_report> now with exactly one outcome for each item below, in order:\n${ledger}\n`
    + 'Keep every other completion-report field accurate. A reasoned NOT-RUN complies; omitting VERIFICATION does not.';
}

export function repromptLiveAgentForMissingVerification({
  evaluation = {},
  processAlive = false,
  alreadyReprompted = false,
  write = null,
} = {}) {
  if (alreadyReprompted) return { reprompted: false, reason: 'already-reprompted', message: null };
  if (!processAlive) return { reprompted: false, reason: 'run-not-live', message: null };
  const message = buildMissingVerificationReprompt(evaluation);
  if (!message) return { reprompted: false, reason: 'verification-not-omitted', message: null };
  if (typeof write !== 'function') return { reprompted: false, reason: 'writer-unavailable', message };
  write(`${message}\r`);
  return { reprompted: true, reason: 'missing-verification-section', message };
}
