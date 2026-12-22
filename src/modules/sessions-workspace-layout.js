(function installOrbitSessionsLayout(root) {
  'use strict';

  // ════════════════════════════════════════════════════════════════════════════
  // Sessions workspace — column geometry (#7927b)
  //
  // Three columns: rail | main | Changes pane, with two draggable splits. The numbers
  // are the design handoff's contract (README "Layout"):
  //
  //   rail   default 272, min 220, max 420
  //   main   min 480
  //   pane   default 460, min 320, max 820, or a 34px "CHANGES · N" strip
  //
  // and the clamping rules: the pane shrinks to fit what is left; if less than 320
  // would be left it collapses to the strip by itself; saved widths go through the
  // same clamp on restore. DOM-free so the rules are testable without a browser.
  //
  // The user's chosen widths (`railW`, `filesW`) are kept separately from what is
  // rendered (`paneW`, `mainW`): a narrow window must not overwrite a preference the
  // user made on a wide one.
  // ════════════════════════════════════════════════════════════════════════════

  const STORAGE_KEY = 'orbit-sessions-ws';
  const FILE_SELECTION_KEY = 'orbit-sessions-ws-files';
  const FILE_SELECTION_LIMIT = 50;
  const RAIL = Object.freeze({ def: 272, min: 220, max: 420 });
  const MAIN_MIN = 480;
  const FILES = Object.freeze({ def: 460, min: 320, max: 820 });
  const STRIP = 34;

  function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizeState(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      active: typeof source.active === 'string' && source.active ? source.active : null,
      railW: Math.round(clamp(finite(source.railW, RAIL.def), RAIL.min, RAIL.max)),
      filesW: Math.round(clamp(finite(source.filesW, FILES.def), FILES.min, FILES.max)),
      collapsed: source.collapsed === true,
    };
  }

  /**
   * What to render for a panel `total` pixels wide, given the saved preference.
   * The rail gives way first (down to its minimum) so main keeps 480 even when the
   * pane is only a strip; then the pane shrinks to fit; below 320 it is a strip.
   */
  function clampLayout(total, preference) {
    const state = normalizeState(preference);
    const width = Math.max(0, Math.round(finite(total, 0)));
    let railW = state.railW;
    const railRoom = width - MAIN_MIN - STRIP;
    if (railW > railRoom) railW = Math.max(RAIL.min, railRoom);
    let paneW = STRIP;
    let autoCollapsed = false;
    if (!state.collapsed) {
      const room = width - railW - MAIN_MIN;
      const fitted = Math.min(state.filesW, room);
      if (fitted < FILES.min) autoCollapsed = true;
      else paneW = fitted;
    }
    return {
      railW,
      paneW,
      mainW: Math.max(0, width - railW - paneW),
      filesW: state.filesW,
      collapsed: state.collapsed,
      autoCollapsed,
      showStrip: state.collapsed || autoCollapsed,
    };
  }

  /** Dragging the rail split: clamped to its own bounds and to main's minimum. */
  function dragRail(total, preference, desired) {
    const state = normalizeState(preference);
    const current = clampLayout(total, state);
    const ceiling = Math.max(RAIL.min, Math.min(RAIL.max, Math.round(finite(total, 0)) - MAIN_MIN - current.paneW));
    return { ...state, railW: Math.round(clamp(finite(desired, state.railW), RAIL.min, ceiling)) };
  }

  /** Dragging the pane split: clamped to its own bounds and to main's minimum. */
  function dragFiles(total, preference, desired) {
    const state = normalizeState(preference);
    const current = clampLayout(total, state);
    const ceiling = Math.max(FILES.min, Math.min(FILES.max, Math.round(finite(total, 0)) - current.railW - MAIN_MIN));
    return { ...state, collapsed: false, filesW: Math.round(clamp(finite(desired, state.filesW), FILES.min, ceiling)) };
  }

  function load(storage) {
    try { return normalizeState(JSON.parse(storage?.getItem?.(STORAGE_KEY) || 'null')); } catch { return normalizeState(null); }
  }

  function save(storage, value) {
    const state = normalizeState(value);
    try { storage?.setItem?.(STORAGE_KEY, JSON.stringify(state)); } catch { /* memory-only fallback */ }
    return state;
  }

  /** Each Session remembers which file its Changes pane had selected. */
  function loadFileSelections(storage) {
    try {
      const parsed = JSON.parse(storage?.getItem?.(FILE_SELECTION_KEY) || 'null');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const result = {};
      for (const [sessionId, filePath] of Object.entries(parsed)) {
        if (typeof sessionId === 'string' && typeof filePath === 'string' && filePath) result[sessionId] = filePath;
      }
      return result;
    } catch { return {}; }
  }

  function rememberFileSelection(storage, sessionId, filePath) {
    const selections = loadFileSelections(storage);
    const id = String(sessionId || '');
    if (!id) return selections;
    delete selections[id];
    if (filePath) selections[id] = String(filePath);
    // Insertion order is recency; keep the newest FILE_SELECTION_LIMIT.
    const entries = Object.entries(selections).slice(-FILE_SELECTION_LIMIT);
    const bounded = Object.fromEntries(entries);
    try { storage?.setItem?.(FILE_SELECTION_KEY, JSON.stringify(bounded)); } catch { /* memory-only fallback */ }
    return bounded;
  }

  /** `#sessions/<id>` (or bare `#sessions`) → `{ sessionId }`; anything else → null. */
  function parseDeepLink(hash) {
    const match = /^#sessions(?:\/([^/?#]+))?\/?$/.exec(String(hash || ''));
    if (!match) return null;
    let sessionId = null;
    if (match[1]) {
      try { sessionId = decodeURIComponent(match[1]); } catch { sessionId = null; }
    }
    return { sessionId };
  }

  function deepLinkFor(sessionId) {
    return sessionId ? `#sessions/${encodeURIComponent(sessionId)}` : '#sessions';
  }

  root.OrbitSessionsLayout = Object.freeze({
    STORAGE_KEY,
    FILE_SELECTION_KEY,
    RAIL,
    MAIN_MIN,
    FILES,
    STRIP,
    normalizeState,
    clampLayout,
    dragRail,
    dragFiles,
    load,
    save,
    loadFileSelections,
    rememberFileSelection,
    parseDeepLink,
    deepLinkFor,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));
