// #7876 — The viewed machine is a renderer preference, never project authority.
(function installSelectedWorkspace(global) {
  'use strict';

  const SELECTION_KEY = 'orbit.selected-workspace.v1';
  const LOCAL_ID_KEY = 'orbit.local-node-id.v1';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const listeners = new Set();
  const normalizeId = (value) => {
    const id = String(value || '').trim().toLowerCase();
    return UUID.test(id) ? id : '';
  };
  const read = (key) => { try { return global.localStorage?.getItem(key) || ''; } catch { return ''; } };
  const write = (key, value) => { try { global.localStorage?.setItem(key, value); } catch { /* unavailable storage */ } };
  let saved = null;
  try { saved = JSON.parse(read(SELECTION_KEY)); } catch { /* first launch */ }
  let localId = normalizeId(read(LOCAL_ID_KEY));
  let selectedId = normalizeId(saved?.nodeId) || localId;
  let selectedLabel = String(saved?.nodeLabel || 'This machine').slice(0, 120);
  let roster = new Map();
  const registrations = new Map();
  const queueRows = new Map();
  const settingsBaseline = new Map();
  const controllerSettings = new Set([
    'theme', 'layout', 'pdTabConfigs', 'subTabColors', 'projectOrder',
    'pipelineFeedMode', 'pipelineProjectFilter', 'selectedWorkspace', 'uiMode',
    'primaryNode', 'primaryNodeId', 'accountId', 'port',
    'closeToTray', 'launchAtStartup', 'devtoolsRemoteDebugging',
  ]);
  let rosterLoaded = false;
  let rosterError = false;
  let generation = 0;
  let documentNodeId = selectedId;

  function snapshot() {
    const node = roster.get(selectedId);
    const isLocal = !selectedId || (!!localId && selectedId === localId);
    let availability = !rosterLoaded ? 'checking' : node ? 'online' : 'removed';
    if (node?.compatibility === 'incompatible' || node?.protocolCompatible === false) availability = 'incompatible';
    if (node && !isLocal && !node.capabilities?.includes?.('node-workspace-v1')) availability = 'incompatible';
    if (node?.online === false) availability = 'offline';
    if (rosterError && !isLocal) availability = 'connection_unavailable';
    return Object.freeze({
      nodeId: selectedId,
      nodeLabel: String(node?.nodeLabel || selectedLabel || (isLocal ? 'This machine' : 'Unknown machine')),
      isLocal,
      online: availability === 'online',
      availability,
      generation,
    });
  }

  function notify() {
    const value = snapshot();
    for (const listener of listeners) { try { listener(value); } catch (error) { global.console?.warn?.('[workspace] listener failed', error); } }
  }

  function updateRoster(nodes) {
    const next = new Map();
    const entries = Array.isArray(nodes) ? nodes : [];
    for (const node of entries) {
      const id = normalizeId(node?.stableNodeId || node?.localNodeId || node?.nodeId || node?.node_id || node?.id);
      if (!id) continue;
      if (node?.isLocal === true) {
        localId = id;
        write(LOCAL_ID_KEY, id);
      }
      next.set(id, { ...node, nodeId: id, nodeLabel: String(node?.nodeLabel || node?.label || node?.name || id).slice(0, 120) });
    }
    roster = next;
    rosterLoaded = true;
    rosterError = false;
    if (!selectedId && localId) selectedId = localId;
    if (!documentNodeId && localId && generation === 0) documentNodeId = localId;
    const selected = roster.get(selectedId);
    if (selected) selectedLabel = selected.nodeLabel;
    if (selectedId) write(SELECTION_KEY, JSON.stringify({ nodeId: selectedId, nodeLabel: selectedLabel }));
    notify();
    return snapshot();
  }
  function markRosterError() { rosterError = true; notify(); }

  function select(nodeId, { reload = true } = {}) {
    const id = normalizeId(nodeId);
    if (!id) return false;
    if (id === selectedId) return true;
    selectedId = id;
    selectedLabel = roster.get(id)?.nodeLabel || id;
    generation += 1;
    write(SELECTION_KEY, JSON.stringify({ nodeId: id, nodeLabel: selectedLabel }));
    notify();
    // A fresh renderer discards project-scoped singleton caches, windows and
    // subscriptions. The generation still fences requests racing this reload.
    if (reload) global.location?.reload?.();
    return true;
  }

  const capture = () => snapshot();
  // Discovering this machine's stable ID does not switch the workspace.
  const isCurrent = (captured) => !!captured && captured.generation === generation
    && (captured.nodeId === selectedId || (!captured.nodeId && captured.isLocal && selectedId === localId));
  const key = (projectId = '', runId = '') => JSON.stringify([selectedId, String(projectId), String(runId)]);
  function registrationFor(slug, nodeId = selectedId) {
    const bound = registrations.get(JSON.stringify([nodeId, slug]));
    if (bound) return { state: 'registered', project: bound };
    const node = roster.get(nodeId);
    if (!node || !Array.isArray(node.projects)) return { state: 'unknown', project: null };
    const project = node.projects.find(item => item?.slug === slug || item?.projectId === slug) || null;
    return { state: project ? 'registered' : 'missing', project };
  }
  function recordProjects(nodeId, payload) {
    const projects = Array.isArray(payload?.projects) ? payload.projects : Array.isArray(payload) ? payload : null;
    if (!projects) return;
    for (const project of projects) {
      const slug = String(project?.slug || '').trim();
      if (!slug) continue;
      if (project.workspaceRegistration) {
        registrations.set(JSON.stringify([nodeId, slug]), { ...project, ...project.workspaceRegistration });
      }
    }
    const node = roster.get(nodeId);
    if (node) node.projects = projects;
  }
  function recordQueue(nodeId, path, payload) {
    const match = /^\/queue\/([a-zA-Z0-9_-]+)$/.exec(path);
    const project = match?.[1];
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : null;
    if (!rows) return;
    for (const row of rows) {
      const id = row?.queueRowId ?? row?.id;
      const slug = String(row?.project || row?.slug || project || '').trim();
      if (id != null && slug) queueRows.set(JSON.stringify([nodeId, String(id)]), slug);
    }
  }
  function bindQueueRow(rowId, project, nodeId = selectedId) {
    if (rowId == null || !String(project || '').trim()) return;
    queueRows.set(JSON.stringify([nodeId, String(rowId)]), String(project).trim());
  }
  function displayMode() {
    const taken = capture();
    if (taken.isLocal || !taken.nodeId) return null;
    const mode = read(`orbit.remote-ui-mode.v1:${taken.nodeId}`);
    return mode === 'basic' || mode === 'advanced' ? mode : null;
  }
  function saveDisplayMode(mode) {
    const taken = capture();
    if (taken.isLocal || !taken.nodeId || generation > 0 || !['basic', 'advanced'].includes(mode)
        || typeof global.localStorage?.setItem !== 'function') return false;
    try { global.localStorage?.setItem(`orbit.remote-ui-mode.v1:${taken.nodeId}`, mode); }
    catch { return false; }
    const baseline = settingsBaseline.get(taken.nodeId);
    if (baseline) baseline.uiMode = mode;
    return true;
  }
  async function ensureRegistration(slug, captured = capture()) {
    if (!captured || captured.isLocal) return null;
    if (!isCurrent(captured) || generation > 0) throw new global.DOMException('Workspace changed.', 'AbortError');
    let project = registrationFor(slug, captured.nodeId).project;
    if (project?.registrationId && project?.registrationRevision != null) return project;
    const response = await global.fetch('/projects', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Could not load ${captured.nodeLabel}'s project registrations (${response.status}).`);
    await response.json();
    if (!isCurrent(captured) || generation > 0) throw new global.DOMException('Workspace changed.', 'AbortError');
    project = registrationFor(slug, captured.nodeId).project;
    if (!project?.registrationId || project?.registrationRevision == null) {
      throw new Error(`${slug} has no current registration on ${captured.nodeLabel}.`);
    }
    return project;
  }
  // Only named controller/account routes stay on this machine. All ordinary
  // data routes cross the finite authenticated gateway. The gateway itself
  // rejects any operation for which it has no explicit remote adapter.
  const controllerRoutes = [
    /^\/api\/nodes(?:\/|$)/,
    /^\/relay\/(?:status|send|outbound)(?:\/|$)/,
    /^\/(?:health|version|node\/info)(?:\/|$)/,
    /^\/api\/auth\/(?:abort|validate-token)$/,
    /^\/api\/sivants\/(?:token|manual-token)$/,
    /^\/api\/(?:account|subscription|notifications)(?:\/|$)/,
    // #8612 — Settings -> Swarm covers every machine from this controller; its
    // "this machine" row is always the controller. Other machines are reached
    // through orbit.workspace.request with their own node ID.
    /^\/api\/swarm-settings$/,
  ];
  const workspaceRoutes = [
    /^\/status(?:\/|$)/, /^\/projects(?:\/|$)/,
    /^\/queue(?:\/|$)/, /^\/prompt(?:\/|$)/,
    /^\/completions(?:\/|$)/, /^\/config\/(?:settings|model-tiers|projects)(?:\/|$)/,
    /^\/config(?:\/|$)/,
    /^\/(?:files|servers|git|context|agent)(?:\/|$)/,
    /^\/api\/(?:projects|project|project-groups|queue|prompts|history|git|files|context|dev-servers|servers|runs|status|workspace|settings)(?:\/|$)/,
  ];
  function routeRequest(input, options = {}) {
    const taken = capture();
    let url;
    try {
      url = new URL(typeof input === 'string' ? input : input?.url || String(input), global.location.href);
    } catch { return { input, captured: taken }; }
    if (url.origin !== global.location.origin) {
      if ((generation > 0 || (taken.nodeId && !taken.isLocal)) && foreignLoopbackUrl(input)) {
        return { input, captured: taken, error: 'A localhost address on this controller cannot open the selected machine.' };
      }
      return { input, captured: taken };
    }
    if (/^\/api\/workspace-nodes\/v1\//.test(url.pathname)) {
      return { input, captured: taken, error: 'Direct workspace gateway requests are unavailable in the dashboard.' };
    }
    if (controllerRoutes.some(pattern => pattern.test(url.pathname))) return { input, captured: taken, controller: true };
    if (generation > 0) return { input, captured: taken, error: 'Workspace switch is in progress. Wait for the selected machine to load.' };
    if (taken.isLocal || !taken.nodeId) return { input, captured: taken };
    if (!workspaceRoutes.some(pattern => pattern.test(url.pathname))) {
      return { input, captured: taken, error: 'This control is unavailable for the selected machine.' };
    }
    if (['offline', 'removed', 'incompatible', 'connection_unavailable'].includes(taken.availability)) {
      return { input, captured: taken, error: `${taken.nodeLabel} is ${taken.availability}.` };
    }
    if (typeof input !== 'string') return { input, captured: taken, error: 'This request type is unavailable for the selected machine.' };
    const method = String(options?.method || 'GET').toUpperCase();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    let bodyOverride;
    if (url.pathname === '/config/settings' && method === 'POST') {
      let submitted;
      try { submitted = JSON.parse(options?.body || '{}'); }
      catch { return { input, captured: taken, error: 'Settings payload is invalid.' }; }
      if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) {
        return { input, captured: taken, error: 'Settings payload is invalid.' };
      }
      const baseline = settingsBaseline.get(taken.nodeId);
      if (!baseline) return { input, captured: taken, error: 'Load this machine’s settings before changing them.' };
      const changed = Object.fromEntries(Object.entries(submitted).filter(([name, value]) =>
        JSON.stringify(value) !== JSON.stringify(baseline[name])));
      const keys = Object.keys(changed);
      if (keys.length === 0) return { input, captured: taken, noChange: true };
      const displayModeChange = keys.includes('uiMode') ? submitted.uiMode : null;
      if (keys.includes('uiMode') && !['basic', 'advanced'].includes(displayModeChange)) {
        return { input, captured: taken, error: 'Invalid display mode.' };
      }
      const controllerKeys = keys.filter(name => name !== 'uiMode' && controllerSettings.has(name));
      const machineKeys = keys.filter(name => !controllerSettings.has(name));
      if (controllerKeys.length && controllerKeys.length !== keys.length) {
        return { input, captured: taken, error: 'Controller preferences and machine settings must be saved separately.' };
      }
      if (controllerKeys.length) return { input, captured: taken, controller: true,
        path: url.pathname, method, bodyOverride: JSON.stringify(changed) };
      if (displayModeChange && machineKeys.length) {
        return { input, captured: taken, error: 'Display mode and machine settings must be saved separately.' };
      }
      if (!machineKeys.length) return { input, captured: taken, displayModeOnly: true, displayMode: displayModeChange };
      bodyOverride = JSON.stringify(Object.fromEntries(machineKeys.map(name => [name, changed[name]])));
    }
    let projectSlug = /^\/(?:prompt|queue|completions|projects|files|servers|git|context)\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(url.pathname)?.[1]
      || /^\/api\/(?:projects|project|git|files|context|servers|dev-servers)\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(url.pathname)?.[1]
      || /^\/config\/project(?:-field)?\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(url.pathname)?.[1];
    const rowId = /^\/api\/(?:queue|prompts)\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
    if (rowId) projectSlug = queueRows.get(JSON.stringify([taken.nodeId, rowId]));
    if (url.pathname === '/queue/approve-all') {
      try { projectSlug = String(JSON.parse(options?.body || '{}')?.project || '').trim(); }
      catch { projectSlug = ''; }
      if (mutating && !projectSlug) {
        return { input, captured: taken, error: 'Select a project before approving prompts on this machine.' };
      }
    }
    if (url.pathname === '/api/queue/pause') {
      let bodyProject = '';
      try { bodyProject = String(JSON.parse(options?.body || '{}')?.project || '').trim(); } catch { /* invalid body remains server-owned */ }
      projectSlug = String(url.searchParams.get('project') || bodyProject || '').trim() || null;
    }
    let registration = null;
    const rowBoundRead = !!rowId && /^\/api\/prompts\/\d+\/(?:move-targets|move-preflight)$/.test(url.pathname);
    if ((mutating || rowBoundRead) && projectSlug) {
      registration = registrationFor(projectSlug, taken.nodeId).project;
      if (!/^project_[0-9a-f-]{36}$/i.test(String(registration?.projectId || ''))
        || !registration?.registrationId || registration?.registrationRevision == null) {
        return { input, captured: taken, error: `${projectSlug} has no current registration on ${taken.nodeLabel}. Refresh projects before changing it.` };
      }
    } else if ((mutating || rowBoundRead) && rowId) {
      return { input, captured: taken, error: 'This queue row has no captured project registration.' };
    }
    const prefix = `/api/workspace-nodes/v1/${encodeURIComponent(taken.nodeId)}`;
    return { input: prefix + url.pathname + url.search + url.hash, captured: taken, routed: true,
      path: url.pathname, method, registration, projectSlug, bodyOverride };
  }
  function fenceBody(response, route) {
    const captured = route?.captured;
    if (!response || !captured) return response;
    const recordPayload = (body) => {
      if (!route?.routed || !response.ok) return;
      if (route.path === '/projects') recordProjects(captured.nodeId, body);
      else if (route.path.startsWith('/queue/')) recordQueue(captured.nodeId, route.path, body);
      else if (route.path === '/config/settings' && route.method === 'GET' && body && typeof body === 'object') {
        settingsBaseline.set(captured.nodeId, JSON.parse(JSON.stringify(body)));
      }
    };
    for (const method of ['json', 'text', 'blob', 'arrayBuffer', 'formData']) {
      if (typeof response[method] !== 'function') continue;
      const original = response[method].bind(response);
      Object.defineProperty(response, method, { configurable: true, writable: true, value: async (...args) => {
        if (!isCurrent(captured)) throw new global.DOMException('Workspace changed while reading the response', 'AbortError');
        const body = await original(...args);
        if (!isCurrent(captured)) throw new global.DOMException('Workspace changed while reading the response', 'AbortError');
        if (method === 'json') recordPayload(body);
        else if (route?.routed && method === 'arrayBuffer' &&
            (['/projects', '/config/settings'].includes(route.path) || route.path.startsWith('/queue/'))) {
          try { recordPayload(JSON.parse(new global.TextDecoder().decode(body))); } catch { /* non-JSON response */ }
        }
        return body;
      } });
    }
    if (typeof response.clone === 'function') {
      const clone = response.clone.bind(response);
      Object.defineProperty(response, 'clone', { configurable: true, writable: true, value: () => fenceBody(clone(), route) });
    }
    return response;
  }
  // These three values arrange this renderer's sidebar and tabs. A remote
  // selection keeps its own display copy; local selection retains server prefs.
  function remoteDisplayPreference(input, options) {
    const taken = capture();
    if (!taken.nodeId || taken.isLocal || typeof input !== 'string') return null;
    let url;
    try { url = new URL(input, global.location.href); } catch { return null; }
    if (url.origin !== global.location.origin) return null;
    const defaults = {
      '/config/project-order': [],
      '/config/pd-tab-configs': {},
      '/config/sub-tab-colors': { subTabColors: {} },
    };
    if (!Object.hasOwn(defaults, url.pathname)) return null;
    const route = { captured: taken };
    const jsonResponse = (payload, status = 200) => fenceBody(new global.Response(JSON.stringify(payload), {
      status, headers: { 'Content-Type': 'application/json' },
    }), route);
    if (generation > 0) return jsonResponse({ error: 'Workspace switch is in progress.' }, 503);
    const storageKey = `orbit.remote-display-pref.v1:${taken.nodeId}:${url.pathname}`;
    let preferenceValue = defaults[url.pathname];
    try {
      const raw = global.localStorage?.getItem(storageKey);
      if (raw) preferenceValue = JSON.parse(raw);
    } catch { /* browser storage is optional */ }
    const method = String(options?.method || 'GET').toUpperCase();
    if (method === 'GET') return jsonResponse(preferenceValue);
    if (method !== 'POST') return jsonResponse({ error: 'Display preference method unavailable.' }, 405);
    let body;
    try { body = JSON.parse(options?.body || ''); } catch { return jsonResponse({ error: 'Invalid display preference.' }, 400); }
    if (url.pathname === '/config/project-order') {
      if (!Array.isArray(body) || body.some(slug => typeof slug !== 'string')) return jsonResponse({ error: 'Invalid project order.' }, 400);
      preferenceValue = body;
    } else if (url.pathname === '/config/pd-tab-configs') {
      if (!body || typeof body.slug !== 'string' || !body.config || typeof body.config !== 'object') {
        return jsonResponse({ error: 'Invalid tab configuration.' }, 400);
      }
      preferenceValue = { ...(preferenceValue && typeof preferenceValue === 'object' && !Array.isArray(preferenceValue) ? preferenceValue : {}), [body.slug]: body.config };
    } else {
      if (!body?.subTabColors || typeof body.subTabColors !== 'object' || Array.isArray(body.subTabColors)) {
        return jsonResponse({ error: 'Invalid tab colors.' }, 400);
      }
      preferenceValue = { subTabColors: body.subTabColors };
    }
    if (!isCurrent(taken)) return jsonResponse({ error: 'Workspace changed.' }, 503);
    if (typeof global.localStorage?.setItem !== 'function') return jsonResponse({ error: 'Display preference storage unavailable.' }, 507);
    try { global.localStorage?.setItem(storageKey, JSON.stringify(preferenceValue)); }
    catch { return jsonResponse({ error: 'Display preference storage unavailable.' }, 507); }
    return jsonResponse({ ok: true });
  }
  // Installed in the head, before onboarding's early requests and the later
  // auth wrapper. The auth wrapper calls through this function; gateway URLs
  // are explicitly exempt above, so they are never rewritten twice.
  if (typeof global.fetch === 'function') {
    const originalFetch = global.fetch.bind(global);
    global.fetch = async function selectedWorkspaceFetch(input, options) {
      const displayResponse = remoteDisplayPreference(input, options);
      if (displayResponse) return displayResponse;
      const route = routeRequest(input, options);
      if (route.error) {
        return new global.Response(JSON.stringify({ ok: false, code: 'workspace_operation_unavailable', error: route.error }), {
          status: 503, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (route.noChange) return new global.Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (route.displayModeOnly) {
        if (!isCurrent(route.captured)) throw new global.DOMException('Workspace changed.', 'AbortError');
        if (typeof global.localStorage?.setItem !== 'function') return new global.Response(JSON.stringify({ error: 'Display preference storage unavailable.' }), { status: 507 });
        try { global.localStorage?.setItem(`orbit.remote-ui-mode.v1:${route.captured.nodeId}`, route.displayMode); }
        catch { return new global.Response(JSON.stringify({ error: 'Display preference storage unavailable.' }), { status: 507 }); }
        settingsBaseline.get(route.captured.nodeId).uiMode = route.displayMode;
        return new global.Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      let requestOptions = route.bodyOverride == null ? options : { ...options, body: route.bodyOverride };
      let idempotencyKey = null;
      if (route.routed && !['GET', 'HEAD', 'OPTIONS'].includes(route.method)) {
        const headers = new global.Headers(requestOptions?.headers || {});
        idempotencyKey = headers.get('X-Orbit-Workspace-Idempotency-Key') || global.crypto?.randomUUID?.();
        if (!idempotencyKey) throw new global.DOMException('Cannot create a safe action identity for this machine.', 'NotSupportedError');
        headers.set('X-Orbit-Workspace-Idempotency-Key', idempotencyKey);
        requestOptions = { ...requestOptions, headers };
      }
      if (route.registration) {
        const headers = new global.Headers(requestOptions?.headers || {});
        headers.set('X-Orbit-Workspace-Project-Id', route.registration.projectId);
        headers.set('X-Orbit-Workspace-Registration-Id', route.registration.registrationId);
        headers.set('X-Orbit-Workspace-Registration-Revision', String(route.registration.registrationRevision));
        if (/^\/api\/(?:queue|prompts)\//.test(route.path) && route.projectSlug) {
          headers.set('X-Orbit-Workspace-Project-Slug', route.projectSlug);
        }
        requestOptions = { ...requestOptions, headers };
      }
      let response;
      if (route.routed && typeof global.orbit?.workspace?.request === 'function') {
        let body = null;
        if (requestOptions?.body != null) {
          try { body = JSON.parse(requestOptions.body); }
          catch { throw new global.DOMException('This request body is unavailable for the selected machine.', 'NotSupportedError'); }
        }
        const query = Object.fromEntries(new URL(route.input, global.location.href).searchParams);
        const binding = route.registration ? {
          slug: route.projectSlug,
          projectId: route.registration.projectId,
          registrationId: route.registration.registrationId,
          registrationRevision: Number(route.registration.registrationRevision),
        } : null;
        const result = await global.orbit.workspace.request({
          nodeId: route.captured.nodeId, method: route.method, path: route.path, query, body, binding, idempotencyKey,
        });
        const contentType = result?.contentType || 'application/json';
        const status = result?.status || 502;
        let resultBody = result?.body;
        if (route.path === '/config/settings' && route.method === 'GET'
            && status >= 200 && status < 300 && resultBody && typeof resultBody === 'object') {
          const savedMode = read(`orbit.remote-ui-mode.v1:${route.captured.nodeId}`);
          if (savedMode === 'basic' || savedMode === 'advanced') resultBody = { ...resultBody, uiMode: savedMode };
        }
        const payload = [204, 205, 304].includes(status) ? null : typeof resultBody === 'string' && !contentType.includes('json')
          ? resultBody : JSON.stringify(resultBody ?? null);
        response = new global.Response(payload, { status, headers: { 'Content-Type': contentType } });
      } else {
        response = await originalFetch(route.input, requestOptions);
      }
      if (!isCurrent(route.captured)) throw new global.DOMException('Workspace changed while the request was in flight', 'AbortError');
      if (response.ok && route.path === '/config/settings' && route.method === 'POST' && route.bodyOverride) {
        Object.assign(settingsBaseline.get(route.captured.nodeId), JSON.parse(route.bodyOverride));
      }
      return fenceBody(response, route);
    };
  }
  for (const name of ['EventSource', 'WebSocket']) {
    const Native = global[name];
    if (typeof Native !== 'function') continue;
    global[name] = function selectedWorkspaceStream(url, ...args) {
      if (generation > 0 || (selectedId && localId !== selectedId)) {
        throw new global.DOMException(`${name} is unavailable for ${snapshot().nodeLabel}.`, 'NotSupportedError');
      }
      return Reflect.construct(Native, [url, ...args], Native);
    };
    global[name].prototype = Native.prototype;
    for (const constant of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
      if (constant in Native) global[name][constant] = Native[constant];
    }
  }
  function foreignLoopbackUrl(raw) {
    try {
      const url = new URL(String(raw), global.location.href);
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      return (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0'
        || /^127(?:\.\d{1,3}){1,3}$/.test(host) || host === '::1' || host === '[::1]'
        || host.startsWith('[::ffff:'))
        && url.origin !== global.location.origin;
    } catch { return false; }
  }
  if (typeof global.open === 'function') {
    const nativeOpen = global.open.bind(global);
    global.open = (url, ...args) => {
      if ((generation > 0 || (selectedId && localId !== selectedId)) && foreignLoopbackUrl(url)) return null;
      return nativeOpen(url, ...args);
    };
  }
  global.document?.addEventListener?.('click', (event) => {
    if (generation === 0 && (!selectedId || localId === selectedId)) return;
    const anchor = event.target?.closest?.('a[href]');
    if (anchor && foreignLoopbackUrl(anchor.href)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    listener(snapshot());
    return () => listeners.delete(listener);
  };

  global.OrbitSelectedWorkspace = Object.freeze({
    SELECTION_KEY, LOCAL_ID_KEY, get documentNodeId() { return documentNodeId; }, snapshot, capture, isCurrent,
    key, select, updateRoster, markRosterError, subscribe, routeRequest, registrationFor, ensureRegistration, recordProjects, bindQueueRow, displayMode, saveDisplayMode, localNodeId: () => localId,
    nodes: () => [...roster.values()],
  });
}(typeof window !== 'undefined' ? window : globalThis));
