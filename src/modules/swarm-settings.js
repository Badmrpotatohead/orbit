// Settings -> Queue & Sessions -> Swarm (#8612).
//
// Wake-on-note on every machine, changeable from any machine. Each value shown
// is read from that machine at load time:
//   * this machine        -> GET/PUT /api/swarm-settings (local routes);
//   * another machine     -> the same typed route through the node workspace
//                            bridge (window.orbit.workspace.request), which
//                            needs desktop-operator authorization;
//   * offline             -> shown as offline, never written;
//   * no capability       -> shown as "Needs update", never written.
// Rendering uses the Settings v2 primitives in modules/settings.js
// (_st2SectionLabel, _st2RowGroup, _st2Row, _st2NumField, the ms-toggle switch).
(function (global) {
  'use strict';

  const CAPABILITY = 'node-swarm-settings-v1';
  const PATH = '/api/swarm-settings';
  const CAP_MIN = 0;
  const CAP_MAX = 50;

  const state = {
    loading: false,
    loaded: false,
    error: '',
    rows: [],
    generation: 0,
  };

  function esc(value) {
    if (typeof global._settingsEsc === 'function') return global._settingsEsc(value);
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function bodyMessage(body, fallback) {
    if (body && typeof body === 'object') return String(body.message || body.error || fallback);
    return String(body || fallback);
  }

  /** Classify a roster node before any read. Pure; exported for tests. */
  function classifyNode(node, { hasBridge } = {}) {
    const isLocal = node?.isLocal === true || node?.nodeId === 'local';
    const nodeId = isLocal ? 'local' : String(node?.nodeId || '').toLowerCase();
    const label = String(node?.nodeLabel || node?.name || node?.nodeName || nodeId || 'Machine');
    const row = { nodeId, label, isLocal, settings: null, status: 'loading', message: '', pending: false };
    if (isLocal) return row;
    const capabilities = Array.isArray(node?.capabilities) ? node.capabilities : [];
    if (node?.online === false) return { ...row, status: 'offline', message: 'Offline' };
    if (!capabilities.includes(CAPABILITY)) {
      return { ...row, status: 'needs-update', message: 'Needs update: this machine runs an Orbit version without swarm settings.' };
    }
    if (!hasBridge) {
      return { ...row, status: 'unavailable', message: 'Open the Orbit desktop app to read and change other machines.' };
    }
    return row;
  }

  function bridge() {
    const request = global.orbit?.workspace?.request;
    return typeof request === 'function' ? request : null;
  }

  async function readRow(row) {
    if (row.isLocal) {
      const response = await global.fetch(PATH, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(bodyMessage(body, 'This machine did not return its swarm settings.'));
      return body.settings;
    }
    const result = await bridge()({ nodeId: row.nodeId, method: 'GET', path: PATH });
    if (!result || result.status !== 200 || !result.body?.settings) {
      throw new Error(bodyMessage(result?.body, 'The machine did not return its swarm settings.'));
    }
    return result.body.settings;
  }

  function syncLocalState(settings) {
    // Whole-settings saves no longer carry these keys (the server drops them),
    // but keep the renderer copy truthful for anything that reads it.
    if (!settings || !global.state?.settings) return;
    global.state.settings.swarmWakeOnNote = settings.swarmWakeOnNote;
    global.state.settings.swarmWakeCapPerThread = settings.swarmWakeCapPerThread;
  }

  function rerender() {
    const host = global.document?.getElementById?.('queue-section-swarm');
    if (host) host.outerHTML = swarmSettingsSectionHtml();
  }

  async function swarmSettingsLoad() {
    void global.OrbitSwarmPanel?.load();
    const generation = ++state.generation;
    state.loading = true;
    state.error = '';
    rerender();
    let nodes = [];
    try {
      const response = await global.fetch('/api/nodes', { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(bodyMessage(body, 'The machine list is unavailable.'));
      nodes = Array.isArray(body.nodes) ? body.nodes : [];
    } catch (error) {
      // The local row does not depend on the relay roster.
      nodes = [{ nodeId: 'local', isLocal: true, nodeLabel: 'This machine' }];
      state.error = error?.message || String(error);
    }
    if (!nodes.some((node) => node?.isLocal === true || node?.nodeId === 'local')) {
      nodes.unshift({ nodeId: 'local', isLocal: true, nodeLabel: 'This machine' });
    }
    const hasBridge = !!bridge();
    const rows = nodes.map((node) => classifyNode(node, { hasBridge }));
    if (generation !== state.generation) return;
    state.rows = rows;
    rerender();
    await Promise.all(rows.map(async (row) => {
      if (row.status !== 'loading') return;
      try {
        row.settings = await readRow(row);
        row.status = 'ok';
        row.message = '';
        if (row.isLocal) syncLocalState(row.settings);
      } catch (error) {
        row.status = 'error';
        row.message = error?.message || String(error);
      }
    }));
    if (generation !== state.generation) return;
    state.loading = false;
    state.loaded = true;
    rerender();
  }

  async function writeRow(row, patch) {
    if (row.isLocal) {
      const response = await global.fetch(PATH, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.settings) throw new Error(bodyMessage(body, 'The change was not saved.'));
      return body.settings;
    }
    const idempotencyKey = global.crypto?.randomUUID?.();
    if (!idempotencyKey) throw new Error('This window cannot sign a change for another machine.');
    const result = await bridge()({ nodeId: row.nodeId, method: 'PUT', path: PATH, body: patch, idempotencyKey });
    if (!result || result.status !== 200 || !result.body?.settings) {
      throw new Error(bodyMessage(result?.body, 'The machine did not confirm the change.'));
    }
    return result.body.settings;
  }

  async function swarmSettingsSet(nodeId, patch) {
    const row = state.rows.find((entry) => entry.nodeId === nodeId);
    if (!row || row.pending || row.status !== 'ok') return false;
    row.pending = true;
    row.message = '';
    rerender();
    try {
      // The stored values the machine returns replace the row, never a guess.
      row.settings = await writeRow(row, patch);
      if (row.isLocal) syncLocalState(row.settings);
      if (typeof global.showToast === 'function') global.showToast(`Swarm settings saved on ${row.label}`, 'success');
      return true;
    } catch (error) {
      row.message = error?.message || String(error);
      if (typeof global.showToast === 'function') global.showToast(row.message, 'error');
      return false;
    } finally {
      row.pending = false;
      rerender();
    }
  }

  function swarmSettingsToggle(nodeId) {
    const row = state.rows.find((entry) => entry.nodeId === nodeId);
    if (!row?.settings) return Promise.resolve(false);
    return swarmSettingsSet(nodeId, { swarmWakeOnNote: !row.settings.swarmWakeOnNote });
  }

  function swarmSettingsSetCap(nodeId, rawValue, input) {
    const row = state.rows.find((entry) => entry.nodeId === nodeId);
    const cap = Number(rawValue);
    if (!row?.settings) return Promise.resolve(false);
    if (!Number.isInteger(cap) || cap < CAP_MIN || cap > CAP_MAX) {
      if (input) input.value = row.settings.swarmWakeCapPerThread;
      if (typeof global.showToast === 'function') global.showToast(`Wake limit per thread must be a whole number from ${CAP_MIN} to ${CAP_MAX}.`, 'error');
      return Promise.resolve(false);
    }
    if (cap === row.settings.swarmWakeCapPerThread) return Promise.resolve(true);
    return swarmSettingsSet(nodeId, { swarmWakeCapPerThread: cap });
  }

  function toggleHtml(row, title) {
    const on = row.settings?.swarmWakeOnNote === true;
    const disabled = row.status !== 'ok' || row.pending;
    return `<button type="button" class="ms-toggle${on ? ' on' : ''}" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${esc(title)}"${disabled ? ' disabled' : ''} onclick="swarmSettingsToggle(${esc(JSON.stringify(row.nodeId))})"><span></span></button>`;
  }

  function capFieldHtml(row, label) {
    const onchange = `swarmSettingsSetCap(${JSON.stringify(row.nodeId)}, this.value, this)`;
    if (typeof global._st2NumField === 'function') {
      return global._st2NumField('swarmWakeCapPerThread', row.settings?.swarmWakeCapPerThread ?? '', {
        label, min: CAP_MIN, max: CAP_MAX, step: 1, width: '72px', suffix: 'wakes', onchange,
      });
    }
    return `<input type="number" min="${CAP_MIN}" max="${CAP_MAX}" step="1" value="${esc(row.settings?.swarmWakeCapPerThread ?? '')}" aria-label="${esc(label)}" onchange="${esc(onchange)}">`;
  }

  function statusChip(row) {
    if (row.pending) return '<span class="sr-chip">Saving…</span>';
    if (row.status === 'ok') {
      return row.settings?.swarmWakeOnNote
        ? '<span class="sr-chip sr-chip-green">On</span>'
        : '<span class="sr-chip">Off</span>';
    }
    if (row.status === 'loading') return '<span class="sr-chip">Reading…</span>';
    if (row.status === 'offline') return '<span class="sr-chip">Offline</span>';
    if (row.status === 'needs-update') return '<span class="sr-chip">Needs update</span>';
    if (row.status === 'unavailable') return '<span class="sr-chip">Desktop only</span>';
    return '<span class="sr-chip sr-chip-red">Unreadable</span>';
  }

  function machineRowHtml(row) {
    const nodeName = String(global.state?.settings?.nodeName || '').trim();
    const label = row.isLocal ? (nodeName ? `${nodeName} (this machine)` : 'This machine') : row.label;
    const values = row.status === 'ok'
      ? `Wake on notes: ${row.settings.swarmWakeOnNote ? 'on' : 'off'} · limit ${row.settings.swarmWakeCapPerThread} per thread`
      : row.message;
    const extra = row.status === 'ok' && row.message ? ` — ${row.message}` : '';
    const control = `<div style="display:flex;align-items:center;gap:10px">${statusChip(row)}${toggleHtml(row, `Wake sessions on Bridge notes on ${row.label}`)}</div>`;
    const html = global._st2Row(label, `${values}${extra}`, control, { icon: row.isLocal ? 'computer' : 'lan', compact: true });
    return html.replace('<div class="st2-row"', `<div class="st2-row" data-swarm-node="${esc(row.nodeId)}" data-swarm-status="${esc(row.status)}"`);
  }

  function swarmSettingsSectionHtml() {
    if (typeof global._st2Row !== 'function') return '<div class="sr-section" id="queue-section-swarm"></div>';
    const local = state.rows.find((row) => row.isLocal) || { nodeId: 'local', label: 'This machine', isLocal: true, status: state.loaded ? 'error' : 'loading', settings: null, message: '' };
    const localReady = local.status === 'ok';
    const refresh = `<button type="button" class="sr-btn" onclick="swarmSettingsLoad()"${state.loading ? ' disabled' : ''}>${state.loading ? 'Reading…' : 'Refresh'}</button>`;
    const machines = state.rows.length
      ? state.rows.map(machineRowHtml).join('')
      : global._st2Row('Reading machines…', '', '', { compact: true });
    return `<div class="sr-section" id="queue-section-swarm">
      ${global._st2SectionLabel('Swarm', true)}
      <p class="sr-helper" style="margin:-4px 0 10px">When a Bridge note arrives for an agent in a Session Orbit started, Orbit can wake that Session with the note. Each machine keeps its own setting; the change applies at once, with no restart.</p>
      ${global._st2RowGroup([
        global._st2Row('Wake sessions on Bridge notes', localReady ? 'On this machine.' : (local.message || 'Reading this machine…'), toggleHtml(local, 'Wake sessions on Bridge notes'), { icon: 'notifications_active' }),
        global._st2Row('Wake limit per thread', 'How many times agents may wake each other on one thread before a person engages it. 0 to 50.', localReady ? capFieldHtml(local, 'Wake limit per thread') : statusChip(local), { icon: 'repeat' }),
      ])}
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px">
        ${global._st2SectionLabel('Machines', true)}
        ${refresh}
      </div>
      ${state.error ? `<p class="sr-helper" style="margin:0 0 8px;color:var(--color-red)">${esc(state.error)}</p>` : ''}
      ${global._st2RowGroup([machines])}
      <div id="swarm-plans">${global.OrbitSwarmPanel?.html() || ''}</div>
    </div>`;
  }

  const api = {
    CAPABILITY, PATH, CAP_MIN, CAP_MAX, state, classifyNode,
    swarmSettingsLoad, swarmSettingsSet, swarmSettingsToggle, swarmSettingsSetCap, swarmSettingsSectionHtml,
  };
  global.OrbitSwarmSettings = api;
  global.swarmSettingsLoad = swarmSettingsLoad;
  global.swarmSettingsToggle = swarmSettingsToggle;
  global.swarmSettingsSetCap = swarmSettingsSetCap;
  global.swarmSettingsSectionHtml = swarmSettingsSectionHtml;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
