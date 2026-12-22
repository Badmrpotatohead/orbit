// Auto-extracted from src/dashboard.html (Orbit #847)
// Coordinator panel + coordinator-mode UI: panel rendering, phase diagram, gate 1/2,
// subtask cards, merge logic, cancel/dismiss, create-modal, acknowledgement overlays.
// These are classic <script> function declarations — they share the document's
// script-level scope with the inline <script> in dashboard.html, so references to
// state, helpers, etc. resolve at call time.

const COORD_POLL_OFFSET_MS = Number(window.POLL_OFFSET_COORD ?? 2000);
// Streams can include terminal cursor/OSC control sequences. The dashboard is
// plain text, so strip controls instead of displaying TUI chatter verbatim.
function _coordStripAnsi(value) {
  return String(value ?? '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-_]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

async function coordSubtaskRetry(coordId, subtaskId) {
  const res = await fetch(`/coordinators/${coordId}/subtasks/${subtaskId}/retry`, { method: 'POST' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    showToast(`Retry failed: ${err.error || res.statusText}`, 'error');
    return;
  }
  showToast('Subtask re-queued.', 'success');
  loadCoordSubtasks(coordId);
  loadCoordinatorData();
}

async function coordSubtaskSkip(coordId, subtaskId) {
  const res = await fetch(`/coordinators/${coordId}/subtasks/${subtaskId}/skip`, { method: 'POST' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    showToast(`Skip failed: ${err.error || res.statusText}`, 'error');
    return;
  }
  showToast('Subtask skipped.', 'success');
  loadCoordSubtasks(coordId);
}

async function coordRetryAllFailed(coordId) {
  const res = await fetch(`/coordinators/${coordId}/retry-failed`, { method: 'POST' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    showToast(`Retry failed: ${err.error || res.statusText}`, 'error');
    return;
  }
  const data = await res.json().catch(() => ({}));
  showToast(`Re-queued ${data.retriedCount || 0} subtask(s).`, 'success');
  loadCoordSubtasks(coordId);
  loadCoordinatorData();
}

async function coordSkipAllFailed(coordId) {
  if (!confirm('Skip all failed/timed-out subtasks?')) return;
  const res = await fetch(`/coordinators/${coordId}/skip-failed`, { method: 'POST' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    showToast(`Skip failed: ${err.error || res.statusText}`, 'error');
    return;
  }
  const data = await res.json().catch(() => ({}));
  showToast(`Skipped ${data.skippedCount || 0} subtask(s).`, 'success');
  loadCoordSubtasks(coordId);
}

// ══════════════════════════════════════════════════════════════
// Coordinator Panel — Job List (#569a)
// ══════════════════════════════════════════════════════════════

let _coordPanelData = [];
let _coordCompletedCollapsed = true;
let _coordPanelSelectedProject = localStorage.getItem('coordPanelSelectedProject') || 'all';

// #2735: localStorage-backed set of coordinator IDs the user has explicitly dismissed.
// Prevents cancelled/failed/decompose_failed jobs from reappearing after restart.
const _coordDismissedIds = new Set(
  JSON.parse(localStorage.getItem('orbit_coord_dismissed_ids') || '[]')
);
function _coordPersistDismissed(id) {
  _coordDismissedIds.add(Number(id));
  localStorage.setItem('orbit_coord_dismissed_ids', JSON.stringify([..._coordDismissedIds]));
}
function _coordDismiss(coordId) {
  _coordPersistDismissed(coordId);
  _coordPanelData = _coordPanelData.filter(c => c.id !== coordId);
  coordPanelRender();
}

// startCoordPanelPolling/stopCoordPanelPolling deleted (perf recovery Lane E):
// defined-but-never-called dead code holding a live 5s /coordinators poll
// trap. coordPanelRefresh is event-driven — SSE handlers and post-action
// refreshes call it directly.

async function coordPanelRefresh() {
  // Show skeleton on first open when list is empty
  if (_coordPanelData.length === 0) {
    const container = document.getElementById('coord-panel-list');
    if (container && !container.innerHTML.trim()) {
      container.innerHTML = `<div style="padding:8px">${Array.from({length: 3}, () => `<div style="padding:10px 12px;border-radius:8px;background:var(--theme-longtail-106d9450a7);border:1px solid var(--theme-longtail-46728dc6cd);margin-bottom:8px">
        <div class="skeleton-line" style="height:13px;width:55%;margin-bottom:9px"></div>
        <div class="skeleton-line" style="height:11px;width:80%;margin-bottom:6px"></div>
        <div class="skeleton-line" style="height:11px;width:65%"></div>
      </div>`).join('')}</div>`;
    }
  }
  // #2735: cancelled excluded — terminal state, should not reappear after restart.
  const data = await safeFetch('/coordinators?statuses=pending_gate1,approved_gate1,executing,running,pending_gate2,pending_gate2_with_failures,blocked_by_failed_subtask,failed,merged');
  if (!data) return;
  _coordPanelData = (Array.isArray(data) ? data : []).filter(c => !_coordDismissedIds.has(c.id));
  // Enrich running/executing coordinators with subtask counts
  const runningIds = _coordPanelData.filter(c =>
    ['approved_gate1', 'executing', 'executing_starting', 'running'].includes(c.status)
  ).map(c => c.id);
  if (runningIds.length > 0) {
    const details = await Promise.all(runningIds.map(id => safeFetch(`/coordinators/${id}`)));
    for (let i = 0; i < runningIds.length; i++) {
      if (!details[i] || !details[i].subtasks) continue;
      const coord = _coordPanelData.find(c => c.id === runningIds[i]);
      if (coord) {
        const subs = details[i].subtasks;
        coord._subtaskTotal = subs.length;
        coord._subtaskComplete = subs.filter(s => s.status === 'completed').length;
      }
    }
  }
  // Also enrich failed coordinators
  const failedIds = _coordPanelData.filter(c => c.status === 'failed').map(c => c.id);
  if (failedIds.length > 0) {
    const details = await Promise.all(failedIds.map(id => safeFetch(`/coordinators/${id}`)));
    for (let i = 0; i < failedIds.length; i++) {
      if (!details[i] || !details[i].subtasks) continue;
      const coord = _coordPanelData.find(c => c.id === failedIds[i]);
      if (coord) {
        coord._subtaskFailed = details[i].subtasks.filter(s => s.status === 'failed' || s.status === 'timeout' || s.status === 'paused_input').length;
      }
    }
  }
  coordPanelRender();
  if (typeof _coordModeCheckForGateChanges === 'function') _coordModeCheckForGateChanges(_coordPanelData);
}

function _coordPanelStatusInfo(status) {
  // Map DB statuses to user-friendly display
  switch (status) {
    case 'pending_gate1':
      return { label: 'Needs Your Review', subtitle: 'Waiting for you to approve the plan', dotClass: 'amber', color: '#f59e0b' };
    case 'executing_starting':
      return { label: 'Starting…', subtitle: 'Phase 1 is being queued', dotClass: 'blue', color: '#3B82F6' };
    case 'approved_gate1':
    case 'executing':
    case 'running':
      return { label: 'Running', subtitle: null, dotClass: 'blue', color: '#3B82F6' };
    case 'pending_gate2':
      return { label: 'Ready to Merge', subtitle: 'All done — waiting for you to merge', dotClass: 'green', color: '#22c55e' };
    case 'pending_gate2_with_failures':
      return { label: 'Ready to Merge', subtitle: 'Some subtasks failed — waiting for you to merge', dotClass: 'green', color: '#22c55e' };
    case 'blocked_by_failed_subtask':
      return { label: 'Blocked', subtitle: 'A required subtask failed — retry the phase to continue', dotClass: 'red', color: (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? 'var(--theme-longtail-a293054a1e)') };
    case 'merged':
      return { label: 'Merged', subtitle: null, dotClass: 'gray', color: (globalThis.orbitThemeColor?.('--theme-longtail-23be5af369') ?? 'var(--theme-longtail-23be5af369)') };
    case 'cancelled':
      return { label: 'Cancelled', subtitle: 'You cancelled this job', dotClass: 'gray', color: (globalThis.orbitThemeColor?.('--theme-longtail-23be5af369') ?? 'var(--theme-longtail-23be5af369)') };
    case 'failed':
      return { label: 'Failed', subtitle: null, dotClass: 'red', color: (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? 'var(--theme-longtail-a293054a1e)') };
    default:
      return { label: status || 'Unknown', subtitle: '', dotClass: 'gray', color: (globalThis.orbitThemeColor?.('--theme-longtail-23be5af369') ?? 'var(--theme-longtail-23be5af369)') };
  }
}

function _coordPanelTimeAgo(dateStr) {
  if (!dateStr) return '';
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + ' min ago';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + (hrs === 1 ? ' hour ago' : ' hours ago');
  const days = Math.floor(hrs / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}

// Track which coordinator detail is open (null = showing list)
let _coordDetailOpenId = null;
let _coordDetailData = null;

function _coordBuildJobRow(coord) {
  const info = _coordPanelStatusInfo(coord.status);
  let subtitle = info.subtitle || '';

  // Build dynamic subtitles for Running and Failed statuses
  if (coord.status === 'approved_gate1' || coord.status === 'executing' || coord.status === 'running') {
    const elapsedMs = coord.started_at ? Date.now() - new Date(coord.started_at).getTime() : 0;
    const elapsedMin = Math.max(1, Math.round(elapsedMs / 60000));
    const countPart = (coord._subtaskTotal > 0) ? `${coord._subtaskComplete} of ${coord._subtaskTotal} subtasks complete` : '';
    subtitle = countPart ? `${countPart} \u00b7 ${elapsedMin} min elapsed` : `${elapsedMin} min elapsed`;
  } else if (coord.status === 'merged') {
    subtitle = 'Merged ' + _coordPanelTimeAgo(coord.updated_at);
  } else if (coord.status === 'cancelled') {
    subtitle = 'Cancelled ' + _coordPanelTimeAgo(coord.updated_at);
  } else if (coord.status === 'failed') {
    const failCount = coord._subtaskFailed || 0;
    subtitle = failCount > 0
      ? `${failCount} subtask${failCount !== 1 ? 's' : ''} failed \u2014 tap to see details`
      : 'Tap to see details';
  }

  // #2735: dismiss button for terminal jobs (failed/merged) — backed by localStorage
  const isDismissible = coord.status === 'failed' || coord.status === 'merged';
  const dismissBtn = isDismissible
    ? `<button onclick="event.stopPropagation();_coordDismiss(${coord.id})" title="Dismiss" style="flex-shrink:0;background:none;border:none;cursor:pointer;padding:2px 4px;color:var(--theme-ink-variant-a35);font-size:13px;line-height:1;border-radius:4px;transition:color 0.15s,background 0.15s" onmouseenter="this.style.color='rgba(var(--md-on-surface-variant),0.75)';this.style.background='rgba(var(--md-on-surface-variant),0.08)'" onmouseleave="this.style.color='rgba(var(--md-on-surface-variant),0.35)';this.style.background='none'"><span class="material-symbols-outlined" style="font-size:14px;vertical-align:middle">close</span></button>`
    : '';

  return `
    <div class="coord-job-row" data-coord-id="${coord.id}" style="display:flex;align-items:center;gap:4px">
      <div style="flex:1;min-width:0;cursor:pointer" onclick="enterCoordinatorMode(${coord.id})">
        <div class="coord-job-row-top">
          <span class="coord-job-dot ${info.dotClass}"></span>
          <span class="coord-job-title">${esc(coord.title)}</span>
          <span class="coord-job-status" style="color:${info.color}">${info.label}</span>
        </div>
        <div class="coord-job-subtitle">${subtitle}</div>
      </div>
      ${dismissBtn}
    </div>`;
}

function _coordSelectProjectTab(project) {
  _coordPanelSelectedProject = project;
  localStorage.setItem('coordPanelSelectedProject', project);
  coordPanelRender();
}

function _coordToggleCompleted() {
  _coordCompletedCollapsed = !_coordCompletedCollapsed;
  coordPanelRender();
}

function _coordToggleCancelled() {
  // #2735: cancelled jobs no longer shown in panel — function kept for safety
  coordPanelRender();
}

function coordPanelRender() {
  const container = document.getElementById('coord-panel-list');
  if (!container) return;

  // Update coordinator sidebar badge for jobs needing attention
  const _coordSidebarBadge = document.getElementById('rp-coordinator-badge');
  if (_coordSidebarBadge) {
    const _needsAttentionCount = _coordPanelData.filter(c => c.status === 'pending_gate1' || c.status === 'pending_gate2' || c.status === 'pending_gate2_with_failures' || c.status === 'blocked_by_failed_subtask').length;
    if (_needsAttentionCount > 0) {
      _coordSidebarBadge.textContent = _needsAttentionCount;
      _coordSidebarBadge.style.display = 'block';
    } else {
      _coordSidebarBadge.style.display = 'none';
    }
  }
  if (typeof _coordModeSyncTabs === 'function') _coordModeSyncTabs();

  // If a detail view is open, re-render it (data may have refreshed)
  if (_coordDetailOpenId !== null) {
    const fresh = _coordPanelData.find(c => c.id === _coordDetailOpenId);
    if (fresh) {
      _coordDetailRenderView(container, _coordDetailOpenId);
    } else {
      _coordDetailOpenId = null;
      _coordDetailData = null;
    }
  }

  if (_coordDetailOpenId !== null) return;

  // Build project tab strip
  const projects = [...new Set(_coordPanelData.map(c => c.project).filter(Boolean))].sort();
  const tabContainer = document.getElementById('coord-panel-tabs');
  if (projects.length > 1) {
    if (_coordPanelSelectedProject !== 'all' && !projects.includes(_coordPanelSelectedProject)) {
      _coordPanelSelectedProject = 'all';
      localStorage.setItem('coordPanelSelectedProject', 'all');
    }
    let tabHtml = `<div class="coord-tab${_coordPanelSelectedProject === 'all' ? ' active' : ''}" onclick="_coordSelectProjectTab('all')">All</div>`;
    for (const p of projects) {
      const color = typeof getProjectColorHex === 'function' ? getProjectColorHex(p) : (globalThis.orbitThemeColor?.('--theme-longtail-dec382a342') ?? 'var(--theme-longtail-dec382a342)');
      const active = _coordPanelSelectedProject === p ? ' active' : '';
      const displayName = p.length > 12 ? p.slice(0, 11) + '…' : p;
      tabHtml += `<div class="coord-tab${active}" onclick="_coordSelectProjectTab('${p.replace(/'/g, "\\'")}')"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${color};margin-right:5px;flex-shrink:0"></span>${esc(displayName)}</div>`;
    }
    if (tabContainer) {
      tabContainer.innerHTML = tabHtml;
      tabContainer.style.display = 'flex';
    }
  } else if (tabContainer) {
    tabContainer.innerHTML = '';
    tabContainer.style.display = 'none';
  }

  // Filter data by selected project
  const filtered = _coordPanelSelectedProject === 'all'
    ? _coordPanelData
    : _coordPanelData.filter(c => c.project === _coordPanelSelectedProject);

  // Group jobs by category, newest first within each group
  const ACTIVE_STATUSES = ['pending_gate1', 'approved_gate1', 'executing', 'executing_starting', 'running', 'pending_gate2', 'pending_gate2_with_failures', 'blocked_by_failed_subtask', 'failed'];
  const newestFirst = (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0);
  const newestFirstByUpdated = (a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0);

  const activeJobs    = filtered.filter(c => ACTIVE_STATUSES.includes(c.status)).sort(newestFirst);
  const completedJobs = filtered.filter(c => c.status === 'merged').sort(newestFirstByUpdated);
  // #2735: cancelled jobs are terminal and excluded from the panel query — no section needed.

  const totalJobs = activeJobs.length + completedJobs.length;

  // Full empty state (nothing at all)
  if (totalJobs === 0) {
    container.innerHTML = `
      <div class="coord-panel-empty">
        <span class="material-symbols-outlined">account_tree</span>
        <div>
          <strong style="display:block;margin-bottom:4px;color:var(--theme-ink-a60)">No coordinator jobs yet.</strong>
          Coordinator jobs run multiple prompts in parallel
          across a feature, then merge everything when done.<br><br>
          Start one by asking Claude to use <code style="font-size:11px;background:var(--theme-longtail-4dcff3b194);padding:1px 5px;border-radius:4px;color:var(--theme-longtail-26fb22bc97)">orbit_decompose</code>
          in the Orbit Chat panel.
        </div>
      </div>`;
    return;
  }

  let html = '';

  // Active jobs section (or empty-active message)
  if (activeJobs.length > 0) {
    html += activeJobs.map(coord => _coordBuildJobRow(coord)).join('');
  } else {
    html += `
      <div class="coord-panel-empty" style="padding:12px 14px;margin-bottom:6px">
        <span class="material-symbols-outlined" style="font-size:1.3rem">account_tree</span>
        <div>
          <strong style="display:block;margin-bottom:6px;color:var(--theme-ink-a60)">No active coordinator jobs.</strong>
          <button onclick="_coordShowCreateModal()" style="background:none;border:1px solid var(--theme-longtail-0d332c9053);border-radius:5px;color:var(--theme-longtail-8e1a3019da);padding:3px 10px;cursor:pointer;font-size:11px;font-weight:600;transition:background 0.15s" onmouseenter="this.style.background='rgba(99,102,241,0.1)'" onmouseleave="this.style.background='none'">+ New Job</button>
        </div>
      </div>`;
  }

  // Completed / merged section (collapsed by default)
  if (completedJobs.length > 0) {
    const sectionLabelStyle = 'display:flex;align-items:center;gap:6px;padding:6px 10px 4px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--theme-ink-variant-a45);cursor:pointer;user-select:none;border-top:1px solid rgba(var(--md-outline-variant),0.25);margin-top:4px';
    html += `<div style="${sectionLabelStyle}" onclick="_coordToggleCompleted()">
      <span class="material-symbols-outlined" style="font-size:13px">${_coordCompletedCollapsed ? 'chevron_right' : 'expand_more'}</span>
      Completed (${completedJobs.length})
    </div>`;
    if (!_coordCompletedCollapsed) {
      html += completedJobs.map(coord => _coordBuildJobRow(coord)).join('');
    }
  }

  container.innerHTML = html;
}

// ── Detail View: open ────────────────────────────────────────────────────────
async function coordPanelOpenDetail(coordId) {
  const container = document.getElementById('coord-panel-list');
  if (!container) return;
  _coordDetailOpenId = coordId;

  // Show loading
  container.innerHTML = `<div style="padding:16px;text-align:center">
    <span class="material-symbols-outlined spin" style="font-size:1.2rem;color:var(--theme-ink-variant-a40)">progress_activity</span>
    <div style="font-size:11px;color:var(--theme-ink-variant-a40);margin-top:6px">Loading job details…</div>
  </div>`;

  const data = await safeFetch(`/coordinators/${coordId}`);
  if (!data) {
    container.innerHTML = `<div style="padding:16px">
      <button class="coord-detail-back" onclick="coordPanelBackToList()">
        <span class="material-symbols-outlined">arrow_back</span> Coordinator Jobs
      </button>
      <p style="font-size:11px;color:var(--theme-ink-variant-a50)">Could not load job details.</p>
    </div>`;
    return;
  }
  _coordDetailData = data;
  _coordDetailRenderView(container, coordId);
}

function coordPanelBackToList() {
  _coordDetailOpenId = null;
  _coordDetailData = null;
  coordPanelRender();
}

// ── Detail View: main renderer ───────────────────────────────────────────────
function _coordDetailRenderView(container, coordId) {
  const data = _coordDetailData;
  if (!data) return;

  const info = _coordPanelStatusInfo(data.status);
  const subtasks = data.subtasks || [];

  // Build subtitle
  let subtitle = info.subtitle || '';
  if (['approved_gate1', 'executing', 'running'].includes(data.status)) {
    const elapsedMs = data.started_at ? Date.now() - new Date(data.started_at).getTime() : 0;
    const elapsedMin = Math.max(1, Math.round(elapsedMs / 60000));
    subtitle = `Started ${elapsedMin} minute${elapsedMin !== 1 ? 's' : ''} ago`;
  } else if (data.status === 'merged') {
    subtitle = 'Merged ' + _coordPanelTimeAgo(data.updated_at);
  } else if (data.status === 'failed') {
    const failCount = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout').length;
    subtitle = failCount > 0
      ? `${failCount} subtask${failCount !== 1 ? 's' : ''} failed`
      : 'Job failed';
  }

  // Header
  let html = `
    <div style="padding:12px">
      <button class="coord-detail-back" onclick="coordPanelBackToList()">
        <span class="material-symbols-outlined">arrow_back</span> Coordinator Jobs
      </button>
      <div class="coord-detail-title">${esc(data.title)}</div>
      <div class="coord-detail-status-row">
        <span class="coord-detail-badge ${info.dotClass}">${info.label}</span>
      </div>
      <div class="coord-detail-subtitle">${esc(subtitle)}</div>`;

  // Render body based on status
  const st = data.status;
  if (st === 'pending_gate1') {
    html += _coordDetailGate1(data, subtasks);
  } else if (['approved_gate1', 'executing', 'executing_starting', 'running'].includes(st)) {
    html += _coordDetailRunning(data, subtasks);
  } else if (st === 'pending_gate2' || st === 'pending_gate2_with_failures') {
    html += _coordDetailGate2(data, subtasks);
  } else if (st === 'blocked_by_failed_subtask') {
    html += _coordDetailFailed(data, subtasks);
  } else if (st === 'failed') {
    html += _coordDetailFailed(data, subtasks);
  } else if (st === 'merged') {
    html += _coordDetailMerged(data, subtasks);
  } else if (st === 'cancelled') {
    html += _coordDetailCancelled(data, subtasks);
  }

  html += `</div>`;
  container.innerHTML = html;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function _coordDetailElapsed(startedAt, completedAt) {
  if (!startedAt) return '';
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const ms = end - new Date(startedAt).getTime();
  const mins = Math.max(1, Math.round(ms / 60000));
  return mins + 'm';
}

function _coordDetailPhaseIcon(status) {
  switch (status) {
    case 'completed':    return '<span class="coord-phase-icon" style="color:var(--theme-longtail-c1419dcb4d)">✅</span>';
    case 'running':      return '<span class="coord-phase-icon" style="color:var(--theme-longtail-3e9b5e6a25)">🔄</span>';
    case 'cancel_requested': return '<span class="coord-phase-icon" style="color:var(--theme-longtail-7437b68df4)">⏳</span>';
    case 'canceled-by-parent': return '<span class="coord-phase-icon" style="color:var(--theme-longtail-23be5af369)">🚫</span>';
    case 'orphaned':
    case 'orphaned_discarded':
    case 'failed_to_cancel':
    case 'detachment_failed':
    case 'failed':
    case 'timeout':      return '<span class="coord-phase-icon" style="color:var(--theme-longtail-a293054a1e)">❌</span>';
    case 'skipped':      return '<span class="coord-phase-icon" style="color:var(--theme-longtail-23be5af369)">⏭️</span>';
    case 'paused_input': return '<span class="coord-phase-icon" style="color:var(--theme-longtail-7437b68df4)">⚠️</span>';
    default:             return '<span class="coord-phase-icon" style="color:var(--theme-longtail-23be5af369)">⏳</span>';
  }
}

function _coordDetailSubtaskMeta(sub) {
  if (sub.status === 'completed') {
    const hash = sub.commit_hash ? sub.commit_hash.slice(0, 6) : '';
    const elapsed = _coordDetailElapsed(sub.started_at, sub.completed_at);
    return `<span style="color:var(--theme-longtail-c1419dcb4d)">committed${hash ? ' ' + hash : ''}</span>${elapsed ? '  ' + elapsed : ''}`;
  }
  if (sub.status === 'running') {
    const elapsed = _coordDetailElapsed(sub.started_at, null);
    return `<span style="color:var(--theme-longtail-3e9b5e6a25)">running</span>${elapsed ? '  ' + elapsed + ' elapsed' : ''}`;
  }
  if (sub.status === 'cancel_requested') return '<span style="color:var(--theme-longtail-7437b68df4)">cancel requested by parent</span>';
  if (sub.status === 'canceled-by-parent') return '<span style="color:var(--theme-longtail-23be5af369)">canceled by parent</span>';
  if (sub.status === 'orphaned_discarded') return '<span style="color:var(--theme-longtail-a293054a1e)">output discarded after parent cancellation</span>';
  if (sub.status === 'orphaned' || sub.status === 'failed_to_cancel' || sub.status === 'detachment_failed') {
    const label = sub.status === 'detachment_failed' ? 'detachment failed' : sub.status === 'failed_to_cancel' ? 'failed to cancel' : 'orphaned';
    const msg = sub.error_message ? `<br><span style="color:var(--theme-longtail-98a52e6767);font-size:11px">${sub.error_message.replace(/</g, '&lt;')}</span>` : '';
    return `<span style="color:var(--theme-longtail-a293054a1e)">${label}</span>${msg}`;
  }
  if (sub.status === 'paused_input') {
    const q = sub.error_message ? sub.error_message.slice(0, 80).replace(/</g, '&lt;') : 'Claude asked a question';
    return `<span style="color:var(--theme-longtail-7437b68df4)">waiting for input</span><br><span style="color:var(--theme-longtail-4c423a9dac);font-size:11px">${q}${sub.error_message && sub.error_message.length > 80 ? '…' : ''}</span>`;
  }
  if (sub.status === 'failed' || sub.status === 'timeout') {
    const elapsed = _coordDetailElapsed(sub.started_at, sub.completed_at);
    let errHtml = '';
    if (sub.error_message) {
      const msg = sub.error_message;
      if (msg.length > 100) {
        const short = msg.slice(0, 100).replace(/</g, '&lt;');
        const full = msg.replace(/</g, '&lt;');
        errHtml = `<br><span class="coord-error-preview" style="color:var(--theme-longtail-98a52e6767);font-size:11px;cursor:pointer" onclick="const f=this.nextElementSibling;f.style.display=f.style.display==='none'?'block':'none';this.style.display='none'">${short}…</span><span style="display:none;color:var(--theme-longtail-98a52e6767);font-size:11px;white-space:pre-wrap">${full}</span>`;
      } else {
        errHtml = `<br><span style="color:var(--theme-longtail-98a52e6767);font-size:11px">${msg.replace(/</g, '&lt;')}</span>`;
      }
    }
    return `<span style="color:var(--theme-longtail-a293054a1e)">failed${elapsed ? ' after ' + elapsed : ''}</span>${errHtml}`;
  }
  if (sub.status === 'skipped') return '<span style="color:var(--theme-longtail-23be5af369)">skipped</span>';
  return '<span style="color:var(--theme-longtail-23be5af369)">waiting</span>';
}

function _coordDetailGroupByPhase(subtasks) {
  const phases = new Map();
  for (const sub of subtasks) {
    const p = sub.phase || 1;
    if (!phases.has(p)) phases.set(p, []);
    phases.get(p).push(sub);
  }
  return [...phases.entries()].sort((a, b) => a[0] - b[0]);
}

function _coordDetailPhaseStatus(phaseSubs) {
  const allPending = phaseSubs.every(s => s.status === 'pending');
  if (allPending) return 'waiting';
  const anyRunning = phaseSubs.some(s => s.status === 'running' || s.status === 'cancel_requested');
  if (anyRunning) return 'running';
  const allDone = phaseSubs.every(s => ['completed', 'failed', 'timeout', 'skipped', 'canceled-by-parent', 'orphaned', 'orphaned_discarded', 'failed_to_cancel', 'detachment_failed'].includes(s.status));
  if (allDone) {
    const anyFailed = phaseSubs.some(s => ['failed', 'timeout', 'orphaned', 'failed_to_cancel', 'detachment_failed'].includes(s.status));
    if (anyFailed) return 'failed';
    return 'done';
  }
  return 'mixed';
}

// ── #3913 — Advisor diff (raw decompose → advisor-revised plan) ──────────────
// Parses the coordinator's stored advisor blob and renders the raw→revised diff
// shown in Plan Review before approval, plus the advisor model + cost. Returns ''
// when the advisor was toggled off (no blob) so Plan Review is unchanged.
function _coordParseAdvisor(data) {
  if (!data || data.advisor == null) return null;
  if (typeof data.advisor === 'object') return data.advisor;
  try { return JSON.parse(data.advisor); } catch { return null; }
}

function _coordAdvisorModelLabel(model) {
  if (model === 'gpt-6-luna') return 'GPT-6 Luna';
  if (model === 'gemini-3.1-flash-lite') return 'Gemini 3.1 Flash-Lite';
  if (model === 'deepseek-v4-pro') return 'DeepSeek V4 Pro';
  if (model === 'claude-opus-5') return 'Claude Opus 5';
  if (model === 'claude-opus-4-8') return 'Claude Opus 4.8';
  return model || 'advisor';
}

function _coordAdvisorRoutingLabel(adv) {
  const actual = _coordAdvisorModelLabel(adv.model);
  return adv.requestedModel && adv.model && adv.requestedModel !== adv.model
    ? `Requested ${_coordAdvisorModelLabel(adv.requestedModel)} · Fallback: ${actual}`
    : actual;
}

function _coordAdvisorCostText(adv) {
  const c = (adv && typeof adv.costUSD === 'number') ? adv.costUSD : null;
  if (c == null) return 'cost unavailable';
  if (c < 0.01) return `< $0.01 ($${c.toFixed(4)})`;
  return `$${c.toFixed(4)}`;
}

function _coordAdvisorFieldDiff(raw, rev) {
  const fields = [
    ['Title', (s) => s.title || ''],
    ['Phase', (s) => String(s.phase || 1)],
    ['Complexity', (s) => s.complexity || 'high'],
    ['Model', (s) => s.model || '(tier)'],
    ['Files', (s) => (s.files_touched || []).join(', ') || '(none)'],
    ['Depends on', (s) => (s.depends_on || []).map(n => '#' + (Number(n) + 1)).join(', ') || '(none)'],
    ['Prompt', (s) => (s.prompt || '').trim()],
  ];
  const rows = [];
  for (const [label, get] of fields) {
    const a = raw ? get(raw) : null;
    const b = rev ? get(rev) : null;
    if (a === b) continue;
    rows.push({ label, before: a, after: b });
  }
  return rows;
}

function _coordAdvisorDiffHtml(data) {
  const adv = _coordParseAdvisor(data);
  if (!adv) return '';

  // Advisor ran but did not (or could not) revise — show a quiet note, no diff.
  if (!adv.applied) {
    const reason = adv.error ? esc(adv.error) : 'No revisions made.';
    return `<div style="margin-top:14px;padding:10px 12px;border-radius:10px;background:rgba(var(--md-on-surface),0.03);border:1px solid rgba(var(--md-on-surface),0.08);font-size:12px;color:rgba(var(--md-on-surface-variant),0.75)">
      <span class="material-symbols-outlined" style="font-size:14px;vertical-align:-2px">rate_review</span>
      Advisor${adv.model ? ' (' + esc(_coordAdvisorRoutingLabel(adv)) + ')' : ''} did not revise the plan — ${reason}
    </div>`;
  }

  const raw = adv.raw || {};
  const rawSubs = Array.isArray(raw.subtasks) ? raw.subtasks : [];
  const revSubs = Array.isArray(data.subtasks) ? data.subtasks : [];

  let ctxHtml = '';
  if ((raw.shared_context || '') !== (data.shared_context || '')) {
    ctxHtml = `<div style="margin-top:8px"><div style="font-size:11px;font-weight:700;color:rgba(var(--md-on-surface),0.7);margin-bottom:3px">Shared context</div>
      <div style="font-size:11px;color:var(--theme-longtail-28ad5e3324);text-decoration:line-through;white-space:pre-wrap;opacity:0.75">${esc(raw.shared_context || '(none)')}</div>
      <div style="font-size:11px;color:var(--theme-longtail-33598f25f4);white-space:pre-wrap">${esc(data.shared_context || '(none)')}</div></div>`;
  }

  const n = Math.max(rawSubs.length, revSubs.length);
  let subHtml = '';
  for (let i = 0; i < n; i++) {
    const r = rawSubs[i];
    const v = revSubs[i];
    if (r && !v) { subHtml += `<div style="font-size:12px;color:var(--theme-longtail-28ad5e3324)">− Removed: ${esc(r.title)}</div>`; continue; }
    if (!r && v) { subHtml += `<div style="font-size:12px;color:var(--theme-longtail-33598f25f4)">+ Added: ${esc(v.title)}</div>`; continue; }
    const rows = _coordAdvisorFieldDiff(r, v);
    if (!rows.length) { subHtml += `<div style="font-size:12px;opacity:0.55">= ${esc(v.title)} (unchanged)</div>`; continue; }
    let fieldHtml = '';
    for (const row of rows) {
      const before = (row.before == null ? '(none)' : String(row.before)).slice(0, 240);
      const after = (row.after == null ? '(none)' : String(row.after)).slice(0, 240);
      fieldHtml += `<div style="margin-left:14px;font-size:11px;line-height:1.5"><span style="opacity:0.6">${esc(row.label)}:</span>
        <span style="color:var(--theme-longtail-28ad5e3324);text-decoration:line-through">${esc(before)}</span>
        → <span style="color:var(--theme-longtail-33598f25f4)">${esc(after)}</span></div>`;
    }
    subHtml += `<div style="font-size:12px;color:var(--theme-longtail-40db1339a7)">~ Revised: ${esc(v.title)}</div>${fieldHtml}`;
  }

  const changesHtml = (Array.isArray(adv.changes) && adv.changes.length)
    ? `<ul style="margin:6px 0 0;padding-left:18px;font-size:11px;color:rgba(var(--md-on-surface),0.75)">${adv.changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul>`
    : '';

  return `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:var(--theme-longtail-cf7b2ca6a8);border:1px solid var(--theme-longtail-4548de9fc6)">
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span class="material-symbols-outlined" style="font-size:16px;color:var(--theme-longtail-40db1339a7)">rate_review</span>
      <span style="font-size:12px;font-weight:800;color:rgba(var(--md-on-surface),0.85)">Advisor revised this plan</span>
      <span style="font-size:11px;padding:1px 7px;border-radius:20px;background:var(--theme-longtail-028273b800);color:var(--theme-longtail-40db1339a7);font-weight:700">${esc(_coordAdvisorRoutingLabel(adv))}</span>
      <span style="font-size:11px;color:var(--theme-ink-variant-a70)">${esc(_coordAdvisorCostText(adv))}</span>
    </div>
    ${adv.summary ? `<div style="font-size:12px;color:rgba(var(--md-on-surface),0.8);margin-top:6px">${esc(adv.summary)}</div>` : ''}
    ${changesHtml}
    <div style="margin-top:10px;font-size:11px;font-weight:700;color:var(--theme-ink-a60)">Raw → Revised</div>
    ${ctxHtml}
    <div style="margin-top:4px;display:flex;flex-direction:column;gap:6px">${subHtml}</div>
  </div>`;
}

// ── Gate 1: Needs Your Review ────────────────────────────────────────────────
function _coordDetailGate1(data, subtasks) {
  const phases = _coordDetailGroupByPhase(subtasks);
  const warnings = data.warnings ? (typeof data.warnings === 'string' ? JSON.parse(data.warnings) : data.warnings) : [];

  let html = `
    <p style="font-size:11px;color:var(--theme-ink-a65);margin-top:12px;line-height:1.5">
      This job will run ${subtasks.length} prompt${subtasks.length !== 1 ? 's' : ''} to build this feature.
      Nothing will be merged to your main branch without your approval.
    </p>`;

  // Cost projection (#3996): server-computed from routed model + config.js rates.
  html += _coordDetailCostEstimate(data);

  // #3913 — advisor raw→revised diff (empty when advisor toggled off)
  html += _coordAdvisorDiffHtml(data);

  // Shared context (collapsed)
  if (data.shared_context) {
    html += `
      <button class="coord-detail-ctx-toggle" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display==='none'?'block':'none';this.querySelector('.material-symbols-outlined').style.transform=this.nextElementSibling.style.display==='none'?'':'rotate(90deg)'">
        <span class="material-symbols-outlined">chevron_right</span> Shared Context
      </button>
      <div class="coord-detail-ctx-box">${esc(data.shared_context)}</div>`;
  }

  // Plan
  html += `<div class="coord-detail-section-label">Plan</div>`;
  for (const [phaseNum, phaseSubs] of phases) {
    html += `<div class="coord-phase-label">Phase ${phaseNum}</div>`;
    for (const sub of phaseSubs) {
      const files = sub.files_touched ? (typeof sub.files_touched === 'string' ? JSON.parse(sub.files_touched) : sub.files_touched) : [];
      html += `
        <div class="coord-phase-row">
          <span class="coord-phase-icon" style="color:var(--theme-longtail-23be5af369);font-size:12px">○</span>
          <div class="coord-phase-title">
            <div>${esc(sub.title)}</div>
            ${files.length ? `<div style="font-size:9px;color:var(--theme-ink-variant-a40);margin-top:1px">files: ${esc(files.join(', '))}</div>` : ''}
          </div>
        </div>`;
    }
  }

  // Warnings (Grandma-friendly)
  for (const w of warnings) {
    let msg = w.message || '';
    if (w.type === 'same_file_conflict') {
      // Rewrite to be Grandma-friendly per UX rubric rule 9
      const fileMatch = msg.match(/File "([^"]+)"/);
      const fileName = fileMatch ? fileMatch[1] : 'a shared file';
      msg = `Two prompts both want to edit ${fileName}. They still run at the same time, each in its own copy of the project; Orbit combines their changes when it merges them, and overlapping edits may need a conflict fixed then.`;
    }
    html += `
      <div class="coord-detail-warning">
        <span class="material-symbols-outlined">info</span>
        <span>${esc(msg)}</span>
      </div>`;
  }

  // Action buttons
  html += `
    <div class="coord-detail-actions">
      <button class="coord-detail-btn primary" data-orbit-native-action="prepared-approval" data-orbit-native-kind="coordinator" data-orbit-native-id="${data.id}" onclick="coordDetailApproveGate1(${data.id})">
        <span class="material-symbols-outlined">check</span> Looks Good — Start
      </button>
      <button class="coord-detail-btn danger" onclick="coordDetailCancel(${data.id})">
        Don't Run This
      </button>
    </div>`;

  return html;
}

// ── Running State ────────────────────────────────────────────────────────────
function _coordDetailRunning(data, subtasks) {
  const phases = _coordDetailGroupByPhase(subtasks);

  let html = `<div class="coord-detail-section-label">Phases</div>`;
  for (const [phaseNum, phaseSubs] of phases) {
    html += `<div class="coord-phase-label">Phase ${phaseNum}</div>`;
    const phaseStatus = _coordDetailPhaseStatus(phaseSubs);
    for (const sub of phaseSubs) {
      const icon = _coordDetailPhaseIcon(sub.status);
      const meta = _coordDetailSubtaskMeta(sub);
      html += `
        <div class="coord-phase-row">
          ${icon}
          <span class="coord-phase-title">${esc(sub.title)}</span>
          <span class="coord-phase-meta">${meta}</span>
        </div>`;
      // Show error button for failed subtasks
      if ((sub.status === 'failed' || sub.status === 'timeout') && sub.error_message) {
        html += `
          <div style="padding-left:20px">
            <button class="coord-detail-error-btn" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display==='none'?'block':'none'">View Error</button>
            <div class="coord-detail-error-box">${esc(sub.error_message)}</div>
          </div>`;
      }
    }
    if (phaseStatus === 'waiting' && phaseNum > 1) {
      const prevPhase = phaseNum - 1;
      const prevPhaseSubs = phases.find(([n]) => n === prevPhase);
      const prevFailed = prevPhaseSubs && _coordDetailPhaseStatus(prevPhaseSubs[1]) === 'failed';
      if (prevFailed) {
        html += `<div style="font-size:10px;color:var(--theme-longtail-a293054a1e);font-weight:600;padding-left:20px;padding-bottom:2px">Phase ${prevPhase} failed</div>`;
      } else {
        html += `<div style="font-size:10px;color:var(--theme-ink-variant-a40);padding-left:20px;padding-bottom:2px">waiting for Phase ${prevPhase}</div>`;
      }
    }
    if (phaseStatus === 'failed') {
      html += `<div style="font-size:10px;color:var(--theme-longtail-a293054a1e);font-weight:600;padding-left:20px;padding-bottom:2px">Failed</div>`;
    }
  }

  // Integration check status
  html += _coordDetailQaStatus(data);

  // Check if any subtasks failed mid-run
  const failedSubs = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout');
  html += `<div class="coord-detail-actions">`;
  if (failedSubs.length > 0) {
    html += `
      <button class="coord-detail-btn secondary" onclick="coordDetailRetryFailed(${data.id})">
        <span class="material-symbols-outlined">replay</span> Retry Failed
      </button>
      <button class="coord-detail-btn secondary" onclick="coordDetailSkipFailed(${data.id})">
        Skip Failed and Continue
      </button>`;
  }
  html += `
    <button class="coord-detail-btn danger" onclick="coordDetailStopAll(${data.id})">
      <span class="material-symbols-outlined">stop_circle</span> Stop Everything
    </button>`;

  // Cancel and Force Reset buttons for executing or approved_gate1 states
  if (data.status === 'executing' || data.status === 'approved_gate1') {
    html += `
    <button class="coord-detail-btn danger" onclick="coordDetailCancel(${data.id})" style="margin-top:8px">
      <span class="material-symbols-outlined">cancel</span> Cancel Coordinator
    </button>
    <button class="coord-detail-btn secondary" onclick="coordDetailForceReset(${data.id})" style="margin-top:4px;font-size:11px">
      <span class="material-symbols-outlined" style="font-size:14px">restart_alt</span> Force Reset
    </button>`;
  }

  html += `</div>`;

  return html;
}

// ── Failed State ─────────────────────────────────────────────────────────────
function _coordDetailFailed(data, subtasks) {
  const phases = _coordDetailGroupByPhase(subtasks);
  const failedSubs = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout');

  let html = `<div class="coord-detail-section-label">Phases</div>`;
  for (const [phaseNum, phaseSubs] of phases) {
    html += `<div class="coord-phase-label">Phase ${phaseNum}</div>`;
    for (const sub of phaseSubs) {
      const icon = _coordDetailPhaseIcon(sub.status);
      const meta = _coordDetailSubtaskMeta(sub);
      let waitReason = '';
      if (sub.status === 'pending') {
        // Check if a previous phase has failures
        const prevPhases = [..._coordDetailGroupByPhase(subtasks)].filter(([p]) => p < (sub.phase || 1));
        const prevFailed = prevPhases.some(([, subs]) => subs.some(s => s.status === 'failed' || s.status === 'timeout'));
        if (prevFailed) waitReason = `paused — waiting on Phase ${(sub.phase || 1) - 1}`;
      }
      html += `
        <div class="coord-phase-row">
          ${icon}
          <span class="coord-phase-title">${esc(sub.title)}</span>
          <span class="coord-phase-meta">${waitReason ? `<span style="color:var(--theme-longtail-7437b68df4)">⏸</span> ${waitReason}` : meta}</span>
        </div>`;
      if ((sub.status === 'failed' || sub.status === 'timeout') && sub.error_message) {
        html += `
          <div style="padding-left:20px">
            <button class="coord-detail-error-btn" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display==='none'?'block':'none'">View Error</button>
            <div class="coord-detail-error-box">${esc(sub.error_message)}</div>
          </div>`;
      }
    }
  }

  html += _coordDetailQaStatus(data);

  html += `<div class="coord-detail-actions">`;
  if (failedSubs.length > 0) {
    html += `
      <button class="coord-detail-btn primary" onclick="coordDetailRetryFailed(${data.id})">
        <span class="material-symbols-outlined">replay</span> Retry Failed
      </button>
      <button class="coord-detail-btn secondary" onclick="coordDetailSkipFailed(${data.id})">
        Skip Failed and Continue
      </button>`;
  }
  html += `
    <button class="coord-detail-btn danger" onclick="coordDetailStopAll(${data.id})">
      <span class="material-symbols-outlined">stop_circle</span> Stop Everything
    </button>
    <button class="coord-detail-btn danger" onclick="coordDetailCancelAndRemove(${data.id})" style="margin-top:8px">
      <span class="material-symbols-outlined">cancel</span> Cancel &amp; Remove
    </button>
  </div>`;

  return html;
}

// ── Gate 2: Ready to Merge ───────────────────────────────────────────────────
function _coordDetailGate2(data, subtasks) {
  const hasFailures = data.status === 'pending_gate2_with_failures';
  const failedSubs = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout');

  let html = `
    <p style="font-size:11px;color:var(--theme-ink-a65);margin-top:12px;line-height:1.5">
      ${hasFailures ? 'Some prompts failed, but the rest finished.' : 'All prompts finished.'} Review the changes before merging to your main branch.
    </p>`;

  // Actual cost
  html += _coordDetailCostEstimate(subtasks.length, true);

  // Completed prompts list
  html += `<div class="coord-detail-section-label">Completed Prompts</div>`;
  for (const sub of subtasks) {
    const icon = _coordDetailPhaseIcon(sub.status);
    const hash = sub.commit_hash ? sub.commit_hash.slice(0, 6) : '';
    const qaIcon = sub.qa_status === 'passed' ? '<span style="color:var(--theme-longtail-c1419dcb4d);font-size:10px">Check ✅</span>'
      : sub.qa_status === 'failed' ? '<span style="color:var(--theme-longtail-a293054a1e);font-size:10px">Check ❌</span>'
      : '';
    html += `
      <div class="coord-phase-row">
        ${icon}
        <span class="coord-phase-title">${esc(sub.title)}</span>
        <span class="coord-phase-meta">${sub.status === 'completed' ? `committed ${hash}` : sub.status}${qaIcon ? '  ' + qaIcon : ''}</span>
      </div>`;
    if ((sub.status === 'failed' || sub.status === 'timeout') && sub.error_message) {
      html += `
        <div style="padding-left:20px">
          <button class="coord-detail-error-btn" onclick="this.nextElementSibling.style.display=this.nextElementSibling.style.display==='none'?'block':'none'">View Error</button>
          <div class="coord-detail-error-box">${esc(sub.error_message)}</div>
        </div>`;
    }
  }

  // Integration check
  html += _coordDetailQaStatus(data);

  // Actions
  html += `<div class="coord-detail-actions">
    <button class="coord-detail-btn secondary" onclick="coordViewDiff(${data.id})">
      <span class="material-symbols-outlined">difference</span> Review Changes
    </button>
    <button class="coord-detail-btn primary" onclick="coordDetailShowMergeConfirm(${data.id}, ${subtasks.filter(s=>s.status==='completed').length})">
      <span class="material-symbols-outlined">merge</span> Merge Into Master
    </button>
  </div>`;

  // Failed subtask actions (only if there are actually failed subtasks)
  if (failedSubs.length > 0) {
    html += `<div class="coord-detail-actions" style="margin-top:6px">
      <button class="coord-detail-btn secondary" onclick="coordDetailRetryFailed(${data.id})">
        <span class="material-symbols-outlined">replay</span> Retry Failed
      </button>
    </div>`;
  }

  // Merge confirm placeholder
  html += `<div id="coord-merge-confirm-area"></div>`;

  return html;
}

// ── Merged State ─────────────────────────────────────────────────────────────
function _coordDetailMerged(data, subtasks) {
  let html = `<div class="coord-detail-section-label">Completed Prompts</div>`;
  for (const sub of subtasks) {
    const icon = _coordDetailPhaseIcon(sub.status);
    const hash = sub.commit_hash ? sub.commit_hash.slice(0, 6) : '';
    html += `
      <div class="coord-phase-row">
        ${icon}
        <span class="coord-phase-title">${esc(sub.title)}</span>
        <span class="coord-phase-meta">${sub.status === 'completed' ? `committed ${hash}` : sub.status}</span>
      </div>`;
  }
  html += `
    <div class="coord-detail-merged-msg">
      Merged! Your changes are now on master. You can close this panel — the work is saved.
    </div>
    <div class="coord-detail-actions">
      <button class="coord-detail-btn secondary" onclick="_coordDismiss(${data.id});coordPanelBackToList()">
        <span class="material-symbols-outlined">close</span> Dismiss
      </button>
    </div>`;
  return html;
}

// ── Cancelled State ──────────────────────────────────────────────────────────
function _coordDetailCancelled(data, subtasks) {
  let html = `<div class="coord-detail-section-label">Subtasks</div>`;
  for (const sub of subtasks) {
    const icon = _coordDetailPhaseIcon(sub.status);
    const meta = _coordDetailSubtaskMeta(sub);
    html += `
      <div class="coord-phase-row">
        ${icon}
        <span class="coord-phase-title">${esc(sub.title)}</span>
        <span class="coord-phase-meta">${meta}</span>
      </div>`;
  }
  return html;
}

// ── Cost estimate helper ─────────────────────────────────────────────────────
function _coordDetailCostEstimate(data) {
  const p = data?.cost_projection || data?.costProjection || null;
  if (!p) {
    return `<div class="coord-detail-cost">
      <span class="material-symbols-outlined" style="font-size:12px">payments</span>
      <span>Projected whole-job estimate unavailable (estimate only; review model routing before approval).</span>
    </div>`;
  }
  const modelRows = Array.isArray(p.perModel) ? p.perModel : [];
  const breakdown = p.breakdownText || modelRows.map(row => `${row.subtaskCount} subtask${row.subtaskCount === 1 ? '' : 's'} -> ${row.displayName || row.model || 'model'}`).join(', ');
  const tokens = p.tokenEstimate || {};
  const perSubtaskTokens = Number(tokens.totalTokensPerSubtask || 0);
  const tokenText = perSubtaskTokens > 0 ? ` Assumes ~${perSubtaskTokens.toLocaleString()} tokens/subtask.` : '';
  const rateNote = p.missingRate ? ' One or more routed models has no configured rate.' : '';
  return `<div class="coord-detail-cost" style="align-items:flex-start">
    <span class="material-symbols-outlined" style="font-size:12px;margin-top:1px">payments</span>
    <span>
      <strong>Projected whole-job estimate: ${esc(p.formattedTotal || '$0.00')}</strong>
      <span style="opacity:0.7">(estimate, not exact)</span><br>
      <span style="font-size:11px">${esc(breakdown || `${p.subtaskCount || 0} subtasks routed`)}</span><br>
      <span style="font-size:11px;opacity:0.75">${esc(p.billingNote || 'Actual usage can differ.')}${esc(tokenText)}${esc(rateNote)}</span>
    </span>
  </div>`;
}

// ── QA status helper ─────────────────────────────────────────────────────────
function _coordDetailQaStatus(data) {
  const qa = data.integration_qa_status;
  if (!qa) return `<div class="coord-detail-qa-row"><span class="material-symbols-outlined" style="color:var(--theme-longtail-23be5af369)">hourglass_empty</span> Integration Check: pending</div>`;
  if (qa === 'passed') return `<div class="coord-detail-qa-row"><span class="material-symbols-outlined" style="color:var(--theme-longtail-c1419dcb4d)">check_circle</span> Integration Check: Passed</div>`;
  if (qa === 'failed') return `<div class="coord-detail-qa-row"><span class="material-symbols-outlined" style="color:var(--theme-longtail-a293054a1e)">cancel</span> Integration Check: Failed</div>`;
  if (qa === 'running') return `<div class="coord-detail-qa-row"><span class="material-symbols-outlined spin" style="color:var(--theme-longtail-3e9b5e6a25);font-size:14px">progress_activity</span> Integration Check: running…</div>`;
  return `<div class="coord-detail-qa-row"><span class="material-symbols-outlined" style="color:var(--theme-longtail-7437b68df4)">warning</span> Integration Check: ${esc(qa)}</div>`;
}

// ── Detail View Actions ──────────────────────────────────────────────────────
async function coordDetailApproveGate1(coordId) {
  const btn = event.target.closest('.coord-detail-btn');
  const originalLabel = btn?.innerHTML;
  const originalDisabled = btn?.disabled;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="material-symbols-outlined spin" style="font-size:14px">progress_activity</span> Starting…'; }
  let data;
  try {
    const core = globalThis.OrbitApprovalSubmission;
    if (!core) throw new Error('Desktop approval is unavailable.');
    const result = await core.submitPreparedApproval({ kind: 'coordinator', id: Number(coordId) });
    data = result.body;
    if (data?.approved && data.launchUnknown) {
      if (btn) { btn.disabled = true; btn.innerHTML = 'Approved'; }
      showToast(core.describeOutcome(result), 'warning');
      coordPanelRefresh();
      return data;
    }
    if (result.outcome !== 'confirmed' || !(data?.status === 'approved_gate1' || data?.success === true)) {
      throw new Error(data?.error || result.reason || 'Failed to start job');
    }
  } catch (err) {
    showToast(err?.message || 'Failed to start job', 'error');
    if (btn) { btn.disabled = originalDisabled; btn.innerHTML = originalLabel; }
    return null;
  }

  const cachedCoord = state.coordinatorData?.find(c => c.id === coordId);
  _coordModeShowApprovedImmediate(coordId, cachedCoord?.title || 'Coordinator Job', cachedCoord?.project || '');
  showToast('Job started — check the Coordinator tab.', 'success');
  _setPersistedMsg('coord:' + coordId, '✓ Job started — subtasks running');
  coordPanelRefresh();
  return data;
}

// Duplicate earlier definitions of coordDetailCancel / _coordDetailConfirmCancel removed —
// later declarations below win at runtime in the original inline script.

async function coordDetailRetryFailed(coordId) {
  const btn = event.target.closest('.coord-detail-btn');
  if (btn) { btn.disabled = true; }
  const res = await fetch(`/coordinators/${coordId}/retry-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast(`${data.retriedCount || 0} subtask${(data.retriedCount || 0) !== 1 ? 's' : ''} queued for retry`, 'success');
    setTimeout(() => { coordPanelOpenDetail(coordId); }, 1500);
  } else {
    showToast(data.error || 'Retry failed', 'error');
    if (btn) btn.disabled = false;
  }
}

async function coordDetailSkipFailed(coordId) {
  const btn = event.target.closest('.coord-detail-btn');
  if (btn) { btn.disabled = true; }
  const res = await fetch(`/coordinators/${coordId}/skip-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast(`Skipped ${data.skippedCount || 0} failed subtask${(data.skippedCount || 0) !== 1 ? 's' : ''} — continuing`, 'success');
    setTimeout(() => { coordPanelOpenDetail(coordId); }, 1500);
  } else {
    showToast(data.error || 'Skip failed', 'error');
    if (btn) btn.disabled = false;
  }
}

async function coordDetailStopAll(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Stop everything?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">This will cancel all running and pending subtasks. Completed work will be kept on the integration branch.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordDetailConfirmStop(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Yes, Stop Everything
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Go Back
        </button>
      </div>
    </div>`);
}

async function _coordDetailConfirmStop(coordId) {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('All work stopped. Completed subtasks are preserved.', 'success');
    setTimeout(() => { coordPanelOpenDetail(coordId); }, 1500);
  } else {
    showToast(data.error || 'Stop failed', 'error');
  }
}

async function coordDetailCancel(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel this coordinator job?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">All subtasks will be marked failed. This coordinator will show as cancelled.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordDetailConfirmCancel(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Yes, Cancel Coordinator
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Go Back
        </button>
      </div>
    </div>`);
}

function coordDetailCancelAndRemove(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel and remove this coordinator job?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">This stops the job and removes it. Completed work stays in git.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordDetailConfirmCancelAndRemove(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Cancel &amp; Remove
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Go Back
        </button>
      </div>
    </div>`);
}

async function _coordDetailConfirmCancelAndRemove(coordId) {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success !== false) {
    showToast('Coordinator cancelled and removed.', 'success');
    _coordPanelData = _coordPanelData.filter(c => c.id !== coordId);
    coordPanelBackToList();
    coordPanelRefresh();
  } else {
    showToast(data.error || 'Cancel failed', 'error');
  }
}

async function _coordDetailConfirmCancel(coordId) {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator cancelled. All subtasks marked failed.', 'success');
    setTimeout(() => { coordPanelOpenDetail(coordId); }, 1500);
  } else {
    showToast(data.error || 'Cancel failed', 'error');
  }
}

async function coordDetailForceReset(coordId) {
  const res = await fetch(`/coordinators/${coordId}/force-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator reset to approved_gate1 for retry.', 'success');
    setTimeout(() => { coordPanelOpenDetail(coordId); }, 1500);
  } else {
    showToast(data.error || 'Force reset failed', 'error');
  }
}

// ── Merge confirmation (in-panel, not overlay) ───────────────────────────────
function coordDetailShowMergeConfirm(coordId, commitCount) {
  const area = document.getElementById('coord-merge-confirm-area');
  if (!area) return;
  area.innerHTML = `
    <div class="coord-merge-confirm">
      <div class="coord-merge-confirm-title">Merge into master?</div>
      <div class="coord-merge-confirm-text">
        This will add ${commitCount} commit${commitCount !== 1 ? 's' : ''} to your main branch.<br>
        This cannot be undone from within Orbit.
      </div>
      <div style="display:flex;gap:6px">
        <button class="coord-detail-btn primary" onclick="coordDetailConfirmMerge(${coordId})">
          <span class="material-symbols-outlined">check</span> Yes, Merge
        </button>
        <button class="coord-detail-btn secondary" onclick="document.getElementById('coord-merge-confirm-area').innerHTML=''">
          Cancel
        </button>
      </div>
    </div>`;
  area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function coordDetailConfirmMerge(coordId) {
  const area = document.getElementById('coord-merge-confirm-area');
  if (area) area.innerHTML = `<div style="padding:10px;text-align:center">
    <span class="material-symbols-outlined spin" style="font-size:1rem;color:var(--theme-ink-variant-a40)">progress_activity</span>
    <span style="font-size:11px;color:var(--theme-ink-variant-a40);margin-left:6px">Merging…</span>
  </div>`;

  const res = await fetch(`/coordinators/${coordId}/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));

  if (data.success) {
    // Show inline merged message
    if (area) area.innerHTML = `
      <div class="coord-detail-merged-msg">
        Merged! Your changes are now on master. You can close this panel — the work is saved.
      </div>`;
    showToast('Merged to master ✓');
    // Refresh data so the list updates
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
    renderCoordinatorBanners();
    refreshPipeline();
    // Re-fetch to get updated status
    setTimeout(() => { coordPanelRefresh(); }, 2000);
  } else if (data.conflicts && data.conflicts.length > 0) {
    // Delegate to existing conflict UI
    coordMergeAll(coordId, _coordDetailData?.title || '', _coordDetailData?.integration_qa_status);
  } else {
    if (area) area.innerHTML = `<div style="padding:8px;font-size:11px;color:var(--theme-longtail-a293054a1e)">${esc(data.error || 'Merge failed')}</div>`;
  }
}

function _coordPanelNewJob() {
  showToast('Coming soon — use orbit_decompose to start a coordinator job.', 'info');
}

// ── Gate 2: Integration QA Detail (expandable) ─────────────────────────────
const _coordQaDetailLoaded = new Set();

async function coordToggleQaDetail(coordId) {
  const el = document.getElementById(`coord-qa-detail-${coordId}`);
  if (!el) return;

  if (!el.classList.contains('hidden')) {
    el.classList.add('hidden');
    return;
  }

  el.classList.remove('hidden');

  if (_coordQaDetailLoaded.has(coordId)) return; // already rendered

  el.innerHTML = `<div class="flex items-center gap-1 text-[10px] text-on-surface-variant/40 py-1">
    <span class="material-symbols-outlined spin" style="font-size:0.7rem">progress_activity</span>Loading QA details…
  </div>`;

  const data = await safeFetch(`/coordinators/${coordId}/qa-detail`);
  if (!data || !data.results) {
    el.innerHTML = `<p class="text-[10px] text-on-surface-variant/40 italic">No QA results available.</p>`;
    return;
  }

  const resultIcon = r => {
    if (r === 'pass') return '<span class="material-symbols-outlined text-[#22c55e]" style="font-size:0.8rem">check_circle</span>';
    if (r === 'fail') return '<span class="material-symbols-outlined text-error" style="font-size:0.8rem">cancel</span>';
    if (r === 'flaky') return '<span class="material-symbols-outlined text-amber-500" style="font-size:0.8rem">warning</span>';
    if (r === 'skipped') return '<span class="material-symbols-outlined text-on-surface-variant/40" style="font-size:0.8rem">skip_next</span>';
    return '<span class="material-symbols-outlined text-on-surface-variant/30" style="font-size:0.8rem">help</span>';
  };

  const rows = data.results.map(r => `
    <div class="flex items-center gap-2 py-0.5">
      ${resultIcon(r.result)}
      <span class="font-mono text-[10px] text-on-surface flex-1">${esc(r.script_name)}</span>
      <span class="text-[9px] text-on-surface-variant/40">${r.duration_ms != null ? (r.duration_ms / 1000).toFixed(1) + 's' : ''}</span>
    </div>`).join('');

  el.innerHTML = `
    <div class="rounded-lg border border-outline-variant/20 bg-surface-container-lowest p-2 space-y-0.5">
      <p class="text-[9px] font-bold text-on-surface-variant/50 uppercase tracking-wide mb-1">Integration QA Results</p>
      ${rows}
      <p class="text-[9px] text-on-surface-variant/30 mt-1">pass ${data.pass_count || 0} · fail ${data.fail_count || 0} · flaky ${data.flaky_count || 0} · skipped ${data.skipped_count || 0}</p>
    </div>`;

  _coordQaDetailLoaded.add(coordId);
}

// ── Gate 2: View Combined Diff ──────────────────────────────────────────────
async function coordViewDiff(coordId) {
  // Show loading spinner
  _coordShowOverlay('diff', coordId, `
    <div class="flex items-center gap-2 text-on-surface-variant/50 text-sm">
      <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>
      Loading diff…
    </div>`);

  const data = await safeFetch(`/coordinators/${coordId}/diff`, 40000);
  _coordCloseOverlay();

  const raw = (data && (data.raw || data.diff)) || '';
  if (!raw.trim()) {
    _coordShowOverlay('diff', coordId, `<p class="text-sm text-on-surface-variant/50 italic">No diff available</p>`);
    return;
  }

  _coordBuildVisualDiffOverlay(coordId, data);
}

// ── Gate 2: Merge All ───────────────────────────────────────────────────────
async function coordMergeAll(coordId, title, qaStatus) {
  // Show overlay immediately with loading state while we fetch subtask counts
  const qaWarningHtml = (qaStatus === 'failed' || qaStatus === 'timeout')
    ? `<div class="mt-2 flex items-center gap-1 text-[11px] font-bold text-amber-500 bg-amber-500/10 px-3 py-2 rounded-lg border border-amber-500/30">
        <span class="material-symbols-outlined" style="font-size:0.85rem">warning</span>
        ${qaStatus === 'timeout' ? 'Integration QA timed out — merge at your own risk' : 'Integration QA failed — merge at your own risk'}
      </div>` : '';

  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">${esc(title)}</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">Coordinator #${coordId}</p>
        <p id="coord-confirm-subtask-counts" class="text-[11px] text-on-surface-variant/50 mt-0.5">
          <span class="material-symbols-outlined spin" style="font-size:0.7rem;vertical-align:middle">progress_activity</span> Loading subtask counts…
        </p>
        ${qaWarningHtml}
      </div>
      <p class="text-sm text-on-surface-variant">This will merge the integration branch into <code class="font-mono bg-surface-container-highest px-1 rounded">main</code> with a no-fast-forward merge commit.</p>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordConfirmMerge(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold bg-primary text-on-primary hover:opacity-90 transition-opacity">
          <span class="material-symbols-outlined" style="font-size:0.85rem;vertical-align:middle">merge</span> Confirm Merge
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Cancel
        </button>
      </div>
    </div>`);

  // Fetch subtask counts and populate after render
  try {
    const detail = await safeFetch(`/coordinators/${coordId}`);
    const el = document.getElementById('coord-confirm-subtask-counts');
    if (el && detail?.subtasks) {
      const subtasks = detail.subtasks;
      const completed = subtasks.filter(s => s.status === 'completed').length;
      const failed = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout').length;
      const total = subtasks.length;
      el.textContent = `${completed} of ${total} completed${failed > 0 ? ` · ${failed} failed` : ''}`;
    }
  } catch { /* ignore — counts are informational */ }
}

async function _coordConfirmMerge(coordId) {
  // Replace confirm content with loading state
  const body = document.getElementById('coord-overlay-body');
  if (body) body.innerHTML = `<div class="flex items-center gap-2 text-on-surface-variant/50 text-sm py-4">
    <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>Merging…
  </div>`;

  const res = await fetch(`/coordinators/${coordId}/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));

  if (data.success) {
    _coordCloseOverlay();
    showToast(`Merged to ${data.defaultBranch || 'master'} ✓ (commit: ${data.commitHash || 'done'})`);
    _setPersistedMsg('coord:' + coordId, '✓ Merged into main', true);
    // Remove from coordinator data, refresh banners + pipeline
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
    renderCoordinatorBanners();
    refreshPipeline();
  } else if (data.conflicts && data.conflicts.length > 0) {
    _coordShowOverlay('conflict', coordId, _coordMergeConflictPanelHtml(coordId, data.conflicts, {
      retry: '_coordConfirmMerge',
      title: 'Merge conflicts detected',
    }));
  } else {
    if (body) body.innerHTML = `<div class="text-sm text-error"><p class="font-bold">Merge failed</p><p class="text-[11px] mt-1 text-on-surface-variant/60">${esc(data.error || 'Unknown error')}</p></div>`;
  }
}

// ── Gate 2: Retry Subtask ───────────────────────────────────────────────────
async function coordRetrySubtask(coordId) {
  const data = await safeFetch(`/coordinators/${coordId}`);
  if (!data) { showToast('Failed to load coordinator', 'error'); return; }
  const failed = (data.subtasks || []).filter(s => s.status === 'failed' || s.status === 'timeout');
  if (failed.length === 0) { showToast('No failed subtasks to retry', 'info'); return; }

  const checkboxes = failed.map(st => `
    <label class="flex items-center gap-2 py-1.5 cursor-pointer hover:bg-surface-container-high rounded px-1 transition-colors">
      <input type="checkbox" class="coord-retry-cb" data-subtask-id="${st.id}" checked style="accent-color:rgb(var(--md-primary))">
      <span class="material-symbols-outlined text-error" style="font-size:0.85rem">error</span>
      <span class="text-[11px] text-on-surface flex-1">${esc(st.title)}</span>
    </label>`).join('');

  _coordShowOverlay('retry', coordId, `
    <div class="space-y-4">
      <p class="text-sm font-bold text-on-surface">Select subtasks to retry</p>
      <div class="space-y-0.5">${checkboxes}</div>
      <div class="flex gap-2">
        <button onclick="_coordRunRetrySelected(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold bg-primary text-on-primary hover:opacity-90 transition-opacity">
          <span class="material-symbols-outlined" style="font-size:0.85rem;vertical-align:middle">replay</span> Re-run Selected
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Cancel
        </button>
      </div>
    </div>`);
}

async function _coordRunRetrySelected(coordId) {
  const checked = [...document.querySelectorAll('.coord-retry-cb:checked')].map(cb => Number(cb.dataset.subtaskId));
  if (checked.length === 0) { showToast('No subtasks selected', 'info'); return; }

  const body = document.getElementById('coord-overlay-body');
  if (body) body.innerHTML = `<div class="flex items-center gap-2 text-on-surface-variant/50 text-sm py-4">
    <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>Queuing retries…
  </div>`;

  const results = await Promise.all(checked.map(id =>
    fetch(`/coordinators/${coordId}/subtasks/${id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' } })
      .then(r => r.json()).catch(() => ({ error: 'fetch failed' }))
  ));

  const ok = results.filter(r => r.success).length;
  _coordCloseOverlay();
  showToast(`${ok}/${checked.length} subtask(s) queued for retry`, ok > 0 ? 'success' : 'error');
  // Refresh to see updated status
  setTimeout(fetchCoordinators, 1500);
}

// ── Gate 2: Cancel ──────────────────────────────────────────────────────────
async function coordCancel(coordId) {
  if (!confirm(`Cancel coordinator #${coordId}? This cannot be undone.`)) return;
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator cancelled', 'success');
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
    renderCoordinatorBanners();
  } else {
    showToast(data.error || 'Cancel failed', 'error');
  }
}

async function coordReset(coordId) {
  if (!confirm(`Reset coordinator #${coordId} to re-run? Subtask statuses will be preserved.`)) return;
  const res = await fetch(`/coordinators/${coordId}/force-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator reset — ready to retry', 'success');
    coordPanelRefresh();
  } else {
    showToast(data.error || 'Reset failed', 'error');
  }
}

// ── Coordinator overlay helpers ─────────────────────────────────────────────
function _coordShowOverlay(mode, coordId, bodyHtml) {
  let overlay = document.getElementById('coord-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coord-overlay';
    // Use inline styles for position:fixed to ensure it never affects page layout flow
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.55);backdrop-filter:blur(4px);';
    overlay.addEventListener('click', e => { if (e.target === overlay) _coordCloseOverlay(); });
    document.body.appendChild(overlay);
  }

  const isDiff = mode === 'diff';
  const title = mode === 'diff' ? 'Combined Diff' : mode === 'confirm' ? 'Confirm Merge' : mode === 'conflict' ? 'Merge Conflicts' : 'Retry Subtasks';
  const dialogStyle = isDiff
    ? 'width:90vw;height:85vh;display:flex;flex-direction:column;overflow:hidden;'
    : 'width:480px;max-height:85vh;display:flex;flex-direction:column;overflow:hidden;';

  overlay.innerHTML = `
    <div class="bg-surface-container rounded-2xl border border-outline-variant/30 shadow-2xl" style="${dialogStyle}">
      <div class="flex items-center justify-between px-5 py-3 border-b border-outline-variant/20 shrink-0">
        <span class="text-sm font-bold text-on-surface flex items-center gap-2">
          <span class="material-symbols-outlined text-indigo-400" style="font-size:1rem">account_tree</span>
          ${esc(title)} — Coordinator #${coordId}
        </span>
        <button onclick="_coordCloseOverlay()" class="w-8 h-8 flex items-center justify-center rounded-full hover:bg-surface-container-highest transition-colors text-on-surface-variant/70 hover:text-on-surface-variant">
          <span class="material-symbols-outlined" style="font-size:1.1rem">close</span>
        </button>
      </div>
      <div id="coord-overlay-body" style="flex:1;overflow-y:auto;padding:1.25rem;${isDiff ? 'display:flex;flex-direction:column;' : ''}">
        ${bodyHtml}
      </div>
    </div>`;

  overlay.style.display = 'flex';
}

function _coordCloseOverlay() {
  const overlay = document.getElementById('coord-overlay');
  if (overlay) overlay.remove();
}

// ══════════════════════════════════════════════════════════════
// Coordinator Mode — Full-Screen Center Panel (#635)
// ══════════════════════════════════════════════════════════════

let _coordModeActive = false;
let _coordModeJobId = null;
let _coordModeData = null;
let _coordModePollTimer = null;
let _coordModeCliBuffer = '';
let _coordModeCliPollTimer = null;
let _coordModeCliEventSource = null;
let _coordModeCliStreamSubtaskId = null;
const _coordRunRawBuffers = new Map();
const _coordRunTerminalEntries = new Map();
const _coordRunStreamEntries = new Map();
const _coordModeHandledReadyJobs = new Set();
let _coordModeToastTimer = null;
let _coordModeToastJobId = null;
let _coordModeDiffVisible = false;
let _coordModeMerging = false;
let _coordModeEmptyRecheckTimer = null;

// CK/BK design tokens. Values mirror Benchmark Mode and the Coordinator
// design handoff; Coordinator Mode rendering should read colors through this object.
const COORD_CK = {
  bg: (globalThis.orbitThemeColor?.('--parchment-background') ?? 'var(--parchment-background)'), bgRaised: (globalThis.orbitThemeColor?.('--parchment-background-raised') ?? 'var(--parchment-background-raised)'), surface: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), surfaceHi: (globalThis.orbitThemeColor?.('--parchment-surface-high') ?? 'var(--parchment-surface-high)'),
  surfaceLo: (globalThis.orbitThemeColor?.('--parchment-surface-low') ?? 'var(--parchment-surface-low)'),
  border: (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)'), borderHi: (globalThis.orbitThemeColor?.('--parchment-border-strong') ?? 'var(--parchment-border-strong)'),
  textHi: (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)'), text: (globalThis.orbitThemeColor?.('--parchment-text') ?? 'var(--parchment-text)'), textMuted: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'), textDim: (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)'),
  amber: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), amberHi: (globalThis.orbitThemeColor?.('--parchment-amber-high') ?? 'var(--parchment-amber-high)'),
  amberDim: (globalThis.orbitThemeColor?.('--theme-longtail-93bf826269') ?? 'var(--theme-longtail-93bf826269)'), amberSoft: (globalThis.orbitThemeColor?.('--theme-longtail-0f8c8d39ec') ?? 'var(--theme-longtail-0f8c8d39ec)'), amberLine: (globalThis.orbitThemeColor?.('--theme-longtail-62e4037bc5') ?? 'var(--theme-longtail-62e4037bc5)'),
  green: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'), greenDim: (globalThis.orbitThemeColor?.('--theme-longtail-b84b9a93d1') ?? 'var(--theme-longtail-b84b9a93d1)'), greenLine: (globalThis.orbitThemeColor?.('--theme-longtail-1009704a7d') ?? 'var(--theme-longtail-1009704a7d)'),
  red: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), redDim: (globalThis.orbitThemeColor?.('--theme-longtail-5cb58afc09') ?? 'var(--theme-longtail-5cb58afc09)'), redLine: (globalThis.orbitThemeColor?.('--theme-longtail-660b869c09') ?? 'var(--theme-longtail-660b869c09)'),
  yellow: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), yellowDim: (globalThis.orbitThemeColor?.('--theme-longtail-f8c339f048') ?? 'var(--theme-longtail-f8c339f048)'), yellowLine: (globalThis.orbitThemeColor?.('--theme-longtail-7ef8608c09') ?? 'var(--theme-longtail-7ef8608c09)'),
  blue: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), blueDim: (globalThis.orbitThemeColor?.('--theme-longtail-30c73bee87') ?? 'var(--theme-longtail-30c73bee87)'), blueLine: (globalThis.orbitThemeColor?.('--theme-longtail-193595e2f2') ?? 'var(--theme-longtail-193595e2f2)'),
  advisor: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), advisorHi: (globalThis.orbitThemeColor?.('--theme-longtail-b0a210d761') ?? 'var(--theme-longtail-b0a210d761)'),
  advisorDim: (globalThis.orbitThemeColor?.('--theme-longtail-9a84b7224a') ?? 'var(--theme-longtail-9a84b7224a)'), advisorSoft: (globalThis.orbitThemeColor?.('--theme-longtail-b29a41b9d2') ?? 'var(--theme-longtail-b29a41b9d2)'),
  advisorLine: (globalThis.orbitThemeColor?.('--theme-longtail-9b61eb7f80') ?? 'var(--theme-longtail-9b61eb7f80)'),
  mono: "'Geist Mono', ui-monospace, 'JetBrains Mono', monospace",
  sans: "'Geist', ui-sans-serif, system-ui, sans-serif",
  shadowCard: '0 1px 0 rgba(255,255,255,0.6), 0 8px 24px rgba(60,40,15,0.10), 0 0 0 1px rgba(60,40,15,0.06)',
  shadowSoft: '0 1px 0 rgba(255,255,255,0.6), 0 4px 12px rgba(60,40,15,0.07)',
  glow: '0 6px 16px rgba(123,79,30,0.30)',
  termBase: (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)'),
  termHeader: (globalThis.orbitThemeColor?.('--theme-longtail-1194b914aa') ?? 'var(--theme-longtail-1194b914aa)'),
  termDeep: (globalThis.orbitThemeColor?.('--theme-longtail-d8c6179f37') ?? 'var(--theme-longtail-d8c6179f37)'),
  termText: (globalThis.orbitThemeColor?.('--theme-longtail-095451c2a4') ?? 'var(--theme-longtail-095451c2a4)'),
  termDone: (globalThis.orbitThemeColor?.('--theme-longtail-2263091ab2') ?? 'var(--theme-longtail-2263091ab2)'),
  termMuted: (globalThis.orbitThemeColor?.('--theme-longtail-b1a854ddb6') ?? 'var(--theme-longtail-b1a854ddb6)'),
};

function _coordModeNeedsAttention(coord) {
  return coord && (
    coord.status === 'pending_gate1'
    || coord.status === 'pending_gate2'
    || coord.status === 'pending_gate2_with_failures'
    || coord.status === 'blocked_by_failed_subtask'
  );
}

function _coordModeAttentionReason(coord) {
  return coord?.status === 'pending_gate1' ? 'Plan review needed' : 'Ready to merge';
}

function _coordModeActiveJobs() {
  const activeStatuses = new Set([
    'pending_gate1', 'approved_gate1', 'executing', 'executing_starting', 'running',
    'pending_gate2', 'pending_gate2_with_failures', 'blocked_by_failed_subtask',
    'failed', 'decompose_failed',
  ]);
  return (_coordPanelData || [])
    .filter(c => c && activeStatuses.has(c.status) && !_coordDismissedIds.has(c.id))
    .sort((a, b) => {
      const au = new Date(a.updated_at || a.created_at || 0).getTime();
      const bu = new Date(b.updated_at || b.created_at || 0).getTime();
      return bu - au;
    });
}

function _coordModeProjectColor(project) {
  if (typeof getProjectColorHex === 'function' && project) {
    const color = getProjectColorHex(project);
    if (color) return color;
  }
  return COORD_CK.amber;
}

function _coordModeProgress(coord) {
  const detailSubs = String(coord?.id) === String(_coordModeData?.id) ? (_coordModeData.subtasks || []) : [];
  const total = Number(coord?._subtaskTotal) || detailSubs.length || Number(coord?.subtask_count) || 0;
  const complete = Number(coord?._subtaskComplete) || detailSubs.filter(s => s.status === 'completed').length || 0;
  return total ? `${complete}/${total}` : '-/-';
}

function _coordModeTabsHtml(jobs) {
  const C = COORD_CK;
  if (!jobs || jobs.length < 2) return '';
  return jobs.map(job => {
    const active = String(job.id) === String(_coordModeJobId);
    const color = _coordModeProjectColor(job.project);
    const attention = _coordModeNeedsAttention(job);
    const reason = attention ? _coordModeAttentionReason(job) : '';
    const project = job.project || 'Project';
    const title = job.title || 'Coordinator job';
    return `<button onclick="_coordModeSwitchJob(${JSON.stringify(job.id)})" title="${esc(reason || title)}" data-coord-tab-id="${esc(job.id)}" style="position:relative;display:flex;align-items:center;gap:9px;padding:10px 15px;max-width:280px;min-width:0;border:0;border-bottom:2px solid ${active ? color : 'transparent'};background:${active ? C.bg : 'transparent'};color:${active ? C.textHi : C.textMuted};font-family:${C.sans};cursor:pointer">
      <span style="width:9px;height:9px;border-radius:3px;background:${color};flex-shrink:0"></span>
      <span style="display:flex;flex-direction:column;gap:2px;min-width:0;text-align:left">
        <span style="display:flex;align-items:center;gap:6px;min-width:0">
          <span style="font-size:11px;font-weight:800;max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(project)}</span>
          <span style="font-family:${C.mono};font-size:9.5px;font-weight:800;color:${active ? color : C.textDim};background:${active ? C.amberSoft : C.surfaceLo};border:1px solid ${C.border};border-radius:999px;padding:1px 6px">${esc(_coordModeProgress(job))}</span>
        </span>
        <span style="font-size:12px;font-weight:${active ? 800 : 700};max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(title)}</span>
      </span>
      ${attention ? `<span aria-label="${esc(reason)}" style="position:relative;width:8px;height:8px;margin-left:2px;flex-shrink:0"><span style="position:absolute;inset:0;border-radius:999px;background:${C.yellow}"></span><span style="position:absolute;inset:-4px;border-radius:999px;border:2px solid ${C.yellow};animation:coord-attn-pulse 1.8s ease-in-out infinite"></span></span>` : ''}
    </button>`;
  }).join('');
}

function _coordModeSyncTabs() {
  const panel = document.getElementById('coordinator-mode-panel');
  const content = document.getElementById('coord-mode-content');
  if (!panel || !content) return;
  let tabs = document.getElementById('coord-mode-tabs-bar');
  if (!tabs) {
    tabs = document.createElement('div');
    tabs.id = 'coord-mode-tabs-bar';
    panel.insertBefore(tabs, content);
  }
  const jobs = _coordModeActiveJobs();
  if (_coordModeActive && jobs.length >= 2) {
    tabs.innerHTML = `<div style="display:flex;align-items:stretch;gap:0;min-width:0;overflow:auto;background:${COORD_CK.bgRaised};border-bottom:1px solid ${COORD_CK.border};box-shadow:${COORD_CK.shadowSoft};font-family:${COORD_CK.sans}">
      ${_coordModeTabsHtml(jobs)}
      <button onclick="_coordPanelNewJob()" title="Start a coordinator job" style="display:grid;place-items:center;width:36px;height:36px;align-self:center;margin-left:6px;border:1px solid ${COORD_CK.border};background:${COORD_CK.surface};color:${COORD_CK.textMuted};border-radius:9px;box-shadow:${COORD_CK.shadowSoft};cursor:pointer">${_coordGate1Icon('add', 18)}</button>
    </div>`;
    tabs.style.display = 'block';
    tabs.style.flex = '0 0 auto';
    content.style.paddingTop = '84px';
  } else {
    tabs.innerHTML = '';
    tabs.style.display = 'none';
    content.style.paddingTop = '';
  }
}

function _coordModeSwitchJob(jobId) {
  if (!(_coordPanelData || []).some(c => String(c.id) === String(jobId))) return;
  if (String(_coordModeJobId) === String(jobId)) return;
  _coordModeJobId = jobId;
  _coordModeLoadAndRender(jobId);
  _coordModeSyncTabs();
}

// Gate 1 plan review — editable sub-prompt state
const _coordGate1ExpandedCards = new Set();      // subtask ids currently expanded
const _coordGate1EditedPrompts = new Map();       // subtask id → saved edited text
const _coordGate1DirtyTextareas = new Map();      // subtask id → current (unsaved) textarea value
// #3912: per-subtask model routing edits made in Plan Review.
const _coordGate1EditedComplexity = new Map();    // subtask id → edited complexity (low|medium|high)
const _coordGate1EditedModel = new Map();         // subtask id → edited model override ('' = none)
const _coordGate1RevertedAdvisorRows = new Set(); // advisor diff rows currently shown as reverted
let _coordGate1PlanView = 'diagram';
let _coordRunPhaseView = 'diagram';
let _coordRunDockView = 'tabs';
let _coordRunDockCollapsed = false;
let _coordRunActiveSessionId = null;
let _coordRunResizeObserver = null;
const _coordMergeDriftAckByJob = new Map();
const _coordMergeDiffCache = new Map();
const _coordMergeDiffOpenByJob = new Map();

function enterCoordinatorMode(jobId) {
  globalThis.exitTriageMode?.({ preserveCanvas: true });
  globalThis.exitLedgerMode?.({ preserveCanvas: true });
  const panel = document.getElementById('coordinator-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  if (!panel || !canvas) return;

  _coordModeActive = true;
  _coordModeClearAttentionDot();
  if (jobId) _coordModeJobId = jobId;
  if (typeof exitMemtraceMode === 'function') exitMemtraceMode({ preserveCanvas: true });
  if (typeof exitBenchmarkMode === 'function' && typeof _benchmarkModeActive !== 'undefined' && _benchmarkModeActive) {
    exitBenchmarkMode({ preserveCanvas: true });
  }
  if (typeof exitAtlasMode === 'function' && typeof _atlasModeActive !== 'undefined' && _atlasModeActive) {
    exitAtlasMode({ preserveCanvas: true });
  }
  if (typeof exitPlanetariumMode === 'function' && typeof _planetariumModeActive !== 'undefined' && _planetariumModeActive) {
    exitPlanetariumMode({ preserveCanvas: true });
  }
  if (typeof exitSessionsMode === 'function' && typeof _sessionsModeActive !== 'undefined' && _sessionsModeActive) {
    exitSessionsMode({ preserveCanvas: true });
  }
  try { localStorage.setItem('orbit-top-mode', 'coordinator'); } catch { /* non-fatal */ }

  canvas.style.display = 'none';
  panel.classList.add('active');

  document.getElementById('coord-mode-btn-mc')?.classList.remove('active');
  document.getElementById('coord-mode-btn-coord')?.classList.add('active');
  document.getElementById('coord-mode-btn-memtrace')?.classList.remove('active');
  document.getElementById('coord-mode-btn-benchmark')?.classList.remove('active');
  _coordModeHideSlideToast();
  _coordModeSyncTabs();

  if (_coordModeJobId) {
    _coordModeLoadAndRender(_coordModeJobId);
  } else {
    _coordModeFindMostRecentJob();
  }

  _coordModeStartPoll();
}

function exitCoordinatorMode() {
  const panel = document.getElementById('coordinator-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  if (!panel || !canvas) return;

  _coordModeActive = false;
  _coordModeDiffVisible = false;
  _coordModeJobId = null;
  _coordModeData = null;
  _coordGate1ExpandedCards.clear();
  _coordGate1EditedPrompts.clear();
  _coordGate1DirtyTextareas.clear();
  _coordGate1EditedComplexity.clear();
  _coordGate1EditedModel.clear();
  _coordGate1RevertedAdvisorRows.clear();
  _coordGate1PlanView = 'diagram';
  _coordRunPhaseView = 'diagram';
  _coordRunDockView = 'tabs';
  _coordRunDockCollapsed = false;
  _coordRunActiveSessionId = null;
  _coordMergeDriftAckByJob.clear();
  _coordMergeDiffCache.clear();
  _coordMergeDiffOpenByJob.clear();
  if (_coordRunResizeObserver) { _coordRunResizeObserver.disconnect(); _coordRunResizeObserver = null; }
  canvas.style.display = '';
  panel.classList.remove('active');
  // Re-apply window transforms now that canvas is visible again — transforms applied
  // while canvas was hidden used ws.x=0 and would place windows over the sidebar.
  requestAnimationFrame(() => {
    if (typeof nudgeWindowsFromSidebar === 'function') nudgeWindowsFromSidebar();
  });

  document.getElementById('coord-mode-btn-mc')?.classList.add('active');
  document.getElementById('coord-mode-btn-coord')?.classList.remove('active');
  document.getElementById('coord-mode-btn-memtrace')?.classList.remove('active');
  try { localStorage.setItem('orbit-top-mode', 'mission-control'); } catch { /* non-fatal */ }

  _coordModeStopPoll();
  _coordModeStopCliPoll();
  if (_coordModeEmptyRecheckTimer) { clearTimeout(_coordModeEmptyRecheckTimer); _coordModeEmptyRecheckTimer = null; }
  _coordModeSyncTabs();

  // #844: explicitly preserve right-panel-overlay. This function must NEVER
  // remove `.open` from #right-panel-overlay, never call closeRightPanel,
  // and never mutate _rightPanels. The right sidebar's visibility belongs
  // to its own state machine — exiting coord mode only closes the coord
  // panel. If a future regression introduces a call that hides the right
  // sidebar here, the belt-and-braces below will re-apply `.open` on the
  // next frame so the user's panels stay visible.
  if (Array.isArray(_rightPanels) && _rightPanels.length > 0) {
    requestAnimationFrame(() => {
      const rpo = document.getElementById('right-panel-overlay');
      if (rpo && !rpo.classList.contains('open')) rpo.classList.add('open');
    });
  }
}

async function _coordModeFindMostRecentJob() {
  const rawData = await safeFetch('/coordinators?statuses=decomposing,pending_gate1,approved_gate1,executing,running,pending_gate2,pending_gate2_with_failures,blocked_by_failed_subtask,decompose_failed');
  // #2735: filter dismissed IDs so cancelled/decompose_failed jobs don't reappear after restart
  const data = Array.isArray(rawData) ? rawData.filter(c => !_coordDismissedIds.has(c.id)) : rawData;
  if (!data || !Array.isArray(data) || data.length === 0) {
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeRenderEmpty();
    // Keep checking for a decompose_failed (or other) coordinator to surface errors/plans (#763b)
    if (_coordModeActive && !_coordModeEmptyRecheckTimer) {
      _coordModeEmptyRecheckTimer = setTimeout(() => {
        _coordModeEmptyRecheckTimer = null;
        if (_coordModeActive && !_coordModeJobId) _coordModeFindMostRecentJob();
      }, 10000);
    }
    return;
  }
  if (_coordModeEmptyRecheckTimer) { clearTimeout(_coordModeEmptyRecheckTimer); _coordModeEmptyRecheckTimer = null; }
  // #3911: active execution + review states OUTRANK a stale decompose_failed so a live job
  // is never hidden behind an old failed-decompose row (the "Decompose Failed while running"
  // bug). decomposing/decompose_failed sit last so they still surface when nothing is active.
  const priority = ['pending_gate1', 'blocked_by_failed_subtask', 'pending_gate2', 'pending_gate2_with_failures', 'approved_gate1', 'executing', 'running', 'decomposing', 'decompose_failed'];
  data.sort((a, b) => {
    const ai = priority.indexOf(a.status); const bi = priority.indexOf(b.status);
    if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime();
  });
  _coordModeJobId = data[0].id;
  _coordModeLoadAndRender(_coordModeJobId);
}

async function _coordModeLoadAndRender(jobId) {
  const content = document.getElementById('coord-mode-content');
  if (!content) return;
  content.innerHTML = `<div style="flex:1;display:flex;align-items:center;justify-content:center;gap:8px;color:var(--theme-ink-variant-a40)">
    <span class="material-symbols-outlined spin" style="font-size:1.2rem">progress_activity</span>
    <span style="font-size:13px;font-weight:600">Loading coordinator job…</span>
  </div>`;

  const data = await safeFetch(`/coordinators/${jobId}`);
  if (!data) {
    content.innerHTML = `<div style="flex:1;display:flex;align-items:center;justify-content:center;color:var(--theme-ink-variant-a40);font-size:13px">Could not load coordinator job.</div>`;
    return;
  }
  if (data.status === 'cancelled' || data.status === 'failed') {
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
    return;
  }
  // Clear Gate1 edit state when switching to a new job
  if (_coordModeJobId !== data.id) {
    _coordGate1ExpandedCards.clear();
    _coordGate1EditedPrompts.clear();
    _coordGate1DirtyTextareas.clear();
    _coordGate1EditedComplexity.clear();
    _coordGate1EditedModel.clear();
    _coordGate1RevertedAdvisorRows.clear();
    _coordGate1PlanView = 'diagram';
    _coordRunPhaseView = 'diagram';
    _coordRunDockView = 'tabs';
    _coordRunDockCollapsed = false;
    _coordRunActiveSessionId = null;
    _coordMergeDriftAckByJob.clear();
    _coordMergeDiffOpenByJob.clear();
    if (_coordRunResizeObserver) { _coordRunResizeObserver.disconnect(); _coordRunResizeObserver = null; }
  }
  _coordModeData = data;
  _coordModeJobId = data.id;
  _coordModeSyncTabs();
  _coordModeRender();
  _coordModeStartCliPoll();
}

function _coordModeRender() {
  const content = document.getElementById('coord-mode-content');
  if (!content || !_coordModeData) return;
  const data = _coordModeData;
  const st = data.status;
  _coordModeSyncTabs();

  if (st === 'decompose_failed') {
    content.innerHTML = _coordModeRenderDecomposeFailed(data);
  } else if (st === 'pending_gate1') {
    content.innerHTML = _coordModeRenderGate1(data);
    _coordGate1RenderMermaid(data);
  } else if (['approved_gate1', 'executing', 'executing_starting', 'running'].includes(st)) {
    content.innerHTML = _coordModeRenderRunning(data);
    _coordRunAfterRender(data);
  } else if (st === 'pending_gate2' || st === 'pending_gate2_with_failures') {
    content.innerHTML = _coordModeRenderGate2(data);
    _coordMergeAfterRender(data);
  } else if (st === 'blocked_by_failed_subtask') {
    content.innerHTML = _coordModeRenderFailed(data);
    _coordRunAfterRender(data);
  } else if (st === 'failed') {
    content.innerHTML = _coordModeRenderFailed(data);
    _coordRunAfterRender(data);
  } else if (st === 'merged') {
    content.innerHTML = _coordModeRenderMerged(data);
  } else if (st === 'cancelled') {
    content.innerHTML = _coordModeRenderCancelled(data);
  } else {
    _coordModeRenderEmpty();
  }
}

function _coordModeStatusChip(status) {
  const map = {
    pending_gate1: { cls: 'review', dot: 'review', label: 'Plan Review' },
    executing_starting: { cls: 'running', dot: 'running', label: 'Starting…' },
    approved_gate1: { cls: 'running', dot: 'running', label: 'Running' },
    executing: { cls: 'running', dot: 'running', label: 'Running' },
    running: { cls: 'running', dot: 'running', label: 'Running' },
    pending_gate2: { cls: 'merge', dot: 'merge', label: 'Ready to Merge' },
    pending_gate2_with_failures: { cls: 'merge', dot: 'merge', label: 'Ready to Merge' },
    blocked_by_failed_subtask: { cls: 'failed', dot: 'failed', label: 'Blocked by Failed Subtask' },
    failed: { cls: 'failed', dot: 'failed', label: 'Failed' },
    decompose_failed: { cls: 'failed', dot: 'failed', label: 'Decompose Failed' },
    merged: { cls: 'merged', dot: 'merged', label: 'Merged' },
    cancelled: { cls: 'cancelled', dot: 'cancelled', label: 'Cancelled' },
  };
  const info = map[status] || { cls: 'running', dot: 'running', label: status };
  return `<div class="coord-mode-status-chip ${info.cls}">
    <span class="coord-mode-status-dot ${info.dot}"></span> ${info.label}
  </div>`;
}

function _coordModeHeader(data) {
  return `<div class="coord-mode-header">
    <div class="coord-mode-job-title">${esc(data.title)}</div>
    <div class="coord-mode-job-project">${esc(data.project || '')}</div>
    ${_coordModeStatusChip(data.status)}
  </div>`;
}

// ── Phase Diagram (flexbox) ─────────────────────────────────────────

function _coordModePhaseDiagram(data) {
  const subtasks = data.subtasks || [];
  const phases = _coordDetailGroupByPhase(subtasks);
  if (phases.length === 0) return '';
  const coordId = data.id;

  let html = '<div class="coord-phase-diagram">';
  for (let i = 0; i < phases.length; i++) {
    const [phaseNum, phaseSubs] = phases[i];
    if (i > 0) {
      html += '<div class="coord-phase-arrow">▶</div>';
    }
    html += `<div class="coord-phase-col">
      <div class="coord-phase-col-label">Phase ${phaseNum}</div>`;
    for (const sub of phaseSubs) {
      const st = sub.status || 'pending';
      const boxCls = st === 'completed' ? 'completed'
        : st === 'running' ? 'running'
        : (st === 'failed' || st === 'timeout') ? 'failed'
        : st === 'skipped' ? 'skipped'
        : st === 'paused_input' ? 'paused_input'
        : 'waiting';
      const statusLabel = st === 'completed' ? '✅ Complete'
        : st === 'running' ? '<span class="coord-phase-spinner"></span> Running'
        : (st === 'failed' || st === 'timeout') ? '❌ Failed'
        : st === 'skipped' ? '⏭ Skipped'
        : st === 'paused_input' ? '⚠️ Needs Input'
        : '⏸ Waiting';

      const outputOpen = _coordSubtaskOutputOpen.has(sub.id);
      const outputSection = `
        <div class="coord-subtask-output-toggle">
          <button class="coord-subtask-output-btn" onclick="event.stopPropagation();_coordToggleSubtaskOutput(${sub.id},${coordId})">${outputOpen ? '▲ Hide Output' : '▼ View Output'}</button>
        </div>
        <div id="coord-subtask-out-${sub.id}" class="coord-subtask-output-panel" style="display:${outputOpen ? 'block' : 'none'}">
          <pre id="coord-subtask-out-pre-${sub.id}" class="coord-subtask-output-pre"></pre>
        </div>`;

      const inputSection = st === 'paused_input' ? `
        <div class="coord-subtask-input-area">
          <div class="coord-subtask-input-question">${esc(sub.error_message || 'Claude is asking a question')}</div>
          <div class="coord-subtask-input-row">
            <input id="coord-subtask-input-${sub.id}" type="text" class="coord-subtask-input-field"
              placeholder="Type your response…"
              onkeydown="if(event.key==='Enter'){event.preventDefault();coordSubtaskRespond(${coordId},${sub.id},'coord-subtask-input-${sub.id}')}"
            />
            <button class="coord-subtask-input-send" onclick="coordSubtaskRespond(${coordId},${sub.id},'coord-subtask-input-${sub.id}')">Send</button>
          </div>
        </div>` : '';

      html += `<div class="coord-phase-box ${boxCls}">
        <div class="coord-phase-box-header">
          <span class="coord-phase-box-dot ${boxCls}"></span>
          <span class="coord-phase-box-title">${esc(sub.title)}</span>
        </div>
        <div class="coord-phase-box-status">${statusLabel}</div>
        ${inputSection}
        ${outputSection}
      </div>`;
    }
    html += '</div>';
  }
  html += '</div>';
  return html;
}

// ── Running State (#4712) ───────────────────────────────────────────

function _coordRunSubtaskState(sub) {
  const st = sub.status || 'pending';
  if (st === 'completed') return 'complete';
  if (st === 'running' || st === 'cancel_requested') return 'running';
  if (st === 'failed' || st === 'timeout') return 'failed';
  if (st === 'skipped' || st === 'canceled-by-parent' || st === 'orphaned_discarded') return 'complete';
  if (st === 'paused_input') return 'paused';
  return 'waiting';
}

function _coordRunStateMeta(state) {
  const C = COORD_CK;
  const map = {
    complete: { label: 'Complete', icon: 'check_circle', color: C.green, bg: C.greenDim, line: C.greenLine, border: C.greenLine },
    running: { label: 'Running', icon: 'progress_activity', color: C.amber, bg: C.amberDim, line: C.amberLine, border: C.amberLine },
    failed: { label: 'Failed', icon: 'error', color: C.red, bg: C.redDim, line: C.redLine, border: C.redLine },
    paused: { label: 'Paused', icon: 'pause_circle', color: C.yellow, bg: C.yellowDim, line: C.yellowLine, border: C.yellowLine },
    waiting: { label: 'Waiting', icon: 'hourglass_empty', color: C.textDim, bg: C.surfaceLo, line: C.border, border: C.borderHi },
  };
  return map[state] || map.waiting;
}

function _coordRunStatusPill(data, runningCount, pausedCount) {
  const C = COORD_CK;
  if (!runningCount) {
    return `<span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.yellow};background:${C.yellowDim};border:1px solid ${C.yellowLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('pause_circle', 15, true)}Paused</span>`;
  }
  const label = runningCount === 1 ? 'Running' : `${runningCount} running`;
  return `<span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};padding:4px 11px;border-radius:999px">
    <span style="width:8px;height:8px;border-radius:999px;background:${C.amber};box-shadow:0 0 0 3px ${C.amberDim};flex-shrink:0"></span>${label}${pausedCount ? ` · ${pausedCount} paused` : ''}
  </span>`;
}

function _coordRunAllSubtasks(data) {
  return Array.isArray(data.subtasks) ? data.subtasks : [];
}

function _coordRunRunningSubtasks(data) {
  return _coordRunAllSubtasks(data).filter(s => s.status === 'running' || s.status === 'cancel_requested');
}

function _coordRunEnsureActiveSession(data) {
  const running = _coordRunRunningSubtasks(data);
  if (!running.length) {
    _coordRunActiveSessionId = null;
    return null;
  }
  if (!_coordRunActiveSessionId || !running.some(s => String(s.id) === String(_coordRunActiveSessionId))) {
    _coordRunActiveSessionId = running[0].id;
  }
  return _coordRunActiveSessionId;
}

function _coordRunDepIds(sub, subtasks) {
  const raw = _coordGate1Deps(sub);
  const idSet = new Set(subtasks.map(s => String(s.id)));
  const out = [];
  for (const dep of raw) {
    if (idSet.has(String(dep))) {
      out.push(String(dep));
      continue;
    }
    const n = Number(dep);
    if (Number.isInteger(n)) {
      if (subtasks[n] && subtasks[n].id != null) out.push(String(subtasks[n].id));
      else if (subtasks[n - 1] && subtasks[n - 1].id != null) out.push(String(subtasks[n - 1].id));
    }
  }
  return [...new Set(out)];
}

function _coordRunDisplayId(sub, index) {
  return sub.key || sub.slug || `S${index + 1}`;
}

function _coordRunWorktree(data, sub, displayId) {
  return sub.worktree || sub.worktree_branch || sub.branch || `coord/${data?.id || 'job'}/sub/${String(displayId).toLowerCase()}`;
}

function _coordRunModelLabel(sub) {
  const cx = _coordGate1EffectiveComplexity(sub);
  const override = _coordGate1EffectiveModel(sub);
  return _coordGate1ModelLabel(cx, override);
}

function _coordRunStep(sub) {
  return sub.step || sub.current_step || sub.status_detail || (sub.status === 'running' ? 'working' : '');
}

function _coordRunElapsed(data) {
  const started = data.started_at || data.updated_at || data.created_at;
  return started ? _coordDetailElapsed(started, null) : '';
}

function _coordRunHeaderMeta(data) {
  const C = COORD_CK;
  const meta = [
    ['folder', data.project || 'Project'],
    ['account_tree', data.integration_branch || data.integrationBranch || data.branch || 'integration branch'],
    ['bolt', `max ${data.max_parallel || data.maxParallel || 4} parallel`],
  ];
  const elapsed = _coordRunElapsed(data);
  if (elapsed) meta.push(['timer', `${elapsed} elapsed`]);
  return meta.map(([icon, label], index) => `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:700;color:${index === 0 ? C.amberHi : C.textMuted};background:${C.surface};border:1px solid ${C.border};box-shadow:${C.shadowSoft};padding:3px 9px;border-radius:999px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_coordGate1Icon(icon, 13)}${esc(label)}</span>`).join('');
}

function _coordRunSegmented(value, options, onClickName) {
  const C = COORD_CK;
  return `<div style="display:inline-flex;align-items:center;gap:2px;background:${C.surfaceLo};border:1px solid ${C.border};border-radius:999px;padding:3px;box-shadow:${C.shadowSoft}">
    ${options.map(opt => `<button onclick="${onClickName}('${opt.id}')" style="display:inline-flex;align-items:center;gap:5px;border:0;border-radius:999px;padding:5px 10px;cursor:pointer;background:${value === opt.id ? C.surface : 'transparent'};color:${value === opt.id ? C.amberHi : C.textMuted};font-family:${C.sans};font-size:11px;font-weight:800;box-shadow:${value === opt.id ? C.shadowSoft : 'none'}">${_coordGate1Icon(opt.icon, 13, value === opt.id)}${esc(opt.label)}</button>`).join('')}
  </div>`;
}

function _coordRecoveryBannerHtml({ tone = 'danger', icon = 'warning', title = '', text = '', actions = '' } = {}) {
  const C = COORD_CK;
  const tones = {
    danger: { color: C.red, bg: C.redDim, line: C.redLine },
    warn: { color: C.yellow, bg: C.yellowDim, line: C.yellowLine },
    info: { color: C.blue, bg: C.blueDim, line: C.blueLine },
  };
  const t = tones[tone] || tones.danger;
  return `<div data-coord-recovery-banner="${esc(tone)}" style="display:flex;align-items:flex-start;gap:12px;padding:13px 16px;border-radius:13px;background:${t.bg};border:1px solid ${t.line};box-shadow:${COORD_CK.shadowSoft}">
    <span style="width:30px;height:30px;border-radius:9px;flex-shrink:0;display:grid;place-items:center;background:${t.color};color:${C.surface}">${_coordGate1Icon(icon, 18, true)}</span>
    <div style="flex:1;min-width:0">
      <div style="font-size:13.5px;font-weight:800;color:${C.textHi};line-height:1.25">${esc(title)}</div>
      <div style="font-size:11.5px;color:${C.text};line-height:1.5;margin-top:2px">${esc(text)}</div>
    </div>
    ${actions ? `<div style="display:flex;gap:8px;align-items:center;flex-shrink:0;flex-wrap:wrap">${actions}</div>` : ''}
  </div>`;
}

function _coordRecoveryRunBanner(data, subtasks, running) {
  const failed = subtasks.find(s => s.status === 'failed' || s.status === 'timeout');
  if (failed) {
    const idx = subtasks.findIndex(s => String(s.id) === String(failed.id));
    const id = _coordRunDisplayId(failed, idx);
    const mode = failed.status === 'timeout' ? 'timed out' : 'failed';
    const detail = failed.error_message || failed.detail || failed.status_detail || 'Work is preserved on its worktree. Retry, skip, or cancel the coordinator.';
    return _coordRecoveryBannerHtml({
      tone: 'danger',
      icon: 'error',
      title: `Run paused - ${id} ${mode}`,
      text: detail,
      actions: `<button onclick="coordSubtaskRetry(${data.id},${JSON.stringify(failed.id)})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${COORD_CK.redLine};background:${COORD_CK.surface};color:${COORD_CK.red};border-radius:8px;padding:6px 10px;font-family:${COORD_CK.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry</button>
        <button onclick="coordSubtaskSkip(${data.id},${JSON.stringify(failed.id)})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${COORD_CK.border};background:${COORD_CK.surface};color:${COORD_CK.text};border-radius:8px;padding:6px 10px;font-family:${COORD_CK.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('skip_next', 13)}Skip</button>
        <button onclick="_coordModeConfirmCancelRunning(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${COORD_CK.redLine};background:${COORD_CK.redDim};color:${COORD_CK.red};border-radius:8px;padding:6px 10px;font-family:${COORD_CK.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel job</button>`,
    });
  }
  const resumeText = data.resume_summary || data.recovery_summary || data.resume_notice || data.last_resume_summary || '';
  const reconciled = data.reconciled_count || data.recovered_subtasks || data.orphan_commits_credited || 0;
  if (resumeText || reconciled) {
    return _coordRecoveryBannerHtml({
      tone: 'info',
      icon: 'restart_alt',
      title: 'Resumed after a restart',
      text: resumeText || `Orbit restarted, reconciled ${reconciled} orphan commit${Number(reconciled) === 1 ? '' : 's'} from git, and re-drove the next subtask.`,
    });
  }
  if (!running.length && ['approved_gate1', 'executing', 'executing_starting', 'running'].includes(data.status)) {
    return _coordRecoveryBannerHtml({
      tone: 'warn',
      icon: 'hourglass_empty',
      title: 'No active session - coordinator is being checked',
      text: data.resume_error || data.status_detail || 'No live subtask process is attached. Orbit will reconcile committed work from git, re-drive the next subtask, or surface a concrete failure instead of leaving this run silently waiting.',
    });
  }
  return '';
}

function _coordRunPhaseBox(data, sub, index, activeId) {
  const C = COORD_CK;
  const state = _coordRunSubtaskState(sub);
  const meta = _coordRunStateMeta(state);
  const selected = activeId != null && String(sub.id) === String(activeId);
  const displayId = _coordRunDisplayId(sub, index);
  const cx = _coordGate1EffectiveComplexity(sub);
  const tier = _coordGate1TierMeta(cx);
  const allSubtasks = _coordRunAllSubtasks(data);
  const deps = _coordRunDepIds(sub, allSubtasks);
  const priorPhases = allSubtasks.filter(candidate => Number(candidate.phase || 1) < Number(sub.phase || 1));
  const implicitWait = priorPhases.length ? `waits: Phase ${Math.max(...priorPhases.map(candidate => Number(candidate.phase || 1)))}` : '';
  const depText = [implicitWait, deps.length ? `after: ${deps.map(d => esc(String(d))).join(', ')}` : ''].filter(Boolean).join(' · ') || 'no explicit deps';
  const err = sub.error_message || sub.detail || '';
  const opacity = state === 'waiting' ? '0.82' : '1';
  return `<div id="coord-run-box-${sub.id}" data-coord-run-box="1" data-subtask-id="${esc(sub.id)}" data-deps="${esc(JSON.stringify(deps))}" onclick="_coordRunSelectSession(${JSON.stringify(sub.id)})" style="position:relative;width:282px;background:${C.surface};border-radius:13px;border:1.5px ${state === 'waiting' ? 'dashed' : 'solid'} ${selected ? C.amber : meta.border};border-left:3px solid ${meta.color};box-shadow:${selected ? `0 0 0 2px ${C.amberLine}, ${C.shadowSoft}` : C.shadowSoft};overflow:hidden;opacity:${opacity};cursor:pointer">
    <div style="padding:12px 14px">
      <div style="display:flex;align-items:flex-start;gap:8px">
        <span style="width:9px;height:9px;border-radius:999px;background:${meta.color};margin-top:4px;flex-shrink:0;box-shadow:${state === 'running' ? `0 0 0 3px ${C.amberDim}` : 'none'}"></span>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:7px;min-width:0">
            <span style="font-family:${C.mono};font-size:10.5px;font-weight:800;color:${C.textDim};text-transform:uppercase">${esc(displayId)}</span>
            <span style="font-size:13.5px;font-weight:800;color:${C.textHi};line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(sub.title || displayId)}</span>
          </div>
          <div style="font-size:11px;color:${C.textMuted};line-height:1.4;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(_coordRunStep(sub) || err || depText)}</div>
        </div>
        ${selected ? `<span style="display:inline-flex;align-items:center;gap:3px;font-size:9.5px;font-weight:800;text-transform:uppercase;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};padding:2px 7px;border-radius:999px">${_coordGate1Icon('visibility', 10, true)}Viewing</span>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:10px">
        <span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:${tier.color};background:${tier.bg};border:1px solid ${tier.line};padding:2px 8px;border-radius:999px">${_coordGate1Icon(tier.icon, 12, true)}${tier.label}</span>
        <span style="font-family:${C.mono};font-size:10.5px;color:${C.textMuted};background:${C.surfaceLo};border:1px solid ${C.border};border-radius:999px;padding:2px 7px">${esc(_coordRunModelLabel(sub))}</span>
        <div style="flex:1"></div>
        <span style="font-family:${C.mono};font-size:10px;color:${C.textDim};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:116px">${depText}</span>
      </div>
      ${state === 'paused' ? `<div style="margin-top:9px;padding:8px 9px;border-radius:8px;background:${C.yellowDim};border:1px solid ${C.yellowLine};font-size:11px;color:${C.text};line-height:1.4">${esc(err || 'Waiting for input.')}</div>` : ''}
      ${state === 'failed' ? `<div style="display:flex;align-items:center;gap:7px;margin-top:10px;flex-wrap:wrap">
        <button onclick="coordSubtaskRetry(${data.id},${JSON.stringify(sub.id)})" style="display:inline-flex;align-items:center;gap:4px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:4px 8px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 12)}Retry</button>
        <button onclick="coordSubtaskSkip(${data.id},${JSON.stringify(sub.id)})" style="display:inline-flex;align-items:center;gap:4px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:4px 8px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('skip_next', 12)}Skip</button>
        <button onclick="_coordModeConfirmCancelRunning(${data.id})" style="display:inline-flex;align-items:center;gap:4px;border:1px solid ${C.border};background:${C.surface};color:${C.textMuted};border-radius:8px;padding:4px 8px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 12)}Cancel job</button>
      </div>` : ''}
    </div>
  </div>`;
}

function _coordRunPhaseDiagram(data, activeId) {
  const C = COORD_CK;
  const subtasks = _coordRunAllSubtasks(data);
  const phases = _coordDetailGroupByPhase(subtasks);
  if (!phases.length) return '';
  let globalIndex = 0;
  return `<div id="coord-run-diagram-wrap" style="position:relative;overflow:auto;padding:2px 2px 16px;min-height:240px">
    <svg id="coord-run-arrow-layer" style="position:absolute;inset:0;pointer-events:none;z-index:0;overflow:visible"></svg>
    <div id="coord-run-phase-cols" style="position:relative;z-index:1;display:flex;gap:56px;align-items:flex-start;min-width:max-content">
      ${phases.map(([phaseNum, phaseSubs]) => {
        const done = phaseSubs.filter(s => _coordRunSubtaskState(s) === 'complete').length;
        const col = `<div style="display:flex;flex-direction:column;gap:16px;width:282px;flex:0 0 282px">
          <div style="display:flex;align-items:center;gap:8px;padding-bottom:2px">
            <span style="font-size:11px;font-weight:800;color:${C.textHi};letter-spacing:1.1px;text-transform:uppercase">Phase ${esc(phaseNum)}</span>
            <span style="font-size:10px;font-weight:700;color:${C.textMuted};background:${C.surfaceLo};border:1px solid ${C.border};padding:1px 8px;border-radius:999px">${phaseSubs.length > 1 ? 'parallel' : 'sequential'}</span>
            <div style="flex:1;height:1px;background:${C.border}"></div>
            <span style="font-family:${C.mono};font-size:10.5px;color:${C.textMuted}">${done}/${phaseSubs.length}</span>
          </div>
          ${phaseSubs.map(sub => _coordRunPhaseBox(data, sub, globalIndex++, activeId)).join('')}
        </div>`;
        return col;
      }).join('')}
    </div>
  </div>`;
}

function _coordRunPhaseList(data, activeId) {
  const C = COORD_CK;
  const subtasks = _coordRunAllSubtasks(data);
  const phases = _coordDetailGroupByPhase(subtasks);
  let globalIndex = 0;
  return `<div style="display:flex;flex-direction:column;gap:18px;overflow:auto;padding-right:4px">
    ${phases.map(([phaseNum, phaseSubs]) => `<div>
      <div style="display:flex;align-items:center;gap:9px;margin-bottom:9px">
        <span style="font-size:12px;font-weight:800;color:${C.textHi}">Phase ${esc(phaseNum)}</span>
        <span style="font-size:11px;color:${C.textMuted}">${phaseSubs.length > 1 ? '(parallel)' : '(after previous phase)'}</span>
        <div style="flex:1;height:1px;background:${C.border}"></div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${phaseSubs.map(sub => {
          const idx = globalIndex++;
          const state = _coordRunSubtaskState(sub);
          const meta = _coordRunStateMeta(state);
          const selected = activeId != null && String(sub.id) === String(activeId);
          const displayId = _coordRunDisplayId(sub, idx);
          const cx = _coordGate1EffectiveComplexity(sub);
          const tier = _coordGate1TierMeta(cx);
          return `<div data-coord-run-list-row="1" data-subtask-id="${esc(sub.id)}" onclick="_coordRunSelectSession(${JSON.stringify(sub.id)})" style="display:flex;align-items:center;gap:11px;padding:10px 14px;background:${C.surface};border-radius:10px;border:1px solid ${selected ? C.amberLine : C.border};border-left:3px solid ${meta.color};box-shadow:${selected ? `0 0 0 2px ${C.amberLine}` : C.shadowSoft};cursor:pointer">
            <span style="width:9px;height:9px;border-radius:999px;background:${meta.color};flex-shrink:0"></span>
            <span style="font-family:${C.mono};font-size:10.5px;font-weight:800;color:${C.textDim}">${esc(displayId)}</span>
            <span style="font-size:13.5px;font-weight:700;color:${C.textHi};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sub.title || displayId)}</span>
            ${selected ? `<span style="display:inline-flex;align-items:center;gap:3px;font-size:9.5px;font-weight:800;text-transform:uppercase;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};padding:1px 6px;border-radius:999px">${_coordGate1Icon('visibility', 10, true)}Viewing</span>` : ''}
            <div style="flex:1"></div>
            <span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:${tier.color};background:${tier.bg};border:1px solid ${tier.line};padding:2px 8px;border-radius:999px">${_coordGate1Icon(tier.icon, 12, true)}${tier.label}</span>
            <span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:${meta.color};background:${meta.bg};border:1px solid ${meta.line};padding:2px 8px;border-radius:999px">${_coordGate1Icon(meta.icon, 12, state === 'complete' || state === 'failed')}${meta.label}</span>
          </div>`;
        }).join('')}
      </div>
    </div>`).join('')}
  </div>`;
}

function _coordRunPlaceholderLines(sub, active) {
  const step = _coordRunStep(sub);
  if (active && _coordModeCliBuffer) return esc(_coordModeCliBuffer);
  const C = COORD_CK;
  return `<span style="color:${C.termMuted}">waiting for live output${step ? ` - ${esc(step)}` : ''}</span>`;
}

function _coordRunTerminal(sub, active, height) {
  const C = COORD_CK;
  const sizeClass = height <= 100 ? ' coord-run-terminal--tile' : '';
  return `<div id="coord-mode-cli-output-${sub.id}" data-coord-run-terminal="${esc(String(sub.id))}" class="coord-run-terminal${sizeClass}" style="height:${height}px;min-height:0;margin:0;padding:0;background:${C.termBase};color:${C.termText};overflow:hidden">${_coordRunPlaceholderLines(sub, active)}</div>`;
}

function _coordRunSessionMeta(data, sub) {
  const C = COORD_CK;
  const displayId = _coordRunDisplayId(sub, _coordRunAllSubtasks(data).findIndex(s => String(s.id) === String(sub.id)));
  const cx = _coordGate1EffectiveComplexity(sub);
  const tier = _coordGate1TierMeta(cx);
  const worktree = _coordRunWorktree(data, sub, displayId);
  return `<div style="display:flex;align-items:center;gap:8px;padding:6px 14px;background:${C.termHeader};border-bottom:1px solid ${C.advisorSoft}">
    <span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;font-family:${C.mono};color:${C.borderHi};background:${C.advisorSoft};padding:2px 7px;border-radius:5px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_coordGate1Icon('account_tree', 11)}${esc(worktree)}</span>
    <span style="display:inline-flex;align-items:center;gap:4px;font-size:9.5px;color:${tier.color}">${_coordGate1Icon(tier.icon, 11, true)}<strong style="font-weight:800">${tier.label}</strong> · ${esc(_coordRunModelLabel(sub))}</span>
    <div style="flex:1"></div>
    ${_coordRunStep(sub) ? `<span style="font-family:${C.mono};font-size:9.5px;color:${C.textMuted}">› ${esc(_coordRunStep(sub))}</span>` : ''}
  </div>`;
}

function _coordRunDock(data, activeId) {
  const C = COORD_CK;
  const subtasks = _coordRunAllSubtasks(data);
  const running = _coordRunRunningSubtasks(data);
  const multi = running.length > 1;
  const active = running.find(s => String(s.id) === String(activeId)) || running[0];
  const failed = subtasks.find(s => _coordRunSubtaskState(s) === 'failed' || _coordRunSubtaskState(s) === 'paused');
  if (!running.length) {
    return `<div style="display:flex;align-items:center;gap:10px;padding:11px 14px;border-radius:12px;border:1px solid ${C.borderHi};background:${C.surfaceHi};box-shadow:${C.shadowSoft}">
      <span style="color:${C.textMuted}">${_coordGate1Icon('pause_circle', 16)}</span>
      <span style="font-size:12px;font-weight:800;color:${C.textHi}">No active session - run paused</span>
      <span style="font-size:11.5px;color:${C.textMuted};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${failed ? `${esc(failed.title || 'A subtask')} exited; choose Retry or Cancel.` : 'Nothing is executing right now.'}</span>
      <div style="flex:1"></div>
      ${failed ? `<button onclick="_coordModeRetryFailed()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry failed</button>` : ''}
    </div>`;
  }

  const collapsedLine = `<span style="display:inline-flex;align-items:center;gap:5px;min-width:0;font-family:${C.mono};font-size:10.5px;color:${C.textMuted};overflow:hidden">
    <span style="color:${C.amber}">&#9679;</span>
    <span>${running.length} running</span>
    <span style="color:${C.textDim}">·</span>
    <span style="font-weight:800;color:${C.amberHi}">${esc(_coordRunDisplayId(active, subtasks.findIndex(s => String(s.id) === String(active.id))))}</span>
    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(_coordRunStep(active) || 'working')}</span>
    <span style="color:${C.amber}">▌</span>
  </span>`;

  let body = '';
  if (!_coordRunDockCollapsed) {
    if (!multi) {
      body = `${_coordRunSessionMeta(data, running[0])}${_coordRunTerminal(running[0], true, 140)}`;
    } else if (_coordRunDockView === 'tiles') {
      body = `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;background:${C.advisorSoft}">
        ${running.map(s => {
          const selected = String(s.id) === String(active.id);
          const idx = subtasks.findIndex(x => String(x.id) === String(s.id));
          return `<div onclick="_coordRunSelectSession(${JSON.stringify(s.id)})" style="background:${C.termBase};box-shadow:${selected ? `inset 0 0 0 2px ${C.amber}` : 'none'};cursor:pointer">
            <div style="display:flex;align-items:center;gap:7px;padding:8px 12px;background:${C.termHeader};border-bottom:1px solid ${C.advisorSoft}">
              <span style="width:7px;height:7px;border-radius:999px;background:${C.amber};box-shadow:0 0 0 3px ${C.amberDim};flex-shrink:0"></span>
              <span style="font-family:${C.mono};font-size:10px;font-weight:800;color:${C.amberHi}">${esc(_coordRunDisplayId(s, idx))}</span>
              <span style="font-size:11.5px;font-weight:700;color:${C.termText};max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.title)}</span>
              <div style="flex:1"></div>
              <span style="font-family:${C.mono};font-size:9.5px;color:${C.textMuted}">${esc(_coordDetailElapsed(s.started_at, null) || '')}</span>
            </div>
            ${_coordRunTerminal(s, selected, 84)}
          </div>`;
        }).join('')}
      </div>`;
    } else {
      body = `<div style="display:flex;background:${C.termHeader};border-bottom:1px solid ${C.advisorSoft}">
        ${running.map(s => {
          const selected = String(s.id) === String(active.id);
          const idx = subtasks.findIndex(x => String(x.id) === String(s.id));
          return `<button onclick="_coordRunSelectSession(${JSON.stringify(s.id)})" title="${esc(s.title)}" style="display:flex;align-items:center;gap:7px;padding:9px 14px;cursor:pointer;border:0;border-right:1px solid ${C.advisorSoft};border-top:2px solid ${selected ? C.amber : 'transparent'};background:${selected ? C.termBase : 'transparent'};color:${selected ? C.termText : C.termMuted};min-width:0;font-family:${C.sans}">
            <span style="width:7px;height:7px;border-radius:999px;background:${selected ? C.amber : C.textMuted};flex-shrink:0"></span>
            <span style="font-family:${C.mono};font-size:10.5px;font-weight:800;color:${selected ? C.amberHi : C.textMuted}">${esc(_coordRunDisplayId(s, idx))}</span>
            <span style="font-size:11.5px;font-weight:${selected ? '700' : '600'};max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.title)}</span>
            <span style="font-family:${C.mono};font-size:10px;color:${C.termMuted};margin-left:2px">${esc(_coordDetailElapsed(s.started_at, null) || '')}</span>
          </button>`;
        }).join('')}
        <div style="flex:1;border-top:2px solid transparent"></div>
      </div>${_coordRunSessionMeta(data, active)}${_coordRunTerminal(active, true, 138)}`;
    }
  }

  return `<div style="border-radius:12px;overflow:hidden;border:1px solid ${C.borderHi};box-shadow:${C.shadowSoft}">
    <div style="display:flex;align-items:center;gap:10px;padding:8px 13px;background:${C.surfaceHi};border-bottom:${_coordRunDockCollapsed ? 'none' : `1px solid ${C.border}`}">
      <span style="color:${C.amber}">${_coordGate1Icon('terminal', 15)}</span>
      <span style="font-size:12px;font-weight:800;color:${C.textHi}">Live output</span>
      <span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:800;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};padding:2px 8px;border-radius:999px">${running.length === 1 ? 'Running' : `${running.length} running`}</span>
      ${_coordRunDockCollapsed ? collapsedLine : ''}
      <div style="flex:1"></div>
      ${(!_coordRunDockCollapsed && multi) ? _coordRunSegmented(_coordRunDockView, [{ id: 'tabs', icon: 'view_sidebar', label: 'Focus' }, { id: 'tiles', icon: 'grid_view', label: 'Tile all' }], '_coordRunSetDockView') : ''}
      <button onclick="_coordRunToggleDock()" title="${_coordRunDockCollapsed ? 'Show output' : 'Collapse output'}" style="width:26px;height:26px;border-radius:7px;background:${C.surface};border:1px solid ${C.border};color:${C.textMuted};display:grid;place-items:center;cursor:pointer;padding:0">${_coordGate1Icon(_coordRunDockCollapsed ? 'keyboard_arrow_up' : 'keyboard_arrow_down', 18)}</button>
    </div>
    ${body}
  </div>`;
}

function _coordModeRenderRunning(data) {
  const C = COORD_CK;
  const subtasks = _coordRunAllSubtasks(data);
  const running = _coordRunRunningSubtasks(data);
  const paused = subtasks.filter(s => s.status === 'paused_input');
  const completed = subtasks.filter(s => _coordRunSubtaskState(s) === 'complete').length;
  const total = subtasks.length || 1;
  const activeId = _coordRunEnsureActiveSession(data);
  const progressPct = Math.max(0, Math.min(100, (completed / total) * 100));
  const recoveryBanner = _coordRecoveryRunBanner(data, subtasks, running);
  const forceReset = ['executing', 'executing_starting', 'approved_gate1'].includes(data.status)
    ? `<button onclick="_coordModeForceReset(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Force Reset</button>`
    : '';

  return `<div style="min-height:100%;display:flex;flex-direction:column;background:${C.bg};font-family:${C.sans};color:${C.text};margin:-32px -40px -40px;padding:20px 30px 0">
    <div style="display:flex;align-items:flex-start;gap:14px;flex-shrink:0">
      <div style="flex:1;min-width:0">
        <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">${esc(data.title || 'Coordinator job')}</h1>
        <div style="display:flex;align-items:center;gap:10px;margin-top:7px;flex-wrap:wrap">${_coordRunHeaderMeta(data)}</div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:9px">
        ${_coordRunStatusPill(data, running.length, paused.length)}
        ${_coordRunSegmented(_coordRunPhaseView, [{ id: 'diagram', icon: 'schema', label: 'Diagram' }, { id: 'list', icon: 'format_list_bulleted', label: 'List' }], '_coordRunSetPhaseView')}
      </div>
    </div>

    <div style="position:relative;flex:1 1 auto;min-height:0;margin-top:18px">
      <div style="height:100%;overflow:hidden;display:flex;flex-direction:column">
        ${recoveryBanner ? `<div style="margin-bottom:12px;flex-shrink:0">${recoveryBanner}</div>` : ''}
        <div style="display:flex;align-items:center;gap:9px;margin-bottom:10px;flex-shrink:0">
          <span style="font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted}">${_coordRunPhaseView === 'diagram' ? 'Phase diagram' : 'Phases'}</span>
          <span style="font-family:${C.mono};font-size:10.5px;color:${C.textDim}">${subtasks.length}</span>
        </div>
        <div style="flex:1;min-height:0;overflow:hidden">
          ${_coordRunPhaseView === 'diagram' ? _coordRunPhaseDiagram(data, activeId) : _coordRunPhaseList(data, activeId)}
        </div>
      </div>
      <div style="position:absolute;left:0;right:0;bottom:0;height:38px;pointer-events:none;background:linear-gradient(to bottom, ${C.amberSoft}, ${C.bg})"></div>
    </div>

    <div style="flex-shrink:0;margin-top:8px">${_coordRunDock(data, activeId)}</div>

    <div style="flex-shrink:0;display:flex;align-items:center;gap:14px;padding:13px 2px 16px;border-top:1px solid ${C.border};margin-top:10px">
      <div style="flex:1">
        <div style="height:8px;border-radius:999px;background:${C.bgRaised};overflow:hidden;border:1px solid ${C.border}">
          <div style="height:100%;width:${progressPct}%;background:${C.amber};border-radius:999px"></div>
        </div>
      </div>
      <span class="coord-mode-progress" style="font-size:12.5px;font-weight:800;color:${C.textHi};white-space:nowrap">${completed} of ${subtasks.length} complete${running.length ? ` · ${running.length} running` : ''}</span>
      ${forceReset}
      <button onclick="_coordModeConfirmCancelRunning(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('stop_circle', 13)}Stop (keep what's done)</button>
    </div>
  </div>`;
}

function _coordRunSetPhaseView(view) {
  _coordRunPhaseView = view === 'list' ? 'list' : 'diagram';
  if (_coordModeData) {
    const content = document.getElementById('coord-mode-content');
    if (content) {
      content.innerHTML = _coordModeRenderRunning(_coordModeData);
      _coordRunAfterRender(_coordModeData);
    }
  }
}

function _coordRunSetDockView(view) {
  _coordRunDockView = view === 'tiles' ? 'tiles' : 'tabs';
  if (_coordModeData) {
    const content = document.getElementById('coord-mode-content');
    if (content) {
      content.innerHTML = _coordModeRenderRunning(_coordModeData);
      _coordRunAfterRender(_coordModeData);
    }
  }
}

function _coordRunToggleDock() {
  _coordRunDockCollapsed = !_coordRunDockCollapsed;
  if (_coordModeData) {
    const content = document.getElementById('coord-mode-content');
    if (content) {
      content.innerHTML = _coordModeRenderRunning(_coordModeData);
      _coordRunAfterRender(_coordModeData);
    }
  }
}

function _coordRunSelectSession(subtaskId) {
  const sameSession = _coordRunActiveSessionId != null && String(_coordRunActiveSessionId) === String(subtaskId);
  _coordRunActiveSessionId = subtaskId;
  if (!sameSession) {
    _coordModeCliBuffer = _coordRunRawBuffers.get(String(subtaskId)) || '';
    _coordModeConnectCliStream(subtaskId);
  }
  if (_coordModeData) {
    const content = document.getElementById('coord-mode-content');
    if (content) {
      content.innerHTML = _coordModeRenderRunning(_coordModeData);
      _coordRunAfterRender(_coordModeData);
    }
  }
}

function _coordRunTerminalKey(subtaskId) {
  return String(subtaskId);
}

function _coordRunVisibleTerminalIds(data) {
  if (_coordRunDockCollapsed) return new Set();
  const running = _coordRunRunningSubtasks(data);
  if (!running.length) return new Set();
  if (running.length === 1 || _coordRunDockView !== 'tiles') {
    const active = running.find(s => String(s.id) === String(_coordRunActiveSessionId)) || running[0];
    return new Set([_coordRunTerminalKey(active.id)]);
  }
  return new Set(running.map(s => _coordRunTerminalKey(s.id)));
}

function _coordRunFitTerminalWhenReady(entry, attempt = 0) {
  if (!entry || entry._disposed || !entry._termOpened || !entry.term || !entry.fitAddon) return;
  // The CLI renderer owns this ready-gate. A synchronous fit after term.open()
  // can see an unmeasured cell and leave the terminal at xterm's 80-column default.
  if (typeof _pdCliFitAndResizeWhenReady === 'function') {
    _pdCliFitAndResizeWhenReady(entry);
    return;
  }
  let dimensions = null;
  try { dimensions = entry.fitAddon.proposeDimensions?.() || null; } catch {}
  if (dimensions?.cols > 0 && dimensions?.rows > 0) {
    try { fitTerminalWithPinning(entry.term, entry.fitAddon, entry); } catch {}
    return;
  }
  if (attempt < 20) requestAnimationFrame(() => _coordRunFitTerminalWhenReady(entry, attempt + 1));
}

function _coordRunDisposeTerminal(subtaskId) {
  const key = _coordRunTerminalKey(subtaskId);
  const entry = _coordRunTerminalEntries.get(key);
  if (!entry) return;
  entry._disposed = true;
  try { entry._resizeObserver?.disconnect(); } catch {}
  entry._resizeObserver = null;
  try { entry.term?.dispose(); } catch {}
  _coordRunTerminalEntries.delete(key);
}

function _coordRunDisposeAllTerminals() {
  for (const key of _coordRunTerminalEntries.keys()) _coordRunDisposeTerminal(key);
}

function _coordRunWriteRaw(subtaskId, rawOverride = null) {
  const entry = _coordRunTerminalEntries.get(_coordRunTerminalKey(subtaskId));
  const raw = rawOverride === null
    ? (_coordRunRawBuffers.get(_coordRunTerminalKey(subtaskId)) || '')
    : String(rawOverride || '');
  if (!entry || !raw || entry._disposed || !entry._termOpened) return;
  try {
    if (typeof cliPinnedWrite === 'function') cliPinnedWrite(entry, raw);
    else entry.term.write(raw);
  } catch { /* terminal disposal races are harmless */ }
}

function _coordRunEnsureTerminal(subtaskId) {
  const key = _coordRunTerminalKey(subtaskId);
  const host = document.getElementById(`coord-mode-cli-output-${key}`);
  if (!host) return;
  const existing = _coordRunTerminalEntries.get(key);
  if (existing && existing.container === host && !existing._disposed) {
    _coordRunFitTerminalWhenReady(existing);
    return;
  }
  if (existing) _coordRunDisposeTerminal(key);
  if (typeof Terminal === 'undefined' || typeof FitAddon === 'undefined') {
    host.textContent = _coordRunRawBuffers.get(key) || host.textContent || '';
    return;
  }

  const C = COORD_CK;
  const entry = {
    container: host,
    _pinnedToBottom: true,
    _termOpened: false,
    _disposed: false,
    _slug: `coordinator-${key}`,
  };
  try {
    const term = new Terminal({
      theme: typeof TERMINAL_THEME !== 'undefined' ? TERMINAL_THEME : { background: C.termBase, foreground: C.termText },
      fontFamily: "'Cascadia Code', 'Fira Code', 'JetBrains Mono', 'Consolas', monospace",
      fontSize: 12,
      lineHeight: 1.3,
      cursorBlink: false,
      cursorStyle: 'bar',
      scrollback: 1000,
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    host.textContent = '';
    term.open(host);
    entry.term = term;
    entry.fitAddon = fitAddon;
    entry._termOpened = true;
    _coordRunTerminalEntries.set(key, entry);
    _coordRunWriteRaw(key);
    if (typeof ResizeObserver !== 'undefined') {
      entry._resizeObserver = new ResizeObserver(() => _coordRunFitTerminalWhenReady(entry));
      entry._resizeObserver.observe(host);
    }
    _coordRunFitTerminalWhenReady(entry);
  } catch (err) {
    console.warn('[Coordinator] xterm live output initialization failed:', err);
    try { entry.term?.dispose(); } catch {}
  }
}

function _coordRunSyncTerminals(data) {
  const visible = _coordRunVisibleTerminalIds(data);
  for (const [key, entry] of _coordRunTerminalEntries) {
    if (!visible.has(key) || !entry.container?.isConnected) _coordRunDisposeTerminal(key);
  }
  for (const key of visible) _coordRunEnsureTerminal(key);
}

function _coordRunCloseStream(subtaskId) {
  const key = _coordRunTerminalKey(subtaskId);
  const es = _coordRunStreamEntries.get(key);
  if (!es) return;
  _coordRunStreamEntries.delete(key);
  try { es.close(); } catch {}
}

function _coordRunConnectStream(subtaskId) {
  const key = _coordRunTerminalKey(subtaskId);
  if (_coordRunStreamEntries.has(key) || !_coordModeJobId || typeof EventSource === 'undefined') return;
  const es = new EventSource(`/coordinators/${_coordModeJobId}/subtasks/${encodeURIComponent(key)}/stream`);
  _coordRunStreamEntries.set(key, es);
  es.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'snapshot') {
        _coordRunRawBuffers.set(key, String(msg.text || ''));
        _coordRunWriteRaw(key);
      } else if (msg.type === 'output') {
        const chunk = String(msg.text || '');
        const next = (_coordRunRawBuffers.get(key) || '') + chunk;
        _coordRunRawBuffers.set(key, next.slice(-100 * 1024));
        _coordRunWriteRaw(key, chunk);
      } else if (msg.type === 'done') {
        _coordRunCloseStream(key);
        _coordRunDisposeTerminal(key);
        return;
      }
      if (String(_coordRunActiveSessionId) === key) _coordModeCliBuffer = _coordRunRawBuffers.get(key) || '';
    } catch { /* ignore malformed SSE frames */ }
  };
  es.onerror = () => _coordRunCloseStream(key);
}

function _coordRunSyncStreams(data) {
  const running = new Set(_coordRunRunningSubtasks(data).map(s => _coordRunTerminalKey(s.id)));
  for (const key of _coordRunStreamEntries.keys()) {
    if (!running.has(key)) _coordRunCloseStream(key);
  }
  for (const key of running) _coordRunConnectStream(key);
}

function _coordRunAfterRender(data) {
  _coordRunSyncStreams(data);
  _coordRunSyncTerminals(data);
  if (_coordRunResizeObserver) {
    _coordRunResizeObserver.disconnect();
    _coordRunResizeObserver = null;
  }
  if (_coordRunPhaseView !== 'diagram') return;
  const wrap = document.getElementById('coord-run-diagram-wrap');
  if (!wrap) return;
  const measure = () => _coordRunMeasureDependencyArrows(data);
  requestAnimationFrame(measure);
  setTimeout(measure, 120);
  if (typeof ResizeObserver !== 'undefined') {
    _coordRunResizeObserver = new ResizeObserver(measure);
    _coordRunResizeObserver.observe(wrap);
    wrap.querySelectorAll('[data-coord-run-box="1"]').forEach(el => _coordRunResizeObserver.observe(el));
  }
  wrap.addEventListener('scroll', measure, { passive: true });
}

function _coordRunMeasureDependencyArrows(data) {
  const C = COORD_CK;
  const wrap = document.getElementById('coord-run-diagram-wrap');
  const svg = document.getElementById('coord-run-arrow-layer');
  if (!wrap || !svg) return;
  const subtasks = _coordRunAllSubtasks(data);
  const byId = new Map(subtasks.map(s => [String(s.id), s]));
  const boxes = new Map();
  wrap.querySelectorAll('[data-coord-run-box="1"]').forEach(el => boxes.set(String(el.dataset.subtaskId), el));
  const wr = wrap.getBoundingClientRect();
  const width = Math.max(wrap.scrollWidth, wrap.clientWidth);
  const height = Math.max(wrap.scrollHeight, wrap.clientHeight);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

  const anchor = (id, side) => {
    const el = boxes.get(String(id));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: (side === 'r' ? r.right : r.left) - wr.left + wrap.scrollLeft,
      y: r.top - wr.top + wrap.scrollTop + (r.height / 2),
    };
  };
  const curve = (a, b) => {
    const dx = Math.max(28, Math.abs(b.x - a.x) * 0.5);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x - 6} ${b.y}`;
  };
  const marker = (id, color) => `<marker id="${id}" markerWidth="9" markerHeight="9" refX="7" refY="4.5" orient="auto"><path d="M0 1 L7.5 4.5 L0 8 Z" fill="${color}"></path></marker>`;
  const defs = `<defs>${marker('coord-run-arrow-wait', C.borderHi)}${marker('coord-run-arrow-done', C.green)}${marker('coord-run-arrow-active', C.amber)}</defs>`;
  const paths = [];
  for (const sub of subtasks) {
    const deps = _coordRunDepIds(sub, subtasks);
    for (const depId of deps) {
      const dep = byId.get(String(depId));
      const a = anchor(depId, 'r');
      const b = anchor(sub.id, 'l');
      if (!a || !b) continue;
      const feedsRunning = _coordRunSubtaskState(sub) === 'running';
      const depDone = dep && _coordRunSubtaskState(dep) === 'complete';
      const stroke = feedsRunning ? C.amber : depDone ? C.green : C.borderHi;
      const markerId = feedsRunning ? 'coord-run-arrow-active' : depDone ? 'coord-run-arrow-done' : 'coord-run-arrow-wait';
      const dash = feedsRunning || depDone ? '' : ' stroke-dasharray="5 5"';
      const widthAttr = feedsRunning ? '2.4' : '2';
      paths.push(`<path d="${curve(a, b)}" fill="none" stroke="${stroke}" stroke-width="${widthAttr}"${dash} marker-end="url(#${markerId})" opacity="${feedsRunning || depDone ? '0.9' : '0.7'}"></path>`);
    }
  }
  svg.innerHTML = defs + paths.join('');
}

// ── Plan Review (Gate 1) ────────────────────────────────────────────

/**
 * Build a Mermaid flowchart definition from coordinator data.
 * Phase-level ordering connects all subtasks in phase N to all in phase N+1.
 * Explicit depends_on draws direct arrows between specific subtasks.
 * Subtask nodes with file conflicts get a ⚠️ suffix.
 */
function _coordBuildMermaidDef(data) {
  const subtasks = data.subtasks || [];
  if (!subtasks.length) return null;

  // Map subtask id → array index
  const idToIdx = new Map();
  subtasks.forEach((st, i) => idToIdx.set(st.id, i));

  // Group subtasks by phase
  const phases = _coordDetailGroupByPhase(subtasks);

  const lines = ['graph LR'];

  // Node definitions (labels truncated at 30 chars, ⚠️ if has conflicts)
  for (let i = 0; i < subtasks.length; i++) {
    const st = subtasks[i];
    const hasConflict = st.conflicts && st.conflicts.length > 0;
    const rawLabel = st.title.length > 30 ? st.title.slice(0, 29) + '…' : st.title;
    const label = rawLabel + (hasConflict ? ' ⚠️' : '');
    // Escape special Mermaid characters in labels
    const safeLbl = label.replace(/"/g, '#quot;').replace(/[[\](){}]/g, m => '#' + m.charCodeAt(0) + ';');
    lines.push(`  ST${i}["${safeLbl}"]`);
  }

  // Phase-level ordering arrows: all of phase N → all of phase N+1
  const seenArrows = new Set();
  for (let pi = 0; pi < phases.length - 1; pi++) {
    const [, currSubs] = phases[pi];
    const [, nextSubs] = phases[pi + 1];
    for (const curr of currSubs) {
      const ci = idToIdx.get(curr.id);
      for (const next of nextSubs) {
        const ni = idToIdx.get(next.id);
        if (ci === undefined || ni === undefined) continue;
        const key = `${ci}->${ni}`;
        if (!seenArrows.has(key)) {
          seenArrows.add(key);
          lines.push(`  ST${ci} --> ST${ni}`);
        }
      }
    }
  }

  // Explicit depends_on arrows (supplemental, may overlap phase arrows — dedup)
  // #840-B: parse string-valued depends_on lazily here too — SQLite stores it
  // as JSON TEXT; most API reads already parse it, but if a call site hands
  // us the raw string we shouldn't silently render zero arrows.
  for (let i = 0; i < subtasks.length; i++) {
    const st = subtasks[i];
    let deps = [];
    if (Array.isArray(st.depends_on)) {
      deps = st.depends_on;
    } else if (typeof st.depends_on === 'string' && st.depends_on) {
      try { const parsed = JSON.parse(st.depends_on); if (Array.isArray(parsed)) deps = parsed; } catch { /* leave empty */ }
    }
    for (const depId of deps) {
      const di = idToIdx.get(depId);
      if (di === undefined || di === i) continue;
      const key = `${di}->${i}`;
      if (!seenArrows.has(key)) {
        seenArrows.add(key);
        lines.push(`  ST${di} --> ST${i}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * Async post-render: builds the Mermaid SVG and injects it into the
 * #coord-gate1-mermaid placeholder after Gate 1 HTML is in the DOM.
 */
async function _coordGate1RenderMermaid(data) {
  const container = document.getElementById('coord-gate1-mermaid');
  if (!container) return;
  const C = COORD_CK;

  const def = _coordBuildMermaidDef(data);
  if (!def) {
    container.innerHTML = `<div style="font-size:12px;color:${C.textMuted}">No subtasks to display.</div>`;
    return;
  }

  try {
    if (!window.mermaid) await window.loadDashboardScript('/vendor/mermaid.min.js');
    if (!container.isConnected) return;
    window.mermaid.initialize({
      startOnLoad: false,
      theme: 'neutral',
      flowchart: { curve: 'basis', useMaxWidth: true, htmlLabels: true },
      themeVariables: {
        primaryColor: C.surfaceLo,
        primaryTextColor: C.textHi,
        primaryBorderColor: C.borderHi,
        lineColor: C.borderHi,
        secondaryColor: C.bg,
        tertiaryColor: C.surfaceHi,
        edgeLabelBackground: C.surfaceHi,
        fontFamily: C.sans,
        fontSize: '12px',
      },
    });
    const uniqueId = 'coord-mermaid-svg-' + Date.now();
    const { svg } = await window.mermaid.render(uniqueId, def);
    if (!container.isConnected) return;
    container.innerHTML = svg;
    const svgEl = container.querySelector('svg');
    if (svgEl) {
      svgEl.style.maxWidth = '100%';
      svgEl.style.height = 'auto';
      svgEl.style.maxHeight = '400px';
      svgEl.removeAttribute('width');
      svgEl.querySelectorAll('text').forEach(t => t.style.fontSize = '12px');
      const vb = svgEl.getAttribute('viewBox');
      if (vb) {
        const parts = vb.split(/\s+/).map(Number);
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        }
      }
    }
  } catch (err) {
    console.warn('[coord] Mermaid render failed:', err);
    container.innerHTML = `<div style="font-size:11px;color:${C.textMuted};padding:4px">Diagram render failed: ${esc(err.message)}</div>`;
  }
}

// ── Gate 1 sub-prompt card helpers ─────────────────────────────────

function _coordGate1ParseComplexity(promptText) {
  if (!promptText) return null;
  const m = promptText.match(/^complexity:\s*(low|medium|high)\s*$/im);
  return m ? m[1].toLowerCase() : null;
}

function _coordGate1ModelLabel(complexity, modelOverride) {
  // An explicit per-subtask model override bypasses tier routing — show it verbatim.
  if (modelOverride && modelOverride.trim()) return `${modelOverride.trim()} (override)`;
  // Illustrative tier names only — the real model comes from Settings → Model Tiers.
  if (complexity === 'low')    return 'low tier';
  if (complexity === 'medium') return 'medium tier';
  if (complexity === 'high')   return 'high tier';
  return 'high tier';
}

// #3912: resolve a subtask's effective complexity for display/edit — edited value
// wins, then the persisted column, then any inline prompt tag, defaulting to high.
function _coordGate1EffectiveComplexity(sub) {
  if (_coordGate1EditedComplexity.has(sub.id)) return _coordGate1EditedComplexity.get(sub.id);
  if (sub.complexity && ['low', 'medium', 'high'].includes(String(sub.complexity).toLowerCase())) {
    return String(sub.complexity).toLowerCase();
  }
  return _coordGate1ParseComplexity(sub.prompt || '') || 'high';
}

function _coordGate1EffectiveModel(sub) {
  if (_coordGate1EditedModel.has(sub.id)) return _coordGate1EditedModel.get(sub.id);
  return sub.model || '';
}

function _coordGate1EtaLabel(complexity) {
  if (complexity === 'low')    return '~1m';
  if (complexity === 'medium') return '~3m';
  if (complexity === 'high')   return '~5m';
  return 'N/A';
}

function _coordGate1Icon(name, size = 15, fill = false) {
  return `<span class="material-symbols-outlined" style="font-size:${size}px;line-height:${size}px;${fill ? "font-variation-settings:'FILL' 1;" : ''}">${name}</span>`;
}

function _coordGate1JsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) return parsed; } catch { /* ignore */ }
    return [value];
  }
  return [];
}

function _coordGate1TierMeta(tier) {
  const C = COORD_CK;
  const map = {
    low: { label: 'Low', icon: 'flash_on', color: C.green, bg: C.greenDim, line: C.greenLine, est: 0.08 },
    medium: { label: 'Med', icon: 'speed', color: C.blue, bg: C.blueDim, line: C.blueLine, est: 0.45 },
    high: { label: 'High', icon: 'bolt', color: C.amber, bg: C.amberDim, line: C.amberLine, est: 1.20 },
  };
  return map[tier] || map.high;
}

function _coordGate1DisplayId(_sub, index) {
  return `S${index + 1}`;
}

function _coordGate1FileList(sub) {
  return _coordGate1JsonArray(sub.files_touched || sub.filesTouched || sub.files || []);
}

function _coordGate1Deps(sub) {
  return _coordGate1JsonArray(sub.depends_on || sub.dependsOn || []);
}

function _coordGate1Worktree(data, sub, displayId) {
  return sub.worktree || sub.worktree_branch || sub.branch || `coord/${data?.id || 'job'}/sub/${String(displayId).toLowerCase()}`;
}

function _coordGate1AdvisorRows(data) {
  const adv = _coordParseAdvisor(data);
  if (!adv || !adv.applied) return [];
  const raw = adv.raw || {};
  const rawSubs = Array.isArray(raw.subtasks) ? raw.subtasks : [];
  const revSubs = Array.isArray(data.subtasks) ? data.subtasks : [];
  const rows = [];

  if ((raw.shared_context || '') !== (data.shared_context || '')) {
    rows.push({
      idx: rows.length,
      subIndex: null,
      kind: 'reworded',
      target: 'Shared context',
      note: 'The advisor rewrote the shared context that will be prepended to every subtask prompt.',
    });
  }

  const n = Math.max(rawSubs.length, revSubs.length);
  for (let i = 0; i < n; i++) {
    const rawSub = rawSubs[i];
    const revSub = revSubs[i];
    if (!rawSub && revSub) {
      rows.push({
        idx: rows.length,
        subIndex: i,
        kind: 'added',
        target: revSub.title || _coordGate1DisplayId(revSub, i),
        note: 'The advisor added this subtask to cover a missing part of the plan.',
      });
      continue;
    }
    if (rawSub && !revSub) {
      rows.push({
        idx: rows.length,
        subIndex: null,
        kind: 'conflict',
        target: rawSub.title || `Raw subtask ${i + 1}`,
        note: 'The advisor removed this raw subtask from the revised plan.',
      });
      continue;
    }
    const diffs = _coordAdvisorFieldDiff(rawSub, revSub);
    if (!diffs.length) continue;
    const splitLike = /split/i.test(diffs.map(d => `${d.before} ${d.after}`).join(' '));
    const hasConflict = _coordGate1FileList(revSub || {}).length && (revSub?.conflicts || []).length;
    rows.push({
      idx: rows.length,
      subIndex: i,
      kind: hasConflict ? 'conflict' : (splitLike ? 'split' : 'reworded'),
      target: revSub?.title || rawSub?.title || _coordGate1DisplayId(revSub || rawSub, i),
      note: diffs.slice(0, 3).map(d => `${d.label} changed`).join(', ') || 'The advisor revised this subtask.',
    });
  }

  if (!rows.length && Array.isArray(adv.changes)) {
    for (const change of adv.changes) {
      rows.push({
        idx: rows.length,
        subIndex: null,
        kind: /conflict/i.test(change) ? 'conflict' : /split/i.test(change) ? 'split' : 'reworded',
        target: 'Advisor change',
        note: String(change || ''),
      });
    }
  }
  return rows.map((row, idx) => ({ ...row, idx }));
}

function _coordGate1AdvisorMeta(kind) {
  const C = COORD_CK;
  const map = {
    added: { label: 'Added by advisor', icon: 'add_circle', color: C.green, bg: C.greenDim, line: C.greenLine },
    split: { label: 'Split by advisor', icon: 'call_split', color: C.advisor, bg: C.advisorDim, line: C.advisorLine },
    reworded: { label: 'Reworded by advisor', icon: 'edit', color: C.advisor, bg: C.advisorDim, line: C.advisorLine },
    conflict: { label: 'Conflict flagged', icon: 'warning', color: C.yellow, bg: C.yellowDim, line: C.yellowLine },
  };
  return map[kind] || map.reworded;
}

function _coordGate1AdvisorRowForSub(data, subIndex) {
  return _coordGate1AdvisorRows(data).find(row => row.subIndex === subIndex && !_coordGate1RevertedAdvisorRows.has(row.idx));
}

function _coordGate1AdvisorDiffHtml(data) {
  const C = COORD_CK;
  const adv = _coordParseAdvisor(data);
  if (!adv) return '';
  if (!adv.applied) {
    return `<div style="border-radius:14px;border:1px solid ${C.advisorLine};background:${C.advisorSoft};padding:12px 14px;color:${C.text};font-family:${C.sans};box-shadow:${C.shadowSoft}">
      <div style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;color:${C.advisor}">
        ${_coordGate1Icon('auto_fix_high', 16, true)}Advisor pass
      </div>
      <div style="margin-top:5px;font-size:12px;line-height:1.5;color:${C.textMuted}">Advisor${adv.model ? ' (' + esc(_coordAdvisorRoutingLabel(adv)) + ')' : ''} did not revise the plan${adv.error ? ` - ${esc(adv.error)}` : ''}.</div>
    </div>`;
  }

  const rows = _coordGate1AdvisorRows(data);
  const total = rows.length;
  const kept = rows.filter(row => !_coordGate1RevertedAdvisorRows.has(row.idx)).length;
  const version = kept === 0 && total ? 'raw' : 'revised';
  const summary = adv.summary || 'The advisor edits the plan only. Nothing runs until you approve.';
  const seg = (id, label, icon) => `<button onclick="_coordGate1SetAdvisorVersion('${id}')" style="display:inline-flex;align-items:center;gap:5px;border:0;border-radius:999px;padding:5px 10px;cursor:pointer;background:${version === id ? C.surface : 'transparent'};color:${version === id ? C.advisor : C.textMuted};font-family:${C.sans};font-size:11px;font-weight:700;box-shadow:${version === id ? C.shadowSoft : 'none'}">${_coordGate1Icon(icon, 13, id === 'revised')}${label}</button>`;

  return `<div style="border-radius:14px;overflow:hidden;border:1px solid ${C.advisorLine};background:linear-gradient(135deg, ${C.advisorSoft}, ${C.advisorDim});font-family:${C.sans};box-shadow:${C.shadowCard}">
    <div style="display:flex;align-items:center;flex-wrap:wrap;gap:9px;padding:10px 14px;border-bottom:1px dashed ${C.advisorLine};background:${C.advisorSoft}">
      <span style="color:${C.advisor}">${_coordGate1Icon('auto_fix_high', 16, true)}</span>
      <span style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${C.advisor}">Advisor pass</span>
      <span style="display:inline-flex;align-items:center;gap:5px;font-family:${C.mono};font-size:10.5px;color:${C.advisor}">${_coordGate1Icon('smart_toy', 12, true)}${esc(_coordAdvisorRoutingLabel(adv))}</span>
      <div style="flex:1"></div>
      <div style="display:inline-flex;align-items:center;gap:2px;background:${C.surfaceLo};border:1px solid ${C.advisorLine};border-radius:999px;padding:3px">
        ${seg('revised', 'Revised', 'auto_awesome')}
        ${seg('raw', 'Raw', 'history')}
      </div>
    </div>
    <div style="padding:14px 16px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px">
        <div style="font-size:12px;line-height:1.5;color:${C.text};flex:1">${esc(summary)}</div>
        <span id="coord-gate1-advisor-count" style="font-family:${C.mono};font-size:10.5px;font-weight:700;color:${C.advisor};background:${C.advisorDim};padding:2px 9px;border-radius:999px;white-space:nowrap">${kept} of ${total} kept</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:9px">
        ${rows.length ? rows.map(row => {
          const m = _coordGate1AdvisorMeta(row.kind);
          const off = _coordGate1RevertedAdvisorRows.has(row.idx);
          return `<div style="display:flex;gap:10px;align-items:flex-start;opacity:${off ? '0.55' : '1'};padding:8px 10px;border-radius:9px;background:${off ? C.surfaceLo : C.surface};border:1px solid ${off ? C.border : m.line}">
            <span style="width:22px;height:22px;border-radius:6px;flex-shrink:0;display:grid;place-items:center;background:${m.bg};border:1px solid ${m.line};color:${m.color}">${_coordGate1Icon(m.icon, 13, true)}</span>
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:baseline;gap:8px">
                <span style="font-size:9.5px;font-weight:700;color:${m.color};text-transform:uppercase;letter-spacing:0.4px">${esc(row.kind)}</span>
                <span style="font-size:12.5px;font-weight:700;color:${C.textHi};text-decoration:${off ? 'line-through' : 'none'}">${esc(row.target)}</span>
              </div>
              <div style="font-size:11.5px;color:${C.textMuted};line-height:1.45;margin-top:1px">${esc(row.note)}</div>
            </div>
            <button onclick="_coordGate1ToggleAdvisorRow(${row.idx})" style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;align-self:center;padding:5px 11px;border-radius:7px;font-size:11px;font-weight:600;font-family:${C.sans};cursor:pointer;border:1px solid ${off ? C.advisorLine : C.border};background:${off ? C.advisorDim : C.surface};color:${off ? C.advisor : C.textMuted}">
              ${_coordGate1Icon(off ? 'undo' : 'settings_backup_restore', 13)}${off ? 'Keep' : 'Revert'}
            </button>
          </div>`;
        }).join('') : `<div style="font-size:12px;color:${C.textMuted};padding:8px 10px;background:${C.surface};border:1px solid ${C.border};border-radius:9px">Advisor ran without row-level changes.</div>`}
      </div>
    </div>
  </div>`;
}

function _coordGate1ModelChip(id, complexity) {
  const C = COORD_CK;
  const t = _coordGate1TierMeta(complexity);
  return `<span style="display:inline-flex;align-items:center;gap:6px;border-radius:999px;outline:1px dashed ${C.amberLine};outline-offset:1px;background:${t.bg};border:1px solid ${t.line};padding:0 8px;color:${t.color};font-size:10.5px;font-weight:800">
    ${_coordGate1Icon(t.icon, 12, true)}
    <select id="coord-gate1-cx-${id}" onchange="_coordGate1ComplexityChange(${JSON.stringify(id)})" onclick="event.stopPropagation()" title="Route this subtask" style="appearance:none;border:0;outline:none;background:transparent;color:${t.color};font-family:${C.sans};font-size:10.5px;font-weight:800;cursor:pointer;min-width:42px;min-height:36px;padding:10px 0">
      <option value="low"${complexity === 'low' ? ' selected' : ''}>Low</option>
      <option value="medium"${complexity === 'medium' ? ' selected' : ''}>Med</option>
      <option value="high"${complexity === 'high' ? ' selected' : ''}>High</option>
    </select>
  </span>`;
}

function _coordGate1PlanBox(data, sub, index) {
  const C = COORD_CK;
  const id = sub.id;
  const jsId = JSON.stringify(id);
  const displayId = _coordGate1DisplayId(sub, index);
  const expanded = _coordGate1ExpandedCards.has(id);
  const savedPrompt = _coordGate1EditedPrompts.has(id) ? _coordGate1EditedPrompts.get(id) : (sub.prompt || '');
  const complexity = _coordGate1EffectiveComplexity(sub);
  const modelOverride = _coordGate1EffectiveModel(sub);
  const modelLabel = _coordGate1ModelLabel(complexity, modelOverride);
  const etaLabel = _coordGate1EtaLabel(complexity);
  const deps = _coordGate1Deps(sub);
  const depText = deps.length ? `depends on ${deps.map(d => esc(String(d))).join(', ')}` : 'no dependencies';
  const files = _coordGate1FileList(sub);
  const desc = sub.description || sub.desc || (sub.prompt ? String(sub.prompt).split(/\r?\n/).find(line => line.trim() && !/^complexity:/i.test(line.trim())) : '') || 'Review and refine this subtask before it runs.';
  const isEdited = _coordGate1EditedPrompts.has(id) || _coordGate1EditedComplexity.has(id) || _coordGate1EditedModel.has(id);
  const change = _coordGate1AdvisorRowForSub(data, index);
  const changeMeta = change ? _coordGate1AdvisorMeta(change.kind) : null;
  const worktree = _coordGate1Worktree(data, sub, displayId);

  return `<div class="coord-gate1-subtask-card${expanded ? ' expanded' : ''}" id="coord-gate1-card-${id}" style="width:100%;box-sizing:border-box;flex:0 0 auto;background:${C.surface};border:1.5px solid ${C.border};border-left:3px solid ${C.amberLine};border-radius:13px;box-shadow:${C.shadowSoft};overflow:hidden">
    <div class="coord-gate1-card-header" onclick="_coordGate1ToggleCard(${jsId})" style="display:flex;align-items:flex-start;gap:8px;padding:12px 14px 13px;cursor:pointer;user-select:none">
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <span style="font-family:${C.mono};font-size:10.5px;font-weight:800;color:${C.textDim};text-transform:uppercase;letter-spacing:0.5px">${esc(displayId)}</span>
          <span class="coord-gate1-card-title" style="font-size:14.5px;font-weight:700;color:${C.textHi};line-height:1.25;min-width:0;overflow:hidden;overflow-wrap:anywhere;white-space:normal">${esc(sub.title || displayId)}</span>
          ${isEdited ? `<span class="coord-gate1-edited-badge" style="font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:0.5px;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};border-radius:999px;padding:1px 6px;flex-shrink:0">Edited</span>` : ''}
        </div>
        <div style="font-size:11.5px;color:${C.textMuted};margin-top:4px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden">${esc(desc)}</div>
      </div>
      ${_coordGate1ModelChip(id, complexity)}
      <button onclick="event.stopPropagation();_coordGate1ToggleCard(${jsId})" title="Edit subtask" style="flex-shrink:0;width:24px;height:24px;display:grid;place-items:center;border:1px solid ${C.border};border-radius:7px;background:${C.surface};color:${C.textMuted};cursor:pointer;padding:0">${_coordGate1Icon('more_horiz', 17)}</button>
    </div>
    <div style="padding:0 14px 13px">
      <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
        <span style="display:inline-flex;align-items:center;gap:5px;max-width:185px;font-family:${C.mono};font-size:10px;font-weight:700;color:${C.textMuted};background:${C.surfaceLo};border:1px solid ${C.border};border-radius:999px;padding:2px 7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${_coordGate1Icon('account_tree', 12)}${esc(worktree)}</span>
        <span style="font-size:9px;font-weight:800;color:${C.textDim};background:${C.surfaceLo};border:1px solid ${C.border};padding:2px 6px;border-radius:5px;letter-spacing:0.3px;text-transform:uppercase">will create</span>
      </div>
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:8px;min-width:0">
        <span id="coord-gate1-model-${id}" style="font-size:10.5px;font-family:${C.mono};color:${C.textMuted}">${esc(modelLabel)}</span>
        <span style="color:${C.textDim};font-size:10px">/</span>
        <span id="coord-gate1-eta-${id}" style="font-size:10.5px;font-family:${C.mono};color:${C.textMuted}">${esc(etaLabel)}</span>
        <div style="flex:1"></div>
        <span style="font-family:${C.mono};font-size:10.5px;color:${C.textDim};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px">${depText}</span>
      </div>
      ${changeMeta ? `<div style="display:inline-flex;align-items:center;gap:5px;margin-top:10px;font-size:10px;font-weight:800;color:${changeMeta.color};background:${changeMeta.bg};border:1px solid ${changeMeta.line};padding:2px 8px;border-radius:999px">${_coordGate1Icon(changeMeta.icon, 12, true)}${esc(changeMeta.label)}</div>` : ''}
      ${files.length ? `<div style="margin-top:8px;font-size:10.5px;color:${C.textMuted};font-family:${C.mono};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(files.slice(0, 3).join(', '))}${files.length > 3 ? '...' : ''}</div>` : ''}
    </div>
    <div class="coord-gate1-card-body" id="coord-gate1-body-${id}" style="display:${expanded ? 'block' : 'none'};border-top:1px solid ${C.border};background:${C.surfaceHi};padding:12px 14px" onclick="event.stopPropagation()">
      <label style="display:flex;align-items:center;gap:7px;font-size:11px;color:${C.textMuted};margin-bottom:9px">
        Model override
        <input type="text" id="coord-gate1-model-input-${id}" value="${esc(modelOverride)}"
          placeholder="auto - leave blank for tier" oninput="_coordGate1ModelChange(${jsId})"
          style="flex:1;min-width:0;background:${C.surface};border:1px solid ${C.border};border-radius:8px;font-size:11px;color:${C.text};padding:5px 7px;outline:none;font-family:${C.sans}">
      </label>
      <textarea id="coord-gate1-ta-${id}" class="coord-gate1-textarea"
        oninput="_coordGate1TextareaInput(${jsId})"
        style="width:100%;min-height:150px;max-height:340px;box-sizing:border-box;padding:9px 10px;border-radius:9px;border:1px solid ${C.borderHi};background:${C.surface};color:${C.text};font-family:${C.mono};font-size:11px;line-height:1.5;resize:vertical;outline:none"
      >${esc(savedPrompt)}</textarea>
      <div id="coord-gate1-err-${id}" class="coord-gate1-card-error" style="display:none;font-size:11px;color:${C.red};font-weight:700;margin:6px 0 0">Sub-prompt cannot be empty.</div>
      <div class="coord-gate1-card-save-row" style="display:flex;justify-content:flex-end;margin-top:9px">
        <button class="coord-gate1-save-btn" onclick="event.stopPropagation(); _coordGate1SaveCard(${jsId})" style="display:inline-flex;align-items:center;gap:5px;padding:6px 13px;border-radius:8px;font-size:12px;font-weight:800;border:1px solid ${C.amberLine};background:${C.amberDim};color:${C.amber};cursor:pointer">${_coordGate1Icon('check', 13)}Save</button>
      </div>
    </div>
  </div>`;
}

function _coordGate1AddTile() {
  const C = COORD_CK;
  return `<button class="coord-gate1-add-subtask" title="Add a subtask" style="width:100%;box-sizing:border-box;flex:0 0 auto;padding:13px 14px;border-radius:13px;cursor:pointer;border:1.5px dashed ${C.borderHi};background:transparent;display:flex;align-items:center;justify-content:center;gap:8px;color:${C.textMuted};font-family:${C.sans};font-size:12.5px;font-weight:700">${_coordGate1Icon('add', 16)}Add a subtask</button>`;
}

function _coordGate1BuildSubtaskCards(subtasks, data = {}) {
  if (!subtasks.length) return '';
  const C = COORD_CK;
  const phases = _coordDetailGroupByPhase(subtasks);
  const sectionLabel = `<div style="display:flex;align-items:center;gap:9px;margin-bottom:10px">
    <span style="font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted}">Proposed plan</span>
    <span style="font-family:${C.mono};font-size:10.5px;color:${C.textDim}">${subtasks.length}</span>
    <div style="flex:1"></div>
    <span style="font-size:11px;color:${C.textMuted}">Click any tier chip to reroute</span>
  </div>`;

  if (_coordGate1PlanView === 'list') {
    return `<div>${sectionLabel}<div style="display:flex;flex-direction:column;gap:9px">
      ${subtasks.map((sub, index) => {
        const box = _coordGate1PlanBox(data, sub, index);
        return `<div style="max-width:720px">${box}</div>`;
      }).join('')}
    </div></div>`;
  }

  let html = `<div class="coord-gate1-plan">${sectionLabel}<div class="coord-gate1-phases">`;
  let globalIndex = 0;
  for (let p = 0; p < phases.length; p++) {
    const [phaseNum, phaseSubs] = phases[p];
    if (p > 0) {
      html += `<div class="coord-gate1-phase-arrow" style="color:${C.borderHi};font-size:20px">${_coordGate1Icon('arrow_forward', 20)}</div>`;
    }
    html += `<div class="coord-gate1-phase">
      <div style="display:flex;align-items:center;gap:7px;font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted};padding:0 2px 2px">
        <span>Phase ${esc(phaseNum)}</span>
        <span style="font-family:${C.mono};font-weight:700;color:${C.textDim}">${phaseSubs.length}</span>
      </div>`;
    for (const sub of phaseSubs) {
      html += _coordGate1PlanBox(data, sub, globalIndex);
      globalIndex++;
    }
    html += _coordGate1AddTile();
    html += `</div>`;
  }
  html += `</div></div>`;
  return html;
}

function _coordGate1Rerender() {
  if (!_coordModeData) return;
  if (!_coordGate1AutoSaveDirty()) return;
  const content = document.getElementById('coord-mode-content');
  if (content) content.innerHTML = _coordModeRenderGate1(_coordModeData);
}

function _coordGate1SetAdvisorVersion(version) {
  const rows = _coordGate1AdvisorRows(_coordModeData || {});
  _coordGate1RevertedAdvisorRows.clear();
  if (version === 'raw') {
    for (const row of rows) _coordGate1RevertedAdvisorRows.add(row.idx);
  }
  _coordGate1Rerender();
}

function _coordGate1ToggleAdvisorRow(idx) {
  if (_coordGate1RevertedAdvisorRows.has(idx)) {
    _coordGate1RevertedAdvisorRows.delete(idx);
  } else {
    _coordGate1RevertedAdvisorRows.add(idx);
  }
  _coordGate1Rerender();
}

function _coordGate1SetPlanView(view) {
  _coordGate1PlanView = view === 'list' ? 'list' : 'diagram';
  _coordGate1Rerender();
}

function _coordGate1ToggleCard(id) {
  if (_coordGate1ExpandedCards.has(id)) {
    _coordGate1ExpandedCards.delete(id);
  } else {
    _coordGate1ExpandedCards.add(id);
  }
  const card = document.getElementById(`coord-gate1-card-${id}`);
  const body = document.getElementById(`coord-gate1-body-${id}`);
  const chevron = card ? card.querySelector('.coord-gate1-card-chevron') : null;
  if (card) card.classList.toggle('expanded', _coordGate1ExpandedCards.has(id));
  if (body) body.style.display = _coordGate1ExpandedCards.has(id) ? 'block' : 'none';
  if (chevron) chevron.textContent = _coordGate1ExpandedCards.has(id) ? 'expand_less' : 'expand_more';
}

function _coordGate1TextareaInput(id) {
  const ta = document.getElementById(`coord-gate1-ta-${id}`);
  if (!ta) return;
  _coordGate1DirtyTextareas.set(id, ta.value);
  // Hide error on any input
  const errEl = document.getElementById(`coord-gate1-err-${id}`);
  if (errEl) errEl.style.display = 'none';
}

// #3912: live-update a card's Model/ETA labels and edited badge after a routing change.
function _coordGate1RefreshRoutingLabels(id) {
  const cxEl = document.getElementById(`coord-gate1-cx-${id}`);
  const modelInput = document.getElementById(`coord-gate1-model-input-${id}`);
  const complexity = cxEl ? cxEl.value : 'high';
  const override = modelInput ? modelInput.value.trim() : '';
  const modelLabelEl = document.getElementById(`coord-gate1-model-${id}`);
  const etaLabelEl = document.getElementById(`coord-gate1-eta-${id}`);
  if (modelLabelEl) modelLabelEl.textContent = _coordGate1ModelLabel(complexity, override);
  if (etaLabelEl) etaLabelEl.textContent = _coordGate1EtaLabel(complexity);
  const card = document.getElementById(`coord-gate1-card-${id}`);
  if (card && !card.querySelector('.coord-gate1-edited-badge')) {
    const badge = document.createElement('span');
    badge.className = 'coord-gate1-edited-badge';
    badge.textContent = 'Edited';
    const titleEl = card.querySelector('.coord-gate1-card-title');
    if (titleEl && titleEl.parentNode) titleEl.parentNode.insertBefore(badge, titleEl.nextSibling);
  }
}

function _coordGate1ComplexityChange(id) {
  const cxEl = document.getElementById(`coord-gate1-cx-${id}`);
  if (!cxEl) return;
  _coordGate1EditedComplexity.set(id, cxEl.value);
  _coordGate1RefreshRoutingLabels(id);
}

function _coordGate1ModelChange(id) {
  const modelInput = document.getElementById(`coord-gate1-model-input-${id}`);
  if (!modelInput) return;
  _coordGate1EditedModel.set(id, modelInput.value.trim());
  _coordGate1RefreshRoutingLabels(id);
}

function _coordGate1SaveCard(id) {
  const ta = document.getElementById(`coord-gate1-ta-${id}`);
  const errEl = document.getElementById(`coord-gate1-err-${id}`);
  if (!ta) return;
  const val = ta.value.trim();
  if (!val) {
    if (errEl) { errEl.style.display = 'block'; }
    return;
  }
  _coordGate1EditedPrompts.set(id, ta.value);
  _coordGate1DirtyTextareas.delete(id);
  if (errEl) errEl.style.display = 'none';
  // Show edited badge on card header
  const card = document.getElementById(`coord-gate1-card-${id}`);
  if (card) {
    let badge = card.querySelector('.coord-gate1-edited-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'coord-gate1-edited-badge';
      badge.textContent = 'Edited';
      const titleEl = card.querySelector('.coord-gate1-card-title');
      if (titleEl && titleEl.parentNode) titleEl.parentNode.insertBefore(badge, titleEl.nextSibling);
    }
  }
  showToast('Sub-prompt saved.');
}

// Auto-saves any dirty textareas (called before Start). Returns false if any validation fails.
function _coordGate1AutoSaveDirty() {
  for (const [id] of _coordGate1DirtyTextareas) {
    const ta = document.getElementById(`coord-gate1-ta-${id}`);
    if (!ta) continue;
    const val = ta.value.trim();
    if (!val) {
      // Expand the card to show the error
      if (!_coordGate1ExpandedCards.has(id)) _coordGate1ToggleCard(id);
      const errEl = document.getElementById(`coord-gate1-err-${id}`);
      if (errEl) errEl.style.display = 'block';
      return false;
    }
    _coordGate1EditedPrompts.set(id, ta.value);
    _coordGate1DirtyTextareas.delete(id);
  }
  return true;
}

function _coordGate1ConflictWarningsHtml(data, subtasks, warnings) {
  const C = COORD_CK;
  const fileMap = new Map();
  subtasks.forEach((st, index) => {
    const label = _coordGate1DisplayId(st, index);
    for (const file of _coordGate1FileList(st)) {
      if (!fileMap.has(file)) fileMap.set(file, new Set());
      fileMap.get(file).add(label);
    }
    for (const conf of (st.conflicts || [])) {
      for (const file of _coordGate1JsonArray(conf.files || [])) {
        if (!fileMap.has(file)) fileMap.set(file, new Set());
        fileMap.get(file).add(label);
        if (conf.subtask_id != null) {
          const otherIndex = subtasks.findIndex(s => String(s.id) === String(conf.subtask_id));
          fileMap.get(file).add(otherIndex >= 0 ? _coordGate1DisplayId(subtasks[otherIndex], otherIndex) : (conf.subtask_title || 'another subtask'));
        } else if (conf.subtask_title) {
          fileMap.get(file).add(conf.subtask_title);
        }
      }
    }
  });

  const rows = [];
  for (const [file, labelsSet] of fileMap) {
    const labels = [...labelsSet].filter(Boolean);
    if (labels.length < 2) continue;
    const safeLabels = labels.map(label => esc(String(label)));
    const names = safeLabels.length === 2 ? `${safeLabels[0]} and ${safeLabels[1]}` : `${safeLabels.slice(0, -1).join(', ')}, and ${safeLabels[safeLabels.length - 1]}`;
    rows.push(`${names} ${labels.length === 2 ? 'both edit' : 'all edit'} <code style="font-family:${C.mono};font-size:11.5px;color:${C.yellow};font-weight:700">${esc(file)}</code>. They still run in parallel, each in its own worktree; overlapping edits are reconciled at the integration merge, which may need a conflict resolved.`);
  }

  for (const w of warnings || []) {
    if (w.type === 'same_file_conflict' && w.message) rows.push(esc(w.message));
  }

  if (!rows.length) return '';
  return `<div style="display:flex;flex-direction:column;gap:8px">
    ${rows.map(msg => `<div style="display:flex;gap:11px;padding:12px 15px;border-radius:12px;background:${C.yellowDim};border:1px solid ${C.yellowLine};box-shadow:${C.shadowSoft}">
      <span style="color:${C.yellow};flex-shrink:0;margin-top:1px">${_coordGate1Icon('warning', 19, true)}</span>
      <div style="font-size:12.5px;color:${C.text};line-height:1.5"><strong style="color:${C.textHi}">File conflict:</strong> ${msg}</div>
    </div>`).join('')}
  </div>`;
}

function _coordGate1CostNumbers(data, subtasks) {
  const p = data?.cost_projection || data?.costProjection || null;
  const adv = _coordParseAdvisor(data);
  const advisorCost = adv && typeof adv.costUSD === 'number' ? adv.costUSD : 0.01;
  const byTier = { high: 0, medium: 0, low: 0 };
  for (const sub of subtasks) byTier[_coordGate1EffectiveComplexity(sub)] = (byTier[_coordGate1EffectiveComplexity(sub)] || 0) + 1;
  const fallbackSubtotal = Object.entries(byTier).reduce((sum, [tier, count]) => sum + (_coordGate1TierMeta(tier).est * count), 0);
  const total = p && typeof p.totalUSD === 'number' ? p.totalUSD : fallbackSubtotal + advisorCost;
  return { p, advisorCost, byTier, total, formatted: p?.formattedTotal || `$${total.toFixed(2)}` };
}

function _coordGate1CostEstimateHtml(data, subtasks) {
  const C = COORD_CK;
  const { p, advisorCost, byTier, formatted } = _coordGate1CostNumbers(data, subtasks);
  const tierRows = ['high', 'medium', 'low'].filter(tier => byTier[tier]).map(tier => {
    const meta = _coordGate1TierMeta(tier);
    return `<span style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:${C.text}">
      <span style="display:inline-flex;align-items:center;gap:4px;font-weight:800;color:${meta.color}">${_coordGate1Icon(meta.icon, 12, true)}${byTier[tier]}x ${meta.label}</span>
      <span style="font-family:${C.mono};color:${C.textMuted}">@ $${meta.est.toFixed(2)}</span>
    </span>`;
  }).join('');
  const serverBreakdown = p?.breakdownText ? `<div style="font-size:10.5px;color:${C.textDim};font-family:${C.mono};margin-top:7px">${esc(p.breakdownText)}</div>` : '';
  return `<div style="background:${C.surface};border-radius:12px;border:1px solid ${C.border};overflow:hidden;box-shadow:${C.shadowSoft}">
    <div style="display:flex;align-items:center;gap:11px;padding:13px 16px;border-bottom:1px solid ${C.border}">
      <span style="width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:${C.amberDim};color:${C.amber}">${_coordGate1Icon('payments', 17)}</span>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;font-weight:800;color:${C.textHi}">Estimated cost this run</div>
        <div style="font-size:11px;color:${C.textMuted}">Based on current routing. Actual usage can differ.</div>
      </div>
      <span style="font-family:${C.mono};font-size:22px;font-weight:800;color:${C.amberHi};white-space:nowrap">~ ${esc(formatted)}</span>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:9px;padding:11px 16px">
      ${tierRows || `<span style="font-size:11.5px;color:${C.textMuted}">No routed subtasks.</span>`}
      <span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:${C.advisor}">${_coordGate1Icon('auto_fix_high', 12, true)}advisor pass <span style="font-family:${C.mono};color:${C.textMuted}">$${advisorCost.toFixed(2)}</span></span>
      ${serverBreakdown}
    </div>
  </div>`;
}

function _coordGate1SharedContextHtml(data) {
  const C = COORD_CK;
  const text = data.shared_context || '';
  if (!text) return '';
  return `<div style="background:${C.surface};border-radius:12px;border:1px solid ${C.border};overflow:hidden;box-shadow:${C.shadowSoft}">
    <div style="display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid ${C.border};background:${C.surfaceHi}">
      <span style="color:${C.amber}">${_coordGate1Icon('article', 15)}</span>
      <span style="font-size:11.5px;font-weight:800;color:${C.textHi}">Shared context</span>
      <span style="font-size:11px;color:${C.textMuted}">- prepended to every subtask prompt</span>
    </div>
    <div style="padding:12px 14px;font-size:11.5px;color:${C.text};line-height:1.6;max-height:116px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:${C.sans}">${esc(text)}</div>
  </div>`;
}

function _coordGate1ComingSoonHtml() {
  const C = COORD_CK;
  return `<div style="display:flex;align-items:center;gap:14px;padding:11px 15px;border-radius:12px;border:1px dashed ${C.borderHi};background:${C.amberSoft};box-shadow:${C.shadowSoft}">
    <span style="font-size:9.5px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;color:${C.textMuted}">Coming soon</span>
    <div style="width:1px;height:16px;background:${C.border}"></div>
    <span style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:${C.textMuted}">${_coordGate1Icon('dns', 15)}Multi-machine routing (Teams)</span>
  </div>`;
}

function _coordModeRenderGate1(data) {
  const subtasks = data.subtasks || [];
  let warnings = [];
  try { warnings = data.warnings ? (typeof data.warnings === 'string' ? JSON.parse(data.warnings) : data.warnings) : []; } catch { warnings = []; }
  const C = COORD_CK;
  const cost = _coordGate1CostNumbers(data, subtasks);
  const nonConflictWarnings = (warnings || []).filter(w => w.type !== 'same_file_conflict' && w.message);
  const warningHtml = nonConflictWarnings.map(w => `<div style="display:flex;gap:9px;padding:10px 13px;border-radius:10px;background:${C.blueDim};border:1px solid ${C.blueLine};color:${C.text};font-size:12px;line-height:1.5;box-shadow:${C.shadowSoft}">
    <span style="color:${C.blue};flex-shrink:0">${_coordGate1Icon('info', 16, true)}</span><span>${esc(w.message)}</span>
  </div>`).join('');

  return `<div class="coord-gate1-review" style="background:${C.bg};font-family:${C.sans};color:${C.text}">
    <div style="flex-shrink:0">
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:11px;min-width:0">
        <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">Plan Review</h1>
        <span style="font-size:13px;color:${C.textMuted};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(data.title || 'Coordinator job')}</span>
        <div style="flex:1"></div>
        <span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.amberHi};background:${C.amberDim};border:1px solid ${C.amberLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('pause_circle', 15, true)}Pending your review</span>
      </div>
      <p style="margin:6px 0 0;font-size:13px;color:${C.text};max-width:760px;line-height:1.5">Review the plan before anything runs. Nothing executes, and no worktrees are created, until you approve.</p>
    </div>

    <div class="coord-gate1-review-body">
        ${_coordGate1AdvisorDiffHtml(data)}
        ${_coordGate1BuildSubtaskCards(subtasks, data)}
        ${_coordGate1ConflictWarningsHtml(data, subtasks, warnings)}
        ${warningHtml}
        ${_coordGate1CostEstimateHtml(data, subtasks)}
        ${_coordGate1SharedContextHtml(data)}
        ${_coordGate1ComingSoonHtml()}
    </div>

    <div class="coord-gate1-review-footer" style="border-top:1px solid ${C.border};background:${C.bg}">
      <button class="coord-mode-btn-danger" onclick="_coordModeConfirmCancel()" style="display:inline-flex;align-items:center;gap:6px;padding:10px 16px;border-radius:10px;cursor:pointer;background:transparent;color:${C.red};border:1px solid ${C.redLine};font-family:${C.sans};font-size:13px;font-weight:800">${_coordGate1Icon('block', 15)}Don't run this</button>
      <span style="font-size:11.5px;color:${C.textMuted}">Discards the plan. Nothing has run yet.</span>
      <div style="flex:1"></div>
      <span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:${C.textMuted};white-space:nowrap">${_coordGate1Icon('payments', 14)}<span style="font-family:${C.mono}">~ ${esc(cost.formatted)}</span> est.</span>
      <button onclick="_coordGate1SetPlanView('${_coordGate1PlanView === 'list' ? 'diagram' : 'list'}')" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon(_coordGate1PlanView === 'list' ? 'schema' : 'format_list_bulleted', 15)}${_coordGate1PlanView === 'list' ? 'View as diagram' : 'View as list'}</button>
      <button class="coord-mode-btn-primary" id="coord-mode-approve-btn" data-orbit-native-action="prepared-approval" data-orbit-native-kind="coordinator" data-orbit-native-id="${data.id}" onclick="_coordModeApproveGate1()" style="display:inline-flex;align-items:center;gap:7px;padding:10px 18px;border-radius:10px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};font-family:${C.sans};font-size:13px;font-weight:800;cursor:pointer">Looks good &mdash; start ${_coordGate1Icon('arrow_forward', 16)}</button>
    </div>
  </div>`;
}

// ── Ready to Merge (Gate 2) ─────────────────────────────────────────

function _coordMergeArray(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return value.split(',').map(v => v.trim()).filter(Boolean);
    }
  }
  return [];
}

function _coordMergeNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function _coordMergeFileList(sub) {
  const raw = sub.files || sub.changed_files || sub.touched_files || sub.file_paths || [];
  if (Array.isArray(raw)) return raw.map(f => typeof f === 'string' ? f : (f.path || f.file || '')).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(f => typeof f === 'string' ? f : (f.path || f.file || '')).filter(Boolean);
    } catch { /* comma fallback below */ }
    return raw.split(',').map(f => f.trim()).filter(Boolean);
  }
  return [];
}

function _coordMergeCommit(sub) {
  return sub.commit_hash || sub.commit || sub.commit_sha || sub.merge_commit || '';
}

function _coordMergeSubtaskDrift(sub) {
  const direct = sub.drift_note || sub.drift_reason || sub.plan_drift || sub.scope_drift || sub.outcome_drift;
  if (direct) return typeof direct === 'string' ? direct : JSON.stringify(direct);
  if (sub.drift === true) return 'Shipped work beyond the approved plan.';
  if (typeof sub.drift === 'string') return sub.drift;
  if (sub.drift && typeof sub.drift === 'object') return sub.drift.note || sub.drift.reason || JSON.stringify(sub.drift);
  const planned = _coordMergeArray(sub.planned_files || sub.expected_files || sub.plan_files);
  const changed = _coordMergeFileList(sub);
  if (planned.length && changed.length) {
    const plannedSet = new Set(planned.map(f => String(f).toLowerCase()));
    const extra = changed.filter(f => !plannedSet.has(String(f).toLowerCase()));
    if (extra.length) return `Touched ${extra.slice(0, 3).join(', ')} outside the planned file list.`;
  }
  return '';
}

function _coordMergeQaInfo(data) {
  const rawStatus = String(data.integration_qa_status || data.integrationQA?.status || data.integration_qa?.status || 'passed').toLowerCase();
  const ok = !['failed', 'fail', 'timeout', 'error', 'blocked'].includes(rawStatus);
  const qaSource = data.integrationQA || data.integration_qa || {};
  const sourceChecks = _coordMergeArray(qaSource.checks || data.integration_qa_checks || data.qa_checks);
  const names = ['test', 'typecheck', 'build', 'lint'];
  const checks = sourceChecks.length ? sourceChecks.map((check, index) => {
    const name = check.name || check.script_name || names[index] || 'check';
    const checkStatus = String(check.status || check.result || (check.ok === false ? 'failed' : 'passed')).toLowerCase();
    const checkOk = check.ok === true || ['pass', 'passed', 'success', 'ok'].includes(checkStatus);
    return { name, ok: check.ok === false ? false : checkOk, detail: check.detail || check.duration || check.duration_s || check.duration_ms || '' };
  }) : names.map((name, index) => ({ name, ok: ok || index !== 0, detail: ok ? 'pass' : (index === 0 ? 'failed' : 'not run') }));
  const failedCheck = checks.find(c => !c.ok);
  const blame = _coordMergeArray(data.integration_qa_blame || data.qa_blame || qaSource.blame);
  const blameSubs = blame.length ? blame : (data.subtasks || [])
    .filter(s => s.qa_status === 'failed' || s.status === 'failed' || s.status === 'timeout')
    .map(s => s.key || s.slug || s.id);
  return {
    ok,
    status: ok ? 'passed' : 'failed',
    checks,
    failure: data.integration_qa_error || data.qa_error || qaSource.failure || qaSource.error || (failedCheck ? `${failedCheck.name} failed.` : ''),
    blame: blameSubs,
  };
}

function _coordMergeOutcomeRows(data) {
  return (data.subtasks || []).map((sub, index) => {
    const add = _coordMergeNumber(sub.insertions, sub.additions, sub.added, sub.lines_added);
    const rem = _coordMergeNumber(sub.deletions, sub.removals, sub.removed, sub.lines_removed);
    const files = _coordMergeNumber(sub.files_changed, sub.file_count, _coordMergeFileList(sub).length);
    return {
      sub,
      id: _coordRunDisplayId(sub, index),
      title: sub.title || _coordRunDisplayId(sub, index),
      tier: _coordGate1EffectiveComplexity(sub),
      commit: _coordMergeCommit(sub),
      files,
      add,
      rem,
      qa: sub.qa_status || (sub.status === 'completed' ? 'passed' : sub.status || 'pending'),
      drift: _coordMergeSubtaskDrift(sub),
      state: _coordRunSubtaskState(sub),
    };
  });
}

function _coordMergeSummary(data, outcomes) {
  const commits = _coordMergeNumber(data.commits, data.commit_count, outcomes.filter(o => o.commit).length);
  const files = _coordMergeNumber(data.filesChanged, data.files_changed, outcomes.reduce((sum, o) => sum + o.files, 0));
  const added = _coordMergeNumber(data.added, data.additions, outcomes.reduce((sum, o) => sum + o.add, 0));
  const removed = _coordMergeNumber(data.removed, data.deletions, outcomes.reduce((sum, o) => sum + o.rem, 0));
  return { commits, files, added, removed };
}

function _coordMergeStatusPill(qa) {
  const C = COORD_CK;
  return qa.ok
    ? `<span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.green};background:${C.greenDim};border:1px solid ${C.greenLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('check_circle', 15, true)}Ready to merge</span>`
    : `<span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.red};background:${C.redDim};border:1px solid ${C.redLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('gpp_bad', 15, true)}Merge blocked</span>`;
}

function _coordMergeQaBanner(data, qa) {
  const C = COORD_CK;
  const branch = data.integration_branch || data.integrationBranch || data.branch || 'integration branch';
  return `<div style="border-radius:14px;overflow:hidden;border:1px solid ${qa.ok ? C.greenLine : C.redLine};background:${qa.ok ? C.greenDim : C.redDim};box-shadow:${C.shadowSoft}">
    <div style="display:flex;align-items:center;gap:11px;padding:13px 16px">
      <span style="width:30px;height:30px;border-radius:9px;flex-shrink:0;display:grid;place-items:center;background:${qa.ok ? C.green : C.red};color:${C.surface}">${_coordGate1Icon(qa.ok ? 'verified' : 'gpp_bad', 18, true)}</span>
      <div style="flex:1;min-width:0">
        <div style="font-size:14px;font-weight:800;color:${C.textHi}">Integration QA ${qa.ok ? 'passed' : 'failed'}</div>
        <div style="font-size:11.5px;color:${C.textMuted};line-height:1.45">Ran on <span style="font-family:${C.mono}">${esc(branch)}</span> after all completed subtasks merged.</div>
      </div>
      <div style="display:flex;gap:7px;flex-wrap:wrap;justify-content:flex-end">
        ${qa.checks.map(check => `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:800;color:${check.ok ? C.green : C.red};background:${C.surface};border:1px solid ${check.ok ? C.greenLine : C.redLine};padding:4px 9px;border-radius:8px">
          ${_coordGate1Icon(check.ok ? 'check_circle' : 'cancel', 13, true)}
          <span style="font-family:${C.mono}">${esc(check.name)}</span>
          ${check.detail ? `<span style="color:${C.textMuted};font-weight:600">${esc(String(check.detail))}</span>` : ''}
        </span>`).join('')}
      </div>
    </div>
    ${!qa.ok ? `<div style="padding:0 16px 13px 57px">
      <div style="background:${C.surface};border:1px solid ${C.redLine};border-radius:9px;padding:10px 13px;font-size:11.5px;color:${C.textHi};line-height:1.5">
        ${esc(qa.failure || 'Integration QA failed.')}
        ${qa.blame.length ? `<span style="margin-left:6px;color:${C.textMuted}">Likely from ${esc(qa.blame.map(b => String(b).toUpperCase()).join(' + '))}.</span>` : ''}
      </div>
    </div>` : ''}
  </div>`;
}

function _coordMergeOutcomeTable(outcomes) {
  const C = COORD_CK;
  return `<div style="background:${C.surface};border-radius:12px;border:1px solid ${C.border};overflow:hidden;box-shadow:${C.shadowSoft}">
    ${outcomes.map((o, i) => {
      const tier = _coordGate1TierMeta(o.tier);
      const state = _coordRunStateMeta(o.state);
      const commit = o.commit ? o.commit.slice(0, 7) : 'pending';
      const qaOk = String(o.qa).toLowerCase() === 'passed' || String(o.qa).toLowerCase() === 'pass';
      return `<div style="display:flex;align-items:center;gap:12px;padding:11px 15px;border-top:${i ? `1px solid ${C.border}` : '0'}">
        <span style="width:9px;height:9px;border-radius:999px;background:${state.color};flex-shrink:0"></span>
        <span style="font-family:${C.mono};font-size:10.5px;font-weight:800;color:${C.textDim};width:28px;text-transform:uppercase">${esc(o.id)}</span>
        <span style="font-size:13.5px;font-weight:800;color:${C.textHi};width:210px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(o.title)}</span>
        <span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;color:${tier.color};background:${tier.bg};border:1px solid ${tier.line};padding:2px 8px;border-radius:999px">${_coordGate1Icon(tier.icon, 12, true)}${tier.label}</span>
        <span style="font-family:${C.mono};font-size:10.5px;color:${o.commit ? C.amberHi : C.textDim};background:${C.surfaceLo};border:1px solid ${C.border};border-radius:7px;padding:2px 7px">${esc(commit)}</span>
        <div style="flex:1"></div>
        <span style="font-size:11px;color:${C.textMuted};font-family:${C.mono};white-space:nowrap">${o.files} files</span>
        <span style="font-family:${C.mono};font-size:11.5px;font-weight:800;white-space:nowrap"><span style="color:${C.green}">+${o.add}</span> <span style="color:${C.red}">&minus;${o.rem}</span></span>
        <span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:800;color:${qaOk ? C.green : C.red};background:${qaOk ? C.greenDim : C.redDim};border:1px solid ${qaOk ? C.greenLine : C.redLine};padding:2px 8px;border-radius:999px">${_coordGate1Icon(qaOk ? 'check' : 'cancel', 11, qaOk)}QA</span>
        ${o.drift ? `<span title="${esc(o.drift)}" style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:800;color:${C.yellow};background:${C.yellowDim};border:1px solid ${C.yellowLine};padding:2px 8px;border-radius:999px">${_coordGate1Icon('moving', 11)}Drift</span>` : `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:800;color:${C.green};background:${C.greenDim};border:1px solid ${C.greenLine};padding:2px 8px;border-radius:999px">${_coordGate1Icon('fact_check', 11, true)}Clean</span>`}
      </div>`;
    }).join('')}
  </div>`;
}

function _coordMergeDriftNote(outcomes) {
  const C = COORD_CK;
  const drifts = outcomes.filter(o => o.drift);
  const clean = drifts.length === 0;
  return `<div style="display:flex;gap:11px;padding:12px 15px;border-radius:12px;background:${clean ? C.greenDim : C.yellowDim};border:1px solid ${clean ? C.greenLine : C.yellowLine};box-shadow:${C.shadowSoft}">
    <span style="color:${clean ? C.green : C.yellow};flex-shrink:0;margin-top:1px">${_coordGate1Icon(clean ? 'fact_check' : 'moving', 18, true)}</span>
    <div style="flex:1;min-width:0">
      <div style="font-size:12.5px;font-weight:800;color:${C.textHi}">${clean ? 'No drift - what shipped matches the plan' : `${drifts.length} subtask${drifts.length !== 1 ? 's' : ''} shipped something beyond the plan`}</div>
      ${drifts.map(d => `<div style="font-size:11.5px;color:${C.text};line-height:1.5;margin-top:3px"><span style="font-family:${C.mono};font-weight:800;color:${C.yellow}">${esc(String(d.id).toUpperCase())}</span> - ${esc(d.drift)}</div>`).join('')}
    </div>
  </div>`;
}

function _coordMergeParseRawDiff(raw) {
  const files = [];
  let file = null;
  let oldLine = null;
  let newLine = null;
  const startFile = path => {
    file = { path: path || 'changes.diff', add: 0, rem: 0, lines: [] };
    files.push(file);
  };
  for (const line of String(raw || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const parts = line.split(' ');
      const path = (parts[3] || parts[2] || '').replace(/^b\//, '').replace(/^a\//, '');
      startFile(path);
      continue;
    }
    if (!file) startFile('changes.diff');
    if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null')) {
      file.path = line.slice(4).replace(/^b\//, '') || file.path;
      continue;
    }
    if (line.startsWith('@@')) {
      const match = line.match(/@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?/);
      oldLine = match ? Number(match[1]) : null;
      newLine = match ? Number(match[2]) : null;
      file.lines.push({ type: 'hunk', oldNo: '', newNo: '', text: line });
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      file.add += 1;
      file.lines.push({ type: 'add', oldNo: '', newNo: newLine, text: line.slice(1) });
      if (newLine != null) newLine += 1;
      continue;
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      file.rem += 1;
      file.lines.push({ type: 'rem', oldNo: oldLine, newNo: '', text: line.slice(1) });
      if (oldLine != null) oldLine += 1;
      continue;
    }
    if (line.startsWith('--- ')) continue;
    file.lines.push({ type: 'ctx', oldNo: oldLine, newNo: newLine, text: line.startsWith(' ') ? line.slice(1) : line });
    if (oldLine != null) oldLine += 1;
    if (newLine != null) newLine += 1;
  }
  return files.filter(f => f.lines.length || f.add || f.rem);
}

function _coordMergeDiffViewerHtml(data) {
  const C = COORD_CK;
  const key = String(data.id);
  const cached = _coordMergeDiffCache.get(key);
  if (!cached || cached.loading) {
    return `<div style="height:300px;display:grid;place-items:center;background:${C.surface};border:1px solid ${C.border};border-radius:12px;box-shadow:${C.shadowSoft};color:${C.textMuted};font-size:12px;font-weight:700">${_coordGate1Icon('progress_activity', 16)} Loading diff...</div>`;
  }
  if (cached.error || !cached.raw || !cached.files.length) {
    return `<div style="height:220px;display:grid;place-items:center;background:${C.surface};border:1px solid ${C.border};border-radius:12px;box-shadow:${C.shadowSoft};color:${C.textMuted};font-size:12px;font-weight:700">${_coordGate1Icon('difference', 16)} No inline diff available. Use View raw diff.</div>`;
  }
  const files = cached.files;
  const idx = Math.max(0, Math.min(files.length - 1, _coordMergeDiffOpenByJob.get(key) || 0));
  const open = files[idx];
  return `<div style="display:grid;grid-template-columns:270px minmax(0,1fr);height:300px;background:${C.surface};border-radius:12px;border:1px solid ${C.border};overflow:hidden;box-shadow:${C.shadowSoft}">
    <div style="border-right:1px solid ${C.border};overflow:auto;background:${C.surfaceHi}">
      ${files.map((f, i) => {
        const on = i === idx;
        const name = f.path.split('/').pop() || f.path;
        const dir = f.path.slice(0, Math.max(0, f.path.length - name.length)) || '/';
        return `<button onclick="_coordMergeSelectDiffFile(${i})" title="${esc(f.path)}" style="width:100%;display:flex;align-items:center;gap:8px;padding:9px 12px;cursor:pointer;background:${on ? C.surface : C.surfaceHi};border:0;border-left:3px solid ${on ? C.amber : C.surfaceHi};text-align:left;font-family:${C.sans}">
          <span style="color:${on ? C.amber : C.textDim};flex-shrink:0">${_coordGate1Icon('description', 14)}</span>
          <span style="min-width:0;flex:1;overflow:hidden">
            <span style="display:block;font-size:12px;font-weight:${on ? '800' : '700'};color:${C.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}</span>
            <span style="display:block;font-size:9.5px;font-family:${C.mono};color:${C.textDim};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(dir)}</span>
          </span>
          <span style="font-family:${C.mono};font-size:10px;font-weight:800;flex-shrink:0"><span style="color:${C.green}">+${f.add}</span> <span style="color:${C.red}">&minus;${f.rem}</span></span>
        </button>`;
      }).join('')}
    </div>
    <div style="display:flex;flex-direction:column;min-width:0">
      <div style="display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid ${C.border};background:${C.surfaceHi}">
        <span style="font-family:${C.mono};font-size:12px;font-weight:800;color:${C.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(open.path)}</span>
        <span style="font-family:${C.mono};font-size:10px;color:${C.textMuted};white-space:nowrap"><span style="color:${C.green}">+${open.add}</span> <span style="color:${C.red}">&minus;${open.rem}</span></span>
      </div>
      <div style="overflow:auto;flex:1;background:${C.surface}">
        ${open.lines.map(line => {
          const isAdd = line.type === 'add';
          const isRem = line.type === 'rem';
          const isHunk = line.type === 'hunk';
          const bg = isAdd ? C.greenDim : isRem ? C.redDim : isHunk ? C.surfaceLo : C.surface;
          const marker = isAdd ? '+' : isRem ? '-' : isHunk ? '@' : ' ';
          const mc = isAdd ? C.green : isRem ? C.red : isHunk ? C.amber : C.textDim;
          return `<div style="display:flex;background:${bg};font-family:${C.mono};font-size:11.5px;line-height:1.7">
            <span style="width:36px;text-align:right;padding-right:8px;color:${C.textDim};flex-shrink:0;user-select:none">${esc(line.oldNo || '')}</span>
            <span style="width:36px;text-align:right;padding-right:8px;color:${C.textDim};flex-shrink:0;user-select:none;border-right:1px solid ${C.border}">${esc(line.newNo || '')}</span>
            <span style="width:18px;text-align:center;color:${mc};flex-shrink:0;font-weight:800">${marker}</span>
            <span style="color:${isRem ? C.textMuted : C.text};padding-right:12px;white-space:pre">${esc(line.text)}</span>
          </div>`;
        }).join('')}
      </div>
    </div>
  </div>`;
}

async function _coordMergeAfterRender(data) {
  const key = String(data.id);
  if (_coordMergeDiffCache.has(key)) return;
  _coordMergeDiffCache.set(key, { loading: true, raw: '', files: [] });
  try {
    const payload = typeof safeFetch === 'function'
      ? await safeFetch(`/coordinators/${data.id}/diff`, 40000)
      : await fetch(`/coordinators/${data.id}/diff`).then(r => r.json());
    const raw = (payload && (payload.raw || payload.diff)) || '';
    _coordMergeDiffCache.set(key, { loading: false, raw, files: _coordMergeParseRawDiff(raw), error: !raw.trim() });
  } catch {
    _coordMergeDiffCache.set(key, { loading: false, raw: '', files: [], error: true });
  }
  if (!_coordModeData || String(_coordModeData.id) !== key) return;
  const area = document.getElementById('coord-merge-diff-area');
  if (area) area.innerHTML = _coordMergeDiffViewerHtml(_coordModeData);
}

function _coordMergeSelectDiffFile(index) {
  if (!_coordModeData) return;
  _coordMergeDiffOpenByJob.set(String(_coordModeData.id), index);
  const area = document.getElementById('coord-merge-diff-area');
  if (area) area.innerHTML = _coordMergeDiffViewerHtml(_coordModeData);
}

function _coordMergeSetDriftAck(checked) {
  if (!_coordModeData) return;
  _coordMergeDriftAckByJob.set(String(_coordModeData.id), !!checked);
  _coordModeRender();
}

function _coordConflictList(conflicts) {
  return _coordMergeArray(conflicts).map(item => {
    if (typeof item === 'string') return { path: item, lines: [] };
    return {
      path: item.path || item.file || item.filename || item.name || 'conflicted file',
      lines: _coordMergeArray(item.lines || item.hunk || item.hunks),
    };
  });
}

function _coordConflictLineRows(conflict) {
  const rows = conflict.lines.length ? conflict.lines : [
    { t: 'mark', s: '<<<<<<< ours (master)' },
    { t: 'ours', s: 'Current master version is preserved here.' },
    { t: 'sep', s: '=======' },
    { t: 'theirs', s: 'Coordinator branch version is preserved here.' },
    { t: 'mark', s: '>>>>>>> theirs (coordinator)' },
  ];
  return rows.map(row => {
    if (typeof row === 'string') {
      const trimmed = row.trim();
      const t = trimmed.startsWith('<<<<<<<') || trimmed.startsWith('>>>>>>>') ? 'mark'
        : trimmed.startsWith('=======') ? 'sep'
        : trimmed.startsWith('+') ? 'theirs'
        : trimmed.startsWith('-') ? 'ours'
        : 'ctx';
      return { t, s: row };
    }
    return { t: row.t || row.type || 'ctx', s: row.s || row.text || row.line || '' };
  });
}

function _coordMergeConflictPanelHtml(coordId, conflicts, { retry = '_coordModeDoMerge', title = 'Merge conflict' } = {}) {
  const C = COORD_CK;
  const list = _coordConflictList(conflicts);
  const first = list[0] || { path: 'conflicted file', lines: [] };
  const rows = _coordConflictLineRows(first);
  const retryCall = retry === '_coordModeDoMerge' ? '_coordModeDoMerge()' : `${retry}(${coordId})`;
  const lineMeta = {
    ctx: { bg: C.surface, color: C.text, marker: ' ' },
    ours: { bg: C.greenDim, color: C.text, marker: '+' },
    theirs: { bg: C.blueDim, color: C.text, marker: '+' },
    mark: { bg: C.redDim, color: C.red, marker: '' },
    sep: { bg: C.surfaceLo, color: C.textMuted, marker: '' },
  };
  const pathJson = JSON.stringify(first.path);
  return `<div style="display:flex;flex-direction:column;gap:14px;font-family:${C.sans};color:${C.text}">
    ${_coordRecoveryBannerHtml({
      tone: 'danger',
      icon: 'merge',
      title,
      text: `Master moved underneath this coordinator. Resolve ${list.length || 1} conflicted file${(list.length || 1) !== 1 ? 's' : ''}, then retry the merge.`,
    })}
    <div style="background:${C.surface};border-radius:12px;border:1px solid ${C.border};overflow:hidden;box-shadow:${C.shadowSoft}">
      <div style="display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid ${C.border};background:${C.surfaceHi}">
        <span style="color:${C.red}">${_coordGate1Icon('warning', 14, true)}</span>
        <span style="font-family:${C.mono};font-size:12px;font-weight:800;color:${C.textHi};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(first.path)}</span>
        <span style="font-size:10.5px;font-family:${C.mono};color:${C.textMuted}">${list.length || 1} conflict${(list.length || 1) !== 1 ? 's' : ''}</span>
      </div>
      <div style="overflow:auto;max-height:280px">
        ${rows.map(row => {
          const m = lineMeta[row.t] || lineMeta.ctx;
          return `<div style="display:flex;background:${m.bg};font-family:${C.mono};font-size:12px;line-height:1.8">
            <span style="width:28px;text-align:center;color:${C.textDim};flex-shrink:0;border-right:1px solid ${C.border};user-select:none">${esc(m.marker)}</span>
            <span style="padding-left:12px;color:${m.color};font-weight:${row.t === 'mark' ? '800' : '500'};white-space:pre">${esc(row.s)}</span>
          </div>`;
        }).join('')}
      </div>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <span style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:${C.textMuted}"><span style="width:10px;height:10px;border-radius:3px;background:${C.green}"></span>ours (master)</span>
      <span style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:${C.textMuted}"><span style="width:10px;height:10px;border-radius:3px;background:${C.blue}"></span>theirs (coordinator)</span>
      <div style="flex:1"></div>
      <button onclick="navigator.clipboard.writeText('git checkout --ours -- ' + ${pathJson}).then(()=>showToast('Keep ours command copied','success'))" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.greenLine};background:${C.greenDim};color:${C.green};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('done', 13)}Keep ours</button>
      <button onclick="navigator.clipboard.writeText('git checkout --theirs -- ' + ${pathJson}).then(()=>showToast('Keep theirs command copied','success'))" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.blueLine};background:${C.blueDim};color:${C.blue};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('done_all', 13)}Keep theirs</button>
      <button onclick="navigator.clipboard.writeText(${pathJson}).then(()=>showToast('File path copied','success'))" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('edit', 13)}Open editor</button>
      <button onclick="${retryCall}" style="display:inline-flex;align-items:center;gap:5px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};border-radius:8px;padding:7px 11px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('merge', 13, true)}Retry merge</button>
    </div>
  </div>`;
}

function _coordModeRenderGate2(data) {
  const C = COORD_CK;
  const subtasks = data.subtasks || [];
  const qa = _coordMergeQaInfo(data);
  const outcomes = _coordMergeOutcomeRows(data);
  const drifts = outcomes.filter(o => o.drift);
  const hasDrift = drifts.length > 0;
  const driftAck = _coordMergeDriftAckByJob.get(String(data.id)) === true;
  const completedCount = subtasks.filter(s => s.status === 'completed').length;
  const summary = _coordMergeSummary(data, outcomes);
  const canMerge = qa.ok && (!hasDrift || driftAck);
  const mergeBtn = canMerge
    ? `<button class="coord-mode-btn-primary" id="coord-mode-merge-btn" onclick="_coordModeConfirmMerge(${completedCount})" style="display:inline-flex;align-items:center;gap:7px;padding:10px 18px;border-radius:10px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};font-family:${C.sans};font-size:13px;font-weight:800;cursor:pointer">${_coordGate1Icon('merge', 16, true)}Merge to master &rarr;</button>`
    : `<button id="coord-mode-merge-btn" disabled title="${hasDrift && !driftAck ? 'Review and acknowledge drift before merging.' : 'Integration QA must pass before merging.'}" style="display:inline-flex;align-items:center;gap:7px;padding:10px 18px;border-radius:10px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:13px;font-weight:800;opacity:0.42;cursor:not-allowed">${_coordGate1Icon('merge', 16, true)}Merge to master &rarr;</button>`;
  const branch = data.integration_branch || data.integrationBranch || data.branch || `feature/coordinator-${data.id}`;
  const failedCheck = qa.checks.find(c => !c.ok);
  const qaRecoveryBanner = !qa.ok ? _coordRecoveryBannerHtml({
    tone: 'danger',
    icon: 'gpp_bad',
    title: `Integration QA failed${failedCheck ? ` - ${failedCheck.name}` : ''}`,
    text: qa.failure || 'Master is protected until integration QA passes. Fix the integration branch or retry the responsible subtask.',
  }) : '';
  const footerActions = qa.ok ? `
      ${hasDrift ? `<label style="display:inline-flex;align-items:center;gap:8px;padding:7px 11px;border-radius:9px;cursor:pointer;font-size:11.5px;font-weight:800;color:${driftAck ? C.green : C.yellow};background:${driftAck ? C.greenDim : C.yellowDim};border:1px solid ${driftAck ? C.greenLine : C.yellowLine}">
        <input type="checkbox" ${driftAck ? 'checked' : ''} onchange="_coordMergeSetDriftAck(this.checked)" style="accent-color:${C.amber};width:15px;height:15px;margin:0">
        I've reviewed the drift
      </label>` : ''}
      <button class="coord-mode-btn-secondary" onclick="_coordModeForceReset(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Reset</button>
      <button class="coord-mode-btn-danger" onclick="_coordModeConfirmCancelGate2(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel</button>
      ${mergeBtn}` : `
      <span style="font-size:11.5px;color:${C.textMuted};white-space:nowrap">Master stays untouched until QA is green.</span>
      <button onclick="navigator.clipboard.writeText(${JSON.stringify(branch)}).then(()=>showToast('Branch copied','success'))" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('build', 13)}Fix on the branch</button>
      <button onclick="coordRetryAllFailed(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.surface};color:${C.red};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry failing subtask</button>
      <button onclick="_coordModeConfirmCancelGate2(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel job</button>`;

  return `<div style="min-height:100%;display:flex;flex-direction:column;background:${C.bg};font-family:${C.sans};color:${C.text};margin:-32px -40px -40px;padding:20px 30px 0">
    <div style="display:flex;align-items:flex-start;gap:14px;flex-shrink:0">
      <div style="flex:1;min-width:0">
        <div style="display:flex;align-items:center;gap:11px;min-width:0">
          <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">${qa.ok ? 'Ready to Merge' : 'Merge blocked - integration QA failed'}</h1>
          <span style="font-size:13px;color:${C.textMuted};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(data.title || 'Coordinator job')}</span>
        </div>
        <p style="margin:6px 0 0;font-size:13px;color:${C.text};max-width:820px;line-height:1.5">
          ${qa.ok ? `Review ${outcomes.length} subtask outcome${outcomes.length !== 1 ? 's' : ''}, drift, and the combined diff before merging to master.` : 'Subtasks are on the integration branch, but master stays protected until integration QA is green.'}
        </p>
      </div>
      ${_coordMergeStatusPill(qa)}
    </div>

    <div style="position:relative;flex:1 1 auto;min-height:0;margin-top:16px">
      <div style="height:100%;overflow:auto;padding-right:4px;display:flex;flex-direction:column;gap:16px;padding-bottom:30px">
        ${qaRecoveryBanner}
        ${_coordMergeQaBanner(data, qa)}
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
            <span style="font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted}">Per-subtask outcomes</span>
            <span style="font-family:${C.mono};font-size:10.5px;color:${C.textDim}">${outcomes.length}</span>
          </div>
          ${_coordMergeOutcomeTable(outcomes)}
        </div>
        ${_coordMergeDriftNote(outcomes)}
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
            <span style="font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted}">Changes</span>
            <span style="font-size:11px;color:${C.textMuted}">${summary.files} files changed</span>
          </div>
          <div id="coord-merge-diff-area">${_coordMergeDiffViewerHtml(data)}</div>
        </div>
      </div>
      <div style="position:absolute;left:0;right:0;bottom:0;height:34px;pointer-events:none;background:linear-gradient(to bottom, ${C.amberSoft}, ${C.bg})"></div>
    </div>

    <div style="position:sticky;bottom:-40px;z-index:4;flex-shrink:0;display:flex;align-items:center;gap:12px;padding:14px 0 16px;border-top:1px solid ${C.border};background:${C.bg}">
      <button class="coord-mode-btn-secondary" onclick="_coordModeViewDiff()" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('difference', 15)}View raw diff</button>
      <span style="font-size:11.5px;color:${C.textMuted};font-family:${C.mono};white-space:nowrap">${summary.commits} commits &middot; <span style="color:${C.green}">+${summary.added.toLocaleString()}</span> <span style="color:${C.red}">&minus;${summary.removed.toLocaleString()}</span> across ${summary.files} files</span>
      <div style="flex:1"></div>
      ${footerActions}
      <div id="coord-mode-merge-area" style="min-width:0"></div>
    </div>
  </div>`;
}

// ── Failed State ────────────────────────────────────────────────────

function _coordModeRenderDecomposeFailed(data) {
  let err = {};
  try { err = typeof data.decompose_error === 'string' ? JSON.parse(data.decompose_error) : (data.decompose_error || {}); } catch {}
  const C = COORD_CK;
  const category = err.category || 'unknown';
  const message = err.message || 'Unknown error';
  const catLabel = {
    rate_limit: 'Rate Limit',
    parse: 'Parse Error',
    cli: 'CLI Error',
    unknown: 'Error',
  }[category] || 'Error';
  const actions = `<button id="coord-decompose-retry-btn" onclick="_coordRetryDecompose(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.surface};color:${C.red};border-radius:8px;padding:7px 11px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('replay', 13)}Retry Decompose</button>
    <button id="coord-decompose-cancel-btn" onclick="_coordModeConfirmCancelAndRemove(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:7px 11px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('cancel', 13)}Cancel &amp; Remove</button>`;
  return `<div style="min-height:100%;display:flex;flex-direction:column;background:${C.bg};font-family:${C.sans};color:${C.text};margin:-32px -40px -40px;padding:20px 30px">
    <div style="display:flex;align-items:flex-start;gap:14px;flex-shrink:0">
      <div style="flex:1;min-width:0">
        <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">${esc(data.title || 'Coordinator job')}</h1>
        <div style="display:flex;align-items:center;gap:10px;margin-top:7px;flex-wrap:wrap">${_coordRunHeaderMeta(data)}</div>
      </div>
      <span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.red};background:${C.redDim};border:1px solid ${C.redLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('error', 15, true)}Decompose failed</span>
    </div>
    <div id="coord-decompose-error-banner" data-coord-id="${data.id}" style="margin-top:18px">
      ${_coordRecoveryBannerHtml({
        tone: 'danger',
        icon: 'error',
        title: `Decompose failed - ${catLabel}`,
        text: `${category}: ${message}`,
        actions,
      })}
    </div>
    <div id="coord-decompose-error-msg" style="margin-top:12px;background:${C.surface};border:1px solid ${C.border};box-shadow:${C.shadowSoft};border-radius:12px;padding:12px 14px;font-family:${C.mono};font-size:11px;color:${C.text};line-height:1.55;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto">${esc(message)}</div>
  </div>`;
}

// Failed decompose uses the shared confirmed Cancel & Remove flow below. The
// cancel endpoint moves it to `cancelled`, which existing panel queries exclude.
async function _coordRetryDecompose(coordId) {
  const btn = document.getElementById('coord-decompose-retry-btn');
  const banner = document.getElementById('coord-decompose-error-banner');
  const msgEl = document.getElementById('coord-decompose-error-msg');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="material-symbols-outlined spin" style="font-size:15px">progress_activity</span> Retrying…`;
  }
  try {
    const resp = await fetch(`/coordinators/${coordId}/retry-decompose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.ok && data.coordinatorId) {
      _coordModeJobId = data.coordinatorId;
      await _coordModeLoadAndRender(data.coordinatorId);
      return;
    }
    const err = (data && data.decompose_error) || {};
    const message = err.message || data.error || `HTTP ${resp.status}`;
    if (msgEl) msgEl.textContent = message;
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:15px">replay</span> Retry Decompose`;
    }
  } catch (e) {
    if (msgEl) msgEl.textContent = e && e.message ? e.message : String(e);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:15px">replay</span> Retry Decompose`;
    }
  }
}

function _coordModeRenderFailed(data) {
  const C = COORD_CK;
  const subtasks = data.subtasks || [];
  const failedSubs = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout');
  const completed = subtasks.filter(s => _coordRunSubtaskState(s) === 'complete').length;
  const total = subtasks.length || 1;
  const activeId = null;
  const progressPct = Math.max(0, Math.min(100, (completed / total) * 100));
  const failed = failedSubs[0];
  const failedIdx = failed ? subtasks.findIndex(s => String(s.id) === String(failed.id)) : -1;
  const failedId = failed ? _coordRunDisplayId(failed, failedIdx) : 'A subtask';
  const banner = data.resume_error
    ? _coordRecoveryBannerHtml({
      tone: 'danger',
      icon: 'sync_problem',
      title: 'Resume failed',
      text: data.resume_error,
      actions: `<button onclick="_coordModeRetryFailed()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.surface};color:${C.red};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry</button>
        <button onclick="_coordModeConfirmCancelAndRemove(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel &amp; Remove</button>`,
    })
    : _coordRecoveryBannerHtml({
      tone: 'danger',
      icon: 'error',
      title: failed ? `Run paused - ${failedId} ${failed.status === 'timeout' ? 'timed out' : 'failed'}` : 'Run paused - recovery needed',
      text: failed ? (failed.error_message || failed.detail || 'Work is preserved on its worktree. Retry, skip, or cancel the coordinator.') : 'The coordinator stopped before all subtasks completed. No work has been merged to master.',
      actions: failed ? `<button onclick="coordSubtaskRetry(${data.id},${JSON.stringify(failed.id)})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.surface};color:${C.red};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry</button>
        <button onclick="coordSubtaskSkip(${data.id},${JSON.stringify(failed.id)})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('skip_next', 13)}Skip</button>
        <button onclick="_coordModeConfirmCancelAndRemove(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:6px 10px;font-family:${C.sans};font-size:11px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel &amp; Remove</button>` : '',
    });

  return `<div style="min-height:100%;display:flex;flex-direction:column;background:${C.bg};font-family:${C.sans};color:${C.text};margin:-32px -40px -40px;padding:20px 30px 0">
    <div style="display:flex;align-items:flex-start;gap:14px;flex-shrink:0">
      <div style="flex:1;min-width:0">
        <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">${esc(data.title || 'Coordinator job')}</h1>
        <div style="display:flex;align-items:center;gap:10px;margin-top:7px;flex-wrap:wrap">${_coordRunHeaderMeta(data)}</div>
      </div>
      <span style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:800;color:${C.red};background:${C.redDim};border:1px solid ${C.redLine};padding:4px 11px;border-radius:999px">${_coordGate1Icon('pause_circle', 15, true)}Paused</span>
    </div>

    <div style="position:relative;flex:1 1 auto;min-height:0;margin-top:18px">
      <div style="height:100%;overflow:hidden;display:flex;flex-direction:column">
        <div style="margin-bottom:12px;flex-shrink:0">${banner}</div>
        <div style="display:flex;align-items:center;gap:9px;margin-bottom:10px;flex-shrink:0">
          <span style="font-size:10.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.textMuted}">Recovery diagram</span>
          <span style="font-family:${C.mono};font-size:10.5px;color:${C.textDim}">${failedSubs.length} failed</span>
        </div>
        <div style="flex:1;min-height:0;overflow:hidden">${_coordRunPhaseDiagram(data, activeId)}</div>
      </div>
      <div style="position:absolute;left:0;right:0;bottom:0;height:38px;pointer-events:none;background:linear-gradient(to bottom, ${C.amberSoft}, ${C.bg})"></div>
    </div>

    <div style="flex-shrink:0;margin-top:8px">${_coordRunDock(data, activeId)}</div>

    <div style="flex-shrink:0;display:flex;align-items:center;gap:14px;padding:13px 2px 16px;border-top:1px solid ${C.border};margin-top:10px">
      <div style="flex:1">
        <div style="height:8px;border-radius:999px;background:${C.bgRaised};overflow:hidden;border:1px solid ${C.border}">
          <div style="height:100%;width:${progressPct}%;background:${C.red};border-radius:999px"></div>
        </div>
        <div style="margin-top:5px;font-size:11px;color:${C.textMuted};font-family:${C.mono}">${completed} of ${total} complete · ${failedSubs.length} failed</div>
      </div>
      <button onclick="_coordModeRetryFailed()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.surface};color:${C.red};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('restart_alt', 13)}Retry failed</button>
      <button onclick="coordSkipAllFailed(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('skip_next', 13)}Skip failed</button>
      <button onclick="_coordModeConfirmCancelAndRemove(${data.id})" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.redLine};background:${C.redDim};color:${C.red};border-radius:8px;padding:7px 10px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('block', 13)}Cancel &amp; Remove</button>
    </div>
  </div>`;
}

// ── Merged State ────────────────────────────────────────────────────

function _coordModeRenderMerged(data) {
  const C = COORD_CK;
  const subtasks = data.subtasks || [];
  const completed = subtasks.filter(s => s.status === 'completed').length;
  const outcomes = _coordMergeOutcomeRows(data);
  const summary = _coordMergeSummary(data, outcomes);
  const commitCount = completed || summary.commits;
  return `<div style="min-height:100%;display:grid;place-items:center;background:${C.bg};font-family:${C.sans};color:${C.text};margin:-32px -40px -40px;padding:30px">
    <div style="text-align:center;max-width:620px;background:${C.surface};border:1px solid ${C.border};border-radius:16px;box-shadow:${C.shadowCard};padding:34px 36px">
      <div style="width:68px;height:68px;border-radius:18px;background:${C.green};display:grid;place-items:center;margin:0 auto 18px;box-shadow:${C.shadowCard};color:${C.surface}">
        ${_coordGate1Icon('check_circle', 38, true)}
      </div>
      <h1 style="margin:0;font-size:26px;font-weight:800;letter-spacing:0;color:${C.textHi};line-height:1.2">Merged - ${commitCount} commit${commitCount !== 1 ? 's' : ''} now on master</h1>
      <p style="font-size:13.5px;color:${C.textMuted};line-height:1.55;margin:10px auto 0;max-width:520px">${esc(data.title || 'Coordinator job')} shipped. <span style="font-family:${C.mono}">${summary.files} files</span>, <span style="color:${C.green};font-family:${C.mono}">+${summary.added.toLocaleString()}</span> <span style="color:${C.red};font-family:${C.mono}">&minus;${summary.removed.toLocaleString()}</span>.</p>
      <div style="display:flex;gap:10px;justify-content:center;margin-top:24px;flex-wrap:wrap">
        <button class="coord-mode-btn-secondary" onclick="exitCoordinatorMode()" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('account_tree', 15)}View on master</button>
        <button class="coord-mode-btn-secondary" onclick="_coordModeMergedCleanUpWorktrees(${data.id})" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('cleaning_services', 15)}Clean up worktrees</button>
        <button class="coord-mode-btn-secondary" onclick="_coordModeDismiss(${data.id})" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('close', 15)}Dismiss</button>
        <button class="coord-mode-btn-primary" onclick="_coordPanelNewJob()" style="display:inline-flex;align-items:center;gap:7px;padding:9px 14px;border-radius:10px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('add', 15, true)}New coordinator job</button>
      </div>
    </div>
  </div>`;
}

function _coordModeMergedCleanUpWorktrees(_coordId) {
  showToast('Worktree cleanup runs through the existing coordinator terminal sweep.', 'info');
}

function _coordModeDismiss(coordId) {
  _coordDismiss(coordId);
  state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
  renderCoordinatorBanners();
  if (_coordModeJobId === coordId) {
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
  }
}

// ── Cancelled State ─────────────────────────────────────────────────

function _coordModeRenderCancelled(data) {
  let html = _coordModeHeader(data) + _coordModePhaseDiagram(data);
  html += `<div style="margin-top:16px;padding:12px 16px;border-radius:10px;background:var(--theme-longtail-a75922a822);border:1px solid var(--theme-longtail-58c14d12ce);font-size:13px;color:var(--theme-ink-variant-a50)">
    This job was cancelled.
  </div>
  <div class="coord-mode-actions">
    <button class="coord-mode-btn-secondary" onclick="exitCoordinatorMode()">
      ← Back to Mission Control
    </button>
  </div>`;
  return html;
}

// ── Empty State ─────────────────────────────────────────────────────

function _coordModeRenderEmpty() {
  const content = document.getElementById('coord-mode-content');
  if (!content) return;
  content.innerHTML = `<div class="coord-mode-empty">
    <span class="material-symbols-outlined coord-mode-empty-icon">account_tree</span>
    <div class="coord-mode-empty-text">
      No active coordinator jobs. Queue a multi-phase prompt to get started.
    </div>
    <div class="coord-mode-actions" style="justify-content:center">
      <!-- #3947: New Job launcher relocated here from the removed Coordinator Jobs side panel. -->
      <button class="coord-mode-btn-primary" onclick="_coordPanelNewJob()">
        <span class="material-symbols-outlined" style="font-size:16px">add</span> New Job
      </button>
      <button class="coord-mode-btn-secondary" onclick="exitCoordinatorMode()">
        ⊞ Back to Mission Control
      </button>
    </div>
  </div>`;
}

// ── Actions ─────────────────────────────────────────────────────────

/**
 * Immediately switch to Coordinator Mode panel and show an acknowledged state
 * (title, project, spinner) before the real data fetch completes.
 * Fetches silently so there's no loading-apollo that overwrites the instant state.
 */
async function _coordModeShowApprovedImmediate(coordId, title, project) {
  _coordModeJobId = coordId;
  // Switch panel immediately
  const panel = document.getElementById('coordinator-mode-panel');
  const canvas = document.querySelector('.canvas-zone');
  if (panel && canvas) {
    _coordModeActive = true;
    canvas.style.display = 'none';
    panel.classList.add('active');
    document.getElementById('coord-mode-btn-mc')?.classList.remove('active');
    document.getElementById('coord-mode-btn-coord')?.classList.add('active');
  }
  // Immediate acknowledgement — no loading apollo
  const content = document.getElementById('coord-mode-content');
  if (content) {
    const _approvedStart = Date.now();
    content.innerHTML = `<div class="coord-mode-header">
      <div class="coord-mode-job-title">${esc(title || 'Coordinator Job')}</div>
      <div class="coord-mode-job-project">${esc(project || '')}</div>
      ${_coordModeStatusChip('approved_gate1')}
    </div>
    <div id="coord-approved-immediate" style="display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:40px 24px">
      <span class="material-symbols-outlined spin" style="font-size:2rem;color:var(--theme-longtail-0673c9b711)">progress_activity</span>
      <div id="coord-approved-label" style="font-size:13px;font-weight:600;color:var(--theme-ink-variant-a70)">Queuing subtasks for execution…</div>
    </div>`;
    // Tick elapsed time every second while waiting
    const _elapsedTimer = setInterval(() => {
      const lbl = document.getElementById('coord-approved-label');
      if (!lbl) { clearInterval(_elapsedTimer); return; }
      const secs = Math.round((Date.now() - _approvedStart) / 1000);
      if (secs >= 10) lbl.textContent = `Queuing subtasks for execution… (${secs}s)`;
    }, 1000);
    // Fetch real data silently (no loading-spinner overwrite)
    const freshData = await safeFetch(`/coordinators/${coordId}`);
    clearInterval(_elapsedTimer);
    if (freshData) {
      _coordModeData = freshData;
      _coordModeJobId = freshData.id;
      _coordModeRender();
      _coordModeStartCliPoll();
    }
  }
  _coordModeStartPoll();
}

async function _coordModeApproveGate1() {
  const btn = document.getElementById('coord-mode-approve-btn');
  const coordId = Number(_coordModeJobId);
  const originalLabel = btn?.innerHTML;
  const originalDisabled = btn?.disabled;

  // Auto-save any dirty (unsaved) textareas before proceeding
  if (!_coordGate1AutoSaveDirty()) {
    showToast('Fix empty sub-prompts before starting.', 'error');
    return;
  }

  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="material-symbols-outlined spin" style="font-size:16px">progress_activity</span> Starting…'; }

  // #8002: main saves this exact plan before preparing and approving its subject.
  let planEdits;
  const _routingEdited = _coordGate1EditedComplexity.size > 0 || _coordGate1EditedModel.size > 0;
  if ((_coordGate1EditedPrompts.size > 0 || _routingEdited) && _coordModeData) {
    const subtasks = (_coordModeData.subtasks || []).map(st => ({
      id: st.id,
      title: st.title,
      prompt: _coordGate1EditedPrompts.has(st.id) ? _coordGate1EditedPrompts.get(st.id) : st.prompt,
      phase: st.phase,
      files_touched: st.files_touched || [],
      depends_on: st.depends_on || [],
      complexity: _coordGate1EffectiveComplexity(st),
      model: _coordGate1EffectiveModel(st) || null,
    }));
    planEdits = { sharedContext: _coordModeData.shared_context, subtasks };
  }

  let data;
  try {
    const core = globalThis.OrbitApprovalSubmission;
    if (!core) throw new Error('Desktop approval is unavailable.');
    const result = await core.submitPreparedApproval({ kind: 'coordinator', id: coordId,
      ...(planEdits ? { planEdits } : {}) });
    data = result.body;
    if (data?.approved && data.launchUnknown) {
      if (btn) { btn.disabled = true; btn.innerHTML = 'Approved'; }
      showToast(core.describeOutcome(result), 'warning');
      coordPanelRefresh();
      return data;
    }
    if (result.outcome !== 'confirmed' || !(data?.status === 'approved_gate1' || data?.success === true)) {
      throw new Error(data?.error || result.reason || 'Failed to start job');
    }
  } catch (err) {
    showToast(err?.message || 'Failed to start job', 'error');
    if (btn) { btn.disabled = originalDisabled; btn.innerHTML = originalLabel; }
    return null;
  }

  if (planEdits) {
    _coordGate1EditedPrompts.clear();
    _coordGate1EditedComplexity.clear();
    _coordGate1EditedModel.clear();
  }
  showToast('Job started — subtasks are now running.');
  _coordModeCliBuffer = '';
  if (_coordModeData) {
    _coordModeData = { ..._coordModeData, status: 'executing_starting', started_at: new Date().toISOString() };
    _coordModeRender();
  }
  const panelItem = _coordPanelData.find(c => c.id === coordId);
  if (panelItem) {
    panelItem.status = 'executing_starting';
    panelItem.started_at = panelItem.started_at || new Date().toISOString();
    coordPanelRender();
  }
  await _coordModeLoadAndRender(coordId);
  coordPanelRefresh();
  return data;
}

function _coordModeConfirmCancel() {
  _coordShowOverlay('confirm', _coordModeJobId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel this plan?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">The coordinator job will be discarded.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordModeDoCancel()"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Yes, discard
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Cancel
        </button>
      </div>
    </div>`);
}

async function _coordModeDoCancel() {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${_coordModeJobId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Job cancelled.');
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== _coordModeJobId);
    renderCoordinatorBanners();
    coordPanelRefresh();
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
  } else {
    showToast(data.error || 'Cancel failed');
  }
}

function _coordModeConfirmCancelRunning(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel this coordinator job?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">All subtasks will be marked failed.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordModeDocCancelRunning(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Yes, cancel
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Keep Running
        </button>
      </div>
    </div>`);
}

function _coordModeConfirmCancelAndRemove(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel and remove this coordinator job?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">This stops the job and removes it. Completed work stays in git.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordModeDocCancelRunning(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Cancel &amp; Remove
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Go Back
        </button>
      </div>
    </div>`);
}

function _coordModeConfirmCancelGate2(coordId) {
  _coordShowOverlay('confirm', coordId, `
    <div class="space-y-4">
      <div>
        <p class="text-sm font-bold text-on-surface">Cancel this coordinator job?</p>
        <p class="text-[11px] text-on-surface-variant/60 mt-1">The integration branch will be abandoned. This cannot be undone.</p>
      </div>
      <div class="flex gap-2 mt-4">
        <button onclick="_coordModeDocCancelGate2(${coordId})"
          class="flex-1 py-2 rounded-xl text-sm font-bold text-white hover:opacity-90 transition-opacity" style="background:var(--theme-longtail-a293054a1e)">
          Yes, cancel
        </button>
        <button onclick="_coordCloseOverlay()"
          class="px-4 py-2 rounded-xl text-sm font-semibold bg-surface-container-highest text-on-surface-variant hover:bg-surface-container-high transition-colors">
          Keep Job
        </button>
      </div>
    </div>`);
}

async function _coordModeDocCancelGate2(coordId) {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator cancelled.');
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
    renderCoordinatorBanners();
    coordPanelRefresh();
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
  } else {
    showToast(data.error || 'Cancel failed');
  }
}

async function _coordModeDocCancelRunning(coordId) {
  _coordCloseOverlay();
  const res = await fetch(`/coordinators/${coordId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator cancelled.');
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== coordId);
    renderCoordinatorBanners();
    coordPanelRefresh();
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
  } else {
    showToast(data.error || 'Cancel failed');
  }
}

async function _coordModeForceReset(coordId) {
  const res = await fetch(`/coordinators/${coordId}/force-reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast('Coordinator reset — ready to retry.');
    await _coordModeLoadAndRender(coordId);
    coordPanelRefresh();
  } else {
    showToast(data.error || 'Reset failed');
  }
}

function _coordModeConfirmMerge(commitCount) {
  const C = COORD_CK;
  _coordShowOverlay('confirm', _coordModeJobId, `
    <div style="font-family:${C.sans};color:${C.text}">
      <div style="display:flex;align-items:center;gap:11px">
        <span style="width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:${C.amberDim};color:${C.amber}">${_coordGate1Icon('merge', 20, true)}</span>
        <div>
          <div style="font-size:17px;font-weight:800;color:${C.textHi};line-height:1.25">Merge to master?</div>
          <div style="font-size:11.5px;color:${C.textMuted};margin-top:2px">${commitCount} subtask${commitCount !== 1 ? 's' : ''} ready to merge</div>
        </div>
      </div>
      <p style="font-size:12.5px;color:${C.text};line-height:1.55;margin:14px 0 0">
        This fast-forwards <span style="font-family:${C.mono};color:${C.amberHi}">master</span> with the completed coordinator commits. The integration branch remains reachable outside Orbit.
      </p>
      <div style="display:flex;align-items:center;gap:9px;margin-top:18px">
        <span style="color:${C.textMuted}">${_coordGate1Icon('undo', 15)}</span>
        <span style="font-size:11px;color:${C.textMuted};flex:1">Reversible through git - the previous master commit is preserved.</span>
        <button onclick="_coordCloseOverlay()" style="padding:8px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12px;font-weight:800;cursor:pointer">Cancel</button>
        <button onclick="_coordModeDoMerge()" style="display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:10px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};font-family:${C.sans};font-size:12px;font-weight:800;cursor:pointer">${_coordGate1Icon('merge', 14, true)}Merge to master</button>
      </div>
    </div>`);
}

async function _coordModeDoMerge() {
  _coordCloseOverlay();
  _coordModeMerging = true;
  const C = COORD_CK;
  const area = document.getElementById('coord-mode-merge-area');
  if (area) area.innerHTML = `<div style="display:flex;align-items:center;gap:8px;margin-top:12px;color:${C.textMuted}">
    <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>
    <span style="font-size:12px">Merging...</span>
  </div>`;

  const res = await fetch(`/coordinators/${_coordModeJobId}/merge`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  _coordModeMerging = false;

  if (data.success) {
    const subtaskCount = (_coordModeData?.subtasks || []).filter(s => s.status === 'completed').length;
    if (area) area.innerHTML = `<div class="coord-mode-merge-result success" style="margin-top:12px;background:${C.greenDim};border:1px solid ${C.greenLine};color:${C.green};border-radius:12px;padding:12px 14px;font-weight:800">
      Merged - ${subtaskCount} commit${subtaskCount !== 1 ? 's' : ''} now on master.
    </div>
    <div style="margin-top:12px">
      <button class="coord-mode-btn-secondary" onclick="exitCoordinatorMode()" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">Back to Mission Control</button>
    </div>`;
    showToast('Merged to master ✓');
    state.coordinatorData = (state.coordinatorData || []).filter(c => c.id !== _coordModeJobId);
    renderCoordinatorBanners();
    refreshPipeline();
    coordPanelRefresh();
  } else if (data.conflicts && data.conflicts.length > 0) {
    if (area) area.innerHTML = `<div style="margin-top:12px">${_coordMergeConflictPanelHtml(_coordModeJobId, data.conflicts, {
      retry: '_coordModeDoMerge',
      title: 'Merge conflicts detected',
    })}</div>`;
  } else {
    if (area) area.innerHTML = `<div class="coord-mode-merge-result error" style="margin-top:12px;background:${C.redDim};border:1px solid ${C.redLine};color:${C.red};border-radius:12px;padding:12px 14px;font-weight:800">
      ${esc(data.error || 'Merge failed')}
    </div>
    <div style="margin-top:8px">
      <button class="coord-mode-btn-secondary" onclick="_coordModeDoMerge()" style="display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:10px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};font-family:${C.sans};font-size:12.5px;font-weight:800;cursor:pointer">Retry</button>
    </div>`;
  }
}

// Visual diff state
let _coordVDiffParsedFiles = [];

async function _coordModeViewDiff() {
  _coordShowOverlay('diff', _coordModeJobId, `
    <div class="flex items-center gap-2 text-on-surface-variant/50 text-sm">
      <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>
      Loading diff…
    </div>`);

  const data = await safeFetch(`/coordinators/${_coordModeJobId}/diff`, 40000);
  _coordCloseOverlay();

  if (data && data.empty) {
    _coordShowOverlay('diff', _coordModeJobId, `<p class="text-sm text-on-surface-variant/50 italic">No changes detected</p>`);
    return;
  }

  const raw = (data && (data.raw || data.diff)) || '';
  if (!raw.trim()) {
    _coordShowOverlay('diff', _coordModeJobId, `<p class="text-sm text-on-surface-variant/50 italic">No diff available</p>`);
    return;
  }

  _coordBuildVisualDiffOverlay(_coordModeJobId, data);
}

function _coordBuildVisualDiffOverlay(coordId, data) {
  const raw = (data && (data.raw || data.diff)) || '';
  const subtasksData = (data && data.subtasks) || [];

  // Parse diff — catch errors so binary files etc. can't crash
  let parsedFiles = [];
  try {
    if (typeof Diff2Html !== 'undefined') {
      parsedFiles = Diff2Html.parse(raw);
    }
  } catch(e) {
    console.warn('diff2html parse error:', e);
  }
  _coordVDiffParsedFiles = parsedFiles;
  window._coordVDiffSubtasks = subtasksData;

  // Render diff HTML via diff2html
  let diffHtml = '';
  try {
    if (typeof Diff2Html !== 'undefined' && parsedFiles.length > 0) {
      diffHtml = Diff2Html.html(parsedFiles, {
        drawFileList: false,
        matching: 'lines',
        outputFormat: 'side-by-side',
        renderNothingWhenEmpty: false,
      });
    }
  } catch(e) {
    console.warn('diff2html render error:', e);
    diffHtml = `<pre style="padding:16px;font-size:11px;white-space:pre-wrap;word-break:break-all">${esc(raw)}</pre>`;
  }

  // Fallback if diff2html unavailable
  if (!diffHtml) {
    const lines = raw.split('\n');
    const rendered = lines.map(line => {
      const escaped = esc(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span style="color:var(--theme-longtail-4833884898);display:block">${escaped}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span style="color:var(--theme-longtail-fd46caa87c);display:block">${escaped}</span>`;
      if (line.startsWith('@@')) return `<span style="color:var(--theme-longtail-8e1a3019da);display:block">${escaped}</span>`;
      if (line.startsWith('diff ')) return `<span style="color:var(--theme-longtail-63ea905f57);font-weight:700;display:block">${escaped}</span>`;
      return `<span style="display:block">${escaped}</span>`;
    }).join('');
    diffHtml = `<pre style="padding:16px;font-size:11px;line-height:1.6;margin:0;font-family:monospace">${rendered}</pre>`;
  }

  // Build subtask summary strip
  const summaryHtml = subtasksData.length > 0 ? subtasksData.map((st, si) => {
    const commit = st.commit ? st.commit.slice(0, 7) : '—';
    const hasCommit = !!st.commit;
    return `<div onclick="_coordVDiffJumpToSubtask(${si})"
      style="display:inline-flex;align-items:center;gap:7px;padding:5px 10px;background:var(--theme-longtail-e8cc75acb5);border:1px solid var(--theme-longtail-7a78309ea2);border-radius:8px;cursor:pointer;white-space:nowrap;font-size:11px;transition:background 0.12s;margin:0 2px"
      onmouseover="this.style.background='#eeeeff'" onmouseout="this.style.background='#f8f8ff'"
      title="Jump to first changed file for this subtask">
      <span style="font-weight:600;color:var(--theme-longtail-d03e63ce98);max-width:160px;overflow:hidden;text-overflow:ellipsis">${esc(st.title)}</span>
      <code style="color:${hasCommit ? 'var(--theme-longtail-8e1a3019da)' : 'var(--theme-longtail-23be5af369)'};background:${hasCommit ? 'var(--theme-longtail-3fb6e34e06)' : 'var(--theme-longtail-000d003e64)'};padding:1px 5px;border-radius:3px;font-size:10px">${esc(commit)}</code>
      ${st.files_changed ? `<span style="color:var(--theme-longtail-dec382a342);font-size:10px">${st.files_changed}f</span>` : ''}
      ${st.insertions ? `<span style="color:var(--theme-longtail-4833884898);font-size:10px">+${st.insertions}</span>` : ''}
      ${st.deletions ? `<span style="color:var(--theme-longtail-fd46caa87c);font-size:10px">-${st.deletions}</span>` : ''}
    </div>`;
  }).join('') : '';

  // Build sidebar file list
  const sidebarItems = parsedFiles.map((f, i) => {
    const filePath = (f.to && f.to !== '/dev/null') ? f.to : (f.from || '');
    const shortName = filePath.split('/').pop() || filePath;
    const isNew = f.isNew || (!f.from || f.from === '/dev/null');
    const isDel = f.isDeleted || (!f.to || f.to === '/dev/null');
    const addOnly = (f.addedLines > 0 && f.deletedLines === 0) || isNew;
    const delOnly = (f.deletedLines > 0 && f.addedLines === 0) || isDel;
    const dotColor = f.isBinary ? (globalThis.orbitThemeColor?.('--theme-longtail-23be5af369') ?? 'var(--theme-longtail-23be5af369)') : addOnly ? (globalThis.orbitThemeColor?.('--theme-longtail-4833884898') ?? 'var(--theme-longtail-4833884898)') : delOnly ? (globalThis.orbitThemeColor?.('--theme-longtail-fd46caa87c') ?? 'var(--theme-longtail-fd46caa87c)') : (globalThis.orbitThemeColor?.('--theme-longtail-8e1a3019da') ?? 'var(--theme-longtail-8e1a3019da)');
    return `<div id="coord-vdiff-sb-${i}" onclick="_coordVDiffScrollToFile(${i})"
      style="display:flex;align-items:center;gap:5px;padding:4px 10px 4px 8px;cursor:pointer;font-size:11px;color:var(--theme-longtail-be13615418);transition:background 0.1s;border-left:2px solid transparent"
      onmouseover="this.style.background='#f0f0fa'" onmouseout="if(this.dataset.active!=='1')this.style.background='transparent'"
      title="${esc(filePath)}">
      <span style="width:7px;height:7px;border-radius:50%;background:${dotColor};flex-shrink:0"></span>
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:monospace;flex:1">${esc(shortName)}</span>
      <span style="flex-shrink:0;font-size:10px;display:flex;gap:2px">
        ${(f.addedLines > 0) ? `<span style="color:var(--theme-longtail-4833884898)">+${f.addedLines}</span>` : ''}
        ${(f.deletedLines > 0) ? `<span style="color:var(--theme-longtail-fd46caa87c)">-${f.deletedLines}</span>` : ''}
      </span>
    </div>`;
  }).join('');

  // Build the overlay
  const existing = document.getElementById('coord-visual-diff-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'coord-visual-diff-overlay';
  overlay.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:99999;background:rgba(0,0,0,0.55);backdrop-filter:blur(4px);';
  overlay.addEventListener('click', e => { if (e.target === overlay) _closeVisualDiffOverlay(); });

  overlay.innerHTML = `
    <div style="position:absolute;top:3vh;left:2vw;right:2vw;bottom:3vh;display:flex;flex-direction:column;background:var(--parchment-surface);border-radius:16px;border:1px solid var(--theme-longtail-47fb0fc0c1);box-shadow:0 25px 60px var(--theme-longtail-17ab3dd1ab);overflow:hidden;">

      <!-- Header -->
      <div style="display:flex;align-items:center;justify-content:space-between;padding:11px 18px;border-bottom:1px solid var(--theme-longtail-47fb0fc0c1);flex-shrink:0;background:var(--theme-longtail-512cac129f)">
        <span style="font-size:13px;font-weight:700;color:var(--theme-longtail-ce398330f3);display:flex;align-items:center;gap:7px">
          <span class="material-symbols-outlined" style="font-size:16px;color:var(--theme-longtail-8e1a3019da)">difference</span>
          Visual Diff — Coordinator #${coordId}
          <span style="font-size:11px;font-weight:400;color:var(--theme-longtail-23be5af369)">${parsedFiles.length} file${parsedFiles.length !== 1 ? 's' : ''}</span>
        </span>
        <button onclick="_closeVisualDiffOverlay()" title="Close"
          style="width:26px;height:26px;border-radius:50%;border:none;background:transparent;cursor:pointer;display:flex;align-items:center;justify-content:center;color:var(--theme-longtail-dec382a342);transition:background 0.1s"
          onmouseover="this.style.background='#f3f4f6'" onmouseout="this.style.background='transparent'">
          <span class="material-symbols-outlined" style="font-size:16px">close</span>
        </button>
      </div>

      ${summaryHtml ? `<!-- Subtask summary -->
      <div style="border-bottom:1px solid var(--theme-longtail-47fb0fc0c1);flex-shrink:0;background:var(--theme-longtail-694338b92d);padding:6px 14px;overflow-x:auto;white-space:nowrap">
        <span style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.07em;color:var(--theme-longtail-23be5af369);margin-right:6px">Subtasks</span>
        ${summaryHtml}
      </div>` : ''}

      <!-- Sidebar + Diff -->
      <div style="flex:1;display:flex;overflow:hidden;">

        <!-- File sidebar -->
        <div id="coord-vdiff-sidebar" style="width:230px;flex-shrink:0;border-right:1px solid var(--theme-longtail-47fb0fc0c1);overflow-y:auto;background:var(--theme-longtail-512cac129f);padding:4px 0">
          <div style="padding:6px 10px 3px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:var(--theme-longtail-23be5af369)">
            Files
          </div>
          ${sidebarItems || '<div style="padding:8px 10px;font-size:11px;color:var(--theme-longtail-23be5af369);font-style:italic">No files</div>'}
        </div>

        <!-- Diff content -->
        <div id="coord-vdiff-content" style="flex:1;overflow:auto;background:var(--parchment-surface)">
          <div id="coord-vdiff-diff-body">
            ${diffHtml}
          </div>
        </div>
      </div>

      <!-- Footer: merge button -->
      <div style="border-top:1px solid var(--theme-longtail-47fb0fc0c1);padding:10px 18px;flex-shrink:0;display:flex;justify-content:flex-end;gap:8px;background:var(--theme-longtail-512cac129f)">
        <button onclick="_closeVisualDiffOverlay()"
          style="padding:6px 14px;border-radius:10px;border:1px solid var(--theme-longtail-47fb0fc0c1);background:var(--parchment-surface);font-size:12px;font-weight:600;color:var(--theme-longtail-be13615418);cursor:pointer;transition:background 0.1s"
          onmouseover="this.style.background='#f9fafb'" onmouseout="this.style.background='#fff'">Close</button>
        <button onclick="_closeVisualDiffOverlay();setTimeout(()=>{const n=(_coordModeData?.subtasks||[]).filter(s=>s.status==='completed').length;_coordModeConfirmMerge(n);},50)"
          style="padding:6px 16px;border-radius:10px;border:none;background:linear-gradient(135deg,var(--theme-longtail-26fb22bc97),var(--theme-longtail-8e1a3019da));font-size:12px;font-weight:700;color:var(--parchment-surface);cursor:pointer;display:flex;align-items:center;gap:5px;transition:opacity 0.1s"
          onmouseover="this.style.opacity='0.9'" onmouseout="this.style.opacity='1'">
          <span class="material-symbols-outlined" style="font-size:13px">merge</span>
          Merge to master →
        </button>
      </div>
    </div>

    <style>
      /* diff2html overrides inside overlay */
      #coord-visual-diff-overlay .d2h-file-wrapper { margin:0; border-radius:0; border-left:none; border-right:none; border-top:none; border-bottom:1px solid var(--theme-longtail-47fb0fc0c1); }
      #coord-visual-diff-overlay .d2h-file-wrapper:last-child { border-bottom:none; }
      #coord-visual-diff-overlay .d2h-file-header { cursor:pointer; user-select:none; }
      #coord-visual-diff-overlay .d2h-file-header:hover { opacity:0.85; }
      #coord-visual-diff-overlay .d2h-diff-table { font-size:11px; }
      #coord-visual-diff-overlay .d2h-code-line, #coord-visual-diff-overlay .d2h-code-side-line { font-size:11px; }
    </style>`;

  document.body.appendChild(overlay);

  // Post-render: set up file IDs, collapsible headers, and tint
  requestAnimationFrame(() => _coordVDiffSetupFileWrappers());
}

function _coordVDiffSetupFileWrappers() {
  const body = document.getElementById('coord-vdiff-diff-body');
  if (!body) return;

  const wrappers = body.querySelectorAll('.d2h-file-wrapper');
  wrappers.forEach((wrapper, i) => {
    wrapper.id = `coord-vdiff-file-${i}`;

    const file = _coordVDiffParsedFiles[i];
    if (!file) return;

    const header = wrapper.querySelector('.d2h-file-header');
    if (header) {
      // Tint headers for add-only / delete-only files
      const addOnly = (file.addedLines > 0 && file.deletedLines === 0) || file.isNew;
      const delOnly = (file.deletedLines > 0 && file.addedLines === 0) || file.isDeleted;
      if (addOnly) {
        header.style.background = 'var(--theme-longtail-2946912a68)';
        header.style.borderBottom = '1px solid var(--theme-longtail-8ec3376358)';
      } else if (delOnly) {
        header.style.background = 'var(--theme-longtail-b9037451a9)';
        header.style.borderBottom = '1px solid var(--theme-longtail-9da2905cce)';
      }

      // Collapsible on header click
      header.addEventListener('click', () => {
        const diffBody = wrapper.querySelector('.d2h-file-diff');
        if (diffBody) {
          const collapsed = diffBody.style.display === 'none';
          diffBody.style.display = collapsed ? '' : 'none';
          header.title = collapsed ? 'Click to collapse' : 'Click to expand';
        }
      });
      header.title = 'Click to collapse';
    }
  });
}

function _coordVDiffScrollToFile(idx) {
  const el = document.getElementById(`coord-vdiff-file-${idx}`);
  const content = document.getElementById('coord-vdiff-content');
  if (el && content) {
    content.scrollTop = el.offsetTop - (content.offsetTop || 0);
  }

  // Highlight active sidebar item
  document.querySelectorAll('[id^="coord-vdiff-sb-"]').forEach(el => {
    el.style.background = 'transparent';
    el.style.borderLeftColor = 'transparent';
    el.dataset.active = '0';
  });
  const sbItem = document.getElementById(`coord-vdiff-sb-${idx}`);
  if (sbItem) {
    sbItem.style.background = 'var(--theme-longtail-3fb6e34e06)';
    sbItem.style.borderLeftColor = 'var(--theme-longtail-8e1a3019da)';
    sbItem.dataset.active = '1';
  }
}

function _coordVDiffJumpToSubtask(subtaskIdx) {
  const subtasksData = window._coordVDiffSubtasks || [];
  // Find matching file index
  const st = subtasksData[subtaskIdx];
  if (!st || !st.files || !st.files.length) {
    // Fallback: scroll to first file
    _coordVDiffScrollToFile(0);
    return;
  }
  const targetFiles = st.files;
  const fileIdx = _coordVDiffParsedFiles.findIndex(f => {
    const fp = f.to || f.from || '';
    return targetFiles.some(tf => fp === tf || fp.endsWith('/' + tf) || tf.endsWith('/' + fp));
  });
  _coordVDiffScrollToFile(fileIdx >= 0 ? fileIdx : 0);
}

function _closeVisualDiffOverlay() {
  const overlay = document.getElementById('coord-visual-diff-overlay');
  if (overlay) overlay.remove();
}

async function _coordModeRetryFailed() {
  const res = await fetch(`/coordinators/${_coordModeJobId}/retry-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (data.success) {
    showToast(`${data.retriedCount || 0} subtask${(data.retriedCount || 0) !== 1 ? 's' : ''} queued for retry`);
    setTimeout(() => _coordModeLoadAndRender(_coordModeJobId), 1500);
  } else {
    showToast(data.error || 'Retry failed');
  }
}

// ── Polling ─────────────────────────────────────────────────────────

function _coordModeStartPoll() {
  _coordModeStopPoll();
  _coordModePollTimer = setInterval(() => {
    if (document.hidden || !_coordModeActive || !_coordModeJobId) return;
    _coordModePollOnce();
  }, 3000);
}

function _coordModeStopPoll() {
  if (_coordModePollTimer) { clearInterval(_coordModePollTimer); _coordModePollTimer = null; }
}

async function _coordModePollOnce() {
  if (_coordModeMerging) return;
  const data = await safeFetch(`/coordinators/${_coordModeJobId}`);
  if (!data) return;

  const prevStatus = _coordModeData?.status;
  _coordModeData = data;

  if (data.status === 'cancelled' || data.status === 'failed') {
    _coordModeJobId = null;
    _coordModeData = null;
    _coordModeFindMostRecentJob();
    return;
  }

  if (prevStatus !== data.status) {
    _coordModeRender();
    _coordModeStartCliPoll();
    coordPanelRefresh();
    // Auto-exit coordinator mode when job reaches merged terminal state.
    if (data.status === 'merged') {
      setTimeout(() => exitCoordinatorMode(), 800);
    }
  } else if (['approved_gate1', 'executing', 'executing_starting', 'running'].includes(data.status)) {
    _coordModeRenderRunningUpdate(data);
    const activeId = _coordRunEnsureActiveSession(data);
    if (activeId && String(activeId) !== String(_coordModeCliStreamSubtaskId)) {
      _coordModeCliBuffer = '';
      _coordModeConnectCliStream(activeId);
    }
  }
}

function _coordModeRenderRunningUpdate(data) {
  const subtasks = data.subtasks || [];
  _coordRunEnsureActiveSession(data);
  const content = document.getElementById('coord-mode-content');
  if (content) {
    content.innerHTML = _coordModeRenderRunning(data);
    _coordRunAfterRender(data);
  }
}

// ── CLI Output Streaming (SSE) ─────────────────────────────────────

function _coordModeStartCliPoll() {
  _coordModeStopCliPoll();
  _coordModeCliBuffer = '';
  if (!_coordModeData || !['approved_gate1', 'executing', 'executing_starting', 'running'].includes(_coordModeData.status)) return;
  const activeId = _coordRunEnsureActiveSession(_coordModeData);
  if (!activeId) return;
  _coordRunSyncStreams(_coordModeData);
}

function _coordModeStopCliPoll() {
  if (_coordModeCliPollTimer) { clearInterval(_coordModeCliPollTimer); _coordModeCliPollTimer = null; }
  for (const key of _coordRunStreamEntries.keys()) _coordRunCloseStream(key);
  _coordModeCliEventSource = null;
  _coordModeCliStreamSubtaskId = null;
  _coordRunDisposeAllTerminals();
  _coordRunRawBuffers.clear();
}

function _coordModeConnectCliStream(subtaskId) {
  _coordModeCliStreamSubtaskId = subtaskId;
  _coordRunConnectStream(subtaskId);
  _coordModeCliBuffer = _coordRunRawBuffers.get(String(subtaskId)) || '';
  /* Keep the legacy fields above for callers that inspect active stream state. */
}

// ── Per-subtask CLI Output Toggles ──────────────────────────────────

const _coordSubtaskOutputOpen = new Set(); // subtask IDs with output panel expanded
const _coordSubtaskStreams = new Map();     // subtaskId → EventSource

function _coordToggleSubtaskOutput(subtaskId, coordId) {
  if (_coordSubtaskOutputOpen.has(subtaskId)) {
    _coordSubtaskOutputOpen.delete(subtaskId);
    const es = _coordSubtaskStreams.get(subtaskId);
    if (es) { es.close(); _coordSubtaskStreams.delete(subtaskId); }
    const panel = document.getElementById(`coord-subtask-out-${subtaskId}`);
    if (panel) panel.style.display = 'none';
    const btn = panel?.previousElementSibling?.querySelector('button');
    if (btn) btn.textContent = '▼ View Output';
  } else {
    _coordSubtaskOutputOpen.add(subtaskId);
    const panel = document.getElementById(`coord-subtask-out-${subtaskId}`);
    if (panel) panel.style.display = 'block';
    const btn = panel?.previousElementSibling?.querySelector('button');
    if (btn) btn.textContent = '▲ Hide Output';
    _coordConnectSubtaskStream(subtaskId, coordId);
  }
}

function _coordConnectSubtaskStream(subtaskId, coordId) {
  if (_coordSubtaskStreams.has(subtaskId)) return;
  const pre = document.getElementById(`coord-subtask-out-pre-${subtaskId}`);
  const es = new EventSource(`/coordinators/${coordId}/subtasks/${subtaskId}/stream`);
  _coordSubtaskStreams.set(subtaskId, es);
  let buf = '';
  es.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'snapshot') buf = _coordStripAnsi(msg.text || '');
      else if (msg.type === 'output') { buf += _coordStripAnsi(msg.text || ''); if (buf.length > 20 * 1024) buf = buf.slice(-20 * 1024); }
      else if (msg.type === 'done') { es.close(); _coordSubtaskStreams.delete(subtaskId); return; }
      if (pre) { pre.textContent = buf; pre.scrollTop = pre.scrollHeight; }
    } catch { /* ignore */ }
  };
  es.onerror = () => { es.close(); _coordSubtaskStreams.delete(subtaskId); };
}

async function coordSubtaskRespond(coordId, subtaskId, inputFieldId) {
  const input = document.getElementById(inputFieldId);
  const response = input?.value?.trim();
  if (!response) { showToast('Enter a response before sending.'); return; }
  const btn = input?.nextElementSibling;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/coordinators/${coordId}/subtasks/${subtaskId}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast(data.error || `Failed to send response (${res.status})`);
      if (btn) btn.disabled = false;
      return;
    }
    if (input) input.value = '';
    showToast('Response sent — subtask resuming…');
  } catch (e) {
    showToast(e?.message || 'Failed to send response');
    if (btn) btn.disabled = false;
  }
}

// ── Ambient Notification System ─────────────────────────────────────

let _coordModeKnownGateJobs = new Set();

function _coordModeCanonicalJobId(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const numeric = Number(raw);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? String(numeric) : raw;
}

function _coordModeElementIsVisible(element) {
  if (!element || element.hidden || element.getAttribute?.('aria-hidden') === 'true') return false;
  const inlineStyle = element.style || {};
  if (inlineStyle.display === 'none' || inlineStyle.visibility === 'hidden') return false;
  const computedStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(element)
    : null;
  if (computedStyle?.display === 'none' || computedStyle?.visibility === 'hidden' || computedStyle?.opacity === '0') return false;
  if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false;
  return true;
}

function _coordModeHasBlockingUi() {
  const selectors = [
    '#coord-overlay',
    '#coord-create-overlay',
    '#project-settings-modal-overlay',
    '#new-prompt-modal',
    '[role="dialog"][aria-modal="true"]',
  ];
  const seen = new Set();
  for (const selector of selectors) {
    const candidates = document.querySelectorAll?.(selector) || [];
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (_coordModeElementIsVisible(candidate)) return true;
    }
  }
  return false;
}

function _coordModeClearAttentionDot() {
  const dot = document.getElementById('coord-attn-dot');
  if (dot) dot.classList.remove('visible');
}

function _coordModeUpdateAttentionDot(jobs, forceVisible = false) {
  const dot = document.getElementById('coord-attn-dot');
  const btn = document.getElementById('coord-mode-btn-coord');
  if (!dot) return;
  if (jobs.length > 0 && (forceVisible || !(typeof _coordModeActive !== 'undefined' && _coordModeActive))) {
    const reason = jobs.some(c => c.status === 'pending_gate1') ? 'Plan review needed' : 'Ready to merge';
    dot.classList.add('visible');
    dot.style.background = COORD_CK.yellow;
    dot.title = reason;
    if (btn) btn.title = reason;
  } else {
    dot.classList.remove('visible');
    if (btn) btn.title = 'Split task into parallel subtasks';
  }
}

function _coordModeCheckForGateChanges(coordinators) {
  if (!Array.isArray(coordinators)) return;

  const gateJobs = coordinators.filter(c =>
    _coordModeNeedsAttention(c)
  );

  _coordModeUpdateAttentionDot(gateJobs);
  _coordModeSyncTabs();

  for (const job of gateJobs) {
    const jobKey = _coordModeCanonicalJobId(job.id);
    if (jobKey && !_coordModeKnownGateJobs.has(jobKey)) {
      _coordModeKnownGateJobs.add(jobKey);
      _coordModeShowSlideToast(job);
    }
  }

  const currentIds = new Set(gateJobs.map(c => _coordModeCanonicalJobId(c.id)).filter(Boolean));
  for (const id of _coordModeKnownGateJobs) {
    if (!currentIds.has(id)) _coordModeKnownGateJobs.delete(id);
  }
}

function _coordModeShowSlideToast() {
  const job = arguments[0];
  if (!job) return;
  if (_coordModeActive && _coordModeCanonicalJobId(_coordModeJobId) === _coordModeCanonicalJobId(job.id)) return;
  const toast = document.getElementById('coord-toast-slide');
  if (!toast) return;
  const C = COORD_CK;
  const reason = _coordModeAttentionReason(job);
  const title = job.title || 'Coordinator job';
  _coordModeToastJobId = job.id;
  if (_coordModeToastTimer) { clearTimeout(_coordModeToastTimer); _coordModeToastTimer = null; }
  toast.innerHTML = `<div style="position:fixed;right:22px;bottom:22px;width:348px;max-width:calc(100vw - 44px);background:${C.surface};border:1px solid ${C.border};border-radius:14px;box-shadow:${C.shadowCard};overflow:hidden;z-index:10000;font-family:${C.sans};color:${C.text}">
    <div style="height:3px;background:${C.amber}"></div>
    <div style="padding:14px 16px">
      <div style="display:flex;align-items:center;gap:9px">
        <span style="position:relative;width:9px;height:9px;flex-shrink:0">
          <span style="position:absolute;inset:0;border-radius:999px;background:${C.yellow}"></span>
          <span style="position:absolute;inset:-4px;border-radius:999px;border:2px solid ${C.yellow};animation:coord-attn-pulse 1.8s ease-in-out infinite"></span>
        </span>
        <span style="font-size:11px;font-weight:800;letter-spacing:0.5px;text-transform:uppercase;color:${C.amberHi}">${esc(reason)}</span>
        <div style="flex:1"></div>
        <span style="font-size:10.5px;color:${C.textDim};font-family:${C.mono}">now</span>
      </div>
      <div style="font-size:13px;color:${C.textHi};line-height:1.5;margin:9px 0 12px"><strong>${esc(title)}</strong> is ready for your review.</div>
      <div style="display:flex;align-items:center;gap:8px">
        <button onclick="_coordModeToastOpen(${JSON.stringify(job.id)})" style="display:inline-flex;align-items:center;gap:5px;border:0;background:${C.amber};color:${C.surface};box-shadow:${C.glow};border-radius:8px;padding:7px 11px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">${_coordGate1Icon('arrow_forward', 13, true)}Open</button>
        <button onclick="_coordModeToastDismiss()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid ${C.border};background:${C.surface};color:${C.text};box-shadow:${C.shadowSoft};border-radius:8px;padding:7px 11px;font-family:${C.sans};font-size:11.5px;font-weight:800;cursor:pointer">Later</button>
      </div>
    </div>
  </div>`;
  toast.style.display = 'block';
  toast.style.opacity = '0';
  toast.style.transform = 'translateY(12px)';
  toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  });
  _coordModeStartToastDismissTimer();
}

function _coordModeStartToastDismissTimer() {
  if (document.hidden || _coordModeToastJobId == null) return;
  if (_coordModeToastTimer) clearTimeout(_coordModeToastTimer);
  _coordModeToastTimer = setTimeout(_coordModeHideSlideToast, 12000);
}

function _coordModeHideSlideToast() {
  const toast = document.getElementById('coord-toast-slide');
  if (!toast) return;
  if (_coordModeToastTimer) { clearTimeout(_coordModeToastTimer); _coordModeToastTimer = null; }
  _coordModeToastJobId = null;
  toast.style.opacity = '0';
  toast.style.transform = 'translateY(12px)';
  setTimeout(() => {
    if (toast.style.opacity === '0') {
      toast.style.display = 'none';
      toast.innerHTML = '';
    }
  }, 190);
}

function _coordModeToastOpen(jobId) {
  _coordModeHideSlideToast();
  enterCoordinatorMode(jobId);
}

function _coordModeToastDismiss() {
  _coordModeToastJobId = null;
  _coordModeHideSlideToast();
}

function _coordModeHandlePlanReviewReady(evt) {
  const jobId = evt && (evt.coordinatorId ?? evt.id);
  const jobKey = _coordModeCanonicalJobId(jobId);
  if (!jobKey) return;
  const job = {
    id: jobId,
    queueRowId: evt.queueRowId ?? evt.queue_row_id ?? null,
    title: evt.title || evt.coordinatorTitle || evt.promptTitle || 'Coordinator job',
    project: evt.project || evt.slug || '',
    status: 'pending_gate1',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const existing = (_coordPanelData || []).find(c => _coordModeCanonicalJobId(c.id) === jobKey);
  if (!existing) {
    _coordPanelData = [job, ...(_coordPanelData || [])];
  } else {
    Object.assign(existing, job);
  }
  const firstReadyDelivery = !_coordModeHandledReadyJobs.has(jobKey);
  if (firstReadyDelivery) _coordModeHandledReadyJobs.add(jobKey);
  const sameJob = _coordModeCanonicalJobId(_coordModeJobId) === jobKey;
  const gateJobs = (_coordPanelData || []).filter(c => _coordModeNeedsAttention(c));
  let usedNotificationFallback = false;
  if (firstReadyDelivery && !sameJob) {
    if (!document.hidden && !_coordModeHasBlockingUi()) {
      enterCoordinatorMode(jobId);
    } else {
      usedNotificationFallback = true;
      _coordModeUpdateAttentionDot(gateJobs, true);
      _coordModeShowSlideToast(job);
    }
  }

  _coordModeKnownGateJobs.add(jobKey);
  if (!usedNotificationFallback) _coordModeUpdateAttentionDot(gateJobs);
  _coordModeSyncTabs();
  coordPanelRefresh();
}

document.addEventListener('visibilitychange', function _coordModeToastVisibilityHandler() {
  if (document.hidden) {
    if (_coordModeToastTimer) { clearTimeout(_coordModeToastTimer); _coordModeToastTimer = null; }
    return;
  }
  const toast = document.getElementById('coord-toast-slide');
  if (_coordModeToastJobId != null && toast && toast.style.display !== 'none' && toast.innerHTML) {
    _coordModeStartToastDismissTimer();
  }
});

// ESC key handler for Coordinator Mode
document.addEventListener('keydown', function _coordModeEscHandler(e) {
  if (e.key === 'Escape' && _coordModeActive) {
    if (document.getElementById('coord-overlay')) return;
    exitCoordinatorMode();
  }
});

// Ambient gate-check polling — slow safety net only (perf recovery Lane E).
// The server already broadcasts coordinator-ready/-done/-gate1-approved/
// -subtask-event/-qa-complete over SSE for exactly the transitions this poll
// detects, so 10s ambient polling was near-pure duplication.
let _coordAmbientTimer = null;
function _coordAmbientStart() {
  if (_coordAmbientTimer) return;
  _coordAmbientTimer = setInterval(async () => {
    if (document.hidden) return;
    const data = await safeFetch('/coordinators');
    if (data && Array.isArray(data)) {
      _coordModeCheckForGateChanges(data);
    }
  }, 120000);
}
// Auto-start ambient polling after page load
setTimeout(_coordAmbientStart, COORD_POLL_OFFSET_MS);


// ── Coordinator Creation Modal (#472) ────────────────────────────────────────

let _coordCreateState = null;

function _coordShowCreateModal() {
  const activeSlug = getActiveProject() || state.statuses?.[0]?.slug || '';
  // Pull defaults from project settings
  const ps = _getProjectSettings(activeSlug);
  const defaultMaxParallel = ps.coordinator_max_parallel ? Number(ps.coordinator_max_parallel) : 4;
  const defaultSharedContext = ps.coordinator_shared_context || '';
  _coordCreateState = {
    tab: 'manual',
    title: '',
    project: activeSlug,
    maxParallel: defaultMaxParallel,
    sharedContext: defaultSharedContext,
    subtasks: [
      { phase: 1, title: '', prompt: '' },
      { phase: 1, title: '', prompt: '' },
    ],
    // Auto-Decompose state (#473)
    autoTask: '',
    autoProject: activeSlug,
    autoMaxSubtasks: 5,
    autoLoading: false,
    autoError: '',
    autoPreview: null,
    autoEditTitle: '',
    autoEditShared: defaultSharedContext,
    autoEditSubtasks: [],
  };
  _coordRenderCreateModal();
}

function _coordRenderCreateModal() {
  let overlay = document.getElementById('coord-create-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'coord-create-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:9991;background:rgba(0,0,0,0.5);backdrop-filter:blur(4px)';
    overlay.addEventListener('click', e => { if (e.target === overlay) _coordCloseCreateModal(); });
    document.body.appendChild(overlay);
  }
  const s = _coordCreateState;
  const projects = state.statuses || [];
  const projectOptions = projects.map(p =>
    `<option value="${esc(p.slug)}" ${p.slug === s.project ? 'selected' : ''}>${esc(p.project || p.slug)}</option>`
  ).join('');
  const subtaskRows = s.subtasks.map((st, i) => `
    <div style="padding:8px 10px;border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:8px;display:flex;flex-direction:column;gap:6px;margin-bottom:6px">
      <div style="display:flex;align-items:center;gap:8px">
        <select onchange="_coordCreateUpdateSubtask(${i},'phase',this.value)"
          style="background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:11px;color:inherit;padding:2px 6px;cursor:pointer;outline:none;flex-shrink:0;width:82px">
          ${[1,2,3,4].map(p => `<option value="${p}" ${st.phase == p ? 'selected' : ''}>Phase ${p}</option>`).join('')}
        </select>
        <input type="text" id="coord-create-sub-title-${i}" value="${esc(st.title)}" placeholder="Subtask title *"
          oninput="_coordCreateUpdateSubtask(${i},'title',this.value)"
          style="flex:1;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:12px;color:inherit;padding:3px 7px;outline:none" />
        <button onclick="_coordCreateRemoveSubtask(${i})" ${s.subtasks.length <= 1 ? 'disabled' : ''}
          style="background:none;border:none;cursor:${s.subtasks.length <= 1 ? 'default' : 'pointer'};color:var(--theme-ink-variant-a40);padding:2px;flex-shrink:0;opacity:${s.subtasks.length <= 1 ? '0.25' : '0.7'}" title="Remove subtask">
          <span class="material-symbols-outlined" style="font-size:1rem">close</span>
        </button>
      </div>
      <textarea id="coord-create-sub-prompt-${i}" placeholder="Subtask prompt *"
        oninput="_coordCreateUpdateSubtask(${i},'prompt',this.value)"
        rows="3" style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:11px;color:inherit;padding:4px 7px;outline:none;resize:vertical;font-family:inherit;box-sizing:border-box">${esc(st.prompt)}</textarea>
    </div>`).join('');
  const canAddMore = s.subtasks.length < 8;
  overlay.innerHTML = `
    <div style="background:rgba(var(--md-surface-container-low),1);border-radius:16px;border:1px solid rgba(var(--md-outline-variant),0.3);box-shadow:0 20px 60px var(--theme-longtail-0729ae0e07);display:flex;flex-direction:column;width:600px;max-height:88vh;overflow:hidden">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--theme-longtail-f7955b5c83);flex-shrink:0">
        <div style="display:flex;align-items:center;gap:8px">
          <span class="material-symbols-outlined" style="font-size:1.1rem;color:var(--theme-longtail-8e1a3019da)">account_tree</span>
          <span style="font-size:13px;font-weight:700;color:rgba(var(--md-on-surface),1)">New Coordinator</span>
        </div>
        <button onclick="_coordCloseCreateModal()" style="background:none;border:none;cursor:pointer;color:var(--theme-ink-variant-a50);padding:2px">
          <span class="material-symbols-outlined" style="font-size:1.1rem">close</span>
        </button>
      </div>
      <div style="display:flex;border-bottom:1px solid var(--theme-longtail-f7955b5c83);flex-shrink:0">
        <button onclick="_coordCreateSetTab('manual')"
          style="padding:8px 18px;font-size:12px;font-weight:600;border:none;border-bottom:2px solid ${s.tab==='manual'?'var(--theme-longtail-8e1a3019da)':'transparent'};color:${s.tab==='manual'?'var(--theme-longtail-8e1a3019da)':'rgba(var(--md-on-surface-variant),0.5)'};background:transparent;cursor:pointer;transition:color 0.15s">
          Manual
        </button>
        <button onclick="_coordCreateSetTab('auto')"
          style="padding:8px 18px;font-size:12px;font-weight:600;border:none;border-bottom:2px solid ${s.tab==='auto'?'var(--theme-longtail-8e1a3019da)':'transparent'};color:${s.tab==='auto'?'var(--theme-longtail-8e1a3019da)':'rgba(var(--md-on-surface-variant),0.5)'};background:transparent;cursor:pointer;transition:color 0.15s">
          <span class="material-symbols-outlined" style="font-size:0.85rem;vertical-align:-2px">auto_awesome</span> Auto-Decompose
        </button>
      </div>
      <div style="flex:1;overflow-y:auto;padding:16px 18px" class="custom-scrollbar">
        ${s.tab === 'manual' ? `
          <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px">
            <div>
              <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:3px">Title *</label>
              <input type="text" id="coord-create-title" value="${esc(s.title)}" placeholder="Coordinator title"
                oninput="_coordCreateState.title=this.value;this.style.borderColor='rgba(219,194,176,0.25)';document.getElementById('coord-create-title-err').style.display='none'"
                style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:13px;color:inherit;padding:6px 10px;outline:none;box-sizing:border-box" />
              <span id="coord-create-title-err" style="display:none;font-size:11px;color:var(--theme-longtail-a293054a1e);margin-top:3px">Title is required</span>
            </div>
            <div style="display:flex;gap:10px">
              <div style="flex:1">
                <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:3px">Project</label>
                <select id="coord-create-project" onchange="_coordCreateState.project=this.value"
                  style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;color:inherit;padding:6px 8px;cursor:pointer;outline:none;box-sizing:border-box">
                  ${projectOptions}
                </select>
              </div>
              <div style="width:120px">
                <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:3px">Max Parallel</label>
                <input type="number" id="coord-create-maxpar" value="${s.maxParallel}" min="1" max="10"
                  oninput="_coordCreateState.maxParallel=parseInt(this.value)||4"
                  style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:13px;color:inherit;padding:6px 10px;outline:none;box-sizing:border-box" />
              </div>
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:3px">Shared Context <span style="font-weight:400;color:var(--theme-ink-variant-a40)">(optional)</span></label>
              <textarea id="coord-create-context" rows="2" placeholder="Context shared across all subtasks..."
                oninput="_coordCreateState.sharedContext=this.value"
                style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;color:inherit;padding:6px 10px;outline:none;resize:vertical;font-family:inherit;box-sizing:border-box">${esc(s.sharedContext)}</textarea>
            </div>
          </div>
          <div style="display:flex;align-items:center;margin-bottom:8px">
            <span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:var(--theme-ink-variant-a50)">Subtasks (${s.subtasks.length}/8)</span>
          </div>
          <div id="coord-create-subtasks-list">${subtaskRows}</div>
          <button onclick="_coordCreateAddSubtask()" ${canAddMore ? '' : 'disabled'}
            style="display:flex;align-items:center;gap:4px;background:none;border:1px dashed var(--theme-longtail-55c2aaea9f);border-radius:6px;color:var(--theme-ink-variant-a50);font-size:11px;padding:5px 12px;cursor:${canAddMore?'pointer':'default'};opacity:${canAddMore?'1':'0.4'};width:100%;justify-content:center;transition:background 0.15s"
            onmouseenter="if(${canAddMore})this.style.background='rgba(219,194,176,0.1)'" onmouseleave="this.style.background='none'">
            <span class="material-symbols-outlined" style="font-size:1rem">add</span> Add Subtask
          </button>
        ` : s.autoPreview ? _coordAutoPreviewHtml() : _coordAutoFormHtml()}
      </div>
      <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid var(--theme-longtail-f7955b5c83);flex-shrink:0">
        <span id="coord-create-submit-err" style="display:none;font-size:11px;color:var(--theme-longtail-a293054a1e);flex:1"></span>
        ${s.tab === 'auto' && s.autoPreview ? `
          <button onclick="_coordAutoBack()"
            style="background:none;border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;font-weight:600;color:var(--theme-ink-variant-a60);padding:6px 14px;cursor:pointer;display:flex;align-items:center;gap:4px;transition:background 0.15s"
            onmouseenter="this.style.background='rgba(219,194,176,0.1)'" onmouseleave="this.style.background='none'">
            <span class="material-symbols-outlined" style="font-size:0.85rem">arrow_back</span> Back
          </button>
          <button onclick="_coordAutoRegenerate()"
            style="background:none;border:1px solid var(--theme-longtail-5244f8075e);border-radius:6px;font-size:12px;font-weight:600;color:var(--theme-longtail-8e1a3019da);padding:6px 14px;cursor:pointer;display:flex;align-items:center;gap:4px;transition:background 0.15s"
            onmouseenter="this.style.background='rgba(99,102,241,0.08)'" onmouseleave="this.style.background='none'">
            <span class="material-symbols-outlined" style="font-size:0.85rem">refresh</span> Regenerate
          </button>
          <button onclick="_coordAutoCreate()" id="coord-create-submit-btn"
            style="background:var(--theme-longtail-8e1a3019da);border:none;border-radius:6px;font-size:12px;font-weight:700;color:var(--theme-longtail-528cef87d0);padding:6px 18px;cursor:pointer;display:flex;align-items:center;gap:4px;transition:opacity 0.15s"
            onmouseenter="this.style.opacity='0.85'" onmouseleave="this.style.opacity='1'">
            <span class="material-symbols-outlined" style="font-size:0.85rem">check_circle</span> Create &amp; Review
          </button>
        ` : `
        <button onclick="_coordCloseCreateModal()"
          style="background:none;border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;font-weight:600;color:var(--theme-ink-variant-a60);padding:6px 16px;cursor:pointer;transition:background 0.15s"
          onmouseenter="this.style.background='rgba(219,194,176,0.1)'" onmouseleave="this.style.background='none'">
          Cancel
        </button>
        ${s.tab === 'manual' ? `
        <button onclick="_coordCreateSubmit()" id="coord-create-submit-btn"
          style="background:var(--theme-longtail-8e1a3019da);border:none;border-radius:6px;font-size:12px;font-weight:700;color:var(--theme-longtail-528cef87d0);padding:6px 18px;cursor:pointer;transition:opacity 0.15s"
          onmouseenter="this.style.opacity='0.85'" onmouseleave="this.style.opacity='1'">
          Create &amp; Review
        </button>` : ''}
        `}
      </div>
    </div>`;
}

function _coordCreateSetTab(tab) {
  if (!_coordCreateState) return;
  _coordCreateState.tab = tab;
  _coordRenderCreateModal();
}

function _coordCreateUpdateSubtask(i, field, value) {
  if (!_coordCreateState || !_coordCreateState.subtasks[i]) return;
  _coordCreateState.subtasks[i][field] = field === 'phase' ? parseInt(value) : value;
  if (field === 'title') {
    const el = document.getElementById(`coord-create-sub-title-${i}`);
    if (el && value.trim()) el.style.borderColor = (globalThis.orbitThemeColor?.('--theme-longtail-cc8ce9ef60') ?? 'var(--theme-longtail-cc8ce9ef60)');
  } else if (field === 'prompt') {
    const el = document.getElementById(`coord-create-sub-prompt-${i}`);
    if (el && value.trim()) el.style.borderColor = (globalThis.orbitThemeColor?.('--theme-longtail-cc8ce9ef60') ?? 'var(--theme-longtail-cc8ce9ef60)');
  }
}

function _coordCreateAddSubtask() {
  if (!_coordCreateState || _coordCreateState.subtasks.length >= 8) return;
  const lastPhase = _coordCreateState.subtasks[_coordCreateState.subtasks.length - 1]?.phase || 1;
  _coordCreateState.subtasks.push({ phase: lastPhase, title: '', prompt: '' });
  _coordRenderCreateModal();
}

function _coordCreateRemoveSubtask(i) {
  if (!_coordCreateState || _coordCreateState.subtasks.length <= 1) return;
  _coordCreateState.subtasks.splice(i, 1);
  _coordRenderCreateModal();
}

function _coordCloseCreateModal() {
  const overlay = document.getElementById('coord-create-overlay');
  if (overlay) overlay.remove();
  _coordCreateState = null;
}

async function _coordCreateSubmit() {
  if (!_coordCreateState) return;
  const s = _coordCreateState;
  let hasError = false;

  const titleEl = document.getElementById('coord-create-title');
  const titleErrEl = document.getElementById('coord-create-title-err');
  if (!s.title.trim()) {
    if (titleErrEl) titleErrEl.style.display = 'block';
    if (titleEl) titleEl.style.borderColor = 'var(--theme-longtail-a293054a1e)';
    hasError = true;
  }

  const mp = parseInt(s.maxParallel) || 4;
  if (mp < 1 || mp > 10) {
    const el = document.getElementById('coord-create-maxpar');
    if (el) el.style.borderColor = 'var(--theme-longtail-a293054a1e)';
    hasError = true;
  }

  for (let i = 0; i < s.subtasks.length; i++) {
    const st = s.subtasks[i];
    if (!st.title.trim()) {
      const el = document.getElementById(`coord-create-sub-title-${i}`);
      if (el) el.style.borderColor = (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? 'var(--theme-longtail-a293054a1e)');
      hasError = true;
    }
    if (!st.prompt.trim()) {
      const el = document.getElementById(`coord-create-sub-prompt-${i}`);
      if (el) el.style.borderColor = (globalThis.orbitThemeColor?.('--theme-longtail-a293054a1e') ?? 'var(--theme-longtail-a293054a1e)');
      hasError = true;
    }
  }

  if (hasError) return;

  const submitBtn = document.getElementById('coord-create-submit-btn');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating\u2026'; }

  try {
    const res = await fetch('/coordinators/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: s.project,
        title: s.title.trim(),
        maxParallel: mp,
        sharedContext: s.sharedContext.trim(),
        subtasks: s.subtasks.map(st => ({
          title: st.title.trim(),
          prompt: st.prompt.trim(),
          phase: st.phase,
        })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.coordinatorId) {
      const newId = data.coordinatorId;
      _coordCloseCreateModal();
      showToast(`Coordinator #${newId} created — review the plan before it starts`, 'success');
      await rpPipelineRefresh();
      setTimeout(() => {
        const card = document.getElementById(`rp-coord-card-${newId}`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          card.style.transition = 'outline 0.3s, box-shadow 0.3s';
          card.style.outline = '2px solid #6366f1';
          card.style.boxShadow = '0 0 12px rgba(99,102,241,0.4)';
          setTimeout(() => { card.style.outline = ''; card.style.boxShadow = ''; }, 2000);
        }
      }, 200);
    } else {
      const errEl = document.getElementById('coord-create-submit-err');
      if (errEl) { errEl.textContent = data.error || 'Creation failed'; errEl.style.display = 'block'; }
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create & Review'; }
    }
  } catch {
    const errEl = document.getElementById('coord-create-submit-err');
    if (errEl) { errEl.textContent = 'Network error'; errEl.style.display = 'block'; }
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create & Review'; }
  }
}

// ── Auto-Decompose helpers (#473) ─────────────────────────────────────────────

function _coordAutoFormHtml() {
  const s = _coordCreateState;
  const projects = state.statuses || [];
  const projOpts = projects.map(p =>
    `<option value="${esc(p.slug)}" ${p.slug === s.autoProject ? 'selected' : ''}>${esc(p.project || p.slug)}</option>`
  ).join('');
  return `<div style="display:flex;flex-direction:column;gap:12px">
    <div>
      <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:4px">Task Description *</label>
      <textarea id="coord-auto-task" rows="5" placeholder="Describe the task to decompose into parallel subtasks… (min 20 chars)"
        oninput="_coordCreateState.autoTask=this.value;_coordAutoClearErr()"
        style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;color:inherit;padding:7px 10px;outline:none;resize:vertical;font-family:inherit;box-sizing:border-box">${esc(s.autoTask)}</textarea>
      ${s.autoError ? `<p id="coord-auto-err" style="font-size:11px;color:var(--theme-longtail-a293054a1e);margin:4px 0 0;display:flex;align-items:center;gap:3px"><span class="material-symbols-outlined" style="font-size:0.85rem">error</span>${esc(s.autoError)}</p>` : ''}
    </div>
    <div style="display:flex;gap:10px;align-items:flex-end">
      <div style="flex:1">
        <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:4px">Project</label>
        <select id="coord-auto-project" onchange="_coordCreateState.autoProject=this.value"
          style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:12px;color:inherit;padding:6px 8px;cursor:pointer;outline:none;box-sizing:border-box">
          ${projOpts}
        </select>
      </div>
      <div style="width:130px">
        <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:4px">Max Subtasks</label>
        <input type="number" id="coord-auto-maxst" value="${s.autoMaxSubtasks}" min="2" max="8"
          oninput="_coordCreateState.autoMaxSubtasks=Math.min(8,Math.max(2,parseInt(this.value)||5))"
          style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:13px;color:inherit;padding:6px 10px;outline:none;box-sizing:border-box;text-align:center" />
      </div>
    </div>
    <button onclick="_coordAutoGenerate()" ${s.autoLoading ? 'disabled' : ''}
      style="width:100%;background:${s.autoLoading?'var(--theme-longtail-d3979015dd)':'var(--theme-longtail-8e1a3019da)'};border:none;border-radius:6px;font-size:12px;font-weight:700;color:var(--theme-longtail-528cef87d0);padding:8px 18px;cursor:${s.autoLoading?'default':'pointer'};display:flex;align-items:center;justify-content:center;gap:6px;transition:opacity 0.15s"
      onmouseenter="if(!${s.autoLoading})this.style.opacity='0.85'" onmouseleave="this.style.opacity='1'">
      ${s.autoLoading
        ? `<span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Generating plan with Sonnet…`
        : `<span class="material-symbols-outlined" style="font-size:1rem">auto_awesome</span> Generate Plan`}
    </button>
  </div>`;
}

function _coordAutoClearErr() {
  const el = document.getElementById('coord-auto-err');
  if (el) el.remove();
  if (_coordCreateState) _coordCreateState.autoError = '';
}

async function _coordAutoGenerate() {
  const s = _coordCreateState;
  if (!s) return;
  const ta = document.getElementById('coord-auto-task');
  if (ta) s.autoTask = ta.value;
  const pSel = document.getElementById('coord-auto-project');
  if (pSel) s.autoProject = pSel.value;
  const mxEl = document.getElementById('coord-auto-maxst');
  if (mxEl) s.autoMaxSubtasks = Math.min(8, Math.max(2, parseInt(mxEl.value) || 5));

  // Client-side validation (no API call on fail)
  if (!s.autoTask.trim()) { s.autoError = 'Task description is required.'; _coordRenderCreateModal(); return; }
  if (s.autoTask.trim().length < 20) { s.autoError = 'Task must be at least 20 characters.'; _coordRenderCreateModal(); return; }

  s.autoLoading = true; s.autoError = ''; _coordRenderCreateModal();

  try {
    const res = await fetch('/coordinators/decompose-preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: s.autoTask.trim(), project: s.autoProject, max_subtasks: s.autoMaxSubtasks }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      s.autoLoading = false;
      s.autoError = `Generation failed: ${data.error || res.statusText}`;
      _coordRenderCreateModal();
      return;
    }
    s.autoLoading = false;
    s.autoPreview = data;
    s.autoEditTitle = data.coordinator_title || s.autoTask.trim().slice(0, 80);
    s.autoEditShared = data.shared_context || '';
    s.autoEditSubtasks = (data.subtasks || []).map(st => ({ title: st.title, prompt: st.prompt, phase: st.phase }));
    _coordRenderCreateModal();
  } catch (err) {
    s.autoLoading = false;
    s.autoError = `Generation failed: ${err.message}`;
    _coordRenderCreateModal();
  }
}

function _coordAutoPreviewHtml() {
  const s = _coordCreateState;
  const origSubtasks = s.autoPreview?.subtasks || [];

  // Filter warnings: hide if all affected subtasks have been removed
  const activeWarnings = (s.autoPreview?.warnings || []).filter(w => {
    if (!w.subtasks || !w.subtasks.length) return true;
    return w.subtasks.some(origIdx => {
      const origSt = origSubtasks[origIdx];
      return origSt && s.autoEditSubtasks.some(es => es.title === origSt.title);
    });
  });

  // Group by phase
  const phases = {};
  s.autoEditSubtasks.forEach((st, i) => {
    const ph = Math.max(1, st.phase || 1);
    (phases[ph] = phases[ph] || []).push({ st, i });
  });
  const sortedPhases = Object.keys(phases).map(Number).sort((a, b) => a - b);

  const phaseHtml = sortedPhases.map(ph => `
    <div style="margin-bottom:12px">
      <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--theme-ink-variant-a45);margin-bottom:6px">Phase ${ph}</div>
      ${phases[ph].map(({ st, i }) => `
        <div style="border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:8px;padding:8px 10px;margin-bottom:6px;display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;align-items:center;gap:6px">
            <input type="text" value="${esc(st.title)}" placeholder="Subtask title"
              oninput="_coordAutoEditSt(${i},'title',this.value)"
              style="flex:1;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:12px;font-weight:600;color:inherit;padding:3px 7px;outline:none">
            <select onchange="_coordAutoEditSt(${i},'phase',parseInt(this.value))"
              style="background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:11px;color:inherit;padding:2px 6px;cursor:pointer;outline:none;width:82px;flex-shrink:0">
              ${[1,2,3,4].map(p=>`<option value="${p}"${st.phase===p?' selected':''}>Phase ${p}</option>`).join('')}
            </select>
            <button onclick="_coordAutoRemoveSt(${i})" title="Remove subtask"
              style="background:none;border:none;cursor:pointer;color:var(--theme-ink-variant-a40);padding:2px;flex-shrink:0"
              onmouseenter="this.style.color='#ef4444'" onmouseleave="this.style.color='rgba(var(--md-on-surface-variant),0.4)'">
              <span class="material-symbols-outlined" style="font-size:1rem">close</span>
            </button>
          </div>
          <textarea placeholder="Prompt for this subtask…" oninput="_coordAutoEditSt(${i},'prompt',this.value)"
            rows="3" style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-cc8ce9ef60);border-radius:4px;font-size:11px;color:rgba(var(--md-on-surface-variant),0.8);padding:4px 7px;outline:none;resize:vertical;font-family:inherit;box-sizing:border-box">${esc(st.prompt)}</textarea>
        </div>`).join('')}
    </div>`).join('');

  const warnHtml = activeWarnings.length ? `
    <div id="coord-auto-warnings" style="border:1px solid var(--theme-longtail-3b37fb7edb);border-radius:8px;background:var(--theme-longtail-5ac6afe7fb);padding:10px 12px;margin-bottom:8px">
      <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--theme-longtail-2dd8119032);margin-bottom:6px">Notices</div>
      ${activeWarnings.map(w=>`<div style="display:flex;align-items:flex-start;gap:5px;font-size:11px;color:var(--theme-longtail-2dd8119032);margin-bottom:3px">
        <span class="material-symbols-outlined" style="font-size:0.85rem;margin-top:1px;flex-shrink:0">info</span>
        <span>${esc(w.message)}</span></div>`).join('')}
    </div>` : '';

  return `<div style="display:flex;flex-direction:column;gap:10px">
    <div>
      <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:4px">Coordinator Title</label>
      <input type="text" id="coord-auto-edit-title" value="${esc(s.autoEditTitle)}"
        oninput="_coordCreateState.autoEditTitle=this.value"
        style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:13px;color:inherit;padding:6px 10px;outline:none;box-sizing:border-box">
    </div>
    ${s.autoEditShared.trim() ? `<div>
      <label style="font-size:11px;font-weight:600;color:var(--theme-ink-variant-a60);display:block;margin-bottom:4px">Shared Context</label>
      <textarea id="coord-auto-edit-shared" rows="2" oninput="_coordCreateState.autoEditShared=this.value"
        style="width:100%;background:rgba(var(--md-surface-container),1);border:1px solid var(--theme-longtail-1d02bd95d9);border-radius:6px;font-size:11px;color:rgba(var(--md-on-surface-variant),0.8);padding:6px 10px;outline:none;resize:vertical;font-family:inherit;box-sizing:border-box">${esc(s.autoEditShared)}</textarea>
    </div>` : ''}
    <div>${phaseHtml}</div>
    <button onclick="_coordAutoAddSt()"
      style="display:flex;align-items:center;gap:4px;background:none;border:1px dashed var(--theme-longtail-55c2aaea9f);border-radius:6px;color:var(--theme-ink-variant-a50);font-size:11px;padding:5px 12px;cursor:pointer;width:100%;justify-content:center;transition:background 0.15s"
      onmouseenter="this.style.background='rgba(219,194,176,0.1)'" onmouseleave="this.style.background='none'">
      <span class="material-symbols-outlined" style="font-size:1rem">add</span> Add Subtask
    </button>
    ${warnHtml}
  </div>`;
}

function _coordAutoEditSt(idx, field, val) {
  if (!_coordCreateState?.autoEditSubtasks[idx]) return;
  _coordCreateState.autoEditSubtasks[idx][field] = val;
  if (field === 'phase') {
    // Re-render to move subtask to correct phase group
    _coordRenderCreateModal();
  } else {
    // Live-update warnings without re-render (avoids losing textarea focus)
    const s = _coordCreateState;
    const origSubtasks = s.autoPreview?.subtasks || [];
    const anyActive = (s.autoPreview?.warnings || []).some(w => {
      if (!w.subtasks || !w.subtasks.length) return true;
      return w.subtasks.some(origIdx => {
        const origSt = origSubtasks[origIdx];
        return origSt && s.autoEditSubtasks.some(es => es.title === origSt.title);
      });
    });
    const warnEl = document.getElementById('coord-auto-warnings');
    if (warnEl) warnEl.style.display = anyActive ? '' : 'none';
  }
}

function _coordAutoRemoveSt(idx) {
  if (!_coordCreateState || _coordCreateState.autoEditSubtasks.length <= 1) return;
  _coordCreateState.autoEditSubtasks.splice(idx, 1);
  _coordRenderCreateModal();
}

function _coordAutoAddSt() {
  if (!_coordCreateState) return;
  _coordCreateState.autoEditSubtasks.push({ title: '', prompt: '', phase: 1 });
  _coordRenderCreateModal();
}

function _coordAutoBack() {
  if (!_coordCreateState) return;
  _coordCreateState.autoPreview = null;
  _coordCreateState.autoLoading = false;
  _coordCreateState.autoError = '';
  _coordRenderCreateModal();
}

function _coordAutoRegenerate() {
  if (!_coordCreateState) return;
  if (!confirm('Discard edits and regenerate?')) return;
  _coordCreateState.autoPreview = null;
  _coordCreateState.autoEditSubtasks = [];
  _coordCreateState.autoEditTitle = '';
  _coordCreateState.autoEditShared = '';
  _coordAutoGenerate();
}

async function _coordAutoCreate() {
  const s = _coordCreateState;
  if (!s) return;

  // Sync DOM values that may have been typed without blur
  const titleEl = document.getElementById('coord-auto-edit-title');
  if (titleEl) s.autoEditTitle = titleEl.value;
  const sharedEl = document.getElementById('coord-auto-edit-shared');
  if (sharedEl) s.autoEditShared = sharedEl.value;

  const errEl = document.getElementById('coord-create-submit-err');
  if (!s.autoEditTitle.trim()) {
    if (errEl) { errEl.textContent = 'Coordinator title is required'; errEl.style.display = 'block'; }
    return;
  }
  if (!s.autoEditSubtasks.length) {
    if (errEl) { errEl.textContent = 'At least one subtask is required'; errEl.style.display = 'block'; }
    return;
  }

  const submitBtn = document.getElementById('coord-create-submit-btn');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating\u2026'; }

  try {
    const res = await fetch('/coordinators/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: s.autoProject,
        title: s.autoEditTitle.trim(),
        maxParallel: 4,
        sharedContext: s.autoEditShared.trim(),
        subtasks: s.autoEditSubtasks.map(st => ({
          title: st.title.trim(),
          prompt: st.prompt.trim(),
          phase: Math.max(1, st.phase || 1),
        })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.coordinatorId) {
      const newId = data.coordinatorId;
      _coordCloseCreateModal();
      showToast(`Coordinator #${newId} created — review the plan before it starts`, 'success');
      await rpPipelineRefresh();
      setTimeout(() => {
        const card = document.getElementById(`rp-coord-card-${newId}`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          card.style.transition = 'outline 0.3s, box-shadow 0.3s';
          card.style.outline = '2px solid #6366f1';
          card.style.boxShadow = '0 0 12px rgba(99,102,241,0.4)';
          setTimeout(() => { card.style.outline = ''; card.style.boxShadow = ''; }, 2000);
        }
      }, 200);
    } else {
      if (errEl) { errEl.textContent = data.error || 'Creation failed'; errEl.style.display = 'block'; }
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create & Review'; }
    }
  } catch {
    if (errEl) { errEl.textContent = 'Network error'; errEl.style.display = 'block'; }
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create & Review'; }
  }
}

// ── End Coordinator Creation Modal ───────────────────────────────────────────
