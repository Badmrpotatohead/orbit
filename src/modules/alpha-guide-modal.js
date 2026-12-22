// Orbit alpha tester guide modal.
// Classic script so first-launch inline code and Settings can both call it.
(function () {
  'use strict';

  const GUIDE_FLAG = 'orbit_alpha_guide_shown';
  const FALLBACK_GUIDE = 'Welcome to the Orbit alpha. Please read the guide at orbitdev.app before continuing.';

  let currentMode = 'onboarding';
  let continueCallback = null;
  let closeCallback = null;
  let guideLoaded = false;

  function ensureOrbitHelpers() {
    if (!window.orbit) {
      try {
        window.orbit = {};
      } catch (err) {
        return;
      }
    }
    if (!Object.isExtensible(window.orbit)) {
      console.warn('[alpha-guide] window.orbit is non-extensible (Electron contextBridge); skipping helper injection');
      return;
    }

    if (typeof window.orbit.getVersion !== 'function') {
      window.orbit.getVersion = function () {
        return window.orbit?.runtime?.version || window.ORBIT_VERSION || window.state?.version || '';
      };
    }
    if (typeof window.orbit.readContextFile !== 'function') {
      window.orbit.readContextFile = async function (name) {
        const path = encodeURIComponent(String(name || '').replace(/^\/+/, ''));
        const res = await fetch('/api/context/orbit/file?path=' + path);
        if (!res.ok) throw new Error('Could not read context file.');
        const data = await res.json();
        return data && typeof data.content === 'string' ? data.content : '';
      };
    }
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function els() {
    const root = document.getElementById('orbit-alpha-modal');
    return {
      root,
      body: document.getElementById('alpha-guide-body'),
      accept: document.getElementById('alpha-guide-accept'),
      close: document.getElementById('alpha-guide-close'),
    };
  }

  function renderMarkdown(text) {
    if (window.marked && typeof window.marked.parse === 'function') {
      return window.marked.parse(text || '');
    }
    return '<p>' + esc(text || '').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
  }

  function setAcceptEnabled(enabled) {
    const { accept } = els();
    if (!accept) return;
    accept.disabled = !enabled;
    accept.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }

  function updateAcceptFromScroll() {
    const { body } = els();
    if (!body) return;
    if (currentMode === 'settings') {
      setAcceptEnabled(true);
      return;
    }
    const noScrollNeeded = body.scrollHeight <= body.clientHeight + 1;
    const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
    setAcceptEnabled(noScrollNeeded || atBottom);
  }

  async function loadGuideContent() {
    const { body } = els();
    if (!body) return;
    body.innerHTML = '<p class="alpha-guide-loading">Loading guide...</p>';
    try {
      ensureOrbitHelpers();
      const text = await window.orbit.readContextFile('alpha-tester-guide.md');
      body.innerHTML = renderMarkdown(text || FALLBACK_GUIDE);
    } catch (err) {
      body.innerHTML = '<p>' + esc(FALLBACK_GUIDE) + '</p>';
    }
    guideLoaded = true;
    body.scrollTop = 0;
    requestAnimationFrame(updateAcceptFromScroll);
  }

  function hideModal(runCloseCallback) {
    const { root } = els();
    if (!root) return;
    root.hidden = true;
    root.classList.remove('is-open');
    document.body.classList.remove('orbit-alpha-modal-open');
    if (runCloseCallback && typeof closeCallback === 'function') closeCallback();
    continueCallback = null;
    closeCallback = null;
  }

  async function showModal(options) {
    const opts = options || {};
    const { root, body } = els();
    if (!root || !body) return false;

    currentMode = opts.mode === 'settings' ? 'settings' : 'onboarding';
    // opts.inOverlay: an optional read opened from the sign-in screen needs to
    // sit inside the first-launch overlay (or it renders underneath it) while
    // keeping settings-mode behaviour: no scroll gate, no "seen" flag.
    const host = currentMode === 'onboarding' || opts.inOverlay === true
      ? document.getElementById('first-launch-overlay')
      : document.body;
    if (host && root.parentNode !== host) host.appendChild(root);
    continueCallback = typeof opts.onContinue === 'function' ? opts.onContinue : null;
    closeCallback = typeof opts.onClose === 'function' ? opts.onClose : null;
    root.dataset.mode = currentMode;
    root.hidden = false;
    root.classList.add('is-open');
    document.body.classList.add('orbit-alpha-modal-open');
    setAcceptEnabled(currentMode === 'settings');

    if (!guideLoaded || opts.reload === true) await loadGuideContent();
    else {
      body.scrollTop = 0;
      requestAnimationFrame(updateAcceptFromScroll);
    }

    return true;
  }

  window.orbitAlphaGuideModal = {
    flag: GUIDE_FLAG,
    hasSeen: function () {
      try { return localStorage.getItem(GUIDE_FLAG) === '1'; } catch (e) { return false; }
    },
    show: showModal,
    hide: function () { hideModal(false); },
    openFromSettings: function () {
      return showModal({ mode: 'settings' });
    },
    openFromSignin: function () {
      return showModal({ mode: 'settings', inOverlay: true });
    },
    showForOnboarding: function (onContinue) {
      if (this.hasSeen()) {
        if (typeof onContinue === 'function') onContinue();
        return Promise.resolve(false);
      }
      return showModal({
        mode: 'onboarding',
        onContinue,
        onClose: onContinue,
      });
    },
  };

  document.addEventListener('DOMContentLoaded', function () {
    ensureOrbitHelpers();
    const { body, accept, close } = els();
    if (body) body.addEventListener('scroll', updateAcceptFromScroll, { passive: true });
    if (accept) {
      accept.addEventListener('click', function () {
        if (accept.disabled) return;
        const cb = continueCallback;
        if (currentMode === 'onboarding') {
          try { localStorage.setItem(GUIDE_FLAG, '1'); } catch (e) { /* ignore */ }
        }
        hideModal(false);
        if (typeof cb === 'function') cb();
      });
    }
    if (close) {
      close.addEventListener('click', function () {
        hideModal(true);
      });
    }
  });
})();
