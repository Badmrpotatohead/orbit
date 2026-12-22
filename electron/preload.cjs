// Orbit — Electron preload script (CommonJS)
// contextBridge.exposeInMainWorld requires CJS in ESM projects.
// Exposes window.orbit to the renderer (dashboard.html loaded from localhost).

const { contextBridge, ipcRenderer: controllerIpcRenderer } = require('electron');

// Native IPC controls this desktop only. HTTP workspace operations have their
// own authenticated target routing; never let a native fallback cross that
// boundary. Keep this inline: sandboxed preloads cannot require local modules.
function readWorkspaceNativeBinding() {
  try {
    const selected = JSON.parse(localStorage.getItem('orbit.selected-workspace.v1') || 'null');
    return {
      nodeId: String(selected?.nodeId || ''),
      nodeLabel: String(selected?.nodeLabel || selected?.nodeId || 'Selected workspace'),
      localNodeId: String(localStorage.getItem('orbit.local-node-id.v1') || ''),
    };
  } catch { return { nodeId: '', nodeLabel: '', localNodeId: '', unavailable: true }; }
}
const workspaceNativeDocumentBinding = readWorkspaceNativeBinding();
const workspaceControllerChannels = new Set([
  'sentry:get-config-sync', 'workspace:request', 'window-minimize', 'window-maximize', 'window-close',
  'window:is-full-screen', 'window:full-screen-changed', 'window:operator-visibility-changed',
  'app:devtools', 'dashboard:interactive', 'perf:journey', 'orbit:focus-cycle',
  'orbit:focus-cycle-stage', 'orbit:dashboardReady', 'window:apolloFrame',
  'get-window-screen-position', 'open-panel', 'notify:os',
  'server:reconnecting', 'server:reconnected', 'server:stateChanged', 'server:getState', 'server:failure-details',
  'orbit:startupProgress', 'orbit:startupNavigating', 'orbit:startupNavigationRetrying',
  'orbit:startupNavigationFailed', 'orbit:getStartupGraceInfo', 'startup:copy-diagnostics',
  'hotkeys:getConfig', 'hotkeys:getDefaults', 'hotkeys:rebind', 'hotkeys:restoreDefaults',
  // Account identity and relay connection state belong to this controller.
  'sivants:getAccount', 'sivants:listApiKeys', 'sivants:getNodeConfig',
  'sivants:getRelayStatus', 'sivants:listNodes', 'sivants:relayStatus',
  'sivants:nodesUpdate', 'sivants:auth-complete', 'sivants:auth-failed',
  'sivants:getLaunchSignInState', 'sivants:getSignInCapabilities',
  'sivants:startGoogleSignIn', 'sivants:startGithubSignIn',
  'sivants:cancelGoogleSignIn', 'sivants:cancelGithubSignIn',
  'sivants:login', 'sivants:register', 'sivants:loginWithToken',
  'sivants:reconnectAccount', 'sivants:logout', 'sivants:acceptTerms',
  'sivants:generateApiKey', 'sivants:revokeApiKey', 'sivants:setPrimaryNode',
  'sivants:renameNode', 'sivants:removeNode', 'sivants:getNodeMcpStatus',
  'sivants:localMcpStatus', 'sivants:listMcpTokens', 'sivants:issueMcpToken',
  'sivants:revokeMcpToken', 'sivants:getProvisioningError',
  'sivants:retryProvisioning', 'sivants:dismissProvisioningError',
  'sivants:grantSubscriptionStatus',
  'browser:panel-opened', 'browser:panel-closed',
  'triage:get-state', 'triage:show', 'triage:hide', 'triage:navigate', 'triage:state',
]);
function workspaceNativeRefusal(channel, args = []) {
  if (workspaceControllerChannels.has(channel)) return null;
  const current = readWorkspaceNativeBinding();
  const documentBinding = workspaceNativeDocumentBinding;
  if (current.unavailable || documentBinding.unavailable) {
    const error = new Error('Workspace selection is unavailable. Reload Orbit before using a native action.');
    error.code = 'workspace_selection_unavailable';
    return error;
  }
  const boundId = documentBinding.nodeId || current.localNodeId;
  const selectionChanged = current.nodeId && boundId && current.nodeId !== boundId;
  const remote = documentBinding.nodeId
    && (!current.localNodeId || documentBinding.nodeId !== current.localNodeId);
  if (!selectionChanged && !remote) return null;
  if (!selectionChanged && channel === 'shell:openExternal') {
    try {
      const url = new URL(String(args[0] || ''));
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      const loopback = host === 'localhost' || host.endsWith('.localhost')
        || host === '::1' || host === '::' || host === '0.0.0.0' || /^127\./.test(host)
        || /^::ffff:(?:7f[0-9a-f]{2}:|127\.)/.test(host);
      if (['https:', 'http:'].includes(url.protocol) && !loopback) return null;
    } catch { /* Unsupported URLs must not reach the controller shell. */ }
  }
  const error = new Error(selectionChanged
    ? 'Workspace changed. Wait for the selected workspace to finish loading.'
    : `${documentBinding.nodeLabel}: this native action is unavailable remotely. Switch to this computer to use it.`);
  error.code = selectionChanged ? 'workspace_selection_changed' : 'workspace_native_unavailable';
  return error;
}
const workspaceNativeListeners = new WeakMap();
function workspaceNativeSubscribe(method, channel, listener) {
  const guarded = (...args) => {
    if (!workspaceNativeRefusal(channel)) listener(...args);
  };
  let channels = workspaceNativeListeners.get(listener);
  if (!channels) { channels = new Map(); workspaceNativeListeners.set(listener, channels); }
  channels.set(channel, guarded);
  return controllerIpcRenderer[method](channel, guarded);
}
const ipcRenderer = {
  invoke(channel, ...args) {
    const error = workspaceNativeRefusal(channel, args);
    return error ? Promise.reject(error) : controllerIpcRenderer.invoke(channel, ...args);
  },
  send(channel, ...args) {
    const error = workspaceNativeRefusal(channel, args);
    if (error) throw error;
    return controllerIpcRenderer.send(channel, ...args);
  },
  sendSync(channel, ...args) {
    const error = workspaceNativeRefusal(channel, args);
    if (error) throw error;
    return controllerIpcRenderer.sendSync(channel, ...args);
  },
  on: (channel, listener) => workspaceNativeSubscribe('on', channel, listener),
  once: (channel, listener) => workspaceNativeSubscribe('once', channel, listener),
  removeListener(channel, listener) {
    const guarded = workspaceNativeListeners.get(listener)?.get(channel) || listener;
    workspaceNativeListeners.get(listener)?.delete(channel);
    return controllerIpcRenderer.removeListener(channel, guarded);
  },
  removeAllListeners: (channel) => controllerIpcRenderer.removeAllListeners(channel),
};

function getArgValue(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.find((item) => typeof item === 'string' && item.startsWith(prefix));
  const value = arg ? arg.slice(prefix.length) : '';
  return value || 'unknown';
}

const ORBIT_VERSION = getArgValue('orbit-version');

const ORBIT_NODE_NAME = getArgValue('orbit-node-name');
const ORBIT_BOOT_ID = getArgValue('orbit-boot-id');

let ORBIT_SENTRY_CONFIG = { dsn: '', environment: 'development', release: ORBIT_VERSION, enabled: false };
try {
  ORBIT_SENTRY_CONFIG = ipcRenderer.sendSync('sentry:get-config-sync') || ORBIT_SENTRY_CONFIG;
} catch { /* Sentry config is optional */ }

contextBridge.exposeInMainWorld('__ORBIT_SENTRY_CONFIG__', ORBIT_SENTRY_CONFIG);
contextBridge.exposeInMainWorld('ORBIT_VERSION', ORBIT_VERSION);
contextBridge.exposeInMainWorld('ORBIT_NODE_NAME', ORBIT_NODE_NAME);

try {
  if (ORBIT_SENTRY_CONFIG.enabled && ORBIT_SENTRY_CONFIG.dsn) {
    const Sentry = require('@sentry/electron/renderer');
    const { orbitSentryBeforeSend } = require('../src/sentry-scrub.cjs');
    Sentry.init({
      dsn: ORBIT_SENTRY_CONFIG.dsn,
      environment: ORBIT_SENTRY_CONFIG.environment,
      release: ORBIT_SENTRY_CONFIG.release,
      enabled: true,
      beforeSend: orbitSentryBeforeSend,
    });
  }
} catch {
  // Renderer crash reporting must never block preload initialization.
}

let _firstLaunchReadyPayload = null;
let _firstLaunchShowPayload = null;
let _firstLaunchAgentDetectionPayload = null;
let _focusCyclePayload = null;
let _operatorVisibility = true;
const _firstLaunchReadyListeners = new Set();
const _firstLaunchShowListeners = new Set();
const _firstLaunchAgentDetectionListeners = new Set();
const _focusCycleListeners = new Set();
const _operatorVisibilityListeners = new Set();
const _boardsOpenListeners = new Set();
const _queuedBoardsOpenIds = [];
ipcRenderer.on('first-launch-ready', (_event, payload) => {
  _firstLaunchReadyPayload = payload || {};
  for (const cb of _firstLaunchReadyListeners) {
    try { cb(_firstLaunchReadyPayload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('first-launch-show', (_event, payload) => {
  _firstLaunchShowPayload = payload || {};
  for (const cb of _firstLaunchShowListeners) {
    try { cb(_firstLaunchShowPayload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('onboarding:agent-detection', (_event, payload) => {
  _firstLaunchAgentDetectionPayload = payload || {};
  for (const cb of _firstLaunchAgentDetectionListeners) {
    try { cb(_firstLaunchAgentDetectionPayload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('orbit:focus-cycle', (_event, payload) => {
  _focusCyclePayload = payload && typeof payload === 'object' ? payload : {};
  for (const cb of _focusCycleListeners) {
    try { cb(_focusCyclePayload); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('window:operator-visibility-changed', (_event, visible) => {
  _operatorVisibility = visible === true;
  for (const cb of _operatorVisibilityListeners) {
    try { cb(_operatorVisibility); } catch { /* renderer callback */ }
  }
});
const _sessionsPopoutListeners = new Set();
ipcRenderer.on('sessions-popout:state', (_event, state) => {
  for (const cb of _sessionsPopoutListeners) {
    try { cb({ open: state?.open === true, sessionId: typeof state?.sessionId === 'string' ? state.sessionId : null }); } catch { /* renderer callback */ }
  }
});
ipcRenderer.on('boards:open-board', (_event, boardId) => {
  const id = String(boardId || '');
  if (_boardsOpenListeners.size === 0 && id) _queuedBoardsOpenIds.push(id);
  for (const cb of _boardsOpenListeners) {
    try { cb(id); } catch { /* renderer callback */ }
  }
});

// Bind Bypass to this trusted control's exact identities, in the same click
// turn. General user activation (including an unrelated click) is insufficient.
// DOM copy is never authority; main resolves the canonical row and operation.
let nativeBypassClick = null;
let nativeActionClick = null;
function exactNativeIntent(value) {
  if (Array.isArray(value)) return value.map(exactNativeIntent);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, exactNativeIntent(value[key])]));
  return value;
}
function captureNativeAction(event) {
  nativeActionClick = null;
  if (event.isTrusted !== true || (event.type === 'keydown' && event.key !== 'Enter')) return;
  const control = event.target?.closest?.('[data-orbit-native-action="queue-actions"], [data-orbit-native-action="prepared-approval"], [data-orbit-native-action="approve-move"]');
  if (!control || control.disabled) return;
  try {
    const action = control.getAttribute('data-orbit-native-action');
    let identities;
    if (action === 'approve-move') {
      identities = { action, project: control.getAttribute('data-orbit-project'),
        rowIds: [Number(control.getAttribute('data-orbit-row-id'))], targetNodeId: control.getAttribute('data-orbit-target-node-id') };
    } else if (action === 'queue-actions') {
      const targets = JSON.parse(control.getAttribute('data-orbit-native-targets'));
      const inputId = control.getAttribute('data-orbit-dependency-input');
      if (inputId) {
        const input = document.getElementById(inputId);
        if (!input || targets.length !== 1 || targets[0].action !== 'depends-on') return;
        targets[0].parameters = { depends_on: input.value.trim() || null };
      }
      identities = { action, targets };
    } else {
      const kind = control.getAttribute('data-orbit-native-kind');
      identities = { action, kind };
      if (kind === 'security-step') {
        identities.planId = control.getAttribute('data-orbit-native-plan-id');
        identities.stepId = Number(control.getAttribute('data-orbit-native-step-id'));
      } else identities.id = kind === 'coordinator' ? Number(control.getAttribute('data-orbit-native-id')) : control.getAttribute('data-orbit-native-id');
      if (kind !== 'coordinator') identities.previewHash = control.getAttribute('data-orbit-native-preview-hash');
    }
    nativeActionClick = { event, identities };
  } catch { /* malformed control cannot authorize a request */ }
}
globalThis.document?.addEventListener('click', captureNativeAction, true);
globalThis.document?.addEventListener('keydown', captureNativeAction, true);
globalThis.document?.addEventListener('click', event => {
  nativeBypassClick = null;
  const control = event.isTrusted === true ? event.target?.closest?.('button[data-orbit-native-action="bypass"]') : null;
  if (!control || control.disabled) return;
  const click = { event, project: control.getAttribute('data-orbit-project'), rowId: Number(control.getAttribute('data-orbit-row-id')) };
  if (!click.project || !Number.isSafeInteger(click.rowId) || click.rowId <= 0) return;
  nativeBypassClick = click;
}, true);

contextBridge.exposeInMainWorld('orbit', {
  isElectron:     true,
  swarm: {
    request: payload => {
      if (globalThis.navigator?.userActivation?.isActive !== true) throw new Error('Click the swarm action in Orbit desktop. Automated confirmation is not permitted.');
      return ipcRenderer.invoke('swarm:owner-action', payload);
    },
  },
  approval: {
    // Expose factual settlement only. No operation/receipt/capability or
    // affirmative dialog response is exposed to renderer JavaScript.
    requestNative: async (identities) => {
      // Read Chromium's activation state in the isolated preload world. A
      // renderer function call, forged payload or HTTP/MCP request is not a
      // click. Approval itself needs no second dialog.
      if (['approve', 'approve-move', 'bypass', 'queue-actions', 'prepared-approval'].includes(identities?.action) && globalThis.navigator?.userActivation?.isActive !== true) {
        throw new Error(`Click ${identities.action === 'bypass' ? 'Bypass' : 'Approve'} in the Orbit dashboard. Automated approval is not permitted.`);
      }
      if (['approve-move', 'queue-actions', 'prepared-approval'].includes(identities?.action)) {
        const click = nativeActionClick;
        nativeActionClick = null;
        const requested = JSON.parse(JSON.stringify(identities));
        if (requested.action === 'prepared-approval' && requested.kind === 'coordinator') delete requested.planEdits;
        if (!click || click.event.eventPhase === 0 || JSON.stringify(exactNativeIntent(requested)) !== JSON.stringify(exactNativeIntent(click.identities))) {
          throw new Error('Click this exact action in the Orbit dashboard. Unrelated clicks cannot authorize it.');
        }
        return ipcRenderer.invoke('approval:request-native', identities);
      }
      if (identities?.action === 'bypass') {
        const click = nativeBypassClick;
        nativeBypassClick = null;
        if (!click || click.event.eventPhase === 0 || identities.project !== click.project || !Array.isArray(identities.rowIds)
          || identities.rowIds.length !== 1 || identities.rowIds[0] !== click.rowId) {
          throw new Error('Click Bypass on this exact prompt in the Orbit dashboard. Unrelated clicks cannot authorize Bypass.');
        }
        return ipcRenderer.invoke('approval:request-native', identities);
      }
      const result = await ipcRenderer.invoke('approval:request-native', identities);
      if (identities?.action === 'approve') return { refresh: true, approved: result?.approved === true,
        project: result?.project, rowIds: result?.rowIds, dispatch: result?.dispatch };
      return { refresh: true };
    },
  },
  workspace: { request: (operation) => ipcRenderer.invoke('workspace:request', operation) },
  runtime: {
    version: ORBIT_VERSION,
    nodeName: ORBIT_NODE_NAME,
    platform: process.platform,
  },
  setupComplete:      () => ipcRenderer.invoke('setup:complete'),
  setupInitConfig:    () => ipcRenderer.invoke('setup:initConfig'),
  setupStartServer:   () => ipcRenderer.invoke('setup:startServer'),
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow:    () => ipcRenderer.send('window-close'),
  lifecycle: {
    reportDashboardInteractive: (details = {}) => ipcRenderer.send('dashboard:interactive', {
      initialPaint: details.initialPaint === true,
      inputDispatched: details.inputDispatched === true,
    }),
  },
  perf: {
    record: (measurement) => ipcRenderer.send('perf:journey', measurement),
  },
  focusCycle: {
    subscribe: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _focusCycleListeners.add(cb);
      if (_focusCyclePayload) {
        try { cb(_focusCyclePayload); } catch { /* renderer callback */ }
      }
      return () => _focusCycleListeners.delete(cb);
    },
    markPaintReady: (cycleId, timings = {}) => {
      const id = String(cycleId || '').trim();
      if (!id) return false;
      const finiteOrNull = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
      ipcRenderer.send('orbit:focus-cycle-stage', {
        id,
        rendererNotifiedAt: finiteOrNull(timings.rendererNotifiedAt),
        firstFrameAt: finiteOrNull(timings.firstFrameAt),
        paintReadyAt: finiteOrNull(timings.paintReadyAt),
      });
      return true;
    },
  },
  operatorVisibility: {
    isVisible: () => _operatorVisibility,
    subscribe: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _operatorVisibilityListeners.add(cb);
      try { cb(_operatorVisibility); } catch { /* renderer callback */ }
      return () => _operatorVisibilityListeners.delete(cb);
    },
  },
  isWindowFullScreen: () => ipcRenderer.invoke('window:is-full-screen'),
  onWindowFullScreenChanged: (cb) => ipcRenderer.on('window:full-screen-changed', (_event, isFullScreen) => cb(Boolean(isFullScreen))),
  openDevTools:   () => ipcRenderer.send('app:devtools'),
  toggleDevTools: () => ipcRenderer.send('app:devtools'),
  // Screen capture — returns array of { id, name, thumbnail (base64 PNG) }
  captureScreenSources: () => ipcRenderer.invoke('capture-screen-sources'),
  capturePage: () => ipcRenderer.invoke('capture-page'),
  // Take full-resolution screenshot of a specific source
  captureSource: (sourceId) => ipcRenderer.invoke('capture-source', sourceId),
  gitStatusCheck: (projectSlug) => ipcRenderer.invoke('git-status-check', { projectSlug }),
  sessionsPopout: {
    open: (sessionId) => ipcRenderer.invoke('sessions-popout:open', { sessionId: typeof sessionId === 'string' ? sessionId : '' }),
    close: () => ipcRenderer.invoke('sessions-popout:close'),
    getState: () => ipcRenderer.invoke('sessions-popout:get-state'),
    onShowSession: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const handler = (_event, payload) => { try { cb(String(payload?.sessionId || '')); } catch { /* renderer callback */ } };
      ipcRenderer.on('sessions-popout:show-session', handler);
      return () => ipcRenderer.removeListener('sessions-popout:show-session', handler);
    },
    onState: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _sessionsPopoutListeners.add(cb);
      return () => _sessionsPopoutListeners.delete(cb);
    },
  },
  boards: {
    open: (boardId, { standalone = false, slug = '' } = {}) => ipcRenderer.invoke('boards:open', { boardId, standalone: standalone === true, slug: String(slug || '') }),
    getLayout: () => ipcRenderer.invoke('boards:layout-get'),
    saveLayout: (layout) => ipcRenderer.send('boards:layout-save', layout && typeof layout === 'object' ? layout : {}),
    onOpenBoard: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _boardsOpenListeners.add(cb);
      while (_queuedBoardsOpenIds.length) {
        try { cb(_queuedBoardsOpenIds.shift()); } catch { /* renderer callback */ }
      }
      return () => _boardsOpenListeners.delete(cb);
    },
  },
  // #4707: Sweep first-run provisioning readiness (deps + chromium). Renderer gates
  // capture/convergence features on this and shows a setup-in-progress state.
  sweepReadiness: () => ipcRenderer.invoke('sweep:readiness'),
  // #7593: restart the Image Studio backend this app owns (UI control in the
  // Image Studio mode). Resolves with the restart report: { ok, pid,
  // previousPid, reason, work, ... }. The busy refusal arrives as
  // reason 'work-in-progress' so the renderer can warn and ask for force.
  imageStudio: {
    restart: (force = false) => ipcRenderer.invoke('image-studio:restart', { force: force === true }),
  },
  // Apollo AI window control
  send: (channel, ...args) => {
    const allowed = ['apollo:toggle', 'apollo:toggle-global', 'apollo:hide', 'apollo:taskbar-state', 'apollo:renderer-ready', 'apollo:state', 'apollo:start-tour', 'apollo:approval-response', 'main:open-panel', 'image-studio:open', 'image-studio:ensure-server', 'sweep:open', 'onboarding:highlight', 'onboarding:clear-highlight', 'onboarding:clear-all-highlights', 'app:quit', 'app:restart', 'settings:closeToTray', 'settings:launchAtStartup', 'settings:remoteDebugging', 'window:apolloFrame', 'notify:os',
      'browser:switch-tab', 'browser:close-tab', 'browser:navigate', 'browser:go-back', 'browser:go-forward', 'browser:reload', 'browser:stop', 'browser:set-bounds', 'browser:show', 'browser:hide', 'browser:panel-opened', 'browser:panel-closed', 'browser:external', 'browser:tab-context-menu'];
    if (allowed.includes(channel)) ipcRenderer.send(channel, ...args);
  },
  onApolloShown:         (cb) => ipcRenderer.on('apollo:shown',          cb),
  // #8152: narrow existing-window Live controls. These intentionally remain
  // subject to workspaceNativeRefusal (including event subscriptions).
  apolloLive: {
    open: (payload) => ipcRenderer.invoke('apollo-live:open', payload),
    getState: () => ipcRenderer.invoke('apollo-live:get-state'),
    setPinned: (pinned) => ipcRenderer.invoke('apollo-live:set-pinned', pinned),
    setMode: (mode) => ipcRenderer.invoke('apollo-live:set-mode', mode),
    openReview: (payload) => ipcRenderer.invoke('apollo-live:open-review', payload),
    updateMeetingState: (payload) => ipcRenderer.invoke('apollo-live:update-meeting-state', payload),
    onOpen: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on('apollo-live:open', listener);
      return () => ipcRenderer.removeListener('apollo-live:open', listener);
    },
    onReview: (cb) => {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on('apollo-live:review', listener);
      return () => ipcRenderer.removeListener('apollo-live:review', listener);
    },
  },
  onApolloHidden:        (cb) => ipcRenderer.on('apollo:hidden',         cb),
  onApolloTaskbarState:  (cb) => ipcRenderer.on('apollo:taskbar-state', (_e, data) => cb(data)),
  onApolloState:         (cb) => ipcRenderer.on('apollo:state',            (_e, data) => cb(data)),
  onApolloStartTour:     (cb) => ipcRenderer.on('apollo:start-tour',       (_e, data) => cb(data)),
  apolloApprovals: {
    respond: (requestId, decision) => ipcRenderer.send('apollo:approval-response', { requestId, decision }),
    onRequest: (cb = () => {}) => ipcRenderer.on('apollo:approval-request', (_e, data) => cb(data)),
    onStatus: (cb = () => {}) => ipcRenderer.on('apollo:approval-status', (_e, data) => cb(data)),
  },
  // #4797 (B2b) — vault transfer approval bridge. onApprovalRequest surfaces a
  // pending transfer to the modal; respondApproval sends the user's decision back.
  // `approved === true` is coerced here so nothing but an explicit approve is true.
  vault: {
    onApprovalRequest: (cb = () => {}) => ipcRenderer.on('vault:approval:request', (_e, p) => cb(p)),
    onCompared: (cb = () => {}) => ipcRenderer.on('vault:compared', (_e, p) => cb(p)),
    respondApproval: (correlationId, approved) =>
      ipcRenderer.invoke('vault:approval:respond', { correlationId, approved: approved === true }),
    // #B3 — vault IMPORT (requester side). Channel names match the main.js
    // handlers. Only metadata and the verification code cross this bridge.
    importList: (sourceNode) => ipcRenderer.invoke('vault:import:list', { sourceNode }),
    importKeys: (sourceNode, serviceSlugs) => ipcRenderer.invoke('vault:import:pull', { sourceNode, serviceSlugs }),
    onImportCode: (cb = () => {}) => ipcRenderer.on('vault:import:code', (_e, p) => cb(p && p.code)),
  },
  updates: {
    getStatus: () => ipcRenderer.invoke('updates:getStatus'),
    dismissLaunchNotice: () => ipcRenderer.invoke('updates:dismissLaunchNotice'),
    checkNow:  () => ipcRenderer.invoke('updates:checkNow'),
    apply:     () => ipcRenderer.invoke('updates:apply'),
    reset:     () => ipcRenderer.invoke('updates:reset'),
    // #7582 — one-click rollback. `restoreData` is coerced here so nothing but
    // an explicit true can ask for a data restore.
    getRollbackState: () => ipcRenderer.invoke('updates:getRollbackState'),
    rollback: (options = {}) => ipcRenderer.invoke('updates:rollback', {
      restoreData: options?.restoreData === true,
      dryRun: options?.dryRun === true,
    }),
    stopSkipping: () => ipcRenderer.invoke('updates:stopSkipping'),
    getResetRecovery: () => ipcRenderer.invoke('updates:getResetRecovery'),
    getWipeOnNextUpdate: () => ipcRenderer.invoke('updates:getWipeOnNextUpdate'),
    setWipeOnNextUpdate: (enabled) => ipcRenderer.invoke('updates:setWipeOnNextUpdate', enabled === true),
    onResetRecovery: (cb = () => {}) => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on('updates:resetRecovery', handler);
      return () => ipcRenderer.removeListener('updates:resetRecovery', handler);
    },
    onStatus: (cb = () => {}) => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on('updates:status', handler);
      return () => ipcRenderer.removeListener('updates:status', handler);
    },
  },
  // S.2 — Apollo minimize-to-button ghost animation
  onApolloClosing:       (cb) => ipcRenderer.on('apollo:closing',          (_e, data) => cb(data)),
  onApolloOpening:       (cb) => ipcRenderer.on('apollo:opening',          (_e, data) => cb(data)),
  getWindowScreenPosition: () => ipcRenderer.invoke('get-window-screen-position'),
  onOpenPanel:        (cb) => ipcRenderer.on('open-panel',           cb),
  onOnboardingHighlight: (cb) => ipcRenderer.on('onboarding:highlight', (_e, data) => cb(data)),
  onOnboardingClearHighlight: (cb) => ipcRenderer.on('onboarding:clear-highlight', (_e, data) => cb(data)),
  onOnboardingClearAllHighlights: (cb) => ipcRenderer.on('onboarding:clear-all-highlights', () => cb()),
  onServerReconnecting: (cb) => ipcRenderer.on('server:reconnecting', cb),
  onServerReconnected:  (cb) => ipcRenderer.on('server:reconnected',  cb),
  onServerStateChanged:  (cb) => ipcRenderer.on('server:stateChanged',    cb),
  onStartupProgress:     (cb) => ipcRenderer.on('orbit:startupProgress', cb),
  onStartupNavigating:   (cb) => ipcRenderer.on('orbit:startupNavigating', cb),
  onStartupNavigationRetrying: (cb) => ipcRenderer.on('orbit:startupNavigationRetrying', (_e, msg) => cb(msg)),
  onStartupNavigationFailed: (cb) => ipcRenderer.on('orbit:startupNavigationFailed', (_e, msg) => cb(msg)),
  startup: {
    getGraceInfo: () => ipcRenderer.invoke('orbit:getStartupGraceInfo'),
    copyDiagnostics: () => ipcRenderer.invoke('startup:copy-diagnostics'),
  },
  // dashboard.html sends a shell-paint phase for the visual handoff, then a
  // ready phase after init() finishes so server maintenance stays gated.
  // Safe to call more than once; main validates the boot/navigation identity.
  dashboardReady: (payload = {}) => ipcRenderer.send('orbit:dashboardReady', {
    ...payload,
    bootId: ORBIT_BOOT_ID,
  }),
  onToast:              (cb) => ipcRenderer.on('toast', (_e, msg) => cb(msg)),
  onSandboxExitForced:  (cb) => ipcRenderer.on('sandbox:exit-forced', (_e, msg) => cb(msg)),
  onSandboxExited:      (cb) => ipcRenderer.on('sandbox:exited',      ()       => cb()),
  onSandboxEntered:     (cb) => ipcRenderer.on('sandbox:entered',     ()       => cb()),
  sandboxServer: {
    spawn:  (worktreePath, branch) => ipcRenderer.invoke('orbit:sandbox-server-spawn', { worktreePath, branch }),
    kill:   () => ipcRenderer.invoke('orbit:sandbox-server-kill'),
    status: () => ipcRenderer.invoke('orbit:sandbox-server-status'),
    onStarted: (cb) => ipcRenderer.on('sandbox-server:started', (_e, data) => cb(data)),
    onStopped: (cb) => ipcRenderer.on('sandbox-server:stopped', (_e, data) => cb(data)),
  },
  // Server management
  server: {
    getState: () => ipcRenderer.invoke('server:getState'),
    getFailureDetails: () => ipcRenderer.invoke('server:failure-details'),
    relaunchOrbit: () => ipcRenderer.invoke('app:relaunch-fresh'),
    start:   () => ipcRenderer.invoke('server:start'),
    restart: () => ipcRenderer.invoke('orbit:restart-server'),
    stop:    () => ipcRenderer.invoke('server:stop'),
  },
  diary: {
    exportPdf: (payload) => ipcRenderer.invoke('diary:export-pdf', payload || {}),
  },
  // Sandbox mode (#625b, #662)
  sandbox: {
    isSandbox:     () => ipcRenderer.invoke('app:is-sandbox'),
    launch:        () => ipcRenderer.send('app:sandbox-launch'),
    exit:          () => ipcRenderer.send('app:sandbox-exit'),
    cancelStartup: () => ipcRenderer.send('app:sandbox-cancel-startup'),
  },
  // Direct disk reads (offline-capable)
  disk: {
    getConfig:        ()        => ipcRenderer.invoke('disk:getConfig'),
    getProjects:      ()        => ipcRenderer.invoke('disk:getProjects'),
    getQueue:         (project) => ipcRenderer.invoke('disk:getQueue', project),
    getContextFiles:  (project) => ipcRenderer.invoke('disk:getContextFiles', project),
    getGlobalContext:  ()       => ipcRenderer.invoke('disk:getGlobalContext'),
    getVaultSecret:   (key)     => ipcRenderer.invoke('disk:getVaultSecret', key),
    getCompletionLog: (project) => ipcRenderer.invoke('disk:getCompletionLog', project),
    setProjectField:  (slug, field, value) => ipcRenderer.invoke('disk:setProjectField', slug, field, value),
  },
  // Shell operations — file browser
  shell: {
    showItemInFolder: (filePath) => ipcRenderer.send('shell:showItemInFolder', filePath),
    openPath:         (filePath) => ipcRenderer.send('shell:openPath', filePath),
    openPathResult:   (filePath) => ipcRenderer.invoke('shell:openPathResult', filePath),
    openExternal:     (url)      => ipcRenderer.send('shell:openExternal', url),
    openTerminalAtPath:(filePath) => ipcRenderer.send('shell:openTerminalAtPath', filePath),
    trashItem:        (project, relativePath) => ipcRenderer.invoke('shell:trashItem', project, relativePath),
    openInVSCode:     (filePath) => ipcRenderer.send('shell:openInVSCode', filePath),
  },
  // DevTools utilities (#672)
  devtools: {
    resetOnboarding: () => ipcRenderer.invoke('devtools:resetOnboarding'),
  },
  firstLaunch: {
    getState: () => ipcRenderer.invoke('first-launch:get-state'),
    getReady: () => _firstLaunchReadyPayload,
    getShow: () => _firstLaunchShowPayload,
    onReady: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _firstLaunchReadyListeners.add(cb);
      if (_firstLaunchReadyPayload) {
        try { cb(_firstLaunchReadyPayload); } catch { /* renderer callback */ }
      }
      return () => _firstLaunchReadyListeners.delete(cb);
    },
    onShow: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _firstLaunchShowListeners.add(cb);
      if (_firstLaunchShowPayload) {
        try { cb(_firstLaunchShowPayload); } catch { /* renderer callback */ }
      }
      return () => _firstLaunchShowListeners.delete(cb);
    },
    onAgentDetection: (cb) => {
      if (typeof cb !== 'function') return () => {};
      _firstLaunchAgentDetectionListeners.add(cb);
      if (_firstLaunchAgentDetectionPayload) {
        try { cb(_firstLaunchAgentDetectionPayload); } catch { /* renderer callback */ }
      }
      return () => _firstLaunchAgentDetectionListeners.delete(cb);
    },
    choosePath: (path, options) => ipcRenderer.invoke('first-launch:choose-path', path, options),
    resetOnboardingFlags: (options) => ipcRenderer.invoke('reset-onboarding-flags', options),
    clearStaleOAuth: () => ipcRenderer.invoke('first-launch:clear-stale-oauth'),
    abortOAuth: () => ipcRenderer.invoke('first-launch:abort-oauth'),
    checkCodingAgents: (options) => ipcRenderer.invoke('onboarding:detect-coding-agents', options),
    installDcg: (options) => ipcRenderer.invoke('onboarding:install-dcg', options),
    markReturningComplete: (options) => ipcRenderer.invoke('first-launch:returning-complete', options),
    // Onboarding Phase 1b (#2361) — renderer signals its IPC bridges are bound.
    // main's waitForDashboardApolloReady() waits on this before opening Apollo.
    notifyApolloReady: () => ipcRenderer.send('dashboard:apollo-ready'),
    openOrbit: () => ipcRenderer.send('first-launch-open-orbit'),
    // main → renderer: dismiss the first-launch overlay once OAuth succeeds.
    onDismissOverlay: (cb) => ipcRenderer.on('dismiss-first-launch-overlay', () => cb()),
    onShowReturningGuide: (cb) => ipcRenderer.on('show-returning-user-guide', () => cb()),
    // main → renderer: a prior onboarding attempt was never finished.
    // Phase 1c (#2362) owns the banner UI and dismissal.
    onShowResumeBanner: (cb) => ipcRenderer.on('show-resume-banner', () => cb()),
    resumeBannerDismissed: () => ipcRenderer.send('resume-banner-dismissed'),
    onOnboardingComplete: (cb) => ipcRenderer.on('onboarding-complete', (_e, data) => cb(data)),
    // main → renderer: Apollo failed to open — show the fallback path.
    onShowOnboardingFallback: (cb) => ipcRenderer.on('show-onboarding-fallback', () => cb()),
    // main → renderer: server reset completed but Chromium storage could not.
    onOnboardingResetPartial: (cb) => ipcRenderer.on('onboarding-reset-partial', (_e, data) => cb(data)),
    openQuickStartGuide: () => ipcRenderer.send('onboarding:open-quickstart'),
    setCompletionModalApolloState: (action) => ipcRenderer.invoke('onboarding:completion-modal-apollo', action),
  },
  // Onboarding wizard
  wizard: {
    openFolder:           ()          => ipcRenderer.invoke('wizard:openFolder'),
    detectClaude:         ()          => ipcRenderer.invoke('wizard:detectClaude'),
    registerProject:      (opts)      => ipcRenderer.invoke('wizard:registerProject', opts),
    readWorkflow:         ()          => ipcRenderer.invoke('wizard:readWorkflow'),
    setOnboardingComplete:(val)       => ipcRenderer.invoke('wizard:setOnboardingComplete', val),
  },
  // #8526 — first-run setup panel: "Connect" runs the existing agent config
  // writer in main and gets back display rows only (no token).
  firstRunSetup: {
    connectAgents:        (agent)  => ipcRenderer.invoke('first-run-setup:connect-agents', agent),
  },
  // New Project Wizard
  newProject: {
    detectGit:            ()       => ipcRenderer.invoke('npw:detectGit'),
    pickFolder:           ()       => ipcRenderer.invoke('npw:pickFolder'),
    validateSlug:         (slug)   => ipcRenderer.invoke('npw:validateSlug', slug),
    defaultPath:          (payload) => ipcRenderer.invoke('npw:defaultPath', payload || {}),
    checkGoogleKey:       ()       => ipcRenderer.invoke('npw:checkGoogleKey'),
    checkGithubToken:     ()       => ipcRenderer.invoke('npw:checkGithubToken'),
    validateGithubToken:  ()       => ipcRenderer.invoke('npw:validateGithubToken'),
    checkPath:            (path)   => ipcRenderer.invoke('npw:checkPath', path),
    createFolder:         (path)   => ipcRenderer.invoke('npw:createFolder', path),
    createProject:        (opts)   => ipcRenderer.invoke('npw:createProject', opts),
  },
  // Import Project Wizard
  importProject: {
    pickFolder:      ()           => ipcRenderer.invoke('ipw:pickFolder'),
    scanDirectory:   (rootPath)   => ipcRenderer.invoke('ipw:scanDirectory', rootPath),
    analyzeProject:  (projPath)   => ipcRenderer.invoke('ipw:analyzeProject', projPath),
    importProjects:  (projects)   => ipcRenderer.invoke('ipw:importProjects', projects),
    checkGoogleKey:  ()           => ipcRenderer.invoke('npw:checkGoogleKey'),
  },
  // Zoom control
  zoom: {
    getZoomFactor: () => ipcRenderer.invoke('zoom:getFactor'),
    setZoomFactor: (factor) => ipcRenderer.send('zoom:setFactor', factor),
  },
  // Backup export / import
  backup: {
    exportConfig:    (passphrase)             => ipcRenderer.invoke('backup:exportConfig', passphrase),
    importPickFile:  ()                       => ipcRenderer.invoke('backup:importPickFile'),
    importAnalyze:   (filePath, passphrase)   => ipcRenderer.invoke('backup:importAnalyze', filePath, passphrase),
    importApply:     (tmpDir)                 => ipcRenderer.invoke('backup:importApply', tmpDir),
    createMissingDirs: (paths)               => ipcRenderer.invoke('backup:createMissingDirs', paths),
  },
  // Screenshots
  screenshots: {
    list:            ()           => ipcRenderer.invoke('screenshots:list'),
    delete:          (filename)   => ipcRenderer.invoke('screenshots:delete', filename),
    deleteAll:       ()           => ipcRenderer.invoke('screenshots:deleteAll'),
    getThumbDataUrl: (thumbPath)  => ipcRenderer.invoke('screenshots:getThumbDataUrl', thumbPath),
    startDrag:       (opts)       => ipcRenderer.send('screenshot-drag-start', opts),
    openPath:        (filePath)   => ipcRenderer.send('shell:openPath', filePath),
  },
  // Docs file drag-out to OS
  docs: {
    startDrag: (filePath) => ipcRenderer.send('docs-drag-start', filePath),
  },
  // Qubic game download — native Save As dialog
  downloadQubicFile: () => ipcRenderer.invoke('download-qubic-file'),
  // Sivants account + relay
  sivants: {
    login:          (email, password)  => ipcRenderer.invoke('sivants:login', email, password),
    register:       (email, password, name) => ipcRenderer.invoke('sivants:register', email, password, name),
    logout:         ()                 => ipcRenderer.invoke('sivants:logout'),
    checkHostedFeature: (feature) => ipcRenderer.invoke('sivants:checkHostedFeature', feature),
    requestHostedFeature: (feature) => ipcRenderer.invoke('sivants:requestHostedFeature', feature),
    getAccount:     ()                 => ipcRenderer.invoke('sivants:getAccount'),
    acceptTerms:    ()                 => ipcRenderer.invoke('sivants:acceptTerms'),
    getLaunchSignInState: ()           => ipcRenderer.invoke('sivants:getLaunchSignInState'),
    getSignInCapabilities: ()          => ipcRenderer.invoke('sivants:getSignInCapabilities'),
    generateApiKey: (label)            => ipcRenderer.invoke('sivants:generateApiKey', label),
    listApiKeys:    ()                 => ipcRenderer.invoke('sivants:listApiKeys'),
    revokeApiKey:   (keyId)            => ipcRenderer.invoke('sivants:revokeApiKey', keyId),
    listNodes:      ()                 => ipcRenderer.invoke('sivants:listNodes'),
    setPrimaryNode: (nodeId)          => ipcRenderer.invoke('sivants:setPrimaryNode', nodeId),
    renameNode:     (nodeId, nodeName) => ipcRenderer.invoke('sivants:renameNode', nodeId, nodeName),
    removeNode:     (nodeId)           => ipcRenderer.invoke('sivants:removeNode', nodeId),
    connectHelper:    (payload)        => ipcRenderer.invoke('sivants:connectHelper', payload),
    disconnectHelper: (payload)        => ipcRenderer.invoke('sivants:disconnectHelper', payload),
    installHelper:    (payload)        => ipcRenderer.invoke('sivants:installHelper', payload),
    installHelperFromFile: (payload) => ipcRenderer.invoke('sivants:installHelperFromFile', payload),
    onHelperDownloadProgress: (cb = () => {}) => {
      const handler = (_e, data) => cb(data || {});
      ipcRenderer.on('sivants:helperDownloadProgress', handler);
      return () => ipcRenderer.removeListener('sivants:helperDownloadProgress', handler);
    },
    probeAgentClis:   (payload)        => ipcRenderer.invoke('agentCli:probe', payload),
    installAgentCli:  (payload)        => ipcRenderer.invoke('agentCli:install', payload),
    signInAgentCli:   (payload)        => ipcRenderer.invoke('agentCli:signIn', payload),
    getProvisioningError: ()           => ipcRenderer.invoke('sivants:getProvisioningError'),
    retryProvisioning: ()              => ipcRenderer.invoke('sivants:retryProvisioning'),
    dismissProvisioningError: ()       => ipcRenderer.invoke('sivants:dismissProvisioningError'),
    grantSubscriptionStatus: (payload) => ipcRenderer.invoke('sivants:grantSubscriptionStatus', payload),
    getNodeConfig:  ()                 => ipcRenderer.invoke('sivants:getNodeConfig'),
    setNodeName:    (name)             => ipcRenderer.invoke('sivants:setNodeName', name),
    getRelayStatus: ()                 => ipcRenderer.invoke('sivants:getRelayStatus'),
    getNodeMcpStatus: ()              => ipcRenderer.invoke('sivants:getNodeMcpStatus'),
    onLocalMcpStatus: (cb)             => {
      const handler = (_e, data) => cb(data);
      ipcRenderer.on('sivants:localMcpStatus', handler);
      return () => ipcRenderer.removeListener('sivants:localMcpStatus', handler);
    },
    listMcpTokens:   ()               => ipcRenderer.invoke('sivants:listMcpTokens'),
    issueMcpToken:   (label)          => ipcRenderer.invoke('sivants:issueMcpToken', label),
    revokeMcpToken:  (tokenId)        => ipcRenderer.invoke('sivants:revokeMcpToken', tokenId),
    onRelayStatus:  (cb)               => ipcRenderer.on('sivants:relayStatus', (_e, data) => cb(data)),
    onNodesUpdate:  (cb)               => ipcRenderer.on('sivants:nodesUpdate', (_e, data) => cb(data)),
    offRelayStatus: (cb)               => ipcRenderer.removeListener('sivants:relayStatus', cb),
    offNodesUpdate: (cb)               => ipcRenderer.removeListener('sivants:nodesUpdate', cb),
    onPromptAck:    (cb)               => ipcRenderer.on('sivants:promptAck',    (_e, data) => cb(data)),
    onOutputChunk:  (cb)               => ipcRenderer.on('sivants:outputChunk',  (_e, data) => cb(data)),
    onPromptComplete: (cb)             => ipcRenderer.on('sivants:promptComplete',(_e, data) => cb(data)),
    onRelayError:   (cb)               => ipcRenderer.on('sivants:error',        (_e, data) => cb(data)),
    onAuthComplete:       (cb) => ipcRenderer.on('sivants:auth-complete', (_e, data) => cb(data)),
    onAuthFailed:         (cb) => ipcRenderer.on('sivants:auth-failed', (_e, data) => cb(data)),
    onTunnelSecretStale:  (cb) => ipcRenderer.on('tunnel:secret-stale', (_e, data) => cb(data)),
    startGoogleSignIn:    (options = {}) => ipcRenderer.invoke('sivants:startGoogleSignIn', options),
    reconnectAccount:     ()  => ipcRenderer.invoke('sivants:reconnectAccount'),
    startGithubSignIn:    (options = {}) => ipcRenderer.invoke('sivants:startGithubSignIn', options),
    cancelGoogleSignIn:   ()  => ipcRenderer.invoke('sivants:cancelGoogleSignIn'),
    cancelGithubSignIn:   ()  => ipcRenderer.invoke('sivants:cancelGithubSignIn'),
    loginWithToken:       (token) => ipcRenderer.invoke('sivants:loginWithToken', token),
  },
  // Network / Tunnel configuration (#642)
  network: {
    getTunnelConfig:  ()       => ipcRenderer.invoke('network:getTunnelConfig'),
    saveTunnelConfig: (opts)   => ipcRenderer.invoke('network:saveTunnelConfig', opts),
    getStatus:        ()       => ipcRenderer.invoke('network:getStatus'),
    getNodes:         ()       => ipcRenderer.invoke('network:getNodes'),
    rotateSecret:     ()       => ipcRenderer.invoke('network:rotateSecret'),
    testConnection:   (url)    => ipcRenderer.invoke('network:testConnection', url),
  },
  // Credits (Sivants remote API)
  credits: {
    get:            ()            => ipcRenderer.invoke('credits:get'),
    topup:          (opts)        => ipcRenderer.invoke('credits:topup', opts),
    subscribe:      (opts)        => ipcRenderer.invoke('credits:subscribe', opts),
    openCheckout:   (url)         => ipcRenderer.send('credits:open-checkout', url),
    onRefresh:      (cb)          => ipcRenderer.on('credits:refresh', () => cb()),
  },
  memtrace: {
    getEnabled: () => ipcRenderer.invoke('memtrace:getEnabled'),
    setEnabled: (val) => ipcRenderer.invoke('memtrace:setEnabled', val),
    getStatus: () => ipcRenderer.invoke('memtrace:getStatus'),
    onEnabledChanged: (cb) => ipcRenderer.on('memtrace:enabledChanged', (_e, val) => cb(!!val)),
    onStatusChanged: (cb) => ipcRenderer.on('memtrace:statusChanged', (_e, data) => cb(data || {})),
    restartDaemon: () => ipcRenderer.invoke('memtrace:restartDaemon'),
    runQuickAction: (action) => ipcRenderer.invoke('memtrace:runQuickAction', action),
    getNotifications: () => ipcRenderer.invoke('memtrace:getNotifications'),
    setNotifications: (val) => ipcRenderer.invoke('memtrace:setNotifications', val),
  },
  codexQuota: {
    connect:    () => ipcRenderer.invoke('codex-quota:connect'),
    refresh:    () => ipcRenderer.invoke('codex-quota:refresh'),
    disconnect: () => ipcRenderer.invoke('codex-quota:disconnect'),
    getState:   () => ipcRenderer.invoke('codex-quota:get-state'),
  },
  // Billing portal (#648)
  billing: {
    portal: () => ipcRenderer.invoke('billing:portal'),
  },
  // Hotkey configuration
  hotkeys: {
    getConfig:       ()                    => ipcRenderer.invoke('hotkeys:getConfig'),
    getDefaults:     ()                    => ipcRenderer.invoke('hotkeys:getDefaults'),
    rebind:          (action, accelerator) => ipcRenderer.invoke('hotkeys:rebind', action, accelerator),
    restoreDefaults: ()                    => ipcRenderer.invoke('hotkeys:restoreDefaults'),
    exportConfig:    ()                    => ipcRenderer.invoke('hotkeys:exportConfig'),
    importConfig:    ()                    => ipcRenderer.invoke('hotkeys:importConfig'),
  },
  // Browser tab management (WebContentsView multi-tab)
  browser: {
    newTab:      (opts)  => ipcRenderer.invoke('browser:new-tab', opts || {}),
    getTabs:     ()      => ipcRenderer.invoke('browser:get-tabs'),
    clearData:   ()      => ipcRenderer.invoke('browser:clear-data'),
    contextMenu: (opts)  => ipcRenderer.send('browser:tab-context-menu', opts),
    onTabsUpdated:  (cb) => ipcRenderer.on('browser:tabs-updated',  (_e, data) => cb(data)),
    onTabUpdated:   (cb) => ipcRenderer.on('browser:tab-updated',   (_e, data) => cb(data)),
    onTabLoading:   (cb) => ipcRenderer.on('browser:tab-loading',   (_e, data) => cb(data)),
    onTabError:     (cb) => ipcRenderer.on('browser:tab-error',     (_e, data) => cb(data)),
    onTabCrashed:   (cb) => ipcRenderer.on('browser:tab-crashed',   (_e, data) => cb(data)),
  },
  triage: {
    getState: () => ipcRenderer.invoke('triage:get-state'),
    show: (bounds) => ipcRenderer.invoke('triage:show', bounds),
    hide: () => ipcRenderer.invoke('triage:hide'),
    navigate: (request) => ipcRenderer.invoke('triage:navigate', request),
    onState: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_event, state) => cb(state);
      ipcRenderer.on('triage:state', listener);
      return () => ipcRenderer.removeListener('triage:state', listener);
    },
  },
  // File watcher for Preview live-reload
  filewatch: {
    start:     (slug, projectPath) => ipcRenderer.invoke('filewatch:start', slug, projectPath),
    stop:      (slug)              => ipcRenderer.invoke('filewatch:stop', slug),
    onChange:  (cb)                => ipcRenderer.on('filewatch:changed', cb),
    offChange: (cb)                => ipcRenderer.removeListener('filewatch:changed', cb),
  },
  // PTY terminal — IPC bridge for node-pty ↔ xterm.js
  pty: {
    create:  (opts)       => ipcRenderer.invoke('pty:create', opts),
    write:   (tabId, data) => ipcRenderer.send('pty:write', { tabId, data }),
    resize:  (tabId, cols, rows) => ipcRenderer.send('pty:resize', { tabId, cols, rows }),
    kill:    (tabId)       => ipcRenderer.send('pty:kill', { tabId }),
    ready:   (tabId)       => ipcRenderer.send('pty:ready', { tabId }),
    onData:  (tabId, cb)   => { ipcRenderer.on(`pty:data:${tabId}`, cb); },
    offData: (tabId, cb)   => { ipcRenderer.removeListener(`pty:data:${tabId}`, cb); },
    onExit:  (tabId, cb)   => { ipcRenderer.once(`pty:exit:${tabId}`, cb); },
    offExit: (tabId)       => { ipcRenderer.removeAllListeners(`pty:exit:${tabId}`); },
  },
});
