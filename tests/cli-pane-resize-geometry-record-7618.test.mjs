// #7618 — the gate this family never had: a live CLI pane resize must reach the
// agent's PTY and land in its geometry record, for every harness Orbit launches.
//
// Traced 2026-09-17 from the run logs. For q12270 (CodeWhale), q12275 (CodeWhale)
// and q12278 (Claude) the operator's live pane was attached for minutes and every
// `[pty-attach]` line reported `dims=220x50 source=timeout` — the viewer's resize
// never arrived inside the 500 ms handoff. The third attach to q12270 still read
// `dims=220x50` from the live PTY, and the geometry sidecar beside the raw capture
// never gained a second size. So the pane was drawing the agent's cursor-addressed
// 220-column screen into a narrower emulator grid: rows moved, the TUI overlapped,
// and the PTY stayed at its spawn default.
//
// Cause: `init` with mode 'cli-finished-screen' took the recorded-screen geometry
// lock on the announcement, before any screen was applied, so
// entry._finishedScreen stayed null. `_pdCliAllowPanelFit` then returned false for
// the rest of that pane's life — the attach fit and the throttled scheduler both
// bailed — and no resize was ever sent. The lock is now taken only where the
// recorded screen is actually applied (_pdCliApplyFinishedScreen).
//
// This file is the gate. It exists because a regression here is invisible: the
// pane still paints, only the PTY never learns the pane's size.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import xtermHeadless from '@xterm/headless';

import { createPromptLogWriter } from '../src/prompt-log.js';
import {
  PTY_GEOMETRY_DEFAULT_COLS,
  readPtyGeometryEvents,
} from '../src/pty-capture-geometry.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

// Harness labels the dashboard's live attach must serve. `deepseek-tui` is the
// alias CodeWhale is launched under, and `antigravity` is the agy runner.
const HARNESSES = ['claude', 'codex', 'antigravity', 'codewhale', 'deepseek-tui', 'grok', 'opencode'];

// The operator's measured pane on 2026-09-17: every geometry record with more
// than one size in that window used 111 or 112 columns.
const OPERATOR_PANE = { cols: 111, rows: 29 };
const OPERATOR_PTY = { cols: 220, rows: 50 };

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return dashboard.slice(start, end);
}

// The dashboard's own `init` branch, compiled from its source text. Running the
// real branch keeps the announcement precondition from drifting away from the
// product: with the pre-#7618 lock in place this is what strands a live pane.
const INIT_BRANCH_SOURCE = sourceBetween("if (evt.type === 'init') {", "\n  if (evt.type === 'error') {");
const runInitBranch = new Function(
  'entry',
  'evt',
  '_cliSyncPrettyVisibility',
  '_pdCliSchedulePtyResize',
  INIT_BRANCH_SOURCE,
);

function createHarness() {
  const sockets = [];
  const frameQueue = [];
  const context = {
    console: { log() {}, warn() {}, error() {}, debug() {} },
    document: { getElementById: () => null, hidden: false },
    localStorage: { getItem: () => '{}', setItem() {} },
    Date,
    Object,
    Array,
    String,
    Number,
    JSON,
    Math,
    Set,
    Map,
    URLSearchParams,
    encodeURIComponent,
    performance: { now: () => 1000 },
    requestAnimationFrame(fn) {
      frameQueue.push(fn);
      return frameQueue.length;
    },
    setTimeout(fn) { fn(); return 0; },
    clearTimeout() {},
    WebSocket: class FakeWebSocket {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        sockets.push(this);
      }
      send(payload) { this.sent.push(JSON.parse(payload)); }
      close() { this.readyState = 3; }
    },
    buildAgentTerminalWsUrl: (sessionId) => `ws://test/${sessionId}`,
    safeFetch: async () => [],
    _cliSessionTabs: new Map(),
    _pdCliTerminals: new Map(),
    _pdCliEntryVisible: () => true,
    _pdCliSetRenderPaused() {},
    _pdCliEnsureLifecycleWatchdog() {},
    _pdCliTeardownPtyWs(entry) { entry._ptyWs = null; entry._ptyWsSessionId = null; },
    _pdCliCancelTranscriptReplay() {},
    _pdCliFailPendingWrites() {},
    _pdCliSetPtyRestoreStatus() {},
    _pdCliRefreshMessageStatus: async () => {},
    _pdCliSchedulePtyPaintCheck() {},
    _pdCliConfirmPtyFirstPaint() {},
    _pdCliReportHarnessInputState() {},
    _pdCliReconcileCompletion: async () => {},
    _pdCliProbeSessionState: async () => ({ ended: false }),
    _pdCliApplyEndedProcess() {},
    _pdCliTryReplaySessionLog() { return false; },
    _pdCliTryTailKnownSessionLog() { return false; },
    _pdCliKnownSessionIsCompleted: () => false,
    _pdCliReviveFromAuthority(entry, lifecycle) {
      entry._authoritativeLifecycle = lifecycle;
      entry._sessionComplete = false;
      entry._sessionEnded = false;
    },
    _pdCliRememberLastSessionId() {},
    _pdCliHandleNoProcess() {},
    _pdCliHandleInventoryUnavailable() {},
    _pdCliMarkSessionTerminalState() {},
    _pdCliMarkCompleted() {},
    _pdCliShowLogReplayLoading() {},
    _pdCliRenderDiagnostics() {},
    _cliRenderSubTabBar() {},
    _pdCliRenderMessageDock() {},
    _pdCliWriteln() {},
    _prettyAppend() {},
    _cliSyncPrettyVisibility() {},
    _pdCliSanitizeTerminalRaw: (value) => String(value ?? ''),
    _pdCliRenderReplayNotice() {},
    _pdCliWrite(entry, data, options = {}) {
      entry._written = (entry._written || '') + data;
      options.onComplete?.();
    },
    _PD_CLI_REPLAY_SOFT_RESET: '',
    _PD_CLI_REPLAY_CLEAR: '',
    _PD_CLI_RENDER_INTERVAL_MS: 0,
    scheduleAutoCloseCliTab() {},
    esc: (value) => String(value ?? ''),
    _projectDisplayName: (slug) => slug,
    fmtTok: (value) => String(value),
    fmtCost: (value) => String(value),
    sseUrl: (value) => value,
    startElapsedTimerTick() {},
    _elapsedColorClass: () => '',
  };
  // The floor the narrowed-pane presentation reads comes from the dashboard's own
  // source, so a value change in the product is a change here too.
  context._PD_CLI_MIN_TUI_COLS = Number(
    /const _PD_CLI_MIN_TUI_COLS = (\d+);/.exec(dashboard)?.[1],
  );

  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function fitTerminalWithPinning', 'function cliPinnedWrite'),
    sourceBetween('function _pdCliResetFinishedScreenState', 'function _pdCliResetForSessionLogReplay'),
    sourceBetween('function _pdCliApplyFinishedScreen', 'function _pdCliSetPtyRestoreStatus'),
    sourceBetween('function _pdCliAllowPanelFit', '// Tear down a PTY attach WS'),
    sourceBetween('function _pdCliCloseLogStream', 'function _pdCliOpenLogStream'),
    sourceBetween('function _pdCliConnectPtyWs(winId, slug, entry)', 'function _pdCliRecoverActiveEntries'),
    sourceBetween('function connectPdCliStream(winId, slug, entry)', 'CLI Session Sub-Tab Bar'),
  ].join('\n'), context);

  function makeEntry({ runner, pane }) {
    const classes = new Set();
    const term = {
      cols: 80,
      rows: 24,
      buffer: { active: { viewportY: 0 } },
      resize(cols, rows) { this.cols = cols; this.rows = rows; },
      reset() {},
      refresh() {},
      onData() { return { dispose() {} }; },
    };
    return {
      _disposed: false,
      _slug: 'orbit',
      _cKey: 'win-orbit',
      _domId: 'pd-cli-1',
      _termOpened: true,
      _termDisposed: false,
      _ptyRawMode: true,
      _prettyMode: false,
      _currentSessionId: 'orbit--q12282',
      _streamCompletedSessionId: null,
      _sessionComplete: false,
      _sessionEnded: false,
      _hadOutput: false,
      _activeProcessMeta: null,
      _ptyWs: null,
      _ptyWsSessionId: null,
      _es: null,
      _pollTimer: null,
      _ptyNeedsInitialResize: false,
      _lastResizeKey: '',
      _resizeTrailing: false,
      _lastResizeAttemptAt: 0,
      _resizeThrottleTimer: null,
      _finishedGeometryLocked: false,
      _finishedScreen: null,
      _pendingFinishedScreen: null,
      _prettyContainer: { innerHTML: '' },
      _runner: runner,
      container: {
        classList: {
          add(name) { classes.add(name); },
          remove(name) { classes.delete(name); },
          contains(name) { return classes.has(name); },
        },
      },
      term,
      // Stands in for xterm's FitAddon: fit() sizes the grid to the pane, which is
      // exactly the reflow the pinned presentation must be able to override.
      fitAddon: {
        proposeDimensions: () => ({ cols: pane.cols, rows: pane.rows }),
        fit: () => term.resize(pane.cols, pane.rows),
      },
    };
  }

  return { context, sockets, frameQueue, makeEntry };
}

// Drive the real live-attach path for one session and return the frames the
// dashboard put on the attach socket.
//
// `priorOutput` models the attach/detach/attach cycles the run log shows for
// q12270 (17:01:25 → 17:04:33 → 17:04:34 → 17:08:17 → 17:08:26): the pane has
// already painted this session, so connectPdCliStream treats the next attach as a
// same-session reconnect and skips its finished-screen reset. A stale
// recorded-screen lock is exactly what survives that path.
async function driveLiveAttach(harness, { runner, pane = OPERATOR_PANE, announcement = false, priorOutput = false }) {
  const entry = harness.makeEntry({ runner, pane });
  const winId = 'win-orbit';
  harness.context._pdCliTerminals.set(winId, entry);
  harness.context._cliSessionTabs.set(winId, { sessions: [], activeSessionId: null });
  if (priorOutput) entry._hadOutput = true;

  if (announcement) {
    // What a finished PTY replay announces before its screen arrives.
    runInitBranch(
      entry,
      { type: 'init', mode: 'cli-finished-screen', runner, pty: true },
      harness.context._cliSyncPrettyVisibility,
      harness.context._pdCliSchedulePtyResize,
    );
  }

  harness.context.safeFetch = async () => [{
    sessionId: entry._currentSessionId,
    slug: 'orbit',
    running: true,
    pid: 4242,
    runner,
    _ptyMode: true,
    _ptyCols: OPERATOR_PTY.cols,
    _ptyRows: OPERATOR_PTY.rows,
    lifecycle: { terminal: false, state: 'live', sessionId: entry._currentSessionId },
  }];

  harness.context.connectPdCliStream(winId, 'orbit', entry);
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  const ws = harness.sockets.at(-1) || null;
  assert.ok(ws, `${runner}: the live session must open an attach socket`);
  ws.onopen();
  // The ready-gated fit retries across animation frames while the cell is
  // unmeasured; drain the dashboard's own frame budget, then stop. That budget is
  // this test's assertion bound for "the resize arrives".
  let drained = 0;
  while (harness.frameQueue.length && drained < 40) {
    drained += 1;
    harness.frameQueue.shift()();
  }
  return { entry, ws, frames: ws.sent, frameBudget: drained };
}

function recordPaneResize({ dir, queueId, frame, capturedBytes }) {
  // Exactly the two calls src/server.js wrapPtyAsChild makes: the spawn size at
  // offset 0, then each accepted resize at the current raw-capture offset.
  const writer = createPromptLogWriter({ promptNumber: '7618', queueId, logsRoot: dir });
  writer.appendPtyGeometry({ cols: OPERATOR_PTY.cols, rows: OPERATOR_PTY.rows, offset: 0 });
  writer.appendRawPty(Buffer.from('p'.repeat(capturedBytes), 'utf8'));
  writer.appendPtyGeometry({ cols: frame.data.cols, rows: frame.data.rows });
  return writer;
}

test('#7618 a live pane resize reaches the PTY geometry record for every harness Orbit launches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-7618-geo-'));
  try {
    for (const runner of HARNESSES) {
      for (const precondition of [
        { name: 'fresh pane', announcement: false, priorOutput: false },
        { name: 're-attach after a finished-screen announcement', announcement: true, priorOutput: true },
      ]) {
        const label = `${runner} (${precondition.name})`;
        const harness = createHarness();
        const { entry, frames, frameBudget } = await driveLiveAttach(harness, {
          runner,
          announcement: precondition.announcement,
          priorOutput: precondition.priorOutput,
        });

        // Failing-first: the announcement used to lock the pane's geometry with no
        // screen applied, and this frame never existed.
        assert.equal(entry._finishedScreen, null, `${label}: the announcement must not apply a screen`);
        const frame = frames.find((sent) => sent.type === 'resize');
        assert.ok(frame, `${label}: the live attach must send a resize`);
        assert.ok(frameBudget <= 20, `${label}: the resize must land inside the ready-gated fit budget`);
        assert.deepEqual(
          frame.data,
          { cols: OPERATOR_PANE.cols, rows: OPERATOR_PANE.rows },
          `${label}: the resize must carry the pane's dimensions`,
        );

        // …and the frame the dashboard sent must land in the geometry record the
        // pane's replay reads, inside the capture offset it was sent at.
        const capturedBytes = 4096;
        const writer = recordPaneResize({ dir, queueId: `orbit--q-${runner}`, frame, capturedBytes });
        await writer.close();
        const sizes = readPtyGeometryEvents(writer.rawPtyPath);
        assert.deepEqual(
          sizes.map((size) => `${size.cols}x${size.rows}`),
          [`${OPERATOR_PTY.cols}x${OPERATOR_PTY.rows}`, `${OPERATOR_PANE.cols}x${OPERATOR_PANE.rows}`],
          `${label}: the geometry record must hold the spawn size and the pane resize`,
        );
        assert.ok(sizes[1].offset <= capturedBytes, `${label}: the resize must be recorded at its capture offset`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7618 a pane narrower than its agent minimum keeps the emulator screen and scrolls', async () => {
  const narrow = { cols: 60, rows: 14 };

  const codewhale = createHarness();
  const codewhaleAttach = await driveLiveAttach(codewhale, {
    runner: 'codewhale',
    pane: narrow,
    announcement: true,
    priorOutput: true,
  });
  assert.deepEqual(
    codewhaleAttach.frames.find((sent) => sent.type === 'resize').data,
    { cols: codewhale.context._PD_CLI_MIN_TUI_COLS, rows: narrow.rows },
    'a cursor-addressed TUI must not be reflowed below the floor',
  );
  assert.equal(codewhaleAttach.entry.term.cols, codewhale.context._PD_CLI_MIN_TUI_COLS,
    'the emulator keeps the floor width');
  assert.equal(codewhaleAttach.entry.container.classList.contains('is-recorded-geometry'), true,
    'the pane scrolls horizontally through the pinned screen');

  const claude = createHarness();
  const claudeAttach = await driveLiveAttach(claude, { runner: 'claude', pane: narrow });
  assert.deepEqual(
    claudeAttach.frames.find((sent) => sent.type === 'resize').data,
    { cols: narrow.cols, rows: narrow.rows },
    'line-oriented output still follows the pane',
  );
  assert.equal(claudeAttach.entry.container.classList.contains('is-recorded-geometry'), false,
    'a line-oriented pane is never pinned');
});

function terminalText(term) {
  const lines = [];
  for (let index = 0; index < term.buffer.active.length; index += 1) {
    lines.push(term.buffer.active.getLine(index)?.translateToString(true) || '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

const writeTerminal = (term, data) => new Promise((resolve) => term.write(data, resolve));

// A cursor-addressed screen the way CodeWhale draws one: absolute row/column
// addresses, with content pinned to the far right edge of a 220-column grid.
function codeWhaleScreen(cols = OPERATOR_PTY.cols) {
  const rows = [];
  rows.push('\x1b[?1049h\x1b[2J\x1b[H');
  rows.push('\x1b[1;1Hcodex-style header');
  rows.push(`\x1b[1;${cols - 4}HEDGE`);
  rows.push('\x1b[2;1H  working through the queue');
  rows.push(`\x1b[2;${cols - 8}HSTATUS`);
  for (let row = 3; row <= 12; row += 1) {
    rows.push(`\x1b[${row};1H  step ${row - 2}`);
    rows.push(`\x1b[${row};${cols - 3}H${row % 10}`);
  }
  rows.push('\x1b[13;1H  Waiting for response');
  return rows.join('');
}

test('#7618 a recorded 220-column CodeWhale screen rendered at a narrower pane keeps every row in place', async () => {
  const stream = codeWhaleScreen();
  const reference = new HeadlessTerminal({ cols: OPERATOR_PTY.cols, rows: OPERATOR_PTY.rows, scrollback: 200, allowProposedApi: true });
  const reflowed = new HeadlessTerminal({ cols: 95, rows: OPERATOR_PTY.rows, scrollback: 200, allowProposedApi: true });
  let pinned;
  try {
    await writeTerminal(reference, stream);
    await writeTerminal(reflowed, stream);
    const expected = terminalText(reference);
    assert.notEqual(terminalText(reflowed), expected,
      'a pane-fitted 95-column grid reflows the cursor-addressed screen — the overlap this gate exists for');

    // The client presents a recorded screen at its recorded size and scrolls the
    // pane, driven here through the dashboard's own function.
    const harness = createHarness();
    const entry = harness.makeEntry({ runner: 'codewhale', pane: { cols: 95, rows: OPERATOR_PTY.rows } });
    entry._termOpened = true;
    harness.context._pdCliApplyFinishedScreen(entry, {
      data: stream,
      cols: OPERATOR_PTY.cols,
      rows: OPERATOR_PTY.rows,
    });
    assert.equal(entry.term.cols, OPERATOR_PTY.cols, 'the emulator keeps the producer width');
    assert.equal(entry.term.rows, OPERATOR_PTY.rows, 'the emulator keeps the producer height');
    assert.equal(entry.container.classList.contains('is-recorded-geometry'), true,
      'the narrower pane scrolls instead of reflowing');

    pinned = new HeadlessTerminal({ cols: entry.term.cols, rows: entry.term.rows, scrollback: 200, allowProposedApi: true });
    await writeTerminal(pinned, stream);
    const painted = terminalText(pinned);
    assert.equal(painted, expected, 'no row of the recorded screen may move or overlap');
    assert.match(painted.split('\n')[0], /codex-style header/);
    assert.match(painted.split('\n')[0], /EDGE/);
    assert.equal(painted.split('\n')[0].indexOf('EDGE'), OPERATOR_PTY.cols - 5);
    assert.equal(painted.includes('\n\n\n'), false, 'rows must stay on the rows the agent addressed');
  } finally {
    reference.dispose();
    reflowed.dispose();
    pinned?.dispose();
  }
});

test('#7618 a real CodeWhale capture from the incident replays at its recorded size', async (t) => {
  const source = join(process.env.USERPROFILE || '', '.orbit', 'logs', 'prompts', 'prompts',
    '7603-orbit--q12270.log.pty.raw');
  let capture;
  try {
    capture = readFileSync(source);
  } catch {
    t.skip('the q12270 CodeWhale capture is not present on this machine');
    return;
  }
  const sizes = readPtyGeometryEvents(source);
  assert.equal(sizes.length, 1, 'the incident capture holds exactly the spawn size — that is the defect');
  assert.deepEqual(
    { cols: sizes[0].cols, rows: sizes[0].rows },
    OPERATOR_PTY,
    'the capture was produced at the 220x50 spawn default, never resized',
  );
});

test('#7618 the narrow-pane floor matches the geometry module default', () => {
  const declared = Number(/const _PD_CLI_MIN_TUI_COLS = (\d+);/.exec(dashboard)?.[1]);
  assert.equal(declared, PTY_GEOMETRY_DEFAULT_COLS,
    'the client floor and PTY_GEOMETRY_DEFAULT_COLS must not drift apart');
});
