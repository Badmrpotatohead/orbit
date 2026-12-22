// src/modules/github-issues.js
// GitHub Issues right-rail panel (#2669).
// Classic <script> — no import/export. Consumes projColor + neutral chrome
// (emptyStateHtml) from src/modules/external-panel-primitives.js,
// but renders all GitHub-specific visuals (status icon, state-tab pills, label
// chips, section dividers, live indicator, linked-row gradient) from the local
// warm-cream `GH` token palette below — a pixel-accurate mirror of the design
// handoff (context/design-references/design_handoff_github_issues). The GH
// tokens are deliberately local so the shared primitives' values (used by
// mobile-pipeline.js, glossary-ui.js, dashboard.html) are never altered.

(function (g) {
  const STRONG_CONF = 0.7;
  const REFRESH_TIMEOUT_MS = 10000;
  const POLL_DEFAULT_SECONDS = 60;

  const ghState = {
    connections: {},          // projectSlug → { status:'live'|'polling'|'offline'|'rate-limited', lastDeliveryAt, resetAt }
    issues: [],               // array of issue objects from /api/github-issues/all
    correlations: [],         // array of correlation objects
    projectsConfig: {},       // slug → { github_repo: 'owner/repo' }
    lastSyncedAt: 0,          // ms epoch
    refreshing: false,
    connectingGithub: false,
    githubConnectError: '',
    needsReconnect: false,
    panelStatus: 'loading',   // 'loading'|'no-token'|'unreachable'|'ready'
    panelStatusMessage: '',
    ui: {
      stateTab: 'open',        // 'open'|'linked'|'closed'
      when: 'all',             // reserved for future time filter
      projectScope: 'all',     // 'all' | <projectSlug>
      searchOpen: false,       // header search field toggled open
      searchQuery: '',         // client-side filter query
      openDetailNumber: null,
      openDetailProject: null,
      notificationRulesOpen: false,
    },
  };
  g.ghState = ghState;

  // ── Design tokens (warm cream + amber · purple for correlated signal) ──────
  // Mirrors the GH_ palette in the design handoff JSX. Local on purpose.
  const GH = {
    bg:        (globalThis.orbitThemeColor?.('--parchment-background') ?? 'var(--parchment-background)'),
    bgRaised:  (globalThis.orbitThemeColor?.('--parchment-background-raised') ?? 'var(--parchment-background-raised)'),
    surface:   (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'),
    surfaceHi: (globalThis.orbitThemeColor?.('--parchment-surface-high') ?? 'var(--parchment-surface-high)'),
    surfaceLo: (globalThis.orbitThemeColor?.('--parchment-surface-low') ?? 'var(--parchment-surface-low)'),
    border:    (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)'),
    borderHi:  (globalThis.orbitThemeColor?.('--parchment-border-strong') ?? 'var(--parchment-border-strong)'),
    textHi:    (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)'),
    text:      (globalThis.orbitThemeColor?.('--parchment-text') ?? 'var(--parchment-text)'),
    textMuted: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'),
    textDim:   (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)'),
    amber:     (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'),
    amberHi:   (globalThis.orbitThemeColor?.('--parchment-amber-high') ?? 'var(--parchment-amber-high)'),
    amberDim:  'rgba(123,79,30,0.10)',
    amberLine: 'rgba(123,79,30,0.25)',
    green:     (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'),
    greenDim:  'rgba(58,135,88,0.13)',
    greenLine: 'rgba(58,135,88,0.30)',
    red:       (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'),
    redDim:    'rgba(178,58,58,0.10)',
    redLine:   'rgba(178,58,58,0.30)',
    yellow:    (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'),
    yellowDim: 'rgba(181,138,46,0.14)',
    yellowLine:'rgba(181,138,46,0.30)',
    blue:      (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'),
    blueDim:   'rgba(46,93,168,0.10)',
    blueLine:  'rgba(46,93,168,0.25)',
    purple:    (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'),
    purpleDim: 'rgba(124,74,142,0.10)',
    purpleLine:'rgba(124,74,142,0.30)',
    purpleSoft:'rgba(124,74,142,0.05)',
    mint:      '#7FB89A',
  };
  // Design uses var(--sans)/var(--mono); these stacks are the module's existing
  // equivalents (kept to avoid relying on CSS vars that may be undefined here).
  const SANS = "'Geist', sans-serif";
  const MONO = "'Geist Mono', ui-monospace, monospace";

  // Standard icon-only button (design iconOnlyBtnGH): 26×26, radius 6.
  const _ghIconBtnStyle = () =>
    `width:26px;height:26px;border-radius:6px;background:transparent;border:none;color:${GH.textMuted};cursor:pointer;display:grid;place-items:center`;

  function _ghBanner(type, message) {
    const cfg = {
      warn: { bg: 'rgba(181,138,46,0.14)', fg: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), icon: 'cable_off' },
      error: { bg: 'rgba(178,58,58,0.10)', fg: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), icon: 'cloud_off' },
      info: { bg: 'rgba(181,138,46,0.08)', fg: '#8E7538', icon: 'info' },
    }[type] || { bg: 'rgba(181,138,46,0.08)', fg: '#8E7538', icon: 'info' };
    return `<div role="status" style="display:flex;align-items:center;gap:8px;margin:8px 14px 0;padding:8px 10px;background:${cfg.bg};color:${cfg.fg};border:1px solid ${cfg.fg}33;border-radius:8px;font-size:11.5px;font-weight:600;line-height:1.35">
      <span class="material-symbols-rounded" style="font-size:15px;font-variation-settings:'FILL' 1">${cfg.icon}</span>
      <span>${_ghEsc(message)}</span>
    </div>`;
  }

  function _ghInitials(name) {
    const s = String(name || '').replace(/^@/, '').trim();
    if (!s) return '?';
    const parts = s.split(/[\s_\-.]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return s.slice(0, 2).toUpperCase();
  }

  function _ghFirstRepo() {
    const slugs = _ghProjectsWithGithub();
    for (const s of slugs) { const r = _ghProjectRepo(s); if (r) return r; }
    return null;
  }

  // 14×14 status circle — green ring (open) / purple check (closed).
  function _ghStatusIcon(stateVal) {
    if (stateVal === 'closed') {
      return `<span style="width:14px;height:14px;border-radius:999px;background:${GH.purpleDim};color:${GH.purple};display:grid;place-items:center;flex-shrink:0">
        <span class="material-symbols-rounded" style="font-size:10px;font-variation-settings:'wght' 700">check</span></span>`;
    }
    return `<span style="width:14px;height:14px;border-radius:999px;background:${GH.greenDim};color:${GH.green};display:grid;place-items:center;flex-shrink:0">
      <span style="width:6px;height:6px;border-radius:999px;border:1.5px solid ${GH.green}"></span></span>`;
  }

  // Live / polling / offline indicator — pulsing green dot when live.
  function _ghLiveIndicator(status) {
    if (status === 'live') {
      return `<span title="Webhook stream · live" style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">
        <span style="width:7px;height:7px;border-radius:999px;background:${GH.green};box-shadow:0 0 0 3px ${GH.greenDim};animation:gh-live-pulse 1.6s ease-out infinite"></span>
        <span style="color:${GH.green};font-weight:600;font-family:${MONO};font-size:11.5px">Live</span></span>`;
    }
    const cfg = ({
      polling:        { c: GH.yellow,    t: 'Polling' },
      'rate-limited': { c: GH.yellow,    t: 'Polling' },
      offline:        { c: GH.textMuted, t: 'Offline' },
    })[status] || { c: GH.textMuted, t: 'Offline' };
    return `<span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">
      <span style="width:7px;height:7px;border-radius:999px;background:${cfg.c}"></span>
      <span style="color:${cfg.c};font-weight:600;font-family:${MONO};font-size:11.5px">${cfg.t}</span></span>`;
  }

  // Section divider with optional colored count pill + hint (design SectionDividerGH).
  function _ghSectionDivider(label, opts) {
    const o = opts || {};
    const color = o.color || GH.amber;
    const countHtml = (o.count != null)
      ? `<span style="color:${color};font-family:${MONO};font-size:10px;font-weight:700;background:${color}1A;padding:1px 7px;border-radius:999px">${_ghEsc(String(o.count))}</span>`
      : '';
    const hintHtml = o.hint
      ? `<span style="color:${GH.textDim};font-family:${MONO};font-size:10px">${_ghEsc(o.hint)}</span>`
      : '';
    return `<div style="margin:14px 0 8px;padding:0;display:flex;align-items:center;gap:10px">
      <span style="width:5px;height:5px;border-radius:999px;background:${color}"></span>
      <span style="color:${GH.textHi};font-size:10.5px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase">${_ghEsc(label)}</span>
      ${countHtml}
      <div style="flex:1;height:1px;background:${GH.border}"></div>
      ${hintHtml}
    </div>`;
  }

  // Label → color map (design labelStyles); colored dot precedes the text.
  const _GH_LABEL_COLORS = [
    { re: /^(bug|critical|p0)$/i, c: GH.red },
    { re: /^regression$/i,        c: '#A24B6C' },
    { re: /^(ui|ux)$/i,           c: GH.blue },
    { re: /^infra$/i,             c: GH.purple },
    { re: /^(perf|warning)$/i,    c: GH.yellow },
    { re: /^vault$/i,             c: '#6B4A8A' },
    { re: /^apollo$/i,            c: GH.amberHi },
  ];
  function _ghLabelChip(labelName) {
    const name = String(labelName && labelName.name ? labelName.name : (labelName || ''));
    const hit = _GH_LABEL_COLORS.find(r => r.re.test(name));
    const c = hit ? hit.c : GH.textMuted;
    return `<span style="display:inline-flex;align-items:center;gap:4px;background:${c}14;color:${c};border:1px solid ${c}33;border-radius:999px;padding:1px 8px;font-size:10px;font-family:${MONO};font-weight:600;letter-spacing:0.2px">
      <span style="width:5px;height:5px;border-radius:999px;background:${c}"></span>${_ghEsc(name)}</span>`;
  }

  let _ghSseBound = false;
  let _ghRelTimer = null;
  let _ghBannerTimer = null;

  function _ghEsc(s) {
    if (typeof esc === 'function') return esc(s);
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function _ghOpenExternal(url) {
    if (g.orbit?.openExternal) { g.orbit.openExternal(url); return; }
    if (g.orbit?.shell?.openExternal) { g.orbit.shell.openExternal(url); return; }
    g.open(url, '_blank');
  }
  g._ghOpenExternal = _ghOpenExternal;

  function _ghPanelEl() {
    return document.querySelector('.right-panel-item[data-panel="github-issues"]');
  }

  function _ghBodyEl() {
    return document.getElementById('gh-panel-body');
  }

  function _ghParseRepoFromUrl(htmlUrl) {
    if (!htmlUrl) return null;
    const m = String(htmlUrl).match(/github\.com\/([^/]+)\/([^/]+)/i);
    return m ? `${m[1]}/${m[2]}` : null;
  }

  function _ghProjectRepo(slug) {
    const pc = ghState.projectsConfig[slug];
    if (pc?.github_repo) return pc.github_repo;
    const issue = ghState.issues.find(i => i.projectSlug === slug && i.htmlUrl);
    return issue ? _ghParseRepoFromUrl(issue.htmlUrl) : null;
  }

  function _ghProjectLabel(slug) {
    if (typeof state !== 'undefined' && Array.isArray(state.statuses)) {
      const s = state.statuses.find(x => x.slug === slug);
      if (s) return s.project || s.display_name || slug;
    }
    return slug;
  }

  function _ghProjectsWithGithub() {
    const slugs = new Set();
    Object.entries(ghState.projectsConfig).forEach(([slug, cfg]) => {
      if (cfg?.github_repo) slugs.add(slug);
    });
    ghState.issues.forEach(i => { if (i.projectSlug) slugs.add(i.projectSlug); });
    return Array.from(slugs);
  }

  function _ghRelTime(ms) {
    if (!ms) return '—';
    const diff = Date.now() - ms;
    if (diff < 0) return 'just now';
    const s = Math.floor(diff / 1000);
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
  }

  // Time groupings for the issue list.
  function _ghTimeBucket(ms) {
    if (!ms) return 'EARLIER';
    const now = new Date();
    const issued = new Date(ms);
    const sameDay = issued.toDateString() === now.toDateString();
    if (sameDay) return 'TODAY';
    const diffDays = Math.floor((now - issued) / 86400000);
    if (diffDays <= 7) return 'EARLIER THIS WEEK';
    if (diffDays <= 31) return 'THIS MONTH';
    return 'EARLIER';
  }
  const BUCKET_ORDER = ['TODAY', 'EARLIER THIS WEEK', 'THIS MONTH', 'EARLIER'];

  function _ghFmtDate(ms) {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }); }
    catch { return new Date(ms).toISOString().slice(0, 10); }
  }

  function _ghIsApollo(issue) {
    if (issue?.apolloAssigned) return true;
    return Array.isArray(issue?.assignees) && issue.assignees.some(a => /apollo/i.test(String(a)));
  }

  function _ghDisplayAssignees(issue) {
    const all = Array.isArray(issue?.assignees) ? issue.assignees : [];
    return all.filter(a => !/apollo/i.test(String(a)));
  }

  function _ghCorrelationsForIssue(issue) {
    return ghState.correlations.filter(
      c => c.projectSlug === issue.projectSlug && c.issueNumber === issue.number,
    );
  }

  function _ghIssueHasCorrelation(issue) {
    return _ghCorrelationsForIssue(issue).length > 0;
  }

  function _ghCounts() {
    const inScope = i =>
      ghState.ui.projectScope === 'all' || i.projectSlug === ghState.ui.projectScope;
    const issues = ghState.issues.filter(inScope);
    const open = issues.filter(i => i.state === 'open').length;
    const all = issues.length;
    const closed = issues.filter(i => i.state === 'closed').length;
    const linked = issues.filter(_ghIssueHasCorrelation).length;
    return { all, open, linked, closed };
  }

  // ── Fetch / sync ──────────────────────────────────────────────────────────
  // Loader request identity (#7803). ghState is a module singleton that
  // outlives a close/reopen cycle, and the panel re-initializes from SSE on
  // every issue event, so a response from an earlier mount must never write
  // issues, counts, connection, or error state. Each load claims a generation;
  // only the newest may apply, and it aborts the superseded load so its
  // AbortError is swallowed instead of surfacing as the panel's error state.
  let _ghLoadGeneration = 0;
  let _ghLoadController = null;
  let _ghLoadObserver = null;

  function _ghInvalidateLoad() {
    _ghLoadGeneration += 1;
    _ghLoadObserver?.disconnect();
    _ghLoadObserver = null;
    try { _ghLoadController?.abort(); } catch { /* best-effort */ }
    _ghLoadController = null;
  }

  function ghDispose() {
    _ghInvalidateLoad();
    clearInterval(_ghRelTimer);
    _ghRelTimer = null;
    clearTimeout(_ghBannerTimer);
    _ghBannerTimer = null;
  }
  g.ghDispose = ghDispose;

  function _ghBeginLoad() {
    _ghInvalidateLoad();
    _ghLoadController = typeof AbortController === 'function' ? new AbortController() : null;
    const load = { generation: _ghLoadGeneration, signal: _ghLoadController?.signal ?? null, mount: _ghBodyEl() };
    if (load.mount && typeof MutationObserver === 'function') {
      load.observer = _ghLoadObserver = new MutationObserver(() => _ghCheckRemoval(load));
      load.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    return load;
  }

  function _ghCheckRemoval(load) {
    // Dock layout can synchronously detach and reattach an open cached panel.
    // Close invalidates explicitly; only an actually removed/replaced mount
    // disposes ownership here, so rearranging neighbours preserves this load.
    if (load.generation === _ghLoadGeneration && (!load.mount?.isConnected || _ghBodyEl() !== load.mount)) ghDispose();
  }

  function _ghLoadIsCurrent(load) {
    if (load) _ghCheckRemoval(load);
    return !!load && load.generation === _ghLoadGeneration && !load.signal?.aborted
      && load.mount?.isConnected && _ghBodyEl() === load.mount;
  }

  async function _ghFetchAll(load) {
    load = load || _ghBeginLoad();
    try {
      const r = await fetch('/api/github-issues/all', { cache: 'no-store', signal: load.signal });
      const data = await r.json();
      if (!_ghLoadIsCurrent(load)) return false;
      if (data?.ok !== false) {
        ghState.issues = Array.isArray(data.issues) ? data.issues : [];
        ghState.correlations = Array.isArray(data.correlations) ? data.correlations : [];
        ghState.lastSyncedAt = Date.now();
        ghState.panelStatus = 'ready';
      } else {
        ghState.panelStatus = 'unreachable';
        ghState.panelStatusMessage = data.error || 'GitHub unreachable';
      }
      return true;
    } catch (err) {
      if (!_ghLoadIsCurrent(load)) return false;
      ghState.panelStatus = 'unreachable';
      ghState.panelStatusMessage = err?.message || 'GitHub unreachable';
      return true;
    }
  }

  async function _ghFetchConfig(load) {
    load = load || _ghBeginLoad();
    try {
      const r = await fetch('/config', { cache: 'no-store', signal: load.signal });
      const cfg = await r.json();
      if (!_ghLoadIsCurrent(load)) return false;
      ghState.projectsConfig = (cfg && typeof cfg.projects === 'object' && cfg.projects) || {};
      return true;
    } catch { /* keep last-known config */ return false; }
  }

  async function _ghFetchConnection(load) {
    load = load || _ghBeginLoad();
    try {
      const r = await fetch('/api/github/connection', { cache: 'no-store', signal: load.signal });
      const data = r.ok ? await r.json() : null;
      if (!_ghLoadIsCurrent(load)) return false;
      ghState.needsReconnect = data?.needsReconnect === true;
      return true;
    } catch { /* Retain the last known connection state. */ return false; }
  }

  async function ghInit() {
    if (!_ghBodyEl()?.isConnected) return;
    ghState.refreshing = false;
    if (!_ghSseBound && typeof g._sseRouter !== 'undefined' && g._sseRouter?.on) {
      _ghSseBound = true;
      g._sseRouter.on('github-issues-updated', (evt) => {
        if (evt?.projectSlug) {
          ghState.connections[evt.projectSlug] = {
            ...(ghState.connections[evt.projectSlug] || {}),
            status: 'live',
            lastDeliveryAt: Date.now(),
          };
        }
        const load = _ghBeginLoad();
        Promise.all([_ghFetchAll(load), _ghFetchConnection(load)]).then(() => {
          if (_ghLoadIsCurrent(load)) ghRender();
        });
      });
      g._sseRouter.on('github-connected', () => {
        ghState.connectingGithub = false;
        ghState.githubConnectError = '';
        ghInit();
      });
      g._sseRouter.on('github-issue-notified', (evt) => {
        _ghSetNotificationBadge(true);
        if (evt?.issue?.number) {
          const load = _ghBeginLoad();
          _ghFetchAll(load).then((applied) => {
            if (applied && _ghLoadIsCurrent(load)) ghRender();
          });
        }
      });
      g._sseRouter.on('github-webhook-status', (evt) => {
        if (!evt?.projectSlug) return;
        ghState.connections[evt.projectSlug] = {
          status: evt.status || 'polling',
          lastDeliveryAt: evt.lastDeliveryAt || Date.now(),
          resetAt: evt.resetAt || null,
        };
        ghRender();
      });
    }
    const load = _ghBeginLoad();
    await Promise.all([_ghFetchConfig(load), _ghFetchAll(load), _ghFetchConnection(load)]);
    if (_ghLoadIsCurrent(load)) { ghRender(); _ghStartRelTimer(); }
  }
  g.ghInit = ghInit;

  function _ghStartRelTimer() {
    if (_ghRelTimer) clearInterval(_ghRelTimer);
    _ghRelTimer = setInterval(() => {
      const stampEl = document.getElementById('gh-last-synced');
      if (stampEl) stampEl.textContent = _ghRelTime(ghState.lastSyncedAt);
    }, 5000);
  }

  function _ghSetNotificationBadge(show) {
    const badge = document.getElementById('rp-github-issues-badge');
    if (badge) badge.style.display = show ? 'block' : 'none';
  }

  function _ghClearNotificationBadge() { _ghSetNotificationBadge(false); }

  // ── Header / footer / state tabs ─────────────────────────────────────────
  function _ghAggregateConnectionStatus() {
    const slugs = Object.keys(ghState.connections);
    if (!slugs.length) return ghState.lastSyncedAt ? 'polling' : 'offline';
    const statuses = slugs.map(s => ghState.connections[s]?.status || 'offline');
    if (statuses.some(s => s === 'live')) return 'live';
    if (statuses.some(s => s === 'rate-limited')) return 'polling';
    if (statuses.some(s => s === 'polling')) return 'polling';
    return 'offline';
  }

  function ghHeaderHtml() {
    const status = _ghAggregateConnectionStatus();
    const label =
      ghState.ui.projectScope === 'all'
        ? 'All Projects'
        : _ghProjectLabel(ghState.ui.projectScope);
    const dotColor = ghState.ui.projectScope === 'all'
      ? GH.amber
      : ((typeof projColor === 'function') ? projColor(ghState.ui.projectScope) : GH.amber);
    const repo = ghState.ui.projectScope !== 'all'
      ? _ghProjectRepo(ghState.ui.projectScope)
      : _ghFirstRepo();
    const newIssueUrl = repo ? `https://github.com/${repo}/issues/new` : null;
    const refreshScope = ghState.ui.projectScope;
    const refreshIcon = ghState.refreshing
      ? `<span class="material-symbols-rounded" style="font-size:14px;animation:gh-spin 0.9s linear infinite">progress_activity</span>`
      : `<span class="material-symbols-rounded" style="font-size:14px">refresh</span>`;
    const newBtn = `<button onclick="${newIssueUrl ? `_ghOpenExternal('${_ghEsc(newIssueUrl)}')` : 'void 0'}" title="New issue" aria-label="New issue"
        style="display:inline-flex;align-items:center;gap:5px;background:${GH.amber};color:#FFFFFF;border:none;border-radius:7px;padding:6px 10px 6px 8px;font-size:11.5px;font-weight:600;cursor:pointer;flex-shrink:0;box-shadow:inset 0 1px 0 rgba(255,255,255,0.14),0 1px 2px rgba(60,40,15,0.12)">
        <span class="material-symbols-rounded" style="font-size:13px;font-variation-settings:'wght' 700">add</span>New
      </button>`;
    return `<div style="display:flex;align-items:center;gap:10px;padding:10px 14px;background:${GH.bgRaised};border-bottom:1px solid ${GH.border};flex-shrink:0">
      <button onclick="ghToggleScopeMenu(event)" title="Filter by project" aria-label="Filter by project"
        style="display:inline-flex;align-items:center;gap:6px;background:${GH.surface};color:${GH.textHi};border:1px solid ${GH.border};border-radius:7px;padding:5px 9px 5px 7px;font-size:12px;font-weight:600;cursor:pointer;flex-shrink:0;box-shadow:inset 0 1px 0 rgba(255,255,255,0.5)">
        <span style="width:7px;height:7px;border-radius:999px;background:${dotColor}"></span>
        ${_ghEsc(label)}
        <span class="material-symbols-rounded" style="font-size:14px;color:${GH.textMuted};margin-left:1px">expand_more</span>
      </button>
      <button onclick="ghToggleSearch()" title="Search issues" aria-label="Search issues"
        style="display:inline-flex;align-items:center;gap:5px;background:${GH.surface};color:${GH.textMuted};border:1px solid ${GH.border};border-radius:7px;padding:5px 8px;font-size:12px;cursor:pointer;flex-shrink:0">
        <span class="material-symbols-rounded" style="font-size:14px">search</span>
      </button>
      <span style="flex:1;min-width:0"></span>
      ${_ghLiveIndicator(status)}
      <span style="width:1px;height:18px;background:${GH.border};flex-shrink:0"></span>
      <button onclick="ghRefresh('${_ghEsc(refreshScope)}')" title="Refresh issues" aria-label="Refresh issues"
        ${ghState.refreshing ? 'disabled' : ''} style="${_ghIconBtnStyle()}">
        ${refreshIcon}
      </button>
      ${newBtn}
      <button onclick="closeRightPanel('github-issues')" title="Close" aria-label="Close panel"
        style="${_ghIconBtnStyle()}">
        <span class="material-symbols-rounded" style="font-size:15px">close</span>
      </button>
    </div>`;
  }

  function ghStateTabsHtml() {
    const c = _ghCounts();
    const cfg = {
      all:    { accent: GH.amber,     dim: GH.amberDim,             dot: GH.amber },
      open:   { accent: GH.green,     dim: GH.greenDim,              dot: GH.green },
      linked: { accent: GH.purple,    dim: GH.purpleDim,             dot: GH.purple },
    };
    const tab = (id, label, count) => {
      const active = ghState.ui.stateTab === id;
      const k = cfg[id];
      const icon = k.glyph
        ? `<span class="material-symbols-rounded" style="font-size:11px;font-variation-settings:'wght' 700;color:${active ? k.accent : GH.textDim}">${k.glyph}</span>`
        : `<span style="width:7px;height:7px;border-radius:999px;background:${k.dot}"></span>`;
      return `<button type="button" data-gh-state-tab="${id}" tabIndex="0" aria-pressed="${active}"
        style="display:inline-flex;align-items:center;gap:6px;background:${active ? k.dim : 'transparent'};color:${active ? k.accent : GH.text};border:1px solid ${active ? k.accent + '55' : 'transparent'};border-radius:7px;padding:5px 10px 5px 8px;font-size:11.5px;font-weight:${active ? 600 : 500};cursor:pointer;font-family:${SANS}">
        ${icon}${_ghEsc(label)}
        <span style="font-family:${MONO};font-size:10px;font-weight:700;color:${active ? k.accent : GH.textMuted};background:${active ? 'rgba(255,255,255,0.6)' : 'transparent'};padding:0 5px;border-radius:999px">${count}</span>
      </button>`;
    };
    return `<div style="display:flex;align-items:center;gap:6px;padding:10px 14px 8px;background:${GH.bg};border-bottom:1px solid ${GH.border};flex-shrink:0">
      ${tab('all', 'All', c.all)}
      ${tab('open', 'Open', c.open)}
      ${tab('linked', 'Linked', c.linked)}
      <span style="flex:1"></span>
      <span title="Last webhook delivery" style="color:${GH.textDim};font-family:${MONO};font-size:10px;display:inline-flex;align-items:center;gap:4px">
        <span class="material-symbols-rounded" style="font-size:11px">cable</span>
        <span id="gh-last-synced">${_ghEsc(_ghRelTime(ghState.lastSyncedAt))}</span>
      </span>
    </div>`;
  }

  function ghFooterHtml() {
    const group = (label, type, items, activeId) => {
      const buttons = items.map(item => {
        const active = item.id === activeId;
        return `<button type="button" data-gh-segment="${type}" data-gh-value="${_ghEsc(item.id)}" tabIndex="0" aria-pressed="${active}"
          style="background:${active ? GH.amberDim : 'transparent'};border:none;color:${active ? GH.amberHi : GH.amber};font-size:10.5px;font-weight:${active ? 700 : 600};padding:4px 8px;cursor:pointer;white-space:nowrap;font-family:${MONO};letter-spacing:0;text-transform:none;border-radius:5px">
          ${_ghEsc(item.label)}
        </button>`;
      }).join('');
      return `<div style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">
        <span style="color:${GH.amber};font-size:9.5px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase;font-family:${SANS}">${label}</span>
        <div role="group" aria-label="${label}" style="display:inline-flex;align-items:center;gap:1px;background:${GH.amberDim};border:1px solid ${GH.amberLine};border-radius:7px;padding:2px">${buttons}</div>
      </div>`;
    };
    return `<div style="background:var(--parchment-background-raised);border-top:1px solid var(--parchment-border);padding:10px 14px;display:flex;align-items:center;gap:8px;flex-shrink:0">
      ${group('WHEN', 'when', [
        { id: 'today', label: 'Today' },
        { id: 'week', label: 'Week' },
        { id: 'all', label: 'All' },
      ], ghState.ui.when || 'all')}
      ${group('SHOW', 'show', [
        { id: 'all', label: 'All' },
        { id: 'open', label: 'Open' },
        { id: 'linked', label: 'Linked' },
      ], ghState.ui.stateTab || 'open')}
      <span style="flex:1"></span>
      <button type="button" id="gh-notification-rules-btn" title="Notification rules" aria-label="Notification rules" aria-pressed="${ghState.ui.notificationRulesOpen ? 'true' : 'false'}"
        style="width:26px;height:26px;border-radius:6px;background:${ghState.ui.notificationRulesOpen ? GH.amberDim : 'transparent'};border:1px solid ${ghState.ui.notificationRulesOpen ? GH.amberLine : 'transparent'};color:${GH.amber};cursor:pointer;display:grid;place-items:center;flex-shrink:0">
        <span class="material-symbols-rounded" style="font-size:15px">tune</span>
      </button>
    </div>`;
  }

  // ── Issue row ────────────────────────────────────────────────────────────
  function _ghConfChip(confidence) {
    const pct = Math.round((confidence || 0) * 100);
    return `<span style="display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-family:${MONO};font-size:10px;font-weight:700;background:${GH.purpleDim};color:${GH.purple};border:1px solid ${GH.purpleLine}">${pct}%</span>`;
  }

  function _ghApolloChip() {
    return `<span style="display:inline-flex;align-items:center;gap:4px;padding:1px 7px 1px 5px;border-radius:999px;font-family:${MONO};font-size:10px;font-weight:600;background:${GH.amberDim};color:${GH.amberHi};border:1px solid ${GH.amberLine}">
      <span class="material-symbols-rounded" style="font-size:10px;font-variation-settings:'FILL' 1">rocket_launch</span>apollo
    </span>`;
  }

  function ghIssueRowHtml(issue, correlation) {
    const isLinked = !!correlation;
    const conf = correlation ? (correlation.confidence || 0) : 0;
    const isWeak = isLinked && conf < STRONG_CONF;
    const closed = issue.state === 'closed';
    const projColorVal = (typeof projColor === 'function') ? projColor(issue.projectSlug) : GH.textMuted;
    const projName = _ghProjectLabel(issue.projectSlug);

    // Linked rows get the purple correlation gradient (135° purpleSoft→purpleDim,
    // purpleLine border + 3px purpleLine left edge); others sit on white surface.
    const bg = isLinked
      ? `linear-gradient(135deg, ${GH.purpleSoft} 0%, ${GH.purpleDim} 100%)`
      : GH.surface;
    const borderColor = isLinked ? GH.purpleLine : GH.border;
    const leftColor = isLinked ? GH.purpleLine : projColorVal;

    const statusIcon = _ghStatusIcon(issue.state);
    const notifyHtml = (issue.notify || issue.notified)
      ? `<span style="display:inline-flex;align-items:center;gap:3px;background:${GH.redDim};color:${GH.red};border:1px solid ${GH.redLine};font-size:9px;font-weight:700;letter-spacing:0.4px;padding:1px 5px;border-radius:3px;text-transform:uppercase;flex-shrink:0">
          <span class="material-symbols-rounded" style="font-size:9px;font-variation-settings:'FILL' 1">notifications_active</span>notified</span>`
      : '';

    const titleStyle = `color:${GH.textHi};font-size:12px;font-weight:500;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`
      + (closed ? `;text-decoration:line-through;text-decoration-color:${GH.textDim}` : '');

    const excerpt = String(issue.bodyExcerpt || '').trim();
    const isMono = /::/.test(excerpt);
    const excerptHtml = excerpt
      ? `<div style="color:${GH.textMuted};line-height:1.4;padding-left:22px;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;font-family:${isMono ? MONO : SANS};font-size:${isMono ? '11px' : '11.5px'};font-weight:400">${_ghEsc(excerpt)}</div>`
      : '';

    const labelsArr = Array.isArray(issue.labels) ? issue.labels : [];
    const labelsHtml = labelsArr.map(l => _ghLabelChip(l)).join('');
    const apolloHtml = _ghIsApollo(issue) ? _ghApolloChip() : '';
    const otherAssignees = _ghDisplayAssignees(issue);
    const initialsHtml = (!apolloHtml && otherAssignees.length)
      ? `<span style="width:16px;height:16px;border-radius:999px;background:${GH.amberDim};color:${GH.amberHi};font-size:9px;font-weight:700;display:grid;place-items:center;border:1px solid ${GH.amberLine}">${_ghEsc(_ghInitials(otherAssignees[0]))}</span>`
      : '';
    const row3Html = (labelsHtml || apolloHtml || initialsHtml)
      ? `<div style="display:flex;align-items:center;gap:5px;padding-left:22px;flex-wrap:wrap">
          ${labelsHtml}<div style="flex:1"></div>${apolloHtml}${initialsHtml}</div>`
      : '';

    // Correlation line (linked rows only) — confidence label + prompt link + dismiss.
    let corrLineHtml = '';
    if (isLinked) {
      const cColor = isWeak ? GH.textMuted : GH.purple;
      const cLabel = isWeak ? 'WEAK' : (conf >= 0.99 ? 'EXPLICIT' : 'STRONG');
      const promptRef = correlation.promptNumber
        ? `<span style="font-family:${MONO};font-size:10.5px;color:${GH.textHi};font-weight:600">#${_ghEsc(String(correlation.promptNumber))} <span style="color:${GH.textDim}">→</span> #${_ghEsc(String(issue.number))}</span>`
        : '';
      const dismissBtn = isWeak
        ? `<button onclick="event.stopPropagation();ghDismissCorrelation('${_ghEsc(String(correlation.id))}')" title="Dismiss — not related" aria-label="Dismiss correlation" style="${_ghIconBtnStyle()};width:20px;height:20px">
            <span class="material-symbols-rounded" style="font-size:11px">close</span></button>`
        : '';
      corrLineHtml = `<div style="display:flex;align-items:center;gap:7px;padding-left:22px;flex-wrap:wrap">
        <span class="material-symbols-rounded" style="font-size:12px;color:${cColor};font-variation-settings:'FILL' 1">${isWeak ? 'help' : 'link'}</span>
        <span style="color:${cColor};font-size:9px;font-weight:700;letter-spacing:1.2px;background:${isWeak ? 'transparent' : 'rgba(255,255,255,0.55)'};padding:${isWeak ? '0' : '1px 6px'};border-radius:3px">${cLabel}</span>
        ${promptRef}
        <div style="flex:1"></div>
        ${dismissBtn}
      </div>`;
    }

    return `<div onclick="ghOpenDetail(${issue.number},'${_ghEsc(issue.projectSlug)}')"
      style="background:${bg};border:1px solid ${borderColor};border-left:3px solid ${leftColor};border-radius:9px;padding:10px 12px;margin-bottom:6px;cursor:pointer;display:flex;flex-direction:column;gap:6px;opacity:${closed ? '0.78' : '1'};transition:background 0.12s">
      <div style="display:flex;align-items:center;gap:7px;min-width:0">
        ${statusIcon}
        <span style="width:7px;height:7px;border-radius:999px;background:${projColorVal};flex-shrink:0"></span>
        <span style="color:${GH.textHi};font-size:11.5px;font-weight:600;flex-shrink:0">${_ghEsc(projName)}</span>
        <span style="color:${GH.textHi};font-family:${MONO};font-size:11px;font-weight:600;flex-shrink:0">#${_ghEsc(String(issue.number))}</span>
        ${notifyHtml}
        <span style="${titleStyle}">${_ghEsc(issue.title || '')}</span>
        <span style="color:${GH.textMuted};font-family:${MONO};font-size:10.5px;font-weight:500;flex-shrink:0">${_ghEsc(_ghRelTime(issue.createdAt))}</span>
      </div>
      ${excerptHtml}
      ${row3Html}
      ${corrLineHtml}
    </div>`;
  }

  function ghIssueListHtml() {
    const inScope = i =>
      ghState.ui.projectScope === 'all' || i.projectSlug === ghState.ui.projectScope;
    let issues = ghState.issues.filter(inScope);
    const tab = ghState.ui.stateTab;
    if (tab === 'open') issues = issues.filter(i => i.state === 'open');
    else if (tab === 'linked') issues = issues.filter(_ghIssueHasCorrelation);

    const when = ghState.ui.when || 'all';
    if (when === 'today' || when === 'week') {
      const now = new Date();
      const start = new Date(now);
      if (when === 'today') {
        start.setHours(0, 0, 0, 0);
      } else {
        start.setDate(start.getDate() - 7);
        start.setHours(0, 0, 0, 0);
      }
      issues = issues.filter(i => Number(i.createdAt || 0) >= start.getTime());
    }

    const q = (ghState.ui.searchQuery || '').trim().toLowerCase();
    if (q) {
      issues = issues.filter(i =>
        String(i.title || '').toLowerCase().includes(q) ||
        String(i.number || '').includes(q) ||
        String(i.bodyExcerpt || '').toLowerCase().includes(q));
    }

    if (!issues.length) {
      if (tab === 'linked') {
        return (typeof emptyStateHtml === 'function')
          ? emptyStateHtml('link', 'No linked prompts detected', 'Orbit links issues to prompts when an issue number appears in a prompt, files overlap, or timestamps are close.', '')
          : '';
      }
      const title = tab === 'all' ? 'No issues' : 'No open issues';
      return (typeof emptyStateHtml === 'function') ? emptyStateHtml('adjust', title, '', '') : '';
    }

    if (tab === 'linked') {
      const strong = [];
      const weak = [];
      issues.forEach(i => {
        const cs = _ghCorrelationsForIssue(i).sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
        const top = cs[0];
        if (!top) return;
        if ((top.confidence || 0) >= STRONG_CONF) strong.push({ issue: i, corr: top });
        else weak.push({ issue: i, corr: top });
      });
      let html = '';
      if (strong.length) {
        html += _ghSectionDivider('Linked to prompts', { count: strong.length, color: GH.purple, hint: 'strong + explicit only' });
        strong.forEach(p => { html += ghIssueRowHtml(p.issue, p.corr); });
      }
      if (weak.length) {
        html += _ghSectionDivider('Possibly related', { count: weak.length, color: GH.textMuted, hint: 'time only · dismissible' });
        weak.forEach(p => { html += ghIssueRowHtml(p.issue, p.corr); });
      }
      return html;
    }

    // Time-grouped layout for open/closed tabs.
    const buckets = {};
    issues.forEach(i => {
      const b = _ghTimeBucket(i.createdAt);
      (buckets[b] = buckets[b] || []).push(i);
    });
    let html = '';
    BUCKET_ORDER.forEach(b => {
      const rows = buckets[b];
      if (!rows || !rows.length) return;
      html += _ghSectionDivider(b, { count: rows.length, color: GH.amber });
      rows
        .sort((a, b2) => (b2.createdAt || 0) - (a.createdAt || 0))
        .forEach(i => {
          const top = _ghCorrelationsForIssue(i).sort((a, b3) => (b3.confidence || 0) - (a.confidence || 0))[0] || null;
          html += ghIssueRowHtml(i, top);
        });
    });
    return html;
  }

  // ── Detail sheet ─────────────────────────────────────────────────────────
  function ghDetailSheetHtml(issue, correlations) {
    const repo = _ghProjectRepo(issue.projectSlug);
    const issueUrl = issue.htmlUrl || (repo ? `https://github.com/${repo}/issues/${issue.number}` : null);
    const stateBadge = issue.state === 'open'
      ? `<span style="display:inline-flex;align-items:center;gap:4px;background:${GH.greenDim};color:${GH.green};border:1px solid ${GH.greenLine};font-size:9px;font-weight:700;letter-spacing:0.4px;padding:2px 7px;border-radius:3px;text-transform:uppercase">
          <span style="width:5px;height:5px;border-radius:999px;border:1.5px solid ${GH.green}"></span>OPEN</span>`
      : `<span style="display:inline-flex;align-items:center;gap:4px;background:${GH.purpleDim};color:${GH.purple};border:1px solid ${GH.purpleLine};font-size:9px;font-weight:700;letter-spacing:0.4px;padding:2px 7px;border-radius:3px;text-transform:uppercase">
          <span style="width:5px;height:5px;border-radius:999px;border:1.5px solid ${GH.purple}"></span>CLOSED</span>`;

    const labelsHtml = (Array.isArray(issue.labels) ? issue.labels : [])
      .map(l => _ghLabelChip(l.name || l))
      .join(' ');

    const visibleAssignees = _ghDisplayAssignees(issue);
    const assigneesHtml = visibleAssignees.length
      ? visibleAssignees.map(a => `<span style="font-family:'Geist Mono',ui-monospace,monospace;font-size:11px;color:rgba(85,67,54,0.75);background:rgba(219,194,176,0.25);padding:1px 7px;border-radius:3px">@${_ghEsc(a)}</span>`).join(' ')
      : `<span style="font-size:11px;color:rgba(85,67,54,0.45);font-style:italic">unassigned</span>`;
    const apolloHtml = _ghIsApollo(issue) ? _ghApolloChip() : '';

    const corrActionStyle = `display:inline-flex;align-items:center;gap:5px;background:rgba(124,74,142,0.10);border:1px solid rgba(124,74,142,0.30);color:${GH.purple};font-size:11px;font-weight:600;border-radius:7px;padding:4px 8px;cursor:pointer;font-family:${SANS}`;
    const corrHtml = (correlations && correlations.length)
      ? `<div style="margin:12px 14px;display:flex;flex-direction:column;gap:8px">
          ${correlations.map(c => {
            const confLabel = (Number(c.confidence || 0) >= 0.99) ? 'EXPLICIT' : (Number(c.confidence || 0) >= STRONG_CONF ? 'STRONG' : 'WEAK');
            const promptNum = c.promptNumber || '—';
            const description = c.matchReason || 'Issue activity correlated with this prompt.';
            const stamp = c.delay || c.openedAfter || c.timestamp || c.createdAt || issue.createdAt;
            const stampText = typeof stamp === 'string' ? stamp : _ghFmtDate(stamp);
            return `<div style="background:linear-gradient(135deg, rgba(124,74,142,0.05) 0%, rgba(124,74,142,0.10) 100%);border:1px solid rgba(124,74,142,0.30);border-radius:10px;padding:11px 13px;display:flex;flex-direction:column;gap:7px">
              <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                <span class="material-symbols-rounded" style="font-size:13px;color:var(--parchment-purple);font-variation-settings:'FILL' 1">link</span>
                <span style="color:var(--parchment-purple);font-size:10px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase">LINKED TO PROMPT</span>
                <span style="background:rgba(255,255,255,0.55);color:var(--parchment-purple);font-size:9px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:1px 6px;border-radius:3px">${confLabel}</span>
              </div>
              <div style="font-size:12px;color:var(--parchment-text-high);line-height:1.5">
                <strong style="font-family:${MONO};font-weight:700">#${_ghEsc(String(promptNum))}</strong>
                ${_ghEsc(description)}
                <span style="color:${GH.textMuted};font-family:${MONO};font-size:10.5px">${_ghEsc(stampText)}</span>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <button type="button" onclick="ghViewLinkedPrompt('${_ghEsc(String(promptNum))}')" style="${corrActionStyle}">
                  <span class="material-symbols-rounded" style="font-size:11px">bolt</span>View Prompt #${_ghEsc(String(promptNum))}
                </button>
                <button type="button" onclick="ghQueueFixPrompt('${_ghEsc(String(issue.projectSlug || ''))}', '${_ghEsc(String(issue.number || ''))}', '${_ghEsc(String(promptNum))}')" style="${corrActionStyle}">
                  <span class="material-symbols-rounded" style="font-size:11px">rocket_launch</span>Queue Fix
                </button>
              </div>
            </div>`;
          }).join('')}
        </div>`
      : '';

    let bodyHtml = '';
    const rawBody = String(issue.body || '').trim();
    if (rawBody) {
      if (typeof marked !== 'undefined' && marked?.parse) {
        try { bodyHtml = marked.parse(rawBody); } catch { bodyHtml = `<pre>${_ghEsc(rawBody)}</pre>`; }
      } else {
        bodyHtml = `<pre>${_ghEsc(rawBody)}</pre>`;
      }
    } else {
      bodyHtml = `<div style="color:rgba(85,67,54,0.45);font-style:italic;font-size:12px">No description</div>`;
    }

    const phase1NoticeHtml = `<div style="margin:12px 14px;padding:10px 12px;background:rgba(245,158,11,0.10);border:1px solid rgba(245,158,11,0.30);border-radius:8px;display:flex;gap:8px;align-items:flex-start">
      <span class="material-symbols-rounded" style="font-size:14px;color:var(--theme-longtail-52973211fe);margin-top:1px">info</span>
      <div style="font-size:11.5px;color:#8a5500;line-height:1.45">
        Write actions (comments, labels, close) coming in Phase 2.
        ${issueUrl ? `Use <a href="javascript:void(0)" onclick="_ghOpenExternal('${_ghEsc(issueUrl)}')" style="color:#8a5500;font-weight:700;text-decoration:underline">Open in GitHub →</a>` : ''}
      </div>
    </div>`;

    return `<div id="gh-detail-sheet" style="position:absolute;inset:0;background:#fbf9f4;display:flex;flex-direction:column;z-index:5">
      <div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid rgba(219,194,176,0.25);flex-shrink:0">
        <button onclick="ghCloseDetail()" title="Back" aria-label="Back"
          style="display:flex;align-items:center;gap:4px;background:none;border:none;color:rgba(85,67,54,0.7);cursor:pointer;font-size:12px;font-weight:600;padding:4px 6px;border-radius:4px"
          onmouseenter="this.style.background='rgba(219,194,176,0.3)';this.style.color='#1b1c19'"
          onmouseleave="this.style.background='none';this.style.color='rgba(85,67,54,0.7)'">
          <span class="material-symbols-rounded" style="font-size:15px">arrow_back</span>Back
        </button>
        ${stateBadge}
        <span style="font-family:'Geist Mono',ui-monospace,monospace;font-size:11px;font-weight:600;color:rgba(85,67,54,0.7)">#${_ghEsc(String(issue.number))}</span>
        <span style="font-size:13px;font-weight:700;color:#1b1c19;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_ghEsc(issue.title || '')}</span>
        ${issueUrl ? `<button onclick="_ghOpenExternal('${_ghEsc(issueUrl)}')" title="Open issue in GitHub" aria-label="Open issue in GitHub"
          style="display:flex;align-items:center;gap:3px;background:none;border:1px solid rgba(85,67,54,0.25);border-radius:4px;color:rgba(85,67,54,0.75);cursor:pointer;font-size:11px;font-weight:600;padding:3px 8px"
          onmouseenter="this.style.background='rgba(219,194,176,0.3)';this.style.color='#1b1c19'"
          onmouseleave="this.style.background='none';this.style.color='rgba(85,67,54,0.75)'">
          Open in GitHub <span class="material-symbols-rounded" style="font-size:13px">north_east</span>
        </button>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:8px;padding:10px 14px;flex-wrap:wrap;flex-shrink:0">
        ${labelsHtml}
        <span style="display:inline-flex;align-items:center;gap:5px">${assigneesHtml}${apolloHtml ? ' ' + apolloHtml : ''}</span>
        <span style="flex:1"></span>
        <span style="font-size:11px;color:rgba(85,67,54,0.5);font-family:'Geist Mono',ui-monospace,monospace">created ${_ghEsc(_ghFmtDate(issue.createdAt))}</span>
      </div>
      ${corrHtml}
      <div class="gh-detail-body custom-scrollbar" style="flex:1;overflow-y:auto;padding:14px 18px;font-size:13px;line-height:1.55;color:#1b1c19">
        ${bodyHtml}
      </div>
      ${phase1NoticeHtml}
    </div>`;
  }

  function ghOpenDetail(issueNumber, projectSlug) {
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.openDetailNumber = issueNumber;
    ghState.ui.openDetailProject = projectSlug;
    const issue = ghState.issues.find(i => i.number === issueNumber && i.projectSlug === projectSlug);
    if (!issue) return;
    const correlations = _ghCorrelationsForIssue(issue);
    const body = _ghBodyEl();
    if (!body) return;
    const existing = document.getElementById('gh-detail-sheet');
    if (existing) existing.remove();
    body.insertAdjacentHTML('beforeend', ghDetailSheetHtml(issue, correlations));
  }
  g.ghOpenDetail = ghOpenDetail;

  function ghCloseDetail() {
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.openDetailNumber = null;
    ghState.ui.openDetailProject = null;
    const existing = document.getElementById('gh-detail-sheet');
    if (existing) existing.remove();
  }
  g.ghCloseDetail = ghCloseDetail;

  function ghSwitchStateTab(tab) {
    if (!['all', 'open', 'linked'].includes(tab)) return;
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.stateTab = tab;
    _ghClearNotificationBadge();
    ghRender();
  }
  g.ghSwitchStateTab = ghSwitchStateTab;

  function ghSetWhen(when) {
    if (!['today', 'week', 'all'].includes(when)) return;
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.when = when;
    ghRender();
  }
  g.ghSetWhen = ghSetWhen;

  function ghHandleSegmentKey(event, type, value) {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    if (type === 'when') ghSetWhen(value);
    else if (type === 'show' || type === 'state-tab') ghSwitchStateTab(value);
  }
  g.ghHandleSegmentKey = ghHandleSegmentKey;

  function ghToggleNotificationRules() {
    ghState.ui.notificationRulesOpen = !ghState.ui.notificationRulesOpen;
    ghRender();
  }
  g.ghToggleNotificationRules = ghToggleNotificationRules;

  function _ghBindFooterControls() {
    const panel = _ghBodyEl();
    if (!panel) return;
    panel.querySelectorAll('[data-gh-segment]').forEach(btn => {
      btn.addEventListener('click', () => {
        const type = btn.getAttribute('data-gh-segment');
        const value = btn.getAttribute('data-gh-value');
        if (type === 'when') ghSetWhen(value);
        else if (type === 'show') ghSwitchStateTab(value);
      });
      btn.addEventListener('keydown', event => {
        ghHandleSegmentKey(event, btn.getAttribute('data-gh-segment'), btn.getAttribute('data-gh-value'));
      });
    });
    panel.querySelectorAll('[data-gh-state-tab]').forEach(btn => {
      btn.addEventListener('click', () => ghSwitchStateTab(btn.getAttribute('data-gh-state-tab')));
      btn.addEventListener('keydown', event => ghHandleSegmentKey(event, 'state-tab', btn.getAttribute('data-gh-state-tab')));
    });
    const tune = document.getElementById('gh-notification-rules-btn');
    if (tune) {
      tune.addEventListener('click', ghToggleNotificationRules);
      tune.addEventListener('keydown', event => ghHandleSegmentKey(event, 'tune', ''));
    }
  }

  function ghViewLinkedPrompt(promptNumber) {
    _ghShowTransientBanner('info', `Prompt #${promptNumber} is linked to this issue.`);
  }
  g.ghViewLinkedPrompt = ghViewLinkedPrompt;

  function ghQueueFixPrompt(projectSlug, issueNumber, promptNumber) {
    _ghShowTransientBanner('info', `Queue fix draft requested for ${projectSlug || 'project'} issue #${issueNumber} from prompt #${promptNumber}.`);
  }
  g.ghQueueFixPrompt = ghQueueFixPrompt;

  function ghSwitchScope(scope) {
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.projectScope = scope;
    ghRender();
  }
  g.ghSwitchScope = ghSwitchScope;

  // ── Header scope dropdown ─────────────────────────────────────────────────
  function _ghScopeMenuOutside(e) {
    const menu = document.getElementById('gh-scope-menu');
    if (menu && !menu.contains(e.target)) {
      menu.remove();
      document.removeEventListener('click', _ghScopeMenuOutside);
    }
  }

  function ghToggleScopeMenu(event) {
    if (event) event.stopPropagation();
    const existing = document.getElementById('gh-scope-menu');
    if (existing) {
      existing.remove();
      document.removeEventListener('click', _ghScopeMenuOutside);
      return;
    }
    const btn = (event && event.currentTarget) ? event.currentTarget : null;
    const slugs = _ghProjectsWithGithub();
    const item = (id, lbl, dot) => {
      const active = ghState.ui.projectScope === id;
      return `<button onclick="ghSwitchScope('${_ghEsc(id)}');ghToggleScopeMenu()" role="menuitem"
        style="display:flex;align-items:center;gap:7px;width:100%;text-align:left;background:${active ? GH.surfaceLo : 'transparent'};border:none;cursor:pointer;padding:6px 10px;font-size:12px;font-weight:${active ? 600 : 500};color:${GH.textHi};font-family:${SANS};border-radius:5px">
        <span style="width:7px;height:7px;border-radius:999px;background:${dot}"></span>${_ghEsc(lbl)}</button>`;
    };
    const items = [item('all', 'All Projects', GH.amber)]
      .concat(slugs.map(s => item(s, _ghProjectLabel(s), (typeof projColor === 'function') ? projColor(s) : GH.textMuted)))
      .join('');
    const menu = document.createElement('div');
    menu.id = 'gh-scope-menu';
    menu.setAttribute('role', 'menu');
    menu.style.cssText = `position:absolute;z-index:30;margin-top:4px;min-width:170px;background:${GH.surface};border:1px solid ${GH.border};border-radius:8px;box-shadow:0 6px 20px rgba(60,40,15,0.18);padding:4px`;
    menu.innerHTML = items;
    const panel = _ghPanelEl() || document.body;
    try { if (getComputedStyle(panel).position === 'static') panel.style.position = 'relative'; } catch (_e) { /* noop */ }
    if (btn && panel.getBoundingClientRect) {
      const r = btn.getBoundingClientRect();
      const pr = panel.getBoundingClientRect();
      menu.style.left = (r.left - pr.left) + 'px';
      menu.style.top = (r.bottom - pr.top) + 'px';
    } else {
      menu.style.left = '14px';
      menu.style.top = '46px';
    }
    panel.appendChild(menu);
    setTimeout(() => document.addEventListener('click', _ghScopeMenuOutside), 0);
  }
  g.ghToggleScopeMenu = ghToggleScopeMenu;

  // ── Header search ─────────────────────────────────────────────────────────
  function _ghSearchBarHtml() {
    if (!ghState.ui.searchOpen) return '';
    return `<div style="display:flex;align-items:center;gap:8px;padding:8px 14px;background:${GH.bg};border-bottom:1px solid ${GH.border};flex-shrink:0">
      <span class="material-symbols-rounded" style="font-size:15px;color:${GH.textMuted}">search</span>
      <input id="gh-search-input" type="text" value="${_ghEsc(ghState.ui.searchQuery)}" oninput="ghSetSearch(this.value)" placeholder="Filter issues by title, number, or body…"
        style="flex:1;border:none;background:transparent;outline:none;font-size:12px;color:${GH.textHi};font-family:${SANS}" />
      <button onclick="ghToggleSearch()" title="Close search" aria-label="Close search" style="${_ghIconBtnStyle()};width:20px;height:20px">
        <span class="material-symbols-rounded" style="font-size:13px">close</span></button>
    </div>`;
  }

  function ghToggleSearch() {
    ghState.ui.notificationRulesOpen = false;
    ghState.ui.searchOpen = !ghState.ui.searchOpen;
    if (!ghState.ui.searchOpen) ghState.ui.searchQuery = '';
    ghRender();
    if (ghState.ui.searchOpen) {
      const el = document.getElementById('gh-search-input');
      if (el) el.focus();
    }
  }
  g.ghToggleSearch = ghToggleSearch;

  function ghSetSearch(v) {
    ghState.ui.searchQuery = String(v || '');
    // Re-render only the list so the input keeps focus while typing.
    const listEl = document.getElementById('gh-issue-list');
    if (listEl) listEl.innerHTML = ghIssueListHtml();
  }
  g.ghSetSearch = ghSetSearch;

  async function ghStartGithubConnect() {
    if (ghState.connectingGithub) return;
    ghState.connectingGithub = true;
    ghState.githubConnectError = '';
    ghRender();
    try {
      const r = await fetch('/api/github/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'repo' }),
      });
      if (!r.ok) throw new Error('Could not start GitHub authorization');
    } catch {
      ghState.connectingGithub = false;
      ghState.githubConnectError = 'Could not start GitHub authorization';
      ghRender();
    }
  }
  g.ghStartGithubConnect = ghStartGithubConnect;

  async function ghRefresh(scope) {
    if (ghState.refreshing || !_ghBodyEl()?.isConnected) return;
    const load = _ghBeginLoad();
    ghState.refreshing = true;
    ghRender();
    const targets = (scope && scope !== 'all') ? [scope] : _ghProjectsWithGithub();
    if (!targets.length) {
      ghState.refreshing = false;
      _ghShowTransientBanner('error', 'No projects with GitHub repos configured.');
      ghRender();
      return;
    }
    const controller = new AbortController();
    const abortSync = () => controller.abort();
    load.signal?.addEventListener('abort', abortSync, { once: true });
    const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
    let failed = false;
    try {
      await Promise.all(targets.map(async slug => {
        try {
          const r = await fetch(`/api/github-issues/sync/${encodeURIComponent(slug)}`, {
            method: 'POST',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
          });
          const data = await r.json().catch(() => ({}));
          if (!_ghLoadIsCurrent(load)) return;
          if (data?.needsReconnect === true || data?.error === 'github_reconnect_required') {
            ghState.needsReconnect = true;
            failed = true;
          } else if (!r.ok || data?.ok === false) failed = true;
        } catch { failed = true; }
      }));
    } finally {
      clearTimeout(timer);
      load.signal?.removeEventListener('abort', abortSync);
    }
    if (!_ghLoadIsCurrent(load)) return;
    ghState.refreshing = false;
    await _ghFetchAll(load);
    if (!_ghLoadIsCurrent(load)) return;
    ghRender();
    if (failed || controller.signal.aborted) {
      _ghShowTransientBanner('error', 'Sync failed — showing cached data');
    }
  }
  g.ghRefresh = ghRefresh;

  function _ghShowTransientBanner(type, message) {
    const host = document.getElementById('gh-transient-banner');
    if (!host) return;
    host.innerHTML = _ghBanner(type, message);
    if (_ghBannerTimer) clearTimeout(_ghBannerTimer);
    _ghBannerTimer = setTimeout(() => { host.innerHTML = ''; }, 5000);
  }

  async function ghDismissCorrelation(id) {
    try {
      const r = await fetch('/api/github-issues/correlations/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = await r.json().catch(() => ({}));
      if (data?.ok) {
        ghState.correlations = ghState.correlations.filter(c => String(c.id) !== String(id));
        ghRender();
      } else {
        _ghShowTransientBanner('warn', 'Could not dismiss correlation.');
      }
    } catch {
      _ghShowTransientBanner('warn', 'Could not dismiss correlation.');
    }
  }
  g.ghDismissCorrelation = ghDismissCorrelation;

  // ── Render orchestration ─────────────────────────────────────────────────
  function _ghNotificationRulesNoticeHtml() {
    if (!ghState.ui.notificationRulesOpen) return '';
    return _ghBanner('info', 'Notification rules show issues assigned to Apollo, issue mentions in prompts, and live GitHub delivery status.');
  }

  function _ghStatusNoticeHtml() {
    if (ghState.needsReconnect) {
      return `<div role="status" style="display:flex;align-items:center;gap:8px;margin:8px 14px 0;padding:8px 10px;background:rgba(178,58,58,0.10);color:var(--parchment-red);border:1px solid var(--parchment-red);border-radius:8px;font-size:11.5px;font-weight:600;line-height:1.35">
        <span class="material-symbols-rounded" style="font-size:15px;font-variation-settings:'FILL' 1">link_off</span>
        <span>Your GitHub connection expired. Reconnect GitHub in Settings → Integrations.</span>
        <button type="button" onclick="openSettingsIntegrations()" style="margin-left:auto;border:0;border-radius:6px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer">Open Integrations</button>
      </div>`;
    }
    if (ghState.panelStatus === 'unreachable') {
      return _ghBanner('error', 'GitHub unreachable — showing cached data');
    }
    const slugs = Object.keys(ghState.connections);
    if (!slugs.length) return '';
    const rateLimited = slugs
      .map(s => ghState.connections[s])
      .find(c => c && c.status === 'rate-limited');
    if (rateLimited) {
      const reset = rateLimited.resetAt ? new Date(rateLimited.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'soon';
      return _ghBanner('warn', `GitHub rate limited — updates paused until ${reset}`);
    }
    const status = _ghAggregateConnectionStatus();
    if (status === 'polling') {
      return _ghBanner('warn', `Live updates paused — polling every ${POLL_DEFAULT_SECONDS}s`);
    }
    return '';
  }

  function _ghNoTokenStateHtml() {
    const action = ghState.connectingGithub
      ? `<button type="button" disabled aria-busy="true" style="display:inline-flex;align-items:center;gap:8px;padding:6px 14px;background:#8d4b00;color:#fff;border:none;border-radius:6px;font-size:12px;font-weight:700;cursor:wait;opacity:0.9">
          <span class="material-symbols-rounded" style="font-size:15px;animation:gh-spin 0.9s linear infinite">progress_activity</span>
          Opening GitHub in your browser…
        </button>`
      : `<button type="button" onclick="ghStartGithubConnect && ghStartGithubConnect()" style="display:inline-flex;align-items:center;gap:4px;padding:6px 14px;background:#8d4b00;color:#fff;border:none;border-radius:6px;font-size:12px;font-weight:700;cursor:pointer">Connect GitHub <span style="font-size:13px">→</span></button>`;
    const banner = ghState.githubConnectError
      ? _ghBanner('error', ghState.githubConnectError)
      : '';
    return (typeof emptyStateHtml === 'function')
      ? `${banner}${emptyStateHtml('adjust', 'Not connected to GitHub', 'Connect to see issues alongside your prompts.', action)}`
      : '';
  }

  function _ghHasAnyGithubConfig() {
    return _ghProjectsWithGithub().length > 0;
  }

  function ghRender() {
    const body = _ghBodyEl();
    if (!body) return;

    if (ghState.panelStatus === 'loading' && !ghState.issues.length) {
      body.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;padding:40px;color:rgba(85,67,54,0.5);font-size:12px;gap:6px">
        <span class="material-symbols-rounded" style="font-size:16px;animation:gh-spin 1s linear infinite">progress_activity</span>Loading issues…
      </div>`;
      return;
    }

    if (ghState.panelStatus === 'unreachable' && !ghState.issues.length && !_ghHasAnyGithubConfig()) {
      body.innerHTML = _ghNoTokenStateHtml();
      return;
    }

    body.innerHTML = `
      <div id="gh-transient-banner" style="flex-shrink:0"></div>
      ${_ghStatusNoticeHtml()}
      ${_ghNotificationRulesNoticeHtml()}
      ${ghHeaderHtml()}
      ${ghStateTabsHtml()}
      ${_ghSearchBarHtml()}
      <div class="custom-scrollbar" style="flex:1;overflow-y:auto;min-height:0;padding:4px 12px 12px;background:${GH.bg}">
        <div id="gh-issue-list">${ghIssueListHtml()}</div>
      </div>
      ${ghFooterHtml()}
    `;
    _ghBindFooterControls();

    // Re-open the detail sheet if one was active before re-render.
    if (ghState.ui.openDetailNumber != null && ghState.ui.openDetailProject) {
      const issue = ghState.issues.find(
        i => i.number === ghState.ui.openDetailNumber && i.projectSlug === ghState.ui.openDetailProject,
      );
      if (issue) {
        const correlations = _ghCorrelationsForIssue(issue);
        body.insertAdjacentHTML('beforeend', ghDetailSheetHtml(issue, correlations));
      } else {
        ghState.ui.openDetailNumber = null;
        ghState.ui.openDetailProject = null;
      }
    }
  }
  g.ghRender = ghRender;

  // Spinner keyframes for refresh button + loading indicator.
  (function _injectGhAnim() {
    if (document.getElementById('gh-issues-anim')) return;
    const style = document.createElement('style');
    style.id = 'gh-issues-anim';
    style.textContent = `@keyframes gh-spin { from { transform: rotate(0) } to { transform: rotate(360deg) } }
      @keyframes gh-live-pulse { 0% { box-shadow: 0 0 0 0 rgba(58,135,88,0.45) } 70% { box-shadow: 0 0 0 6px rgba(58,135,88,0) } 100% { box-shadow: 0 0 0 0 rgba(58,135,88,0) } }
      #rp-btn-github-issues.active .gh-issues-icon { font-variation-settings: 'FILL' 1 }
      .gh-detail-body pre, .gh-detail-body code { background: rgba(219,194,176,0.18); border-radius: 4px; padding: 1px 5px; font-family: 'Geist Mono', ui-monospace, monospace; font-size: 12px }
      .gh-detail-body pre { padding: 10px 12px; overflow-x: auto }
      .gh-detail-body p { margin: 0 0 10px }
      .gh-detail-body h1, .gh-detail-body h2, .gh-detail-body h3 { font-weight: 700; margin: 14px 0 8px }
      .gh-detail-body ul, .gh-detail-body ol { padding-left: 22px; margin: 0 0 10px }`;
    document.head.appendChild(style);
  })();
})(window);
