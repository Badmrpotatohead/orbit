// ════════════════════════════════════════════════════════════════════════════
// Sessions workspace mode (#7927b)
//
// A top-level mode beside Image Studio, Coordinator and Benchmark that turns the
// whole Orbit canvas into the agent workspace: rail | session | read-only Changes.
// Build spec: context/design-references/sessions-workspace/design_handoff_sessions_workspace/README.md
//
// THERE IS NO SECOND SESSION ENGINE HERE. The main column is a `#apollo-agent-session-panel`
// host, and everything inside it is drawn by the Apollo window's own agent-session
// code — the same session ids, the same viewer socket and input lease, the same
// conversation renderer, xterm component, New chat sheet and row context menu. The
// Apollo window is a separate renderer, so a Session open in both is simply two
// viewers of one runtime Session; the server's lease decides which one types, and
// the lease follows focus (below). Nothing here ever launches or relaunches a Session
// except New chat, which is the Apollo sheet.
//
// The rail is the Apollo Sessions tab's list without its tab strip, drawn by the one
// list renderer both surfaces share (`_sessionsListHtml`), under one set of View
// options persisted per user (modules/sessions-view-options.js).
//
// Every number on a card (age, +/−, counts) is read from the live Session or from the
// server's change summary; nothing is mocked.
// ════════════════════════════════════════════════════════════════════════════

var _sessionsModeActive = false;
var _sessionsWs = {
  activeId: null,
  layout: null,
  computed: null,
  changes: {},
  diff: null,
  groupByStatus: true,
  pollTimer: 0,
  resizeObserver: null,
  stateCollapsed: {},
  parkedModes: [],
};
var _sessionsViewPopoverScope = null;
var _sessionsChangeSummaries = {};
var _sessionsChangeSummariesAt = 0;
var _sessionsChangeSummariesInFlight = false;
var _sessionsProjectColorCache = null;
var _sessionsProjectColorRequested = false;

const _SESSIONS_WS_POLL_MS = 5000;
const _SESSIONS_SUMMARY_STALE_MS = 15000;
const _SESSIONS_APOLLO_OPEN_KEY = 'orbit-apollo-open-session';
const _SESSIONS_APOLLO_OPEN_FRESH_MS = 30000;

function _sessionsEsc(value) {
  return _apolloAgentSessionEscape(value);
}

function _sessionsInApolloWindow() {
  return !!document.querySelector('.apollo-app');
}

function _sessionsWsHostActive() {
  return !!document.querySelector('#apollo-agent-session-panel.sessions-ws-session-host');
}

// ── Pop out (#8597) ───────────────────────────────────────────────────────────
// Sessions can live in its own window (`?sessionsPopout=1`, booted by
// initSessionsPopout below). That window is one more viewer of the same runtime
// Sessions, exactly like the Apollo window's viewer: it never launches a Session and
// never writes to a terminal on open, close, move or resize. The main window keeps
// `_sessionsPopoutOpen` from the main process so the tab hands over to it.

var _sessionsPopoutOpen = false;

function _sessionsIsPopoutWindow() {
  try { return new URLSearchParams(location.search).get('sessionsPopout') === '1'; } catch { return false; }
}

function _sessionsPopoutBridge() {
  return window.orbit?.sessionsPopout || null;
}

function _sessionsPopoutButtonHtml() {
  if (!_sessionsPopoutBridge()) return '';
  const docked = _sessionsIsPopoutWindow();
  return `<button type="button" class="sessions-ws-popout-btn" onclick="_sessionsWsTogglePopout()"
      title="${docked ? 'Close this window and return Sessions to the main window' : 'Open Sessions in its own window'}">
      <span class="material-symbols-outlined" aria-hidden="true">${docked ? 'dock_to_left' : 'open_in_new'}</span>${docked ? 'Dock back' : 'Pop out'}</button>`;
}

function _sessionsWsTogglePopout() {
  const bridge = _sessionsPopoutBridge();
  if (!bridge) return;
  if (_sessionsIsPopoutWindow()) { bridge.close().catch(() => {}); return; }
  bridge.open(_sessionsWs.activeId || '').catch(() => {});
}

/** Main window: follow the popped-out window's open state. Opening it puts the main window back on the pipeline; closing it brings the tab back. */
function _sessionsPopoutApplyState(open) {
  const wasOpen = _sessionsPopoutOpen;
  _sessionsPopoutOpen = open === true;
  if (_sessionsPopoutOpen && _sessionsModeActive) exitSessionsMode();
  else if (wasOpen && !_sessionsPopoutOpen && !_sessionsModeActive) enterSessionsMode();
}

function _sessionsPopoutWatch() {
  const bridge = _sessionsPopoutBridge();
  if (!bridge || _sessionsIsPopoutWindow()) return;
  Promise.resolve(bridge.getState()).then((state) => { _sessionsPopoutOpen = state?.open === true; }).catch(() => {});
  bridge.onState((state) => _sessionsPopoutApplyState(state?.open));
}

/**
 * The popped-out window's boot, in place of the dashboard's: the same Sessions workspace
 * drawn into a page that has nothing else on it.
 */
async function initSessionsPopout() {
  document.title = 'Orbit Sessions';
  document.body.className = 'bg-background flex flex-col h-screen overflow-hidden sessions-popout';
  document.body.innerHTML = '<div class="canvas-zone" hidden></div><div id="sessions-mode-panel" aria-label="Sessions workspace"></div>';
  document.body.classList.add('dashboard-ready');
  document.body.style.setProperty('opacity', '1', 'important');
  const first = new URLSearchParams(location.search).get('session') || '';
  enterSessionsMode(first ? { sessionId: first } : {});
  window.orbit?.sessionsPopout?.onShowSession?.((id) => { if (id && _sessionsModeActive) _sessionsWsOpenSession(id); });
}

// ── View options (shared with the Apollo Sessions tab) ────────────────────────

function _sessionsViewOptions() {
  return OrbitSessionsView.load(window.localStorage);
}

function _sessionsViewRepaintAll() {
  if (typeof _apolloAgentSessionRepaintSidebar === 'function') _apolloAgentSessionRepaintSidebar();
}

function _sessionsViewSet(key, value) {
  OrbitSessionsView.save(window.localStorage, OrbitSessionsView.setOption(_sessionsViewOptions(), key, value));
  _sessionsViewRepaintAll();
}

function _sessionsViewReset() {
  OrbitSessionsView.save(window.localStorage, OrbitSessionsView.DEFAULTS);
  _sessionsViewRepaintAll();
}

function _sessionsViewToggle(scope, event) {
  event?.stopPropagation?.();
  _sessionsViewPopoverScope = _sessionsViewPopoverScope === scope ? null : scope;
  _sessionsViewRepaintAll();
}

function _sessionsViewPopoverHtml(options) {
  const rows = Object.entries(OrbitSessionsView.OPTIONS).map(([key, values]) => {
    const label = OrbitSessionsView.OPTION_LABELS[key];
    const buttons = values.map(value => {
      const on = options[key] === value;
      return `<button type="button" class="${on ? 'is-on' : ''}" aria-pressed="${on}" data-view-option="${key}" data-view-value="${value}"
        onclick="event.stopPropagation();_sessionsViewSet('${key}','${value}')">${OrbitSessionsView.VALUE_LABELS[value]}</button>`;
    }).join('');
    return `<div class="sessions-view-row"><span class="sessions-view-row-label">${label}</span><div class="sessions-view-seg" role="group" aria-label="${label}">${buttons}</div></div>`;
  }).join('');
  const isDefault = OrbitSessionsView.isDefault(options);
  return `<div class="sessions-view-pop" role="dialog" aria-label="View options" onclick="event.stopPropagation()">
    <div class="sessions-view-pop-title">View options</div>${rows}
    <button type="button" class="sessions-view-reset" ${isDefault ? 'disabled' : ''} onclick="event.stopPropagation();_sessionsViewReset()">Reset to default</button>
  </div>`;
}

/** The tune button. An amber dot means at least one option is off its default. */
function _sessionsViewButtonHtml(scope) {
  const options = _sessionsViewOptions();
  const changed = !OrbitSessionsView.isDefault(options);
  const open = _sessionsViewPopoverScope === scope;
  return `<div class="sessions-view-wrap"><button type="button" class="sessions-view-btn${open ? ' is-open' : ''}" id="sessions-view-btn-${scope}"
      aria-haspopup="dialog" aria-expanded="${open}" title="View options" aria-label="View options${changed ? ' (changed)' : ''}"
      onclick="_sessionsViewToggle('${scope}', event)"><span class="material-symbols-outlined" aria-hidden="true">tune</span>${
      changed ? '<span class="sessions-view-dot" aria-hidden="true"></span>' : ''}</button>${open ? _sessionsViewPopoverHtml(options) : ''}</div>`;
}

function _sessionsViewToggleStateSection(stateName) {
  _sessionsWs.stateCollapsed[stateName] = !_sessionsWs.stateCollapsed[stateName];
  _sessionsViewRepaintAll();
}

// ── Project colours: Mission Control's own ────────────────────────────────────

function _sessionsSafeColor(value) {
  const text = String(value || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(text) ? text : null;
}

/**
 * The project's Mission Control colour. The main window has it on `state.statuses`;
 * both windows have the `/projects` answer the New chat sheet already prefetches,
 * which carries the same `getProjectColor` value. A folder that is not an Orbit
 * project has no colour, and gets none rather than a borrowed one.
 */
function _sessionsProjectColor(row) {
  const slug = String(row?.projectKey || '').trim();
  const statuses = typeof state === 'object' && state && Array.isArray(state.statuses) ? state.statuses : [];
  const fromStatus = slug ? statuses.find(item => item?.slug === slug)?.color : null;
  if (_sessionsSafeColor(fromStatus)) return _sessionsSafeColor(fromStatus);
  if (!_sessionsProjectColorCache) {
    if (!_sessionsProjectColorRequested && typeof _apolloAgentSessionPrefetchSetup === 'function') {
      _sessionsProjectColorRequested = true;
      _apolloAgentSessionPrefetchSetup().then((data) => {
        const map = new Map();
        for (const project of (Array.isArray(data?.projects?.projects) ? data.projects.projects : [])) {
          const color = _sessionsSafeColor(project?.color);
          if (!color) continue;
          if (project.slug) map.set(String(project.slug), color);
          if (project.path) map.set(String(project.path).toLowerCase(), color);
        }
        _sessionsProjectColorCache = map;
        _sessionsViewRepaintAll();
      }).catch(() => { _sessionsProjectColorRequested = false; });
    }
    return null;
  }
  return _sessionsProjectColorCache.get(slug)
    || _sessionsProjectColorCache.get(String(row?.workspacePath || '').toLowerCase())
    || null;
}

// ── Change summaries (+/− per card) ────────────────────────────────────────────

async function _sessionsSummariesLoad({ force = false } = {}) {
  if (_sessionsChangeSummariesInFlight) return;
  if (!force && Date.now() - _sessionsChangeSummariesAt < _SESSIONS_SUMMARY_STALE_MS) return;
  _sessionsChangeSummariesInFlight = true;
  _sessionsChangeSummariesAt = Date.now();
  try {
    const response = await fetch('/api/agent-sessions/changes-summary');
    const data = await response.json().catch(() => ({}));
    if (response.ok && data && typeof data.summaries === 'object') _sessionsChangeSummaries = data.summaries || {};
  } catch { /* the cards simply show no delta until the server answers */ }
  _sessionsChangeSummariesInFlight = false;
}

// ── The one list renderer (workspace rail + Apollo Sessions tab) ─────────────

function _sessionsOpenCall(row, ctx) {
  if (row.offline) return '';
  const id = _sessionsEsc(row.id);
  return ctx.scope === 'workspace' ? `_sessionsWsOpenSession('${id}')` : `_apolloAgentSessionOpenExisting('${id}')`;
}

function _sessionsTitleHtml(row, cls) {
  const sessionState = _apolloAgentSessionState || {};
  const id = _sessionsEsc(row.id);
  const title = _apolloAgentSessionRowTitle(row);
  if (sessionState.renamingSessionId === row.id) {
    return `<input class="${cls} apollo-as-row-rename-input" id="apollo-as-rename-${id}" type="text" value="${_sessionsEsc(title)}"
      aria-label="Session title" placeholder="${_sessionsEsc(title)}" onclick="event.stopPropagation()"
      onkeydown="event.stopPropagation();_apolloAgentSessionRenameKey(event,'${id}')"
      onblur="_apolloAgentSessionCommitRename('${id}',this.value)">`;
  }
  return `<span class="${cls} apollo-convo-title" title="${_sessionsEsc(title)}"
    ondblclick="event.stopPropagation();_apolloAgentSessionBeginRename('${id}')">${_sessionsEsc(title)}</span>`;
}

function _sessionsCardHtml(row, ctx) {
  const id = _sessionsEsc(row.id);
  const rowState = OrbitSessionsView.rowState(row);
  const status = OrbitSessionsView.statusLine(row);
  const active = row.id === ctx.activeId;
  const color = _sessionsProjectColor(row);
  const age = OrbitSessionsView.formatAge(row.at, ctx.now);
  const summary = _sessionsChangeSummaries[row.id];
  const delta = summary && summary.state === 'changes'
    ? `<span class="sessions-card-delta" title="${_sessionsEsc(`${summary.fileCount} file${summary.fileCount === 1 ? '' : 's'} changed since the session started`)}"><b class="is-add">+${Number(summary.additions) || 0}</b><b class="is-del">−${Number(summary.deletions) || 0}</b></span>`
    : '';
  // Read outside the attribute string so the classic-globals scan sees the reference.
  const nodeColor = _apolloAgentSessionNodeColor(row.environment);
  const nodeTag = row.environment && row.environment !== 'local'
    ? `<span class="sessions-card-tag sessions-card-node"><span class="sessions-card-node-dot" style="background:${nodeColor}" aria-hidden="true"></span>${_sessionsEsc(row.nodeLabel || row.environment)}</span>`
    : '';
  const projectName = _apolloAgentSessionProjectLabel(row.project || row.workspacePath || '') || 'No project';
  const open = _sessionsOpenCall(row, ctx);
  const renaming = (_apolloAgentSessionState || {}).renamingSessionId === row.id;
  return `<div class="sessions-card state-${rowState}${active ? ' is-active' : ''}${row.offline ? ' is-offline' : ''}${color ? ' has-project-color' : ''}"
    data-session-id="${id}" data-state="${rowState}" role="button" tabindex="0" ${active ? 'aria-current="true"' : ''}
    ${row.offline ? 'aria-disabled="true"' : ''} ${color ? `style="--sc-project:${color}"` : ''}
    onclick="${renaming ? '' : open}"
    onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();${renaming ? '' : open}}"
    oncontextmenu="_apolloOpenRowActionsMenu(event,'agent','${id}')">
    <span class="sessions-card-avatar">${_apolloAgentSessionProviderIcon(row.agentId || row.agentLabel, 22)}<span class="sessions-card-dot dot-${rowState}" title="${OrbitSessionsView.STATE_LABELS[rowState]}"></span></span>
    <span class="sessions-card-body">
      <span class="sessions-card-line1">${_sessionsTitleHtml(row, 'sessions-card-title')}${age ? `<span class="sessions-card-age">${_sessionsEsc(age)}</span>` : ''}
        <button type="button" class="sessions-card-more apollo-convo-more" aria-label="Session actions" title="Session actions"
          onclick="event.stopPropagation();_apolloOpenRowActionsMenu(event,'agent','${id}')">⋯</button></span>
      <span class="sessions-card-status tone-${_sessionsEsc(status.tone)}" title="${_sessionsEsc(status.text)}">${_sessionsEsc(status.text)}</span>
      <span class="sessions-card-line3"><span class="sessions-card-tags"><span class="sessions-card-tag sessions-card-project" title="${_sessionsEsc(row.project || row.workspacePath || '')}">${_sessionsEsc(projectName)}</span>${nodeTag}</span>${delta}</span>
    </span>
  </div>`;
}

/** Rows = List: the compact one-line row the Sessions tab already drew. */
function _sessionsListRowHtml(row, ctx) {
  const id = _sessionsEsc(row.id);
  const rowState = OrbitSessionsView.rowState(row);
  const active = row.id === ctx.activeId;
  const open = _sessionsOpenCall(row, ctx);
  const renaming = (_apolloAgentSessionState || {}).renamingSessionId === row.id;
  const marker = rowState === 'needs'
    ? '<span class="sessions-needs-badge">Needs you</span>'
    : `<span class="sessions-row-dot dot-${rowState}" title="${OrbitSessionsView.STATE_LABELS[rowState]}" aria-label="${OrbitSessionsView.STATE_LABELS[rowState]}"></span>`;
  const meta = `${row.nodeLabel || 'This PC'} · ${row.agentLabel || 'Agent'} · ${_apolloAgentSessionFolderBasename(row.workspacePath || row.project)}`;
  const nodeColor = _apolloAgentSessionNodeColor(row.environment);
  return `<div class="apollo-as-sidebar-row sessions-list-row ${active ? 'active' : ''} ${row.offline ? 'is-offline' : ''}" data-kind="agent" data-session-id="${id}"
    role="button" tabindex="0" ${row.offline ? 'aria-disabled="true"' : ''}
    oncontextmenu="_apolloOpenRowActionsMenu(event,'agent','${id}')" onclick="${renaming ? '' : open}"
    onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();${renaming ? '' : open}}">
    <span class="apollo-as-row-mark"><span class="apollo-as-node-dot" style="background:${nodeColor}" title="${_sessionsEsc(row.nodeLabel || 'This PC')}"></span>${_apolloAgentSessionProviderIcon(row.agentId || row.agentLabel, 14)}</span>
    <span class="apollo-as-row-copy">${_sessionsTitleHtml(row, 'apollo-as-row-title')}<span class="apollo-as-row-meta">${_sessionsEsc(meta)}</span></span>
    ${marker}
    <button type="button" class="apollo-convo-more" aria-label="More options" onclick="event.stopPropagation();_apolloOpenRowActionsMenu(event,'agent','${id}')">···</button>
  </div>`;
}

/**
 * The Sessions list, arranged by the shared View options. `scope` is `workspace`
 * (the rail: a row opens in the workspace) or `apollo` (the Sessions tab).
 */
function _sessionsListHtml(rows, { scope = 'workspace' } = {}) {
  const options = _sessionsViewOptions();
  const sessionState = _apolloAgentSessionState || {};
  if (Date.now() - _sessionsChangeSummariesAt > _SESSIONS_SUMMARY_STALE_MS && !_sessionsChangeSummariesInFlight) {
    _sessionsSummariesLoad().then(() => _sessionsViewRepaintAll()).catch(() => {});
  }
  const ctx = {
    scope,
    now: Date.now(),
    activeId: scope === 'workspace' ? _sessionsWs.activeId : (sessionState.mainViewOpen === true ? sessionState.sessionId : null),
  };
  const sorted = typeof _apolloAgentSessionSortRows === 'function' ? _apolloAgentSessionSortRows(rows || []) : (rows || []);
  const sections = OrbitSessionsView.groupRows(sorted, options.groupBy, { projectLabel: _apolloAgentSessionProjectLabel });
  if (!sections.length) return '';
  const rowHtml = row => (options.rows === 'list' ? _sessionsListRowHtml(row, ctx) : _sessionsCardHtml(row, ctx));
  const body = sections.map((section) => {
    const items = section.rows.map(rowHtml).join('');
    if (section.kind === 'state') {
      const collapsed = _sessionsWs.stateCollapsed[section.state] === true;
      return `<section class="sessions-state-section state-${section.state}${collapsed ? ' is-collapsed' : ''}">
        <button type="button" class="sessions-state-label" aria-expanded="${collapsed ? 'false' : 'true'}"
          onclick="_sessionsViewToggleStateSection('${section.state}')"><span>${_sessionsEsc(section.label)}</span><small>${section.rows.length}</small></button>
        <div class="sessions-section-rows" ${collapsed ? 'hidden' : ''}>${items}</div>
      </section>`;
    }
    const collapsed = sessionState.sidebarSections?.[section.key] === true;
    return `<section class="apollo-as-project-section sessions-project-section ${collapsed ? 'is-collapsed' : ''}">
      <button type="button" class="apollo-as-sidebar-group apollo-as-project-section-toggle" aria-expanded="${collapsed ? 'false' : 'true'}"
        onclick="_apolloAgentSessionToggleProjectSection(${JSON.stringify(section.key).replace(/"/g, '&quot;')})">
        <span class="apollo-as-project-section-caret" aria-hidden="true">${collapsed ? '›' : '⌄'}</span>
        <span class="apollo-as-project-section-label" title="${_sessionsEsc(section.fullLabel)}">${_sessionsEsc(section.label)}</span><small>${section.rows.length}</small>
      </button>
      <div class="apollo-as-project-section-rows sessions-section-rows" ${collapsed ? 'hidden' : ''}>${items}</div>
    </section>`;
  }).join('');
  return `<div class="sessions-list rows-${options.rows} density-${options.density} color-${options.color} group-${options.groupBy}" data-scope="${scope}">${body}</div>`;
}

// ── The rail ──────────────────────────────────────────────────────────────────

/** The rail host, only while the mode is on screen; null otherwise. */
function _sessionsWsRailHost() {
  if (!_sessionsModeActive) return null;
  return document.getElementById('sessions-ws-rail');
}

function _sessionsWsRailRows() {
  const sessionState = _apolloAgentSessionState || {};
  const all = _apolloAgentSessionUnifiedRows();
  const partition = _apolloAgentSessionSidebarPartition(all, sessionState);
  const rows = partition.sessions.slice();
  // The open Session stays in the rail after it ends, so its end is visible where it
  // happened (Group by State puts it under ENDED). Other ended Sessions live in history.
  if (_sessionsWs.activeId && !rows.some(row => row.id === _sessionsWs.activeId)) {
    const active = all.find(row => row.kind === 'agent' && row.id === _sessionsWs.activeId);
    if (active && !active.archived) rows.push(active);
  }
  return { all, rows, running: partition.sessions.length };
}

function _sessionsWsPaintRail(host) {
  const sessionState = _apolloAgentSessionState || {};
  const { all, rows, running } = _sessionsWsRailRows();
  const agentRows = all.filter(row => row.kind === 'agent');
  const projectOptions = [...new Set(agentRows.map(row => row.project).filter(Boolean))].sort();
  const agents = [...new Set(agentRows.map(row => row.agentLabel).filter(Boolean))];
  const environments = [{ value: 'local', label: 'This PC' }, ...[...new Map(agentRows
    .filter(row => row.environment && row.environment !== 'local')
    .map(row => [row.environment, row.nodeLabel || row.environment])).entries()].map(([value, label]) => ({ value, label }))];
  const filters = `<div class="apollo-as-filter-row">${
    _apolloAgentSessionFilterChipHtml('project', 'All projects', sessionState.filterProject || '', projectOptions.map(value => ({ value, label: value })))}${
    _apolloAgentSessionFilterChipHtml('agent', 'All agents', sessionState.filterAgent || '', agents.map(value => ({ value, label: value })))}${
    _apolloAgentSessionFilterChipHtml('environment', 'All environments', sessionState.filterEnvironment || '', environments)}</div>`;
  const filtered = Boolean(sessionState.sidebarSearch || sessionState.filterProject || sessionState.filterAgent || sessionState.filterEnvironment);
  const empty = filtered ? 'No sessions match that filter.' : 'No sessions yet — start one with New chat.';
  const startup = sessionState.available === null && typeof _apolloAgentSessionStartupNoticeHtml === 'function'
    ? _apolloAgentSessionStartupNoticeHtml() : '';
  const withheld = sessionState.available === false
    ? '<div class="apollo-as-sidebar-empty">Agent Sessions are not available in this build.</div>' : '';
  const list = _sessionsListHtml(rows, { scope: 'workspace' });
  const previousList = host.querySelector('.sessions-ws-rail-list');
  const scrollTop = previousList ? previousList.scrollTop : 0;
  host.innerHTML = `
    <div class="sessions-ws-rail-top apollo-as-sidebar-top">
      <div class="sessions-ws-rail-head"><strong>Sessions</strong>${_sessionsPopoutButtonHtml()}</div>
      <button type="button" class="apollo-as-new-chat" onclick="_sessionsWsNewChat()" ${sessionState.available === false ? 'disabled' : ''}>
        <span class="apollo-as-new-chat-plus" aria-hidden="true">+</span><span>New chat</span><kbd>Ctrl+N</kbd></button>
      <div class="apollo-as-search-row">
        <div class="apollo-as-search"><span class="apollo-as-search-glyph" aria-hidden="true">⌕</span>
          <input id="apollo-as-sidebar-search" type="search" placeholder="Search sessions…" value="${_sessionsEsc(sessionState.sidebarSearch || '')}"
            oninput="_apolloAgentSessionSetSearch(this.value)" aria-label="Search sessions"></div>
        ${_sessionsViewButtonHtml('workspace')}
      </div>
      ${filters}
    </div>
    <div class="sessions-ws-rail-list sb-scroll">${startup}${withheld}${list || (withheld ? '' : `<div class="apollo-as-sidebar-empty">${empty}</div>`)}</div>
    <div class="sessions-ws-rail-foot apollo-as-sidebar-links">
      <button type="button" onclick="_sessionsWsShowRunning()">Sessions running · ${running}</button>
      <button type="button" onclick="_sessionsWsShowHistory()">Session history</button>
    </div>
    <div class="sessions-ws-split sessions-ws-split-rail" role="separator" aria-orientation="vertical" tabindex="0"
      aria-label="Resize the sessions rail" aria-valuemin="${OrbitSessionsLayout.RAIL.min}" aria-valuemax="${OrbitSessionsLayout.RAIL.max}"
      aria-valuenow="${_sessionsWs.computed?.railW || OrbitSessionsLayout.RAIL.def}"
      onpointerdown="_sessionsWsBeginDrag(event,'rail')" onkeydown="_sessionsWsSplitKey(event,'rail')"></div>`;
  const nextList = host.querySelector('.sessions-ws-rail-list');
  if (nextList && scrollTop) nextList.scrollTop = scrollTop;
}

function _sessionsWsNewChat() {
  // The sheet's surface follows the sidebar tab; in the workspace that is Sessions.
  _apolloAgentSessionState.sidebarTab = 'sessions';
  _apolloAgentSessionNewChat();
}

function _sessionsWsShowRunning() {
  _sessionsWsDetach();
  _sessionsWsSetActive(null);
  _apolloAgentSessionRenderHome();
}

function _sessionsWsShowHistory() {
  _sessionsWsDetach();
  _sessionsWsSetActive(null);
  _apolloAgentSessionOpenHistory();
}

// ── The main column (the Apollo session view, hosted) ─────────────────────────

function _sessionsWsHeaderLeadInnerHtml(title) {
  const sessionState = _apolloAgentSessionState || {};
  const id = sessionState.sessionId || '';
  const row = id ? _apolloAgentSessionUnifiedRows().find(item => item.kind === 'agent' && item.id === id) : null;
  const meta = sessionState.activeSessionMeta || {};
  const agentId = row?.agentId || meta.agentId || 'agent';
  const name = row ? _apolloAgentSessionRowTitle(row) : (meta.title || (id ? 'Agent Session' : title));
  return `<span class="sessions-ws-head-mark">${_apolloAgentSessionProviderIcon(agentId, 18)}</span>
    <span class="sessions-ws-head-copy"><strong title="${_sessionsEsc(name)}">${_sessionsEsc(name)}</strong>${
      id ? `<code title="Session id">${_sessionsEsc(id)}</code>` : ''}</span>${id ? _sessionsWsSurfaceToggleHtml() : ''}`;
}

/** Header lead inside the workspace: agent mark, title, session id, surface toggle. */
function _sessionsWsHeaderLeadHtml(title) {
  return `<span class="sessions-ws-head-lead" data-page-title="${_sessionsEsc(title)}">${_sessionsWsHeaderLeadInnerHtml(title)}</span>`;
}

/**
 * Keep the lead current after the header was drawn: a launch learns its id only when
 * the server answers, and a rename or auto-title arrives as a chrome update.
 */
function _sessionsWsRefreshHeadLead() {
  const lead = document.querySelector('#apollo-agent-session-panel.sessions-ws-session-host .sessions-ws-head-lead');
  if (lead) lead.innerHTML = _sessionsWsHeaderLeadInnerHtml(lead.dataset.pageTitle || 'Agent Session');
}

/**
 * Conversation | Terminal. A structured Session's "terminal" is its plain transcript —
 * it has no byte channel, and the existing toggle says so. A terminal Session has only
 * the terminal, so Conversation is disabled rather than offered and refused.
 */
function _sessionsWsSurfaceToggleHtml() {
  const sessionState = _apolloAgentSessionState || {};
  const structured = sessionState.channelMode === 'structured';
  const terminal = !structured || sessionState.plainTranscript === true;
  return `<span class="sessions-ws-surface" role="group" aria-label="Session view">
    <button type="button" class="${terminal ? '' : 'is-on'}" aria-pressed="${!terminal}" ${structured ? '' : 'disabled title="This session runs in a terminal"'}
      onclick="_sessionsWsSetSurface('conversation')">Conversation</button>
    <button type="button" class="${terminal ? 'is-on' : ''}" aria-pressed="${terminal}"
      ${structured ? 'title="The plain transcript — a conversation session has no byte terminal"' : ''}
      onclick="_sessionsWsSetSurface('terminal')">Terminal</button></span>`;
}

function _sessionsWsSetSurface(kind) {
  const sessionState = _apolloAgentSessionState || {};
  if (sessionState.channelMode !== 'structured') return;
  if ((sessionState.plainTranscript === true) !== (kind === 'terminal')) _apolloAgentSessionTogglePlainTranscript();
  const toggle = document.querySelector('#apollo-agent-session-panel .sessions-ws-surface');
  if (toggle) toggle.outerHTML = _sessionsWsSurfaceToggleHtml();
}

/** "Open in Apollo" here; "Open in workspace" in the Apollo window. */
function _sessionsWsCounterpartButtonHtml() {
  if (_sessionsWsHostActive()) {
    return `<button type="button" class="apollo-as-action sessions-ws-act" onclick="_sessionsWsOpenInApollo()" title="Also open this session in the Apollo window">
      <span class="material-symbols-outlined" aria-hidden="true">open_in_new</span><span class="sessions-ws-act-label">Open in Apollo</span></button>`;
  }
  if (!_sessionsInApolloWindow() || typeof window.orbit?.send !== 'function') return '';
  return `<button type="button" class="apollo-as-action" onclick="_sessionsWsOpenFromApollo()" title="Also open this session in the main window's Sessions workspace">Open in workspace</button>`;
}

/** Shown only while the Changes pane is collapsed to its strip. */
function _sessionsWsChangesButtonHtml() {
  const show = !!_sessionsWs.computed?.showStrip;
  return `<button type="button" class="apollo-as-action sessions-ws-act" id="sessions-ws-changes-btn" onclick="_sessionsWsSetCollapsed(false)" ${show ? '' : 'hidden'}>
    <span class="material-symbols-outlined" aria-hidden="true">difference</span><span class="sessions-ws-act-label">Changes</span></button>`;
}

function _sessionsWsSyncChangesButton() {
  const button = document.getElementById('sessions-ws-changes-btn');
  if (button) button.hidden = !_sessionsWs.computed?.showStrip;
}

function _sessionsWsEmptyMainHtml() {
  return `<div class="sessions-ws-empty-main">
    <span class="material-symbols-outlined" aria-hidden="true">smart_toy</span>
    <strong>Pick a session from the rail</strong>
    <span>Or start one — it runs in the same session Apollo shows.</span>
    <button type="button" class="apollo-as-button primary" onclick="_sessionsWsNewChat()">New chat</button>
  </div>`;
}

/**
 * Open a Session in the main column. A live Session attaches a viewer (a second one
 * if the Apollo window also has it open); an ended one opens its record the way
 * Session history does. Never a relaunch.
 */
function _sessionsWsOpenSession(sessionId) {
  const id = String(sessionId || '');
  if (!id) return;
  const sessionState = _apolloAgentSessionState || {};
  const attached = sessionState.sessionId === id && sessionState.ws && sessionState.ws.readyState <= 1
    && document.querySelector('#apollo-agent-session-panel.sessions-ws-session-host .apollo-as-body');
  if (attached) { _sessionsWsOnConnect(id); return; }
  const live = (sessionState.sessions || []).some(session => session?.sessionId === id && session.alive !== false && !session.endedAt);
  if (live) { _apolloAgentSessionOpenExisting(id); return; }
  _sessionsWsDetach();
  _sessionsWsSetActive(id);
  _apolloAgentSessionOpenReturn(id);
}

function _sessionsWsSetActive(sessionId) {
  const id = sessionId ? String(sessionId) : null;
  const changed = _sessionsWs.activeId !== id;
  _sessionsWs.activeId = id;
  _sessionsWsSaveLayout({ active: id });
  _sessionsWsWriteDeepLink(id);
  if (changed) _sessionsWs.diff = null;
  if (id) _sessionsWsLoadChanges(id);
  else _sessionsWsPaintChanges();
  _sessionsViewRepaintAll();
}

/** Called by `_apolloAgentSessionConnect` for every viewer attach, in either window. */
function _sessionsWsOnConnect(sessionId) {
  if (!_sessionsModeActive || !_sessionsWsHostActive()) return;
  _sessionsWsSetActive(sessionId);
  _sessionsWsRefreshHeadLead();
}

/** Close this window's viewer of the Session. The Session itself keeps running. */
function _sessionsWsDetach() {
  const sessionState = _apolloAgentSessionState;
  if (!sessionState) return;
  const socket = sessionState.ws;
  if (socket) {
    try {
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    } catch { /* already gone */ }
    sessionState.ws = null;
  }
  try { sessionState.term?.dispose?.(); } catch { /* already disposed */ }
  sessionState.term = null;
  sessionState.fitAddon = null;
  sessionState.conv = null;
  sessionState.chrome = null;
  sessionState.sessionId = null;
  sessionState.hasLease = false;
  sessionState.leaseHolder = null;
  sessionState.viewerCount = null;
  sessionState.mainViewOpen = false;
  sessionState.activeSessionMeta = null;
}

function _sessionsWsOpenInApollo() {
  const id = _sessionsWs.activeId;
  if (!id) return;
  try {
    localStorage.setItem(_SESSIONS_APOLLO_OPEN_KEY, JSON.stringify({ sessionId: id, at: Date.now() }));
  } catch { /* storage unavailable: the Apollo window cannot be told */ }
  if (typeof _apolloWindowVisible === 'undefined' || !_apolloWindowVisible) window.orbit?.send?.('apollo:toggle-global');
}

function _sessionsWsOpenFromApollo() {
  const id = (_apolloAgentSessionState || {}).sessionId;
  if (!id) return;
  window.orbit?.send?.('main:open-panel', { panel: 'sessions-workspace', sessionId: id });
}

/** Apollo window: open a Session the main window asked for, once, while fresh. */
function _sessionsConsumeApolloOpenRequest(raw) {
  if (!_sessionsInApolloWindow() || !raw) return;
  let request = null;
  try { request = JSON.parse(raw); } catch { return; }
  if (!request?.sessionId || !(Date.now() - Number(request.at) < _SESSIONS_APOLLO_OPEN_FRESH_MS)) return;
  try { localStorage.removeItem(_SESSIONS_APOLLO_OPEN_KEY); } catch { /* best effort */ }
  if (typeof _apolloAgentSessionOpenExisting === 'function') _apolloAgentSessionOpenExisting(String(request.sessionId));
}

// ── The Changes pane (read-only) ──────────────────────────────────────────────

async function _sessionsWsLoadChanges(sessionId, { quiet = false } = {}) {
  const id = String(sessionId || _sessionsWs.activeId || '');
  if (!id) { _sessionsWsPaintChanges(); return; }
  if (!quiet && !_sessionsWs.changes[id]) {
    _sessionsWs.changes[id] = { loading: true };
    _sessionsWsPaintChanges();
  }
  let data;
  try {
    const response = await fetch(`/api/agent-sessions/${encodeURIComponent(id)}/changes`);
    const body = await response.json().catch(() => ({}));
    data = response.ok ? body : {
      state: 'unavailable',
      message: body?.message || body?.error || 'Orbit could not read this session\'s changes.',
    };
  } catch {
    data = { state: 'unavailable', message: 'Orbit could not reach the server to read this session\'s changes.' };
  }
  _sessionsWs.changes[id] = data;
  if (id !== _sessionsWs.activeId) return;
  const files = data.state === 'changes' && Array.isArray(data.files) ? data.files : [];
  const remembered = OrbitSessionsLayout.loadFileSelections(window.localStorage)[id] || null;
  const selected = _sessionsWs.diff?.sessionId === id ? _sessionsWs.diff.path : remembered;
  if (selected && files.some(file => file.path === selected)) {
    await _sessionsWsLoadDiff(id, selected, { repaint: false });
  } else if (_sessionsWs.diff?.sessionId === id) {
    _sessionsWs.diff = null;
  }
  if (id === _sessionsWs.activeId) _sessionsWsPaintChanges();
}

async function _sessionsWsLoadDiff(sessionId, filePath, { repaint = true } = {}) {
  const id = String(sessionId || '');
  const target = String(filePath || '');
  if (!id || !target) return;
  const previous = _sessionsWs.diff?.sessionId === id && _sessionsWs.diff.path === target ? _sessionsWs.diff.data : null;
  _sessionsWs.diff = { sessionId: id, path: target, data: previous, loading: !previous };
  if (repaint) _sessionsWsPaintChanges();
  let data;
  try {
    const response = await fetch(`/api/agent-sessions/${encodeURIComponent(id)}/changes/diff?path=${encodeURIComponent(target)}`);
    const body = await response.json().catch(() => ({}));
    data = response.ok && body?.ok ? body : { ok: false, reason: body?.reason || body?.error || 'diff-unavailable' };
  } catch {
    data = { ok: false, reason: 'server-unreachable' };
  }
  if (_sessionsWs.diff?.sessionId !== id || _sessionsWs.diff.path !== target) return;
  _sessionsWs.diff = { sessionId: id, path: target, data, loading: false };
  if (repaint) _sessionsWsPaintChanges();
}

function _sessionsWsSelectFile(filePath) {
  const id = _sessionsWs.activeId;
  if (!id || !filePath) return;
  OrbitSessionsLayout.rememberFileSelection(window.localStorage, id, filePath);
  _sessionsWsLoadDiff(id, filePath);
}

/** An edit row in the stream names a file: open its diff here. */
async function _sessionsWsShowEditDiff(rawPath) {
  const id = _sessionsWs.activeId;
  if (!id || !rawPath) return;
  if (_sessionsWs.computed?.showStrip) _sessionsWsSetCollapsed(false);
  const resolve = () => {
    const data = _sessionsWs.changes[id];
    if (!data || data.state !== 'changes') return null;
    const root = String(data.workspacePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    let candidate = String(rawPath).replace(/\\/g, '/');
    if (root && candidate.toLowerCase().startsWith(`${root.toLowerCase()}/`)) candidate = candidate.slice(root.length + 1);
    candidate = candidate.replace(/^\.\//, '');
    return (data.files || []).find(file => file.path === candidate || file.path.toLowerCase() === candidate.toLowerCase()) || null;
  };
  let file = resolve();
  if (!file) {
    await _sessionsWsLoadChanges(id, { quiet: true });
    file = resolve();
  }
  if (file) _sessionsWsSelectFile(file.path);
  else if (typeof showToast === 'function') showToast('That file has no change against the session\'s starting commit.', 'info');
}

async function _sessionsWsOpenInEditor() {
  const target = _sessionsWs.diff?.data?.absolutePath;
  if (!target) return;
  const open = window.orbit?.shell?.openPathResult;
  if (typeof open !== 'function') {
    if (typeof showToast === 'function') showToast('Opening files is available in the Orbit desktop app.', 'error');
    return;
  }
  let result = null;
  try { result = await open(target); } catch (error) { result = { ok: false, error: String(error?.message || error) }; }
  if (!result?.ok && typeof showToast === 'function') showToast(result?.error || 'Orbit could not open that file.', 'error');
}

function _sessionsWsToggleGroupByStatus() {
  _sessionsWs.groupByStatus = !_sessionsWs.groupByStatus;
  _sessionsWsPaintChanges();
}

function _sessionsWsRefreshChanges() {
  if (_sessionsWs.activeId) _sessionsWsLoadChanges(_sessionsWs.activeId);
}

const _SESSIONS_FILE_GROUPS = [
  ['modified', 'Modified'], ['added', 'Added'], ['deleted', 'Deleted'], ['untracked', 'Untracked'],
];

function _sessionsWsFileRowHtml(file, selectedPath) {
  const letter = file.status === '?' ? 'U' : String(file.status || 'M');
  const counts = file.binary
    ? '<span class="sessions-ws-file-bin">bin</span>'
    : `${Number.isFinite(file.additions) ? `<b class="is-add">+${file.additions}</b>` : ''}${Number.isFinite(file.deletions) && file.deletions ? `<b class="is-del">−${file.deletions}</b>` : ''}`;
  return `<button type="button" class="sessions-ws-file${file.path === selectedPath ? ' is-selected' : ''}" data-path="${_sessionsEsc(file.path)}"
    title="${_sessionsEsc(file.path)}" onclick="_sessionsWsSelectFile(this.dataset.path)">
    <span class="sessions-ws-file-status status-${_sessionsEsc(file.group)}">${_sessionsEsc(letter)}</span>
    <span class="sessions-ws-file-name">${_sessionsEsc(file.name)}</span>
    <span class="sessions-ws-file-dir">${_sessionsEsc(file.dir)}</span>
    <span class="sessions-ws-file-counts">${counts}</span>
  </button>`;
}

function _sessionsWsDiffHtml() {
  const diff = _sessionsWs.diff;
  if (!diff) return '<div class="sessions-ws-diff-empty">Select a file to see its diff.</div>';
  if (diff.loading && !diff.data) return '<div class="sessions-ws-diff-empty">Reading the diff…</div>';
  const data = diff.data || {};
  if (!data.ok) return `<div class="sessions-ws-diff-empty">Orbit could not read this file's diff (${_sessionsEsc(data.reason || 'unknown')}).</div>`;
  const file = data.file || {};
  const deleted = file.group === 'deleted';
  const head = `<div class="sessions-ws-diff-head">
    <span class="sessions-ws-file-status status-${_sessionsEsc(file.group)}">${_sessionsEsc(file.status === '?' ? 'U' : file.status)}</span>
    <code title="${_sessionsEsc(file.path)}">${_sessionsEsc(file.path)}</code>
    <button type="button" class="apollo-as-button" onclick="_sessionsWsOpenInEditor()" ${deleted || !data.absolutePath ? 'disabled title="This file no longer exists in the tree"' : ''}>Open in editor</button>
  </div>`;
  if (data.binary) return `${head}<div class="sessions-ws-diff-empty">Binary file — there is no line diff to show.</div>`;
  if (data.tooLarge) return `${head}<div class="sessions-ws-diff-empty">This file is too large to show here. Open it in the editor.</div>`;
  const hunks = Array.isArray(data.hunks) ? data.hunks : [];
  if (!hunks.length) return `${head}<div class="sessions-ws-diff-empty">No line changes (mode or whitespace only).</div>`;
  const lines = hunks.map((hunk) => {
    const gap = Number(hunk.hiddenBefore) > 0
      ? `<div class="sessions-ws-diff-gap">${Number(hunk.hiddenBefore)} unmodified line${Number(hunk.hiddenBefore) === 1 ? '' : 's'}</div>` : '';
    const body = (hunk.lines || []).map(line => `<div class="sessions-ws-dl dl-${_sessionsEsc(line.kind)}">
      <span class="sessions-ws-ln">${line.oldNo ?? ''}</span><span class="sessions-ws-ln">${line.newNo ?? ''}</span>
      <span class="sessions-ws-sign">${line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span><span class="sessions-ws-code">${_sessionsEsc(line.text)}</span></div>`).join('');
    return `${gap}<div class="sessions-ws-diff-hunk">${_sessionsEsc(hunk.header)}</div>${body}`;
  }).join('');
  return `${head}<div class="sessions-ws-diff-body">${lines}</div>`;
}

function _sessionsWsChangesBodyHtml(data) {
  if (!_sessionsWs.activeId) return '<div class="sessions-ws-changes-state">Open a session to see what it has changed.</div>';
  if (!data || data.loading) return '<div class="sessions-ws-changes-state">Reading the session\'s tree…</div>';
  const path = data.workspacePath ? `<code class="sessions-ws-changes-path">${_sessionsEsc(data.workspacePath)}</code>` : '';
  if (data.state === 'not-a-repo') {
    const why = data.reason === 'folder-missing' ? 'The session\'s folder no longer exists.'
      : (data.reason === 'git-diff-failed' ? 'Git could not compare this folder, so there is nothing to show.' : 'This folder is not a git repository.');
    return `<div class="sessions-ws-changes-state"><strong>Not a git repository</strong><span>${why}</span>${path}<span class="sessions-ws-muted">The pane shows nothing rather than a guess.</span></div>`;
  }
  if (data.state === 'no-base') {
    return `<div class="sessions-ws-changes-state"><strong>No starting commit recorded</strong><span>${data.reason === 'base-commit-missing'
      ? 'The commit this session started on is no longer in the repository.'
      : 'Orbit did not record a starting commit for this session, so there is nothing to compare against.'}</span>${path}</div>`;
  }
  if (data.state === 'no-changes') {
    return `<div class="sessions-ws-changes-state"><strong>No changes yet</strong><span>The tree matches <code>${_sessionsEsc(String(data.baseCommit || '').slice(0, 9))}</code>.</span></div>`;
  }
  if (data.state !== 'changes') {
    return `<div class="sessions-ws-changes-state"><span>${_sessionsEsc(data.message || 'The changes are not available.')}</span></div>`;
  }
  const selectedPath = _sessionsWs.diff?.sessionId === _sessionsWs.activeId ? _sessionsWs.diff.path : null;
  const files = Array.isArray(data.files) ? data.files : [];
  const list = _sessionsWs.groupByStatus
    ? _SESSIONS_FILE_GROUPS.map(([group, label]) => {
      const members = files.filter(file => file.group === group);
      return members.length ? `<div class="sessions-ws-file-group"><span>${label}</span><small>${members.length}</small></div>${members.map(file => _sessionsWsFileRowHtml(file, selectedPath)).join('')}` : '';
    }).join('')
    : files.map(file => _sessionsWsFileRowHtml(file, selectedPath)).join('');
  return `<div class="sessions-ws-file-list sb-scroll">${list}</div><div class="sessions-ws-diff sb-scroll">${_sessionsWsDiffHtml()}</div>`;
}

function _sessionsWsPaintChanges() {
  const pane = document.getElementById('sessions-ws-changes');
  if (!pane) return;
  // Repainting under a drag would replace the split handle holding the pointer.
  if (_sessionsWsDragging()) { _sessionsWs.paintPending = true; return; }
  _sessionsWs.paintPending = false;
  const id = _sessionsWs.activeId;
  const data = id ? _sessionsWs.changes[id] : null;
  const count = data?.state === 'changes' ? Number(data.fileCount) || 0 : 0;
  _sessionsWsSyncChangesButton();
  if (_sessionsWs.computed?.showStrip) {
    const title = _sessionsWs.computed.autoCollapsed
      ? 'Not enough room for the Changes pane — widen the window or narrow the rail'
      : 'Show the Changes pane';
    pane.innerHTML = `<button type="button" class="sessions-ws-strip" onclick="_sessionsWsSetCollapsed(false)" title="${title}" aria-label="${title}">
      <span>CHANGES · ${count}</span></button>`;
    return;
  }
  const diffScroll = pane.querySelector('.sessions-ws-diff')?.scrollTop || 0;
  const listScroll = pane.querySelector('.sessions-ws-file-list')?.scrollTop || 0;
  const totals = data?.state === 'changes'
    ? ` · ${count} file${count === 1 ? '' : 's'} · <b class="is-add">+${Number(data.additions) || 0}</b> <b class="is-del">−${Number(data.deletions) || 0}</b>` : '';
  const base = data && data.baseCommit && (data.state === 'changes' || data.state === 'no-changes')
    ? `<div class="sessions-ws-base">since <code>${_sessionsEsc(String(data.baseCommit).slice(0, 9))}</code> · session start${
      data.baseBranch ? ` · <code>${_sessionsEsc(data.baseBranch)}</code>` : ''}<span class="sessions-ws-readonly">READ-ONLY</span></div>`
    : '';
  pane.innerHTML = `
    <div class="sessions-ws-split sessions-ws-split-files" role="separator" aria-orientation="vertical" tabindex="0"
      aria-label="Resize the Changes pane" aria-valuemin="${OrbitSessionsLayout.FILES.min}" aria-valuemax="${OrbitSessionsLayout.FILES.max}"
      aria-valuenow="${_sessionsWs.computed?.paneW || OrbitSessionsLayout.FILES.def}"
      onpointerdown="_sessionsWsBeginDrag(event,'files')" onkeydown="_sessionsWsSplitKey(event,'files')"></div>
    <header class="sessions-ws-changes-head">
      <span class="sessions-ws-changes-title">Changes${totals}</span>
      <span class="sessions-ws-changes-actions">
        <button type="button" class="sessions-ws-icon-btn${_sessionsWs.groupByStatus ? ' is-on' : ''}" onclick="_sessionsWsToggleGroupByStatus()"
          aria-pressed="${_sessionsWs.groupByStatus}" title="Group by status" aria-label="Group by status"><span class="material-symbols-outlined">segment</span></button>
        <button type="button" class="sessions-ws-icon-btn" onclick="_sessionsWsRefreshChanges()" title="Refresh" aria-label="Refresh"><span class="material-symbols-outlined">refresh</span></button>
        <button type="button" class="sessions-ws-icon-btn" onclick="_sessionsWsSetCollapsed(true)" title="Collapse" aria-label="Collapse the Changes pane"><span class="material-symbols-outlined">right_panel_close</span></button>
      </span>
    </header>
    ${base}
    <div class="sessions-ws-changes-body">${_sessionsWsChangesBodyHtml(data)}</div>`;
  const diff = pane.querySelector('.sessions-ws-diff');
  if (diff && diffScroll) diff.scrollTop = diffScroll;
  const list = pane.querySelector('.sessions-ws-file-list');
  if (list && listScroll) list.scrollTop = listScroll;
}

// ── Layout: splits, clamping, persistence ─────────────────────────────────────

function _sessionsWsLayoutState() {
  if (!_sessionsWs.layout) _sessionsWs.layout = OrbitSessionsLayout.load(window.localStorage);
  return _sessionsWs.layout;
}

function _sessionsWsSaveLayout(patch = {}) {
  _sessionsWs.layout = OrbitSessionsLayout.save(window.localStorage, { ..._sessionsWsLayoutState(), ...patch });
  return _sessionsWs.layout;
}

function _sessionsWsApplyLayout() {
  const grid = document.getElementById('sessions-ws');
  if (!grid) return;
  const total = grid.clientWidth;
  if (!total) return;
  const before = _sessionsWs.computed;
  const computed = OrbitSessionsLayout.clampLayout(total, _sessionsWsLayoutState());
  _sessionsWs.computed = computed;
  grid.style.gridTemplateColumns = `${computed.railW}px minmax(0, 1fr) ${computed.paneW}px`;
  grid.dataset.railW = String(computed.railW);
  grid.dataset.paneW = String(computed.paneW);
  grid.dataset.mainW = String(computed.mainW);
  grid.classList.toggle('is-strip', computed.showStrip);
  grid.classList.toggle('main-narrow', computed.mainW < 760);
  if (!before || before.showStrip !== computed.showStrip) _sessionsWsPaintChanges();
  else _sessionsWsSyncChangesButton();
}

function _sessionsWsSetCollapsed(collapsed) {
  _sessionsWsSaveLayout({ collapsed: collapsed === true });
  _sessionsWsApplyLayout();
  if (!collapsed && _sessionsWs.computed?.autoCollapsed) {
    // Restoring with no room: give the pane what the rail can spare first.
    _sessionsWsSaveLayout({ railW: OrbitSessionsLayout.RAIL.min });
    _sessionsWsApplyLayout();
    if (_sessionsWs.computed?.autoCollapsed && typeof showToast === 'function') {
      showToast('There is not enough room for the Changes pane. Widen the window to show it.', 'info');
    }
  }
}

function _sessionsWsBeginDrag(event, which) {
  if (event.button !== 0) return;
  const grid = document.getElementById('sessions-ws');
  const start = _sessionsWs.computed;
  if (!grid || !start) return;
  event.preventDefault();
  const handle = event.currentTarget;
  const startX = event.clientX;
  const startState = { ..._sessionsWsLayoutState() };
  try { handle.setPointerCapture?.(event.pointerId); } catch { /* capture is a nicety */ }
  grid.classList.add('is-dragging');
  const move = (moveEvent) => {
    const dx = moveEvent.clientX - startX;
    const total = grid.clientWidth;
    _sessionsWs.layout = which === 'rail'
      ? OrbitSessionsLayout.dragRail(total, startState, start.railW + dx)
      : OrbitSessionsLayout.dragFiles(total, startState, start.paneW - dx);
    _sessionsWsApplyLayout();
  };
  const end = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    grid.classList.remove('is-dragging');
    _sessionsWsSaveLayout();
    if (_sessionsWs.paintPending) _sessionsWsPaintChanges();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

function _sessionsWsSplitKey(event, which) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const grid = document.getElementById('sessions-ws');
  const current = _sessionsWs.computed;
  if (!grid || !current) return;
  event.preventDefault();
  const step = (event.shiftKey ? 64 : 16) * (event.key === 'ArrowLeft' ? -1 : 1);
  const total = grid.clientWidth;
  _sessionsWs.layout = which === 'rail'
    ? OrbitSessionsLayout.dragRail(total, _sessionsWsLayoutState(), current.railW + step)
    : OrbitSessionsLayout.dragFiles(total, _sessionsWsLayoutState(), current.paneW - step);
  _sessionsWsSaveLayout();
  _sessionsWsApplyLayout();
}

// ── Deep link: #sessions/<id> ─────────────────────────────────────────────────

function _sessionsWsWriteDeepLink(sessionId) {
  if (!_sessionsModeActive || _sessionsInApolloWindow() || _sessionsIsPopoutWindow()) return;
  const hash = OrbitSessionsLayout.deepLinkFor(sessionId);
  if (location.hash === hash) return;
  try { history.replaceState(history.state, '', `${location.pathname}${location.search}${hash}`); } catch { /* file:// or sandboxed */ }
}

function _sessionsWsClearDeepLink() {
  if (!OrbitSessionsLayout.parseDeepLink(location.hash)) return;
  try { history.replaceState(history.state, '', `${location.pathname}${location.search}`); } catch { /* file:// or sandboxed */ }
}

// ── Mode lifecycle: like enterBenchmarkMode / exitBenchmarkMode ───────────────

function _sessionsWsMount(panel) {
  if (document.getElementById('sessions-ws')) return;
  panel.innerHTML = `<div class="sessions-ws" id="sessions-ws">
    <aside class="sessions-ws-rail" id="sessions-ws-rail" aria-label="Sessions"></aside>
    <section class="sessions-ws-main" aria-label="Session">
      <div class="sessions-ws-session-host" id="apollo-agent-session-panel">${_sessionsWsEmptyMainHtml()}</div>
    </section>
    <aside class="sessions-ws-changes" id="sessions-ws-changes" aria-label="Changes (read-only)"></aside>
  </div>`;
  const grid = document.getElementById('sessions-ws');
  if (typeof ResizeObserver === 'function' && grid) {
    _sessionsWs.resizeObserver = new ResizeObserver(() => _sessionsWsApplyLayout());
    _sessionsWs.resizeObserver.observe(grid);
  }
}

function _sessionsWsStartPolling() {
  _sessionsWsStopPolling();
  _sessionsWs.pollTimer = setInterval(() => { _sessionsWsTick().catch(() => {}); }, _SESSIONS_WS_POLL_MS);
}

function _sessionsWsStopPolling() {
  if (_sessionsWs.pollTimer) clearInterval(_sessionsWs.pollTimer);
  _sessionsWs.pollTimer = 0;
}

/** A repaint would destroy an open rename field, popover or filter menu. */
function _sessionsWsRailBusy() {
  const sessionState = _apolloAgentSessionState || {};
  return Boolean(sessionState.renamingSessionId || sessionState.filterMenu || _sessionsViewPopoverScope
    || document.getElementById('apollo-convo-menu') || _sessionsWsDragging());
}

function _sessionsWsDragging() {
  return !!document.getElementById('sessions-ws')?.classList.contains('is-dragging');
}

async function _sessionsWsTick() {
  if (!_sessionsModeActive || document.hidden) return;
  await Promise.all([
    _apolloAgentSessionLoadSessions(),
    _apolloAgentSessionLoadNeedsYouQueueRows(),
    // Not forced: the per-card +/− runs a git diff for EVERY live Session, so it keeps
    // its own staleness window instead of the 5s tick. The open Session's pane (below)
    // is the one that refreshes every tick.
    _sessionsSummariesLoad(),
  ]).catch(() => {});
  if (!_sessionsModeActive) return;
  if (!_sessionsWsRailBusy()) _apolloAgentSessionRepaintSidebar();
  if (_sessionsWs.activeId) _sessionsWsLoadChanges(_sessionsWs.activeId, { quiet: true });
}

function enterSessionsMode(options = {}) {
  // Popped out: the tab hands over to the open window instead of mounting a second rail here.
  if (_sessionsPopoutOpen && !_sessionsIsPopoutWindow() && _sessionsPopoutBridge()) {
    _sessionsPopoutBridge().open(options.sessionId || '').catch(() => {});
    return;
  }
  globalThis.exitTriageMode?.({ preserveCanvas: true });
  globalThis.exitLedgerMode?.({ preserveCanvas: true });
  const panel = document.getElementById('sessions-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  if (!panel || !canvas) return;
  if (typeof window.exitSecurityMode === 'function' && window._securityModeActive) window.exitSecurityMode({ preserveCanvas: true });
  if (typeof exitCoordinatorMode === 'function' && typeof _coordModeActive !== 'undefined' && _coordModeActive) exitCoordinatorMode();
  if (typeof exitMemtraceMode === 'function' && typeof _memtraceModeActive !== 'undefined' && _memtraceModeActive) exitMemtraceMode({ preserveCanvas: true });
  if (typeof exitBenchmarkMode === 'function' && typeof _benchmarkModeActive !== 'undefined' && _benchmarkModeActive) exitBenchmarkMode({ preserveCanvas: true });
  if (typeof exitAtlasMode === 'function' && typeof _atlasModeActive !== 'undefined' && _atlasModeActive) exitAtlasMode({ preserveCanvas: true });
  if (typeof exitPlanetariumMode === 'function' && typeof _planetariumModeActive !== 'undefined' && _planetariumModeActive) exitPlanetariumMode({ preserveCanvas: true });
  if (typeof exitImageStudioMode === 'function' && typeof _imageStudioModeActive !== 'undefined' && _imageStudioModeActive) exitImageStudioMode({ preserveCanvas: true });
  if (typeof exitSweepMode === 'function' && typeof _sweepModeActive !== 'undefined' && _sweepModeActive) exitSweepMode({ preserveCanvas: true });
  const wasActive = _sessionsModeActive;
  _sessionsModeActive = true;
  // The popped-out window shares this origin's storage; it must not become the main window's remembered mode.
  if (!_sessionsIsPopoutWindow()) localStorage.setItem('orbit-top-mode', 'sessions');
  canvas.style.display = 'none';
  document.querySelectorAll('[id$="-mode-panel"]').forEach((item) => { if (item !== panel) item.classList.remove('active'); });
  panel.classList.add('active');
  document.querySelectorAll('.coord-mode-btn').forEach(button => button.classList.remove('active'));
  document.getElementById('coord-mode-btn-sessions')?.classList.add('active');
  _sessionsWsMount(panel);
  // The New chat sheet and Ctrl+N follow the sidebar tab; here there is only Sessions.
  _apolloAgentSessionState.sidebarTab = 'sessions';
  _sessionsWsApplyLayout();
  _sessionsWsPaintChanges();
  _apolloAgentSessionRepaintSidebar();
  _sessionsWsStartPolling();
  _sessionsWsLayoutModeOverflow();
  const target = options.sessionId || (wasActive ? null : _sessionsWsLayoutState().active);
  Promise.resolve(_apolloAgentSessionProbeAvailability()).catch(() => null)
    .then(() => Promise.all([_apolloAgentSessionLoadSessions(), _sessionsSummariesLoad({ force: true })]))
    .catch(() => {})
    .then(() => {
      if (!_sessionsModeActive) return;
      _apolloAgentSessionRepaintSidebar();
      if (target) _sessionsWsOpenSession(target);
      else if (!_sessionsWs.activeId) _sessionsWsWriteDeepLink(null);
    });
}

function exitSessionsMode(options = {}) {
  const panel = document.getElementById('sessions-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  _sessionsModeActive = false;
  _sessionsWsStopPolling();
  // Close this window's viewer. The Session keeps running, and the Apollo window's
  // viewer (if any) receives the lease back from the server.
  _sessionsWsDetach();
  _sessionsViewPopoverScope = null;
  if (typeof _apolloCloseConvoMenu === 'function') _apolloCloseConvoMenu();
  if (_sessionsWs.resizeObserver) { _sessionsWs.resizeObserver.disconnect(); _sessionsWs.resizeObserver = null; }
  _sessionsWs.computed = null;
  _sessionsWs.activeId = null;
  _sessionsWs.diff = null;
  if (panel) {
    panel.classList.remove('active');
    // Dropping the DOM also drops the shared ids (`#apollo-agent-session-panel`,
    // `#apollo-as-sidebar-search`) so Ctrl+N and the viewer cannot act behind Mission Control.
    panel.innerHTML = '';
  }
  document.getElementById('coord-mode-btn-sessions')?.classList.remove('active');
  _sessionsWsClearDeepLink();
  if (!options.preserveCanvas) {
    if (canvas) canvas.style.display = '';
    requestAnimationFrame(() => { if (typeof nudgeWindowsFromSidebar === 'function') nudgeWindowsFromSidebar(); });
    document.getElementById('coord-mode-btn-mc')?.classList.add('active');
    localStorage.setItem('orbit-top-mode', 'mission-control');
  }
}

// ── Mode row overflow: buttons that do not fit go whole into "More ▾" ─────────

function _sessionsWsModeUnits(switcher) {
  const units = [];
  for (const child of Array.from(switcher.children)) {
    if (child.id === 'coord-mode-more') continue;
    if (child.classList.contains('coord-mode-btn')) units.push({ button: child, members: [child] });
    else if (child.classList.contains('coord-mode-explainer-btn') && units.length) units[units.length - 1].members.push(child);
  }
  return units;
}

function _sessionsWsSyncModeMoreActive() {
  const more = document.getElementById('coord-mode-more');
  if (!more) return;
  const parkedActive = (_sessionsWs.parkedModes || []).some(id => document.getElementById(id)?.classList.contains('active'));
  more.classList.toggle('has-active', parkedActive);
}

function _sessionsWsLayoutModeOverflow() {
  const switcher = document.getElementById('coord-mode-switcher');
  if (!switcher) return;
  let more = document.getElementById('coord-mode-more');
  if (!more) {
    more = document.createElement('button');
    more.type = 'button';
    more.id = 'coord-mode-more';
    more.className = 'coord-mode-more-btn';
    more.hidden = true;
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.innerHTML = 'More <span aria-hidden="true">▾</span>';
    more.addEventListener('click', _sessionsWsToggleModeMenu);
    switcher.appendChild(more);
    if (typeof MutationObserver === 'function') {
      new MutationObserver(_sessionsWsSyncModeMoreActive).observe(switcher, { subtree: true, attributes: true, attributeFilter: ['class'] });
    }
  }
  const units = _sessionsWsModeUnits(switcher);
  for (const unit of units) for (const member of unit.members) member.classList.remove('coord-mode-in-more');
  more.hidden = true;
  _sessionsWs.parkedModes = [];
  // Inline, the titlebar's own pass already moved the row to compact when it did not
  // fit; only the compact row (one full-width line) can still run out of room.
  if (!document.body.classList.contains('compact-titlebar')) {
    _sessionsWsSyncModeMoreActive();
    return;
  }
  const style = getComputedStyle(switcher);
  const available = switcher.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  const gap = parseFloat(style.columnGap || style.gap) || 0;
  const widths = units.map(unit => unit.members.reduce((total, member) => total + member.getBoundingClientRect().width, 0)
    + gap * (unit.members.length - 1));
  const needed = widths.reduce((total, width) => total + width, 0) + gap * Math.max(0, units.length - 1);
  if (!available || needed <= available) {
    _sessionsWsSyncModeMoreActive();
    return;
  }
  more.hidden = false;
  const moreWidth = more.getBoundingClientRect().width + gap;
  let used = 0;
  const parked = [];
  units.forEach((unit, index) => {
    const width = widths[index] + (index ? gap : 0);
    if (index === 0 || (!parked.length && used + width + moreWidth <= available)) { used += width; return; }
    parked.push(unit);
    unit.members.forEach((member, memberIndex) => {
      member.dataset.modeNaturalWidth = String(memberIndex === 0 ? widths[index] : 0);
      member.classList.add('coord-mode-in-more');
    });
  });
  _sessionsWs.parkedModes = parked.map(unit => unit.button.id).filter(Boolean);
  _sessionsWsSyncModeMoreActive();
}

function _sessionsWsCloseModeMenu() {
  document.getElementById('coord-mode-more-menu')?.remove();
  document.getElementById('coord-mode-more')?.setAttribute('aria-expanded', 'false');
}

function _sessionsWsToggleModeMenu(event) {
  event?.stopPropagation?.();
  if (document.getElementById('coord-mode-more-menu')) { _sessionsWsCloseModeMenu(); return; }
  const more = document.getElementById('coord-mode-more');
  if (!more) return;
  const menu = document.createElement('div');
  menu.id = 'coord-mode-more-menu';
  menu.className = 'coord-mode-more-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = (_sessionsWs.parkedModes || []).map((id) => {
    const button = document.getElementById(id);
    if (!button) return '';
    const clone = button.cloneNode(true);
    clone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    return `<button type="button" role="menuitem" class="${button.classList.contains('active') ? 'is-active' : ''}" data-mode-button="${_sessionsEsc(id)}">${clone.innerHTML}</button>`;
  }).join('');
  menu.addEventListener('click', (clickEvent) => {
    const item = clickEvent.target.closest('[data-mode-button]');
    if (!item) return;
    _sessionsWsCloseModeMenu();
    document.getElementById(item.dataset.modeButton)?.click();
  });
  const rect = more.getBoundingClientRect();
  menu.style.top = `${Math.round(rect.bottom + 4)}px`;
  menu.style.left = `${Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - 230)))}px`;
  document.body.appendChild(menu);
  more.setAttribute('aria-expanded', 'true');
  setTimeout(() => document.addEventListener('click', _sessionsWsCloseModeMenu, { once: true }), 0);
}

// ── Global listeners ──────────────────────────────────────────────────────────

/**
 * The input lease follows focus. With a Session open in both windows, pointing at or
 * focusing this window's session view asks the server for the lease, so the window a
 * person is using is the one that types. It only ever asks while another viewer
 * exists; a sole viewer already holds it.
 */
function _sessionsWsLeaseFollowsFocus(event) {
  if (!event.target?.closest?.('#apollo-agent-session-panel')) return;
  const sessionState = _apolloAgentSessionState || {};
  if (!sessionState.sessionId || sessionState.ended || sessionState.hasLease) return;
  if (!(Number(sessionState.viewerCount) > 1)) return;
  if (!sessionState.ws || sessionState.ws.readyState !== 1) return;
  _apolloAgentSessionTakeLease();
}

document.addEventListener('pointerdown', _sessionsWsLeaseFollowsFocus, true);
document.addEventListener('focusin', _sessionsWsLeaseFollowsFocus, true);

document.addEventListener('click', (event) => {
  if (!_sessionsViewPopoverScope) return;
  if (event.target?.closest?.('.sessions-view-wrap')) return;
  _sessionsViewPopoverScope = null;
  _sessionsViewRepaintAll();
});

/** Escape returns to Mission Control when focus is not in a field (README "Mode row"). */
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !_sessionsModeActive || event.defaultPrevented) return;
  if (_sessionsIsPopoutWindow()) return; // nothing to return to: the window is Sessions
  if (document.getElementById('apollo-as-modal-host') || document.getElementById('apollo-as-handoff-modal-host')) return;
  if (document.getElementById('apollo-convo-menu')) {
    event.preventDefault();
    _apolloCloseConvoMenu();
    return;
  }
  if (document.getElementById('coord-mode-more-menu')) {
    event.preventDefault();
    _sessionsWsCloseModeMenu();
    return;
  }
  if (_sessionsViewPopoverScope) {
    event.preventDefault();
    _sessionsViewPopoverScope = null;
    _sessionsViewRepaintAll();
    return;
  }
  const target = event.target;
  if (target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], .xterm')) return;
  event.preventDefault();
  showMissionControlMode();
});

/** One set of View options per user: a change in either window repaints the other. */
window.addEventListener('storage', (event) => {
  if (event.key === OrbitSessionsView.STORAGE_KEY) _sessionsViewRepaintAll();
  if (event.key === _SESSIONS_APOLLO_OPEN_KEY) _sessionsConsumeApolloOpenRequest(event.newValue);
});

// A request written before the Apollo window existed is picked up once it has booted.
if (location.hash === '#apollo') {
  setTimeout(() => {
    try { _sessionsConsumeApolloOpenRequest(localStorage.getItem(_SESSIONS_APOLLO_OPEN_KEY)); } catch { /* storage unavailable */ }
  }, 2500);
}

_sessionsPopoutWatch();
