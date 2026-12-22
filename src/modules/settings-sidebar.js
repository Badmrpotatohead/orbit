// Orbit #2348 — Settings sidebar shell (Phase 1)
// ---------------------------------------------------------------------------
// Flips the projects-list sidebar (#left-sidebar-panel) in-place into a
// vertical settings nav. The projects content is faded out (never removed —
// the DOM, scroll position and all project state stay intact); the settings
// nav fades in over it.
//
// Routing integration point (audit step 3):
//   new sidebar tab click  ->  _settingsSetSubTab(oldId)  ->  _settingsSubTab
//   ->  _renderSettingsSubTabContent()  ->  content updates in the drawer.
// Friendly tab ids are mapped to the existing _settingsSubTab ids by the
// authoritative metadata in settings-search-index.js.
//
// Classic <script> — shares document-level scope with dashboard.html and
// settings.js (loads immediately after settings.js).
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  // Destination, group, description, alias, and control metadata all live in
  // settings-search-index.js. Keep this module a renderer of that source.
  function settingsTabs() {
    try { return typeof window.orbitSettingsGetTabs === 'function' ? window.orbitSettingsGetTabs() : []; }
    catch (e) { return []; }
  }
  function settingsGroups() {
    try { return typeof window.orbitSettingsGetGroups === 'function' ? window.orbitSettingsGetGroups() : []; }
    catch (e) { return []; }
  }
  function tabMeta(tabId) { return settingsTabs().find(function (tab) { return tab.id === tabId; }) || null; }
  function oldIdForTab(tabId) { const tab = tabMeta(tabId); return tab ? tab.oldId : null; }
  function tabIdForOld(oldId) { const tab = settingsTabs().find(function (candidate) { return candidate.oldId === oldId; }); return tab ? tab.id : null; }

  const LS_GROUPS = 'orbit-settings-groups';        // {account,ai,workspace,system}: bool
  const LS_ACTIVE = 'orbit-settings-active-tab';    // last-viewed _settingsSubTab id
  const SWIFT = '180ms cubic-bezier(.2,.7,.3,1)';   // token: motion.swift

  // ── Module state (session-only; persistence handled per-field) ───────
  const ss = {
    open: false,            // settings nav currently flipped in
    rendered: false,        // shell DOM built
    query: '',              // sidebar filter text
    openGroups: loadGroups(),
    filterOverride: {},      // ephemeral per-query manual group toggles
    filterHighlightTimer: null,
    snapshot: null,          // projects-sidebar snapshot taken at flip-in
    hiddenTabs: new Set(),   // tab ids currently hidden via .ss-hidden
  };

  // ── Helpers ──────────────────────────────────────────────────────────
  function ssEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function icon(name, size, opts) {
    opts = opts || {};
    const fill = opts.fill || 0;
    const weight = opts.weight || 400;
    const cls = opts.cls ? (' ' + opts.cls) : '';
    return '<span class="material-symbols-rounded ss-ico' + cls + '" aria-hidden="true" style="'
      + 'font-size:' + size + 'px;'
      + "font-variation-settings:'FILL' " + fill + ",'wght' " + weight + ",'GRAD' 0,'opsz' 24"
      + '">' + name + '</span>';
  }

  function loadGroups() {
    const def = { account: true, ai: true, workspace: true, system: true };
    try {
      const raw = localStorage.getItem(LS_GROUPS);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && typeof o === 'object') {
          ['account', 'ai', 'workspace', 'system'].forEach(function (k) {
            if (typeof o[k] === 'boolean') def[k] = o[k];
          });
        }
      }
    } catch (e) { /* first-ever load — all groups open */ }
    return def;
  }
  function saveGroups() {
    try { localStorage.setItem(LS_GROUPS, JSON.stringify(ss.openGroups)); } catch (e) { /* ignore */ }
  }

  // Current _settingsSubTab id (old-style). settings.js declares it as a
  // top-level `let`, which is reachable from this classic script.
  function currentOldTab() {
    try { return _settingsSubTab; } catch (e) { return 'model-tiers-agents'; }
  }

  function isProAccount() {
    try {
      if (typeof isOrbitProAccount === 'function') {
        return !!isOrbitProAccount((window.state && window.state.account) || null);
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function serverVersion() {
    try {
      if (window.state?.releaseVersion) return 'v' + String(window.state.releaseVersion).replace(/^v/, '');
    } catch (e) { /* ignore */ }
    const el = document.getElementById('sidebar-version');
    if (el && el.textContent && el.textContent.trim() && el.textContent.trim() !== 'v—') {
      return el.textContent.trim();
    }
    return 'v—';
  }

  function isMac() {
    try { return /Mac/i.test(navigator.platform || ''); } catch (e) { return false; }
  }
  // #2351 — the header Kbd chip is the ⌘K palette trigger (per the design
  // handoff). Phase 1 labelled it ⌘, ; Phase 2 corrects the label and wires
  // its click to open the palette. The ⌘, shortcut (focus search) still works
  // via onGlobalKeydown — it just no longer carries a visible chip.
  function paletteChipLabel() { return isMac() ? '⌘K' : 'Ctrl K'; }

  // ── Badges ───────────────────────────────────────────────────────────
  function tabBadges(tabId) {
    const out = [];
    if (tabId === 'account') {
      out.push({ cls: 'ss-badge-green', text: 'desktop',
        title: 'Account settings only apply to this desktop install' });
      if (isProAccount()) {
        out.push({ cls: 'ss-badge-blue', text: 'Pro',
          title: 'Sivants Pro subscription active' });
      }
    } else if (tabId === 'developer') {
      out.push({ cls: 'ss-badge-red', text: 'advanced',
        title: 'These settings require technical knowledge — proceed carefully.' });
    }
    return out;
  }

  // ── Render: shell (built once) ───────────────────────────────────────
  function renderShell() {
    const panel = document.getElementById('settings-sidebar');
    if (!panel) return;
    panel.innerHTML =
      '<header class="ss-header">'
      +   '<button class="ss-back-chip" type="button" title="Back to projects" '
      +     'aria-label="Back to projects" onclick="orbitSettingsBack()">'
      +     icon('arrow_back', 16, { weight: 500 })
      +   '</button>'
      +   '<span class="ss-cog">' + icon('settings', 15, { fill: 1 }) + '</span>'
      +   '<span class="ss-title">Settings</span>'
      +   '<span class="ss-tabcount" id="ss-tabcount"></span>'
      +   '<button type="button" class="ss-kbd ss-kbd-cmd" '
      +     'title="Search settings" aria-label="Open settings search palette" '
      +     'onclick="orbitSettingsOpenPalette()">'
      +     ssEsc(paletteChipLabel()) + '</button>'
      + '</header>'
      + '<div class="ss-search">'
      +   icon('search', 14, { cls: 'ss-search-icon' })
      +   '<input id="ss-search-input" class="ss-search-input" type="text" placeholder="Filter…" '
      +     'autocomplete="off" spellcheck="false" aria-label="Filter settings" '
      +     'oninput="orbitSettingsOnFilter(this.value)">'
      +   '<span class="ss-kbd" aria-hidden="true">/</span>'
      + '</div>'
      + '<div id="ss-tablist" class="ss-tablist" role="list" aria-label="Settings sections"></div>'
      + '<footer class="ss-footer">'
      +   '<button class="ss-back-cta" type="button" onclick="orbitSettingsBack()">'
      +     icon('arrow_back', 15)
      +     '<span class="ss-back-cta-label">Back to projects</span>'
      +     '<span class="ss-kbd ss-kbd-on-amber" aria-hidden="true">Esc</span>'
      +   '</button>'
      +   '<div class="ss-status">'
      +     '<span class="ss-status-dot" aria-hidden="true"></span>'
      +     '<span class="ss-status-label" role="status" aria-live="polite" aria-label="Checking server…" title="Checking server…">Checking server…</span>'
      +     '<span class="ss-version" id="ss-version"></span>'
      +   '</div>'
      + '</footer>';
    panel.addEventListener('keydown', onSidebarKeydown);
    ss.rendered = true;
  }

  // ── Render: tab list (rebuilt on filter / collapse / activation) ──────
  function renderTablist() {
    const host = document.getElementById('ss-tablist');
    if (!host) return;
    const q = ss.query.trim();
    const filtering = q.length > 0;
    const tabs = settingsTabs();
    const searchResults = filtering && typeof window.orbitSettingsSearch === 'function'
      ? window.orbitSettingsSearch(q, { includeTabs: true, includeActions: false })
      : [];
    let visibleCount = 0;
    let html = '';

    settingsGroups().forEach(function (group) {
      const matches = filtering
        ? searchResults.filter(function (result) {
            const tab = tabMeta(result.destinationId || result.parentTab);
            return tab && tab.group === group.id;
          })
        : tabs.filter(function (tab) {
            return tab.group === group.id && (tab.id !== 'mobile-setup' || mobileSetupShouldShow());
          });
      visibleCount += matches.length;
      // While filtering, a group with no matches is dropped from view entirely.
      if (filtering && matches.length === 0) return;

      const open = filtering
        ? (group.id in ss.filterOverride ? ss.filterOverride[group.id] : true)
        : (ss.openGroups[group.id] !== false);

      html += '<div class="ss-group" data-group="' + group.id + '">'
        + '<button class="ss-group-head" type="button" role="button" '
        +   'aria-expanded="' + (open ? 'true' : 'false') + '" '
        +   'data-group="' + group.id + '" '
        +   'onclick="orbitSettingsToggleGroup(\'' + group.id + '\')">'
        +   icon(open ? 'expand_more' : 'chevron_right', 15, { cls: 'ss-group-chev', weight: 600 })
        +   icon(group.icon, 15, { cls: 'ss-group-icon', weight: 600, fill: 1 })
        +   '<span class="ss-group-label">' + ssEsc(group.label) + '</span>'
        +   '<span class="ss-group-count">' + (open ? '' : String(matches.length)) + '</span>'
        + '</button>';

      if (open) {
        html += '<div class="ss-group-body" role="list">';
        matches.forEach(function (match) { html += filtering ? searchResultRow(match) : tabRow(match); });
        html += '</div>';
      }
      html += '</div>';
    });

    if (filtering && visibleCount === 0) {
      html = '<div class="ss-empty">No settings match “'
        + ssEsc(ss.query.trim()) + '”</div>';
    }

    host.innerHTML = html;
    refreshMobileSetupVisibility();
    const countEl = document.getElementById('ss-tabcount');
    if (countEl) countEl.textContent = '· ' + visibleCount;
  }

  function tabRow(meta) {
    const tabId = meta.id;
    const active = tabIdForOld(currentOldTab()) === tabId;
    const hidden = ss.hiddenTabs.has(tabId) && !(tabId === 'mobile-setup' && ss.query.trim());
    const badges = tabBadges(tabId).map(function (b) {
      return '<span class="ss-badge ' + b.cls + '" title="' + ssEsc(b.title) + '">'
        + ssEsc(b.text) + '</span>';
    }).join('');
    return '<button class="ss-tab' + (active ? ' active' : '') + (hidden ? ' ss-hidden' : '') + '" type="button" '
      + 'role="listitem" data-tab="' + tabId + '" '
      + 'aria-current="' + (active ? 'true' : 'false') + '" '
      + 'onclick="orbitSettingsActivateTab(\'' + tabId + '\')">'
      + '<span class="ss-tab-dot" aria-hidden="true"></span>'
      + icon(meta.icon, 17, { cls: 'ss-tab-icon', weight: active ? 500 : 400 })
      + '<span class="ss-tab-label">' + ssEsc(meta.label) + '</span>'
      + badges
      + '</button>';
  }

  function searchResultRow(result) {
    const tab = tabMeta(result.destinationId || result.parentTab);
    if (!tab) return '';
    const active = tabIdForOld(currentOldTab()) === tab.id;
    const context = result.kind === 'tab'
      ? result.description
      : ((result.section ? result.section + ' · ' : '') + (result.description || tab.label));
    return '<button class="ss-tab ss-search-result' + (active ? ' active' : '') + '" type="button" '
      + 'role="listitem" data-search-result="' + ssEsc(result.id) + '" data-tab="' + ssEsc(tab.id) + '" '
      + 'onclick="orbitSettingsActivateSearchResult(' + ssEsc(JSON.stringify(result.id)) + ')">'
      + '<span class="ss-tab-dot" aria-hidden="true"></span>'
      + icon(tab.icon, 17, { cls: 'ss-tab-icon', weight: active ? 500 : 400 })
      + '<span class="ss-result-copy"><span class="ss-tab-label">' + ssEsc(result.label) + '</span>'
      + '<span class="ss-result-context" title="' + ssEsc(context) + '">' + ssEsc(context) + '</span></span>'
      + '</button>';
  }

  function mobileSetupShouldShow() {
    try {
      if (typeof window.mobileSetupShouldShow === 'function') {
        return window.mobileSetupShouldShow();
      }
    } catch (e) { /* fall through */ }
    let settings = {};
    try { settings = (state && state.settings && typeof state.settings === 'object') ? state.settings : {}; } catch (e) { settings = {}; }
    const hiddenFromSidebar = settings.mobileSetupHiddenFromSidebar === true;
    const autoHideOnPair = settings.mobileSetupAutoHideOnPair !== false;
    let pairedDevices = [];
    try {
      if (typeof _mobileSetupPairedDevices === 'function') {
        pairedDevices = _mobileSetupPairedDevices(_mobileSetupData);
      } else if (_mobileSetupData && Array.isArray(_mobileSetupData.pairedDevices)) {
        pairedDevices = _mobileSetupData.pairedDevices;
      }
    } catch (e) {
      pairedDevices = [];
    }
    return !hiddenFromSidebar && !(autoHideOnPair && pairedDevices.length > 0);
  }

  function refreshMobileSetupVisibility() {
    const row = document.querySelector('#ss-tablist .ss-tab[data-tab="mobile-setup"]');
    if (!row) return;
    row.classList.toggle('ss-hidden', !ss.query.trim() && !mobileSetupShouldShow());
  }

  // ── Tab activation / group toggle / filter ───────────────────────────
  window.orbitSettingsActivateTab = function (tabId) {
    const oldId = oldIdForTab(tabId);
    if (!oldId) return;
    if (currentOldTab() === oldId) { renderTablist(); }
    else if (typeof _settingsSetSubTab === 'function') { _settingsSetSubTab(oldId); }
    renderTablist();
    const el = document.querySelector('#ss-tablist .ss-tab.active');
    if (el) el.focus({ preventScroll: true });
  };

  window.orbitSettingsActivateSearchResult = function (resultId) {
    if (typeof window.orbitSettingsOpenSearchResult !== 'function') return;
    return Promise.resolve(window.orbitSettingsOpenSearchResult(resultId)).then(function (result) {
      renderTablist();
      return result;
    });
  };

  window.orbitSettingsToggleGroup = function (groupId) {
    const filtering = ss.query.trim().length > 0;
    if (filtering) {
      const cur = (groupId in ss.filterOverride) ? ss.filterOverride[groupId] : true;
      ss.filterOverride[groupId] = !cur;
      ss.openGroups[groupId] = !cur;  // manual toggle during a query DOES persist
      saveGroups();
    } else {
      ss.openGroups[groupId] = ss.openGroups[groupId] === false;
      saveGroups();
    }
    renderTablist();
    const head = document.querySelector('#ss-tablist .ss-group-head[data-group="' + groupId + '"]');
    if (head) head.focus({ preventScroll: true });
  };

  window.orbitSettingsOnFilter = function (val) {
    ss.query = val || '';
    // Filter-driven expand/collapse is ephemeral — clear overrides once the
    // query is emptied so groups revert to their persisted state.
    if (!ss.query.trim()) ss.filterOverride = {};
    renderTablist();
    scheduleFilterHighlights();
  };

  function scheduleFilterHighlights() {
    if (ss.filterHighlightTimer != null) window.clearTimeout(ss.filterHighlightTimer);
    const query = ss.query.trim();
    const destinationId = tabIdForOld(currentOldTab());
    if (!query || !destinationId || typeof window.orbitSettingsHighlightSearchMatches !== 'function') {
      if (typeof window.orbitSettingsHighlightSearchMatches === 'function') {
        window.orbitSettingsHighlightSearchMatches('', '');
      }
      return;
    }
    // Wait until fast typing settles; scrolling on every keystroke feels like
    // a layout jump and can steal the operator's place in the active page.
    ss.filterHighlightTimer = window.setTimeout(function () {
      ss.filterHighlightTimer = null;
      if (query !== ss.query.trim() || destinationId !== tabIdForOld(currentOldTab())) return;
      window.orbitSettingsHighlightSearchMatches(query, destinationId, { scroll: true });
    }, 120);
  }

  // ── Keyboard navigation inside the tab list ──────────────────────────
  function onSidebarKeydown(e) {
    const t = e.target;
    if (!t || !t.classList) return;
    if (t.id === 'ss-search-input') {
      // Enter can be emitted by an IME while composition is still active. Do
      // not activate a result until the composed text has been committed.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (t.value) {
          t.value = '';
          window.orbitSettingsOnFilter('');
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = Array.prototype.slice.call(document.querySelectorAll('#ss-tablist .ss-search-result:not(.ss-hidden)'));
        const next = e.key === 'ArrowDown' ? items[0] : items.at(-1);
        if (next) { next.focus(); e.preventDefault(); }
        return;
      }
      if (e.key === 'Enter') {
        const first = document.querySelector('#ss-tablist .ss-search-result:not(.ss-hidden)');
        if (first) {
          window.orbitSettingsActivateSearchResult(first.getAttribute('data-search-result'));
          e.preventDefault();
        }
        return;
      }
    }
    if (t.classList.contains('ss-group-head')) {
      const gid = t.getAttribute('data-group');
      if (e.key === 'ArrowRight') { setGroupOpen(gid, true); e.preventDefault(); return; }
      if (e.key === 'ArrowLeft')  { setGroupOpen(gid, false); e.preventDefault(); return; }
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = Array.prototype.slice.call(
        document.querySelectorAll('#ss-tablist .ss-group-head, #ss-tablist .ss-tab:not(.ss-hidden)'));
      const idx = items.indexOf(t);
      if (idx === -1) return;
      const next = e.key === 'ArrowDown' ? items[idx + 1] : items[idx - 1];
      if (next) { next.focus(); e.preventDefault(); }
    }
  }
  function setGroupOpen(gid, wantOpen) {
    const filtering = ss.query.trim().length > 0;
    const cur = filtering
      ? (gid in ss.filterOverride ? ss.filterOverride[gid] : true)
      : (ss.openGroups[gid] !== false);
    if (cur !== wantOpen) window.orbitSettingsToggleGroup(gid);
  }

  // ── Projects-sidebar snapshot / restore (audit step 4) ───────────────
  function projectsChildren() {
    const panel = document.getElementById('left-sidebar-panel');
    if (!panel) return [];
    return Array.prototype.slice.call(panel.children).filter(function (c) {
      return c.id !== 'settings-sidebar' && c.id !== 'sidebar-resize-handle';
    });
  }
  function navEl() { return document.querySelector('#left-sidebar-panel nav'); }

  function snapshotProjects() {
    const nav = navEl();
    const snap = {
      navScrollTop: nav ? nav.scrollTop : 0,
      sectionOpen: {},
      apdOpen: false,
      collapsed: document.body.classList.contains('sidebar-collapsed'),
      activeProjectSlug: null,
      pinnedPluginsHTML: '',
    };
    try { if (typeof _apdOpen !== 'undefined') snap.apdOpen = !!_apdOpen; } catch (e) { /* ignore */ }
    try {
      if (typeof sidebarSectionOpen !== 'undefined' && sidebarSectionOpen) {
        snap.sectionOpen = Object.assign({}, sidebarSectionOpen);
      }
    } catch (e) { /* ignore */ }
    try {
      const aw = (typeof getActiveWindow === 'function') ? getActiveWindow() : null;
      const at = (aw && aw.tabs) ? aw.tabs[aw.activeTab] : null;
      snap.activeProjectSlug = at ? (at.project || null) : null;
    } catch (e) { /* ignore */ }
    try {
      const pinned = document.getElementById('sidebar-pinned-plugins');
      if (pinned) snap.pinnedPluginsHTML = pinned.innerHTML;
    } catch (e) { /* ignore */ }
    return snap;
  }

  // The projects content is never removed or re-rendered while Settings is
  // open (it is only faded with opacity), so the DOM is inherently preserved.
  // Restore re-applies the one value that an interaction could have changed —
  // the nav scroll position — and verifies the rest, logging any drift.
  function restoreProjects(snap) {
    if (!snap) return;
    try {
      const nav = navEl();
      if (nav) nav.scrollTop = snap.navScrollTop;
    } catch (e) { console.warn('[settings-sidebar] scroll restore failed', e); }

    try {
      if (typeof sidebarSectionOpen !== 'undefined' && sidebarSectionOpen && snap.sectionOpen) {
        let changed = false;
        Object.keys(snap.sectionOpen).forEach(function (k) {
          if (sidebarSectionOpen[k] !== snap.sectionOpen[k]) {
            sidebarSectionOpen[k] = snap.sectionOpen[k];
            changed = true;
          }
        });
        if (changed && typeof renderSidebar === 'function') {
          renderSidebar();
          const nav = navEl();
          if (nav) nav.scrollTop = snap.navScrollTop;
        }
      }
    } catch (e) { console.warn('[settings-sidebar] section restore failed', e); }

    try {
      if (snap.collapsed !== document.body.classList.contains('sidebar-collapsed')) {
        console.warn('[settings-sidebar] sidebar collapsed state drifted during Settings');
      }
      const pinned = document.getElementById('sidebar-pinned-plugins');
      if (pinned && snap.pinnedPluginsHTML && pinned.innerHTML !== snap.pinnedPluginsHTML) {
        console.warn('[settings-sidebar] pinned-plugins markup changed during Settings');
      }
    } catch (e) { console.warn('[settings-sidebar] restore verification failed', e); }
  }

  // ── Flip in / out ────────────────────────────────────────────────────
  function syncShell() {
    const v = document.getElementById('ss-version');
    if (v) {
      v.textContent = serverVersion();
      const build = document.getElementById('sidebar-version')?.dataset.internalBuild;
      v.title = build ? 'Internal build: ' + build : '';
    }
    syncServerStatus();
    renderTablist();
  }

  function syncServerStatus(snapshot) {
    const label = document.querySelector('#settings-sidebar .ss-status-label');
    const dot = document.querySelector('#settings-sidebar .ss-status-dot');
    if (!label || !dot) return;
    const source = document.getElementById('server-status-label');
    const fallback = { label: 'Checking server…', title: 'Checking server…' };
    const next = snapshot || {
      label: source?.textContent?.trim() || fallback.label,
      title: source?.title || fallback.title,
      color: document.getElementById('server-status-dot')?.style.background || '',
    };
    label.textContent = next.label;
    label.title = next.title || next.label;
    label.setAttribute('aria-label', label.title);
    if (next.color) dot.style.background = next.color;
  }

  document.addEventListener('orbit-server-status-change', function (event) {
    syncServerStatus(event && event.detail);
  });

  function flipIn() {
    if (ss.open) return;
    ss.open = true;
    ss.snapshot = snapshotProjects();
    if (!ss.rendered) renderShell();
    syncShell();

    const panel = document.getElementById('settings-sidebar');
    if (!panel) return;

    // Old content: fade out + slide up 4px (opacity only — scroll/DOM intact).
    projectsChildren().forEach(function (c) {
      c.style.transition = 'opacity ' + SWIFT + ', transform ' + SWIFT;
      c.style.opacity = '0';
      c.style.transform = 'translateY(-4px)';
      c.style.pointerEvents = 'none';
    });

    // New content: fade in + slide up from 4px.
    panel.style.display = 'flex';
    panel.style.transition = 'none';
    panel.style.opacity = '0';
    panel.style.transform = 'translateY(4px)';
    void panel.offsetWidth; // force reflow so the transition runs
    panel.style.transition = 'opacity ' + SWIFT + ', transform ' + SWIFT;
    panel.style.opacity = '1';
    panel.style.transform = 'translateY(0)';

    requestAnimationFrame(function () {
      const el = document.querySelector('#ss-tablist .ss-tab.active');
      if (el) el.focus({ preventScroll: true });
    });
  }

  function flipOut() {
    if (!ss.open) return;
    ss.open = false;
    if (typeof settingsInvalidateResponseWork === 'function') settingsInvalidateResponseWork();
    if (typeof mcpAccountPanelDispose === 'function') mcpAccountPanelDispose();
    if (typeof _sivantsSetAccountPanelVisible === 'function') _sivantsSetAccountPanelVisible(false);

    const panel = document.getElementById('settings-sidebar');
    if (panel) {
      panel.style.transition = 'opacity ' + SWIFT + ', transform ' + SWIFT;
      panel.style.opacity = '0';
      panel.style.transform = 'translateY(-4px)';
      window.setTimeout(function () {
        if (!ss.open) panel.style.display = 'none';
      }, 210);
    }

    projectsChildren().forEach(function (c) {
      c.style.transition = 'opacity ' + SWIFT + ', transform ' + SWIFT;
      c.style.opacity = '1';
      c.style.transform = 'translateY(0)';
      c.style.pointerEvents = '';
    });

    restoreProjects(ss.snapshot);
    ss.snapshot = null;
  }

  // ── Global hotkeys (dashboard window only — not OS-global) ────────────
  function onGlobalKeydown(e) {
    // Cmd+, / Ctrl+,
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ',') {
      e.preventDefault();
      if (ss.open) {
        const inp = document.getElementById('ss-search-input');
        if (inp) inp.focus();
      } else if (typeof openSidebarDrawer === 'function') {
        openSidebarDrawer('settings');
      }
      return;
    }
    // "/" focuses the sidebar search when Settings is open and no text field
    // is focused. (Cmd+K palette is Phase 2 — no conflict to guard here yet.)
    if (e.key === '/' && ss.open && !e.metaKey && !e.ctrlKey) {
      const a = document.activeElement;
      const tag = a ? a.tagName : '';
      const editable = !!a && (tag === 'INPUT' || tag === 'TEXTAREA' || a.isContentEditable);
      if (!editable) {
        e.preventDefault();
        const inp = document.getElementById('ss-search-input');
        if (inp) inp.focus();
      }
    }
  }
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('beforeunload', function () {
    window.removeEventListener('keydown', onGlobalKeydown);
  });

  // ── Public surface ───────────────────────────────────────────────────
  window.orbitSettingsFlipIn = flipIn;
  window.orbitSettingsFlipOut = flipOut;
  window.orbitSettingsBack = function () {
    if (typeof closeSidebarDrawer === 'function') closeSidebarDrawer('settings');
    else flipOut();
  };
  window.closeSettings = function () {
    if (typeof orbitSettingsBack === 'function') orbitSettingsBack();
  };
  // Called by settings.js _settingsSetSubTab() so deep-links keep the
  // sidebar highlight in sync.
  window.orbitSettingsSyncActiveTab = function () {
    if (ss.open) renderTablist();
  };
  window.orbitSettingsIsOpen = function () { return ss.open; };
  window.orbitSettingsSidebarRefreshMobileSetupVisibility = refreshMobileSetupVisibility;

  // Reads mobileSetup prefs + paired-device count from settings.js globals and
  // updates ss.hiddenTabs so the next renderTablist() hides or shows the row.
  window.orbitSettingsSidebarRefreshMobileSetupVisibility = function () {
    try {
      const shouldHide = !mobileSetupShouldShow();
      if (shouldHide) { ss.hiddenTabs.add('mobile-setup'); }
      else { ss.hiddenTabs.delete('mobile-setup'); }
    } catch (e) { /* ignore */ }
    if (ss.rendered) renderTablist();
  };
})();
