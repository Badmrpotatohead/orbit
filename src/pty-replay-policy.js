export const COMPLETED_PTY_STREAM_TAIL_BYTES = 512 * 1024;

/**
 * A PTY recording is a repaint stream, not a line-oriented transcript. Replaying
 * a multi-hour recording from byte zero makes the terminal spend minutes drawing
 * obsolete frames before it reaches the final screen. Completed CLI panes start
 * from a bounded tail unless the caller supplied an exact byte offset or asked
 * for an explicit line replay.
 */
export function resolvePtyStreamStartOffset({
  fileSize = 0,
  requestedOffset = null,
  replayLines = 0,
  isPty = false,
  isTerminal = false,
  tailBytes = COMPLETED_PTY_STREAM_TAIL_BYTES,
} = {}) {
  const size = Math.max(0, Number(fileSize) || 0);
  const hasExactOffset = requestedOffset !== null
    && requestedOffset !== undefined
    && String(requestedOffset).trim() !== '';
  const exactOffset = Number(requestedOffset);
  if (hasExactOffset && Number.isSafeInteger(exactOffset) && exactOffset >= 0) {
    return exactOffset <= size ? exactOffset : 0;
  }
  if (!isPty || !isTerminal || Number(replayLines) > 0) return 0;
  return Math.max(0, size - Math.max(1, Number(tailBytes) || COMPLETED_PTY_STREAM_TAIL_BYTES));
}
