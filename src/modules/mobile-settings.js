// src/modules/mobile-settings.js
// Mobile PWA v2.0 (#2971) — Settings bottom sheet + Install-to-home-screen banner.
// Classic <script> — no import/export. Builds on the shared primitives shipped
// in mobile-shell.js:
//   • window._mobileBottomSheet(opts)  — the canonical modal bottom sheet
//   • window._mobileSubHeader(text)    — group sub-header label
//   • MobileShell.Icon(name, opts)     — Material Symbols → HTML string
//
// Triggered by the `settings` icon button rendered in the shell's top bar
// (data-ob-settings). The Install banner is gated on beforeinstallprompt
// (captured at shell init → window._deferredInstallPrompt), is never shown in
// standalone display-mode, and respects a one-shot localStorage dismiss flag.
//
// Translates context/design-references/design_handoff_mobile_pwa/mobile-extras.jsx
// (SettingsSheet + InstallBanner) into vanilla HTML-string render style — no JSX.

(function (g) {
  'use strict';

  var DISMISS_KEY = 'orbit-pwa-install-dismissed';
  var TIER_KEY = 'orbit-mobile-model-tier';     // existing model default (low/med/high)
  var THEME_KEY = 'orbit-theme';                 // light | dark | auto
  var OFFLINE_KEY = 'orbit-offline-queue';       // display-only toggle persistence

  // ── helpers ────────────────────────────────────────────────────────────
  function _esc(s) {
    if (typeof esc === 'function') { try { return esc(s); } catch (_e) { /* fall through */ } }
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function _icon(name, opts) {
    var s = g.MobileShell;
    if (s && typeof s.Icon === 'function') return s.Icon(name, opts);
    opts = opts || {};
    return '<span class="material-symbols-rounded" style="font-size:' + (opts.size || 20) + 'px;line-height:1;' +
      (opts.color ? 'color:' + opts.color + ';' : '') + 'flex-shrink:0">' + _esc(name) + '</span>';
  }

  function _toast(msg, type) {
    if (typeof g.showToast === 'function') { try { g.showToast(msg, type || 'info'); } catch (_e) { /* noop */ } }
  }

  function _lsGet(k, dflt) { try { var v = localStorage.getItem(k); return v == null ? dflt : v; } catch (_e) { return dflt; } }
  function _lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_e) { /* noop */ } }

  function _isStandalone() {
    try {
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true;
    } catch (_e) { return false; }
  }

  function _isIOS() {
    try { return /iPad|iPhone|iPod/.test(navigator.userAgent || '') && !window.MSStream; } catch (_e) { return false; }
  }

  function _version() {
    try {
      if (g.state && g.state.version) return String(g.state.version);
    } catch (_e) { /* noop */ }
    return '—';
  }

  function _serverUrl() {
    try { return (g.ORBIT_API_BASE) || window.location.origin; } catch (_e) { return ''; }
  }

  // Masked token preview — never reveal the real token in the sheet.
  function _maskedToken() {
    var tok = '';
    try {
      tok = _lsGet('orbit-upload-token', '') || _lsGet('orbit_token', '') || '';
    } catch (_e) { /* noop */ }
    if (!tok) return '•••• •••• •••• ••••';
    var tail = String(tok).slice(-4);
    return '•••• •••• •••• ' + tail;
  }

  // ── SettingsRow (HTML-string mirror of the JSX helper) ──────────────────
  // kind: 'nav' | 'value' | 'toggle' | 'segmented'
  // For toggle: value is boolean. For segmented: value is [{id,label,on}].
  function _row(opts) {
    var icon = opts.icon, label = opts.label, detail = opts.detail;
    var kind = opts.kind || 'nav', value = opts.value;
    var hook = opts.hook || '';
    var right = '';
    if (kind === 'nav') {
      right = _icon('chevron_right', { size: 17, color: 'var(--ob-text-dim,#B5A788)' });
    } else if (kind === 'value') {
      right = '<span style="display:inline-flex;align-items:center;gap:4px">' +
        '<span style="font-family:var(--ob-mono);font-size:12px;color:var(--ob-text-muted,#8A7E66)">' +
          _esc(value) + '</span>' +
        _icon('chevron_right', { size: 17, color: 'var(--ob-text-dim,#B5A788)' }) + '</span>';
    } else if (kind === 'toggle') {
      var on = !!value;
      right = '<span class="ob-set-toggle' + (on ? ' is-on' : '') + '" data-ob-set-toggle="' + _esc(hook) + '" role="switch" ' +
        'aria-checked="' + (on ? 'true' : 'false') + '"><span class="ob-set-knob"></span></span>';
    } else if (kind === 'segmented') {
      var segs = (value || []).map(function (v) {
        return '<span class="ob-set-seg' + (v.on ? ' is-on' : '') + '" data-ob-set-seg="' + _esc(hook) + '" ' +
          'data-seg-id="' + _esc(v.id) + '">' + _esc(v.label) + '</span>';
      }).join('');
      right = '<span class="ob-set-segmented">' + segs + '</span>';
    }
    var clickable = (kind === 'nav' || kind === 'value') && hook ? ' data-ob-set-row="' + _esc(hook) + '"' : '';
    return '<div class="ob-set-row"' + (opts.isLast ? ' data-last="1"' : '') + clickable + '>' +
      '<span class="ob-set-tile">' + _icon(icon, { size: 17, fill: 1, weight: 500, color: 'var(--ob-amber,#7B4F1E)' }) + '</span>' +
      '<div class="ob-set-text">' +
        '<div class="ob-set-label">' + _esc(label) + '</div>' +
        (detail ? '<div class="ob-set-detail">' + _esc(detail) + '</div>' : '') +
      '</div>' +
      right +
    '</div>';
  }

  function _group(rowsHtml) {
    return '<div class="ob-set-group">' + rowsHtml + '</div>';
  }

  // ── styles (one-time) ───────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('ob-set-styles')) return;
    var st = document.createElement('style');
    st.id = 'ob-set-styles';
    st.textContent = [
      '.ob-set-group{margin:0 12px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);overflow:hidden}',
      '.ob-set-row{display:flex;align-items:center;gap:12px;padding:12px 14px;min-height:52px;border-bottom:1px solid var(--ob-border,#E2D7BD);-webkit-tap-highlight-color:transparent}',
      '.ob-set-row[data-last]{border-bottom:none}',
      '.ob-set-row[data-ob-set-row]{cursor:pointer}',
      '.ob-set-row[data-ob-set-row]:active{background:var(--ob-bg-raised,#EDE5D2)}',
      '.ob-set-tile{width:30px;height:30px;border-radius:8px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));display:grid;place-items:center;flex-shrink:0}',
      '.ob-set-text{flex:1;min-width:0}',
      '.ob-set-label{font-size:14px;font-weight:600;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.15px}',
      '.ob-set-detail{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // toggle
      '.ob-set-toggle{width:44px;height:26px;border-radius:999px;background:#D6C9AE;position:relative;flex-shrink:0;box-shadow:inset 0 1px 0 rgba(0,0,0,0.06);cursor:pointer;transition:background 140ms ease}',
      '.ob-set-toggle.is-on{background:var(--ob-amber,#7B4F1E)}',
      '.ob-set-knob{position:absolute;top:2px;left:2px;width:22px;height:22px;border-radius:999px;background:#fff;box-shadow:0 1px 3px rgba(60,40,15,0.20);transition:left 140ms ease}',
      '.ob-set-toggle.is-on .ob-set-knob{left:20px}',
      // segmented
      '.ob-set-segmented{display:inline-flex;background:var(--ob-bg,#F5F0E8);padding:2px;border-radius:8px;border:1px solid var(--ob-border,#E2D7BD)}',
      '.ob-set-seg{padding:4px 9px;border-radius:6px;color:var(--ob-text-muted,#8A7E66);font-family:var(--ob-sans);font-size:11px;font-weight:500;letter-spacing:-0.1px;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-set-seg.is-on{background:var(--ob-amber,#7B4F1E);color:#fff;font-weight:700}',
      // sign out + footer
      '.ob-set-signout-wrap{padding:20px 14px 10px}',
      '.ob-set-signout{width:100%;height:48px;border-radius:12px;background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);color:var(--ob-red,#B23A3A);font-size:14px;font-weight:600;font-family:var(--ob-sans);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px}',
      '.ob-set-footer{text-align:center;padding:8px 14px 20px;font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-dim,#B5A788)}',
      // install banner
      '.ob-install-banner{position:fixed;left:12px;right:12px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);box-shadow:var(--ob-shadow-card,0 8px 24px rgba(60,40,15,0.10));padding:10px 14px;display:flex;align-items:center;gap:10px;z-index:100}',
      '.ob-install-txt{flex:1;min-width:0}',
      '.ob-install-t{font-size:13.5px;font-weight:600;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.1px}',
      '.ob-install-s{font-family:var(--ob-mono);font-size:10px;color:var(--ob-text-muted,#8A7E66);margin-top:1px}',
      '.ob-install-add{background:var(--ob-amber,#7B4F1E);color:#fff;border:none;height:32px;padding:0 14px;border-radius:8px;font-size:12.5px;font-weight:700;font-family:var(--ob-sans);cursor:pointer;flex-shrink:0;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18)}',
      '.ob-install-x{width:24px;height:24px;border-radius:999px;background:transparent;border:none;display:grid;place-items:center;cursor:pointer;flex-shrink:0;-webkit-tap-highlight-color:transparent}'
    ].join('');
    document.head.appendChild(st);
  }

  // ── sheet body ──────────────────────────────────────────────────────────
  function _sheetBody() {
    var subHeader = (g.MobileShell && g.MobileShell.subHeader) || g._mobileSubHeader ||
      function (t) { return '<div class="ob-set-label">' + _esc(t) + '</div>'; };

    var tier = _lsGet(TIER_KEY, 'med');
    var theme = _lsGet(THEME_KEY, 'auto');
    var offline = _lsGet(OFFLINE_KEY, '0') === '1';

    var account = _group(
      _row({ icon: 'link', label: 'Server URL', detail: _serverUrl(), kind: 'value', value: 'edit', hook: 'server-url' }) +
      _row({ icon: 'vpn_key', label: 'Token', detail: _maskedToken(), kind: 'value', value: 'rotate', hook: 'token', isLast: true })
    );

    var defaults = _group(
      _row({
        icon: 'psychology', label: 'Model tier', detail: 'cost-aware routing for everyday prompts',
        kind: 'segmented', hook: 'tier',
        value: [
          { id: 'low', label: 'Low', on: tier === 'low' },
          { id: 'med', label: 'Med', on: tier === 'med' },
          { id: 'high', label: 'High', on: tier === 'high' }
        ]
      }) +
      _row({
        icon: 'dark_mode', label: 'Theme', kind: 'segmented', hook: 'theme', isLast: true,
        value: [
          { id: 'light', label: 'Light', on: theme === 'light' },
          { id: 'dark', label: 'Dark', on: theme === 'dark' },
          { id: 'auto', label: 'Auto', on: theme === 'auto' }
        ]
      })
    );

    var device = _group(
      _row({
        icon: 'add_to_home_screen', label: 'Install Orbit',
        detail: 'Add to home screen — opens like a native app',
        kind: 'nav', hook: 'install'
      }) +
      _row({
        icon: 'cloud_sync', label: 'Offline action queue',
        detail: 'Queue approve/cancel when offline',
        kind: 'toggle', value: offline, hook: 'offline', isLast: true
      })
    );

    var signout =
      '<div class="ob-set-signout-wrap">' +
        '<button class="ob-set-signout" type="button" data-ob-set-signout="1">' +
          _icon('logout', { size: 16, color: 'var(--ob-red,#B23A3A)' }) + 'Sign out</button>' +
      '</div>';

    var footer = '<div class="ob-set-footer">orbit pwa · v ' + _esc(_version()) + '</div>';

    return subHeader('Account') + account +
      subHeader('Defaults') + defaults +
      subHeader('Device') + device +
      signout + footer;
  }

  var _sheet = null;

  function open() {
    _injectStyles();
    var sheetFn = g._mobileBottomSheet || (g.MobileShell && g.MobileShell.bottomSheet);
    if (typeof sheetFn !== 'function') { _toast('Settings unavailable right now.', 'error'); return; }
    _sheet = sheetFn({
      title: 'Settings',
      render: _sheetBody,
      onClick: _onSheetClick,
      onClose: function () { _sheet = null; }
    });
  }

  function _closeSheet() {
    if (_sheet && typeof _sheet.close === 'function') { try { _sheet.close(); } catch (_e) { /* noop */ } }
    _sheet = null;
  }

  function _onSheetClick(e, ctx) {
    var t = e.target;
    if (!t || !t.closest) return;

    // Segmented control (model tier / theme).
    var seg = t.closest('[data-ob-set-seg]');
    if (seg) {
      var which = seg.getAttribute('data-ob-set-seg');
      var id = seg.getAttribute('data-seg-id');
      // Visually activate the tapped segment within its group.
      var group = seg.parentNode;
      if (group) {
        var sibs = group.querySelectorAll('[data-ob-set-seg]');
        for (var i = 0; i < sibs.length; i++) sibs[i].classList.toggle('is-on', sibs[i] === seg);
      }
      if (which === 'tier') { _lsSet(TIER_KEY, id); }
      else if (which === 'theme') { _applyTheme(id); }
      return;
    }

    // Toggle (offline queue — display-only).
    var tog = t.closest('[data-ob-set-toggle]');
    if (tog) {
      var on = !tog.classList.contains('is-on');
      tog.classList.toggle('is-on', on);
      tog.setAttribute('aria-checked', on ? 'true' : 'false');
      _lsSet(OFFLINE_KEY, on ? '1' : '0');
      return;
    }

    // Sign out.
    if (t.closest('[data-ob-set-signout]')) {
      e.preventDefault();
      _signOut();
      return;
    }

    // Navigable / value rows.
    var rowEl = t.closest('[data-ob-set-row]');
    if (rowEl) {
      e.preventDefault();
      var hook = rowEl.getAttribute('data-ob-set-row');
      if (hook === 'install') { _doInstall(); }
      else if (hook === 'server-url') { _toast('Manage the server URL from desktop Settings → Connection.', 'info'); }
      else if (hook === 'token') { _toast('Rotate your token from desktop Settings → Connection.', 'info'); }
      return;
    }
  }

  // ── theme ────────────────────────────────────────────────────────────────
  function _applyTheme(mode) {
    _lsSet(THEME_KEY, mode);
    var root = document.documentElement;
    // Toggle dedicated theme classes rather than clobbering className.
    root.classList.remove('ob-theme-light', 'ob-theme-dark');
    if (mode === 'light') root.classList.add('ob-theme-light');
    else if (mode === 'dark') root.classList.add('ob-theme-dark');
    // 'auto' leaves both off — system preference / default applies.
  }

  // ── install ────────────────────────────────────────────────────────────
  function _doInstall() {
    var dp = g._deferredInstallPrompt;
    if (dp && typeof dp.prompt === 'function') {
      try {
        dp['prompt']();
        if (dp.userChoice && typeof dp.userChoice.then === 'function') {
          dp.userChoice.then(function (res) {
            if (res && res.outcome === 'accepted') {
              g._deferredInstallPrompt = null;
              hideInstallBanner();
            }
          }).catch(function () { /* noop */ });
        }
      } catch (_e) {
        _toast('Open in Safari → Share → Add to Home Screen', 'info');
      }
    } else {
      _toast('Open in Safari → Share → Add to Home Screen', 'info');
    }
  }

  // ── sign out ─────────────────────────────────────────────────────────────
  function _signOut() {
    _closeSheet();
    if (typeof g.logout === 'function') { try { g.logout(); return; } catch (_e) { /* fall through */ } }
    // Fallback: clear known auth keys and reload to the auth bootstrap.
    try {
      ['orbit-upload-token', 'orbit_token', 'orbit-auth-token', 'orbit-session'].forEach(function (k) {
        try { localStorage.removeItem(k); } catch (_e) { /* noop */ }
      });
    } catch (_e) { /* noop */ }
    try { window.location.reload(); } catch (_e) { /* noop */ }
  }

  // ── install banner ───────────────────────────────────────────────────────
  function _bannerEl() { return document.getElementById('ob-install-banner'); }

  function maybeShowInstallBanner() {
    _injectStyles();
    if (_isStandalone()) return;                               // already installed
    if (_lsGet(DISMISS_KEY, '') === '1') return;               // user dismissed
    if (g.MobileShell && typeof g.MobileShell.isActive === 'function' && !g.MobileShell.isActive()) return;
    // Only meaningful when we can actually prompt (Chromium) or on iOS where
    // the user adds it manually via the Share sheet.
    if (!g._deferredInstallPrompt && !_isIOS()) return;
    if (_bannerEl()) return;                                   // already visible

    var root = document.getElementById('ob-mobile-shell') || document.body;
    if (!root) return;

    var tabbar = document.getElementById('ob-tabbar');
    var tabH = (tabbar && tabbar.offsetHeight) ? tabbar.offsetHeight : 64;

    var el = document.createElement('div');
    el.id = 'ob-install-banner';
    el.className = 'ob-install-banner';
    el.style.bottom = (tabH + 8) + 'px';
    el.innerHTML =
      _icon('add_to_home_screen', { size: 20, color: 'var(--ob-amber,#7B4F1E)' }) +
      '<div class="ob-install-txt">' +
        '<div class="ob-install-t">Add Orbit to Home Screen</div>' +
        '<div class="ob-install-s">opens fullscreen, like a native app</div>' +
      '</div>' +
      '<button class="ob-install-add" type="button" data-ob-install-add="1">Add</button>' +
      '<button class="ob-install-x" type="button" data-ob-install-dismiss="1" aria-label="Dismiss">' +
        _icon('close', { size: 14, color: 'var(--ob-text-muted,#8A7E66)' }) + '</button>';

    el.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[data-ob-install-add]')) { e.preventDefault(); _doInstall(); return; }
      if (t.closest('[data-ob-install-dismiss]')) {
        e.preventDefault();
        _lsSet(DISMISS_KEY, '1');
        hideInstallBanner();
        return;
      }
    });
    root.appendChild(el);
  }

  function hideInstallBanner() {
    var el = _bannerEl();
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  // ── exports ────────────────────────────────────────────────────────────
  g.MobileSettings = {
    open: open,
    close: _closeSheet,
    maybeShowInstallBanner: maybeShowInstallBanner,
    hideInstallBanner: hideInstallBanner
  };
})(window);
