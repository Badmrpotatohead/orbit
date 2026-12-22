// #8380 — The Triage site runs in a separate, sandboxed Electron view. This
// renderer owns only Orbit chrome and view geometry; it never handles cookies.
(function () {
  let active = false;
  let state = {};
  let resizeObserver;
  let blockerObserver;
  let modalObserver;
  let unsubscribe;
  let syncQueued = false;
  let nativeVisible = false;
  let lastBounds;
  let showFailed = false;

  const byId = (id) => document.getElementById(id);
  const bridge = () => window.orbit?.triage;
  const blockers = ['drawer-backdrop', 'apd-backdrop', 'global-browser-overlay'];

  function modalIsVisible(node) {
    if (node.id === 'all-projects-drawer') return false; // its backdrop owns this state
    for (let current = node; current && current !== document.documentElement; current = current.parentElement) {
      if (current.hidden || current.classList?.contains('hidden') || current.getAttribute?.('aria-hidden') === 'true') return false;
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  }

  function blocked() {
    if (document.hidden) return true;
    return blockers.some((id) => {
      const el = byId(id);
      if (!el) return false;
      return el.classList.contains('visible') || el.classList.contains('open');
    }) || Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], #modal, [id$="-modal"], [id$="-modal-overlay"], .mt-modal-overlay')).some(modalIsVisible);
  }

  function hideNative() {
    if (!nativeVisible) return;
    nativeVisible = false;
    lastBounds = undefined;
    try { void bridge()?.hide?.(); } catch (error) { console.warn('[triage-mode] hide failed', error); }
  }

  function syncView() {
    if (!active || blocked() || !bridge()?.show || showFailed) return hideNative();
    // #8402: reserve the right rail's destination even while it slides in.
    // Its transformed rect alone would let the native view cover the panel.
    const panel = byId('triage-mode-panel');
    const rail = byId('right-panel-overlay');
    const panelRect = panel?.getBoundingClientRect();
    if (panelRect) {
      let right = panelRect.right;
      if (rail) {
        const railRect = rail.getBoundingClientRect();
        if (rail.classList.contains('open')) {
          right = Math.min(right, innerWidth - (parseFloat(getComputedStyle(rail).right) || 0) - rail.offsetWidth);
        } else if (railRect.width > 0 && railRect.left < innerWidth) {
          right = Math.min(right, railRect.left);
        }
      }
      const available = `${Math.max(0, Math.floor(right - panelRect.left))}px`;
      if (panel.style.getPropertyValue('--triage-available-width') !== available) panel.style.setProperty('--triage-available-width', available);
    }
    const rect = byId('triage-mode-view')?.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) return hideNative();
    const bounds = {
      x: Math.round(rect.left), y: Math.round(rect.top),
      width: Math.round(rect.width), height: Math.round(rect.height),
    };
    if (nativeVisible && lastBounds && Object.keys(bounds).every((key) => bounds[key] === lastBounds[key])) return;
    nativeVisible = true;
    lastBounds = bounds;
    Promise.resolve(bridge().show(bounds)).catch((error) => {
      nativeVisible = false;
      lastBounds = undefined;
      showFailed = true;
      state = { ...state, error: 'Triage could not open.', message: String(error?.message || error) };
      renderState();
    });
  }

  function queueSync() {
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(() => { syncQueued = false; syncView(); });
  }

  function renderState() {
    const status = byId('triage-mode-status');
    const error = byId('triage-mode-error');
    if (status) status.textContent = state.loading ? 'Loading Triage…' : state.error ? 'Connection issue' : 'Triage';
    if (error) {
      error.hidden = !state.error;
      error.querySelector('[data-triage-error-text]').textContent = state.message || state.error || '';
    }
    for (const action of ['back', 'forward']) {
      const button = byId(`triage-mode-${action}`);
      if (button) button.disabled = !bridge() || !(action === 'back' ? state.canGoBack : state.canGoForward);
    }
    for (const id of ['triage-mode-inbox', 'triage-mode-reload', 'triage-mode-connect']) {
      const button = byId(id);
      if (button) button.disabled = !bridge();
    }
    const view = byId('triage-mode-view');
    if (view) view.hidden = !bridge();
    const unavailable = byId('triage-mode-unavailable');
    if (unavailable) unavailable.hidden = Boolean(bridge());
    queueSync();
  }

  function mount() {
    const panel = byId('triage-mode-panel');
    if (!panel || panel.dataset.triageMounted) return;
    panel.dataset.triageMounted = 'true';
    panel.innerHTML = `<div class="triage-mode-shell">
      <header class="triage-mode-toolbar">
        <span class="material-symbols-outlined triage-mode-mark" aria-hidden="true">inbox</span>
        <div class="triage-mode-identity"><strong>Triage</strong><span id="triage-mode-status" role="status">Triage</span></div>
        <div class="triage-mode-actions" aria-label="Triage navigation">
          <button type="button" id="triage-mode-inbox" data-triage-action="inbox" title="Inbox"><span class="material-symbols-outlined" aria-hidden="true">inbox</span><span>Inbox</span></button>
          <button type="button" id="triage-mode-back" data-triage-action="back" title="Back" aria-label="Back" disabled><span class="material-symbols-outlined" aria-hidden="true">arrow_back</span></button>
          <button type="button" id="triage-mode-forward" data-triage-action="forward" title="Forward" aria-label="Forward" disabled><span class="material-symbols-outlined" aria-hidden="true">arrow_forward</span></button>
          <button type="button" id="triage-mode-reload" data-triage-action="reload" title="Reload" aria-label="Reload"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></button>
          <button type="button" id="triage-mode-connection" data-triage-action="connection" title="Orbit connection">Orbit connection</button>
          <button type="button" id="triage-mode-connect" data-triage-action="connect" title="Sign in through your browser">Connect Triage</button>
        </div>
      </header>
      <div id="triage-mode-error" class="triage-mode-error" role="alert" hidden><span data-triage-error-text></span><button type="button" data-triage-action="reload">Retry</button></div>
      <div id="triage-mode-view" class="triage-mode-view" aria-label="Triage inbox"></div>
      <div id="triage-mode-unavailable" class="triage-mode-empty" hidden><span class="material-symbols-outlined" aria-hidden="true">desktop_windows</span><h2>Triage is available in Orbit desktop</h2><p>Open Orbit desktop to review reports, request fixes, track progress, and reply.</p></div>
    </div>`;
    panel.addEventListener('click', (event) => {
      const action = event.target.closest('[data-triage-action]')?.dataset.triageAction;
      if (!action) return;
      if (action === 'connection') {
        if (typeof openPluginTray === 'function') openPluginTray('orbit-triage');
        else { state = { ...state, error: 'Orbit connection panel is unavailable.' }; renderState(); }
        return;
      }
      if (['inbox', 'back', 'forward', 'reload', 'connect'].includes(action)) {
        if (action === 'reload' && showFailed) { showFailed = false; queueSync(); }
        navigate({ action });
      }
    });
    resizeObserver = new ResizeObserver(queueSync);
    resizeObserver.observe(byId('triage-mode-view'));
    const rightRail = byId('right-panel-overlay');
    if (rightRail) {
      resizeObserver.observe(rightRail);
      rightRail.addEventListener('transitionend', queueSync);
    }
    blockerObserver = new MutationObserver(queueSync);
    for (const id of [...blockers, 'right-panel-overlay']) {
      const el = byId(id);
      if (el) blockerObserver.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    }
    window.addEventListener('resize', queueSync);
    window.addEventListener('scroll', queueSync, true);
    document.addEventListener('visibilitychange', queueSync);
    window.addEventListener('focus', queueSync);
  }

  function observeModals() {
    if (modalObserver) return;
    modalObserver = new MutationObserver(queueSync);
    modalObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'] });
  }

  function navigate(options) {
    Promise.resolve(bridge()?.navigate?.(options)).catch((error) => {
      state = { ...state, error: 'Triage navigation failed.', message: String(error?.message || error) };
      renderState();
    });
  }

  function enterTriageMode() {
    if (!byId('triage-mode-panel')) return;
    globalThis.showMissionControlMode?.();
    mount();
    active = true;
    observeModals();
    window._triageModeActive = true;
    byId('triage-mode-panel').classList.add('active');
    document.querySelector('.canvas-zone')?.style.setProperty('display', 'none');
    document.querySelectorAll('.coord-mode-btn').forEach((button) => button.classList.remove('active'));
    byId('coord-mode-btn-triage')?.classList.add('active');
    localStorage.setItem('orbit-top-mode', 'triage');
    if (bridge()?.onState && !unsubscribe) unsubscribe = bridge().onState((next) => { state = next || {}; renderState(); });
    Promise.resolve(bridge()?.getState?.()).then((next) => { if (next) { state = next; renderState(); } }).catch(() => {});
    renderState();
  }

  function exitTriageMode({ preserveCanvas = false } = {}) {
    if (!active) return;
    active = false;
    modalObserver?.disconnect();
    modalObserver = undefined;
    window._triageModeActive = false;
    hideNative();
    byId('triage-mode-panel')?.classList.remove('active');
    byId('coord-mode-btn-triage')?.classList.remove('active');
    if (!preserveCanvas) {
      document.querySelector('.canvas-zone')?.style.removeProperty('display');
      byId('coord-mode-btn-mc')?.classList.add('active');
      localStorage.setItem('orbit-top-mode', 'mission-control');
    }
  }

  Object.assign(window, { enterTriageMode, exitTriageMode });
})();
