const { ipcRenderer } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const sharedHighlightUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'onboarding-highlight.js')).href;
let sharedHighlightPromise = null;

function getSharedHighlight() {
  if (!sharedHighlightPromise) sharedHighlightPromise = import(sharedHighlightUrl);
  return sharedHighlightPromise;
}

function injectHighlightStyles() {
  if (document.getElementById('orbit-onboarding-highlight-styles')) return;
  const style = document.createElement('style');
  style.id = 'orbit-onboarding-highlight-styles';
  style.textContent = `
    :root {
      --onboarding-overlay-z: 10070;
      --onboarding-target-z: 10071;
      --onboarding-tooltip-z: 10072;
    }
    @keyframes onboardingPulse {
      0% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.7); }
      70% { box-shadow: 0 0 0 10px rgba(245, 158, 11, 0); }
      100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0); }
    }
    .onboarding-highlight-pulse {
      animation: onboardingPulse 1.5s ease-out infinite !important;
      border-radius: inherit;
      position: relative;
      z-index: var(--onboarding-target-z) !important;
    }
    .onboarding-spotlight-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      pointer-events: auto;
      z-index: var(--onboarding-overlay-z) !important;
    }
    .onboarding-highlight-spotlight {
      position: relative !important;
      z-index: var(--onboarding-target-z) !important;
    }
    .onboarding-highlight-tooltip {
      position: fixed;
      z-index: var(--onboarding-tooltip-z) !important;
      background: #1e1e2e;
      color: #e8e8f0;
      border: 1px solid #f59e0b;
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 0.8rem;
      max-width: 280px;
      white-space: normal;
      pointer-events: none;
    }
    .onboarding-highlight-tooltip--above {
      transform: translateX(-50%) translateY(-100%) translateY(-8px);
    }
    .onboarding-highlight-tooltip--below {
      transform: translateX(-50%) translateY(8px);
    }
    @media (prefers-reduced-motion: reduce) {
      .onboarding-highlight-pulse {
        animation: none !important;
        box-shadow: 0 0 0 2px #f59e0b !important;
      }
    }
  `;
  document.head.appendChild(style);
}

function waitForElement(selector, timeout = 1800) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const el = document.querySelector(selector);
      if (el && el.getClientRects().length) return resolve(el);
      if (Date.now() - started >= timeout) return reject(new Error(`Timed out waiting for ${selector}`));
      setTimeout(tick, 75);
    };
    tick();
  });
}

async function openIconGenSection(section = 'generate') {
  injectHighlightStyles();
  document.getElementById('tab-icongen')?.click();
  await waitForElement('#panel-icon-gen', 1000);
  if (section) {
    document.getElementById(`ig-tab-${section}`)?.click();
    await waitForElement(`#ig-${section}`, 1000);
  }
}

const IS_HIGHLIGHT_TARGETS = {
  'is-icon-gen-tab': {
    selectors: ['#tab-icongen'],
    window: 'image-studio',
    humanName: 'Icon Gen tab',
    locationHint: 'Image Studio top navigation',
  },
  'is-model-dropdown': {
    selectors: ['#ig-model'],
    window: 'image-studio',
    humanName: 'model dropdown',
    locationHint: 'Icon Gen Generate tab',
    ensureVisible: () => openIconGenSection('generate'),
  },
  'is-size-dropdown': {
    selectors: ['#ig-size'],
    window: 'image-studio',
    humanName: 'size dropdown',
    locationHint: 'Icon Gen Generate tab',
    ensureVisible: () => openIconGenSection('generate'),
  },
  'is-passes-counter': {
    selectors: ['#ig-iconlist .grid > span:nth-child(4)', '#ig-icon-table'],
    window: 'image-studio',
    humanName: 'passes counter',
    locationHint: 'Icon Gen Icon List tab',
    ensureVisible: () => openIconGenSection('iconlist'),
  },
  'is-prompt-field': {
    selectors: ['#ig-prompt'],
    window: 'image-studio',
    humanName: 'prompt field',
    locationHint: 'Icon Gen Generate tab',
    ensureVisible: () => openIconGenSection('generate'),
  },
  'is-generate-button': {
    selectors: ['#ig-btn-generate'],
    window: 'image-studio',
    humanName: 'Generate Icon button',
    locationHint: 'Icon Gen Generate tab',
    ensureVisible: () => openIconGenSection('generate'),
  },
  'is-pick-winners-tab': {
    selectors: ['#ig-tab-pickwinners'],
    window: 'image-studio',
    humanName: 'Pick Winners tab',
    locationHint: 'Icon Gen navigation',
    ensureVisible: () => openIconGenSection(null),
  },
  'is-send-to-apollo': {
    selectors: ['#btn-send-flash'],
    window: 'image-studio',
    humanName: 'Send to Apollo button',
    locationHint: 'Icon Gen Pick Winners tab',
    ensureVisible: () => openIconGenSection('pickwinners'),
  },
};

function handleHighlight(_event, payload) {
  getSharedHighlight()
    .then(mod => mod.applyHighlight(payload, IS_HIGHLIGHT_TARGETS))
    .catch(err => console.warn('[highlight] Image Studio apply failed', err));
}

function handleClearHighlight(_event, payload = {}) {
  getSharedHighlight()
    .then(mod => mod.clearActiveHighlight(payload.target))
    .catch(err => console.warn('[highlight] Image Studio clear failed', err));
}

function handleClearAllHighlights() {
  getSharedHighlight()
    .then(mod => mod.clearActiveHighlight())
    .catch(err => console.warn('[highlight] Image Studio clear-all failed', err));
}

function registerHighlightListeners() {
  injectHighlightStyles();
  ipcRenderer.removeListener('onboarding:highlight', handleHighlight);
  ipcRenderer.removeListener('onboarding:clear-highlight', handleClearHighlight);
  ipcRenderer.removeListener('onboarding:clear-all-highlights', handleClearAllHighlights);
  ipcRenderer.on('onboarding:highlight', handleHighlight);
  ipcRenderer.on('onboarding:clear-highlight', handleClearHighlight);
  ipcRenderer.on('onboarding:clear-all-highlights', handleClearAllHighlights);
  ipcRenderer.send('image-studio:ready');
}

window.addEventListener('DOMContentLoaded', registerHighlightListeners, { once: true });
window.addEventListener('beforeunload', () => {
  ipcRenderer.removeListener('onboarding:highlight', handleHighlight);
  ipcRenderer.removeListener('onboarding:clear-highlight', handleClearHighlight);
  ipcRenderer.removeListener('onboarding:clear-all-highlights', handleClearAllHighlights);
});

// ── Backend-skew restart offer (#7593) ──────────────────────────────────────
// Image Studio #870b flags a backend whose version differs from the assets
// on disk, and its banner tells the user to restart. That banner is the exact
// place the fix belongs, so Orbit augments it here with a button that restarts
// the backend Orbit owns. The banner lives in this window's document (the
// standalone Image Studio window); the embedded Orbit frame keeps its own copy
// of the offer in the Image Studio mode panel.
const SKEW_BANNER_ID = 'is-backend-skew-banner';
const RESTART_BUTTON_ID = 'orbit-is-backend-restart';

function renderSkewResetartButton(button, label, { disabled = false } = {}) {
  button.textContent = label;
  button.disabled = disabled;
  button.style.cssText = [
    'margin-left:10px',
    'padding:3px 12px',
    'border:1px solid currentColor',
    'border-radius:999px',
    'background:transparent',
    'color:inherit',
    'font:inherit',
    'font-weight:700',
    'font-size:12px',
    'cursor:pointer',
    disabled ? 'opacity:.6' : 'opacity:1',
  ].join(';');
}

async function requestBackendRestart(button, { force = false } = {}) {
  renderSkewResetartButton(button, 'Restarting…', { disabled: true });
  let report = null;
  try {
    report = await ipcRenderer.invoke('image-studio:restart', { force });
  } catch (error) {
    report = { ok: false, error: error?.message || 'Restart failed' };
  }
  if (report?.ok === true) {
    renderSkewResetartButton(button, 'Restarted — reloading…', { disabled: true });
    window.location.reload();
    return;
  }
  // A generation, render or batch in flight is the one refusal the user can
  // override; anything else is reported verbatim.
  if (report?.reason === 'work-in-progress' && force !== true) {
    const proceed = window.confirm(
      'Image Studio is generating, rendering or running a batch. Restarting the backend will interrupt it.\n\nRestart anyway?',
    );
    renderSkewResetartButton(button, 'Restart backend');
    if (proceed) await requestBackendRestart(button, { force: true });
    return;
  }
  renderSkewResetartButton(button, 'Restart backend');
  if (typeof window.showToast === 'function') window.showToast(report?.error || 'Image Studio could not be restarted.');
  else console.warn('[orbit] Image Studio restart failed:', report?.error || report);
}

function offerRestartOnSkewBanner() {
  const banner = document.getElementById(SKEW_BANNER_ID);
  if (!banner || document.getElementById(RESTART_BUTTON_ID)) return;
  const button = document.createElement('button');
  button.id = RESTART_BUTTON_ID;
  button.type = 'button';
  button.title = 'Restart the Image Studio backend Orbit is running';
  renderSkewResetartButton(button, 'Restart backend');
  button.addEventListener('click', (event) => {
    event.preventDefault();
    void requestBackendRestart(button);
  });
  banner.appendChild(button);
}

function watchBackendSkewBanner() {
  const attach = () => {
    const banner = document.getElementById(SKEW_BANNER_ID);
    if (!banner) return false;
    offerRestartOnSkewBanner();
    // The banner is shown and hidden by adding/removing `.is-visible`, so the
    // offer follows the class rather than the element's existence.
    const observer = new MutationObserver(() => {
      if (banner.classList.contains('is-visible')) offerRestartOnSkewBanner();
    });
    observer.observe(banner, { attributes: true, attributeFilter: ['class', 'hidden'] });
    return true;
  };
  if (attach()) return;
  const retry = new MutationObserver(() => {
    if (attach()) retry.disconnect();
  });
  retry.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => retry.disconnect(), 30_000);
}

window.addEventListener('DOMContentLoaded', watchBackendSkewBanner, { once: true });
