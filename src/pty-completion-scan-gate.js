const DEFAULT_CLOSE_TAG = '</completion_report>';

/**
 * Tracks close tags by absolute stream position while the caller retains only a
 * rolling tail.  A report tail is worth parsing once, when a close tag actually
 * finishes in newly-arrived bytes.  Old prompt-template text must not make every
 * later TUI repaint rescan the same 64 KB buffer.
 */
export function createCompletionTailScanGate({ closeTag = DEFAULT_CLOSE_TAG } = {}) {
  const normalizedCloseTag = String(closeTag || DEFAULT_CLOSE_TAG);
  let streamCharacters = 0;
  let lastScannedCloseEnd = -1;

  return {
    observe(tail, chunk) {
      const rawTail = String(tail || '');
      const rawChunk = String(chunk || '');
      streamCharacters += rawChunk.length;
      const closeIndex = rawTail.lastIndexOf(normalizedCloseTag);
      if (closeIndex < 0) return false;

      const tailStart = Math.max(0, streamCharacters - rawTail.length);
      const closeEnd = tailStart + closeIndex + normalizedCloseTag.length;
      const appendedStart = Math.max(0, streamCharacters - rawChunk.length);
      if (closeEnd <= appendedStart || closeEnd <= lastScannedCloseEnd) return false;
      lastScannedCloseEnd = closeEnd;
      return true;
    },
    snapshot() {
      return { streamCharacters, lastScannedCloseEnd };
    },
  };
}

/** Rate-limits repeated diagnostics without hiding a changed rejection class. */
export function createCompletionScanRejectionLimiter({ intervalMs = 30_000 } = {}) {
  const boundedIntervalMs = Math.max(1_000, Number(intervalMs) || 30_000);
  let lastFingerprint = null;
  let lastLoggedAt = -Infinity;
  let suppressed = 0;

  return {
    record(fingerprint, nowMs = Date.now()) {
      const normalized = String(fingerprint || 'unknown');
      const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      const changed = normalized !== lastFingerprint;
      if (changed || now - lastLoggedAt >= boundedIntervalMs) {
        const result = { shouldLog: true, suppressed, fingerprint: normalized };
        lastFingerprint = normalized;
        lastLoggedAt = now;
        suppressed = 0;
        return result;
      }
      suppressed += 1;
      return { shouldLog: false, suppressed, fingerprint: normalized };
    },
  };
}
