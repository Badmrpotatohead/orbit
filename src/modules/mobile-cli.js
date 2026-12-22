// src/modules/mobile-cli.js
// Mobile PWA v2.0 — Sub-D-2: CLI tab live xterm.js terminal.
// Classic <script> — no import/export. Registers the CLI tab with MobileShell
// and speaks the same /terminal + /agent/terminal WebSocket frame protocol as
// the desktop project-detail CLI.

(function (g) {
  'use strict';

  var TAB_ID = 'cli';

  var _xtermLoading = false;
  var _xtermReady = false;
  var _term = null;
  var _fitAddon = null;
  var _inputDisposable = null;
  var _keyDisposable = null;
  var _resizeObserver = null;
  var _ws = null;
  var _wsSessionId = null;
  var _attachedEntry = null;
  var _intentionalClose = false;
  var _overlayDismissed = false;
  var _sheetOpen = false;
  var _stylesInjected = false;

  function _esc(s) {
    if (typeof g.esc === 'function') { try { return g.esc(s); } catch (_e) { /* fall through */ } }
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function _icon(name, opts) {
    var shell = g.MobileShell;
    if (shell && typeof shell.Icon === 'function') return shell.Icon(name, opts);
    opts = opts || {};
    var size = opts.size || 20;
    var color = opts.color ? ('color:' + opts.color + ';') : '';
    return '<span class="material-symbols-rounded" style="font-size:' + size + 'px;line-height:1;' +
      color + 'flex-shrink:0">' + _esc(name) + '</span>';
  }

  function _projColor(slug) {
    if (typeof g.projColor === 'function') { try { return g.projColor(slug) || '#6B7280'; } catch (_e) { return '#6B7280'; } }
    return '#6B7280';
  }

  function _toast(msg, type, project) {
    if (typeof g.showToast === 'function') { try { g.showToast(msg, type || 'info', project); } catch (_e) { /* noop */ } }
  }

  function _getWsBase() {
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host;
  }
  function _getToken() {
    return (typeof g.getStoredToken === 'function') ? g.getStoredToken() : null;
  }
  function _buildShellWsUrl(cwd) {
    var qs = new URLSearchParams();
    var tok = _getToken();
    if (tok) qs.set('token', tok);
    if (cwd) qs.set('cwd', cwd);
    var s = qs.toString();
    return _getWsBase() + '/terminal' + (s ? '?' + s : '');
  }
  function _buildAgentWsUrl(sessionId) {
    var qs = new URLSearchParams();
    var tok = _getToken();
    if (tok) qs.set('token', tok);
    if (sessionId) qs.set('session', sessionId);
    var s = qs.toString();
    return _getWsBase() + '/agent/terminal' + (s ? '?' + s : '');
  }

  function _loadXterm(cb) {
    if (g.Terminal) { cb(); return; }
    if (_xtermLoading) {
      var tries = 0;
      var iv = setInterval(function () {
        if (g.Terminal) { clearInterval(iv); cb(); }
        else if (++tries > 100) { clearInterval(iv); cb(new Error('xterm load failed')); }
      }, 50);
      return;
    }
    _xtermLoading = true;
    var css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = '/vendor/xterm.css';
    document.head.appendChild(css);
    var js = document.createElement('script');
    js.src = '/vendor/xterm.js';
    js.onload = function () {
      var fit = document.createElement('script');
      fit.src = '/vendor/xterm-addon-fit.js';
      fit.onload = function () { cb(); };
      fit.onerror = function () { cb(new Error('fit load failed')); };
      document.head.appendChild(fit);
    };
    js.onerror = function () { cb(new Error('xterm load failed')); };
    document.head.appendChild(js);
  }

  function _cwdLabel() {
    if (_attachedEntry) return 'agent/' + (_attachedEntry.promptNumber ? ('#' + _attachedEntry.promptNumber) : 'running');
    return '~/orbit';
  }

  function _truncatePath(path) {
    var p = String(path || '~/orbit').replace(/\\/g, '/');
    var parts = p.split('/').filter(Boolean);
    if (parts.length <= 2) return p;
    return parts.slice(-2).join('/');
  }

  function _injectStyles() {
    if (_stylesInjected || document.getElementById('ob-cli-styles')) return;
    _stylesInjected = true;
    var st = document.createElement('style');
    st.id = 'ob-cli-styles';
    st.textContent = [
      '.ob-cli{height:100%;min-height:100%;display:flex;flex-direction:column;background:#1B1C19;color:#E2D7BD;overflow:hidden}',
      '.ob-cli-tabs{flex-shrink:0;display:flex;align-items:center;gap:6px;padding:7px 8px 0;background:#1B1C19;border-bottom:1px solid #0F0F0E;overflow-x:auto;scrollbar-width:none}',
      '.ob-cli-tabs::-webkit-scrollbar{display:none}',
      '.ob-cli-tab{display:inline-flex;align-items:center;gap:6px;padding:7px 10px 8px;border-radius:8px 8px 0 0;background:#252420;color:#E2D7BD;border:0;border-bottom:2px solid #3A8758;font-family:var(--ob-mono);font-size:11px;font-weight:600;white-space:nowrap}',
      '.ob-cli-live{width:6px;height:6px;border-radius:999px;background:#7BE5A2;box-shadow:0 0 0 2px rgba(123,229,162,0.20);animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-cli-attach{margin-left:auto;height:29px;display:inline-flex;align-items:center;gap:5px;border:1px solid #3a3025;border-radius:8px;background:#252420;color:#E2D7BD;font-family:var(--ob-sans);font-size:12px;font-weight:650;padding:0 9px;cursor:pointer}',
      '.ob-cli-bar{flex-shrink:0;height:36px;display:flex;align-items:center;gap:8px;padding:0 12px;background:#EDE5D2;border-bottom:1px solid #D9CCB1;color:#4A3F30}',
      '.ob-cli-cwd{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ob-mono);font-size:11.5px;font-weight:600}',
      '.ob-cli-kbd{margin-left:auto;display:inline-flex;align-items:center;gap:5px;border:1px solid #D9CCB1;background:#fff;border-radius:999px;padding:3px 8px;font-size:11px;font-weight:700;color:#7B4F1E}',
      '.ob-cli-term-wrap{position:relative;flex:1;min-height:0;background:#1B1C19}',
      '.ob-cli-term{position:absolute;inset:0;padding:8px 10px;box-sizing:border-box}',
      '.ob-cli-tap{position:absolute;inset:0;z-index:2;display:grid;place-items:center;background:rgba(27,28,25,0.01);border:0;color:#B5A788;font-family:var(--ob-sans);font-size:12px;font-weight:700}',
      '.ob-cli-tap span{padding:7px 12px;border-radius:999px;background:rgba(15,15,14,0.76);border:1px solid #3a3025;color:#E2D7BD}',
      '.ob-cli-banner{flex-shrink:0;display:flex;align-items:center;gap:8px;padding:8px 10px;font-size:12px;font-weight:650;font-family:var(--ob-sans)}',
      '.ob-cli-banner.k-connecting{background:#252420;color:#B5A788}',
      '.ob-cli-banner.k-error{background:rgba(178,58,58,0.16);color:#F3B6B6}',
      '.ob-cli-banner.k-exit,.ob-cli-banner.k-reconnect{background:rgba(181,138,46,0.18);color:#F2D391}',
      '.ob-cli-spin{width:12px;height:12px;border-radius:999px;border:2px solid rgba(226,215,189,0.25);border-top-color:#7BE5A2;animation:ob-cli-spin .75s linear infinite}',
      '@keyframes ob-cli-spin{to{transform:rotate(360deg)}}',
      '.ob-cli-banner button{margin-left:auto;height:28px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:inherit;font-size:12px;font-weight:750;padding:0 10px}',
      '.ob-cli-scrim{position:fixed;inset:0;z-index:95000;background:rgba(27,20,8,0.45);display:flex;align-items:flex-end;justify-content:center;padding:16px;padding-bottom:calc(16px + var(--ob-safe-bottom,0px))}',
      '.ob-cli-sheet{width:100%;max-width:420px;max-height:72vh;overflow:auto;background:var(--ob-surface,#fff);border-radius:18px 18px 14px 14px;box-shadow:var(--ob-shadow-sheet);animation:ob-cli-rise 180ms cubic-bezier(.2,.7,.3,1)}',
      '@keyframes ob-cli-rise{from{transform:translateY(14px);opacity:0}to{transform:translateY(0);opacity:1}}',
      '.ob-cli-sheet-head{display:flex;align-items:center;gap:9px;padding:14px;border-bottom:1px solid var(--ob-border,#E2D7BD)}',
      '.ob-cli-sheet-title{font-size:15px;font-weight:750;color:var(--ob-text-hi,#2A2117)}',
      '.ob-cli-sheet-x{margin-left:auto;width:34px;height:34px;border-radius:9px;border:1px solid var(--ob-border,#E2D7BD);background:transparent;display:grid;place-items:center}',
      '.ob-cli-arow{width:100%;display:flex;align-items:center;gap:9px;border:0;border-bottom:1px solid var(--ob-border,#E2D7BD);background:var(--ob-bg,#F5F0E8);padding:12px 14px;text-align:left}',
      '.ob-cli-arow:active{background:var(--ob-surface-lo,#F0E9D8)}',
      '.ob-cli-adot{width:8px;height:8px;border-radius:999px;flex-shrink:0}',
      '.ob-cli-anum{font-family:var(--ob-mono);font-size:11px;font-weight:700;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-cli-adesc{min-width:0;flex:1;font-size:13px;font-weight:600;line-height:1.35;color:var(--ob-text-hi,#2A2117);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ob-cli-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;padding:34px 18px;color:var(--ob-text-muted,#8A7E66);font-size:13px;text-align:center}'
    ].join('');
    document.head.appendChild(st);
  }

  function _render() {
    _injectStyles();
    if (g.requestAnimationFrame) g.requestAnimationFrame(_afterRender);
    else setTimeout(_afterRender, 0);
    var label = _attachedEntry ? ('Agent #' + _esc(_attachedEntry.promptNumber || '')) : 'Shell 1';
    return '<div class="ob-cli">' +
      '<div class="ob-cli-tabs">' +
        '<button class="ob-cli-tab" type="button"><span class="ob-cli-live"></span>' + label + '</button>' +
        '<button class="ob-cli-attach" type="button" data-ob-cli-attach="1">' +
          _icon('link', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)') }) + 'Attach</button>' +
      '</div>' +
      '<div class="ob-cli-bar">' +
        '<div class="ob-cli-cwd" title="' + _esc(_cwdLabel()) + '">' + _esc(_truncatePath(_cwdLabel())) + '</div>' +
        '<span class="ob-cli-kbd">' + _icon('keyboard', { size: 13, color: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)') }) + 'cwd</span>' +
      '</div>' +
      '<div class="ob-cli-banner k-connecting" data-ob-cli-banner="1"><span class="ob-cli-spin"></span><span>Connecting...</span></div>' +
      '<div class="ob-cli-term-wrap" data-ob-cli-wrap="1">' +
        '<div class="ob-cli-term" data-ob-cli-term="1"></div>' +
        (_overlayDismissed ? '' : '<button class="ob-cli-tap" type="button" data-ob-cli-tap="1"><span>Tap to type</span></button>') +
      '</div>' +
    '</div>';
  }

  function _afterRender() {
    _wireContent();
    if (!_xtermReady) _initTerminal();
    else {
      _reattachTerm();
      _scheduleResize();
      _focusTerminal();
    }
  }

  function _wireContent() {
    var content = document.getElementById('ob-content');
    if (!content || content._obCliWired) return;
    content._obCliWired = true;
    content.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var attach = t.closest('[data-ob-cli-attach]');
      if (attach && content.contains(attach)) { e.preventDefault(); _showAttachSheet(); return; }
      var retry = t.closest('[data-ob-cli-retry]');
      if (retry && content.contains(retry)) { e.preventDefault(); _connect(null); return; }
      var tap = t.closest('[data-ob-cli-tap]');
      if (tap && content.contains(tap)) { e.preventDefault(); _hideTapOverlay(); _focusTerminal(); }
    });
  }

  function _termHost() {
    var c = document.getElementById('ob-content');
    return c ? c.querySelector('[data-ob-cli-term]') : null;
  }

  function _wrapEl() {
    var c = document.getElementById('ob-content');
    return c ? c.querySelector('[data-ob-cli-wrap]') : null;
  }

  function _initTerminal() {
    _showBanner('connecting', 'Connecting...', false);
    _loadXterm(function (err) {
      if (err) { _showBanner('error', 'Terminal assets unavailable — Retry', true); return; }
      _xtermReady = true;
      if (_term) { _reattachTerm(); _connect(_wsSessionId); return; }
      var FitCtor = (g.FitAddon && (g.FitAddon.FitAddon || g.FitAddon)) ||
        (g.XtermFitAddon && (g.XtermFitAddon.FitAddon || g.XtermFitAddon));
      _term = new g.Terminal({
        cursorBlink: true,
        convertEol: true,
        fontFamily: 'var(--ob-mono, "Geist Mono", Consolas, monospace)',
        fontSize: 12,
        lineHeight: 1.35,
        theme: { background: (globalThis.orbitThemeColor?.('--theme-color-on-background') ?? 'var(--theme-color-on-background)'), foreground: (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)'), cursor: (globalThis.orbitThemeColor?.('--theme-color-inverse-primary') ?? 'var(--theme-color-inverse-primary)'), selectionBackground: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)') }
      });
      if (FitCtor && _term.loadAddon) {
        try { _fitAddon = new FitCtor(); _term.loadAddon(_fitAddon); } catch (_e) { _fitAddon = null; }
      }
      _reattachTerm();
      try {
        if (_keyDisposable) _keyDisposable.dispose();
        _keyDisposable = _term.onKey(function () { _hideTapOverlay(); });
      } catch (_e2) { /* noop */ }
      _connect(null);
    });
  }

  function _reattachTerm() {
    var host = _termHost();
    if (!host || !_term) return;
    if (!host._obCliOpened) {
      try {
        if (_term.element && _term.element.parentNode !== host) host.appendChild(_term.element);
        else _term.open(host);
        host._obCliOpened = true;
      } catch (_e) { /* noop */ }
    }
    var wrap = _wrapEl();
    if (wrap && !_resizeObserver && typeof ResizeObserver !== 'undefined') {
      try {
        _resizeObserver = new ResizeObserver(_scheduleResize);
        _resizeObserver.observe(wrap);
      } catch (_e2) { _resizeObserver = null; }
    }
  }

  function _focusTerminal() {
    try { if (_term && typeof _term.focus === 'function') _term.focus(); } catch (_e) { /* noop */ }
  }

  function _hideTapOverlay() {
    _overlayDismissed = true;
    var el = document.querySelector('[data-ob-cli-tap]');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function _showBanner(kind, msg, withButton) {
    var el = document.querySelector('[data-ob-cli-banner]');
    if (!el) return;
    el.style.display = '';
    var label = withButton
      ? (kind === 'error' ? 'Retry' : (kind === 'exit' ? 'New Shell' : 'Reconnect'))
      : '';
    el.className = 'ob-cli-banner k-' + kind;
    el.innerHTML = (kind === 'connecting' ? '<span class="ob-cli-spin"></span>' : '') +
      '<span>' + _esc(msg) + '</span>' +
      (withButton ? '<button type="button" data-ob-cli-retry="1">' + _esc(label) + '</button>' : '');
  }

  function _hideConnecting() {
    var el = document.querySelector('[data-ob-cli-banner]');
    if (el && el.classList.contains('k-connecting')) el.style.display = 'none';
  }

  function _teardown() {
    if (_inputDisposable) { try { _inputDisposable.dispose(); } catch (_e) { /* noop */ } _inputDisposable = null; }
    if (_ws) {
      var ws = _ws;
      _ws = null;
      _intentionalClose = true;
      ws._obCliIntentionalClose = true;
      try { ws.close(); } catch (_e2) { /* noop */ }
    }
  }

  function _connect(sessionId) {
    _teardown();
    _intentionalClose = false;
    _wsSessionId = sessionId || null;
    _showBanner('connecting', 'Connecting...', false);
    var url = sessionId ? _buildAgentWsUrl(sessionId) : _buildShellWsUrl();
    try { _ws = new WebSocket(url); } catch (_e) { _showBanner('error', 'Connection error — Reconnect', true); return; }

    _ws.onopen = function () {
      var cols = (_term && _term.cols) || 80;
      var rows = (_term && _term.rows) || 24;
      try { _ws.send(JSON.stringify({ type: 'resize', data: { cols: cols, rows: rows } })); } catch (_e) { /* noop */ }
      _scheduleResize();
      _hideConnecting();
    };

    _ws.onmessage = function (e) {
      var msg; try { msg = JSON.parse(e.data); } catch (_err) { return; }
      if (msg.type === 'data') {
        if (_term && typeof _term.write === 'function') _term.write(msg.data || '');
      } else if (msg.type === 'heartbeat') {
        return;
      } else if (msg.type === 'error') {
        _showBanner('error', msg.data || 'Session not available', true);
        if (_wsSessionId) {
          _toast('Agent not PTY-backed — starting fresh shell instead', 'warning', _attachedEntry && _attachedEntry.slug);
          _attachedEntry = null;
          _connect(null);
        }
      } else if (msg.type === 'exit') {
        _showBanner('exit', 'Session ended — tap to restart', true);
      }
    };

    _ws.onerror = function () { _showBanner('error', 'Connection error — Reconnect', true); };
    _ws.onclose = function () {
      if (this._obCliIntentionalClose || _intentionalClose || _ws !== this) return;
      _showBanner('reconnect', 'Connection lost — Reconnect', true);
    };

    if (_inputDisposable) { try { _inputDisposable.dispose(); } catch (_e2) { /* noop */ } }
    try {
      _inputDisposable = _term.onData(function (data) {
        if (_ws && _ws.readyState === 1) {
          try { _ws.send(JSON.stringify({ type: 'input', data: data })); } catch (_e3) { /* noop */ }
        }
      });
    } catch (_e4) { /* noop */ }
  }

  function _scheduleResize() {
    if (!_term) return;
    requestAnimationFrame(function () {
      try {
        if (_fitAddon && typeof _fitAddon.fit === 'function') _fitAddon.fit();
        if (_ws && _ws.readyState === 1) {
          _ws.send(JSON.stringify({ type: 'resize', data: { cols: _term.cols, rows: _term.rows } }));
        }
      } catch (_e) { /* noop */ }
    });
  }

  function _runningEntries() {
    var data = Array.isArray(g._rpPipelineData) ? g._rpPipelineData : [];
    return data.filter(function (entry) { return entry && String(entry.status).toLowerCase() === 'running'; });
  }

  function _sessionIdFor(entry) {
    if (!entry) return null;
    if (entry.sessionId) return entry.sessionId;
    var id = String(entry.id || '');
    return id.indexOf('running-') === 0 ? id.slice(8) : null;
  }

  function _showAttachSheet() {
    if (_sheetOpen) return;
    var root = document.getElementById('ob-mobile-shell') || document.body;
    if (!root) return;
    _sheetOpen = true;
    var rows = _runningEntries();
    var scrim = document.createElement('div');
    scrim.className = 'ob-cli-scrim';
    scrim.setAttribute('role', 'dialog');
    scrim.setAttribute('aria-modal', 'true');
    var body = rows.length ? rows.map(function (entry, idx) {
      var sid = _sessionIdFor(entry);
      var num = entry.promptNumber != null && entry.promptNumber !== '' ? entry.promptNumber : (entry.queueRowId || '');
      var desc = entry.description || entry.title || entry.content || 'Running agent';
      return '<button class="ob-cli-arow" type="button" data-ob-cli-agent="' + idx + '"' + (sid ? '' : ' disabled') + '>' +
        '<span class="ob-cli-adot" style="background:' + _projColor(entry.project || entry.slug) + '"></span>' +
        '<span class="ob-cli-anum">#' + _esc(num) + '</span>' +
        '<span class="ob-cli-adesc">' + _esc(desc) + '</span>' +
        _icon('chevron_right', { size: 16, color: 'var(--ob-text-dim,#B5A788)' }) +
      '</button>';
    }).join('') : '<div class="ob-cli-empty">' + _icon('terminal', { size: 24, color: 'var(--ob-amber,#7B4F1E)' }) + '<div>No agents running</div></div>';
    scrim.innerHTML = '<div class="ob-cli-sheet">' +
      '<div class="ob-cli-sheet-head">' + _icon('link', { size: 18, color: 'var(--ob-amber,#7B4F1E)' }) +
        '<div class="ob-cli-sheet-title">Attach to running agent</div>' +
        '<button class="ob-cli-sheet-x" type="button" data-ob-cli-close="1" aria-label="Close">' + _icon('close', { size: 18, color: 'var(--ob-text,#4A3F30)' }) + '</button>' +
      '</div>' + body + '</div>';

    function close() {
      _sheetOpen = false;
      if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
    }
    scrim.addEventListener('click', function (e) {
      if (e.target === scrim || (e.target.closest && e.target.closest('[data-ob-cli-close]'))) { close(); return; }
      var row = e.target.closest && e.target.closest('[data-ob-cli-agent]');
      if (!row) return;
      var entry = rows[Number(row.getAttribute('data-ob-cli-agent'))];
      var sid = _sessionIdFor(entry);
      if (!sid) return;
      close();
      _attachedEntry = {
        slug: entry.project || entry.slug,
        promptNumber: entry.promptNumber || entry.queueRowId || '',
        description: entry.description || ''
      };
      _teardown();
      if (_term && typeof _term.clear === 'function') { try { _term.clear(); } catch (_e2) { /* noop */ } }
      _connect(sid);
      _toast('Attached to agent — shell history cleared', 'success', _attachedEntry.slug);
      var shell = g.MobileShell;
      if (shell && typeof shell.getActiveTab === 'function' && shell.getActiveTab() === TAB_ID) {
        var content = document.getElementById('ob-content');
        if (content) content.innerHTML = _render();
      }
    });
    root.appendChild(scrim);
  }

  function _register() {
    var s = g.MobileShell;
    if (!s || typeof s.registerTab !== 'function') return false;
    s.registerTab(TAB_ID, {
      render: _render,
      onActivate: function () {
        if (!_xtermReady) _initTerminal();
        else { _scheduleResize(); _focusTerminal(); }
      }
    });
    return true;
  }

  function init() {
    _injectStyles();
    if (!_register()) {
      var tries = 0;
      var iv = setInterval(function () {
        if (_register() || ++tries > 50) clearInterval(iv);
      }, 100);
    }
  }

  g.MobileCLI = {
    render: _render,
    connect: _connect,
    scheduleResize: _scheduleResize,
    showAttachSheet: _showAttachSheet,
    __test: {
      buildShellWsUrl: _buildShellWsUrl,
      buildAgentWsUrl: _buildAgentWsUrl,
      loadXterm: _loadXterm,
      connect: _connect,
      render: _render,
      showAttachSheet: _showAttachSheet,
      runningEntries: _runningEntries,
      sessionIdFor: _sessionIdFor,
      reset: function () {
        _teardown();
        _term = null; _fitAddon = null; _xtermReady = false; _xtermLoading = false;
        _wsSessionId = null; _attachedEntry = null; _overlayDismissed = false; _sheetOpen = false;
      }
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
