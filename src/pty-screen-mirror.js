import xtermHeadless from '@xterm/headless';
import xtermSerialize from '@xterm/addon-serialize';

const { Terminal: HeadlessTerminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;

const DEFAULT_SCROLLBACK = 200;
const DEFAULT_DEBOUNCE_MS = 75;
const DEFAULT_MAX_PENDING_BYTES = 64 * 1024;
// 1005 UTF-8, 1006 SGR, 1015 urxvt, 1016 SGR-pixels mouse report encodings.
const MOUSE_ENCODING_MODES = new Set([1005, 1006, 1015, 1016]);

function positiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function boundedDiagnostic(error) {
  const message = String(error?.message || error || 'unknown mirror failure')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 400);
  return `[pty-screen-mirror] disabled after parser failure: ${message}`;
}

function readTerminalText(term) {
  const buffer = term?.buffer?.active;
  if (!buffer) return '';
  const lines = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    lines.push(line ? line.translateToString(true) : '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

/**
 * Maintain a bounded, display-less xterm screen for one live PTY.
 *
 * `beginSnapshot()` establishes its cutoff synchronously. Every parser operation
 * before that call is queued ahead of serialize(), and every later feed is queued
 * behind it, so callers can buffer post-cutoff PTY frames while serialization is
 * pending without losing or duplicating bytes.
 */
export function createPtyScreenMirror({
  cols,
  rows,
  scrollback = DEFAULT_SCROLLBACK,
  maxScrollback = DEFAULT_SCROLLBACK,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxPendingBytes = DEFAULT_MAX_PENDING_BYTES,
  onDiagnostic = null,
  testHooks = null,
} = {}) {
  let currentCols = positiveInteger(cols, 80, 400);
  let currentRows = positiveInteger(rows, 24, 120);
  const scrollbackCap = positiveInteger(maxScrollback, DEFAULT_SCROLLBACK, 50_000);
  const boundedScrollback = Math.min(scrollbackCap, Math.max(0, Math.floor(Number(scrollback) || 0)));
  const flushDelayMs = positiveInteger(debounceMs, DEFAULT_DEBOUNCE_MS, 1000);
  const pendingLimit = positiveInteger(maxPendingBytes, DEFAULT_MAX_PENDING_BYTES, 16 * 1024 * 1024);
  const createTerminal = testHooks?.createTerminal
    || ((options) => new HeadlessTerminal(options));
  const createSerializeAddon = testHooks?.createSerializeAddon
    || (() => new SerializeAddon());

  let terminal = null;
  let serializeAddon = null;
  // SerializeAddon restores the mouse TRACKING mode (?1000/?1002/?1003) but not
  // the mouse ENCODING mode (?1005/?1006/?1015/?1016). A viewer seeded from the
  // snapshot then reports mouse motion in legacy X10 form (ESC [ M + 3 bytes)
  // to an agent that asked for SGR. The agent reads the lone ESC as an
  // interrupt and the trailing bytes as typed text: opening a run's CLI pane
  // and moving the mouse over it cancelled a pending permission question and
  // sent "2"/"Y" as a user message (#8553 q13285 transcript 2026-11-21T05:58,
  // HereForIt #1541). Track the encoding here and replay it with the snapshot.
  let mouseEncodingMode = 0;
  let pendingChunks = [];
  let pendingBytes = 0;
  let flushTimer = null;
  let operationTail = Promise.resolve();
  let currentWriteReject = null;
  let disposed = false;
  let disabled = false;
  let failure = null;
  let diagnosticEmitted = false;
  let feedSequence = 0;

  const stats = {
    inputChunks: 0,
    bytesReceived: 0,
    bytesParsed: 0,
    droppedBytes: 0,
    writeCalls: 0,
    serializeCalls: 0,
    snapshotCalls: 0,
    earlyFlushes: 0,
    inFlightWrites: 0,
    maxInFlightWrites: 0,
    peakPendingBytes: 0,
  };

  const trackMouseEncoding = (term) => {
    const parser = term?.parser;
    if (!parser || typeof parser.registerCsiHandler !== 'function') return;
    const apply = (params, enabled) => {
      for (const raw of params || []) {
        const mode = Array.isArray(raw) ? Number(raw[0]) : Number(raw);
        if (!MOUSE_ENCODING_MODES.has(mode)) continue;
        if (enabled) mouseEncodingMode = mode;
        else if (mouseEncodingMode === mode) mouseEncodingMode = 0;
      }
      return false; // observe only; xterm still applies the mode itself
    };
    parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => apply(params, true));
    parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => apply(params, false));
  };

  const clearFlushTimer = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
  };

  const releaseTerminal = () => {
    const addon = serializeAddon;
    const term = terminal;
    serializeAddon = null;
    terminal = null;
    try { addon?.dispose?.(); } catch { /* fail-open teardown */ }
    try { term?.dispose?.(); } catch { /* fail-open teardown */ }
  };

  const disable = (error) => {
    if (disabled || disposed) return;
    disabled = true;
    failure = error instanceof Error ? error : new Error(String(error || 'mirror disabled'));
    clearFlushTimer();
    pendingChunks = [];
    pendingBytes = 0;
    if (currentWriteReject) {
      const reject = currentWriteReject;
      currentWriteReject = null;
      try { reject(failure); } catch { /* already settled */ }
    }
    releaseTerminal();
    if (!diagnosticEmitted) {
      diagnosticEmitted = true;
      try {
        const message = boundedDiagnostic(failure);
        if (typeof onDiagnostic === 'function') onDiagnostic(message);
        else console.warn(message);
      } catch { /* a diagnostic must never affect PTY output */ }
    }
  };

  try {
    terminal = createTerminal({
      cols: currentCols,
      rows: currentRows,
      scrollback: boundedScrollback,
      allowProposedApi: true,
    });
    serializeAddon = createSerializeAddon();
    terminal.loadAddon(serializeAddon);
    trackMouseEncoding(terminal);
  } catch (error) {
    disable(error);
  }

  const inactiveError = () => failure || new Error(disposed ? 'PTY screen mirror disposed' : 'PTY screen mirror unavailable');

  const enqueueOperation = (operation) => {
    const result = operationTail.then(async () => {
      if (disposed || disabled || !terminal) throw inactiveError();
      return operation();
    });
    operationTail = result.catch((error) => {
      if (!disposed) disable(error);
    });
    return result;
  };

  const enqueueWrite = (chunk) => {
    if (!chunk?.length) return Promise.resolve();
    const result = enqueueOperation(async () => {
      const term = terminal;
      if (!term) throw inactiveError();
      stats.writeCalls += 1;
      stats.inFlightWrites += 1;
      stats.maxInFlightWrites = Math.max(stats.maxInFlightWrites, stats.inFlightWrites);
      try {
        await new Promise((resolve, reject) => {
          currentWriteReject = reject;
          try {
            term.write(chunk, () => {
              currentWriteReject = null;
              resolve();
            });
          } catch (error) {
            currentWriteReject = null;
            reject(error);
          }
        });
        stats.bytesParsed += chunk.length;
        try { testHooks?.onParserWrite?.(chunk); } catch { /* test telemetry is non-critical */ }
      } finally {
        stats.inFlightWrites = Math.max(0, stats.inFlightWrites - 1);
      }
    });
    result.catch(() => {});
    return result;
  };

  const takePendingBatch = () => {
    clearFlushTimer();
    if (!pendingBytes) return null;
    const batch = pendingChunks.length === 1
      ? pendingChunks[0]
      : Buffer.concat(pendingChunks, pendingBytes);
    pendingChunks = [];
    pendingBytes = 0;
    return batch;
  };

  const flushPending = () => {
    const batch = takePendingBatch();
    return batch ? enqueueWrite(batch) : Promise.resolve();
  };

  const scheduleFlush = () => {
    if (flushTimer || disposed || disabled) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      try { flushPending(); } catch (error) { disable(error); }
    }, flushDelayMs);
    flushTimer.unref?.();
  };

  const feed = (data) => {
    if (disposed || disabled || data == null) return false;
    try {
      const chunk = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data));
      if (!chunk.length) return true;
      feedSequence += 1;
      stats.inputChunks += 1;
      stats.bytesReceived += chunk.length;
      pendingChunks.push(chunk);
      pendingBytes += chunk.length;
      stats.peakPendingBytes = Math.max(stats.peakPendingBytes, pendingBytes);
      if (pendingBytes >= pendingLimit) {
        stats.earlyFlushes += 1;
        flushPending();
      } else {
        scheduleFlush();
      }
      return true;
    } catch (error) {
      disable(error);
      return false;
    }
  };

  const beginSnapshot = () => {
    const cutoff = feedSequence;
    if (disposed || disabled || !serializeAddon) {
      const promise = Promise.reject(inactiveError());
      promise.catch(() => {});
      return { cutoff, promise };
    }
    stats.snapshotCalls += 1;
    flushPending();
    const promise = enqueueOperation(async () => {
      if (typeof testHooks?.beforeSerialize === 'function') {
        await testHooks.beforeSerialize({ cutoff });
      }
      if (disposed || disabled || !serializeAddon) throw inactiveError();
      stats.serializeCalls += 1;
      const serialized = serializeAddon.serialize();
      return mouseEncodingMode ? `${serialized}[?${mouseEncodingMode}h` : serialized;
    });
    promise.catch(() => {});
    return { cutoff, promise };
  };

  const snapshot = () => beginSnapshot().promise;

  // Unlike SerializeAddon output, this is the resolved virtual screen itself:
  // no CSI cursor moves remain for a later consumer to misinterpret or delete.
  // It intentionally shares the live PTY parser rather than introducing a
  // second ANSI implementation for durable evidence.
  const snapshotText = () => {
    const cutoff = beginSnapshot();
    const promise = cutoff.promise.then(() => readTerminalText(terminal));
    promise.catch(() => {});
    return promise;
  };

  const resize = (nextCols, nextRows) => {
    if (disposed || disabled) return Promise.reject(inactiveError());
    const normalizedCols = positiveInteger(nextCols, currentCols, 400);
    const normalizedRows = positiveInteger(nextRows, currentRows, 120);
    flushPending();
    const result = enqueueOperation(() => {
      terminal.resize(normalizedCols, normalizedRows);
      currentCols = normalizedCols;
      currentRows = normalizedRows;
    });
    result.catch(() => {});
    return result;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearFlushTimer();
    pendingChunks = [];
    pendingBytes = 0;
    if (currentWriteReject) {
      const reject = currentWriteReject;
      currentWriteReject = null;
      try { reject(new Error('PTY screen mirror disposed')); } catch { /* already settled */ }
    }
    releaseTerminal();
  };

  const getStats = () => ({
    ...stats,
    pendingBytes,
    cols: currentCols,
    rows: currentRows,
    scrollback: boundedScrollback,
    maxPendingBytes: pendingLimit,
    disposed,
    disabled,
  });

  return {
    feed,
    flush: flushPending,
    beginSnapshot,
    snapshot,
    snapshotText,
    resize,
    dispose,
    getStats,
    get disabled() { return disabled; },
    get disposed() { return disposed; },
  };
}
