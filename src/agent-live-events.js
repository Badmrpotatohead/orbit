import {
  _drainCodexDiagnosticQueue,
  _extractCodexJsonEvents,
  _filterCodexPlaintextFallback,
  _flushCodexDiagnosticCoordinator,
  _queueCodexDiagnostic,
  _queueCodexPlaintextFallback,
  stripAnsi,
} from './codex-stream.js';
import { classifyRawEnvelope, emitEnvelopePair } from './agent-stream-contract.js';

const GEMINI_RENDER_EVENT_TYPES = new Set(['message', 'tool_use', 'tool_result', 'error', 'result']);

function scopedBase({ project, sessionId, queueRowId }) {
  return {
    project,
    sessionId,
    queueRowId: queueRowId ?? null,
    ts: new Date().toISOString(),
  };
}

function emitRawFallback(broadcastDeployEvent, agent, scope, data, meta = {}) {
  const pair = classifyRawEnvelope(agent, data, scope, meta);
  if (meta.rawFirst === true && pair?.raw) {
    broadcastDeployEvent(pair.raw);
    if (pair.semantic) broadcastDeployEvent(pair.semantic);
    return (pair.semantic ? 1 : 0) + 1;
  }
  const emitted = emitEnvelopePair(broadcastDeployEvent, pair);
  return emitted.semantic + emitted.raw;
}

function emitCodexCoordinatorQueue(broadcastDeployEvent, state, scope) {
  let structured = 0;
  let fallback = 0;
  for (const item of _drainCodexDiagnosticQueue(state.codexJsonState)) {
    if (item.type === 'diagnostic') {
      broadcastDeployEvent({ type: 'codex-event', ...scopedBase(scope), event: item.event });
      structured++;
      continue;
    }
    if (item.type === 'stdout') {
      const text = _filterCodexPlaintextFallback(stripAnsi(item.text));
      if (text) fallback += emitRawFallback(broadcastDeployEvent, 'codex', scope, `${text}\n`, { ...item.meta, rawFirst: true });
    }
  }
  return { structured, fallback };
}

function codexStreamKey(scope = {}) {
  return [
    scope.project || 'project',
    scope.sessionId || 'session',
    scope.queueRowId ?? 'queue',
  ].join(':');
}

export function emitCodexLiveEvents(rawChunk, state = {}, scope = {}, broadcastDeployEvent) {
  if (typeof broadcastDeployEvent !== 'function') return { structured: 0, fallback: 0 };
  if (!state.codexJsonState) state.codexJsonState = { buffer: '' };
  state.codexJsonState.streamKey ||= codexStreamKey(scope);
  let structured = 0;
  let fallback = 0;
  let parsed;
  try {
    parsed = _extractCodexJsonEvents(rawChunk, state.codexJsonState);
  } catch (err) {
    const text = Buffer.isBuffer(rawChunk) ? rawChunk.toString('utf8') : String(rawChunk ?? '');
    state.codexJsonState.diagnosticCoordinator ??= {
      streamOffset: 0,
      sequence: 0,
      pendingDiagnostics: new Map(),
      queue: [],
      lastFailureKey: null,
      segmentKeys: new Map(),
      rawFallbackKeys: new Set(),
    };
    const coord = state.codexJsonState.diagnosticCoordinator;
    const diagnostic = _queueCodexDiagnostic(coord, {
      type: 'codex-diagnostic',
      level: 'error',
      reason: 'parser_failure',
      message: `Codex stream parsing failed: ${err?.message || 'unknown parser error'}`,
      bufferSize: text.length,
      fallbackRendered: !!text,
      segmentKey: `${state.codexJsonState.streamKey}:parser_failure:${Number(coord.streamOffset || 0)}`,
    }, coord.streamOffset);
    _queueCodexPlaintextFallback(state.codexJsonState, text, { reason: 'parser_failure', rawType: 'codex-parser-failure', suppressSemantic: true, diagnosticKey: diagnostic.diagnosticKey });
    const emitted = emitCodexCoordinatorQueue(broadcastDeployEvent, state, scope);
    structured += emitted.structured;
    fallback += emitted.fallback;
    return { structured, fallback };
  }

  for (const event of parsed.events || []) {
    if (event?.type === 'codex-diagnostic') continue;
    broadcastDeployEvent({ type: 'codex-event', ...scopedBase(scope), event });
    structured++;
  }
  for (const line of parsed.stdout || []) {
    const text = _filterCodexPlaintextFallback(line);
    if (text) _queueCodexPlaintextFallback(state.codexJsonState, text, { reason: 'codex-parser-leftover', rawType: 'codex-parser-leftover', classification: 'Info', suppressSemantic: false });
  }
  const emitted = emitCodexCoordinatorQueue(broadcastDeployEvent, state, scope);
  structured += emitted.structured;
  fallback += emitted.fallback;
  return { structured, fallback };
}

export function flushCodexLiveEvents(state = {}, scope = {}, broadcastDeployEvent) {
  if (state.codexJsonState) state.codexJsonState.streamKey ||= codexStreamKey(scope);
  const pending = state.codexJsonState?.buffer || '';
  let structured = 0;
  let fallback = 0;
  if (pending.trim()) {
    state.codexJsonState.buffer = '';
    _queueCodexPlaintextFallback(state.codexJsonState, pending, { reason: 'codex-buffer-flush', rawType: 'codex-buffer-flush', flush: true });
  }
  for (const item of _flushCodexDiagnosticCoordinator(state.codexJsonState || {})) {
    if (item.type === 'diagnostic') {
      broadcastDeployEvent({ type: 'codex-event', ...scopedBase(scope), event: item.event });
      structured++;
    } else if (item.type === 'stdout') {
      const text = _filterCodexPlaintextFallback(stripAnsi(item.text));
      if (text) fallback += emitRawFallback(broadcastDeployEvent, 'codex', scope, `${text}\n`, item.meta);
    }
  }
  return { structured, fallback };
}

export function emitGeminiLiveEvents(rawChunk, state = {}, scope = {}, broadcastDeployEvent) {
  if (typeof broadcastDeployEvent !== 'function') return { structured: 0, fallback: 0 };
  const text = Buffer.isBuffer(rawChunk) ? rawChunk.toString('utf8') : String(rawChunk ?? '');
  state.lineBuffer = `${state.lineBuffer || ''}${text}`;
  const lines = state.lineBuffer.split(/\r?\n/);
  state.lineBuffer = lines.pop() || '';
  // #2922i: hard-cap the carry-over buffer. Normally this is just the trailing partial
  // line, but a Gemini stream that emits one very long line or stops sending newlines
  // would grow it without bound - a single session can then balloon the V8 heap to a
  // gigabyte and trigger the GC-pause/paging freezes. 8MB is far beyond any real
  // stream-json line; past that the data isn't line-oriented and the old head is junk.
  if (state.lineBuffer.length > 8 * 1024 * 1024) state.lineBuffer = state.lineBuffer.slice(-1024 * 1024);

  let structured = 0;
  let fallback = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (GEMINI_RENDER_EVENT_TYPES.has(event?.type)) {
        broadcastDeployEvent({ type: 'gemini-event', ...scopedBase(scope), event });
        structured++;
      } else {
        fallback += emitRawFallback(broadcastDeployEvent, 'gemini', scope, `${stripAnsi(line)}\n`, { reason: 'gemini-non-render-json', rawType: 'gemini-non-render-json' });
      }
    } catch {
      fallback += emitRawFallback(broadcastDeployEvent, 'gemini', scope, `${stripAnsi(line)}\n`, { reason: 'gemini-parser-leftover', rawType: 'gemini-parser-leftover' });
    }
  }
  return { structured, fallback };
}

export function flushGeminiLiveEvents(state = {}, scope = {}, broadcastDeployEvent) {
  const pending = state.lineBuffer || '';
  state.lineBuffer = '';
  if (!pending.trim()) return { structured: 0, fallback: 0 };
  return { structured: 0, fallback: emitRawFallback(broadcastDeployEvent, 'gemini', scope, `${stripAnsi(pending)}\n`, { reason: 'gemini-buffer-flush', rawType: 'gemini-buffer-flush', flush: true }) };
}
