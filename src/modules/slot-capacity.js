// Project dependency-slot capacity strip + read-only Slot Inspector (#6507).
// Classic <script> — shares dashboard.html scope. Capacity is loaded from
// /api/projects/:slug/slot-capacity. Do not derive capacity from visible Running
// cards; occupancy.runningCardsAreNotCapacity is the authoritative reminder.

(function orbitSlotCapacityModule(global) {
  const CACHE = new Map();
  // A failed refresh may leave the last successful payload in memory for
  // diagnostics, but it is no longer authoritative for queue-card copy.
  const EXPIRED_SLUGS = new Set();
  const INFLIGHT = new Map();
  const PAINTED_REVISIONS = new Map();
  const PENDING_SSE_SLUGS = new Set();
  const POLL_MS = 4000;
  let pollTimer = null;
  let bound = false;
  let sseFlushQueued = false;
  let openInspector = { slug: null, slotId: null, winId: null, revision: null };

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function stateClass(state) {
    return ({
      available: 'is-available',
      reclaimed: 'is-reclaimed',
      provisioning: 'is-provisioning',
      preparing: 'is-provisioning',
      rebuilding: 'is-provisioning',
      native_verifying: 'is-provisioning',
      unavailable: 'is-blocked',
      running: 'is-running',
      'held-for-retry': 'is-retry',
      finalizing: 'is-finalizing',
      'cleanup-pending': 'is-cleanup',
      blocked: 'is-blocked',
      stale: 'is-stale',
    })[state] || 'is-blocked';
  }

  // The projection owns the status vocabulary. Older payloads without the
  // derived fields fall back to their state name, but renderers never invent
  // a second set of labels or attention words.
  function slotStatus(slot) {
    const state = String(slot?.displayState || '').trim().toLowerCase();
    const fallbackLabel = state === 'blocked'
      ? 'BLOCKED'
      : state === 'stale'
        ? 'unavailable'
        : state === 'cleanup-pending'
          ? 'cleaning up'
          : state === 'native_verifying'
            ? 'native verify'
            : state === 'reclaimed'
              ? 'Not needed yet'
            : state.replace(/[-_]+/g, ' ');
    return {
      key: String(slot?.statusKey || (['stale', 'blocked'].includes(state) ? 'unavailable' : state || 'unavailable')),
      label: String(slot?.statusLabel || fallbackLabel || 'unavailable'),
      inProgress: slot?.statusInProgress === true
        || ['provisioning', 'preparing', 'rebuilding', 'native_verifying', 'held-for-retry', 'finalizing', 'cleanup-pending'].includes(state),
      needsAttention: slot?.statusNeedsAttention === true
        || (['unavailable', 'blocked'].includes(state) && slot?.repairClaimed !== true),
    };
  }

  // The toolbar summary is a pool inventory, so it counts the pool row's own
  // state. displayState intentionally blends queue, lifecycle and process
  // evidence for the inspector; using it here can turn an owned slot with a
  // stale PID observation into "unavailable" even though the pool has no such
  // row.
  function poolStatus(slot) {
    const state = String(slot?.poolState || '').trim().toLowerCase();
    if (!state) return slotStatus(slot);
    const displayState = state === 'missing' ? 'reclaimed' : state;
    const label = displayState === 'blocked'
      ? 'BLOCKED'
      : displayState === 'cleanup-pending'
        ? 'cleaning up'
        : displayState === 'native_verifying'
          ? 'native verify'
          : displayState === 'reclaimed'
            ? 'Not needed yet'
          : displayState.replace(/[-_]+/g, ' ');
    return {
      key: displayState,
      label,
      inProgress: ['owned', 'provisioning', 'preparing', 'rebuilding', 'native_verifying', 'finalizing', 'cleanup-pending'].includes(displayState),
      needsAttention: ['unavailable', 'blocked', 'stale'].includes(displayState) && slot?.repairClaimed !== true,
    };
  }

  function visibleSlugs() {
    const slugs = new Set();
    document.querySelectorAll('[data-pw-slot-capacity]').forEach((el) => {
      const slug = el.getAttribute('data-pw-slot-capacity');
      if (slug) slugs.add(slug);
    });
    if (openInspector.slug) slugs.add(openInspector.slug);
    return [...slugs];
  }

  async function fetchCapacity(slug) {
    if (!slug) return null;
    // Explicit refreshes must still share this per-slug single flight instead of
    // turning duplicate alias events into duplicate HTTP requests.
    if (INFLIGHT.has(slug)) return INFLIGHT.get(slug);
    const request = (async () => {
      const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/slot-capacity`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      return data;
    })().finally(() => { if (INFLIGHT.get(slug)) INFLIGHT.delete(slug); });
    INFLIGHT.set(slug, request);
    return request;
  }

  function ownershipForQueueRow(queueRowId) {
    const id = Number(queueRowId);
    if (!Number.isInteger(id) || id <= 0) return null;
    for (const [slug, projection] of CACHE.entries()) {
      if (EXPIRED_SLUGS.has(slug)) continue;
      for (const slot of projection.slots || []) {
        if (slot.currentOwner?.queueRowId === id && slot.currentForOwner) return { ...slot, ownership: 'current' };
      }
    }
    for (const [slug, projection] of CACHE.entries()) {
      if (EXPIRED_SLUGS.has(slug)) continue;
      for (const slot of projection.slots || []) {
        if (slot.recentlyReleasedQueueRowId === id) return { ...slot, ownership: 'released' };
      }
    }
    return null;
  }

  function metadataObject(item) {
    const value = item?.metadata;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function retryDeadline(item, launchRetry) {
    const candidate = item?.nextRecheckAt
      ?? item?.next_recheck_at
      ?? launchRetry.nextRecheckAt
      ?? launchRetry.next_recheck_at;
    const parsed = Date.parse(String(candidate || ''));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  // Queue cards speak about the row first. Slot/launch tokens remain useful
  // diagnostics, but they never become the primary copy for a known wait.
  function canPresentLaunchWait(item) {
    // Retry history and the independently refreshed slot cache cannot override
    // execution or terminal state. A new attempt must enter a queue state first.
    return [
      'pending', 'queued', 'pending_confirmation', 'pending_approval', 'pending_review',
      'staged', 'staged-approved', 'waiting', 'deferred', 'retrying',
    ].includes(String(item?.status || '').trim().toLowerCase());
  }

  function waitPresentation(item) {
    if (!canPresentLaunchWait(item)) return null;
    const metadata = metadataObject(item);
    const launchDeferral = metadata.launchDeferral || metadata.launch_deferral || {};
    const launchRetry = metadata.launchRetry || metadata.launch_retry || {};
    const preLaunchHold = metadata.preLaunchHold || metadata.pre_launch_hold || {};
    const status = String(item?.status || '').trim().toLowerCase();
    const stage = String(item?.launchStage ?? item?.launch_stage ?? launchRetry.failureStage ?? '').trim();
    const launchState = String(item?.launchState ?? item?.launch_state ?? launchRetry.state ?? '').trim();
    const gate = String(launchDeferral.gate ?? launchRetry.failureStage ?? preLaunchHold.reason ?? '').trim();
    const explicitReason = String(
      item?.launchStageReason
      ?? item?.launch_stage_reason
      ?? launchDeferral.reason
      ?? launchRetry.failureReason
      ?? preLaunchHold.message
      ?? '',
    ).trim();
    const eventLoopHoldMs = Number(item?.launchStageEventLoopHoldMs ?? item?.launch_stage_event_loop_hold_ms);
    const waitSignal = status === 'waiting'
      || status === 'deferred'
      || status === 'retrying'
      || /(?:wait|defer|retry|reconcil|hold)/i.test(`${stage} ${launchState} ${gate} ${explicitReason}`)
      || launchDeferral.count != null
      || launchRetry.state === 'scheduled';
    if (!waitSignal) return null;

    const preLaunchReason = String(preLaunchHold.reason || '').trim();
    const rawReason = preLaunchReason && explicitReason && preLaunchReason !== explicitReason
      ? `${preLaunchReason}: ${explicitReason}`
      : (explicitReason || stage || gate || launchState || 'reason unavailable');
    const nextAttemptAt = status === 'retrying' ? retryDeadline(item, launchRetry) : null;
    const classifier = `${stage} ${launchState} ${gate} ${rawReason}`.toLowerCase();
    let statusLabel;
    if (/cleanup[-_\s]?pending|stale[-_\s]?ownership|dependency[-_\s]?recovery/.test(classifier)) {
      statusLabel = 'Waiting to relaunch — cleaning up the previous attempt';
    } else if (/git[-_\s]?lane|active[-_\s]?pre[-_\s]?pull/.test(classifier)) {
      statusLabel = "Waiting for the project's git lane";
    } else if (/event-loop-pressure|deferred-io-aged|heavy-launch-capacity|pty-broker-unavailable|under\s+load/.test(classifier)) {
      statusLabel = 'Deferred under load — retries automatically';
    } else if (/capacity[_-\s]?wait|no[_-\s]?execution[_-\s]?slot|no\s+free\s+slot|live-project-capacity/.test(classifier)) {
      statusLabel = 'Waiting for a free slot';
    } else if (/active[_-\s]?overlap|parallel[_-\s]?(?:overlap|unknown)|blast-radius|hard[_-\s]?lock|overlapping\s+(?:running\s+)?prompt|file\s+in\s+use/.test(classifier)) {
      statusLabel = 'Waiting for overlapping work to finish';
    } else if (/agent-harness|runner[-_\s]?preflight|coding\s+agent/.test(classifier)) {
      statusLabel = 'Waiting for the coding agent — retries automatically';
    } else if (/pre[-_\s]?pull[-_\s]?failed|unfinished\s+file\s+conflicts/.test(classifier)) {
      statusLabel = 'Waiting for repository cleanup — review files, then re-scan';
    } else if (/repository-quarantine|merge-marker-scan|merge\s+markers|worktree\s+quarantined/.test(classifier)) {
      statusLabel = 'Waiting for repository cleanup — retries automatically';
    } else if (/broker[-_\s]?reconciliation/.test(classifier)) {
      statusLabel = 'Waiting for launch recovery — retries automatically';
    } else {
      statusLabel = `Waiting — ${rawReason}`;
    }

    const holdDetail = Number.isFinite(eventLoopHoldMs) && eventLoopHoldMs >= 0
      ? ` Max observed event-loop delay: ${eventLoopHoldMs.toFixed(3)}ms.`
      : '';
    const technicalDetail = nextAttemptAt
      ? `Previous launch failed: ${rawReason}. Next attempt due: ${nextAttemptAt}${holdDetail}`
      : `Technical reason: ${rawReason}${holdDetail ? `.${holdDetail}` : ''}`;
    if (nextAttemptAt) statusLabel = `Retrying launch — next attempt at ${nextAttemptAt}`;
    return {
      statusLabel,
      subtitle: technicalDetail,
      detail: technicalDetail,
      tooltip: technicalDetail,
      rawReason,
      nextAttemptAt,
      isWait: true,
    };
  }

  function cardBadgeHtml(item) {
    const slot = ownershipForQueueRow(item?.queueRowId ?? item?.queue_row_id);
    if (!slot) return '';
    const title = slot.ownership === 'released'
      ? `Dependency slot S${slot.slotId} · released from this prompt`
      : `Dependency slot S${slot.slotId} · open the Slots summary for its condition`;
    return `<span class="rp-slot-badge" title="${esc(title)}" data-rp-slot-badge="${esc(String(slot.slotId))}">Slot S${esc(String(slot.slotId))}</span>`;
  }

  function promptOwnerPid(item) {
    const raw = item?.ownerPid ?? item?.owner_pid ?? item?.liveProcess?.pid ?? item?.live_process?.pid;
    const pid = Number(raw);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }

  function cardContextForSlot(item, slot) {
    if (!slot || slot.ownership !== 'current') return '';
    const reason = String(slot.blockingReason || '').trim();
    if (!/^terminated process\b/i.test(reason)) return '';
    const rowOwnerPid = promptOwnerPid(item);
    const terminatedPid = Number(slot.agentProcess?.pid);
    if (!rowOwnerPid || !Number.isSafeInteger(terminatedPid) || rowOwnerPid !== terminatedPid) return '';
    return `<p class="rp-slot-context" data-rp-slot-context>Slot S${esc(String(slot.slotId))} · ${esc(reason)}</p>`;
  }

  function cardContextHtml(item) {
    const slot = ownershipForQueueRow(item?.queueRowId ?? item?.queue_row_id);
    return cardContextForSlot(item, slot);
  }

  // Short, fixed-width state words. The strip answers "can something launch, and
  // is anything needing attention" at a glance; it is not the place for a diagnostic
  // sentence. The full server text stays on hover and in the slot inspector.
  // Above this, labelled cells stop fitting the toolbar. Link mode defaults to
  // 12 run worktrees, so this is a normal configuration, not an edge case.
  const LABELLED_CELL_LIMIT = 5;

  function renderStrip(el, projection) {
    if (!el) return;
    const slug = el.getAttribute('data-pw-slot-capacity');
    const selectedSlot = openInspector.slug === slug ? String(openInspector.slotId ?? '') : '';
    const paintKey = `${projection?.revision || 'none'}:${selectedSlot}`;
    if (el.dataset?.slotCapacityPaint === paintKey) return;
    if (!projection || !projection.visible || !(projection.slots || []).length) {
      el.hidden = true;
      el.innerHTML = '';
      if (el.dataset) el.dataset.slotCapacityPaint = paintKey;
      return;
    }
    el.hidden = false;
    const slots = projection.slots;
    // Slot count is operator-configurable and NOT small. Pool mode caps at
    // DEPENDENCY_POOL_SIZE (3), but link mode's maxWorktrees has no upper bound
    // and DEFAULTS to 12. Labelled cells past this threshold reintroduce exactly
    // the horizontal scrollbar they replaced, so beyond it the strip degrades to
    // a shrinkable meter: colour carries state, the count and stuck badge carry
    // the meaning, and hover still carries the full sentence.
    const compact = slots.length > LABELLED_CELL_LIMIT;
    const cells = slots.map((slot) => {
      const selected = openInspector.slug === slug && Number(openInspector.slotId) === Number(slot.slotId);
      const classes = `pw-slot-cell ${stateClass(slot.displayState)}${compact ? ' is-compact' : ''}${selected ? ' is-selected' : ''}`;
      const tooltip = slot.tooltip || slot.stripSegment;
      const ariaLabel = tooltip === slot.stripSegment ? slot.stripSegment : `${slot.stripSegment}. ${tooltip}`;
      const attrs = `data-slot-id="${esc(String(slot.slotId))}" title="${esc(tooltip)}" aria-label="${esc(ariaLabel)}"`;
      if (compact) {
        return `<button type="button" class="${classes}" ${attrs}><span class="pw-slot-cell-id">${esc(String(slot.slotId))}</span></button>`;
      }
      // Owner identity earns its space; a reason sentence does not.
      const owner = slot.currentOwner?.text || '';
      const detail = slot.displayState === 'held-for-retry'
        ? `${slotStatus(slot).label}${owner ? ` · ${owner}` : ''}`
        : (owner || slotStatus(slot).label);
      return `<button type="button" class="${classes}" ${attrs}><span class="pw-slot-cell-id">S${esc(String(slot.slotId))}</span><span class="pw-slot-cell-detail">${esc(detail)}</span></button>`;
    }).join('');

    // occupancy is server-authoritative capacity. The old strip never showed it,
    // so the one number an operator actually wants — can anything start — was the
    // one thing missing.
    const hasPoolStates = slots.some((slot) => String(slot?.poolState || '').trim());
    const available = hasPoolStates
      ? slots.filter((slot) => poolStatus(slot).key === 'available').length
      : Number(projection.occupancy?.available ?? slots.filter((s) => s.displayState === 'available').length);
    const notNeededYet = slots.filter((slot) => slot.displayState === 'reclaimed' || poolStatus(slot).key === 'reclaimed').length;
    const inUse = slots.filter((slot) => {
      const status = hasPoolStates && slot.displayState !== 'held-for-retry' ? poolStatus(slot) : slotStatus(slot);
      return !status.needsAttention && !['available', 'reclaimed'].includes(status.key);
    }).length;
    const statusCounts = new Map();
    slots.forEach((slot) => {
      const status = hasPoolStates && slot.displayState !== 'held-for-retry'
        ? poolStatus(slot)
        : slotStatus(slot);
      const entry = statusCounts.get(status.label) || { count: 0, attentionCount: 0 };
      entry.count += 1;
      if (status.needsAttention) entry.attentionCount += 1;
      statusCounts.set(status.label, entry);
    });
    const statusSummary = [...statusCounts.entries()]
      .filter(([label, entry]) => label !== 'available' && label !== 'Not needed yet' && entry.attentionCount > 0)
      .map(([label, entry]) => `${entry.attentionCount} ${label}`);
    const summaryParts = [];
    if (available > 0) summaryParts.push(`${available} available`);
    if (inUse > 0) summaryParts.push(`${inUse} in use`);
    if (notNeededYet > 0) summaryParts.push(`${notNeededYet} not needed yet`);
    summaryParts.push(...statusSummary);
    const summaryText = summaryParts.join(' · ') || `${slots.length} slots`;
    const attentionSummary = [...statusCounts.entries()]
      .filter(([, entry]) => entry.attentionCount > 0)
      .map(([label, entry]) => `${entry.attentionCount} ${label}`)
      .join(' · ');
    const summary = `<span class="pw-slot-summary">${esc(summaryText)}</span>`;
    const alert = attentionSummary
      ? `<span class="pw-slot-alert" title="Open a slot to see why">${esc(attentionSummary)}</span>`
      : '';

    el.innerHTML = `<span class="pw-slot-strip-label">Slots</span><span class="pw-slot-grid${compact ? ' is-compact' : ''}">${cells}</span>${summary}${alert}`;
    if (el.dataset) el.dataset.slotCapacityPaint = paintKey;
    el.querySelectorAll('[data-slot-id]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        openSlotInspector(slug, Number(btn.getAttribute('data-slot-id')), el.getAttribute('data-winid'));
      });
    });
  }

  function factRow(label, value, extra = '') {
    return `<div class="pw-slot-inspector-row"><dt>${esc(label)}</dt><dd${extra}>${value == null || value === '' ? '—' : value}</dd></div>`;
  }

  function renderInspector(panel, projection, slotId) {
    if (!panel) return;
    const slot = (projection?.slots || []).find((row) => Number(row.slotId) === Number(slotId)) || projection?.slots?.[0];
    if (!slot) {
      panel.hidden = true;
      panel.innerHTML = '';
      return;
    }
    panel.hidden = false;
    const status = slotStatus(slot);
    const owner = slot.currentOwner?.text
      ? `${esc(slot.currentOwner.text)}${slot.currentOwner.queueRowId ? ` <span class="pw-slot-mono">q${esc(String(slot.currentOwner.queueRowId))}</span>` : ''}`
      : 'none';
    const previous = slot.previousOwner?.text
      ? `${esc(slot.previousOwner.text)}${slot.previousOwner.queueRowId ? ` <span class="pw-slot-mono">q${esc(String(slot.previousOwner.queueRowId))}</span>` : ''}`
      : 'none';
    const alive = slot.agentProcess.alive === true ? 'alive' : slot.agentProcess.alive === false ? 'not alive' : 'unknown';
    const holders = Array.isArray(slot.holderProcesses) ? slot.holderProcesses : [];
    const holderStatus = slot.holderProcessStatus || 'unknown';
    const registeredProcess = slot.agentProcess.pid ? `pid ${slot.agentProcess.pid} · ${alive}` : 'no registered owner PID';
    const holderSummary = holderStatus === 'unknown'
      ? 'unknown — worktree process scan was inconclusive'
      : holders.length
        ? `${holders.length} process${holders.length === 1 ? '' : 'es'} holding this worktree`
        : 'none found under this worktree';
    const holderDetails = holders.length
      ? `<ul class="pw-slot-holder-list">${holders.map(process => `<li><code>pid ${esc(String(process.pid))} · ${esc(process.command || 'unknown image')}</code><br><span>${esc(process.startedAt || 'start unknown')} · ${esc(process.commandLine || process.cwd || 'command line unavailable')}</span></li>`).join('')}</ul>`
      : '';
    const pipelineId = slot.links?.pipelineQueueRowId;
    const log = slot.links?.runLog || {};
    const prevent = slot.preventsLaunch
      ? 'Yes — this slot cannot be claimed by another prompt'
      : 'No — another prompt can claim this slot';
    panel.innerHTML = `
      <div class="pw-slot-inspector-head">
        <div>
          <div class="pw-slot-inspector-kicker">Slot Inspector</div>
          <h3>S${esc(String(slot.slotId))} · ${esc(status.label)}</h3>
        </div>
        <button type="button" class="pw-slot-inspector-close" data-slot-inspector-close title="Close slot inspector" aria-label="Close slot inspector">
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
      <p class="pw-slot-inspector-note">${slot.displayState === 'reclaimed'
        ? 'This copy was removed to save disk space. Orbit rebuilds it automatically when a second run needs it.'
        : 'Read-only observation from the dependency pool, lifecycle, launch-attempt, and queue records. This is not a count of In Flight cards.'}</p>
      <dl class="pw-slot-inspector-facts">
        ${factRow('Status', esc(status.label))}
        ${factRow('Blocking reason', esc(slot.blockingReason || 'none'))}
        ${factRow('Authoritative pool state', esc(slot.poolState))}
        ${factRow('Lifecycle stage', esc(slot.lifecycleState || 'none'))}
        ${factRow('Current owner', owner)}
        ${factRow('Previous owner', previous)}
        ${factRow('Launch-attempt identity', esc(slot.launchAttemptId || 'none'))}
        ${factRow('Launch-attempt state', esc(slot.launchAttemptState || 'none'))}
        ${factRow('Next retry due', esc(slot.nextRetryAt || 'none'))}
        ${factRow('Launch stage', esc(slot.launchStage || 'none'))}
        ${factRow('Model / provider', esc([slot.model, slot.provider].filter(Boolean).join(' · ') || 'none'))}
        ${factRow('Registered agent process', esc(registeredProcess))}
        ${factRow('Worktree holder scan', esc(holderSummary))}
        ${factRow('Process identity', esc(slot.agentProcess.identity || 'none'))}
        ${factRow('Worktree path', `<code>${esc(slot.worktreePath || 'none')}</code>`)}
        ${factRow('Run branch', `<code>${esc(slot.runBranch || 'none')}</code>`)}
        ${factRow('Last activity', esc(slot.lastActivity || 'unknown'))}
        ${factRow('Lease state', esc(slot.lease?.state || 'none'))}
        ${factRow('Lease expires', esc(slot.lease?.expiresAt || 'none'))}
        ${factRow('Cleanup error', esc(slot.cleanupError || 'none'))}
        ${factRow('Provisioning error', esc(slot.provisioningError || 'none'))}
        ${factRow('Prevents another launch', esc(prevent))}
      </dl>
      ${holderDetails}
      <p data-slot-action-error role="alert" class="pw-slot-strip-error"${openInspector.actionError ? '' : ' hidden'}>${esc(openInspector.actionError || '')}</p>
      <div class="pw-slot-inspector-actions">
        ${pipelineId ? `<button type="button" class="pw-ghost-btn" data-slot-open-pipeline="${esc(String(pipelineId))}">Open Pipeline card</button>` : ''}
        ${log.queueRowId ? `<button type="button" class="pw-ghost-btn" data-slot-open-log>Open run log</button>` : ''}
        ${slot.displayState !== 'reclaimed' && holders.length && !slot.currentOwner?.queueRowId ? '<button type="button" class="pw-ghost-btn" data-slot-terminate-holders>Terminate listed holder processes</button>' : ''}
        ${slot.displayState === 'reclaimed' ? '' : slot.forceReleaseAvailable ? '<button type="button" class="pw-ghost-btn" data-slot-force-release>Clear stale error and return slot to Available</button>' : `<button type="button" class="pw-ghost-btn" disabled title="${esc(slot.forceReleaseReason || 'This slot is not eligible for guarded recovery.')}">Guarded operator recovery unavailable</button>`}
      </div>`;
    panel.querySelector('[data-slot-inspector-close]')?.addEventListener('click', closeSlotInspector);
    panel.querySelector('[data-slot-open-pipeline]')?.addEventListener('click', () => {
      if (typeof global.toggleRightPanel === 'function') {
        const pipelineOpen = Array.isArray(global._rightPanels) && global._rightPanels.includes('pipeline');
        if (!pipelineOpen) global.toggleRightPanel('pipeline');
      }
      if (typeof global.rpPipelineFocusQueueRow === 'function') global.rpPipelineFocusQueueRow(pipelineId);
    });
    panel.querySelector('[data-slot-open-log]')?.addEventListener('click', () => {
      if (typeof global.openCompletionAgentLog === 'function') {
        global.openCompletionAgentLog(log.project || projection.project, log.promptNumber || null, log.queueRowId);
      }
    });
    // #8103: the operator's click on these explicitly labelled buttons is the
    // confirmation. Electron has no prompt dialog (the old call threw
    // "prompt() is not supported"), and the old body sent `confirmation`,
    // which the server never read. The server still requires its exact
    // confirmText, so the endpoint stays guarded against blind calls.
    const showActionError = (message) => {
      openInspector.actionError = message;
      const errorNode = panel.querySelector('[data-slot-action-error]');
      if (errorNode) { errorNode.textContent = message; errorNode.hidden = false; }
    };
    const guardedRequest = async (path, expected, body) => {
      openInspector.actionError = null;
      const errorNode = panel.querySelector('[data-slot-action-error]');
      if (errorNode) { errorNode.textContent = ''; errorNode.hidden = true; }
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, confirm: true, confirmText: expected }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Guarded operator action failed.');
      await refreshSlug(projection.project);
    };
    panel.querySelector('[data-slot-terminate-holders]')?.addEventListener('click', async () => {
      try {
        await guardedRequest(`/api/projects/${encodeURIComponent(projection.project)}/pool-slots/${slot.slotId}/terminate-holders`, `TERMINATE ${projection.project}/slot-${slot.slotId} HOLDERS`, { holderPids: holders.map(process => process.pid) });
      } catch (error) { showActionError(error.message); }
    });
    panel.querySelector('[data-slot-force-release]')?.addEventListener('click', async () => {
      try {
        await guardedRequest(`/api/projects/${encodeURIComponent(projection.project)}/pool-slots/${slot.slotId}/release`, `RELEASE ${projection.project}/slot-${slot.slotId} OWNERLESS`, {});
      } catch (error) { showActionError(error.message); }
    });
    panel.dataset.revision = projection.revision || '';
    panel.dataset.slotId = String(slot.slotId);
  }

  function inspectorPanel(winId) {
    return document.getElementById(winId ? `pw-slot-inspector-${winId}` : '')
      || document.querySelector('.pw-slot-inspector');
  }

  function ownershipInProjection(projection, queueRowId) {
    const id = Number(queueRowId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const slots = projection?.slots || [];
    const current = slots.find((slot) => slot.currentOwner?.queueRowId === id && slot.currentForOwner);
    if (current) return { ...current, ownership: 'current' };
    const released = slots.find((slot) => slot.recentlyReleasedQueueRowId === id);
    return released ? { ...released, ownership: 'released' } : null;
  }

  function badgeHtmlForProjection(projection, queueRowId) {
    if ([...CACHE.entries()].some(([slug, cached]) => cached === projection && EXPIRED_SLUGS.has(slug))) return '';
    const slot = ownershipInProjection(projection, queueRowId);
    if (!slot) return '';
    const title = slot.ownership === 'released'
      ? `Dependency slot S${slot.slotId} · released from this prompt`
      : `Dependency slot S${slot.slotId} · open the Slots summary for its condition`;
    return `<span class="rp-slot-badge" title="${esc(title)}" data-rp-slot-badge="${esc(String(slot.slotId))}">Slot S${esc(String(slot.slotId))}</span>`;
  }

  function patchCardBadges(slug, projection) {
    document.querySelectorAll(`.rp-pipeline-card[data-project="${CSS.escape(slug)}"][data-queue-row-id]`).forEach((card) => {
      const queueRowId = card.getAttribute('data-queue-row-id');
      const expected = badgeHtmlForProjection(projection, queueRowId);
      const current = card.querySelector('.rp-slot-badge');
      if (!expected) {
        current?.remove();
      } else if (current) {
        if (current.outerHTML !== expected) current.outerHTML = expected;
      } else {
        const statusBadge = card.querySelector('[data-rp-status-badge]');
        if (statusBadge) statusBadge.insertAdjacentHTML('beforebegin', expected);
        else card.insertAdjacentHTML?.('afterbegin', expected);
      }

      const slot = ownershipInProjection(projection, queueRowId);
      const expectedContext = cardContextForSlot({ ownerPid: card.getAttribute('data-owner-pid') }, slot);
      const currentContext = card.querySelector('[data-rp-slot-context]');
      if (currentContext && !expectedContext) currentContext.remove();
      else if (currentContext && currentContext.outerHTML !== expectedContext) currentContext.outerHTML = expectedContext;
      else if (!currentContext && expectedContext) {
        const description = card.querySelector('[data-rp-prompt-description]');
        if (description) description.insertAdjacentHTML('beforebegin', expectedContext);
      }
    });
  }

  function paint(slug, projection) {
    const previous = PAINTED_REVISIONS.get(slug);
    document.querySelectorAll(`[data-pw-slot-capacity="${CSS.escape(slug)}"]`).forEach((el) => {
      renderStrip(el, projection);
    });
    if (openInspector.slug === slug) {
      const panel = inspectorPanel(openInspector.winId);
      if (panel && !panel.hidden) {
        if (panel.dataset.revision !== (projection.revision || '')) {
          renderInspector(panel, projection, openInspector.slotId);
        }
      }
    }
    if (previous !== projection.revision) {
      patchCardBadges(slug, projection);
      try {
        global.dispatchEvent?.(new CustomEvent('orbit:slot-capacity-updated', {
          detail: { slug, revision: projection.revision || null },
        }));
      } catch { /* keyed notification is best-effort */ }
    }
    PAINTED_REVISIONS.set(slug, projection.revision);
  }

  async function refreshSlug(slug) {
    try {
      const projection = await fetchCapacity(slug);
      CACHE.set(slug, projection);
      EXPIRED_SLUGS.delete(slug);
      paint(slug, projection);
      return projection;
    } catch (error) {
      EXPIRED_SLUGS.add(slug);
      // Remove the stale card projection immediately. A successful recovery
      // may carry the same revision, so it must be eligible to repaint it.
      patchCardBadges(slug, { slots: [] });
      PAINTED_REVISIONS.delete(slug);
      document.querySelectorAll(`[data-pw-slot-capacity="${CSS.escape(slug)}"]`).forEach((el) => {
        el.hidden = false;
        el.innerHTML = '<span class="pw-slot-strip-label">Slots</span><span class="pw-slot-strip-error">Orbit is starting… Slot information is not available yet.</span>';
      });
      return null;
    }
  }

  async function refreshVisible({ force = false } = {}) {
    const slugs = visibleSlugs();
    await Promise.all(slugs.map((slug) => refreshSlug(slug, { force })));
  }

  function livenessSlugs() {
    return visibleSlugs().filter((slug) => {
      const projection = CACHE.get(slug);
      if (!projection) return true;
      if (Number(projection.occupancy?.occupied || 0) > 0) return true;
      return (projection.slots || []).some((slot) => (
        slot.occupiesSlot || slot.currentOwner?.queueRowId || slot.agentProcess?.pid
      ));
    });
  }

  function queueSseRefresh(slug) {
    if (slug) PENDING_SSE_SLUGS.add(slug);
    else visibleSlugs().forEach((visibleSlug) => PENDING_SSE_SLUGS.add(visibleSlug));
    if (sseFlushQueued) return;
    sseFlushQueued = true;
    queueMicrotask(() => {
      sseFlushQueued = false;
      const slugs = [...PENDING_SSE_SLUGS];
      PENDING_SSE_SLUGS.clear();
      slugs.forEach((pendingSlug) => { void refreshSlug(pendingSlug, { force: true }); });
    });
  }

  function openSlotInspector(slug, slotId, winId) {
    openInspector = { slug, slotId, winId, revision: null };
    const panel = inspectorPanel(winId);
    const projection = CACHE.get(slug);
    if (panel && projection && !EXPIRED_SLUGS.has(slug)) renderInspector(panel, projection, slotId);
    void refreshSlug(slug, { force: true }).then((next) => {
      if (next && panel) renderInspector(panel, next, slotId);
    });
  }

  function closeSlotInspector() {
    const panel = inspectorPanel(openInspector.winId);
    if (panel) {
      panel.hidden = true;
      panel.innerHTML = '';
    }
    openInspector = { slug: null, slotId: null, winId: null, revision: null };
    for (const [slug, projection] of CACHE.entries()) {
      if (!EXPIRED_SLUGS.has(slug)) paint(slug, projection);
    }
  }

  function bindLiveUpdates() {
    if (bound) return;
    bound = true;
    const sseRouter = global._sseRouter;
    if (sseRouter && typeof sseRouter.on === 'function') {
      const onChange = (event) => {
        const slug = event?.project || event?.slug || openInspector.slug;
        queueSseRefresh(slug);
      };
      sseRouter.on('queue-updated', onChange);
      sseRouter.on('queue:changed', onChange);
      sseRouter.on('slot-capacity', onChange);
      sseRouter.on('pipeline-refresh', onChange);
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void refreshVisible({ force: true });
    });
    pollTimer = setInterval(() => {
      if (document.hidden) return;
      const slugs = livenessSlugs();
      if (slugs.length) void Promise.all(slugs.map((slug) => refreshSlug(slug, { force: true })));
    }, POLL_MS);
  }

  function mount() {
    bindLiveUpdates();
    void refreshVisible({ force: true });
  }

  global.OrbitSlotCapacity = {
    mount,
    refreshVisible,
    refreshSlug,
    openSlotInspector,
    closeSlotInspector,
    ownershipForQueueRow,
    waitPresentation,
    cardBadgeHtml,
    cardContextHtml,
    renderStrip,
    forceReleaseAvailable: false,
    cache: CACHE,
  };
  global.openProjectSlotInspector = openSlotInspector;
  global.closeProjectSlotInspector = closeSlotInspector;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    setTimeout(mount, 0);
  }
})(typeof window !== 'undefined' ? window : globalThis);
