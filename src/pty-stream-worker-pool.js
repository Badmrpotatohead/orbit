import { Worker } from 'node:worker_threads';
import { heapPressureRatio, HEAP_PRESSURE_SOFT } from './memory-pressure-bounds.js';

export const PTY_STREAM_WORKER_COUNT = 2;
export const PTY_STREAM_BACKLOG_BYTES = 16 * 1024 * 1024;
export const PTY_STREAM_PRESSURE_BACKLOG_BYTES = 4 * 1024 * 1024;
export const PTY_STREAM_MAX_SESSIONS = 48;
export const PTY_STREAM_BATCH_BYTES = 16 * 1024;
const BACKLOG_RESUME_RATIO = 12 / 16;

/**
 * Retained per-session replay tail (C1, 2026-08-19).
 *
 * This is the ONLY copy of the stream the pool can rescan after a backpressure
 * drop, so it has to be able to hold a whole completion report — the thing the
 * drop is most likely to have eaten. It used to be PTY_SCAN_TAIL_BYTES (64KB),
 * which is the WORKER's rolling scan window and is sized for scan cost, not for
 * report coverage. Two different jobs, one constant; they are separated now.
 *
 * Sizing evidence (measured 2026-08-19 on this repo):
 *   - clean completion-log entries: p50 606B, p90 1.3KB, p99 3.4KB (n=2095,
 *     COMPLETION_LOG.archive.md)
 *   - RAW <completion_report>…</completion_report> spans in captured .pty.raw
 *     logs: 943B / 10KB / 22.7KB (n=4), raw:clean ratio 1.04-1.42 on a stub
 *     agent that does NOT repaint. A real TUI agent repaints the report region
 *     while it streams, which multiplies the raw span several times over, and a
 *     report carrying a full VERIFICATION section is an order of magnitude
 *     larger than the p99 above. 64KB is inside that range — i.e. a worst-case
 *     real report can already exceed the whole retained tail.
 *
 * 256KB gives ~10x headroom over the largest raw span actually observed while
 * staying far under the 16MB backlog ceiling that exists because of a real OOM
 * history (see PTY_STREAM_BACKLOG_BYTES). Worst case retention is
 * PTY_STREAM_MAX_SESSIONS * 256KB = 12MB, and eviction caps it there; typical
 * live concurrency is ~3 sessions (~768KB). This is a bounded bump, NOT
 * unbounded buffering.
 */
export const PTY_STREAM_REPLAY_TAIL_BYTES = 256 * 1024;

/** How many uncoverable-gap records a session keeps for diagnostics. */
const MAX_GAP_RECORDS = 20;

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value ?? ''), 'utf8');
}

function copyToArrayBuffer(buf) {
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return copy;
}

export function createPtyStreamWorkerPool({
  workerCount = PTY_STREAM_WORKER_COUNT,
  maxBacklogBytes = PTY_STREAM_BACKLOG_BYTES,
  batchBytes = PTY_STREAM_BATCH_BYTES,
  maxSessions = PTY_STREAM_MAX_SESSIONS,
  replayTailBytes = PTY_STREAM_REPLAY_TAIL_BYTES,
  WorkerImpl = Worker,
  workerUrl = new URL('./pty-stream-scan-worker.js', import.meta.url),
  onEvent = () => {},
  onDegraded = () => {},
  onBackpressure = () => {},
} = {}) {
  const size = Math.max(1, Math.min(2, Number(workerCount) || PTY_STREAM_WORKER_COUNT));
  const tailCapacity = Math.max(1024, Number(replayTailBytes) || PTY_STREAM_REPLAY_TAIL_BYTES);
  const workers = [];
  const sessions = new Map();
  const sessionOrder = [];
  let rrCursor = 0;
  let queuedBytes = 0;
  let ingestPaused = false;
  let nextWorker = 0;
  let disposed = false;

  const setPaused = (paused) => {
    if (ingestPaused === paused) return;
    ingestPaused = paused;
    try { onBackpressure({ paused, queuedBytes }); } catch { /* advisory */ }
  };

  const postToWorker = (workerIndex, message, transferList) => {
    const slot = workers[workerIndex];
    if (!slot?.worker) return false;
    try {
      if (transferList?.length) slot.worker.postMessage(message, transferList);
      else slot.worker.postMessage(message);
      return true;
    } catch {
      return false;
    }
  };

  const effectiveBacklogBytes = () => (
    heapPressureRatio() >= HEAP_PRESSURE_SOFT
      ? Math.min(maxBacklogBytes, PTY_STREAM_PRESSURE_BACKLOG_BYTES)
      : maxBacklogBytes
  );

  // Preserve the original 12MB/16MB hysteresis at every effective ceiling,
  // including the 4MB ceiling used while the process is under heap pressure.
  const effectiveBacklogResumeBytes = () => Math.floor(
    effectiveBacklogBytes() * BACKLOG_RESUME_RATIO
  );

  const getSession = (sessionId, { create = false, agentLabel = '' } = {}) => {
    const id = String(sessionId || '');
    let session = sessions.get(id);
    if (!session && create) {
      session = {
        sessionId: id,
        agentLabel,
        workerIndex: nextWorker % size,
        deque: [],
        bytes: 0,
        tail: Buffer.alloc(0),
        lastSeq: 0,
        // detectionDegraded = "this session may have MISSED report text".
        // scanStopped   = "scanning is over for this session, permanently".
        // They used to be the same flag, which forced a choice between lying
        // (never degrade on a drop) and going blind (degrade and stop scanning).
        // Split, a backpressure drop can honestly report degradation while the
        // session keeps scanning and the drop is replayed on pressure clear.
        detectionDegraded: false,
        degradedReason: null,
        scanStopped: false,
        // Open backpressure-drop episode, or null. See recordDrop().
        dropEpisode: null,
        // Drops the retained tail provably could NOT cover. Diagnostics only —
        // an empty array means "no known blind span", which is a claim we can
        // only make because coverage is checked, not assumed.
        gapSpans: [],
        opened: false,
      };
      nextWorker += 1;
      sessions.set(id, session);
      sessionOrder.push(id);
      while (sessions.size > maxSessions && sessionOrder.length > 1) {
        const oldestId = sessionOrder.shift();
        if (!oldestId || oldestId === id) continue;
        const oldest = sessions.get(oldestId);
        if (!oldest) continue;
        queuedBytes -= oldest.bytes;
        oldest.bytes = 0;
        oldest.deque = [];
        sessions.delete(oldestId);
        // LRU eviction must tear the session down exactly like close() does.
        // Dropping the map entry alone leaves the worker thread holding that
        // session's incremental scanner (and its retained tail) forever, so a
        // long-lived server accumulates dead per-session scanner state off the
        // main heap where it is invisible to a main-thread heap snapshot.
        postToWorker(oldest.workerIndex, { type: 'close', sessionId: oldestId });
        // C1 (2026-08-19): eviction is the END of marker detection for that run,
        // and it used to happen in total silence — the owning run kept waiting
        // for a completion_report that could no longer be produced. Fire the
        // same degradation callback a failed worker recovery fires, so the run
        // learns detection stopped and falls through to the C2 git-evidence
        // settlement path instead of hanging.
        oldest.detectionDegraded = true;
        oldest.degradedReason = 'session-evicted';
        oldest.scanStopped = true;
        try {
          onDegraded({
            sessionId: oldestId,
            reason: `session evicted at pool capacity (${maxSessions} sessions)`,
            evicted: true,
          });
        } catch { /* advisory */ }
      }
      if (rrCursor >= sessionOrder.length) rrCursor = 0;
      if (queuedBytes <= effectiveBacklogResumeBytes()) setPaused(false);
    }
    return session;
  };

  const trimTail = (session, incoming) => {
    const combined = Buffer.concat([session.tail, incoming], session.tail.length + incoming.length);
    session.tail = combined.length > tailCapacity
      ? combined.subarray(combined.length - tailCapacity)
      : combined;
    // Every byte that reaches the tail counts toward the span an open drop
    // episode would have to replay, whether it was accepted or dropped. That is
    // what makes coverage provable instead of hopeful.
    if (session.dropEpisode) session.dropEpisode.spanBytes += incoming.length;
  };

  /**
   * A chunk was refused because the backlog is at its ceiling. The bytes still
   * reached the retained tail (trimTail runs first, unconditionally), so this is
   * recoverable — but until it IS recovered the session is genuinely blind for
   * that span, and says so. No onDegraded here: the callback is terminal in
   * every consumer (server.js latches _ptyDetectionDegraded for the run), and a
   * drop that the tail covers is not terminal.
   */
  const recordDrop = (session, byteLength) => {
    const now = Date.now();
    if (!session.dropEpisode) {
      session.dropEpisode = {
        droppedBytes: 0,
        // trimTail already ran for this chunk but the episode did not exist yet,
        // so seed the span with it rather than double-counting below.
        spanBytes: byteLength,
        firstAt: now,
        lastAt: now,
      };
    }
    session.dropEpisode.droppedBytes += byteLength;
    session.dropEpisode.lastAt = now;
    session.detectionDegraded = true;
    session.degradedReason = 'backpressure-drop';
  };

  /**
   * Pressure cleared. For every session with an open drop episode, decide
   * honestly whether the retained tail can cover the whole span that went
   * unscanned:
   *   - covered   -> requeue the tail as a normal scan chunk (the worker regexes
   *                  the whole replayed window, so a report that landed INSIDE
   *                  the dropped span is still detected) and clear the degraded
   *                  flag. This is the ONLY place it is ever cleared.
   *   - uncovered -> keep the session degraded, record the gap span, and fire
   *                  onDegraded so the run knows to settle on git evidence.
   * Returns true when it queued replay work.
   */
  const replayDroppedSpans = () => {
    let queued = false;
    for (const session of sessions.values()) {
      const episode = session.dropEpisode;
      if (!episode) continue;
      if (session.scanStopped) { session.dropEpisode = null; continue; }
      const covered = episode.spanBytes <= session.tail.length;
      if (covered && session.tail.length) {
        const buffer = Buffer.from(session.tail);
        // Sent as a normal 'chunk', NOT 'replay'. 'replay' means resetFromTail,
        // which reseeds the scanner and only scans the trailing overlap window —
        // right for a worker restart, useless here, because the report we are
        // hunting is somewhere inside the span, not necessarily at its end.
        // Re-feeding bytes the scanner already saw is safe: the completion latch
        // is built to tolerate repeated/partial blocks (TUI repaint shrapnel)
        // and will not re-emit an already-latched report.
        session.deque.unshift({ seq: session.lastSeq, buffer, gapReplay: true });
        session.bytes += buffer.length;
        queuedBytes += buffer.length;
        session.dropEpisode = null;
        if (session.degradedReason === 'backpressure-drop') {
          session.detectionDegraded = false;
          session.degradedReason = null;
        }
        queued = true;
        continue;
      }
      const gap = {
        droppedBytes: episode.droppedBytes,
        spanBytes: episode.spanBytes,
        retainedTailBytes: session.tail.length,
        uncoveredBytes: Math.max(0, episode.spanBytes - session.tail.length),
        firstDropAt: new Date(episode.firstAt).toISOString(),
        lastDropAt: new Date(episode.lastAt).toISOString(),
        atSeq: session.lastSeq,
      };
      session.gapSpans.push(gap);
      while (session.gapSpans.length > MAX_GAP_RECORDS) session.gapSpans.shift();
      session.dropEpisode = null;
      session.detectionDegraded = true;
      session.degradedReason = 'backpressure-gap';
      try {
        onDegraded({
          sessionId: session.sessionId,
          reason: `backpressure gap of ${gap.spanBytes}B exceeds the ${gap.retainedTailBytes}B retained replay tail (${gap.uncoveredBytes}B unrecoverable)`,
          gap,
        });
      } catch { /* advisory */ }
    }
    return queued;
  };

  const takeFairJob = () => {
    if (!sessionOrder.length) return null;
    const start = rrCursor % sessionOrder.length;
    for (let i = 0; i < sessionOrder.length; i += 1) {
      const index = (start + i) % sessionOrder.length;
      const session = sessions.get(sessionOrder[index]);
      if (!session?.deque.length) continue;
      rrCursor = (index + 1) % sessionOrder.length;
      const job = session.deque.shift();
      session.bytes -= job.buffer.length;
      queuedBytes -= job.buffer.length;
      if (queuedBytes <= effectiveBacklogResumeBytes()) setPaused(false);
      return { session, job };
    }
    return null;
  };

  const drain = () => {
    for (;;) {
      const next = takeFairJob();
      if (!next) return;
      const { session, job } = next;
      // scanStopped, not detectionDegraded: a session degraded by a recoverable
      // backpressure drop must keep draining, otherwise the drop is exactly the
      // permanent blindness this stage exists to remove.
      if (session.scanStopped) continue;
      const slot = workers[session.workerIndex];
      if (!slot?.ready) {
        session.deque.unshift(job);
        session.bytes += job.buffer.length;
        queuedBytes += job.buffer.length;
        return;
      }
      if (!session.opened) {
        const opened = postToWorker(session.workerIndex, {
          type: 'open',
          sessionId: session.sessionId,
          agentLabel: session.agentLabel,
          seq: session.lastSeq,
        });
        session.opened = opened;
      }
      const ab = copyToArrayBuffer(job.buffer);
      const ok = postToWorker(session.workerIndex, {
        type: job.replay ? 'replay' : 'chunk',
        source: job.replay || job.gapReplay ? 'recovery' : 'agent',
        sessionId: session.sessionId,
        agentLabel: session.agentLabel,
        seq: job.seq,
        buffer: ab,
      }, [ab]);
      if (!ok) {
        session.deque.unshift(job);
        session.bytes += job.buffer.length;
        queuedBytes += job.buffer.length;
        return;
      }
    }
  };

  // Pressure only ever clears inside drain() (takeFairJob is the sole place
  // queuedBytes goes down), so the resume-replay check belongs on the way OUT of
  // the outermost drain — never inside it, which would re-enter takeFairJob
  // mid-iteration. pumpDepth is the re-entrancy guard for the pump() calls that
  // restartWorker/replaySessionsForWorker make from within a pump.
  let pumpDepth = 0;
  const pump = () => {
    if (disposed) return;
    pumpDepth += 1;
    try {
      drain();
      if (pumpDepth === 1 && !ingestPaused && replayDroppedSpans()) drain();
    } finally {
      pumpDepth -= 1;
    }
  };

  const handleWorkerMessage = (workerIndex, message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      if (workers[workerIndex]) workers[workerIndex].ready = true;
      pump();
      return;
    }
    if (message.type === 'marker' || message.type === 'turn_idle') {
      try { onEvent(message); } catch { /* listener errors stay off the worker */ }
      return;
    }
    if (message.type === 'error') {
      const session = sessions.get(String(message.sessionId || ''));
      if (session) restartWorker(workerIndex, new Error(message.error || 'scan worker error'));
    }
  };

  const replaySessionsForWorker = (workerIndex) => {
    for (const session of sessions.values()) {
      if (session.workerIndex !== workerIndex || session.scanStopped) continue;
      session.opened = false;
      if (session.tail.length) {
        session.deque.unshift({
          seq: session.lastSeq,
          buffer: Buffer.from(session.tail),
          replay: true,
        });
        session.bytes += session.tail.length;
        queuedBytes += session.tail.length;
      }
    }
    pump();
  };

  function spawnWorker(workerIndex) {
    const slot = { worker: null, ready: false, generation: (workers[workerIndex]?.generation || 0) + 1 };
    try {
      const worker = new WorkerImpl(workerUrl, { execArgv: [] });
      slot.worker = worker;
      worker.on('message', (message) => handleWorkerMessage(workerIndex, message));
      worker.on('error', (error) => restartWorker(workerIndex, error));
      worker.on('exit', (code) => {
        if (code !== 0) restartWorker(workerIndex, new Error(`pty scan worker exited ${code}`));
      });
      workers[workerIndex] = slot;
      return true;
    } catch (error) {
      workers[workerIndex] = { worker: null, ready: false, generation: slot.generation };
      return error;
    }
  }

  function restartWorker(workerIndex, error) {
    const slot = workers[workerIndex];
    if (!slot) return;
    try { slot.worker?.removeAllListeners?.(); } catch { /* ignore */ }
    try { slot.worker?.terminate?.(); } catch { /* ignore */ }
    workers[workerIndex] = { worker: null, ready: false, generation: slot.generation };
    const spawned = spawnWorker(workerIndex);
    if (spawned !== true) {
      for (const session of sessions.values()) {
        if (session.workerIndex !== workerIndex) continue;
        session.detectionDegraded = true;
        session.degradedReason = 'worker-recovery-failed';
        session.scanStopped = true;
        try {
          onDegraded({
            sessionId: session.sessionId,
            reason: spawned?.message || error?.message || 'worker recovery failed',
          });
        } catch { /* advisory */ }
      }
      return;
    }
    replaySessionsForWorker(workerIndex);
  }

  for (let i = 0; i < size; i += 1) {
    spawnWorker(i);
  }

  return {
    workerCount: size,
    maxBacklogBytes,
    get queuedBytes() { return queuedBytes; },
    get ingestPaused() { return ingestPaused; },
    sessionState(sessionId) {
      const session = sessions.get(String(sessionId || ''));
      if (!session) return null;
      return {
        sessionId: session.sessionId,
        lastSeq: session.lastSeq,
        queuedBytes: session.bytes,
        detectionDegraded: session.detectionDegraded,
        degradedReason: session.degradedReason,
        scanStopped: session.scanStopped,
        tailBytes: session.tail.length,
        tailCapacity,
        // Live drop episode (chunks refused, not yet replayed) and the frozen
        // record of spans the tail could not cover. Diagnostics read these, so
        // they must never be inferred — a run that reports "no gaps" is making a
        // checked claim.
        droppedBytes: session.dropEpisode?.droppedBytes || 0,
        pendingDropSpanBytes: session.dropEpisode?.spanBytes || 0,
        gapSpans: session.gapSpans.slice(),
      };
    },
    snapshot() {
      let retainedTailBytes = 0;
      let pendingJobs = 0;
      let gapRecords = 0;
      for (const session of sessions.values()) {
        retainedTailBytes += session.tail.length;
        pendingJobs += session.deque.length;
        gapRecords += session.gapSpans.length;
      }
      return {
        workerCount: workers.length,
        readyWorkers: workers.filter(slot => slot?.ready).length,
        activeSessions: sessions.size,
        queuedBytes,
        pendingJobs,
        retainedTailBytes,
        gapRecords,
        ingestPaused,
        limits: { maxSessions, maxBacklogBytes, replayTailBytes: tailCapacity },
      };
    },
    open(sessionId, { agentLabel = '' } = {}) {
      const session = getSession(sessionId, { create: true, agentLabel });
      session.agentLabel = agentLabel || session.agentLabel;
      return session;
    },
    /**
     * Enqueue a chunk for scanning. Returns
     * `{ seq, accepted, paused, degraded, dropped }`.
     *
     * When the backlog ceiling is breached, ingest pauses and the chunk is
     * refused — but the retained replay tail is updated FIRST, unconditionally,
     * so the refused bytes are still recoverable. The refusal opens a drop
     * episode (`degraded: false`, `dropped: true`): detection is degraded right
     * now, but not necessarily lost. When pressure clears, pump() replays the
     * tail if it provably covers the whole dropped span, and only records an
     * unrecoverable gap (and fires onDegraded) when it does not.
     */
    enqueue(sessionId, bytes, seq, { agentLabel = '', replay = false } = {}) {
      const session = getSession(sessionId, { create: true, agentLabel });
      const buffer = toBuffer(bytes);
      session.lastSeq = Math.max(session.lastSeq, Number(seq) || 0);
      trimTail(session, buffer);
      if (!workers[session.workerIndex]?.worker) {
        session.detectionDegraded = true;
        session.degradedReason = 'scan-worker-unavailable';
        session.scanStopped = true;
        try { onDegraded({ sessionId: session.sessionId, reason: 'scan worker unavailable' }); } catch { /* advisory */ }
        return { seq: session.lastSeq, accepted: false, paused: ingestPaused, degraded: true, dropped: true };
      }
      if (session.scanStopped) {
        return { seq: session.lastSeq, accepted: false, paused: ingestPaused, degraded: true, dropped: true };
      }
      if (!replay && ingestPaused) {
        recordDrop(session, buffer.length);
        return { seq: session.lastSeq, accepted: false, paused: true, degraded: false, dropped: true };
      }
      const backlogCeiling = effectiveBacklogBytes();
      if (!replay && queuedBytes + buffer.length > backlogCeiling) {
        setPaused(true);
        recordDrop(session, buffer.length);
        return { seq: session.lastSeq, accepted: false, paused: true, degraded: false, dropped: true };
      }
      session.deque.push({ seq: session.lastSeq, buffer: Buffer.from(buffer), replay });
      session.bytes += buffer.length;
      queuedBytes += buffer.length;
      if (queuedBytes >= backlogCeiling) setPaused(true);
      pump();
      return { seq: session.lastSeq, accepted: true, paused: ingestPaused, degraded: false, dropped: false };
    },
    close(sessionId) {
      const session = sessions.get(String(sessionId || ''));
      if (!session) return;
      queuedBytes -= session.bytes;
      session.bytes = 0;
      session.deque = [];
      sessions.delete(session.sessionId);
      const orderIndex = sessionOrder.indexOf(session.sessionId);
      if (orderIndex >= 0) sessionOrder.splice(orderIndex, 1);
      if (rrCursor >= sessionOrder.length) rrCursor = 0;
      postToWorker(session.workerIndex, { type: 'close', sessionId: session.sessionId });
      if (queuedBytes <= effectiveBacklogResumeBytes()) setPaused(false);
      // Closing a loud session is one of the ways pressure clears for everybody
      // else; give the surviving sessions their resume-replay pass.
      pump();
    },
    crashWorkerForTest(workerIndex = 0, error = new Error('test crash')) {
      restartWorker(workerIndex, error);
    },
    async dispose() {
      disposed = true;
      const pending = workers.map((slot) => {
        try { slot.worker?.removeAllListeners?.(); } catch { /* ignore */ }
        return Promise.resolve(slot.worker?.terminate?.()).catch(() => {});
      });
      workers.length = 0;
      sessions.clear();
      sessionOrder.length = 0;
      queuedBytes = 0;
      await Promise.all(pending);
    },
  };
}
