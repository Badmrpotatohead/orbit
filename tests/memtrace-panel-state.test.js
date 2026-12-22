import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadPanelContext() {
  const code = readFileSync('src/modules/memtrace-panel.js', 'utf8');
  const context = {
    console,
    esc: (value) => String(value ?? ''),
    AbortController,
    URL,
    fetch,
    setTimeout,
    clearTimeout,
    renderMemtraceView: () => {},
    state: { statuses: [] },
  };
  context.window = context;
  vm.runInNewContext(code, context, { filename: 'memtrace-panel.js' });
  context.renderMemtraceView = () => {};
  return context;
}

test('stable-channel Memtrace comparison rejects prerelease update candidates and compares numeric patches', () => {
  const ctx = loadPanelContext();
  assert.equal(ctx._memtraceCompareVersions('1.1.5', '1.1.6-nightly.x'), -1);
  assert.equal(ctx._memtraceCompareVersions('1.1.5', '1.1.5'), 0);
  assert.equal(ctx._memtraceCompareVersions('1.1.15', '1.1.5'), 1);
  assert.equal(ctx._memtraceCompareVersions('1.1.6', '1.1.5'), 1);
  assert.equal(ctx._memtraceCompareVersions('1.1.6-nightly.x', '1.1.5'), -1);
  assert.equal(ctx._memtraceCompareVersions('1.1.6', '1.1.6-nightly.x'), 1);
  ctx._memtraceApplyLatestVersion('1.1.6-nightly.x', '1.1.6');
  assert.equal(ctx._memtraceVersionInfo.updateAvailable, false);
  ctx._memtraceApplyLatestVersion('1.1.15', '1.1.5');
  assert.equal(ctx._memtraceVersionInfo.updateAvailable, true);
  const source = readFileSync('src/modules/memtrace-panel.js', 'utf8');
  assert.match(source, /No stable update is available; this is healthy\./);
});

test('post-update enable retries transient workspace identity registration with backoff', async () => {
  const ctx = loadPanelContext();
  const delays = [];
  let attempts = 0;
  ctx._memtraceSetEnabled = async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('Memtrace responded, but workspace-identity-unavailable');
      error.reason = 'workspace-identity-unavailable';
      throw error;
    }
  };

  await ctx._memtraceEnableAfterUpdate({ maxAttempts: 4, sleepFn: async ms => delays.push(ms) });

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
  assert.equal(ctx._memtraceUpdateConnecting, false);
});

test('post-update registration retry renders an honest connecting status', () => {
  const ctx = loadPanelContext();
  ctx._memtraceUpdateConnecting = true;
  assert.match(ctx._memtraceDisplayStats().restartText, /Memtrace is restarting and still connecting to this workspace\./);
});

test('waiting-for-idle panel shows the supervisor countdown instead of generic copy', () => {
  const source = readFileSync('src/modules/memtrace-panel.js', 'utf8');
  assert.match(source, /const waitingForIdleNotice = _memtraceStatusData\.lastError \|\|/);
  assert.match(source, /waitingForIdle \? `<div[^`]*>\$\{esc\(waitingForIdleNotice\)\}<\/div>`/);
});

test('Memtrace update surfaces a 409 server message verbatim in a toast', async () => {
  const ctx = loadPanelContext();
  const toasts = [];
  ctx.showToast = message => toasts.push(message);
  ctx._memtraceLoadDiagnosticsStatus = async () => {};
  ctx._memtraceSetEnabled = async () => {};
  ctx._memtraceEnableAfterUpdate = async () => {};
  ctx._memtraceWaitForPortFree = async () => true;
  ctx._memtraceWaitForHealth = async () => true;
  ctx._fetchMemtraceStatus = async () => {};
  ctx.fetch = async url => {
    assert.equal(String(url), '/api/memtrace/update');
    return {
      ok: false,
      status: 409,
      json: async () => ({ ok: false, blocked: true, error: 'Memtrace update already in progress.' }),
    };
  };

  await ctx.memtraceRunUpdate('1.1.6');

  assert.equal(toasts[0], 'Memtrace update already in progress.');
});

test('Memtrace summary tiles aggregate the shared /api/repos feed', () => {
  const ctx = loadPanelContext();
  const tiles = ctx._memtraceAggregateRepoTiles([
    { repo_id: 'orbit', node_count: 42, edge_count: 90, last_indexed_at: '2026-07-15T10:00:00.000Z' },
    { repo_id: 'other', node_count: 8, edge_count: 12, last_indexed_at: '2026-07-15T12:00:00.000Z' },
  ]);

  assert.equal(tiles.nodeCount, 50);
  assert.equal(tiles.edgeCount, 102);
  assert.equal(tiles.lastIndexedAt, '2026-07-15T12:00:00.000Z');
  assert.equal(tiles.repoCount, 2);
});

test('Memtrace summary tiles retain last known values during a busy probe miss', () => {
  const ctx = loadPanelContext();
  const live = ctx._memtraceLiveTileData([{ node_count: 50, edge_count: 102, last_indexed_at: '2026-07-15T12:00:00.000Z' }]);
  const stale = ctx._memtraceUnavailableTileData('indexing', 'Repository totals could not be checked because /api/repos timed out.');
  const rendered = ctx._memtraceTilePresentation(stale, 'indexing');

  assert.equal(live.state, 'live');
  assert.equal(stale.state, 'stale');
  assert.equal(rendered.nodes, '50');
  assert.equal(rendered.edges, '102');
  assert.match(rendered.title, /timed out/);
});

test('Memtrace summary tiles show explicit unknown states when every probe is down', () => {
  const ctx = loadPanelContext();
  const unavailable = ctx._memtraceUnavailableTileData('offline', 'Repository totals could not be checked because /api/repos timed out.');
  const rendered = ctx._memtraceTilePresentation(unavailable, 'offline');

  assert.equal(rendered.nodes, 'unavailable');
  assert.equal(rendered.edges, 'unavailable');
  assert.match(rendered.title, /timed out/);
  assert.notEqual(rendered.nodes, '0');
});

test('Code Intelligence panel maps workspace mismatch before indexed state', () => {
  const ctx = loadPanelContext();
  const mapped = ctx._memtraceExtractStatusFields(
    {
      ready: true,
      workspaceMismatch: {
        kind: 'workspace-mismatch',
        message: 'Expected C:\\Sivants Projects\\.memdb, but Memtrace appears to be using C:\\Sivants Projects\\Orbit\\.memdb.',
      },
    },
    { repo_id: 'orbit', nodeCount: 42 },
    'orbit',
    'orbit',
    { repo_id: 'orbit', nodeCount: 42 },
  );

  assert.equal(mapped.state, 'blocked-owner-mismatch');
  assert.match(mapped.statusNote, /different workspace owner/i);
});

test('Code Intelligence panel treats searchable repos with null stats as indexed', () => {
  const ctx = loadPanelContext();
  const mapped = ctx._memtraceExtractStatusFields(
    { ready: true },
    { repo_id: 'orbit', node_count: null, last_indexed_at: null, _orbitProbeEvidence: { searchable: true, source: 'search' } },
    'orbit',
    'orbit',
    { repo_id: 'orbit', node_count: null, last_indexed_at: null, _orbitProbeEvidence: { searchable: true, source: 'search' } },
  );

  assert.equal(mapped.state, 'indexed');
});

test('Code Intelligence panel shows registered waiting only when repo has no stats or search evidence', () => {
  const ctx = loadPanelContext();
  const mapped = ctx._memtraceDeriveProjectIndexStatus({
    stateData: { ready: true },
    repo: { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit', node_count: null, last_indexed_at: null },
    proj: { slug: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
    activeSlug: 'orbit',
    repoId: 'orbit',
  });

  assert.equal(mapped.state, 'registered-waiting');
  assert.match(mapped.statusNote, /waiting for index data/i);
});

test('Code Intelligence panel maps registration diagnostics', () => {
  const ctx = loadPanelContext();
  const pending = ctx._memtraceExtractStatusFields(
    { ready: true, registration: { queueLength: 2, activeJob: null } },
    null,
    'blc',
    null,
    null,
  );
  const active = ctx._memtraceExtractStatusFields(
    { ready: true, registration: { queueLength: 1, activeJob: { slug: 'blc', path: 'C:\\Sivants Projects\\BLC' } } },
    null,
    'blc',
    null,
    null,
  );

  assert.equal(pending.state, 'registration-pending');
  assert.equal(active.state, 'registering');
});

test('Code Intelligence panel maps quarantine state and reason', () => {
  const ctx = loadPanelContext();
  const mapped = ctx._memtraceExtractStatusFields(
    { ready: true, quarantine: { active: true, reason: 'Size anomaly detected' } },
    { repo_id: 'orbit', node_count: 0, edge_count: 0 },
    'orbit',
    'orbit',
    { repo_id: 'orbit', node_count: 0, edge_count: 0 },
  );

  assert.equal(mapped.state, 'quarantined');
  assert.match(mapped.statusNote, /Size anomaly detected/);
});

test('Code Intelligence panel distinguishes idle-gated auto-start from offline and offers an override', () => {
  const ctx = loadPanelContext();
  ctx._memtraceStatusData = { ...ctx._memtraceStatusData, state: 'waiting-for-idle' };

  assert.equal(ctx._memtraceStateLabel('waiting-for-idle'), 'Waiting for idle');
  assert.equal(ctx._memtraceButtonLabel('waiting-for-idle'), 'Start now');
  assert.equal(ctx._memtraceStateDotColor('waiting-for-idle'), '#f59e0b');
});

test('Code Intelligence panel renders quarantine rebuild banner', () => {
  const ctx = loadPanelContext();
  ctx._memtraceStatusData = {
    ...ctx._memtraceStatusData,
    quarantine: { active: true, reason: 'Persistent WAL corruption' },
  };

  const html = ctx._memtraceQuarantineBannerHtml();
  assert.match(html, /Store looks corrupt/);
  assert.match(html, /Persistent WAL corruption/);
  assert.match(html, /memtraceRunQuickAction\('reindex'/);
});

test('Code Intelligence panel enables Recover Memtrace only when recovery is safe', () => {
  const ctx = loadPanelContext();
  ctx._memtraceRecoveryDiagnostics = {
    portStatus: 'stale_owner',
    recoverable: true,
    stalePid: true,
    knownMemtraceChildCount: 2,
  };
  let html = ctx._memtraceRenderRecoveryButton();
  assert.match(html, /Recover Memtrace/);
  assert.doesNotMatch(html, /disabled/);

  ctx._memtraceRecoveryDiagnostics = {
    portStatus: 'non_memtrace_owner',
    recoverable: false,
    refusalReason: 'port_owner_not_memtrace',
  };
  html = ctx._memtraceRenderRecoveryButton();
  assert.match(html, /disabled/);
  assert.match(html, /Port 3030 is held by another app/);
});

test('Memtrace recovery actions stay available while daemon state is unhealthy or stuck', () => {
  const ctx = loadPanelContext();
  ctx._memtraceStatusData = { ...ctx._memtraceStatusData, state: 'degraded' };
  ctx._memtracePendingTransition = 'stopping';
  ctx._memtraceOperationInProgress = true;
  ctx._memtraceRecoveryDiagnostics = { portStatus: 'stale_owner', recoverable: true };

  for (const action of ['reindex', 'clear-history', 'remove-orphans', 'reset-db']) {
    const html = ctx._memtraceRenderQuickActionButton({
      action,
      label: action,
      icon: 'sync',
      title: action,
      ariaLabel: action,
    });
    assert.doesNotMatch(html, /\sdisabled(?:\s|>)/, `${action} should remain clickable`);
  }
  assert.doesNotMatch(ctx._memtraceRenderRecoveryButton(), /\sdisabled(?:\s|>)/);
  assert.doesNotMatch(ctx._memtraceRenderRestartButton(), /\sdisabled(?:\s|>)/);
});

test('Memtrace recovery action busy state disables only the matching action', () => {
  const ctx = loadPanelContext();
  ctx._memtraceRecoveryDiagnostics = { portStatus: 'stale_owner', recoverable: true };
  ctx._memtraceSetRecoveryActionBusy('reindex', true);

  const reindex = ctx._memtraceRenderQuickActionButton({ action: 'reindex', label: 'Reindex', icon: 'sync', title: 'Reindex' });
  const clearHistory = ctx._memtraceRenderQuickActionButton({ action: 'clear-history', label: 'Clear History', icon: 'history', title: 'Clear History' });
  assert.match(reindex, /\sdisabled(?:\s|>)/);
  assert.doesNotMatch(clearHistory, /\sdisabled(?:\s|>)/);
  assert.doesNotMatch(ctx._memtraceRenderRecoveryButton(), /\sdisabled(?:\s|>)/);
  assert.doesNotMatch(ctx._memtraceRenderRestartButton(), /\sdisabled(?:\s|>)/);

  ctx._memtraceSetRecoveryActionBusy('restart', true);
  assert.match(ctx._memtraceRenderRestartButton(), /\sdisabled(?:\s|>)/);
  assert.doesNotMatch(ctx._memtraceRenderRecoveryButton(), /\sdisabled(?:\s|>)/);
});

test('Memtrace quick actions reject duplicate clicks without blocking a different action', async () => {
  const ctx = loadPanelContext();
  const calls = [];
  const pending = new Map();
  ctx.showToast = () => {};
  ctx._memtraceLoadDbSizeInfo = async () => {};
  ctx._fetchMemtraceStatus = async () => {};
  ctx.window.orbit = {
    memtrace: {
      runQuickAction(action) {
        calls.push(action);
        return new Promise(resolve => pending.set(action, resolve));
      },
    },
  };

  const reindex = ctx.memtraceRunQuickAction('reindex');
  await Promise.resolve();
  const duplicate = ctx.memtraceRunQuickAction('reindex');
  const clearHistory = ctx.memtraceRunQuickAction('clear-history');
  await Promise.resolve();

  assert.deepEqual(calls, ['reindex', 'clear-history']);
  pending.get('clear-history')({ ok: true });
  await clearHistory;
  pending.get('reindex')({ ok: true });
  await Promise.all([reindex, duplicate]);
  assert.equal(ctx._memtraceRecoveryActionsInProgress.size, 0);
});

test('Recover and Restart handlers execute from a stuck transition state', async () => {
  const ctx = loadPanelContext();
  const requests = [];
  const enabledStates = [];
  const modals = [];
  ctx.showToast = () => {};
  ctx.openModal = title => modals.push(title);
  ctx.closeModal = () => {};
  ctx.rerenderSettingsContent = () => {};
  ctx._fetchMemtraceStatus = async () => {};
  ctx._memtraceLoadRecoveryDiagnostics = async () => {
    ctx._memtraceRecoveryDiagnostics = { portStatus: 'stale_owner', recoverable: true };
  };
  ctx._memtraceSetEnabled = async enabled => enabledStates.push(enabled);
  ctx._memtraceWaitForPortFree = async () => true;
  ctx._memtraceWaitForHealth = async () => true;
  ctx.fetch = async url => {
    requests.push(String(url));
    return { ok: true, json: async () => ({ recovered: true }) };
  };
  ctx._memtracePendingTransition = 'stopping';
  ctx._memtraceOperationInProgress = true;
  ctx.window.orbit = { memtrace: { runQuickAction: async () => ({ ok: true }) } };

  ctx.memtraceConfirmRestart();
  assert.equal(ctx._memtracePendingModal, 'restart');
  assert.equal(modals.length, 1);
  ctx.window._memtraceCancelModal();

  await ctx.memtraceRunQuickAction('reset-db');
  assert.equal(ctx._memtracePendingModal, 'reset-db');
  assert.equal(modals.length, 2);
  ctx.window._memtraceCancelModal();

  await ctx.memtraceRecoverDaemon();
  assert.deepEqual(requests, ['/api/memtrace/recover']);

  await ctx.memtraceRestartDaemon();
  assert.deepEqual(enabledStates, [false, true]);
  assert.equal(ctx._memtraceRecoveryActionsInProgress.size, 0);
});

test('Code Intelligence panel renders Memtrace process details for port conflicts', () => {
  const ctx = loadPanelContext();
  ctx._memtraceProcessDetailsOpen = true;
  ctx._memtraceRecoveryDiagnostics = {
    portStatus: 'occupied_unhealthy',
    ownerPid: 40084,
    ownerProcessName: 'memtrace.exe',
    processDetails: {
      owner: { pid: 40084, processName: 'memtrace.exe', path: 'C:\\Memtrace\\memtrace.exe', parentPid: 1234, commandLine: 'memtrace start' },
      knownChildren: [{ pid: 40085, processName: 'memcore-server.exe' }],
    },
  };

  const html = ctx._memtraceProcessDetailsHtml();
  assert.match(html, /Owner PID/);
  assert.match(html, /40084/);
  assert.match(html, /memcore-server\.exe/);
});

test('Code Intelligence panel probes null-stat repos through the shared backend owner', async () => {
  const ctx = loadPanelContext();
  const requested = [];
  ctx.fetch = async (url) => {
    requested.push(String(url));
    const parsed = new URL(String(url), 'http://orbit.test');
    if (parsed.pathname === '/api/memtrace/index-evidence') {
      return { ok: true, json: async () => ({ searchable: true, source: 'graph' }) };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const repo = await ctx._memtraceAttachRepoProbeEvidence('http://memtrace.test', {
    repo_id: 'Orbit',
    path: 'C:\\Sivants Projects\\Orbit',
    node_count: null,
    last_indexed_at: null,
  });

  assert.deepEqual(requested, ['/api/memtrace/index-evidence?repo_id=Orbit']);
  assert.equal(repo._orbitProbeEvidence.source, 'graph');
});

test('Code Intelligence project list renders repo registrations without startup graph probes', async () => {
  const ctx = loadPanelContext();
  // #8717 probes Memtrace only when it is configured; this case is about a configured install.
  ctx.state._memtraceEnabled = true;
  const requested = [];
  ctx.state.statuses = [{
    slug: 'orbit',
    project: 'Orbit',
    path: 'C:\\Sivants Projects\\Orbit',
    memtraceRepoId: 'Orbit',
  }];
  ctx._memtraceStatusData = { ready: true };
  ctx.MEMTRACE_BASE_URL = 'http://memtrace.test';
  ctx.fetch = async (url) => {
    requested.push(String(url));
    const parsed = new URL(String(url), 'http://orbit.test');
    if (parsed.pathname === '/api/repos') {
      return {
        ok: true,
        json: async () => ({
          repos: [{
            repo_id: 'Orbit',
            path: 'C:\\Sivants Projects\\Orbit',
            node_count: null,
            last_indexed_at: null,
          }],
        }),
      };
    }
    if (parsed.pathname === '/api/memtrace/index-evidence') {
      return { ok: true, json: async () => ({ searchable: true, source: 'graph' }) };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  await ctx._memtraceFetchProjectsIndexList();

  assert.deepEqual(requested, ['http://memtrace.test/api/repos']);
  assert.equal(ctx._memtraceProjectsIndexList.length, 1);
  assert.equal(ctx._memtraceProjectsIndexList[0].indexState, 'registered-waiting');
  assert.equal(ctx._memtraceProjectsIndexList[0].repo.repo_id, 'Orbit');
  assert.equal(ctx._memtraceProjectsLoading, false);

  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(requested, [
    'http://memtrace.test/api/repos',
    '/api/memtrace/index-evidence?repo_id=Orbit',
  ]);
  assert.equal(ctx._memtraceProjectsIndexList[0].indexState, 'indexed');
  assert.equal(ctx._memtraceProjectsIndexList[0].probeEvidence.source, 'graph');
});

test('Memtrace auto-update copy and enabling gate follow authoritative activity state', async () => {
  const ctx = loadPanelContext();
  const toasts = [];
  let checked = true;
  ctx.showToast = (message, type) => toasts.push({ message, type });
  ctx.document = {
    getElementById(id) {
      if (id !== 'memtrace-sidebar-auto-update-toggle') return null;
      return {
        get checked() { return checked; },
        set checked(value) { checked = value; },
      };
    },
  };

  assert.equal(ctx._memtraceAutoUpdateSignalsAvailable(), false);
  assert.equal(ctx._memtraceAutoUpdateDisabledReason(), 'Activity tracking is not ready yet. Auto-update cannot be enabled safely.');

  await ctx.memtraceSidebarSetAutoUpdate(true);

  assert.equal(checked, false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, 'info');
  assert.equal(toasts[0].message, 'Activity tracking is not ready yet. Auto-update cannot be enabled safely.');

  ctx._memtraceStatusData = { idleDetectionReliable: true, idle: false, activeSearches: 2, activeImpactChecks: 1 };
  assert.equal(ctx._memtraceAutoUpdateDisabledReason(), 'Available when Memtrace finishes 2 searches and 1 Code Impact Check.');
  ctx._memtraceStatusData = { idleDetectionReliable: true, idle: false, activeSearches: 0, activeImpactChecks: 1 };
  assert.equal(ctx._memtraceAutoUpdateDisabledReason(), 'Available when Code Impact Check finishes.');
});

test('Memtrace auto-update remains uncheckable while busy but can be turned off', async () => {
  const ctx = loadPanelContext();
  const requests = [];
  let checked = true;
  ctx._orbitMemtraceAutoUpdateEnabled = true;
  ctx._memtraceStatusData = { idleDetectionReliable: true, idle: false, activeSearches: 1, activeImpactChecks: 0 };
  ctx.document = {
    getElementById(id) {
      if (id !== 'memtrace-sidebar-auto-update-toggle') return null;
      return {
        get checked() { return checked; },
        set checked(value) { checked = value; },
      };
    },
  };
  ctx.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true }) };
  };

  await ctx.memtraceSidebarSetAutoUpdate(false);

  assert.equal(checked, false);
  assert.equal(ctx._orbitMemtraceAutoUpdateEnabled, false);
  assert.deepEqual(requests, [{ url: '/api/settings', body: { autoUpdateMemtrace: false } }]);
});

test('Memtrace panel keeps manual update entry point unchanged', () => {
  const source = readFileSync('src/modules/memtrace-panel.js', 'utf8');

  assert.match(source, /function memtraceConfirmUpdate\(\)/);
  assert.match(source, /onclick="memtraceConfirmUpdate\(\)"/);
  assert.match(source, /function memtraceRunUpdate\(targetVersion\)/);
  assert.doesNotMatch(source, /memtraceSidebarSetAutoUpdate[\s\S]{0,400}memtraceRunUpdate/);
});
