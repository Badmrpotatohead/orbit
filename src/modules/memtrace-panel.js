// ════════════════════════════════════════════════════════════════
// modules/memtrace-panel.js
//
// Standalone module for the Memtrace "Code Intelligence" sidebar drawer panel.
// Extracted verbatim from dashboard.html: the slide-out drawer rendered into
// #memtrace-drawer-body, plus its daemon-control, version, cleanup, workspace,
// diagnostics, daemon-output, and status-polling machinery.
//
// Loaded as a CLASSIC script (<script src="modules/memtrace-panel.js">) like the
// other modules/*.js files. Every function and top-level var below stays a page
// global, so the inline onclick handlers in the generated HTML and the cross-file
// callers (settings.js, coordinator.js, pipeline.js, dashboard.html) keep
// resolving with no rewiring.
//
// Transport: this panel does NOT use ipcRenderer. It reaches the daemon via the
// preload bridge (window.orbit.memtrace.*), the store (window.orbitMemtraceStore),
// and HTTP fetch to /api/memtrace/*, /api/settings, and http://127.0.0.1:3030.
//
// External globals consumed (defined elsewhere, still global): state, esc,
// showToast, openModal, closeModal, renderMemtraceMode, _memtraceUpdateModeHeader,
// _memtraceMountFrame, _registerVisibilityPausable, _stopVisibilityPausableTimer,
// _rpInvalidatePipelineQueueFeedCache, rerenderSettingsContent, MEMTRACE_BASE_URL,
// _memtraceProjectRepoId, _memtraceNormalizeRepos, _memtracePopulateRepoBindings,
// _memtraceRepoCache, _orbitCodeImpactCheckEnabled, _orbitMemtraceAutoUpdateEnabled,
// _orbitMemtracePreflight*, _orbitMemtraceCpuGovernorEnabled,
// _orbitMemtraceDesktopReceiptsEnabled.
//
// Public entry point: initMemtracePanel(container, ipcRenderer)
// ════════════════════════════════════════════════════════════════

/* global _orbitMemtraceFleetObserverEnabled, _orbitMemtraceFleetObserverAvailable, _orbitMemtraceEnabled, _orbitMemtraceReady */

// ── Memtrace / Code Intelligence sidebar panel (#1895) ────────────────────────

var _memtraceStatusData   = { state: 'offline', nodeCount: 0, edgeCount: 0, globalNodeCount: 0, globalEdgeCount: 0, currentProjectNodeCount: 0, currentProjectName: null, allTimeSavings: null, sessionSavings: null, savingsScopeAvailable: false, version: null, registration: null, workspaceMismatch: null, projectsRootNotice: null, statusNote: null, idleDetectionReliable: false, idle: false, activeSearches: 0, activeImpactChecks: 0 };
var _memtraceStatusLoaded = false;
var _memtraceStatusBootstrapStarted = false;
var _memtraceStatusActivationStarted = false;
var _memtraceRelTimeTimer = null;
var _memtraceStatusPollTimer = null;
var _memtracePendingTransition = null;
var _memtraceOperationInProgress = false;
var _memtraceRecoveryActionsInProgress = new Set();
var _memtracePendingModal = null;
var _memtraceWorkspaceMode = 'parent';
var _memtraceWorkspaceName = null;
var _memtraceWorkspaceMembers = [];
var _memtraceWorkspaceAliases = {};
var _memtraceWorkspaceSaving = false;
var _memtraceWorkspacePath = null;
var _memtraceWorkspaceMigration = null;
var _memtraceProjectsLoading = false;
var _memtraceProjectsShowAll = false;
var _memtraceRegisterInFlight = new Set();
var _memtraceProjectsIndexList = [];
var _memtraceProjectsLastFetchAt = 0;
// Summary tiles intentionally have their own cache: /api/health can stall while
// indexing, whereas /api/repos remains useful. Never turn a missed probe into 0.
var _memtraceTileCache = { values: null, updatedAt: null };
var _memtraceProjectsProbeGeneration = 0;
var _memtraceRepoProbeCache = new Map();
var _memtraceRepoProbeCacheTtlMs = 30_000;
var _memtraceProcessInfo = { pid: null, rss: null, uptime: null, endpoint: 'http://127.0.0.1:3030', workspacePath: null };
var _memtraceLastPollAt = null;
var _memtraceLastPollOkAt = null;
var _memtraceLastPollResult = 'unknown';
var _memtraceRecentErrors = [];
var _memtraceDiagnosticsOpen = true;
var _memtraceOutputOpen = true;
var _memtraceOutputPollTimer = null;
var _memtraceOutputLines = [];
var _memtraceLastRenderedOutputHash = null;
var _memtraceOutputUserScrolled = false;
var _memtraceOutputCopyFlash = false;
var _memtraceOutputCopyTimer = null;
var _memtraceDbSizeInfo = { size: 0, status: 'unavailable', label: 'Unavailable', updatedAt: null, intervalMs: 60000 };
var _memtraceCleanupTools = { loaded: false, cleanEpisodes: false, cleanStaleRecords: false };
var _memtraceCleanupBusy = { episodes: false, staleRecords: false };
var _memtraceWatchdogTimer = null;
var _memtraceStartToastKey = null;
var _memtraceModeActive = false;
var _memtraceFrameMounted = false;
var _memtraceFrameOnline = false;
var _memtraceVersionInfo = { running: null, latest: null, updateAvailable: false, checked: false, checking: false, error: null };
var _memtraceVersionChannel = null;
var _memtraceUpdateInProgress = false;
var _memtraceUpdateConnecting = false;
var _memtraceUpdateDisabled = false;
var _memtraceDiagnosticsMenuOpen = false;
var _memtraceRecoveryDiagnostics = { portStatus: 'unknown', recoverable: false, refusalReason: 'not_checked', knownMemtraceChildCount: 0, lastRecoveryAttempt: null };
var _memtraceDiagnosticsStatus = null;
var _memtraceRecoveryBusy = false;
var _memtraceProcessDetailsOpen = false;
var _memtraceLimits = { loaded: false, loading: false, settings: [], pendingRestart: false, error: null, savingKey: null, lastSavedApply: null, path: null };
var _lastRenderHash = null;
try {
  _memtraceVersionChannel = new BroadcastChannel('orbit-memtrace-version');
  _memtraceVersionChannel.onmessage = (event) => {
    if (event?.data?.type === 'memtrace-version-info') {
      _memtraceVersionInfo = { ..._memtraceVersionInfo, ...event.data.info, checking: false };
      renderMemtraceView();
    }
  };
} catch { /* BroadcastChannel unavailable; localStorage cache still coordinates tabs. */ }

function _memtraceStateDotColor(st) {
  if (st === 'quarantined') return (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? '#ef4444');
  if (st === 'workspace-mismatch' || st === 'blocked-owner-mismatch' || st === 'blocked-indexing' || st === 'stale') return (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? '#ef4444');
  if (st === 'catching-up' || st === 'secondary-warming') return (globalThis.orbitThemeColor?.('--theme-longtail-7437b68df4') ?? '#f59e0b');
  if (st === 'suspected-workspace-mismatch') return (globalThis.orbitThemeColor?.('--theme-longtail-7437b68df4') ?? '#f59e0b');
  if (st === 'registration-pending' || st === 'registered-waiting' || st === 'registering' || st === 'not-indexed') return (globalThis.orbitThemeColor?.('--theme-longtail-7437b68df4') ?? '#f59e0b');
  if (st === 'degraded') return (globalThis.orbitThemeColor?.('--theme-longtail-7437b68df4') ?? '#f59e0b');
  if (st === 'waiting-for-idle') return (globalThis.orbitThemeColor?.('--theme-longtail-7437b68df4') ?? '#f59e0b');
  return st === 'offline' ? (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? '#ef4444') : (globalThis.orbitThemeColor?.('--theme-longtail-c1419dcb4d') ?? '#22c55e');
}
function _memtraceStateLabel(st) {
  if (st === 'current') return 'Current';
  if (st === 'catching-up') return 'Catching up';
  if (st === 'stale') return 'Stale';
  if (st === 'blocked-owner-mismatch' || st === 'workspace-mismatch') return 'Blocked by owner mismatch';
  if (st === 'blocked-indexing') return 'Blocked by indexing/lease failure';
  if (st === 'secondary-warming') return 'Secondary indexes warming';
  if (st === 'indexed')  return 'Indexed';
  if (st === 'registration-pending') return 'Registration pending';
  if (st === 'registered-waiting') return 'Registered, waiting for index data';
  if (st === 'registering') return 'Registering';
  if (st === 'not-indexed') return 'Not indexed';
  if (st === 'suspected-workspace-mismatch') return 'Suspected workspace mismatch';
  if (st === 'indexing') return 'Indexing';
  if (st === 'starting') return 'Starting';
  if (st === 'waiting-for-idle') return 'Waiting for idle';
  if (st === 'degraded') return 'Degraded';
  if (st === 'quarantined') return 'Quarantined';
  return 'Offline';
}
function _memtraceCountDisplay(value, st) {
  const count = Number(value || 0);
  if ((st === 'registration-pending' || st === 'registered-waiting' || st === 'registering' || st === 'not-indexed') && count === 0) {
    return `<span style="display:block;color:var(--theme-longtail-535af5ab92);font-size:11px;font-weight:750;line-height:1.1">${esc(_memtraceStateLabel(st))}</span>`;
  }
  return `<strong style="display:block;color:var(--theme-longtail-ee7230fae1)">${count.toLocaleString()}</strong>`;
}
function _memtraceAggregateRepoTiles(repos) {
  if (!Array.isArray(repos)) return null;
  let nodeCount = 0;
  let edgeCount = 0;
  let lastIndexedAt = null;
  repos.forEach((repo) => {
    const stats = _memtraceRepoStats(repo);
    nodeCount += stats.nodeCount;
    edgeCount += stats.edgeCount;
    if (stats.lastIndexedAt && (!lastIndexedAt || new Date(stats.lastIndexedAt).getTime() > new Date(lastIndexedAt).getTime())) {
      lastIndexedAt = stats.lastIndexedAt;
    }
  });
  return { nodeCount, edgeCount, lastIndexedAt, repoCount: repos.length };
}

function _memtraceTilePresentation(tileData, effectiveState) {
  const state = tileData?.state || (effectiveState === 'offline' ? 'error' : 'busy');
  const cause = tileData?.cause || (state === 'error' ? 'Memtrace is unavailable.' : 'Memtrace is indexing; live totals are not ready.');
  if (tileData?.values) {
    return {
      nodes: tileData.values.nodeCount.toLocaleString(),
      edges: tileData.values.edgeCount.toLocaleString(),
      lastIndexedAt: tileData.values.lastIndexedAt,
      stale: state === 'stale',
      title: state === 'stale' ? `Stale: ${cause}` : 'Live data from /api/repos.',
    };
  }
  const label = state === 'error' ? 'unavailable' : 'indexing...';
  return { nodes: label, edges: label, lastIndexedAt: null, stale: false, title: cause };
}

function _memtraceLiveTileData(repos) {
  const values = _memtraceAggregateRepoTiles(repos);
  if (!values) return null;
  _memtraceTileCache = { values, updatedAt: Date.now() };
  return { state: 'live', values, cause: 'Live data from /api/repos.' };
}

function _memtraceUnavailableTileData(state, cause) {
  if (state === 'offline') return { state: 'error', values: null, cause };
  return _memtraceTileCache.values
    ? { state: 'stale', values: _memtraceTileCache.values, cause }
    : { state: 'busy', values: null, cause };
}
function _memtraceRelTime(ts) {
  if (!ts) return '—';
  const diff = Date.now() - new Date(ts).getTime();
  if (diff < 60_000)     return 'just now';
  if (diff < 3_600_000)  return Math.floor(diff / 60_000) + 'm ago';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + 'h ago';
  return Math.floor(diff / 86_400_000) + 'd ago';
}

function _startMemtraceRelTime() {
  if (document.hidden) return;
  _memtraceRelTimeTimer = _stopVisibilityPausableTimer(_memtraceRelTimeTimer);
  const el = document.getElementById('memtrace-last-time');
  if (!el) return;
  _memtraceRelTimeTimer = _registerVisibilityPausable(setInterval(() => {
    const node = document.getElementById('memtrace-last-time');
    if (node) node.textContent = _memtraceRelTime(_memtraceStatusData.lastIndexedAt);
    else _memtraceRelTimeTimer = _stopVisibilityPausableTimer(_memtraceRelTimeTimer);
  }, 30_000));
}

function _memtraceIsRunningState(st) {
  return st === 'starting' || st === 'indexing' || st === 'indexed' || st === 'current' || st === 'catching-up' || st === 'stale' || st === 'blocked-owner-mismatch' || st === 'blocked-indexing' || st === 'secondary-warming' || st === 'degraded' || st === 'quarantined' || st === 'registration-pending' || st === 'registered-waiting' || st === 'registering' || st === 'not-indexed' || st === 'workspace-mismatch' || st === 'suspected-workspace-mismatch';
}

function _memtraceVisibleRunningVersion() {
  if (!_memtraceIsRunningState(_memtraceEffectiveState())) return null;
  const version = typeof _memtraceStatusData?.version === 'string' ? _memtraceStatusData.version.trim() : '';
  return version || null;
}

function _memtraceButtonLabel(st) {
  if (_memtracePendingTransition === 'starting') return '<span class="material-symbols-outlined spin" style="font-size:0.9rem">progress_activity</span>Starting&hellip;';
  if (_memtracePendingTransition === 'stopping') return 'Stopping&hellip;';
  if (st === 'starting') return '<span class="material-symbols-outlined spin" style="font-size:0.9rem">progress_activity</span>Starting&hellip;';
  if (st === 'offline') return 'Start';
  if (st === 'waiting-for-idle') return 'Start now';
  return 'Stop';
}

function _memtraceButtonDisabled(st) {
  return !!_memtracePendingTransition || st === 'starting' || st === 'stopping';
}

function _memtraceQuickActionDisabled(action) {
  return _memtraceRecoveryActionsInProgress.has(action);
}

function _memtraceSetRecoveryActionBusy(action, busy) {
  if (busy) _memtraceRecoveryActionsInProgress.add(action);
  else _memtraceRecoveryActionsInProgress.delete(action);
  _lastRenderHash = null;
}

function _memtraceClearPendingIfStable(st) {
  if (_memtracePendingTransition === 'starting' && st !== 'starting') {
    _memtracePendingTransition = null;
  } else if (_memtracePendingTransition === 'stopping' && st === 'offline') {
    _memtracePendingTransition = null;
  }
  if (!_memtracePendingTransition && _memtraceWatchdogTimer) {
    clearTimeout(_memtraceWatchdogTimer);
    _memtraceWatchdogTimer = null;
  }
}

function _memtraceRenderQuickActionButton({ action, label, icon, title, ariaLabel }) {
  const disabled = _memtraceQuickActionDisabled(action);
  const tooltip = esc(title);
  const labelText = esc(label);
  const danger = action === 'remove-orphans';
  return `
    <button type="button" ${disabled ? 'disabled' : ''} title="${tooltip}" aria-label="${esc(ariaLabel || title)}" onclick="memtraceRunQuickAction('${action}', this)" style="${MT.btnBase};${danger ? `color:${MT.red}` : `color:${MT.textHi}`};${disabled ? MT.disabled : ''}">
      <span class="material-symbols-outlined" style="font-size:15px;line-height:1;color:${danger ? MT.red : MT.amberHi}">${esc(icon)}</span>
      <span style="flex:1;text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${labelText}</span>
      <span class="material-symbols-outlined" style="font-size:13px;line-height:1;color:${MT.textDim}" title="${tooltip}" aria-hidden="true">info</span>
    </button>`;
}

function _memtraceRecoveryStatusText(diagnostics = _memtraceRecoveryDiagnostics) {
  if (!diagnostics) return 'Recovery status is not available yet.';
  if (diagnostics.portStatus === 'healthy_memtrace') return 'Memtrace is healthy; recovery is not needed.';
  if (diagnostics.recoverable) {
    if (diagnostics.portStatus === 'stale_owner') return 'Memtrace is stuck: port 3030 is held by stale Memtrace runtime state. Recovery can stop only Memtrace-owned helpers and restart the daemon.';
    return 'Memtrace is stuck: port 3030 is held by a Memtrace-owned process. Recovery can stop only Memtrace-owned helpers and restart the daemon.';
  }
  if (diagnostics.portStatus === 'non_memtrace_owner') return 'Port 3030 is held by another app. Recovery will not stop it.';
  if (diagnostics.portStatus === 'free') return 'Port 3030 is free. Start Memtrace normally.';
  return diagnostics.refusalReason ? `Recovery is disabled: ${diagnostics.refusalReason}.` : 'Recovery is disabled until Orbit can verify Memtrace ownership.';
}

function _memtraceRenderRecoveryButton() {
  const disabled = _memtraceRecoveryBusy || !_memtraceRecoveryDiagnostics?.recoverable;
  const title = _memtraceRecoveryStatusText(_memtraceRecoveryDiagnostics);
  return `
    <button type="button" ${disabled ? 'disabled' : ''} title="${esc(title)}" aria-label="Recover Memtrace" onclick="memtraceRecoverDaemon()" style="${MT.btnBase};${disabled ? MT.disabled : ''}">
      <span class="material-symbols-outlined" style="font-size:15px;line-height:1;color:${MT.amberHi}">${_memtraceRecoveryBusy ? 'progress_activity' : 'health_and_safety'}</span>
      <span style="flex:1;text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_memtraceRecoveryBusy ? 'Recovering...' : 'Recover Memtrace'}</span>
      <span class="material-symbols-outlined" style="font-size:13px;line-height:1;color:${MT.textDim}" title="${esc(title)}" aria-hidden="true">info</span>
    </button>`;
}

function _memtraceRenderRestartButton() {
  const disabled = _memtraceRecoveryActionsInProgress.has('restart');
  return `
    <button type="button" onclick="memtraceConfirmRestart()" ${disabled ? 'disabled' : ''} style="${MT.btnBase}${disabled ? MT.disabled : ''}">
      ${_mtIcon('restart_alt', 15, MT.amberHi)}<span style="flex:1;text-align:left">${disabled ? 'Restarting...' : 'Restart daemon'}</span>
    </button>`;
}

function _memtraceProcessDetailsHtml() {
  const d = _memtraceRecoveryDiagnostics || {};
  const owner = d.processDetails?.owner || null;
  const children = Array.isArray(d.processDetails?.knownChildren) ? d.processDetails.knownChildren : [];
  const hasConflict = ['occupied_unhealthy', 'stale_owner', 'non_memtrace_owner', 'unknown'].includes(d.portStatus);
  if (!hasConflict && !owner && !children.length) return '';
  const ownerRows = owner ? [
    _mtKV('Owner PID', owner.pid || d.ownerPid || 'missing', { dim: !!d.stalePid }),
    _mtKV('Owner name', owner.processName || d.ownerProcessName || (d.stalePid ? 'stale or missing' : 'unknown'), { dim: !owner.processName }),
    _mtKV('Owner path', owner.path || 'unknown', { dim: !owner.path }),
    _mtKV('Parent PID', owner.parentPid || 'unknown', { dim: !owner.parentPid }),
    _mtKV('Command', owner.commandLine || 'unknown', { dim: !owner.commandLine }),
  ].join('') : _mtKV('Owner', d.stalePid ? 'stale or missing PID' : 'unknown', { dim: true });
  const childRows = children.length
    ? children.map(child => `<div style="font-size:10.5px;color:${MT.textMuted};font-family:${MT.mono};overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(child.commandLine || child.path || child.processName || '')}">PID ${esc(child.pid || 'unknown')} - ${esc(child.processName || 'Memtrace helper')}</div>`).join('')
    : `<div style="font-size:10.5px;color:${MT.textDim}">No known Memtrace helper processes detected.</div>`;
  return `
    <div style="margin-top:8px;padding-top:9px;border-top:1px solid ${MT.border}">
      <button type="button" onclick="memtraceToggleProcessDetails()" style="display:flex;align-items:center;gap:5px;border:0;background:transparent;color:${MT.amberHi};font-family:inherit;font-size:11px;font-weight:700;cursor:pointer;padding:0">
        ${_mtIcon(_memtraceProcessDetailsOpen ? 'expand_less' : 'expand_more', 14, MT.amberHi)}
        Show process details
      </button>
      ${_memtraceProcessDetailsOpen ? `
        <div style="margin-top:8px;display:flex;flex-direction:column;gap:5px">
          ${ownerRows}
          <div style="margin-top:5px;color:${MT.text};font-size:11px;font-weight:700">Known Memtrace helpers</div>
          ${childRows}
        </div>` : ''}
    </div>`;
}

async function _memtraceFetchJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function _memtraceCurrentProjectSlug() {
  if (typeof getActiveProject === 'function') {
    const active = getActiveProject();
    if (active) return active;
  }
  return state?.activeProject?.slug || state?.statuses?.[0]?.slug || null;
}

function _memtraceCurrentProjectStatus() {
  const slug = _memtraceCurrentProjectSlug();
  return (state?.statuses || []).find(s => s.slug === slug) || state?.statuses?.[0] || null;
}

function _memtraceCurrentBranch(slug) {
  const projectSlug = slug || _memtraceCurrentProjectSlug();
  const git = projectSlug && _gitSidebarCache?.get?.(projectSlug);
  return git?.branch || '—';
}

function _memtraceFormatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '—';
  return (n / (1024 ** 3)).toFixed(1) + ' GB';
}

function _memtraceNormalizeSessionStats(data) {
  const costSavedUsd = Number(data?.cost_saved_usd ?? data?.costSavedUsd ?? 0) || 0;
  return {
    costSavedUsd,
    grossTokensSaved: Number(data?.gross_tokens_saved ?? data?.grossTokensSaved ?? 0) || 0,
    queriesServed: Number(data?.queries_served ?? data?.queriesServed ?? 0) || 0,
  };
}

function _memtraceNormalizeSavingsResponse(data) {
  const hasScopedShape = data && (Object.prototype.hasOwnProperty.call(data, 'allTime') || Object.prototype.hasOwnProperty.call(data, 'all_time') || Object.prototype.hasOwnProperty.call(data, 'session'));
  if (hasScopedShape) {
    const allTimeRaw = data.allTime ?? data.all_time;
    const sessionRaw = data.session ?? data.this_session;
    return {
      allTime: allTimeRaw ? _memtraceNormalizeSessionStats(allTimeRaw) : null,
      session: sessionRaw ? _memtraceNormalizeSessionStats(sessionRaw) : null,
      sessionScopeAvailable: data.sessionScopeAvailable === true || data.session_scope_available === true,
      sessionStart: data.sessionStart ?? data.session_start ?? null,
      daemonPid: data.daemonPid ?? data.daemon_pid ?? null,
    };
  }
  return {
    allTime: data ? _memtraceNormalizeSessionStats(data) : null,
    session: null,
    sessionScopeAvailable: false,
    sessionStart: data?.session_start ?? data?.sessionStart ?? null,
    daemonPid: null,
  };
}

function _memtraceFormatSavingsLine(label, stats) {
  if (!stats) return '';
  const cost = stats.costSavedUsd.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const queries = `${stats.queriesServed.toLocaleString()} ${stats.queriesServed === 1 ? 'query' : 'queries'}`;
  return `${label}: ${cost} (${queries})`;
}

function _memtraceSavingsRows(allTime, session, sessionScopeAvailable) {
  if (!allTime) return '';
  const allTimeLine = _memtraceFormatSavingsLine('Saved all-time', allTime);
  const sessionLine = sessionScopeAvailable && session ? _memtraceFormatSavingsLine('this session', session) : '';
  return `<div style="grid-column:1 / -1;display:flex;flex-direction:column;gap:3px;min-width:0;font-size:11px;color:var(--theme-longtail-ab475f60f1)">
    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(allTimeLine)}</span>
    ${sessionLine ? `<span style="color:var(--theme-longtail-8b24b4b456);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sessionLine)}</span>` : ''}
  </div>`;
}

function _memtraceSessionSavingsRow(stats, allTime = null, sessionScopeAvailable = false) {
  return _memtraceSavingsRows(allTime || stats, allTime ? stats : null, sessionScopeAvailable);
}

function _memtraceFormatUptime(seconds) {
  const n = Number(seconds || 0);
  if (!n) return '—';
  if (n < 60) return Math.floor(n) + 's';
  if (n < 3600) return Math.floor(n / 60) + 'm';
  return Math.floor(n / 3600) + 'h ' + Math.floor((n % 3600) / 60) + 'm';
}

function _memtraceEffectiveState() {
  if (_memtraceStatusData?.quarantine?.active) return 'quarantined';
  if (_memtraceStatusData?.capability === 'degraded') return 'degraded';
  if (_memtraceStatusData?.memtraceDegraded || _memtraceStatusData?.spawnEnv?.degraded) return 'degraded';
  return _memtraceStatusData.state || 'offline';
}

function _memtraceStatusAfterHealthMiss(mainStatus, reason) {
  const next = _memtraceApplySpawnEnvDegradation(mainStatus);
  if (next?.memtraceDegraded) {
    return { ..._memtraceStatusData, ...next, lastPollAt: _memtraceLastPollAt };
  }
  const liveState = next?.state || null;
  if (_memtraceIsRunningState(liveState)) {
    // #4887: the pill and setup banner share this effective state. A single
    // daemon health miss must not force Offline while the live process status
    // still says Memtrace is running, but a non-running process status still
    // flips the whole panel offline.
    return {
      ..._memtraceStatusData,
      ...next,
      state: liveState,
      lastPollAt: _memtraceLastPollAt,
      statusNote: reason ? `Health probe missed (${reason}); using live process status.` : 'Health probe missed; using live process status.',
    };
  }
  return { ..._memtraceStatusData, ...(next || {}), state: 'offline', lastPollAt: _memtraceLastPollAt };
}

function _memtraceSpawnEnvStatusNote(status) {
  const spawnEnv = status?.spawnEnv || null;
  if (!status?.memtraceDegraded && !spawnEnv?.degraded) return status?.statusNote || null;
  const failure = spawnEnv?.lastFailure || {};
  const parts = [];
  if (failure.status) parts.push(`status ${failure.status}`);
  if (failure.code) parts.push(`code ${failure.code}`);
  const detail = parts.length ? ` (${parts.join(', ')})` : '';
  return `Remote spawn environment unavailable${detail}; using local fallback.`;
}

async function _memtraceLoadMainProcessStatus() {
  try {
    if (!window.orbit?.memtrace?.getStatus) return null;
    return await window.orbit.memtrace.getStatus();
  } catch {
    return null;
  }
}

function _memtraceApplySpawnEnvDegradation(status) {
  const next = { ...(status || {}) };
  const spawnEnv = next.spawnEnv || null;
  if (next.memtraceDegraded || spawnEnv?.degraded) {
    next.memtraceDegraded = true;
    next.state = 'degraded';
    next.statusNote = next.capability === 'degraded'
      ? (next.capabilityNeedsAttention ? 'Memtrace search is not answering — impact analysis unavailable; needs attention.' : 'Memtrace is running but search is not answering — impact analysis unavailable')
      : _memtraceSpawnEnvStatusNote(next);
  }
  return next;
}

function _memtraceRecordPoll(ok, message) {
  _memtraceLastPollAt = new Date().toISOString();
  if (ok) {
    _memtraceLastPollOkAt = _memtraceLastPollAt;
    _memtraceLastPollResult = 'ok';
    return;
  }
  _memtraceLastPollResult = message ? `error: ${message}` : 'timeout';
  _memtraceRecentErrors.unshift({ at: _memtraceLastPollAt, message: _memtraceLastPollResult });
  _memtraceRecentErrors = _memtraceRecentErrors.slice(0, 3);
}

function _memtracePollTone() {
  return _memtraceLastPollResult === 'ok' ? (globalThis.orbitThemeColor?.('--theme-longtail-c1419dcb4d') ?? '#22c55e') : (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? '#ef4444');
}

function _memtraceOperationBlocked() {
  if (_memtracePendingTransition) {
    showToast('Memtrace operation in progress — please wait', 'info');
    return true;
  }
  if (_memtraceOperationInProgress) {
    showToast('Memtrace operation in progress — please wait', 'info');
    return true;
  }
  if (_memtracePendingModal) {
    showToast('Another Memtrace operation is pending — confirm or cancel first', 'info');
    return true;
  }
  return false;
}

function _memtraceCompareVersions(a, b, channel = 'stable') {
  const parse = (value) => {
    const raw = String(value || '').trim().replace(/^v/i, '');
    const [versionAndBuild, prerelease = ''] = raw.split('-', 2);
    const core = versionAndBuild.split('+', 1)[0].split('.').slice(0, 3).map(part => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
    while (core.length < 3) core.push(0);
    return { core, prerelease };
  };
  const left = parse(a);
  const right = parse(b);
  // The stable channel never offers a prerelease as an update candidate. A
  // nightly channel may opt into normal prerelease ordering explicitly.
  if (channel !== 'nightly' && left.prerelease) return -1;
  for (let i = 0; i < 3; i++) {
    const l = left.core[i] || 0;
    const r = right.core[i] || 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  if (!left.prerelease && right.prerelease) return 1;
  if (left.prerelease && !right.prerelease) return -1;
  if (channel === 'nightly' && left.prerelease && right.prerelease) {
    return left.prerelease.localeCompare(right.prerelease, undefined, { numeric: true, sensitivity: 'base' });
  }
  return 0;
}

function _memtraceIsPrereleaseVersion(value) {
  return String(value || '').trim().replace(/^v/i, '').includes('-');
}

function _memtraceVersionCacheKey() {
  return 'orbit_memtrace_npm_latest_v1';
}

function _memtraceVersionLockKey() {
  return 'orbit_memtrace_npm_latest_lock_v1';
}

function _memtraceApplyLatestVersion(latest, running) {
  if (!latest || !running) return;
  const stableCandidate = !_memtraceIsPrereleaseVersion(latest);
  _memtraceVersionInfo = {
    running,
    latest,
    // npm can briefly serve the nightly tag through a stable metadata cache.
    // Never surface any prerelease as a stable-channel update candidate.
    updateAvailable: stableCandidate && _memtraceCompareVersions(latest, running, 'stable') > 0,
    checked: true,
    checking: false,
    error: null,
  };
  try {
    localStorage.setItem(_memtraceVersionCacheKey(), JSON.stringify({ latest, checkedAt: Date.now() }));
    _memtraceVersionChannel?.postMessage?.({ type: 'memtrace-version-info', info: _memtraceVersionInfo });
  } catch { /* ignore cache failures */ }
}

async function _memtraceMaybeCheckNpmUpdate(runningVersion, options = {}) {
  if (!runningVersion) return;
  _memtraceVersionInfo.running = runningVersion;
  const force = options.force === true;
  if (!force && (_memtraceVersionInfo.checked || _memtraceVersionInfo.checking)) return;
  const cacheKey = _memtraceVersionCacheKey();
  const lockKey = _memtraceVersionLockKey();
  if (!force) {
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
      if (cached?.latest && Date.now() - Number(cached.checkedAt || 0) < 6 * 60 * 60 * 1000) {
        if (_memtraceCompareVersions(runningVersion, cached.latest) >= 0) {
          localStorage.removeItem(cacheKey);
        } else {
          _memtraceApplyLatestVersion(cached.latest, runningVersion);
          return;
        }
      }
    } catch { /* ignore invalid cache */ }
  }

  try {
    const lock = JSON.parse(localStorage.getItem(lockKey) || 'null');
    if (!force && lock?.until && Number(lock.until) > Date.now()) return;
    localStorage.setItem(lockKey, JSON.stringify({ until: Date.now() + 5000 }));
  } catch { /* ignore lock failures */ }

  _memtraceVersionInfo.checking = true;
  if (force) renderMemtraceView();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch('https://registry.npmjs.org/memtrace/latest', {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    if (typeof data?.version !== 'string' || !data.version.trim()) return;
    _memtraceApplyLatestVersion(data.version.trim(), runningVersion);
    if (options.manual) {
      showToast(_memtraceVersionInfo.updateAvailable ? `Memtrace update available: v${String(data.version).replace(/^v/i, '')}` : 'Memtrace is up to date.', 'info');
    }
  } catch {
    _memtraceVersionInfo.error = 'unavailable';
  } finally {
    clearTimeout(timer);
    _memtraceVersionInfo.checking = false;
    _memtraceVersionInfo.checked = true;
    try { localStorage.removeItem(lockKey); } catch { /* ignore */ }
    renderMemtraceView();
  }
}

function memtraceToggleDiagnosticsMenu() {
  if (_memtraceOperationInProgress) return;
  _memtraceDiagnosticsMenuOpen = !_memtraceDiagnosticsMenuOpen;
  renderMemtraceView();
}

function memtraceManualUpdateCheck() {
  if (_memtraceOperationInProgress) return;
  _memtraceDiagnosticsMenuOpen = false;
  const running = _memtraceStatusData.version || _memtraceVersionInfo.running;
  if (!running) {
    showToast('Memtrace version is not available yet.', 'info');
    return;
  }
  void _memtraceMaybeCheckNpmUpdate(running, { force: true, manual: true });
}

function _memtraceSelectRepoRecord(stateData, repoId, activeSlug) {
  const repos = Array.isArray(stateData?.repos) ? stateData.repos : [];
  if (!repos.length) return null;
  const targets = [repoId, activeSlug].filter(Boolean).map(v => String(v).toLowerCase());
  const match = repos.find((repo) => {
    const fields = [
      repo?.repo_id,
      repo?.repoId,
      repo?.id,
      repo?.name,
      repo?.display_name,
      repo?.displayName,
      repo?.slug,
    ].filter(Boolean).map(v => String(v).toLowerCase());
    return targets.some(target => fields.includes(target));
  });
  return match || repos[0] || null;
}

function _memtraceRepoId(repo) {
  return repo?.repo_id ?? repo?.repoId ?? repo?.id ?? repo?.name ?? repo?.display_name ?? repo?.displayName ?? repo?.slug ?? null;
}

function _memtraceNormalizePathForMatch(value) {
  return String(value || '').trim().replace(/^\\\\\?\\/, '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
}

function _memtraceRepoMatchesProject(repo, proj) {
  const projNorm = _memtraceNormalizePathForMatch(proj?.path);
  if (!projNorm) return false;
  const pathFields = [repo?.path, repo?.workspace_path, repo?.workspacePath, repo?.root_path, repo?.rootPath, repo?.repo_path, repo?.repoPath, repo?.absolutePath]
    .filter(Boolean).map(_memtraceNormalizePathForMatch);
  return pathFields.some(rp => rp === projNorm);
}

function _memtraceRepoStats(repo, stateData) {
  const source = repo || stateData || {};
  const nodeRaw = source?.nodeCount ?? source?.nodes ?? source?.node_count ?? stateData?.nodeCount ?? null;
  const edgeRaw = source?.edgeCount ?? source?.edges ?? source?.edge_count ?? stateData?.edgeCount ?? null;
  // graph_head_at is the structural freshness date. last_indexed_at is only the
  // last full pass and can be much older than watcher-maintained graph evidence.
  const indexedAt = stateData?.graph_head_at
      ?? stateData?.graphHeadAt
      ?? repo?.graph_head_at
      ?? repo?.graphHeadAt
      ?? stateData?.last_indexed_at
      ?? stateData?.lastIndexedAt
      ?? stateData?.indexed_at
      ?? stateData?.indexedAt
      ?? repo?.last_indexed_at
      ?? repo?.lastIndexedAt
      ?? repo?.last_seen
      ?? repo?.lastSeen
      ?? repo?.updated_at
      ?? repo?.updatedAt
      ?? null;
  return {
    nodeCount: Number(nodeRaw || 0) || 0,
    edgeCount: Number(edgeRaw || 0) || 0,
    lastIndexedAt: indexedAt,
    hasStats: nodeRaw !== null && nodeRaw !== undefined || !!indexedAt,
  };
}

function _memtraceFreshnessForRepo(stateData, repo, repoId) {
  const freshness = stateData?.freshness || stateData?.processInfo?.freshness || null;
  const repositories = Array.isArray(freshness?.repositories) ? freshness.repositories : [];
  const wantedId = String(repoId || _memtraceRepoId(repo) || '').toLowerCase();
  const wantedPath = _memtraceNormalizePathForMatch(repo?.path || repo?.repo_path || repo?.root_path || repo?.workspace_path);
  return repositories.find(item => {
    const itemId = String(item?.repoId || item?.repo_id || '').toLowerCase();
    const itemPath = _memtraceNormalizePathForMatch(item?.path);
    return (wantedId && itemId === wantedId) || (wantedPath && itemPath === wantedPath);
  }) || null;
}

function _memtraceIsFreshnessState(value) {
  return ['current', 'catching-up', 'stale', 'blocked-owner-mismatch', 'blocked-indexing', 'secondary-warming', 'excluded-out-of-store'].includes(value);
}

function _memtraceRepoProbeEvidence(repo) {
  return repo?._orbitProbeEvidence || null;
}

function _memtraceRepoHasIndexEvidence(repo, stateData) {
  const stats = _memtraceRepoStats(repo, stateData);
  const probe = _memtraceRepoProbeEvidence(repo);
  return stats.nodeCount > 0 || !!stats.lastIndexedAt || !!probe?.searchable;
}

function _memtraceRepoProbeKey(repo) {
  const id = _memtraceRepoId(repo);
  if (id) return `id:${String(id).toLowerCase()}`;
  const pathKey = _memtraceNormalizePathForMatch(repo?.path || repo?.workspace_path || repo?.root_path || repo?.repo_path || repo?.absolutePath);
  return pathKey ? `path:${pathKey}` : null;
}

async function _memtraceProbeRepoIndexEvidence(baseUrl, repo) {
  const repoId = _memtraceRepoId(repo);
  if (!repoId) return null;
  const key = _memtraceRepoProbeKey(repo);
  const now = Date.now();
  const cached = key ? _memtraceRepoProbeCache.get(key) : null;
  if (cached && now - cached.at < _memtraceRepoProbeCacheTtlMs) {
    if (cached.promise) return cached.promise;
    return cached.result;
  }

  const probePromise = (async () => {
    // Route index-evidence detection through the Orbit backend
    // (/api/memtrace/index-evidence → MemtraceProxy) instead of hitting the
    // Memtrace daemon's /api/search + /api/graph/nodes directly from the
    // renderer. The backend owns the graph-nodes-first-then-search fallback so
    // this probe converges on the same backend path as orbit_code_search and the
    // Code Impact Check. Response shape { searchable, source } is unchanged.
    try {
      const data = await _memtraceFetchJson(
        `/api/memtrace/index-evidence?repo_id=${encodeURIComponent(repoId)}`,
        1500,
      );
      if (data && typeof data.searchable === 'boolean') {
        return { searchable: data.searchable, source: data.source || (data.searchable ? 'search' : 'none') };
      }
    } catch { /* probe failed */ }

    return { searchable: false, source: 'none' };
  })();

  if (key) _memtraceRepoProbeCache.set(key, { at: now, promise: probePromise, result: null });
  const result = await probePromise;
  if (key) _memtraceRepoProbeCache.set(key, { at: Date.now(), promise: null, result });
  return result;
}

async function _memtraceAttachRepoProbeEvidence(baseUrl, repo) {
  if (!repo) return repo;
  const stats = _memtraceRepoStats(repo);
  if (stats.hasStats) return repo;
  const evidence = await _memtraceProbeRepoIndexEvidence(baseUrl, repo);
  return { ...repo, _orbitProbeEvidence: evidence };
}

function _memtraceSortProjectsIndexList(list) {
  const order = { 'current': 0, 'indexed': 0, 'secondary-warming': 1, 'catching-up': 2, 'stale': 3, 'blocked-indexing': 3, 'blocked-owner-mismatch': 3, 'registering': 4, 'registration-pending': 5, 'registered-waiting': 6, 'not-indexed': 7, 'excluded-out-of-store': 8 };
  return list.sort((a, b) => {
    const od = (order[a.indexState] ?? 3) - (order[b.indexState] ?? 3);
    if (od !== 0) return od;
    return a.name.localeCompare(b.name);
  });
}

function _memtraceDeriveProjectIndexStatus({ stateData = {}, repo = null, proj = null, activeSlug = null, repoId = null, currentProjectRepo = null } = {}) {
  const status = _memtraceExtractStatusFields(stateData, repo, activeSlug || proj?.slug || null, repoId || _memtraceRepoId(repo), currentProjectRepo || repo);
  const activeJob = _memtraceStatusData.registration?.activeJob || stateData?.registration?.activeJob || null;
  const isRegistering = activeJob && proj && (activeJob.slug === proj.slug || _memtraceNormalizePathForMatch(activeJob.path) === _memtraceNormalizePathForMatch(proj.path));
  const registrationPending = !repo && Number((_memtraceStatusData.registration || stateData?.registration)?.queueLength || 0) > 0;

  if (isRegistering) return { ...status, state: 'registering' };
  if (registrationPending) return { ...status, state: 'registration-pending' };
  if (!repo) return { ...status, state: 'not-indexed', statusNote: 'This project is not indexed. Use Register or restart Memtrace to re-run registration.' };
  if (_memtraceIsFreshnessState(status.state)) return status;
  if (_memtraceRepoHasIndexEvidence(repo, stateData)) return { ...status, state: 'indexed', statusNote: status.statusNote };
  return { ...status, state: 'registered-waiting', statusNote: 'Registered, waiting for index data.' };
}

function _memtraceExtractStatusFields(stateData, repoRecord, activeSlug, repoId, currentProjectRepo) {
  const source = repoRecord || stateData || {};
  const mismatch = stateData?.workspaceMismatch || null;
  const quarantine = stateData?.quarantine || null;
  const registration = stateData?.registration || null;
  const activeJob = registration?.activeJob || null;
  const queueLength = Number(registration?.queueLength || 0) || 0;
  const stats = _memtraceRepoStats(repoRecord || currentProjectRepo || source, stateData);
  const freshnessSnapshot = stateData?.freshness || stateData?.processInfo?.freshness || null;
  const freshness = _memtraceFreshnessForRepo(stateData, repoRecord || currentProjectRepo, repoId);
  const nodeCount = stats.nodeCount;
  const indexedAt = stats.lastIndexedAt;
  let state = 'indexed';
  let statusNote = null;
  if (stateData?.ready === false && !stateData?.running && !stateData?.initializing) {
    state = 'offline';
  } else if (stateData?.initializing || source?.state === 'starting' || source?.state === 'connecting') {
    state = 'starting';
  } else if (quarantine?.active) {
    state = 'quarantined';
    statusNote = `Store looks corrupt — rebuild required${quarantine.reason ? `: ${quarantine.reason}` : ''}`;
  } else if (mismatch?.kind === 'workspace-mismatch') {
    state = 'blocked-owner-mismatch';
    statusNote = 'Orbit is connected to a different workspace owner.';
  } else if (mismatch?.kind === 'suspected-workspace-mismatch') {
    state = 'suspected-workspace-mismatch';
    statusNote = mismatch.message || `Expected ${stateData?.expectedMemdbPath || 'the parent workspace .memdb'}, but Memtrace appears to be using the Orbit repo workspace.`;
  } else if (freshness && _memtraceIsFreshnessState(freshness.state)) {
    state = freshness.state;
    statusNote = freshness.explanation || null;
  } else if (activeJob) {
    state = 'registering';
    statusNote = `Registering ${activeJob.slug || activeJob.path || 'project'} with Memtrace.`;
  } else if (queueLength > 0) {
    state = 'registration-pending';
    statusNote = 'Orbit will register projects in the background; startup is not blocked.';
  } else if (stateData?.degraded || source?.state === 'degraded') {
    state = 'degraded';
  } else if (!currentProjectRepo && !repoRecord) {
    state = 'not-indexed';
    statusNote = 'This project is not indexed. Use Register or restart Memtrace to re-run registration.';
  } else if (nodeCount <= 0 && !indexedAt && !_memtraceRepoProbeEvidence(source)?.searchable) {
    state = 'registered-waiting';
    statusNote = 'Registered, waiting for index data.';
  }

  return {
    state,
    statusNote,
    registration,
    workspaceMismatch: mismatch,
    projectsRootNotice: stateData?.projectsRootNotice || null,
    quarantine,
    freshness: freshnessSnapshot,
    repositoryFreshness: freshness,
    idleDetectionReliable: stateData?.idleDetectionReliable === true,
    idle: stateData?.idle === true,
    activeSearches: Math.max(0, Number(stateData?.activeSearches || 0) || 0),
    activeImpactChecks: Math.max(0, Number(stateData?.activeImpactChecks || 0) || 0),
    nodeCount,
    edgeCount: stats.edgeCount,
    lastIndexedAt: freshness?.graphHeadAt || indexedAt,
    activeProject: source?.activeProject ?? source?.project ?? source?.display_name ?? source?.displayName ?? activeSlug ?? stateData?.activeProject ?? repoId ?? null,
  };
}

function _memtraceStartWatchdog() {
  if (_memtraceWatchdogTimer) clearTimeout(_memtraceWatchdogTimer);
  _memtraceWatchdogTimer = setTimeout(() => {
    if (!_memtracePendingTransition) return;
    _memtracePendingTransition = null;
    _memtraceOperationInProgress = false;
    _memtraceWatchdogTimer = null;
    if (typeof showToast === 'function') {
      showToast('Memtrace start timed out after 3 minutes.', 'error');
    }
    renderMemtraceView();
    if (_memtraceModeActive) renderMemtraceMode();
  }, 180_000);
}

async function memtraceToggleEnabled() {
  if (!window.orbit?.memtrace?.setEnabled) {
    showToast('Memtrace controls are unavailable. Try reloading Orbit.', 'error');
    return;
  }
  if (_memtraceOperationBlocked()) return;
  const running = _memtraceIsRunningState(_memtraceStatusData.state);
  if (_memtracePendingTransition === 'stopping' || _memtracePendingTransition === 'starting') return;
  if (running && !confirm('Stop the Memtrace daemon? Code intelligence views will go offline until it starts again.')) return;
  _memtraceOperationInProgress = true;
  _memtracePendingTransition = running ? 'stopping' : 'starting';
  _memtraceStartWatchdog();
  renderMemtraceView();
  if (_memtraceModeActive) renderMemtraceMode();
  try {
    await window.orbit.memtrace.setEnabled(!running);
    if (!running) {
      const healthy = await _memtraceWaitForHealth(120000);
      if (!healthy) throw new Error('Memtrace start timed out after 3 minutes.');
    }
  } catch (err) {
    _memtracePendingTransition = null;
    if (_memtraceWatchdogTimer) {
      clearTimeout(_memtraceWatchdogTimer);
      _memtraceWatchdogTimer = null;
    }
    showToast(err?.message || 'Failed to update Memtrace.', 'error');
  } finally {
    _memtraceOperationInProgress = false;
    await _fetchMemtraceStatus();
    renderMemtraceView();
    if (_memtraceModeActive) renderMemtraceMode();
  }
}

function memtraceIframeLoaded() {
  console.log('[memtrace] iframe loaded');
}

function memtraceRefreshFrame() {
  const wrap = document.getElementById('memtrace-frame-wrap');
  if (!wrap) return;
  _memtraceFrameMounted = false;
  _memtraceMountFrame(wrap, true);
}

function _memtraceDisplayStats() {
  const d = _memtraceStatusData;
  const st = _memtraceEffectiveState();
  const project = _memtraceCurrentProjectStatus();
  const activeProject = d.activeProject || project?.project || project?.slug || 'No repository';
  const _globalNodes = Number(d.globalNodeCount || 0);
  const _globalEdges = Number(d.globalEdgeCount || 0);
  const _projNodes = Number(d.currentProjectNodeCount || 0);
  const _projName = d.currentProjectName;
  const _projLine = _projName
    ? `${esc(_projName)}${_projNodes > 0 ? ` (${_projNodes.toLocaleString()} nodes)` : ''}`
    : 'not indexed';
  return {
    dot: _memtraceStateDotColor(st),
    label: _memtraceStateLabel(st),
    nodesHtml: _memtraceCountDisplay(d.nodeCount, st),
    edgesHtml: _memtraceCountDisplay(d.edgeCount, st),
    globalNodesHtml: _memtraceCountDisplay(_globalNodes || d.nodeCount, st),
    globalEdgesHtml: _memtraceCountDisplay(_globalEdges || d.edgeCount, st),
    currentProjectLine: _projLine,
    project: esc(activeProject),
    rawProject: activeProject,
    branch: _memtraceCurrentBranch(project?.slug),
    memory: _memtraceFormatBytes(_memtraceProcessInfo?.rss),
    version: _memtraceVisibleRunningVersion(),
    savingsRow: _memtraceSessionSavingsRow(d.sessionSavings, d.allTimeSavings, d.savingsScopeAvailable),
    running: _memtraceIsRunningState(d.state),
    indexed: st === 'indexed' || st === 'current',
    indexing: st === 'indexing' || st === 'catching-up' || st === 'secondary-warming',
    starting: st === 'starting' || _memtracePendingTransition === 'starting',
    offline: st === 'offline' && _memtracePendingTransition !== 'starting',
    stale: st === 'stale',
    buttonLabel: _memtraceButtonLabel(d.state),
    buttonIcon: (st === 'starting' || _memtracePendingTransition === 'starting') ? '' : ( _memtraceIsRunningState(d.state) ? 'stop' : 'play_arrow'),
    disabled: (_memtraceButtonDisabled(d.state) || _memtraceOperationInProgress) ? 'disabled' : '',
    restartText: _memtraceUpdateConnecting
      ? '<span style="display:inline-flex;align-items:center;gap:3px;font-size:10px;color:var(--theme-longtail-918b374e2c);font-weight:800"><span class="material-symbols-outlined spin" style="font-size:0.85rem">progress_activity</span>Memtrace is restarting and still connecting to this workspace.</span>'
      : (_memtraceUpdateInProgress
      ? '<span style="display:inline-flex;align-items:center;gap:3px;font-size:10px;color:var(--theme-longtail-918b374e2c);font-weight:800"><span class="material-symbols-outlined spin" style="font-size:0.85rem">progress_activity</span>Updating...</span>'
      : (_memtraceOperationInProgress && _memtracePendingTransition !== 'starting' ? '<span style="font-size:10px;color:var(--theme-longtail-535af5ab92);font-weight:700">Restarting...</span>' : '')),
  };
}

function _memtraceVersionRowHtml() {
  const running = _memtraceVisibleRunningVersion();
  if (!running) return '';
  const label = `v${String(running).replace(/^v/i, '')}`;
  const updateDisabled = _memtraceOperationInProgress || _memtraceUpdateDisabled;
  const updateTitle = _memtraceUpdateDisabled ? 'Update disabled until Memtrace is manually repaired.' : '';
  const update = _memtraceVersionInfo.updateAvailable && _memtraceVersionInfo.latest
    ? `<button type="button" class="memtrace-update-link" onclick="memtraceConfirmUpdate()" ${updateDisabled ? 'disabled' : ''} title="${esc(updateTitle)}">Update available → v${esc(String(_memtraceVersionInfo.latest).replace(/^v/i, ''))}</button>`
    : '';
  return `<div style="display:flex;justify-content:space-between;gap:8px;align-items:center"><span>Version</span><strong style="display:flex;align-items:center;gap:8px;min-width:0;text-align:right">${esc(label)}${update}</strong></div>`;
}

async function _memtracePersistWorkspaceMode(mode, members = _memtraceWorkspaceMembers) {
  const project = _memtraceCurrentProjectStatus();
  const workspaceMode = ['single', 'named'].includes(mode) ? mode : 'parent';
  const workspacePath = workspaceMode === 'single' ? (project?.path || null) : null;
  const res = await fetch('/api/memtrace/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceMode, workspacePath, workspaceName: _memtraceWorkspaceName || 'orbit-projects', ...(workspaceMode === 'named' ? { members } : {}) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || 'Failed to save Memtrace workspace mode');
  _memtraceWorkspaceMode = ['single', 'named'].includes(data.workspaceMode) ? data.workspaceMode : 'parent';
  _memtraceWorkspaceName = data.workspaceName || null;
  _memtraceWorkspaceMembers = data.members || [];
  _memtraceWorkspaceAliases = data.memberAliases || {};
  _memtraceWorkspacePath = data.workspacePath || workspacePath;
  _memtraceWorkspaceMigration = data.migration || null;
}

async function _memtraceLoadConfig() {
  const cfg = await _memtraceFetchJson('/api/memtrace/config', 2500);
  _memtraceWorkspaceMode = ['single', 'named'].includes(cfg?.workspaceMode) ? cfg.workspaceMode : 'parent';
  _memtraceWorkspaceName = cfg?.workspaceName || null;
  _memtraceWorkspaceMembers = cfg?.members || [];
  _memtraceWorkspaceAliases = cfg?.memberAliases || {};
  _memtraceWorkspacePath = cfg?.workspacePath || null;
  _memtraceWorkspaceMigration = cfg?.migration || null;
}

async function _memtraceLoadLimits({ force = false } = {}) {
  if (_memtraceLimits.loading || (_memtraceLimits.loaded && !force)) return;
  _memtraceLimits = { ..._memtraceLimits, loading: true, error: null };
  renderMemtraceView();
  try {
    const data = await _memtraceFetchJson('/api/memtrace/limits', 10000);
    _memtraceLimits = {
      ..._memtraceLimits,
      loaded: true,
      loading: false,
      settings: Array.isArray(data?.settings) ? data.settings : [],
      pendingRestart: data?.pendingRestart ?? false,
      error: null,
    };
  } catch (err) {
    _memtraceLimits = { ..._memtraceLimits, loaded: true, loading: false, settings: [], pendingRestart: false, error: err?.message || 'unavailable' };
  }
  renderMemtraceView();
}

async function _memtraceLoadProcessInfo() {
  const info = await _memtraceFetchJson('/api/memtrace/process-info', 2500);
  if (info) _memtraceProcessInfo = { ..._memtraceProcessInfo, ...info };
}

async function _memtraceLoadRecoveryDiagnostics() {
  const info = await _memtraceFetchJson('/api/memtrace/recovery-diagnostics', 3000);
  if (info) _memtraceRecoveryDiagnostics = { ..._memtraceRecoveryDiagnostics, ...info };
}

async function _memtraceLoadDiagnosticsStatus() {
  const status = await _memtraceFetchJson('/api/memtrace/status', 3500);
  if (status) _memtraceDiagnosticsStatus = status;
  return status;
}

function _memtraceSyncSettingsCheckbox() {
  const snap = window.orbitMemtraceStore?.getSnapshot?.();
  if (snap?.loaded) state._memtraceEnabled = snap.enabled;
  const sidebarCb = document.getElementById('memtrace-sidebar-master-toggle');
  if (sidebarCb) sidebarCb.checked = state._memtraceEnabled !== false;
  const codeImpactCb = document.getElementById('memtrace-sidebar-code-impact-toggle');
  if (codeImpactCb) codeImpactCb.checked = _orbitCodeImpactCheckEnabled;
  const autoUpdateCb = document.getElementById('memtrace-sidebar-auto-update-toggle');
  if (autoUpdateCb) {
    const enabled = typeof _orbitMemtraceAutoUpdateEnabled !== 'undefined' && _orbitMemtraceAutoUpdateEnabled === true;
    autoUpdateCb.checked = enabled;
    autoUpdateCb.disabled = !enabled && !_memtraceAutoUpdateSignalsAvailable();
  }
  const cpuGovernorCb = document.getElementById('memtrace-sidebar-cpu-governor-toggle');
  if (cpuGovernorCb) cpuGovernorCb.checked = _orbitMemtraceCpuGovernorEnabled !== false;
  const desktopReceiptsCb = document.getElementById('memtrace-sidebar-desktop-receipts-toggle');
  if (desktopReceiptsCb) desktopReceiptsCb.checked = _orbitMemtraceDesktopReceiptsEnabled === true;
  const railSelect = document.getElementById('memtrace-sidebar-rail-mode-select');
  if (railSelect) {
    railSelect.value = _orbitMemtraceRailMode || 'nudge';
    const descSpan = document.getElementById('memtrace-sidebar-rail-mode-desc');
    if (descSpan) {
      const mode = railSelect.value;
      descSpan.textContent = mode === 'off' ? 'Agent searches run normally' :
                             mode === 'nudge' ? 'Graph answer injected alongside search results' :
                             mode === 'rail' ? 'Search replaced with graph answer when confident' :
                             mode === 'strict' ? 'Rail + flags repeated raw source searches' : '';
    }
  }
}

function _memtraceAutoUpdateSignalsAvailable() {
  return _memtraceStatusData.idleDetectionReliable === true && _memtraceStatusData.idle === true;
}

function _memtraceAutoUpdateDisabledReason() {
  const searches = Math.max(0, Number(_memtraceStatusData.activeSearches || 0) || 0);
  const impactChecks = Math.max(0, Number(_memtraceStatusData.activeImpactChecks || 0) || 0);
  if (_memtraceStatusData.idleDetectionReliable !== true) {
    return 'Activity tracking is not ready yet. Auto-update cannot be enabled safely.';
  }
  const searchText = `${searches} search${searches === 1 ? '' : 'es'}`;
  const impactText = `${impactChecks} Code Impact Check${impactChecks === 1 ? '' : 's'}`;
  if (searches > 0 && impactChecks > 0) return `Available when Memtrace finishes ${searchText} and ${impactText}.`;
  if (searches > 0) return `Available when Memtrace finishes ${searchText}.`;
  if (impactChecks === 1) return 'Available when Code Impact Check finishes.';
  if (impactChecks > 1) return `Available when ${impactChecks} Code Impact Checks finish.`;
  return 'Memtrace is ready. Auto-update is off.';
}

async function memtraceSidebarSetAutoUpdate(val) {
  const cb = document.getElementById('memtrace-sidebar-auto-update-toggle');
  const previous = typeof _orbitMemtraceAutoUpdateEnabled !== 'undefined' && _orbitMemtraceAutoUpdateEnabled === true;
  if (val && !_memtraceAutoUpdateSignalsAvailable()) {
    if (cb) cb.checked = previous;
    if (typeof showToast === 'function') showToast(_memtraceAutoUpdateDisabledReason(), 'info');
    return;
  }
  try {
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoUpdateMemtrace: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (typeof data.idleDetectionReliable === 'boolean') {
        _memtraceStatusData = { ..._memtraceStatusData, ...data };
      }
      throw new Error(data.error || 'Failed to save the auto-update setting.');
    }
    _orbitMemtraceAutoUpdateEnabled = !!val;
    if (cb) cb.checked = !!val;
    renderMemtraceView();
  } catch (err) {
    if (cb) cb.checked = previous;
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save the auto-update setting.', 'error');
  }
}

async function memtraceSidebarSetAutoRestart(val) {
  try {
    const res = await fetch('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memtraceAutoRestart: !!val }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to save the auto-restart setting.');
    _memtraceStatusData.memtraceAutoRestart = !!val;
    renderMemtraceView();
  } catch (err) {
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save the auto-restart setting.', 'error');
  }
}

async function memtraceSidebarSetGovernanceIntake(val) {
  try {
    const res = await fetch('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memtraceGovernanceIntakeEnabled: !!val }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to save the governance intake setting.');
    _memtraceStatusData.memtraceGovernanceIntakeEnabled = !!val;
    renderMemtraceView();
  } catch (err) {
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save the governance intake setting.', 'error');
  }
}

function _memtraceRailModeDescription(mode) {
  return mode === 'off' ? 'Agent searches run normally' :
         mode === 'nudge' ? 'Graph answer injected alongside search results' :
         mode === 'rail' ? 'Search replaced with graph answer when confident' :
         mode === 'strict' ? 'Rail + flags repeated raw source searches' : '';
}

async function _memtraceSetEnabled(val) {
  state._memtraceEnabled = !!val;
  if (typeof _orbitMemtraceEnabled !== 'undefined') _orbitMemtraceEnabled = !!val;
  if (typeof _orbitMemtraceReady !== 'undefined' && !val) _orbitMemtraceReady = false;
  window.orbitMemtraceStore?.setLocal?.(!!val, { pending: true });
  _memtraceSyncSettingsCheckbox();
  if (val) _startMemtraceStatusPollerIfEnabled();
  else _stopMemtraceStatusPoller();
  if (window.orbitMemtraceStore?.setEnabled) {
    await window.orbitMemtraceStore.setEnabled(!!val);
  } else {
    if (!window.orbit?.memtrace?.setEnabled) throw new Error('Memtrace controls are unavailable. Try reloading Orbit.');
    const result = await window.orbit.memtrace.setEnabled(!!val);
    if (result?.ok === false) {
      const error = new Error(result.error || 'Failed to update Memtrace');
      error.reason = result.reason || null;
      throw error;
    }
  }
  state._memtraceEnabled = !!val;
  if (typeof _rpInvalidatePipelineQueueFeedCache === 'function') _rpInvalidatePipelineQueueFeedCache();
  _memtraceSyncSettingsCheckbox();
}

function _memtraceIsWorkspaceIdentityUnavailable(error) {
  return error?.reason === 'workspace-identity-unavailable'
    || /workspace-identity-unavailable/i.test(String(error?.message || ''));
}

async function _memtraceEnableAfterUpdate({ maxAttempts = 8, sleepFn = null } = {}) {
  const wait = typeof sleepFn === 'function'
    ? sleepFn
    : (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let delayMs = 1_000;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await _memtraceSetEnabled(true);
      _memtraceUpdateConnecting = false;
      return;
    } catch (error) {
      if (!_memtraceIsWorkspaceIdentityUnavailable(error) || attempt === maxAttempts) throw error;
      _memtraceUpdateConnecting = true;
      renderMemtraceView();
      await wait(delayMs);
      delayMs = Math.min(delayMs * 2, 15_000);
    }
  }
}

async function memtraceSidebarSetMaster(val) {
  if (_memtraceOperationBlocked()) {
    _memtraceSyncSettingsCheckbox();
    return;
  }
  try {
    _memtraceOperationInProgress = true;
    _memtracePendingTransition = val ? 'starting' : 'stopping';
    _memtraceStartWatchdog();
    renderMemtraceView();
    await _memtraceSetEnabled(val);
  } catch (err) {
    state._memtraceEnabled = !val;
    _memtracePendingTransition = null;
    _memtraceSyncSettingsCheckbox();
    showToast(err?.message || 'Failed to update Memtrace.', 'error');
    renderMemtraceView();
  } finally {
    _memtraceOperationInProgress = false;
    if (_memtraceWatchdogTimer) {
      clearTimeout(_memtraceWatchdogTimer);
      _memtraceWatchdogTimer = null;
    }
    await _fetchMemtraceStatus();
    renderMemtraceView();
  }
}

async function memtraceSidebarSetCodeImpactCheck(val) {
  const cb = document.getElementById('memtrace-sidebar-code-impact-toggle');
  const previous = _orbitCodeImpactCheckEnabled !== false;
  try {
    _orbitCodeImpactCheckEnabled = !!val;
    _orbitMemtracePreflightDisabled = _orbitMemtracePreflightEnvOverride || !_orbitCodeImpactCheckEnabled;
    if (cb) cb.checked = _orbitCodeImpactCheckEnabled;
    if (typeof _rpInvalidatePipelineQueueFeedCache === 'function') _rpInvalidatePipelineQueueFeedCache();
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codeImpactCheckEnabled: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save Code Impact Check setting.');
  } catch (err) {
    _orbitCodeImpactCheckEnabled = previous;
    _orbitMemtracePreflightDisabled = _orbitMemtracePreflightEnvOverride || !_orbitCodeImpactCheckEnabled;
    if (cb) cb.checked = _orbitCodeImpactCheckEnabled;
    if (typeof _rpInvalidatePipelineQueueFeedCache === 'function') _rpInvalidatePipelineQueueFeedCache();
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save Code Impact Check setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

async function memtraceSidebarSetBlastRadiusGuard(val) {
  const cb = document.getElementById('memtrace-sidebar-parallel-guard-toggle');
  const previous = _orbitBlastRadiusGuardEnabled !== false;
  try {
    _orbitBlastRadiusGuardEnabled = !!val;
    if (cb) cb.checked = _orbitBlastRadiusGuardEnabled;
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blastRadiusGuardEnabled: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save Parallel Guard setting.');
  } catch (err) {
    _orbitBlastRadiusGuardEnabled = previous;
    if (cb) cb.checked = _orbitBlastRadiusGuardEnabled;
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save Parallel Guard setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

async function memtraceSidebarSetFleetObserver(val) {
  const cb = document.getElementById('memtrace-sidebar-fleet-observer-toggle');
  const previous = _orbitMemtraceFleetObserverEnabled === true;
  try {
    _orbitMemtraceFleetObserverEnabled = !!val;
    if (cb) cb.checked = _orbitMemtraceFleetObserverEnabled;
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memtraceFleetObserverEnabled: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save Fleet log setting.');
  } catch (err) {
    _orbitMemtraceFleetObserverEnabled = previous;
    if (cb) cb.checked = _orbitMemtraceFleetObserverEnabled;
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save Fleet log setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

async function memtraceSidebarSetRailMode(val) {
  const select = document.getElementById('memtrace-sidebar-rail-mode-select');
  const previous = _orbitMemtraceRailMode || 'nudge';
  const descSpan = document.getElementById('memtrace-sidebar-rail-mode-desc');
  try {
    _orbitMemtraceRailMode = val;
    if (select) select.value = _orbitMemtraceRailMode;
    if (descSpan) descSpan.textContent = _memtraceRailModeDescription(val);
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memtraceRailMode: val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save Rail mode setting.');
    if (window.orbit?.memtrace?.restartDaemon) {
      await window.orbit.memtrace.restartDaemon();
    }
  } catch (err) {
    _orbitMemtraceRailMode = previous;
    if (select) select.value = previous;
    if (descSpan) descSpan.textContent = _memtraceRailModeDescription(previous);
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save Rail mode setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

// #7223 — CPU governor. Env-var only, applied at daemon start; changing it
// here never restarts the daemon (the row's own copy says so).
async function memtraceSidebarSetCpuGovernor(val) {
  const cb = document.getElementById('memtrace-sidebar-cpu-governor-toggle');
  const previous = _orbitMemtraceCpuGovernorEnabled !== false;
  try {
    _orbitMemtraceCpuGovernorEnabled = !!val;
    if (cb) cb.checked = _orbitMemtraceCpuGovernorEnabled;
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memtraceCpuGovernorEnabled: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save the CPU governor setting.');
  } catch (err) {
    _orbitMemtraceCpuGovernorEnabled = previous;
    if (cb) cb.checked = _orbitMemtraceCpuGovernorEnabled;
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save the CPU governor setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

async function memtraceSaveLimit(key, value) {
  if (_memtraceLimits.savingKey) return;
  _memtraceLimits = { ..._memtraceLimits, savingKey: key, error: null };
  renderMemtraceView();
  try {
    const res = await fetch('/api/memtrace/limits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false || !data.setting) throw new Error(data.error || 'Failed to save the Memtrace CPU limit.');
    const settings = _memtraceLimits.settings.map(setting => setting.key === key ? data.setting : setting);
    _memtraceLimits = {
      ..._memtraceLimits,
      settings,
      pendingRestart: data.pendingRestart ?? _memtraceLimits.pendingRestart,
      lastSavedApply: data.setting.apply || null,
      savingKey: null,
      error: null,
    };
    showToast(`${data.setting.title || 'Memtrace setting'} saved. Restart Memtrace to apply it.`, 'success');
  } catch (err) {
    _memtraceLimits = { ..._memtraceLimits, savingKey: null, error: err?.message || 'Failed to save the Memtrace CPU limit.' };
    showToast(_memtraceLimits.error, 'error');
  }
  renderMemtraceView();
}

async function memtraceShowSettingsPath() {
  try {
    const data = await _memtraceFetchJson('/api/memtrace/limits/path', 10000);
    if (!data?.path) throw new Error('Memtrace settings path is unavailable.');
    _memtraceLimits = { ..._memtraceLimits, path: data.path };
    renderMemtraceView();
  } catch (err) {
    showToast(err?.message || 'Memtrace settings path is unavailable.', 'error');
  }
}

// #7223 — Desktop receipts. Persists through the normal settings endpoint (so
// it works even without the Electron bridge) and, when the bridge is
// available, best-effort shells the supported `memtrace notifications` CLI so
// a running daemon does not have to wait out its own ~30s poll.
async function memtraceSidebarSetDesktopReceipts(val) {
  const cb = document.getElementById('memtrace-sidebar-desktop-receipts-toggle');
  const previous = _orbitMemtraceDesktopReceiptsEnabled === true;
  try {
    _orbitMemtraceDesktopReceiptsEnabled = !!val;
    if (cb) cb.checked = _orbitMemtraceDesktopReceiptsEnabled;
    renderMemtraceView();
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memtraceDesktopReceiptsEnabled: !!val }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to save the Desktop receipts setting.');
    void window.orbit?.memtrace?.setNotifications?.(!!val);
  } catch (err) {
    _orbitMemtraceDesktopReceiptsEnabled = previous;
    if (cb) cb.checked = _orbitMemtraceDesktopReceiptsEnabled;
    renderMemtraceView();
    if (typeof showToast === 'function') showToast(err?.message || 'Failed to save the Desktop receipts setting.', 'error');
  } finally {
    if (typeof _checkGeminiDisabledFlag === 'function') await _checkGeminiDisabledFlag();
  }
}

// On panel open, prefer the REAL state read from the CLI over Orbit's stored
// setting. A failed/unavailable read (no Electron bridge, CLI error, timeout)
// leaves the last-known Orbit setting in place with no error noise.
async function _memtraceLoadDesktopReceiptsRealState() {
  try {
    if (!window.orbit?.memtrace?.getNotifications) return;
    const result = await window.orbit.memtrace.getNotifications();
    if (typeof result?.enabled === 'boolean') {
      _orbitMemtraceDesktopReceiptsEnabled = result.enabled;
      _memtraceSyncSettingsCheckbox();
      renderMemtraceView();
    }
  } catch { /* keep Orbit's last-known setting */ }
}

function memtraceToggleDiagnostics() {
  _memtraceDiagnosticsOpen = !_memtraceDiagnosticsOpen;
  renderMemtraceView();
}

function memtraceToggleDaemonOutput() {
  _memtraceOutputOpen = !_memtraceOutputOpen;
  renderMemtraceView();
  if (_memtraceOutputOpen) {
    void _memtraceFetchDaemonOutput();
    _memtraceStartOutputPoller();
  } else {
    _memtraceStopOutputPoller();
  }
}

async function memtraceCopyDaemonOutput() {
  if (!_memtraceOutputLines.length) return;
  const text = _memtraceOutputLines.join('\n');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else {
      return;
    }
  } catch {
    return;
  }
  _memtraceOutputCopyFlash = true;
  clearTimeout(_memtraceOutputCopyTimer);
  renderMemtraceView();
  _memtraceOutputCopyTimer = setTimeout(() => {
    _memtraceOutputCopyFlash = false;
    renderMemtraceView();
  }, 1500);
}

function _memtraceStartOutputPoller() {
  if (_memtraceOutputPollTimer || !_memtraceOutputOpen) return;
  _memtraceOutputPollTimer = setInterval(() => { void _memtraceFetchDaemonOutput(); }, 5000);
}

function _memtraceStopOutputPoller() {
  if (_memtraceOutputPollTimer) {
    clearInterval(_memtraceOutputPollTimer);
    _memtraceOutputPollTimer = null;
  }
}

function _memtraceBindOutputScroll() {
  const el = document.getElementById('memtrace-daemon-output-log');
  if (!el) return;
  el.onscroll = () => {
    _memtraceOutputUserScrolled = el.scrollTop + el.clientHeight < el.scrollHeight - 10;
  };
  if (!_memtraceOutputUserScrolled) el.scrollTop = el.scrollHeight;
}

const MEMTRACE_DAEMON_ANSI_RE = /\x1B\[[0-9;]*[mGKHF]/g;
function _stripMemtraceAnsi(value) {
  return String(value || '').replace(MEMTRACE_DAEMON_ANSI_RE, '');
}

function _memtraceSimpleHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(36);
}

function _memtraceRenderHash() {
  const status = _memtraceStatusData || {};
  const allTimeSavings = status.allTimeSavings || {};
  const sessionSavings = status.sessionSavings || {};
  return JSON.stringify({
    state: status.state || null,
    version: status.version || null,
    nodeCount: Number(status.nodeCount || 0),
    edgeCount: Number(status.edgeCount || 0),
    memtraceRepoCount: Number(status.memtraceRepoCount ?? status.repoCount ?? 0) || 0,
    memtraceReposLoaded: !!(status.memtraceReposLoaded ?? status.reposLoaded),
    allTimeSavingsCostSavedUsd: Number(allTimeSavings.costSavedUsd ?? 0) || 0,
    allTimeSavingsTotalQueries: Number(allTimeSavings.totalQueries ?? allTimeSavings.queriesServed ?? 0) || 0,
    sessionSavingsCostSavedUsd: Number(sessionSavings.costSavedUsd ?? 0) || 0,
    sessionSavingsTotalQueries: Number(sessionSavings.totalQueries ?? sessionSavings.queriesServed ?? 0) || 0,
    savingsScopeAvailable: status.savingsScopeAvailable === true,
    lastIndexed: status.lastIndexedAt || null,
    memory: status.memory || null,
    pendingTransition: _memtracePendingTransition || null,
    outputOpen: _memtraceOutputOpen,
    outputHasLines: _memtraceOutputLines.length > 0,
    outputCopyFlash: _memtraceOutputCopyFlash,
    versionInfo: {
      running: _memtraceVersionInfo?.running || null,
      latest: _memtraceVersionInfo?.latest || null,
      updateAvailable: !!_memtraceVersionInfo?.updateAvailable,
      checked: !!_memtraceVersionInfo?.checked,
      checking: !!_memtraceVersionInfo?.checking,
      error: _memtraceVersionInfo?.error || null,
    },
    processInfo: {
      pid: _memtraceProcessInfo?.pid || null,
      rss: _memtraceProcessInfo?.rss || null,
      uptime: _memtraceProcessInfo?.uptime || null,
      endpoint: _memtraceProcessInfo?.endpoint || null,
      workspacePath: _memtraceProcessInfo?.workspacePath || null,
    },
    recovery: {
      portStatus: _memtraceRecoveryDiagnostics?.portStatus || null,
      ownerPid: _memtraceRecoveryDiagnostics?.ownerPid || null,
      ownerProcessName: _memtraceRecoveryDiagnostics?.ownerProcessName || null,
      stalePid: !!_memtraceRecoveryDiagnostics?.stalePid,
      knownMemtraceChildCount: Number(_memtraceRecoveryDiagnostics?.knownMemtraceChildCount || 0),
      recoverable: !!_memtraceRecoveryDiagnostics?.recoverable,
      refusalReason: _memtraceRecoveryDiagnostics?.refusalReason || null,
      busy: !!_memtraceRecoveryBusy,
      detailsOpen: !!_memtraceProcessDetailsOpen,
      lastRecoveryAttempt: _memtraceRecoveryDiagnostics?.lastRecoveryAttempt || null,
    },
    diagnosticsStatus: _memtraceDiagnosticsStatus,
    enabled: state?._memtraceEnabled,
    codeImpactCheckEnabled: _orbitCodeImpactCheckEnabled,
    autoUpdateMemtraceEnabled: typeof _orbitMemtraceAutoUpdateEnabled !== 'undefined' ? !!_orbitMemtraceAutoUpdateEnabled : false,
    autoUpdateMemtraceAvailable: _memtraceAutoUpdateSignalsAvailable(),
    blastRadiusGuardEnabled: _orbitBlastRadiusGuardEnabled,
    fleetObserverEnabled: _orbitMemtraceFleetObserverEnabled,
    fleetObserverAvailable: _orbitMemtraceFleetObserverAvailable,
    railMode: _orbitMemtraceRailMode || null,
    cpuGovernorEnabled: typeof _orbitMemtraceCpuGovernorEnabled !== 'undefined' ? _orbitMemtraceCpuGovernorEnabled !== false : true,
    limits: {
      loaded: _memtraceLimits.loaded,
      loading: _memtraceLimits.loading,
      error: _memtraceLimits.error || null,
      savingKey: _memtraceLimits.savingKey || null,
      pendingRestart: _memtraceLimits.pendingRestart,
      lastSavedApply: _memtraceLimits.lastSavedApply || null,
      path: _memtraceLimits.path || null,
      settings: _memtraceLimits.settings.map(setting => ({
        key: setting.key,
        value: setting.value,
        source: setting.source,
        environmentValue: setting.environmentValue,
        overridden: setting.overridden,
      })),
    },
    desktopReceiptsEnabled: typeof _orbitMemtraceDesktopReceiptsEnabled !== 'undefined' ? _orbitMemtraceDesktopReceiptsEnabled === true : false,
    workspaceMode: _memtraceWorkspaceMode || null,
    workspaceName: _memtraceWorkspaceName || null,
    workspaceMembers: _memtraceWorkspaceMembers,
    workspaceSaving: _memtraceWorkspaceSaving,
    workspacePath: _memtraceWorkspacePath || null,
    projectsRootNotice: status.projectsRootNotice || null,
    workspaceMigration: _memtraceWorkspaceMigration || null,
    dbSizeInfo: _memtraceDbSizeInfo,
    quarantine: {
      active: !!status.quarantine?.active,
      reason: status.quarantine?.reason || null,
      updatedAt: status.quarantine?.updatedAt || null,
    },
    diagnosticsOpen: _memtraceDiagnosticsOpen,
    cleanupTools: _memtraceCleanupTools,
    cleanupBusy: _memtraceCleanupBusy,
    projectsLoading: _memtraceProjectsLoading,
    projectsShowAll: _memtraceProjectsShowAll,
    projectsListHash: _memtraceProjectsIndexList.map(p => `${p.slug}:${p.indexState}:${p.nodeCount}`).join('|'),
    registerInFlight: Array.from(_memtraceRegisterInFlight).join(','),
  });
}

function _memtraceUpdateDaemonOutputDOM() {
  const container = document.getElementById('memtrace-daemon-output-container');
  if (!container) return;
  const logEl = document.getElementById('memtrace-daemon-output-log');
  if (logEl) {
    const lines = [];
    for (let i = 0; i < logEl.children.length; i++) {
      lines.push(logEl.children[i].textContent || '');
    }
    const domContent = lines.join('\n');
    const stateContent = _memtraceOutputLines.join('\n');
    const hasCapturedOutput = lines.some(line => line !== 'No output captured.');
    if (lines.length > 0 && hasCapturedOutput && domContent !== stateContent) {
      _memtraceOutputLines = lines;
    }
  }
  const content = _memtraceOutputLines.join('\n');
  const hash = _memtraceSimpleHash(content);
  if (hash !== _memtraceLastRenderedOutputHash || !container.innerHTML.trim()) {
    container.innerHTML = _mtDaemonOutputHtml();
    _memtraceLastRenderedOutputHash = hash;
  }
}

const MT = {
  bg: (globalThis.orbitThemeColor?.('--parchment-background') ?? '#f5f0e8'),
  bgRaised: (globalThis.orbitThemeColor?.('--parchment-background-raised') ?? '#ede5d2'),
  surface: (globalThis.orbitThemeColor?.('--parchment-surface') ?? '#ffffff'),
  surfaceHi: (globalThis.orbitThemeColor?.('--parchment-surface-high') ?? '#fbf6ea'),
  surfaceLo: (globalThis.orbitThemeColor?.('--parchment-surface-low') ?? '#f0e9d8'),
  border: (globalThis.orbitThemeColor?.('--parchment-border') ?? '#e2d7bd'),
  borderHi: (globalThis.orbitThemeColor?.('--parchment-border-strong') ?? '#c9bb9d'),
  textHi: (globalThis.orbitThemeColor?.('--parchment-text-high') ?? '#2a2117'),
  text: (globalThis.orbitThemeColor?.('--parchment-text') ?? '#4a3f30'),
  textMuted: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? '#887364'),
  textDim: (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? '#b5a788'),
  amber: (globalThis.orbitThemeColor?.('--parchment-amber') ?? '#92400e'),
  amberHi: (globalThis.orbitThemeColor?.('--parchment-amber-high') ?? '#9c6428'),
  green: (globalThis.orbitThemeColor?.('--parchment-green') ?? '#16a34a'),
  yellow: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? '#b58a2e'),
  red: (globalThis.orbitThemeColor?.('--parchment-red') ?? '#b23a3a'),
  blue: (globalThis.orbitThemeColor?.('--parchment-blue') ?? '#1d4ed8'),
  trackOff: (globalThis.orbitThemeColor?.('--theme-longtail-58b2a24c4d') ?? '#d6c9ae'),
  mono: "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Consolas, monospace",
  sans: "'Geist', ui-sans-serif, system-ui, sans-serif",
};
MT.card = `background:${MT.surface};border:1px solid ${MT.border};border-radius:10px;box-shadow:0 1px 0 rgba(255,255,255,0.6),0 8px 24px rgba(60,40,15,0.06),0 0 0 1px rgba(60,40,15,0.02);`;
MT.btnBase = `display:flex;align-items:center;gap:8px;width:100%;padding:9px 11px;background:${MT.surface};border:1px solid ${MT.border};border-radius:8px;box-shadow:0 1px 0 rgba(255,255,255,0.6),0 1px 2px rgba(60,40,15,0.04);font-family:inherit;font-size:12px;font-weight:600;letter-spacing:0;cursor:pointer;min-height:37px;`;
MT.disabled = `opacity:.5;cursor:not-allowed;filter:saturate(.7);`;

function _mtIcon(name, size = 16, colorOrClass = MT.textMuted, fill = 0) {
  // Model Tiers predates this module and passes its UI classes in argument 3;
  // Memtrace passes a color there. Preserve both classic-script call contracts.
  const className = colorOrClass === 'spin' || String(colorOrClass || '').startsWith('mt-')
    ? String(colorOrClass)
    : '';
  const colorStyle = className ? '' : `color:${colorOrClass};`;
  return `<span class="material-symbols-outlined${className ? ` ${className}` : ''}" aria-hidden="true" style="font-size:${size}px;line-height:1;${colorStyle}font-variation-settings:'FILL' ${fill}, 'wght' 400, 'GRAD' 0, 'opsz' 24;pointer-events:none">${esc(name)}</span>`;
}

function _mtCard(html, padding = 14, extra = '') {
  return `<section style="${MT.card}padding:${padding}px;${extra}">${html}</section>`;
}

function _mtSectionLabel(label, dot = true, extra = '') {
  return `<div style="display:flex;align-items:center;gap:8px;color:${MT.textMuted};font-size:10.5px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase;${extra}">${dot ? `<span style="width:4px;height:4px;border-radius:999px;background:${MT.amber};flex-shrink:0"></span>` : ''}${esc(label)}</div>`;
}

function _mtStat(value, label, options = {}) {
  const color = options.dim ? MT.textDim : (options.color || MT.textHi);
  const mono = options.mono ? `font-family:${MT.mono};` : '';
  const val = value || '&mdash;';
  const title = options.title ? ` title="${esc(options.title)}"` : '';
  return `<div style="min-width:0"${title}>
    <div style="${mono}font-size:23px;font-weight:700;line-height:1;letter-spacing:0;color:${color};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${val === '&mdash;' ? val : esc(val)}</div>
    <div style="color:${MT.textMuted};font-size:10.5px;margin-top:5px;letter-spacing:.2px">${esc(label)}</div>
  </div>`;
}

function _mtCheckRow({ id, checked, disabled, onchange, label, desc, first, title }) {
  return `<label ${title ? `title="${esc(title)}"` : ''} style="display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-top:${first ? '0' : `1px solid ${MT.border}`};cursor:${disabled ? 'not-allowed' : 'pointer'};opacity:${disabled ? '.55' : '1'}">
    <input type="checkbox" id="${esc(id)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} onchange="${onchange}" style="width:17px;height:17px;margin:1px 0 0;accent-color:${MT.amber};flex-shrink:0">
    <span style="min-width:0;flex:1">
      <strong style="display:block;color:${MT.textHi};font-size:12.5px;font-weight:600;letter-spacing:0">${esc(label)}</strong>
      <span style="display:block;color:${MT.textMuted};font-size:11px;line-height:1.45;margin-top:2px">${esc(desc)}</span>
    </span>
  </label>`;
}

function _mtSelect({ id, value, onchange, disabled, options, icon }) {
  return `<div style="position:relative;display:flex;align-items:center;width:100%;background:${disabled ? MT.surfaceLo : MT.surface};border:1px solid ${MT.border};border-radius:7px;min-height:30px;color:${disabled ? MT.textDim : MT.textHi}">
    ${icon ? `<span style="position:absolute;left:10px;top:50%;transform:translateY(-50%);z-index:1">${_mtIcon(icon, 13, MT.textMuted)}</span>` : ''}
    <select id="${esc(id)}" onchange="${onchange}" ${disabled ? 'disabled' : ''} style="width:100%;appearance:none;background:transparent;border:0;outline:0;padding:6px 26px 6px ${icon ? '29px' : '10px'};font-family:inherit;font-size:12.5px;font-weight:500;color:inherit;cursor:${disabled ? 'not-allowed' : 'pointer'}">
      ${options.map(opt => `<option value="${esc(opt.value)}" ${value === opt.value ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}
    </select>
    <span style="position:absolute;right:7px;top:50%;transform:translateY(-50%);pointer-events:none">${_mtIcon('expand_more', 15, MT.textMuted)}</span>
  </div>`;
}

function _memtracePendingRestartVisible() {
  const pending = Array.isArray(_memtraceLimits.pendingRestart)
    ? _memtraceLimits.pendingRestart.length > 0
    : _memtraceLimits.pendingRestart === true;
  return pending || _memtraceLimits.lastSavedApply === 'restart';
}

function _memtraceLimitDisabled(setting) {
  const envOverride = setting?.environmentValue !== null && setting?.environmentValue !== undefined;
  const requiresGovernor = setting?.requires === 'MEMTRACE_CPU_GOVERNOR' && _orbitMemtraceCpuGovernorEnabled === false;
  return _memtraceOperationInProgress || !!_memtraceLimits.savingKey || envOverride || requiresGovernor;
}

function _memtraceLimitHint(setting) {
  if (setting?.environmentValue !== null && setting?.environmentValue !== undefined) {
    return 'Set by an environment variable; this control has no effect';
  }
  if (setting?.requires === 'MEMTRACE_CPU_GOVERNOR' && _orbitMemtraceCpuGovernorEnabled === false) {
    return 'Requires CPU governor';
  }
  return setting?.summary || '';
}

function _memtraceSliderLimitHtml(setting) {
  const control = setting.control || {};
  const disabled = _memtraceLimitDisabled(setting);
  const automatic = setting.value === null || setting.value === 'auto';
  const rangeValue = automatic ? control.min : setting.value;
  const current = automatic ? (control.autoLabel || 'Auto') : `${setting.value} ${control.unit || ''}`.trim();
  return `<div style="padding:10px 0;border-top:1px solid ${MT.border};opacity:${disabled ? '.55' : '1'}" title="${esc(_memtraceLimitHint(setting))}">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
      <strong style="color:${MT.textHi};font-size:12.5px;font-weight:600">${esc(setting.title)}</strong>
      <span style="color:${MT.text};font-size:11px;font-family:${MT.mono};white-space:nowrap">${esc(current)}</span>
    </div>
    <div style="color:${MT.textMuted};font-size:11px;line-height:1.45;margin-top:2px">${esc(_memtraceLimitHint(setting))}</div>
    <div style="display:flex;align-items:center;gap:7px;margin-top:8px">
      <input type="range" aria-label="${esc(setting.title)}" min="${esc(control.min)}" max="${esc(control.max)}" step="${esc(control.step)}" value="${esc(rangeValue)}" ${disabled ? 'disabled' : ''} onchange="memtraceSaveLimit('${esc(setting.key)}', Number(this.value))" style="flex:1;min-width:0;accent-color:${MT.amber};cursor:${disabled ? 'not-allowed' : 'pointer'}">
      <button type="button" ${disabled ? 'disabled' : ''} onclick="memtraceSaveLimit('${esc(setting.key)}', 'default')" title="Reset to Memtrace default" style="border:0;background:transparent;color:${MT.amberHi};padding:5px 2px;font-family:inherit;font-size:10.5px;font-weight:600;cursor:${disabled ? 'not-allowed' : 'pointer'}">Reset</button>
    </div>
    ${control.hasAuto ? `<button type="button" ${disabled ? 'disabled' : ''} onclick="memtraceSaveLimit('${esc(setting.key)}', 'auto')" style="margin-top:6px;width:100%;border:1px solid ${MT.border};background:${automatic ? MT.surfaceLo : MT.surface};color:${MT.text};border-radius:7px;padding:5px 8px;font-family:inherit;font-size:10.5px;font-weight:600;cursor:${disabled ? 'not-allowed' : 'pointer'}">Auto · ${esc(control.autoLabel || 'Auto')}</button>` : ''}
  </div>`;
}

function _memtraceLimitsHtml() {
  let body = '';
  if (_memtraceLimits.loading && !_memtraceLimits.loaded) {
    body = `<div style="padding:10px 0;color:${MT.textMuted};font-size:11px">Loading CPU limits…</div>`;
  } else if (_memtraceLimits.error || !_memtraceLimits.settings.length) {
    body = `<div style="padding:10px 0;color:${MT.textMuted};font-size:11px">CPU limits unavailable</div>`;
  } else {
    body = _memtraceLimits.settings.map(setting => {
      if (setting.control?.type === 'slider') return _memtraceSliderLimitHtml(setting);
      if (setting.control?.type === 'toggle') {
        return _mtCheckRow({
          id: `memtrace-limit-${String(setting.key).toLowerCase()}`,
          checked: setting.value === true,
          disabled: _memtraceLimitDisabled(setting),
          onchange: `memtraceSaveLimit('${setting.key}', this.checked)`,
          label: setting.title,
          desc: _memtraceLimitHint(setting),
          first: false,
          title: _memtraceLimitHint(setting),
        });
      }
      return '';
    }).join('');
  }
  const restartPill = _memtracePendingRestartVisible()
    ? `<span style="display:inline-flex;align-items:center;border:1px solid ${MT.border};background:${MT.surfaceLo};color:${MT.amberHi};border-radius:999px;padding:3px 7px;font-size:10px;font-weight:700">After restart</span>`
    : '';
  return `<div style="margin:2px 0 0 27px;padding:10px 11px;background:${MT.surfaceHi};border:1px solid ${MT.border};border-radius:8px">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:2px">
      ${_mtSectionLabel('CPU limits', false)}
      ${restartPill}
    </div>
    ${body}
    <div style="display:flex;align-items:center;gap:7px;padding-top:9px;border-top:1px solid ${MT.border}">
      ${_mtIcon('restart_alt', 13, MT.amberHi)}
      <span style="flex:1;color:${MT.textMuted};font-size:10.5px;line-height:1.4">Changes apply after restart.</span>
      <button type="button" onclick="memtraceConfirmRestart()" ${_memtraceRecoveryActionsInProgress.has('restart') ? 'disabled' : ''} style="border:1px solid ${MT.border};background:${MT.surface};color:${MT.textHi};border-radius:7px;padding:5px 8px;font-family:inherit;font-size:10.5px;font-weight:600;cursor:pointer">Restart</button>
    </div>
    <button type="button" onclick="memtraceShowSettingsPath()" style="margin-top:9px;border:0;background:transparent;color:${MT.amberHi};padding:0;font-family:inherit;font-size:10.5px;font-weight:600;cursor:pointer">More Memtrace settings</button>
    ${_memtraceLimits.path ? `<div title="${esc(_memtraceLimits.path)}" style="margin-top:5px;color:${MT.textDim};font-family:${MT.mono};font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(_memtraceLimits.path)}</div>` : ''}
  </div>`;
}

function _mtKV(key, value, options = {}) {
  const val = value || '&mdash;';
  const color = options.dim ? MT.textDim : (options.color || MT.textHi);
  return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0">
    <span style="color:${MT.textMuted};font-size:11.5px">${esc(key)}</span>
    <span title="${esc(String(value || ''))}" style="font-family:${MT.mono};font-size:11px;color:${color};letter-spacing:.1px;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px">${val === '&mdash;' ? val : esc(val)}</span>
  </div>`;
}

function _mtCollapsible({ title, open, toggle, right, body, dense }) {
  return `<section style="${MT.card}padding:0;overflow:hidden">
    <div style="display:flex;align-items:center;gap:8px;padding:11px 14px;position:relative">
      <button type="button" onclick="${toggle}" style="flex:1;display:flex;align-items:center;gap:8px;padding:0;background:transparent;border:0;cursor:pointer;font-family:inherit;text-align:left">
        <span class="material-symbols-outlined" style="font-size:18px;line-height:1;color:${MT.textMuted};transform:${open ? 'none' : 'rotate(-90deg)'};transition:transform 140ms cubic-bezier(.4,0,.2,1)">expand_more</span>
        <span style="flex:1;color:${MT.textHi};font-size:12.5px;font-weight:600;letter-spacing:0">${esc(title)}</span>
      </button>
      ${right || ''}
    </div>
    ${open ? `<div style="padding:${dense ? '0 14px 12px' : '2px 14px 14px'};animation:memtraceFadeUp 180ms cubic-bezier(.2,.7,.3,1)">${body}</div>` : ''}
  </section>`;
}

function _mtIconButton({ icon, onclick, title, disabled, extra = '' }) {
  return `<button type="button" onclick="${onclick}" ${disabled ? 'disabled' : ''} title="${esc(title || '')}" aria-label="${esc(title || '')}" style="width:26px;height:26px;display:grid;place-items:center;background:transparent;border:0;border-radius:6px;color:${MT.textMuted};cursor:${disabled ? 'not-allowed' : 'pointer'};${disabled ? MT.disabled : ''}${extra}">${_mtIcon(icon, 16, MT.textMuted)}</button>`;
}

function _mtDaemonOutputHtml() {
  const lines = _memtraceOutputLines.length ? _memtraceOutputLines : ['No output captured.'];
  return `<div id="memtrace-daemon-output-log" style="background:var(--theme-longtail-d92af3cd83);border:1px solid ${MT.border};border-radius:8px;box-shadow:inset 0 1px 2px var(--theme-longtail-dfbf60a402);padding:10px 12px;max-height:168px;overflow:auto;font-family:${MT.mono};font-size:10.5px;line-height:1.55">
    ${lines.map((line) => {
      const raw = _stripMemtraceAnsi(line);
      const lower = raw.toLowerCase();
      const isErr = lower.includes('stderr') || lower.includes('error') || lower.includes('exited') || lower.includes('failed');
      const isOk = lower.includes('acquired') || lower.includes('ready') || lower.includes('ok');
      const isQuery = lower.includes('query');
      const color = isErr ? MT.red : isOk ? MT.green : isQuery ? MT.blue : MT.textMuted;
      return `<div style="display:flex;gap:6px;align-items:flex-start;margin-bottom:5px;color:${color};word-break:break-word">${esc(raw)}</div>`;
    }).join('')}
  </div>`;
}

async function _memtraceFetchDaemonOutput() {
  const data = await _memtraceFetchJson('/api/memtrace/logs', 2500);
  const newLines = Array.isArray(data?.lines) ? data.lines.slice(-200).map(_stripMemtraceAnsi) : [];
  const content = newLines.join('\n');
  const hash = _memtraceSimpleHash(content);
  const hadOutput = _memtraceOutputLines.length > 0;

  _memtraceOutputLines = newLines;

  if (_memtraceOutputOpen && hadOutput !== (_memtraceOutputLines.length > 0)) {
    renderMemtraceView();
    requestAnimationFrame(_memtraceBindOutputScroll);
    return;
  }

  if (hash !== _memtraceLastRenderedOutputHash) {
    if (_memtraceOutputOpen) {
      const container = document.getElementById('memtrace-daemon-output-container');
      if (container) {
        container.innerHTML = _mtDaemonOutputHtml();
        _memtraceLastRenderedOutputHash = hash;
        requestAnimationFrame(_memtraceBindOutputScroll);
      } else {
        renderMemtraceView();
        requestAnimationFrame(_memtraceBindOutputScroll);
      }
    }
  }
}

async function _memtraceLoadDbSizeInfo() {
  const info = await _memtraceFetchJson('/api/memtrace/db-size', 2500);
  if (info) _memtraceDbSizeInfo = { ..._memtraceDbSizeInfo, ...info };
}

async function _memtraceLoadCleanupTools() {
  const info = await _memtraceFetchJson('/api/memtrace/cleanup-tools', 5000);
  if (info) {
    _memtraceCleanupTools = {
      loaded: true,
      cleanEpisodes: !!info.cleanEpisodes,
      cleanStaleRecords: !!info.cleanStaleRecords,
    };
  } else {
    _memtraceCleanupTools = { loaded: true, cleanEpisodes: false, cleanStaleRecords: false };
  }
}

function _memtraceCleanupButton(kind, label, icon, enabled) {
  const busy = kind === 'episodes' ? _memtraceCleanupBusy.episodes : _memtraceCleanupBusy.staleRecords;
  const disabled = _memtraceOperationInProgress || busy || !enabled;
  const title = enabled ? '' : 'Tool not supported by current daemon version.';
  return `<button type="button" onclick="memtraceConfirmCleanup('${kind}')" ${disabled ? 'disabled' : ''} class="memtrace-sidebar-btn memtrace-sidebar-action-pill" title="${esc(title)}">
    <span class="material-symbols-outlined" style="font-size:0.9rem">${icon}</span>${busy ? 'Cleaning...' : label}
  </button>`;
}

function memtraceConfirmCleanup(kind) {
  const isEpisodes = kind === 'episodes';
  const supported = isEpisodes ? _memtraceCleanupTools.cleanEpisodes : _memtraceCleanupTools.cleanStaleRecords;
  if (!supported) {
    showToast('Tool not supported by current daemon version.', 'info');
    return;
  }
  const title = isEpisodes ? 'Clean Memtrace episodes?' : 'Clean stale Memtrace records?';
  const message = isEpisodes
    ? 'Clean old Memtrace episodes now? This may remove historical snapshots that are no longer needed.'
    : 'Clean stale Memtrace records now? This removes orphaned graph records from the current Memtrace database.';
  const label = isEpisodes ? 'Clean episodes' : 'Clean stale records';
  _memtraceShowConfirmModal(`cleanup-${kind}`, title, message, label, () => { void memtraceRunCleanup(kind); });
}

function memtraceToggleProcessDetails() {
  _memtraceProcessDetailsOpen = !_memtraceProcessDetailsOpen;
  renderMemtraceView();
}

async function memtraceRecoverDaemon() {
  if (_memtraceRecoveryBusy) return;
  await _memtraceLoadRecoveryDiagnostics();
  if (!_memtraceRecoveryDiagnostics?.recoverable) {
    showToast(_memtraceRecoveryStatusText(_memtraceRecoveryDiagnostics), 'info');
    renderMemtraceView();
    return;
  }
  _memtraceRecoveryBusy = true;
  _memtraceSetRecoveryActionBusy('recover', true);
  renderMemtraceView();
  try {
    const res = await fetch('/api/memtrace/recover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || 'Memtrace recovery failed.');
    showToast(data.recovered ? 'Memtrace recovered.' : 'Memtrace is already healthy.', 'success');
    await Promise.all([_memtraceLoadRecoveryDiagnostics(), _fetchMemtraceStatus()]);
  } catch (err) {
    showToast(err?.message || 'Memtrace recovery failed.', 'error');
    await _memtraceLoadRecoveryDiagnostics();
  } finally {
    _memtraceRecoveryBusy = false;
    _memtraceSetRecoveryActionBusy('recover', false);
    renderMemtraceView();
  }
}

function memtraceConfirmUpdate() {
  const latest = _memtraceVersionInfo.latest;
  if (!latest) return;
  if (_memtraceUpdateDisabled) {
    showToast('Memtrace update disabled — a prior update attempt failed and requires manual repair. Restart Orbit and try again.', 'error');
    return;
  }
  _memtraceShowConfirmModal(
    'update',
    `Update Memtrace to v${String(latest).replace(/^v/i, '')}?`,
    `The daemon will be stopped and restarted. Current tracing activities will be interrupted. Your index will be preserved.`,
    'Update Memtrace',
    () => { void memtraceRunUpdate(latest); },
  );
}

function _memtraceHealthBusy(health) {
  const text = JSON.stringify(health || {}).toLowerCase();
  return /\b(indexing|processing|busy|running_task|active_task)\b/.test(text);
}

async function memtraceRunUpdate(targetVersion) {
  if (_memtraceOperationInProgress) {
    showToast('Memtrace operation in progress — please wait', 'info');
    return;
  }
  const previousVersion = _memtraceStatusData.version || _memtraceVersionInfo.running || null;
  let installCompleted = false;
  _memtraceOperationInProgress = true;
  _memtraceUpdateInProgress = true;
  _memtracePendingTransition = 'stopping';
  renderMemtraceView();
  try {
    await _memtraceLoadDiagnosticsStatus();
    if (_memtraceDiagnosticsStatus?.status === 'warming') {
      const proceed = confirm('Daemon is busy, wait for task to finish or proceed at risk of corruption');
      if (!proceed) return;
    }

    await _memtraceSetEnabled(false);
    const free = await _memtraceWaitForPortFree(10000);
    if (!free) throw new Error('Memtrace port 3030 is still occupied after shutdown.');

    const install = await fetch('/api/memtrace/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetVersion, previousVersion }),
    });
    const installData = await install.json().catch(() => ({}));
    if (!install.ok || installData.ok === false) {
      throw new Error(installData.error || 'Memtrace update failed.');
    }
    installCompleted = true;
    const installedVersion = installData.version || targetVersion;

    _memtracePendingTransition = 'starting';
    renderMemtraceView();
    await _memtraceEnableAfterUpdate();
    const healthy = await _memtraceWaitForHealth(120000);
    if (!healthy) throw new Error('Memtrace did not respond to health checks after 3 minutes.');

    _memtraceVersionInfo = { running: installedVersion, latest: installedVersion, updateAvailable: false, checked: true, checking: false, error: null };
    try {
      localStorage.setItem(_memtraceVersionCacheKey(), JSON.stringify({ latest: installedVersion, checkedAt: Date.now() }));
      _memtraceVersionChannel?.postMessage?.({ type: 'memtrace-version-info', info: _memtraceVersionInfo });
    } catch { /* ignore */ }
    showToast(`Memtrace updated to v${String(installedVersion).replace(/^v/i, '')}`, 'success');
  } catch (err) {
    showToast(err?.message || 'Memtrace update failed.', 'error');
    _memtraceRecentErrors.unshift({ at: new Date().toISOString(), message: `update failed: ${err?.message || 'unknown error'}` });
    _memtraceRecentErrors = _memtraceRecentErrors.slice(0, 3);
    if (!installCompleted && previousVersion) {
      try {
        _memtracePendingTransition = 'starting';
        renderMemtraceView();
        await _memtraceEnableAfterUpdate();
        const restarted = await _memtraceWaitForHealth(120000);
        if (!restarted) throw new Error('Memtrace did not restart after update failure.');
        showToast('Memtrace update failed; existing daemon restarted.', 'error');
      } catch (fallbackErr) {
        try {
          await fetch('/api/memtrace/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetVersion: previousVersion, previousVersion }),
          }).catch(() => null);
          _memtracePendingTransition = 'starting';
          renderMemtraceView();
          await _memtraceEnableAfterUpdate();
          const restored = await _memtraceWaitForHealth(120000);
          if (!restored) throw new Error('Memtrace did not restart after restore.');
          showToast(`Memtrace update failed; restored v${String(previousVersion).replace(/^v/i, '')}`, 'error');
        } catch (restoreErr) {
          _memtraceUpdateDisabled = true;
          _memtraceRecentErrors.unshift({ at: new Date().toISOString(), message: `manual repair required: ${restoreErr?.message || fallbackErr?.message || 'restart failed'}` });
          _memtraceRecentErrors = _memtraceRecentErrors.slice(0, 3);
          console.error('[memtrace] update failure left daemon unrecoverable', restoreErr || fallbackErr);
          showToast(restoreErr?.message || fallbackErr?.message || 'Memtrace update failed and fallback restart failed.', 'error');
        }
      }
    } else if (!installCompleted) {
      try {
        _memtracePendingTransition = 'starting';
        await _memtraceEnableAfterUpdate();
        await _memtraceWaitForHealth(120000);
      } catch (restartErr) {
        _memtraceUpdateDisabled = true;
        _memtraceRecentErrors.unshift({ at: new Date().toISOString(), message: `manual repair required: ${restartErr?.message || 'restart failed'}` });
        _memtraceRecentErrors = _memtraceRecentErrors.slice(0, 3);
        console.error('[memtrace] update failure left daemon unrecoverable', restartErr);
      }
    }
  } finally {
    _memtraceOperationInProgress = false;
    _memtraceUpdateInProgress = false;
    _memtraceUpdateConnecting = false;
    _memtracePendingTransition = null;
    await _fetchMemtraceStatus();
    renderMemtraceView();
  }
}

async function memtraceRunCleanup(kind) {
  const prop = kind === 'episodes' ? 'episodes' : 'staleRecords';
  if (_memtraceCleanupBusy[prop]) return;
  _memtraceCleanupBusy[prop] = true;
  renderMemtraceView();
  try {
    const res = await fetch(`/api/memtrace/cleanup/${kind === 'episodes' ? 'episodes' : 'stale-records'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Memtrace cleanup failed.');
    showToast(kind === 'episodes' ? 'Memtrace episodes cleaned.' : 'Stale Memtrace records cleaned.', 'success');
    await Promise.all([_memtraceLoadDbSizeInfo(), _fetchMemtraceStatus()]);
  } catch (err) {
    showToast(err?.message || 'Memtrace cleanup failed.', 'error');
  } finally {
    _memtraceCleanupBusy[prop] = false;
    renderMemtraceView();
  }
}

async function memtraceRunQuickAction(action, buttonEl) {
  if (_memtraceQuickActionDisabled(action)) return;
  if (!window.orbit?.memtrace?.runQuickAction) {
    showToast('Memtrace CLI actions are unavailable. Try reloading Orbit.', 'error');
    return;
  }
  const runActual = async () => {
    const labels = {
      reindex: { start: 'Reindexing...', done: 'Reindex complete', failed: 'Failed', toast: 'Reindexing...' },
      'clear-history': { start: 'Stopping daemon...', done: 'Done', failed: 'Failed', toast: 'Stopping daemon...' },
      'remove-orphans': { start: 'Stopping daemon...', done: 'Done', failed: 'Failed', toast: 'Stopping daemon...' },
      'reset-db': { start: 'Stopping daemon...', done: 'Done', failed: 'Failed', toast: 'Stopping daemon...' },
    };
    const flow = labels[action];
    if (!flow) return;
    _memtraceSetRecoveryActionBusy(action, true);
    if (typeof showToast === 'function') showToast(flow.toast, 'info');
    renderMemtraceView();
    try {
      const result = await window.orbit.memtrace.runQuickAction(action);
      if (!result || result.ok === false) throw new Error(result?.stderr || result?.error || 'Memtrace action failed.');
      if (action === 'reindex') {
        if (result.warning) showToast(result.warning, 'warning');
        showToast('Reindex complete', 'success');
      } else if (action === 'reset-db') {
        showToast('Wiping database...', 'info');
        showToast('Restarting daemon...', 'info');
        showToast('Database reset complete', 'success');
      } else {
        showToast('Cleaning...', 'info');
        showToast('Restarting daemon...', 'info');
        showToast('Done', 'success');
      }
      await Promise.all([_memtraceLoadDbSizeInfo(), _fetchMemtraceStatus()]);
    } catch (err) {
      const stderr = err?.stderr || err?.message || 'Memtrace action failed.';
      showToast('Failed', 'error');
      if (stderr) showToast(stderr, 'error');
    } finally {
      _memtraceSetRecoveryActionBusy(action, false);
      await _fetchMemtraceStatus();
      renderMemtraceView();
    }
  };

  if (action === 'reset-db') {
    _memtraceShowConfirmModal(
      'reset-db',
      'Reset Memtrace Database',
      'This will completely wipe your local knowledge graph and all saved embeddings. You will need to run a full reindex afterward. Proceed?',
      'Reset Database',
      runActual
    );
    return;
  }
  return runActual();
}

function _memtraceShowConfirmModal(kind, title, message, confirmLabel, onConfirm) {
  const isRecoveryAction = kind === 'reset-db' || kind === 'restart';
  if (_memtraceOperationInProgress && !isRecoveryAction) {
    showToast('Memtrace operation in progress — please wait', 'info');
    return;
  }
  if (_memtracePendingModal) {
    showToast('Another Memtrace operation is pending — confirm or cancel first', 'info');
    return;
  }
  _memtracePendingModal = kind;
  const body = () => {
    const alreadyStopped = !_memtraceIsRunningState(_memtraceStatusData.state);
    const detail = alreadyStopped && kind === 'restart'
      ? 'Daemon already stopped — close this dialog or start a fresh daemon.'
      : message;
    return `
      <p class="text-sm text-on-surface-variant mb-5">${esc(detail)}</p>
      <div class="flex gap-3">
        <button onclick="window._memtraceConfirmAction()" class="flex-1 py-2.5 rounded-full bg-error text-white font-bold text-sm hover:opacity-90 transition-opacity">${esc(confirmLabel)}</button>
        <button onclick="window._memtraceCancelModal()" class="px-5 py-2.5 rounded-full border border-outline-variant/40 text-on-surface-variant font-bold text-sm hover:bg-surface-container transition-colors">Cancel</button>
      </div>`;
  };
  window._memtraceConfirmAction = () => {
    _memtracePendingModal = null;
    closeModal();
    onConfirm();
  };
  window._memtraceCancelModal = () => {
    _memtracePendingModal = null;
    closeModal();
    renderMemtraceView();
  };
  openModal(title, body(), '', false);
}

function _memtraceRefreshPendingModal() {
  if (!_memtracePendingModal || !document.getElementById('modal')?.classList.contains('flex')) return;
  if (_memtracePendingModal === 'restart') {
    document.getElementById('modal-body').innerHTML = `
      <p class="text-sm text-on-surface-variant mb-5">${_memtraceIsRunningState(_memtraceStatusData.state) ? 'Restart the Memtrace daemon now? Code intelligence will be unavailable briefly.' : 'Daemon already stopped — close this dialog or start a fresh daemon.'}</p>
      <div class="flex gap-3">
        <button onclick="window._memtraceConfirmAction()" class="flex-1 py-2.5 rounded-full bg-error text-white font-bold text-sm hover:opacity-90 transition-opacity">Restart daemon</button>
        <button onclick="window._memtraceCancelModal()" class="px-5 py-2.5 rounded-full border border-outline-variant/40 text-on-surface-variant font-bold text-sm hover:bg-surface-container transition-colors">Cancel</button>
      </div>`;
  }
}

function memtraceConfirmRestart() {
  _memtraceShowConfirmModal(
    'restart',
    'Restart Memtrace daemon?',
    'Restart the Memtrace daemon now? Code intelligence will be unavailable briefly.',
    'Restart daemon',
    () => { void memtraceRestartDaemon(); },
  );
}

function memtraceRequestWorkspaceMode(mode) {
  void memtraceApplyWorkspaceMode(mode);
}

async function memtraceSelectProject(slug, checked) {
  if (_memtraceWorkspaceSaving) return;
  const project = _memtraceProjectChoices().find(item => item.slug === slug);
  if (!project) return;
  const members = _memtraceWorkspaceMembers.filter(member => _memtraceNormalizePathForMatch(member) !== _memtraceNormalizePathForMatch(_memtraceWorkspaceAliases[project.path] || project.path));
  if (checked) members.push(project.path);
  await memtraceApplyWorkspaceMode('named', members);
}

async function _memtraceWaitForPortFree(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await _memtraceFetchJson('/api/memtrace/status', 1000);
      if (status?.port?.value === 'not listening') return true;
    } catch {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  return false;
}

async function _memtraceWaitForHealth(timeoutMs = 120000) {
  const initialTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 120_000;
  const hardTimeoutMs = 180_000;
  const pollIntervalMs = 5_000;
  const deadline = Date.now() + hardTimeoutMs;
  let firstProbe = true;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const probeTimeoutMs = firstProbe ? Math.min(initialTimeoutMs, remaining) : Math.min(pollIntervalMs, remaining);
    const status = await _memtraceFetchJson('/api/memtrace/status', probeTimeoutMs);
    if (status?.status === 'warming' || status?.status === 'query-ready') return true;
    firstProbe = false;
    const waitMs = Math.min(pollIntervalMs, deadline - Date.now());
    if (waitMs <= 0) break;
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return false;
}

async function memtraceRestartDaemon() {
  if (_memtraceRecoveryActionsInProgress.has('restart')) return;
  _memtraceSetRecoveryActionBusy('restart', true);
  _memtracePendingTransition = 'stopping';
  renderMemtraceView();
  if (typeof rerenderSettingsContent === 'function') rerenderSettingsContent({ preserveScroll: true });
  try {
    await _memtraceSetEnabled(false);
    let free = await _memtraceWaitForPortFree(10000);
    if (!free) {
      await _memtraceSetEnabled(false);
      free = await _memtraceWaitForPortFree(10000);
    }
    if (!free) throw new Error('Memtrace port 3030 is still occupied after shutdown.');
    _memtracePendingTransition = 'starting';
    renderMemtraceView();
    await _memtraceSetEnabled(true);
    const healthy = await _memtraceWaitForHealth(120000);
    if (!healthy) throw new Error('Memtrace did not respond to health checks after 3 minutes.');
    showToast('Memtrace restarted.', 'success');
  } catch (err) {
    showToast(err?.message || 'Memtrace restart failed.', 'error');
  } finally {
    _memtraceSetRecoveryActionBusy('restart', false);
    _memtracePendingTransition = null;
    await _fetchMemtraceStatus();
    renderMemtraceView();
    if (typeof rerenderSettingsContent === 'function') rerenderSettingsContent({ preserveScroll: true });
  }
}

async function memtraceApplyWorkspaceMode(mode, members = _memtraceWorkspaceMembers) {
  if (_memtraceWorkspaceSaving) return;
  _memtraceWorkspaceSaving = true;
  renderMemtraceView();
  try {
    await _memtracePersistWorkspaceMode(mode, members);
    showToast('Selection saved. Applies on the next daemon start.', 'success');
  } catch (err) {
    showToast(err?.message || 'Failed to change Memtrace workspace mode.', 'error');
  } finally {
    _memtraceWorkspaceSaving = false;
    renderMemtraceView();
  }
}

async function memtraceImportLocalWorkspace() {
  if (_memtraceOperationInProgress) {
    showToast('Memtrace operation in progress - please wait', 'info');
    return;
  }
  try {
    _memtraceOperationInProgress = true;
    renderMemtraceView();
    const res = await fetch('/api/memtrace/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceMode: 'parent', workspacePath: _memtraceWorkspacePath || null, importLocalMemdb: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Failed to import local Memtrace history');
    _memtraceWorkspaceMode = 'parent';
    _memtraceWorkspacePath = data.workspacePath || _memtraceWorkspacePath;
    _memtraceWorkspaceMigration = data.migration || null;
    showToast(data.imported ? 'Local Memtrace history copied to the parent workspace.' : 'No local Memtrace history needed importing.', 'success');
    _memtraceOperationInProgress = false;
    await memtraceRestartDaemon();
  } catch (err) {
    showToast(err?.message || 'Failed to import local Memtrace history.', 'error');
  } finally {
    _memtraceOperationInProgress = false;
    renderMemtraceView();
  }
}

function _memtraceSetProjectsIndexList(repos, baseUrl) {
  const probeGeneration = ++_memtraceProjectsProbeGeneration;
  const configProjects = (state?.statuses || []).filter(p => p.slug && p.path).map(p => ({
    slug: p.slug,
    name: p.project || p.slug,
    path: p.path,
    memtraceRepoId: p.memtraceRepoId || null,
  }));
  if (!configProjects.length) return;

  const list = configProjects.map((proj) => {
    const repo = repos.find(r => _memtraceRepoMatchesProject(r, proj)) || null;
    const stats = _memtraceRepoStats(repo);
    const derived = _memtraceDeriveProjectIndexStatus({ stateData: _memtraceStatusData, repo, proj, activeSlug: proj.slug, currentProjectRepo: repo });
    return {
      ...proj,
      indexState: derived.state,
      nodeCount: stats.nodeCount,
      lastIndexedAt: stats.lastIndexedAt,
      probeEvidence: _memtraceRepoProbeEvidence(repo),
      repo,
    };
  });

  _memtraceProjectsIndexList = _memtraceSortProjectsIndexList(list);
  _memtraceProjectsLastFetchAt = Date.now();
  renderMemtraceView();
  setTimeout(() => {
    if (probeGeneration === _memtraceProjectsProbeGeneration) {
      void _memtraceRefreshProjectIndexEvidence(baseUrl, probeGeneration);
    }
  }, 0);
}

function _memtraceConfigured(diagnosticsStatus = _memtraceDiagnosticsStatus) {
  return (diagnosticsStatus?.enabled ?? state._memtraceEnabled
    ?? (typeof _orbitMemtraceEnabled !== 'undefined' ? _orbitMemtraceEnabled : undefined)) === true;
}

async function _memtraceFetchProjectsIndexList() {
  if (!_memtraceConfigured() || _memtraceProjectsLoading) return;
  _memtraceProjectsLoading = true;
  const baseUrl = window.MEMTRACE_BASE_URL || 'http://127.0.0.1:3030';
  try {
    const data = await _memtraceFetchJson(new URL('/api/repos', baseUrl).toString(), 4000);
    const repos = Array.isArray(data) ? data : (Array.isArray(data?.repos) ? data.repos : []);
    const tiles = _memtraceAggregateRepoTiles(repos);
    if (tiles) _memtraceTileCache = { values: tiles, updatedAt: Date.now() };
    _memtraceSetProjectsIndexList(repos, baseUrl);
  } catch {
    // Keep the last project list and tile cache visible; this is an unknown state,
    // not evidence that the index contains zero nodes or edges.
  } finally {
    _memtraceProjectsLoading = false;
  }
}

async function _memtraceRefreshProjectIndexEvidence(baseUrl, generation) {
  const targets = _memtraceProjectsIndexList
    .filter(proj => proj?.repo && proj.indexState === 'registered-waiting')
    .map(proj => ({ slug: proj.slug, repo: proj.repo }));
  if (!targets.length) return;

  let cursor = 0;
  const workerCount = Math.min(3, targets.length);
  const runWorker = async () => {
    while (cursor < targets.length && generation === _memtraceProjectsProbeGeneration) {
      const target = targets[cursor++];
      const repo = await _memtraceAttachRepoProbeEvidence(baseUrl, target.repo);
      if (generation !== _memtraceProjectsProbeGeneration) return;
      const index = _memtraceProjectsIndexList.findIndex(proj => proj.slug === target.slug);
      if (index < 0) continue;
      const existing = _memtraceProjectsIndexList[index];
      const stats = _memtraceRepoStats(repo);
      const derived = _memtraceDeriveProjectIndexStatus({
        stateData: _memtraceStatusData,
        repo,
        proj: existing,
        activeSlug: existing.slug,
        currentProjectRepo: repo,
      });
      _memtraceProjectsIndexList[index] = {
        ...existing,
        indexState: derived.state,
        nodeCount: stats.nodeCount,
        lastIndexedAt: stats.lastIndexedAt,
        probeEvidence: _memtraceRepoProbeEvidence(repo),
        repo,
      };
      _memtraceProjectsIndexList = _memtraceSortProjectsIndexList(_memtraceProjectsIndexList);
      renderMemtraceView();
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

function _memtraceProjectSelected(project) {
  const projectKey = _memtraceNormalizePathForMatch(_memtraceWorkspaceAliases[project.path] || project.path);
  return _memtraceWorkspaceMembers.some(member => _memtraceNormalizePathForMatch(member) === projectKey);
}

function _memtraceProjectChoices() {
  // A disabled/offline daemon cannot supply /api/repos. Keep saved project
  // choices available on a cold panel open as well as after a successful probe.
  return _memtraceProjectsIndexList.length ? _memtraceProjectsIndexList : (state.statuses || [])
    .filter(project => project.slug && project.path)
    .map(project => ({ slug: project.slug, name: project.project || project.slug, path: project.path, indexState: 'unknown' }));
}

function _memtraceWorkspaceSelectionHtml() {
  return `${_mtSelect({ id: 'memtrace-workspace-mode', value: _memtraceWorkspaceMode, onchange: 'memtraceRequestWorkspaceMode(this.value)', disabled: _memtraceWorkspaceSaving, options: [
    { value: 'named', label: 'Selected projects' },
    { value: 'parent', label: 'All projects (parent)' },
    { value: 'single', label: 'Current project' },
  ], icon: 'folder_open' })}
    <div style="color:${MT.textMuted};font-size:11px;line-height:1.45;margin:8px 0">Selections apply on the next daemon start. Existing stores are preserved. Selections also save while Memtrace is disabled.</div>
    ${state._memtraceEnabled !== false ? _memtraceRenderRestartButton() : ''}`;
}

function _memtraceProjectsListHtml() {
  const list = _memtraceProjectChoices();
  const total = list.length;
  if (!total && _memtraceProjectsLoading) {
    return `<div style="display:flex;flex-direction:column;gap:6px">
      ${[0,1,2].map(() => `<div style="height:32px;background:${MT.bgRaised};border-radius:7px;animation:memtraceFadeUp 0.8s ease infinite alternate"></div>`).join('')}
    </div>`;
  }
  if (!total) return `<div style="color:${MT.textDim};font-size:11.5px;padding:6px 0">No projects configured.</div>`;

  const SHOW_N = 6;
  const visible = _memtraceProjectsShowAll ? list : list.slice(0, SHOW_N);
  const rows = visible.map(proj => {
    const isRegistering = _memtraceRegisterInFlight.has(proj.slug);
    let stateIcon, stateLabel, stateColor;
    if (proj.indexState === 'unknown') {
      stateIcon = 'ℹ️'; stateLabel = 'Index unavailable'; stateColor = MT.textMuted;
    } else if (proj.indexState === 'indexed' || proj.indexState === 'current') {
      stateIcon = '✅'; stateLabel = proj.nodeCount > 0 ? `${proj.nodeCount.toLocaleString()} nodes` : 'Searchable'; stateColor = MT.green;
    } else if (proj.indexState === 'catching-up') {
      stateIcon = '⏳'; stateLabel = 'Catching up'; stateColor = MT.yellow;
    } else if (proj.indexState === 'secondary-warming') {
      stateIcon = '⏳'; stateLabel = 'Graph current; details loading'; stateColor = MT.yellow;
    } else if (proj.indexState === 'stale' || proj.indexState === 'blocked-indexing' || proj.indexState === 'blocked-owner-mismatch') {
      stateIcon = '⚠️'; stateLabel = _memtraceStateLabel(proj.indexState); stateColor = MT.red;
    } else if (proj.indexState === 'registering') {
      stateIcon = '⏳'; stateLabel = 'Registering…'; stateColor = MT.yellow;
    } else if (proj.indexState === 'registration-pending') {
      stateIcon = '⏳'; stateLabel = 'Pending'; stateColor = MT.yellow;
    } else if (proj.indexState === 'registered-waiting') {
      stateIcon = '⏳'; stateLabel = 'Registered, waiting for index data'; stateColor = MT.yellow;
    } else if (proj.indexState === 'excluded-out-of-store') {
      stateIcon = 'ℹ️'; stateLabel = 'Outside active workspace store — has its own database'; stateColor = MT.blue;
    } else {
      stateIcon = '⚠️'; stateLabel = 'Not indexed'; stateColor = MT.red;
    }
    const registerBtn = proj.indexState === 'not-indexed'
      ? `<button type="button" onclick="memtraceRegisterProject('${escJsAttr(proj.slug)}','${escJsAttr(proj.path)}')" ${isRegistering ? 'disabled' : ''} style="font-size:10px;font-weight:700;padding:2px 8px;border-radius:5px;border:1px solid ${MT.border};background:${MT.surface};color:${MT.amberHi};cursor:${isRegistering ? 'not-allowed' : 'pointer'};white-space:nowrap;flex-shrink:0">${isRegistering ? 'Registering…' : 'Register'}</button>`
      : '';
    const reindexBtn = proj.indexState === 'indexed' || proj.indexState === 'current' || proj.indexState === 'stale' || proj.indexState === 'blocked-indexing'
      ? `<button type="button" onclick="memtraceReindexProject('${escJsAttr(proj.slug)}','${escJsAttr(proj.path)}')" title="Rebuild this project's index from scratch" ${isRegistering ? 'disabled' : ''} style="font-size:10px;font-weight:700;padding:2px 8px;border-radius:5px;border:1px solid ${MT.border};background:${MT.surface};color:${MT.amberHi};cursor:${isRegistering ? 'not-allowed' : 'pointer'};white-space:nowrap;flex-shrink:0">${isRegistering ? 'Reindexing…' : 'Reindex'}</button>`
      : '';
    return `<div style="display:flex;flex-direction:column;padding:5px 0;border-bottom:1px solid ${MT.border}">
      <div style="min-width:0;flex:1">${_mtCheckRow({ id: `memtrace-index-${proj.slug}`, checked: _memtraceProjectSelected(proj), disabled: _memtraceWorkspaceSaving, onchange: `memtraceSelectProject('${esc(escJsAttr(proj.slug))}',this.checked)`, label: 'Index with Memtrace', desc: proj.name, first: true })}</div>
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin:0 0 7px 27px">
      <span style="font-size:13px;flex-shrink:0">${stateIcon}</span>
      <span style="font-size:10.5px;color:${stateColor};font-weight:600">${esc(stateLabel)}</span>
      ${registerBtn}
      ${reindexBtn}
      </div>
    </div>`;
  });

  const toggleRow = total > SHOW_N
    ? `<button type="button" onclick="_memtraceProjectsShowAll=!_memtraceProjectsShowAll;renderMemtraceView()" style="margin-top:6px;width:100%;text-align:center;font-size:11px;color:${MT.amberHi};font-weight:600;background:transparent;border:0;cursor:pointer">${_memtraceProjectsShowAll ? 'Show less' : `Show all ${total}`}</button>`
    : '';
  return `<div style="display:flex;flex-direction:column">${rows.join('')}${toggleRow}</div>`;
}

function _memtraceSetupBannerHtml(displayStats) {
  // #4887: render indexing progress from the same effective state used by the
  // header pill. Offline is authoritative, so cached project-index data cannot
  // present active setup progress in the same render.
  if (displayStats?.offline) return '';
  // Projects outside the active workspace store are real Orbit projects, but
  // they will never join this workspace's index (they keep their own
  // database) — count them out of the denominator instead of showing a
  // setup progress bar that can never reach 100%.
  const list = _memtraceProjectsIndexList.filter(p => p.indexState !== 'excluded-out-of-store');
  if (!list.length) return '';
  const indexedCount = list.filter(p => p.indexState === 'indexed' || p.indexState === 'current' || p.indexState === 'catching-up' || p.indexState === 'secondary-warming').length;
  const total = list.length;
  if (indexedCount >= total) return '';
  const pct = Math.round((indexedCount / total) * 100);
  return `<div style="background:${MT.surfaceHi};border:1px solid ${MT.border};border-radius:10px;padding:12px 14px">
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
      ${_mtIcon('hub', 15, MT.amberHi)}
      <span style="font-size:12.5px;font-weight:600;color:${MT.textHi}">Setting up Code Intelligence</span>
      <span style="margin-left:auto;font-size:11px;font-weight:700;color:${MT.textMuted}">${indexedCount}/${total} indexed</span>
    </div>
    <div style="height:5px;border-radius:999px;background:${MT.border};overflow:hidden">
      <div style="height:100%;width:${pct}%;background:${MT.green};border-radius:999px;transition:width 400ms ease"></div>
    </div>
    <div style="color:${MT.textDim};font-size:10.5px;margin-top:6px;line-height:1.4">Orbit will register projects in the background; startup is not blocked. Use Register to re-run registration for a project.</div>
  </div>`;
}

function _memtraceQuarantineBannerHtml() {
  const quarantine = _memtraceStatusData?.quarantine || _memtraceDbSizeInfo?.quarantine || null;
  if (!quarantine?.active) return '';
  const reason = quarantine.reason || 'Store health check failed';
  return `<div style="background:var(--theme-longtail-dfb379d5b0);border:1px solid var(--theme-longtail-b4693c58d4);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:9px">
    <div style="display:flex;align-items:flex-start;gap:8px">
      ${_mtIcon('error', 16, MT.red, 1)}
      <div style="min-width:0;flex:1">
        <div style="font-size:12.5px;font-weight:700;color:${MT.red};line-height:1.25">Store looks corrupt — rebuild required</div>
        <div style="font-size:11px;color:${MT.text};line-height:1.4;margin-top:2px">${esc(reason)}</div>
      </div>
    </div>
    <button type="button" onclick="memtraceRunQuickAction('reindex', this)" ${_memtraceOperationInProgress ? 'disabled' : ''} style="${MT.btnBase}${_memtraceOperationInProgress ? MT.disabled : ''}">
      ${_mtIcon('sync', 15, MT.red)}<span style="flex:1;text-align:left">Reindex</span>
    </button>
  </div>`;
}

async function memtraceRegisterProject(slug, path) {
  if (_memtraceRegisterInFlight.has(slug)) return;
  _memtraceRegisterInFlight.add(slug);
  renderMemtraceView();
  try {
    const res = await fetch('/api/memtrace/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, path }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Registration failed');
    showToast(`Registering ${slug || path}…`, 'info');
  } catch (err) {
    showToast(err?.message || 'Registration failed', 'error');
    _memtraceRegisterInFlight.delete(slug);
    renderMemtraceView();
  }
}

async function memtraceReindexProject(slug, path) {
  if (_memtraceRegisterInFlight.has(slug)) return;
  _memtraceRegisterInFlight.add(slug);
  renderMemtraceView();
  try {
    const res = await fetch('/api/memtrace/reindex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, path }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Reindex failed');
    if (data.deferred) {
      showToast(`Reindex for ${slug || path} deferred until the prompt queue is idle`, 'info');
    } else {
      showToast(`Reindexing ${slug || path}…`, 'info');
    }
  } catch (err) {
    showToast(err?.message || 'Reindex failed', 'error');
    _memtraceRegisterInFlight.delete(slug);
    renderMemtraceView();
  }
}

async function memtraceDismissProjectsRootNotice(event, noticeId) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const id = String(noticeId || _memtraceStatusData?.projectsRootNotice?.id || '').trim();
  if (!id) return;
  const previousNotice = _memtraceStatusData?.projectsRootNotice || null;
  _memtraceStatusData = { ..._memtraceStatusData, projectsRootNotice: null };
  _lastRenderHash = null;
  renderMemtraceView();
  try {
    const res = await fetch('/api/memtrace/projects-root-notice/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ noticeId: id }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Failed to dismiss notice');
    void _fetchMemtraceStatus();
  } catch (err) {
    _memtraceStatusData = { ..._memtraceStatusData, projectsRootNotice: previousNotice };
    _lastRenderHash = null;
    renderMemtraceView();
    showToast(err?.message || 'Failed to dismiss notice', 'error');
  }
}

function renderMemtraceView(body) {
  if (!body) body = document.getElementById('memtrace-drawer-body');
  if (!body) return;
  const drawer = document.getElementById('memtrace-drawer');
  if (!_memtraceStatusActivationStarted && drawer?.classList.contains('open')) {
    requestAnimationFrame(() => _activateMemtracePanelData());
  }
  if (state._memtraceEnabled === undefined) requestAnimationFrame(() => _initMemtraceEnabledState());
  const nextRenderHash = _memtraceRenderHash();
  if (!_memtraceUpdateInProgress && _lastRenderHash !== null && nextRenderHash === _lastRenderHash) return;
  _lastRenderHash = nextRenderHash;
  const s = _memtraceDisplayStats();
  const enabled = state._memtraceEnabled !== false;
  const repoId = _memtraceCurrentRepoId();
  const controlsDisabled = _memtraceOperationInProgress;
  const controlsTitle = _memtraceOperationInProgress ? 'Memtrace operation in progress' : '';
  const healthy = enabled && s.running && _memtracePendingTransition !== 'starting';
  const statusText = _memtracePendingTransition === 'starting' ? 'Starting' : s.label;
  const waitingForIdle = _memtraceEffectiveState() === 'waiting-for-idle';
  const waitingForIdleNotice = _memtraceStatusData.lastError || 'Waiting for queue idle — click Start now to override.';
  const tiles = _memtraceTilePresentation(_memtraceStatusData.tileData, _memtraceEffectiveState());
  const currentNodes = Number(_memtraceStatusData.currentProjectNodeCount || _memtraceStatusData.nodeCount || 0);
  const memory = healthy ? s.memory : '';
  const allTimeSavings = _memtraceStatusData.allTimeSavings;
  const sessionSavings = _memtraceStatusData.sessionSavings;
  const savingsAvailable = _memtraceStatusData.savingsAvailable === true && !!allTimeSavings;
  const savingsTitle = savingsAvailable
    ? (_memtraceStatusData.savingsScopeAvailable ? 'All-time and daemon-scoped data from the Memtrace session ledger.' : 'All-time data from the Memtrace session stats endpoint.')
    : (_memtraceStatusData.savingsError || 'Memtrace savings did not return data.');
  const savingsRows = savingsAvailable
    ? _memtraceSavingsRows(allTimeSavings, sessionSavings, _memtraceStatusData.savingsScopeAvailable)
    : `<div style="grid-column:1 / -1;display:flex;align-items:center;gap:7px;min-width:0;white-space:nowrap;font-size:11px;color:${MT.textDim}"><span title="${esc(savingsTitle)}">Memtrace savings unavailable</span></div>`;
  const versionLabel = s.version ? `v${String(s.version).replace(/^v/i, '')}` : null;
  const versionUpdateAvailable = versionLabel && _memtraceVersionInfo.updateAvailable === true;
  const versionTitle = versionUpdateAvailable
    ? `Memtrace ${versionLabel}; update available${_memtraceVersionInfo.latest ? ` to v${String(_memtraceVersionInfo.latest).replace(/^v/i, '')}` : ''}.`
    : (versionLabel ? 'Version reported by Memtrace health probe.' : '');
  const versionBadgeHtml = versionLabel
    ? `<span title="${esc(versionTitle)}" style="color:${MT.textMuted};font-family:${MT.mono};font-size:10px;background:${MT.surfaceLo};border:1px solid ${MT.border};padding:2px 7px;border-radius:999px;letter-spacing:.2px">${esc(versionLabel)}${versionUpdateAvailable ? `<span aria-label="Update available" style="color:${MT.amberHi};margin-left:4px">•</span>` : ''}</span>`
    : '';
  const diagnostic = _memtraceDiagnosticsStatus || { status: 'down', checkedAt: new Date().toISOString(), port: {}, daemon: {}, helpers: {}, recovery: {}, workspace: {}, killLogLines: [] };
  const staleValue = (value, staleAt) => {
    if (staleAt) return `${value || 'not recorded'} (stale as of ${_memtraceRelTime(staleAt)})`;
    return value || `not recorded (stale as of ${_memtraceRelTime(diagnostic.checkedAt)})`;
  };
  const portOwner = diagnostic.port?.ownerPid
    ? `PID ${diagnostic.port.ownerPid}${diagnostic.port.ownerProcessName ? ` (${diagnostic.port.ownerProcessName})` : ''}`
    : staleValue('No listener recorded', diagnostic.port?.staleAsOf || diagnostic.checkedAt);
  const daemonPid = diagnostic.daemon?.pid ? `PID ${diagnostic.daemon.pid}` : staleValue('No adopted PID recorded', diagnostic.checkedAt);
  const diagnosticsRows = [
    _mtKV('Daemon', staleValue(daemonPid, diagnostic.daemon?.staleAsOf)),
    _mtKV('Ownership', staleValue(diagnostic.daemon?.ownership, diagnostic.daemon?.staleAsOf)),
    _mtKV('Started', staleValue(diagnostic.daemon?.startedAt, diagnostic.daemon?.staleAsOf)),
    _mtKV('Uptime', staleValue(_memtraceFormatUptime(diagnostic.daemon?.uptimeSeconds), diagnostic.daemon?.staleAsOf)),
    _mtKV('Workspace', staleValue(diagnostic.workspace?.path, diagnostic.workspace?.staleAsOf)),
    _mtKV('Repo ID', staleValue(diagnostic.workspace?.repoId, diagnostic.workspace?.staleAsOf)),
    _mtKV('Port 3030', staleValue(diagnostic.port?.value, diagnostic.port?.staleAsOf), { color: diagnostic.status === 'down' ? MT.red : (diagnostic.status === 'warming' ? MT.yellow : MT.green) }),
    _mtKV('Port owner', portOwner, { dim: !diagnostic.port?.ownerPid }),
    _mtKV('Memtrace helpers', staleValue(String(Number(diagnostic.helpers?.count || 0)), diagnostic.helpers?.staleAsOf)),
    _mtKV('Recovery', staleValue(diagnostic.recovery?.state, diagnostic.recovery?.staleAsOf)),
  ].join('');
  const diagnosticsBody = `${diagnosticsRows}
    <div style="margin-top:8px;padding-top:9px;border-top:1px solid ${MT.border};font-size:11px;color:${MT.textMuted}">
      <div>${esc(staleValue(`Daemon status: ${diagnostic.status || 'down'}`, diagnostic.statusStaleAsOf))}</div>
      ${(diagnostic.killLogLines || []).length ? `<div style="margin-top:7px;color:${MT.textMuted}">Kill log: ${esc(diagnostic.killLogLines.slice(-3).join(' | '))}</div>` : ''}
    </div>
    `;
  const migrationHtml = _memtraceWorkspaceMigration?.importAvailable
    ? `<div style="border:1px solid ${MT.border};background:${MT.surfaceHi};border-radius:8px;padding:8px;font-size:11px;color:${MT.textMuted};display:flex;flex-direction:column;gap:7px;line-height:1.4;margin-top:8px">
        <span>Existing local Memtrace history was found. Copy it to the parent workspace before relying on multi-repo mode.</span>
        <button type="button" style="${MT.btnBase}${_memtraceOperationInProgress ? MT.disabled : ''}" onclick="memtraceImportLocalWorkspace()" ${_memtraceOperationInProgress ? 'disabled' : ''}>Import local history</button>
      </div>`
    : '';
  const projectsRootNotice = _memtraceStatusData?.projectsRootNotice || null;
  const projectsRootNoticeHtml = projectsRootNotice ? `
    <div style="border:1px solid var(--theme-longtail-6d9542195e);background:var(--theme-longtail-11c1f53dbc);border-radius:8px;padding:9px 10px;font-size:11px;color:${MT.amberHi};line-height:1.45;margin-top:8px">
      <div style="display:flex;align-items:flex-start;gap:7px">
        ${_mtIcon('warning', 15, MT.amberHi, 1)}
        <div style="min-width:0;flex:1">
          <div style="font-weight:750;color:${MT.textHi};margin-bottom:2px">Projects outside default root</div>
          <div>${esc(projectsRootNotice.message || 'Some registered projects are outside the default projects root.')}</div>
          <div style="margin-top:6px;color:${MT.textMuted};font-family:${MT.mono};overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(projectsRootNotice.projectsRoot || '')}">${esc(projectsRootNotice.projectsRoot || '')}</div>
          ${(projectsRootNotice.projects || []).length ? `<div style="margin-top:6px;display:flex;flex-direction:column;gap:3px">${projectsRootNotice.projects.map((project) => `<div style="display:flex;gap:6px;min-width:0"><span style="font-weight:700;color:${MT.textHi};flex-shrink:0">${esc(project.name || project.slug || 'project')}</span><span style="font-family:${MT.mono};color:${MT.textMuted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(project.path || '')}">${esc(project.path || '')}</span></div>`).join('')}${projectsRootNotice.hiddenCount ? `<div style="color:${MT.textMuted}">+${Number(projectsRootNotice.hiddenCount)} more</div>` : ''}</div>` : ''}
        </div>
        <button type="button" onclick="memtraceDismissProjectsRootNotice(event, '${esc(projectsRootNotice.id || '')}')" aria-label="Dismiss" title="Dismiss" style="border:0;background:transparent;color:${MT.amberHi};cursor:pointer;padding:1px;line-height:1;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;opacity:.85">
          ${_mtIcon('close', 14, MT.amberHi, 1)}
        </button>
      </div>
    </div>` : '';
  body.innerHTML = `
    <style>
      @keyframes memtraceFadeUp { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:translateY(0); } }
      #memtrace-drawer-body select:focus { outline:0; }
    </style>
    <div style="min-height:100%;box-sizing:border-box;background:${MT.bg};padding:14px 14px 18px;display:flex;flex-direction:column;gap:13px;font-family:${MT.sans};color:${MT.textHi}">
      <section style="${MT.card}padding:0;overflow:hidden">
        <div style="padding:13px 14px 12px">
          <div style="display:flex;align-items:center;gap:8px">
            <span id="memtrace-status-dot-main" style="width:8px;height:8px;border-radius:999px;background:${s.dot};box-shadow:0 0 6px ${s.dot};flex-shrink:0"></span>
            <span id="memtrace-status-label-main" style="color:${MT.textHi};font-size:13px;font-weight:600;letter-spacing:0">Memtrace</span>
            <span style="color:${MT.textMuted};font-size:12.5px">· ${esc(statusText)}</span>
            ${s.restartText}
            <span style="flex:1"></span>
            ${versionBadgeHtml}
          </div>
          <div id="memtrace-active-project" style="color:${MT.textMuted};font-size:11px;margin-top:3px;margin-left:16px">Code Intelligence</div>
          ${waitingForIdle ? `<div style="margin:8px 0 0 16px;color:${MT.amberHi};font-size:11px;line-height:1.45">${esc(waitingForIdleNotice)}</div>` : (_memtraceStatusData.statusNote ? `<div style="margin:8px 0 0 16px;color:${s.indexed ? MT.textMuted : MT.amberHi};font-size:11px;line-height:1.45">${esc(_memtraceStatusData.statusNote)}</div>` : '')}
          ${projectsRootNoticeHtml}
          ${versionUpdateAvailable && !_memtraceUpdateDisabled ? `<button type="button" onclick="memtraceConfirmUpdate()" style="margin:9px 0 0 16px;border:1px solid ${MT.amber};background:${MT.amber};color:var(--parchment-surface);font-size:11px;font-weight:600;padding:5px 9px;border-radius:7px;cursor:pointer">Update available</button>` : ''}
        </div>
        <div style="border-top:1px solid ${MT.border};padding:13px 14px;display:grid;grid-template-columns:1fr 1fr;row-gap:14px;column-gap:12px">
          ${_mtStat(tiles.nodes, 'nodes', { mono: true, dim: tiles.stale, title: tiles.title })}
          ${_mtStat(tiles.edges, 'edges', { mono: true, dim: tiles.stale, title: tiles.title })}
          <div>
            <div id="memtrace-last-time" title="${esc(tiles.title)}" style="font-size:23px;font-weight:700;line-height:1;letter-spacing:0;color:${tiles.stale ? MT.textDim : MT.textHi};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${tiles.lastIndexedAt ? esc(_memtraceRelTime(tiles.lastIndexedAt)) : esc(tiles.nodes)}</div>
            <div style="color:${MT.textMuted};font-size:10.5px;margin-top:5px;letter-spacing:.2px">graph freshness</div>
          </div>
          ${_mtStat(memory, 'memory', { mono: healthy, dim: !healthy })}
        </div>
        <div title="${esc(savingsTitle)}" style="border-top:1px solid ${MT.border};padding:10px 14px;display:flex;align-items:center;gap:7px">
          ${savingsRows}
        </div>
        <div style="border-top:1px solid ${MT.border};padding:9px 14px;display:flex;align-items:center;gap:6px;background:${MT.surfaceHi};border-radius:0 0 10px 10px;min-width:0">
          ${_mtIcon('folder_open', 13, MT.amberHi)}
          <span style="color:${MT.textMuted};font-size:11px">Current project</span>
          <span style="color:${MT.textHi};font-size:11.5px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${s.currentProjectLine}</span>
          <span style="color:${MT.textDim};font-size:10.5px;font-family:${MT.mono};white-space:nowrap">${esc(currentNodes.toLocaleString())} nodes</span>
        </div>
      </section>

      ${_mtCard(`
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px">
          <div>
            ${_mtSectionLabel('Controls', false)}
            <div style="color:${MT.textMuted};font-size:11px;margin-top:4px">Daemon and code intelligence controls</div>
          </div>
          <button type="button" onclick="memtraceToggleEnabled()" ${s.disabled} title="${esc(controlsTitle)}" style="display:inline-flex;align-items:center;gap:6px;background:${MT.amber};border:1px solid ${MT.amber};color:var(--parchment-surface);border-radius:7px;padding:5px 10px;font-family:inherit;font-size:11.5px;font-weight:500;white-space:nowrap;cursor:${s.disabled ? 'not-allowed' : 'pointer'};${s.disabled ? MT.disabled : ''}">
            ${s.buttonIcon ? _mtIcon(s.buttonIcon, 13, (globalThis.orbitThemeColor?.('--parchment-surface') ?? '#ffffff')) : ''}${s.buttonLabel}
          </button>
        </div>
        ${_mtCheckRow({ id: 'memtrace-sidebar-master-toggle', checked: enabled, disabled: controlsDisabled, onchange: 'memtraceSidebarSetMaster(this.checked)', label: 'Enable Memtrace', desc: 'Synced with the controls above.', first: true })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-auto-update-toggle', checked: _orbitMemtraceAutoUpdateEnabled === true, disabled: _orbitMemtraceAutoUpdateEnabled !== true && !_memtraceAutoUpdateSignalsAvailable(), onchange: 'memtraceSidebarSetAutoUpdate(this.checked)', label: 'Auto-update Memtrace', desc: _orbitMemtraceAutoUpdateEnabled === true ? (_memtraceVersionInfo.checked && !_memtraceVersionInfo.updateAvailable ? 'Auto-update is on. No stable update is available; this is healthy.' : 'Auto-update is on. You can turn it off at any time.') : _memtraceAutoUpdateDisabledReason(), title: _orbitMemtraceAutoUpdateEnabled === true ? 'Turn off auto-update' : _memtraceAutoUpdateDisabledReason() })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-auto-restart-toggle', checked: _memtraceStatusData.memtraceAutoRestart !== false, disabled: false, onchange: 'memtraceSidebarSetAutoRestart(this.checked)', label: 'Restart search if stuck', desc: 'Restarts after three failed capability probes; limited to twice per six hours.', title: 'ORBIT_MEMTRACE_AUTO_RESTART=0 disables this regardless of the setting.' })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-governance-intake-toggle', checked: _memtraceStatusData.memtraceGovernanceIntakeEnabled !== false, disabled: !enabled, onchange: 'memtraceSidebarSetGovernanceIntake(this.checked)', label: 'Governance intake', desc: 'Preview managed project rules in Cortex after meaningful changes, while the queue is idle.' })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-code-impact-toggle', checked: _orbitCodeImpactCheckEnabled, disabled: _memtraceOperationInProgress || _orbitMemtracePreflightEnvOverride, onchange: 'memtraceSidebarSetCodeImpactCheck(this.checked)', label: 'Code Impact Check', desc: _orbitMemtracePreflightEnvOverride ? 'Disabled - env var override active' : (_orbitCodeImpactCheckEnabled ? 'Blast radius analysis on every approval' : 'Disabled - no API calls fired on approval') })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-parallel-guard-toggle', checked: _orbitBlastRadiusGuardEnabled, disabled: _memtraceOperationInProgress || !enabled || _orbitMemtracePreflightEnvOverride, onchange: 'memtraceSidebarSetBlastRadiusGuard(this.checked)', label: 'Parallel Guard', desc: 'Block spawns when blast radius overlaps a running prompt', title: !enabled || _orbitMemtracePreflightEnvOverride ? 'Requires Memtrace' : '' })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-fleet-observer-toggle', checked: _orbitMemtraceFleetObserverEnabled, disabled: _memtraceOperationInProgress || !_orbitMemtraceFleetObserverAvailable, onchange: 'memtraceSidebarSetFleetObserver(this.checked)', label: 'Fleet log', desc: 'Record intents/episodes and surface conflicts', title: _orbitMemtraceFleetObserverAvailable ? 'Observation only — never gates or blocks work' : 'Silently off while Memtrace is unavailable' })}
        ${_mtCheckRow({ id: 'memtrace-sidebar-cpu-governor-toggle', checked: _orbitMemtraceCpuGovernorEnabled !== false, disabled: _memtraceOperationInProgress, onchange: 'memtraceSidebarSetCpuGovernor(this.checked)', label: 'CPU governor', desc: 'Throttle background indexing to protect foreground apps; indexing runs slower. Applies on next Memtrace restart.' })}
        ${_memtraceLimitsHtml()}
        ${_mtCheckRow({ id: 'memtrace-sidebar-desktop-receipts-toggle', checked: _orbitMemtraceDesktopReceiptsEnabled === true, disabled: _memtraceOperationInProgress, onchange: 'memtraceSidebarSetDesktopReceipts(this.checked)', label: 'Desktop receipts', desc: 'Native notifications for agent lookups' })}
        <div style="margin-top:12px;padding-top:13px;border-top:1px solid ${MT.border}">
          <div style="font-size:12px;font-weight:600;color:${MT.text}">Rail mode</div>
          <div style="color:${MT.textMuted};font-size:11px;margin:3px 0 8px;line-height:1.45">Intercept agent code searches and answer from graph</div>
          ${_mtSelect({
            id: 'memtrace-sidebar-rail-mode-select',
            value: _orbitMemtraceRailMode || 'nudge',
            onchange: 'memtraceSidebarSetRailMode(this.value)',
            disabled: _memtraceOperationInProgress,
            options: [
              { value: 'off', label: 'Off' },
              { value: 'nudge', label: 'Nudge' },
              { value: 'rail', label: 'Replace' },
              { value: 'strict', label: 'Strict' },
            ],
          })}
          <div id="memtrace-sidebar-rail-mode-desc" style="color:${MT.textDim};font-size:10.5px;margin-top:7px;font-style:italic;line-height:1.45">${esc(_memtraceRailModeDescription(_orbitMemtraceRailMode || 'nudge'))}</div>
        </div>
      `)}

      ${_memtraceQuarantineBannerHtml()}
      ${_memtraceSetupBannerHtml(s)}

      ${_mtCard(`
        ${_mtSectionLabel('Projects', false, 'margin-bottom:10px')}
        ${_memtraceWorkspaceSelectionHtml()}
        ${_memtraceProjectsListHtml()}
      `)}

      ${_mtCard(`
        ${_mtSectionLabel('Quick Actions', false, 'margin-bottom:10px')}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          ${_memtraceRenderQuickActionButton({
            action: 'reindex',
            label: 'Reindex',
            icon: 'sync',
            title: 'Scan all your projects and rebuild the code knowledge graph. Run this after adding new repos or when topology looks incomplete.',
            ariaLabel: 'Reindex Memtrace',
          })}
          ${_memtraceRenderQuickActionButton({
            action: 'clear-history',
            label: 'Clear History',
            icon: 'history',
            title: 'Delete old memory snapshots that Memtrace took of your code over time. Frees up space but removes history. Requires a daemon restart.',
            ariaLabel: 'Clear Memtrace history',
          })}
          ${_memtraceRenderQuickActionButton({
            action: 'remove-orphans',
            label: 'Remove Orphaned',
            icon: 'cleaning_services',
            title: 'Remove leftover index records from files that no longer exist. Cleans up the graph after deleting or renaming a lot of files. Requires a daemon restart.',
            ariaLabel: 'Remove orphaned Memtrace records',
          })}
          ${_memtraceRenderRecoveryButton()}
          ${_memtraceRenderQuickActionButton({
            action: 'reset-db',
            label: 'Reset Database',
            icon: 'delete_forever',
            title: 'Completely wipe the local knowledge graph and all saved embeddings. You will need to run a full reindex afterward. Requires a daemon restart.',
            ariaLabel: 'Reset Memtrace database',
          })}
          ${_memtraceRenderRestartButton()}
        </div>
        <div style="margin-top:8px;color:${MT.textMuted};font-size:10.8px;line-height:1.4">Stops stuck Memtrace-owned processes and clears stale runtime locks. Index data is preserved.</div>
        <div style="margin-top:4px;color:${_memtraceRecoveryDiagnostics?.recoverable ? MT.amberHi : MT.textDim};font-size:10.8px;line-height:1.4">${esc(_memtraceRecoveryStatusText(_memtraceRecoveryDiagnostics))}</div>
        <div style="display:flex;justify-content:center;margin-top:12px">
          <button type="button" onclick="enterMemtraceMode()" ${controlsDisabled ? 'disabled' : ''} style="display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:${MT.amberHi};font-family:inherit;font-size:12px;font-weight:600;cursor:${controlsDisabled ? 'not-allowed' : 'pointer'};${controlsDisabled ? MT.disabled : ''}">Open full view ${_mtIcon('arrow_forward', 14, MT.amberHi)}</button>
        </div>
      `)}

      ${_mtCollapsible({
        title: 'Diagnostics',
        open: _memtraceDiagnosticsOpen,
        toggle: 'memtraceToggleDiagnostics()',
        right: `${_mtIconButton({ icon: 'more_vert', onclick: 'memtraceToggleDiagnosticsMenu()', title: 'Diagnostics options', disabled: controlsDisabled })}
          <div class="memtrace-diagnostics-menu" style="${_memtraceDiagnosticsMenuOpen ? 'display:flex' : 'display:none'}">
            <button type="button" onclick="memtraceManualUpdateCheck()" ${controlsDisabled || _memtraceUpdateDisabled ? 'disabled' : ''} title="${_memtraceUpdateDisabled ? 'Update disabled until Memtrace is manually repaired.' : ''}">Check for updates</button>
          </div>`,
        body: diagnosticsBody,
      })}

      ${_mtCollapsible({
        title: 'Daemon Output',
        open: _memtraceOutputOpen,
        toggle: 'memtraceToggleDaemonOutput()',
        dense: true,
        right: _mtIconButton({ icon: _memtraceOutputCopyFlash ? 'check' : 'content_copy', onclick: 'memtraceCopyDaemonOutput()', title: _memtraceOutputCopyFlash ? 'Copied!' : 'Copy daemon output', disabled: !_memtraceOutputLines.length }),
        body: `<div id="memtrace-daemon-output-container"></div>`,
      })}
      </div>
    `;
  _startMemtraceRelTime();
  if (_memtraceOutputOpen) {
    _memtraceUpdateDaemonOutputDOM();
    if (!_memtraceOutputLines.length && !_memtraceOutputPollTimer) void _memtraceFetchDaemonOutput();
    _memtraceStartOutputPoller();
    requestAnimationFrame(_memtraceBindOutputScroll);
  }
}

function _applyMemtraceStatus(data) {
  const oldState = _memtraceStatusData.state || 'offline';
  const newState = data?.state || 'offline';
  if (oldState === 'offline' && (newState === 'initializing' || newState === 'connecting' || newState === 'starting')) {
    _memtraceLastRenderedOutputHash = null;
  }
  const wasRunning = _memtraceIsRunningState(_memtraceStatusData.state) && _memtraceStatusData.state !== 'starting';
  _memtraceStatusData = { ..._memtraceStatusData, ...data };
  if (newState === 'indexed' || newState === 'online') {
    _memtraceUpdateDisabled = false;
  }
  const isRunning = _memtraceIsRunningState(_memtraceStatusData.state) && _memtraceStatusData.state !== 'starting';
  if (!isRunning && wasRunning && data?.lastError === 'Unexpected exit') {
    const key = `${data.lastError}:${data.lastPollAt || ''}`;
    if (_memtraceStartToastKey !== key) {
      _memtraceStartToastKey = key;
      showToast('Unexpected exit', 'error');
    }
  }
  _memtraceClearPendingIfStable(_memtraceStatusData.state);
  if (Date.now() - _memtraceProjectsLastFetchAt > 15_000) {
    void _memtraceFetchProjectsIndexList();
  }
  const navDot = document.getElementById('nav-memtrace-dot');
  if (navDot) {
    navDot.style.background = _memtraceStateDotColor(_memtraceEffectiveState());
  } else {
    console.debug('[memtrace] nav dot not in DOM yet; skip color update');
  }
  _memtraceRefreshPendingModal();
  const drawer = document.getElementById('memtrace-drawer');
  if (drawer?.classList.contains('open')) renderMemtraceView();
  if (_memtraceModeActive) {
    _memtraceUpdateModeHeader();
    const wrap = document.getElementById('memtrace-frame-wrap');
    if (!isRunning) _memtraceFrameOnline = false;
    _memtraceMountFrame(wrap, isRunning && !wasRunning);
  }
}

function _updateMemtraceNavVisibility() {
  const btn = document.getElementById('nav-memtrace');
  if (btn) btn.style.display = '';
}

async function _fetchMemtraceStatus() {
  try {
    const supplementalLoads = Promise.allSettled([_memtraceLoadDbSizeInfo(), _memtraceLoadCleanupTools()])
      .then(() => {
        if (typeof document === 'undefined') return;
        const drawer = document.getElementById('memtrace-drawer');
        if (drawer?.classList.contains('open')) renderMemtraceView();
      });
    void supplementalLoads;
    const [, diagnosticsStatus, mainStatus] = await Promise.all([
      _memtraceLoadConfig(),
      _memtraceLoadDiagnosticsStatus(),
      _memtraceLoadMainProcessStatus(),
    ]);
    if (!_memtraceConfigured(diagnosticsStatus)) {
      _applyMemtraceStatus({
        state: 'offline',
        statusNote: 'Memtrace is disabled or not configured.',
        tileData: _memtraceUnavailableTileData('offline', 'Memtrace is disabled or not configured.'),
      });
      return;
    }
    const baseUrl = window.MEMTRACE_BASE_URL || 'http://127.0.0.1:3030';
    // /api/repos is deliberately started before the health probe. Health can block
    // during an embed backfill, but repository totals remain the shared source for
    // both the summary tiles and Projects section.
    const reposPromise = _memtraceFetchJson(new URL('/api/repos', baseUrl).toString(), 2500);
    _memtraceProjectsLastFetchAt = Date.now();
    const sessionStatsPromise = _memtraceFetchJson(new URL('/api/memtrace/savings', window.location.origin).toString(), 2500)
      .then((data) => data || _memtraceFetchJson(new URL('/api/session/stats', baseUrl).toString(), 2500));
    const mainStatusVersion = _memtraceIsRunningState(mainStatus?.state) && typeof mainStatus?.version === 'string'
      ? mainStatus.version.trim()
      : '';
    const health = diagnosticsStatus?.status !== 'down'
      ? { service: 'memtrace', version: mainStatusVersion || null }
      : null;
    if (!health) {
      const [reposResult, sessionStatsResult] = await Promise.allSettled([reposPromise, sessionStatsPromise]);
      const repos = reposResult.status === 'fulfilled'
        ? (Array.isArray(reposResult.value) ? reposResult.value : (Array.isArray(reposResult.value?.repos) ? reposResult.value.repos : []))
        : null;
      const fallback = await _memtraceLoadMainProcessStatus();
      const reposCause = repos ? 'Health probe timed out; repository totals remain live.' : 'Repository totals could not be checked because /api/repos timed out.';
      const tileData = repos ? _memtraceLiveTileData(repos) : _memtraceUnavailableTileData(fallback?.state, reposCause);
      if (repos) _memtraceSetProjectsIndexList(repos, baseUrl);
      _memtraceRecordPoll(false, 'timeout');
      const missed = _memtraceStatusAfterHealthMiss(fallback, 'timeout');
      const savings = sessionStatsResult.status === 'fulfilled' ? _memtraceNormalizeSavingsResponse(sessionStatsResult.value) : { allTime: null, session: null, sessionScopeAvailable: false };
      _applyMemtraceStatus({
        ...missed,
        tileData,
        lastIndexedAt: tileData.values?.lastIndexedAt || null,
        allTimeSavings: savings.allTime,
        sessionSavings: savings.session,
        savingsScopeAvailable: savings.sessionScopeAvailable,
        savingsAvailable: !!savings.allTime,
        savingsError: sessionStatsResult.status === 'fulfilled' ? null : 'Session stats probe timed out.',
        versionError: 'Health probe timed out before Memtrace reported a version.',
      });
      return;
    }

    const activeSlug = _memtraceCurrentProjectSlug();
    const stateUrl = new URL('/api/memtrace/state', window.location.origin).toString();
    const [stateData, sessionStatsResult] = await Promise.all([
      _memtraceFetchJson(stateUrl, 2500),
      sessionStatsPromise.catch(() => null),
    ]);
    // Health succeeded — daemon is online. stateData failure only affects per-project info.
    _memtraceRecordPoll(true);
    const reposData = await reposPromise.catch(() => null);
    const repos = _memtraceNormalizeRepos(reposData || stateData);
    const tileData = reposData ? _memtraceLiveTileData(repos) : _memtraceUnavailableTileData('indexing', 'Repository totals probe timed out.');
    if (reposData) _memtraceSetProjectsIndexList(repos, baseUrl);
    if (repos.length > 0) {
      await _memtracePopulateRepoBindings(repos, { activeSlug });
    } else if (activeSlug) {
      await _memtracePopulateRepoBindings(_memtraceRepoCache.repos || [], { activeSlug, onlyActive: true });
    }

    // Global totals — sum across all known repos
    const globalNodeCount = repos.reduce((sum, r) => sum + (Number(r?.nodeCount ?? r?.nodes ?? 0) || 0), 0);
    const globalEdgeCount = repos.reduce((sum, r) => sum + (Number(r?.edgeCount ?? r?.edges ?? 0) || 0), 0);

    // Current project repo lookup
    const activeRepoId = _memtraceProjectRepoId(activeSlug);
    const activeProjectConfig = _memtraceCurrentProjectStatus();
    let currentProjectRepo = activeRepoId ? repos.find((r) => {
      const id = String(activeRepoId).toLowerCase();
      return [r?.repo_id, r?.repoId, r?.id, r?.name, r?.display_name, r?.displayName, r?.slug]
        .filter(Boolean).map(v => String(v).toLowerCase()).includes(id);
    }) || null : null;
    if (!currentProjectRepo && activeProjectConfig?.path) {
      currentProjectRepo = repos.find((r) => _memtraceRepoMatchesProject(r, activeProjectConfig)) || null;
    }
    currentProjectRepo = await _memtraceAttachRepoProbeEvidence(baseUrl, currentProjectRepo);
    const currentProjectName = currentProjectRepo
      ? (currentProjectRepo.display_name || currentProjectRepo.displayName || currentProjectRepo.repo_id || activeRepoId)
      : activeRepoId;
    const currentProjectStats = _memtraceRepoStats(currentProjectRepo);
    const currentProjectNodeCount = currentProjectStats.nodeCount;

    const repoId = stateData
      ? (typeof stateData?.repo_id === 'string' && stateData.repo_id.trim()
          ? stateData.repo_id.trim()
          : _memtraceProjectRepoId(activeSlug))
      : activeRepoId;
    const repoRecord = currentProjectRepo || (stateData ? _memtraceSelectRepoRecord(stateData, repoId, activeSlug) : null);
    const savings = _memtraceNormalizeSavingsResponse(sessionStatsResult);
    const extracted = _memtraceDeriveProjectIndexStatus({
      stateData: stateData || {},
      repo: repoRecord || currentProjectRepo,
      proj: activeProjectConfig,
      activeSlug,
      repoId,
      currentProjectRepo,
    });
    const next = _memtraceApplySpawnEnvDegradation({ ...extracted, projectsRoot: stateData?.projectsRoot || null, projectsRootNotice: stateData?.projectsRootNotice || null, allTimeSavings: savings.allTime, sessionSavings: savings.session, savingsScopeAvailable: savings.sessionScopeAvailable, savingsAvailable: !!savings.allTime, savingsError: sessionStatsResult ? null : 'Session stats probe timed out.', tileData, lastIndexedAt: extracted.repositoryFreshness?.graphHeadAt || tileData.values?.lastIndexedAt || null, globalNodeCount, globalEdgeCount, currentProjectNodeCount, currentProjectName, spawnEnv: stateData?.spawnEnv || null, memtraceDegraded: stateData?.memtraceDegraded === true });
    next.version = typeof health?.version === 'string' && health.version.trim() ? health.version.trim() : null;
    next.versionError = next.version ? null : 'Health probe returned no Memtrace version.';
    void _memtraceMaybeCheckNpmUpdate(next.version);

    _applyMemtraceStatus(next);

    if (repoId) {
      const nodesUrl = new URL('/api/graph/nodes', baseUrl);
      nodesUrl.searchParams.set('repo_id', repoId);
      const edgesUrl = new URL('/api/graph/edges', baseUrl);
      edgesUrl.searchParams.set('repo_id', repoId);

      const [nodesData, edgesData] = await Promise.all([
        _memtraceFetchJson(nodesUrl.toString(), 5000),
        _memtraceFetchJson(edgesUrl.toString(), 5000),
      ]);

      const perProjectNodes = Array.isArray(nodesData?.nodes) ? nodesData.nodes.length : next.nodeCount;
      const perProjectEdges = Array.isArray(edgesData?.edges) ? edgesData.edges.length : next.edgeCount;
      const hasFreshnessState = _memtraceIsFreshnessState(next.state);
      const refined = {
        ...next,
        state: hasFreshnessState ? next.state : (perProjectNodes > 0 || _memtraceRepoProbeEvidence(repoRecord || currentProjectRepo)?.searchable ? 'indexed' : next.state),
        statusNote: hasFreshnessState ? next.statusNote : (perProjectNodes > 0 || _memtraceRepoProbeEvidence(repoRecord || currentProjectRepo)?.searchable ? null : next.statusNote),
        nodeCount: perProjectNodes,
        edgeCount: perProjectEdges,
        globalNodeCount: globalNodeCount || perProjectNodes,
        globalEdgeCount: globalEdgeCount || perProjectEdges,
        currentProjectNodeCount: perProjectNodes,
      };
      _memtraceStatusData = refined;
      _applyMemtraceStatus(refined);
    } else {
      _memtraceStatusData = next;
      _applyMemtraceStatus(next);
    }
  } catch (err) {
    const reason = err?.message || 'error';
    _memtraceRecordPoll(false, reason);
    const fallback = await _memtraceLoadMainProcessStatus();
    _applyMemtraceStatus({
      ..._memtraceStatusAfterHealthMiss(fallback, reason),
      tileData: _memtraceUnavailableTileData(fallback?.state, `Repository totals could not be checked: ${reason}`),
      savingsAvailable: false,
      savingsError: `Session stats could not be checked: ${reason}`,
      versionError: `Version could not be checked: ${reason}`,
    });
  }
}

async function _initMemtraceStatus() {
  _memtraceStatusLoaded = false;
  await _fetchMemtraceStatus();
  _memtraceStatusLoaded = true;
  if (_memtraceStatusPollTimer) clearInterval(_memtraceStatusPollTimer);
  _memtraceStatusPollTimer = null;
  // Only poll when Memtrace is enabled. Previously this ran every 30s for the life
  // of the session regardless of the on/off toggle — the user's pre-toggle state
  // was effectively the only thing the toggle controlled.
  _startMemtraceStatusPollerIfEnabled();
}

function _startMemtraceStatusPollerIfEnabled() {
  if (state._memtraceEnabled === false) return;
  if (_memtraceStatusPollTimer) return;
  // Intentional 60s renderer poll cadence; this is not a regression from the older 30s interval.
  const interval = Number(_memtraceDbSizeInfo?.intervalMs || 60_000) || 60_000;
  _memtraceStatusPollTimer = setInterval(() => {
    const drawer = document.getElementById('memtrace-drawer');
    if (document.hidden || !drawer?.classList.contains('open')) return;
    void _fetchMemtraceStatus();
  }, interval);
}

function _stopMemtraceStatusPoller() {
  if (_memtraceStatusPollTimer) {
    clearInterval(_memtraceStatusPollTimer);
    _memtraceStatusPollTimer = null;
  }
}

function _activateMemtracePanelData() {
  if (_memtraceStatusActivationStarted) return;
  _memtraceStatusActivationStarted = true;
  void _initMemtraceStatus();
  void _memtraceLoadDesktopReceiptsRealState();
  void _memtraceLoadLimits();
}

// ── Public entry point ──────────────────────────────────────────
// Single bootstrap for the Memtrace sidebar. Behaviour-equivalent to the former
// inline bootstrap in dashboard.html (guarded one-shot status init). The drawer
// itself renders into #memtrace-drawer-body via the existing sidebar-drawer
// dispatch (renderMemtraceView) and re-renders from _applyMemtraceStatus while
// open, so no separate mount is required. `container` and `ipcRenderer` are
// accepted for API compatibility; this panel uses the bridge/store/fetch transport
// described in the header and does not read either argument.
function initMemtracePanel(container, ipcRenderer) {
  if (_memtraceStatusBootstrapStarted) return;
  _memtraceStatusBootstrapStarted = true;
  if (window.orbit?.memtrace?.onStatusChanged) {
    window.orbit.memtrace.onStatusChanged((status) => {
      const next = _memtraceApplySpawnEnvDegradation(status);
      if (next?.memtraceDegraded || _memtraceStatusData?.memtraceDegraded) {
        _applyMemtraceStatus({ ..._memtraceStatusData, ...next });
      }
    });
  }
  // The sidebar exists in every dashboard renderer, but its diagnostics fan
  // out into several server and daemon probes. Keep that work dormant until
  // the operator opens the drawer; the main-process status event still keeps
  // the lightweight navigation indicator current.
  const drawer = document.getElementById('memtrace-drawer');
  if (drawer?.classList.contains('open')) _activateMemtracePanelData();
  if (typeof _sseRouter !== 'undefined' && _sseRouter?.on) {
    _sseRouter.on('memtrace-registration-progress', (evt) => {
      const slug = evt?.slug || '';
      const phase = evt?.phase || '';
      if (phase === 'complete') {
        _memtraceRegisterInFlight.delete(slug);
        _memtraceProjectsLastFetchAt = 0;
        void _memtraceFetchProjectsIndexList();
        showToast(`${slug || 'Project'} registered with Memtrace`, 'success');
      } else if (phase === 'error') {
        _memtraceRegisterInFlight.delete(slug);
        showToast(evt?.error || `Registration failed for ${slug}`, 'error');
        renderMemtraceView();
      }
    });
    _sseRouter.on('memtrace-reindex-progress', (evt) => {
      const slug = evt?.slug || '';
      const phase = evt?.phase || '';
      if (phase === 'complete') {
        _memtraceRegisterInFlight.delete(slug);
        _memtraceProjectsLastFetchAt = 0;
        void _memtraceFetchProjectsIndexList();
        showToast(`${slug || 'Project'} reindexed with Memtrace`, 'success');
      } else if (phase === 'error') {
        _memtraceRegisterInFlight.delete(slug);
        showToast(evt?.error || `Reindex failed for ${slug}`, 'error');
        renderMemtraceView();
      }
    });
  }
}
window.initMemtracePanel = initMemtracePanel;
