// src/modules/mcp-devtools.js
// Apollo Phase 8c — Developer-tab MCP tooling (#2315).
//   • MCP Testing  — pick a server + tool, fill a generated parameter form,
//                    run a real tool call, inspect the Raw + Envelope result.
//   • MCP Debug    — a debug-logging toggle + an offset-tailed log viewer.
// Classic <script> — shares global document scope with dashboard.html. No
// import/export. renderMcpTestingSection() / renderMcpDebugSection() are
// embedded by renderDeveloperSettings(); mcpDevtoolsInit() hydrates them.

const _MCP_DOCS_URL = 'https://modelcontextprotocol.io/docs';

const _mcpDev = {
  loaded: false,
  loadError: '',
  connections: [],            // [{ id, name, url, auth_method, ... }]
  debugLogging: false,
  testConfirmDismissed: {},    // "connId:toolName" -> true
  selectedConnId: '',
  toolsByConn: {},             // connId -> [tool, ...]
  toolsLoading: false,
  selectedToolName: '',
  paramValues: {},             // flat map: "key" or "parent.child" -> value
  showOptional: false,
  testBusy: false,
  testResult: null,            // { raw, envelope, durationMs, truncated }
  testError: '',
  responseTab: 'raw',          // 'raw' | 'envelope'
  lastTestPayload: null,       // { connId, toolName, params } — for Retry
  // log viewer
  logLines: [],
  logOffset: undefined,
  logFilter: '',
  logTimer: null,
};

function _mcpDevEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function _mcpDevToast(msg, type) {
  if (typeof showToast === 'function') showToast(msg, type || 'info');
}

// ── Section shells (embedded by renderDeveloperSettings) ─────────────────────

function renderMcpTestingSection() {
  return `<div id="mcp-testing-section">
    <div class="text-xs text-on-surface-variant/40 py-2">Loading MCP testing…</div>
  </div>`;
}

function renderMcpDebugSection() {
  return `<div id="mcp-debug-section">
    <div class="text-xs text-on-surface-variant/40 py-2">Loading MCP debug…</div>
  </div>`;
}

// ── Init / dispose ───────────────────────────────────────────────────────────

async function mcpDevtoolsInit() {
  _mcpDevStopLogPoll();
  if (!document.getElementById('mcp-testing-section')) return;
  try {
    const [conns, prefs] = await Promise.all([
      fetch('/api/mcp/connections').then((r) => r.json()).catch(() => ({ connections: [] })),
      fetch('/api/mcp/dev-prefs').then((r) => r.json()).catch(() => ({ debugLogging: false, testConfirmDismissed: {} })),
    ]);
    _mcpDev.connections = Array.isArray(conns.connections) ? conns.connections : [];
    _mcpDev.debugLogging = !!prefs.debugLogging;
    _mcpDev.testConfirmDismissed = prefs.testConfirmDismissed || {};
    _mcpDev.loaded = true;
    _mcpDev.loadError = '';
  } catch (err) {
    _mcpDev.loadError = err.message || 'Failed to load.';
  }
  _mcpDevRenderTestingInto();
  _mcpDevRenderDebugInto();
  _mcpDevStartLogPoll();
}

function mcpDevtoolsDispose() {
  _mcpDevStopLogPoll();
}

// ── MCP Testing ──────────────────────────────────────────────────────────────

function _mcpDevRenderTestingInto() {
  const el = document.getElementById('mcp-testing-section');
  if (el) el.innerHTML = _mcpDevRenderTesting();
}

function _mcpDevHeader() {
  return `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
    <h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">MCP Testing</h3>
    <span style="font-size:11px;color:rgba(85,67,54,0.45)">Building a custom MCP server?
      <a href="${_MCP_DOCS_URL}" target="_blank" rel="noreferrer" style="color:#8d4b00;font-weight:700;text-decoration:none">Read the docs →</a>
    </span>
  </div>`;
}

function _mcpDevRenderTesting() {
  if (_mcpDev.loadError) {
    return `${_mcpDevHeader()}<p class="text-xs text-error mt-2">${_mcpDevEsc(_mcpDev.loadError)}</p>`;
  }
  if (!_mcpDev.loaded) {
    return `${_mcpDevHeader()}<p class="text-xs text-on-surface-variant/40 mt-2">Loading…</p>`;
  }
  if (_mcpDev.connections.length === 0) {
    return `${_mcpDevHeader()}
      <div style="margin-top:10px;padding:18px;border:1px dashed rgba(219,194,176,0.5);border-radius:10px;text-align:center">
        <p class="text-sm text-on-surface-variant/60" style="line-height:1.5">No connections yet.
          Add a connection in
          <a href="#" onclick="_settingsSetSubTab('connections');return false;" style="color:#8d4b00;font-weight:700;text-decoration:none">Settings → Connections</a>.
        </p>
      </div>`;
  }

  const inputStyle = 'width:100%;padding:7px 10px;border-radius:7px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);font-size:12px;color:rgba(85,67,54,0.9);box-sizing:border-box';
  const labelStyle = 'font-size:11px;font-weight:800;color:rgba(85,67,54,0.55);display:block;margin-bottom:4px';

  const serverSelect = `<div>
    <label style="${labelStyle}">Server</label>
    <select onchange="_mcpDevSelectServer(this.value)" style="${inputStyle}">
      <option value="">— Choose a server —</option>
      ${_mcpDev.connections.map((c) => `<option value="${_mcpDevEsc(c.id)}" ${c.id === _mcpDev.selectedConnId ? 'selected' : ''}>${_mcpDevEsc(c.name)}</option>`).join('')}
    </select>
  </div>`;

  let toolBlock = '';
  if (_mcpDev.selectedConnId) {
    toolBlock = _mcpDevRenderToolPicker(inputStyle, labelStyle);
  }

  let formBlock = '';
  let runBlock = '';
  let responseBlock = '';
  const tool = _mcpDevCurrentTool();
  if (tool) {
    formBlock = _mcpDevRenderParamForm(labelStyle);
    runBlock = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">
      <button onclick="_mcpDevRunTest()" ${_mcpDev.testBusy ? 'disabled' : ''}
        style="display:flex;align-items:center;gap:6px;padding:7px 18px;border-radius:999px;background:#8d4b00;color:#fff;font-size:12px;font-weight:800;border:none;cursor:${_mcpDev.testBusy ? 'wait' : 'pointer'};opacity:${_mcpDev.testBusy ? '0.6' : '1'}">
        ${_mcpDev.testBusy ? '<span class="material-symbols-outlined spin" style="font-size:0.95rem">progress_activity</span> Running…' : 'Run test call'}
      </button>
      ${_mcpDev.testError ? `<span style="font-size:11.5px;font-weight:700;color:var(--theme-longtail-fd46caa87c)">${_mcpDevEsc(_mcpDev.testError)}</span>` : ''}
    </div>`;
    if (_mcpDev.testResult) responseBlock = _mcpDevRenderResponse();
  }

  return `${_mcpDevHeader()}
    <p class="text-xs text-on-surface-variant/45 mt-1 mb-3">Run a real tool call against a connected server. This bypasses Apollo's classifier and the enable/disable state — it talks to the server directly.</p>
    <div style="display:flex;flex-direction:column;gap:12px;max-width:520px">
      ${serverSelect}
      ${toolBlock}
      ${formBlock}
      ${runBlock}
      ${responseBlock}
    </div>`;
}

function _mcpDevRenderToolPicker(inputStyle, labelStyle) {
  const tools = _mcpDev.toolsByConn[_mcpDev.selectedConnId];
  if (_mcpDev.toolsLoading || tools === undefined) {
    return `<div><label style="${labelStyle}">Tool</label>
      <div class="text-xs text-on-surface-variant/40">Loading tools…</div></div>`;
  }
  const active = tools.filter((t) => !t.deleted);
  if (active.length === 0) {
    return `<div><label style="${labelStyle}">Tool</label>
      <div class="text-xs text-on-surface-variant/45">No tools discovered on this server yet.</div></div>`;
  }
  const statusIcon = (t) => {
    const c = t.classification || {};
    if (c.classified && c.enabled) return '✅';
    if (c.classified) return '⚠️';
    return '○';
  };
  const options = active.map((t) => `<option value="${_mcpDevEsc(t.tool_name)}" ${t.tool_name === _mcpDev.selectedToolName ? 'selected' : ''}>${statusIcon(t)} ${_mcpDevEsc(t.tool_name)}</option>`).join('');

  let statusLine = '';
  const sel = _mcpDevCurrentTool();
  if (sel) {
    const c = sel.classification || {};
    let icon = '○';
    let txt = 'Not yet classified — classify it in the Connections tab.';
    if (c.classified && c.enabled) { icon = '✅'; txt = 'Active in Apollo.'; }
    else if (c.classified) { icon = '⚠️'; txt = 'Classified but not active in Apollo.'; }
    statusLine = `<p style="font-size:10.5px;color:rgba(85,67,54,0.5);margin:5px 0 0">${icon} ${_mcpDevEsc(txt)}</p>`;
  }

  return `<div>
    <label style="${labelStyle}">Tool</label>
    <select onchange="_mcpDevSelectTool(this.value)" style="${inputStyle}">
      <option value="">— Choose a tool —</option>
      ${options}
    </select>
    ${statusLine}
  </div>`;
}

async function _mcpDevSelectServer(connId) {
  _mcpDev.selectedConnId = connId;
  _mcpDev.selectedToolName = '';
  _mcpDev.paramValues = {};
  _mcpDev.testResult = null;
  _mcpDev.testError = '';
  if (connId && !_mcpDev.toolsByConn[connId]) {
    _mcpDev.toolsLoading = true;
    _mcpDevRenderTestingInto();
    try {
      const data = await fetch(`/api/mcp/connections/${encodeURIComponent(connId)}/tools`).then((r) => r.json());
      _mcpDev.toolsByConn[connId] = Array.isArray(data.tools) ? data.tools : [];
    } catch {
      _mcpDev.toolsByConn[connId] = [];
    }
    _mcpDev.toolsLoading = false;
  }
  _mcpDevRenderTestingInto();
}

function _mcpDevSelectTool(toolName) {
  _mcpDev.selectedToolName = toolName;
  _mcpDev.paramValues = {};
  _mcpDev.showOptional = false;
  _mcpDev.testResult = null;
  _mcpDev.testError = '';
  const schema = _mcpDevCurrentSchema();
  if (schema) _mcpDevInitParams(schema, '', 0);
  _mcpDevRenderTestingInto();
}

function _mcpDevCurrentTool() {
  if (!_mcpDev.selectedConnId || !_mcpDev.selectedToolName) return null;
  const tools = _mcpDev.toolsByConn[_mcpDev.selectedConnId] || [];
  return tools.find((t) => t.tool_name === _mcpDev.selectedToolName) || null;
}

function _mcpDevCurrentSchema() {
  const tool = _mcpDevCurrentTool();
  if (!tool || !tool.parameter_schema) return null;
  try { return JSON.parse(tool.parameter_schema); } catch { return null; }
}

function _mcpDevNormType(sub) {
  let type = sub && sub.type;
  if (Array.isArray(type)) type = type.find((t) => t !== 'null') || type[0];
  return type;
}

// Pre-fill paramValues from JSON Schema `default`s.
function _mcpDevInitParams(schema, parentKey, depth) {
  const props = (schema && schema.properties) || {};
  for (const [k, sub] of Object.entries(props)) {
    const fullKey = parentKey ? `${parentKey}.${k}` : k;
    const type = _mcpDevNormType(sub);
    if (type === 'object' && sub.properties && depth < 1) {
      _mcpDevInitParams(sub, fullKey, depth + 1);
    } else if (sub && sub.default !== undefined) {
      if (type === 'array' || type === 'object') {
        try { _mcpDev.paramValues[fullKey] = JSON.stringify(sub.default, null, 2); } catch { /* skip */ }
      } else {
        _mcpDev.paramValues[fullKey] = sub.default;
      }
    }
  }
}

function _mcpDevRenderParamForm(labelStyle) {
  const schema = _mcpDevCurrentSchema();
  const props = (schema && schema.properties && typeof schema.properties === 'object') ? schema.properties : {};
  const keys = Object.keys(props);
  if (keys.length === 0) {
    return `<div style="font-size:11.5px;color:rgba(85,67,54,0.45);font-style:italic">This tool takes no parameters.</div>`;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const requiredKeys = keys.filter((k) => required.has(k));
  const optionalKeys = keys.filter((k) => !required.has(k));

  let html = `<div style="display:flex;flex-direction:column;gap:10px;border:1px solid rgba(219,194,176,0.35);border-radius:10px;padding:12px;background:rgba(255,255,255,0.5)">
    <div style="font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:rgba(85,67,54,0.4)">Parameters</div>`;
  html += requiredKeys.map((k) => _mcpDevRenderField(k, props[k], true, '', 0)).join('');
  if (optionalKeys.length > 0) {
    html += `<button type="button" onclick="_mcpDevToggleOptional()"
      style="align-self:flex-start;background:none;border:none;cursor:pointer;font-size:11px;font-weight:800;color:#8d4b00;padding:0">
      ${_mcpDev.showOptional ? '▾ Hide optional parameters' : `▸ Show optional parameters (${optionalKeys.length})`}
    </button>`;
    if (_mcpDev.showOptional) {
      html += optionalKeys.map((k) => _mcpDevRenderField(k, props[k], false, '', 0)).join('');
    }
  }
  html += `</div>`;
  return html;
}

function _mcpDevToggleOptional() {
  _mcpDev.showOptional = !_mcpDev.showOptional;
  _mcpDevRenderTestingInto();
}

function _mcpDevRenderField(key, sub, isRequired, parentKey, depth) {
  sub = sub || {};
  const fullKey = parentKey ? `${parentKey}.${key}` : key;
  const inputStyle = 'width:100%;padding:6px 9px;border-radius:6px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);font-size:12px;color:rgba(85,67,54,0.9);box-sizing:border-box;font-family:ui-monospace,Menlo,monospace';
  const labelStyle = 'font-size:11px;font-weight:800;color:rgba(85,67,54,0.7)';
  const reqStar = isRequired ? '<span style="color:var(--theme-longtail-fd46caa87c)"> *</span>' : '';
  const desc = sub.description
    ? `<p style="font-size:10px;color:rgba(85,67,54,0.42);margin:3px 0 0;line-height:1.4">${_mcpDevEsc(sub.description)}</p>` : '';
  const type = _mcpDevNormType(sub);
  const val = _mcpDev.paramValues[fullKey];
  const keyAttr = _mcpDevEsc(fullKey).replace(/'/g, "\\'");

  let control;
  if (Array.isArray(sub.enum)) {
    const opts = [`<option value="">${isRequired ? '— choose —' : '— none —'}</option>`]
      .concat(sub.enum.map((o) => `<option value="${_mcpDevEsc(o)}" ${String(o) === String(val) ? 'selected' : ''}>${_mcpDevEsc(o)}</option>`));
    control = `<select oninput="_mcpDevSetParam('${keyAttr}', this.value)" style="${inputStyle}">${opts.join('')}</select>`;
  } else if (type === 'boolean') {
    return `<label style="display:flex;align-items:center;gap:8px;cursor:pointer">
      <input type="checkbox" ${val === true || val === 'true' ? 'checked' : ''} onchange="_mcpDevSetParam('${keyAttr}', this.checked)"
        style="width:14px;height:14px;accent-color:#8d4b00">
      <span style="${labelStyle}">${_mcpDevEsc(key)}${reqStar}</span>
    </label>${desc}`;
  } else if (type === 'number' || type === 'integer') {
    const minA = sub.minimum !== undefined ? `min="${_mcpDevEsc(sub.minimum)}"` : '';
    const maxA = sub.maximum !== undefined ? `max="${_mcpDevEsc(sub.maximum)}"` : '';
    const stepA = type === 'integer' ? 'step="1"' : '';
    control = `<input type="number" ${minA} ${maxA} ${stepA} value="${_mcpDevEsc(val == null ? '' : val)}"
      oninput="_mcpDevSetParam('${keyAttr}', this.value)" style="${inputStyle}">`;
  } else if (type === 'array') {
    control = `<textarea rows="3" oninput="_mcpDevSetParam('${keyAttr}', this.value)"
      placeholder='["item1", "item2"]' style="${inputStyle};resize:vertical">${_mcpDevEsc(val == null ? '' : val)}</textarea>`;
  } else if (type === 'object') {
    const objProps = (sub.properties && typeof sub.properties === 'object') ? sub.properties : null;
    if (objProps && Object.keys(objProps).length > 0 && depth < 1) {
      const reqSet = new Set(Array.isArray(sub.required) ? sub.required : []);
      const inner = Object.entries(objProps)
        .map(([k, s]) => _mcpDevRenderField(k, s, reqSet.has(k), fullKey, depth + 1)).join('');
      return `<div style="border-left:2px solid rgba(219,194,176,0.5);padding-left:10px;display:flex;flex-direction:column;gap:8px">
        <div style="${labelStyle}">${_mcpDevEsc(key)}${reqStar}</div>${desc}${inner}
      </div>`;
    }
    control = `<textarea rows="3" oninput="_mcpDevSetParam('${keyAttr}', this.value)"
      placeholder='{"key": "value"}' style="${inputStyle};resize:vertical">${_mcpDevEsc(val == null ? '' : val)}</textarea>`;
  } else {
    control = `<input type="text" value="${_mcpDevEsc(val == null ? '' : val)}"
      oninput="_mcpDevSetParam('${keyAttr}', this.value)" style="${inputStyle}">`;
  }

  return `<div style="display:flex;flex-direction:column">
    <label style="${labelStyle};margin-bottom:4px">${_mcpDevEsc(key)}${reqStar}</label>
    ${control}${desc}
  </div>`;
}

function _mcpDevSetParam(fullKey, value) {
  _mcpDev.paramValues[fullKey] = value;
}

// Walk the schema + paramValues into an arguments object. Returns
// { params, errors }. Required-but-empty and invalid-JSON produce errors.
function _mcpDevCollectParams(schema, parentKey, depth) {
  const props = (schema && schema.properties) || {};
  const required = new Set(Array.isArray(schema && schema.required) ? schema.required : []);
  const out = {};
  const errors = [];
  for (const [k, sub] of Object.entries(props)) {
    const fullKey = parentKey ? `${parentKey}.${k}` : k;
    const type = _mcpDevNormType(sub);
    const isReq = required.has(k);
    const raw = _mcpDev.paramValues[fullKey];

    if (!Array.isArray(sub.enum) && type === 'object' && sub.properties
      && Object.keys(sub.properties).length > 0 && depth < 1) {
      const nested = _mcpDevCollectParams(sub, fullKey, depth + 1);
      errors.push(...nested.errors);
      if (Object.keys(nested.params).length > 0 || isReq) out[k] = nested.params;
      continue;
    }
    if (!Array.isArray(sub.enum) && (type === 'object' || type === 'array')) {
      const txt = (raw == null) ? '' : String(raw).trim();
      if (!txt) { if (isReq) errors.push(`"${k}" is required.`); continue; }
      try { out[k] = JSON.parse(txt); } catch { errors.push(`"${k}" must be valid JSON.`); }
      continue;
    }
    if (!Array.isArray(sub.enum) && type === 'boolean') {
      const b = raw === true || raw === 'true';
      if (b || isReq) out[k] = b;
      continue;
    }
    if (!Array.isArray(sub.enum) && (type === 'number' || type === 'integer')) {
      const s = (raw == null) ? '' : String(raw).trim();
      if (s === '') { if (isReq) errors.push(`"${k}" is required.`); continue; }
      const n = Number(s);
      if (!Number.isFinite(n)) { errors.push(`"${k}" must be a number.`); continue; }
      if (sub.minimum !== undefined && n < sub.minimum) errors.push(`"${k}" must be ≥ ${sub.minimum}.`);
      if (sub.maximum !== undefined && n > sub.maximum) errors.push(`"${k}" must be ≤ ${sub.maximum}.`);
      out[k] = (type === 'integer') ? Math.trunc(n) : n;
      continue;
    }
    // enum + string + unknown
    const s = (raw == null) ? '' : String(raw);
    if (s === '') { if (isReq) errors.push(`"${k}" is required.`); continue; }
    if (Array.isArray(sub.enum)) {
      const match = sub.enum.find((e) => String(e) === s);
      out[k] = (match !== undefined) ? match : s;
    } else {
      out[k] = s;
    }
  }
  return { params: out, errors };
}

// ── Test run (safety gate → execute) ─────────────────────────────────────────

function _mcpDevRunTest() {
  const tool = _mcpDevCurrentTool();
  if (!tool) return;
  const c = tool.classification || {};
  const risky = c.affects_production === 1 || c.destructive === 1
    || c.suggested_affects_production === 1 || c.suggested_destructive === 1;
  const dismissKey = `${_mcpDev.selectedConnId}:${_mcpDev.selectedToolName}`;
  if (risky && !_mcpDev.testConfirmDismissed[dismissKey]) {
    _mcpDevShowSafetyConfirm();
    return;
  }
  _mcpDevDoTest();
}

function _mcpDevShowSafetyConfirm() {
  const conn = _mcpDev.connections.find((c) => c.id === _mcpDev.selectedConnId);
  const name = conn ? conn.name : 'this server';
  if (typeof openModal !== 'function') { _mcpDevDoTest(); return; }
  openModal('Test a production-affecting tool?', `
    <div class="space-y-3">
      <p class="text-sm text-on-surface-variant" style="line-height:1.55">
        This tool is marked as affecting real systems. The test will perform a real action on your connected
        <strong>${_mcpDevEsc(name)}</strong> account. Continue?
      </p>
      <label class="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" id="mcp-test-confirm-dismiss" class="w-4 h-4 accent-primary">
        <span class="text-xs text-on-surface-variant/70">Don't show again for this tool</span>
      </label>
      <div class="flex gap-2 mt-4 flex-wrap">
        <button onclick="_mcpDevConfirmTestAnyway()" class="px-4 py-2 bg-error text-white rounded-lg text-sm font-bold hover:brightness-110 transition-all">Test anyway</button>
        <button onclick="closeModal()" class="px-4 py-2 bg-surface-container text-on-surface rounded-lg text-sm font-semibold">Cancel</button>
      </div>
    </div>`);
}

function _mcpDevConfirmTestAnyway() {
  const cb = document.getElementById('mcp-test-confirm-dismiss');
  const dismiss = !!(cb && cb.checked);
  if (typeof closeModal === 'function') closeModal();
  if (dismiss) {
    const key = `${_mcpDev.selectedConnId}:${_mcpDev.selectedToolName}`;
    _mcpDev.testConfirmDismissed[key] = true;
    fetch('/api/mcp/test-confirm-dismiss', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: _mcpDev.selectedConnId, toolName: _mcpDev.selectedToolName }),
    }).catch(() => {});
  }
  _mcpDevDoTest();
}

function _mcpDevDoTest() {
  const schema = _mcpDevCurrentSchema();
  const collected = _mcpDevCollectParams(schema || {}, '', 0);
  if (collected.errors.length > 0) {
    _mcpDev.testError = collected.errors[0];
    _mcpDevRenderTestingInto();
    return;
  }
  _mcpDevPostTest(_mcpDev.selectedConnId, _mcpDev.selectedToolName, collected.params);
}

// Retry — re-runs the exact same call. Each POST writes a fresh
// [apollo-mcp-test] audit entry; it never overwrites the previous one.
function _mcpDevRetry() {
  if (!_mcpDev.lastTestPayload) return;
  const p = _mcpDev.lastTestPayload;
  _mcpDevPostTest(p.connId, p.toolName, p.params);
}

async function _mcpDevPostTest(connId, toolName, params) {
  _mcpDev.testError = '';
  _mcpDev.testBusy = true;
  _mcpDev.lastTestPayload = { connId, toolName, params };
  _mcpDevRenderTestingInto();
  try {
    const r = await fetch(`/api/mcp/connections/${encodeURIComponent(connId)}/test`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName, params }),
    });
    const data = await r.json().catch(() => ({}));
    _mcpDev.testBusy = false;
    if (!r.ok) {
      _mcpDev.testError = data.message || 'Test failed.';
      _mcpDevRenderTestingInto();
      return;
    }
    _mcpDev.testResult = data;
    _mcpDev.responseTab = 'raw';
    _mcpDevRenderTestingInto();
  } catch (err) {
    _mcpDev.testBusy = false;
    _mcpDev.testError = 'Network error — ' + err.message;
    _mcpDevRenderTestingInto();
  }
}

// ── Response panel ───────────────────────────────────────────────────────────

function _mcpDevHighlightJson(value) {
  let json;
  try { json = JSON.stringify(value, null, 2); } catch { json = String(value); }
  if (json === undefined) json = 'undefined';
  const escd = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return escd.replace(
    /("(?:\\.|[^"\\])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (m) => {
      let color = '#b45309'; // number
      if (/^"/.test(m)) color = /:\s*$/.test(m) ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : '#15803d'; // key vs string
      else if (/^(true|false)$/.test(m)) color = '#2563eb';
      else if (m === 'null') color = '#9ca3af';
      return `<span style="color:${color}">${m}</span>`;
    },
  );
}

function _mcpDevRenderResponse() {
  const res = _mcpDev.testResult || {};
  const conn = _mcpDev.connections.find((c) => c.id === _mcpDev.selectedConnId);
  const isStdio = conn && String(conn.url || '').toLowerCase().startsWith('stdio://');
  const tabBtn = (id, label) => `<button onclick="_mcpDevSetResponseTab('${id}')"
    style="padding:4px 12px;font-size:11px;font-weight:800;border:none;cursor:pointer;border-bottom:2px solid ${_mcpDev.responseTab === id ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'transparent'};background:none;color:${_mcpDev.responseTab === id ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'rgba(85,67,54,0.5)'}">${label}</button>`;

  const body = _mcpDev.responseTab === 'envelope' ? res.envelope : res.raw;
  const preStyle = 'margin:0;padding:11px;background:#1e1b16;border-radius:0 0 8px 8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;line-height:1.5;color:#e8e0d4;overflow:auto;max-height:300px;white-space:pre-wrap;word-break:break-word';

  const truncatedNote = res.truncated
    ? `<span style="font-size:10px;font-weight:800;color:var(--theme-longtail-f0c011d467);background:rgba(245,158,11,0.14);border-radius:999px;padding:1px 8px">truncated</span>` : '';
  const statusNote = (res.envelope && res.envelope.status)
    ? `<span style="font-size:10px;font-weight:800;color:${res.envelope.status === 'ok' ? '#15803d' : '#dc2626'}">${_mcpDevEsc(res.envelope.status)}</span>` : '';

  return `<div style="border:1px solid rgba(219,194,176,0.4);border-radius:9px;overflow:hidden">
    <div style="display:flex;align-items:center;gap:6px;padding:6px 10px;background:rgba(141,75,0,0.05);border-bottom:1px solid rgba(219,194,176,0.35);flex-wrap:wrap">
      ${tabBtn('raw', 'Raw')}
      ${tabBtn('envelope', 'Envelope')}
      <div style="margin-left:auto;display:flex;align-items:center;gap:8px">
        ${statusNote}${truncatedNote}
        <span style="font-size:10px;color:rgba(85,67,54,0.45)">${Number(res.durationMs || 0)} ms</span>
      </div>
    </div>
    <pre style="${preStyle}">${_mcpDevHighlightJson(body === undefined ? null : body)}</pre>
    <div style="display:flex;gap:8px;padding:8px 10px;background:rgba(141,75,0,0.04);border-top:1px solid rgba(219,194,176,0.35);flex-wrap:wrap">
      <button onclick="_mcpDevRetry()"
        style="padding:5px 12px;border-radius:6px;border:1px solid rgba(141,75,0,0.3);background:rgba(141,75,0,0.06);color:#8d4b00;font-size:11px;font-weight:800;cursor:pointer">Retry</button>
      ${isStdio ? '' : `<button onclick="_mcpDevCopyCurl()"
        style="padding:5px 12px;border-radius:6px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);color:rgba(85,67,54,0.7);font-size:11px;font-weight:800;cursor:pointer">Copy as curl</button>`}
    </div>
  </div>`;
}

function _mcpDevSetResponseTab(tab) {
  _mcpDev.responseTab = tab;
  _mcpDevRenderTestingInto();
}

function _mcpDevCopyCurl() {
  const conn = _mcpDev.connections.find((c) => c.id === _mcpDev.selectedConnId);
  if (!conn) return;
  const url = String(conn.url || '');
  if (url.toLowerCase().startsWith('stdio://')) return;
  const payload = (_mcpDev.lastTestPayload && _mcpDev.lastTestPayload.params) || {};
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: _mcpDev.selectedToolName, arguments: payload },
  });
  const authLine = (conn.auth_method === 'bearer' || conn.auth_method === 'oauth')
    ? '  -H "Authorization: Bearer <your-token>" \\\n' : '';
  const curl = `curl -X POST ${url} \\\n${authLine}  -H "Content-Type: application/json" \\\n  -d '${body}'`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(curl)
      .then(() => _mcpDevToast('curl command copied', 'success'))
      .catch(() => _mcpDevToast('Copy failed', 'error'));
  } else {
    _mcpDevToast('Clipboard unavailable', 'error');
  }
}

// ── MCP Debug + log viewer ───────────────────────────────────────────────────

function _mcpDevRenderDebugInto() {
  const el = document.getElementById('mcp-debug-section');
  if (el) el.innerHTML = _mcpDevRenderDebug();
}

function _mcpDevRenderDebug() {
  const toggle = `<label class="flex items-start gap-3 cursor-pointer">
    <input type="checkbox" ${_mcpDev.debugLogging ? 'checked' : ''} onchange="_mcpDevToggleDebug(this.checked)"
      class="rounded accent-primary w-4 h-4 mt-0.5 flex-shrink-0">
    <div>
      <p class="text-sm font-semibold text-on-surface">MCP debug logging</p>
      <p class="text-xs text-on-surface-variant/50">Logs which parameters were passed (not their values) for easier debugging.</p>
    </div>
  </label>`;

  const filterInput = `<input type="text" id="mcp-debug-log-filter" value="${_mcpDevEsc(_mcpDev.logFilter)}"
    oninput="_mcpDevSetLogFilter(this.value)" placeholder="Filter by tool name or status…"
    style="width:100%;padding:6px 9px;border-radius:6px;border:1px solid rgba(219,194,176,0.5);background:var(--parchment-surface);font-size:11px;color:rgba(85,67,54,0.85);box-sizing:border-box">`;

  return `<h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">MCP Debug</h3>
    <div class="mt-3" style="display:flex;flex-direction:column;gap:12px;max-width:520px">
      ${toggle}
      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
          <p class="text-xs font-bold text-on-surface-variant/60">Recent MCP activity</p>
          <span style="font-size:10px;color:rgba(85,67,54,0.4)">last 50 · auto-refreshes</span>
        </div>
        ${filterInput}
        <div id="mcp-debug-log" style="margin-top:8px;border:1px solid rgba(219,194,176,0.4);border-radius:8px;background:#1e1b16;overflow:hidden">
          <div id="mcp-debug-log-lines">${_mcpDevRenderLogBody()}</div>
        </div>
      </div>
    </div>`;
}

function _mcpDevRenderLogBody() {
  const filter = _mcpDev.logFilter.trim().toLowerCase();
  let lines = _mcpDev.logLines;
  if (filter) lines = lines.filter((l) => l.toLowerCase().includes(filter));
  if (lines.length === 0) {
    const msg = _mcpDev.logLines.length === 0
      ? 'No MCP activity yet. Test a tool or use one in Apollo to see entries here.'
      : 'No entries match the filter.';
    return `<div style="padding:14px;font-size:11px;color:rgba(232,224,212,0.45);text-align:center">${_mcpDevEsc(msg)}</div>`;
  }
  return `<div style="padding:8px 10px;font-family:ui-monospace,Menlo,monospace;font-size:10.5px;line-height:1.55;max-height:240px;overflow:auto">
    ${lines.map((l) => {
      let color = '#e8e0d4';
      if (/status=ok/.test(l)) color = '#86efac';
      else if (/status=failed/.test(l)) color = '#fca5a5';
      const isTest = l.includes('[apollo-mcp-test]');
      return `<div style="color:${color};white-space:pre-wrap;word-break:break-word">${isTest ? '<span style="color:#93c5fd">[test] </span>' : ''}${_mcpDevEsc(l)}</div>`;
    }).join('')}
  </div>`;
}

function _mcpDevRenderLogLines() {
  const el = document.getElementById('mcp-debug-log-lines');
  if (el) el.innerHTML = _mcpDevRenderLogBody();
}

function _mcpDevSetLogFilter(value) {
  _mcpDev.logFilter = value;
  _mcpDevRenderLogLines();
}

async function _mcpDevToggleDebug(checked) {
  _mcpDev.debugLogging = !!checked;
  try {
    await fetch('/api/mcp/debug-mode', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !!checked }),
    });
    _mcpDevToast(checked ? 'MCP debug logging on' : 'MCP debug logging off', 'success');
  } catch {
    _mcpDevToast('Could not save the debug setting', 'error');
  }
}

// Offset-based incremental log poll — only new bytes are fetched each tick.
async function _mcpDevRefreshLog() {
  if (!document.getElementById('mcp-debug-log')) { _mcpDevStopLogPoll(); return; }
  try {
    const qs = _mcpDev.logOffset !== undefined ? `?offset=${encodeURIComponent(_mcpDev.logOffset)}` : '';
    const data = await fetch('/api/mcp/logs' + qs).then((r) => r.json());
    if (data && data.reset) _mcpDev.logLines = [];
    if (data && Array.isArray(data.lines) && data.lines.length > 0) {
      _mcpDev.logLines = _mcpDev.logLines.concat(data.lines).slice(-50);
    }
    if (data && typeof data.offset === 'number') _mcpDev.logOffset = data.offset;
    _mcpDevRenderLogLines();
  } catch { /* keep stale on a transient error */ }
}

function _mcpDevStartLogPoll() {
  _mcpDevStopLogPoll();
  _mcpDevRefreshLog();
  _mcpDev.logTimer = setInterval(_mcpDevRefreshLog, 5000);
}

function _mcpDevStopLogPoll() {
  if (_mcpDev.logTimer) {
    clearInterval(_mcpDev.logTimer);
    _mcpDev.logTimer = null;
  }
}
