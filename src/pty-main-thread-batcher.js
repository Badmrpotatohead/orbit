// Bound synchronous PTY fan-out on the server event loop. node-pty can emit
// tens of thousands of tiny repaint chunks without yielding; consumers that
// update scrollback, mirrors, activity, and worker ingress must therefore run
// in byte-bounded batches and return to the loop between batches.

export const PTY_MAIN_THREAD_BATCH_BYTES = 64 * 1024;
export const PTY_MAIN_THREAD_BATCH_CHUNKS = 256;
export const PTY_MAIN_THREAD_BATCH_DELAY_MS = 8;

function toBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value == null ? '' : value);
}

export function createPtyMainThreadBatcher({
  onIngress = () => {},
  onBatch = () => {},
  maxBatchBytes = PTY_MAIN_THREAD_BATCH_BYTES,
  maxBatchChunks = PTY_MAIN_THREAD_BATCH_CHUNKS,
  batchDelayMs = PTY_MAIN_THREAD_BATCH_DELAY_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setImmediateFn = setImmediate,
  clearImmediateFn = clearImmediate,
} = {}) {
  const byteLimit = Math.max(1, Number(maxBatchBytes) || PTY_MAIN_THREAD_BATCH_BYTES);
  const chunkLimit = Math.max(1, Number(maxBatchChunks) || PTY_MAIN_THREAD_BATCH_CHUNKS);
  const delayMs = Math.max(0, Number(batchDelayMs) || 0);
  const chunks = [];
  let nextChunkIndex = 0;
  let bytes = 0;
  let rawChunkCount = 0;
  let timer = null;
  let immediate = null;
  let draining = false;
  let closed = false;
  let drainWaiters = [];

  const resolveIdle = () => {
    if (draining || timer || immediate || nextChunkIndex < chunks.length) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  };

  function schedule(urgent = false) {
    if (closed || draining || timer || immediate || !chunks.length) return;
    if (urgent) {
      immediate = setImmediateFn(() => {
        immediate = null;
        flushOne();
      });
      immediate?.unref?.();
      return;
    }
    timer = setTimeoutFn(() => {
      timer = null;
      flushOne();
    }, delayMs);
    timer?.unref?.();
  }

  function takeBatch() {
    const batch = [];
    let batchBytes = 0;
    let batchChunks = 0;
    while (nextChunkIndex < chunks.length) {
      const next = chunks[nextChunkIndex];
      if (batch.length && (batchBytes + next.length > byteLimit || batchChunks >= chunkLimit)) break;
      nextChunkIndex += 1;
      batch.push(next);
      batchBytes += next.length;
      batchChunks += 1;
      if (batchBytes >= byteLimit) break;
    }
    bytes -= batchBytes;
    rawChunkCount -= batchChunks;
    if (nextChunkIndex === chunks.length) {
      chunks.length = 0;
      nextChunkIndex = 0;
    } else if (nextChunkIndex >= 1024 && nextChunkIndex * 2 >= chunks.length) {
      chunks.splice(0, nextChunkIndex);
      nextChunkIndex = 0;
    }
    return {
      payload: batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes),
      bytes: batchBytes,
      chunkCount: batchChunks,
    };
  }

  function flushOne() {
    if (draining || nextChunkIndex >= chunks.length) {
      resolveIdle();
      return;
    }
    draining = true;
    const batch = takeBatch();
    try { onBatch(batch.payload, { bytes: batch.bytes, chunkCount: batch.chunkCount }); }
    catch { /* a session-local listener must never stop PTY draining */ }
    draining = false;
    // One bounded batch per event-loop turn. Scheduling through check phase is
    // intentional: a continuous PTY producer cannot monopolize the poll turn.
    if (nextChunkIndex < chunks.length) schedule(true);
    else resolveIdle();
  }

  return Object.freeze({
    enqueue(chunk) {
      if (closed) return 0;
      const data = toBuffer(chunk);
      if (!data.length) return bytes;
      // Scanner ingress is a safety boundary, not terminal presentation work.
      // It must observe bytes synchronously so a delayed fan-out timer cannot
      // leave the raw WebSocket viewer live while auto-response is blind.
      try { onIngress(data); } catch { /* scanner faults are session-local and separately surfaced */ }
      // A single oversized native callback must not defeat the per-turn bound.
      // Split it before queueing; byte order remains unchanged.
      for (let offset = 0; offset < data.length; offset += byteLimit) {
        const part = data.subarray(offset, Math.min(data.length, offset + byteLimit));
        chunks.push(part);
        bytes += part.length;
        rawChunkCount += 1;
      }
      schedule(bytes >= byteLimit);
      return bytes;
    },
    async drain() {
      if (nextChunkIndex >= chunks.length && !draining) return;
      if (timer) {
        clearTimeoutFn(timer);
        timer = null;
      }
      schedule(true);
      await new Promise(resolve => drainWaiters.push(resolve));
    },
    close() {
      closed = true;
      if (timer) clearTimeoutFn(timer);
      if (immediate) clearImmediateFn(immediate);
      timer = null;
      immediate = null;
      chunks.length = 0;
      nextChunkIndex = 0;
      bytes = 0;
      rawChunkCount = 0;
      resolveIdle();
    },
    snapshot() {
      return { pendingBytes: bytes, pendingChunks: rawChunkCount, draining, scheduled: !!timer || !!immediate, byteLimit, chunkLimit, delayMs };
    },
  });
}
