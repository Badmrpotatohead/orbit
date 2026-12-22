// A completion log is immutable enough for one reconciliation process: once a
// legacy entry has either accepted or refused a queue-row identity, retrying
// the same prompt/row pair cannot change the outcome.  Keep that outcome in
// memory so scheduled reconciliation does not rewrite (or re-log) it forever.

function normalizePromptIdentifier(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeQueueRowId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
}

export function legacyCompletionLinkageKey(promptIdentifier, queueRowId) {
  const prompt = normalizePromptIdentifier(promptIdentifier);
  const row = normalizeQueueRowId(queueRowId);
  return prompt && row ? `${prompt}\u0000${row}` : null;
}

export function createLegacyCompletionLinkageGate() {
  const resolved = new Set();

  return {
    shouldAttempt(promptIdentifier, queueRowId) {
      const key = legacyCompletionLinkageKey(promptIdentifier, queueRowId);
      return Boolean(key) && !resolved.has(key);
    },
    recordResolved(promptIdentifier, queueRowId) {
      const key = legacyCompletionLinkageKey(promptIdentifier, queueRowId);
      if (key) resolved.add(key);
    },
    clear() {
      resolved.clear();
    },
  };
}
