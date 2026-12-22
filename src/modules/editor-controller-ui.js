import { escapeHtml } from '../utils/html.js';

// Phase 7D1 (#5829) — authorized WSL editor actions for Files, diagnostics, and Git.
(function editorControllerUiModule(global) {
  'use strict';

  const STATUS_ENDPOINT = '/api/editor-controller/v1/status';
  const OPEN_ENDPOINT = '/api/editor-controller/v1/open';
  const ERROR_COPY = Object.freeze({
    editor_unavailable: 'The selected editor isn’t available on this PC.',
    controller_unavailable: 'No compatible controller is connected.',
    node_offline: 'The project’s environment is offline.',
    capability_unsupported: 'This project environment can’t open files in the selected editor.',
    routing_conflict: 'The project assignment changed before the file could open.',
    authorization_invalid: 'Orbit refused an invalid editor authorization.',
    authorization_expired: 'The editor authorization expired. Try opening the file again.',
    authorization_consumed: 'That editor authorization was already used.',
    path_invalid: 'Orbit refused an invalid file location.',
    path_outside_project: 'Orbit refused a file outside the registered project.',
    file_unavailable: 'The requested file isn’t available.',
  });
  const pending = new Set();
  const statusCache = new Map();
  let observer = null;

  function typedMessage(payload) {
    const code = payload?.code || payload?.error?.code;
    return ERROR_COPY[code] || (code ? `Editor request failed: ${String(code).replace(/_/g, ' ')}.` : ERROR_COPY.controller_unavailable);
  }

  function actionHtml({
    projectId,
    relativePath,
    line = 1,
    column = 1,
    surface = 'files',
    compact = false,
  } = {}) {
    if (!projectId || !relativePath) return '';
    return `<span class="editor-open-control${compact ? ' is-compact' : ''}" data-editor-open-control>
      <button type="button" class="editor-open-action" data-editor-open-action
        data-project-id="${escapeHtml(projectId)}"
        data-relative-path="${escapeHtml(relativePath)}"
        data-line="${Math.max(1, Number(line) || 1)}"
        data-column="${Math.max(1, Number(column) || 1)}"
        data-surface="${escapeHtml(surface)}"
        aria-describedby="editor-open-state-${escapeHtml(projectId)}"
        disabled>
        <span class="material-symbols-outlined" aria-hidden="true">open_in_new</span>
        <span data-editor-label>Open in editor</span>
      </button>
      <span class="editor-open-owner" data-editor-owner aria-hidden="true"></span>
      <span class="editor-open-state" data-editor-state role="status" aria-live="polite"></span>
    </span>`;
  }

  function diagnosticActionHtml({ projectStatus, diagnostic } = {}) {
    if (!diagnostic?.relativePath
      || projectStatus?.platform !== 'linux'
      || projectStatus?.environment !== 'wsl2') return '';
    return actionHtml({
      projectId: projectStatus.projectId,
      relativePath: diagnostic.relativePath,
      line: diagnostic.line,
      column: diagnostic.column,
      surface: 'diagnostics',
      compact: true,
    });
  }

  function controls(projectId, root = global.document) {
    const selector = projectId
      ? `[data-editor-open-action][data-project-id="${global.CSS?.escape ? global.CSS.escape(projectId) : projectId}"]`
      : '[data-editor-open-action]';
    return [...(root?.querySelectorAll?.(selector) || [])];
  }

  function renderStatus(button, result) {
    const control = button.closest('[data-editor-open-control]') || button.parentElement;
    const label = button.querySelector('[data-editor-label]');
    const owner = control?.querySelector('[data-editor-owner]');
    const state = control?.querySelector('[data-editor-state]');
    const available = result?.status === 'completed' && result?.data?.available === true;
    button.disabled = !available;
    if (label) label.textContent = available ? `Open in ${result.data.editorName}` : 'Open in editor';
    if (owner) {
      owner.textContent = available
        ? `${result.data.editorName} · ${result.data.authorityLabel || 'Linux environment'}`
        : '';
      owner.setAttribute('aria-hidden', available ? 'false' : 'true');
    }
    if (state) {
      state.textContent = available ? '' : typedMessage(result);
      if (!available && result?.code) state.dataset.errorCode = result.code;
      else delete state?.dataset?.errorCode;
    }
    button.dataset.editorReady = available ? 'true' : 'false';
  }

  async function refresh(projectId, {
    fetchImpl = global.fetch?.bind(global),
    root = global.document,
    force = false,
  } = {}) {
    if (!projectId || typeof fetchImpl !== 'function') return null;
    let result = !force ? statusCache.get(projectId) : null;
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

  async function openFromElement(button, { fetchImpl = global.fetch?.bind(global) } = {}) {
    if (!button || typeof fetchImpl !== 'function') return null;
    const projectId = button.dataset.projectId;
    const relativePath = button.dataset.relativePath;
    const key = `${projectId}:${relativePath}`;
    if (pending.has(key)) return null;
    pending.add(key);
    const control = button.closest('[data-editor-open-control]') || button.parentElement;
    const state = control?.querySelector('[data-editor-state]');
    const label = button.querySelector('[data-editor-label]');
    const priorLabel = label?.textContent || 'Open in editor';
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
          relativePath,
          line: Math.max(1, Number(button.dataset.line) || 1),
          column: Math.max(1, Number(button.dataset.column) || 1),
          surface: button.dataset.surface || 'files',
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
        global.document?.dispatchEvent?.(new global.CustomEvent('orbit:editor-open-failed', {
          detail: {
            projectId,
            surface: button.dataset.surface || 'files',
            code: result?.code || result?.error?.code || 'controller_unavailable',
            message: typedMessage(result),
          },
        }));
        return result;
      }
      if (state) state.textContent = `Opened in ${result.data?.editorName || 'the selected editor'}.`;
      global.document?.dispatchEvent?.(new global.CustomEvent('orbit:editor-opened', {
        detail: { projectId, surface: button.dataset.surface || 'files' },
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
      pending.delete(key);
      button.removeAttribute('aria-busy');
      button.disabled = button.dataset.editorReady !== 'true';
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
        && (node.matches?.('[data-editor-open-action]') || node.querySelector?.('[data-editor-open-action]'))
      )))) return;
      void hydrate();
    });
    observer.observe(global.document.documentElement, { childList: true, subtree: true });
  }

  function installStyles() {
    if (!global.document?.head || global.document.getElementById('editor-controller-ui-styles')) return;
    const style = global.document.createElement('style');
    style.id = 'editor-controller-ui-styles';
    style.textContent = `
      .editor-open-control{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
      .editor-open-action{display:inline-flex;align-items:center;gap:4px;border:1px solid rgba(141,75,0,.24);border-radius:7px;background:rgba(255,255,255,.55);color:var(--md-primary,#8d4b00);padding:4px 8px;font:600 11px/1.2 inherit;cursor:pointer}
      .editor-open-action .material-symbols-outlined{font-size:14px}
      .editor-open-action:disabled{cursor:not-allowed;opacity:.48}
      .editor-open-action:focus-visible{outline:2px solid var(--md-primary,#8d4b00);outline-offset:2px}
      .editor-open-owner{font-size:10px;color:var(--theme-ink-variant-a58);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .editor-open-state{font-size:10px;color:var(--md-error,var(--theme-longtail-b5ef5c95aa));flex-basis:100%}
      .editor-open-control.is-compact .editor-open-owner{display:none}
      @media (max-width:600px){
        .editor-open-control{max-width:100%}
        .editor-open-owner{flex-basis:100%;white-space:normal}
        .editor-open-action{min-height:34px}
      }`;
    global.document.head.appendChild(style);
  }

  global.EditorControllerUI = Object.freeze({
    ERROR_COPY,
    actionHtml,
    diagnosticActionHtml,
    hydrate,
    openFromElement,
    refresh,
    typedMessage,
    _pending: pending,
    _statusCache: statusCache,
  });
  global.openAuthorizedEditor = (button) => openFromElement(button);
  installStyles();
  installObserver();
  if (global.document?.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', () => void hydrate(), { once: true });
  } else {
    void hydrate();
  }
})(window);
