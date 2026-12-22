import { escapeHtml } from '../utils/html.js';

// Phase 7D2b (#5848) — authenticated WSL browser forwarding and typed Preview UI.
(function browserControllerUiModule(global) {
  'use strict';

  const STATUS_ENDPOINT = '/api/browser-controller/v1/status';
  const OPEN_ENDPOINT = '/api/browser-controller/v1/open';
  const ERROR_COPY = Object.freeze({
    browser_unavailable: 'The selected browser isn’t available on this PC.',
    controller_unavailable: 'No compatible browser controller is connected.',
    node_offline: 'The project’s environment is offline.',
    capability_unsupported: 'This project environment can’t create a secure browser preview.',
    routing_conflict: 'The project assignment changed before the preview could open.',
    generation_conflict: 'The server restarted. Refresh its endpoint before opening again.',
    server_stopped: 'The server is stopped.',
    server_unreachable: 'The server is ready in Linux, but this PC can’t reach it.',
    port_collision: 'That local forwarding port is already in use.',
    redirect_blocked: 'The server redirected outside the verified local preview.',
    operation_interrupted: 'The operation was interrupted when the Linux helper restarted.',
    authentication_failed: 'Orbit couldn’t authenticate this browser connection.',
    protocol_incompatible: 'Orbit refused an unsafe browser endpoint.',
  });
  const pending = new Set();
  const statusCache = new Map();
  const opened = new Map();
  let observer = null;

  function key(projectId, serverName) {
    return `${projectId || ''}:${serverName || ''}`;
  }

  function typedMessage(payload) {
    const code = payload?.code || payload?.error?.code;
    return ERROR_COPY[code] || (code
      ? `Browser request failed: ${String(code).replace(/_/g, ' ')}.`
      : ERROR_COPY.controller_unavailable);
  }

  function actionHtml({ projectId, serverName, endpoint } = {}) {
    if (!projectId || !serverName || !endpoint) return '';
    const last = opened.get(key(projectId, serverName));
    return `<span class="browser-open-control" data-browser-open-control>
      <button type="button" class="pw-ghost-btn browser-open-action"
        data-browser-open-action
        onclick="openAuthorizedBrowserPreview(this)"
        data-project-id="${escapeHtml(projectId)}"
        data-server-name="${escapeHtml(serverName)}"
        data-endpoint="${escapeHtml(JSON.stringify(endpoint))}"
        aria-describedby="browser-open-state-${escapeHtml(projectId)}-${escapeHtml(serverName)}"
        disabled>
        <span class="material-symbols-outlined" aria-hidden="true">visibility</span>
        <span data-browser-label>Preview</span>
      </button>
      <span class="browser-open-state" data-browser-state role="status" aria-live="polite">${escapeHtml(last?.openedDisplay || '')}</span>
    </span>`;
  }

  function controls(projectId, root = global.document) {
    const selector = projectId
      ? `[data-browser-open-action][data-project-id="${global.CSS?.escape ? global.CSS.escape(projectId) : projectId}"]`
      : '[data-browser-open-action]';
    return [...(root?.querySelectorAll?.(selector) || [])];
  }

  function renderStatus(button, result) {
    const control = button.closest('[data-browser-open-control]') || button.parentElement;
    const label = button.querySelector('[data-browser-label]');
    const state = control?.querySelector('[data-browser-state]');
    let endpoint = null;
    try { endpoint = JSON.parse(button.dataset.endpoint || 'null'); } catch { /* invalid remains disabled */ }
    const available = result?.status === 'completed'
      && result?.data?.available === true
      && endpoint?.readiness === 'ready';
    button.disabled = !available;
    button.dataset.browserReady = available ? 'true' : 'false';
    if (label) label.textContent = available
      ? `Preview in ${result.data.browserName || 'browser'}`
      : 'Preview';
    if (state && !opened.has(key(button.dataset.projectId, button.dataset.serverName))) {
      state.textContent = endpoint?.readiness === 'stopped'
        ? ERROR_COPY.server_stopped
        : (available ? '' : typedMessage(result));
      if (!available) state.dataset.errorCode = result?.code || result?.error?.code || 'controller_unavailable';
      else delete state.dataset.errorCode;
    }
  }

  async function refresh(projectId, {
    fetchImpl = global.fetch?.bind(global),
    root = global.document,
    force = false,
  } = {}) {
    if (!projectId || typeof fetchImpl !== 'function') return null;
    let result = force ? null : statusCache.get(projectId);
    if (!result) {
      try {
        const response = await fetchImpl(`${STATUS_ENDPOINT}?projectId=${encodeURIComponent(projectId)}`);
        result = await response.json().catch(() => ({
          status: 'failed',
          code: 'controller_unavailable',
          error: { code: 'controller_unavailable' },
        }));
      } catch {
        result = {
          status: 'failed',
          code: 'controller_unavailable',
          error: { code: 'controller_unavailable' },
        };
      }
      statusCache.set(projectId, result);
    }
    for (const button of controls(projectId, root)) renderStatus(button, result);
    return result;
  }

  async function openFromElement(button, {
    fetchImpl = global.fetch?.bind(global),
    pinnedLocalPort = null,
  } = {}) {
    if (!button || typeof fetchImpl !== 'function') return null;
    const projectId = button.dataset.projectId;
    const serverName = button.dataset.serverName;
    const activation = key(projectId, serverName);
    if (pending.has(activation)) return null;
    let endpoint;
    try { endpoint = JSON.parse(button.dataset.endpoint || 'null'); } catch { endpoint = null; }
    if (!endpoint) return null;
    pending.add(activation);
    const control = button.closest('[data-browser-open-control]') || button.parentElement;
    const state = control?.querySelector('[data-browser-state]');
    const label = button.querySelector('[data-browser-label]');
    const priorLabel = label?.textContent || 'Preview';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (label) label.textContent = 'Opening…';
    if (state) {
      state.textContent = '';
      delete state.dataset.errorCode;
    }
    try {
      const response = await fetchImpl(OPEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          serverName,
          endpoint,
          ...(pinnedLocalPort ? { localPort: Number(pinnedLocalPort) } : {}),
        }),
      });
      const result = await response.json().catch(() => ({
        status: 'failed',
        code: 'controller_unavailable',
        error: { code: 'controller_unavailable' },
      }));
      if (!response.ok || result?.status !== 'completed') {
        if (state) {
          state.textContent = typedMessage(result);
          state.dataset.errorCode = result?.code || result?.error?.code || 'controller_unavailable';
        }
        if (result?.code === 'generation_conflict') {
          statusCache.delete(projectId);
          global.document?.dispatchEvent?.(new global.CustomEvent('orbit:browser-endpoint-stale', {
            detail: { projectId, serverName, code: result.code },
          }));
        }
        return result;
      }
      opened.set(activation, result.data);
      if (state) state.textContent = result.data.openedDisplay || 'Opened on this PC.';
      global.document?.dispatchEvent?.(new global.CustomEvent('orbit:browser-opened', {
        detail: {
          projectId,
          serverName,
          authorityPort: result.data?.endpoint?.authorityPort,
          localForwardingPort: result.data?.localForwardingPort,
        },
      }));
      return result;
    } catch {
      const result = {
        status: 'failed',
        code: 'controller_unavailable',
        error: { code: 'controller_unavailable' },
      };
      if (state) {
        state.textContent = typedMessage(result);
        state.dataset.errorCode = result.code;
      }
      return result;
    } finally {
      pending.delete(activation);
      button.removeAttribute('aria-busy');
      button.disabled = button.dataset.browserReady !== 'true';
      if (label) label.textContent = priorLabel;
      button.focus({ preventScroll: true });
    }
  }

  function hydrate(root = global.document) {
    const projects = new Set(controls(null, root).map((button) => button.dataset.projectId).filter(Boolean));
    return Promise.all([...projects].map((projectId) => refresh(projectId, { root })));
  }

  function installObserver() {
    if (observer || !global.MutationObserver || !global.document?.documentElement) return;
    observer = new global.MutationObserver((mutations) => {
      if (!mutations.some((entry) => [...entry.addedNodes].some((node) => (
        node?.nodeType === 1
        && (node.matches?.('[data-browser-open-action]') || node.querySelector?.('[data-browser-open-action]'))
      )))) return;
      void hydrate();
    });
    observer.observe(global.document.documentElement, { childList: true, subtree: true });
  }

  function installStyles() {
    if (!global.document?.head || global.document.getElementById('browser-controller-ui-styles')) return;
    const style = global.document.createElement('style');
    style.id = 'browser-controller-ui-styles';
    style.textContent = `
      .browser-open-control{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
      .browser-open-action:focus-visible{outline:2px solid var(--md-primary,#8d4b00);outline-offset:2px}
      .browser-open-state{font-size:10px;color:var(--pw-text-dim,#6b625b);max-width:280px}
      .browser-open-state[data-error-code]{color:var(--md-error,var(--theme-longtail-b5ef5c95aa))}
      @media (max-width:600px){
        .browser-open-control{width:100%}
        .browser-open-action{min-height:36px}
        .browser-open-state{flex-basis:100%;max-width:100%;white-space:normal}
      }`;
    global.document.head.appendChild(style);
  }

  global.BrowserControllerUI = Object.freeze({
    ERROR_COPY,
    actionHtml,
    hydrate,
    openFromElement,
    refresh,
    typedMessage,
    _opened: opened,
    _pending: pending,
    _statusCache: statusCache,
  });
  global.openAuthorizedBrowserPreview = (button) => openFromElement(button);
  installStyles();
  installObserver();
  if (global.document?.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', () => void hydrate(), { once: true });
  } else {
    void hydrate();
  }
})(window);
