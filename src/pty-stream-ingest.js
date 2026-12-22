// Main-thread live PTY ingest: assign a monotonic seq, append the durable log,
// transfer scan batches to the worker pool, and coalesce UI transport. Lifecycle
// events are held until every prior seq is committed to both the log sink and
// the transport queue. The main thread never regex-scans the stream.

import { PTY_SCAN_OVERLAP_BYTES, PTY_SCAN_TAIL_BYTES } from './pty-stream-scan-core.js';
import { createPtyStreamWorkerPool } from './pty-stream-worker-pool.js';
import { createPtyTransportBatcher } from './pty-transport-batcher.js';

export const PTY_STREAM_TRANSFER_BATCH_BYTES = 16 * 1024;
export const PTY_STREAM_TRANSFER_FLUSH_MS = 8;
// Measured 2026-09-11 on cadenze q12027: the workspace-trust text began at raw
// byte 5,758 and the submitted prompt began at byte 18,645. Prime the worker
// synchronously through 64KB so startup gates cannot sit behind a delayed timer.
export const PTY_STREAM_SCAN_PRIMER_BYTES = 64 * 1024;

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value ?? ''), 'utf8');
}

export function createPtyStreamRuntime({
  pool = null,
  batcher = null,
  createPool = createPtyStreamWorkerPool,
  createBatcher = createPtyTransportBatcher,
  transferBatchBytes = PTY_STREAM_TRANSFER_BATCH_BYTES,
  transferFlushMs = PTY_STREAM_TRANSFER_FLUSH_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const transport = batcher || createBatcher();
  const sessions = new Map();
  let sharedPool = pool;

  function flushReadyEvents(session) {
    if (!session.pendingEvents.length) return;
    const committed = Math.min(session.durableSeq, session.transportSeq);
    session.pendingEvents.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    while (session.pendingEvents.length) {
      const next = session.pendingEvents[0];
      if ((next.seq || 0) > committed) break;
      session.pendingEvents.shift();
      try { session.onEvent?.(next); } catch { /* session listener must not break ingest */ }
    }
  }

  const ensurePool = () => {
    if (sharedPool) return sharedPool;
    sharedPool = createPool({
      onEvent: (event) => {
        const session = sessions.get(String(event?.sessionId || ''));
        if (!session) return;
        if (session.logFailed) return;
        session.pendingEvents.push(event);
        flushReadyEvents(session);
      },
      // The pool only fires this for TERMINAL degradation: a failed worker
      // recovery, an LRU eviction, or a backpressure gap the retained replay
      // tail provably could not cover. A recoverable backpressure drop is
      // handled inside the pool (replay on pressure clear) and deliberately does
      // NOT reach here, because every consumer latches this flag for the life of
      // the run.
      onDegraded: ({ sessionId, reason, gap = null, evicted = false }) => {
        const session = sessions.get(String(sessionId || ''));
        if (!session) return;
        session.detectionDegraded = true;
        session.detectionGap = gap;
        try {
          session.onDegraded?.({ sessionId, reason: reason || 'worker recovery failed', gap, evicted });
        } catch { /* advisory */ }
      },
    });
    return sharedPool;
  };

  const commitDurable = (session, seq) => {
    session.durableAcks.add(seq);
    while (session.durableAcks.delete(session.durableSeq + 1)) session.durableSeq += 1;
    flushReadyEvents(session);
  };

  const commitTransport = (session, seq) => {
    if (seq > session.transportSeq) session.transportSeq = seq;
    flushReadyEvents(session);
  };

  const flushTransfer = (session) => {
    if (session.transferTimer) {
      clearTimeoutFn(session.transferTimer);
      session.transferTimer = null;
    }
    if (!session.transferChunks.length) return;
    const payload = Buffer.concat(session.transferChunks, session.transferBytes);
    const seq = session.transferSeq;
    session.transferChunks = [];
    session.transferBytes = 0;
    const workerPool = ensurePool();
    workerPool.enqueue(session.sessionId, payload, seq, { agentLabel: session.agentLabel });
  };

  const enqueueTransfer = (session, buf, seq) => {
    const primerRemaining = Math.max(0, PTY_STREAM_SCAN_PRIMER_BYTES - session.scanPrimerBytes);
    if (primerRemaining > 0) {
      const primer = buf.subarray(0, primerRemaining);
      if (primer.length) {
        ensurePool().enqueue(session.sessionId, primer, seq, { agentLabel: session.agentLabel });
        session.scanPrimerBytes += primer.length;
      }
      if (primer.length === buf.length) return;
      buf = buf.subarray(primer.length);
    }
    session.transferChunks.push(buf);
    session.transferBytes += buf.length;
    session.transferSeq = seq;
    if (session.transferBytes >= transferBatchBytes) {
      flushTransfer(session);
      return;
    }
    if (!session.transferTimer) {
      session.transferTimer = setTimeoutFn(() => {
        session.transferTimer = null;
        flushTransfer(session);
      }, transferFlushMs);
      session.transferTimer?.unref?.();
    }
  };

  const open = (sessionId, {
    agentLabel = '',
    commitLog = null,
    publishTransport = null,
    onEvent = null,
    onDegraded = null,
  } = {}) => {
    const id = String(sessionId || '');
    let session = sessions.get(id);
    if (session) {
      session.agentLabel = agentLabel || session.agentLabel;
      if (commitLog) session.commitLog = commitLog;
      if (publishTransport) session.publishTransport = publishTransport;
      if (onEvent) session.onEvent = onEvent;
      if (onDegraded) session.onDegraded = onDegraded;
      return session.api;
    }
    session = {
      sessionId: id,
      agentLabel,
      nextSeq: 0,
      durableSeq: 0,
      durableAcks: new Set(),
      logFailed: false,
      transportSeq: 0,
      pendingEvents: [],
      transferChunks: [],
      transferBytes: 0,
      transferSeq: 0,
      transferTimer: null,
      scanPrimerBytes: 0,
      detectionDegraded: false,
      detectionGap: null,
      commitLog,
      publishTransport,
      onEvent,
      onDegraded,
    };
    ensurePool().open(id, { agentLabel });
    const api = {
      get sessionId() { return id; },
      get lastSeq() { return session.nextSeq; },
      get durableSeq() { return session.durableSeq; },
      get transportSeq() { return session.transportSeq; },
      get detectionDegraded() { return session.detectionDegraded; },
      get detectionGap() { return session.detectionGap; },
      get scanPrimerBytes() { return session.scanPrimerBytes; },
      get ingestPaused() { return ensurePool().ingestPaused; },
      push(chunk) {
        const buf = toBuffer(chunk);
        const seq = session.nextSeq + 1;
        session.nextSeq = seq;
        const failed = error => {
          if (session.logFailed) return;
          session.logFailed = true;
          session.pendingEvents = [];
          session.detectionDegraded = true;
          session.onDegraded?.({ sessionId: id, reason: `durable-log-write-failed: ${error?.message || error}` });
        };
        if (!session.logFailed) {
          try {
            if (!session.commitLog) throw new Error('missing durable log sink');
            const logResult = session.commitLog(buf, seq);
            if (logResult && typeof logResult.then === 'function') {
              logResult.then(value => value === false ? failed('write rejected') : commitDurable(session, seq), failed);
            } else if (logResult === false) failed('write rejected');
            else commitDurable(session, seq);
          } catch (error) { failed(error); }
        }
        if (typeof session.publishTransport === 'function') {
          transport.enqueue(id, buf, {
            seq,
            flush: (payload, info) => {
              try { session.publishTransport(payload, info); } catch { /* fanout is best-effort */ }
            },
          });
          commitTransport(session, seq);
        } else {
          commitTransport(session, seq);
        }
        enqueueTransfer(session, buf, seq);
        return { seq, bytes: buf.length, paused: ensurePool().ingestPaused };
      },
      close() {
        flushTransfer(session);
        transport.close(id);
        ensurePool().close(id);
        sessions.delete(id);
      },
    };
    session.api = api;
    sessions.set(id, session);
    return api;
  };

  return {
    open,
    get pool() { return ensurePool(); },
    get batcher() { return transport; },
    session(sessionId) {
      return sessions.get(String(sessionId || ''))?.api || null;
    },
    snapshot() {
      let transferBytes = 0;
      let transferTimers = 0;
      let pendingEvents = 0;
      for (const session of sessions.values()) {
        transferBytes += session.transferBytes;
        pendingEvents += session.pendingEvents.length;
        if (session.transferTimer) transferTimers += 1;
      }
      return {
        activeSessions: sessions.size,
        transferBytes,
        transferTimers,
        pendingEvents,
        transport: transport.snapshot?.() || null,
        workerPool: sharedPool?.snapshot?.() || null,
      };
    },
    async dispose() {
      for (const session of sessions.values()) {
        if (session.transferTimer) clearTimeoutFn(session.transferTimer);
      }
      sessions.clear();
      transport.flushAll();
      if (sharedPool?.dispose) await sharedPool.dispose();
      sharedPool = pool || null;
    },
  };
}

let sharedRuntime = null;

export function getSharedPtyStreamRuntime(options) {
  if (!sharedRuntime) sharedRuntime = createPtyStreamRuntime(options);
  return sharedRuntime;
}

export function attachPtyLiveSession(sessionId, options = {}) {
  return getSharedPtyStreamRuntime().open(sessionId, options);
}

export function sharedPtyStreamRuntimeSnapshot() {
  return sharedRuntime?.snapshot() || {
    activeSessions: 0,
    transferBytes: 0,
    transferTimers: 0,
    pendingEvents: 0,
    transport: null,
    workerPool: null,
  };
}

export {
  PTY_SCAN_OVERLAP_BYTES,
  PTY_SCAN_TAIL_BYTES,
};
