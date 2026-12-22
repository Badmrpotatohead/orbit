// PTY scan coverage is tracked at the raw broker boundary, before terminal
// rendering, durable UI logging, or viewer transport can defer the bytes.

// Measured 2026-09-11: cadenze q12027 remained uncovered for 58 minutes while
// showing a trust gate. Two minutes matches the existing live-session first-
// output observation point and is 15,000x the normal 8ms fan-out delay.
export const PTY_SCAN_COVERAGE_GRACE_MS = 2 * 60 * 1000;

function byteLength(value) {
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

export function createPtyScanCoverageTracker({
  sessionId,
  harness,
  thresholdMs = PTY_SCAN_COVERAGE_GRACE_MS,
  now = Date.now,
} = {}) {
  const threshold = Math.max(1, Number(thresholdMs) || PTY_SCAN_COVERAGE_GRACE_MS);
  let rawBytes = 0;
  let eligibleRawBytes = 0;
  let scanBytes = 0;
  let firstEligibleRawAt = null;

  const snapshot = () => {
    const observedAt = Number(now()) || 0;
    const elapsedMs = firstEligibleRawAt == null ? 0 : Math.max(0, observedAt - firstEligibleRawAt);
    const state = scanBytes > 0
      ? 'covered'
      : eligibleRawBytes === 0
        ? (rawBytes > 0 ? 'gated' : 'idle')
        : elapsedMs >= threshold
          ? 'fault'
          : 'warming';
    const message = state === 'fault'
      ? `Auto-response coverage fault: session ${sessionId || 'unknown'} (${harness || 'unknown harness'}) produced ${rawBytes} raw bytes but its scan cursor remained 0 for ${Math.floor(elapsedMs / 1000)} seconds.`
      : null;
    return Object.freeze({
      state,
      sessionId: sessionId || null,
      harness: harness || null,
      rawBytes,
      eligibleRawBytes,
      scanBytes,
      firstEligibleRawAt,
      elapsedMs,
      thresholdMs: threshold,
      message,
    });
  };

  return Object.freeze({
    observeRaw(value, { eligible = true } = {}) {
      const bytes = byteLength(value);
      rawBytes += bytes;
      if (eligible && bytes > 0) {
        eligibleRawBytes += bytes;
        if (firstEligibleRawAt == null) firstEligibleRawAt = Number(now()) || 0;
      }
      return snapshot();
    },
    observeScan(value) {
      scanBytes += byteLength(value);
      return snapshot();
    },
    snapshot,
  });
}
