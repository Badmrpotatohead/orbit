// Coalesce outbound PTY websocket/SSE payloads per session on a 50ms cadence.
// Bytes stay ordered: each session's queue is a FIFO of chunks, flushed as one
// concatenated payload. Nothing is dropped or reordered.

export const PTY_TRANSPORT_BATCH_INTERVAL_MS = 50;

export function createPtyTransportBatcher({
  intervalMs = PTY_TRANSPORT_BATCH_INTERVAL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const sessions = new Map();
  const interval = Math.max(1, Number(intervalMs) || PTY_TRANSPORT_BATCH_INTERVAL_MS);

  const getSession = (sessionId) => {
    const id = String(sessionId || '');
    let session = sessions.get(id);
    if (!session) {
      session = {
        sessionId: id,
        chunks: [],
        bytes: 0,
        lastSeq: 0,
        queuedSeq: 0,
        timer: null,
        flush: null,
      };
      sessions.set(id, session);
    }
    return session;
  };

  const flushSession = (session) => {
    if (session.timer) {
      clearTimeoutFn(session.timer);
      session.timer = null;
    }
    if (!session.chunks.length) return 0;
    const payload = Buffer.concat(session.chunks, session.bytes);
    const seq = session.queuedSeq;
    const flush = session.flush;
    session.chunks = [];
    session.bytes = 0;
    if (typeof flush === 'function') {
      try { flush(payload, { sessionId: session.sessionId, seq }); }
      catch { /* transport flush is best-effort per consumer */ }
    }
    return payload.length;
  };

  return {
    intervalMs: interval,
    queuedSeq(sessionId) {
      return sessions.get(String(sessionId || ''))?.queuedSeq || 0;
    },
    pendingBytes(sessionId) {
      if (sessionId == null) {
        let total = 0;
        for (const session of sessions.values()) total += session.bytes;
        return total;
      }
      return sessions.get(String(sessionId))?.bytes || 0;
    },
    snapshot() {
      let pendingBytes = 0;
      let pendingTimers = 0;
      let retainedFlushCallbacks = 0;
      for (const session of sessions.values()) {
        pendingBytes += session.bytes;
        if (session.timer) pendingTimers += 1;
        if (typeof session.flush === 'function') retainedFlushCallbacks += 1;
      }
      return {
        sessionCount: sessions.size,
        pendingBytes,
        pendingTimers,
        retainedFlushCallbacks,
      };
    },
    /**
     * Enqueue bytes for the session. `seq` is recorded as committed to the
     * transport *queue* immediately — flush happens on the 50ms timer.
     */
    enqueue(sessionId, chunk, {
      seq = 0,
      flush,
      immediate = false,
    } = {}) {
      const session = getSession(sessionId);
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk == null ? '' : chunk);
      if (typeof flush === 'function') session.flush = flush;
      if (data.length) {
        session.chunks.push(data);
        session.bytes += data.length;
      }
      const nextSeq = Number(seq) || 0;
      if (nextSeq > session.queuedSeq) session.queuedSeq = nextSeq;
      session.lastSeq = session.queuedSeq;
      if (immediate) {
        flushSession(session);
        return session.queuedSeq;
      }
      if (!session.timer) {
        session.timer = setTimeoutFn(() => {
          session.timer = null;
          flushSession(session);
        }, interval);
        session.timer?.unref?.();
      }
      return session.queuedSeq;
    },
    flush(sessionId) {
      const session = sessions.get(String(sessionId || ''));
      if (!session) return 0;
      return flushSession(session);
    },
    flushAll() {
      let bytes = 0;
      for (const session of sessions.values()) bytes += flushSession(session);
      return bytes;
    },
    close(sessionId) {
      const session = sessions.get(String(sessionId || ''));
      if (!session) return;
      flushSession(session);
      sessions.delete(session.sessionId);
    },
  };
}

let sharedBatcher = null;

export function getSharedPtyTransportBatcher(options) {
  if (!sharedBatcher) sharedBatcher = createPtyTransportBatcher(options);
  return sharedBatcher;
}

export function sharedPtyTransportBatcherSnapshot() {
  return sharedBatcher?.snapshot() || {
    sessionCount: 0,
    pendingBytes: 0,
    pendingTimers: 0,
    retainedFlushCallbacks: 0,
  };
}
