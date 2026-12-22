// src/modules/mobile-captures.js
// Mobile PWA v2.0 — Sub-E: Captures tab.
// Classic <script> — no import/export. Registers the Captures tab renderer with
// window.MobileShell (mobile-shell.js, Sub-A) and reuses MobileShell.Icon.
//
// What this file ships:
//   • Gallery View — Masonry-style 2-column grid, tag filter chips, pull-to-refresh,
//     pre-defined image placeholders with aspect-ratio (9/16) to prevent layout shift.
//   • Permission / Empty State — large photo_camera symbol, CTA "Set up capture" button.
//   • Multi-select Mode — activated by long-press (200ms) or clicking checkbox. Shows
//     amber border, selection count bottom bar with Delete (N) + Done buttons.
//   • Capture Detail — pushed fullscreen. Aspect-preserving image, editable label
//     and notes textarea. Saves via PATCH /api/captures/:id on change.
//   • Camera Upload — FAB with file input, size and mime-type client-side validations,
//     auth token attached in headers, progress overlay, and toast on success.

(function (g) {
  'use strict';

  var TAB_ID = 'captures';

  // ── local state ──────────────────────────────────────────────────────
  var _surf = {
    captures: { state: 'idle', data: [], err: '', total: 0 },
    token: { state: 'idle', val: null, err: '' }
  };

  var _activeTag = '';      // empty string = All
  var _selectMode = false;
  var _selectedIds = new Set();
  var _limit = 20;
  var _offset = 0;

  var _pulling = false;
  var _refreshing = false;
  var _pullStartY = 0;

  var _uploading = false;
  var _uploadProgress = 0;
  var _uploadError = null;

  var _confirmDeleteCount = 0;
  var _longPressTimer = null;
  var _longPressTarget = null;
  var _isDragging = false;

  // ── local helpers ────────────────────────────────────────────────────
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

  function _shell() { return g.MobileShell; }
  function _shellMounted() { var s = _shell(); return !!(s && typeof s.isActive === 'function' && s.isActive()); }
  function _onCapturesTab() { var s = _shell(); return !!(s && typeof s.getActiveTab === 'function' && s.getActiveTab() === TAB_ID); }
  function _contentEl() { return document.getElementById('ob-content'); }
  function _shellRoot() { return document.getElementById('ob-mobile-shell'); }
  var _toastTimer = null;

  function _showToast(msg, type) {
    var el = document.getElementById('ob-cap-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ob-cap-toast';
      el.className = 'ob-cap-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.zIndex = '9999'; // ensure it is above everything else
    el.classList.add('is-visible');
    if (_toastTimer) clearTimeout(_toastTimer);
    _toastTimer = setTimeout(function () {
      el.classList.remove('is-visible');
    }, 2000); // exactly 2 seconds as required
  }

  // ── network ──────────────────────────────────────────────────────────
  function _getJson(url) {
    var f = g.fetch;
    if (typeof f !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return f(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r) throw new Error('No response');
      if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }

  function _patchJson(url, body) {
    var f = g.fetch;
    if (typeof f !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return f(url, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      if (!r) throw new Error('No response');
      if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }

  function _deleteReq(url) {
    var f = g.fetch;
    if (typeof f !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return f(url, {
      method: 'DELETE',
      credentials: 'same-origin'
    }).then(function (r) {
      if (!r) throw new Error('No response');
      if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return true;
    });
  }

  // ── data loading ─────────────────────────────────────────────────────
  function _loadToken() {
    if (_surf.token.state === 'loading' || _surf.token.state === 'ready') return Promise.resolve(_surf.token.val);
    _surf.token.state = 'loading';
    return _getJson('/api/captures/token').then(function (j) {
      _surf.token.val = j && j.token || null;
      _surf.token.state = 'ready';
      return _surf.token.val;
    }).catch(function (e) {
      _surf.token.val = null;
      _surf.token.state = 'error';
      _surf.token.err = e && e.message || 'error';
      return null;
    });
  }

  function _loadCaptures(force) {
    var s = _surf.captures;
    if (s.state === 'loading') return;
    if (s.state === 'ready' && !force) return;
    s.state = 'loading';
    _rerenderAllInPlace();

    var url = '/api/captures?limit=' + _limit + '&offset=' + _offset;
    if (_activeTag) {
      url += '&tag=' + encodeURIComponent(_activeTag);
    }

    _getJson(url).then(function (j) {
      var arr = j && Array.isArray(j.captures) ? j.captures : [];
      var total = j && typeof j.total === 'number' ? j.total : arr.length;
      if (force && _offset > 0) {
        s.data = s.data.concat(arr);
      } else {
        s.data = arr;
      }
      s.total = total;
      s.state = 'ready';
      s.err = '';
      _syncBadge();
    }).catch(function (e) {
      s.state = 'error';
      s.err = e && e.message || 'error';
    }).then(function () {
      _rerenderAllInPlace();
    });
  }

  function _syncBadge() {
    var shell = _shell();
    if (shell && typeof shell.setBadge === 'function') {
      shell.setBadge({ pendingCount: _surf.captures.total });
    }
  }

  // ── HTML builders ────────────────────────────────────────────────────
  function _spinnerBlock(label) {
    return '<div class="ob-cap-state">' +
      '<div class="ob-cap-spin" style="width:26px;height:26px;border-width:3px"></div>' +
      '<div class="ob-cap-state-b" style="margin-top:10px">' + _esc(label || 'Loading…') + '</div>' +
    '</div>';
  }

  function _errorBlock(msg, retryAttr) {
    return '<div class="ob-cap-state">' +
      '<div class="ob-cap-state-disc" style="background:var(--ob-red-dim,rgba(178,58,58,0.10))">' +
        _icon('error', { size: 24, color: 'var(--ob-red,#B23A3A)' }) + '</div>' +
      '<div class="ob-cap-state-t">' + _esc(msg) + '</div>' +
      '<button class="ob-cap-btn" type="button" ' + retryAttr + '>' +
        _icon('refresh', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Retry</button>' +
    '</div>';
  }

  function _stateBlock(icon, title, body, btnHtml) {
    return '<div class="ob-cap-state">' +
      '<div class="ob-cap-state-disc">' + _icon(icon, { size: 24, color: 'var(--ob-text-muted,#8A7E66)' }) + '</div>' +
      '<div class="ob-cap-state-t">' + _esc(title) + '</div>' +
      (body ? '<div class="ob-cap-state-b">' + _esc(body) + '</div>' : '') +
      (btnHtml || '') +
    '</div>';
  }

  // 1 — Permission / empty state
  function _permissionBlock() {
    var setupBtn = '<button class="ob-cap-btn" type="button" data-ob-cap-setup="1">' +
      'Set up capture ' + _icon('arrow_forward', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '</button>';
    return _stateBlock('photo_camera', 'No captures yet',
      'Share screenshots from your iPhone or Android to see them here.', setupBtn);
  }

  // Horizontal scrollable tag chips
  var _predefinedHues = [200, 220, 180, 30, 280, 320, 150, 40, 90];
  function _tagsHtml() {
    var s = _surf.captures;
    var allTags = new Set();
    var list = Array.isArray(s.data) ? s.data : [];
    list.forEach(function (c) {
      if (Array.isArray(c.tags)) {
        c.tags.forEach(function (t) { if (t) allTags.add(t); });
      }
    });
    var tagsArr = Array.from(allTags).sort();
    
    var chips = ['<button class="ob-cap-tag-chip' + (!_activeTag ? ' is-active' : '') + '" type="button" data-ob-cap-tag="">All</button>'];
    tagsArr.forEach(function (t) {
      var on = t === _activeTag;
      chips.push('<button class="ob-cap-tag-chip' + (on ? ' is-active' : '') + '" type="button" data-ob-cap-tag="' + _esc(t) + '">' + _esc(t) + '</button>');
    });

    return '<div class="ob-cap-tags">' + chips.join('') + '</div>';
  }

  // Tile rendering
  function _tileHtml(c, idx) {
    var sel = _selectedIds.has(c.id);
    var label = c.label || c.originalFilename || c.id;
    var dateLabel = '';
    if (c.capturedAt) {
      var diff = Date.now() - new Date(c.capturedAt).getTime();
      var mins = Math.floor(diff / 60000);
      if (mins < 1) dateLabel = 'just now';
      else if (mins < 60) dateLabel = mins + 'm';
      else if (mins < 1440) dateLabel = Math.floor(mins / 60) + 'h';
      else dateLabel = Math.floor(mins / 1440) + 'd';
    }

    var hue = _predefinedHues[idx % _predefinedHues.length];
    var placeholderBg = 'linear-gradient(135deg, hsl(' + hue + ', 22%, 22%) 0%, hsl(' + (hue + 30) + ', 22%, 14%) 100%)';
    var thumbUrl = '/api/captures/' + encodeURIComponent(c.id) + '/thumbnail';

    return '<div class="ob-cap-tile' + (sel ? ' is-selected' : '') + '" data-ob-cap-tile-id="' + _esc(c.id) + '" style="aspect-ratio:9/16;background:' + placeholderBg + '">' +
      '<img src="' + thumbUrl + '" alt="" loading="lazy" onload="this.style.opacity=1" style="opacity:0">' +
      '<div class="ob-cap-tile-overlay">' + _esc(label) + (dateLabel ? ' · ' + dateLabel : '') + '</div>' +
      '<div class="ob-cap-checkbox">' +
        '<span class="ob-cap-check-icon">' + _icon('check', { size: 14, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), weight: 700 }) + '</span>' +
      '</div>' +
    '</div>';
  }

  // Multi select bar HTML
  function _multibarHtml() {
    if (!_selectMode) return '';
    var N = _selectedIds.size;
    return '<div class="ob-cap-multibar">' +
      '<div class="ob-cap-multibar-info">' +
        '<div class="ob-cap-multibar-icon">' + _icon('photo_library', { size: 17, color: 'var(--ob-amber,#7B4F1E)' }) + '</div>' +
        '<div>' +
          '<div class="ob-cap-multibar-t">' + N + ' selected</div>' +
          '<div class="ob-cap-multibar-s">Actions</div>' +
        '</div>' +
      '</div>' +
      '<div class="ob-cap-multibar-btns">' +
        '<button class="ob-cap-btn ob-cap-btn-danger" type="button" data-ob-cap-delete-batch="1"' + (N === 0 ? ' disabled' : '') + '>' +
          _icon('delete', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Delete (' + N + ')</button>' +
        '<button class="ob-cap-btn ob-cap-btn-ghost" type="button" data-ob-cap-done="1">Done</button>' +
      '</div>' +
    '</div>';
  }

  // Confirm delete dialog
  function _confirmDialogHtml() {
    if (!_confirmDeleteCount) return '';
    return '<div class="ob-cap-scrim" data-ob-cap-confirm-scrim="1">' +
      '<div class="ob-cap-dialog">' +
        '<div class="ob-cap-dialog-t">Delete ' + _confirmDeleteCount + ' captures?</div>' +
        '<div class="ob-cap-dialog-b">This can\'t be undone.</div>' +
        '<div class="ob-cap-dialog-btns">' +
          '<button class="ob-cap-btn ob-cap-btn-ghost ob-cap-dialog-btn" type="button" data-ob-cap-confirm-no="1">Cancel</button>' +
          '<button class="ob-cap-btn ob-cap-btn-danger ob-cap-dialog-btn" type="button" data-ob-cap-confirm-yes="1">Delete</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // Upload Progress overlay
  function _progressOverlayHtml() {
    if (!_uploading) return '';
    return '<div class="ob-cap-progress-overlay">' +
      '<div class="ob-cap-spin" style="width:28px;height:28px;border-width:3px"></div>' +
      '<div class="ob-cap-progress-t">Uploading...</div>' +
      '<div class="ob-cap-progress-bar">' +
        '<div class="ob-cap-progress-fill" style="width:' + _uploadProgress + '%"></div>' +
      '</div>' +
      '<div class="ob-cap-progress-t" style="font-size:11px">' + _uploadProgress + '%</div>' +
    '</div>';
  }

  // Inside layout
  function _listInnerHtml() {
    var c = _surf.captures;
    var t = _surf.token;

    // Loading states
    if (c.state === 'loading' && c.data.length === 0) return _spinnerBlock('Loading captures…');
    if (c.state === 'error' && c.data.length === 0) return _errorBlock('Couldn’t load captures', 'data-ob-cap-retry="captures"');

    // Empty list
    if (c.state === 'ready' && c.data.length === 0) {
      if (t.state === 'ready' && !t.val) {
        return _permissionBlock();
      }
      return _stateBlock('photo_camera', 'No captures yet',
        'Share screenshots from your iPhone or Android to see them here.', '');
    }

    var list = Array.isArray(c.data) ? c.data : [];
    var gridTiles = list.map(_tileHtml).join('');
    var hasMore = c.data.length < c.total;

    var loadMoreBtn = hasMore
      ? '<div style="padding: 14px; text-align: center;">' +
          '<button class="ob-cap-btn ob-cap-btn-ghost" type="button" data-ob-cap-load-more="1" style="width:100%">' +
            _icon('expand_more', { size: 16 }) + ' Load more</button>' +
        '</div>'
      : '';

    return _tagsHtml() +
      '<div class="ob-cap-grid">' + gridTiles + '</div>' +
      loadMoreBtn +
      '<div style="height:80px"></div>'; // bottom spacing
  }

  // Core view render
  function _renderList() {
    _injectStyles();
    
    // Floating FAB for camera upload
    var fab = '';
    var hasToken = _surf.token.state === 'ready' && !!_surf.token.val;
    if (hasToken && !_selectMode) {
      fab = '<button class="ob-cap-fab" type="button" data-ob-cap-fab="1" aria-label="Upload capture">' +
        _icon('add_a_photo', { size: 24, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) +
        '<input type="file" accept="image/*" capture="environment" data-ob-cap-file-input="1">' +
      '</button>';
    }

    if (g.requestAnimationFrame) g.requestAnimationFrame(_afterListRender);
    else setTimeout(_afterListRender, 0);

    var ptr = '<div class="ob-cap-ptr" data-ob-cap-ptr="1">' +
      _icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh</div>';

    return '<div class="ob-cap-list">' +
      ptr +
      '<div class="ob-cap-body">' + _listInnerHtml() + '</div>' +
      fab +
      _multibarHtml() +
      _confirmDialogHtml() +
      _progressOverlayHtml() +
    '</div>';
  }

  function _afterListRender() {
    var c = _contentEl();
    if (!c) return;
    _wireContent(c);
    
    // Lazy boots
    if (_surf.token.state === 'idle') {
      _loadToken().then(function () {
        if (_surf.captures.state === 'idle') _loadCaptures(false);
        else _rerenderAllInPlace();
      });
    } else if (_surf.captures.state === 'idle') {
      _loadCaptures(false);
    }
  }

  function _rerenderAllInPlace() {
    var c = _contentEl();
    if (!c) return;
    var list = c.querySelector('.ob-cap-list');
    if (!list) return;
    var body = list.querySelector('.ob-cap-body');
    if (body) body.innerHTML = _listInnerHtml();
    
    // update FAB
    var oldFab = list.querySelector('[data-ob-cap-fab]');
    if (oldFab && oldFab.parentNode) oldFab.parentNode.removeChild(oldFab);
    var hasToken = _surf.token.state === 'ready' && !!_surf.token.val;
    if (hasToken && !_selectMode) {
      var temp = document.createElement('div');
      temp.innerHTML = '<button class="ob-cap-fab" type="button" data-ob-cap-fab="1" aria-label="Upload capture">' +
        _icon('add_a_photo', { size: 24, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) +
        '<input type="file" accept="image/*" capture="environment" data-ob-cap-file-input="1">' +
      '</button>';
      list.appendChild(temp.firstChild);
      _wireFileInput(list.querySelector('[data-ob-cap-file-input]'));
    }

    // update multibar
    var oldBar = list.querySelector('.ob-cap-multibar');
    if (oldBar && oldBar.parentNode) oldBar.parentNode.removeChild(oldBar);
    if (_selectMode) {
      var barTemp = document.createElement('div');
      barTemp.innerHTML = _multibarHtml();
      list.appendChild(barTemp.firstChild);
    }

    // update confirm
    var oldConfirm = list.querySelector('[data-ob-cap-confirm-scrim]');
    if (oldConfirm && oldConfirm.parentNode) oldConfirm.parentNode.removeChild(oldConfirm);
    if (_confirmDeleteCount > 0) {
      var confTemp = document.createElement('div');
      confTemp.innerHTML = _confirmDialogHtml();
      list.appendChild(confTemp.firstChild);
    }

    // update progress overlay
    var oldProgress = list.querySelector('.ob-cap-progress-overlay');
    if (oldProgress && oldProgress.parentNode) oldProgress.parentNode.removeChild(oldProgress);
    if (_uploading) {
      var progTemp = document.createElement('div');
      progTemp.innerHTML = _progressOverlayHtml();
      list.appendChild(progTemp.firstChild);
    }
  }

  // ── PUSHED VIEWS ─────────────────────────────────────────────────────
  
  // Setup view
  function _pushSetupView() {
    var v = {
      title: 'Set up Capture',
      subtitle: 'Connect your phone',
      html: '<div style="padding:20px;display:flex;flex-direction:column;gap:16px;background:var(--ob-bg,#F5F0E8);min-height:100%">' +
        '<div style="font-size:15px;font-weight:700;color:var(--ob-text-hi,#2A2117)">Linking screenshots to Orbit</div>' +
        '<p style="font-size:13px;line-height:1.5;color:var(--ob-text,#4A3F30)">Follow these steps to generate a mobile upload token:</p>' +
        '<ol style="padding-left:20px;font-size:13px;line-height:1.6;color:var(--ob-text,#4A3F30);display:flex;flex-direction:column;gap:10px">' +
          '<li>Open <strong>Orbit</strong> on your PC.</li>' +
          '<li>Go to Settings (or connection setup).</li>' +
          '<li>Retrieve the <strong>Mobile Upload Token</strong>.</li>' +
          '<li>Scan the QR code or link via your mobile browser.</li>' +
        '</ol>' +
        '<div style="margin-top:10px;padding:12px;background:var(--ob-surface-lo,#F0E9D8);border:1px solid var(--ob-border,#E2D7BD);border-radius:10px">' +
          '<div style="font-size:11px;font-weight:700;color:var(--ob-text-muted,#8A7E66);text-transform:uppercase">Server setup address</div>' +
          '<div style="font-family:var(--ob-mono);font-size:12.5px;color:var(--ob-text-hi,#2A2117);margin-top:4px">' + _esc(g.location.origin + '/capture-setup') + '</div>' +
        '</div>' +
        '<button class="ob-cap-btn" type="button" style="width:100%;margin-top:10px" data-ob-cap-setup-done="1">Got it</button>' +
      '</div>',
      onBack: function () {}
    };

    var s = _shell();
    if (s && typeof s.pushView === 'function') {
      s.pushView(v);
      
      // Wire setup done button inside pushed view
      var el = _contentEl();
      var doneBtn = el ? el.querySelector('[data-ob-cap-setup-done]') : null;
      if (doneBtn) {
        doneBtn.addEventListener('click', function () {
          if (s && typeof s.popView === 'function') s.popView();
        });
      }
    }
  }

  // Detail fullscreen view
  function _openCapture(captureId) {
    var list = Array.isArray(_surf.captures.data) ? _surf.captures.data : [];
    var c = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === captureId) {
        c = list[i];
        break;
      }
    }
    if (!c) return;

    var deleteBtn = '<button class="ob-cap-btn ob-cap-btn-danger" type="button" data-ob-cap-detail-del="' + _esc(c.id) + '">' +
      _icon('delete', { size: 16, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + ' Delete</button>';

    var imageUrl = '/api/captures/' + encodeURIComponent(c.id) + '/file';
    var noteVal = c.notes || '';
    var labelVal = c.label || c.originalFilename || c.id;

    var tagsHtml = '';
    if (Array.isArray(c.tags)) {
      c.tags.forEach(function (t) {
        if (t) {
          tagsHtml += '<span class="ob-cap-detail-tag">' + _esc(t) + 
            '<button class="ob-cap-detail-tag-remove" type="button" data-ob-cap-tag-rem="' + _esc(t) + '">' + _icon('close', { size: 12 }) + '</button>' +
          '</span>';
        }
      });
    }

    var v = {
      title: 'Capture Detail',
      actions: deleteBtn,
      html: '<div class="ob-cap-detail">' +
        '<div class="ob-cap-detail-img-wrap">' +
          '<img class="ob-cap-detail-img" src="' + imageUrl + '" alt="">' +
        '</div>' +
        '<div class="ob-cap-detail-body">' +
          '<div class="ob-cap-detail-field">' +
            '<span class="ob-cap-detail-label">Label</span>' +
            '<input class="ob-cap-detail-input" type="text" data-ob-cap-lbl="1" value="' + _esc(labelVal) + '">' +
          '</div>' +
          '<div class="ob-cap-detail-field">' +
            '<span class="ob-cap-detail-label">Notes</span>' +
            '<textarea class="ob-cap-detail-input ob-cap-detail-textarea" data-ob-cap-nts="1" placeholder="Add some notes…">' + _esc(noteVal) + '</textarea>' +
          '</div>' +
          '<div class="ob-cap-detail-field">' +
            '<span class="ob-cap-detail-label">Tags</span>' +
            '<div class="ob-cap-detail-tags">' +
              tagsHtml +
              '<button class="ob-cap-detail-tag ob-cap-detail-tag-add" type="button" data-ob-cap-tag-add-btn="1">' +
                _icon('add', { size: 13 }) + ' Add tag' +
              '</button>' +
            '</div>' +
          '</div>' +
          '<div style="display: flex; gap: 10px; margin-top: 10px;">' +
            '<button class="ob-cap-btn" type="button" data-ob-cap-detail-save="1" style="flex:1">' +
              _icon('save', { size: 16, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + ' Save Changes' +
            '</button>' +
          '</div>' +
        '</div>' +
      '</div>',
      onBack: function () {}
    };

    var s = _shell();
    if (s && typeof s.pushView === 'function') {
      s.pushView(v);

      // Wire detail elements
      var el = _contentEl();
      if (!el) return;

      var lbl = el.querySelector('[data-ob-cap-lbl]');
      var nts = el.querySelector('[data-ob-cap-nts]');
      var saveBtn = el.querySelector('[data-ob-cap-detail-save]');
      var delBtn = el.querySelector('[data-ob-cap-detail-del]');
      var addTagBtn = el.querySelector('[data-ob-cap-tag-add-btn]');

      function getFormData() {
        return {
          label: lbl ? lbl.value.trim() : labelVal,
          notes: nts ? nts.value.trim() : noteVal,
          tags: c.tags || []
        };
      }

      function saveChanges() {
        var data = getFormData();
        _patchJson('/api/captures/' + encodeURIComponent(c.id), data).then(function (updated) {
          c.label = updated.label;
          c.notes = updated.notes;
          c.tags = updated.tags;
          _showToast('Changes saved successfully', 'success');
          _loadCaptures(false); // sync back
        }).catch(function (e) {
          _showToast('Failed to save: ' + (e && e.message || 'error'), 'error');
        });
      }

      // Avoid blur triggers on input to prevent accidental dismissals/triggers
      if (lbl) lbl.addEventListener('change', saveChanges);
      if (nts) nts.addEventListener('change', saveChanges);
      if (saveBtn) saveBtn.addEventListener('click', saveChanges);

      if (delBtn) {
        delBtn.addEventListener('click', function () {
          if (confirm('Delete this capture? This cannot be undone.')) {
            _deleteReq('/api/captures/' + encodeURIComponent(c.id)).then(function () {
              _showToast('Capture deleted', 'success');
              if (s && typeof s.popView === 'function') s.popView();
              _loadCaptures(false);
            }).catch(function (e) {
              _showToast('Delete failed: ' + (e && e.message || 'error'), 'error');
            });
          }
        });
      }

      if (addTagBtn) {
        addTagBtn.addEventListener('click', function () {
          window.orbitInputModal({ title: 'Add capture tag', label: 'Tag' }).then(function (newTag) {
            if (newTag && newTag.trim()) {
              newTag = newTag.trim();
              if (!c.tags) c.tags = [];
              if (c.tags.indexOf(newTag) === -1) {
                c.tags.push(newTag);
                saveChanges();
                // simple quick redraw of tag pills
                _openCapture(c.id); // reload view
              }
            }
          });
        });
      }

      // Tag removes
      el.addEventListener('click', function (ev) {
        var remBtn = ev.target.closest('[data-ob-cap-tag-rem]');
        if (remBtn) {
          ev.preventDefault();
          var tagVal = remBtn.getAttribute('data-ob-cap-tag-rem');
          if (c.tags) {
            var idx = c.tags.indexOf(tagVal);
            if (idx !== -1) {
              c.tags.splice(idx, 1);
              saveChanges();
              _openCapture(c.id); // reload view
            }
          }
        }
      });
    }
  }

  // ── UPLOAD CLIENT-SIDE VALIDATIONS + PROGRESS ──────────────────────────
  
  function _wireFileInput(input) {
    if (!input) return;
    input.addEventListener('change', function (e) {
      var files = e.target.files;
      if (!files || files.length === 0) return;
      var file = files[0];

      // MIME type validation (image/*)
      if (file.type.indexOf('image/') !== 0) {
        _showToast('Invalid file type. Only images are allowed.', 'error');
        input.value = '';
        return;
      }

      // File size validation (< 10MB)
      if (file.size > 10 * 1024 * 1024) {
        _showToast('File too large. Maximum size is 10MB.', 'error');
        input.value = '';
        return;
      }

      // Check upload token
      var token = _surf.token.val;
      if (!token) {
        _showToast('No upload token found. Set up capture first.', 'error');
        input.value = '';
        return;
      }

      _uploadFile(file, token);
      input.value = ''; // reset
    });
  }

  function _uploadFile(file, token) {
    _uploading = true;
    _uploadProgress = 0;
    _rerenderAllInPlace();

    var xhr = new XMLHttpRequest();
    xhr.open('POST', g.location.origin + '/api/captures/upload', true);
    xhr.setRequestHeader('X-Upload-Token', token);

    xhr.upload.addEventListener('progress', function (e) {
      if (e.lengthComputable) {
        _uploadProgress = Math.round((e.loaded / e.total) * 100);
        _rerenderAllInPlace();
      }
    });

    xhr.addEventListener('load', function () {
      _uploading = false;
      _uploadProgress = 0;
      _rerenderAllInPlace();

      if (xhr.status >= 200 && xhr.status < 300) {
        var res = {};
        try { res = JSON.parse(xhr.responseText); } catch (_err) {}
        _showToast('Upload successful', 'success');
        _loadCaptures(true); // force reload list
      } else {
        var errRes = {};
        try { errRes = JSON.parse(xhr.responseText); } catch (_err) {}
        var msg = errRes && errRes.error || ('HTTP ' + xhr.status);
        _showToast('Upload failed: ' + msg, 'error');
      }
    });

    xhr.addEventListener('error', function () {
      _uploading = false;
      _uploadProgress = 0;
      _rerenderAllInPlace();
      _showToast('Upload failed: Network error', 'error');
    });

    var fd = new FormData();
    fd.append('image', file);
    xhr.send(fd);
  }

  // ── event wiring ─────────────────────────────────────────────────────
  function _wireContent(content) {
    if (content._obCapWired) return;
    content._obCapWired = true;

    // delegate click handlers
    content.addEventListener('click', function (e) {
      if (!_onCapturesTab()) return;
      var t = e.target;
      if (!t || !t.closest) return;

      // Tag chip tap
      var chip = t.closest('[data-ob-cap-tag]');
      if (chip && content.contains(chip)) {
        e.preventDefault();
        _activeTag = chip.getAttribute('data-ob-cap-tag') || '';
        _offset = 0;
        _loadCaptures(true);
        return;
      }

      // Set up capture button
      var setup = t.closest('[data-ob-cap-setup]');
      if (setup && content.contains(setup)) {
        e.preventDefault();
        _pushSetupView();
        return;
      }

      // Retry buttons
      var retry = t.closest('[data-ob-cap-retry]');
      if (retry && content.contains(retry)) {
        e.preventDefault();
        var type = retry.getAttribute('data-ob-cap-retry');
        if (type === 'captures') _loadCaptures(true);
        return;
      }

      // Load more
      var loadMore = t.closest('[data-ob-cap-load-more]');
      if (loadMore && content.contains(loadMore)) {
        e.preventDefault();
        _offset += _limit;
        _loadCaptures(true);
        return;
      }

      // Checkbox click (toggles multi-select)
      var chk = t.closest('.ob-cap-checkbox');
      var tile = t.closest('[data-ob-cap-tile-id]');
      if (chk && tile && content.contains(chk)) {
        e.preventDefault();
        e.stopPropagation();
        var cid = tile.getAttribute('data-ob-cap-tile-id');
        if (!_selectMode) {
          _selectMode = true;
          _selectedIds.clear();
        }
        if (_selectedIds.has(cid)) {
          _selectedIds.delete(cid);
        } else {
          _selectedIds.add(cid);
        }
        _rerenderAllInPlace();
        return;
      }

      // Tile tap (opens detail or toggles select)
      if (tile && content.contains(tile) && !chk) {
        e.preventDefault();
        var cid = tile.getAttribute('data-ob-cap-tile-id');
        if (_selectMode) {
          if (_selectedIds.has(cid)) {
            _selectedIds.delete(cid);
          } else {
            _selectedIds.add(cid);
          }
          _rerenderAllInPlace();
        } else {
          _openCapture(cid);
        }
        return;
      }

      // Done multi-select button
      var doneSelect = t.closest('[data-ob-cap-done]');
      if (doneSelect && content.contains(doneSelect)) {
        e.preventDefault();
        _selectMode = false;
        _selectedIds.clear();
        _rerenderAllInPlace();
        return;
      }

      // Delete batch button
      var delBatch = t.closest('[data-ob-cap-delete-batch]');
      if (delBatch && content.contains(delBatch)) {
        e.preventDefault();
        if (_selectedIds.size > 0) {
          _confirmDeleteCount = _selectedIds.size;
          _rerenderAllInPlace();
        }
        return;
      }

      // Confirm Delete dialog btns
      var confirmNo = t.closest('[data-ob-cap-confirm-no]');
      if (confirmNo && content.contains(confirmNo)) {
        e.preventDefault();
        _confirmDeleteCount = 0;
        _rerenderAllInPlace();
        return;
      }

      var confirmYes = t.closest('[data-ob-cap-confirm-yes]');
      if (confirmYes && content.contains(confirmYes)) {
        e.preventDefault();
        var ids = Array.from(_selectedIds);
        _confirmDeleteCount = 0;
        _selectMode = false;
        _selectedIds.clear();
        _rerenderAllInPlace();

        _deleteBatch(ids);
        return;
      }
    });

    // Long press detection
    content.addEventListener('touchstart', function (e) {
      if (!_onCapturesTab() || _selectMode) return;
      var tile = e.target.closest('[data-ob-cap-tile-id]');
      if (!tile || !content.contains(tile)) return;

      _isDragging = false;
      _longPressTarget = tile.getAttribute('data-ob-cap-tile-id');
      if (_longPressTimer) clearTimeout(_longPressTimer);
      
      _longPressTimer = setTimeout(function () {
        if (!_isDragging && _longPressTarget) {
          _selectMode = true;
          _selectedIds.add(_longPressTarget);
          _rerenderAllInPlace();
          _showToast('Multi-select mode activated', 'success');
        }
      }, 200); // precisely 200ms as requested
    }, { passive: true });

    content.addEventListener('touchmove', function (e) {
      _isDragging = true;
      if (_longPressTimer) {
        clearTimeout(_longPressTimer);
        _longPressTimer = null;
      }
    }, { passive: true });

    content.addEventListener('touchend', function () {
      if (_longPressTimer) {
        clearTimeout(_longPressTimer);
        _longPressTimer = null;
      }
    }, { passive: true });

    // Pull to refresh wiring
    content.addEventListener('touchstart', function (e) {
      if (!_onCapturesTab() || _refreshing) return;
      if (content.scrollTop > 0) return;
      if (!e.touches || e.touches.length !== 1) return;
      _pulling = true;
      _pullStartY = e.touches[0].clientY;
      var body = content.querySelector('.ob-cap-body');
      if (body) body.classList.remove('ob-cap-snap');
    }, { passive: true });

    content.addEventListener('touchmove', function (e) {
      if (!_pulling) return;
      var body = content.querySelector('.ob-cap-body');
      if (!body) { _pulling = false; return; }
      var dy = e.touches[0].clientY - _pullStartY;
      if (dy <= 0) { body.style.transform = ''; return; }
      var pull = Math.min(dy * 0.5, 90);
      if (e.cancelable) e.preventDefault();
      body.style.transform = 'translateY(' + pull + 'px)';
      var ptr = content.querySelector('[data-ob-cap-ptr]');
      if (ptr && !_refreshing) {
        ptr.innerHTML = pull >= 60
          ? (_icon('arrow_upward', { size: 11, color: 'var(--ob-amber,#7B4F1E)' }) + 'release to refresh')
          : (_icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh');
      }
    }, { passive: false });

    function endPull(e) {
      if (!_pulling) return;
      _pulling = false;
      var body = content.querySelector('.ob-cap-body');
      if (!body) return;
      var dy = e.changedTouches && e.changedTouches.length ? (e.changedTouches[0].clientY - _pullStartY) : 0;
      var pull = Math.min(dy * 0.5, 90);
      body.classList.add('ob-cap-snap');
      body.style.transform = '';
      if (pull >= 60) _refreshList();
    }
    content.addEventListener('touchend', endPull, { passive: true });
    content.addEventListener('touchcancel', endPull, { passive: true });
  }

  function _refreshList() {
    if (_refreshing) return;
    _refreshing = true;
    var ptr = _contentEl() ? _contentEl().querySelector('[data-ob-cap-ptr]') : null;
    if (ptr) ptr.innerHTML = '<span class="ob-cap-spin"></span>refreshing…';
    
    _offset = 0;
    _loadToken().then(function () {
      _getJson('/api/captures?limit=' + _limit + '&offset=0' + (_activeTag ? '&tag=' + encodeURIComponent(_activeTag) : ''))
        .then(function (j) {
          _surf.captures.data = j && Array.isArray(j.captures) ? j.captures : [];
          _surf.captures.total = j && typeof j.total === 'number' ? j.total : _surf.captures.data.length;
          _surf.captures.state = 'ready';
          _syncBadge();
        }).catch(function (e) {
          _surf.captures.state = 'error';
          _surf.captures.err = e && e.message || 'error';
        }).then(function () {
          _refreshing = false;
          _rerenderAllInPlace();
        });
    });
  }

  function _deleteBatch(ids) {
    if (!ids || ids.length === 0) return;
    
    _showToast('Deleting ' + ids.length + ' captures...', 'info');

    // Sequential deletes as standard REST APIs require DELETE /api/captures/:id
    var i = 0;
    function deleteNext() {
      if (i >= ids.length) {
        _showToast('Deleted captures successfully', 'success');
        _loadCaptures(true);
        return;
      }
      var id = ids[i];
      _deleteReq('/api/captures/' + encodeURIComponent(id)).then(function () {
        i++;
        deleteNext();
      }).catch(function (e) {
        _showToast('Failed to delete ' + id + ': ' + (e && e.message || 'error'), 'error');
        _loadCaptures(true);
      });
    }
    deleteNext();
  }

  // ── one-time stylesheet injection ────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('ob-cap-styles')) return;
    var st = document.createElement('style');
    st.id = 'ob-cap-styles';
    st.textContent = [
      '.ob-cap-list { display: flex; flex-direction: column; min-height: 100%; position: relative; }',
      '.ob-cap-body { flex: 1; will-change: transform; position: relative; }',
      '.ob-cap-body.ob-cap-snap { transition: transform 180ms cubic-bezier(.2,.7,.3,1); }',
      '.ob-cap-ptr { display: flex; justify-content: center; align-items: center; gap: 6px; height: 30px; font-family: var(--ob-mono); font-size: 10px; color: var(--ob-text-dim,#B5A788); }',
      '.ob-cap-spin { width: 13px; height: 13px; border-radius: 50%; border: 2px solid var(--ob-amber-line,rgba(123,79,30,0.25)); border-top-color: var(--ob-amber,#7B4F1E); animation: ob-cap-spin 0.7s linear infinite; }',
      '@keyframes ob-cap-spin { to { transform: rotate(360deg); } }',
      '.ob-cap-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; padding: 14px; }',
      '.ob-cap-tile { position: relative; aspect-ratio: 9/16; border-radius: 12px; background-color: var(--ob-surface-lo, #F0E9D8); border: 1.5px solid var(--ob-border, #E2D7BD); overflow: hidden; display: flex; flex-direction: column; justify-content: flex-end; cursor: pointer; -webkit-tap-highlight-color: transparent; transition: transform 0.15s, border-color 0.15s, box-shadow 0.15s; }',
      '.ob-cap-tile:active { transform: scale(0.98); }',
      '.ob-cap-tile img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transition: opacity 0.2s; }',
      '.ob-cap-tile-overlay { position: absolute; left: 0; right: 0; bottom: 0; background: linear-gradient(to top, rgba(0,0,0,0.7) 0%, rgba(0,0,0,0) 100%); padding: 24px 8px 8px; color: #fff; font-family: var(--ob-sans); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; text-shadow: 0 1px 2px rgba(0,0,0,0.6); }',
      '.ob-cap-checkbox { position: absolute; top: 8px; right: 8px; width: 22px; height: 22px; border-radius: 50%; background: rgba(255, 255, 255, 0.85); border: 1.5px solid rgba(0, 0, 0, 0.2); display: flex; align-items: center; justify-content: center; transition: background 0.15s, border-color 0.15s; z-index: 2; }',
      '.ob-cap-checkbox span { display: none; }',
      '.ob-cap-tile.is-selected { border-color: var(--ob-amber, #7B4F1E) !important; box-shadow: 0 4px 12px rgba(123,79,30,0.25); }',
      '.ob-cap-tile.is-selected .ob-cap-checkbox { background: var(--ob-amber, #7B4F1E); border-color: var(--ob-amber, #7B4F1E); }',
      '.ob-cap-tile.is-selected .ob-cap-checkbox span { display: block; }',
      '.ob-cap-tags { display: flex; gap: 8px; overflow-x: auto; -webkit-overflow-scrolling: touch; padding: 10px 14px; background: var(--ob-bg-raised, #EDE5D2); border-bottom: 1px solid var(--ob-border, #E2D7BD); scrollbar-width: none; }',
      '.ob-cap-tags::-webkit-scrollbar { display: none; }',
      '.ob-cap-tag-chip { flex: 0 0 auto; display: inline-flex; align-items: center; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--ob-border, #E2D7BD); background: var(--ob-surface, #F5F0E8); color: var(--ob-text-muted, #8A7E66); font-family: var(--ob-sans); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; -webkit-tap-highlight-color: transparent; }',
      '.ob-cap-tag-chip.is-active { background: var(--ob-amber-dim, rgba(123,79,30,0.10)); border-color: var(--ob-amber-line, rgba(123,79,30,0.25)); color: var(--ob-amber-hi, #9C6428); font-weight: 600; }',
      '.ob-cap-multibar { position: absolute; left: 14px; right: 14px; bottom: calc(76px + var(--ob-safe-bottom, 0px)); z-index: 40; background: var(--ob-surface, #F5F0E8); border-radius: 14px; border: 1px solid var(--ob-border, #E2D7BD); box-shadow: 0 8px 24px rgba(60,40,15,0.18); padding: 10px 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; animation: ob-cap-slideup 0.2s ease-out; }',
      '@keyframes ob-cap-slideup { from { transform: translateY(20px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }',
      '.ob-cap-multibar-info { display: flex; align-items: center; gap: 10px; }',
      '.ob-cap-multibar-icon { width: 30px; height: 30px; border-radius: 8px; background: var(--ob-amber-dim, rgba(123,79,30,0.10)); display: grid; place-items: center; }',
      '.ob-cap-multibar-t { font-size: 13px; font-weight: 600; color: var(--ob-text-hi, #2A2117); }',
      '.ob-cap-multibar-s { font-family: var(--ob-mono); font-size: 10.5px; color: var(--ob-text-muted, #8A7E66); margin-top: 1px; }',
      '.ob-cap-multibar-btns { display: flex; gap: 8px; }',
      '.ob-cap-btn { display: inline-flex; align-items: center; gap: 6px; background: var(--ob-amber, #7B4F1E); color: #fff; border: none; padding: 9px 14px; border-radius: 10px; font-family: var(--ob-sans); font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: inset 0 1px 0 rgba(255,255,255,0.18), 0 1px 2px rgba(60,40,15,0.12); }',
      '.ob-cap-btn:active { background: var(--ob-amber-hi, #9C6428); }',
      '.ob-cap-btn-danger { background: var(--ob-red, #B23A3A); }',
      '.ob-cap-btn-danger:active { background: #962828; }',
      '.ob-cap-btn-ghost { background: transparent; border: 1px solid var(--ob-border, #E2D7BD); color: var(--ob-text, #4A3F30); box-shadow: none; }',
      '.ob-cap-fab { position: fixed; right: 18px; bottom: calc(76px + var(--ob-safe-bottom, 0px)); z-index: 40; width: 56px; height: 56px; border-radius: 18px; border: none; background: var(--ob-amber, #7B4F1E); color: #fff; display: grid; place-items: center; cursor: pointer; box-shadow: 0 10px 22px -8px rgba(123,79,30,0.6), inset 0 1px 0 rgba(255,255,255,0.2); overflow: hidden; }',
      '.ob-cap-fab:active { background: var(--ob-amber-hi, #9C6428); }',
      '.ob-cap-fab input[type="file"] { position: absolute; inset: 0; opacity: 0; cursor: pointer; font-size: 0; }',
      '.ob-cap-detail { display: flex; flex-direction: column; min-height: 100%; background: var(--ob-bg, #F5F0E8); }',
      '.ob-cap-detail-img-wrap { width: 100%; display: flex; justify-content: center; background: #000; overflow-y: auto; max-height: 50vh; }',
      '.ob-cap-detail-img { width: 100%; height: auto; object-fit: contain; display: block; }',
      '.ob-cap-detail-body { padding: 16px; display: flex; flex-direction: column; gap: 14px; }',
      '.ob-cap-detail-field { display: flex; flex-direction: column; gap: 6px; }',
      '.ob-cap-detail-label { font-size: 11px; font-weight: 700; color: var(--ob-text-muted, #8A7E66); text-transform: uppercase; letter-spacing: 0.8px; }',
      '.ob-cap-detail-input { width: 100%; background: var(--ob-surface, #F5F0E8); border: 1px solid var(--ob-border, #E2D7BD); border-radius: 8px; padding: 10px 12px; font-size: 14px; color: var(--ob-text-hi, #2A2117); outline: none; }',
      '.ob-cap-detail-input:focus { border-color: var(--ob-amber, #7B4F1E); }',
      '.ob-cap-detail-textarea { resize: vertical; min-height: 80px; }',
      '.ob-cap-detail-tags { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.ob-cap-detail-tag { font-size: 12px; background: var(--ob-surface-lo, #F0E9D8); border: 1px solid var(--ob-border, #E2D7BD); padding: 4px 10px; border-radius: 999px; color: var(--ob-text, #4A3F30); display: inline-flex; align-items: center; gap: 4px; }',
      '.ob-cap-detail-tag-add { background: transparent; border: 1px dashed var(--ob-border, #E2D7BD); cursor: pointer; }',
      '.ob-cap-detail-tag-remove { border: none; background: transparent; color: var(--ob-red, #B23A3A); cursor: pointer; padding: 0; display: inline-flex; align-items: center; justify-content: center; }',
      '.ob-cap-state { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 48px 24px; text-align: center; gap: 8px; }',
      '.ob-cap-state-disc { width: 48px; height: 48px; border-radius: 50%; background: var(--ob-amber-dim,rgba(123,79,30,0.10)); display: grid; place-items: center; margin-bottom: 4px; border: 1px solid var(--ob-amber-line,rgba(123,79,30,0.25)); }',
      '.ob-cap-state-t { font-size: 15px; font-weight: 700; color: var(--ob-text-hi,#2A2117); }',
      '.ob-cap-state-b { font-size: 12.5px; color: var(--ob-text-muted,#8A7E66); max-width: 260px; line-height: 1.5; }',
      '.ob-cap-progress-overlay { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,0.6); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: #fff; }',
      '.ob-cap-progress-bar { width: 140px; height: 4px; background: rgba(255,255,255,0.2); border-radius: 2px; overflow: hidden; }',
      '.ob-cap-progress-fill { height: 100%; background: var(--ob-amber,#7B4F1E); width: 0%; transition: width 0.1s linear; }',
      '.ob-cap-progress-t { font-size: 13px; font-weight: 600; }',
      '.ob-cap-scrim { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,0.4); display: flex; align-items: center; justify-content: center; padding: 20px; }',
      '.ob-cap-dialog { width: 100%; max-width: 320px; background: var(--ob-surface,#F5F0E8); border: 1px solid var(--ob-border,#E2D7BD); border-radius: 16px; padding: 20px; box-shadow: 0 12px 36px rgba(0,0,0,0.25); display: flex; flex-direction: column; gap: 12px; }',
      '.ob-cap-dialog-t { font-size: 15px; font-weight: 700; color: var(--ob-text-hi,#2A2117); }',
      '.ob-cap-dialog-b { font-size: 13px; color: var(--ob-text-muted,#8A7E66); line-height: 1.45; }',
      '.ob-cap-dialog-btns { display: flex; gap: 10px; margin-top: 4px; }',
      '.ob-cap-dialog-btn { flex: 1; }',
      '.ob-cap-toast { position: fixed; bottom: calc(88px + var(--ob-safe-bottom,0px)); left: 50%; transform: translateX(-50%); z-index: 200; background: #2A2117; color: #fff; padding: 10px 16px; border-radius: 10px; font-size: 13px; font-weight: 500; font-family: var(--ob-sans); box-shadow: 0 8px 24px rgba(0,0,0,0.2); opacity: 0; transition: opacity 0.2s, transform 0.2s; pointer-events: none; white-space: nowrap; }',
      '.ob-cap-toast.is-visible { opacity: 1; transform: translate(-50%, -4px); }'
    ].join('\n');
    document.head.appendChild(st);
  }

  // ── boot ─────────────────────────────────────────────────────────────
  function _register() {
    var s = g.MobileShell;
    if (!s || typeof s.registerTab !== 'function') return false;
    s.registerTab(TAB_ID, { render: _renderList });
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

  // ── exports (diagnostics + test hooks) ───────────────────────────────
  g.MobileCaptures = {
    render: _renderList,
    refresh: _refreshList,
    openCapture: _openCapture,
    uploadFile: _uploadFile,
    deleteBatch: _deleteBatch,
    pushSetupView: _pushSetupView,
    getActiveTag: function () { return _activeTag; },
    getSelectMode: function () { return _selectMode; },
    getSelectedIds: function () { return Array.from(_selectedIds); },
    // __test: pure builders + cache injectors for the jsdom QA harness.
    __test: {
      surf: _surf,
      injectCaptures: function (arr, state, total) {
        _surf.captures.data = arr || [];
        _surf.captures.state = state || 'ready';
        _surf.captures.total = typeof total === 'number' ? total : _surf.captures.data.length;
      },
      injectToken: function (val, state) {
        _surf.token.val = val;
        _surf.token.state = state || 'ready';
      },
      setSelectMode: function (val) { _selectMode = !!val; },
      setSelectedIds: function (arr) {
        _selectedIds.clear();
        if (arr) arr.forEach(function (id) { _selectedIds.add(id); });
      },
      setUploading: function (val, pct) {
        _uploading = !!val;
        _uploadProgress = pct || 0;
      },
      setConfirmDeleteCount: function (val) { _confirmDeleteCount = val; },
      listInnerHtml: _listInnerHtml,
      multibarHtml: _multibarHtml,
      confirmDialogHtml: _confirmDialogHtml,
      progressOverlayHtml: _progressOverlayHtml,
      permissionBlock: _permissionBlock,
      tagsHtml: _tagsHtml,
      tileHtml: _tileHtml,
      showToast: _showToast,
      refreshList: _refreshList
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
