// Orbit #7454 — Settings command palette. Destination and control metadata,
// matching, and deep-link behavior are owned by settings-search-index.js.
(function () {
  'use strict';

  const PALETTE_ID = 'settings-palette';
  const MAX_PER_GROUP = 8;
  const pal = { open: false, query: '', cursor: -1, selectable: [], rowEls: [], overlay: null, input: null, body: null, countEl: null, lastFocus: null };

  function getTabs() {
    try {
      const tabs = typeof window.orbitSettingsGetTabs === 'function' ? window.orbitSettingsGetTabs() : [];
      return Array.isArray(tabs) ? tabs.map(function (tab) {
        if (!tab || tab.id !== 'mobile-setup') return tab;
        let visible = true;
        try { if (typeof window.mobileSetupShouldShow === 'function') visible = window.mobileSetupShouldShow(); } catch (e) { /* keep recovery */ }
        if (visible) return tab;
        return Object.assign({}, tab, { sublabel: (tab.sublabel ? tab.sublabel + ' · ' : '') + 'Hidden from sidebar — search still opens it' });
      }) : [];
    } catch (e) { return []; }
  }
  function tabLabel(tabId) { const tab = getTabs().find(function (candidate) { return candidate.id === tabId; }); return tab ? tab.label : tabId; }

  function ico(name, size, extraCls) {
    const node = document.createElement('span');
    node.className = 'material-symbols-rounded sk-ico' + (extraCls ? ' ' + extraCls : '');
    node.setAttribute('aria-hidden', 'true');
    node.style.fontSize = size + 'px';
    node.style.fontVariationSettings = "'FILL' 0,'wght' 400,'GRAD' 0,'opsz' 24";
    node.textContent = name;
    return node;
  }
  function kbdHint(keys, label) {
    const wrap = document.createElement('span');
    wrap.className = 'sk-hint';
    keys.forEach(function (key) { const chip = document.createElement('span'); chip.className = 'sk-kbd'; chip.textContent = key; wrap.appendChild(chip); });
    wrap.appendChild(document.createTextNode(' ' + label));
    return wrap;
  }

  function buildOverlay() {
    const overlay = document.createElement('div');
    overlay.id = PALETTE_ID;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Search settings');
    const panel = document.createElement('div');
    panel.className = 'sk-panel';
    const header = document.createElement('div');
    header.className = 'sk-header';
    header.appendChild(ico('search', 16, 'sk-search-ico'));
    const input = document.createElement('input');
    input.className = 'sk-input';
    input.type = 'text';
    input.placeholder = 'Type a setting, control, or action…';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Search settings');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', 'settings-palette-results');
    input.addEventListener('input', function () { onQuery(input.value); });
    header.appendChild(input);
    const escChip = document.createElement('span');
    escChip.className = 'sk-kbd';
    escChip.textContent = 'Esc';
    header.appendChild(escChip);
    const body = document.createElement('div');
    body.id = 'settings-palette-results';
    body.className = 'sk-body';
    body.setAttribute('role', 'listbox');
    body.setAttribute('aria-label', 'Settings search results');
    const footer = document.createElement('div');
    footer.className = 'sk-footer';
    footer.appendChild(kbdHint(['↑', '↓'], 'navigate'));
    footer.appendChild(kbdHint(['↵'], 'open'));
    const count = document.createElement('span');
    count.className = 'sk-count';
    count.setAttribute('aria-live', 'polite');
    footer.appendChild(count);
    panel.appendChild(header); panel.appendChild(body); panel.appendChild(footer); overlay.appendChild(panel);
    overlay.addEventListener('click', function (event) { if (event.target === overlay) closePalette(); });
    document.body.appendChild(overlay);
    pal.overlay = overlay; pal.input = input; pal.body = body; pal.countEl = count;
  }

  function computeGroups(query) {
    if (!query) return [{ key: 'tabs', label: 'Settings tabs', items: getTabs().map(function (tab) {
      return { id: 'tab:' + tab.id, kind: 'tab', label: tab.label, sublabel: tab.sublabel || tab.description || '', icon: tab.icon, parentTab: tab.id, destinationId: tab.id };
    }) }];
    const matches = typeof window.orbitSettingsSearch === 'function'
      ? window.orbitSettingsSearch(query, { includeTabs: true, includeActions: true }) : [];
    return [
      { key: 'tabs', label: 'Settings tabs', items: matches.filter(function (item) { return item.kind === 'tab'; }) },
      { key: 'controls', label: 'Settings controls', items: matches.filter(function (item) { return item.kind !== 'tab' && item.kind !== 'action'; }) },
      { key: 'actions', label: 'Actions', items: matches.filter(function (item) { return item.kind === 'action'; }) },
    ];
  }

  function buildRow(item) {
    const row = document.createElement('div');
    row.className = 'sk-row';
    row.setAttribute('role', 'option');
    row.id = 'settings-palette-result-' + String(item.id).replace(/[^a-zA-Z0-9_-]/g, '-');
    row.appendChild(ico(item.icon || 'tune', 16, 'sk-row-ico'));
    const copy = document.createElement('div');
    copy.className = 'sk-row-text';
    const title = document.createElement('div');
    title.className = 'sk-row-title';
    title.textContent = item.label;
    copy.appendChild(title);
    const sublabel = item.sublabel || item.description || '';
    if (sublabel) { const sub = document.createElement('div'); sub.className = 'sk-row-sub'; sub.textContent = sublabel; copy.appendChild(sub); }
    row.appendChild(copy);
    if (item.kind !== 'tab' && item.kind !== 'action' && item.parentTab) {
      const chip = document.createElement('span'); chip.className = 'sk-row-chip'; chip.textContent = tabLabel(item.parentTab); row.appendChild(chip);
    }
    const enter = document.createElement('span'); enter.className = 'sk-row-enter'; enter.textContent = '↵'; enter.setAttribute('aria-hidden', 'true'); row.appendChild(enter);
    return row;
  }
  function buildEmpty() {
    const wrap = document.createElement('div'); wrap.className = 'sk-empty'; wrap.appendChild(ico('search_off', 24, 'sk-empty-ico'));
    const message = document.createElement('div'); message.className = 'sk-empty-msg'; message.textContent = 'No results for “' + pal.query.trim() + '”'; wrap.appendChild(message); return wrap;
  }
  function renderResults() {
    const groups = computeGroups(pal.query.trim());
    pal.body.innerHTML = ''; pal.selectable = []; pal.rowEls = [];
    let totalMatches = 0;
    groups.forEach(function (group) {
      totalMatches += group.items.length;
      if (!group.items.length) return;
      const groupNode = document.createElement('div'); groupNode.className = 'sk-group'; groupNode.setAttribute('role', 'group');
      const label = document.createElement('div'); label.className = 'sk-group-label'; label.textContent = group.label; groupNode.appendChild(label);
      const shown = group.items.slice(0, MAX_PER_GROUP);
      shown.forEach(function (item) {
        const index = pal.selectable.length; const row = buildRow(item); row.setAttribute('data-idx', String(index));
        row.addEventListener('click', function () { activate(index); }); row.addEventListener('mouseenter', function () { setCursor(index); });
        groupNode.appendChild(row); pal.selectable.push(item); pal.rowEls.push(row);
      });
      if (group.items.length > shown.length) { const more = document.createElement('div'); more.className = 'sk-more'; more.textContent = (group.items.length - shown.length) + ' more — refine your query'; groupNode.appendChild(more); }
      pal.body.appendChild(groupNode);
    });
    if (!pal.selectable.length) pal.body.appendChild(buildEmpty());
    pal.countEl.textContent = totalMatches ? totalMatches + (totalMatches === 1 ? ' match' : ' matches') : '';
    pal.countEl.style.display = totalMatches ? '' : 'none';
    pal.cursor = pal.selectable.length ? 0 : -1;
    applyCursor(true);
  }

  function applyCursor(scroll) {
    pal.rowEls.forEach(function (row, index) {
      const selected = index === pal.cursor;
      row.classList.toggle('sk-row-selected', selected);
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) { pal.input.setAttribute('aria-activedescendant', row.id); if (scroll) { try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } } }
    });
    if (pal.cursor < 0) pal.input.removeAttribute('aria-activedescendant');
  }
  function setCursor(index) { if (index !== pal.cursor) { pal.cursor = index; applyCursor(false); } }
  function moveCursor(delta) { const count = pal.selectable.length; if (count) { pal.cursor = ((pal.cursor + delta) % count + count) % count; applyCursor(true); } }

  function activate(index) {
    if (index == null) index = pal.cursor;
    if (index < 0 || index >= pal.selectable.length) return;
    const item = pal.selectable[index];
    closePalette();
    if (item.kind === 'action') {
      const fire = function () { try { item.run(); } catch (e) { console.warn('[settings-palette] action failed', e); } };
      if (item.destructive) {
        if (typeof window.confirmModal === 'function') window.confirmModal(item.label, item.confirm || 'Are you sure?', item.label, fire);
        else if (window.confirm(item.confirm || 'Are you sure?')) fire();
      } else fire();
      return;
    }
    if (typeof window.orbitSettingsOpenSearchResult === 'function') {
      window.orbitSettingsOpenSearchResult(item.id).catch(function (error) { console.warn('[settings-palette] result failed', error); });
    }
  }
  function onQuery(value) { pal.query = value || ''; renderResults(); }
  function openPalette() {
    if (pal.open) return;
    if (!pal.overlay) buildOverlay();
    pal.open = true; pal.lastFocus = document.activeElement; pal.query = ''; pal.input.value = ''; pal.overlay.classList.add('sk-visible'); renderResults();
    requestAnimationFrame(function () { try { pal.input.focus(); pal.input.select(); } catch (e) { /* ignore */ } });
  }
  function closePalette() {
    if (!pal.open) return;
    pal.open = false; if (pal.overlay) pal.overlay.classList.remove('sk-visible');
    const activeTab = document.querySelector('#ss-tablist .ss-tab.active');
    try { if (activeTab) activeTab.focus({ preventScroll: true }); else if (pal.lastFocus && document.contains(pal.lastFocus)) pal.lastFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    pal.lastFocus = null;
  }
  function openFromTrigger() {
    if (pal.open) { closePalette(); return; }
    const settingsOpen = typeof window.orbitSettingsIsOpen === 'function' ? window.orbitSettingsIsOpen() : false;
    if (!settingsOpen && typeof window.openSidebarDrawer === 'function') window.openSidebarDrawer('settings');
    openPalette();
  }
  function onKeydownCapture(event) {
    const isCmdK = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === 'k' || event.key === 'K' || event.code === 'KeyK');
    if (pal.open) {
      if (isCmdK || event.key === 'Escape' || event.key === 'Esc') { event.preventDefault(); event.stopImmediatePropagation(); closePalette(); return; }
      if (event.key === 'ArrowDown') { event.preventDefault(); event.stopImmediatePropagation(); moveCursor(1); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); event.stopImmediatePropagation(); moveCursor(-1); return; }
      if (event.key === 'Enter') { event.preventDefault(); event.stopImmediatePropagation(); activate(); return; }
      if (event.key === 'Tab') { event.preventDefault(); event.stopImmediatePropagation(); try { pal.input.focus(); } catch (e) { /* ignore */ } return; }
      event.stopImmediatePropagation(); return;
    }
    if (isCmdK) { event.preventDefault(); event.stopImmediatePropagation(); openFromTrigger(); }
  }
  function swallowWhileOpen(event) { if (pal.open) event.stopImmediatePropagation(); }

  window.orbitSettingsOpenPalette = openFromTrigger;
  window.orbitSettingsPaletteIsOpen = function () { return pal.open; };
  window.addEventListener('keydown', onKeydownCapture, true);
  window.addEventListener('keyup', swallowWhileOpen, true);
  window.addEventListener('keypress', swallowWhileOpen, true);
  window.addEventListener('beforeunload', function () {
    window.removeEventListener('keydown', onKeydownCapture, true); window.removeEventListener('keyup', swallowWhileOpen, true); window.removeEventListener('keypress', swallowWhileOpen, true);
  });
})();
