// #7148 — shared harness for exercising the REAL approval handlers.
//
// Every function under test is extracted verbatim from src/dashboard.html or
// src/modules/mobile-*.js and evaluated with its real collaborators injected;
// the approval core is the real src/modules/approval-submission.cjs loaded
// through require. Nothing here re-implements a handler, so a test written
// against this harness is a test of the shipped code.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { parse } from 'acorn';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
export const root = path.resolve(import.meta.dirname, '..', '..');

export const APPROVAL_CORE_PATH = path.join(root, 'src/modules/approval-submission.cjs');
export const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
export const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
export const mobilePipelineSource = fs.readFileSync(path.join(root, 'src/modules/mobile-pipeline.js'), 'utf8');
export const mobileProjectsSource = fs.readFileSync(path.join(root, 'src/modules/mobile-projects.js'), 'utf8');

// Returns the index of the character that closes the `open` delimiter at
// openIndex. Braces are tracked separately from the requested pair so a
// template substitution's `}` is never mistaken for a block's, and comments and
// strings are skipped so an apostrophe in a comment cannot desynchronise it.
export function matchingDelimiter(source, openIndex, open = '{', close = '}') {
  const opener = source[openIndex];
  assert.equal(opener, open, `expected ${open} at index ${openIndex}, found ${opener}`);
  let depth = 0;
  let i = openIndex;
  let state = 'code';
  let quote = null;
  const braceStack = []; // 'block' | 'template'
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code';
      i += 1;
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { state = 'code'; i += 2; continue; }
      i += 1;
      continue;
    }
    if (state === 'string') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) { state = 'code'; quote = null; }
      i += 1;
      continue;
    }
    if (state === 'template') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { state = 'code'; i += 1; continue; }
      if (ch === '$' && next === '{') { braceStack.push('template'); state = 'code'; i += 2; continue; }
      i += 1;
      continue;
    }
    // state === 'code'
    if (ch === '/' && next === '/') { state = 'line-comment'; i += 2; continue; }
    if (ch === '/' && next === '*') { state = 'block-comment'; i += 2; continue; }
    if (ch === '"' || ch === "'") { state = 'string'; quote = ch; i += 1; continue; }
    if (ch === '`') { state = 'template'; i += 1; continue; }
    if (ch === '{') {
      braceStack.push('block');
      if (open === '{') depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      const kind = braceStack.pop();
      if (open === '{' && kind === 'block') {
        depth -= 1;
        i += 1;
        if (depth === 0) return i - 1;
        continue;
      }
      i += 1;
      if (kind === 'template') state = 'template';
      continue;
    }
    if (ch === open) { depth += 1; i += 1; continue; }
    if (ch === close) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i - 1;
      continue;
    }
    i += 1;
  }
  throw new Error(`unbalanced ${open}${close} from index ${openIndex}`);
}

export function extractFunction(source, name) {
  const re = new RegExp(`(?:^|\\n)(\\s*)((?:async\\s+)?function\\s+${name}\\s*\\()`);
  const m = re.exec(source);
  assert.ok(m, `${name} must exist in the source under test`);
  const startsAt = m.index + (m[0].startsWith('\n') ? 1 : 0) + m[1].length;
  // Match the parameter list first: a destructured or defaulted parameter has
  // braces of its own, so the body opens at the first `{` AFTER the closing
  // parenthesis, not the first `{` after the name.
  const paramsOpen = source.indexOf('(', startsAt);
  const paramsClose = matchingDelimiter(source, paramsOpen, '(', ')');
  const open = source.indexOf('{', paramsClose);
  const close = matchingDelimiter(source, open);
  return source.slice(startsAt, close + 1);
}

// A fresh core instance per scenario, so one test's in-flight guard state
// cannot mask another test's leak.
export function freshCore(options = {}) {
  if (Object.hasOwn(options, 'requestNative')) {
    // Scope the IPC boundary per fixture; never leak approval authority between tests.
    const context = vm.createContext({ console, Date, Map, Set, Error,
      orbit: { approval: { requestNative: options.requestNative } } });
    vm.runInContext(fs.readFileSync(APPROVAL_CORE_PATH, 'utf8'), context);
    return context.OrbitApprovalSubmission;
  }
  delete require.cache[require.resolve(APPROVAL_CORE_PATH)];
  return require(APPROVAL_CORE_PATH);
}

export const DASH_FUNCTIONS = [
  '_apvCore',
  '_apvResolveApproveControl',
  '_apvApprovalInFlight',
  '_apvRowConfirmedApproved',
  '_apvConfirmedServerItem',
  '_apvApplyConfirmed',
  '_apvRunApproval',
  'pipelineApproveQueueItem',
  'pipelineApproveAllQueued',
  '_apolloHighSkippedCards',
  'pdQueueApproveItem',
  'pdQueueApproveAll',
  'pipelineApproveStaged',
  'gate1Approve',
];

export function buildDashboardHarness(overrides = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="pipeline"></div><div id="pd-content-win1"></div></body>');
  const { document, window } = dom.window;
  const core = overrides.core || freshCore();

  const calls = {
    fetch: [],
    toasts: [],
    titlebar: [],
    header: [],
    applied: [],
    paintMarkerAdd: [],
    paintMarkerDelete: [],
    pdReloads: [],
    refreshes: 0,
    fullRefreshes: 0,
    warnings: [],
  };

  const rows = new Map(); // queueRowId → item
  for (const item of overrides.rows || []) rows.set(String(item.queueRowId), item);

  const handlers = {
    fetchImpl: overrides.fetchImpl || (async () => ({
      ok: true, status: 200, statusText: 'OK',
      json: async () => ({ entry: { status: 'pending', statusLabel: 'Queued' } }),
    })),
    applyConfirmed: overrides.applyConfirmed || null,
    toast: overrides.toast || null,
    paintMarkerDelete: overrides.paintMarkerDelete || null,
    refresh: overrides.refresh || null,
  };

  const deps = {
    document,
    window,
    console: {
      warn: (...args) => calls.warnings.push(args.map(String).join(' ')),
      error: (...args) => calls.warnings.push(args.map(String).join(' ')),
      log: () => {},
    },
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      return handlers.fetchImpl(url, init);
    },
    showToast: (msg, type, project) => {
      calls.toasts.push({ msg, type, project });
      if (handlers.toast) handlers.toast(msg, type, project);
    },
    showTitlebarNotification: (msg) => calls.titlebar.push(msg),
    showHeaderNotification: (msg) => { calls.header.push(msg); return null; },
    confirmPressureBeforeApproval: overrides.confirmPressure || (() => true),
    OrbitApprovalSubmission: core,
    OrbitPipelineActionPolicy: overrides.policy || { evaluatePipelineAction: () => ({ allowed: true, disabledReason: null }) },
    _rpFindPipelineItemByQueueRowId: (id) => rows.get(String(id)) || null,
    _rpCardFirstSeen: new Map(),
    _rpApplyConfirmedApproval: (queueRowId, serverItem) => {
      calls.applied.push({ queueRowId, serverItem });
      if (handlers.applyConfirmed) return handlers.applyConfirmed(queueRowId, serverItem);
      const existing = rows.get(String(queueRowId)) || { queueRowId };
      rows.set(String(queueRowId), { ...existing, ...serverItem });
      return true;
    },
    _rpApproveOptimisticPendingAdd: (id) => {
      calls.paintMarkerAdd.push(String(id));
      if (overrides.paintMarkerAddThrows) throw new Error('paint marker add exploded');
    },
    _rpApproveOptimisticPendingDelete: (id) => {
      calls.paintMarkerDelete.push(String(id));
      if (handlers.paintMarkerDelete) handlers.paintMarkerDelete(id);
    },
    _rpFetchWithOptimisticTimeout: null, // set below so it routes through deps.fetch
    _rpInvalidatePipelineQueueFeedCache: () => {},
    _rpApproveIsLocked: overrides.approveIsLocked || (() => false),
    _orbitStopPipePulse: () => {},
    state: overrides.state || { settings: {}, pipelineData: [] },
    _rpPipelineData: overrides.pipelineData || [],
    pdKeyWinId: (winId) => winId,
    loadPdQueueContent: (winId, slug) => calls.pdReloads.push({ winId, slug }),
    _pdQueuePauseMessageAtApproval: overrides.pauseMessage || (async () => ''),
    refreshPipeline: async () => { calls.refreshes += 1; return handlers.refresh?.('pipeline'); },
    rpPipelineRefresh: async () => { calls.refreshes += 1; calls.fullRefreshes += 1; return handlers.refresh?.('right-panel'); },
    _highComplexNotif: null,
    _highComplexTrackedIds: null,
    _pendingApprovals: overrides.pendingApprovals || new Set(),
    _rpApproveOptimisticPending: overrides.approveOptimisticPending || new Set(),
    _gate1ItemCache: overrides.gate1Cache || {},
    _coordModeShowApprovedImmediate: overrides.coordModeShow || (() => { calls.coordViewSwitches = (calls.coordViewSwitches || 0) + 1; }),
    _setPersistedMsg: () => {},
    fetchCoordinators: () => { calls.coordinatorRefreshes = (calls.coordinatorRefreshes || 0) + 1; },
  };
  deps._rpFetchWithOptimisticTimeout = (url, init) => deps.fetch(url, init);

  const body = DASH_FUNCTIONS.map((name) => extractFunction(dashboardSource, name)).join('\n\n');
  const names = Object.keys(deps);
  const factory = new Function(...names, `${body}\nreturn { ${DASH_FUNCTIONS.join(', ')} };`);
  const api = factory(...names.map((n) => deps[n]));

  return { dom, document, window, core, calls, rows, api, handlers, deps };
}

export function makeButton(document, queueRowId, { attach = true } = {}) {
  const btn = document.createElement('button');
  btn.id = `approve-btn-${queueRowId}`;
  btn.innerHTML = 'Approve';
  btn.setAttribute('title', 'Approve');
  btn.setAttribute('onclick', 'approve()');
  if (attach) document.body.appendChild(btn);
  return btn;
}

export function okResponse(body = { entry: { status: 'pending', statusLabel: 'Queued' } }) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body };
}

export function rejectResponse(status, body) {
  return { ok: false, status, statusText: 'Conflict', json: async () => body };
}

// Mounted production handlers and a real isolated queue DB. The caller sets
// ORBIT_CONFIG_DIR before importing the queue; no production app is started.
export async function createAuthorityRouteHarness(overrides = {}) {
  const queue = await import('../../src/queue.js');
  const config = await import('../../src/config.js');
  const { mountQueueRoutes } = await import('../../src/routes/queue.js');
  const { mountSettingsRoutes } = await import('../../src/routes/settings.js');
  const { mountCoordinatorRoutes } = await import('../../src/routes/coordinator.js');
  const { mountSecurityRoutes } = await import('../../src/routes/security.js');
  const { createNativeApprovalService } = await import('../../src/native-approval-authority.js');
  await queue.initQueue();
  const db = queue.getDb(), routes = new Map(), launches = [], broadcasts = [];
  const app = Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map(method => [method,
    (route, ...handlers) => routes.set(`${method} ${route}`, handlers.at(-1))]));
  const live = config.loadConfig();
  const auth = (_req, _res, next) => next?.();
  const common = { app, config: live, requireLocalhost: auth, requireLocalhostOrToken: auth,
    requireLocalhostOrTokenOrSivantsJwt: auth, activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
    broadcastDeployEvent: value => broadcasts.push(value), spawnClaudeCode: (...args) => launches.push(args),
    markDashboardReady() {}, isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
    parsePromptNumber(content) { return String(content).match(/#(\d+)/)?.[1] || null; },
    shouldEscalateLowPromptReview() { return false; },
    getExecutionSlotStatus() { return { available: true, constraint: null,
      project: { available: true, occupied: 0, limit: 3, remaining: 3 }, global: { available: true, occupied: 0, limit: 4, remaining: 4 } }; },
    syncProjectsFromDisk() {}, getRemoteMcpDevBypassStatus() { return false; },
    resolveSivantsJwt() { return null; }, resolveCodexBinary() {}, resolveGeminiBinary() {},
    antigravityHealthCheck: async () => ({ ok: true }), getClaudePath() {}, getClaudeCliFound() { return false; },
    normalizePromptReviewSettings: value => value, normalizePromptReviewModel: value => value,
    PROMPT_REVIEW_KEY_SERVICE: 'fixture', __dirname: process.env.ORBIT_CONFIG_DIR,
    _coordSubtaskBuffers: new Map(), resolveProject: slug => ({ project: live.projects[slug] }), getSpawnEnv: () => ({}), ...overrides };
  mountQueueRoutes(common); mountSettingsRoutes(common); mountCoordinatorRoutes(common);
  // The three legacy monolith routes are evaluated verbatim with their real
  // policy/config dependencies. This avoids starting Orbit or a live listener.
  const serverSource = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  const serverHandlers = new Map();
  function discoverServerHandlers(node) {
    if (!node?.type) return;
    if (node.type === 'CallExpression' && node.callee.object?.name === 'app'
      && node.callee.property?.name === 'post' && typeof node.arguments[0]?.value === 'string') {
      serverHandlers.set(node.arguments[0].value, node.arguments.at(-1));
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(discoverServerHandlers);
      else if (value?.type) discoverServerHandlers(value);
    }
  }
  discoverServerHandlers(parse(serverSource, { ecmaVersion: 'latest', sourceType: 'module' }));
  const { resolveApprovalPolicy } = await import('../../src/approval-actor-policy.js');
  const { containsDispatchPolicyEnable } = await import('../../src/routes/settings.js');
  const { createRelayPromptMoveCoordinator } = await import('../../src/relay-prompt-move.js');
  const moveFrames = [];
  const moveCoordinator = createRelayPromptMoveCoordinator({ getRow: queue.getById,
    reserve: queue.reservePromptForRelayMove, settleAck: queue.settleRelayMoveAck,
    acceptLate: queue.acceptLateRelayMove, findByRelayPromptId: queue.findRelayMovedPrompt,
    localNodeId: () => 'fixture-sender', localNodeLabel: () => 'Fixture sender',
    sendPrompt: (target, project, content, options) => {
      moveFrames.push({ target, project, content, ...options });
      queueMicrotask(() => moveCoordinator.handleAck({ promptId: options.id, status: 'queued',
        queueRowId: 99001, moveAccepted: true, promptNumber: options.metadata.relayMove.promptNumber }));
      return options.id;
    } });
  for (const route of ['/api/projects/:slug/ship', '/api/projects/:slug/settings', '/api/smoke/auto-approve', '/api/prompts/:id/move-to-node']) {
    const handlerNode = serverHandlers.get(route);
    assert.equal(handlerNode?.type, 'ArrowFunctionExpression', `${route} production handler exists`);
    const handlerSource = serverSource.slice(handlerNode.start, handlerNode.end);
    const dependencies = { config: live, loadConfig: config.loadConfig, resolveApprovalPolicy, containsDispatchPolicyEnable,
      _smokeRequestAuthorized: () => true, _smokeRuntimeReady: () => ({ ok: true }),
      queueGetById: queue.getById, _relayPromptMove: moveCoordinator,
      _relayMoveTargetsForRow: row => [{ nodeId: 'fixture-receiver', nodeLabel: 'Fixture receiver', eligible: true, targetProject: row.project }],
      log() {},
      queueGetPendingApproval: queue.getPendingApproval };
    const names = Object.keys(dependencies);
    routes.set(`post ${route}`, new Function(...names, `return (${handlerSource});`)(...Object.values(dependencies)));
  }
  const security = mountSecurityRoutes(app, { getDb: () => db, resolveProject: common.resolveProject,
    getConfig: config.loadConfig, requireLocalhost: auth, startScheduler: false,
    queueFix: async ({ project, content, metadata }) => ({ success: true, id: queue.enqueue(project, content, metadata, 'pending_approval') }),
    getQueueRow: id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id),
    getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
    account: { readiness: async () => ({ available: false }) }, broadcast: value => broadcasts.push(value) });
  const native = createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true,
    dispatchMove: async ({ rowId, targetNodeId }) => {
      assert.equal(queue.getById(rowId).status, 'pending_approval', 'native move holds the row until reservation');
      const response = await invoke('post /api/prompts/:id/move-to-node', { params: { id: rowId }, body: { targetNodeId } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    } });
  const invoke = async (route, { params = {}, body = {}, headers = {}, query = {} } = {}) => {
    let status = 200, payload;
    assert.ok(routes.has(route), `mounted handler missing: ${route}`);
    await routes.get(route)({ params, body, headers, query }, {
      status(value) { status = value; return this; }, json(value) { payload = value; return this; } });
    return { status, body: payload };
  };
  return { queue, config, db, live, routes, native, security, launches, broadcasts, invoke, moveFrames };
}
