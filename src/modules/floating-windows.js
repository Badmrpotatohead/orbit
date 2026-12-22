// Auto-extracted from src/dashboard.html (Orbit #850)
// Free-Floating Window System primitives (Prompt #68): window lifecycle,
// focus, tab management, drag, resize, rendering, tear-off, color menu,
// rename, and layout persistence.
//
// Classic <script> function declarations — share document-level scope with
// the inline <script> in dashboard.html. All globals referenced here
// (state, _pdCliTerminals, _pdChatWebviews, _pdBrowserWebviews,
// _pdQueueTimers,
// _pdCompletionsTimers, _pdServerLogTimers, _chatSubTabs, _browserSubTabs,
// _cliSessionTabs, fbOpenViewers, closePdCliTerminal, clearPdQueueTimer,
// clearPdCompletionsTimer, safeFetch, saveLayout,
// esc, renderTabContent, renderTaskbar, postRenderWindows, renderSidebar)
// live in dashboard.html and are resolved at call time.
//
// Constraints preserved:
// - #829 Ctrl+A scoping remains owned by dashboard.html (separate handler).
// - Focus containment handler remains in dashboard.html.
// - z-index clamp (9610–9649 window band) remains enforced here, along with the
//   last-clicked-wins shift that drops the rendered band to 9550–9589 while a sidebar
//   surface holds the top layer.

// ─────────────────────────────────────────────────────────────
// Free-Floating Window System (Prompt #68)
// ─────────────────────────────────────────────────────────────

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2));
}

// ── Window helpers ──
let _isTabDragging = false;
let _renderAllWindowsPending = false;

function findWindow(winId) {
  return state.windows.find(w => w.id === winId);
}

function getActiveWindow() {
  return state.windows.find(w => w.id === state.activeWindowId) || state.windows[0] || null;
}

function getActiveTab() {
  const win = getActiveWindow();
  if (!win || !win.tabs.length) return null;
  return win.tabs[win.activeTab] || win.tabs[0];
}

const PROJECT_WINDOW_SETTINGS_KEY = 'orbit-project-window-settings';
function _workspaceWindowStorageKey(base) {
  const selected = window.OrbitSelectedWorkspace?.snapshot?.();
  return selected?.nodeId && !selected.isLocal ? `${base}:${selected.nodeId}` : base;
}
const PROJECT_WINDOW_MIN_WIDTH = 560;
const PROJECT_WINDOW_MIN_HEIGHT = 360;
const PROJECT_WINDOW_DEFAULT_MAX_WIDTH = 900;
const PROJECT_WINDOW_DEFAULT_MAX_HEIGHT = 680;
const PROJECT_WINDOW_EDGE_PADDING = 24;
const TAB_TEAROFF_THRESHOLD = 40;

// A CSS-pixel integer does not necessarily land on a physical-pixel boundary
// when the page is zoomed. Keep dimensions as fractional CSS pixels when
// needed so their product with the live DPR is an integer physical pixel.
function _getDevicePixelRatio() {
  const dpr = Number(window.devicePixelRatio);
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function _snapDimensionToDevicePixel(value, min = -Infinity, max = Infinity) {
  const dpr = _getDevicePixelRatio();
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return NaN;
  const minPhysical = Number.isFinite(min) ? Math.ceil(min * dpr) : -Infinity;
  const maxPhysical = Number.isFinite(max) ? Math.floor(max * dpr) : Infinity;
  const physical = Math.min(maxPhysical, Math.max(minPhysical, Math.round(numericValue * dpr)));
  return physical / dpr;
}

function _formatDeviceAlignedCssPx(value) {
  const aligned = _snapDimensionToDevicePixel(value);
  // Preserve enough fractional CSS-pixel precision for the browser to keep
  // the dimension on its intended physical-pixel boundary at fractional DPRs.
  return Number.isFinite(aligned) ? aligned.toFixed(8) : String(aligned);
}

function _readProjectWindowSettings() {
  try {
    const raw = localStorage.getItem(_workspaceWindowStorageKey(PROJECT_WINDOW_SETTINGS_KEY));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    try { localStorage.removeItem(_workspaceWindowStorageKey(PROJECT_WINDOW_SETTINGS_KEY)); } catch {}
    return {};
  }
}

function _writeProjectWindowSettings(settings) {
  try {
    if (!settings || typeof settings !== 'object' || !Object.keys(settings).length) {
      localStorage.removeItem(_workspaceWindowStorageKey(PROJECT_WINDOW_SETTINGS_KEY));
      return;
    }
    localStorage.setItem(_workspaceWindowStorageKey(PROJECT_WINDOW_SETTINGS_KEY), JSON.stringify(settings));
  } catch {}
}

function _getProjectWindowViewport() {
  const ws = getWorkspaceViewportOffset();
  return {
    width: Math.max(1, Math.floor(Math.min(ws.width || window.innerWidth, window.innerWidth - (ws.x || 0)))),
    height: Math.max(1, Math.floor(Math.min(ws.height || window.innerHeight, window.innerHeight - (ws.y || 0)))),
  };
}

function _getDefaultProjectWindowGeometry() {
  const viewport = _getProjectWindowViewport();
  const maxWidth = Math.max(1, viewport.width - PROJECT_WINDOW_EDGE_PADDING);
  const maxHeight = Math.max(1, viewport.height - PROJECT_WINDOW_EDGE_PADDING);
  const width = _snapDimensionToDevicePixel(Math.min(PROJECT_WINDOW_DEFAULT_MAX_WIDTH, Math.round(viewport.width * 0.7)), PROJECT_WINDOW_MIN_WIDTH, maxWidth);
  const height = _snapDimensionToDevicePixel(Math.min(PROJECT_WINDOW_DEFAULT_MAX_HEIGHT, Math.round(viewport.height * 0.8)), PROJECT_WINDOW_MIN_HEIGHT, maxHeight);
  return {
    x: Math.max(0, Math.round((viewport.width - width) / 2)),
    y: Math.max(0, Math.round((viewport.height - height) / 2)),
    width,
    height,
  };
}

function _normalizeProjectWindowGeometry(geom) {
  if (!geom || typeof geom !== 'object') return null;
  const viewport = _getProjectWindowViewport();
  const maxWidth = Math.max(1, viewport.width - PROJECT_WINDOW_EDGE_PADDING);
  const maxHeight = Math.max(1, viewport.height - PROJECT_WINDOW_EDGE_PADDING);
  const x = Math.round(Number(geom.x));
  const y = Math.round(Number(geom.y));
  const rawWidth = Number(geom.width);
  const rawHeight = Number(geom.height);
  const width = _snapDimensionToDevicePixel(rawWidth, PROJECT_WINDOW_MIN_WIDTH, maxWidth);
  const height = _snapDimensionToDevicePixel(rawHeight, PROJECT_WINDOW_MIN_HEIGHT, maxHeight);
  if (![x, y, rawWidth, rawHeight, width, height].every(Number.isFinite)) return null;
  if (rawWidth < PROJECT_WINDOW_MIN_WIDTH || rawHeight < PROJECT_WINDOW_MIN_HEIGHT) return null;
  if (rawWidth > maxWidth || rawHeight > maxHeight) return null;
  if (x < 0 || y < 0) return null;
  if (x + width > viewport.width || y + height > viewport.height) return null;
  return { x, y, width, height };
}

function _getProjectWindowGeometry(slug) {
  const settings = _readProjectWindowSettings();
  const saved = _normalizeProjectWindowGeometry(settings[slug]);
  if (saved) return saved;
  if (settings[slug]) {
    delete settings[slug];
    _writeProjectWindowSettings(settings);
  }
  return _getDefaultProjectWindowGeometry();
}

function _saveProjectWindowGeometry(slug, win) {
  if (!slug || !win) return;
  const geometry = _normalizeProjectWindowGeometry(win);
  if (!geometry) return;
  const settings = _readProjectWindowSettings();
  settings[slug] = geometry;
  _writeProjectWindowSettings(settings);
}

function _resetProjectWindowGeometry(slug) {
  if (!slug) return;
  const settings = _readProjectWindowSettings();
  if (!settings[slug]) return;
  delete settings[slug];
  _writeProjectWindowSettings(settings);
}

// Cache the workspace rect during a drag/resize so we don't call getBoundingClientRect
// per pointermove — that forced a synchronous layout twice per move event, which on a
// 4K-node tree was the dominant cost during window drag.
let _wsOffsetCache = null;
// Last known valid workspace rect — persists across canvas visibility toggles so that
// transforms are never corrupted while canvas.style.display = 'none' (coordinator/atlas/
// benchmark/memtrace modes all hide the canvas-zone). getBoundingClientRect() returns
// all-zeros for hidden elements; using those zeros shifts every window left by ~sidebar-width.
let _wsOffsetLastKnownValid = null;
function getWorkspaceViewportOffset() {
  if (_wsOffsetCache) return _wsOffsetCache;
  const ws = document.getElementById('workspace');
  if (!ws) return _wsOffsetLastKnownValid || { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const rect = ws.getBoundingClientRect();
  // Hidden element (e.g. canvas-zone display:none) returns all-zeros. Return last
  // known valid offset so window transforms are not corrupted during mode transitions.
  if (rect.width === 0 && rect.height === 0) {
    return _wsOffsetLastKnownValid || { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  }
  const offset = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  _wsOffsetLastKnownValid = offset;
  return offset;
}

function _snapCssPixel(value) {
  return Math.round(Number(value) || 0);
}

function _formatCssPx(value) {
  return String(Number(_snapCssPixel(value).toFixed(4)));
}

function _formatTranslate(x, y) {
  return `translate(${_formatCssPx(x)}px, ${_formatCssPx(y)}px)`;
}

function _getWindowViewportPosition(win) {
  const ws = getWorkspaceViewportOffset();
  return {
    x: _formatCssPx((Number(win.x) || 0) + ws.x),
    y: _formatCssPx(Math.max(0, Number(win.y) || 0) + ws.y),
  };
}

function buildWindowTransform(win, extraTransform) {
  const { x, y } = _getWindowViewportPosition(win);
  return `${_formatTranslate(x, y)}${extraTransform ? ' ' + extraTransform : ''}`;
}

function applyWindowPosition(el, win) {
  if (!el) return;
  const { x, y } = _getWindowViewportPosition(win);
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  el.style.transform = 'none';
}

function applyWindowTransform(el, win, extraTransform) {
  if (!el) return;
  // Transforms are temporary: drag/resize and the window lifecycle animations
  // use them for compositing, then commit the same viewport coordinate to
  // left/top through applyWindowPosition when movement settles.
  el.style.left = '0px';
  el.style.top = '0px';
  el.style.transform = buildWindowTransform(win, extraTransform);
}

// Refit visible windows when the viewport or workspace changes.
function nudgeWindowsFromSidebar() {
  if (window._isDragging || window._isResizing) return;
  const ws = document.getElementById('workspace');
  if (!ws?.clientWidth || !ws.clientHeight) return;
  _wsOffsetCache = null;
  for (const win of state.windows || []) {
    if (win.minimized || win.maximized) continue;
    const el = document.getElementById('win-' + win.id);
    if (!el) continue;
    _clampProjectWindowGeometryToViewport(win, win);
    el.style.width = _formatDeviceAlignedCssPx(win.width) + 'px';
    el.style.height = _formatDeviceAlignedCssPx(win.height) + 'px';
    applyWindowPosition(el, win);
  }
}

// Zoom changes alter the DPR without recreating these fixed-size elements.
// Update every open project window synchronously in the resolution-change
// callback so the browser does not animate or flash through an unsnapped size.
function _resnapOpenProjectWindowDimensions() {
  if (window._isDragging || window._isResizing || typeof state === 'undefined') return;
  for (const win of state.windows || []) {
    const projectTab = getActiveProjectDetailTab(win);
    if (!projectTab?.project || win.maximized) continue;
    const geometry = _clampProjectWindowGeometryToViewport(win, win);
    const el = document.getElementById('win-' + win.id);
    if (el) {
      el.style.width = _formatDeviceAlignedCssPx(geometry.width) + 'px';
      el.style.height = _formatDeviceAlignedCssPx(geometry.height) + 'px';
      applyWindowPosition(el, win);
    }
    _saveProjectWindowGeometry(projectTab.project, geometry);
  }
  if (typeof saveLayoutDebounced === 'function') saveLayoutDebounced();
}

function _watchProjectWindowDevicePixelRatio() {
  const workspace = document.getElementById('workspace');
  if (workspace && typeof ResizeObserver === 'function') {
    new ResizeObserver(nudgeWindowsFromSidebar).observe(workspace);
  }
  window.addEventListener?.('resize', nudgeWindowsFromSidebar);
  if (typeof window.matchMedia !== 'function') return;
  function arm() {
    let mediaQuery;
    try { mediaQuery = window.matchMedia(`(resolution: ${_getDevicePixelRatio()}dppx)`); } catch { return; }
    const onChange = () => {
      _resnapOpenProjectWindowDimensions();
      arm();
    };
    if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onChange, { once: true });
    else if (mediaQuery.addListener) mediaQuery.addListener(onChange);
  }
  arm();
}

_watchProjectWindowDevicePixelRatio();

function getActiveProjectDetailTab(win) {
  if (!win?.tabs?.length) return null;
  return win.tabs.find(t => t?.type === 'project-detail' && t.project) || null;
}

function isProjectRegistered(slug) {
  if (!slug || !Array.isArray(state.statuses) || !state.statuses.length) return false;
  return state.statuses.some(s => s?.slug === slug);
}

function hasLoadedProjectStatuses() {
  return Array.isArray(state.statuses) && state.statuses.length > 0;
}

function removeWindowFromState(winId) {
  state.windows = state.windows.filter(w => w.id !== winId);
  const el = document.getElementById('win-' + winId);
  if (el) el.remove();
  if (state.activeWindowId === winId) state.activeWindowId = state.windows[0]?.id || null;
}

function reconcilePendingProjectValidationWindows() {
  // Statuses must be loaded before any drop decision can be made. While
  // statuses are empty/unloaded a missing slug is indistinguishable from a
  // not-yet-fetched one, so we never drop here \u2014 that was the data-loss path.
  if (!hasLoadedProjectStatuses()) return;
  let changed = false;
  state.windows = state.windows.filter(win => {
    if (!win.pendingProjectValidation) return true;
    const tab = getActiveProjectDetailTab(win);
    if (!tab?.project) {
      delete win.pendingProjectValidation;
      changed = true;
      return true;
    }
    if (isProjectRegistered(tab.project)) {
      delete win.pendingProjectValidation;
      changed = true;
      return true;
    }
    // Statuses are loaded AND the slug is confirmed absent \u2014 only now is it
    // safe to drop. No attempt-count threshold: the hasLoadedProjectStatuses
    // gate above is the sole correctness guarantee.
    console.warn(`[layout] dropping pending project-detail window ${win.id} \u2014 project '${tab.project}' confirmed not registered`);
    changed = true;
    return false;
  });
  if (changed) {
    if (state.activeWindowId && !state.windows.some(w => w.id === state.activeWindowId)) {
      state.activeWindowId = state.windows[0]?.id || null;
    }
    renderTaskbar();
    renderAllWindows();
    saveLayoutDebounced();
  }
}

async function refreshProjectStatusesForRestore(slug) {
  if (typeof fetchAll !== 'function') return;
  console.warn(`[restoreWindow] project '${slug}' not in state.statuses \u2014 running fetchAll() to refresh`);
  let timer = null;
  try {
    await Promise.race([
      fetchAll(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('fetchAll timed out after 3000ms')), 3000);
      }),
    ]);
  } catch (err) {
    console.warn(`[restoreWindow] fetchAll retry failed for project '${slug}': ${err?.message || err}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Layout persistence ──
let _saveLayoutTimer = null;
let _layoutSaveTail = Promise.resolve();
// True if any call within the current debounce window passed allowEmpty.
// allowEmpty only ever *relaxes* the empty-layout guard and only matters when
// the window list is empty, so OR-ing across coalesced calls is safe.
let _saveLayoutAllowEmpty = false;
function saveLayoutDebounced(opts) {
  if (opts && opts.allowEmpty) _saveLayoutAllowEmpty = true;
  clearTimeout(_saveLayoutTimer);
  _saveLayoutTimer = setTimeout(() => {
    const allowEmpty = _saveLayoutAllowEmpty;
    _saveLayoutAllowEmpty = false;
    saveLayout({ allowEmpty });
  }, 500);
}

// A renderer reload can interrupt a debounced close write. Start the close
// write immediately and omit the closing window from its snapshot while its
// exit animation is still visible. Saves are serialized so an older in-flight
// snapshot cannot arrive after this one and resurrect the closed window.
function flushLayoutSave(opts) {
  clearTimeout(_saveLayoutTimer);
  _saveLayoutTimer = null;
  _saveLayoutAllowEmpty = false;
  return saveLayout(opts);
}

async function saveLayout(opts) {
  const workspaceBinding = window.OrbitSelectedWorkspace?.capture?.();
  const allowEmpty = !!(opts && opts.allowEmpty);
  // Empty startup/reload state is not a layout mutation. Returning before the
  // serialized save chain prevents every render debounce from emitting the
  // same skipped-save warning forever.
  if (state.windows.length === 0 && !allowEmpty) return _layoutSaveTail;
  const excludedWindowIds = opts?.excludedWindowIds || new Set();
  const payload = {
    windows: state.windows
      .filter(w => !excludedWindowIds.has(w.id))
      .map(w => ({
        id: w.id, x: w.x, y: w.y, width: w.width, height: w.height,
        zIndex: w.zIndex, minimized: w.minimized, maximized: w.maximized,
        activeTab: w.activeTab, tabs: w.tabs,
        prevX: w.prevX, prevY: w.prevY, prevWidth: w.prevWidth, prevHeight: w.prevHeight,
        title: w.title || '', color: w.color || '',
      })),
    nextZIndex: state.nextZIndex,
    activeWindowId: excludedWindowIds.has(state.activeWindowId) ? null : state.activeWindowId,
  };
  // #5058 — persist the windowSessions[] schema alongside the legacy
  // windowLayout (additive; audit §9). Built from the same live state so the two
  // never diverge. Written only when there is at least one project tab so a
  // transient empty startup can never clobber a good session record.
  let windowSessions;
  if (typeof OrbitProjectTabs !== 'undefined') {
    try {
      const sessions = OrbitProjectTabs.buildWindowSessions();
      if (Array.isArray(sessions) && sessions.length) windowSessions = sessions;
    } catch (e) { /* additive best-effort */ }
  }
  _layoutSaveTail = _layoutSaveTail.catch(() => {}).then(async () => {
    try {
      // Persistence safety guard (audit: window-restore-system). Never persist
      // an empty window list unless the caller explicitly authorized it — the
      // only legitimate empty write is the user closing every window, which
      // routes through _doCloseWindow with allowEmpty:true. The server enforces
      // the same guard; this is defense-in-depth so the destructive write is
      // never even sent.
      if (payload.windows.length === 0 && !allowEmpty) {
        console.warn('[layout] saveLayout skipped — refusing to persist empty window list without allowEmpty');
        return;
      }
      if (workspaceBinding && !window.OrbitSelectedWorkspace?.isCurrent(workspaceBinding)) return;
      if (workspaceBinding && !workspaceBinding.isLocal) {
        localStorage.setItem(_workspaceWindowStorageKey('orbit-remote-window-layout-v1'), JSON.stringify({ windowLayout: payload, windowSessions }));
      } else {
        await fetch('/config/layout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ windowLayout: payload, windowSessions, allowEmpty }),
        });
      }
    } catch (e) {
      console.warn('Failed to save layout:', e);
    }
  });
  return _layoutSaveTail;
}

const _explicitlyClosedWindowIds = new Set();
const _explicitlyClosedWindowsStorageKey = _workspaceWindowStorageKey('orbit-explicitly-closed-window-ids');
const _explicitlyClosedProjectSlugs = new Set();
const _explicitlyClosedProjectSlugsStorageKey = _workspaceWindowStorageKey('orbit-explicitly-closed-project-slugs');

function _normalizeExplicitlyClosedProjectSlug(slug) {
  return typeof slug === 'string' ? slug.trim().toLowerCase() : '';
}

try {
  for (const id of JSON.parse(sessionStorage.getItem(_explicitlyClosedWindowsStorageKey) || '[]')) {
    if (typeof id === 'string') _explicitlyClosedWindowIds.add(id);
  }
  for (const slug of JSON.parse(sessionStorage.getItem(_explicitlyClosedProjectSlugsStorageKey) || '[]')) {
    const normalizedSlug = _normalizeExplicitlyClosedProjectSlug(slug);
    if (normalizedSlug) _explicitlyClosedProjectSlugs.add(normalizedSlug);
  }
} catch { /* session storage is optional */ }

function rememberExplicitlyClosedWindow(winId) {
  _explicitlyClosedWindowIds.add(winId);
  try {
    sessionStorage.setItem(_explicitlyClosedWindowsStorageKey, JSON.stringify([..._explicitlyClosedWindowIds]));
  } catch { /* session storage is optional */ }
}

function rememberExplicitlyClosedProject(slug) {
  const normalizedSlug = _normalizeExplicitlyClosedProjectSlug(slug);
  if (!normalizedSlug) return;
  _explicitlyClosedProjectSlugs.add(normalizedSlug);
  try {
    sessionStorage.setItem(_explicitlyClosedProjectSlugsStorageKey, JSON.stringify([..._explicitlyClosedProjectSlugs]));
  } catch { /* session storage is optional */ }
}

function forgetExplicitlyClosedProject(slug) {
  const normalizedSlug = _normalizeExplicitlyClosedProjectSlug(slug);
  if (!normalizedSlug || !_explicitlyClosedProjectSlugs.delete(normalizedSlug)) return;
  try {
    sessionStorage.setItem(_explicitlyClosedProjectSlugsStorageKey, JSON.stringify([..._explicitlyClosedProjectSlugs]));
  } catch { /* session storage is optional */ }
}

function isProjectExplicitlyClosed(slug) {
  const normalizedSlug = _normalizeExplicitlyClosedProjectSlug(slug);
  return !!normalizedSlug && _explicitlyClosedProjectSlugs.has(normalizedSlug);
}

// Whichever surface the user touched LAST is the one on top. #5923 raised the window
// band above the sidebar and made windows win permanently, which left the sidebar and
// the right-hand panels unreachable behind a maximized project window. Neither fixed
// order is correct, so the band moves instead:
//
//   windows mode (a floating window was touched last) → rendered at 9610–9649, above
//                 the sidebar panel (9605) and drawers (9600), below menus (9650).
//   sidebar mode (a sidebar surface was touched last) → rendered at 9550–9589, below
//                 the click-outside backdrops (9590) and drawers.
//
// win.zIndex — the value that is persisted and compacted — always stays in the
// canonical 9610–9649 band. Only the inline style shifts, and every window shifts by
// the same amount, so relative stacking order between windows is never disturbed.
const WINDOW_Z_MIN = 9610;
const WINDOW_Z_BASE = 9610;
const WINDOW_Z_MAX = 9649;
const LEGACY_WINDOW_Z_MIN = 9550;
const LEGACY_WINDOW_Z_MAX = 9589;
const SIDEBAR_WINS_Z_OFFSET = WINDOW_Z_MIN - LEGACY_WINDOW_Z_MIN; // 60

// Sidebar surfaces that take the top layer when clicked. The left sidebar panel, the
// icon strips that open drawers, the drawers themselves, and the right-hand panel
// overlay that hosts the pipeline/CLI/chat panels.
const SIDEBAR_SURFACE_SELECTOR = [
  '#left-sidebar-panel',
  '#right-panel-overlay',
  '#all-projects-drawer',
  '.sidebar-drawer',
  '.shell-icon-strip',
].join(', ');

let _windowStackMode = 'windows';

function getWindowStackMode() {
  return _windowStackMode;
}

// Translate a logical (persisted) z-index into the value actually written to the DOM.
function windowRenderZIndex(zIndex) {
  const clamped = Math.min(WINDOW_Z_MAX, Math.max(WINDOW_Z_MIN, Number(zIndex) || WINDOW_Z_MIN));
  return _windowStackMode === 'sidebar' ? clamped - SIDEBAR_WINS_Z_OFFSET : clamped;
}

function setWindowStackMode(mode) {
  const next = mode === 'sidebar' ? 'sidebar' : 'windows';
  if (next === _windowStackMode) return;
  _windowStackMode = next;
  // Re-stamp every live window. State is untouched; this is a pure repaint.
  for (const w of (state?.windows || [])) {
    const el = document.getElementById('win-' + w.id);
    if (el) el.style.zIndex = String(windowRenderZIndex(w.zIndex));
  }
}

// A window's own pointerdown already routes through focusWindow, which claims the top
// layer. Anything landing on a sidebar surface hands the top layer back.
function _noteSurfaceInteraction(event) {
  const target = event?.target;
  if (!target || typeof target.closest !== 'function') return;
  if (target.closest('.orbit-window')) return;
  if (target.closest(SIDEBAR_SURFACE_SELECTOR)) setWindowStackMode('sidebar');
}

if (typeof document !== 'undefined') {
  // Capture phase so a handler that stops propagation cannot strand the stack mode.
  document.addEventListener('pointerdown', _noteSurfaceInteraction, true);
  // Covers drawers opened by keyboard shortcut, which never emit a pointerdown.
  document.addEventListener('focusin', _noteSurfaceInteraction, true);
}

async function loadLayout() {
  try {
    const workspaceBinding = window.OrbitSelectedWorkspace?.capture?.();
    const data = workspaceBinding && !workspaceBinding.isLocal
      ? JSON.parse(localStorage.getItem(_workspaceWindowStorageKey('orbit-remote-window-layout-v1')) || '{}')
      : await safeFetch('/config/layout');
    if (workspaceBinding && !window.OrbitSelectedWorkspace?.isCurrent(workspaceBinding)) return;
    if (data?.windowLayout?.windows?.length) {
      // Dedup: keep only the first window per project-detail slug
      const seenSlugs = new Set();
      let droppedWindow = false;
      let correctedGeometry = false;
      state.windows = data.windowLayout.windows.filter(w => {
        if (_explicitlyClosedWindowIds.has(w.id)) {
          droppedWindow = true;
          return false;
        }
        // #5307: Image Studio is a top-level mode now. Remove any persisted
        // legacy tabs so an old layout cannot resurrect a second host surface.
        const previousTabs = Array.isArray(w.tabs) ? w.tabs : [];
        const activeTab = previousTabs[w.activeTab];
        w.tabs = previousTabs.filter(tab => tab?.type !== 'image-studio');
        if (w.tabs.length !== previousTabs.length) {
          droppedWindow = true;
          if (!w.tabs.length) return false;
          const preservedActiveIndex = activeTab ? w.tabs.indexOf(activeTab) : -1;
          w.activeTab = preservedActiveIndex >= 0 ? preservedActiveIndex : 0;
        }
        const pdTab = getActiveProjectDetailTab(w);
        if (!pdTab) return true;
        if (isProjectExplicitlyClosed(pdTab.project)) {
          droppedWindow = true;
          return false;
        }
        if (hasLoadedProjectStatuses() && !isProjectRegistered(pdTab.project)) {
          console.warn(`[layout] dropping persisted window ${w.id} \u2014 project '${pdTab.project}' no longer registered`);
          droppedWindow = true;
          return false;
        }
        if (!hasLoadedProjectStatuses()) {
          w.pendingProjectValidation = true;
        }
        if (seenSlugs.has(pdTab.project)) {
          droppedWindow = true;
          return false;
        }
        seenSlugs.add(pdTab.project);
        const geometry = _normalizeProjectWindowGeometry(w);
        if (!geometry) {
          const fallback = _getDefaultProjectWindowGeometry();
          w.x = fallback.x;
          w.y = fallback.y;
          w.width = fallback.width;
          w.height = fallback.height;
          if (w.maximized) {
            w.maximized = false;
            delete w.prevX;
            delete w.prevY;
            delete w.prevWidth;
            delete w.prevHeight;
          }
          correctedGeometry = true;
        }
        return true;
      });
      const loadedZ = Number(data.windowLayout.nextZIndex) || WINDOW_Z_MIN;
      const hasLegacyWindowZIndex = state.windows.some(w => {
        const zIndex = Number(w.zIndex);
        return Number.isFinite(zIndex) && zIndex >= LEGACY_WINDOW_Z_MIN && zIndex <= LEGACY_WINDOW_Z_MAX;
      });
      const needsZIndexMigration = hasLegacyWindowZIndex || state.windows.some(w => {
        const zIndex = Number(w.zIndex);
        return !Number.isFinite(zIndex) || zIndex < WINDOW_Z_MIN || zIndex > WINDOW_Z_MAX;
      }) || loadedZ < WINDOW_Z_MIN || loadedZ > WINDOW_Z_MAX;
      state.nextZIndex = needsZIndexMigration ? WINDOW_Z_MIN : loadedZ;
      state.activeWindowId = state.windows.some(w => w.id === data.windowLayout.activeWindowId)
        ? data.windowLayout.activeWindowId
        : state.windows[0]?.id || null;
      if (needsZIndexMigration) {
        // Preserve persisted relative order while moving legacy layouts above the sidebar.
        compactWindowZStack(state.activeWindowId);
        correctedGeometry = true;
      }
      if (state.windows.length && state.windows.every(w => w.minimized)) {
        const restoreTarget = state.windows.find(w => w.id === state.activeWindowId) || state.windows[0];
        if (restoreTarget) {
          restoreTarget.minimized = false;
          state.activeWindowId = restoreTarget.id;
          correctedGeometry = true;
        }
      }
      if (droppedWindow || correctedGeometry) saveLayoutDebounced();
      // #5058 — seed the per-window project-tab registry from the restored
      // windows and, if the server has no stored windowSessions yet, synthesize
      // them from the legacy windowLayout so each existing single-project window
      // record becomes exactly one restored tab (audit §9.3 migration).
      if (typeof OrbitProjectTabs !== 'undefined') {
        try {
          OrbitProjectTabs.syncRegistryFromState();
          OrbitProjectTabs.hydrateFromLayout({
            windowLayout: data.windowLayout,
            windowSessions: data.windowSessions,
            pdTabConfigs: state.pdTabConfigs,
          });
        } catch (e) { /* migration is best-effort, never blocks restore */ }
      }
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

function createDefaultLayout() {
  // Start with empty canvas — sidebar is the primary navigation now
  state.windows = [];
  state.activeWindowId = null;
}

// ── Focus (bring to front) ──
function compactWindowZStack(frontWinId) {
  const ordered = [...state.windows]
    .sort((a, b) => (Number(a.zIndex) || WINDOW_Z_MIN) - (Number(b.zIndex) || WINDOW_Z_MIN));
  if (frontWinId) {
    const frontIdx = ordered.findIndex(w => w.id === frontWinId);
    if (frontIdx >= 0) ordered.push(...ordered.splice(frontIdx, 1));
  }
  const start = Math.max(WINDOW_Z_MIN, Math.min(WINDOW_Z_BASE, WINDOW_Z_MAX - ordered.length - 1));
  ordered.forEach((w, idx) => {
    w.zIndex = start + idx;
    const el = document.getElementById('win-' + w.id);
    if (el) el.style.zIndex = String(windowRenderZIndex(w.zIndex));
  });
  state.nextZIndex = Math.min(WINDOW_Z_MAX, start + ordered.length);
}

function allocateWindowZIndex(frontWinId) {
  if (state.nextZIndex < WINDOW_Z_MIN) state.nextZIndex = WINDOW_Z_MIN;
  const maxWindowZ = state.windows.reduce((max, w) => Math.max(max, Number(w.zIndex) || WINDOW_Z_MIN), WINDOW_Z_MIN);
  if (state.nextZIndex >= WINDOW_Z_MAX || maxWindowZ >= WINDOW_Z_MAX) {
    compactWindowZStack(frontWinId);
  } else if (state.nextZIndex <= maxWindowZ) {
    state.nextZIndex = Math.min(maxWindowZ + 1, WINDOW_Z_MAX);
  }
  return Math.min(state.nextZIndex++, WINDOW_Z_MAX);
}

function focusWindow(winId) {
  const options = arguments[1] || {};
  const win = findWindow(winId);
  if (!win) return;
  if (getActiveProjectDetailTab(win)) _leaveFullPageModeForProject();
  const alreadyActive = state.activeWindowId === winId;
  // Every pointerdown inside a floating window reaches this function. Retake
  // the window layer when a sidebar was previously active, but do not replay
  // project-tab activation, chat state, or terminal ownership for the project
  // that is already active. Those reconciliations can include transcript and
  // xterm catch-up and were landing on the first click after app focus.
  setWindowStackMode('windows');
  if (alreadyActive && options.pointerDown === true) return;
  if (state.activeWindowId !== winId) {
  }
  // Touching a window makes it the last-clicked surface, so the window band retakes
  // the top layer from the sidebar. Order within the band is preserved as before.
  win.zIndex = allocateWindowZIndex(winId);
  const pdTab = getActiveProjectDetailTab(win);
  const isTabbedProject = !!pdTab && win.projectWindowMode !== 'separate';
  if (isTabbedProject && typeof OrbitProjectTabs !== 'undefined') {
    try {
      const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(winId) || OrbitProjectTabs.getWindowId();
      const previousId = OrbitProjectTabs.getActiveProjectTabId(panelGroupId);
      const registeredIds = OrbitProjectTabs.getOrderedProjectTabIds(panelGroupId);
      const previous = previousId && previousId !== winId && registeredIds.includes(previousId) ? findWindow(previousId) : null;
      if (previous) {
        // All project tabs in a strip share the visible host geometry. Keeping
        // geometry stable makes switching feel like a tab change, not a window
        // teleport, while every tab retains its mounted body state.
        win.x = previous.x; win.y = previous.y;
        win.width = previous.width; win.height = previous.height;
        win.maximized = previous.maximized;
        OrbitProjectTabs.deactivateProjectView(previousId, panelGroupId);
      }
      OrbitProjectTabs.mountProjectView(winId, pdTab.project, panelGroupId);
      OrbitProjectTabs.activateProjectView(winId, panelGroupId);
    } catch (e) { console.warn('[project-tabs] activation failed', e); }
  }
  state.activeWindowId = winId;
  // #5058 — mirror focus into the per-window project-tab registry so the
  // activeProjectTabId concept (not the lone state.activeWindowId global) is the
  // source of truth. In the single-OS-window world this is a mechanical sync.
  if (typeof OrbitProjectTabs !== 'undefined') {
    try {
      const panelGroupId = isTabbedProject
        ? (OrbitProjectTabs.panelGroupIdForTab(winId) || OrbitProjectTabs.getWindowId())
        : null;
      if (pdTab && isTabbedProject) OrbitProjectTabs.registerProjectTab(winId, pdTab.project, panelGroupId);
      if (isTabbedProject) OrbitProjectTabs.setActiveProjectTabId(panelGroupId, winId);
    } catch (e) { /* registry sync is best-effort */ }
  }
  const el = document.getElementById('win-' + winId);
  if (el) el.style.zIndex = String(windowRenderZIndex(win.zIndex));
  // Project-tab bodies remain mounted. Reconcile terminal transport ownership
  // after the active-project registry changes so the old tab cannot keep a
  // background PTY parser alive and the newly selected tab reconnects.
  if (typeof _pdCliSyncAllRenderVisibility === 'function') _pdCliSyncAllRenderVisibility();
  window.boardsPanel?.refreshScope();
  if (pdTab) window.reconcileLocksHostScope?.();
}

function bringWindowToFront(winId) {
  const win = findWindow(winId);
  if (!win) return;
  if (win.minimized) {
    win.minimized = false;
    const el = document.getElementById('win-' + winId);
    if (el) el.style.display = '';
  }
  focusWindow(winId);
}

// ── Window tab management ──
function setActiveWindowTab(winId, tabIndex) {
  const win = findWindow(winId);
  if (!win) return;

  // Pause/disconnect CLI stream of the old tab if it was a project-detail CLI tab
  const oldTab = win.tabs[win.activeTab];
  if (oldTab && oldTab.type === 'project-detail') {
    ensurePdTabs(oldTab);
    const activeInstId = oldTab.pdTab || 'completions_1';
    const prevInst = oldTab.pdTabs.find(t => t.instanceId === activeInstId);
    if (prevInst && prevInst.type === 'cli') {
      const prevKey = winId + '::' + activeInstId;
      if (typeof disconnectPdCliStream === 'function') {
        disconnectPdCliStream(prevKey);
      }
    }
  }

  win.activeTab = tabIndex;
  focusWindow(winId);
  saveLayoutDebounced();
  renderSingleWindow(winId);
}

function _cleanupTabResources(winId, tab) {
  const prefix = winId + '::';
  const maps = [_pdCliTerminals, _pdChatWebviews, _pdBrowserWebviews, _chatSubTabs, _browserSubTabs];
  if (tab.type === 'project-detail' && tab.pdTabs) {
    for (const inst of tab.pdTabs) {
      const key = prefix + inst.instanceId;
      if (inst.type === 'cli') {
        if (typeof closePdCliTerminal === 'function') closePdCliTerminal(key);
      } else if (inst.type === 'chat') {
        if (typeof _pdCleanupPdChatInstance === 'function') _pdCleanupPdChatInstance(winId, inst.instanceId);
      } else if (inst.type === 'browser') {
        const bst = _browserSubTabs.get(key);
        if (bst) {
          for (const bt of bst.tabs) {
            const wvKey = key + '::' + bt.id;
            const wvEntry = _pdBrowserWebviews.get(wvKey);
            if (wvEntry?.webview) try { wvEntry.webview.remove(); } catch {}
            _pdBrowserWebviews.delete(wvKey);
          }
        }
        _browserSubTabs.delete(key);
        _pdBrowserWebviews.delete(key);
      }
      // Clear all other timers
      if (typeof clearPdServerLogTimer === 'function') clearPdServerLogTimer(key);
      if (typeof clearPdQueueTimer === 'function') clearPdQueueTimer(key);
      if (typeof clearPdCompletionsTimer === 'function') clearPdCompletionsTimer(key);
      if (typeof clearPdPreviewTimer === 'function') clearPdPreviewTimer(key);
      if (typeof _mbCleanupBuildStream === 'function') _mbCleanupBuildStream(key);
    }
  }
  if (window.OrbitRendererLifecycleRegistry) {
    window.OrbitRendererLifecycleRegistry.dispose(`window:${winId}:tab:${tab.id}`);
  }
}

function closeWindowTab(winId, tabId) {
  const win = findWindow(winId);
  if (!win) return;
  const idx = win.tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return;
  const [tab] = win.tabs.splice(idx, 1);
  _cleanupTabResources(winId, tab);
  if (win.tabs.length === 0) {
    closeWindow(winId);
    return;
  }
  win.activeTab = Math.max(0, Math.min(win.activeTab, win.tabs.length - 1));
  if (idx <= win.activeTab && win.activeTab > 0) win.activeTab--;
  saveLayoutDebounced();
  renderSingleWindow(winId);
}

function _doCloseWindow(winId) {
  const closingWin = findWindow(winId);
  const closingProjectTab = getActiveProjectDetailTab(closingWin);
  if (closingProjectTab?.project) rememberExplicitlyClosedProject(closingProjectTab.project);
  const closingIsProjectTab = !!getActiveProjectDetailTab(closingWin) && closingWin?.projectWindowMode !== 'separate';
  let nextProjectTabId = null;
  if (closingIsProjectTab && typeof OrbitProjectTabs !== 'undefined') {
    const ordered = OrbitProjectTabs.getOrderedProjectTabIds(OrbitProjectTabs.getWindowId());
    const idx = ordered.indexOf(winId);
    nextProjectTabId = ordered[idx + 1] || ordered[idx - 1] || null;
  }
  // #5058 — Centralized per-tab teardown (audit §8 disposeProjectView contract).
  // This is the single source of truth for disposing a project view's terminals,
  // webviews, EventSources, timers and state-map rows. It also plugs the
  // _pdServerLogTimers leak the legacy inline teardown below missed, runs the
  // per-tab disposer registry, and clears the project-tab registry row. The
  // inline teardown that follows is now a redundant, idempotent safety net (all
  // its target maps are already emptied) kept only for the module-absent case.
  if (typeof OrbitProjectTabs !== 'undefined') {
    try { OrbitProjectTabs.disposeProjectView(winId); } catch (e) { console.warn('[project-tabs] disposeProjectView failed', e); }
  }
  // Clean up file viewer tracking
  for (const [path, wid] of fbOpenViewers) {
    if (wid === winId) { fbOpenViewers.delete(path); break; }
  }
  // Clean up all project-detail instance resources for this window
  const prefix = winId + '::';
  for (const key of [..._pdCliTerminals.keys()]) {
    if (key === winId || key.startsWith(prefix)) closePdCliTerminal(key);
  }
  for (const key of [..._pdQueueTimers.keys()]) {
    if (key === winId || key.startsWith(prefix)) clearPdQueueTimer(key);
  }
  for (const key of [..._pdCompletionsTimers.keys()]) {
    if (key === winId || key.startsWith(prefix)) clearPdCompletionsTimer(key);
  }
  if (typeof _mbCleanupWindowStreams === 'function') _mbCleanupWindowStreams(winId);
  for (const key of [..._pdChatWebviews.keys()]) {
    if (key === winId || key.startsWith(prefix)) {
      const entry = _pdChatWebviews.get(key);
      if (entry?.claude) try { entry.claude.remove(); } catch {}
      if (entry?.orbit && typeof entry.orbit !== 'string') try { entry.orbit.remove(); } catch {}
      _pdChatWebviews.delete(key);
    }
  }
  for (const key of [..._pdBrowserWebviews.keys()]) {
    if (key === winId || key.startsWith(prefix)) {
      const entry = _pdBrowserWebviews.get(key);
      if (entry?.webview) try { entry.webview.remove(); } catch {}
      _pdBrowserWebviews.delete(key);
    }
  }
  for (const key of [..._chatSubTabs.keys()]) {
    if (key === winId || key.startsWith(prefix)) _chatSubTabs.delete(key);
  }
  for (const key of [..._browserSubTabs.keys()]) {
    if (key === winId || key.startsWith(prefix)) _browserSubTabs.delete(key);
  }
  for (const key of [..._cliSessionTabs.keys()]) {
    if (key === winId || key.startsWith(prefix)) _cliSessionTabs.delete(key);
  }
  if (window.OrbitRendererLifecycleRegistry) {
    for (const tab of closingWin?.tabs || []) {
      window.OrbitRendererLifecycleRegistry.dispose(`window:${winId}:tab:${tab.id}`);
    }
  }
  state.windows = state.windows.filter(w => w.id !== winId);
  const el = document.getElementById('win-' + winId);
  if (el) el.remove();
  if (window.OrbitRendererLifecycleRegistry) {
    window.OrbitRendererLifecycleRegistry.dispose(`window:${winId}`);
  }
  if (state.activeWindowId === winId) {
    state.activeWindowId = state.windows[0]?.id || null;
  }
  // allowEmpty:true authorizes persisting an empty window list — this is the
  // one legitimate path (user closed every window). The empty-layout guard in
  // saveLayout()/POST /config/layout permits the write only with this flag.
  saveLayoutDebounced({ allowEmpty: true });
  renderTaskbar();
  if (nextProjectTabId && findWindow(nextProjectTabId)) {
    activateProjectTab(nextProjectTabId);
  }
}

function closeProjectTab(projectTabId) {
  const win = findWindow(projectTabId);
  if (!win) return;
  // _doCloseWindow is the existing window close path and delegates project
  // teardown to OrbitProjectTabs.disposeProjectView. There is no parallel
  // resource-disposal implementation here.
  _doCloseWindow(projectTabId);
}

function closeProjectSurface(projectTabId) {
  const win = findWindow(projectTabId);
  if (getActiveProjectDetailTab(win) && win?.projectWindowMode !== 'separate') closeProjectTab(projectTabId);
  else closeWindow(projectTabId);
}

// The visible project tab strip is backed by one floating-window record per
// project tab. The titlebar close control owns that entire strip, while each
// tab's own close affordance continues to call closeProjectTab above.
function closeProjectWindowGroup(winId) {
  const win = findWindow(winId);
  if (!win) return;
  if (win.projectWindowMode === 'separate' || !getActiveProjectDetailTab(win) || typeof OrbitProjectTabs === 'undefined') {
    closeWindow(winId);
    return;
  }
  const groupId = OrbitProjectTabs.panelGroupIdForTab(winId) || OrbitProjectTabs.getWindowId();
  const tabIds = OrbitProjectTabs.getOrderedProjectTabIds(groupId).filter(id => {
    const tabWin = findWindow(id);
    return !!tabWin && tabWin.projectWindowMode !== 'separate' && !!getActiveProjectDetailTab(tabWin);
  });
  if (tabIds.length <= 1) {
    closeWindow(winId);
    return;
  }
  // Close dormant siblings first. closeWindow routes each through
  // _doCloseWindow, which invokes disposeProjectView for every project tab and
  // retains the normal layout-save and explicitly-closed bookkeeping.
  for (const tabId of tabIds) {
    if (tabId !== winId) closeWindow(tabId);
  }
  closeWindow(winId);
}

function activateProjectTab(projectTabId) {
  const win = findWindow(projectTabId);
  if (!win || win.projectWindowMode === 'separate') return;
  win.minimized = false;
  focusWindow(projectTabId);
  renderAllWindows();
  saveLayoutDebounced();
  requestAnimationFrame(() => {
    const active = document.querySelector(`#win-${CSS.escape(projectTabId)} .project-tab[data-project-tab-id="${CSS.escape(projectTabId)}"]`);
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
}

function cycleProjectTab(direction) {
  if (typeof OrbitProjectTabs === 'undefined') return;
  const focusedId = state.activeWindowId;
  const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(focusedId) || OrbitProjectTabs.getWindowId();
  const ids = OrbitProjectTabs.getOrderedProjectTabIds(panelGroupId).filter(id => !!findWindow(id));
  if (ids.length < 2) return;
  const active = OrbitProjectTabs.getActiveProjectTabId(panelGroupId);
  const index = Math.max(0, ids.indexOf(active));
  activateProjectTab(ids[(index + direction + ids.length) % ids.length]);
}

function _projectDisplayForTab(win) {
  const tab = getActiveProjectDetailTab(win);
  const status = tab ? (state.statuses || []).find(s => s.slug === tab.project) : null;
  return {
    slug: tab?.project || '',
    name: status?.project || tab?.label || tab?.project || 'Project',
    color: status?.color || (globalThis.orbitThemeColor?.('--theme-longtail-dec382a342') ?? 'var(--theme-longtail-dec382a342)'),
  };
}

function _renderProjectTabStrip(hostWinId) {
  if (typeof OrbitProjectTabs === 'undefined') return '';
  const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(hostWinId) || OrbitProjectTabs.getWindowId();
  const activeId = OrbitProjectTabs.getActiveProjectTabId(panelGroupId) || hostWinId;
  const ids = OrbitProjectTabs.getOrderedProjectTabIds(panelGroupId).filter(id => {
    const w = findWindow(id);
    return !!w && w.projectWindowMode !== 'separate' && !!getActiveProjectDetailTab(w);
  });
  const tabs = ids.map(id => {
    const meta = _projectDisplayForTab(findWindow(id));
    const active = id === activeId;
    return `<button type="button" class="win-tab project-tab ${active ? 'active' : ''}"
      data-project-tab-id="${esc(id)}" role="tab" aria-selected="${active}" tabindex="${active ? '0' : '-1'}"
      title="${esc(meta.name)}" onpointerdown="_onProjectTabPointerDown(event,'${escJsAttr(id)}','${escJsAttr(hostWinId)}')" onclick="_onProjectTabClick(event,'${escJsAttr(id)}')">
      <span class="project-tab-dot" aria-hidden="true" style="--project-tab-color:${esc(meta.color)}"></span>
      <span class="project-tab-label">${esc(meta.name)}</span>
      <span class="project-tab-close" role="button" aria-label="Close ${esc(meta.name)}"
        onpointerdown="event.stopPropagation()" onclick="event.stopPropagation();closeProjectTab('${escJsAttr(id)}')">&times;</span>
    </button>`;
  }).join('');
  return tabs;
}

// ── Project tab pointer drag controller ──
const PROJECT_TAB_DRAG_THRESHOLD = 6;
let _projectTabDragState = null;
let _projectTabSuppressedClickId = null;

function _projectTabPointerDistance(stateForDrag, event) {
  return Math.hypot(event.clientX - stateForDrag.startX, event.clientY - stateForDrag.startY);
}

function _projectTabVerticalDistance(rect, clientY) {
  return Math.max(rect.top - clientY, clientY - rect.bottom, 0);
}

function _projectTabInsertionIndex(strip, clientX, projectTabId) {
  const tabs = Array.from(strip.querySelectorAll('.project-tab'))
    .filter(tab => tab.dataset.projectTabId !== projectTabId);
  for (let index = 0; index < tabs.length; index++) {
    const rect = tabs[index].getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) return index;
  }
  return tabs.length;
}

function _projectTabGroupIdForStrip(strip) {
  const hostWinId = strip?.closest?.('.orbit-window')?.dataset?.winId;
  if (!hostWinId || typeof OrbitProjectTabs === 'undefined') return null;
  return OrbitProjectTabs.panelGroupIdForTab(hostWinId) || null;
}

function _projectTabTopmostWindowAtPoint(clientX, clientY) {
  if (typeof document.elementsFromPoint === 'function') {
    for (const element of document.elementsFromPoint(clientX, clientY)) {
      const winElement = element.closest?.('.orbit-window');
      if (winElement && winElement.style?.display !== 'none') return winElement;
    }
    return null;
  }
  return Array.from(document.querySelectorAll('.orbit-window'))
    .filter(winElement => winElement.style?.display !== 'none')
    .sort((left, right) => Number(right.style?.zIndex || 0) - Number(left.style?.zIndex || 0))
    .find(winElement => {
      const rect = winElement.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right
        && clientY >= rect.top && clientY <= rect.bottom;
    }) || null;
}

function _projectTabStripAtPoint(clientX, clientY) {
  const topmostWindow = _projectTabTopmostWindowAtPoint(clientX, clientY);
  const strip = topmostWindow?.querySelector?.('.project-tab-strip');
  if (!strip) return null;
  const rect = strip.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0
    && clientX >= rect.left && clientX <= rect.right
    && clientY >= rect.top && clientY <= rect.bottom
    ? strip
    : null;
}

function _projectTabPointIsOpenWorkspace(clientX, clientY) {
  const workspace = document.getElementById('workspace');
  if (!workspace) return false;
  const rect = workspace.getBoundingClientRect();
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return false;
  const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(clientX, clientY) : null;
  if (hit) {
    if (hit.closest?.('.orbit-window')) return false;
    return hit === workspace || workspace.contains?.(hit);
  }
  return !Array.from(document.querySelectorAll('.orbit-window')).some(winEl => {
    if (winEl.style?.display === 'none') return false;
    const winRect = winEl.getBoundingClientRect();
    return clientX >= winRect.left && clientX <= winRect.right
      && clientY >= winRect.top && clientY <= winRect.bottom;
  });
}

function _resolveProjectTabDragDestination(stateForDrag, clientX, clientY) {
  const exactStrip = _projectTabStripAtPoint(clientX, clientY);
  if (exactStrip) {
    const panelGroupId = _projectTabGroupIdForStrip(exactStrip);
    if (panelGroupId) {
      return {
        kind: panelGroupId === stateForDrag.sourceGroupId ? 'reorder' : 'merge',
        strip: exactStrip,
        panelGroupId,
        toIndex: _projectTabInsertionIndex(exactStrip, clientX, stateForDrag.projectTabId),
      };
    }
  }
  if (_projectTabVerticalDistance(stateForDrag.sourceStripRect, clientY) < TAB_TEAROFF_THRESHOLD) {
    const topmostWindow = _projectTabTopmostWindowAtPoint(clientX, clientY);
    const sourceWindow = stateForDrag.sourceStrip.closest?.('.orbit-window');
    if (topmostWindow && topmostWindow !== sourceWindow) return { kind: 'cancel' };
    return {
      kind: 'reorder',
      strip: stateForDrag.sourceStrip,
      panelGroupId: stateForDrag.sourceGroupId,
      toIndex: _projectTabInsertionIndex(stateForDrag.sourceStrip, clientX, stateForDrag.projectTabId),
    };
  }
  return { kind: 'detach', openWorkspace: _projectTabPointIsOpenWorkspace(clientX, clientY) };
}

function _clearProjectTabDragFeedback() {
  document.querySelectorAll('.project-tab-drop-target').forEach(strip => strip.classList.remove('project-tab-drop-target'));
  document.querySelectorAll('.project-tab-drop-indicator, .project-tab-drag-ghost').forEach(el => el.remove());
}

function _positionProjectTabDragGhost(stateForDrag, clientX, clientY) {
  if (!stateForDrag.ghost) return;
  stateForDrag.ghost.style.left = `${Math.round(clientX + 12)}px`;
  stateForDrag.ghost.style.top = `${Math.round(clientY + 12)}px`;
}

function _showProjectTabDragFeedback(stateForDrag, destination, clientX, clientY) {
  document.querySelectorAll('.project-tab-drop-target').forEach(strip => strip.classList.remove('project-tab-drop-target'));
  document.querySelectorAll('.project-tab-drop-indicator').forEach(el => el.remove());
  stateForDrag.ghost?.classList.toggle('detach-armed', destination.kind === 'detach');
  _positionProjectTabDragGhost(stateForDrag, clientX, clientY);
  if (!destination.strip) return;
  destination.strip.classList.add('project-tab-drop-target');
  const tabs = Array.from(destination.strip.querySelectorAll('.project-tab'))
    .filter(tab => tab.dataset.projectTabId !== stateForDrag.projectTabId);
  const stripRect = destination.strip.getBoundingClientRect();
  const before = tabs[destination.toIndex];
  const last = tabs[tabs.length - 1];
  const left = before
    ? before.getBoundingClientRect().left
    : (last ? last.getBoundingClientRect().right : stripRect.left + 4);
  const indicator = document.createElement('div');
  indicator.className = 'project-tab-drop-indicator';
  indicator.style.left = `${Math.round(left - 1)}px`;
  indicator.style.top = `${Math.round(stripRect.top + 4)}px`;
  indicator.style.height = `${Math.max(8, Math.round(stripRect.height - 8))}px`;
  document.body.appendChild(indicator);
}

function _startProjectTabDrag(stateForDrag, event) {
  stateForDrag.dragging = true;
  _isTabDragging = true;
  try { stateForDrag.tabElement.setPointerCapture?.(stateForDrag.pointerId); } catch {}
  const meta = _projectDisplayForTab(findWindow(stateForDrag.projectTabId));
  const ghost = document.createElement('div');
  ghost.className = `project-tab-drag-ghost${stateForDrag.tabElement.classList.contains('active') ? ' active' : ''}`;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.innerHTML = `<span class="project-tab-dot" style="--project-tab-color:${esc(meta.color)}"></span><span class="project-tab-label">${esc(meta.name)}</span>`;
  document.body.appendChild(ghost);
  stateForDrag.ghost = ghost;
  _positionProjectTabDragGhost(stateForDrag, event.clientX, event.clientY);
}

function _projectTabDetachBounds(stateForDrag, clientX, clientY) {
  const sourceWin = findWindow(stateForDrag.hostWinId) || findWindow(stateForDrag.projectTabId);
  const workspace = getWorkspaceViewportOffset();
  const geometry = _clampProjectWindowGeometryToViewport(null, {
    x: clientX - workspace.x - (sourceWin?.width || PROJECT_WINDOW_DEFAULT_MAX_WIDTH) / 2,
    y: clientY - workspace.y - 24,
    width: sourceWin?.width || PROJECT_WINDOW_DEFAULT_MAX_WIDTH,
    height: sourceWin?.height || PROJECT_WINDOW_DEFAULT_MAX_HEIGHT,
  });
  return { ...geometry, zIndex: Number(sourceWin?.zIndex) || WINDOW_Z_MIN };
}

function _copyProjectWindowGeometry(fromWin, toWin) {
  if (!fromWin || !toWin) return;
  for (const key of ['x', 'y', 'width', 'height', 'maximized', 'prevX', 'prevY', 'prevWidth', 'prevHeight']) {
    if (fromWin[key] === undefined) delete toWin[key];
    else toWin[key] = fromWin[key];
  }
}

function _reconcileProjectTabMoveLifecycle(panelGroupIds) {
  const affected = new Set(panelGroupIds.filter(Boolean));
  for (const win of state.windows) {
    if (!getActiveProjectDetailTab(win) || win.projectWindowMode === 'separate') continue;
    const groupId = OrbitProjectTabs.panelGroupIdForTab(win.id);
    if (!affected.has(groupId)) continue;
    if (OrbitProjectTabs.getActiveProjectTabId(groupId) === win.id) {
      OrbitProjectTabs.activateProjectView(win.id, groupId);
    } else {
      OrbitProjectTabs.deactivateProjectView(win.id, groupId);
    }
  }
}

function _persistProjectTabMove() {
  if (typeof flushLayoutSave === 'function') void flushLayoutSave();
  else saveLayoutDebounced();
}

function _commitProjectTabDrag(stateForDrag, destination, clientX, clientY) {
  if (typeof OrbitProjectTabs === 'undefined') return;
  if (destination.kind === 'reorder') {
    const result = OrbitProjectTabs.moveProjectTabToGroup({
      projectTabId: stateForDrag.projectTabId,
      toPanelGroupId: stateForDrag.sourceGroupId,
      toIndex: destination.toIndex,
    });
    if (!result?.ok) console.warn('[project-tabs] reorder failed', result?.error || result);
    else if (result.changed) { renderAllWindows(); _persistProjectTabMove(); }
    return;
  }
  if (destination.kind === 'detach' && !destination.openWorkspace) return;
  if (destination.kind !== 'detach' && destination.kind !== 'merge') return;

  const movedWin = findWindow(stateForDrag.projectTabId);
  if (!movedWin) return;
  const targetHostId = destination.strip?.closest?.('.orbit-window')?.dataset?.winId;
  const targetHostWin = targetHostId ? findWindow(targetHostId) : null;
  const newWindowBounds = destination.kind === 'detach'
    ? _projectTabDetachBounds(stateForDrag, clientX, clientY)
    : undefined;
  const result = OrbitProjectTabs.moveProjectTabToGroup({
    projectTabId: stateForDrag.projectTabId,
    toPanelGroupId: destination.kind === 'detach' ? null : destination.panelGroupId,
    ...(destination.kind === 'merge' ? { toIndex: destination.toIndex } : {}),
    ...(newWindowBounds ? { newWindowBounds } : {}),
    activate: true,
  });
  if (!result?.ok) {
    console.warn(`[project-tabs] ${destination.kind} failed`, result?.error || result);
    return;
  }

  const targetGroupId = result.event?.toPanelGroupId || result.lifecycle?.toPanelGroupId;
  if (destination.kind === 'detach') {
    Object.assign(movedWin, newWindowBounds, { minimized: false, maximized: false });
    delete movedWin.prevX;
    delete movedWin.prevY;
    delete movedWin.prevWidth;
    delete movedWin.prevHeight;
  } else {
    _copyProjectWindowGeometry(targetHostWin, movedWin);
    movedWin.minimized = false;
  }
  const sourceActiveId = result.event?.sourceActiveProjectTabId;
  if (sourceActiveId && sourceActiveId !== movedWin.id) {
    _copyProjectWindowGeometry(stateForDrag.sourceGeometry, findWindow(sourceActiveId));
  }
  _reconcileProjectTabMoveLifecycle([stateForDrag.sourceGroupId, targetGroupId]);
  focusWindow(movedWin.id);
  renderAllWindows();
  renderSidebar();
  _persistProjectTabMove();
}

function _finishProjectTabPointerTracking(event, cancelled) {
  const stateForDrag = _projectTabDragState;
  if (!stateForDrag || (event?.pointerId != null && event.pointerId !== stateForDrag.pointerId)) return;
  document.removeEventListener('pointermove', _onProjectTabPointerMove);
  document.removeEventListener('pointerup', _onProjectTabPointerUp);
  document.removeEventListener('pointercancel', _onProjectTabPointerCancel);
  document.removeEventListener('keydown', _onProjectTabDragKeyDown, true);
  try { stateForDrag.tabElement.releasePointerCapture?.(stateForDrag.pointerId); } catch {}
  _projectTabDragState = null;
  _isTabDragging = false;
  _clearProjectTabDragFeedback();
  if (cancelled) {
    _projectTabSuppressedClickId = stateForDrag.projectTabId;
    setTimeout(() => { if (_projectTabSuppressedClickId === stateForDrag.projectTabId) _projectTabSuppressedClickId = null; }, 0);
    return;
  }
  if (!stateForDrag.dragging) {
    _projectTabSuppressedClickId = stateForDrag.projectTabId;
    setTimeout(() => { if (_projectTabSuppressedClickId === stateForDrag.projectTabId) _projectTabSuppressedClickId = null; }, 0);
    activateProjectTab(stateForDrag.projectTabId);
    return;
  }
  const destination = _resolveProjectTabDragDestination(stateForDrag, event.clientX, event.clientY);
  _commitProjectTabDrag(stateForDrag, destination, event.clientX, event.clientY);
}

function _onProjectTabPointerMove(event) {
  const stateForDrag = _projectTabDragState;
  if (!stateForDrag || event.pointerId !== stateForDrag.pointerId) return;
  if (!stateForDrag.dragging && _projectTabPointerDistance(stateForDrag, event) < PROJECT_TAB_DRAG_THRESHOLD) return;
  if (!stateForDrag.dragging) _startProjectTabDrag(stateForDrag, event);
  event.preventDefault();
  _showProjectTabDragFeedback(stateForDrag, _resolveProjectTabDragDestination(stateForDrag, event.clientX, event.clientY), event.clientX, event.clientY);
}

function _onProjectTabPointerUp(event) {
  _finishProjectTabPointerTracking(event, false);
}

function _onProjectTabPointerCancel(event) {
  _finishProjectTabPointerTracking(event, true);
}

function _onProjectTabDragKeyDown(event) {
  if (event.key !== 'Escape' || !_projectTabDragState) return;
  event.preventDefault();
  event.stopPropagation();
  _finishProjectTabPointerTracking(null, true);
}

function _onProjectTabPointerDown(event, projectTabId, hostWinId) {
  if (event.button !== 0 || event.isPrimary === false || event.target.closest?.('.project-tab-close')) return;
  event.preventDefault();
  event.stopPropagation();
  if (_projectTabDragState) _finishProjectTabPointerTracking(null, true);
  const tabElement = event.currentTarget;
  const sourceStrip = tabElement.closest('.project-tab-strip');
  const sourceGroupId = OrbitProjectTabs?.panelGroupIdForTab(projectTabId);
  if (!sourceStrip || !sourceGroupId) return;
  const sourceWin = findWindow(hostWinId) || findWindow(projectTabId);
  _projectTabDragState = {
    pointerId: event.pointerId,
    projectTabId,
    hostWinId,
    tabElement,
    sourceStrip,
    sourceStripRect: sourceStrip.getBoundingClientRect(),
    sourceGroupId,
    sourceGeometry: sourceWin ? {
      x: sourceWin.x, y: sourceWin.y, width: sourceWin.width, height: sourceWin.height, maximized: sourceWin.maximized,
      prevX: sourceWin.prevX, prevY: sourceWin.prevY, prevWidth: sourceWin.prevWidth, prevHeight: sourceWin.prevHeight,
    } : null,
    startX: event.clientX,
    startY: event.clientY,
    dragging: false,
    ghost: null,
  };
  document.addEventListener('pointermove', _onProjectTabPointerMove);
  document.addEventListener('pointerup', _onProjectTabPointerUp);
  document.addEventListener('pointercancel', _onProjectTabPointerCancel);
  document.addEventListener('keydown', _onProjectTabDragKeyDown, true);
}

function _projectTabAlreadyShowing(projectTabId) {
  const win = findWindow(projectTabId);
  if (!win || win.minimized) return false;
  if (typeof OrbitProjectTabs !== 'undefined') {
    const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(projectTabId) || OrbitProjectTabs.getWindowId();
    if (OrbitProjectTabs.getActiveProjectTabId(panelGroupId) === projectTabId) return true;
  }
  return state.activeWindowId === projectTabId;
}

function _sampleOpenProject(slug) {
  if (!slug) return;
  window.OrbitJourneyPerf?.begin('open_project', slug);
}

function _settleOpenProject(slug) {
  if (!slug) return;
  window.OrbitJourneyPerf?.finishOpenProject?.(slug);
}

function _onProjectTabClick(event, projectTabId) {
  event.stopPropagation();
  if (_projectTabSuppressedClickId === projectTabId) {
    event.preventDefault();
    return;
  }
  const win = findWindow(projectTabId);
  const slug = getActiveProjectDetailTab(win)?.project;
  const alreadyShowing = _projectTabAlreadyShowing(projectTabId);
  if (slug && !alreadyShowing) _sampleOpenProject(slug);
  activateProjectTab(projectTabId);
  if (slug && !alreadyShowing) _settleOpenProject(slug);
}
// ── End project tab pointer drag controller ──

function closeProjectTabPicker() {
  document.getElementById('project-tab-picker')?.remove();
}

function showProjectTabPicker(event, hostWinId) {
  closeProjectTabPicker();
  const menu = document.createElement('div');
  menu.id = 'project-tab-picker';
  menu.className = 'project-tab-picker-menu';
  menu.setAttribute('role', 'menu');
  const projects = _sortByProjectOrder((state.statuses || []).filter(s => (s.project_status || 'active') !== 'removed'));
  menu.innerHTML = `<div class="project-tab-picker-title">Add project</div>` + projects.map(project =>
    `<button type="button" role="menuitem" onclick="projectTabPickerSelect('${escJsAttr(project.slug)}','${escJsAttr(hostWinId)}')">
      <span class="project-tab-dot" style="--project-tab-color:${esc(project.color || 'var(--theme-longtail-dec382a342)')}"></span>
      <span>${esc(project.project || project.slug)}</span>
    </button>`
  ).join('');
  document.body.appendChild(menu);
  const rect = event.currentTarget.getBoundingClientRect();
  menu.style.left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 12) + 'px';
  menu.style.top = Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 12) + 'px';
  setTimeout(() => document.addEventListener('pointerdown', closeProjectTabPicker, { once: true }), 0);
}

function projectTabPickerSelect(slug, hostWinId) {
  closeProjectTabPicker();
  const matches = state.windows.filter(w => getActiveProjectDetailTab(w)?.project === slug);
  if (!matches.length) {
    const project = (state.statuses || []).find(s => s.slug === slug);
    openWindow('project-detail', { project: slug, label: project?.project || slug }, { projectWindowMode: 'tabbed', userInitiated: true });
    return;
  }
  const preferred = matches.find(w => w.projectWindowMode !== 'separate') || matches[0];
  showAlreadyOpenProjectChoice(slug, hostWinId, preferred.id);
}

function focusExistingProjectSurface(projectTabId) {
  const win = findWindow(projectTabId);
  if (!win) return;
  const projectTab = getActiveProjectDetailTab(win);
  if (projectTab?.project) forgetExplicitlyClosedProject(projectTab.project);
  if (projectTab?.project) _sampleOpenProject(projectTab.project);
  if (win.projectWindowMode === 'separate') bringWindowToFront(projectTabId);
  else activateProjectTab(projectTabId);
  if (projectTab?.project) _settleOpenProject(projectTab.project);
}

function showAlreadyOpenProjectChoice(slug, hostWinId, existingId) {
  document.getElementById('project-tab-open-choice')?.remove();
  const project = (state.statuses || []).find(s => s.slug === slug);
  const label = project?.project || slug;
  const overlay = document.createElement('div');
  overlay.id = 'project-tab-open-choice';
  overlay.className = 'project-tab-choice-overlay';
  overlay.innerHTML = `<div class="project-tab-choice" role="dialog" aria-modal="true" aria-labelledby="project-tab-choice-title">
    <h3 id="project-tab-choice-title">${esc(label)} is already open</h3>
    <p>Choose where you want to work with this project.</p>
    <button type="button" onclick="document.getElementById('project-tab-open-choice').remove();focusExistingProjectSurface('${escJsAttr(existingId)}')"><strong>Focus existing tab</strong><span>Return to the open project view.</span></button>
    <button type="button" onclick="document.getElementById('project-tab-open-choice').remove();openWindow('project-detail',{project:'${escJsAttr(slug)}',label:'${escJsAttr(label)}'},{allowDuplicate:true,projectWindowMode:'tabbed',userInitiated:true})"><strong>Add here</strong><span>Create an explicitly duplicated tab in this strip.</span></button>
    <button type="button" onclick="document.getElementById('project-tab-open-choice').remove();openProjectInNewWindow('${escJsAttr(slug)}','${escJsAttr(label)}')"><strong>Open new window</strong><span>Keep a separate floating project window.</span></button>
    <button type="button" class="project-tab-choice-cancel" onclick="document.getElementById('project-tab-open-choice').remove()">Cancel</button>
  </div>`;
  document.body.appendChild(overlay);
}

function openProjectInNewWindow(slug, label) {
  openWindow('project-detail', { project: slug, label: label || slug }, { allowDuplicate: true, projectWindowMode: 'separate', userInitiated: true });
}

function _projectTabShortcutOwnsFocus(event) {
  if (event.defaultPrevented || window._gbOpen) return false;
  const active = document.activeElement;
  if (!active) return true;
  if (active.matches?.('input, textarea, select, [contenteditable="true"], webview, iframe')) return false;
  if (active.closest?.('.xterm, .monaco-editor, .code-editor, webview, iframe')) return false;
  return true;
}

document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.metaKey || !_projectTabShortcutOwnsFocus(event)) return;
  if (event.key === 'Tab') {
    event.preventDefault();
    cycleProjectTab(event.shiftKey ? -1 : 1);
  } else if (event.key.toLowerCase() === 'w' && !event.shiftKey) {
    if (typeof OrbitProjectTabs === 'undefined') return;
    const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(state.activeWindowId) || OrbitProjectTabs.getWindowId();
    const active = OrbitProjectTabs.getActiveProjectTabId(panelGroupId);
    if (!active || !OrbitProjectTabs.getOrderedProjectTabIds(panelGroupId).includes(active)) return;
    event.preventDefault();
    closeProjectTab(active);
  }
});

const WINDOW_ANIMATION_CLASSES = ['window-entering', 'window-minimizing', 'window-restoring', 'window-closing'];

function _finishWindowAnimation(el) {
  if (el?._windowAnimationFinish) el._windowAnimationFinish();
}

function _windowAnimationDuration(el) {
  const style = getComputedStyle(el);
  const durations = style.transitionDuration.split(',');
  const delays = style.transitionDelay.split(',');
  const milliseconds = value => value.trim().endsWith('ms') ? parseFloat(value) : parseFloat(value) * 1000;
  return Math.max(0, ...durations.map((duration, index) =>
    milliseconds(duration) + milliseconds(delays[index % delays.length])));
}

function _windowCanAnimate(el) {
  const canvas = document.querySelector('.canvas-zone');
  if (!el || !canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
  if (getComputedStyle(el).display === 'none' || getComputedStyle(canvas).display === 'none') return false;
  const rect = el.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && canvasRect.width > 0 && canvasRect.height > 0;
}

function _beginWindowAnimation(el, animationClass, prepare, animate, cleanup) {
  _finishWindowAnimation(el);
  el?.classList.remove('window-animating', ...WINDOW_ANIMATION_CLASSES);
  if (!_windowCanAnimate(el)) { cleanup(); return; }
  let finished = false;
  let timer;
  const onTransitionEnd = event => {
    if (event.target === el && (event.propertyName === 'transform' || event.propertyName === 'opacity')) {
      el._windowAnimationFinish?.();
    }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    el.removeEventListener('transitionend', onTransitionEnd);
    delete el._windowAnimationFinish;
    el.classList.remove('window-animating', ...WINDOW_ANIMATION_CLASSES);
    cleanup();
  };
  el._windowAnimationFinish = finish;
  el.style.transition = 'none';
  prepare();
  el.offsetHeight; // force reflow before the transition begins
  el.style.transition = '';
  el.classList.add('window-animating', animationClass);
  el.addEventListener('transitionend', onTransitionEnd);
  animate();
  timer = setTimeout(finish, _windowAnimationDuration(el) + 150);
}

function healWindowAnimations() {
  document.querySelectorAll('.orbit-window.window-animating').forEach(el => {
    if (el._windowAnimationFinish) { _finishWindowAnimation(el); return; }
    const win = findWindow(el.id.slice(4));
    const wasClosing = el.classList.contains('window-closing');
    el.classList.remove('window-animating', ...WINDOW_ANIMATION_CLASSES);
    if (wasClosing && win) { _doCloseWindow(win.id); return; }
    el.style.opacity = '';
    el.style.transition = '';
    if (win) {
      applyWindowPosition(el, win);
      if (win.minimized) el.style.display = 'none';
    }
  });
}

const _windowAnimationCanvas = document.querySelector('.canvas-zone');
if (_windowAnimationCanvas) {
  let wasVisible = getComputedStyle(_windowAnimationCanvas).display !== 'none';
  new MutationObserver(() => {
    const isVisible = getComputedStyle(_windowAnimationCanvas).display !== 'none';
    if (isVisible && !wasVisible) healWindowAnimations();
    wasVisible = isVisible;
  }).observe(_windowAnimationCanvas, { attributes: true, attributeFilter: ['style'] });
}

function closeWindow(winId) {
  const el = document.getElementById('win-' + winId);
  _finishWindowAnimation(el);
  const win = findWindow(winId);
  if (!win) return;
  rememberExplicitlyClosedWindow(winId);
  const projectTab = getActiveProjectDetailTab(win);
  if (projectTab?.project) rememberExplicitlyClosedProject(projectTab.project);
  // Do not wait for the close animation or the normal 500ms debounce. This is
  // intentionally fire-and-forget so closing a window never stalls the UI.
  void flushLayoutSave({ allowEmpty: true, excludedWindowIds: new Set([winId]) });
  _beginWindowAnimation(el, 'window-closing',
    () => applyWindowTransform(el, win),
    () => { applyWindowTransform(el, win, 'scale(0.92)'); el.style.opacity = '0'; },
    () => _doCloseWindow(winId));
}

function minimizeWindow(winId) {
  const el = document.getElementById('win-' + winId);
  _finishWindowAnimation(el);
  const win = findWindow(winId);
  if (!win) return;

  // Update state immediately so taskbar renders the chip
  win.minimized = true;
  if (state.activeWindowId === winId) {
    const visible = state.windows.find(w => !w.minimized && w.id !== winId);
    state.activeWindowId = visible?.id || null;
  }
  saveLayoutDebounced();
  renderTaskbar(); // chip appears in taskbar now

  // Get chip position (chip exists in taskbar after renderTaskbar above)
  const chip = document.querySelector(`.taskbar-item[data-win-id="${winId}"]`);
  const winRect = el?.getBoundingClientRect() || { left: 0, top: 0, width: 0, height: 0 };
  const winCX = winRect.left + winRect.width / 2;
  const winCY = winRect.top + winRect.height / 2;
  let targetX, targetY;
  if (chip) {
    const chipRect = chip.getBoundingClientRect();
    targetX = (chipRect.left + chipRect.width / 2) - winCX;
    targetY = (chipRect.top + chipRect.height / 2) - winCY;
  } else {
    // Fallback: animate toward bottom-center of screen
    targetX = window.innerWidth / 2 - winCX;
    targetY = window.innerHeight - winCY;
  }

  _beginWindowAnimation(el, 'window-minimizing',
    () => applyWindowTransform(el, win),
    () => { applyWindowTransform(el, win, `${_formatTranslate(targetX, targetY)} scale(0.1)`); el.style.opacity = '0'; },
    () => {
      if (!el) return;
      el.style.display = 'none';
      applyWindowPosition(el, win);
      el.style.opacity = '';
      el.style.transition = '';
    });
}

async function restoreWindow(winId) {
  _finishWindowAnimation(document.getElementById('win-' + winId));
  const win = findWindow(winId);
  if (!win) return;
  const pdTab = getActiveProjectDetailTab(win);
  if (pdTab?.project && !isProjectRegistered(pdTab.project)) {
    await refreshProjectStatusesForRestore(pdTab.project);
    // Only destroy the window when statuses are genuinely loaded AND the
    // project is genuinely absent. isProjectRegistered() also returns false
    // when state.statuses is merely empty / not-yet-loaded (startup, SSE
    // reconnect, server flap, render churn). Deleting a live window on that
    // transient false negative is what made minimized project windows vanish
    // on restore (#2078). If statuses are not loaded — refresh failed, timed
    // out, or still empty — skip the removal and restore the window normally.
    if (hasLoadedProjectStatuses() && !isProjectRegistered(pdTab.project)) {
      showToast(`Project '${pdTab.project}' is no longer registered. Removing stale taskbar entry.`, 'error');
      removeWindowFromState(winId);
      saveLayoutDebounced();
      renderTaskbar();
      return;
    }
  }
  // Capture chip rect before DOM changes wipe the taskbar chip
  const chip = document.querySelector(`.taskbar-item[data-win-id="${winId}"]`);
  const chipRect = chip ? chip.getBoundingClientRect() : null;

  win.minimized = false;
  focusWindow(winId);
  try {
    renderAllWindows(); // chip disappears, window element added to DOM
    saveLayoutDebounced();
  } catch (err) {
    console.warn(`[restoreWindow] renderAllWindows failed for window ${winId} project '${pdTab?.project || ''}': ${err?.message || err}`);
    win.minimized = true;
    showToast('Failed to restore window. Click the taskbar again to retry.', 'error');
    return;
  } finally {
    renderTaskbar();
  }

  const el = document.getElementById('win-' + winId);
  if (!el) return;

  if (!chipRect) return;

  const winRect = el.getBoundingClientRect();
  const winCX = winRect.left + winRect.width / 2;
  const winCY = winRect.top + winRect.height / 2;
  const dx = (chipRect.left + chipRect.width / 2) - winCX;
  const dy = (chipRect.top + chipRect.height / 2) - winCY;

  _beginWindowAnimation(el, 'window-restoring',
    () => { applyWindowTransform(el, win, `${_formatTranslate(dx, dy)} scale(0.1)`); el.style.opacity = '0'; },
    () => { applyWindowTransform(el, win, 'scale(1)'); el.style.opacity = '1'; },
    () => { applyWindowPosition(el, win); el.style.opacity = ''; el.style.transition = ''; });
}

// ── Keyboard shortcut helpers ──
function openOrFocusPanel(windowType) {
  const existing = state.windows.find(w => w.tabs.some(t => t.type === windowType));
  if (!existing) {
    openWindow(windowType);
  } else if (existing.minimized) {
    restoreWindow(existing.id);
  } else {
    focusWindow(existing.id);
  }
}

function openOrFocusProjectWindow(index) {
  const active  = _sortByProjectOrder(state.statuses.filter(s => (s.project_status || 'active') === 'active'));
  const shipped = _sortByProjectOrder(state.statuses.filter(s => s.project_status === 'shipped'));
  const paused  = _sortByProjectOrder(state.statuses.filter(s => s.project_status === 'paused'));
  const projects = [...active, ...shipped, ...paused];
  const project = projects[index - 1];
  if (!project) return;
  _leaveFullPageModeForProject();
  const existing = state.windows.find(w => w.tabs.some(t => t.type === 'project-detail' && t.project === project.slug));
  if (!existing) {
    openWindow('project-detail', { project: project.slug, label: project.project || project.slug }, { userInitiated: true });
    _settleOpenProject(project.slug);
  } else if (existing.minimized) {
    _sampleOpenProject(project.slug);
    void restoreWindow(existing.id).then(() => {
      const restored = findWindow(existing.id);
      if (!restored || restored.minimized) {
        window.OrbitJourneyPerf?.drop?.('open_project', project.slug, 'restore did not show the project');
        return;
      }
      _settleOpenProject(project.slug);
    }, () => {
      window.OrbitJourneyPerf?.drop?.('open_project', project.slug, 'restore failed');
    });
  } else {
    _sampleOpenProject(project.slug);
    focusWindow(existing.id);
    _settleOpenProject(project.slug);
  }
}

function openOrFocusProjectWindowBySlug(slug) {
  forgetExplicitlyClosedProject(slug);
  const wasFullPageMode = _leaveFullPageModeForProject();
  const project = state.statuses.find(s => s.slug === slug);
  const label = project ? (project.project || slug) : slug;
  const existing = state.windows.find(w => w.tabs.some(t => t.type === 'project-detail' && t.project === slug));
  if (!existing) {
    openWindow('project-detail', { project: slug, label }, { userInitiated: true });
    _settleOpenProject(slug);
  } else if (existing.minimized) {
    _sampleOpenProject(slug);
    void restoreWindow(existing.id).then(() => {
      const restored = findWindow(existing.id);
      if (!restored || restored.minimized) {
        window.OrbitJourneyPerf?.drop?.('open_project', slug, 'restore did not show the project');
        return;
      }
      _settleOpenProject(slug);
    }, () => {
      window.OrbitJourneyPerf?.drop?.('open_project', slug, 'restore failed');
    });
  } else if (!wasFullPageMode && state.activeWindowId === existing.id) {
    minimizeWindow(existing.id);
  } else {
    _sampleOpenProject(slug);
    focusWindow(existing.id);
    _settleOpenProject(slug);
  }
}

function toggleMaximize(winId) {
  const win = findWindow(winId);
  if (!win) return;
  const ws = document.getElementById('workspace');
  if (!ws) return;
  if (win.maximized) {
    win.x = win.prevX ?? 40;
    win.y = win.prevY ?? 40;
    win.width = win.prevWidth ?? 600;
    win.height = win.prevHeight ?? 400;
    win.maximized = false;
  } else {
    win.prevX = win.x; win.prevY = win.y;
    win.prevWidth = win.width; win.prevHeight = win.height;
    win.x = 0; win.y = 0;
    win.width = ws.offsetWidth;
    win.height = ws.offsetHeight;
    win.maximized = true;
  }
  saveLayoutDebounced();
  renderAllWindows();
}

// ── Opening windows (with dedup) ──
// Singletons: only one window per type. Project-detail: only one window per project slug.
const SINGLETON_TYPES = ['projects', 'vault', 'credits', 'pipeline', 'global-context', 'settings', 'new-project-wizard', 'import-project-wizard', 'onboarding-log'];

function _leaveFullPageModeForProject() {
  const canvas = document.querySelector('.canvas-zone');
  const fullPageModeActive = canvas?.style.display === 'none' ||
    window._securityModeActive ||
    (typeof _coordModeActive !== 'undefined' && _coordModeActive) ||
    (typeof _memtraceModeActive !== 'undefined' && _memtraceModeActive) ||
    (typeof _benchmarkModeActive !== 'undefined' && _benchmarkModeActive) ||
    (typeof _atlasModeActive !== 'undefined' && _atlasModeActive) ||
    (typeof _planetariumModeActive !== 'undefined' && _planetariumModeActive) ||
    window._imageStudioModeActive ||
    window._sweepModeActive;
  if (fullPageModeActive && typeof window.showMissionControlMode === 'function') window.showMissionControlMode();
  return !!fullPageModeActive;
}

function _findExistingProjectDetailWindow(slug) {
  if (!slug) return null;
  for (const w of state.windows) {
    if (w.tabs.some(t => t.type === 'project-detail' && t.project === slug)) return w;
  }
  return null;
}

function openWindow(type, params, options = {}) {
  params = params || {};
  if (type === 'project-detail' && params.project) {
    window.OrbitJourneyPerf?.begin('open_project', params.project);
  }
  if (type === 'image-studio') {
    if (typeof enterImageStudioMode === 'function') enterImageStudioMode();
    return;
  }
  const shouldFocus = options.focus !== false;
  if (type === 'project-detail' && shouldFocus) _leaveFullPageModeForProject();

  if (type === 'project-detail' && params.project) {
    if (options.userInitiated === true) {
      forgetExplicitlyClosedProject(params.project);
    } else if (isProjectExplicitlyClosed(params.project)) {
      return;
    }
  }

  if (type === 'vault') {
    if (typeof openSidebarDrawer === 'function') openSidebarDrawer('vault');
    return;
  }

  // Singleton dedup: reuse existing window with same type
  if (SINGLETON_TYPES.includes(type)) {
    for (const w of state.windows) {
      const t = w.tabs.find(t => t.type === type);
      if (t) {
        if (w.minimized) { w.minimized = false; }
        w.activeTab = w.tabs.indexOf(t);
        if (shouldFocus) focusWindow(w.id);
        renderAllWindows();
        return;
      }
    }
  }

  // Project-detail dedup: one window per project slug
  if (type === 'project-detail' && params.project && !options.allowDuplicate) {
    const existing = _findExistingProjectDetailWindow(params.project);
    if (existing) {
      if (existing.minimized) { existing.minimized = false; }
      const tabIdx = existing.tabs.findIndex(t => t.type === 'project-detail' && t.project === params.project);
      if (tabIdx >= 0) existing.activeTab = tabIdx;
      if (shouldFocus) focusWindow(existing.id);
      renderAllWindows();
      window.OrbitJourneyPerf?.finishOpenProject?.(params.project);
      return;
    }
  }

  // Create new window
  const ws = document.getElementById('workspace');
  const wsW = ws?.offsetWidth || 900;
  const wsH = ws?.offsetHeight || 600;
  const offset = (state.windows.length % 8) * 30;
  const winId = uuid();
  const tabId = uuid();
  const isWizard = type === 'new-project-wizard' || type === 'import-project-wizard';
  const projectGeometry = type === 'project-detail' && params.project ? _getProjectWindowGeometry(params.project) : null;
  const defaultW = projectGeometry?.width ?? (isWizard ? Math.min(960, wsW - 40) : type === 'qa-intelligence' ? 380 : Math.min(700, wsW - 120));
  const defaultH = projectGeometry?.height ?? (isWizard ? Math.min(640, wsH - 40) : type === 'qa-intelligence' ? 560 : Math.min(480, wsH - 80));
  const activeWin = state.activeWindowId ? findWindow(state.activeWindowId) : null;
  const activeZIndex = Number(activeWin?.zIndex) || WINDOW_Z_MIN;
  const backgroundZIndex = Math.max(
    WINDOW_Z_MIN,
    Math.min(WINDOW_Z_MAX, activeZIndex - 1),
  );
  const win = {
    id: winId,
    x: projectGeometry?.x ?? 60 + offset,
    y: projectGeometry?.y ?? 40 + offset,
    width: defaultW,
    height: defaultH,
    zIndex: shouldFocus ? allocateWindowZIndex() : backgroundZIndex,
    minimized: false, maximized: false,
    activeTab: 0,
    tabs: [{ id: tabId, type: type, label: params.label || type, ...params }],
    ...(type === 'project-detail' ? { projectWindowMode: options.projectWindowMode || 'tabbed' } : {}),
    ...(type === 'qa-intelligence' ? { color: (globalThis.orbitThemeColor?.('--theme-longtail-ef7369472a') ?? 'var(--theme-longtail-ef7369472a)') } : {}),
  };
  _clampProjectWindowGeometryToViewport(win, win);
  state.windows.push(win);

  if (shouldFocus) {
    focusWindow(winId);
  }

  saveLayoutDebounced();
  renderAllWindows();
  _animateWindowOpen(winId);
}

function _animateWindowOpen(winId) {
  const el = document.getElementById('win-' + winId);
  if (!el) return;
  const win = findWindow(winId);
  if (!win) return;
  _beginWindowAnimation(el, 'window-entering',
    () => { applyWindowTransform(el, win, 'scale(0.92)'); el.style.opacity = '0'; },
    () => { applyWindowTransform(el, win, 'scale(1)'); el.style.opacity = '1'; },
    () => { applyWindowPosition(el, win); el.style.opacity = ''; el.style.transition = ''; });
}

// Aliases for backward compatibility
function openTabInActivePanel(type, params) { openWindow(type, params); }

// ── Add a new tab to an existing window ──
function addTabToWindow(winId, type, params) {
  if (type === 'image-studio') {
    if (typeof enterImageStudioMode === 'function') enterImageStudioMode();
    return;
  }
  if (type === 'vault') {
    if (typeof openSidebarDrawer === 'function') openSidebarDrawer('vault');
    return;
  }
  const win = findWindow(winId);
  if (!win) return;
  params = params || {};
  const tab = { id: uuid(), type, label: params.label || type, ...params };
  win.tabs.push(tab);
  win.activeTab = win.tabs.length - 1;
  saveLayoutDebounced();
  renderAllWindows();
}

// ── Tab picker (+ button) ──
let _tabPickerEl = null;
function showTabPicker(e, winId) {
  closeTabPicker();
  const rect = e.target.getBoundingClientRect();
  const menu = document.createElement('div');
  menu.className = 'tab-picker-menu';
  // Position below button, clamped to viewport
  const menuW = 200;
  const menuH = 330; // approximate
  const left = Math.min(rect.left, window.innerWidth - menuW - 8);
  const topBelow = rect.bottom + 4;
  const topAbove = rect.top - menuH - 4;
  const top = topBelow + menuH > window.innerHeight ? Math.max(8, topAbove) : topBelow;
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';

  const items = [
    { type: 'chat', icon: 'chat', label: 'Chat', needsProject: true },
    { type: 'project-detail', icon: 'dashboard', label: 'Project Dashboard', needsProject: true },
    { type: 'pipeline', icon: 'reorder', label: 'Pipeline' },
    { type: 'roadmap', icon: 'map', label: 'Roadmap', needsProject: true },
    { type: 'files', icon: 'folder_open', label: 'Files', needsProject: true },
    { type: 'code-output', icon: 'terminal', label: 'Code Output' },
    { type: 'credits', icon: 'paid', label: 'Credits' },
    { type: 'global-context', icon: 'settings_suggest', label: 'Global Context' },
  ];

  const proj = getActiveProject();
  const projName = state.statuses.find(s => s.slug === proj)?.project || proj;

  menu.innerHTML = items.map(it => {
    const params = it.needsProject && proj
      ? `{project:'${esc(proj)}',label:'${esc(it.label === 'Chat' || it.label === 'Project Dashboard' ? projName : it.label + ': ' + projName)}'}`
      : `{label:'${esc(it.label)}'}`;
    return `<button onclick="closeTabPicker();addTabToWindow('${esc(winId)}','${it.type}',${params})">
      <span class="material-symbols-outlined" style="font-size:0.95rem">${it.icon}</span> ${it.label}
    </button>`;
  }).join('');

  document.body.appendChild(menu);
  _tabPickerEl = menu;
  setTimeout(() => document.addEventListener('click', closeTabPicker, { once: true }), 10);
}

function closeTabPicker() {
  if (_tabPickerEl) { _tabPickerEl.remove(); _tabPickerEl = null; }
}

// ── Window rename (titlebar dblclick) ──
function winTitlebarDblClick(e, winId) {
  if (e.target.closest('.win-tab') || e.target.closest('button') || e.target.tagName === 'INPUT') return;
  e.stopPropagation();
  winStartRename(winId);
}

function winStartRename(winId) {
  const win = findWindow(winId);
  if (!win) return;
  const el = document.getElementById('win-' + winId);
  if (!el) return;
  const titlebar = el.querySelector('.win-titlebar');
  if (!titlebar) return;
  if (titlebar.querySelector('.win-rename-input')) return; // already editing

  const input = document.createElement('input');
  input.className = 'win-rename-input';
  input.value = win.title || '';
  input.placeholder = 'Window title…';

  const labelEl = titlebar.querySelector('.win-title-label');
  if (labelEl) {
    labelEl.replaceWith(input);
  } else {
    const winTabs = titlebar.querySelector('.win-tabs');
    titlebar.insertBefore(input, winTabs);
  }

  input.select();
  input.focus();

  const confirm = () => {
    const newTitle = input.value.trim();
    win.title = newTitle;
    saveLayoutDebounced();
    input.remove();
    _ensureWinTitleLabel(titlebar, win);
  };
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); confirm(); }
    if (ev.key === 'Escape') { input.remove(); _ensureWinTitleLabel(titlebar, win); }
  });
  input.addEventListener('blur', confirm, { once: true });
  input.addEventListener('click', ev => ev.stopPropagation());
  input.addEventListener('pointerdown', ev => ev.stopPropagation());
}

function _ensureWinTitleLabel(titlebar, win) {
  let labelEl = titlebar.querySelector('.win-title-label');
  if (win.title) {
    if (!labelEl) {
      labelEl = document.createElement('span');
      labelEl.className = 'win-title-label';
      const winTabs = titlebar.querySelector('.win-tabs');
      titlebar.insertBefore(labelEl, winTabs);
    }
    labelEl.textContent = win.title;
    labelEl.title = win.title;
  } else {
    labelEl?.remove();
  }
}

// ── Tab rename (tab label dblclick) ──
function winStartTabRename(winId, tabId) {
  const win = findWindow(winId);
  if (!win) return;
  const tab = win.tabs.find(t => t.id === tabId);
  if (!tab) return;
  const el = document.getElementById('win-' + winId);
  if (!el) return;

  const tabIdx = win.tabs.findIndex(t => t.id === tabId);
  const tabEl = el.querySelectorAll('.win-tab')[tabIdx];
  if (!tabEl) return;

  const labelSpan = tabEl.querySelector('.truncate');
  if (!labelSpan || labelSpan.querySelector('input')) return;

  const input = document.createElement('input');
  input.className = 'tab-rename-input';
  input.value = tab.label;
  labelSpan.replaceWith(input);
  input.select();
  input.focus();

  const confirm = () => {
    tab.label = input.value.trim() || tab.label;
    saveLayoutDebounced();
    renderAllWindows();
  };
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); confirm(); }
    if (ev.key === 'Escape') { renderAllWindows(); }
  });
  input.addEventListener('blur', confirm, { once: true });
  input.addEventListener('click', ev => ev.stopPropagation());
  input.addEventListener('pointerdown', ev => ev.stopPropagation());
}

// ── Window color menu (titlebar right-click) ──
const WIN_COLOR_SWATCHES = [
  (globalThis.orbitThemeColor?.('--theme-color-surface-container') ?? 'var(--theme-color-surface-container)'), (globalThis.orbitThemeColor?.('--theme-longtail-3220f52e26') ?? 'var(--theme-longtail-3220f52e26)'), (globalThis.orbitThemeColor?.('--theme-longtail-4bb28b8801') ?? 'var(--theme-longtail-4bb28b8801)'), (globalThis.orbitThemeColor?.('--theme-longtail-6168848809') ?? 'var(--theme-longtail-6168848809)'),
  (globalThis.orbitThemeColor?.('--theme-longtail-63c04a2cc4') ?? 'var(--theme-longtail-63c04a2cc4)'), (globalThis.orbitThemeColor?.('--theme-longtail-eab5eeb1ea') ?? 'var(--theme-longtail-eab5eeb1ea)'), (globalThis.orbitThemeColor?.('--theme-longtail-68c74d2ea8') ?? 'var(--theme-longtail-68c74d2ea8)'), (globalThis.orbitThemeColor?.('--theme-longtail-dd362ada3d') ?? 'var(--theme-longtail-dd362ada3d)'),
];

let _winColorMenuEl = null;
function winShowColorMenu(e, winId) {
  closeTabPicker();
  closeWinColorMenu();
  const win = findWindow(winId);
  if (!win) return;
  const projectTab = getActiveProjectDetailTab(win);
  const showProjectReset = !!projectTab?.project;

  const menu = document.createElement('div');
  menu.className = 'win-color-menu';
  const menuW = 210;
  const menuH = showProjectReset ? 252 : 200; // approximate
  const menuX = Math.min(e.clientX, window.innerWidth - menuW - 8);
  // Flip above click point if not enough room below
  const spaceBelow = window.innerHeight - e.clientY;
  const menuY = spaceBelow < menuH + 16 ? Math.max(8, e.clientY - menuH - 4) : e.clientY + 4;
  menu.style.left = menuX + 'px';
  menu.style.top = menuY + 'px';

  const currentColor = win.color || (globalThis.orbitThemeColor?.('--theme-color-surface-container') ?? 'var(--theme-color-surface-container)');
  const swatchesHtml = WIN_COLOR_SWATCHES.map(c =>
    `<div class="win-color-swatch${currentColor === c ? ' selected' : ''}" style="background:${c}" title="${c}"
      onclick="event.stopPropagation();winApplyColor('${winId}','${c}');closeWinColorMenu()"></div>`
  ).join('');
  const projectResetHtml = showProjectReset
    ? `<div class="win-menu-divider"></div><button class="win-color-reset" onclick="event.stopPropagation();resetProjectWindowSettings('${winId}');closeWinColorMenu()">Reset window position</button>`
    : '';

  menu.innerHTML = `
    <div class="wc-label">Set Window Color</div>
    <div class="win-color-swatches">${swatchesHtml}</div>
    <div class="win-color-hex-row">
      <input class="win-color-hex-input" id="wc-hex-${winId}" type="text" placeholder="#rrggbb" value="${esc(win.color || '')}" maxlength="7" onclick="event.stopPropagation()">
      <button class="win-color-apply-btn" onclick="event.stopPropagation();winApplyColor('${winId}',document.getElementById('wc-hex-${winId}').value);closeWinColorMenu()">Set</button>
    </div>
    <button class="win-color-reset" onclick="event.stopPropagation();winApplyColor('${winId}','');closeWinColorMenu()">Reset to default</button>
    ${projectResetHtml}
  `;

  document.body.appendChild(menu);
  _winColorMenuEl = menu;
  setTimeout(() => document.addEventListener('click', closeWinColorMenu, { once: true }), 10);
}

function closeWinColorMenu() {
  if (_winColorMenuEl) { _winColorMenuEl.remove(); _winColorMenuEl = null; }
}

function winApplyColor(winId, color) {
  const win = findWindow(winId);
  if (!win) return;
  // Validate hex if provided
  const trimmed = (color || '').trim();
  win.color = trimmed && /^#[0-9a-fA-F]{3,6}$/.test(trimmed) ? trimmed : '';
  saveLayoutDebounced();
  // Update titlebar color in-place without full re-render
  const el = document.getElementById('win-' + winId);
  if (el) {
    const titlebar = el.querySelector('.win-titlebar');
    if (titlebar) {
      titlebar.style.background = win.color || '';
      const isQaWin = win.tabs[0]?.type === 'qa-intelligence';
      if (isQaWin) titlebar.classList.toggle('proj-color-titlebar', !!win.color);
    }
  }
}

function resetProjectWindowSettings(winId) {
  const win = findWindow(winId);
  if (!win) return;
  const projectTab = getActiveProjectDetailTab(win);
  if (!projectTab?.project) return;
  _resetProjectWindowGeometry(projectTab.project);
  const geometry = _getDefaultProjectWindowGeometry();
  win.x = geometry.x;
  win.y = geometry.y;
  win.width = geometry.width;
  win.height = geometry.height;
  if (win.maximized) {
    win.maximized = false;
    delete win.prevX;
    delete win.prevY;
    delete win.prevWidth;
    delete win.prevHeight;
  }
  saveLayoutDebounced();
  renderSingleWindow(winId);
}

// ── Tab drag between windows ──
let _dragTabData = null;

function onTabDragStart(e, winId, tabId) {
  _isTabDragging = true;
  _dragTabData = { winId, tabId };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', tabId); // Required for Firefox
  // Store the tab bar rect for tear-off detection
  const tabBar = e.target.closest('.win-tabs');
  if (tabBar) {
    _dragTabData.tabBarRect = tabBar.getBoundingClientRect();
  }
}

function onTabDragEnd(e, winId, tabId) {
  _isTabDragging = false;
  if (!_dragTabData) return;
  const data = _dragTabData;
  // If _dragTabData was already consumed by onTabDrop, skip
  if (data.consumed) { _dragTabData = null; return; }
  _dragTabData = null;

  // Check if drop landed outside any tab bar by the threshold
  const dropX = e.clientX, dropY = e.clientY;
  // If coordinates are 0,0 (drag cancelled or dropped outside window), skip
  if (dropX === 0 && dropY === 0) return;

  // Check if we exceeded the tear-off threshold from the source tab bar
  const rect = data.tabBarRect;
  if (!rect) return;
  const distAbove = rect.top - dropY;
  const distBelow = dropY - rect.bottom;
  const verticalDist = Math.max(distAbove, distBelow, 0);
  if (verticalDist < TAB_TEAROFF_THRESHOLD) return; // not far enough

  // Tear off: move this tab into a new standalone window
  tearOffTab(data.winId, data.tabId, dropX, dropY);
}

function tearOffTab(srcWinId, tabId, dropX, dropY) {
  const srcWin = findWindow(srcWinId);
  if (!srcWin) return;
  const tabIdx = srcWin.tabs.findIndex(t => t.id === tabId);
  if (tabIdx === -1) return;

  const [tab] = srcWin.tabs.splice(tabIdx, 1);

  // Build title for standalone tab window: "ProjectName — TabLabel"
  const projSlug = tab.project;
  const projStatus = projSlug ? state.statuses.find(s => s.slug === projSlug) : null;
  const projName = projStatus?.project || projSlug || '';
  const standaloneTitle = projName ? `${projName} — ${tab.label}` : tab.label;

  // Create new window at the drop position
  const newWinId = uuid();
  const newWin = {
    id: newWinId,
    x: Math.max(0, dropX - 200), // offset so window appears near cursor
    y: Math.max(0, dropY - 20),
    width: srcWin.width,
    height: srcWin.height,
    zIndex: allocateWindowZIndex(),
    minimized: false, maximized: false,
    activeTab: 0,
    tabs: [tab],
    title: standaloneTitle,
    color: srcWin.color || '',
  };
  state.windows.push(newWin);

  // Re-key all resource maps from srcWinId to newWinId for this tab's instances
  _rekeyTabResources(srcWinId, newWinId, tab);

  // Handle source window: close if empty, else adjust activeTab
  if (srcWin.tabs.length === 0) {
    // Don't use closeWindow() here — it would destroy the resources we just re-keyed.
    // Just remove the window from state and DOM.
    state.windows = state.windows.filter(w => w.id !== srcWinId);
    const el = document.getElementById('win-' + srcWinId);
    if (el) el.remove();
    if (state.activeWindowId === srcWinId) state.activeWindowId = null;
  } else {
    srcWin.activeTab = Math.min(srcWin.activeTab, srcWin.tabs.length - 1);
  }

  focusWindow(newWinId);
  saveLayoutDebounced();
  renderAllWindows();
  renderSidebar(); // update multi-window badge
}

// Re-key resource maps when a tab moves from one window to another
function _rekeyTabResources(oldWinId, newWinId, tab) {
  const oldPrefix = oldWinId + '::';
  const maps = [_pdCliTerminals, _pdChatWebviews, _pdBrowserWebviews, _chatSubTabs, _browserSubTabs];
  // For project-detail tabs, re-key all instance-keyed resources
  if (tab.type === 'project-detail' && tab.pdTabs) {
    for (const map of maps) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(oldPrefix)) {
          // Check if instance belongs to this tab
          const instanceId = key.slice(oldPrefix.length);
          if (tab.pdTabs.some(t => instanceId === t.instanceId || instanceId.startsWith(t.instanceId + '::'))) {
            const newKey = newWinId + '::' + instanceId;
            map.set(newKey, map.get(key));
            map.delete(key);
          }
        }
      }
    }
    // Re-key simple winId-keyed maps (timers) only if old window is now empty
    const oldWin = findWindow(oldWinId);
    if (!oldWin || oldWin.tabs.length === 0) {
      const timerMaps = [_pdQueueTimers, _pdCompletionsTimers, _pdServerLogTimers];
      for (const map of timerMaps) {
        if (map.has(oldWinId)) {
          map.set(newWinId, map.get(oldWinId));
          map.delete(oldWinId);
        }
      }
    }
  }
}

function onTabDrop(e, targetWinId) {
  e.preventDefault();
  if (!_dragTabData) return;
  _isTabDragging = false; // drop ends the drag; allow tab bar rebuild
  const { winId: srcWinId, tabId } = _dragTabData;
  _dragTabData.consumed = true; // mark as consumed so dragend doesn't also fire tear-off
  _dragTabData = null;
  if (srcWinId === targetWinId) return; // same window — no-op

  const srcWin = findWindow(srcWinId);
  const tgtWin = findWindow(targetWinId);
  if (!srcWin || !tgtWin) return;

  const tabIdx = srcWin.tabs.findIndex(t => t.id === tabId);
  if (tabIdx === -1) return;

  const [tab] = srcWin.tabs.splice(tabIdx, 1);
  tgtWin.tabs.push(tab);
  tgtWin.activeTab = tgtWin.tabs.length - 1;

  // Re-key resources from source window to target window
  _rekeyTabResources(srcWinId, targetWinId, tab);

  // Close source window if empty
  if (srcWin.tabs.length === 0) {
    // Don't use closeWindow() — it would destroy re-keyed resources
    state.windows = state.windows.filter(w => w.id !== srcWinId);
    const el = document.getElementById('win-' + srcWinId);
    if (el) el.remove();
    if (state.activeWindowId === srcWinId) state.activeWindowId = null;
  } else {
    srcWin.activeTab = Math.min(srcWin.activeTab, srcWin.tabs.length - 1);
  }

  focusWindow(targetWinId);
  saveLayoutDebounced();
  renderAllWindows();
  renderSidebar(); // update multi-window badge
}

// ── Get the project slug for the active window's tab (or first project as fallback) ──
function getActiveProject() {
  const aw = findWindow(state.activeWindowId);
  const tab = aw?.tabs[aw.activeTab];
  return tab?.project || state.statuses[0]?.slug || null;
}

function openRoadmapForActiveProject() {
  const proj = getActiveProject();
  const projName = state.statuses.find(s => s.slug === proj)?.project || proj || '';
  openWindow('roadmap', { project: proj, label: 'Roadmap: ' + projName });
}

// ── Drag logic ──
function onTitlebarPointerDown(e, winId) {
  if (e.target.closest('button') || e.target.closest('.win-tab')) return;
  const win = findWindow(winId);
  if (!win || win.maximized) return;
  e.preventDefault();
  e.stopPropagation();
  // Keep the pointer gesture in this floating window while panel data is stalled.
  try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
  focusWindow(winId, { pointerDown: true });
  window._isDragging = true;
  // Cache workspace rect once for the duration of the drag — avoids per-move getBoundingClientRect.
  _wsOffsetCache = null;
  _wsOffsetCache = getWorkspaceViewportOffset();
  const el = document.getElementById('win-' + winId);
  if (!el) { _wsOffsetCache = null; return; }
  el.classList.add('is-moving');
  const startX = e.clientX, startY = e.clientY;
  const origX = win.x, origY = Math.max(0, win.y || 0);
  if (origY !== win.y) { win.y = origY; applyWindowPosition(el, win); }
  let latestX = origX, latestY = origY;

  const onMove = (ev) => {
    const dx = ev.clientX - startX, dy = ev.clientY - startY;
    const windowWidth = win.width || 600;
    const windowHeight = win.height || 400;
    const ws = getWorkspaceViewportOffset();
    const nx = Math.max(0, Math.min(ws.width - windowWidth, origX + dx));
    const ny = Math.max(0, Math.min(ws.height - windowHeight, origY + dy));
    latestX = nx;
    latestY = ny;
    applyWindowTransform(el, { ...win, x: nx, y: ny });
  };
  const onUp = (ev) => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    _wsOffsetCache = null;
    win.x = latestX || 0;
    win.y = latestY || 0;
    el.classList.remove('is-moving');
    applyWindowPosition(el, win);
    const projectTab = getActiveProjectDetailTab(win);
    if (projectTab?.project) _saveProjectWindowGeometry(projectTab.project, win);
    window._isDragging = false;
    saveLayoutDebounced();
    _renderAllWindowsPending = false;
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

// ── Resize logic ──
function onResizeHandleDown(e, winId, dir) {
  const win = findWindow(winId);
  if (!win || win.maximized) return;
  e.preventDefault();
  e.stopPropagation();
  focusWindow(winId, { pointerDown: true });
  window._isResizing = true;
  // Cache workspace rect for the duration of resize — same reason as drag.
  _wsOffsetCache = null;
  _wsOffsetCache = getWorkspaceViewportOffset();
  const el = document.getElementById('win-' + winId);
  if (!el) { _wsOffsetCache = null; return; }
  el.classList.add('is-moving');
  const startX = e.clientX, startY = e.clientY;
  const origX = win.x, origY = win.y, origW = win.width, origH = win.height;
  const projectFrame = !!getActiveProjectDetailTab(win);
  const minW = projectFrame ? PROJECT_WINDOW_MIN_WIDTH : 1;
  const minH = projectFrame ? PROJECT_WINDOW_MIN_HEIGHT : 1;
  let latestX = origX, latestY = origY, latestW = origW, latestH = origH;

  const onMove = (ev) => {
    const dx = ev.clientX - startX, dy = ev.clientY - startY;
    let nx = origX, ny = origY, nw = origW, nh = origH;
    const ws = getWorkspaceViewportOffset();
    if (dir.includes('e')) nw = Math.max(minW, Math.min(ws.width - nx, origW + dx));
    if (dir.includes('w')) {
      nw = Math.max(minW, origW - dx);
      nx = Math.max(0, origX + (origW - nw));
      // Re-adjust nw if nx was clamped
      nw = origX + origW - nx;
    }
    if (dir.includes('s')) nh = Math.max(minH, Math.min(ws.height - ny, origH + dy));
    if (dir.includes('n')) {
      nh = Math.max(minH, origH - dy);
      ny = Math.max(0, origY + (origH - nh));
      // Re-adjust nh if ny was clamped
      nh = origY + origH - ny;
    }
    nw = Math.min(nw, Math.max(minW, ws.width - nx));
    nh = Math.min(nh, Math.max(minH, ws.height - ny));
    latestX = nx; latestY = ny; latestW = nw; latestH = nh;
    applyWindowTransform(el, { ...win, x: nx, y: ny });
    el.style.width = _formatDeviceAlignedCssPx(nw) + 'px'; el.style.height = _formatDeviceAlignedCssPx(nh) + 'px';
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    _wsOffsetCache = null;
    const geometry = _clampProjectWindowGeometryToViewport(win, {
      x: latestX || 0,
      y: latestY || 0,
      width: latestW || PROJECT_WINDOW_MIN_WIDTH,
      height: latestH || PROJECT_WINDOW_MIN_HEIGHT,
    });
    el.classList.remove('is-moving');
    applyWindowPosition(el, geometry);
    el.style.width = _formatDeviceAlignedCssPx(geometry.width) + 'px';
    el.style.height = _formatDeviceAlignedCssPx(geometry.height) + 'px';
    const projectTab = getActiveProjectDetailTab(win);
    if (projectTab?.project) _saveProjectWindowGeometry(projectTab.project, geometry);
    window._isResizing = false;
    saveLayoutDebounced();
    _renderAllWindowsPending = false;
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

// ── Render all windows ──
// Rescue xterm/webview DOM containers that belong to a specific window before
// that window's DOM node is removed (orphan removal), OR before a fresh
// renderWindowElement is appended for a window whose id has stale Map entries.
// Do NOT call this for windows that are being patched in place — their
// containers are still attached and must not be detached.
function _rescueContainersForWindow(winId) {
  for (const [key, entry] of _pdCliTerminals) {
    if (key.startsWith(winId) && !entry._disposed && entry.container.isConnected)
      entry.container.remove();
  }
  for (const [key, entry] of _pdChatWebviews) {
    if (!key.startsWith(winId)) continue;
    if (entry.claude?.isConnected) entry.claude.remove();
    if (entry.orbit?.isConnected) entry.orbit.remove();
  }
  for (const [key, entry] of _pdBrowserWebviews) {
    if (key.startsWith(winId) && entry.webview?.isConnected) entry.webview.remove();
  }
}

// Platform-aware modifier label for keyboard shortcut chips ("⌘" on mac, "Ctrl" elsewhere).
function _pwModifierLabel() {
  try {
    if (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || '')) return '⌘';
  } catch {}
  return 'Ctrl';
}
function _pwShortcutLabel(key) {
  return _pwModifierLabel() + (_pwModifierLabel() === '⌘' ? key.toUpperCase() : '+' + key.toUpperCase());
}

function _clampProjectWindowGeometryToViewport(win, geometry) {
  const viewport = _getProjectWindowViewport();
  const maxWidth = Math.max(1, viewport.width - PROJECT_WINDOW_EDGE_PADDING);
  const maxHeight = Math.max(1, viewport.height - PROJECT_WINDOW_EDGE_PADDING);
  const projectFrame = !win || win.tabs?.some(tab => tab.type === 'project-detail');
  const width = _snapDimensionToDevicePixel(Number(geometry?.width) || 0, projectFrame ? PROJECT_WINDOW_MIN_WIDTH : 1, maxWidth);
  const height = _snapDimensionToDevicePixel(Number(geometry?.height) || 0, projectFrame ? PROJECT_WINDOW_MIN_HEIGHT : 1, maxHeight);
  const x = Math.max(0, Math.min(viewport.width - width, Math.round(Number(geometry?.x) || 0)));
  const y = Math.max(0, Math.min(viewport.height - height, Math.round(Number(geometry?.y) || 0)));
  if (win) {
    win.x = x;
    win.y = y;
    win.width = width;
    win.height = height;
  }
  return { x, y, width, height };
}

// Patch the outer window shell (position/size/z, accent color, tab bar) in
// place. Never touches the win-body content — that is owned by loadPdInnerTab
// and the renderTabContent flow. Guards against the active drag/resize/tab-drag
// to avoid clobbering state owned by those handlers.
function _patchWindowShell(win, el) {
  // Ensure any inline display:none left by the minimize animation is cleared
  // before patching the live window. renderAllWindows reuses the existing DOM
  // node rather than creating a fresh one, so without this the window stays
  // hidden even after win.minimized is set to false.
  const shellProjectTab = getActiveProjectDetailTab(win);
  const shellDormant = shellProjectTab && win.projectWindowMode !== 'separate'
    && typeof OrbitProjectTabs !== 'undefined'
    && OrbitProjectTabs.shouldDeferRenderForTab(win.id);
  el.style.display = shellDormant ? 'none' : '';

  // Position + size — skip during active drag (temporary transform managed live)
  if (!window._isDragging && !window._isResizing) {
    if (!win.maximized) _clampProjectWindowGeometryToViewport(win, win);
    applyWindowPosition(el, win);
    el.style.width = _formatDeviceAlignedCssPx(win.width) + 'px';
    el.style.height = _formatDeviceAlignedCssPx(win.height) + 'px';
  }
  el.style.zIndex = String(windowRenderZIndex(win.zIndex));

  // Project color — Bold shell (project-detail) uses cream gradient + 3px accent
  // strip via CSS (.pw-bold). Other windows keep the project-color flood.
  const activeTab = win.tabs[win.activeTab];
  if (activeTab?.type === 'project-detail' && activeTab.project) {
    const projectAccent = _resolveProjectWindowAccent(win);
    if (projectAccent) {
      el.style.setProperty('--accent', projectAccent.color);
      el.style.setProperty('--pw-project-accent', projectAccent.color);
      if (projectAccent.pending) el.setAttribute('data-pending-color', '1');
      else el.removeAttribute('data-pending-color');
    }
    el.classList.add('pw-bold');
    const titlebar = el.querySelector('.win-titlebar');
    if (titlebar) {
      // CSS owns Bold titlebar styling — clear any legacy inline overrides
      titlebar.style.background = '';
      titlebar.style.borderBottomColor = '';
      titlebar.classList.remove('proj-color-titlebar');
    }
  } else {
    el.classList.remove('pw-bold');
    el.style.removeProperty('--pw-project-accent');
    el.removeAttribute('data-pending-color');
    if (win.color) {
      const titlebar = el.querySelector('.win-titlebar');
      if (titlebar) titlebar.style.background = win.color;
    }
  }

  // Search affordance — present only in Bold shell. Insert before .win-controls
  // when entering Bold; remove when leaving. Idempotent across patches.
  const titlebarEl = el.querySelector('.win-titlebar');
  if (titlebarEl) {
    const existingTrigger = titlebarEl.querySelector('.pw-search-trigger');
    const wantBold = activeTab?.type === 'project-detail' && !!activeTab.project;
    if (wantBold && !existingTrigger) {
      const winControls = titlebarEl.querySelector('.win-controls');
      if (winControls) {
        const btn = document.createElement('button');
        btn.className = 'pw-search-trigger';
        btn.type = 'button';
        btn.title = `Search or jump to a tab (${_pwShortcutLabel('k')})`;
        btn.setAttribute('aria-label', 'Search or jump to a tab');
        btn.onclick = (ev) => {
          ev.stopPropagation();
          if (typeof openPdPalette === 'function') openPdPalette(win.id);
        };
        btn.innerHTML = `
          <span class="material-symbols-outlined">search</span>
          <span class="pw-search-trigger-label">Search or jump to…</span>
          <span class="pw-search-trigger-kbd"><kbd>${_pwModifierLabel()}</kbd><kbd>K</kbd></span>`;
        titlebarEl.insertBefore(btn, winControls);
      }
    } else if (!wantBold && existingTrigger) {
      existingTrigger.remove();
    }
  }

  // Tab bar — rebuild only if tab set / active tab / labels changed.
  // Guard against active tab drag so we don't destroy the dragged element.
  if (!_isTabDragging) {
    const tabBar = el.querySelector('.win-tabs');
    if (tabBar) {
      const isProjectStrip = activeTab?.type === 'project-detail' && win.projectWindowMode !== 'separate';
      const projectPanelGroupId = isProjectStrip && typeof OrbitProjectTabs !== 'undefined'
        ? (OrbitProjectTabs.panelGroupIdForTab(win.id) || OrbitProjectTabs.getWindowId())
        : null;
      const tabSig = isProjectStrip && typeof OrbitProjectTabs !== 'undefined'
        ? (() => {
          return 'projects:' + projectPanelGroupId + ':' + OrbitProjectTabs.getOrderedProjectTabIds(projectPanelGroupId).map(id => {
            const w = findWindow(id); const meta = w ? _projectDisplayForTab(w) : { name: id, color: '' };
            return id + ':' + meta.name + ':' + meta.color + (id === OrbitProjectTabs.getActiveProjectTabId(projectPanelGroupId) ? '*' : '');
          }).join(',');
        })()
        : win.tabs.map((t, i) => t.id + ':' + t.label + (i === win.activeTab ? '*' : '')).join(',');
      if (projectPanelGroupId) tabBar.dataset.panelGroupId = projectPanelGroupId;
      else delete tabBar.dataset.panelGroupId;
      if (tabBar.dataset.sig !== tabSig) {
        tabBar.classList.toggle('project-tab-strip', isProjectStrip);
        tabBar.innerHTML = isProjectStrip ? _renderProjectTabStrip(win.id) : win.tabs.map((tab, i) => {
          const active = i === win.activeTab;
          return `<div class="win-tab ${active ? 'active' : ''}" draggable="true"
            ondragstart="onTabDragStart(event,'${win.id}','${tab.id}')"
            ondragend="onTabDragEnd(event,'${win.id}','${tab.id}')"
            onclick="event.stopPropagation();setActiveWindowTab('${win.id}',${i})" title="${esc(tab.label)}">
            <span class="truncate" style="max-width:120px;display:inline-block" ${tab.type === 'project-detail' ? '' : 
            `ondblclick="event.stopPropagation();winStartTabRename('${win.id}','${tab.id}')"`}>${esc(tab.label)}</span>
            </div>`;
        }).join('');
        tabBar.dataset.sig = tabSig;
      }
    }
  }
}

function _shouldRenderTaskbar(didStructuralChange) {
  const taskbar = document.getElementById('taskbar');
  return didStructuralChange || !taskbar?.hasChildNodes();
}

function renderAllWindows() {
  if (window._isDragging || window._isResizing) {
    _renderAllWindowsPending = true;
    return;
  }
  _renderAllWindowsPending = false;
  const ws = document.getElementById('workspace');
  if (!ws) return;

  const liveIds = new Set(state.windows.filter(w => !w.minimized).map(w => w.id));
  let didStructuralChange = false;

  // Remove the startup placeholder as soon as we have at least one visible
  // window. Keep it intact until the first successful window render.
  if (liveIds.size > 0) {
    Array.from(ws.children).forEach(node => {
      if (node.classList.contains('orbit-window')) return;
      node.remove();
      didStructuralChange = true;
    });
  }

  // Save tab bar scroll positions before any structural change
  const savedTabScrolls = new Map();
  ws.querySelectorAll('.orbit-window').forEach(winEl => {
    const winId = winEl.id.replace('win-', '');
    const tabBar = winEl.querySelector('.win-tabs');
    if (tabBar?.scrollLeft > 0) savedTabScrolls.set('wt_' + winId, tabBar.scrollLeft);
    const innerBar = winEl.querySelector('.pd-inner-tabs-bar');
    if (innerBar?.scrollLeft > 0) savedTabScrolls.set('pd_' + winId, innerBar.scrollLeft);
  });

  // Step 1: Remove orphaned windows — MUST run before append so dataset.sig
  // on freshly appended nodes is not clobbered.
  ws.querySelectorAll('.orbit-window').forEach(winEl => {
    const winId = winEl.id.replace('win-', '');
    if (!liveIds.has(winId)) {
      _rescueContainersForWindow(winId);
      winEl.remove();
      didStructuralChange = true;
    }
  });

  // Step 2: Patch existing windows in place / append new ones
  for (const win of state.windows) {
    if (win.minimized) continue;
    const existing = document.getElementById('win-' + win.id);
    if (existing) {
      _patchWindowShell(win, existing);
    } else {
      // Defensive: stale Map entries for a re-used winId would dangle inside
      // the new innerHTML; rescue them first so renderWindowElement starts clean.
      _rescueContainersForWindow(win.id);
      ws.appendChild(renderWindowElement(win));
      didStructuralChange = true;
    }
  }

  // A dormant project tab remains mounted but is never allowed to become
  // visible merely because renderAllWindows patched the surrounding shell.
  if (typeof OrbitProjectTabs !== 'undefined') {
    for (const projectWin of state.windows) {
      if (!getActiveProjectDetailTab(projectWin) || projectWin.projectWindowMode === 'separate') continue;
      const panelGroupId = OrbitProjectTabs.panelGroupIdForTab(projectWin.id);
      const activeProjectTabId = panelGroupId ? OrbitProjectTabs.getActiveProjectTabId(panelGroupId) : null;
      const projectEl = document.getElementById('win-' + projectWin.id);
      if (projectEl) projectEl.style.display = !activeProjectTabId || projectWin.id === activeProjectTabId ? '' : 'none';
    }
  }

  // Restore tab bar scroll positions
  savedTabScrolls.forEach((scrollLeft, key) => {
    const prefix = key.substring(0, 3);
    const winId = key.substring(3);
    const winEl = document.getElementById('win-' + winId);
    if (!winEl) return;
    if (prefix === 'wt_') {
      const tabBar = winEl.querySelector('.win-tabs');
      if (tabBar) tabBar.scrollLeft = scrollLeft;
    } else if (prefix === 'pd_') {
      const innerBar = winEl.querySelector('.pd-inner-tabs-bar');
      if (innerBar) innerBar.scrollLeft = scrollLeft;
    }
  });

  // If the active tab is outside the visible scroll area, scroll it into view
  ws.querySelectorAll('.orbit-window').forEach(winEl => {
    const tabBar = winEl.querySelector('.win-tabs');
    if (tabBar) {
      const activeTab = tabBar.querySelector('.win-tab.active');
      if (activeTab) {
        const barRect = tabBar.getBoundingClientRect();
        const tabRect = activeTab.getBoundingClientRect();
        if (tabRect.right > barRect.right) {
          tabBar.scrollLeft += tabRect.right - barRect.right + 8;
        } else if (tabRect.left < barRect.left) {
          tabBar.scrollLeft -= barRect.left - tabRect.left + 8;
        }
      }
    }
  });

  // Keep the expensive panel post-render on the structural fast path. The
  // taskbar also needs one bootstrap render, though: an empty saved window
  // layout has no structural diff, leaving its persistent controls unmounted.
  const shouldRenderTaskbar = _shouldRenderTaskbar(didStructuralChange);
  if (didStructuralChange) {
    postRenderWindows();
  }
  if (shouldRenderTaskbar) {
    renderTaskbar();
  }
}

function renderSingleWindow(winId) {
  if (window.__orbitDebugFloatingWindows) {
    console.log(`[floating-windows] renderSingleWindow winId=${winId}`);
  }

  const win = findWindow(winId);
  const el = document.getElementById('win-' + winId) || document.querySelector(`[data-win-id="${winId}"]`);
  if (!win || !el) {
    renderAllWindows();
    return;
  }

  _patchWindowShell(win, el);

  const body = el.querySelector('.win-body');
  if (!body) {
    renderAllWindows();
    return;
  }

  const prevScrollTop = body.scrollTop;
  const prevScrollLeft = body.scrollLeft;
  _rescueContainersForWindow(winId);
  body.innerHTML = renderTabContent(win);
  body.scrollTop = prevScrollTop;
  body.scrollLeft = prevScrollLeft;

  _postRenderSingleWindow(win, body);
}

function _postRenderSingleWindow(win, body) {
  const tab = win.tabs?.[win.activeTab];
  if (!tab) return;

  if (tab.type === 'project-detail') {
    const contentEl = body.querySelector(`#pd-content-${win.id}`);
    if (contentEl) {
      contentEl._loaded = true;
      ensurePdTabs(tab);
      const instanceId = tab.pdTab || 'completions_1';
      const inst = tab.pdTabs?.find(t => t.instanceId === instanceId);
      const innerTabType = inst ? inst.type : 'completions';
      loadPdContent(win.id, tab.project, innerTabType, contentEl, instanceId);
    }
    const slotCapacity = typeof window !== 'undefined' ? window.OrbitSlotCapacity : null;
    if (slotCapacity && typeof slotCapacity.refreshSlug === 'function' && tab.project) {
      void slotCapacity.refreshSlug(tab.project, { force: true });
    }
    return;
  }

  if (tab.type === 'roadmap' && tab.project && typeof roadmapLoad === 'function') {
    roadmapLoad(win.id, tab.project);
    return;
  }

  const vaultEl = document.getElementById(`vault-panel-${win.id}`);
  if (vaultEl && typeof renderVaultIntoPanel === 'function') {
    renderVaultIntoPanel(vaultEl);
    return;
  }

  const creditsEl = document.getElementById(`credits-panel-${win.id}`);
  if (creditsEl && typeof renderCreditsIntoPanel === 'function') {
    renderCreditsIntoPanel(creditsEl);
    return;
  }

  if (document.getElementById('settings-tokens-list') && typeof loadTokensList === 'function') {
    loadTokensList();
  }

  const globalContextEl = document.getElementById(`global-context-panel-${win.id}`);
  if (globalContextEl && typeof renderGlobalContextIntoPanel === 'function') {
    renderGlobalContextIntoPanel(globalContextEl);
    return;
  }

  const qaPipelineEl = document.getElementById(`qa-pipeline-list-${win.id}`);
  if (qaPipelineEl && typeof qaLoadPipeline === 'function') {
    const pane = document.getElementById('qa-pane-pipeline-' + win.id);
    if (pane && pane.style.display !== 'none') {
      const existing = typeof _qaHistory !== 'undefined' ? _qaHistory.get(win.id) : null;
      const lastLoad = typeof _qaLastLoadTime !== 'undefined' ? (_qaLastLoadTime.get(win.id) || 0) : 0;
      const isStale = Date.now() - lastLoad > 30000;
      if (existing && existing.length > 0 && !isStale && typeof qaRenderPipeline === 'function') qaRenderPipeline(win.id);
      else qaLoadPipeline(win.id);
    }
  }

  const qaScriptsEl = document.getElementById(`qa-scripts-list-${win.id}`);
  if (qaScriptsEl) {
    const pane = document.getElementById('qa-pane-scripts-' + win.id);
    if (pane && pane.style.display !== 'none') {
      if (typeof qaLoadScripts === 'function') qaLoadScripts(win.id);
      if (typeof qaLoadTemplates === 'function') qaLoadTemplates(win.id);
    }
  }

  const filesEl = document.getElementById(`files-panel-${win.id}`);
  if (filesEl && !filesEl._loaded) {
    filesEl._loaded = true;
    const slug = tab.project || state.statuses[0]?.slug;
    const treeEl = document.getElementById('file-tree-' + win.id);
    const viewerEl = document.getElementById('file-viewer-' + win.id);
    if (slug && treeEl && viewerEl && typeof pdFilesLoadTree === 'function') {
      const domId = 'fw_' + win.id;
      treeEl.id = 'pd-file-tree-' + domId;
      viewerEl.id = 'pd-file-viewer-' + domId;
      pdFilesLoadTree(slug, domId, null);
    }
  }
}

function _resolveProjectWindowAccent(win) {
  const activeTab = win.tabs?.[win.activeTab];
  if (activeTab?.type !== 'project-detail' || !activeTab.project) return null;
  const statuses = state.statuses || [];
  if (!statuses.length) {
    return { color: '#6B7280', pending: true, resolved: false };
  }
  const projStatus = statuses.find(s => s.slug === activeTab.project);
  if (!projStatus) {
    return { color: '#6B7280', pending: false, resolved: false };
  }
  if (!projStatus.color) {
    return { color: '#6B7280', pending: true, resolved: false };
  }
  return { color: projStatus.color, pending: false, resolved: true };
}

function renderWindowElement(win) {
  const el = document.createElement('div');
  el.id = 'win-' + win.id;
  el.dataset.winId = win.id;
  el.className = 'orbit-window' + (win.maximized ? ' maximized' : '');
  // Layouts created before #5923 persisted the old below-sidebar range; loadLayout
  // migrates them, and this clamp also protects any malformed persisted window. The
  // rendered value below may still sit in that lower range when the sidebar holds
  // the top layer — that is a display shift, not persisted state.
  if (win.zIndex == null || win.zIndex < WINDOW_Z_MIN || win.zIndex > WINDOW_Z_MAX) {
    win.zIndex = Math.min(WINDOW_Z_MAX, Math.max(WINDOW_Z_MIN, win.zIndex || WINDOW_Z_MIN));
  }
  const activeTab = win.tabs[win.activeTab];
  if (!win.maximized) _clampProjectWindowGeometryToViewport(win, win);
  el.style.cssText = `width:${_formatDeviceAlignedCssPx(win.width)}px;height:${_formatDeviceAlignedCssPx(win.height)}px;z-index:${windowRenderZIndex(win.zIndex)}`;
  applyWindowPosition(el, win);
  el.onpointerdown = () => focusWindow(win.id, { pointerDown: true });

  // Build tab HTML
  const isProjectStrip = activeTab?.type === 'project-detail' && win.projectWindowMode !== 'separate';
  const tabsHtml = isProjectStrip ? _renderProjectTabStrip(win.id) : win.tabs.map((tab, i) => {
    const active = i === win.activeTab;
    const isPd = tab.type === 'project-detail';
    const accentIcon = isPd ? `<span class="pw-tab-accent-icon" aria-hidden="true"></span>` : '';
    return `<div class="win-tab ${active ? 'active' : ''}" draggable="true"
      ondragstart="onTabDragStart(event,'${win.id}','${tab.id}')"
      ondragend="onTabDragEnd(event,'${win.id}','${tab.id}')"
      onclick="event.stopPropagation();setActiveWindowTab('${win.id}',${i})" title="${esc(tab.label)}">
      ${accentIcon}<span class="truncate" style="max-width:120px;display:inline-block" ${isPd ? '' :
      `ondblclick="event.stopPropagation();winStartTabRename('${win.id}','${tab.id}')"`}>${esc(tab.label)}</span>
      </div>`;
  }).join('');

  const contentHtml = renderTabContent(win);
  const titlebarBg = win.color ? `background:${win.color};` : '';
  const titleLabelHtml = win.title ? `<span class="win-title-label" title="${esc(win.title)}">${esc(win.title)}</span>` : '';

  // Active tab determines chrome variant:
  //   - project-detail → Bold shell (cream gradient + 3px accent strip)
  //   - qa-intelligence -> panel-owned chrome inside the body
  //   - everything else -> existing chrome (preserves user-recolored windows)
  let projColorTitlebar = '';
  let projTitlebarClass = '';
  let isBoldShell = false;
  if (activeTab?.type === 'project-detail' && activeTab.project) {
    const projectAccent = _resolveProjectWindowAccent(win);
    if (projectAccent) {
      el.style.setProperty('--accent', projectAccent.color);
      el.style.setProperty('--pw-project-accent', projectAccent.color);
      if (projectAccent.pending) el.setAttribute('data-pending-color', '1');
      else el.removeAttribute('data-pending-color');
    }
    isBoldShell = true;
    el.classList.add('pw-bold');
  } else {
    el.classList.remove('pw-bold');
    el.style.removeProperty('--pw-project-accent');
  }
  const effectiveTitlebarBg = isBoldShell ? '' : (projColorTitlebar || titlebarBg);
  const isQaWindow = activeTab?.type === 'qa-intelligence';
  el.classList.toggle('qa-floating-window', isQaWindow);
  if (isQaWindow && win.color) projTitlebarClass = ' proj-color-titlebar';
  if (!activeTab || activeTab.type !== 'project-detail') el.removeAttribute('data-pending-color');

  // Search/jump affordance — Bold shell only. Calls the project-window palette
  // which lives in dashboard.html (window.openPdPalette).
  const searchTriggerHtml = isBoldShell
    ? `<button class="pw-search-trigger" type="button"
        onclick="event.stopPropagation();if(typeof openPdPalette==='function')openPdPalette('${win.id}')"
        title="Search or jump to a tab (${_pwShortcutLabel('k')})"
        aria-label="Search or jump to a tab">
        <span class="material-symbols-outlined">search</span>
        <span class="pw-search-trigger-label">Search or jump to…</span>
        <span class="pw-search-trigger-kbd"><kbd>${_pwModifierLabel()}</kbd><kbd>K</kbd></span>
      </button>`
    : '';

  const titlebarHtml = isQaWindow ? '' : `
    <div class="win-titlebar${projTitlebarClass}" style="${effectiveTitlebarBg}" onpointerdown="onTitlebarPointerDown(event,'${win.id}')" ondblclick="winTitlebarDblClick(event,'${win.id}')" oncontextmenu="event.preventDefault();winShowColorMenu(event,'${win.id}')">
      ${titleLabelHtml}
      <div class="win-tabs${isProjectStrip ? ' project-tab-strip' : ''}"${isProjectStrip && typeof OrbitProjectTabs !== 'undefined' ? ` data-panel-group-id="${esc(OrbitProjectTabs.panelGroupIdForTab(win.id) || '')}"` : ''} role="${isProjectStrip ? 'tablist' : 'presentation'}" aria-label="${isProjectStrip ? 'Open projects' : 'Window tabs'}"
        ondragover="event.preventDefault();this.classList.add('drag-over')"
        ondragleave="this.classList.remove('drag-over')"
        ondrop="onTabDrop(event,'${win.id}');this.classList.remove('drag-over')">
        ${tabsHtml}
      </div>
      ${searchTriggerHtml}
      <div class="win-controls">
        <button onclick="event.stopPropagation();minimizeWindow('${win.id}')" title="Minimize">
          <span class="material-symbols-outlined" style="font-size:0.9rem">minimize</span>
        </button>
        <button onclick="event.stopPropagation();toggleMaximize('${win.id}')" title="${win.maximized ? 'Restore' : 'Maximize'}">
          <span class="material-symbols-outlined" style="font-size:0.9rem">${win.maximized ? 'filter_none' : 'crop_square'}</span>
        </button>
        <button onpointerdown="event.stopPropagation()" onmousedown="event.stopPropagation()" onclick="event.stopPropagation();closeProjectWindowGroup('${win.id}')" title="Close">
          <span class="material-symbols-outlined" style="font-size:0.9rem">close</span>
        </button>
      </div>
    </div>`;

  el.innerHTML = `
    ${titlebarHtml}
    <div class="win-body">${contentHtml}</div>
    ${win.maximized ? '' : `
    <div class="rh rh-n" onpointerdown="onResizeHandleDown(event,'${win.id}','n')"></div>
    <div class="rh rh-s" onpointerdown="onResizeHandleDown(event,'${win.id}','s')"></div>
    <div class="rh rh-e" onpointerdown="onResizeHandleDown(event,'${win.id}','e')"></div>
    <div class="rh rh-w" onpointerdown="onResizeHandleDown(event,'${win.id}','w')"></div>
    <div class="rh rh-ne" onpointerdown="onResizeHandleDown(event,'${win.id}','ne')"></div>
    <div class="rh rh-nw" onpointerdown="onResizeHandleDown(event,'${win.id}','nw')"></div>
    <div class="rh rh-se" onpointerdown="onResizeHandleDown(event,'${win.id}','se')"></div>
    <div class="rh rh-sw" onpointerdown="onResizeHandleDown(event,'${win.id}','sw')"></div>`}
  `;
  if (window.OrbitRendererLifecycleRegistry) {
    window.OrbitRendererLifecycleRegistry.register(`window:${win.id}`, 'dom-root', el, {
      label: 'floating-window', singletonKey: 'root',
      ownerMeta: { surface: 'floating-window' },
    });
    const activeOwnerTab = win.tabs?.[win.activeTab];
    if (activeOwnerTab) {
      window.OrbitRendererLifecycleRegistry.register(`window:${win.id}:tab:${activeOwnerTab.id}`, 'cached-panel-tree', el.querySelector('.win-body'), {
        label: activeOwnerTab.type || 'panel', singletonKey: 'body',
        ownerMeta: { surface: activeOwnerTab.type || 'panel', windowId: win.id },
      });
    }
  }
  return el;
}

// QA stress test — callable from browser console as window._qaTestWindowRestore()
// Minimizes a window, waits for the animation, restores it, then asserts it is
// visible and on-screen. Logs PASS or FAIL with details.
window._qaTestWindowRestore = async function _qaTestWindowRestore(targetWinId) {
  const ANIM_WAIT = 350; // slightly longer than the 0.2s CSS transition
  const log = (...args) => console.log('[QA:window-restore]', ...args);
  const fail = (msg) => { console.error('[QA:window-restore] FAIL —', msg); return { ok: false, msg }; };

  // Pick a window to test against
  let win = targetWinId ? findWindow(targetWinId) : state.windows[0];
  if (!win) return fail('No windows in state. Open at least one project window first.');
  const winId = win.id;
  log(`Testing window ${winId} ("${win.tabs[win.activeTab]?.label || win.tabs[0]?.label || winId}")`);

  // --- Step 1: Ensure window is not already minimized ---
  if (win.minimized) {
    log('Window already minimized — restoring first so we start from a known state.');
    await restoreWindow(winId);
    await new Promise(r => setTimeout(r, ANIM_WAIT));
    win = findWindow(winId);
    if (!win || win.minimized) return fail('Could not restore pre-minimized window to start test.');
  }

  // --- Step 2: Minimize ---
  log('Minimizing window…');
  minimizeWindow(winId);
  await new Promise(r => setTimeout(r, ANIM_WAIT));

  win = findWindow(winId);
  if (!win) return fail('Window disappeared from state after minimize.');
  if (!win.minimized) return fail('win.minimized is false immediately after minimizeWindow — state not set.');

  const elAfterMinimize = document.getElementById('win-' + winId);
  if (elAfterMinimize && elAfterMinimize.style.display !== 'none') {
    log('WARN: element still in DOM after minimize but display is not none — may rely on animation completing.');
  }

  // --- Step 3: Restore ---
  log('Restoring window…');
  await restoreWindow(winId);
  await new Promise(r => setTimeout(r, ANIM_WAIT));

  // --- Step 4: Assert ---
  win = findWindow(winId);
  if (!win) return fail('Window disappeared from state after restore.');
  if (win.minimized) return fail('win.minimized is still true after restoreWindow.');

  const el = document.getElementById('win-' + winId);
  if (!el) return fail('No DOM element found for window after restore.');

  if (el.style.display === 'none') return fail(`el.style.display is 'none' — window hidden after restore.`);

  if (el.offsetWidth === 0 || el.offsetHeight === 0) {
    return fail(`Window has zero size after restore (offsetWidth=${el.offsetWidth}, offsetHeight=${el.offsetHeight}).`);
  }

  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const onScreen = rect.right > 0 && rect.bottom > 0 && rect.left < vw && rect.top < vh;
  if (!onScreen) {
    return fail(`Window is off-screen after restore. rect=${JSON.stringify({top:rect.top,left:rect.left,right:rect.right,bottom:rect.bottom})} viewport=${vw}x${vh}`);
  }

  const computedVis = window.getComputedStyle(el).visibility;
  if (computedVis === 'hidden') return fail(`Computed visibility is 'hidden' after restore.`);

  const computedOpacity = parseFloat(window.getComputedStyle(el).opacity);
  if (computedOpacity === 0) return fail(`Computed opacity is 0 after restore.`);

  log(`PASS — window is visible. size=${el.offsetWidth}x${el.offsetHeight}, rect top=${Math.round(rect.top)} left=${Math.round(rect.left)}`);
  return { ok: true };
};
