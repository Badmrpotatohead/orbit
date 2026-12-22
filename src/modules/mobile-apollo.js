// src/modules/mobile-apollo.js
// Mobile PWA v2.0 — Sub-F-1: Apollo tab chat core.
// Classic <script> — no import/export. Registers the Apollo tab renderer with
// window.MobileShell and talks to the existing mobile chat routes.

(function (g) {
  'use strict';

  var TAB_ID = 'apollo';
  var DEFAULT_MODEL = null; // server chat resolver owns the selection
  var _state = 'idle'; // idle | typing | sending | streaming | error | listening | transcribing
  var _project = null;
  var _model = DEFAULT_MODEL;
  var _answerMetadata = null;
  var _messages = [];
  var _activeConversationId = null;
  var _drawerOpen = false;
  var _projectMenuOpen = false;
  var _history = { state: 'idle', rows: [], err: '' };
  var _currentAbortCtrl = null;
  var _lastUserText = '';
  var _lastError = '';
  var _pendingAssistantIndex = -1;
  var _wired = false;
  var _syncTimer = null;
  var _currentVoiceRec = null;
  var _voicePreviewText = '';
  var _micPointerDownTime = 0;
  var _micPressTimeout = null;
  var _isListeningConfirmed = false;
  var _whisperAvailable = false;
  var _whisperChecked = false;
  var _permissionDeniedShown = false;
  var _apolloSpeakResponses = false;
  var _ttsSessionId = null;
  var _ttsAudio = null;
  var _prefsOpen = false;
  var _apolloSystemPrompt = '';
  var _audioContext = null;
  var _micTouchHandled = false;
  var _apolloHandoffState = 'subtle'; // subtle | warm | active

  // Apollo design-system token block (scoped to this module). Mirrors
  // context/design-references/design_handoff_mobile_pwa/mobile-tokens.js (window.AP).
  var AP = {
    bg:               (globalThis.orbitThemeColor?.('--theme-color-background') ?? 'var(--theme-color-background)'),
    surfaceContainer: (globalThis.orbitThemeColor?.('--theme-color-surface-container') ?? 'var(--theme-color-surface-container)'),
    surfaceHigh:      '#eae8e3',
    surfaceHighest:   '#e3e0d9',
    onSurface:        (globalThis.orbitThemeColor?.('--theme-color-on-background') ?? 'var(--theme-color-on-background)'),
    onSurfaceVariant: (globalThis.orbitThemeColor?.('--theme-color-on-surface-variant') ?? 'var(--theme-color-on-surface-variant)'),
    onSurfaceMuted:   (globalThis.orbitThemeColor?.('--semantic-on-surface-muted') ?? 'var(--semantic-on-surface-muted)'),
    outline:          '#887364',
    outlineVariant:   (globalThis.orbitThemeColor?.('--theme-color-outline-variant') ?? 'var(--theme-color-outline-variant)'),
    outlineFaint:     '#ece4d8',
    primary:          (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)'),
    primaryContainer: (globalThis.orbitThemeColor?.('--theme-color-primary-container') ?? 'var(--theme-color-primary-container)'),
    inversePrimary:   (globalThis.orbitThemeColor?.('--theme-color-inverse-primary') ?? 'var(--theme-color-inverse-primary)'),
    glow:             (globalThis.orbitThemeColor?.('--theme-color-inverse-primary') ?? 'var(--theme-color-inverse-primary)'),
    msgBg:            '#e4ede8',
    sans:             "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif",
    mono:             "'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace",
  };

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

  function _projects() {
    var data = g._rpStatusData;
    var arr = data && Array.isArray(data.projects) ? data.projects : [];
    return arr.map(function (p) {
      if (typeof p === 'string') return { slug: p, name: p };
      var slug = p.slug || p.project || p.id || p.name || '';
      return { slug: slug, name: p.display_name || p.displayName || p.name || slug };
    }).filter(function (p) { return !!p.slug; });
  }

  function _projectName(slug) {
    var p = _projects().find(function (x) { return x.slug === slug; });
    return p ? p.name : (slug || 'default');
  }

  function _ensureProject() {
    if (_project) return _project;
    try {
      var saved = g.localStorage && g.localStorage.getItem('ob-apollo-project');
      if (saved) _project = saved;
    } catch (_e) { /* noop */ }
    if (!_project) {
      var ps = _projects();
      _project = ps.length ? ps[0].slug : 'default';
    }
    return _project;
  }

  function _isMobile() {
    try {
      return window.innerWidth < 900 || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    } catch (_e) { return true; }
  }

  function _relTime(iso) {
    if (typeof g.rpPipelineRelativeTime === 'function') { try { return g.rpPipelineRelativeTime(iso) || ''; } catch (_e) { return ''; } }
    if (!iso) return '';
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    var sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (sec < 60) return 'now';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    return Math.floor(hr / 24) + 'd ago';
  }

  function _contentEl() { return document.getElementById('ob-content'); }
  function _shellRoot() { return document.getElementById('ob-mobile-shell'); }
  function _onApolloTab() {
    var s = g.MobileShell;
    return !!(s && typeof s.getActiveTab === 'function' && s.getActiveTab() === TAB_ID);
  }

  function _injectStyles() {
    if (document.getElementById('ob-ap-styles')) return;
    var st = document.createElement('style');
    st.id = 'ob-ap-styles';
    st.textContent = [
      'body.ob-apollo-mobile-active #ob-topbar{display:none}',
      '.ob-ap{height:100%;min-height:100%;display:flex;flex-direction:column;background:' + AP.bg + ';color:' + AP.onSurface + ';font-family:' + AP.sans + '}',
      '.ob-ap-top{flex-shrink:0;background:' + AP.bg + ';border-bottom:1px solid ' + AP.outlineFaint + ';padding:8px 10px 8px;display:flex;align-items:center;gap:8px}',
      '.ob-ap-iconbtn{width:36px;height:36px;border-radius:8px;border:none;background:transparent;display:grid;place-items:center;color:' + AP.onSurfaceVariant + ';cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-ap-title{flex:1;min-width:0;display:flex;align-items:center;gap:7px}',
      '.ob-ap-dot{width:8px;height:8px;border-radius:999px;display:inline-block;flex-shrink:0}',
      '.ob-ap-orb{width:16px;height:16px;border-radius:999px;flex-shrink:0;background:radial-gradient(circle at 32% 30%, #ffb77d 0%, #b15f00 55%, #8d4b00 100%);box-shadow:0 0 0 1px rgba(0,0,0,0.06)}',
      '.ob-ap-handoff{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 11px 0 9px;border-radius:999px;font-size:11.5px;font-weight:600;font-family:' + AP.sans + ';cursor:pointer}',
      '.ob-ap-ctxbar{flex-shrink:0}',
      '.ob-ap-statusrow{display:flex;align-items:center;gap:8px;padding:8px 14px 0;flex-wrap:wrap}',
      '.ob-ap-chip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px 0 8px;border-radius:999px;background:' + AP.surfaceContainer + ';color:' + AP.onSurfaceVariant + ';font-size:11px;font-weight:500;font-family:' + AP.sans + '}',
      '.ob-ap-ctx{flex-shrink:0;height:26px;display:flex;align-items:center;padding:0 14px;background:' + AP.bg + ';border-bottom:1px solid ' + AP.outlineFaint + ';font-size:10.5px;font-weight:600;color:' + AP.onSurfaceMuted + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ob-ap-main{flex:1;min-height:0;position:relative;display:flex;flex-direction:column;background:' + AP.bg + '}',
      '.ob-ap-thread{flex:1;min-height:0;overflow:auto;-webkit-overflow-scrolling:touch;padding:14px 14px 18px;display:flex;flex-direction:column;gap:16px}',
      '.ob-ap-empty{margin:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:8px;color:#9A7A54;min-height:260px}',
      '.ob-ap-empty-disc{width:62px;height:62px;border-radius:999px;background:rgba(141,75,0,0.10);display:grid;place-items:center}',
      '.ob-ap-empty-t{font-size:16px;font-weight:800;color:#6D4A29}',
      '.ob-ap-msg{display:flex;width:100%}',
      '.ob-ap-msg.user{justify-content:flex-end}',
      '.ob-ap-user-bubble{max-width:82%;background:' + AP.surfaceHigh + ';color:' + AP.onSurface + ';border-radius:20px 20px 6px 20px;padding:10px 14px;font-size:13.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;font-family:' + AP.sans + '}',
      '.ob-ap-assist{max-width:92%;position:relative;padding-left:4px}',
      '.ob-ap-curl{position:absolute;left:0;top:4px;bottom:4px;width:6px;display:flex;flex-direction:column;filter:drop-shadow(0 0 6px rgba(255,183,125,0.50));pointer-events:none}',
      '.ob-ap-curl-line{width:2px;flex:1;background:linear-gradient(180deg,#ffb77d 0%,#b15f00 100%);margin-left:2px}',
      '.ob-ap-assist-card{background:' + AP.msgBg + ';border-radius:12px;padding:10px 14px 10px 18px;font-family:' + AP.sans + ';font-size:13.5px;line-height:1.5;color:' + AP.onSurface + ';white-space:pre-wrap;word-break:break-word}',
      '.ob-ap-dots{display:inline-flex;gap:4px;color:#B15F00}',
      '.ob-ap-dots span{animation:ob-ap-pulse 1s ease-in-out infinite}',
      '.ob-ap-dots span:nth-child(2){animation-delay:.16s}.ob-ap-dots span:nth-child(3){animation-delay:.32s}',
      '@keyframes ob-ap-pulse{0%,100%{opacity:.25;transform:translateY(0)}50%{opacity:1;transform:translateY(-2px)}}',
      '.ob-ap-error{margin:0 14px 10px;padding:10px 12px;border-radius:10px;border:1px solid rgba(178,58,58,0.25);background:rgba(178,58,58,0.08);color:#B23A3A;font-size:12.5px;display:flex;align-items:center;gap:8px}',
      '.ob-ap-error button{margin-left:auto;border:none;border-radius:8px;background:#B23A3A;color:#fff;padding:7px 10px;font:600 12px "Plus Jakarta Sans",system-ui;cursor:pointer}',
      '.ob-ap-input{flex-shrink:0;padding:10px 12px calc(12px + var(--ob-safe-bottom,0px));border-top:1px solid ' + AP.outlineFaint + ';background:' + AP.bg + '}',
      '.ob-ap-compose{display:flex;align-items:flex-end;gap:8px;background:#fff;border:1px solid ' + AP.outlineVariant + ';border-radius:20px;padding:8px 8px 8px 12px;box-shadow:0 6px 18px -14px rgba(141,75,0,.35)}',
      '.ob-ap-compose:focus-within{border-color:' + AP.primaryContainer + ';box-shadow:0 0 0 3px rgba(255,183,125,0.18),0 6px 18px -14px rgba(141,75,0,0.25)}',
      '.ob-ap-ta{flex:1;min-height:24px;max-height:112px;resize:none;border:none;outline:none;background:transparent;color:' + AP.onSurface + ';font:500 13.5px/1.45 "Plus Jakarta Sans",system-ui;padding:4px 0;overflow:auto}',
      '.ob-ap-ta::placeholder{color:#9A9186}',
      '.ob-ap-round{width:36px;height:36px;border-radius:999px;border:1px solid ' + AP.outlineVariant + ';background:transparent;display:grid;place-items:center;cursor:pointer;flex-shrink:0;color:' + AP.onSurfaceVariant + '}',
      '.ob-ap-round:disabled{opacity:.45;cursor:default}',
      '.ob-ap-send{background:' + AP.primary + ';border-color:' + AP.primary + ';color:#fff;box-shadow:0 6px 14px -6px rgba(141,75,0,0.55)}',
      '.ob-ap-stop{width:auto;padding:0 12px;display:inline-flex;gap:6px;align-items:center;background:#B23A3A;border-color:#B23A3A;color:#fff;font:700 12px "Plus Jakarta Sans",system-ui}',
      '.ob-ap-scrim{position:absolute;inset:0;z-index:30;background:rgba(40,28,16,.30)}',
      '.ob-ap-drawer{position:absolute;top:0;bottom:0;left:0;z-index:31;width:80vw;max-width:360px;background:#F7F5F1;border-right:1px solid ' + AP.outlineVariant + ';box-shadow:18px 0 34px -26px rgba(40,28,16,.55);display:flex;flex-direction:column;animation:ob-ap-slide 180ms cubic-bezier(.2,.7,.3,1)}',
      '@keyframes ob-ap-slide{from{transform:translateX(-18px);opacity:.4}to{transform:translateX(0);opacity:1}}',
      '.ob-ap-d-head{padding:10px;border-bottom:1px solid rgba(219,194,176,.65)}',
      '.ob-ap-new{width:100%;height:36px;border-radius:9px;background:#fff;border:1px solid ' + AP.outlineVariant + ';color:' + AP.primary + ';font:700 13px "Plus Jakarta Sans",system-ui;display:flex;align-items:center;justify-content:center;gap:8px;cursor:pointer}',
      '.ob-ap-proj-pill{margin-top:8px;width:100%;height:32px;border-radius:8px;border:1px solid ' + AP.outlineVariant + ';background:#FDFBF7;color:#4E4033;display:flex;align-items:center;gap:7px;padding:0 9px;font:700 12px "Plus Jakarta Sans",system-ui;cursor:pointer}',
      '.ob-ap-proj-menu{margin-top:6px;background:#fff;border:1px solid ' + AP.outlineVariant + ';border-radius:8px;overflow:hidden}',
      '.ob-ap-proj-opt{width:100%;height:32px;border:none;background:transparent;color:#4E4033;display:flex;align-items:center;gap:7px;padding:0 9px;text-align:left;font:600 12px "Plus Jakarta Sans",system-ui;cursor:pointer}',
      '.ob-ap-proj-opt:active,.ob-ap-proj-opt.is-active{background:' + AP.surfaceContainer + ';color:' + AP.primary + '}',
      '.ob-ap-hbody{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;padding:8px 0}',
      '.ob-ap-hrow-wrap{position:relative;overflow:hidden}',
      '.ob-ap-hrow{position:relative;z-index:2;min-height:44px;width:100%;border:none;background:transparent;text-align:left;padding:7px 12px;display:flex;align-items:center;gap:8px;cursor:pointer;transition:transform 140ms ease}',
      '.ob-ap-hrow-wrap.is-delete .ob-ap-hrow{transform:translateX(-72px)}',
      '.ob-ap-hmain{flex:1;min-width:0}.ob-ap-htitle{font-size:12.5px;font-weight:700;color:' + AP.onSurface + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ob-ap-htime{font-family:"JetBrains Mono",monospace;font-size:10px;color:#8A7E66;margin-top:2px}',
      '.ob-ap-del{position:absolute;right:0;top:0;bottom:0;width:72px;border:none;background:#B23A3A;color:#fff;font:700 12px "Plus Jakarta Sans",system-ui;z-index:1;cursor:pointer}',
      '.ob-ap-state{padding:34px 18px;text-align:center;color:#8A7E66;font-size:13px;line-height:1.5}',
      '.ob-ap-spin{width:16px;height:16px;border-radius:50%;border:2px solid rgba(141,75,0,.22);border-top-color:' + AP.primary + ';animation:ob-ap-spin .7s linear infinite;margin:0 auto 10px}',
      '@keyframes ob-ap-spin{to{transform:rotate(360deg)}}',
      '.ob-ap-state button{margin-top:10px;border:none;border-radius:8px;background:' + AP.primary + ';color:#fff;padding:8px 12px;font:700 12px "Plus Jakarta Sans",system-ui;cursor:pointer}',
      '.ob-ap-d-tabs{display:flex;gap:4px;margin-top:8px}',
      '.ob-ap-d-tab{flex:1;height:28px;border:1px solid ' + AP.outlineVariant + ';border-radius:7px;background:transparent;color:#5B4C3B;font:700 11px "Plus Jakarta Sans",system-ui;cursor:pointer}',
      '.ob-ap-d-tab.is-active{background:' + AP.primary + ';border-color:' + AP.primary + ';color:#fff}',
      '.ob-ap-prefs-body{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;padding:14px 14px 20px}',
      '.ob-ap-prefs-section{margin-bottom:14px}',
      '.ob-ap-prefs-label{display:block;font-size:11px;font-weight:800;color:#5B4C3B;margin-bottom:5px;text-transform:uppercase;letter-spacing:0.3px}',
      '.ob-ap-prefs-select{width:100%;height:34px;border:1px solid ' + AP.outlineVariant + ';border-radius:8px;background:#fff;color:' + AP.onSurface + ';font:600 12.5px "Plus Jakarta Sans",system-ui;padding:0 9px;cursor:pointer;-webkit-appearance:auto}',
      '.ob-ap-prefs-select:focus{outline:none;border-color:' + AP.primary + ';box-shadow:0 0 0 2px rgba(141,75,0,.15)}',
      '.ob-ap-prefs-ta{width:100%;min-height:72px;border:1px solid ' + AP.outlineVariant + ';border-radius:8px;background:#fff;color:' + AP.onSurface + ';font:500 12.5px/1.45 "Plus Jakarta Sans",system-ui;padding:8px 10px;resize:vertical;box-sizing:border-box}',
      '.ob-ap-prefs-ta:focus{outline:none;border-color:' + AP.primary + ';box-shadow:0 0 0 2px rgba(141,75,0,.15)}',
      '.ob-ap-prefs-check{display:flex;align-items:center;gap:9px;cursor:pointer;padding:4px 0}',
      '.ob-ap-prefs-check input[type=checkbox]{accent-color:' + AP.primary + ';width:16px;height:16px;cursor:pointer}',
      '.ob-ap-prefs-check span{font-size:12.5px;font-weight:700;color:' + AP.onSurface + '}',
      '.ob-ap-listening-dot{animation:ob-ap-listening-pulse 1.4s ease-out infinite}',
      '@keyframes ob-ap-listening-pulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.4);opacity:.5}}',
      '.ob-ap-waveform{display:flex;align-items:center;justify-content:center;gap:2px;height:20px}',
      '.ob-ap-wavebar{width:2px;border-radius:1px;background:linear-gradient(180deg,#ffb77d 0%,#8d4b00 100%);transform-origin:center}',
      '@keyframes ob-ap-wave{0%{transform:scaleY(0.3)}100%{transform:scaleY(1)}}'
    ].join('');
    document.head.appendChild(st);
  }

  function _syncShellClass() {
    if (!document.body) return;
    document.body.classList.toggle('ob-apollo-mobile-active', _onApolloTab());
  }

  function _renderTopBar() {
    return '<div class="ob-ap-top">' +
      '<button class="ob-ap-iconbtn" type="button" data-ob-ap-history="1" aria-label="Open conversation history">' +
        _icon('menu', { size: 22, color: AP.onSurfaceVariant }) + '</button>' +
      '<div class="ob-ap-title">' +
        '<span class="ob-ap-orb"></span>' +
        '<span style="font-size:14px;font-weight:700;color:' + AP.onSurface + ';letter-spacing:-0.2px">Apollo</span>' +
        '<span style="font-family:' + AP.mono + ';font-size:10.5px;color:' + AP.onSurfaceMuted + ';letter-spacing:0.4px;margin-left:2px">orbit</span>' +
      '</div>' +
      _handoffPillHtml() +
    '</div>';
  }

  function _handoffPillHtml() {
    var s = _apolloHandoffState;
    var style;
    if (s === 'active') {
      style = 'background:rgba(255,183,125,0.16);border:1px solid rgba(177,95,0,0.40);color:' + AP.primary +
        ';box-shadow:0 0 12px rgba(255,183,125,0.35)';
    } else if (s === 'warm') {
      style = 'background:rgba(255,183,125,0.16);border:1px solid rgba(177,95,0,0.40);color:' + AP.primary;
    } else {
      style = 'background:transparent;border:1px solid ' + AP.outlineVariant + ';color:' + AP.onSurfaceVariant;
    }
    return '<button class="ob-ap-handoff" type="button" data-ob-ap-handoff="1" aria-label="Hand off" style="' + style + '">' +
      '<svg width="11" height="11" viewBox="0 0 12 12"><path d="M3 9 L9 3 M9 3 H4 M9 3 V8" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      'Hand off</button>';
  }

  function _contextPct() {
    return Math.min(1, _messages.length / 20);
  }

  function _contextBarHtml() {
    if (_messages.length < 8) {
      return '<div class="ob-ap-ctxbar" data-ob-ap-ctxbar="1" style="height:3px;background:transparent"></div>';
    }
    var pct = _contextPct();
    var high = _messages.length >= 16;
    var fill = high
      ? 'linear-gradient(90deg,#d97a5a 0%,#c84a3a 100%)'
      : 'linear-gradient(90deg,#d8a06a 0%,#b15f00 100%)';
    var glow = high ? ';box-shadow:0 0 8px rgba(200,74,58,0.45)' : '';
    return '<div class="ob-ap-ctxbar" data-ob-ap-ctxbar="1" style="height:3px;background:' + AP.outlineFaint + '">' +
      '<div style="width:' + (pct * 100) + '%;height:100%;background:' + fill + glow + '"></div></div>';
  }

  function _modelLabel() {
    var label = _model === 'claude-haiku-5-5' ? 'Claude Haiku 5.5' : _model === 'gpt-6-luna' ? 'GPT-6 Luna' : (_model || 'Apollo');
    if (_answerMetadata && _answerMetadata.fallbackFrom === 'claude-haiku-5-5') label = 'Answered by Luna - Haiku was unavailable for this reply.';
    return label + (_answerMetadata && _answerMetadata.covered === true ? ' · Included with your Orbit plan' : '');
  }

  function _statusRowHtml() {
    var pct = _contextPct();
    return '<div class="ob-ap-statusrow" data-ob-ap-statusrow="1">' +
      '<span class="ob-ap-chip">' +
        '<span style="width:6px;height:6px;border-radius:999px;background:#1d8e4a;box-shadow:0 0 0 3px rgba(29,142,74,0.14)"></span>' +
        _esc(_modelLabel()) +
      '</span>' +
      '<span class="ob-ap-chip">' +
        _icon('folder_open', { size: 11, color: AP.onSurfaceVariant }) +
        _esc(_ensureProject() + '/main') +
      '</span>' +
      '<span style="margin-left:auto;font-family:' + AP.mono + ';font-size:10.5px;color:' + AP.onSurfaceMuted + '">' +
        Math.round(pct * 100) + '% ctx</span>' +
    '</div>';
  }

  function _emptyHtml() {
    return '<div class="ob-ap-empty">' +
      '<div class="ob-ap-empty-disc">' + _icon('smart_toy', { size: 34, color: '#9A6A35' }) + '</div>' +
      '<div class="ob-ap-empty-t">What are you working on?</div>' +
    '</div>';
  }

  function _msgHtml(m, idx) {
    if (m.role === 'user') {
      return '<div class="ob-ap-msg user" data-ob-ap-msg="' + idx + '"><div class="ob-ap-user-bubble">' + _esc(m.content) + '</div></div>';
    }
    var loading = m.loading && !m.content;
    var curl = '<span class="ob-ap-curl">' +
      '<svg width="6" height="6" viewBox="0 0 6 6"><path d="M 6 1 Q 1 1 1 6" stroke="#ffb77d" stroke-width="2" fill="none" stroke-linecap="round"/></svg>' +
      '<span class="ob-ap-curl-line"></span>' +
      '<svg width="6" height="6" viewBox="0 0 6 6"><path d="M 1 0 Q 1 5 6 5" stroke="#b15f00" stroke-width="2" fill="none" stroke-linecap="round"/></svg>' +
    '</span>';
    return '<div class="ob-ap-msg assistant" data-ob-ap-msg="' + idx + '">' +
      '<div class="ob-ap-assist">' +
        curl +
        '<div class="ob-ap-assist-card">' +
          (loading
            ? '<span class="ob-ap-dots" data-ob-ap-loading="1"><span>●</span><span>●</span><span>●</span></span>'
            : _esc(m.content)) +
        '</div>' +
      '</div></div>';
  }

  function _threadHtml() {
    return '<div class="ob-ap-thread" data-ob-ap-thread="1">' +
      (_messages.length ? _messages.map(_msgHtml).join('') : _emptyHtml()) +
    '</div>';
  }

  function _inputHtml() {
    if (_state === 'listening') {
      var barsHtml = '';
      for (var i = 0; i < 22; i++) {
        var h = 4 + ((i * 17) % 14);
        var dur = 0.62 + ((i * 0.7) % 0.48);
        var delay = (i * 0.07) % 0.32;
        barsHtml += '<span class="ob-ap-wavebar" style="height:' + h + 'px;animation:ob-ap-wave ' + dur + 's ease-in-out ' + delay + 's infinite alternate;opacity:' + (0.45 + ((i * 13) % 45) / 100) + '"></span>';
      }

      return '<div class="ob-ap-input ob-ap-listening-state">' +
        '<div class="ob-ap-compose" style="flex-direction:column;align-items:stretch;padding:12px 16px;border-color:' + AP.primaryContainer + ';box-shadow:0 0 0 3px rgba(255,183,125,0.18)">' +
          '<div style="display:flex;align-items:center;gap:10px;min-height:22px">' +
            '<span style="display:inline-flex;align-items:center;gap:6px">' +
              '<span class="ob-ap-listening-dot" style="width:7px;height:7px;border-radius:999px;background:' + AP.primary + '"></span>' +
              '<span style="font-size:10.5px;font-weight:700;color:' + AP.primary + ';text-transform:uppercase;letter-spacing:0.5px">Listening</span>' +
            '</span>' +
            '<div class="ob-ap-waveform">' +
              barsHtml +
            '</div>' +
            '<span style="font-family:\'JetBrains Mono\',monospace;font-size:11px;color:#8A7E66">Voice</span>' +
          '</div>' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px">' +
            '<button class="ob-ap-listen-cancel" type="button" style="background:transparent;border:none;color:#B23A3A;font-weight:700;font-size:12px;cursor:pointer;padding:4px 0" data-ob-ap-voice-cancel="1">Cancel</button>' +
            '<span style="font-size:10.5px;font-weight:600;color:#8A7E66;text-transform:uppercase;letter-spacing:0.5px">Release to send</span>' +
            '<button class="ob-ap-round" type="button" style="background:' + AP.primary + ';border-color:' + AP.primary + ';color:#fff;cursor:pointer;width:34px;height:34px" data-ob-ap-mic="1">' +
              _icon('mic', { size: 18, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '</button>' +
          '</div>' +
        '</div></div>';
    }

    if (_state === 'transcribing') {
      var val = _voicePreviewText || 'Transcribing...';
      return '<div class="ob-ap-input ob-ap-transcribing-state">' +
        '<div class="ob-ap-compose" style="flex-direction:column;align-items:stretch;padding:10px 12px;border-color:#DBC2B0">' +
          '<div style="display:flex;align-items:center;gap:8px">' +
            '<textarea class="ob-ap-ta" data-ob-ap-input="1" rows="1" disabled style="color:#9A9186;flex:1">' + _esc(val) + '</textarea>' +
            '<button class="ob-ap-round" type="button" disabled style="opacity:0.45">' +
              _icon('mic', { size: 18, color: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)') }) + '</button>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:6px;margin-top:6px;padding-left:4px">' +
            '<div class="ob-ap-spin" style="margin:0;width:12px;height:12px;border-width:1.5px"></div>' +
            '<span style="font-size:11px;font-weight:700;color:' + AP.primary + ';text-transform:uppercase;letter-spacing:0.5px">Transcribing...</span>' +
          '</div>' +
        '</div></div>';
    }

    var streaming = _state === 'sending' || _state === 'streaming';
    var disabled = streaming ? ' disabled' : '';

    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    var voiceSupported = _whisperAvailable || !!SR;
    var micTitle = _whisperAvailable ? 'Hold to speak with Whisper' : (SR ? 'Hold to speak' : 'Voice not supported on this device');
    var micBtn = '<button class="ob-ap-round" type="button" ' +
      'style="' + (voiceSupported ? 'color:' + AP.primary + ';cursor:pointer' : 'color:#8A7E66;opacity:0.45;cursor:default') + '" ' +
      'title="' + _esc(micTitle) + '" ' +
      'aria-label="' + _esc(micTitle) + '" ' +
      'data-ob-ap-mic="1">' +
      _icon(_whisperAvailable ? 'graphic_eq' : 'mic', { size: 18, color: voiceSupported ? AP.primary : (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)') }) + '</button>';

    var val = _voicePreviewText || '';
    var inputColor = _voicePreviewText ? 'color:#9A9186' : '';
    var inputAttrs = _voicePreviewText ? ' disabled' : disabled;

    return '<div class="ob-ap-input">' +
      '<div class="ob-ap-compose">' +
        '<textarea class="ob-ap-ta" data-ob-ap-input="1" rows="1" placeholder="Ask Apollo..."' + inputAttrs + ' style="' + inputColor + '">' + _esc(val) + '</textarea>' +
        micBtn +
        (streaming
          ? '<button class="ob-ap-round ob-ap-stop" type="button" data-ob-ap-stop="1">' +
              _icon('stop', { size: 16, fill: 1, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '<span>Stop</span></button>'
          : '<button class="ob-ap-round ob-ap-send" type="button" data-ob-ap-send="1" ' + (val.trim() ? '' : 'disabled') + ' aria-label="Send">' +
              _icon('arrow_upward', { size: 18, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '</button>') +
      '</div></div>';
  }

  function _errorHtml() {
    if (_state !== 'error') return '';
    return '<div class="ob-ap-error" data-ob-ap-error="1">' +
      '<span>' + _esc(_lastError || 'Apollo couldn\'t respond - try again') + '</span>' +
      '<button type="button" data-ob-ap-retry="1">Retry</button></div>';
  }

  function _historyBodyHtml() {
    if (_history.state === 'loading') return '<div class="ob-ap-state"><div class="ob-ap-spin"></div>Loading history...</div>';
    if (_history.state === 'error') return '<div class="ob-ap-state">Couldn\'t load history<br><button type="button" data-ob-ap-history-retry="1">Retry</button></div>';
    if (!_history.rows.length) return '<div class="ob-ap-state">No past conversations</div>';
    return _history.rows.map(function (r) {
      var title = r.preview || 'Untitled conversation';
      if (title.length > 40) title = title.slice(0, 40) + '...';
      return '<div class="ob-ap-hrow-wrap" data-ob-ap-hwrap="' + _esc(r.id) + '">' +
        '<button class="ob-ap-hrow" type="button" data-ob-ap-load="' + _esc(r.id) + '">' +
          '<span class="ob-ap-dot" style="background:' + _esc(_projColor(r.project || _project)) + '"></span>' +
          '<span class="ob-ap-hmain"><span class="ob-ap-htitle">' + _esc(title) + '</span>' +
          '<span class="ob-ap-htime">' + _esc(_relTime(r.timestamp)) + '</span></span>' +
        '</button>' +
        '<button class="ob-ap-del" type="button" data-ob-ap-delete="' + _esc(r.id) + '">Delete</button>' +
      '</div>';
    }).join('');
  }

  function _projectMenuHtml() {
    if (!_projectMenuOpen) return '';
    var ps = _projects();
    if (!ps.length) return '<div class="ob-ap-proj-menu"><div class="ob-ap-state" style="padding:12px">No projects</div></div>';
    return '<div class="ob-ap-proj-menu">' + ps.map(function (p) {
      return '<button class="ob-ap-proj-opt' + (p.slug === _project ? ' is-active' : '') + '" type="button" data-ob-ap-project="' + _esc(p.slug) + '">' +
        '<span class="ob-ap-dot" style="background:' + _esc(_projColor(p.slug)) + '"></span>' + _esc(p.name) + '</button>';
    }).join('') + '</div>';
  }

  function _prefsHtml() {
    return '<div class="ob-ap-prefs-body">' +
      '<div class="ob-ap-prefs-section"><div class="ob-ap-prefs-label">Model</div><div class="ob-ap-prefs-fixed">GPT-5.6 Luna (included)</div></div>' +
      '<div class="ob-ap-prefs-section">' +
        '<label class="ob-ap-prefs-label" for="ob-ap-sysprompt">System Prompt</label>' +
        '<textarea class="ob-ap-prefs-ta" id="ob-ap-sysprompt" data-ob-ap-pref-sysprompt="1" placeholder="Custom instructions for Apollo (optional)...">' + _esc(_apolloSystemPrompt) + '</textarea>' +
      '</div>' +
      '<div class="ob-ap-prefs-section">' +
        '<label class="ob-ap-prefs-check">' +
          '<input type="checkbox" data-ob-ap-pref-speak="1"' + (_apolloSpeakResponses ? ' checked' : '') + '>' +
          '<span>Speak responses</span>' +
        '</label>' +
      '</div>' +
    '</div>';
  }

  function _drawerHtml() {
    if (!_drawerOpen) return '';
    var tabs = '<div class="ob-ap-d-tabs">' +
      '<button class="ob-ap-d-tab' + (!_prefsOpen ? ' is-active' : '') + '" type="button" data-ob-ap-d-tab="history">History</button>' +
      '<button class="ob-ap-d-tab' + (_prefsOpen ? ' is-active' : '') + '" type="button" data-ob-ap-d-tab="prefs">Preferences</button>' +
    '</div>';
    return '<div class="ob-ap-scrim" data-ob-ap-close-drawer="1"></div>' +
      '<aside class="ob-ap-drawer" data-ob-ap-drawer="1">' +
        '<div class="ob-ap-d-head">' +
          '<button class="ob-ap-new" type="button" data-ob-ap-new="1">' + _icon('add', { size: 15, color: (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') }) + 'New chat</button>' +
          (!_prefsOpen
            ? '<button class="ob-ap-proj-pill" type="button" data-ob-ap-project-menu="1">' +
                '<span class="ob-ap-dot" style="background:' + _esc(_projColor(_project)) + '"></span>' +
                '<span style="flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + _esc(_projectName(_project)) + '</span>' +
                _icon('expand_more', { size: 14, color: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)') }) + '</button>' +
              _projectMenuHtml()
            : '') +
          tabs +
        '</div>' +
        (_prefsOpen ? _prefsHtml() : '<div class="ob-ap-hbody">' + _historyBodyHtml() + '</div>') +
      '</aside>';
  }

  function _render() {
    _injectStyles();
    _ensureProject();
    _syncShellClass();
    if (g.requestAnimationFrame) g.requestAnimationFrame(_afterRender);
    else setTimeout(_afterRender, 0);
    return '<div class="ob-ap">' + _renderTopBar() + _contextBarHtml() +
      '<div class="ob-ap-main">' + _statusRowHtml() + _threadHtml() + _errorHtml() + _inputHtml() + _drawerHtml() + '</div>' +
    '</div>';
  }

  function _rerender() {
    if (!_onApolloTab()) return;
    var c = _contentEl();
    if (!c) return;
    c.innerHTML = _render();
  }

  function _replaceThreadOnly() {
    var thread = document.querySelector('[data-ob-ap-thread]');
    if (!thread) { _rerender(); return; }
    var nearBottom = _isNearBottom(thread);
    thread.outerHTML = _threadHtml();
    _refreshContextChrome();
    if (nearBottom) _scrollBottom();
  }

  function _refreshContextChrome() {
    var bar = document.querySelector('[data-ob-ap-ctxbar]');
    if (bar) bar.outerHTML = _contextBarHtml();
    var sr = document.querySelector('[data-ob-ap-statusrow]');
    if (sr) sr.outerHTML = _statusRowHtml();
  }

  function _isNearBottom(el) {
    if (!el) return true;
    return (el.scrollHeight - el.scrollTop - el.clientHeight) <= 80;
  }

  function _scrollBottom() {
    var el = document.querySelector('[data-ob-ap-thread]');
    if (el) el.scrollTop = el.scrollHeight;
  }

  function _afterRender() {
    _syncShellClass();
    var c = _contentEl();
    if (!c || c._obApWired) return;
    c._obApWired = true;
    c.addEventListener('click', _onClick);
    c.addEventListener('input', _onInput);
    c.addEventListener('change', _onChange);
    c.addEventListener('keydown', _onKeyDown);
    c.addEventListener('touchstart', _onTouchStart, { passive: true });
    c.addEventListener('touchstart', function (e) {
      var btn = e.target && e.target.closest && e.target.closest('[data-ob-ap-mic]');
      if (!btn) return;
      e.preventDefault(); // block synthetic pointerdown to avoid double-fire
      _micTouchHandled = true;
      _onMicPointerDown(e);
    }, { passive: false });
    c.addEventListener('pointerdown', _onPointerDown);
    _autoSize(c.querySelector('[data-ob-ap-input]'));
  }

  function _onChange(e) {
    var t = e.target;
    if (!t) return;
    if (t.getAttribute('data-ob-ap-pref-sysprompt') !== null) {
      _apolloSystemPrompt = t.value || '';
      try { g.localStorage.setItem('apollo-system-prompt', _apolloSystemPrompt); } catch (_e) { /* noop */ }
      _showToast('System prompt saved', 'success');
      return;
    }
    if (t.getAttribute('data-ob-ap-pref-speak') !== null) {
      _apolloSpeakResponses = t.checked;
      try { g.localStorage.setItem('apollo-speak-responses', String(_apolloSpeakResponses)); } catch (_e) { /* noop */ }
      _showToast(_apolloSpeakResponses ? 'Responses will be spoken' : 'Voice responses muted', 'success');
      if (!_apolloSpeakResponses) _stopTts();
      return;
    }
  }

  function _onPointerDown(e) {
    var btn = e.target && e.target.closest && e.target.closest('[data-ob-ap-mic]');
    if (btn) {
      if (_micTouchHandled) { _micTouchHandled = false; return; } // already fired via touchstart
      _onMicPointerDown(e);
    }
  }

  function _onInput(e) {
    var ta = e.target && e.target.closest && e.target.closest('[data-ob-ap-input]');
    if (!ta) return;
    _autoSize(ta);
    if (_state === 'idle' || _state === 'typing') _state = String(ta.value || '').trim() ? 'typing' : 'idle';
    _setSendEnabled(!!String(ta.value || '').trim() && (_state === 'typing' || _state === 'idle'));
  }

  function _onKeyDown(e) {
    var ta = e.target && e.target.closest && e.target.closest('[data-ob-ap-input]');
    if (!ta) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      _stopTts(false);
      _submitText(String(ta.value || ''));
    }
  }

  function _autoSize(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(112, Math.max(24, ta.scrollHeight)) + 'px';
  }

  function _setSendEnabled(on) {
    var btn = document.querySelector('[data-ob-ap-send]');
    if (!btn) return;
    if (on) btn.removeAttribute('disabled');
    else btn.setAttribute('disabled', 'disabled');
  }

  function _onTouchStart(e) {
    var row = e.target && e.target.closest && e.target.closest('[data-ob-ap-hwrap]');
    if (!row) return;
    row._obApTouchX = e.touches && e.touches[0] ? e.touches[0].clientX : 0;
    row.addEventListener('touchend', _onHistoryTouchEnd, { once: true, passive: true });
  }

  function _onHistoryTouchEnd(e) {
    var row = e.currentTarget;
    var start = row._obApTouchX || 0;
    var end = e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : start;
    if (start - end > 40) row.classList.add('is-delete');
  }

  function _onClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-ob-ap-history]')) { e.preventDefault(); _drawerOpen ? _closeDrawer() : _openDrawer(); return; }
    if (t.closest('[data-ob-ap-handoff]')) {
      e.preventDefault();
      _apolloHandoffState = (_apolloHandoffState === 'warm') ? 'subtle' : 'warm';
      _rerender();
      return;
    }
    if (t.closest('[data-ob-ap-close-drawer]') && !t.closest('[data-ob-ap-drawer]')) { e.preventDefault(); _closeDrawer(); return; }
    if (t.closest('[data-ob-ap-new]')) { e.preventDefault(); _newChat(); return; }
    if (t.closest('[data-ob-ap-project-menu]')) { e.preventDefault(); _projectMenuOpen = !_projectMenuOpen; _rerender(); return; }
    var p = t.closest('[data-ob-ap-project]');
    if (p) { e.preventDefault(); _changeProject(p.getAttribute('data-ob-ap-project')); return; }
    var load = t.closest('[data-ob-ap-load]');
    if (load) { e.preventDefault(); _loadConversation(load.getAttribute('data-ob-ap-load')); return; }
    var del = t.closest('[data-ob-ap-delete]');
    if (del) { e.preventDefault(); _confirmDelete(del.getAttribute('data-ob-ap-delete')); return; }
    if (t.closest('[data-ob-ap-history-retry]')) { e.preventDefault(); _loadHistory(true); return; }
    if (t.closest('[data-ob-ap-send]')) {
      e.preventDefault();
      var ta = document.querySelector('[data-ob-ap-input]');
      _stopTts(false);
      _submitText(ta ? ta.value : '');
      return;
    }
    if (t.closest('[data-ob-ap-stop]')) { e.preventDefault(); _stopStream(); return; }
    if (t.closest('[data-ob-ap-retry]')) { e.preventDefault(); _retry(); return; }
    if (t.closest('[data-ob-ap-voice-cancel]')) {
      e.preventDefault();
      _cancelVoice();
      return;
    }
    if (t.closest('[data-ob-ap-mic]')) {
      e.preventDefault();
      return;
    }
    if (t.closest('[data-ob-ap-speak]')) { e.preventDefault(); _toggleSpeakResponses(); return; }
    if (t.closest('[data-ob-ap-desktop]')) {
      e.preventDefault();
      if (typeof g.showToast === 'function') { try { g.showToast('Open desktop Apollo from the main Orbit window.', 'info', _project); } catch (_e) { /* noop */ } }
      return;
    }
    if (t.closest('[data-ob-ap-prefs]')) {
      e.preventDefault();
      _prefsOpen = true;
      _drawerOpen = true;
      _rerender();
      return;
    }
    var tab = t.closest('[data-ob-ap-d-tab]');
    if (tab) {
      e.preventDefault();
      _prefsOpen = tab.getAttribute('data-ob-ap-d-tab') === 'prefs';
      _rerender();
      if (!_prefsOpen && _drawerOpen) _loadHistory(false);
      return;
    }
  }

  function _openDrawer() {
    _drawerOpen = true;
    _projectMenuOpen = false;
    _rerender();
    _loadHistory(false);
  }

  function _closeDrawer() {
    _drawerOpen = false;
    _projectMenuOpen = false;
    _prefsOpen = false;
    _rerender();
  }

  function _newChat() {
    _messages = [];
    _activeConversationId = null;
    _lastUserText = '';
    _state = 'idle';
    _lastError = '';
    _pendingAssistantIndex = -1;
    _drawerOpen = false;
    _projectMenuOpen = false;
    _prefsOpen = false;
    _stopStream();
    _rerender();
  }

  function _changeProject(slug) {
    if (!slug || slug === _project) return;
    _project = slug;
    try { if (g.localStorage) g.localStorage.setItem('ob-apollo-project', slug); } catch (_e) { /* noop */ }
    _messages = [];
    _activeConversationId = null;
    _history = { state: 'idle', rows: [], err: '' };
    _state = 'idle';
    _projectMenuOpen = false;
    _rerender();
    if (_drawerOpen) _loadHistory(true);
  }

  function _getJson(url) {
    if (typeof g.fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return g.fetch(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r || !r.ok) { var e = new Error('HTTP ' + (r && r.status)); e.status = r && r.status; throw e; }
      return r.json();
    });
  }

  function _getOrbitToken() {
    try {
      if (g.localStorage) {
        var stored = g.localStorage.getItem('orbit-token');
        if (stored) return stored;
      }
    } catch (_e) { /* noop */ }
    try {
      var match = (document.cookie || '').match(/(?:^|;\s*)orbit-token=([^;]+)/);
      return match ? decodeURIComponent(match[1]) : null;
    } catch (_e2) { return null; }
  }

  function _withOrbitTokenHeaders(headers) {
    headers = headers || {};
    var token = _getOrbitToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  function _withOrbitTokenParam(url) {
    var token = _getOrbitToken();
    if (!token) return url;
    try {
      var parsed = new URL(url, g.location && g.location.origin ? g.location.origin : window.location.origin);
      if (!parsed.searchParams.has('token')) parsed.searchParams.set('token', token);
      return parsed.pathname + parsed.search + parsed.hash;
    } catch (_e) { return url; }
  }

  function _loadHistory(force) {
    if (_history.state === 'loading') return;
    if (_history.state === 'ready' && !force) return;
    _history.state = 'loading'; _history.err = '';
    _rerender();
    _getJson('/api/apollo/conversations')
      .then(function (j) {
        _history.rows = Array.isArray(j) ? j : (j && Array.isArray(j.conversations) ? j.conversations : []);
        _history.state = 'ready';
      })
      .catch(function (e) {
        _history.state = 'error';
        _history.err = (e && e.message) || 'error';
      })
      .then(function () { _rerender(); });
  }

  function _toggleSpeakResponses() {
    _unlockAudio(); // initialize AudioContext within user gesture
    _apolloSpeakResponses = !_apolloSpeakResponses;
    try { localStorage.setItem('apollo-speak-responses', String(_apolloSpeakResponses)); } catch (_e) { /* noop */ }
    const btn = document.getElementById('apollo-speak-btn');
    if (btn) {
      const icon = btn.querySelector('.material-symbols-outlined');
      if (icon) icon.textContent = _apolloSpeakResponses ? 'volume_up' : 'volume_off';
      btn.title = _apolloSpeakResponses ? 'Mute Apollo' : 'Speak responses';
      btn.setAttribute('aria-label', btn.title);
      btn.style.opacity = _apolloSpeakResponses ? '1' : '0.45';
    }
    if (!_apolloSpeakResponses) _stopTts();
  }

  async function _speakText(text) {
    if (!_apolloSpeakResponses || !text?.trim()) return;
    _stopTts();
    if (_audioContext) {
      try { await _audioContext.resume(); } catch (_e) {}
    }
    try {
      const res = await fetch('/api/apollo/tts/speak', {
        method: 'POST',
        credentials: 'same-origin',
        headers: _withOrbitTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text: text.trim(), sessionId: null, userId: null }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.status !== 'ok' || !data.data?.sessionId) return;

      _ttsSessionId = data.data.sessionId;
      _ttsAudio = new Audio(_withOrbitTokenParam('/api/apollo/tts/stream?sessionId=' + encodeURIComponent(_ttsSessionId)));
      _ttsAudio.onended = () => {
        if (_ttsAudio) _ttsAudio.src = '';
        _ttsSessionId = null;
        _ttsAudio = null;
      };
      _ttsAudio.onerror = () => {
        if (_ttsAudio) _ttsAudio.src = '';
        _ttsSessionId = null;
        _ttsAudio = null;
      };
      await _ttsAudio.play();
    } catch (_e) {
      if (_ttsAudio) _ttsAudio.src = '';
      _ttsSessionId = null;
      _ttsAudio = null;
    }
  }

  function _unlockAudio() {
    if (_audioContext) {
      try { _audioContext.resume().catch(function () {}); } catch (_e) {}
      return;
    }
    try {
      _audioContext = new (g.AudioContext || g.webkitAudioContext)();
      var buf = _audioContext.createBuffer(1, 1, 22050);
      var src = _audioContext.createBufferSource();
      src.buffer = buf;
      src.connect(_audioContext.destination);
      src.start(0);
      _audioContext.resume().catch(function () {});
    } catch (_e) {
      console.error('[Apollo] AudioContext init failed:', _e);
    }
  }

  function _stopTts(bargeIn = false) {
    if (_ttsAudio) {
      const played = _ttsAudio.currentTime;
      const total = _ttsAudio.duration || 0;
      _ttsAudio.pause();
      _ttsAudio.src = '';
      _ttsAudio = null;
      if (_ttsSessionId) {
        fetch(_withOrbitTokenParam('/api/apollo/tts/stream?sessionId=' + encodeURIComponent(_ttsSessionId)
          + '&barge_in=' + bargeIn
          + '&played=' + played.toFixed(2)
          + '&total=' + total.toFixed(2)),
          { method: 'DELETE', credentials: 'same-origin', headers: _withOrbitTokenHeaders({}) }).catch(() => {});
        _ttsSessionId = null;
      }
    }
  }

  function _loadConversation(id) {
    if (!id) return;
    _getJson('/api/apollo/conversations/' + encodeURIComponent(id))
      .then(function (c) {
        var out = [];
        (c.messages || []).forEach(function (m) {
          if (m.role === 'user' || m.role === 'assistant') out.push({ role: m.role, content: String(m.content || '') });
        });
        if (c.responseText) out.push({ role: 'assistant', content: String(c.responseText || '') });
        _messages = out;
        _activeConversationId = c.id || id;
        _model = DEFAULT_MODEL;
        _state = 'idle';
        _lastError = '';
        _drawerOpen = false;
        _projectMenuOpen = false;
        _rerender();
        setTimeout(_scrollBottom, 0);
      })
      .catch(function () {
        _history.state = 'error';
        _rerender();
      });
  }

  function _confirmDelete(id) {
    if (!id) return;
    var ok = true;
    if (typeof g.confirm === 'function') {
      try { ok = g.confirm('Delete this conversation?'); } catch (_e) { ok = true; }
    }
    if (!ok) return;
    g.fetch('/api/apollo/conversations/' + encodeURIComponent(id), {
      method: 'DELETE', credentials: 'same-origin'
    }).then(function (r) {
      if (!r || !r.ok) throw new Error('delete failed');
      _history.rows = _history.rows.filter(function (x) { return x.id !== id; });
      if (_activeConversationId === id) _newChat();
      else _rerender();
    }).catch(function () {
      if (typeof g.showToast === 'function') { try { g.showToast('Couldn\'t delete conversation', 'error', _project); } catch (_e) { /* noop */ } }
    });
  }

  function _submitText(text) {
    text = String(text || '').trim();
    if (!text || _state === 'sending' || _state === 'streaming') return;
    _stopTts(false);
    _lastUserText = text;
    _lastError = '';
    _state = 'sending';
    _messages.push({ role: 'user', content: text });
    _pendingAssistantIndex = _messages.push({ role: 'assistant', content: '', loading: true }) - 1;
    _rerender();
    setTimeout(_scrollBottom, 0);
    _sendMessage({
      project: _ensureProject(),
      model: _model,
      conversationId: _activeConversationId || undefined,
      systemPrompt: _apolloSystemPrompt || undefined,
      messages: _messages.filter(function (m) { return m.role === 'user' || (m.role === 'assistant' && m.content); })
        .map(function (m) { return { role: m.role, content: m.content }; }),
      onChunk: function (chunk) {
        if (_pendingAssistantIndex < 0) return;
        var m = _messages[_pendingAssistantIndex];
        if (!m) return;
        m.loading = false;
        m.content = (m.content || '') + chunk;
        _state = 'streaming';
        _replaceThreadOnly();
        _rerenderInputState();
      },
      onDone: function (meta) {
        if (meta && meta.model) { _model = meta.model; _answerMetadata = meta; }
        var fullResponseText = '';
        if (_pendingAssistantIndex >= 0 && _messages[_pendingAssistantIndex]) {
          fullResponseText = String(_messages[_pendingAssistantIndex].content || '');
        }
        if (_pendingAssistantIndex >= 0 && _messages[_pendingAssistantIndex]) _messages[_pendingAssistantIndex].loading = false;
        if (meta && meta.conversationId) _activeConversationId = meta.conversationId;
        _currentAbortCtrl = null;
        _state = 'idle';
        _pendingAssistantIndex = -1;
        _rerender();
        setTimeout(_scrollBottom, 0);
        if (_apolloSpeakResponses) _speakText(fullResponseText);
      },
      onError: function (msg) {
        if (_pendingAssistantIndex >= 0 && _messages[_pendingAssistantIndex] && !_messages[_pendingAssistantIndex].content) {
          _messages.splice(_pendingAssistantIndex, 1);
        } else if (_pendingAssistantIndex >= 0 && _messages[_pendingAssistantIndex]) {
          _messages[_pendingAssistantIndex].loading = false;
        }
        _currentAbortCtrl = null;
        _pendingAssistantIndex = -1;
        _state = 'error';
        _lastError = msg || 'Apollo couldn\'t respond - try again';
        _rerender();
      }
    });
  }

  function _rerenderInputState() {
    var input = document.querySelector('.ob-ap-input');
    if (input) input.outerHTML = _inputHtml();
  }

  function _retry() {
    var text = _lastUserText;
    if (!text) return;
    if (_messages.length && _messages[_messages.length - 1].role === 'user' && _messages[_messages.length - 1].content === text) {
      _messages.pop();
    }
    _state = 'idle';
    _submitText(text);
  }

  async function _sendMessage(opts) {
    var ctrl = new g.AbortController();
    _currentAbortCtrl = ctrl;
    var res;
    try {
      res = await g.fetch('/api/apollo/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: opts.project,
          model: DEFAULT_MODEL,
          messages: opts.messages,
          conversationId: opts.conversationId || undefined,
          systemPrompt: opts.systemPrompt || undefined,
          _apollo: true,
          include_captures: false,
          stream: true
        }),
        signal: ctrl.signal
      });
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      opts.onError('Network error - check your connection'); return;
    }
    if (!res.ok) { opts.onError('Apollo couldn\'t respond - try again'); return; }
    var reader = res.body.getReader();
    var dec = new g.TextDecoder();
    var buf = '';
    try {
      while (true) {
        var rr = await reader.read();
        if (rr.done) break;
        buf += dec.decode(rr.value, { stream: true });
        var lines = buf.split('\n');
        buf = lines.pop();
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i];
          if (!line.indexOf) continue;
          if (line.indexOf('data: ') !== 0) continue;
          var d = line.slice(6).trim();
          if (d === '[DONE]') { opts.onDone({}); try { reader.releaseLock(); } catch (_e) { /* noop */ } return; }
          try {
            var j = JSON.parse(d);
            if (j.type === 'error') { opts.onError(j.message || 'Apollo couldn\'t respond - try again'); return; }
            if (j.type === 'done') { opts.onDone(j); try { reader.releaseLock(); } catch (_e2) { /* noop */ } return; }
            var text = j.text != null ? j.text : (j.delta && j.delta.text != null ? j.delta.text : (j.content || ''));
            if (text) opts.onChunk(String(text));
          } catch (_e3) { /* ignore malformed event */ }
        }
      }
    } catch (e4) {
      if (!e4 || e4.name !== 'AbortError') opts.onError('Stream interrupted - try again');
      return;
    } finally {
      try { reader.releaseLock(); } catch (_e5) { /* noop */ }
    }
    opts.onDone({});
  }

  function _stopStream() {
    if (_currentAbortCtrl) {
      try { _currentAbortCtrl.abort(); } catch (_e) { /* noop */ }
      _currentAbortCtrl = null;
    }
    if (_pendingAssistantIndex >= 0 && _messages[_pendingAssistantIndex]) _messages[_pendingAssistantIndex].loading = false;
    _pendingAssistantIndex = -1;
    if (_state === 'sending' || _state === 'streaming') _state = 'idle';
    _rerender();
  }

  function _showToast(msg, type) {
    if (typeof g.showToast === 'function') {
      try {
        g.showToast(msg, type || 'info', _project);
      } catch (_e) {
        console.warn('showToast failed', _e);
      }
    } else {
      console.log('Toast:', msg);
    }
  }

  function _setState(s) {
    if (_state === s) return;
    _state = s;
    _rerender();
  }

  function _setInputPreview(text) {
    _voicePreviewText = text;
    var ta = document.querySelector('[data-ob-ap-input]');
    if (ta) {
      ta.value = text;
      ta.style.color = '#9A9186';
      _autoSize(ta);
    }
  }

  function _setInputValue(text) {
    _voicePreviewText = text;
    var ta = document.querySelector('[data-ob-ap-input]');
    if (ta) {
      ta.value = text;
      ta.style.color = '';
      _autoSize(ta);
    }
  }

  function _clearInputPreview() {
    _voicePreviewText = '';
    var ta = document.querySelector('[data-ob-ap-input]');
    if (ta) {
      ta.value = '';
      ta.style.color = '';
      _autoSize(ta);
    }
  }

  function _autoSend() {
    if (_voicePreviewText.trim()) {
      var text = _voicePreviewText.trim();
      _voicePreviewText = '';
      _submitText(text);
    }
  }

  function _checkWhisperAvailable() {
    if (_whisperChecked || typeof g.fetch !== 'function') return;
    g.fetch('/api/mobile/transcribe/available', { credentials: 'same-origin' })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (j) {
        _whisperAvailable = !!(j && j.available);
        _whisperChecked = true;
        _rerenderInputState();
      })
      .catch(function () {
        _whisperAvailable = false;
        _whisperChecked = true;
        _rerenderInputState();
      });
  }

  function _showVoiceError(message, err) {
    if (err && err.name === 'NotAllowedError') {
      if (_permissionDeniedShown) return;
      _permissionDeniedShown = true;
      _showToast('Microphone permission is blocked. Enable it in your browser settings and try again.');
      return;
    }
    _showToast(message || 'Voice input failed. Try again.');
  }

  function _whisperMimeType() {
    if (!g.MediaRecorder || typeof g.MediaRecorder.isTypeSupported !== 'function') return '';
    if (g.MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus';
    if (g.MediaRecorder.isTypeSupported('audio/mp4')) return 'audio/mp4';
    return '';
  }

  function _stopWhisperTracks(ctx) {
    var stream = ctx && ctx.stream;
    if (!stream || typeof stream.getTracks !== 'function') return;
    stream.getTracks().forEach(function (track) {
      try { track.stop(); } catch (_e) { /* noop */ }
    });
  }

  function _startVoice() {
    if (_whisperAvailable) return _startWhisperVoice();
    return _startWebSpeechVoice();
  }

  function _startWebSpeechVoice() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      _showToast('Voice not supported on this device');
      return;
    }
    var rec = new SR();
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = 'en-US';

    var _interimText = '';

    rec.onresult = function(e) {
      _interimText = Array.from(e.results)
        .map(function(r) { return r[0].transcript; }).join('');
      _setInputPreview(_interimText);
    };

    rec.onend = function() {
      _setState('idle');
      if (_interimText.trim()) {
        _setInputValue(_interimText.trim());
        _autoSend();
      }
    };

    rec.onerror = function(e) {
      _setState('idle');
      if (e.error !== 'aborted') _showToast('Voice error — try again');
    };

    try {
      _currentVoiceRec = rec;
      rec.start();
    } catch (err) {
      console.error('[Apollo] SpeechRecognition failed to start:', err);
      _currentVoiceRec = null;
      _setState('idle');
      _showVoiceError('Voice could not start. Try again.', err);
      return;
    }
    _setState('listening');
  }

  async function _startWhisperVoice() {
    if (!_whisperAvailable) return _startWebSpeechVoice();
    if (!g.MediaRecorder || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      _showToast('High-quality voice is not supported here. Using basic voice instead.');
      return _startWebSpeechVoice();
    }

    var stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      var mimeType = _whisperMimeType();
      var opts = mimeType ? { mimeType: mimeType } : undefined;
      var recorder = new g.MediaRecorder(stream, opts);
      var ctx = {
        type: 'whisper',
        recorder: recorder,
        stream: stream,
        chunks: [],
        cancelled: false,
        stopTimer: null,
        mimeType: recorder.mimeType || mimeType || 'audio/webm'
      };

      recorder.ondataavailable = function (e) {
        if (e && e.data && e.data.size > 0) ctx.chunks.push(e.data);
      };

      recorder.onerror = function (e) {
        ctx.cancelled = true;
        clearTimeout(ctx.stopTimer);
        _stopWhisperTracks(ctx);
        _currentVoiceRec = null;
        _setState('idle');
        _clearInputPreview();
        _showVoiceError('Voice recording failed. Try again.', e && e.error);
      };

      recorder.onstop = function () {
        clearTimeout(ctx.stopTimer);
        _stopWhisperTracks(ctx);
        if (_currentVoiceRec === ctx) _currentVoiceRec = null;
        if (ctx.cancelled) {
          _setState('idle');
          _clearInputPreview();
          return;
        }
        var blob = new Blob(ctx.chunks, { type: ctx.mimeType });
        if (blob.size < 1000) {
          _setState('idle');
          _clearInputPreview();
          return;
        }
        _transcribeWhisperBlob(blob, ctx.mimeType);
      };

      _currentVoiceRec = ctx;
      recorder.start();
      ctx.stopTimer = setTimeout(function () { _stopWhisperVoice(); }, 30000);
      _setState('listening');
    } catch (err) {
      console.error('[Apollo] MediaRecorder init failed:', err);
      if (stream) _stopWhisperTracks({ stream: stream });
      _currentVoiceRec = null;
      _setState('idle');
      _showVoiceError('Microphone could not start. Try again.', err);
    }
  }

  async function _transcribeWhisperBlob(blob, mimeType) {
    _setState('transcribing');
    _setInputPreview('Transcribing...');
    try {
      var fd = new FormData();
      fd.append('audio', blob, mimeType && mimeType.indexOf('mp4') !== -1 ? 'apollo-voice.mp4' : 'apollo-voice.webm');
      var res = await g.fetch('/api/mobile/transcribe', {
        method: 'POST',
        credentials: 'same-origin',
        body: fd
      });
      var data = null;
      try { data = await res.json(); } catch (_e) { data = null; }
      if (!res.ok) {
        throw new Error((data && data.error) || 'Voice transcription failed. Try again.');
      }
      var transcript = String((data && data.transcript) || '').trim();
      _setState('idle');
      if (transcript) {
        _setInputValue(transcript);
        _autoSend();
      } else {
        _clearInputPreview();
      }
    } catch (err) {
      _setState('idle');
      _clearInputPreview();
      _showToast((err && err.message) || 'Voice transcription failed. Try again.');
    }
  }

  function _stopVoice() {
    if (!_currentVoiceRec) return;
    if (_currentVoiceRec.type === 'whisper') {
      _stopWhisperVoice();
      return;
    }
    _currentVoiceRec.stop();
    _currentVoiceRec = null;
    _setState('transcribing');
  }

  function _stopWhisperVoice() {
    var ctx = _currentVoiceRec;
    if (!ctx || ctx.type !== 'whisper') return;
    _setState('transcribing');
    try {
      if (ctx.recorder && ctx.recorder.state !== 'inactive') ctx.recorder.stop();
    } catch (err) {
      clearTimeout(ctx.stopTimer);
      _stopWhisperTracks(ctx);
      _currentVoiceRec = null;
      _setState('idle');
      _clearInputPreview();
      _showVoiceError('Voice recording failed. Try again.', err);
    }
  }

  function _cancelVoice() {
    if (_currentVoiceRec && _currentVoiceRec.type === 'whisper') {
      _cancelWhisperVoice();
      return;
    }
    if (_currentVoiceRec) {
      try { _currentVoiceRec.abort(); } catch (_e) { /* noop */ }
      _currentVoiceRec = null;
    }
    _setState('idle');
    _clearInputPreview();
  }

  function _cancelWhisperVoice() {
    var ctx = _currentVoiceRec;
    if (!ctx || ctx.type !== 'whisper') return;
    ctx.cancelled = true;
    clearTimeout(ctx.stopTimer);
    try {
      if (ctx.recorder && ctx.recorder.state !== 'inactive') ctx.recorder.stop();
    } catch (_e) { /* noop */ }
    _stopWhisperTracks(ctx);
    _currentVoiceRec = null;
    _setState('idle');
    _clearInputPreview();
  }

  function _onMicPointerDown(e) {
    _unlockAudio(); // initialize AudioContext within user gesture
    _stopTts(true); // barge-in
    e.preventDefault();
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!_whisperAvailable && !SR) {
      _showToast('Voice not supported on this device');
      return;
    }
    _micPointerDownTime = Date.now();
    _isListeningConfirmed = false;
    clearTimeout(_micPressTimeout);
    _micPressTimeout = setTimeout(function() {
      _isListeningConfirmed = true;
      _startVoice();
    }, 200);

    document.addEventListener('pointerup', _onDocPointerUp);
    document.addEventListener('pointercancel', _onDocPointerUp);
    document.addEventListener('touchend', _onDocPointerUp, { once: true, passive: true });
  }

  function _onDocPointerUp(e) {
    clearTimeout(_micPressTimeout);
    document.removeEventListener('pointerup', _onDocPointerUp);
    document.removeEventListener('pointercancel', _onDocPointerUp);
    document.removeEventListener('touchend', _onDocPointerUp);

    if (!_isListeningConfirmed) {
      _showToast('Hold to speak');
    } else {
      _stopVoice();
    }
  }

  function _register() {
    var s = g.MobileShell;
    if (!s || typeof s.registerTab !== 'function') return false;
    s.registerTab(TAB_ID, {
      render: _render,
      onActivate: function () {
        setTimeout(function () {
          var ta = document.querySelector('[data-ob-ap-input]');
          if (ta && typeof ta.focus === 'function') ta.focus();
        }, 0);
      }
    });
    return true;
  }

  function init() {
    try {
      _apolloSpeakResponses = localStorage.getItem('apollo-speak-responses') === 'true';
      _model = DEFAULT_MODEL;
      var savedSysprompt = localStorage.getItem('apollo-system-prompt');
      if (savedSysprompt) _apolloSystemPrompt = savedSysprompt;
    } catch (_e) { /* noop */ }
    _injectStyles();
    _checkWhisperAvailable();
    if (!_register()) {
      var tries = 0;
      var iv = setInterval(function () {
        if (_register() || ++tries > 50) clearInterval(iv);
      }, 100);
    }
    if (!_syncTimer) _syncTimer = setInterval(_syncShellClass, 800);
  }

  g.MobileApollo = {
    render: _render,
    stop: _stopStream,
    send: function (text) { _submitText(text); },
    openHistory: _openDrawer,
    newChat: _newChat,
    getState: function () { return _state; },
    getMessages: function () { return _messages.slice(); },
    __test: {
      sendMessage: _sendMessage,
      stopStream: _stopStream,
      setState: function (s) { _state = s; },
      setMessages: function (m) { _messages = m || []; },
      setProject: function (p) { _project = p; },
      setHistory: function (rows, state) { _history.rows = rows || []; _history.state = state || 'ready'; },
      historyBodyHtml: _historyBodyHtml,
      drawerHtml: _drawerHtml,
      threadHtml: _threadHtml,
      inputHtml: _inputHtml,
      isNearBottom: _isNearBottom,
      currentAbort: function () { return _currentAbortCtrl; },
      startVoice: _startVoice,
      startWebSpeechVoice: _startWebSpeechVoice,
      startWhisperVoice: _startWhisperVoice,
      stopVoice: _stopVoice,
      cancelVoice: _cancelVoice,
      cancelWhisperVoice: _cancelWhisperVoice,
      checkWhisperAvailable: _checkWhisperAvailable,
      setWhisperAvailable: function(v) { _whisperAvailable = !!v; _whisperChecked = true; },
      onMicPointerDown: _onMicPointerDown,
      onDocPointerUp: _onDocPointerUp,
      toggleSpeakResponses: _toggleSpeakResponses,
      speakText: _speakText,
      stopTts: _stopTts,
      getVoicePreviewText: function() { return _voicePreviewText; },
      setVoicePreviewText: function(v) { _voicePreviewText = v; },
      setInputPreview: _setInputPreview
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
