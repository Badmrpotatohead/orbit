const ANSI_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])/g;
const C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function cleanProviderText(value) {
  return String(value || '').replace(ANSI_RE, '').replace(C0_RE, '').replace(/\r/g, '\n');
}

function providerLabel(provider) {
  const normalized = String(provider || '').trim().toLowerCase();
  if (normalized === 'codex' || normalized === 'openai') return 'OpenAI / Codex';
  if (normalized === 'claude' || normalized === 'anthropic') return 'Anthropic / Claude';
  if (normalized === 'gemini' || normalized === 'google' || normalized === 'antigravity') return 'Google / Gemini';
  return String(provider || '').trim() || 'Provider';
}

function parseReportedResetAt(resetText) {
  const normalized = String(resetText || '')
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || /^in\b/i.test(normalized)) return null;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function extractHarnessModelFallback(text, { isClean = false } = {}) {
  const clean = isClean ? String(text || '') : cleanProviderText(text);
  // PTY screen redraws often place cursor-control sequences, then the next
  // rendered sentence, directly after the period with no newline. Delimit the
  // model by Codex's fixed "due to usage limits" copy rather than line ending.
  const matches = [...clean.matchAll(/automatically switched to\s+(.+?)\s+due to usage limits?(?:[.。]|\s|$)/gi)];
  const match = matches.at(-1);
  if (!match) return null;
  let label = String(match[1] || '').trim().replace(/[.。]+$/, '').trim();
  let effort = null;
  const effortMatch = label.match(/\s+(low|medium|high|xhigh|max|ultra)$/i);
  if (effortMatch) {
    effort = effortMatch[1].toLowerCase();
    label = label.slice(0, effortMatch.index).trim();
  }
  if (!label) return null;
  return Object.freeze({
    model: label,
    effort,
    reason: 'usage-limits',
    message: effort ? `${label} (${effort})` : label,
  });
}

export function extractUsageBlockDetails(text, {
  provider = null,
  selectedModel = null,
  fallback = null,
  isClean = false,
} = {}) {
  const clean = isClean ? String(text || '') : cleanProviderText(text);
  const reportedFallback = fallback || extractHarnessModelFallback(clean, { isClean: true });
  const fallbackModel = reportedFallback?.model || reportedFallback?.activeModel || null;
  const fallbackEffort = reportedFallback?.effort || reportedFallback?.fallbackEffort || null;
  const resetMatches = [
    ...clean.matchAll(/try again at\s+([^\n]+?)(?:[.。]\s*$|$)/gim),
    ...clean.matchAll(/reset(?:s|ting)?\s+(?:at|on)\s+([^\n]+?)(?:[.。]\s*$|$)/gim),
    ...clean.matchAll(/reset(?:s|ting)?\s+in\s+([^\n]+?)(?:[.。]\s*$|$)/gim),
  ];
  const resetText = resetMatches.length
    ? String(resetMatches.at(-1)[1] || '').trim().replace(/[.。]+$/, '').trim()
    : null;
  const label = providerLabel(provider);
  return Object.freeze({
    state: 'blocked',
    provider: String(provider || '').trim().toLowerCase() || null,
    providerLabel: label,
    resetText,
    resetAt: parseReportedResetAt(resetText),
    selectedModel: String(selectedModel || '').trim() || null,
    activeModel: fallbackModel || String(selectedModel || '').trim() || null,
    fallbackEffort,
    fallbackReason: reportedFallback?.reason || null,
    fallbackMessage: reportedFallback?.message || (fallbackModel ? (fallbackEffort ? `${fallbackModel} (${fallbackEffort})` : fallbackModel) : null),
    slotHeld: false,
    slotDecision: 'Dispatch lane released; live session and worktree retained for explicit resume.',
    retryPolicy: 'operator-only',
    rawTail: clean.slice(-4096),
  });
}

export function createHarnessModelFallbackScanner() {
  const tails = new Map();
  const emitted = new Set();
  return (chunk, channel = 'stdout', cleanChunk = null) => {
    const clean = cleanChunk != null ? String(cleanChunk) : cleanProviderText(chunk);
    const text = ((tails.get(channel) || '') + clean).slice(-8192);
    tails.set(channel, text);
    const fallback = extractHarnessModelFallback(text, { isClean: true });
    if (!fallback) return null;
    const key = `${fallback.model}\u0000${fallback.effort || ''}`;
    if (emitted.has(key)) return null;
    emitted.add(key);
    return fallback;
  };
}

// Codex can recover from a usage wall by switching models, but the interrupted
// turn is not replayed. The TUI returns to its empty composer instead. Emit only
// when that composer appears after the fallback notice so Orbit can continue the
// retained conversation without starting a new queue row or process.
export function createHarnessFallbackContinuationScanner() {
  let phase = 'fallback';
  let fallback = null;
  let tail = '';
  let episode = 0;
  return (chunk, cleanChunk = null) => {
    const clean = cleanChunk != null ? String(cleanChunk) : cleanProviderText(chunk);
    tail = (tail + clean).slice(-8192);
    if (phase === 'fallback') {
      const observed = extractHarnessModelFallback(tail, { isClean: true });
      const capacity = [...tail.matchAll(/Selected model is at capacity\. Please try a different model\./gi)].at(-1);
      if (!observed && !capacity) return null;
      const useCapacity = capacity && (!observed || capacity.index > tail.toLowerCase().lastIndexOf('automatically switched to'));
      fallback = useCapacity ? { reason: 'model-capacity', message: capacity[0] } : observed;
      phase = 'idle';
      episode += 1;
      tail = tail.slice(useCapacity ? capacity.index : tail.toLowerCase().lastIndexOf('automatically switched to'));
    }
    const idleMatch = /ask codex to do anything/i.exec(tail);
    if (!idleMatch) return null;
    const result = Object.freeze({
      fallback,
      trigger: fallback.reason === 'model-capacity' ? 'codex-capacity-idle-composer' : 'harness-fallback-idle-composer',
      episode,
    });
    tail = tail.slice(idleMatch.index + idleMatch[0].length);
    fallback = null;
    phase = 'fallback';
    return result;
  };
}

// The existing harness continuation owner handles this resumable provider pause.
// The caller supplies a uniquely anchored, latest task_complete error, never a
// screen match alone. Persist the one-send budget BEFORE touching the terminal.
export async function continueCodexCapacityPause({
  entry, row, observation, save, park, submit, isLive, isCurrent = async () => true, now = () => new Date().toISOString(),
} = {}) {
  const failure = observation?.taskFailure;
  if (!observation?.ok || failure?.code !== 'server_overloaded' || !observation.sessionId
    || !Number.isFinite(Date.parse(failure.timestamp)) || !isLive?.()
    || row?.status !== 'running') return { state: 'ignored' };
  if (!(await isCurrent()) || !isLive()) return { state: 'stale' };
  const attemptId = entry.launchAttemptId || entry.sessionId;
  if (!attemptId) return { state: 'ignored' };
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : row.metadata || {};
  const previous = metadata.codexCapacityRecovery?.attemptId === attemptId ? metadata.codexCapacityRecovery : {};
  const eventKey = `${observation.sessionId}:${failure.timestamp}:${failure.turnId || ''}`;
  if (previous.lastEventKey === eventKey) return { state: 'duplicate' };
  let record = { ...previous, attemptId, lastEventKey: eventKey, failureCode: failure.code,
    failureAt: failure.timestamp, autoContinueCount: Number(previous.autoContinueCount) || 0, observedAt: now() };
  const alert = async reason => {
    if (!isLive()) return { state: 'owner-changed' };
    record = { ...record, state: 'attention', reason };
    await save(record);
    if (!(await isCurrent()) || !isLive()) return { state: 'stale' };
    const question = `Codex paused because the selected model is at capacity (${failure.timestamp}). ${record.autoContinueCount ? 'The one automatic continuation has been used.' : 'Automatic continuation could not be delivered.'} Send “Continue” to retry this same session, or select another model in the CLI.`;
    return { state: park(question, failure) ? 'attention' : 'park-refused' };
  };
  if (record.autoContinueCount >= 1) return alert('capacity-repeated');
  record = { ...record, state: 'sending', autoContinueCount: 1 };
  await save(record);
  if (!isLive()) return { state: 'owner-changed' };
  if (!(await isCurrent()) || !isLive()) return { state: 'stale' };
  try {
    await submit('Continue from where you stopped. Retry the interrupted turn and preserve the existing plan and working tree.');
  } catch (error) {
    return alert(`delivery-failed: ${error?.message || error}`);
  }
  if (!isLive()) return { state: 'owner-changed' };
  record = { ...record, state: 'continued', continuedAt: now() };
  await save(record);
  return { state: 'continued', record };
}
