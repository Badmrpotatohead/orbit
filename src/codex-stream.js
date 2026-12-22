// ── Codex CLI stream utilities ──────────────────────────────────────────────
// Extracted from src/server.js (Phase 1 modular split — see context/server-split-phase1-plan.md).
//
// Pure string/buffer helpers that parse and format the Codex CLI's JSON event
// stream. Consumed by the Codex spawn fast-path inside spawnClaudeCode and by
// scripts/test-codex-stream-formatter.mjs (which still imports
// _fmtCodexStreamChunk from src/server.js via the re-export — that test should
// be migrated to import from this module directly in a follow-up.)

import { StringDecoder } from 'node:string_decoder';
import { log } from './logger.js';

const CODEX_STREAM_ANSI_RE = /\x1b\[[?]?[0-9;]*[a-zA-Z]/g;

export function _escapeCliHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function _sanitizeCodexCliText(value) {
  return String(value ?? '')
    .replace(CODEX_STREAM_ANSI_RE, '')
    .replace(/\r/g, '');
}

export function stripAnsi(str) {
  return String(str ?? '')
    .replace(/\x1B\[[0-9;]*[mGKHFABCDEFsuJr]/g, '')
    .replace(/\x1B\[[?][0-9;]*[lh]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

const CODEX_JSON_BUFFER_MAX = 8 * 1024 * 1024; // 8MB - Memtrace responses can be large
const CODEX_JSON_TRUNCATE_KEEP_BYTES = 100 * 1024;
const CODEX_JSON_TRUNCATE_FULL_BYTES = 200 * 1024;
// Circuit breaker: after this many CONSECUTIVE unparseable JSON objects (the
// counter resets on any successful parse), a stream is treated as unstructured
// runaway output and switches to cheap plain-text passthrough. Guards against a
// misbehaving agent (e.g. Codex dumping JS object literals / assertion errors)
// whose garbage feed would otherwise burn the event loop in parse+repair on
// every flush and every replay. See _extractCodexJsonEvents.
const CODEX_PLAINTEXT_DEGRADE_THRESHOLD = 25;

function _codexUtf8BoundarySlice(text, startBytes, endBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (!buf.length) return '';

  let start = Math.max(0, Math.min(buf.length, Number(startBytes || 0)));
  let end = Math.max(start, Math.min(buf.length, Number(endBytes ?? buf.length)));

  while (start < end && start < buf.length && (buf[start] & 0xC0) === 0x80) start++;
  while (end > start && end < buf.length && (buf[end] & 0xC0) === 0x80) end--;

  return buf.subarray(start, end).toString('utf8');
}

function _codexTruncateOversizeBuffer(rawText) {
  const text = String(rawText ?? '');
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= CODEX_JSON_TRUNCATE_FULL_BYTES) {
    return { text, totalBytes, omittedBytes: 0, omittedKb: 0 };
  }

  const head = _codexUtf8BoundarySlice(text, 0, CODEX_JSON_TRUNCATE_KEEP_BYTES);
  const tail = _codexUtf8BoundarySlice(text, Math.max(0, totalBytes - CODEX_JSON_TRUNCATE_KEEP_BYTES), totalBytes);
  const omittedBytes = Math.max(0, totalBytes - CODEX_JSON_TRUNCATE_FULL_BYTES);
  const omittedKb = Math.max(0, Math.round(omittedBytes / 1024));

  return {
    text: `${head}--- [truncated: ${omittedKb} KB omitted] ---${tail}`,
    totalBytes,
    omittedBytes,
    omittedKb,
  };
}

function _codexStreamState(state = {}) {
  if (!state.diagnosticCoordinator) {
    state.diagnosticCoordinator = {
      streamOffset: 0,
      sequence: 0,
      pendingDiagnostics: new Map(),
      queue: [],
      lastFailureKey: null,
      segmentKeys: new Map(),
      rawFallbackKeys: new Set(),
    };
  }
  if (!state.diagnosticCoordinator.streamKey) {
    state.diagnosticCoordinator.streamKey = state.streamKey || 'codex-stream';
  }
  state.diagnosticCoordinator.segmentKeys ??= new Map();
  state.diagnosticCoordinator.rawFallbackKeys ??= new Set();
  return state.diagnosticCoordinator;
}

function _nextCodexDiagnosticKey(coord, inputOffset, reason = 'diagnostic') {
  coord.sequence += 1;
  return `${coord.streamKey}:${reason}:${Number(inputOffset || 0)}:${coord.sequence}`;
}

export function _queueCodexDiagnostic(coord, event, inputOffset) {
  coord.segmentKeys ??= new Map();
  const reason = event?.reason || 'diagnostic';
  const segmentKey = event?.segmentKey || `${coord.streamKey}:${reason}:${Number(inputOffset || 0)}`;
  const existingSegmentKey = coord.segmentKeys.get(segmentKey);
  const key = event?.diagnosticKey || existingSegmentKey || _nextCodexDiagnosticKey(coord, inputOffset, reason);
  coord.segmentKeys.set(segmentKey, key);
  const previous = coord.pendingDiagnostics.get(key);
  const level = event?.level || previous?.level || 'error';
  const diagnostic = {
    ...(previous || {}),
    ...(event || {}),
    type: 'codex-diagnostic',
    diagnosticKey: key,
    mergeKey: event?.mergeKey || `codex:diagnostic:${segmentKey}`,
    streamKey: coord.streamKey,
    segmentKey,
    classification: event?.classification || previous?.classification || (String(level).toLowerCase() === 'warning' ? 'Warning' : String(level).toLowerCase() === 'info' ? 'Info' : 'Error'),
    level,
    ts: event?.ts || previous?.ts || new Date().toISOString(),
    firstOffset: previous?.firstOffset ?? Number(inputOffset || 0),
    lastOffset: Number(inputOffset || 0),
    occurrenceCount: (previous?.occurrenceCount || 0) + 1,
    reasons: Array.from(new Set([...(previous?.reasons || []), event?.reason].filter(Boolean))),
  };
  coord.pendingDiagnostics.set(key, diagnostic);
  coord.lastFailureKey = key;
  if (!previous) coord.queue.push({ type: 'diagnostic', key, ts: diagnostic.ts, offset: diagnostic.firstOffset, sequence: coord.sequence });
  return diagnostic;
}

export function _queueCodexPlaintextFallback(state = {}, text, meta = {}) {
  const coord = _codexStreamState(state);
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const rawFallbackKey = meta.rawFallbackKey || (meta.suppressSemantic === true && meta.diagnosticKey ? `${meta.rawType || meta.reason || 'raw'}:${meta.diagnosticKey}` : null);
  if (rawFallbackKey) {
    if (coord.rawFallbackKeys.has(rawFallbackKey)) return null;
    coord.rawFallbackKeys.add(rawFallbackKey);
  }
  const item = {
    type: 'stdout',
    text: raw,
    meta: {
      ...meta,
      diagnosticKey: meta.diagnosticKey || coord.lastFailureKey || null,
      suppressSemantic: meta.suppressSemantic === true || (!!coord.lastFailureKey && meta.suppressSemantic !== false),
      classification: meta.classification || 'Info',
      streamKey: coord.streamKey,
    },
    ts: meta.ts || new Date().toISOString(),
    offset: meta.offset ?? coord.streamOffset,
    sequence: ++coord.sequence,
  };
  coord.queue.push(item);
  return item;
}

export function _drainCodexDiagnosticQueue(state = {}) {
  const coord = _codexStreamState(state);
  const drained = [];
  coord.queue.sort((a, b) => {
    const tsCmp = String(a?.ts || '').localeCompare(String(b?.ts || ''));
    if (tsCmp) return tsCmp;
    const offCmp = Number(a?.offset || 0) - Number(b?.offset || 0);
    if (offCmp) return offCmp;
    return Number(a?.sequence || 0) - Number(b?.sequence || 0);
  });
  while (coord.queue.length) {
    const item = coord.queue.shift();
    if (item?.type === 'diagnostic') {
      const diagnostic = coord.pendingDiagnostics.get(item.key);
      if (!diagnostic) continue;
      coord.pendingDiagnostics.delete(item.key);
      drained.push({ type: 'diagnostic', event: diagnostic });
      continue;
    }
    if (item?.type === 'stdout') drained.push(item);
  }
  if (coord.pendingDiagnostics.size === 0) coord.lastFailureKey = null;
  return drained;
}

export function _flushCodexDiagnosticCoordinator(state = {}) {
  const coord = _codexStreamState(state);
  for (const [key] of coord.pendingDiagnostics) {
    if (!coord.queue.some((item) => item?.type === 'diagnostic' && item.key === key)) {
      coord.queue.push({ type: 'diagnostic', key });
    }
  }
  coord.lastFailureKey = null;
  return _drainCodexDiagnosticQueue(state);
}

export function _stripCodexPtyControls(value) {
  // CSI catch-all `\x1B\[[0-?]*[ -/]*[@-~]` covers the standard CSI shape:
  // parameter bytes 0x30-0x3F (covers digits, ';', '?', '<', '=', '>', ':'),
  // intermediate bytes 0x20-0x2F, final byte 0x40-0x7E. So cursor-position
  // (`H`/`f`), cursor movement (`A`/`B`/`C`/`D`/`E`/`F`/`G`), line/screen erase
  // (`K`/`J`), cursor visibility (`?25l`/`?25h`), SGR (`m`), scroll regions,
  // and DECSET/DECRST private modes are all matched.
  return String(value ?? '')
    .replace(/\x1B\][\s\S]*?(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[PX^_][\s\S]*?\x1B\\/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    // Remove orphaned CSI fragments left when the ESC byte was consumed.
    .replace(/\[\?[0-9;]*[hlm]/g, '')
    .replace(/\[[\d;]+[ -\/]*[@-~]/g, '')
    .replace(/\[[ -\/]+[@-~]/g, '')
    .replace(/\[[JKHABCDG](?![A-Za-z])/g, '')
    .replace(/\[[?!][0-9;]*[a-zA-Z]/g, '')
    .replace(/\r/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

// The interactive Codex TUI occasionally writes a few visible redraw remnants
// alongside a rollout transcript. They are neither agent output nor useful
// progress: preserving them turns the otherwise structured stream back into a
// sparse terminal screen. Keep this deliberately narrow so normal reasoning,
// commands, and tool output always survive the plaintext fallback.
export function _isCodexTuiChromeLine(value) {
  const text = String(value ?? '').trim();
  if (!text) return true;
  if (/^(?:[·•]|[\u2800-\u28FF])$/u.test(text)) return true;
  if (/^working\s*\([^\n]*(?:esc\s+to\s+interrupt|\u2022)[^\n]*\)$/i.test(text)) return true;
  if (/^(?:use\s+)?\/skills\b(?:\s+to\s+list\s+available\s+skills)?\.?$/i.test(text)) return true;
  return false;
}

// Return only substantive plaintext fallback lines. Structured Codex events do
// not pass through here, so their intentional formatting remains untouched.
export function _filterCodexPlaintextFallback(value) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => !_isCodexTuiChromeLine(line))
    .join('\n')
    .trim();
}

// Lazy fallback: PTY hard-wrap can insert bare \n inside JSON string fields,
// which breaks JSON.parse but leaves the brace scanner happy. Strip bare \n
// and \r\n only inside string regions; preserve escaped \\n which is legal.
export function _repairPtyWrappedJson(candidate) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < candidate.length; i++) {
    const c = candidate[i];
    if (esc) {
      out += c;
      esc = false;
      continue;
    }
    if (c === '\\') {
      out += c;
      if (inStr) esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      out += c;
      continue;
    }
    if (inStr && (c === '\n' || c === '\r')) continue;
    out += c;
  }
  return out;
}

// Resync the accumulator after a buffer overflow by scanning forward for the
// next plausible Codex event object: `{` followed (with optional whitespace)
// by `"type"`. Codex events always have `type` as the first top-level key.
export function _findNextCodexObjectStart(buf) {
  const re = /\{\s*"type"/g;
  const m = re.exec(buf);
  return m ? m.index : -1;
}

export function _findCompleteJsonObjectEnd(text) {
  let depth = 0;
  let inStr = false;
  let esc = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === '\\') {
      esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;

    if (c === '{') depth++;
    else if (c === '}') depth--;

    if (depth < 0) return -2;
    if (depth === 0 && c === '}') return i;
  }

  return -1;
}

export function _codexTakePlainLines(state, stdout) {
  const lastLf = state.buffer.lastIndexOf('\n');
  if (lastLf === -1) return;
  const complete = state.buffer.slice(0, lastLf + 1);
  state.buffer = state.buffer.slice(lastLf + 1);
  for (const line of complete.split('\n')) {
    const substantive = _filterCodexPlaintextFallback(line);
    if (substantive) stdout.push(substantive);
  }
}

export function _extractCodexJsonEvents(rawChunk, state = {}) {
  if (typeof state.buffer !== 'string') state.buffer = '';
  if (!state.decoder) state.decoder = new StringDecoder('utf8');
  const coord = _codexStreamState(state);
  const chunkOffset = coord.streamOffset;
  const events = [];
  const stdout = [];
  const chunk = rawChunk instanceof Uint8Array
    ? state.decoder.write(rawChunk)
    : String(rawChunk ?? '');
  const stripped = _stripCodexPtyControls(chunk);
  if (!stripped) return { events, stdout };

  state.buffer += stripped;
  coord.streamOffset += stripped.length;
  const bufferBytes = Buffer.byteLength(state.buffer, 'utf8');
  if (bufferBytes > CODEX_JSON_BUFFER_MAX) {
    const overflow = _codexTruncateOversizeBuffer(state.buffer);
    const diagnostic = _queueCodexDiagnostic(coord, {
      type: 'codex-diagnostic',
      level: 'warning',
      reason: 'buffer_overflow',
      bufferSize: overflow.totalBytes,
      segmentKey: `${coord.streamKey}:buffer_overflow:${chunkOffset}`,
      fallbackRendered: true,
      message: `Large event truncated (${overflow.omittedKb} KB) — showing first and last 100KB`,
      details: overflow.text,
    }, chunkOffset);
    events.push(diagnostic);
    stdout.push(overflow.text);
    const resync = _findNextCodexObjectStart(state.buffer);
    state.buffer = resync >= 0 ? state.buffer.slice(resync) : '';
    return { events, stdout, overflow: true };
  }

  // Circuit breaker (tripped in the catch below): once a stream has been marked
  // as unstructured runaway output, skip the expensive per-object parse+repair
  // entirely and pass everything through as plain text. Cheap and O(n), so a
  // garbage feed can't freeze the loop — including on replay when the CLI tab is
  // reopened and the saved log is re-read. The underlying prompt is unaffected.
  if (state.codexPlaintextMode) {
    _codexTakePlainLines(state, stdout);
    return { events, stdout, degraded: true };
  }

  while (state.buffer) {
    const start = state.buffer.indexOf('{');
    if (start === -1) {
      _codexTakePlainLines(state, stdout);
      break;
    }

    if (start > 0) {
      const leading = state.buffer.slice(0, start);
      state.buffer = state.buffer.slice(start);
      for (const line of leading.split('\n')) {
        const substantive = _filterCodexPlaintextFallback(line);
        if (substantive) stdout.push(substantive);
      }
    }

    const end = _findCompleteJsonObjectEnd(state.buffer);
    if (end === -1) break;
    if (end === -2) {
      const bad = state.buffer.trim();
      if (bad) stdout.push(bad);
      state.buffer = '';
      break;
    }

    const candidate = state.buffer.slice(0, end + 1);
    state.buffer = state.buffer.slice(end + 1);
    let parsed = null;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      // Fast path failed — likely PTY hard-wrap inside JSON strings. Repair and retry.
      try {
        const repaired = _repairPtyWrappedJson(candidate);
        parsed = JSON.parse(repaired);
      } catch (secondErr) {
        state.codexParseFailures = (state.codexParseFailures || 0) + 1;
        if (state.codexParseFailures >= CODEX_PLAINTEXT_DEGRADE_THRESHOLD) {
          // Runaway garbage (e.g. a Codex agent dumping JS object literals or
          // assertion errors that look like objects but never parse). Stop the
          // expensive parse+repair and pass the rest through as plain text so the
          // feed can't freeze Orbit. The prompt keeps running to completion.
          state.codexPlaintextMode = true;
          const degradeDiag = _queueCodexDiagnostic(coord, {
            type: 'codex-diagnostic',
            level: 'warning',
            reason: 'unstructured_output',
            bufferSize: candidate.length,
            segmentKey: `${coord.streamKey}:unstructured_output`,
            message: `Codex output stopped parsing as structured events after ${state.codexParseFailures} consecutive failures — showing raw output for the rest of this session to keep Orbit responsive.`,
          }, chunkOffset);
          events.push(degradeDiag);
          const trimmedCandidate = candidate.trim();
          if (trimmedCandidate) stdout.push(trimmedCandidate);
          _codexTakePlainLines(state, stdout);
          break;
        }
        const preview = candidate.slice(0, 200).replace(/\s+/g, ' ');
        try {
          log(`[codex-extract] parse failed after repair (len=${candidate.length}): ${secondErr?.message || ''} preview="${preview}"`);
        } catch {}
        const diagnostic = _queueCodexDiagnostic(coord, {
          type: 'codex-diagnostic',
          level: 'error',
          reason: 'malformed_event',
          bufferSize: candidate.length,
          segmentKey: `${coord.streamKey}:malformed_event:${chunkOffset}`,
          message: `A Codex event could not be parsed even after PTY repair (length ${candidate.length}). Discarded to prevent display corruption.`,
        }, chunkOffset);
        events.push(diagnostic);
        _queueCodexPlaintextFallback(state, candidate, {
          reason: 'malformed_event',
          rawType: 'codex-malformed-event',
          suppressSemantic: true,
          diagnosticKey: diagnostic.diagnosticKey,
          offset: chunkOffset,
        });
        continue;
      }
    }
    // A clean parse means we're back to structured output — reset the breaker so
    // isolated malformed events never trip it; only a sustained run of failures does.
    state.codexParseFailures = 0;
    events.push(parsed);
  }

  return { events, stdout };
}

export function _truncateCodexCliText(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 15))}... [truncated]`;
}

export function _codexEventText(evt) {
  return evt?.text
    ?? evt?.message
    ?? evt?.content
    ?? evt?.delta
    ?? evt?.item?.text
    ?? evt?.item?.message
    ?? evt?.item?.content
    ?? '';
}

export function _codexCommandText(evt) {
  const item = evt?.item || {};
  const command = item.command ?? evt?.command ?? item.cmd ?? evt?.cmd ?? item.arguments?.cmd ?? item.arguments?.command ?? '';
  if (Array.isArray(command)) return command.join(' ');
  return command;
}

export function _codexCommandOutput(evt) {
  const item = evt?.item || {};
  return item.aggregated_output
    ?? evt?.aggregated_output
    ?? item.output
    ?? evt?.output
    ?? item.stdout
    ?? evt?.stdout
    ?? '';
}

export function _codexCommandFailed(evt) {
  const item = evt?.item || {};
  const status = String(item.status ?? evt?.status ?? '').toLowerCase();
  const exitCode = item.exit_code ?? evt?.exit_code ?? item.exitCode ?? evt?.exitCode;
  return item.is_error === true || evt?.is_error === true || status === 'failed' || status === 'error' || (exitCode != null && Number(exitCode) !== 0);
}

export function _codexJsonPayload(evt) {
  try {
    return JSON.stringify(evt);
  } catch {
    return String(evt);
  }
}

export function _codexPlainEventText(evt) {
  const type = evt?.type || 'unknown';
  const item = evt?.item || {};
  const itemType = item.type || evt?.item_type || '';
  if (type === 'thread.started') return evt.thread_id ? `codex session ${String(evt.thread_id).slice(0, 8)}` : 'codex session started';
  if (type === 'turn.started') return '';
  if (type === 'turn.completed') {
    const usage = evt.usage || evt.token_usage || {};
    const input = usage.input_tokens ?? usage.total?.input_tokens;
    const output = usage.output_tokens ?? usage.total?.output_tokens;
    return input != null || output != null ? `tokens used ${input || 0} input / ${output || 0} output` : 'turn completed';
  }
  if (type === 'turn.failed') return `ERROR: ${evt.error?.message || evt.error || 'turn failed'}`;
  if (type === 'error') return `ERROR: ${evt.message || evt.error || 'unknown error'}`;
  if ((type === 'reasoning' || itemType === 'reasoning') && _codexEventText(evt)) return _codexEventText(evt);
  if (type === 'item.started' && itemType === 'command_execution') return `exec ${_codexCommandText(evt) || 'command'}`;
  if (type === 'item.completed' && itemType === 'command_execution') {
    const failed = _codexCommandFailed(evt);
    const output = _codexCommandOutput(evt);
    return output ? `${failed ? 'exited' : 'succeeded'}:\n${output}` : (failed ? 'exited' : 'succeeded');
  }
  if (type === 'item.started' && itemType === 'mcp_tool_call') return `mcp: ${item.server || '?'}${item.tool ? `/${item.tool}` : ''} started`;
  if (type === 'item.completed' && itemType === 'mcp_tool_call') return `mcp: ${item.server || '?'}${item.tool ? `/${item.tool}` : ''} (${item.status || 'completed'})${item.error?.message ? `\n${item.error.message}` : ''}`;
  if ((type === 'item.started' || type === 'item.completed') && itemType === 'web_search') return `web search: ${item.query || evt.query || ''}`.trim();
  if (type === 'item.started' && itemType === 'file_change') return 'apply patch';
  if (type === 'item.completed' && itemType === 'file_change') return `patch: ${item.status || 'completed'}`;
  if (itemType === 'agent_message' || type === 'agent_message' || type === 'agent.message') return _codexEventText(evt);
  if (type === 'todo_list' || itemType === 'todo_list') return 'todo list updated';
  if (type === 'item.updated') return itemType ? `${itemType} updated` : 'item updated';
  return '';
}

export function _fmtCodexStreamChunk(rawChunk, contextMap = {}) {
  try {
    if (rawChunk == null || rawChunk.length === 0) return '';
    if (!contextMap.decoder) contextMap.decoder = new StringDecoder('utf8');

    const chunk = rawChunk instanceof Uint8Array
      ? contextMap.decoder.write(rawChunk)
      : String(rawChunk);
    if (!chunk) return '';

    const out = [];
    const parsed = _extractCodexJsonEvents(chunk, contextMap);
    for (const line of parsed.stdout) {
      const plain = _escapeCliHtml(_truncateCodexCliText(_sanitizeCodexCliText(line), 2000));
      if (plain) out.push(plain);
    }
    for (const evt of parsed.events) {
      const text = _codexPlainEventText(evt);
      if (!text) continue;
      const plain = _escapeCliHtml(_truncateCodexCliText(_sanitizeCodexCliText(text), 2000));
      if (plain) out.push(plain);
    }

    return out.length ? `${out.join('\n')}\n` : '';
  } catch {
    return '';
  }
}
