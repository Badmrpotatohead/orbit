// src/modules/mobile-shell.js
// Mobile PWA v2.0 — Phase 1 / Sub-A: shell infrastructure + shared primitives.
// Classic <script> — no import/export. Attaches helpers to the global scope so
// the per-tab modules (Pipeline / Projects / Captures / CLI / Apollo, shipped in
// later sub-prompts) can consume them.
//
// What this file provides and ONLY this file provides:
//   • window.PipeIcon  — reusable Mario warp-pipe glyph (Pipeline tab sigil)
//   • window.CLIInput  — reusable powershell-style input bar (NOT wired to PTY)
//   • window.MobileShell — the shell controller: top bar (with back nav +
//     safe-area insets), scrollable content region, and the bottom 5-tab nav.
//
// Activation contract: the shell is mounted into the DOM when the viewport is
// < 600px, or when ?mobile=1/session force is present, AND document.body carries
// the .is-web-tunnel class. Both gates are re-checked on viewport resize
// (matchMedia) and on body-class mutation (the .is-web-tunnel class is added
// asynchronously after the auth bootstrap). The CSS in dashboard.css mirrors the
// same gate as a hard fallback.
//
// Scope note: this is infrastructure only. Tabs render placeholder scaffolds
// until later sub-prompts call MobileShell.registerTab()/setTabContent() with
// real content. PTY is intentionally NOT wired to CLIInput in this prompt.

(function (g) {
  'use strict';

  // ── escape helper (reuse dashboard-level esc() when present) ──────────
  function _obEsc(s) {
    if (typeof esc === 'function') {
      try { return esc(s); } catch { /* fall through */ }
    }
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ── Material Symbols (rounded) icon helper → HTML string ──────────────
  function Icon(name, opts) {
    opts = opts || {};
    const size = opts.size || 20;
    const fill = opts.fill || 0;
    const weight = opts.weight || 400;
    const color = opts.color ? `color:${opts.color};` : '';
    const extra = opts.style || '';
    return `<span class="material-symbols-rounded" style="font-size:${size}px;` +
      `font-variation-settings:'FILL' ${fill},'wght' ${weight},'GRAD' 0,'opsz' 24;` +
      `line-height:1;${color}flex-shrink:0;${extra}">${_obEsc(name)}</span>`;
  }

  function _badgeLabel(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    if (Number.isFinite(n) && n === 0) return null;
    if (Number.isFinite(n) && n > 9) return '9+';
    return String(value);
  }

  // ── PipeIcon — Orbit's Pipeline glyph (Mario warp-pipe) → HTML string ──
  // Stubby pipe: wider top rim, narrower body, soft highlight on the shoulder.
  // Optional numeric badge (pending count). `on` darkens it for the active tab.
  function PipeIcon(opts) {
    opts = opts || {};
    const size = opts.size || 22;
    const on = !!opts.on;
    const badge = opts.badge;
    const badgeBg = opts.badgeBg || (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)');
    const rim = on ? '#2C6940' : (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)');
    const body = on ? (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') : '#4FA070';
    const badges = Array.isArray(opts.badges) && opts.badges.length
      ? opts.badges
      : (badge != null && badge !== '' && Number(badge) !== 0 ? [{ text: badge, bg: badgeBg }] : []);
    const badgeHtml = badges.length
      ? `<span style="position:absolute;top:-3px;right:-4px;display:flex;flex-direction:column;align-items:flex-end;gap:2px;pointer-events:none">` +
        badges.map(b => {
          const badgeText = b && b.text != null && b.text !== '' ? b.text : '';
          const bg = (b && b.bg) || badgeBg;
          return `<span style="min-width:14px;height:14px;padding:0 3.5px;border-radius:999px;background:${bg};color:#fff;` +
            `font-family:var(--ob-mono,'Geist Mono',monospace);font-size:9px;font-weight:700;` +
            `display:grid;place-items:center;letter-spacing:-0.2px;box-sizing:border-box;` +
            `box-shadow:0 0 0 2px var(--ob-bg,#F5F0E8)">${_obEsc(badgeText)}</span>`;
        }).join('') +
      `</span>`
      : '';
    return `<span style="position:relative;width:${size}px;height:${size}px;` +
      `display:inline-grid;place-items:center;flex-shrink:0">` +
      `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="display:block">` +
        `<rect x="6" y="10" width="12" height="12" rx="1.4" fill="${body}"/>` +
        `<rect x="3.5" y="6" width="17" height="5.4" rx="1.5" fill="${rim}"/>` +
        `<rect x="6" y="11" width="12" height="1" fill="rgba(0,0,0,0.10)"/>` +
        `<rect x="5" y="7.2" width="2.4" height="3" rx="0.7" fill="rgba(255,255,255,0.32)"/>` +
        `<rect x="7.5" y="12.5" width="1.6" height="5.5" rx="0.6" fill="rgba(255,255,255,0.22)"/>` +
      `</svg>${badgeHtml}</span>`;
  }

  // ── CLIInput — reusable powershell-style input bar (dark) → HTML string ─
  // Renders the shell/Apollo mode toggle, the prompt field, and a send button.
  // PURELY VISUAL in this prompt: not wired to any PTY or send handler. Later
  // sub-prompts attach behaviour to the .ob-cli-input / .ob-cli-send hooks.
  function CLIInput(opts) {
    opts = opts || {};
    const placeholder = opts.placeholder || 'type a command…';
    const filled = !!opts.filled;
    const mode = opts.mode || 'shell';
    const toggle = [
      { id: 'shell',  label: '$',      bg: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') },
      { id: 'apollo', label: 'Apollo', bg: (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') },
    ].map(o => {
      const active = o.id === mode;
      const pad = o.id === 'shell' ? '4px 9px' : '4px 10px';
      const fs = o.id === 'shell' ? '12.5px' : '10.5px';
      return `<span style="padding:${pad};border-radius:6px;` +
        `background:${active ? o.bg : 'transparent'};color:${active ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : (globalThis.orbitThemeColor?.('--semantic-on-surface-muted') ?? 'var(--semantic-on-surface-muted)')};` +
        `font-family:var(--ob-mono);font-size:${fs};font-weight:700;letter-spacing:-0.05px">` +
        `${o.label}</span>`;
    }).join('');
    const inner = filled
      ? `<span style="color:#7BE5A2">orbit</span><span style="color:#7a6857">$</span>` +
        `<span style="color:#fff">git status</span>` +
        `<span style="display:inline-block;width:8px;height:14px;background:#ffb77d;` +
        `margin-left:1px;opacity:0.85;animation:ob-blink 1s steps(2,end) infinite"></span>`
      : `<span style="color:#7a6857">${_obEsc(placeholder)}</span>` +
        `<span style="margin-left:auto;color:#5e5040;font-size:10px;font-weight:600;` +
        `letter-spacing:0.6px;text-transform:uppercase">&#8629; run</span>`;
    return `<div class="ob-cli-input" data-mode="${_obEsc(mode)}" ` +
      `style="flex-shrink:0;padding:8px 10px 10px;background:#1B1C19;border-top:1px solid #2A2117;` +
      `display:flex;align-items:center;gap:8px">` +
      `<div style="display:inline-flex;padding:2px;border-radius:8px;background:#0F0F0E;` +
        `border:1px solid #2A2117">${toggle}</div>` +
      `<div class="ob-cli-field" style="flex:1;display:flex;align-items:center;gap:6px;` +
        `padding:10px 12px;border-radius:10px;background:#0F0F0E;border:1px solid #2A2117;` +
        `font-family:var(--ob-mono);font-size:13px;color:#fff;line-height:1.2;min-width:0">` +
        `${inner}</div>` +
      `<button class="ob-cli-send" type="button" aria-label="Run command" ` +
        `style="width:40px;height:40px;border-radius:10px;border:none;display:grid;` +
        `place-items:center;cursor:pointer;background:${filled ? (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') : (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)')};` +
        `${filled ? 'box-shadow:0 4px 12px -4px rgba(58,135,88,0.5)' : ''}">` +
        `${Icon('arrow_upward', { size: 18, color: filled ? (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') : (globalThis.orbitThemeColor?.('--semantic-on-surface-muted') ?? 'var(--semantic-on-surface-muted)') })}</button>` +
    `</div>`;
  }

  // ── Shared bottom-sheet + sub-header primitives (#2971) ────────────────
  // #2970a was expected to ship `_mobileBottomSheet` / `_mobileSubHeader` as
  // shared primitives, but it landed its sheet/modal as project-local helpers
  // (mobile-projects.js `_openShipModal` / `ob-pj-sheet`). To honour the
  // dependency contract — and keep one canonical sheet primitive instead of
  // each tab reinventing one — they are defined here in the shell (the home of
  // shared primitives) and consumed by the Settings sheet in mobile-settings.js.
  function _injectSheetStyles() {
    if (document.getElementById('ob-sheet-styles')) return;
    const st = document.createElement('style');
    st.id = 'ob-sheet-styles';
    st.textContent = [
      '.ob-sheet-scrim{position:fixed;inset:0;z-index:96000;background:rgba(40,28,16,0.36);',
      '-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);display:flex;',
      'align-items:flex-end;justify-content:center}',
      '.ob-sheet{width:100%;background:var(--ob-bg,#F5F0E8);border-top-left-radius:22px;',
      'border-top-right-radius:22px;max-height:92%;display:flex;flex-direction:column;',
      'box-shadow:var(--ob-shadow-sheet,0 -8px 32px rgba(60,40,15,0.18));',
      'animation:ob-sheet-rise 200ms cubic-bezier(.2,.7,.3,1)}',
      '@keyframes ob-sheet-rise{from{transform:translateY(24px);opacity:0.4}to{transform:translateY(0);opacity:1}}',
      '.ob-sheet-grab{display:flex;justify-content:center;padding:8px 0 2px}',
      '.ob-sheet-grab span{width:38px;height:5px;border-radius:999px;background:var(--ob-border-hi,#C9BB9D)}',
      '.ob-sheet-head{padding:8px 14px 12px;display:flex;align-items:center;',
      'border-bottom:1px solid var(--ob-border,#E2D7BD)}',
      '.ob-sheet-title{font-size:18px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.3px}',
      '.ob-sheet-x{margin-left:auto;width:32px;height:32px;border-radius:999px;',
      'background:var(--ob-bg-raised,#EDE5D2);border:none;color:var(--ob-text,#4A3F30);',
      'display:grid;place-items:center;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-sheet-body{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-bottom:20px}',
      '.ob-sheet-label{padding:16px 16px 6px;font-size:10.5px;font-weight:700;',
      'color:var(--ob-text-muted,#8A7E66);text-transform:uppercase;letter-spacing:1.2px}'
    ].join('');
    document.head.appendChild(st);
  }

  // opts = { title, bodyHtml | render(), onClick(e,{close,scrim}), onClose() }
  // Returns { close(), scrim, body } so callers can wire delegated handlers.
  function bottomSheet(opts) {
    opts = opts || {};
    _injectSheetStyles();
    const root = document.getElementById('ob-mobile-shell') || document.body;
    if (!root) return null;
    // Only one sheet at a time.
    const prior = document.querySelector('[data-ob-sheet-scrim]');
    if (prior && prior.parentNode) prior.parentNode.removeChild(prior);

    const scrim = document.createElement('div');
    scrim.className = 'ob-sheet-scrim';
    scrim.setAttribute('data-ob-sheet-scrim', '1');
    scrim.setAttribute('role', 'dialog');
    scrim.setAttribute('aria-modal', 'true');
    let bodyHtml = '';
    try { bodyHtml = (typeof opts.render === 'function' ? opts.render() : (opts.bodyHtml || opts.body)) || ''; }
    catch { bodyHtml = ''; }
    scrim.innerHTML =
      '<div class="ob-sheet" data-ob-sheet="1">' +
        '<div class="ob-sheet-grab"><span></span></div>' +
        '<div class="ob-sheet-head">' +
          `<span class="ob-sheet-title">${_obEsc(opts.title || '')}</span>` +
          '<button class="ob-sheet-x" type="button" data-ob-sheet-close="1" aria-label="Close">' +
            Icon('close', { size: 18, color: 'var(--ob-text,#4A3F30)' }) + '</button>' +
        '</div>' +
        `<div class="ob-sheet-body" data-ob-sheet-body="1">${bodyHtml}</div>` +
      '</div>';

    function close() {
      if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
      document.removeEventListener('keydown', onKey);
      if (typeof opts.onClose === 'function') { try { opts.onClose(); } catch { /* noop */ } }
    }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }

    scrim.addEventListener('click', (e) => {
      const t = e.target;
      if (t === scrim) { close(); return; }                     // scrim tap dismisses
      if (t.closest && t.closest('[data-ob-sheet-close]')) { e.preventDefault(); close(); return; }
      if (typeof opts.onClick === 'function') {
        try { opts.onClick(e, { close, scrim }); } catch { /* noop */ }
      }
    });
    document.addEventListener('keydown', onKey);
    root.appendChild(scrim);
    return { close, scrim, body: scrim.querySelector('[data-ob-sheet-body]') };
  }

  // Group sub-header used inside sheets (the JSX SheetLabel).
  function subHeader(text) {
    return `<div class="ob-sheet-label">${_obEsc(text)}</div>`;
  }

  // ── beforeinstallprompt capture (#2971) ───────────────────────────────
  // Captured once at shell init and stashed so the Settings sheet + Install
  // banner can fire the native prompt later. Stored on window so the settings
  // module (separate IIFE) can read the same deferred event.
  function _captureInstallPrompt() {
    try {
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        g._deferredInstallPrompt = e;
        if (g.MobileSettings && typeof g.MobileSettings.maybeShowInstallBanner === 'function') {
          try { g.MobileSettings.maybeShowInstallBanner(); } catch { /* noop */ }
        }
      });
      window.addEventListener('appinstalled', () => {
        g._deferredInstallPrompt = null;
        if (g.MobileSettings && typeof g.MobileSettings.hideInstallBanner === 'function') {
          try { g.MobileSettings.hideInstallBanner(); } catch { /* noop */ }
        }
      });
    } catch { /* environments without the event simply never show the prompt */ }
  }

  // ── Shell controller ───────────────────────────────────────────────────
  const TABS = [
    { id: 'pipeline', label: 'Pipeline', icon: 'PIPE' },
    { id: 'projects', label: 'Projects', icon: 'folder_open' },
    { id: 'captures', label: 'Captures', icon: 'photo_camera' },
    { id: 'cli',      label: 'CLI',      icon: 'terminal' },
    { id: 'apollo',   label: 'Apollo',   icon: 'auto_awesome', apollo: true },
  ];

  const state = {
    inited: false,
    mounted: false,
    activeTab: 'pipeline',
    stack: [],          // pushed fullscreen views (detail), top = current
    renderers: {},      // tabId -> () => htmlString, supplied by later sub-prompts
    pendingCount: null, // Pipeline badge
    errorCount: null,   // Pipeline badge
    live: false,        // Pipeline live indicator
  };

  const LAYOUT_MODE_KEY = 'orbit-layout-mode';
  let _observer = null; // body class MutationObserver
  const _forceMobile = new URLSearchParams(location.search).has('mobile');
  if (_forceMobile) {
    try { sessionStorage.setItem('orbit-force-mobile', '1'); } catch {}
  }
  const _sessionForceMobile = (() => {
    try { return sessionStorage.getItem('orbit-force-mobile') === '1'; } catch { return false; }
  })();
  const _layoutMode = (() => {
    if (_forceMobile || _sessionForceMobile) {
      try { sessionStorage.setItem(LAYOUT_MODE_KEY, 'mobile'); } catch {}
      return 'mobile';
    }
    try {
      const saved = sessionStorage.getItem(LAYOUT_MODE_KEY);
      if (saved === 'mobile' || saved === 'desktop') return saved;
    } catch {}
    let isMobile = false;
    try {
      isMobile = window.innerWidth < 600;
    } catch { /* ignore */ }
    try {
      isMobile = isMobile || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    } catch { /* ignore */ }
    const mode = isMobile ? 'mobile' : 'desktop';
    try { sessionStorage.setItem(LAYOUT_MODE_KEY, mode); } catch {}
    return mode;
  })();

  function _conditionsMet() {
    if (window.__ORBIT_FORCE_MOBILE) return true;
    try {
      return !!(document.body &&
        document.body.classList.contains('is-web-tunnel') &&
        _layoutMode === 'mobile');
    } catch { return false; }
  }

  function _currentView() {
    return state.stack.length ? state.stack[state.stack.length - 1] : null;
  }

  // ── Placeholder content (replaced by later sub-prompts) ────────────────
  function _placeholder(tabId) {
    if (tabId === 'cli') {
      // CLI placeholder demonstrates CLIInput docked at the bottom. The input
      // is intentionally inert here — PTY wiring is a later sub-prompt.
      return `<div style="display:flex;flex-direction:column;height:100%">` +
        `<div style="flex:1;overflow:auto;background:#1B1C19;padding:12px 14px;` +
          `font-family:var(--ob-mono);font-size:11.5px;line-height:1.55;color:#E2D7BD">` +
          `<div style="color:#7a6857">orbit host &middot; ~/orbit</div>` +
          `<div style="color:#7a6857;margin-bottom:8px">Terminal connects in a later update.</div>` +
          `<div><span style="color:#7BE5A2">~/orbit</span> <span style="color:#7a6857">$</span>` +
          `<span style="display:inline-block;width:8px;height:14px;margin-left:4px;` +
          `background:#ffb77d;opacity:0.85;animation:ob-blink 1s steps(2,end) infinite"></span></div>` +
        `</div>` +
        CLIInput({ placeholder: 'powershell · ~/orbit · type a command', mode: 'shell' }) +
      `</div>`;
    }
    const meta = ({
      pipeline: { icon: 'sort',         title: 'Pipeline' },
      projects: { icon: 'folder_open',  title: 'Projects' },
      captures: { icon: 'photo_camera', title: 'Captures' },
      apollo:   { icon: 'auto_awesome', title: 'Apollo' },
    })[tabId] || { icon: 'widgets', title: tabId };
    return `<div style="display:flex;flex-direction:column;align-items:center;` +
      `justify-content:center;height:100%;text-align:center;gap:6px;padding:40px 24px">` +
      `<div style="width:48px;height:48px;border-radius:50%;` +
        `background:var(--ob-amber-dim);display:grid;place-items:center;margin-bottom:8px">` +
        `${Icon(meta.icon, { size: 24, color: 'var(--ob-amber)' })}</div>` +
      `<div style="font-size:15px;font-weight:700;color:var(--ob-text-hi)">${_obEsc(meta.title)}</div>` +
      `<div style="font-size:12.5px;color:var(--ob-text-muted);max-width:240px;line-height:1.5">` +
        `Coming online in this build.</div>` +
    `</div>`;
  }

  // ── Render: top bar / content / tab bar ────────────────────────────────
  function _renderTopBar() {
    const el = document.getElementById('ob-topbar');
    if (!el) return;
    const view = _currentView();
    if (view) {
      el.innerHTML =
        `<button class="ob-iconbtn" type="button" data-ob-back="1" aria-label="Back">` +
          `${Icon('arrow_back', { size: 20, color: 'var(--ob-text-hi)' })}</button>` +
        `<div class="ob-topbar__titles">` +
          `<span class="ob-topbar__title">${_obEsc(view.title || '')}</span>` +
          (view.subtitle ? `<span class="ob-topbar__subtitle">${_obEsc(view.subtitle)}</span>` : '') +
        `</div>` +
        `<div class="ob-topbar__actions">${view.actions || ''}</div>`;
    } else {
      const tab = TABS.find(t => t.id === state.activeTab) || TABS[0];
      el.innerHTML =
        `<div class="ob-topbar__titles">` +
          `<span class="ob-topbar__title">${_obEsc(tab.label)}</span>` +
        `</div>` +
        `<div class="ob-topbar__actions" id="ob-topbar-actions">` +
          `<button class="ob-iconbtn" type="button" data-ob-settings="1" aria-label="Settings">` +
            `${Icon('settings', { size: 21, color: 'var(--ob-text-hi,#2A2117)' })}</button>` +
        `</div>`;
    }
  }

  function _renderContent() {
    const el = document.getElementById('ob-content');
    if (!el) return;
    const view = _currentView();
    if (view) {
      let html = '';
      try { html = (typeof view.render === 'function' ? view.render() : view.html) || ''; }
      catch { html = ''; }
      el.innerHTML = html;
      return;
    }
    const r = state.renderers[state.activeTab];
    let html;
    if (typeof r === 'function') {
      try { html = r(); } catch { html = null; }
    }
    el.innerHTML = (html != null && html !== '') ? html : _placeholder(state.activeTab);
  }

  function _renderTabBar() {
    const el = document.getElementById('ob-tabbar');
    if (!el) return;
    // Fullscreen pushed views hide the tab bar (back arrow is the only nav).
    if (_currentView()) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.innerHTML = TABS.map(t => {
      const on = t.id === state.activeTab;
      const accent = t.apollo ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : 'var(--ob-amber)';
      let glyph;
      if (t.icon === 'PIPE') {
        const pipelineBadges = [];
        const pendingBadge = _badgeLabel(state.pendingCount);
        const errorBadge = _badgeLabel(state.errorCount);
        if (pendingBadge) pipelineBadges.push({ text: pendingBadge, bg: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') });
        if (errorBadge) pipelineBadges.push({ text: errorBadge, bg: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)') });
        glyph = PipeIcon({ size: 22, on, badges: pipelineBadges });
      } else {
        glyph = Icon(t.icon, {
          size: 22, fill: on ? 1 : 0, weight: on ? 600 : 400,
          color: on ? accent : 'var(--ob-text-muted)',
        });
      }
      const iconBg = on
        ? `background:${t.apollo ? 'rgba(141,75,0,0.10)' : 'var(--ob-amber-dim)'};`
        : '';
      // Live dot for the Pipeline tab when a run is active.
      const liveDot = (t.id === 'pipeline' && state.live)
        ? `<span style="position:absolute;top:-1px;right:0;width:8px;height:8px;` +
          `border-radius:999px;background:var(--ob-green);` +
          `box-shadow:0 0 0 2px var(--ob-bg),0 0 0 3.5px var(--ob-green-dim)"></span>`
        : '';
      return `<button class="ob-tab${on ? ' is-active' : ''}${t.apollo ? ' ob-tab--apollo' : ''}" ` +
        `type="button" data-ob-tab="${t.id}" aria-label="${_obEsc(t.label)}"` +
        `${on ? ' aria-current="page"' : ''}>` +
        `<span class="ob-tab__icon" style="${iconBg}">${glyph}${liveDot}</span>` +
        `<span class="ob-tab__label" style="color:${on ? accent : 'var(--ob-text-muted)'}">` +
          `${_obEsc(t.label)}</span>` +
      `</button>`;
    }).join('');
  }

  function _renderAll() {
    if (!state.mounted) return;
    _renderTopBar();
    _renderContent();
    _renderTabBar();
  }

  function _wireEvents(root) {
    root.addEventListener('click', (e) => {
      const back = e.target.closest && e.target.closest('[data-ob-back]');
      if (back) { e.preventDefault(); popView(); return; }
      const settings = e.target.closest && e.target.closest('[data-ob-settings]');
      if (settings) {
        e.preventDefault();
        if (g.MobileSettings && typeof g.MobileSettings.open === 'function') {
          try { g.MobileSettings.open(); } catch { /* noop */ }
        }
        return;
      }
      const tab = e.target.closest && e.target.closest('[data-ob-tab]');
      if (tab) { e.preventDefault(); switchTab(tab.getAttribute('data-ob-tab')); return; }
    });
  }

  function _injectShellStyles() {
    if (document.getElementById('ob-shell-swipe-styles')) return;
    const s = document.createElement('style');
    s.id = 'ob-shell-swipe-styles';
    s.textContent =
      '@keyframes ob-slide-in-left{from{transform:translateX(-20px);opacity:0.6}to{transform:translateX(0);opacity:1}}' +
      '@keyframes ob-slide-in-right{from{transform:translateX(20px);opacity:0.6}to{transform:translateX(0);opacity:1}}' +
      '#ob-content.ob-swipe-left{animation:ob-slide-in-left 0.22s ease-out}' +
      '#ob-content.ob-swipe-right{animation:ob-slide-in-right 0.22s ease-out}';
    document.head.appendChild(s);
  }

  function _wireSwipe(content) {
    if (!content) return;
    let _t = null; // { x, y, locked: null|'h'|'v' }
    content.addEventListener('touchstart', function (e) {
      if (state.stack.length) return; // no swipe in detail/pushed views
      if (!e.touches || !e.touches[0]) return;
      _t = { x: e.touches[0].clientX, y: e.touches[0].clientY, locked: null };
    }, { passive: true });
    content.addEventListener('touchmove', function (e) {
      if (!_t || _t.locked === 'v') return;
      if (!e.touches || !e.touches[0]) return;
      const dx = e.touches[0].clientX - _t.x;
      const dy = e.touches[0].clientY - _t.y;
      if (_t.locked === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
        _t.locked = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
      }
    }, { passive: true });
    content.addEventListener('touchend', function (e) {
      const t = _t;
      _t = null;
      if (!t || t.locked !== 'h') return;
      if (!e.changedTouches || !e.changedTouches[0]) return;
      const dx = e.changedTouches[0].clientX - t.x;
      if (Math.abs(dx) < 50) return;
      const ids = TABS.map(tab => tab.id);
      const idx = ids.indexOf(state.activeTab);
      const next = dx < 0 ? idx + 1 : idx - 1;
      if (next < 0 || next >= ids.length) return;
      const animClass = dx < 0 ? 'ob-swipe-left' : 'ob-swipe-right';
      switchTab(ids[next]);
      requestAnimationFrame(function () {
        const el = document.getElementById('ob-content');
        if (!el) return;
        el.classList.add(animClass);
        setTimeout(function () { el.classList.remove(animClass); }, 300);
      });
    }, { passive: true });
  }

  // ── Mount / unmount ─────────────────────────────────────────────────────
  function mount() {
    if (state.mounted || !document.body) return;
    let root = document.getElementById('ob-mobile-shell');
    if (!root) {
      root = document.createElement('div');
      root.id = 'ob-mobile-shell';
      root.setAttribute('role', 'application');
      root.innerHTML =
        '<div class="ob-topbar" id="ob-topbar"></div>' +
        '<div class="ob-content" id="ob-content"></div>' +
        '<div class="ob-tabbar" id="ob-tabbar"></div>';
      document.body.appendChild(root);
      _wireEvents(root);
      _injectShellStyles();
      _wireSwipe(document.getElementById('ob-content'));
    }
    document.body.classList.add('ob-mobile-active');
    state.mounted = true;
    _renderAll();
    // If beforeinstallprompt fired (or we're on iOS) before the shell mounted,
    // surface the install banner now that the chrome exists.
    if (g.MobileSettings && typeof g.MobileSettings.maybeShowInstallBanner === 'function') {
      try { g.MobileSettings.maybeShowInstallBanner(); } catch { /* noop */ }
    }
  }

  function unmount() {
    if (!state.mounted) return;
    const root = document.getElementById('ob-mobile-shell');
    if (root && root.parentNode) root.parentNode.removeChild(root);
    document.body.classList.remove('ob-mobile-active');
    state.mounted = false;
  }

  function evaluate() {
    if (_conditionsMet()) { if (!state.mounted) mount(); }
    else if (state.mounted) { unmount(); }
  }

  // ── Public navigation API (consumed by later sub-prompts) ───────────────
  function switchTab(id) {
    if (!TABS.some(t => t.id === id)) return;
    state.activeTab = id;
    state.stack = [];           // leaving a tab drops any detail view
    _renderAll();
  }

  // view = { title, subtitle?, actions?(html), html | render(), onBack?() }
  function pushView(view) {
    if (!view) return;
    state.stack.push(view);
    _renderAll();
  }

  function popView() {
    const v = state.stack.pop();
    if (v && typeof v.onBack === 'function') { try { v.onBack(); } catch { /* noop */ } }
    _renderAll();
  }

  // Register a tab's content renderer. def = { render: () => htmlString }
  function registerTab(id, def) {
    if (!id || !def || typeof def.render !== 'function') return;
    state.renderers[id] = def.render;
    if (state.mounted && state.activeTab === id && !_currentView()) _renderContent();
  }

  function setTabContent(id, html) {
    if (!id) return;
    state.renderers[id] = () => html;
    if (state.mounted && state.activeTab === id && !_currentView()) _renderContent();
  }

  // Update the Pipeline tab badge / live indicator.
  function setBadge(opts) {
    opts = opts || {};
    if ('pendingCount' in opts) state.pendingCount = opts.pendingCount;
    if ('errorCount' in opts) state.errorCount = opts.errorCount;
    if ('live' in opts) state.live = !!opts.live;
    if (state.mounted && !_currentView()) _renderTabBar();
  }

  // ── Init: wire the activation gates ─────────────────────────────────────
  function init() {
    if (state.inited) return;
    state.inited = true;
    // .is-web-tunnel is added asynchronously after the auth bootstrap, so watch
    // the body class for it instead of checking only once at load. Layout mode
    // is intentionally fixed at session start so foldable resize events do not
    // switch between the mobile shell and desktop dashboard mid-session.
    try {
      _observer = new MutationObserver(() => evaluate());
      _observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    } catch { /* MutationObserver unavailable — matchMedia + initial check cover it */ }
    _captureInstallPrompt();
    evaluate();
  }

  // ── Exports ──────────────────────────────────────────────────────────────
  g.PipeIcon = PipeIcon;
  g.CLIInput = CLIInput;
  // Shared sheet primitives (#2971) — also exposed under the names the
  // dependency contract referenced, so callers can use either form.
  g._mobileBottomSheet = bottomSheet;
  g._mobileSubHeader = subHeader;
  g.MobileShell = {
    init,
    evaluate,
    mount,
    unmount,
    isActive: () => state.mounted,
    switchTab,
    getActiveTab: () => state.activeTab,
    pushView,
    popView,
    registerTab,
    setTabContent,
    setBadge,
    Icon,
    PipeIcon,
    CLIInput,
    bottomSheet,
    subHeader,
    TABS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
