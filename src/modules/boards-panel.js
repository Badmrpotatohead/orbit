(function initBoardsPanelModule() {
  'use strict';

  const RENDER_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src 'self'; connect-src 'none'";
  const panelState = {
    root: null,
    boards: [],
    archivedBoards: [],
    board: null,
    selectedId: null,
    scope: 'flat',
    view: 'index',
    busy: false,
    organizeFromIndex: false,
    // The selected board's remembered view: Cards (the default) or Checklist,
    // which cards the author left open and which rows are expanded.
    ui: { mode: 'cards', cardOpen: {}, expanded: new Set(), doneOpen: new Set() },
  };
  let generation = 0;
  let workView = null;
  let workProject = null;

  // A UI operation owns its entire continuation chain, including any reload
  // after a mutation. Retiring it never cancels an accepted server mutation.
  function beginRequest() {
    panelState.busy = false;
    return { generation: ++generation, root: panelState.root };
  }

  function isCurrent(token) {
    return token.generation === generation && token.root === panelState.root
      && Boolean(token.root?.isConnected);
  }

  function close() {
    workView?.close(); workView = null; workProject = null;
    ++generation;
  }

  function refreshScope() {
    if (panelState.view === 'work') {
      if (currentProject() === workProject) return;
      workView?.close(); workView = null; workProject = null; panelState.view = 'index'; render();
    }
    // The index endpoints contain all projects. A host focus change only needs
    // to repaint an already loaded scoped index; selected boards stay open.
    if (panelState.root?.isConnected && panelState.view === 'index'
      && panelState.scope !== 'flat' && !panelState.busy) render();
  }

  function escape(value) {
    const el = document.createElement('div');
    el.textContent = String(value ?? '');
    return el.innerHTML;
  }

  function currentProject() {
    try {
      if (typeof window.getActiveProjectForHighlight === 'function') return window.getActiveProjectForHighlight();
      if (typeof window.getCliProjectSlug === 'function') return window.getCliProjectSlug();
    } catch { /* the dashboard may still be restoring its active tab */ }
    return null;
  }

  function notify(message, type = 'info') {
    if (typeof window.showToast === 'function') window.showToast(message, type);
  }

  async function request(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const path = new URL(url, window.location.origin).pathname;
      const acceptanceResponse = await fetch('/boards/acceptance', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, path }),
      });
      const acceptanceBody = await acceptanceResponse.json().catch(() => ({}));
      if (!acceptanceResponse.ok || !acceptanceBody.acceptance) {
        const error = new Error(acceptanceBody.error || 'Board action could not be accepted. Reload Boards and try again.');
        error.code = acceptanceBody.code || 'board_human_acceptance_failed';
        throw error;
      }
      headers['X-Orbit-Board-Acceptance'] = acceptanceBody.acceptance;
    }
    const response = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers,
    });
    const contentType = response.headers.get('content-type') || '';
    const body = contentType.includes('application/json') ? await response.json() : await response.text();
    if (!response.ok) {
      const error = new Error(body?.error || `Board request failed (${response.status})`);
      error.code = body?.code || 'board_request_failed';
      throw error;
    }
    return body;
  }

  function visibleBoards() {
    const project = currentProject();
    return panelState.boards.filter(board => {
      if (panelState.scope === 'flat') return true;
      if (panelState.scope === 'project') return Boolean(project) && board.project === project;
      return board.project === null || (Boolean(project) && board.project === project);
    }).sort((left, right) => Number(right.active) - Number(left.active)
      || String(right.updated_at || '').localeCompare(String(left.updated_at || '')));
  }

  function itemView(item) {
    const status = String(item?.status || 'open');
    if (status === 'shipped') {
      const person = item?.verification?.identity?.kind === 'human';
      return { label: 'Verified', className: person ? 'verified-person' : 'verified-agent' };
    }
    if (status === 'claimed' && item?.evidence_status === 'unresolved') {
      return { label: "Couldn't verify yet", className: 'unresolved' };
    }
    if (status === 'claimed') return { label: 'Needs verification', className: 'needs-verification' };
    const labels = { open: 'Open', active: 'In progress', blocked: 'Blocked', dropped: 'Dropped' };
    return { label: labels[status] || 'Open', className: status };
  }

  function itemChecklistState(item) {
    const view = itemView(item);
    if (view.className === 'verified-person' || view.className === 'verified-agent') return { ...view, key: 'verified', glyph: '☑' };
    if (view.className === 'needs-verification' || view.className === 'unresolved') return { ...view, key: 'needs-verification', glyph: '⚠' };
    if (view.className === 'blocked') return { ...view, key: 'blocked', glyph: '✕' };
    if (view.className === 'dropped') return { ...view, key: 'dropped', glyph: '—' };
    if (view.className === 'active') return { ...view, label: 'Active', key: 'active', glyph: '●' };
    return { ...view, key: 'open', glyph: '☐' };
  }

  function boardItems() {
    return Object.values(panelState.board?.ledger?.items || {})
      .filter(item => !item.orphaned)
      .sort((left, right) => Number(left.document_order || 0) - Number(right.document_order || 0));
  }

  function countsCopy(items) {
    const verified = items.filter(item => item.status === 'shipped').length;
    const needsVerification = items.filter(item => item.status === 'claimed').length;
    const open = items.filter(item => item.status === 'open').length;
    return `${verified} verified - ${needsVerification} need verification - ${open} open`;
  }

  function summaryCounts(board) {
    const counts = board?.item_counts || {};
    return [
      ['shipped', 'Verified'],
      ['claimed', 'Needs verification'],
      ['active', 'In progress'],
      ['open', 'Open'],
      ['blocked', 'Blocked'],
      ['dropped', 'Dropped'],
    ].map(([status, label]) => `${Number(counts[status] || 0)} ${label}`).join(' · ');
  }

  function dateTime(value) {
    if (!value) return 'Unknown update time';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Unknown update time';
    return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function scopesHtml() {
    return `<div class="boards-scopes" role="group" aria-label="Board scope">
      ${[
        ['smart', 'Smart'],
        ['project', 'Project'],
        ['flat', 'Flat'],
      ].map(([id, label]) => `<button type="button" class="boards-scope-chip${panelState.scope === id ? ' active' : ''}" data-boards-action="scope" data-scope="${id}" aria-pressed="${panelState.scope === id}">${label}</button>`).join('')}
    </div>`;
  }

  function mountShell() {
    panelState.root.innerHTML = `<div class="boards-header">
      <span class="material-symbols-rounded boards-header-icon">dashboard_customize</span>
      <span class="boards-title">Boards</span>
      <span class="boards-header-spacer"></span>
      <div data-boards-region="scopes">${scopesHtml()}</div>
      <button type="button" class="boards-button" data-boards-action="new">New board</button>
      <button type="button" class="boards-icon-button" data-boards-action="close" title="Close"><span class="material-symbols-rounded">close</span></button>
    </div>
    <main class="boards-main" data-boards-region="main"></main>`;
  }

  function renderHeader() {
    for (const button of panelState.root?.querySelectorAll('[data-boards-action="scope"]') || []) {
      const active = button.dataset.scope === panelState.scope;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }

  function emptyStateHtml() {
    return `<div class="boards-empty">
      <div class="boards-empty-circle"><span class="material-symbols-rounded boards-fill">dashboard_customize</span></div>
      <div class="boards-empty-title">No boards yet</div>
      <div class="boards-empty-body">Boards track the work a document describes and who has verified it. Create your first one to get started.</div>
      <div class="boards-empty-actions"><button type="button" class="boards-button primary" data-boards-action="new">Create a board</button></div>
    </div>`;
  }

  function boardIndexRowHtml(board) {
    return `<div class="boards-index-row" data-board-id="${escape(board.id)}">
      <button type="button" class="boards-index-copy" data-boards-action="open-board" data-board-id="${escape(board.id)}">
        <span class="boards-index-row-top">
          <span class="boards-index-title">${escape(board.title)}</span>
          ${board.active ? '<span class="boards-active-marker"><span class="material-symbols-rounded">keep</span> Active</span>' : ''}
        </span>
        <span class="boards-index-meta"><span>${escape(board.project || 'Global')}</span><time>${escape(dateTime(board.updated_at))}</time></span>
        <span class="boards-index-counts">${escape(summaryCounts(board))}</span>
      </button>
      <div class="boards-index-actions" aria-label="Board actions">
        <button type="button" class="boards-button" data-boards-action="index-activate" data-board-id="${escape(board.id)}" title="Make this the active board" ${board.active ? 'disabled' : ''}>Pin</button>
        <button type="button" class="boards-button" data-boards-action="index-popout" data-board-id="${escape(board.id)}" title="Open this board in the Boards window" aria-label="Pop out ${escape(board.title)}">Pop out</button>
        <button type="button" class="boards-button" data-boards-action="index-organize" data-board-id="${escape(board.id)}">Rename / rescope</button>
        <button type="button" class="boards-button danger" data-boards-action="index-delete" data-board-id="${escape(board.id)}">Move to Archive</button>
      </div>
    </div>`;
  }

  function archiveRowHtml(board) {
    return `<div class="boards-archive-row">
      <div class="boards-archive-copy">
        <span class="boards-index-title">${escape(board.title)}</span>
        <span class="boards-index-meta"><span>${escape(board.project || 'Global')}</span><time>Deleted ${escape(dateTime(board.deleted_at))}</time></span>
        <span class="boards-index-counts">${escape(summaryCounts(board))}</span>
      </div>
      <button type="button" class="boards-button" data-boards-action="restore" data-board-id="${escape(board.id)}">Restore</button>
      <button type="button" class="boards-button danger" data-boards-action="purge" data-board-id="${escape(board.id)}" title="Delete this board, its cards, and its assets forever">Delete Permanently</button>
    </div>`;
  }

  function indexHtml() {
    if (!currentProject() && !panelState.boards.length && !panelState.archivedBoards.length) return emptyStateHtml();
    const boards = visibleBoards();
    const hiddenCount = panelState.boards.length - boards.length;
    const hidden = hiddenCount > 0 ? `<div class="boards-filter-notice" role="status">
      <span>${hiddenCount} board${hiddenCount === 1 ? '' : 's'} hidden by the ${escape(panelState.scope)} filter.</span>
      <button type="button" class="boards-button" data-boards-action="clear-filter">Show all</button>
    </div>` : '';
    const archive = `<section class="boards-index-section boards-archive-section">
      <div class="boards-index-heading"><span>Archive</span><span>${panelState.archivedBoards.length}</span></div>
      ${panelState.archivedBoards.length
        ? `<div class="boards-index-list">${panelState.archivedBoards.map(archiveRowHtml).join('')}</div>`
        : '<div class="boards-index-empty">Soft-deleted boards appear here and can be restored.</div>'}
    </section>`;
    const work = currentProject() ? `<section class="boards-index-section" data-work-pinned><button type="button" class="boards-index-row boards-index-copy" data-boards-action="open-work"><span class="boards-index-title">Work</span><span class="boards-active-marker">Pinned · ${escape(currentProject())}</span><span class="boards-index-counts">Backlog, progress and work needing you</span></button></section>` : '';
    return `<div class="boards-index custom-scrollbar">${work}
      <section class="boards-index-section">
        <div class="boards-index-heading"><span>All boards</span><span>${boards.length} shown</span></div>
        ${hidden}
        ${boards.length ? `<div class="boards-index-list">${boards.map(boardIndexRowHtml).join('')}</div>` : '<div class="boards-index-empty">No boards match this filter. Clear it to see every board.</div>'}
      </section>
      ${archive}
    </div>`;
  }

  function boardToolbarHtml() {
    const board = panelState.board;
    return `<div class="boards-toolbar" data-boards-region="toolbar">
      <button type="button" class="boards-button" data-boards-action="back-index"><span aria-hidden="true">←</span> All boards</button>
      <strong class="boards-toolbar-title" data-boards-field="title">${escape(board?.meta?.title || 'Board')}</strong>
      <span class="boards-toolbar-spacer"></span>
      ${viewToggleHtml()}
      <button type="button" class="boards-icon-button" data-boards-action="activate" title="Make this the active board" ${board && !board.meta?.active ? '' : 'disabled'}><span class="material-symbols-rounded">keep</span></button>
      <button type="button" class="boards-icon-button" data-boards-action="popout-board" title="Pop out board" aria-label="Pop out board"><span class="material-symbols-rounded">open_in_new</span></button>
      <button type="button" class="boards-icon-button" data-boards-action="history" title="Board history"><span class="material-symbols-rounded">history</span></button>
      <button type="button" class="boards-icon-button" data-boards-action="organize" title="Rename, rescope, or archive"><span class="material-symbols-rounded">tune</span></button>
      <button type="button" class="boards-icon-button" data-boards-action="edit" title="Edit source"><span class="material-symbols-rounded">code</span></button>
    </div>`;
  }

  function checklistHostHtml() {
    return window.boardsChecklist
      ? window.boardsChecklist.checklistHtml(panelState.board, { expanded: panelState.ui.expanded, doneOpen: panelState.ui.doneOpen })
      : '<div class="boards-empty inline"><div class="boards-empty-body">The checklist is unavailable. Reload Boards.</div></div>';
  }

  function viewToggleHtml() {
    return `<div class="boards-view-toggle" role="group" aria-label="View">${[['cards', 'Cards'], ['checklist', 'Checklist']].map(([mode, label]) => `<button type="button" class="boards-button" data-boards-action="view" data-mode="${mode}" aria-pressed="${panelState.ui.mode === mode}">${label}</button>`).join('')}</div>
      <div class="boards-card-folds" role="group" aria-label="Cards"${panelState.ui.mode === 'cards' ? '' : ' hidden'}><button type="button" class="boards-button" data-boards-action="expand-all">Expand all</button><button type="button" class="boards-button" data-boards-action="collapse-all">Collapse all</button></div>`;
  }

  function applyMode() {
    const main = panelState.root?.querySelector('[data-boards-region="main"]');
    if (!main) return;
    main.classList.toggle('boards-mode-checklist', panelState.ui.mode === 'checklist');
    main.classList.toggle('boards-mode-cards', panelState.ui.mode === 'cards');
    for (const button of panelState.root.querySelectorAll('[data-boards-action="view"]')) button.setAttribute('aria-pressed', String(button.dataset.mode === panelState.ui.mode));
    const folds = panelState.root.querySelector('.boards-card-folds');
    if (folds) folds.hidden = panelState.ui.mode !== 'cards';
  }

  function boardBodyHtml() {
    const board = panelState.board;
    const items = boardItems();
    return `${boardToolbarHtml()}
      <div class="boards-counts" data-boards-region="counts">${escape(countsCopy(items))}</div>
      <div class="boards-frame-wrap">
        <iframe class="boards-frame" id="boards-frame" title="${escape(board.meta?.title || 'Board')}" sandbox="allow-same-origin" csp="${escape(RENDER_CSP)}" referrerpolicy="no-referrer" src="/boards/${encodeURIComponent(board.meta.id)}/render?revision=${encodeURIComponent(board.meta.updated_at || '')}"></iframe>
      </div>
      <div class="boards-checklist-host custom-scrollbar" data-boards-region="items" aria-label="Board checklist">${checklistHostHtml()}</div>`;
  }

  function patchBoardSurface() {
    const board = panelState.board;
    const items = boardItems();
    const title = panelState.root.querySelector('[data-boards-field="title"]');
    if (title) title.textContent = board.meta?.title || 'Board';
    const activate = panelState.root.querySelector('[data-boards-action="activate"]');
    if (activate) activate.disabled = board.meta?.active === true;
    const counts = panelState.root.querySelector('[data-boards-region="counts"]');
    if (counts) counts.textContent = countsCopy(items);
    const itemRegion = panelState.root.querySelector('[data-boards-region="items"]');
    if (itemRegion) {
      const template = document.createElement('template');
      template.innerHTML = checklistHostHtml();
      itemRegion.replaceChildren(template.content.cloneNode(true));
    }
    patchFrameItemStates();
  }

  function patchFrameItemStates() {
    const frame = panelState.root?.querySelector('#boards-frame');
    try {
      for (const item of boardItems()) {
        const escapedSlug = window.CSS?.escape ? window.CSS.escape(item.slug) : item.slug.replace(/[^a-z0-9-]/gi, '');
        const node = frame?.contentDocument?.querySelector?.(`[data-board-item="${escapedSlug}"]`);
        if (!node) continue;
        const view = itemView(item);
        node.dataset.boardStatus = item.status;
        const chip = node.querySelector('.orbit-board-state-label') || node.querySelector('.orbit-board-state-chip');
        if (chip) chip.textContent = view.label;
      }
      // Section headings in the document print what is left in the section.
      for (const section of window.boardsChecklist?.outlineFor(panelState.board)?.sections || []) {
        const escapedKey = window.CSS?.escape ? window.CSS.escape(section.key) : section.key.replace(/[^a-z0-9-]/gi, '');
        const count = frame?.contentDocument?.querySelector?.(`[data-board-section-count="${escapedKey}"]`);
        if (count && section.count_copy) count.textContent = section.count_copy;
      }
    } catch { /* the item list remains the authoritative interactive fallback */ }
  }

  function editorHtml(isNew) {
    const board = panelState.board;
    const defaultProject = currentProject() || '';
    const source = isNew
      ? '<!doctype html>\n<html><head><style>body{font-family:system-ui;padding:24px}article{padding:16px;border:1px solid #ddd;border-radius:12px}</style></head><body>\n<article data-board-item="first-item"><h2>First item</h2><p>Describe the work here.</p></article>\n</body></html>'
      : (board?.html || '');
    return `<div class="boards-toolbar"><button type="button" class="boards-button" data-boards-action="${isNew ? 'back-index' : 'back-board'}">← ${isNew ? 'All boards' : 'Board'}</button></div>
      <div class="boards-editor">
        ${isNew ? `<label for="boards-new-title">Board title</label><input class="boards-input" id="boards-new-title" maxlength="120" value="New board">
          <label for="boards-new-project">Scope</label><select class="boards-input" id="boards-new-project"><option value="${escape(defaultProject)}">${defaultProject ? `Project — ${escape(defaultProject)}` : 'Project unavailable'}</option><option value="">Global</option></select>` : `<div class="boards-save-note">Editing ${escape(board?.meta?.title || 'board')} as plain HTML. Saving sanitizes the source before it is stored.</div>`}
        <label for="boards-source">HTML source</label>
        <textarea class="boards-source" id="boards-source" spellcheck="false">${escape(source)}</textarea>
        <div class="boards-editor-actions">
          <button type="button" class="boards-button" data-boards-action="${isNew ? 'back-index' : 'back-board'}">Cancel</button>
          <button type="button" class="boards-button primary" data-boards-action="save-${isNew ? 'new' : 'source'}">${isNew ? 'Create board' : 'Sanitize and save'}</button>
        </div>
      </div>`;
  }

  function organizeHtml() {
    const board = panelState.board;
    return `<div class="boards-toolbar"><button type="button" class="boards-button" data-boards-action="back-board">← Board</button><strong class="boards-toolbar-title">Organize board</strong></div>
      <div class="boards-editor boards-organize">
        <label for="boards-meta-title">Title</label>
        <input class="boards-input" id="boards-meta-title" maxlength="200" value="${escape(board?.meta?.title || '')}">
        <label for="boards-meta-project">Project scope</label>
        <input class="boards-input" id="boards-meta-project" value="${escape(board?.meta?.project || '')}" placeholder="Leave blank for Global">
        <div class="boards-save-note">Changing scope leaves this board inactive. Enter a project slug, or leave the field blank for Global.</div>
        <div class="boards-editor-actions boards-organize-actions">
          <button type="button" class="boards-button danger" data-boards-action="delete">Move to Archive</button>
          <span class="boards-toolbar-spacer"></span>
          <button type="button" class="boards-button" data-boards-action="back-board">Cancel</button>
          <button type="button" class="boards-button primary" data-boards-action="save-organize">Save</button>
        </div>
      </div>`;
  }

  function historyLabel(entry) {
    const labels = {
      'board-created': 'Board created',
      'board-activated': 'Board activated',
      'board-deactivated-by-activation': 'Board deactivated',
      'document-replaced': 'Board document updated',
      'meta-patched': 'Board details updated',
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
    };
    return labels[entry?.action] || 'Board updated';
  }

  function historyHtml() {
    const entries = (panelState.board?.ledger?.history || []).slice()
      .sort((left, right) => String(left.at || '').localeCompare(String(right.at || '')));
    const rows = entries.map(entry => `<div class="boards-board-history-row">
      <div><strong>${escape(historyLabel(entry))}</strong>${entry.details?.slug ? `<span>${escape(entry.details.slug)}</span>` : ''}</div>
      <small>${escape(entry.identity?.label || 'Orbit')}${entry.at ? ` · ${escape(dateTime(entry.at))}` : ''}</small>
    </div>`).join('');
    return `<div class="boards-toolbar"><button type="button" class="boards-button" data-boards-action="back-board">← Board</button><strong class="boards-toolbar-title">${escape(panelState.board?.meta?.title || 'Board')} history</strong></div>
      <div class="boards-board-history custom-scrollbar">
        <div class="boards-index-heading"><span>Activity across all items</span><span>Oldest first</span></div>
        ${rows || '<div class="boards-index-empty">No board activity has been recorded yet.</div>'}
      </div>`;
  }

  function bindFrame() {
    const frame = panelState.root?.querySelector('#boards-frame');
    if (!frame || !window.boardsChecklist) return;
    const checklist = window.boardsChecklist;
    const boardId = panelState.selectedId;
    checklist.bindFrameControls(frame, action => { void runChecklistAction(action); });
    checklist.bindCards(frame, panelState.ui, () => checklist.saveUi(boardId, panelState.ui));
  }

  function render() {
    if (!panelState.root) return;
    renderHeader();
    if (panelState.view === 'work') return;
    const main = panelState.root.querySelector('[data-boards-region="main"]');
    if (panelState.busy) {
      main.dataset.viewKey = 'loading';
      main.innerHTML = '<div class="boards-loading"><div class="boards-empty-body">Loading boards…</div></div>';
      return;
    }
    if (panelState.view === 'board' && panelState.board) {
      const key = `board:${panelState.board.meta.id}`;
      if (main.dataset.viewKey !== key) {
        main.dataset.viewKey = key;
        main.innerHTML = boardBodyHtml();
        bindFrame();
      } else {
        patchBoardSurface();
      }
      applyMode();
    } else {
      main.dataset.viewKey = panelState.view;
      main.classList.remove('boards-mode-checklist', 'boards-mode-cards');
      if (panelState.view === 'new') main.innerHTML = editorHtml(true);
      else if (panelState.view === 'edit') main.innerHTML = editorHtml(false);
      else if (panelState.view === 'organize') main.innerHTML = organizeHtml();
      else if (panelState.view === 'history') main.innerHTML = historyHtml();
      else main.innerHTML = indexHtml();
    }
  }

  async function load(token = beginRequest()) {
    if (!isCurrent(token)) return false;
    panelState.busy = true;
    panelState.view = 'index';
    panelState.board = null;
    panelState.selectedId = null;
    panelState.organizeFromIndex = false;
    render();
    try {
      const [boards, archivedBoards] = await Promise.all([request('/boards'), request('/boards/archive')]);
      if (!isCurrent(token)) return false;
      panelState.boards = boards;
      panelState.archivedBoards = archivedBoards;
      return true;
    } catch (error) {
      if (isCurrent(token)) notify(error.message, 'error');
      return false;
    } finally {
      if (isCurrent(token)) {
        panelState.busy = false;
        render();
      }
    }
  }

  async function selectBoard(id, view = 'board', token = beginRequest()) {
    if (!isCurrent(token)) return false;
    if (!id) return;
    if (id === panelState.selectedId && panelState.board) {
      panelState.view = view;
      render();
      return true;
    }
    panelState.selectedId = id;
    panelState.organizeFromIndex = false;
    panelState.ui = window.boardsChecklist ? window.boardsChecklist.loadUi(id) : panelState.ui;
    panelState.board = null;
    panelState.view = view;
    panelState.busy = true;
    render();
    try {
      const board = await request(`/boards/${encodeURIComponent(id)}`);
      if (!isCurrent(token)) return false;
      panelState.board = board;
      return true;
    } catch (error) {
      if (isCurrent(token)) { notify(error.message, 'error'); panelState.view = 'index'; }
      return false;
    } finally {
      if (isCurrent(token)) { panelState.busy = false; render(); }
    }
  }

  async function refreshSelectedBoard(token = beginRequest()) {
    if (!isCurrent(token)) return false;
    const id = panelState.selectedId;
    if (!id) return;
    try {
      const [board, boards, archivedBoards] = await Promise.all([
        request(`/boards/${encodeURIComponent(id)}`),
        request('/boards'),
        request('/boards/archive'),
      ]);
      if (!isCurrent(token)) return false;
      panelState.board = board;
      panelState.boards = boards;
      panelState.archivedBoards = archivedBoards;
      panelState.view = 'board';
      render();
      return true;
    } catch (error) {
      if (isCurrent(token)) notify(error.message, 'error');
      return false;
    }
  }

  async function organizeBoardFromIndex(id) {
    if (!id) return;
    const token = beginRequest();
    const loaded = selectBoard(id, 'organize', token);
    panelState.organizeFromIndex = true;
    return loaded;
  }

  async function activateBoardFromIndex(id) {
    if (!id) return;
    const token = beginRequest();
    try {
      await request(`/boards/${encodeURIComponent(id)}/activate`, { method: 'POST', body: '{}' });
      if (await load(token) && isCurrent(token)) notify('Active board updated.', 'success');
    } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
  }

  async function archiveBoard(id) {
    if (!id || !window.confirm('Move this board to Archive? You can restore it later from Archive.')) return;
    const token = beginRequest();
    try {
      await request(`/boards/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (await load(token) && isCurrent(token)) notify('Board moved to Archive.', 'success');
    } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
  }

  // Permanent delete never runs from the button itself. The button opens a
  // modal that names the board; only the modal's own Delete reaches the API,
  // and the row is only removed from the list after the backend answers. If the
  // modal helper is missing the action refuses rather than deleting unconfirmed.
  function purgeBoard(id) {
    const board = panelState.archivedBoards.find(entry => entry.id === id);
    if (!board) return;
    if (typeof window.confirmModal !== 'function') {
      notify('The confirmation dialog is unavailable, so nothing was deleted.', 'error');
      return;
    }
    const token = beginRequest();
    window.confirmModal(
      'Delete board permanently?',
      `Permanently delete “${board.title}”? This cannot be undone. Its cards, their history, and its assets are destroyed with it.`,
      'Delete',
      () => { void purgeArchivedBoard(board, token); },
    );
  }

  async function purgeArchivedBoard(board, token) {
    try {
      await request(`/boards/${encodeURIComponent(board.id)}/purge`, { method: 'DELETE' });
    } catch (error) {
      // Deliberately untouched on failure: the board stays in Archive and the
      // count still includes it.
      if (isCurrent(token)) notify(error.message, 'error');
      return;
    }
    if (!isCurrent(token)) return;
    panelState.archivedBoards = panelState.archivedBoards.filter(entry => entry.id !== board.id);
    notify(`Board “${board.title}” permanently deleted.`, 'success');
    render();
  }

  async function mutateSelected(url, body, message) {
    const token = beginRequest();
    try {
      await request(url, { method: 'POST', body: JSON.stringify(body || {}) });
      if (await refreshSelectedBoard(token) && isCurrent(token)) notify(message, 'success');
    } catch (error) {
      if (isCurrent(token)) notify(error.message, 'error');
    }
  }

  function platformModifier(event) {
    const platform = window.orbit?.runtime?.platform || navigator.platform || '';
    return /darwin|mac/i.test(platform) ? event?.metaKey === true : event?.ctrlKey === true;
  }

  function openBoardInBoardsWindow(boardId, event) {
    if (!boardId) return;
    const standalone = platformModifier(event);
    if (window.orbit?.boards?.open) return window.orbit.boards.open(boardId, { standalone });
    // Browser-only development retains the old page path; Electron routes both
    // ordinary opens and the pop-out control through its shared Boards window.
    if (standalone) return window.open(`/boards/${encodeURIComponent(boardId)}/page`, '_blank', 'noopener');
    return selectBoard(boardId);
  }

  // The same single action path the window uses. Rows, document-card controls
  // and drag reorder all land here; boardsChecklist.act mints the human
  // acceptance for the exact route before it posts.
  async function runChecklistAction(action) {
    const checklist = window.boardsChecklist;
    if (!checklist || !panelState.selectedId || !panelState.board) return;
    if (action.type === 'open-window') return checklist.openItemWindow(panelState.selectedId, action.slug);
    const token = beginRequest();
    const result = await checklist.act(action, { boardId: panelState.selectedId, board: panelState.board, host: panelState.root });
    if (!isCurrent(token)) return;
    if (!result.ok && !result.cancelled) notify(result.error?.message || 'That action could not be completed.', 'error');
    await refreshSelectedBoard(token);
    // A failed or cancelled action leaves the browser's own checkbox state
    // ahead of the ledger; repaint so the list always shows the ledger.
    patchBoardSurface();
  }

  function toggleRow(slug) {
    const ui = panelState.ui;
    if (ui.expanded.has(slug)) ui.expanded.delete(slug); else ui.expanded.add(slug);
    window.boardsChecklist.saveUi(panelState.selectedId, ui);
    patchBoardSurface();
  }

  function handleChecklistControl(control) {
    const checklist = window.boardsChecklist;
    const name = control.dataset.bcAct;
    if (name === 'toggle') return toggleRow(control.dataset.slug);
    if (name === 'toggle-done') {
      const key = control.dataset.bcSectionKey;
      const doneOpen = panelState.ui.doneOpen;
      if (doneOpen.has(key)) doneOpen.delete(key); else doneOpen.add(key);
      return patchBoardSurface();
    }
    const action = checklist?.actionFromElement(panelState.board, control);
    if (action) return runChecklistAction(action);
    return null;
  }

  async function handleAction(button, event) {
    const action = button.dataset.boardsAction;
    if (action === 'open-work') {
      workView?.close();
      const project = currentProject();
      if (!project || !window.workBoard) return;
      beginRequest(); panelState.view = 'work';
      workProject = project;
      workView = window.workBoard.mount(panelState.root.querySelector('[data-boards-region="main"]'), project, { onBack: () => { workView = null; workProject = null; panelState.view = 'index'; render(); } });
      return;
    }
    if (workView) { workView.close(); workView = null; workProject = null; if (panelState.view === 'work') panelState.view = 'index'; }
    if (action === 'close') { close(); return window.closeRightPanel?.('boards'); }
    if (['new', 'back-index', 'back-board', 'history', 'organize', 'edit'].includes(action)
      || (action === 'scope' && panelState.view !== 'index')) beginRequest();
    if (action === 'scope') {
      panelState.scope = button.dataset.scope;
      panelState.view = 'index';
      return render();
    }
    if (action === 'clear-filter') { panelState.scope = 'flat'; return render(); }
    if (action === 'view') {
      panelState.ui.mode = button.dataset.mode === 'checklist' ? 'checklist' : 'cards';
      window.boardsChecklist.saveUi(panelState.selectedId, panelState.ui);
      return applyMode();
    }
    if (action === 'expand-all' || action === 'collapse-all') {
      panelState.root.querySelector('#boards-frame')?.__orbitCards?.setAll(action === 'expand-all');
      return;
    }
    if (action === 'new') { panelState.view = 'new'; return render(); }
    if (action === 'open-board') return openBoardInBoardsWindow(button.dataset.boardId, event);
    if (action === 'index-activate') return activateBoardFromIndex(button.dataset.boardId);
    if (action === 'index-popout') return openBoardInBoardsWindow(button.dataset.boardId, event);
    if (action === 'index-organize') return organizeBoardFromIndex(button.dataset.boardId);
    if (action === 'index-delete') return archiveBoard(button.dataset.boardId);
    if (action === 'back-index') { panelState.view = 'index'; return render(); }
    if (action === 'back-board') { panelState.view = 'board'; return render(); }
    if (action === 'history') { panelState.view = 'history'; return render(); }
    if (action === 'organize') { panelState.organizeFromIndex = false; panelState.view = 'organize'; return render(); }
    if (action === 'edit') { panelState.view = 'edit'; return render(); }
    if (action === 'popout-board' && panelState.selectedId) {
      return openBoardInBoardsWindow(panelState.selectedId, event);
    }
    if (action === 'activate' && panelState.selectedId) {
      await mutateSelected(`/boards/${encodeURIComponent(panelState.selectedId)}/activate`, {}, 'Active board updated.');
      return;
    }
    if (action === 'save-organize') {
      const token = beginRequest();
      const title = panelState.root.querySelector('#boards-meta-title')?.value?.trim() || '';
      const project = panelState.root.querySelector('#boards-meta-project')?.value?.trim() || null;
      try {
        await request(`/boards/${encodeURIComponent(panelState.selectedId)}/meta`, { method: 'PATCH', body: JSON.stringify({ title, project }) });
        if (!isCurrent(token)) return;
        const loaded = panelState.organizeFromIndex ? await load(token) : await refreshSelectedBoard(token);
        if (loaded && isCurrent(token)) notify('Board details updated.', 'success');
      } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
      return;
    }
    if (action === 'delete') return archiveBoard(panelState.selectedId);
    if (action === 'purge') return purgeBoard(button.dataset.boardId);
    if (action === 'restore') {
      const token = beginRequest();
      try {
        await request(`/boards/${encodeURIComponent(button.dataset.boardId)}/restore`, { method: 'POST', body: '{}' });
        if (await load(token) && isCurrent(token)) notify('Board restored inactive in its previous scope.', 'success');
      } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
      return;
    }
    if (action === 'save-source') {
      const token = beginRequest();
      const html = panelState.root.querySelector('#boards-source')?.value || '';
      try {
        await request(`/boards/${encodeURIComponent(panelState.selectedId)}/document`, { method: 'PUT', body: JSON.stringify({ html }) });
        if (!isCurrent(token)) return;
        panelState.root.querySelector('[data-boards-region="main"]').dataset.viewKey = '';
        if (await refreshSelectedBoard(token) && isCurrent(token)) notify('Board source sanitized and saved.', 'success');
      } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
      return;
    }
    if (action === 'save-new') {
      const token = beginRequest();
      const title = panelState.root.querySelector('#boards-new-title')?.value?.trim() || 'New board';
      const project = panelState.root.querySelector('#boards-new-project')?.value || null;
      const html = panelState.root.querySelector('#boards-source')?.value || '';
      try {
        const created = await request('/boards', { method: 'POST', body: JSON.stringify({ title, project, html }) });
        await request(`/boards/${encodeURIComponent(created.meta.id)}/activate`, { method: 'POST', body: '{}' });
        if (!await load(token) || !isCurrent(token)) return;
        if (await selectBoard(created.meta.id, 'board', token) && isCurrent(token)) notify('Board created and activated.', 'success');
      } catch (error) { if (isCurrent(token)) notify(error.message, 'error'); }
      return;
    }
  }

  function init(root) {
    close();
    panelState.root = root || document.getElementById('boards-panel-root');
    if (!panelState.root) return;
    if (!panelState.root.dataset.boardsBound) {
      panelState.root.dataset.boardsBound = '1';
      mountShell();
      panelState.root.addEventListener('click', event => {
        const control = event.target.closest('[data-bc-act]');
        if (control && panelState.root.contains(control)) { void handleChecklistControl(control); return; }
        const rowSlug = window.boardsChecklist?.rowToggleTarget(event.target);
        if (rowSlug && panelState.root.contains(event.target)) { toggleRow(rowSlug); return; }
        const button = event.target.closest('[data-boards-action]');
        if (button && panelState.root.contains(button)) void handleAction(button, event);
      });
      window.boardsChecklist?.bindDragAndDrop(panelState.root, action => { void runChecklistAction(action); });
      window.boardsChecklist?.bindDetailFrames(panelState.root);
    }
    panelState.view = 'index';
    void load();
  }

  window.boardsPanel = { init, close, refreshScope, reload: load, itemView, itemChecklistState, countsCopy, visibleBoards };
})();
