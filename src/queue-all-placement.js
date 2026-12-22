export function applyQueueAllFinalizationPresentation(item, finalization) {
  if (!item || !finalization) return item;
  item.finalState = finalization.finalState || item.finalState || null;
  item.displayStatus = finalization.displayStatus || item.displayStatus || item.status || null;
  item.terminalReason = finalization.terminalReason || item.terminalReason || null;
  item.terminalReasonNormalized = finalization;
  item.canonicalVerdict = finalization.canonicalVerdict || item.canonicalVerdict || null;
  item.retryable = finalization.retryable;
  if (!item.notes && finalization.note) item.notes = finalization.note;
  return item;
}

export function applyQueueAllProjectionOverride(item, override) {
  if (!item || !override) return item;
  item.displayStatus = override.status || item.displayStatus || null;
  item.commit = override.commit;
  if (override.finalState) item.finalState = override.finalState;
  if (override.terminalReason) item.terminalReason = override.terminalReason;
  if (override.date) {
    item.time = override.date;
    item.updatedAt = item.updatedAt || override.date;
  }
  if (!item.model && override.model) item.model = override.model;
  if (item.costInputTokens == null && override.costInputTokens != null) item.costInputTokens = override.costInputTokens;
  if (item.costOutputTokens == null && override.costOutputTokens != null) item.costOutputTokens = override.costOutputTokens;
  if (override.displaySummary) item.displaySummary = override.displaySummary;
  return item;
}
