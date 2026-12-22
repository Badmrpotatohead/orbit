const DEFAULT_WAIT_LOOP_STALL_MESSAGE_COUNT = 3;
const DEFAULT_WAIT_LOOP_STALL_WINDOW_MS = 60_000;

const WAIT_ONLY_MESSAGE_RE = /^(?:i(?:'|’)?ll|i will|we will|let me|i(?:'|’)?m going to|im going to|we(?:'|’)?re going to|were going to)\s+wait\b|^(?:waiting|still waiting)\b|^(?:i(?:'|’)?ll|i will|we will|let me|i(?:'|’)?m going to|im going to|we(?:'|’)?re going to|were going to)\s+hold on\b|^waiting\s+for\b/i;

function _clampInteger(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.trunc(n);
  return Math.min(max, Math.max(min, rounded));
}

function _normalizeWaitOnlyText(text) {
  return String(text || '')
    .replace(/^[>\s-]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isWaitOnlyAssistantMessage(text) {
  const normalized = _normalizeWaitOnlyText(text);
  if (!normalized) return false;
  return WAIT_ONLY_MESSAGE_RE.test(normalized);
}

export function resolveWaitLoopStallConfig(settings = {}) {
  return {
    messageCount: _clampInteger(
      settings.sessionWaitLoopStallMessageCount ?? settings.waitLoopStallMessageCount,
      1,
      25,
      DEFAULT_WAIT_LOOP_STALL_MESSAGE_COUNT,
    ),
    windowMs: _clampInteger(
      settings.sessionWaitLoopStallWindowSeconds ?? settings.waitLoopStallWindowSeconds,
      10,
      3600,
      DEFAULT_WAIT_LOOP_STALL_WINDOW_MS / 1000,
    ) * 1000,
  };
}

export function createWaitLoopStallState(now = Date.now()) {
  return {
    lastMeaningfulProgressTime: now,
    consecutiveWaitOnlyMessages: 0,
    lastWaitOnlyMessageText: '',
    lastWaitOnlyMessageAt: 0,
    stalledAt: null,
  };
}

export function ensureWaitLoopStallState(target, now = Date.now()) {
  if (!target) return null;
  if (Object.prototype.hasOwnProperty.call(target, 'lastMeaningfulProgressTime')
    && Object.prototype.hasOwnProperty.call(target, 'consecutiveWaitOnlyMessages')) {
    return target;
  }
  if (!target._waitLoopStallState) target._waitLoopStallState = createWaitLoopStallState(now);
  return target._waitLoopStallState;
}

export function markMeaningfulProgress(target, now = Date.now()) {
  const state = ensureWaitLoopStallState(target, now);
  if (!state) return null;
  state.lastMeaningfulProgressTime = now;
  state.consecutiveWaitOnlyMessages = 0;
  state.lastWaitOnlyMessageText = '';
  state.lastWaitOnlyMessageAt = 0;
  state.stalledAt = null;
  return state;
}

export function recordAssistantMessage(target, text, {
  now = Date.now(),
  messageCount = DEFAULT_WAIT_LOOP_STALL_MESSAGE_COUNT,
  windowMs = DEFAULT_WAIT_LOOP_STALL_WINDOW_MS,
} = {}) {
  const state = ensureWaitLoopStallState(target, now);
  if (!state) {
    return { waitOnly: false, stalled: false, consecutiveWaitOnlyMessages: 0, lastMeaningfulProgressTime: now };
  }

  const waitOnly = isWaitOnlyAssistantMessage(text);
  if (!waitOnly) {
    state.consecutiveWaitOnlyMessages = 0;
    return {
      waitOnly: false,
      stalled: false,
      consecutiveWaitOnlyMessages: state.consecutiveWaitOnlyMessages,
      lastMeaningfulProgressTime: state.lastMeaningfulProgressTime,
      // #7650 — the window that produced this verdict, reported so a caller
      // gating the kill knows the rule's own ceiling instead of guessing one.
      windowMs,
      messageCount,
    };
  }

  const normalized = _normalizeWaitOnlyText(text);
  state.consecutiveWaitOnlyMessages += 1;
  state.lastWaitOnlyMessageText = normalized;
  state.lastWaitOnlyMessageAt = now;

  const lastMeaningfulProgressTime = Number.isFinite(state.lastMeaningfulProgressTime)
    ? state.lastMeaningfulProgressTime
    : now;
  const waitMs = now - lastMeaningfulProgressTime;
  const stalled = state.consecutiveWaitOnlyMessages >= messageCount && waitMs >= windowMs;
  if (stalled && !state.stalledAt) state.stalledAt = now;

  return {
    waitOnly: true,
    stalled,
    consecutiveWaitOnlyMessages: state.consecutiveWaitOnlyMessages,
    waitMs,
    lastMeaningfulProgressTime,
    windowMs,
    messageCount,
  };
}
