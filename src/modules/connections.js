// src/modules/connections.js
// Apollo Phase 8a — Settings → Connections tab + MCP tool classification UI (#2303).
// Classic <script> — shares global document scope with dashboard.html. No
// import/export. connectionsSettingsInit() was invoked from
// src/modules/settings.js until #6050 retired the Connections tab.

const _mcpConn = {
  connections: [],
  loaded: false,
  addOpen: false,
  addBusy: false,
  addError: '',
  addForm: { name: '', connType: 'url', url: '', command: '', workdir: '', auth: 'none', vaultKey: '', ack: false, scope: 'global', projectSlug: '' },
  expandedId: null,
  toolsByConn: {},       // connId -> { connection, tools }
  filterByConn: {},      // connId -> 'all'|'unclassified'|'enabled'|'flagged'|'removed'
  statusExpanded: {},    // connId -> bool
  historyOpen: {},       // toolId -> bool
  historyByTool: {},     // toolId -> rows
  vaultKeys: [],
  projects: [],
  sseWired: false,
  // Apollo Phase 9a (#2320) — Connections Gallery.
  galleryOpen: false,    // gallery view shown within the Connections tab
  gallery: [],           // SIVANTS_GALLERY bundle list
  galleryLoaded: false,
  galleryFilter: 'All',  // 'All' | 'Development' | 'Payments' | 'Communication'
  galleryBusy: '',       // bundleId currently installing
  galleryConflict: {},   // bundleId -> { type, existingConnectionId, currentVersion, newVersion }
  importUrl: '',
  importBusy: false,
  importError: '',
  importPreview: null,   // { repoUrl, fetchedFrom, bundle, suspiciousTools, heuristicWarnings }
  authSetup: {},         // connId -> { mode, vaultKey, clientId, clientSecret, error, note, busy }
  cardAuthOpen: {},      // connId -> bool (auth setup expanded on a server card)
  versionDiff: null,     // { bundleId, connectionId, rows, loading, applied:{} }
};

const _GALLERY_CATS = ['All', 'Development', 'Payments', 'Communication'];

const _MCP_TIERS = ['read', 'queue', 'operate', 'build', 'generate'];
const _MCP_TIER_LABEL = { read: 'Read', queue: 'Queue', operate: 'Operate', build: 'Build', generate: 'Generate' };
const _MCP_TIER_DESC = {
  read: 'Only reads data — never changes anything.',
  queue: 'Adds work to a queue to run later.',
  operate: 'Creates or changes things in a live system.',
  build: 'Builds, compiles or packages something.',
  generate: 'Generates new content such as text, code or images.',
};
const _MCP_STATUS = {
  connected:    { dot: '🟢', label: 'Connected',        text: 'Connected and ready.' },
  discovering:  { dot: '🟡', label: 'Discovering…',     text: 'Connecting and discovering tools…' },
  auth_error:   { dot: '🟡', label: 'Auth error',       text: "Couldn't authenticate. Check the credentials in Vault." },
  unreachable:  { dot: '🔴', label: 'Unreachable',      text: "Can't reach the server. Check the URL and your network." },
  invalid:      { dot: '🔴', label: 'Not an MCP server', text: "This server didn't respond like an MCP server." },
  disconnected: { dot: '⚪', label: 'Disconnected',     text: 'Not connected. Click Reconnect to try again.' },
  // Phase 9a (#2320): a bundle was installed but no credentials added yet.
  // Grey — deliberately NOT amber (amber means auth_error, a real failure).
  pending_auth: { dot: '⚪', label: 'Waiting for setup', text: '⏳ Waiting for setup — add credentials to activate.' },
};

function _mcpEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function _mcpToast(msg, type) {
  if (typeof showToast === 'function') showToast(msg, type || 'info');
}

// ── Entry points ─────────────────────────────────────────────────────────────
// #6050 — renderConnectionsSettings() was deleted with the legacy floating
// settings window; the sidebar has no Connections tab, so connectionsSettingsInit()
// currently has no caller and this whole module is unreferenced. Left in place
// pending a decision on whether Connections returns as a sidebar tab.

async function connectionsSettingsInit() {
  _mcpWireSse();
  try {
    const [conns, vault, projects] = await Promise.all([
      fetch('/api/mcp/connections').then((r) => r.json()).catch(() => ({ connections: [] })),
      fetch('/vault').then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetch('/projects').then((r) => (r.ok ? r.json() : { projects: [] })).catch(() => ({ projects: [] })),
    ]);
    _mcpConn.connections = Array.isArray(conns.connections) ? conns.connections : [];
    _mcpConn.vaultKeys = Array.isArray(vault) ? vault : [];
    _mcpConn.projects = Array.isArray(projects.projects) ? projects.projects : [];
    _mcpConn.loaded = true;
    _mcpRenderPanel();
  } catch (err) {
    const panel = document.getElementById('connections-panel');
    if (panel) panel.innerHTML = `<div style="padding:40px;text-align:center;color:var(--theme-longtail-8b24b4b456);font-size:13px">Failed to load connections — ${_mcpEsc(err.message)}</div>`;
  }
}

function _mcpWireSse() {
  if (_mcpConn.sseWired) return;
  if (typeof _sseRouter === 'undefined' || !_sseRouter || typeof _sseRouter.on !== 'function') return;
  _sseRouter.on('mcp:discovery', (e) => {
    if (!e || !e.connectionId) return;
    const conn = _mcpConn.connections.find((c) => c.id === e.connectionId);
    if (conn) conn.status = e.status;
    // A finished discovery changes tool counts — refresh from the server.
    if (e.status && e.status !== 'discovering') {
      _mcpRefreshConnectionsData().then(() => {
        if (_mcpConn.expandedId === e.connectionId) {
          _mcpLoadTools(e.connectionId).then(() => _mcpRenderPanel());
        } else if (!_mcpConn.addOpen) {
          _mcpRenderPanel();
        }
      });
    } else if (!_mcpConn.addOpen) {
      _mcpRenderPanel();
    }
  });
  _mcpConn.sseWired = true;
}

async function _mcpRefreshConnectionsData() {
  try {
    const data = await fetch('/api/mcp/connections').then((r) => r.json());
    _mcpConn.connections = Array.isArray(data.connections) ? data.connections : [];
  } catch { /* keep stale */ }
}

// ── Panel render ─────────────────────────────────────────────────────────────

function _mcpRenderPanel() {
  const panel = document.getElementById('connections-panel');
  if (!panel) return;

  // Phase 9a — the gallery is a view WITHIN this tab, never a modal.
  if (_mcpConn.galleryOpen) { panel.innerHTML = _mcpRenderGalleryView(); return; }

  const conns = _mcpConn.connections;

  const galleryBtn = `<button onclick="_mcpOpenGallery()" style="flex-shrink:0;display:flex;align-items:center;gap:6px;padding:7px 14px;border-radius:999px;background:var(--theme-longtail-98906d8060);color:var(--theme-color-primary);font-size:12px;font-weight:700;border:1px solid var(--theme-longtail-8e0552778c);cursor:pointer">
    <span class="material-symbols-outlined" style="font-size:0.95rem">storefront</span> Gallery
  </button>`;
  const addBtn = `<button onclick="_mcpToggleAddForm()" style="flex-shrink:0;display:flex;align-items:center;gap:6px;padding:7px 14px;border-radius:999px;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:12px;font-weight:700;border:none;cursor:pointer">
    <span class="material-symbols-outlined" style="font-size:0.95rem">add</span> Add Connection
  </button>`;

  let body;
  if (conns.length === 0 && !_mcpConn.addOpen) {
    body = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:44px 24px;text-align:center;gap:14px">
      <span class="material-symbols-outlined" style="font-size:2.4rem;color:var(--theme-longtail-30e28e617d)">hub</span>
      <p style="font-size:14px;font-weight:600;color:var(--theme-longtail-918b374e2c);max-width:380px;line-height:1.55">
        No connections yet. Add an MCP server, or start from a Sivants-verified bundle in the Gallery.
      </p>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:center">
        <button onclick="_mcpOpenGallery()" style="display:flex;align-items:center;gap:6px;padding:8px 18px;border-radius:999px;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:13px;font-weight:700;border:none;cursor:pointer">
          <span class="material-symbols-outlined" style="font-size:1rem">storefront</span> Browse the Gallery
        </button>
        <button onclick="_mcpToggleAddForm()" style="display:flex;align-items:center;gap:6px;padding:8px 18px;border-radius:999px;background:var(--theme-longtail-98906d8060);color:var(--theme-color-primary);font-size:13px;font-weight:700;border:1px solid var(--theme-longtail-8e0552778c);cursor:pointer">
          <span class="material-symbols-outlined" style="font-size:1rem">add</span> Add Connection
        </button>
        <a href="https://modelcontextprotocol.io" target="_blank" rel="noreferrer" style="font-size:12px;font-weight:700;color:var(--theme-color-primary);text-decoration:none">Learn more →</a>
      </div>
    </div>`;
  } else {
    body = conns.map((c) => _mcpRenderServerCard(c)).join('');
  }

  panel.innerHTML = `
    <div style="max-width:720px">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:6px">
        <div>
          <h2 style="font-size:1.1rem;font-weight:900;color:var(--on-surface,var(--theme-longtail-40fdd48626));margin:0">Connections</h2>
          <p style="font-size:12px;color:var(--theme-longtail-535af5ab92);margin:4px 0 0;max-width:420px;line-height:1.5">
            Connect external MCP servers, then classify each tool before Apollo can use it.
          </p>
        </div>
        ${conns.length > 0 ? `<div style="display:flex;gap:8px;flex-shrink:0">${galleryBtn}${addBtn}</div>` : ''}
      </div>
      ${_mcpConn.addOpen ? _mcpRenderAddForm() : ''}
      <div style="display:flex;flex-direction:column;gap:12px;margin-top:16px">${body}</div>
    </div>`;
}

// ── Server card ──────────────────────────────────────────────────────────────

function _mcpRenderServerCard(c) {
  const st = _MCP_STATUS[c.status] || _MCP_STATUS.disconnected;
  const expanded = _mcpConn.expandedId === c.id;
  const statusOpen = !!_mcpConn.statusExpanded[c.id];
  const authLabel = c.auth_method === 'bearer' ? 'Bearer token' : c.auth_method === 'oauth' ? 'OAuth' : 'No auth';
  const scopeLabel = c.scope_type === 'project' ? `Project: ${_mcpEsc(c.scope_project_slug || '?')}` : 'Global';
  // Phase 8c (#2315) — a local-server / local-process badge.
  const _connUrl = String(c.url || '');
  const localLabel = _connUrl.toLowerCase().startsWith('stdio://')
    ? 'Local process'
    : (_mcpIsLocalUrl(_connUrl) ? 'Local' : '');
  const needsReconnect = ['auth_error', 'unreachable', 'invalid', 'disconnected'].includes(c.status);
  // Phase 9a — a bundle-installed connection still waiting for credentials.
  const isPendingAuth = c.status === 'pending_auth';
  const cardAuthOpen = !!_mcpConn.cardAuthOpen[c.id];

  const tc = Number(c.tool_count || 0);
  const ec = Number(c.enabled_count || 0);
  const uc = Number(c.unclassified_count || 0);
  let countText;
  if (c.status === 'discovering') countText = 'Discovering…';
  else if (tc === 0) countText = c.status === 'connected' ? 'No tools' : '—';
  else countText = `${tc} tool${tc === 1 ? '' : 's'} · ${ec} enabled · ${uc} unclassified`;

  const badge = (txt) => `<span style="font-size:10px;font-weight:700;color:var(--theme-longtail-9cd3a603df);background:var(--theme-longtail-7e6b00a5d6);padding:2px 8px;border-radius:999px">${txt}</span>`;

  return `<div style="border:1px solid var(--theme-longtail-ab288fabb6);background:var(--theme-longtail-829bbf7deb);border-radius:12px;overflow:hidden">
    <div style="padding:14px 16px">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">
        <div style="min-width:0">
          <div style="font-size:14px;font-weight:850;color:var(--theme-longtail-32038bcf0a)">${_mcpEsc(c.name)}</div>
          <div style="font-size:11px;font-weight:600;color:var(--theme-longtail-f00a622a4f);margin-top:1px;word-break:break-all">${_mcpEsc(c.url)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
            ${badge(scopeLabel)}${badge(authLabel)}${localLabel ? badge(localLabel) : ''}
            <span style="font-size:10px;font-weight:700;color:var(--theme-color-primary);background:var(--theme-longtail-e652424d2e);padding:2px 8px;border-radius:999px">${_mcpEsc(countText)}</span>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;flex-shrink:0">
          <button onclick="_mcpToggleStatusExpand('${c.id}')" title="Status details"
            style="display:flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;border:1px solid var(--theme-longtail-d958190151);background:var(--theme-longtail-b67e9e7e79);cursor:pointer;font-size:11px;font-weight:700;color:var(--theme-longtail-55cf13d42a)">
            <span>${st.dot}</span><span>${_mcpEsc(st.label)}</span>
          </button>
          <div style="display:flex;gap:6px">
            ${isPendingAuth ? `<button onclick="_mcpToggleCardAuth('${c.id}')" style="padding:4px 10px;border-radius:6px;border:1px solid var(--theme-longtail-8e0552778c);background:var(--theme-longtail-6dcd076d00);color:var(--theme-color-primary);font-size:11px;font-weight:800;cursor:pointer">${cardAuthOpen ? 'Hide setup' : 'Add credentials'}</button>` : ''}
            ${needsReconnect ? `<button onclick="_mcpReconnect('${c.id}')" style="padding:4px 10px;border-radius:6px;border:1px solid var(--theme-longtail-8e0552778c);background:var(--theme-longtail-6dcd076d00);color:var(--theme-color-primary);font-size:11px;font-weight:800;cursor:pointer">Reconnect</button>` : ''}
            <button onclick="_mcpRemoveConnection('${c.id}')" style="padding:4px 10px;border-radius:6px;border:1px solid var(--theme-longtail-1e43883c79);background:var(--theme-longtail-8d6a644ada);color:var(--theme-longtail-fd46caa87c);font-size:11px;font-weight:800;cursor:pointer">Remove</button>
          </div>
        </div>
      </div>
      ${statusOpen ? `<div style="margin-top:10px;font-size:11.5px;color:var(--theme-longtail-ab475f60f1);background:var(--theme-longtail-08d07d7aec);border-radius:8px;padding:8px 10px">${_mcpEsc(st.text)}</div>` : ''}
      ${isPendingAuth && !statusOpen ? `<div style="margin-top:10px;font-size:11.5px;color:var(--theme-longtail-9cd3a603df);background:var(--theme-longtail-b98070d570);border-radius:8px;padding:8px 10px">⏳ Waiting for setup — add credentials to activate.</div>` : ''}
      ${cardAuthOpen ? `<div style="margin-top:10px">${_mcpRenderAuthSetup(c)}</div>` : ''}
      <div style="margin-top:12px;border-top:1px solid var(--theme-longtail-1d02bd95d9);padding-top:10px">
        <button onclick="_mcpToggleExpand('${c.id}')"
          style="display:flex;align-items:center;gap:6px;background:none;border:none;cursor:pointer;font-size:12px;font-weight:800;color:var(--theme-color-primary);padding:0">
          <span class="material-symbols-outlined" style="font-size:1rem">${expanded ? 'expand_less' : 'expand_more'}</span>
          ${expanded ? 'Hide tools' : 'Manage tools & classification'}
        </button>
      </div>
    </div>
    ${expanded ? `<div style="border-top:1px solid var(--theme-longtail-55c2aaea9f);background:var(--theme-longtail-69d76677c4);padding:14px 16px">${_mcpRenderClassificationUI(c.id)}</div>` : ''}
  </div>`;
}

// ── Add Connection form ──────────────────────────────────────────────────────

// Phase 8c (#2315) — characters that must never reach a shell. Mirrors the
// server-side SHELL_META_RE gate in routes/mcp-connections.js.
const _MCP_SHELL_META_RE = /[;&|<>$`\r\n]/;

// True for an http(s) URL pointing at the local machine.
function _mcpIsLocalUrl(url) {
  const t = String(url || '').trim().toLowerCase();
  if (!t || t.startsWith('stdio://')) return false;
  try {
    const u = new URL(t);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

function _mcpRenderAddForm() {
  const f = _mcpConn.addForm;
  const seg = (val, cur, label, fn) => `<button type="button" onclick="${fn}"
    style="padding:5px 12px;border:1px solid ${val === cur ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-953294007f)'};background:${val === cur ? 'var(--theme-longtail-e652424d2e)' : 'var(--theme-longtail-b67e9e7e79)'};color:${val === cur ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-ab475f60f1)'};font-size:11px;font-weight:800;cursor:pointer">${label}</button>`;
  const inputStyle = 'width:100%;padding:7px 10px;border-radius:7px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);font-size:12px;color:rgba(85,67,54,0.9);box-sizing:border-box';
  const labelStyle = 'font-size:11px;font-weight:800;color:rgba(85,67,54,0.55);display:block;margin-bottom:4px';
  const noteStyle = 'font-size:10.5px;color:rgba(85,67,54,0.45);margin:5px 0 0;line-height:1.45';

  const isProcess = f.connType === 'process';
  const isLocal = !isProcess && _mcpIsLocalUrl(f.url);
  const isRemote = !isProcess && _mcpIsRemoteUrl(f.url);
  // Localhost URLs need no auth and the no-auth acknowledgment is hidden.
  const showAck = !isProcess && !isLocal && f.auth === 'none' && isRemote;

  // Connection-type chooser.
  const typeSelector = `<div>
    <label style="${labelStyle}">Connection type</label>
    <div style="display:flex">
      ${seg('url', f.connType, 'Server URL', "_mcpAddSet('connType','url')")}
      ${seg('process', f.connType, 'Local process', "_mcpAddSet('connType','process')")}
    </div>
  </div>`;

  // URL vs. command/working-directory fields.
  let connBlock;
  if (isProcess) {
    const cmdBad = !!f.command && _MCP_SHELL_META_RE.test(f.command);
    connBlock = `<div>
        <label style="${labelStyle}">Command</label>
        <input type="text" value="${_mcpEsc(f.command)}" oninput="_mcpAddSet('command', this.value)" onchange="_mcpRenderPanel()"
          placeholder="node ./my-mcp-server.js" style="${inputStyle}${cmdBad ? ';border-color:var(--theme-longtail-fd46caa87c)' : ''}">
        ${cmdBad
          ? `<p style="font-size:10.5px;color:var(--theme-longtail-fd46caa87c);font-weight:700;margin:5px 0 0">Shell characters are not allowed in commands.</p>`
          : `<p style="${noteStyle}">The command Orbit will spawn to start this MCP server. Split on spaces — the first word is the program, the rest are arguments. No shell features (pipes, redirects, variables).</p>`}
      </div>
      <div>
        <label style="${labelStyle}">Working directory</label>
        <input type="text" value="${_mcpEsc(f.workdir)}" oninput="_mcpAddSet('workdir', this.value)"
          placeholder="Defaults to your home folder" style="${inputStyle}">
        <p style="${noteStyle}">The folder the command runs in. Leave blank to use your home folder.</p>
      </div>`;
  } else {
    connBlock = `<div>
        <label style="${labelStyle}">Server URL</label>
        <input type="text" value="${_mcpEsc(f.url)}" oninput="_mcpAddSet('url', this.value)" onchange="_mcpUrlChanged()" placeholder="https://example.com/mcp"
          style="${inputStyle}">
        ${isLocal ? `<p style="${noteStyle}">Local server — no authentication required. Make sure your server is running before connecting.</p>` : ''}
      </div>`;
  }

  // Authentication — hidden for process connections and for localhost URLs.
  let authBlock = '';
  if (!isProcess && !isLocal) {
    authBlock = `<div>
      <label style="${labelStyle}">Authentication</label>
      <div style="display:flex">
        ${seg('none', f.auth, 'None', "_mcpAddSet('auth','none')")}
        ${seg('bearer', f.auth, 'Bearer', "_mcpAddSet('auth','bearer')")}
        ${seg('oauth', f.auth, 'OAuth', "_mcpAddSet('auth','oauth')")}
      </div>
      ${f.auth === 'oauth' ? `<p style="${noteStyle}">OAuth connections are not wired up yet — choose Bearer or None for now.</p>` : ''}
    </div>`;
  }

  let bearerBlock = '';
  if (!isProcess && !isLocal && f.auth === 'bearer') {
    const keys = _mcpConn.vaultKeys;
    bearerBlock = `<div>
      <label style="${labelStyle}">Vault key (Bearer token)</label>
      <select onchange="_mcpAddSet('vaultKey', this.value)" style="${inputStyle}">
        <option value="">— Choose a Vault key —</option>
        ${keys.map((k) => `<option value="${_mcpEsc(k.service)}" ${k.service === f.vaultKey ? 'selected' : ''}>${_mcpEsc(k.label || k.service)}</option>`).join('')}
      </select>
      <a href="#" onclick="openSidebarDrawer&&openSidebarDrawer('vault');return false;" style="font-size:11px;font-weight:700;color:var(--theme-color-primary);text-decoration:none;display:inline-block;margin-top:5px">Add a new key to Vault →</a>
    </div>`;
  }

  let scopeBlock = '';
  if (f.scope === 'project') {
    scopeBlock = `<div style="margin-top:8px">
      <label style="${labelStyle}">Project</label>
      <select onchange="_mcpAddSet('projectSlug', this.value)" style="${inputStyle}">
        <option value="">— Choose a project —</option>
        ${_mcpConn.projects.map((p) => `<option value="${_mcpEsc(p.slug)}" ${p.slug === f.projectSlug ? 'selected' : ''}>${_mcpEsc(p.display_name || p.slug)}</option>`).join('')}
      </select>
    </div>`;
  }

  return `<div style="border:1px solid var(--theme-longtail-1dadb6f5b8);background:var(--theme-longtail-08d07d7aec);border-radius:12px;padding:16px;margin-top:14px">
    <div style="font-size:13px;font-weight:900;color:var(--theme-longtail-e8d0a32446);margin-bottom:14px">Add Connection</div>
    <div style="display:flex;flex-direction:column;gap:12px">
      <div>
        <label style="${labelStyle}">Server name</label>
        <input type="text" value="${_mcpEsc(f.name)}" oninput="_mcpAddSet('name', this.value)" placeholder="my-server"
          style="${inputStyle}">
        <p style="font-size:10.5px;color:var(--theme-longtail-9257f784f9);margin:4px 0 0">Letters, numbers, hyphens, underscores. "orbit" is reserved.</p>
      </div>
      ${typeSelector}
      ${connBlock}
      ${authBlock}
      ${bearerBlock}
      ${showAck ? `<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;background:var(--theme-longtail-382ccf9bd5);border:1px solid var(--theme-longtail-5a23e1cd8c);border-radius:8px;padding:9px 11px">
        <input type="checkbox" ${f.ack ? 'checked' : ''} onchange="_mcpAddSet('ack', this.checked)" style="width:14px;height:14px;margin-top:1px;accent-color:var(--theme-longtail-09f9f14e2c);flex-shrink:0">
        <span style="font-size:11px;font-weight:600;color:var(--theme-longtail-dfcc11ce3a);line-height:1.45">I understand this server has no authentication. Anyone with the URL can use it. Apollo will trust whatever it returns.</span>
      </label>` : ''}
      <div>
        <label style="${labelStyle}">Scope</label>
        <div style="display:flex">
          ${seg('global', f.scope, 'Global', "_mcpAddSet('scope','global')")}
          ${seg('project', f.scope, 'Project', "_mcpAddSet('scope','project')")}
        </div>
        ${scopeBlock}
      </div>
      ${_mcpConn.addError ? `<p style="font-size:11.5px;font-weight:700;color:var(--theme-longtail-fd46caa87c);margin:0">${_mcpEsc(_mcpConn.addError)}</p>` : ''}
      <div style="display:flex;gap:8px;align-items:center;margin-top:2px">
        <button onclick="_mcpSubmitAdd()" ${_mcpConn.addBusy ? 'disabled' : ''}
          style="display:flex;align-items:center;gap:6px;padding:7px 18px;border-radius:999px;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:12px;font-weight:800;border:none;cursor:${_mcpConn.addBusy ? 'wait' : 'pointer'};opacity:${_mcpConn.addBusy ? '0.6' : '1'}">
          ${_mcpConn.addBusy ? '<span class="material-symbols-outlined spin" style="font-size:0.95rem">progress_activity</span> Connecting…' : 'Connect'}
        </button>
        <button onclick="_mcpToggleAddForm()" ${_mcpConn.addBusy ? 'disabled' : ''}
          style="padding:7px 14px;border-radius:999px;background:none;border:1px solid var(--theme-longtail-953294007f);color:var(--theme-longtail-ab475f60f1);font-size:12px;font-weight:700;cursor:pointer">Cancel</button>
      </div>
    </div>
  </div>`;
}

function _mcpIsRemoteUrl(url) {
  const t = String(url || '').trim().toLowerCase();
  if (!t || t.startsWith('stdio://')) return false;
  try {
    const host = new URL(t).hostname.replace(/^\[|\]$/g, '');
    return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost'));
  } catch {
    return false;
  }
}

function _mcpToggleAddForm() {
  _mcpConn.addOpen = !_mcpConn.addOpen;
  _mcpConn.addError = '';
  if (!_mcpConn.addOpen) {
    _mcpConn.addForm = { name: '', connType: 'url', url: '', command: '', workdir: '', auth: 'none', vaultKey: '', ack: false, scope: 'global', projectSlug: '' };
  }
  _mcpRenderPanel();
}

function _mcpAddSet(field, value) {
  _mcpConn.addForm[field] = value;
  // Re-render only for fields that change which controls are visible. The URL
  // and Command fields re-render on `change` (blur) instead — see their
  // onchange handlers — so typing never loses input focus.
  if (field === 'auth' || field === 'scope' || field === 'connType') _mcpRenderPanel();
}

// URL field blurred — a localhost URL needs no auth, so default to None
// silently before the panel re-renders.
function _mcpUrlChanged() {
  const f = _mcpConn.addForm;
  if (_mcpIsLocalUrl(f.url) && f.auth !== 'none') f.auth = 'none';
  _mcpRenderPanel();
}

function _mcpSubmitAdd() {
  const f = _mcpConn.addForm;
  _mcpConn.addError = '';
  if (!f.name.trim()) { _mcpConn.addError = 'Enter a server name.'; _mcpRenderPanel(); return; }

  if (f.connType === 'process') {
    const command = f.command.trim();
    if (!command) { _mcpConn.addError = 'Enter a command to run.'; _mcpRenderPanel(); return; }
    if (_MCP_SHELL_META_RE.test(command)) {
      _mcpConn.addError = 'Shell characters are not allowed in commands.'; _mcpRenderPanel(); return;
    }
    if (f.scope === 'project' && !f.projectSlug) { _mcpConn.addError = 'Choose a project.'; _mcpRenderPanel(); return; }
    // First run of a spawned command — confirm verbatim before connecting.
    _mcpConfirmProcessRun(command);
    return;
  }

  if (!f.url.trim()) { _mcpConn.addError = 'Enter a server URL.'; _mcpRenderPanel(); return; }
  if (f.auth === 'bearer' && !f.vaultKey) { _mcpConn.addError = 'Choose a Vault key for the Bearer token.'; _mcpRenderPanel(); return; }
  if (f.auth === 'none' && _mcpIsRemoteUrl(f.url) && !f.ack) {
    _mcpConn.addError = 'Confirm you understand this remote server has no authentication.'; _mcpRenderPanel(); return;
  }
  if (f.scope === 'project' && !f.projectSlug) { _mcpConn.addError = 'Choose a project.'; _mcpRenderPanel(); return; }
  _mcpDoSubmitAdd();
}

// Verbatim confirmation dialog before Orbit spawns a Local process command.
function _mcpConfirmProcessRun(command) {
  if (typeof openModal !== 'function') { _mcpDoSubmitAdd(); return; }
  openModal('Run this command?', `
    <div class="space-y-3">
      <p class="text-sm text-on-surface-variant" style="line-height:1.55">
        Orbit will run this command on your computer to start the MCP server:
      </p>
      <pre style="background:var(--theme-longtail-66ca62bb34);border:1px solid var(--theme-longtail-d958190151);border-radius:8px;padding:10px 12px;font-size:12px;color:var(--theme-longtail-32038bcf0a);white-space:pre-wrap;word-break:break-all;margin:0">${_mcpEsc(command)}</pre>
      <p class="text-xs text-on-surface-variant/60">Only continue if you trust this command and know what it does.</p>
      <div class="flex gap-2 mt-4 flex-wrap">
        <button onclick="_mcpDoSubmitAdd()" class="px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold hover:brightness-110 transition-all">Continue</button>
        <button onclick="closeModal()" class="px-4 py-2 bg-surface-container text-on-surface rounded-lg text-sm font-semibold">Cancel</button>
      </div>
    </div>`);
}

async function _mcpDoSubmitAdd() {
  if (typeof closeModal === 'function') closeModal();
  const f = _mcpConn.addForm;
  _mcpConn.addBusy = true;
  _mcpConn.addError = '';
  _mcpRenderPanel();

  let payload;
  if (f.connType === 'process') {
    payload = {
      name: f.name.trim(),
      connection_type: 'process',
      command: f.command.trim(),
      working_directory: f.workdir.trim() || null,
      scope_type: f.scope,
      scope_project_slug: f.scope === 'project' ? f.projectSlug : null,
    };
  } else {
    payload = {
      name: f.name.trim(),
      url: f.url.trim(),
      auth_method: f.auth,
      vault_key_name: f.auth === 'bearer' ? f.vaultKey : null,
      scope_type: f.scope,
      scope_project_slug: f.scope === 'project' ? f.projectSlug : null,
      ack_no_auth: !!f.ack,
    };
  }

  try {
    const r = await fetch('/api/mcp/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      _mcpConn.addBusy = false;
      _mcpConn.addError = data.message || 'Could not add this connection.';
      _mcpRenderPanel();
      return;
    }
    _mcpConn.addBusy = false;
    _mcpConn.addOpen = false;
    _mcpConn.addForm = { name: '', connType: 'url', url: '', command: '', workdir: '', auth: 'none', vaultKey: '', ack: false, scope: 'global', projectSlug: '' };
    _mcpToast('Connection added — discovering tools…', 'success');
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpConn.addBusy = false;
    _mcpConn.addError = 'Network error — ' + err.message;
    _mcpRenderPanel();
  }
}

// ── Card actions ─────────────────────────────────────────────────────────────

function _mcpToggleStatusExpand(id) {
  _mcpConn.statusExpanded[id] = !_mcpConn.statusExpanded[id];
  _mcpRenderPanel();
}

async function _mcpReconnect(id) {
  try {
    await fetch(`/api/mcp/connections/${encodeURIComponent(id)}/refresh`, { method: 'POST' });
    _mcpToast('Reconnecting…', 'info');
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Reconnect failed — ' + err.message, 'error');
  }
}

function _mcpRemoveConnection(id) {
  const conn = _mcpConn.connections.find((c) => c.id === id);
  if (!conn) return;
  if (typeof openModal !== 'function') { _mcpDoRemove(id); return; }
  openModal(`Remove ${_mcpEsc(conn.name)}?`, `
    <div class="space-y-3">
      <p class="text-sm text-on-surface-variant" style="line-height:1.55">
        Remove <strong>${_mcpEsc(conn.name)}</strong>? This will disable all its tools in Apollo immediately.
        Your classifications will be saved and will re-attach if you reconnect with the same name.
      </p>
      <div class="flex gap-2 mt-4 flex-wrap">
        <button onclick="_mcpDoRemove('${id}')" class="px-4 py-2 bg-error text-white rounded-lg text-sm font-bold hover:brightness-110 transition-all">Remove connection</button>
        <button onclick="closeModal()" class="px-4 py-2 bg-surface-container text-on-surface rounded-lg text-sm font-semibold">Keep it</button>
      </div>
    </div>`);
}

async function _mcpDoRemove(id) {
  if (typeof closeModal === 'function') closeModal();
  try {
    const r = await fetch(`/api/mcp/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error('Server rejected the request');
    if (_mcpConn.expandedId === id) _mcpConn.expandedId = null;
    _mcpToast('Connection removed', 'success');
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Failed to remove — ' + err.message, 'error');
  }
}

async function _mcpToggleExpand(id) {
  if (_mcpConn.expandedId === id) {
    _mcpConn.expandedId = null;
    _mcpRenderPanel();
    return;
  }
  _mcpConn.expandedId = id;
  if (!_mcpConn.toolsByConn[id]) await _mcpLoadTools(id);
  _mcpRenderPanel();
}

async function _mcpLoadTools(id) {
  try {
    const data = await fetch(`/api/mcp/connections/${encodeURIComponent(id)}/tools`).then((r) => r.json());
    _mcpConn.toolsByConn[id] = { connection: data.connection, tools: Array.isArray(data.tools) ? data.tools : [] };
  } catch {
    _mcpConn.toolsByConn[id] = { connection: null, tools: [] };
  }
}

// ── Classification UI ────────────────────────────────────────────────────────

function _mcpToolIsFlagged(t) {
  const c = t.classification || {};
  return c.suggested_affects_production === 1 || c.suggested_destructive === 1 || t.has_suspicious_text === 1;
}

function _mcpRenderClassificationUI(connId) {
  const bundle = _mcpConn.toolsByConn[connId];
  if (!bundle) {
    return `<div style="display:flex;align-items:center;gap:8px;color:var(--theme-longtail-9257f784f9);font-size:12px;font-weight:600">
      <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Loading tools…</div>`;
  }
  const allTools = bundle.tools || [];
  if (allTools.length === 0) {
    return `<div style="font-size:12px;color:var(--theme-longtail-535af5ab92);font-weight:600;padding:8px 0">No tools discovered on this server yet.</div>`;
  }

  const filter = _mcpConn.filterByConn[connId] || 'all';
  const active = allTools.filter((t) => !t.deleted);
  const removed = allTools.filter((t) => t.deleted);

  let visible;
  if (filter === 'unclassified') visible = active.filter((t) => !(t.classification || {}).classified);
  else if (filter === 'enabled') visible = active.filter((t) => (t.classification || {}).enabled);
  else if (filter === 'flagged') visible = active.filter((t) => _mcpToolIsFlagged(t));
  else if (filter === 'removed') visible = removed;
  else visible = active;

  const counts = {
    all: active.length,
    unclassified: active.filter((t) => !(t.classification || {}).classified).length,
    enabled: active.filter((t) => (t.classification || {}).enabled).length,
    flagged: active.filter((t) => _mcpToolIsFlagged(t)).length,
    removed: removed.length,
  };
  const fbtn = (id, label) => `<button onclick="_mcpSetFilter('${connId}','${id}')"
    style="padding:4px 10px;border-radius:999px;border:1px solid ${filter === id ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-6c73f1f71e)'};background:${filter === id ? 'var(--theme-longtail-e652424d2e)' : 'var(--theme-longtail-b67e9e7e79)'};color:${filter === id ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-ab475f60f1)'};font-size:10.5px;font-weight:800;cursor:pointer">${label} ${counts[id]}</button>`;

  const filterBar = `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
    ${fbtn('all', 'All')}
    ${fbtn('unclassified', 'Unclassified')}
    ${fbtn('enabled', 'Enabled')}
    ${fbtn('flagged', 'Flagged')}
    ${fbtn('removed', 'Removed by server')}
    <button onclick="_mcpBulkSuggestRead('${connId}')" title="Sets the Read suggestion on every unclassified tool. Does not confirm or enable anything."
      style="margin-left:auto;padding:4px 10px;border-radius:6px;border:1px solid var(--theme-longtail-8e0552778c);background:var(--theme-longtail-1753505bae);color:var(--theme-color-primary);font-size:10.5px;font-weight:800;cursor:pointer">Suggest Read for all unclassified</button>
  </div>`;

  let rows;
  if (visible.length === 0) {
    rows = `<div style="font-size:12px;color:var(--theme-longtail-8b24b4b456);font-weight:600;padding:10px 0">Nothing here.</div>`;
  } else if (filter === 'removed') {
    rows = `<div style="font-size:11px;color:var(--theme-longtail-535af5ab92);margin-bottom:8px">Removed by the server. Classifications saved if it returns.</div>`
      + visible.map((t) => _mcpRenderToolRow(connId, t)).join('');
  } else {
    rows = visible.map((t) => _mcpRenderToolRow(connId, t)).join('');
  }

  return filterBar + `<div style="display:flex;flex-direction:column;gap:10px">${rows}</div>`;
}

function _mcpSetFilter(connId, f) {
  _mcpConn.filterByConn[connId] = f;
  _mcpRenderPanel();
}

async function _mcpBulkSuggestRead(connId) {
  try {
    const r = await fetch(`/api/mcp/connections/${encodeURIComponent(connId)}/suggest-read-unclassified`, { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || 'Request failed');
    _mcpToast(`Read suggested for ${data.updated || 0} unclassified tool(s)`, 'success');
    await _mcpLoadTools(connId);
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Bulk suggest failed — ' + err.message, 'error');
  }
}

function _mcpRenderParamSchema(schemaStr) {
  const muted = (txt) => `<span style="font-size:11px;font-style:italic;color:var(--theme-longtail-f00a622a4f)">${txt}</span>`;
  if (!schemaStr) return muted('No parameter schema provided.');
  let s;
  try { s = JSON.parse(schemaStr); } catch { return muted('Schema could not be read.'); }
  const props = s && s.properties && typeof s.properties === 'object' ? s.properties : null;
  if (!props || Object.keys(props).length === 0) return muted('No parameters.');
  const required = Array.isArray(s.required) ? s.required : [];
  return Object.entries(props).map(([k, v]) => {
    let type = (v && (v.type || (v.enum ? 'enum' : ''))) || 'any';
    if (Array.isArray(type)) type = type.join(' | ');
    const req = required.includes(k);
    return `<div style="display:flex;gap:8px;align-items:baseline;font-size:11px;padding:1px 0">
      <span style="font-family:ui-monospace,Menlo,monospace;font-weight:700;color:var(--theme-longtail-ee7230fae1)">${_mcpEsc(k)}</span>
      <span style="color:var(--theme-longtail-8b24b4b456)">${_mcpEsc(type)}</span>
      ${req ? '<span style="font-size:9px;font-weight:800;color:var(--theme-longtail-09f9f14e2c);text-transform:uppercase">required</span>' : ''}
    </div>`;
  }).join('');
}

function _mcpRenderToolRow(connId, t) {
  const c = t.classification || {};
  const flagged = _mcpToolIsFlagged(t);
  const classified = !!c.classified;
  const tier = c.tier || '';
  const leftBorder = flagged ? '3px solid #d97706' : '3px solid rgba(219,194,176,0.4)';
  const histOpen = !!_mcpConn.historyOpen[t.id];

  // Heuristic suggestion chips — italic amber, must be clicked to adopt.
  const suggestChip = (label, onclick) => `<button onclick="${onclick}" title="Adopt this suggestion"
    style="font-size:9.5px;font-style:italic;font-weight:700;color:var(--theme-longtail-f0c011d467);background:var(--theme-longtail-f7fdf00577);border:1px solid var(--theme-longtail-d0218484c8);border-radius:999px;padding:1px 7px;cursor:pointer">Suggested${label ? ': ' + label : ''} — adopt</button>`;

  let tierSuggest = '';
  if (c.suggested_tier && tier !== c.suggested_tier) {
    tierSuggest = suggestChip(_MCP_TIER_LABEL[c.suggested_tier] || c.suggested_tier, `_mcpAdoptTier('${t.id}','${connId}','${c.suggested_tier}')`);
  }
  let prodSuggest = '';
  if (c.suggested_affects_production === 1 && c.affects_production !== 1) {
    prodSuggest = suggestChip('', `_mcpSetFlag('${t.id}','${connId}','affects_production',true)`);
  }
  let destSuggest = '';
  if (c.suggested_destructive === 1 && c.destructive !== 1) {
    destSuggest = suggestChip('', `_mcpSetFlag('${t.id}','${connId}','destructive',true)`);
  }

  // Phase 9a — a bundle pre-fill is a Sivants-verified value, NOT a heuristic
  // suggestion. For a bundle tool, suppress the amber heuristic chips entirely
  // and show a blue "Verified by Sivants" badge (or a muted "Modified" badge
  // once the user overrides the pre-fill).
  const bundleState = t.bundle_state || null;
  if (bundleState) { tierSuggest = ''; prodSuggest = ''; destSuggest = ''; }
  let bundleBadge = '';
  if (bundleState === 'verified' && !classified) {
    bundleBadge = `<span title="Pre-classified by Sivants — review and confirm before enabling."
      style="font-size:9.5px;font-weight:800;color:var(--theme-longtail-e5c044a445);background:var(--theme-longtail-6fed01c762);border:1px solid var(--theme-longtail-192d5abe08);border-radius:999px;padding:1px 8px">✓ Verified by Sivants</span>`;
  } else if (bundleState === 'modified' && !classified) {
    bundleBadge = `<span title="You have changed this tool's Sivants pre-fill."
      style="font-size:9.5px;font-weight:800;color:var(--theme-longtail-918b374e2c);background:var(--theme-longtail-c062b65665);border:1px solid var(--theme-longtail-3a7651f6b8);border-radius:999px;padding:1px 8px">Modified</span>`;
  }

  // Tier picker.
  const tierOptions = `<option value="">— Choose tier —</option>` + _MCP_TIERS.map((tv) =>
    `<option value="${tv}" ${tier === tv ? 'selected' : ''}>${_MCP_TIER_LABEL[tv]} — ${_MCP_TIER_DESC[tv]}</option>`).join('');

  const toggleRow = (field, label) => {
    const on = c[field] === 1;
    return `<label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:11.5px;color:var(--theme-longtail-f441ee3c90);font-weight:600">
      <input type="checkbox" ${on ? 'checked' : ''} onchange="_mcpSetFlag('${t.id}','${connId}','${field}',this.checked)"
        style="width:14px;height:14px;accent-color:var(--theme-color-primary);cursor:pointer">
      <span>${label}</span>
    </label>`;
  };

  // Enable control — interactive only after classification is confirmed.
  let enableControl;
  if (!classified) {
    enableControl = `<div style="display:flex;align-items:center;gap:8px;opacity:0.5">
      <input type="checkbox" disabled style="width:14px;height:14px;accent-color:var(--theme-color-primary)">
      <span style="font-size:11.5px;font-weight:700;color:var(--theme-longtail-ab475f60f1)">Enable in Apollo</span>
      <span style="font-size:10px;font-style:italic;color:var(--theme-longtail-535af5ab92)">Confirm classification first</span>
    </div>`;
  } else {
    enableControl = `<label style="display:flex;align-items:center;gap:8px;cursor:pointer">
      <input type="checkbox" ${c.enabled ? 'checked' : ''} onchange="_mcpToggleEnable('${t.id}','${connId}',this.checked)"
        style="width:14px;height:14px;accent-color:var(--theme-color-primary);cursor:pointer">
      <span style="font-size:11.5px;font-weight:800;color:${c.enabled ? 'var(--theme-longtail-33598f25f4)' : 'var(--theme-longtail-55cf13d42a)'}">Enable in Apollo</span>
    </label>`;
  }

  const confirmDisabled = !tier;
  const confirmBtn = `<button onclick="_mcpConfirmClassification('${t.id}','${connId}')" ${confirmDisabled ? 'disabled' : ''}
    title="${confirmDisabled ? 'Choose a tier first' : 'Confirm this classification'}"
    style="padding:5px 12px;border-radius:7px;border:none;background:${classified ? 'var(--theme-longtail-b5f48a0f51)' : (confirmDisabled ? 'var(--theme-longtail-330917c138)' : (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)'))};color:${classified ? 'var(--theme-longtail-33598f25f4)' : (confirmDisabled ? 'var(--theme-longtail-8b24b4b456)' : (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'))};font-size:11px;font-weight:800;cursor:${confirmDisabled ? 'not-allowed' : 'pointer'}">
    ${classified ? '✓ Classified' : 'Confirm classification'}</button>`;

  return `<div style="border:1px solid var(--theme-longtail-44c3469b96);border-left:${leftBorder};background:var(--theme-longtail-b67e9e7e79);border-radius:9px;padding:12px 13px">
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span style="font-family:ui-monospace,Menlo,monospace;font-size:12px;font-weight:800;color:var(--theme-longtail-74388ac76f)">${_mcpEsc(t.full_name)}</span>
      ${t.has_suspicious_text ? `<span style="font-size:9.5px;font-weight:800;color:var(--theme-longtail-f0c011d467);background:var(--theme-longtail-5c52094bf9);border:1px solid var(--theme-longtail-56e042ff48);border-radius:999px;padding:1px 7px">⚠ instruction-like language</span>` : ''}
    </div>
    ${t.has_suspicious_text ? `<div style="margin-top:6px;font-size:10.5px;color:var(--theme-longtail-0c246fc696);background:var(--theme-longtail-382ccf9bd5);border-radius:6px;padding:6px 8px;line-height:1.45">⚠ Read carefully — this tool's text contains instruction-like language. This is a partial check, not a guarantee of safety.</div>` : ''}
    ${flagged ? `<div style="margin-top:6px;font-size:10.5px;color:var(--theme-longtail-0c246fc696);font-weight:600">This tool looks potentially risky — review it individually before confirming.</div>` : ''}

    <div style="margin-top:8px">
      <div style="font-size:9.5px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:var(--theme-longtail-f00a622a4f);margin-bottom:3px">Description from the server — read carefully before classifying</div>
      <div style="font-size:11.5px;color:var(--theme-longtail-49fa2b9601);background:var(--theme-longtail-b98070d570);border-radius:7px;padding:7px 9px;line-height:1.45">${_mcpEsc(t.description || '(no description provided)')}</div>
    </div>

    <div style="margin-top:8px">
      <div style="font-size:9.5px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:var(--theme-longtail-f00a622a4f);margin-bottom:3px">Parameters (primary classification signal)</div>
      <div style="background:var(--theme-longtail-08d07d7aec);border-radius:7px;padding:7px 9px">${_mcpRenderParamSchema(t.parameter_schema)}</div>
    </div>

    <div style="margin-top:10px;display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <select onchange="_mcpSetTier('${t.id}','${connId}',this.value)"
          style="padding:5px 8px;border-radius:7px;border:1px solid var(--theme-longtail-953294007f);background:var(--parchment-surface);font-size:11px;font-weight:700;color:var(--theme-longtail-e8d0a32446);max-width:340px">${tierOptions}</select>
        ${tierSuggest}${bundleBadge}
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">${toggleRow('affects_production', 'Affects real systems (sends emails, charges money, deploys code)')}${prodSuggest}</div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">${toggleRow('destructive', 'Permanently changes or removes things')}${destSuggest}</div>
      ${toggleRow('batchable', 'Can be approved in batches')}
    </div>

    <div style="margin-top:11px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;border-top:1px solid var(--theme-longtail-55c2aaea9f);padding-top:10px">
      ${confirmBtn}
      ${enableControl}
      <button onclick="_mcpToggleHistory('${t.id}','${connId}')" style="margin-left:auto;background:none;border:none;cursor:pointer;font-size:10.5px;font-weight:700;color:var(--theme-longtail-535af5ab92)">${histOpen ? 'Hide history' : 'History'}</button>
    </div>
    ${histOpen ? _mcpRenderHistory(t.id) : ''}
  </div>`;
}

function _mcpRenderHistory(toolId) {
  const rows = _mcpConn.historyByTool[toolId];
  if (rows === undefined) {
    return `<div style="margin-top:8px;font-size:10.5px;color:var(--theme-longtail-9257f784f9)">Loading history…</div>`;
  }
  if (!rows.length) {
    return `<div style="margin-top:8px;font-size:10.5px;color:var(--theme-longtail-9257f784f9)">No classification changes recorded yet.</div>`;
  }
  return `<div style="margin-top:8px;background:var(--theme-longtail-f05d41ad7d);border-radius:7px;padding:7px 9px;display:flex;flex-direction:column;gap:3px">
    ${rows.map((h) => {
      const when = (h.changed_at || '').replace('T', ' ').slice(0, 16);
      return `<div style="font-size:10px;color:var(--theme-longtail-ab475f60f1);font-family:ui-monospace,Menlo,monospace">${_mcpEsc(when)} · ${_mcpEsc(h.field)}: ${_mcpEsc(h.old_value == null ? '—' : h.old_value)} → ${_mcpEsc(h.new_value == null ? '—' : h.new_value)}</div>`;
    }).join('')}
  </div>`;
}

// ── Classification actions ───────────────────────────────────────────────────

async function _mcpPatchTool(toolId, connId, payload, successMsg) {
  try {
    const r = await fetch(`/api/mcp/tools/${encodeURIComponent(toolId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || 'Update failed');
    if (successMsg) _mcpToast(successMsg, 'success');
    await _mcpLoadTools(connId);
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Update failed — ' + err.message, 'error');
    await _mcpLoadTools(connId);
    _mcpRenderPanel();
  }
}

function _mcpSetTier(toolId, connId, tier) {
  _mcpPatchTool(toolId, connId, { tier: tier || null });
}
function _mcpAdoptTier(toolId, connId, tier) {
  _mcpPatchTool(toolId, connId, { tier });
}
function _mcpSetFlag(toolId, connId, field, value) {
  _mcpPatchTool(toolId, connId, { [field]: !!value });
}
function _mcpConfirmClassification(toolId, connId) {
  _mcpPatchTool(toolId, connId, { classified: true }, 'Classification confirmed');
}

async function _mcpToggleEnable(toolId, connId, enable) {
  try {
    const r = await fetch(`/api/mcp/tools/${encodeURIComponent(toolId)}/${enable ? 'enable' : 'disable'}`, { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || 'Request failed');
    _mcpToast(enable ? 'Tool enabled for Apollo' : 'Tool disabled', 'success');
    await _mcpLoadTools(connId);
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Failed — ' + err.message, 'error');
    await _mcpLoadTools(connId);
    _mcpRenderPanel();
  }
}

async function _mcpToggleHistory(toolId, connId) {
  const open = !_mcpConn.historyOpen[toolId];
  _mcpConn.historyOpen[toolId] = open;
  if (open && _mcpConn.historyByTool[toolId] === undefined) {
    _mcpRenderPanel();
    try {
      const data = await fetch(`/api/mcp/tools/${encodeURIComponent(toolId)}/history`).then((r) => r.json());
      _mcpConn.historyByTool[toolId] = Array.isArray(data.history) ? data.history : [];
    } catch {
      _mcpConn.historyByTool[toolId] = [];
    }
  }
  _mcpRenderPanel();
}

// ── Apollo Phase 9a (#2320) — Connections Gallery ────────────────────────────
// A Sivants-curated catalogue of pre-classified MCP server bundles, shown as a
// view WITHIN the Connections tab (never a modal). Installing a bundle creates a
// connection in `pending_auth` with pre-filled (but unconfirmed, never enabled)
// classifications — the user still reviews each one.

const _MCP_BTN_PRIMARY = 'padding:7px 16px;border-radius:999px;background:#8d4b00;color:#fff;font-size:12px;font-weight:800;border:none;cursor:pointer';
const _MCP_LINK = 'font-size:11px;font-weight:800;color:#8d4b00;text-decoration:none;background:none;border:none;cursor:pointer;padding:0';
const _MCP_LINK_MUTED = 'font-size:11px;font-weight:700;color:rgba(85,67,54,0.5);text-decoration:none;background:none;border:none;cursor:pointer;padding:0';

function _mcpBundleConn(bundleId) {
  return _mcpConn.connections.find((c) => c.installed_from_bundle_id === bundleId) || null;
}
function _mcpGalleryBundle(bundleId) {
  if (_mcpConn.importPreview && _mcpConn.importPreview.bundle && _mcpConn.importPreview.bundle.id === bundleId) {
    return _mcpConn.importPreview.bundle;
  }
  return _mcpConn.gallery.find((b) => b.id === bundleId) || null;
}

async function _mcpOpenGallery() {
  _mcpConn.galleryOpen = true;
  _mcpConn.addOpen = false;
  _mcpRenderPanel();
  if (!_mcpConn.galleryLoaded) await _mcpLoadGallery();
  await _mcpRefreshConnectionsData();
  _mcpRenderPanel();
}

function _mcpCloseGallery() {
  _mcpConn.galleryOpen = false;
  _mcpConn.versionDiff = null;
  _mcpRenderPanel();
}

async function _mcpLoadGallery() {
  try {
    const data = await fetch('/api/mcp/gallery').then((r) => r.json());
    _mcpConn.gallery = Array.isArray(data.gallery) ? data.gallery : [];
    _mcpConn.galleryLoaded = true;
  } catch {
    _mcpConn.gallery = [];
  }
}

function _mcpSetGalleryFilter(cat) {
  _mcpConn.galleryFilter = cat;
  _mcpRenderPanel();
}

// ── Gallery view ─────────────────────────────────────────────────────────────

function _mcpRenderGalleryView() {
  if (_mcpConn.versionDiff) return _mcpRenderVersionDiff();

  const back = `<button onclick="_mcpCloseGallery()" style="display:flex;align-items:center;gap:5px;background:none;border:none;cursor:pointer;font-size:12px;font-weight:800;color:var(--theme-color-primary);padding:0;margin-bottom:10px">
    <span class="material-symbols-outlined" style="font-size:1rem">arrow_back</span> Back to connections</button>`;
  const header = `<h2 style="font-size:1.1rem;font-weight:900;color:var(--on-surface,var(--theme-longtail-40fdd48626));margin:0">Apollo Connections Gallery</h2>
    <p style="font-size:12px;color:var(--theme-longtail-535af5ab92);margin:4px 0 0;max-width:500px;line-height:1.5">
      Sivants-verified bundles with pre-classified tools. You still review and confirm before enabling in Apollo.</p>`;
  const importBox = _mcpRenderImportBox();

  if (!_mcpConn.galleryLoaded) {
    return `<div style="max-width:760px">${back}${header}${importBox}
      <div style="display:flex;align-items:center;justify-content:center;gap:8px;padding:40px 0;color:var(--theme-longtail-9257f784f9);font-size:13px;font-weight:600">
        <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Loading gallery…</div></div>`;
  }

  const cat = _mcpConn.galleryFilter;
  const filterBar = `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:14px 0 2px">
    ${_GALLERY_CATS.map((g) => `<button onclick="_mcpSetGalleryFilter('${g}')"
      style="padding:5px 12px;border-radius:999px;border:1px solid ${g === cat ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-953294007f)'};background:${g === cat ? 'var(--theme-longtail-e652424d2e)' : 'var(--theme-longtail-b67e9e7e79)'};color:${g === cat ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--theme-longtail-ab475f60f1)'};font-size:11px;font-weight:800;cursor:pointer">${_mcpEsc(g)}</button>`).join('')}
  </div>`;

  const filtered = _mcpConn.gallery.filter((b) => cat === 'All' || b.category === cat);
  let grid;
  if (filtered.length === 0) {
    grid = `<div style="padding:34px 20px;text-align:center;color:var(--theme-longtail-8b24b4b456);font-size:13px;font-weight:600">No bundles in this category yet.</div>`;
  } else {
    const allInstalled = filtered.every((b) => !!_mcpBundleConn(b.id));
    const banner = allInstalled
      ? `<div style="margin:12px 0 0;font-size:12px;font-weight:600;color:var(--theme-longtail-9cd3a603df);background:var(--theme-longtail-1753505bae);border:1px solid var(--theme-longtail-689e70cfc6);border-radius:9px;padding:10px 12px;line-height:1.5">
          You've added all our verified bundles. Add a custom server in Connections to extend Apollo further.</div>`
      : '';
    grid = banner + `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:12px;margin-top:12px">
      ${filtered.map((b) => _mcpRenderBundleCard(b)).join('')}</div>`;
  }
  return `<div style="max-width:760px">${back}${header}${importBox}${filterBar}${grid}</div>`;
}

function _mcpCommunityConn(repoUrl) {
  return _mcpConn.connections.find((c) => c.installed_from_bundle_id === repoUrl) || null;
}

function _mcpImportErrorText(code, fallback) {
  const map = {
    not_found: 'No mcp-bundle.json was found at the supported paths.',
    invalid_json: 'The bundle file is not valid JSON.',
    schema_error: "The bundle does not match Orbit's strict bundle schema.",
    not_github: 'Use a GitHub repository URL like https://github.com/owner/repo.',
    network_error: 'Orbit could not fetch the bundle from GitHub.',
    rate_limited: 'Too many import attempts. Try again in a minute.',
  };
  return map[code] || fallback || 'Import preview failed.';
}

function _mcpRenderImportBox() {
  const p = _mcpConn.importPreview;
  const err = _mcpConn.importError
    ? `<div style="margin-top:8px;font-size:11.5px;font-weight:700;color:var(--theme-longtail-25810b6192);background:var(--theme-longtail-ad21bb9bb1);border:1px solid var(--theme-longtail-1c0b0b3b13);border-radius:7px;padding:8px 10px">${_mcpEsc(_mcpConn.importError)}</div>`
    : '';
  const preview = p ? _mcpRenderCommunityPreview(p) : '';
  return `<div style="margin-top:14px;border:1px solid var(--theme-longtail-5a23e1cd8c);background:var(--theme-longtail-6bcf9b035f);border-radius:10px;padding:12px 13px">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div>
        <div style="font-size:12.5px;font-weight:900;color:var(--theme-longtail-0c246fc696)">Import from GitHub</div>
        <div style="font-size:11px;color:var(--theme-longtail-1e2de4d98f);margin-top:2px">Community bundles are unverified. Review each tool before enabling it.</div>
      </div>
      <div style="display:flex;gap:7px;align-items:center;flex:1;min-width:260px;max-width:470px">
        <input value="${_mcpEsc(_mcpConn.importUrl)}" oninput="_mcpConn.importUrl=this.value"
          placeholder="https://github.com/owner/repo"
          style="flex:1;min-width:0;padding:7px 9px;border:1px solid var(--theme-longtail-04b5f969f9);border-radius:7px;background:var(--parchment-surface);font-size:12px;color:var(--theme-longtail-e8d0a32446)">
        <button onclick="_mcpPreviewCommunityBundle()" ${_mcpConn.importBusy ? 'disabled' : ''}
          style="display:flex;align-items:center;gap:5px;padding:7px 12px;border:none;border-radius:7px;background:var(--theme-longtail-0c246fc696);color:var(--parchment-surface);font-size:11.5px;font-weight:850;cursor:${_mcpConn.importBusy ? 'wait' : 'pointer'};opacity:${_mcpConn.importBusy ? '0.65' : '1'}">
          ${_mcpConn.importBusy ? '<span class="material-symbols-outlined spin" style="font-size:0.9rem">progress_activity</span> Checking' : '<span class="material-symbols-outlined" style="font-size:0.9rem">travel_explore</span> Preview'}
        </button>
      </div>
    </div>${err}${preview}</div>`;
}

function _mcpRenderCommunityPreview(preview) {
  const bundle = preview.bundle || {};
  const conn = _mcpCommunityConn(preview.repoUrl);
  const busy = _mcpConn.galleryBusy === preview.repoUrl;
  const warnings = Array.isArray(preview.heuristicWarnings) ? preview.heuristicWarnings : [];
  const warnByTool = {};
  warnings.forEach((w) => { warnByTool[w.toolName] = w; });
  const suspicious = Array.isArray(preview.suspiciousTools) ? preview.suspiciousTools : [];
  const banner = `<div style="display:flex;align-items:center;gap:7px;margin-top:12px;padding:8px 10px;border-radius:7px;background:var(--theme-longtail-5c52094bf9);border:1px solid var(--theme-longtail-7f21da9901);color:var(--theme-longtail-0c246fc696);font-size:11.5px;font-weight:900">
    <span class="material-symbols-outlined" style="font-size:1rem">warning</span> ⚠ Unverified community bundle</div>`;
  const toolRows = ((bundle.tools || [])).map((t) => {
    const w = warnByTool[t.toolName];
    const mismatch = w ? `<div style="margin-top:3px;font-size:10.5px;color:var(--theme-longtail-0c246fc696);font-weight:700">
      Author declared: ${_mcpEsc(_MCP_TIER_LABEL[w.declaredTier] || w.declaredTier)}, our analysis suggests: ${_mcpEsc(_MCP_TIER_LABEL[w.suggestedTier] || w.suggestedTier)}
      ${w.suggestedAffectsProduction === 1 && !w.declaredAffectsProduction ? ' - may affect real systems' : ''}
      ${w.suggestedDestructive === 1 && !w.declaredDestructive ? ' - may be destructive' : ''}
    </div>` : '';
    return `<div style="padding:8px 0;border-top:1px solid var(--theme-longtail-44c3469b96)">
      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
        <span style="font-family:ui-monospace,Menlo,monospace;font-size:11.5px;font-weight:850;color:var(--theme-longtail-74388ac76f)">${_mcpEsc(t.toolName)}</span>
        <span style="font-size:9.5px;font-weight:800;color:var(--theme-longtail-0c246fc696);background:var(--theme-longtail-f7fdf00577);border:1px solid var(--theme-longtail-56e042ff48);border-radius:999px;padding:1px 8px">Community</span>
        <span style="font-size:10px;color:var(--theme-longtail-918b374e2c);font-weight:700">${_mcpEsc(_MCP_TIER_LABEL[t.tier] || t.tier)}</span>
      </div>${mismatch}</div>`;
  }).join('');
  const suspiciousNote = suspicious.length
    ? `<div style="margin-top:8px;font-size:11px;color:var(--theme-longtail-25810b6192);background:var(--theme-longtail-ad21bb9bb1);border:1px solid var(--theme-longtail-eb904e4ec1);border-radius:7px;padding:7px 9px">Suspicious text signal: ${_mcpEsc(suspicious.join(', '))}</div>`
    : '';
  let action;
  if (conn) {
    const stale = conn.installed_from_bundle_version && conn.installed_from_bundle_version !== bundle.version;
    action = `<div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <span style="font-size:11.5px;font-weight:800;color:var(--theme-longtail-33598f25f4);background:var(--theme-longtail-fdea93c630);border:1px solid var(--theme-longtail-5057357d9b);border-radius:999px;padding:3px 11px">Added</span>
      ${stale ? `<button onclick="_mcpOpenVersionDiff('${_mcpEsc(preview.repoUrl)}','${conn.id}')" style="${_MCP_LINK}">Review updated bundle -&gt;</button>` : `<button onclick="_mcpViewConnection('${conn.id}')" style="${_MCP_LINK}">Review classifications -&gt;</button>`}
    </div>`;
  } else {
    action = `<button onclick="_mcpInstallCommunityBundle()" ${busy ? 'disabled' : ''}
      style="margin-top:10px;display:flex;align-items:center;gap:6px;${_MCP_BTN_PRIMARY};background:var(--theme-longtail-0c246fc696);cursor:${busy ? 'wait' : 'pointer'};opacity:${busy ? '0.65' : '1'}">
      ${busy ? '<span class="material-symbols-outlined spin" style="font-size:0.95rem">progress_activity</span> Adding...' : '<span class="material-symbols-outlined" style="font-size:0.95rem">add</span> Add to Apollo'}</button>`;
  }
  return `${banner}<div style="margin-top:10px;border:1px solid var(--theme-longtail-44c3469b96);background:var(--theme-longtail-f02523258b);border-radius:9px;padding:12px">
    <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div>
        <div style="font-size:14px;font-weight:900;color:var(--theme-longtail-32038bcf0a)">${_mcpEsc(bundle.displayName)}</div>
        <div style="font-size:11.5px;color:var(--theme-longtail-9cd3a603df);line-height:1.45;margin-top:4px">${_mcpEsc(bundle.description)}</div>
      </div>
      <div style="font-size:10.5px;color:var(--theme-longtail-918b374e2c);font-weight:800">v${_mcpEsc(bundle.version || '')}</div>
    </div>
    ${suspiciousNote}
    <div style="margin-top:9px">${toolRows}</div>
    ${action}
  </div>`;
}

function _mcpRenderBundleCard(bundle) {
  const conn = _mcpBundleConn(bundle.id);
  const conflict = _mcpConn.galleryConflict[bundle.id];
  const busy = _mcpConn.galleryBusy === bundle.id;
  const toolCount = Array.isArray(bundle.tools) ? bundle.tools.length : 0;

  const verifiedBadge = `<span style="font-size:9.5px;font-weight:800;color:var(--theme-longtail-e5c044a445);background:var(--theme-longtail-6fed01c762);border:1px solid var(--theme-longtail-192d5abe08);border-radius:999px;padding:1px 8px">✓ Verified</span>`;
  const catBadge = `<span style="font-size:9.5px;font-weight:700;color:var(--theme-longtail-ab475f60f1);background:var(--theme-longtail-7e6b00a5d6);border-radius:999px;padding:2px 8px">${_mcpEsc(bundle.category)}</span>`;

  const head = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span style="font-size:14px;font-weight:850;color:var(--theme-longtail-32038bcf0a)">${_mcpEsc(bundle.displayName)}</span>
      ${bundle.verifiedBadge ? verifiedBadge : ''}
    </div>
    <div style="font-size:11.5px;color:var(--theme-longtail-ab475f60f1);margin-top:6px;line-height:1.5">${_mcpEsc(bundle.description)}</div>
    <div style="display:flex;gap:6px;align-items:center;margin-top:9px;flex-wrap:wrap">
      ${catBadge}
      <span style="font-size:10px;font-weight:700;color:var(--theme-color-primary);background:var(--theme-longtail-e652424d2e);border-radius:999px;padding:2px 8px">${toolCount} pre-classified tools</span>
    </div>`;

  let action;
  if (conflict) {
    action = _mcpRenderBundleConflict(bundle, conflict);
  } else if (conn) {
    action = _mcpRenderBundleInstalled(bundle, conn);
  } else {
    action = `<button onclick="_mcpInstallBundle('${bundle.id}')" ${busy ? 'disabled' : ''}
      style="margin-top:11px;align-self:flex-start;display:flex;align-items:center;gap:6px;${_MCP_BTN_PRIMARY};cursor:${busy ? 'wait' : 'pointer'};opacity:${busy ? '0.6' : '1'}">
      ${busy
        ? '<span class="material-symbols-outlined spin" style="font-size:0.95rem">progress_activity</span> Adding…'
        : '<span class="material-symbols-outlined" style="font-size:0.95rem">add</span> Add to Apollo'}</button>`;
  }

  return `<div style="border:1px solid var(--theme-longtail-ab288fabb6);background:var(--theme-longtail-a7d7499c9d);border-radius:12px;padding:14px 15px;display:flex;flex-direction:column">
    ${head}${action}</div>`;
}

function _mcpRenderBundleInstalled(bundle, conn) {
  const versionStale = conn.installed_from_bundle_version
    && conn.installed_from_bundle_version !== bundle.version;

  let body = `<div style="margin-top:11px">
    <span style="font-size:11.5px;font-weight:800;color:var(--theme-longtail-33598f25f4);background:var(--theme-longtail-fdea93c630);border:1px solid var(--theme-longtail-5057357d9b);border-radius:999px;padding:3px 11px">✓ Added</span>
  </div>`;

  if (versionStale) {
    body += `<div style="margin-top:9px;font-size:11px;color:var(--theme-longtail-0c246fc696);background:var(--theme-longtail-382ccf9bd5);border:1px solid var(--theme-longtail-4d9006f8e2);border-radius:7px;padding:8px 9px;line-height:1.5">
      Updated classifications available (v${_mcpEsc(conn.installed_from_bundle_version)} → v${_mcpEsc(bundle.version)}).
      <button onclick="_mcpOpenVersionDiff('${bundle.id}','${conn.id}')" style="${_MCP_LINK}">Review changes →</button></div>`;
  }

  if (conn.status === 'pending_auth') {
    body += `<div style="margin-top:10px">${_mcpRenderAuthSetup(conn)}</div>`;
  } else {
    const st = _MCP_STATUS[conn.status] || _MCP_STATUS.disconnected;
    body += `<div style="margin-top:8px;font-size:11px;color:var(--theme-longtail-918b374e2c);font-weight:700">${st.dot} ${_mcpEsc(st.label)}</div>`;
  }

  body += `<button onclick="_mcpViewConnection('${conn.id}')" style="${_MCP_LINK};margin-top:9px;display:inline-block">Review classifications →</button>
    <div style="margin-top:9px;font-size:10.5px;color:var(--theme-longtail-ab475f60f1);background:var(--theme-longtail-1753505bae);border-radius:7px;padding:7px 9px;line-height:1.45">
      Review and confirm each tool's classification before enabling in Apollo.</div>`;
  return body;
}

// name_taken and version_update render DELIBERATELY different copy + actions.
function _mcpRenderBundleConflict(bundle, conflict) {
  if (conflict.type === 'version_update') {
    return `<div style="margin-top:11px;font-size:11px;color:var(--theme-longtail-0c246fc696);background:var(--theme-longtail-382ccf9bd5);border:1px solid var(--theme-longtail-5a23e1cd8c);border-radius:8px;padding:9px 10px;line-height:1.5">
      <div style="font-weight:800;margin-bottom:3px">Updated classifications available</div>
      ${_mcpEsc(bundle.displayName)} is already installed (v${_mcpEsc(conflict.currentVersion)} → v${_mcpEsc(conflict.newVersion)}).
      <div style="display:flex;gap:12px;margin-top:7px">
        <button onclick="_mcpOpenVersionDiff('${bundle.id}','${conflict.existingConnectionId}')" style="${_MCP_LINK}">Review changes →</button>
        <button onclick="_mcpDismissConflict('${bundle.id}')" style="${_MCP_LINK_MUTED}">Dismiss</button>
      </div></div>`;
  }
  return `<div style="margin-top:11px;font-size:11px;color:var(--theme-longtail-25810b6192);background:var(--theme-longtail-ad21bb9bb1);border:1px solid var(--theme-longtail-3327120059);border-radius:8px;padding:9px 10px;line-height:1.5">
    <div style="font-weight:800;margin-bottom:3px">Name already in use</div>
    ${_mcpEsc(bundle.displayName)} is already connected with a different configuration.
    <div style="display:flex;gap:12px;margin-top:7px">
      <button onclick="_mcpViewConnection('${conflict.existingConnectionId}')" style="${_MCP_LINK}">View existing connection →</button>
      <button onclick="_mcpDismissConflict('${bundle.id}')" style="${_MCP_LINK_MUTED}">Dismiss</button>
    </div></div>`;
}

function _mcpDismissConflict(bundleId) {
  delete _mcpConn.galleryConflict[bundleId];
  _mcpRenderPanel();
}

async function _mcpInstallBundle(bundleId) {
  _mcpConn.galleryBusy = bundleId;
  _mcpRenderPanel();
  try {
    const r = await fetch(`/api/mcp/gallery/${encodeURIComponent(bundleId)}/install`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const data = await r.json().catch(() => ({}));
    _mcpConn.galleryBusy = '';
    if (!r.ok) { _mcpToast(data.message || 'Could not add this bundle.', 'error'); _mcpRenderPanel(); return; }
    if (data.conflict) {
      _mcpConn.galleryConflict[bundleId] = {
        type: data.conflict,
        existingConnectionId: data.existingConnectionId,
        currentVersion: data.currentVersion,
        newVersion: data.newVersion,
      };
      _mcpRenderPanel();
      return;
    }
    _mcpToast('Bundle added — review classifications before enabling', 'success');
    if (data.connectionId) {
      _mcpConn.authSetup[data.connectionId] = { mode: 'choose', vaultKey: '', clientId: '', clientSecret: '', error: '', note: '', busy: false };
    }
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpConn.galleryBusy = '';
    _mcpToast('Install failed — ' + err.message, 'error');
    _mcpRenderPanel();
  }
}

// ── Auth setup (shared by gallery card + server card) ─────────────────────────

async function _mcpPreviewCommunityBundle() {
  _mcpConn.importBusy = true;
  _mcpConn.importError = '';
  _mcpConn.importPreview = null;
  _mcpRenderPanel();
  try {
    const r = await fetch('/api/mcp/gallery/import/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: _mcpConn.importUrl }),
    });
    const data = await r.json().catch(() => ({}));
    _mcpConn.importBusy = false;
    if (!r.ok) {
      _mcpConn.importError = _mcpImportErrorText(data.error, data.message);
      _mcpRenderPanel();
      return;
    }
    _mcpConn.importPreview = data;
    _mcpConn.importUrl = data.repoUrl || _mcpConn.importUrl;
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpConn.importBusy = false;
    _mcpConn.importError = _mcpImportErrorText('network_error', err.message);
    _mcpRenderPanel();
  }
}

async function _mcpInstallCommunityBundle() {
  const preview = _mcpConn.importPreview;
  if (!preview || !preview.bundle || !preview.repoUrl) return;
  const bundleId = preview.repoUrl;
  _mcpConn.galleryBusy = bundleId;
  _mcpConn.importError = '';
  _mcpRenderPanel();
  try {
    const r = await fetch(`/api/mcp/gallery/${encodeURIComponent(bundleId)}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl: preview.repoUrl, bundle: preview.bundle }),
    });
    const data = await r.json().catch(() => ({}));
    _mcpConn.galleryBusy = '';
    if (!r.ok) {
      _mcpConn.importError = _mcpImportErrorText(data.error, data.message || 'Could not add this bundle.');
      _mcpRenderPanel();
      return;
    }
    if (data.conflict) {
      if (data.conflict === 'version_update' && data.existingConnectionId) {
        await _mcpRefreshConnectionsData();
        await _mcpOpenVersionDiff(bundleId, data.existingConnectionId);
        return;
      }
      _mcpConn.importError = 'A connection already uses this bundle server name.';
      _mcpRenderPanel();
      return;
    }
    _mcpToast('Community bundle added - review classifications before enabling', 'success');
    if (data.connectionId) {
      _mcpConn.authSetup[data.connectionId] = { mode: 'choose', vaultKey: '', clientId: '', clientSecret: '', error: '', note: '', busy: false };
    }
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    _mcpConn.galleryBusy = '';
    _mcpConn.importError = _mcpImportErrorText('network_error', err.message);
    _mcpRenderPanel();
  }
}

function _mcpAuthState(connId) {
  if (!_mcpConn.authSetup[connId]) {
    _mcpConn.authSetup[connId] = { mode: 'choose', vaultKey: '', clientId: '', clientSecret: '', error: '', note: '', busy: false };
  }
  return _mcpConn.authSetup[connId];
}
function _mcpAuthSet(connId, field, value) {
  // No re-render — keeps text-input focus while typing (mirrors _mcpAddSet).
  _mcpAuthState(connId)[field] = value;
}
function _mcpAuthMode(connId, mode) {
  const a = _mcpAuthState(connId);
  a.mode = mode; a.error = ''; a.note = '';
  _mcpRenderPanel();
}
function _mcpAuthLater(connId) {
  _mcpConn.cardAuthOpen[connId] = false;
  delete _mcpConn.authSetup[connId];
  _mcpToast('Saved — add credentials any time from Connections', 'info');
  _mcpRenderPanel();
}
// OAuth sign-in for MCP servers is not wired in Orbit yet (mcp-client.js has no
// OAuth acquisition flow). Surface that honestly rather than failing silently.
function _mcpAuthOAuthConnect(connId) {
  const a = _mcpAuthState(connId);
  const conn = _mcpConn.connections.find((c) => c.id === connId);
  const bundle = conn && conn.installed_from_bundle_id ? _mcpGalleryBundle(conn.installed_from_bundle_id) : null;
  a.note = (bundle && !bundle.altAuthMethod)
    ? "Google sign-in for Gmail isn't available in Orbit yet. Your bundle and its pre-classified tools are saved — you can activate Gmail once OAuth support ships. For now, review the classifications below."
    : "OAuth sign-in for MCP servers isn't available in Orbit yet. Use an API key for now — choose “Use an API key instead”.";
  _mcpRenderPanel();
}
async function _mcpAuthSubmitApiKey(connId) {
  const a = _mcpAuthState(connId);
  a.error = ''; a.note = '';
  if (!a.vaultKey) { a.error = 'Choose a Vault key first.'; _mcpRenderPanel(); return; }
  a.busy = true; _mcpRenderPanel();
  try {
    const r = await fetch(`/api/mcp/connections/${encodeURIComponent(connId)}/activate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vault_key_name: a.vaultKey }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { a.busy = false; a.error = data.message || 'Could not connect.'; _mcpRenderPanel(); return; }
    delete _mcpConn.authSetup[connId];
    _mcpConn.cardAuthOpen[connId] = false;
    _mcpToast('Credentials added — discovering tools…', 'success');
    await _mcpRefreshConnectionsData();
    _mcpRenderPanel();
  } catch (err) {
    a.busy = false; a.error = 'Network error — ' + err.message; _mcpRenderPanel();
  }
}
async function _mcpToggleCardAuth(connId) {
  const open = !_mcpConn.cardAuthOpen[connId];
  _mcpConn.cardAuthOpen[connId] = open;
  if (open && !_mcpConn.galleryLoaded) { _mcpRenderPanel(); await _mcpLoadGallery(); }
  _mcpRenderPanel();
}

function _mcpRenderAuthSetup(conn) {
  const bundle = conn.installed_from_bundle_id ? _mcpGalleryBundle(conn.installed_from_bundle_id) : null;
  if (!bundle) {
    return `<div style="font-size:11px;color:var(--theme-longtail-918b374e2c);background:var(--theme-longtail-b98070d570);border-radius:8px;padding:9px 10px;line-height:1.45">
      Add this connection's credentials from the Vault, then reconnect.</div>`;
  }
  const a = _mcpAuthState(conn.id);
  const inputStyle = 'width:100%;padding:7px 10px;border-radius:7px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);font-size:12px;color:rgba(85,67,54,0.9);box-sizing:border-box';
  const labelStyle = 'font-size:11px;font-weight:800;color:rgba(85,67,54,0.55);display:block;margin-bottom:4px';
  const noteStyle = 'font-size:10.5px;color:rgba(85,67,54,0.5);margin:5px 0 0;line-height:1.45';
  const cid = conn.id;

  const wrap = (inner) => `<div style="border:1px solid var(--theme-longtail-e6bffc26fb);background:var(--theme-longtail-08d07d7aec);border-radius:10px;padding:12px">
    <div style="font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:var(--theme-longtail-535af5ab92);margin-bottom:9px">Connect ${_mcpEsc(bundle.displayName)}</div>
    ${inner}
    ${a.note ? `<div style="margin-top:9px;font-size:10.5px;color:var(--theme-longtail-0c246fc696);background:var(--theme-longtail-00e8ffe57c);border-radius:7px;padding:7px 9px;line-height:1.45">${_mcpEsc(a.note)}</div>` : ''}
    ${a.error ? `<div style="margin-top:9px;font-size:10.5px;color:var(--theme-longtail-fd46caa87c);font-weight:700">${_mcpEsc(a.error)}</div>` : ''}
  </div>`;

  // Gmail — OAuth only, Google Cloud project required (no API-key alternative).
  if (!bundle.altAuthMethod) {
    return wrap(`
      <p style="font-size:11px;color:var(--theme-longtail-49fa2b9601);line-height:1.5;margin:0 0 8px">Gmail requires a Google Cloud project with the Gmail API enabled.</p>
      <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noreferrer" style="${_MCP_LINK}">Set up Google Cloud →</a>
      <div style="margin-top:11px">
        <label style="${labelStyle}">OAuth Client ID</label>
        <input type="text" value="${_mcpEsc(a.clientId || '')}" oninput="_mcpAuthSet('${cid}','clientId',this.value)" placeholder="xxxxxxxx.apps.googleusercontent.com" style="${inputStyle}">
      </div>
      <div style="margin-top:8px">
        <label style="${labelStyle}">OAuth Client Secret</label>
        <input type="password" value="${_mcpEsc(a.clientSecret || '')}" oninput="_mcpAuthSet('${cid}','clientSecret',this.value)" placeholder="GOCSPX-…" style="${inputStyle}">
      </div>
      <div style="display:flex;gap:12px;align-items:center;margin-top:11px;flex-wrap:wrap">
        <button onclick="_mcpAuthOAuthConnect('${cid}')" style="${_MCP_BTN_PRIMARY}">Connect</button>
        <button onclick="_mcpAuthLater('${cid}')" style="${_MCP_LINK_MUTED}">I'll set this up later</button>
      </div>`);
  }

  // GitHub / Stripe — OAuth primary, API key as the alternative.
  if (a.mode === 'apikey') {
    const keys = _mcpConn.vaultKeys || [];
    return wrap(`
      <label style="${labelStyle}">${_mcpEsc(bundle.vaultKeyLabel || 'API key (Vault)')}</label>
      <select onchange="_mcpAuthSet('${cid}','vaultKey',this.value)" style="${inputStyle}">
        <option value="">— Choose a Vault key —</option>
        ${keys.map((k) => `<option value="${_mcpEsc(k.service)}" ${k.service === a.vaultKey ? 'selected' : ''}>${_mcpEsc(k.label || k.service)}</option>`).join('')}
      </select>
      ${bundle.vaultKeyHint ? `<p style="${noteStyle}">${_mcpEsc(bundle.vaultKeyHint)}</p>` : ''}
      <a href="#" onclick="(typeof openSidebarDrawer==='function')&&openSidebarDrawer('vault');return false;" style="${_MCP_LINK};display:inline-block;margin-top:5px">Add a new key to Vault →</a>
      <div style="display:flex;gap:12px;align-items:center;margin-top:12px;flex-wrap:wrap">
        <button onclick="_mcpAuthSubmitApiKey('${cid}')" ${a.busy ? 'disabled' : ''} style="${_MCP_BTN_PRIMARY};cursor:${a.busy ? 'wait' : 'pointer'};opacity:${a.busy ? '0.6' : '1'}">${a.busy ? 'Connecting…' : 'Connect'}</button>
        <button onclick="_mcpAuthMode('${cid}','choose')" style="${_MCP_LINK_MUTED}">← Back to OAuth</button>
        <button onclick="_mcpAuthLater('${cid}')" style="${_MCP_LINK_MUTED}">I'll set this up later</button>
      </div>`);
  }
  return wrap(`
    <button onclick="_mcpAuthOAuthConnect('${cid}')" style="${_MCP_BTN_PRIMARY};width:100%;justify-content:center">Connect with OAuth</button>
    <div style="display:flex;gap:14px;align-items:center;margin-top:10px;flex-wrap:wrap">
      <button onclick="_mcpAuthMode('${cid}','apikey')" style="${_MCP_LINK}">Use an API key instead</button>
      <button onclick="_mcpAuthLater('${cid}')" style="${_MCP_LINK_MUTED}">I'll set this up later</button>
    </div>`);
}

async function _mcpViewConnection(connId) {
  _mcpConn.galleryOpen = false;
  _mcpConn.versionDiff = null;
  _mcpConn.expandedId = connId;
  await _mcpRefreshConnectionsData();
  if (!_mcpConn.toolsByConn[connId]) await _mcpLoadTools(connId);
  _mcpRenderPanel();
  requestAnimationFrame(() => {
    const panel = document.getElementById('connections-panel');
    if (panel) panel.scrollTop = 0;
  });
}

// ── Version-update diff (re-sync classifications to the bundle) ───────────────

async function _mcpOpenVersionDiff(bundleId, connId) {
  _mcpConn.galleryOpen = true;
  _mcpConn.versionDiff = { bundleId, connectionId: connId, rows: null, loading: true, applied: {} };
  delete _mcpConn.galleryConflict[bundleId];
  _mcpRenderPanel();
  if (!_mcpConn.galleryLoaded) await _mcpLoadGallery();
  try {
    const data = await fetch(`/api/mcp/connections/${encodeURIComponent(connId)}/tools`).then((r) => r.json());
    const bundle = _mcpGalleryBundle(bundleId);
    const byName = {};
    ((bundle && bundle.tools) || []).forEach((bt) => { byName[bt.toolName] = bt; });
    const rows = [];
    for (const t of (data.tools || [])) {
      const bt = byName[t.tool_name];
      if (!bt) continue;
      const cls = t.classification || {};
      const changes = [];
      if ((cls.tier == null ? null : cls.tier) !== bt.tier) {
        changes.push({ field: 'Tier', from: cls.tier || '—', to: bt.tier });
      }
      const cmp = (label, cur, want) => {
        if ((cur ? 1 : 0) !== (want ? 1 : 0)) changes.push({ field: label, from: cur ? 'Yes' : 'No', to: want ? 'Yes' : 'No' });
      };
      cmp('Affects real systems', cls.affects_production, bt.affectsProduction);
      cmp('Destructive', cls.destructive, bt.destructive);
      cmp('Batchable', cls.batchable, bt.batchable);
      if (changes.length) rows.push({ toolId: t.id, fullName: t.full_name, changes, bt });
    }
    _mcpConn.versionDiff.rows = rows;
  } catch {
    _mcpConn.versionDiff.rows = [];
  }
  _mcpConn.versionDiff.loading = false;
  _mcpRenderPanel();
}

function _mcpCloseVersionDiff() {
  _mcpConn.versionDiff = null;
  _mcpRenderPanel();
}

function _mcpRenderVersionDiff() {
  const vd = _mcpConn.versionDiff;
  const bundle = _mcpGalleryBundle(vd.bundleId);
  const name = bundle ? bundle.displayName : 'bundle';
  const back = `<button onclick="_mcpCloseVersionDiff()" style="display:flex;align-items:center;gap:5px;background:none;border:none;cursor:pointer;font-size:12px;font-weight:800;color:var(--theme-color-primary);padding:0;margin-bottom:10px">
    <span class="material-symbols-outlined" style="font-size:1rem">arrow_back</span> Back to gallery</button>`;
  const header = `<h2 style="font-size:1.1rem;font-weight:900;color:var(--on-surface,var(--theme-longtail-40fdd48626));margin:0">Update ${_mcpEsc(name)} classifications</h2>
    <p style="font-size:12px;color:var(--theme-longtail-535af5ab92);margin:4px 0 0;max-width:500px;line-height:1.5">
      Apply the latest Sivants-verified classification for each tool, or keep your current setting.</p>`;

  if (vd.loading) {
    return `<div style="max-width:760px">${back}${header}
      <div style="display:flex;align-items:center;gap:8px;padding:30px 0;color:var(--theme-longtail-9257f784f9);font-size:13px;font-weight:600">
        <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Comparing classifications…</div></div>`;
  }

  const rows = vd.rows || [];
  let body;
  if (rows.length === 0) {
    body = `<div style="margin-top:14px;font-size:12.5px;color:var(--theme-longtail-ab475f60f1);font-weight:600;background:var(--theme-longtail-8626d47265);border:1px solid var(--theme-longtail-2c1d3523f7);border-radius:9px;padding:12px 14px">
      These classifications are already up to date with the latest Sivants-verified values.</div>`;
  } else {
    body = `<div style="display:flex;flex-direction:column;gap:10px;margin-top:14px">${rows.map((r) => {
      const applied = !!vd.applied[r.toolId];
      const changeList = r.changes.map((ch) => `<div style="font-size:11px;color:var(--theme-longtail-49fa2b9601)">${_mcpEsc(ch.field)}: <span style="text-decoration:line-through;color:var(--theme-longtail-8b24b4b456)">${_mcpEsc(ch.from)}</span> → <strong style="color:var(--theme-longtail-e5c044a445)">${_mcpEsc(ch.to)}</strong></div>`).join('');
      return `<div style="border:1px solid var(--theme-longtail-44c3469b96);border-radius:9px;padding:11px 12px;background:var(--theme-longtail-1c81862cf3)">
        <div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;font-weight:800;color:var(--theme-longtail-74388ac76f)">${_mcpEsc(r.fullName)}</div>
        <div style="margin-top:5px;display:flex;flex-direction:column;gap:2px">${changeList}</div>
        <div style="margin-top:9px;display:flex;gap:8px;align-items:center">
          ${applied
            ? '<span style="font-size:11px;font-weight:800;color:var(--theme-longtail-33598f25f4)">✓ Applied</span>'
            : `<button onclick="_mcpApplyDiffRow('${r.toolId}')" style="padding:4px 12px;border-radius:7px;border:none;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:11px;font-weight:800;cursor:pointer">Apply</button>
               <button onclick="_mcpDismissDiffRow('${r.toolId}')" style="padding:4px 12px;border-radius:7px;border:1px solid var(--theme-longtail-953294007f);background:var(--theme-longtail-b67e9e7e79);color:var(--theme-longtail-ab475f60f1);font-size:11px;font-weight:800;cursor:pointer">Dismiss</button>`}
        </div></div>`;
    }).join('')}</div>`;
  }

  return `<div style="max-width:760px">${back}${header}${body}
    <div style="margin-top:14px"><button onclick="_mcpCloseVersionDiff()" style="${_MCP_BTN_PRIMARY}">Done</button></div></div>`;
}

async function _mcpApplyDiffRow(toolId) {
  const vd = _mcpConn.versionDiff;
  if (!vd) return;
  const row = (vd.rows || []).find((r) => r.toolId === toolId);
  if (!row) return;
  try {
    const r = await fetch(`/api/mcp/tools/${encodeURIComponent(toolId)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier: row.bt.tier,
        affects_production: !!row.bt.affectsProduction,
        destructive: !!row.bt.destructive,
        batchable: !!row.bt.batchable,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || 'Update failed');
    vd.applied[toolId] = true;
    if (vd.connectionId) await _mcpLoadTools(vd.connectionId);
    _mcpToast('Classification updated to the Sivants-verified value', 'success');
    _mcpRenderPanel();
  } catch (err) {
    _mcpToast('Could not apply — ' + err.message, 'error');
  }
}

function _mcpDismissDiffRow(toolId) {
  const vd = _mcpConn.versionDiff;
  if (!vd) return;
  vd.rows = (vd.rows || []).filter((r) => r.toolId !== toolId);
  _mcpRenderPanel();
}
