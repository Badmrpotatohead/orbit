(function initHeaderTintModule(global) {
  'use strict';

  const STORAGE_KEY = 'orbit.devtools.headerTint';
  const MODES = Object.freeze({ OFF: 'off', LIGHT_BLUE: 'light-blue', AUTO: 'auto' });
  const MANUAL_LIGHT_BLUE = Object.freeze({
    id: 'light-blue',
    label: 'Light blue',
    light: Object.freeze({ background: '#BFDBFE', foreground: '#172554', border: '#60A5FA' }),
    dark: Object.freeze({ background: '#1E3A5F', foreground: '#DBEAFE', border: '#3B82F6' }),
  });
  const AUTO_PALETTE = Object.freeze([
    Object.freeze({
      id: 'ocean', label: 'Ocean blue',
      light: Object.freeze({ background: '#DBEAFE', foreground: '#172554', border: '#93C5FD' }),
      dark: Object.freeze({ background: '#172554', foreground: '#DBEAFE', border: '#2563EB' }),
    }),
    Object.freeze({
      id: 'lagoon', label: 'Lagoon teal',
      light: Object.freeze({ background: '#CCFBF1', foreground: '#134E4A', border: '#5EEAD4' }),
      dark: Object.freeze({ background: '#134E4A', foreground: '#CCFBF1', border: '#0F766E' }),
    }),
    Object.freeze({
      id: 'iris', label: 'Iris violet',
      light: Object.freeze({ background: '#EDE9FE', foreground: '#3B0764', border: '#C4B5FD' }),
      dark: Object.freeze({ background: '#2E1065', foreground: '#EDE9FE', border: '#7C3AED' }),
    }),
    Object.freeze({
      id: 'sunset', label: 'Sunset amber',
      light: Object.freeze({ background: '#FEF3C7', foreground: '#451A03', border: '#FCD34D' }),
      dark: Object.freeze({ background: '#451A03', foreground: '#FEF3C7', border: '#B45309' }),
    }),
    Object.freeze({
      id: 'orchid', label: 'Orchid rose',
      light: Object.freeze({ background: '#FFE4E6', foreground: '#4C0519', border: '#FDA4AF' }),
      dark: Object.freeze({ background: '#4C0519', foreground: '#FFE4E6', border: '#BE123C' }),
    }),
  ]);

  let _applyGeneration = 0;
  let _resolvedNodeId = null;

  function normalizeMode(value) {
    return Object.values(MODES).includes(value) ? value : MODES.OFF;
  }

  function stablePaletteIndex(nodeId, paletteLength = AUTO_PALETTE.length) {
    const text = String(nodeId || '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % Math.max(1, paletteLength);
  }

  function resolvedTint(mode, nodeId, theme = 'light') {
    const normalizedMode = normalizeMode(mode);
    if (normalizedMode === MODES.OFF) return null;
    const palette = normalizedMode === MODES.LIGHT_BLUE
      ? MANUAL_LIGHT_BLUE
      : AUTO_PALETTE[stablePaletteIndex(nodeId)];
    const tone = theme === 'dark' ? palette.dark : palette.light;
    return { mode: normalizedMode, paletteId: palette.id, label: palette.label, ...tone };
  }

  function currentTheme(doc = global.document) {
    const root = doc?.documentElement;
    return root?.dataset?.theme === 'dark' || root?.classList?.contains('dark') ? 'dark' : 'light';
  }

  function readStoredMode(storage = global.localStorage) {
    try { return normalizeMode(storage?.getItem(STORAGE_KEY)); }
    catch { return MODES.OFF; }
  }

  function storeMode(mode, storage = global.localStorage) {
    try { storage?.setItem(STORAGE_KEY, normalizeMode(mode)); }
    catch { /* localStorage can be unavailable in hardened renderer contexts */ }
  }

  function hexToRgbTriplet(hex) {
    const value = String(hex || '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(value)) return '0, 0, 0';
    return `${parseInt(value.slice(0, 2), 16)}, ${parseInt(value.slice(2, 4), 16)}, ${parseInt(value.slice(4, 6), 16)}`;
  }

  async function loadNodeId(fetchImpl = global.fetch) {
    if (_resolvedNodeId) return _resolvedNodeId;
    if (typeof fetchImpl !== 'function') throw new Error('Node identity endpoint unavailable');
    const response = await fetchImpl('/api/devtools/node-identity', { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.nodeId) throw new Error(data?.error || 'Node identity unavailable');
    _resolvedNodeId = String(data.nodeId).trim();
    return _resolvedNodeId;
  }

  function clearTitlebarTint(doc = global.document) {
    const titlebar = doc?.getElementById('electron-titlebar');
    if (!titlebar) return;
    titlebar.removeAttribute('data-machine-header-tint');
    titlebar.style.removeProperty('--machine-header-tint-bg');
    titlebar.style.removeProperty('--machine-header-tint-fg');
    titlebar.style.removeProperty('--machine-header-tint-border');
  }

  // The control now lives in General settings, but its IDs remain stable for
  // existing renderer state and search-index targets.
  function updateDevToolsDetails({ mode, tint = null, nodeId = null, error = null } = {}, doc = global.document) {
    const select = doc?.getElementById('dt-machine-header-tint');
    if (select) select.value = normalizeMode(mode);
    const details = doc?.getElementById('dt-machine-header-tint-details');
    if (!details) return;
    if (error) {
      details.textContent = `Tint unavailable: ${error}`;
      details.dataset.tone = 'error';
      return;
    }
    delete details.dataset.tone;
    if (!tint) {
      details.innerHTML = '<span class="dt-header-tint-swatch dt-header-tint-swatch--off"></span>Default header';
      return;
    }
    const nodeLine = mode === MODES.AUTO
      ? `<span class="dt-header-tint-node">Node: <code>${escapeHtml(nodeId)}</code></span>`
      : '';
    details.innerHTML = `<span class="dt-header-tint-swatch" style="background:${tint.background}"></span><span>${escapeHtml(tint.label)} · ${tint.background}</span>${nodeLine}`;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  async function apply(mode = readStoredMode(), { persist = false } = {}) {
    const normalizedMode = normalizeMode(mode);
    const generation = ++_applyGeneration;
    if (persist) storeMode(normalizedMode);
    if (normalizedMode === MODES.OFF) {
      clearTitlebarTint();
      updateDevToolsDetails({ mode: normalizedMode });
      return null;
    }

    let nodeId = null;
    try {
      if (normalizedMode === MODES.AUTO) nodeId = await loadNodeId();
      if (generation !== _applyGeneration) return null;
      const tint = resolvedTint(normalizedMode, nodeId, currentTheme());
      const titlebar = global.document?.getElementById('electron-titlebar');
      if (!titlebar || !tint) return null;
      titlebar.dataset.machineHeaderTint = tint.paletteId;
      titlebar.style.setProperty('--machine-header-tint-bg', hexToRgbTriplet(tint.background));
      titlebar.style.setProperty('--machine-header-tint-fg', hexToRgbTriplet(tint.foreground));
      titlebar.style.setProperty('--machine-header-tint-border', hexToRgbTriplet(tint.border));
      updateDevToolsDetails({ mode: normalizedMode, tint, nodeId });
      return tint;
    } catch (err) {
      if (generation !== _applyGeneration) return null;
      clearTitlebarTint();
      updateDevToolsDetails({ mode: normalizedMode, error: err?.message || 'Node identity unavailable' });
      return null;
    }
  }

  function init() {
    apply(readStoredMode());
    const root = global.document?.documentElement;
    if (root && typeof global.MutationObserver === 'function') {
      new global.MutationObserver(() => apply(readStoredMode()))
        .observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    }
  }

  const syncControl = () => apply(readStoredMode());
  const api = Object.freeze({
    STORAGE_KEY,
    MODES,
    AUTO_PALETTE,
    normalizeMode,
    stablePaletteIndex,
    resolvedTint,
    readStoredMode,
    apply,
    syncSettingsControl: syncControl,
    syncDevToolsControl: syncControl,
  });

  global.OrbitHeaderTint = api;
  global.dtSetMachineHeaderTint = (mode) => apply(mode, { persist: true });

  if (global.document?.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', init, { once: true });
  } else if (global.document) {
    init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
