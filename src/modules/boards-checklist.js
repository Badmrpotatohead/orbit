(function initBoardsChecklistModule(global) {
  'use strict';

  // The checklist every Boards surface shares: the Boards window, the standalone
  // page and the side panel. It owns four things so they cannot drift apart:
  //   1. how a board's items are numbered, grouped and expanded in place,
  //   2. the ONE client path for check-off, status and move (`act`), which
  //      mints a human acceptance for the exact route before it posts,
  //   3. the delegated bindings for the checklist, the document cards inside
  //      the scriptless board iframe, and drag reorder, and
  //   4. the per-board view state: which view a board opens in and which cards
  //      and rows the author left open.
  // The server decides authority. Nothing here can verify as an agent: it only
  // ever calls the existing status/verify routes (and the display-order move)
  // under the same acceptance contract as every other human surface.

  const STATE_GROUPS = [
    ['blocked', 'Blocked'],
    ['needs-verification', 'Needs verification'],
    ['active', 'In progress'],
    ['open', 'Open'],
    ['verified', 'Verified'],
    ['dropped', 'Dropped'],
  ];
  const STATE_RANK = Object.fromEntries(STATE_GROUPS.map(([key], index) => [key, index]));
  const DONE_STATES = new Set(['verified', 'dropped']);
  const UI_KEY_PREFIX = 'orbit-boards-ui:';

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  // ── Per-board view state ────────────────────────────────────────────────
  // Cards is the default view. `cardOpen` holds only the author's own choices;
  // a card they never touched follows its status default. The same entry is read
  // by the window, the standalone page and the panel, so a board looks the same
  // wherever it is opened.
  function loadUi(boardId) {
    const ui = { mode: 'cards', cardOpen: {}, expanded: new Set(), doneOpen: new Set() };
    try {
      const saved = JSON.parse(global.localStorage.getItem(UI_KEY_PREFIX + boardId) || 'null');
      if (saved && typeof saved === 'object') {
        ui.mode = saved.mode === 'checklist' ? 'checklist' : 'cards';
        for (const [slug, open] of Object.entries(saved.cardOpen || {})) if (typeof open === 'boolean') ui.cardOpen[slug] = open;
        for (const slug of Array.isArray(saved.expanded) ? saved.expanded : []) if (typeof slug === 'string') ui.expanded.add(slug);
      }
    } catch { /* storage can be unavailable or hold stale JSON; the defaults apply */ }
    return ui;
  }

  function saveUi(boardId, ui) {
    try {
      global.localStorage.setItem(UI_KEY_PREFIX + boardId, JSON.stringify({ mode: ui.mode, cardOpen: ui.cardOpen, expanded: [...ui.expanded] }));
    } catch { /* remembering is a convenience; the view still works without it */ }
  }

  function itemState(item) {
    const status = String(item?.status || 'open');
    if (status === 'shipped') return { key: 'verified', label: 'Verified', glyph: '☑' };
    if (status === 'claimed') {
      return { key: 'needs-verification', label: item?.evidence_status === 'unresolved' ? "Couldn't verify yet" : 'Needs verification', glyph: '⚠' };
    }
    if (status === 'blocked') return { key: 'blocked', label: 'Blocked', glyph: '✕' };
    if (status === 'dropped') return { key: 'dropped', label: 'Dropped', glyph: '—' };
    if (status === 'active') return { key: 'active', label: 'In progress', glyph: '●' };
    return { key: 'open', label: 'Open', glyph: '☐' };
  }

  function fallbackTitle(board, slug) {
    try {
      const template = document.createElement('template');
      template.innerHTML = String(board?.html || '');
      const escaped = global.CSS?.escape ? global.CSS.escape(slug) : String(slug).replace(/[^a-z0-9-]/gi, '');
      const heading = template.content.querySelector(`[data-board-item="${escaped}"] h1,[data-board-item="${escaped}"] h2,[data-board-item="${escaped}"] h3,[data-board-item="${escaped}"] h4,[data-board-item="${escaped}"] h5,[data-board-item="${escaped}"] h6`);
      return heading?.textContent?.trim() || slug;
    } catch { return slug; }
  }

  // The server outline is authoritative: it carries the author marker split
  // (`display_title`, `mine`) and each section's remaining-work copy. A board
  // read without one (an older server, a hand-built fixture) still gets a single
  // numbered section so the surface degrades to a flat list rather than to
  // nothing; that path mirrors the server's author marker rule.
  function outlineFor(board) {
    if (board?.outline?.sections) return board.outline;
    const tracked = Object.values(board?.ledger?.items || {})
      .filter(item => !item.orphaned)
      .sort((left, right) => Number(left.document_order || 0) - Number(right.document_order || 0));
    const items = {};
    tracked.forEach((item, index) => {
      const title = fallbackTitle(board, item.slug);
      const mine = /^\s*\[chris\]/i.test(title);
      items[item.slug] = {
        slug: item.slug, title, display_title: mine ? title.replace(/^\s*\[chris\]\s*/i, '').trim() || title : title, mine,
        number: `1.${index + 1}`, section: 'lead', section_title: 'Items',
        confirm_label: item.status === 'claimed' && mine ? 'Confirm' : 'Verify',
      };
    });
    return {
      summary: '',
      sections: tracked.length ? [{ key: 'lead', title: 'Items', number: 1, items: tracked.map(item => item.slug), count_copy: '' }] : [],
      items,
    };
  }

  function entriesFor(board) {
    const outline = outlineFor(board);
    const ledgerItems = board?.ledger?.items || {};
    return { outline, ledgerItems };
  }

  function progress(board) {
    const { outline, ledgerItems } = entriesFor(board);
    const slugs = outline.sections.flatMap(section => section.items).filter(slug => ledgerItems[slug]);
    const tracked = slugs.filter(slug => itemState(ledgerItems[slug]).key !== 'dropped').length;
    const verified = slugs.filter(slug => itemState(ledgerItems[slug]).key === 'verified').length;
    return { verified, tracked, percent: tracked ? Math.round((verified / tracked) * 100) : 0 };
  }

  function confirmLabel(board, slug) {
    return entriesFor(board).outline.items?.[slug]?.confirm_label || 'Verify';
  }

  function titleHtml(entry) {
    return `<span class="bc-title-text">${esc(entry.display_title ?? entry.title)}</span>${entry.mine ? '<span class="bc-you">You</span>' : ''}`;
  }

  function menuHtml(board, entry, item, view, sectionKey) {
    const { outline } = entriesFor(board);
    const label = esc(entry.confirm_label || 'Verify');
    const slug = esc(entry.slug);
    const menuButton = (name, extra, text) => `<button type="button" role="menuitem" class="bc-menu-item" data-bc-act="${name}" data-bc-slug="${slug}"${extra}>${text}</button>`;
    const position = (outline.sections.find(section => section.key === sectionKey)?.items || []).indexOf(entry.slug);
    const others = outline.sections.filter(section => section.key !== sectionKey);
    return `<details class="bc-menu"><summary class="bc-menu-button" aria-label="Actions for ${esc(entry.display_title ?? entry.title)}" title="Actions">&#8943;</summary><div class="bc-menu-list" role="menu">
      ${view.key === 'verified' ? '' : menuButton('check', ' data-bc-checked="true"', label)}
      ${[['open', 'Open'], ['active', 'In progress'], ['blocked', 'Blocked…'], ['dropped', 'Dropped…']]
    .filter(([status]) => !(status === 'open' && view.key === 'open') && !(status === 'active' && view.key === 'active') && !(status === 'blocked' && view.key === 'blocked') && !(status === 'dropped' && view.key === 'dropped'))
    .map(([status, text]) => menuButton('status', ` data-bc-status="${status}"`, text)).join('')}
      ${position > 0 ? menuButton('move-step', ' data-bc-step="-1"', 'Move up') : ''}
      ${position >= 0 && position < (outline.sections.find(section => section.key === sectionKey)?.items.length || 0) - 1 ? menuButton('move-step', ' data-bc-step="1"', 'Move down') : ''}
      ${others.map(section => menuButton('move', ` data-bc-to="${esc(section.key)}"`, `Move to ${esc(section.number)}. ${esc(section.title)}`)).join('')}
      ${menuButton('open-window', '', 'Open in its own window')}
    </div></details>`;
  }

  function rowHtml(board, slug, sectionKey, ui = {}) {
    const { outline, ledgerItems } = entriesFor(board);
    const entry = outline.items[slug];
    const item = ledgerItems[slug];
    if (!entry || !item) return '';
    const view = itemState(item);
    const verb = view.key === 'verified' ? 'Verified' : entry.confirm_label || 'Verify';
    const expanded = ui.expanded?.has?.(slug) === true;
    return `<li class="bc-row bc-row-${view.key}${expanded ? ' bc-row-expanded' : ''}" data-bc-row data-bc-slug="${esc(slug)}" data-bc-section="${esc(sectionKey)}" draggable="true">
      <div class="bc-row-main">
      <input type="checkbox" class="bc-check" data-bc-act="check" data-bc-slug="${esc(slug)}" aria-label="${esc(verb)}: ${esc(entry.display_title ?? entry.title)}" title="${view.key === 'verified' ? 'Verified. Untick to reopen.' : esc(verb)}"${view.key === 'verified' ? ' checked' : ''}>
      <span class="bc-num" title="${esc(slug)}">${esc(entry.number)}</span>
      <button type="button" class="bc-title" data-bc-act="toggle" data-slug="${esc(slug)}" aria-expanded="${expanded}" aria-label="${esc(`${view.label}: ${entry.display_title ?? entry.title}`)}" title="${esc(slug)}"><span class="bc-caret" aria-hidden="true">${expanded ? '▾' : '▸'}</span>${titleHtml(entry)}</button>
      <span class="bc-chip bc-chip-${view.key}" title="${esc(view.label)}"><span class="bc-glyph" aria-hidden="true">${view.glyph}</span><span class="bc-chip-label">${esc(view.label)}</span></span>
      ${view.key === 'needs-verification' ? `<button type="button" class="bc-verify" data-bc-act="check" data-bc-checked="true" data-bc-slug="${esc(slug)}">${esc(entry.confirm_label || 'Verify')}</button>` : ''}
      ${menuHtml(board, entry, item, view, sectionKey)}
      </div>
      ${expanded ? expandedHtml(board, slug) : ''}
    </li>`;
  }

  function sectionHtml(board, section, ui) {
    const { ledgerItems } = entriesFor(board);
    const members = section.items.filter(slug => ledgerItems[slug]);
    const rank = slug => STATE_RANK[itemState(ledgerItems[slug]).key];
    const position = new Map(members.map((slug, index) => [slug, index]));
    const needed = members.filter(slug => !DONE_STATES.has(itemState(ledgerItems[slug]).key))
      .sort((left, right) => rank(left) - rank(right) || position.get(left) - position.get(right));
    const done = members.filter(slug => DONE_STATES.has(itemState(ledgerItems[slug]).key));
    const open = ui.doneOpen?.has?.(section.key) === true;
    return `<section class="bc-section" data-bc-section-key="${esc(section.key)}">
      <h3 class="bc-section-head"><span class="bc-section-num">${esc(section.number)}</span><span class="bc-section-title">${esc(section.title)}</span>${section.count_copy ? `<span class="bc-section-count">${esc(section.count_copy)}</span>` : ''}</h3>
      <ul class="bc-list" data-bc-dropzone="${esc(section.key)}">${needed.map(slug => rowHtml(board, slug, section.key, ui)).join('')}</ul>
      ${done.length ? `<button type="button" class="bc-done-toggle" data-bc-act="toggle-done" data-bc-section-key="${esc(section.key)}" aria-expanded="${open}"><span class="bc-done-caret" aria-hidden="true">${open ? '▾' : '▸'}</span>Done (${done.length})</button>
      ${open ? `<ul class="bc-list bc-list-done" data-bc-dropzone="${esc(section.key)}">${done.map(slug => rowHtml(board, slug, section.key, ui)).join('')}</ul>` : ''}` : ''}
    </section>`;
  }

  // ui: { expanded: Set<slug>, doneOpen: Set<sectionKey> }
  function checklistHtml(board, ui = {}) {
    const { outline } = entriesFor(board);
    const stats = progress(board);
    const summary = outline.summary ? `<p class="bc-summary">${esc(outline.summary)}</p>` : '';
    const meter = `<div class="bc-progress"><div class="bc-progress-top"><strong>${stats.verified} of ${stats.tracked} verified</strong><span>${stats.percent}%</span></div><div class="bc-meter" role="img" aria-label="${stats.percent} percent verified"><span style="width:${stats.percent}%"></span></div></div>`;
    const sections = outline.sections.map(section => sectionHtml(board, section, ui)).join('');
    return `<div class="bc-checklist">${summary}${meter}${sections || '<div class="bc-empty">This board has no anchored items yet. Wrap a section in <code>data-board-item</code> to track it.</div>'}</div>`;
  }

  function evidenceCopy(item) {
    const evidence = item?.evidence;
    if (!evidence) return 'No evidence has been provided.';
    if (item.evidence_status === 'unresolved' && evidence.type === 'commit') return `Commit ${evidence.value} was provided, but Orbit couldn't find it on the project's main branch.`;
    if (evidence.type === 'commit') return `Commit ${evidence.value} is present on the project's main branch.`;
    if (evidence.type === 'prompt') return `Prompt ${evidence.value} was provided as evidence.`;
    if (evidence.type === 'human') return 'A person recorded direct review evidence.';
    return 'Evidence was provided for this item.';
  }

  function verificationCopy(item) {
    if (item?.status === 'claimed') return 'An agent reported this as finished. Nobody has confirmed it yet.';
    if (!item?.verification) return 'Not verified.';
    const person = item.verification.identity?.kind === 'human';
    const label = item.verification.identity?.label || (person ? 'Human operator' : 'Another agent session');
    return `${person ? 'Verified by a person' : 'Verified by another agent session'}: ${label}${item.verification.at ? ` · ${item.verification.at}` : ''}`;
  }

  function historyLabel(entry) {
    return ({
      'item-discovered': 'Item added to the board',
      'item-claimed': 'Agent report received',
      'item-status-changed': 'Status changed',
      'item-verified': 'Verification recorded',
      'verification-refused-self-claim': 'Self-verification prevented',
      'verification-refused-unresolved-evidence': 'Verification deferred until evidence resolves',
      'item-orphaned': 'Item removed from the document; history retained',
      'item-restored': 'Item restored to the document',
      'item-migrated': 'Item identity migrated',
      'item-moved': 'Item moved',
    })[entry?.action] || 'Board updated';
  }

  // What a checklist row shows when it is expanded, under the row: the item's
  // write-up from the board (the isolated card render, so the board's own markup
  // never runs in this page), its evidence and history, and the same actions the
  // row carries. It never replaces the list.
  function expandedHtml(board, slug) {
    const { outline, ledgerItems } = entriesFor(board);
    const entry = outline.items[slug];
    const item = ledgerItems[slug];
    if (!entry || !item) return '';
    const view = itemState(item);
    const boardId = board?.meta?.id || board?.id || '';
    const revision = board?.meta?.updated_at || '';
    const history = (item.history || []).slice().reverse().map(record => `<li><strong>${esc(historyLabel(record))}</strong><small>${esc(record.identity?.label || 'Orbit')}${record.at ? ` · ${esc(record.at)}` : ''}</small></li>`).join('');
    const status = (value, text) => `<button type="button" class="bc-action${item.status === value ? ' active' : ''}" data-bc-act="status" data-bc-slug="${esc(slug)}" data-bc-status="${value}">${text}</button>`;
    return `<div class="bc-expand" data-bc-expand="${esc(slug)}">
      <iframe class="bc-detail-frame" title="${esc(entry.display_title ?? entry.title)}" sandbox="allow-same-origin" referrerpolicy="no-referrer" src="/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(slug)}/render?bare=1&revision=${encodeURIComponent(revision)}"></iframe>
      ${(item.status === 'blocked' || item.status === 'dropped') ? `<p class="bc-detail-copy"><strong>Reason:</strong> ${esc(item.reason || 'No reason recorded.')}</p>` : ''}
      <section class="bc-detail-section"><h4>Evidence</h4><p class="bc-detail-copy">${esc(evidenceCopy(item))}</p></section>
      <section class="bc-detail-section"><h4>Verification</h4><p class="bc-detail-copy">${esc(verificationCopy(item))}</p></section>
      <div class="bc-detail-actions">
        ${view.key === 'verified' ? '' : `<button type="button" class="bc-action primary" data-bc-act="check" data-bc-checked="true" data-bc-slug="${esc(slug)}">${esc(entry.confirm_label || 'Verify')}</button>`}
        ${status('open', 'Open')}${status('active', 'In progress')}${status('blocked', 'Blocked…')}${status('dropped', 'Dropped…')}
      </div>
      <section class="bc-detail-section"><h4>History</h4><ol class="bc-history">${history || '<li>No history yet.</li>'}</ol></section>
    </div>`;
  }

  // A click on a row's own space (not a control, not its expanded content)
  // expands or collapses it. Returns the slug to toggle, or null.
  function rowToggleTarget(target) {
    const row = target?.closest?.('[data-bc-row]');
    if (!row || target.closest('[data-bc-act],input,button,a,details,.bc-expand,.bc-reason')) return null;
    return row.dataset.bcSlug || null;
  }

  // The expanded write-up is an iframe; give it the height of its content so
  // the row reads as one piece instead of a scroll box inside a list.
  function bindDetailFrames(root) {
    if (!root || root.dataset.bcDetailFrames === '1') return;
    root.dataset.bcDetailFrames = '1';
    root.addEventListener('load', event => {
      const frame = event.target;
      if (!frame?.classList?.contains?.('bc-detail-frame')) return;
      try {
        const height = frame.contentDocument?.documentElement?.scrollHeight;
        if (height) frame.style.height = `${Math.min(Math.max(height + 2, 60), 900)}px`;
      } catch { /* a locked-down frame keeps its CSS height */ }
    }, true);
  }

  // ── The one action path ────────────────────────────────────────────────
  async function acceptedRequest(url, method, body) {
    const path = new URL(url, global.location.origin).pathname;
    const minted = await global.fetch('/boards/acceptance', {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, path }),
    });
    const proof = await minted.json().catch(() => ({}));
    if (!minted.ok || !proof.acceptance) {
      const error = new Error(proof.error || 'Board action could not be accepted. Reload Boards and try again.');
      error.code = proof.code || 'board_human_acceptance_failed';
      throw error;
    }
    const response = await global.fetch(url, {
      method, cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-Orbit-Board-Acceptance': proof.acceptance }, body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `Board request failed (${response.status})`);
      error.code = data.code || 'board_request_failed';
      throw error;
    }
    return data;
  }

  const itemUrl = (boardId, slug, route) => `/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(slug)}/${route}`;

  function askReason(host, label) {
    return new Promise(resolve => {
      const doc = (host && host.ownerDocument) || document;
      host?.querySelector?.('.bc-reason')?.remove();
      const form = doc.createElement('form');
      form.className = 'bc-reason';
      form.setAttribute('role', 'dialog');
      form.setAttribute('aria-label', label);
      form.innerHTML = `<label class="bc-reason-label">${esc(label)}<input class="bc-reason-input" required maxlength="500" placeholder="Reason"></label><button type="submit" class="bc-action primary">Save</button><button type="button" class="bc-action" data-bc-reason-cancel>Cancel</button>`;
      const finish = value => { form.remove(); resolve(value); };
      form.addEventListener('submit', event => { event.preventDefault(); const value = form.querySelector('input').value.trim(); if (value) finish(value); });
      form.querySelector('[data-bc-reason-cancel]').addEventListener('click', () => finish(null));
      form.addEventListener('keydown', event => { if (event.key === 'Escape') finish(null); });
      (host || doc.body).prepend(form);
      form.querySelector('input').focus();
    });
  }

  // action: { type: 'check'|'verify'|'status'|'move', slug, checked, status, reason, section, before }
  // deps:   { boardId, board, host, askReason? }  — returns { ok, cancelled?, error? }
  async function act(action, deps) {
    const { boardId, board, host } = deps;
    const slug = action.slug;
    const item = board?.ledger?.items?.[slug];
    const entry = outlineFor(board).items?.[slug];
    try {
      if (action.type === 'open-window') {
        // Opening an item's own page changes nothing, so it needs no acceptance.
        openItemWindow(boardId, slug);
        return { ok: true, opened: true };
      }
      if (action.type === 'check' || action.type === 'verify') {
        const checked = action.type === 'verify' ? true : action.checked !== false;
        if (checked && item?.status !== 'shipped') {
          const confirming = entry?.confirm_label === 'Confirm';
          await acceptedRequest(itemUrl(boardId, slug, 'verify'), 'POST', {
            assertion: confirming ? 'Confirmed by a person using the Boards checklist.' : 'Verified by a person using the Boards checklist.',
            evidence: { human: 'Reviewed directly in the Boards checklist' },
          });
        } else if (!checked && item?.status === 'shipped') {
          await acceptedRequest(itemUrl(boardId, slug, 'status'), 'POST', { status: 'open', reason: null });
        }
        return { ok: true };
      }
      if (action.type === 'status') {
        let reason = action.reason ?? null;
        if ((action.status === 'blocked' || action.status === 'dropped') && !reason) {
          const ask = deps.askReason || askReason;
          reason = await ask(host, `Why is this ${action.status === 'blocked' ? 'blocked' : 'dropped'}?`);
          if (!reason) return { ok: false, cancelled: true };
        }
        await acceptedRequest(itemUrl(boardId, slug, 'status'), 'POST', { status: action.status, reason });
        return { ok: true };
      }
      if (action.type === 'move') {
        await acceptedRequest(itemUrl(boardId, slug, 'move'), 'POST', { section: action.section, before: action.before || null });
        return { ok: true };
      }
      return { ok: false, error: new Error(`Unknown board action: ${action.type}`) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  // Resolves a menu/row element into an `act` action using the current board.
  function actionFromElement(board, element) {
    const target = element.closest?.('[data-bc-act]');
    if (!target) return null;
    const name = target.dataset.bcAct;
    const slug = target.dataset.bcSlug || target.dataset.slug || '';
    if (name === 'check') {
      const checked = target.type === 'checkbox' ? target.checked : target.dataset.bcChecked !== 'false';
      return { type: 'check', slug, checked };
    }
    if (name === 'status') return { type: 'status', slug, status: target.dataset.bcStatus };
    if (name === 'move') return { type: 'move', slug, section: target.dataset.bcTo };
    if (name === 'move-step') {
      const outline = outlineFor(board);
      const sectionKey = outline.items[slug]?.section;
      const items = outline.sections.find(section => section.key === sectionKey)?.items || [];
      const index = items.indexOf(slug);
      const step = Number(target.dataset.bcStep);
      if (index < 0 || !step) return null;
      const without = items.filter(value => value !== slug);
      const insertAt = Math.max(0, Math.min(without.length, index + step));
      return { type: 'move', slug, section: sectionKey, before: without[insertAt] || null };
    }
    return { type: name, slug, section: target.dataset.bcSectionKey || '' };
  }

  // The only route to an item's own page. The Boards window denies
  // window.open, so Electron opens it through the main process; a browser tab
  // opens it directly.
  function openItemWindow(boardId, slug) {
    if (!boardId || !slug) return;
    if (global.orbit?.boards?.open) { global.orbit.boards.open(boardId, { standalone: true, slug }); return; }
    global.open(`/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(slug)}`, '_blank', 'noopener');
  }

  // ── Document cards (inside the scriptless board iframe) ────────────────
  // handler(action) receives the same action objects `actionFromElement` makes.
  // Cards are details elements, so a click on the header folds them natively.
  // The controls in the header are buttons, a checkbox and a nested menu: each
  // is its own activation target, so none of them toggles the card.
  function bindFrameControls(frame, handler) {
    const attach = () => {
      let doc = null;
      try { doc = frame.contentDocument; } catch { return; }
      if (!doc || doc.__orbitBoardControls) return;
      doc.__orbitBoardControls = true;
      doc.addEventListener('click', event => {
        const control = event.target?.closest?.('[data-board-act]');
        if (!control) {
          // The padding of an open menu is inside the card header but is not a
          // control; it must not fold the card either.
          if (event.target?.closest?.('.orbit-board-menu-list')) event.preventDefault();
          return;
        }
        const slug = control.getAttribute('data-slug');
        const kind = control.getAttribute('data-board-act');
        if (!slug) return;
        if (kind === 'check') {
          // The browser has already toggled the box; restore it so the visible
          // state only changes when the ledger does.
          const checked = control.checked;
          control.checked = !checked;
          event.preventDefault();
          handler({ type: 'check', slug, checked });
        } else if (kind === 'verify') {
          event.preventDefault();
          control.closest('details.orbit-board-menu')?.removeAttribute('open');
          handler({ type: 'verify', slug });
        } else if (kind === 'status') {
          event.preventDefault();
          control.closest('details.orbit-board-menu')?.removeAttribute('open');
          handler({ type: 'status', slug, status: control.getAttribute('data-status') });
        } else if (kind === 'open-window') {
          event.preventDefault();
          control.closest('details.orbit-board-menu')?.removeAttribute('open');
          handler({ type: 'open-window', slug });
        }
      });
    };
    frame.addEventListener('load', attach);
    try { if (frame.contentDocument?.readyState === 'complete') attach(); } catch { /* attaches on load */ }
  }

  // Which cards are open. A card the author never touched follows its status
  // default (printed on the card by the renderer); one they opened or closed
  // keeps that choice. `ui.cardOpen` is the record, `onChange` saves it.
  function bindCards(frame, ui, onChange) {
    if (frame.__orbitCards) return frame.__orbitCards;
    const docOf = () => { try { return frame.contentDocument; } catch { return null; } };
    const cardsIn = doc => [...(doc?.querySelectorAll?.('details.orbit-board-card') || [])];
    const slugOf = card => card.closest('[data-board-item]')?.getAttribute('data-board-item') || '';
    const wanted = card => {
      const slug = slugOf(card);
      return Object.prototype.hasOwnProperty.call(ui.cardOpen, slug) ? ui.cardOpen[slug] : card.getAttribute('data-board-default-open') === 'true';
    };
    const apply = () => { for (const card of cardsIn(docOf())) { const open = wanted(card); if (card.open !== open) card.open = open; } };
    const attach = () => {
      const doc = docOf();
      if (!doc || doc.__orbitCardState) return;
      doc.__orbitCardState = true;
      // `toggle` does not bubble, so it is caught on the way down. Applying the
      // remembered state fires it too, but then the card already matches what is
      // wanted and nothing is recorded: only a real change is a choice.
      doc.addEventListener('toggle', event => {
        const card = event.target;
        if (!card?.classList?.contains?.('orbit-board-card')) return;
        const slug = slugOf(card);
        if (!slug || card.open === wanted(card)) return;
        ui.cardOpen[slug] = card.open;
        onChange?.();
      }, true);
      apply();
    };
    frame.addEventListener('load', attach);
    try { if (docOf()?.readyState === 'complete') attach(); } catch { /* attaches on load */ }
    const controller = {
      apply,
      setAll(open) {
        for (const card of cardsIn(docOf())) { const slug = slugOf(card); if (slug) ui.cardOpen[slug] = open; }
        apply();
        onChange?.();
      },
      reveal(slug) {
        const card = cardsIn(docOf()).find(entry => slugOf(entry) === slug);
        if (!card) return;
        ui.cardOpen[slug] = true;
        apply();
        onChange?.();
        card.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      },
    };
    frame.__orbitCards = controller;
    return controller;
  }

  // ── Drag reorder ───────────────────────────────────────────────────────
  let dragSlug = null;
  function bindDragAndDrop(root, onMove) {
    if (!root || root.dataset.bcDnd === '1') return;
    root.dataset.bcDnd = '1';
    root.addEventListener('dragstart', event => {
      const row = event.target?.closest?.('[data-bc-row]');
      if (!row) return;
      dragSlug = row.dataset.bcSlug;
      row.classList.add('bc-dragging');
      try { event.dataTransfer?.setData('text/plain', dragSlug); event.dataTransfer.effectAllowed = 'move'; } catch { /* some hosts omit dataTransfer */ }
    });
    root.addEventListener('dragend', () => { dragSlug = null; root.querySelectorAll('.bc-dragging,.bc-drop-before,.bc-drop-end').forEach(node => node.classList.remove('bc-dragging', 'bc-drop-before', 'bc-drop-end')); });
    root.addEventListener('dragover', event => {
      if (!dragSlug) return;
      const row = event.target?.closest?.('[data-bc-row]');
      const zone = event.target?.closest?.('[data-bc-dropzone]');
      if (!row && !zone) return;
      event.preventDefault();
      root.querySelectorAll('.bc-drop-before,.bc-drop-end').forEach(node => node.classList.remove('bc-drop-before', 'bc-drop-end'));
      if (row && row.dataset.bcSlug !== dragSlug) row.classList.add('bc-drop-before'); else if (!row) zone.classList.add('bc-drop-end');
    });
    root.addEventListener('drop', event => {
      if (!dragSlug) return;
      const row = event.target?.closest?.('[data-bc-row]');
      const zone = event.target?.closest?.('[data-bc-dropzone]');
      if (!row && !zone) return;
      event.preventDefault();
      const slug = dragSlug;
      dragSlug = null;
      if (row && row.dataset.bcSlug === slug) return;
      onMove({ type: 'move', slug, section: row ? row.dataset.bcSection : zone.dataset.bcDropzone, before: row ? row.dataset.bcSlug : null }, event);
    });
  }

  global.boardsChecklist = {
    STATE_GROUPS,
    itemState,
    outlineFor,
    progress,
    confirmLabel,
    checklistHtml,
    expandedHtml,
    rowHtml,
    loadUi,
    saveUi,
    act,
    actionFromElement,
    askReason,
    rowToggleTarget,
    openItemWindow,
    bindFrameControls,
    bindCards,
    bindDetailFrames,
    bindDragAndDrop,
    esc,
  };
}(typeof window !== 'undefined' ? window : globalThis));
