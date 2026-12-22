import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const floatingWindows = readFileSync(new URL('../src/modules/floating-windows.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const paramsStart = dashboard.indexOf('(', start);
  let parenDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboard.length; i++) {
    if (dashboard[i] === '(') parenDepth++;
    else if (dashboard[i] === ')') {
      parenDepth--;
      if (parenDepth === 0) { paramsEnd = i; break; }
    }
  }
  assert.notEqual(paramsEnd, -1, `unbalanced parameters in ${name}`);
  const braceStart = dashboard.indexOf('{', paramsEnd);
  let depth = 0;
  for (let i = braceStart; i < dashboard.length; i++) {
    if (dashboard[i] === '{') depth++;
    else if (dashboard[i] === '}') {
      depth--;
      if (depth === 0) return dashboard.slice(start, i + 1);
    }
  }
  assert.fail(`unbalanced braces in ${name}`);
}

test('terminal presentation uses a 15 FPS throttle with a 16ms catch-up budget', () => {
  assert.match(dashboard, /_PD_CLI_RENDER_INTERVAL_MS\s*=\s*66/);
  assert.match(dashboard, /_PD_CLI_FRAME_BUDGET_MS\s*=\s*16/);
  const schedule = extractFunction('_pdCliScheduleWriteFlush');
  assert.match(schedule, /entry\._writeFlushTimer/);
  assert.doesNotMatch(schedule, /clearTimeout/,
    'continuous writes must not reset the trailing deadline (debounce is forbidden)');
  const flush = extractFunction('_pdCliFlushWriteBatch');
  assert.match(flush, /performance\.now\(\) - sliceStartedAt < _PD_CLI_FRAME_BUDGET_MS/);
});

test('visibility gate excludes hidden documents and inactive project tabs but never unfocused windows', () => {
  const body = extractFunction('_pdCliEntryVisible');
  assert.match(body, /document\.hidden/);
  assert.doesNotMatch(body, /hasFocus/,
    'OS focus is not an occlusion signal: a visible but unfocused window must keep streaming');
  assert.doesNotMatch(dashboard, /addEventListener\('blur', \(\) => _pdCliSyncAllRenderVisibility/,
    'losing OS focus must not run the visibility transition that disconnects transports');
  assert.match(body, /_activeProjectTabId\(\) !== winId/);
  assert.match(body, /tab\.pdTab === instanceId/);
  assert.doesNotMatch(body, /offsetWidth|offsetHeight|getBoundingClientRect|offsetParent/,
    'the visibility decision itself must not force layout');
});

test('hidden inner tabs release stream ownership and pause xterm presentation', () => {
  const body = extractFunction('switchPdInnerTab');
  assert.match(body, /_pdCliSyncRenderVisibility\(_pdCliTerminals\.get\(prevKey\), false\)/);
  const visibility = extractFunction('_pdCliSyncRenderVisibility');
  assert.match(visibility, /disconnectPdCliStream\(key\)/,
    'the shared visibility transition must close transports for inactive surfaces');
  assert.match(visibility, /connectPdCliStream\(key, entry\._slug, entry\)/,
    'the newly visible surface must reconnect for durable catch-up');
  assert.match(visibility, /!entry\._sessionComplete \|\| entry\._needsDurableCatchup/,
    'a prompt that completed while hidden must still perform one final durable catch-up');
  const pause = extractFunction('_pdCliSetRenderPaused');
  assert.match(pause, /_handleIntersectionChange/);
  assert.match(pause, /_needsFullRefresh/);
  const status = extractFunction('_pdCliSetPtyRestoreStatus');
  assert.match(status, /if \(!_pdCliEntryVisible\(entry\)\)/,
    'hidden PTY status updates must not mutate the DOM');
});

test('project-window focus changes reconcile terminal ownership after registry activation', () => {
  const focusStart = floatingWindows.indexOf('function focusWindow(winId)');
  const focusEnd = floatingWindows.indexOf('function bringWindowToFront', focusStart);
  assert.ok(focusStart >= 0 && focusEnd > focusStart);
  const focus = floatingWindows.slice(focusStart, focusEnd);
  assert.ok(
    focus.indexOf('OrbitProjectTabs.setActiveProjectTabId') < focus.indexOf('_pdCliSyncAllRenderVisibility()'),
    'terminal ownership must be reconciled after the active-project registry changes',
  );
});

test('stream connection and raw writes are strictly gated by selected-surface ownership', () => {
  const connect = extractFunction('connectPdCliStream');
  assert.match(connect, /if \(!_pdCliEntryVisible\(entry\)\)/);
  assert.ok(connect.indexOf('if (!_pdCliEntryVisible(entry))') < connect.indexOf('safeFetch'),
    'hidden surfaces must return before polling or creating a transport');

  const rawWrite = extractFunction('_pdCliWriteRawTerminal');
  assert.match(rawWrite, /if \(!_pdCliEntryVisible\(entry\)\)/);
  assert.match(rawWrite, /_pdCliBufferPendingRaw\(entry, data\)/);
  assert.ok(rawWrite.indexOf('if (!_pdCliEntryVisible(entry))') < rawWrite.indexOf('_pdCliAppendTranscriptRaw(entry, data)'),
    'an in-flight hidden frame must not reach transcript or xterm work');
});

test('raw transcript work is batched, byte-bounded, and updates DOM only in selected Transcript view', () => {
  const append = extractFunction('_pdCliAppendTranscriptRaw');
  const flush = extractFunction('_pdCliFlushTranscriptRaw');
  const trim = extractFunction('_pdCliTrimTranscriptBytes');
  assert.match(dashboard, /_PD_CLI_TRANSCRIPT_LIMIT_BYTES\s*=\s*2 \* 1024 \* 1024/);
  assert.match(append, /_plainTranscriptPending\.push\(raw\)/);
  assert.match(append, /_plainTranscriptFlushTimer\s*=\s*setTimeout/);
  assert.doesNotMatch(append, /textContent\s*=/,
    'per-frame socket appends must never replace the transcript DOM');
  assert.match(flush, /pending\.join\(''\)/);
  assert.match(flush, /!entry\._transcriptMode \|\| !_pdCliEntryVisible\(entry\)/);
  assert.match(trim, /TextEncoder/);
  assert.match(trim, /TextDecoder/);
});

test('transcript batching coalesces chunks and enforces the UTF-8 byte cap', () => {
  const timers = [];
  const context = vm.createContext({
    Buffer,
    TextEncoder,
    TextDecoder,
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  });
  const constantsStart = dashboard.indexOf('const _PD_CLI_TRANSCRIPT_LIMIT_BYTES');
  const constantsEnd = dashboard.indexOf('function _pdCliSetView', constantsStart);
  vm.runInContext([
    extractFunction('_pdCliNormalizeTranscriptChunk'),
    extractFunction('_pdCliUtf8ByteLength'),
    extractFunction('_pdCliAppendTranscriptRaw'),
    dashboard.slice(constantsStart, constantsEnd),
  ].join('\n'), context);
  context._pdCliEntryVisible = () => true;

  const transcriptContainer = {
    textContent: '',
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
  };
  const entry = {
    _plainTranscript: '',
    _plainTranscriptPending: [],
    _plainTranscriptPendingChars: 0,
    _transcriptMode: false,
    _transcriptContainer: transcriptContainer,
  };
  context._pdCliAppendTranscriptRaw(entry, '\u001b[31mone');
  context._pdCliAppendTranscriptRaw(entry, ' two\u001b[0m');
  assert.equal(timers.length, 1, 'continuous frames share one transcript flush timer');
  assert.equal(entry._plainTranscript, '', 'socket callbacks do not rebuild the retained string');
  timers[0].callback();
  assert.equal(entry._plainTranscript, 'one two');
  assert.equal(transcriptContainer.textContent, '', 'interactive-terminal mode does not touch transcript DOM');

  entry._transcriptMode = true;
  context._pdCliAppendTranscriptRaw(entry, ' three');
  assert.equal(timers.at(-1).delay, 100);
  timers.at(-1).callback();
  assert.equal(transcriptContainer.textContent, 'one two three');

  context._pdCliAppendTranscriptRaw(entry, '😀'.repeat(600_000));
  timers.at(-1).callback();
  assert.ok(Buffer.byteLength(entry._plainTranscript, 'utf8') <= 2 * 1024 * 1024);
  assert.match(entry._plainTranscript, /^\[Earlier transcript trimmed\]\n/);
});

test('PTY resize work is visibility-gated and uses a non-resetting trailing throttle', () => {
  const body = extractFunction('_pdCliSchedulePtyResize');
  const visibilityIdx = body.indexOf('if (!_pdCliEntryVisible(entry)) return');
  const layoutIdx = body.indexOf('const dims = entry.fitAddon.proposeDimensions');
  assert.ok(visibilityIdx !== -1 && layoutIdx > visibilityIdx,
    'hidden terminals must return before FitAddon performs layout reads');
  assert.match(body, /_resizeTrailing = true/);
  assert.match(body, /_resizeThrottleTimer/);
  assert.doesNotMatch(body, /clearTimeout/,
    'resize scheduling must throttle instead of resetting a debounce timer');
});

test('write ingestion uses an ordered chunk queue instead of unbounded string concatenation', () => {
  const queue = extractFunction('_pdCliQueueWrite');
  const write = extractFunction('_pdCliWrite');
  assert.match(queue, /entry\._writeQueue\.push/);
  assert.match(queue, /_PD_CLI_MAX_WRITE_SLICE_CHARS/);
  assert.doesNotMatch(write, /_writeBatchData\s*\+=/);
});
