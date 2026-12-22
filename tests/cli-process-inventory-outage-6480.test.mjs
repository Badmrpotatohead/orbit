import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return dashboard.slice(start, end);
}

function createHarness({ lastSessionId = null } = {}) {
  const elements = new Map();
  const strip = { id: 'cli-strip', innerHTML: '' };
  const diag = { id: 'cli-diag', innerHTML: '' };
  elements.set(strip.id, strip);
  elements.set(diag.id, diag);

  const timers = [];
  const written = [];
  const openLogCalls = [];
  const ptyCalls = [];
  let fetchImpl = async () => null;

  const context = {
    console: { log() {}, warn() {}, error() {}, debug() {} },
    document: { getElementById: (id) => elements.get(id) || null },
    localStorage: { getItem: () => '{}', setItem() {} },
    setTimeout(fn, delay) {
      const timer = { fn, delay, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cancelled = true;
    },
    encodeURIComponent,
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
    EventSource: class FakeEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
      }
      close() { this.readyState = 2; }
    },
    _cliSessionTabs: new Map(),
    _pdCliTerminals: new Map(),
    safeFetch: (...args) => fetchImpl(...args),
    _pdCliEnsureLifecycleWatchdog() {},
    _pdCliTeardownPtyWs() {},
    _pdCliCancelTranscriptReplay() {},
    _pdCliResetForSessionLogReplay(entry) {
      entry.term?.reset?.();
      entry._hadOutput = false;
    },
    _pdCliShowLogReplayLoading() {},
    _pdCliWriteln(_entry, text) { written.push(String(text)); },
    _prettyAppend(_entry, html) { written.push(String(html)); },
    _pdCliMarkCompleted(entry) {
      entry._completionMarked = true;
      entry._sessionComplete = true;
      entry._sessionEnded = true;
    },
    _pdCliConnectPtyWs(...args) { ptyCalls.push(args); },
    scheduleAutoCloseCliTab() {},
    _pdCliRenderMessageDock() {},
    startElapsedTimerTick() {},
    _elapsedColorClass: () => '',
    fmtTok: (n) => String(n),
    fmtCost: (n) => String(n),
    sseUrl: (url) => url,
    esc(value) {
      return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[ch]));
    },
    _projectDisplayName: (slug) => slug || 'Project',
    pw_getProjectWindowFailureCopy(kind) {
      return kind === 'processes_unavailable'
        ? 'CLI process inventory is unavailable. Existing output is preserved while Orbit retries.'
        : 'This Project Window data is unavailable.';
    },
    _pdCliRememberLastSessionId() {},
    _pdCliEntryVisible: () => true,
    _pdCliReadLastSessionId: () => lastSessionId,
    PD_CLI_LAST_SESSIONS_STORAGE_KEY: 'orbit-cli-last-sessions',
    PD_CLI_LAST_SESSIONS_MAX: 20,
  };

  context.pw_selectCliSessions = (cKey) => {
    const tabState = context._cliSessionTabs.get(cKey);
    if (!tabState || !Array.isArray(tabState.sessions)) return null;
    return tabState.sessions.map((session) => ({
      ...session,
      isActive: session.sessionId === tabState.activeSessionId,
    }));
  };
  context.pw_selectCliState = (cKey) => {
    const entry = context._pdCliTerminals.get(cKey);
    const sessions = context.pw_selectCliSessions(cKey) || [];
    const activeSessionId = entry?._currentSessionId || sessions.find((session) => session.isActive)?.sessionId || null;
    const activeSession = sessions.find((session) => session.sessionId === activeSessionId) || null;
    return { cKey, sessions, activeSession, activeSessionId };
  };

  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliIsProcessEnded', 'function _pdCliEnsureLifecycleWatchdog'),
    sourceBetween('function _pdCliKnownSessionIsCompleted', 'function _pdCliHandleNoProcess'),
    sourceBetween('function _pdCliHandleNoProcess', 'function _pdCliOpenLogStream'),
    sourceBetween(
      'function _pdCliTryTailKnownSessionLog(winId, slug, entry, tabState)',
      '// Connect to the server\'s log stream for this project.',
    ),
    sourceBetween('function connectPdCliStream(winId, slug, entry)', '// ── CLI Session Sub-Tab Bar'),
    sourceBetween('function _pdCliShortSessionId(sessionId)', 'function _pdCliMarkSessionTerminalState'),
    sourceBetween('function _pdCliMarkSessionTerminalState', 'function _pdCliToolEvents'),
    sourceBetween('function _pdCliToolEvents', 'function _pdCliRenderDiagnostics'),
    sourceBetween('function _pdCliRenderDiagnostics', 'function _cliRenderSubTabBar'),
    sourceBetween('function _cliRenderSubTabBar', 'function cliSubTabSwitch'),
  ].join('\n'), context);

  context._pdCliTryReplaySessionLog = () => false;
  context._pdCliOpenLogStream = (winId, slug, entry, options = {}) => {
    openLogCalls.push({ winId, slug, entry, options });
    entry._es = {
      url: options.streamUrl,
      readyState: 1,
      close() { this.readyState = 2; },
    };
    return entry._es;
  };

  function makeEntry(overrides = {}) {
    const term = {
      resetCount: 0,
      buf: 'live orbit output',
      reset() { this.resetCount += 1; },
      write(chunk) { this.buf += String(chunk); },
    };
    const entry = {
      _disposed: false,
      _slug: 'orbit',
      _subTabAreaId: strip.id,
      _diagnosticsAreaId: diag.id,
      _currentSessionId: 'orbit--q6429',
      _activeProcessMeta: {
        sessionId: 'orbit--q6429',
        slug: 'orbit',
        running: true,
        promptNumber: 6429,
        queueRowId: 10670,
        pid: 4242,
        promptDesc: 'queued run',
      },
      _hadOutput: true,
      _sessionEnded: false,
      _sessionComplete: false,
      _completionMarked: false,
      _logReplaySucceeded: false,
      _streamCompletedSessionId: null,
      _processesUnavailable: false,
      _es: null,
      _pollTimer: null,
      _logTailOffset: 80,
      _logTailSessionId: 'orbit--q6429',
      _agentRenderEvents: [{ type: 'text', text: 'hello' }],
      _prettyContainer: { innerHTML: '<div>pretty</div>' },
      term,
      ...overrides,
    };
    return entry;
  }

  function seedRunningSession(entry, winId = 'win-orbit') {
    context._pdCliTerminals.set(winId, entry);
    context._cliSessionTabs.set(winId, {
      sessions: [{
        sessionId: 'orbit--q6429',
        label: '#10670 — queued run',
        running: true,
        promptNumber: 6429,
        queueRowId: 10670,
        pid: 4242,
        promptDesc: 'queued run',
      }],
      activeSessionId: 'orbit--q6429',
    });
    return winId;
  }

  async function flush() {
    await Promise.resolve();
    await Promise.resolve();
  }

  return {
    context,
    strip,
    diag,
    timers,
    written,
    openLogCalls,
    ptyCalls,
    makeEntry,
    seedRunningSession,
    flush,
    setFetch(impl) { fetchImpl = impl; },
    pendingTimers() { return timers.filter((timer) => !timer.cancelled); },
  };
}

test('failed process inventory preserves the established session, output, and tab', async () => {
  const h = createHarness();
  const entry = h.makeEntry();
  const winId = h.seedRunningSession(entry);
  const prettyBefore = entry._prettyContainer.innerHTML;
  const eventsBefore = entry._agentRenderEvents.slice();
  h.setFetch(async () => ({ error: 'restarting' }));

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.equal(entry._processesUnavailable, true);
  assert.equal(entry._currentSessionId, 'orbit--q6429');
  assert.equal(entry._activeProcessMeta?.sessionId, 'orbit--q6429');
  assert.equal(entry._activeProcessMeta?.promptNumber, 6429);
  assert.equal(entry._hadOutput, true);
  assert.equal(entry.term.resetCount, 0);
  assert.equal(entry.term.buf, 'live orbit output');
  assert.equal(entry._prettyContainer.innerHTML, prettyBefore);
  assert.deepEqual(entry._agentRenderEvents, eventsBefore);
  const tabState = h.context._cliSessionTabs.get(winId);
  assert.equal(tabState.sessions.length, 1);
  assert.equal(tabState.sessions[0].sessionId, 'orbit--q6429');
  assert.equal(tabState.sessions[0].running, true);
  assert.equal(entry._sessionEnded, false);
  assert.equal(entry._sessionComplete, false);
  assert.equal(h.openLogCalls.length, 1);
  assert.equal(h.openLogCalls[0].options.isRunning, true);
});

test('inventory outage session strip does not claim no active Code session', async () => {
  const h = createHarness();
  const entry = h.makeEntry();
  const winId = h.seedRunningSession(entry);
  h.setFetch(async () => null);

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.doesNotMatch(h.strip.innerHTML, /No active Code session/);
  assert.match(h.strip.innerHTML, /Reconnecting|Session inventory unavailable/);
});

test('inventory outage diagnostics report reconnecting and keep the warning', async () => {
  const h = createHarness();
  const entry = h.makeEntry();
  const winId = h.seedRunningSession(entry);
  h.setFetch(async () => null);

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.match(h.diag.innerHTML, /<span>Reconnecting<\/span>/);
  assert.doesNotMatch(h.diag.innerHTML, /<span>Idle<\/span>/);
  assert.match(h.diag.innerHTML, /Processes unavailable/);
  assert.match(h.diag.innerHTML, /Existing output is preserved while Orbit retries/);
  assert.match(h.diag.innerHTML, /#6429/);
});

test('a later successful inventory reconnects the same running session automatically', async () => {
  const h = createHarness();
  const entry = h.makeEntry();
  const winId = h.seedRunningSession(entry);
  const proc = {
    sessionId: 'orbit--q6429',
    slug: 'orbit',
    running: true,
    promptNumber: 6429,
    queueRowId: 10670,
    pid: 4242,
    promptDesc: 'queued run',
    runner: 'codex',
  };
  h.setFetch(async () => null);
  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();
  assert.equal(entry._processesUnavailable, true);
  assert.equal(entry._currentSessionId, 'orbit--q6429');

  h.setFetch(async () => [proc]);
  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.equal(entry._processesUnavailable, false);
  assert.equal(entry._currentSessionId, 'orbit--q6429');
  assert.equal(entry._hadOutput, true);
  assert.equal(entry.term.resetCount, 0);
  assert.equal(entry._sessionComplete, false);
  assert.ok(h.openLogCalls.length + h.ptyCalls.length >= 2, 'recovery must reopen the live stream');
  assert.doesNotMatch(h.diag.innerHTML, /<span>Reconnecting<\/span>/);
  assert.match(h.diag.innerHTML, /<span>Live<\/span>/);
  assert.doesNotMatch(h.strip.innerHTML, /No active Code session/);
  assert.doesNotMatch(h.strip.innerHTML, /Session inventory unavailable/);
});

test('authoritative running rediscovery fully revives stale browser completion flags', async () => {
  const h = createHarness();
  const entry = h.makeEntry({
    _sessionEnded: true,
    _sessionComplete: true,
    _completionMarked: true,
    _streamCompletedSessionId: 'orbit--q6429',
    _authoritativeLifecycle: {
      sessionId: 'orbit--q6429',
      state: 'completed',
      terminal: true,
      generation: 'old-run',
    },
  });
  const winId = h.seedRunningSession(entry);
  h.setFetch(async () => [{
    sessionId: 'orbit--q6429',
    slug: 'orbit',
    running: true,
    promptNumber: 6429,
    queueRowId: 10670,
    pid: 4242,
    runner: 'codex',
    generation: 'new-run',
    lifecycle: {
      sessionId: 'orbit--q6429',
      state: 'live',
      terminal: false,
      generation: 'new-run',
      authority: 'os-process-identity',
    },
  }]);

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.equal(entry._completionMarked, false);
  assert.equal(entry._sessionComplete, false);
  assert.equal(entry._sessionEnded, false);
  assert.equal(entry._currentSessionId, 'orbit--q6429');
  assert.equal(entry._authoritativeLifecycle.state, 'live');
  assert.equal(h.context._cliSessionTabs.get(winId).sessions[0].running, true);
  assert.ok(h.openLogCalls.length + h.ptyCalls.length >= 1);
  assert.match(h.diag.innerHTML, /<span>Live<\/span>/);
});

test('a successful empty inventory with no known session still renders the idle message', async () => {
  const h = createHarness();
  const entry = h.makeEntry({
    _currentSessionId: null,
    _activeProcessMeta: null,
    _hadOutput: false,
    _logTailSessionId: null,
    _agentRenderEvents: [],
  });
  entry.term.buf = '';
  const winId = 'win-idle';
  h.context._pdCliTerminals.set(winId, entry);
  h.context._cliSessionTabs.set(winId, { sessions: [], activeSessionId: null });
  h.setFetch(async () => []);

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.equal(entry._processesUnavailable, false);
  assert.equal(entry._currentSessionId, null);
  assert.match(h.strip.innerHTML, /No active Code session/);
  assert.match(h.strip.innerHTML, /Waiting for queued prompt/);
  assert.match(h.written.join('\n'), /No Code session has run here yet|No active Code session/);
});

test('a completed known session is not resurrected as running when inventory is unavailable', async () => {
  const h = createHarness();
  const entry = h.makeEntry({
    _sessionEnded: true,
    _sessionComplete: true,
    _completionMarked: true,
    _streamCompletedSessionId: 'orbit--q6429',
    _authoritativeLifecycle: {
      sessionId: 'orbit--q6429',
      state: 'completed',
      terminal: true,
      authority: 'queue-terminal-record',
    },
    _currentSessionId: null,
    _activeProcessMeta: {
      sessionId: 'orbit--q6429',
      slug: 'orbit',
      running: false,
      promptNumber: 6429,
      status: 'completed',
    },
  });
  const winId = 'win-done';
  h.context._pdCliTerminals.set(winId, entry);
  h.context._cliSessionTabs.set(winId, {
    sessions: [{
      sessionId: 'orbit--q6429',
      label: '#10670 — queued run',
      running: false,
      promptNumber: 6429,
      queueRowId: 10670,
      status: 'completed',
    }],
    activeSessionId: 'orbit--q6429',
  });
  h.setFetch(async () => null);

  h.context.connectPdCliStream(winId, 'orbit', entry);
  await h.flush();

  assert.equal(entry._processesUnavailable, true);
  assert.equal(entry._sessionEnded, true);
  assert.equal(entry._sessionComplete, true);
  assert.equal(h.context._cliSessionTabs.get(winId).sessions[0].running, false);
  assert.equal(h.openLogCalls.length, 0);
  assert.match(h.diag.innerHTML, /<span>Completed<\/span>/);
  assert.doesNotMatch(h.diag.innerHTML, /<span>Running<\/span>/);
  assert.ok(h.pendingTimers().length >= 1, 'completed outage must keep bounded retry polling');
});

test('inventory-unavailable is not routed through confirmed-empty no-process logic', () => {
  const connect = sourceBetween('function connectPdCliStream(winId, slug, entry)', '// ── CLI Session Sub-Tab Bar');
  const unavailableIdx = connect.indexOf('if (!inventoryAvailable)');
  const handleNoProcessIdx = connect.indexOf('_pdCliHandleNoProcess');
  assert.ok(unavailableIdx >= 0, 'non-array inventory must take a dedicated unknown-state branch');
  assert.match(connect, /_pdCliHandleInventoryUnavailable\(winId, slug, entry, tabState\)/);
  assert.match(connect, /_pdCliTryTailKnownSessionLog\(winId, slug, entry, tabState\)/);
  assert.ok(handleNoProcessIdx > unavailableIdx, 'confirmed-empty handling stays after a successful array response');
});
