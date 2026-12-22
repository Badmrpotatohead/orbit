// Auto-extracted from src/dashboard.html (Orbit #849)
// Modals & overlays: generic modal helpers, cancel/confirm dialogs,
// save-to-docs modal, new-prompt modal, onboarding overlay, login screen.
// Classic <script> function declarations — share document-level scope with
// the inline <script> in dashboard.html. Modal-specific content builders
// (project settings, vault, agent setup, save modal, context file viewer)
// remain in dashboard.html for now; this module is the open/close/confirm
// primitive layer.
//
// Constraints preserved (per Orbit #829):
// - All z-index values remain hardcoded in the DOM / inline styles.
// - ESC handler scoping remains owned by dashboard.html.

// Native confirmation dialogs and asynchronous modal callbacks retain the
// workspace that was visible when they opened. A switch invalidates approval.
(function bindNativeWorkspaceConfirmation() {
  const nativeConfirm = window.confirm?.bind(window);
  if (!nativeConfirm) return;
  window.confirm = (message) => {
    const workspace = window.OrbitSelectedWorkspace;
    const bound = workspace?.capture();
    if (bound?.generation > 0) return false;
    const label = bound?.nodeId ? `Workspace: ${bound.nodeLabel}\n\n` : '';
    const confirmed = nativeConfirm(label + String(message));
    return confirmed && (!bound || workspace.isCurrent(bound));
  };
}());

// ── Login screen ──────────────────────────────────────────────
var _localAutoAuthInterval = null;
var _localAutoAuthPausedForMissing = false;
var _localAutoAuthResumeBound = false;

function _pauseLocalAutoAuthForMissingSecret() {
  _localAutoAuthPausedForMissing = true;
  if (_localAutoAuthInterval) {
    clearInterval(_localAutoAuthInterval);
    _localAutoAuthInterval = null;
  }
}

// Resume uses two events that already exist. `vault-changed` is the SSE event
// published by vault writes and by Sivants sign-in (POST /vault/:service,
// /api/sivants/save-token, /api/sivants/manual-token). `sivants:auth-complete`
// is the Electron sign-in event exposed as orbit.sivants.onAuthComplete.
function _resumeLocalAutoAuthCheck() {
  if (!_localAutoAuthPausedForMissing) return;
  const ls = document.getElementById('login-screen');
  if (!ls || ls.style.display !== 'flex') return;
  _localAutoAuthPausedForMissing = false;
  startLocalAutoAuthCheck();
}

function _bindLocalAutoAuthResume() {
  if (_localAutoAuthResumeBound) return;
  _localAutoAuthResumeBound = true;
  if (typeof _sseRouter !== 'undefined' && typeof _sseRouter.on === 'function') {
    _sseRouter.on('vault-changed', _resumeLocalAutoAuthCheck);
  }
  if (typeof window.orbit?.sivants?.onAuthComplete === 'function') {
    window.orbit.sivants.onAuthComplete((data) => {
      if (data && data.success === false) return;
      _resumeLocalAutoAuthCheck();
    });
  }
}

async function _localAutoAuthReadVaultToken(fetchFn, service) {
  const response = await fetchFn('/vault/' + service);
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (response.ok) return { token: body?.key || null, missing: !body?.key };
  if (response.status === 404 || body?.code === 'VAULT_NOT_FOUND') return { token: null, missing: true };
  return { token: null, missing: false };
}

function startLocalAutoAuthCheck() {
  if (_localAutoAuthInterval || _localAutoAuthPausedForMissing) return;
  const isLocal = (typeof _isLocalLoopbackHost === 'function' && _isLocalLoopbackHost(window.location.hostname)) || 
                  !!window.orbit?.isElectron;
  if (!isLocal) return;
  _bindLocalAutoAuthResume();

  _localAutoAuthInterval = setInterval(async () => {
    const ls = document.getElementById('login-screen');
    if (!ls || ls.style.display !== 'flex') {
      clearInterval(_localAutoAuthInterval);
      _localAutoAuthInterval = null;
      return;
    }

    try {
      let token = null;
      if (window.orbit?.disk?.getVaultSecret) {
        token = await window.orbit.disk.getVaultSecret('sivants-jwt') || await window.orbit.disk.getVaultSecret('sivants-api-key');
      }
      let sawMissing = false;
      if (!token) {
        const fetchFn = typeof _origFetch === 'function' ? _origFetch : window.fetch;
        const jwt = await _localAutoAuthReadVaultToken(fetchFn, 'sivants-jwt');
        token = jwt.token;
        if (!token) {
          const apiKey = await _localAutoAuthReadVaultToken(fetchFn, 'sivants-api-key');
          token = apiKey.token;
          sawMissing = !token && jwt.missing && apiKey.missing;
        }
      }

      if (token) {
        const fetchFn = typeof _origFetch === 'function' ? _origFetch : window.fetch;
        const valResp = await fetchFn('/api/auth/validate-token', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (valResp.ok) {
          clearInterval(_localAutoAuthInterval);
          _localAutoAuthInterval = null;
          if (typeof storeToken === 'function') storeToken(token, true);
          if (typeof init === 'function') await init();
          hideLoginScreen();
        }
      } else if (sawMissing) {
        _pauseLocalAutoAuthForMissingSecret();
      }
    } catch (err) {
      // ignore
    }
  }, 2000);
}

function showLoginScreen() {
  if (document.body?.classList.contains('is-web-tunnel')) {
    if (typeof showToast === 'function' && typeof _loginBootstrapError === 'string' && _loginBootstrapError) {
      showToast(_loginBootstrapError, 'error');
    }
    return;
  }
  // Defense in depth: callers outside the global fetch wrapper must not be
  // able to put Electron or a direct loopback browser behind the remote token
  // gate. Local authorization failures are surfaced without replacing the UI.
  if (typeof globalThis._isLocalAuthBypassSession === 'function' && globalThis._isLocalAuthBypassSession()) {
    const ls = document.getElementById('login-screen');
    if (ls) ls.style.display = 'none';
    const shell = document.querySelector('.has-shell');
    if (shell) shell.style.display = '';
    const titlebar = document.getElementById('electron-titlebar');
    if (titlebar) titlebar.style.display = '';
    return;
  }
  const ls = document.getElementById('login-screen');
  if (ls) ls.style.display = 'flex';
  const input = document.getElementById('login-token-input');
  if (input) input.value = getStoredToken() || '';
  // Hide main app
  const shell = document.querySelector('.has-shell');
  if (shell) shell.style.display = 'none';
  const titlebar = document.getElementById('electron-titlebar');
  if (titlebar) titlebar.style.display = 'none';

  startLocalAutoAuthCheck();
}

function hideLoginScreen() {
  if (document.body?.classList.contains('is-web-tunnel')) return;
  const ls = document.getElementById('login-screen');
  if (ls) ls.style.display = 'none';
  const shell = document.querySelector('.has-shell');
  if (shell) shell.style.display = '';
  const titlebar = document.getElementById('electron-titlebar');
  if (titlebar && window.orbit?.isElectron) titlebar.classList.remove('hidden');
}

// ── New prompt modal ──────────────────────────────────────────
function openNewPromptModal() {
  const modal = document.getElementById('new-prompt-modal');
  if (!modal) return;
  window._npWorkspaceBinding = window.OrbitSelectedWorkspace?.capture() || null;
  const heading = modal.querySelector('h3');
  if (heading) heading.textContent = window._npWorkspaceBinding?.nodeId
    ? `New Prompt — ${window._npWorkspaceBinding.nodeLabel}` : 'New Prompt';
  // Populate projects
  const projSel = document.getElementById('np-project');
  const projects = (state.statuses || []).map(s => s.slug).filter(Boolean);
  projSel.innerHTML = projects.map(p => `<option value="${p}">${p}</option>`).join('')
    || '<option value="">(no projects)</option>';
  if (projSel) {
    projSel.dataset.npManuallySet = '';
    projSel.dataset.npAutoDetected = '';
  }
  // Preselect current node/project filter if applicable
  const currentFilter = window._rpCurrentProjectFilter || null;
  if (currentFilter && projects.includes(currentFilter)) projSel.value = currentFilter;
  // Populate model dropdown
  const modelSel = document.getElementById('np-model');
  const models = _npAllModels();
  modelSel.innerHTML = '<option value="">Use complexity tier</option>' + models.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
  // Reset fields
  document.getElementById('np-content').value = '';
  document.getElementById('np-complexity').value = 'medium';
  window._npAgentReviewTier = null; // #8479 — a reopened form starts from its tier's default
  document.getElementById('np-depends-on').value = '';
  const errEl = document.getElementById('np-error');
  errEl.classList.add('hidden'); errEl.textContent = '';
  npSyncModelToTier();
  // #1782 — Reset Run-In target. Default Live unless caller pre-armed sandbox
  // (openNewPromptModalForSandbox sets window._npDefaultTarget). Disable the
  // Sandbox option when no sandbox sidecar is running, so the radio can't pick
  // an unreachable target.
  const sandboxRunning = !!(window._sandboxServerLastStatus && window._sandboxServerLastStatus.running);
  const liveRadio    = document.querySelector('input[name="np-target"][value="live"]');
  const sandboxRadio = document.querySelector('input[name="np-target"][value="sandbox"]');
  const sandboxLabel = document.getElementById('np-target-sandbox-label');
  const sandboxPort  = document.getElementById('np-target-sandbox-port');
  const targetHint   = document.getElementById('np-target-hint');
  const wantSandbox  = window._npDefaultTarget === 'sandbox' && sandboxRunning;
  window._npDefaultTarget = null;
  if (sandboxPort) sandboxPort.textContent = `port ${window._sandboxServerLastStatus?.port || 4857}`;
  if (liveRadio && sandboxRadio && sandboxLabel) {
    sandboxRadio.disabled = !sandboxRunning;
    sandboxLabel.style.opacity = sandboxRunning ? '1' : '0.45';
    sandboxLabel.style.cursor = sandboxRunning ? 'pointer' : 'not-allowed';
    if (wantSandbox) { sandboxRadio.checked = true; }
    else { liveRadio.checked = true; }
  }
  if (targetHint) targetHint.classList.toggle('hidden', sandboxRunning);
  // #3434 — DB sandbox-session binding. openNewPromptModalForSandboxSession
  // pre-arms window._npPendingSandboxSession; consume it into the active binding
  // so submitNewPrompt routes to /api/sandbox/sessions/:id/prompt. A plain open
  // clears any prior binding (back to the live/legacy path).
  const pendingSession = window._npPendingSandboxSession || null;
  window._npPendingSandboxSession = null;
  window._npSandboxSessionBinding = pendingSession;
  if (pendingSession && projSel && [...projSel.options].some(o => o.value === pendingSession.project)) {
    projSel.value = pendingSession.project;
  }
  if (typeof renderNpSandboxSessionBinding === 'function') renderNpSandboxSessionBinding();
  if (typeof _npClearCoordinatorAmbiguityState === 'function') _npClearCoordinatorAmbiguityState();
  // Show
  modal.classList.remove('hidden');
  // #8590 — scorecard line and benchmark offer under the model picker (inform only).
  if (window.OrbitScorecardSurfaces) window.OrbitScorecardSurfaces.onPromptModalOpen();
  setTimeout(() => document.getElementById('np-content')?.focus(), 30);
}
function closeNewPromptModal() {
  window._npWorkspaceBinding = null;
  if (typeof _npClearCoordinatorAmbiguityState === 'function') _npClearCoordinatorAmbiguityState();
  document.getElementById('new-prompt-modal')?.classList.add('hidden');
}

// ── Generic modal (openModal / closeModal / copy) ─────────────
function openModal(title, bodyHtml, rawText, showCopy, options = {}) {
  state.modalContent = rawText || '';
  window._modalDismissLocked = !!options.lockDismiss;
  const workspace = window.OrbitSelectedWorkspace?.capture();
  document.getElementById('modal-title').textContent = workspace?.nodeId
    ? `${title} — ${workspace.nodeLabel}` : title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  const copyBtn = document.getElementById('modal-copy-btn');
  if (showCopy) copyBtn.classList.replace('hidden', 'flex');
  else copyBtn.classList.replace('flex', 'hidden');
  document.getElementById('modal-copy-label').textContent = 'Copy';
  const overlay = document.getElementById('modal');
  overlay.classList.replace('hidden', 'flex');
  document.body.style.overflow = 'hidden';
  if (typeof window._promoteTitlebarErrorForModal === 'function') window._promoteTitlebarErrorForModal();
}

var _orbitInputModalResolve = null;
function orbitInputModal(options = {}) {
  if (_orbitInputModalResolve) _orbitInputModalResolve(null);
  const workspace = window.OrbitSelectedWorkspace;
  const bound = workspace?.capture();
  return new Promise((resolve) => {
    _orbitInputModalResolve = (value) => resolve(!bound || workspace.isCurrent(bound) ? value : null);
    const title = options.title || 'Enter a value';
    const label = options.label || 'Value';
    const inputId = 'orbit-input-modal-value';
    const defaultValue = options.defaultValue == null ? '' : String(options.defaultValue);
    const placeholder = options.placeholder ? ` placeholder="${esc(options.placeholder)}"` : '';
    const bodyHtml = `
      <div style="display:flex;flex-direction:column;gap:12px">
        <label for="${inputId}" style="font-size:13px;color:var(--parchment-text)">${esc(label)}</label>
        <input id="${inputId}" type="text" value="${esc(defaultValue)}"${placeholder}
          style="width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid var(--parchment-border);border-radius:7px;background:var(--parchment-surface);color:var(--parchment-text);font-size:13px"
          onkeydown="if(event.key==='Enter'){event.preventDefault();orbitInputModalSubmit()}else if(event.key==='Escape'){event.preventDefault();orbitInputModalCancel()}">
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" onclick="orbitInputModalCancel()"
            style="padding:8px 13px;border:1px solid var(--parchment-border);border-radius:7px;background:transparent;color:var(--parchment-text);font-size:12px;font-weight:700;cursor:pointer">Cancel</button>
          <button type="button" onclick="orbitInputModalSubmit()"
            style="padding:8px 13px;border:1px solid var(--theme-color-primary);border-radius:7px;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:12px;font-weight:700;cursor:pointer">Continue</button>
        </div>
      </div>`;
    openModal(title, bodyHtml, '', false);
    setTimeout(() => {
      const input = document.getElementById(inputId);
      if (input) { input.focus(); input.select(); }
    }, 0);
  });
}

function orbitInputModalSubmit() {
  const resolve = _orbitInputModalResolve;
  if (!resolve) return;
  _orbitInputModalResolve = null;
  const value = document.getElementById('orbit-input-modal-value')?.value ?? '';
  closeModal();
  resolve(value);
}

function orbitInputModalCancel() {
  const resolve = _orbitInputModalResolve;
  if (!resolve) return;
  _orbitInputModalResolve = null;
  closeModal();
  resolve(null);
}

function closeModal(force = false) {
  if (window._modalDismissLocked && !force) return;
  window._modalDismissLocked = false;
  // The Apollo window replaces the dashboard body outright and has no `#modal`, so a
  // document-level Escape reached this and threw on `null.classList` every time any
  // other surface's modal was dismissed. A close that finds nothing to close is not
  // an error; it is a no-op.
  const overlay = document.getElementById('modal');
  if (overlay) overlay.classList.replace('flex', 'hidden');
  document.body.style.overflow = '';
}

async function copyModalContent() {
  try {
    await navigator.clipboard.writeText(state.modalContent);
    const lbl = document.getElementById('modal-copy-label');
    lbl.textContent = 'Copied!';
    setTimeout(() => { lbl.textContent = 'Copy'; }, 2000);
  } catch { /* ignore */ }
}

// ── Save to Docs modal (open/close only) ──────────────────────
function openSaveToDocsModal(msgIdx, role) {
  _stdMsgIdx = msgIdx;
  _stdMsgRole = role;
  const text = _extractMsgText(msgIdx, role);
  // Auto-suggest filename from first 5 significant words
  const words = text.replace(/[#*`>_~[\]()]/g, '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  const suggested = _slugifyForFilename(words.join(' ')) + '.md';
  document.getElementById('std-filename').value = suggested;
  document.getElementById('std-preview').textContent = text.slice(0, 300) + (text.length > 300 ? '…' : '');
  document.getElementById('std-status').textContent = '';
  // Default to project if there's an active project
  const hasProject = !!state.chat.project;
  document.querySelectorAll('input[name="std-dest"]').forEach(r => {
    if (!hasProject && r.value === 'project') r.disabled = true;
    else r.disabled = false;
  });
  if (!hasProject) {
    const globalRadio = document.querySelector('input[name="std-dest"][value="global"]');
    if (globalRadio) globalRadio.checked = true;
  }
  document.getElementById('save-to-docs-modal').classList.replace('hidden', 'flex');
  setTimeout(() => document.getElementById('std-filename')?.select(), 50);
}

function closeSaveToDocsModal() {
  document.getElementById('save-to-docs-modal').classList.replace('flex', 'hidden');
}

// ── Cancel / confirmation modals ──────────────────────────────
function confirmModal(title, message, confirmLabel, onConfirm) {
  const workspace = window.OrbitSelectedWorkspace;
  const bound = workspace?.capture();
  const bodyHtml = `
    <p class="mb-6" style="color:var(--parchment-text);font-size:13px">${esc(message)}</p>
    <div class="flex gap-3">
      <button onclick="window._confirmAction()"
        class="flex-1 py-2.5 font-bold text-sm hover:opacity-90 transition-opacity" style="background:rgba(178,58,58,0.08);border:1px solid rgba(178,58,58,0.25);color:var(--parchment-red);border-radius:7px">
        ${esc(confirmLabel)}
      </button>
      <button onclick="closeModal()"
        class="px-5 py-2.5 font-bold text-sm hover:bg-surface-container transition-colors" style="background:transparent;border:1px solid var(--parchment-border);color:var(--parchment-text);border-radius:7px">
        Cancel
      </button>
    </div>`;
  window._confirmAction = () => { closeModal(); if (!bound || workspace.isCurrent(bound)) onConfirm(); };
  openModal(title, bodyHtml, '', false);
}

function doubleConfirmModal(title, details, onConfirm) {
  const workspace = window.OrbitSelectedWorkspace;
  const bound = workspace?.capture();
  // Tier 3 — two sequential confirmation steps. Step 1 warns, step 2 executes.
  const step2Html = `
    <div class="mb-5 p-4 flex flex-col gap-1.5" style="background:rgba(178,58,58,0.06);border:1px solid rgba(178,58,58,0.20);border-radius:9px">
      <p class="text-sm font-black" style="color:var(--parchment-red)">Final confirmation — this cannot be undone.</p>
      <p class="text-sm font-semibold text-on-surface-variant">${esc(details)}</p>
    </div>
    <div class="flex gap-3">
      <button onclick="window._dblConfirmAction()"
        class="flex-1 py-2.5 font-bold text-sm hover:opacity-90 transition-opacity" style="background:rgba(178,58,58,0.08);border:1px solid rgba(178,58,58,0.25);color:var(--parchment-red);border-radius:7px">
        Delete permanently
      </button>
      <button onclick="closeModal()"
        class="px-5 py-2.5 font-bold text-sm hover:bg-surface-container transition-colors" style="background:transparent;border:1px solid var(--parchment-border);color:var(--parchment-text);border-radius:7px">
        Cancel
      </button>
    </div>`;

  const step1Html = `
    <div class="mb-5 p-4 flex flex-col gap-1.5" style="background:rgba(178,58,58,0.06);border:1px solid rgba(178,58,58,0.20);border-radius:9px">
      <p class="text-sm font-bold" style="color:var(--parchment-red)">Warning: this action is irreversible.</p>
      <p class="text-sm font-semibold text-on-surface-variant">${esc(details)}</p>
    </div>
    <div class="flex gap-3">
      <button onclick="document.getElementById('modal-body').innerHTML = window._dblStep2Html"
        class="flex-1 py-2.5 font-bold text-sm hover:opacity-90 transition-opacity" style="background:rgba(178,58,58,0.08);border:1px solid rgba(178,58,58,0.25);color:var(--parchment-red);border-radius:7px">
        Continue →
      </button>
      <button onclick="closeModal()"
        class="px-5 py-2.5 font-bold text-sm hover:bg-surface-container transition-colors" style="background:transparent;border:1px solid var(--parchment-border);color:var(--parchment-text);border-radius:7px">
        Cancel
      </button>
    </div>`;

  window._dblStep2Html = step2Html;
  window._dblConfirmAction = () => { closeModal(); if (!bound || workspace.isCurrent(bound)) onConfirm(); };
  openModal(title, step1Html, '', false);
}

// ── Onboarding overlay (show/hide) ────────────────────────────
function openFirstLaunchOverlay(force = false) {
  if (typeof window.showFirstLaunchOverlay === 'function') {
    window.showFirstLaunchOverlay(force === true ? { firstLaunch: true, replay: true } : force);
  }
  journeyFire('path-selection', 'welcome_modal_shown');
}

function closeFirstLaunchOverlay() {
  if (typeof window.dismissFirstLaunchOverlay === 'function') {
    window.dismissFirstLaunchOverlay();
  }
}

// ── Feedback Modal ───────────────────────────────────────────
let _feedbackType = 'bug';
let _feedbackScreenshotData = null;
let _feedbackAutoCloseTimer = null;
let _feedbackCaptureButtonResetTimer = null;
let _feedbackRecentLogAvailable = false;
let _feedbackPrefilledLog = null;
let _feedbackLastPayload = null;

function _feedbackSetCaptureButtonMessage(message) {
  const btn = document.getElementById('feedback-capture-btn');
  if (!btn) return;
  if (!btn.dataset.defaultHtml) btn.dataset.defaultHtml = btn.innerHTML;
  btn.textContent = message;
  if (_feedbackCaptureButtonResetTimer) clearTimeout(_feedbackCaptureButtonResetTimer);
  _feedbackCaptureButtonResetTimer = setTimeout(() => {
    _feedbackResetCaptureButton();
  }, 1800);
}

function _feedbackResetCaptureButton() {
  const btn = document.getElementById('feedback-capture-btn');
  if (!btn) return;
  if (_feedbackCaptureButtonResetTimer) {
    clearTimeout(_feedbackCaptureButtonResetTimer);
    _feedbackCaptureButtonResetTimer = null;
  }
  if (btn.dataset.defaultHtml) {
    btn.innerHTML = btn.dataset.defaultHtml;
  } else {
    btn.textContent = '📸 Capture Screen';
  }
}

function _feedbackHideSourcePicker() {
  const picker = document.getElementById('feedback-source-picker');
  if (!picker) return;
  picker.innerHTML = '';
  picker.style.display = 'none';
}

function _feedbackRenderSourcePicker(sources) {
  const picker = document.getElementById('feedback-source-picker');
  if (!picker) return;
  picker.innerHTML = '';
  picker.style.display = 'flex';
  picker.style.flexWrap = 'nowrap';

  sources.forEach((source, idx) => {
    const label = source?.name || `Screen ${idx + 1}`;
    const thumb = source?.thumbnail || '';
    const id = source?.id || '';
    const button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'flex:0 0 132px;display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid rgba(218,193,184,0.35);border-radius:12px;background:var(--parchment-surface);color:var(--theme-longtail-82a77b698c);cursor:pointer;box-shadow:0 1px 4px rgba(27,28,26,0.05);transition:transform 0.15s ease,border-color 0.15s ease,box-shadow 0.15s ease';
    button.onmouseenter = () => {
      button.style.transform = 'translateY(-1px)';
      button.style.borderColor = 'rgba(141,75,0,0.35)';
      button.style.boxShadow = '0 6px 14px rgba(27,28,26,0.08)';
    };
    button.onmouseleave = () => {
      button.style.transform = 'translateY(0)';
      button.style.borderColor = 'rgba(218,193,184,0.35)';
      button.style.boxShadow = '0 1px 4px rgba(27,28,26,0.05)';
    };
    button.onclick = () => feedbackCaptureSource(id);

    const img = document.createElement('img');
    img.src = thumb;
    img.alt = label;
    img.style.cssText = 'width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:8px;border:1px solid rgba(218,193,184,0.25);background:rgba(100,116,139,0.08)';

    const text = document.createElement('div');
    text.textContent = label;
    text.style.cssText = 'font-size:11px;font-weight:600;color:rgba(85,67,54,0.82);text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';

    button.appendChild(img);
    button.appendChild(text);
    picker.appendChild(button);
  });
}

function _feedbackSetScreenshot(dataUrl) {
  _feedbackScreenshotData = dataUrl || null;
  const preview = document.getElementById('feedback-screenshot-preview');
  const img = document.getElementById('feedback-screenshot-img');
  if (img) img.src = dataUrl || '';
  if (preview) preview.style.display = dataUrl ? 'inline-block' : 'none';
  _feedbackHideSourcePicker();
}

function _feedbackSetLogPreview(message, tone = 'muted') {
  const preview = document.getElementById('feedback-log-preview');
  if (!preview) return;
  preview.textContent = message || '';
  preview.style.display = message ? 'block' : 'none';
  preview.style.color = tone === 'error' ? '#b91c1c' : 'rgba(71,85,105,0.72)';
}

async function openFeedbackModal(prefill = null) {
  const overlay = document.getElementById('feedback-modal-overlay');
  if (!overlay) return;
  // Reset to form state
  const formBody = document.getElementById('feedback-form-body');
  const header = overlay.querySelector('h2');
  if (formBody) formBody.style.display = '';
  if (header) header.parentElement.style.display = '';
  document.getElementById('feedback-success').style.display = 'none';
  document.getElementById('feedback-error').style.display = 'none';
  const savedText = document.getElementById('feedback-saved-locally-text');
  if (savedText) savedText.style.display = '';
  const copyFallback = document.getElementById('feedback-copy-fallback-btn');
  if (copyFallback) copyFallback.style.display = 'none';
  // Clear fields
  document.getElementById('feedback-title').value = '';
  document.getElementById('feedback-description').value = '';
  document.getElementById('feedback-email').value = '';
  const includeLog = document.getElementById('feedback-include-log');
  if (includeLog) includeLog.checked = false;
  _feedbackRecentLogAvailable = false;
  _feedbackPrefilledLog = null;
  _feedbackLastPayload = null;
  _feedbackSetLogPreview('');
  removeFeedbackScreenshot();
  _feedbackHideSourcePicker();
  _feedbackResetCaptureButton();
  setFeedbackType('bug');
  const btn = document.getElementById('feedback-submit-btn');
  btn.textContent = 'Send Report';
  btn.disabled = true;
  btn.style.opacity = '0.4';
  // Show modal
  overlay.style.display = 'flex';
  overlay.addEventListener('paste', _feedbackPasteHandler);
  if (!prefill) {
    setTimeout(() => document.getElementById('feedback-title')?.focus(), 50);
    return;
  }

  btn.textContent = 'Preparing report...';
  try {
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...prefill, type: 'bug', draftOnly: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.draft) throw new Error(data.error || 'Could not prepare a safe report.');
    document.getElementById('feedback-title').value = data.draft.title || '';
    document.getElementById('feedback-description').value = data.draft.description || '';
    _feedbackPrefilledLog = data.draft.includeRecentLog && typeof data.draft.includeRecentLog === 'object'
      ? data.draft.includeRecentLog
      : null;
    if (_feedbackPrefilledLog && includeLog) {
      includeLog.checked = true;
      _feedbackRecentLogAvailable = true;
      const count = Number(_feedbackPrefilledLog.lineCount || 0);
      _feedbackSetLogPreview(`${count} captured crash-log ${count === 1 ? 'line' : 'lines'} will be attached after the safety scan.`);
    }
    updateFeedbackSubmitState();
    setTimeout(() => document.getElementById('feedback-description')?.focus(), 50);
  } catch (err) {
    const errEl = document.getElementById('feedback-error');
    document.getElementById('feedback-error-msg').textContent = err.message;
    if (savedText) savedText.style.display = 'none';
    if (errEl) errEl.style.display = '';
  } finally {
    btn.textContent = 'Send Report';
  }
}

function closeFeedbackModal() {
  const overlay = document.getElementById('feedback-modal-overlay');
  if (!overlay) return;
  overlay.style.display = 'none';
  overlay.removeEventListener('paste', _feedbackPasteHandler);
  _feedbackHideSourcePicker();
  _feedbackResetCaptureButton();
  if (_feedbackAutoCloseTimer) {
    clearTimeout(_feedbackAutoCloseTimer);
    _feedbackAutoCloseTimer = null;
  }
}

function setFeedbackType(type) {
  _feedbackType = type;
  document.getElementById('feedback-type-bug')
    .classList.toggle('feedback-type-active', type === 'bug');
  document.getElementById('feedback-type-feedback')
    .classList.toggle('feedback-type-active', type === 'feedback');
  const desc = document.getElementById('feedback-description');
  if (desc) desc.placeholder = type === 'bug'
    ? 'What happened? What did you expect?'
    : 'What would you like to see improved?';
}

function updateFeedbackSubmitState() {
  const title = document.getElementById('feedback-title').value.trim();
  const desc = document.getElementById('feedback-description').value.trim();
  const btn = document.getElementById('feedback-submit-btn');
  const enabled = title.length > 0 && desc.length > 0;
  btn.disabled = !enabled;
  btn.style.opacity = enabled ? '1' : '0.4';
}

async function feedbackCaptureScreen() {
  try {
    if (!window.orbit?.isElectron) {
      _feedbackSetCaptureButtonMessage('Not available in browser');
      return;
    }
    if (!window.orbit?.captureScreenSources || !window.orbit?.captureSource) {
      _feedbackSetCaptureButtonMessage('Capture unavailable');
      return;
    }
    const btn = document.getElementById('feedback-capture-btn');
    if (btn) btn.disabled = true;
    const sources = await window.orbit.captureScreenSources();
    if (!sources || sources.length === 0) {
      _feedbackSetCaptureButtonMessage('No screens found');
      return;
    }
    if (sources.length === 1) {
      await feedbackCaptureSource(sources[0].id);
      return;
    }
    _feedbackSetCaptureButtonMessage('Choose a screen below');
    _feedbackRenderSourcePicker(sources);
  } catch (e) {
    console.warn('[feedback] capture failed:', e);
    _feedbackSetCaptureButtonMessage('Capture failed');
  } finally {
    const btn = document.getElementById('feedback-capture-btn');
    if (btn) btn.disabled = false;
  }
}

async function feedbackCaptureSource(sourceId) {
  if (!window.orbit?.captureSource) return;
  try {
    const dataUrl = await window.orbit.captureSource(sourceId);
    if (dataUrl) {
      _feedbackSetScreenshot(dataUrl);
    } else {
      _feedbackSetCaptureButtonMessage('Capture failed');
    }
  } catch (e) {
    console.warn('[feedback] source capture failed:', e);
    _feedbackSetCaptureButtonMessage('Capture failed');
  }
}

function removeFeedbackScreenshot() {
  _feedbackSetScreenshot(null);
  const preview = document.getElementById('feedback-screenshot-preview');
  const img = document.getElementById('feedback-screenshot-img');
  if (preview) preview.style.display = 'none';
  if (img) img.src = '';
}

async function feedbackToggleRecentLog() {
  const checkbox = document.getElementById('feedback-include-log');
  if (!checkbox?.checked) {
    _feedbackRecentLogAvailable = false;
    _feedbackSetLogPreview('');
    return;
  }

  if (_feedbackPrefilledLog) {
    _feedbackRecentLogAvailable = true;
    const count = Number(_feedbackPrefilledLog.lineCount || 0);
    _feedbackSetLogPreview(`${count} captured crash-log ${count === 1 ? 'line' : 'lines'} will be attached after the safety scan.`);
    return;
  }

  _feedbackRecentLogAvailable = false;
  _feedbackSetLogPreview('Checking recent activity...');
  try {
    const res = await fetch('/api/feedback/recent-log-preview');
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Preview failed');
    if (!data.found || !data.lineCount) {
      _feedbackSetLogPreview('No recent activity found to attach.');
      return;
    }
    _feedbackRecentLogAvailable = true;
    const count = Number(data.lineCount || 0);
    _feedbackSetLogPreview(`${count} recent ${count === 1 ? 'line' : 'lines'} will be attached after the safety scan.`);
  } catch (err) {
    console.warn('[feedback] recent activity preview failed:', err);
    _feedbackSetLogPreview('Recent activity could not be prepared.', 'error');
  }
}

function _feedbackPasteHandler(e) {
  const overlay = document.getElementById('feedback-modal-overlay');
  if (!overlay || overlay.style.display === 'none') return;
  if (e.clipboardData?.getData('text/plain')) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      e.preventDefault();
      const blob = item.getAsFile();
      if (!blob) return;
      const reader = new FileReader();
      reader.onload = () => {
        _feedbackSetScreenshot(reader.result);
      };
      reader.readAsDataURL(blob);
      return;
    }
  }
}

async function submitFeedback() {
  const btn = document.getElementById('feedback-submit-btn');
  const origText = btn.textContent;
  btn.disabled = true;
  btn.style.opacity = '0.4';
  btn.textContent = 'Sending...';

  const payload = {
    type: _feedbackType,
    title: document.getElementById('feedback-title').value.trim(),
    description: document.getElementById('feedback-description').value.trim(),
    email: document.getElementById('feedback-email').value.trim() || undefined,
  };

  if (_feedbackScreenshotData) {
    payload.screenshotBase64 = _feedbackScreenshotData.replace(/^data:image\/[^;]+;base64,/, '');
  }
  const includeLog = document.getElementById('feedback-include-log');
  if (includeLog?.checked && _feedbackRecentLogAvailable) {
    payload.includeRecentLog = _feedbackPrefilledLog || true;
  }
  _feedbackLastPayload = payload;

  try {
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    const formBody = document.getElementById('feedback-form-body');

    if (data.success) {
      const copyFallback = document.getElementById('feedback-copy-fallback-btn');
      if (copyFallback) copyFallback.style.display = 'none';
      formBody.style.display = 'none';
      const successEl = document.getElementById('feedback-success');
      successEl.style.display = '';
      const link = document.getElementById('feedback-github-link');
      if (data.issueUrl) { link.href = data.issueUrl; link.style.display = ''; }
      else link.style.display = 'none';
      _feedbackAutoCloseTimer = setTimeout(() => closeFeedbackModal(), 5000);
      // Cancel auto-close on any click inside the modal
      const modal = document.getElementById('feedback-modal');
      const cancelAuto = () => {
        if (_feedbackAutoCloseTimer) { clearTimeout(_feedbackAutoCloseTimer); _feedbackAutoCloseTimer = null; }
        modal.removeEventListener('click', cancelAuto);
      };
      modal.addEventListener('click', cancelAuto);
    } else if (data.savedLocally) {
      formBody.style.display = 'none';
      const errEl = document.getElementById('feedback-error');
      document.getElementById('feedback-error-msg').textContent =
        data.message || 'Your report was saved on your computer.';
      errEl.style.display = '';
      const copyFallback = document.getElementById('feedback-copy-fallback-btn');
      if (copyFallback) copyFallback.style.display = '';
    } else {
      // Other errors — show inline, keep form visible
      const errEl = document.getElementById('feedback-error');
      document.getElementById('feedback-error-msg').textContent = data.error || 'Submission failed.';
      const savedText = document.getElementById('feedback-saved-locally-text');
      if (savedText) savedText.style.display = 'none';
      errEl.style.display = '';
      const copyFallback = document.getElementById('feedback-copy-fallback-btn');
      if (copyFallback) copyFallback.style.display = '';
    }
  } catch (err) {
    console.error('[feedback] submit error:', err);
    const formBody = document.getElementById('feedback-form-body');
    formBody.style.display = 'none';
    const errEl = document.getElementById('feedback-error');
    document.getElementById('feedback-error-msg').textContent =
      "Couldn’t reach the server — your report could not be saved.";
    errEl.style.display = '';
    const copyFallback = document.getElementById('feedback-copy-fallback-btn');
    if (copyFallback) copyFallback.style.display = '';
  } finally {
    btn.textContent = origText;
    updateFeedbackSubmitState();
  }
}

async function copyFeedbackReport() {
  const payload = _feedbackLastPayload || {
    type: _feedbackType,
    title: document.getElementById('feedback-title')?.value.trim(),
    description: document.getElementById('feedback-description')?.value.trim(),
    email: document.getElementById('feedback-email')?.value.trim() || undefined,
    includeRecentLog: _feedbackPrefilledLog || undefined,
  };
  const parts = [
    `Type: ${payload.type || 'bug'}`,
    `Title: ${payload.title || ''}`,
    '',
    payload.description || '',
  ];
  if (payload.email) parts.push('', `Email: ${payload.email}`);
  if (payload.includeRecentLog && typeof payload.includeRecentLog === 'object') {
    parts.push('', 'Captured recent activity log:', payload.includeRecentLog.content || '');
  } else if (payload.includeRecentLog) {
    parts.push('', 'Recent activity log: selected (copy unavailable; Orbit reads it at send time)');
  }
  try {
    await navigator.clipboard.writeText(parts.join('\n'));
    showToast('Full report copied to clipboard', 'success');
  } catch {
    showToast('Could not copy the report to clipboard', 'error');
  }
}

// ── New Prompt Modal: auto-inject coordinator: true tag ──────────────
(function _npCoordinatorAutoInject() {
  let _npCoordHintTimeout = null;

  function _npCheckCoordinatorTag() {
    const contentEl = document.getElementById('np-content');
    if (!contentEl) return;
    const lines = contentEl.value.split('\n');
    const titleLine = lines[0] || '';
    if (!/\bCoordinator\s*:/i.test(titleLine)) return;
    const hasTag = lines.slice(0, 10).some(l => /^coordinator\s*:\s*true\s*$/i.test(l));
    if (hasTag) return;
    // Inject on line 2
    lines.splice(1, 0, 'coordinator: true');
    contentEl.value = lines.join('\n');
    // Show inline hint
    _npShowCoordinatorHint();
  }

  function _npShowCoordinatorHint() {
    let hint = document.getElementById('np-coordinator-hint');
    if (!hint) {
      hint = document.createElement('div');
      hint.id = 'np-coordinator-hint';
      hint.className = 'text-xs text-primary bg-primary/10 border border-primary/20 rounded-lg px-3 py-1.5 mt-1';
      hint.textContent = 'coordinator: true tag added automatically';
      const errEl = document.getElementById('np-error');
      if (errEl) errEl.parentNode.insertBefore(hint, errEl);
    }
    hint.classList.remove('hidden');
    clearTimeout(_npCoordHintTimeout);
    _npCoordHintTimeout = setTimeout(() => hint.classList.add('hidden'), 3000);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const contentEl = document.getElementById('np-content');
    if (!contentEl) return;
    let _debounce = null;
    contentEl.addEventListener('input', () => {
      clearTimeout(_debounce);
      _debounce = setTimeout(_npCheckCoordinatorTag, 400);
    });
    contentEl.addEventListener('blur', _npCheckCoordinatorTag);
  });
}());
