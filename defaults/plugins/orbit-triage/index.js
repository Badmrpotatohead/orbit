'use strict';
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { createClient, DEFAULT_BASE_URL, normalizeBaseUrl } = require('./triage-client');
const { createStore } = require('./state-store');
const { canPoll, allowedProjects, refusal, pendingCount, report } = require('./privacy');
const { createProjectConnection } = require('./project-connection');
const VERSION = require('./manifest.json').version;
const LOCAL_MS = 30000; // Contract: local >=30s; remote uses pollAfterSec.
const HEARTBEAT_MS = 6 * 60 * 60 * 1000;
const BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const PENDING_CAP = 5;

function createBridge(api, { store = createStore(), fetchImpl = globalThis.fetch,
  now = Date.now, random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout,
  orbitVersion: suppliedVersion } = {}) {
  let state, token, client, orbitVersion = suppliedVersion || 'unknown';
  let localTimer, remoteTimer, disposed = false, serial = Promise.resolve();
  let rows = new Map();
  const exclusive = work => {
    const result = serial.then(work);
    serial = result.catch(() => {});
    return result;
  };
  const save = () => store.save(state);
  const active = () => !!state && !disposed && canPoll(token, state.connection);
  const networkReady = () => active() && now() >= state.retryAt;
  const projects = () => api.getProjects() || [];
  const count = () => pendingCount([...rows.values()]);
  function stopTimers() { clearTimer(localTimer); clearTimer(remoteTimer); localTimer = remoteTimer = null; }
  function scheduleLocal() {
    clearTimer(localTimer);
    if (!active()) return;
    localTimer = setTimer(() => { void localTick(); }, LOCAL_MS + Math.floor(random() * 5000));
    localTimer?.unref?.();
  }
  function scheduleRemote() {
    clearTimer(remoteTimer);
    if (!active()) return;
    const at = Math.max(state.nextRemoteAt, state.retryAt);
    remoteTimer = setTimer(() => { void sync(); }, Math.max(0, at - now()) + Math.floor(random() * 5000));
    remoteTimer?.unref?.();
  }
  function configureClient() { client = createClient({ baseUrl: state.baseUrl, getToken: () => token, fetchImpl }); }
  async function call(name, options = {}) {
    const key = name + ':' + (options.id || '');
    const hash = createHash('sha256').update(JSON.stringify(options.body ?? null)).digest('hex');
    if (state.invalidBodies[key]?.includes(hash)) return null; // 400: never retry the same body, including after restart.
    try { return await client.call(name, options); }
    catch (error) {
      if (error.status === 400) {
        (state.invalidBodies[key] ||= []).push(hash);
        api.log(`Triage ${name} invalid_request`); await save();
      }
      throw error;
    }
  }
  async function failed(error) {
    if (!state) return; // A corrupt local file must not escape async activation.
    if ([401, 410].includes(error.status)) {
      state.connection = 'disconnected'; state.message = 'Disconnected. Pair again in Triage settings.'; stopTimers();
    } else if (error.status === 426) {
      state.connection = 'upgrade'; state.message = 'Update Orbit'; stopTimers();
    } else {
      state.failures++;
      const delay = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** Math.min(state.failures - 1, 3));
      state.retryAt = now() + Math.max(delay, (error.retryAfterSec || 0) * 1000);
      state.message = 'Triage could not sync. Orbit will try again.';
    }
    try { await save(); }
    catch {
      state.connection = 'disconnected'; state.message = 'Triage local data could not be saved. Check available storage and reopen Orbit.';
      stopTimers();
    }
  }
  function readRow(item) {
    let row = item.rowId ? api.getQueuedPrompt(item.rowId, { strict: true }) : null;
    if (row?.replacedByQueueId && row.headQueueId && String(row.headQueueId) !== String(row.id)) {
      const head = api.getQueuedPrompt(row.headQueueId, { strict: true });
      if (head) row = head;
    }
    if (row) {
      item.rowId = String(row.id);
      state.readbackV2 = row.readbackVersion === 2;
    }
    rows.set(item.fixRequestId, row);
    return row;
  }
  async function recover() {
    rows = new Map();
    for (const item of Object.values(state.linked)) {
      if (item.externalRef && typeof api.findQueuedPromptByExternalRef === 'function') {
        const existing = api.findQueuedPromptByExternalRef(item.externalRef);
        if (existing) { item.rowId = String(existing.id); item.deduplicated = true; }
      }
      readRow(item);
    }
  }
  function privateValues() {
    const hidden = projects().filter(p => !state.allowed.includes(p.slug));
    return [token, ...hidden.flatMap(p => [p.slug, p.name]), ...projects().map(p => p.path)].filter(Boolean);
  }
  async function heartbeat() {
    const body = { orbitVersion, pluginVersion: VERSION, capabilities: { readbackV2: state.readbackV2 },
      projects: allowedProjects(projects(), state.allowed), paused: state.paused, pendingCount: count() };
    const fingerprint = JSON.stringify(body);
    if (state.heartbeat === fingerprint && now() - state.heartbeatAt < HEARTBEAT_MS) return true;
    const response = await call('heartbeat', { body });
    if (!response) return false;
    state.pollAfterSec = response.pollAfterSec;
    if (state.lastWorkAt != null) state.nextRemoteAt = state.lastWorkAt + state.pollAfterSec * 1000;
    state.heartbeat = fingerprint; state.heartbeatAt = now();
    if (Number(response.minPluginVersion.split('.')[0]) > 1 ||
        response.minPluginVersion.localeCompare(VERSION, undefined, { numeric: true }) > 0) {
      state.connection = 'upgrade'; state.message = 'Update Orbit'; stopTimers();
    }
    await save();
    return state.connection === 'connected';
  }
  async function acknowledge(item, row) {
    const body = { orbitRowId: String(row?.id ?? item.rowId),
      promptNumber: row?.promptNumber == null ? item.promptNumber ?? null : String(row.promptNumber),
      phase: row?.readbackVersion === 2 ? row.phase : null, status: row?.status || item.status,
      deduplicated: item.deduplicated === true };
    if (await call('queued', { id: item.fixRequestId, body })) {
      item.acknowledged = true;
      await save();
    }
  }
  async function requestAction(item, action) {
    try { await action(); }
    catch (error) {
      if (error.status === 404) {
        if (!state.ignoredRequests.includes(item.fixRequestId)) state.ignoredRequests.push(item.fixRequestId);
        delete state.linked[item.fixRequestId]; rows.delete(item.fixRequestId); await save();
      }
      else if (error.status === 409) { item.leaseLost = true; await save(); }
      else throw error;
    }
  }
  async function reports(requested = new Set()) {
    for (const item of Object.values(state.linked)) {
      const row = readRow(item);
      if (!item.acknowledged || item.leaseLost || !item.rowId) continue;
      const body = report(row, item.rowId, privateValues());
      const fingerprint = JSON.stringify(body);
      // A remote missing snapshot can diverge from our persisted fingerprint.
      // Reconcile only an available row when /work explicitly asks for it.
      if (fingerprint === item.reported && !(row && requested.has(item.fixRequestId))) continue;
      await requestAction(item, async () => {
        if (await call('report', { id: item.fixRequestId, body })) { item.reported = fingerprint; await save(); }
      });
    }
  }
  async function claim(request) {
    const id = request.fixRequestId;
    try { if (!await call('claim', { id })) return; }
    catch (error) {
      if (error.status === 404) { state.ignoredRequests.push(id); await save(); return; }
      if (error.status === 409) return;
      throw error;
    }
    let item = state.linked[id];
    // Lookup on every claim, even if an intent was never persisted before a crash.
    const existing = api.findQueuedPromptByExternalRef(request.externalRef);
    if (existing) {
      item = state.linked[id] = { ...item, fixRequestId: id, externalRef: request.externalRef,
        rowId: String(existing.id), deduplicated: true, leaseLost: false };
      readRow(item); await save();
      await requestAction(item, () => acknowledge(item, readRow(item) || existing));
      return;
    }
    const denied = refusal(request.project, projects(), state.allowed);
    if (denied) { await requestAction({ fixRequestId: id }, () => call('rejected', { id, body: denied })); return; }
    // Persist only recovery identifiers, never the remote prompt or title.
    item = state.linked[id] = { fixRequestId: id, externalRef: request.externalRef, acknowledged: false };
    await save();
    let result;
    try {
      const input = { project: request.project, title: request.title, body: request.body, externalRef: request.externalRef };
      if (request.origin != null) input.origin = request.origin;
      result = await api.queuePrompt(input);
    } catch { result = { error: 'queue_error' }; }
    if (!result?.queued || !result.id) {
      // The host is idempotent too; do not echo its error (it can contain paths).
      const error = String(result?.error || '');
      const reason = /too long/i.test(error) ? 'too_long' : /header|routing/i.test(error) ? 'header_gate' : 'queue_error';
      delete state.linked[id]; await save();
      await requestAction(item, () => call('rejected', { id, body: { reason, message: 'Orbit refused this request. Review it in Triage.' } }));
      return;
    }
    Object.assign(item, { rowId: String(result.id), promptNumber: result.promptNumber == null ? null : String(result.promptNumber),
      status: result.status, deduplicated: result.deduplicated === true });
    const row = readRow(item);
    await save(); // Queueing succeeded: crash recovery can now finish /queued.
    if (!item.deduplicated) api.showToast(`Triage queued #${result.promptNumber ?? result.id} — awaiting your approval`, 'info');
    await requestAction(item, () => acknowledge(item, row || result));
  }
  async function syncWork() {
    if (!networkReady()) return;
    // A local read must precede the cap, including at startup and manual sync.
    for (const item of Object.values(state.linked)) readRow(item);
    await heartbeat();
    if (!active()) return;
    const work = await call('work');
    if (!work) return;
    // The saved fingerprint only proves a previous write succeeded. Compare
    // Triage's current catalog with the live, locally approved projection.
    const catalogHash = createHash('sha256').update(JSON.stringify(allowedProjects(projects(), state.allowed)), 'utf8').digest('hex');
    if (work.projectCatalogHash !== undefined && work.projectCatalogHash !== catalogHash) {
      state.heartbeat = null;
      if (!await heartbeat()) throw new Error('Triage heartbeat unavailable.');
      state.lastWorkAt = now();
      state.nextRemoteAt = state.lastWorkAt + state.pollAfterSec * 1000;
      state.failures = 0; state.retryAt = 0; state.message = null;
      await save();
      api.log('Triage project catalog reconciled.');
      // Claimable work was computed against the old catalog. Never consume it.
      return;
    }
    state.lastWorkAt = now();
    state.pollAfterSec = work.pollAfterSec;
    const remoteIds = new Set(work.track.map(item => item.fixRequestId));
    for (const [id, item] of Object.entries(state.linked)) {
      if (item.acknowledged && !remoteIds.has(id)) { delete state.linked[id]; rows.delete(id); }
    }
    for (const tracked of work.track) {
      if (state.ignoredRequests.includes(tracked.fixRequestId)) continue;
      const item = state.linked[tracked.fixRequestId] ||= { fixRequestId: tracked.fixRequestId };
      // Keep a locally-followed successor until the server sees its report.
      if (!item.rowId) item.rowId = tracked.orbitRowId;
      item.acknowledged = true; item.leaseLost = false; readRow(item);
    }
    await save();
    // Complete a crash between queue and queued even if /work omits the claim.
    for (const item of Object.values(state.linked)) {
      if (item.rowId && !item.acknowledged && !item.leaseLost) await requestAction(item, () => acknowledge(item, readRow(item)));
    }
    if (!state.paused && typeof api.findQueuedPromptByExternalRef === 'function') {
      for (const request of work.claimable) {
        if (count() >= PENDING_CAP) break;
        if (state.ignoredRequests.includes(request.fixRequestId)) continue;
        await claim(request);
      }
    }
    await reports(new Set(work.track.filter(item => item.requestReport === true).map(item => item.fixRequestId)));
    await heartbeat(); // Publish changed pending count/capability, never full-rate duplicates.
    state.lastSync = now(); state.failures = 0; state.retryAt = 0;
    state.message = null;
    state.nextRemoteAt = now() + state.pollAfterSec * 1000;
    await save();
  }
  function sync() {
    return exclusive(async () => {
      try { await ready; await syncWork(); } catch (error) { await failed(error); }
      finally { scheduleRemote(); }
      return status();
    });
  }
  function localTick() {
    return exclusive(async () => {
      try {
        await ready;
        if (!active()) return status();
        for (const item of Object.values(state.linked)) readRow(item);
        if (networkReady()) {
          await reports();
          // Pending count, capability and project changes also need a heartbeat.
          // Its fingerprint keeps unchanged local reads completely off the network.
          await heartbeat();
        }
        await save();
      } catch (error) { await failed(error); }
      finally { scheduleLocal(); scheduleRemote(); }
      return status();
    });
  }
  function status() {
    if (!state) return { error: 'Triage local data is unavailable.' };
    return { connection: state.connection, workspace: state.workspace, baseUrl: state.baseUrl,
      paused: state.paused, message: !state.readbackV2 && token ? 'Update Orbit' : state.message,
      lastSync: state.lastSync, nextCheckIn: active() ? Math.max(state.nextRemoteAt, state.retryAt) : null,
      pendingCount: count(), readbackV2: state.readbackV2,
      projects: projects().map(p => ({ slug: p.slug, name: p.name || p.slug, allowed: state.allowed.includes(p.slug) })),
      linked: Object.values(state.linked).map(item => {
        const row = rows.get(item.fixRequestId);
        return { fixRequestId: item.fixRequestId, orbitRowId: item.rowId || null,
          promptNumber: row?.promptNumber ?? item.promptNumber ?? null,
          status: item.leaseLost ? 'Claim held elsewhere; review Orbit row' : row?.status ?? (item.rowId ? 'Removed' : 'Recovering'),
          phase: row?.phase || null };
      }) };
  }
  const ready = (async () => {
    const loaded = await store.load();
    state = { allowed: [], linked: {}, workspace: null, installId: null, paused: false, heartbeat: null, heartbeatAt: 0,
      nextRemoteAt: 0, lastWorkAt: null, retryAt: 0, lastSync: null, failures: 0, invalidBodies: {}, ignoredRequests: [], connection: 'connected',
      message: null, ...loaded, readbackV2: typeof api.findQueuedPromptByExternalRef === 'function' };
    token = api.getSecret('INSTALL_TOKEN');
    // Once paired, the endpoint is pinned locally; editing config cannot send a token to a different host.
    state.baseUrl = normalizeBaseUrl(state.baseUrl || api.getSecret('BASE_URL') || DEFAULT_BASE_URL);
    configureClient();
    if (!suppliedVersion) {
      // Packaged host roots can be app.asar.unpacked, while package.json stays in app.asar.
      const roots = [process.env.ORBIT_HOST_ROOT, process.resourcesPath && join(process.resourcesPath, 'app.asar')].filter(Boolean);
      for (const root of roots) {
        try {
          const version = JSON.parse(await fs.readFile(join(root, 'package.json'), 'utf8')).version;
          if (version) { orbitVersion = version; break; }
        } catch { /* No machine metadata is sent. */ }
      }
    }
    if (!token) state.connection = 'unpaired';
    if (active()) { await recover(); await save(); scheduleLocal(); scheduleRemote(); }
  })();
  // activate() is synchronous in Orbit's host; contain asynchronous initialization failures.
  void ready.catch(() => { stopTimers(); api.log('Triage local initialization failed.'); });

  async function panelWork(work) {
    return exclusive(async () => {
      try { await ready; await work(); }
      catch (error) {
        if (state) await failed(error);
        return { error: 'Triage could not complete this action. Check the address or pairing code and try again.' };
      } finally { if (state) { scheduleLocal(); scheduleRemote(); } }
      return status();
    });
  }
  const connection = createProjectConnection({ getState: () => state, projects,
    call: (name, options) => client.call(name, options), save, heartbeat,
    approve: (plan, execute) => api.approveTriageConnection(plan, execute) });
  const agentWork = (method, args) => exclusive(async () => {
    try { await ready; return await connection[method](args); }
    catch { return { error: 'Triage connection action unavailable. Check pairing, bridge support and the project plan in Orbit.' }; }
  });
  return {
    ready, sync, localTick,
    projectStatus: args => agentWork('status', args),
    connectProject: args => agentWork('connect', args),
    projectTickets: args => agentWork('tickets', args),
    status: async () => { try { await ready; return status(); } catch { return { error: 'Triage local data is unavailable.' }; } },
    pair: args => panelWork(async () => {
      if (token && state.connection === 'connected') throw new Error('Unpair before changing workspace.');
      const baseUrl = normalizeBaseUrl(args.baseUrl || DEFAULT_BASE_URL);
      const pairing = createClient({ baseUrl, getToken: () => null, fetchImpl });
      const response = await pairing.call('pair', { body: { code: String(args.code || '').trim().toUpperCase(),
        installLabel: String(args.installLabel || 'Orbit').trim(), orbitVersion, pluginVersion: VERSION } });
      const saved = await api.setSecret('INSTALL_TOKEN', response.token);
      if (saved?.ok === false || api.getSecret('INSTALL_TOKEN') !== response.token) throw new Error('Token could not be saved.');
      token = response.token;
      // A new install/workspace never inherits another workspace's links or allowed list.
      Object.assign(state, { baseUrl, workspace: response.workspace, installId: response.installId,
        allowed: [], linked: {}, connectionResults: {}, heartbeat: null, heartbeatAt: 0, invalidBodies: {}, ignoredRequests: [], paused: false,
        failures: 0, retryAt: 0, nextRemoteAt: now(), lastWorkAt: null, lastSync: null, connection: 'connected', message: null });
      rows.clear(); configureClient(); await save(); await heartbeat();
    }),
    unpair: () => panelWork(async () => {
      // Keep token on a transient failure so the operator can retry revocation.
      if (token) {
        try { await client.call('unpair'); } catch (error) { if (![401, 410].includes(error.status)) throw error; }
      }
      await api.setSecret('INSTALL_TOKEN', '');
      if (api.getSecret('INSTALL_TOKEN')) throw new Error('Token could not be cleared.');
      token = null; stopTimers(); rows.clear();
      Object.assign(state, { workspace: null, installId: null, linked: {}, allowed: [], connectionResults: {}, connection: 'unpaired', message: null });
      await save();
    }),
    setAllowed: args => panelWork(async () => {
      if (!Array.isArray(args.projects) || args.projects.some(slug => typeof slug !== 'string')) throw new Error('Invalid projects.');
      const known = new Set(projects().map(p => p.slug));
      state.allowed = [...new Set(args.projects)].filter(slug => known.has(slug));
      await save(); if (networkReady()) await heartbeat();
    }),
    pause: args => panelWork(async () => {
      if (typeof args.paused !== 'boolean') throw new Error('Invalid pause value.');
      state.paused = args.paused; await save(); if (networkReady()) await heartbeat();
    }),
    dispose() { disposed = true; stopTimers(); },
  };
}

let bridge;
function panelTool(name, properties, required, handler) {
  return { name, description: `Triage panel: ${name.slice(7).replaceAll('_', ' ')}.`, panelOnly: true, isListed: () => false,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    handler: args => bridge ? handler(args || {}) : { error: 'Triage is starting.' } };
}
const pluginTools = {
  triage_pair: panelTool('triage_pair', { code: { type: 'string' }, baseUrl: { type: 'string' }, installLabel: { type: 'string' } }, ['code'], args => bridge.pair(args)),
  triage_unpair: panelTool('triage_unpair', {}, [], () => bridge.unpair()),
  triage_status: panelTool('triage_status', {}, [], () => bridge.status()),
  triage_sync_now: panelTool('triage_sync_now', {}, [], () => bridge.sync()),
  triage_set_allowed: panelTool('triage_set_allowed', { projects: { type: 'array', items: { type: 'string' } } }, ['projects'], args => bridge.setAllowed(args)),
  triage_pause: panelTool('triage_pause', { paused: { type: 'boolean' } }, ['paused'], args => bridge.pause(args)),
};
function activate(api) { bridge?.dispose(); bridge = createBridge(api); }
const agentTools = {
  orbit_triage_status: args => bridge ? bridge.projectStatus(args) : { error: 'Triage is starting.' },
  orbit_triage_connect_project: args => bridge ? bridge.connectProject(args) : { error: 'Triage is starting.' },
  orbit_triage_tickets: args => bridge ? bridge.projectTickets(args) : { error: 'Triage is starting.' },
};
module.exports = { activate, pluginTools, agentTools, createBridge };
