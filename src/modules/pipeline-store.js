(function installOrbitPipelineStore(root, factory) {
  'use strict';

  // Prefer the already-installed browser global. Node/CommonJS loads the reader
  // through `module.require` so a Vite-injected `{ exports: {} }` module object
  // cannot emit or execute a bare require() in the mobile bundle.
  const verdictAuthority = root.OrbitCompletionVerdictAuthority
    || (typeof module === 'object' && module && typeof module.require === 'function'
      ? module.require('../completion-verdict-reader.cjs')
      : null);
  const api = factory(root.OrbitPipelineItemContract, verdictAuthority);
  root.OrbitPipelineStore = Object.freeze(api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : window, function createPipelineStore(contract, verdictAuthority) {
  'use strict';

  const DEFAULT_OVERLAY_LIMIT = 500;
  const SELECTOR_CACHE_MAX_ENTRIES = 64;
  const PIPELINE_SECTIONS = Object.freeze([
    'approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history',
  ]);
  // These labels are the rendered divider names. Keep header labels on this
  // same vocabulary so a section key cannot drift away from what users see.
  const PIPELINE_SECTION_LABELS = Object.freeze({
    approval: 'Launchpad',
    launchpad: 'Queued',
    waiting: 'Waiting',
    running: 'Running',
    verifying: 'Verifying',
    'needs-attention': 'Needs attention',
    history: 'History',
  });
  const PIPELINE_HEADER_SECTIONS = Object.freeze(
    PIPELINE_SECTIONS.filter((section) => section !== 'history'),
  );
  // Section classification remains the source of truth for the rendered card
  // lanes. Header display buckets are a second, deliberate aggregation layer:
  // they reduce those lanes to the three counters shown in the live header.
  const PIPELINE_HEADER_DISPLAY_BUCKETS = Object.freeze([
    'launchpad', 'queued', 'running',
  ]);
  const PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET = Object.freeze({
    approval: 'launchpad',
    launchpad: 'queued',
    waiting: 'queued',
    running: 'running',
    verifying: 'running',
  });

  function completionOutcome(item) {
    return typeof verdictAuthority?.completionVerdictForRow === 'function'
      ? verdictAuthority.completionVerdictForRow(item)
      : Object.freeze({ verdict: null, rank: 0, source: null, evidence: Object.freeze({ raw: {} }) });
  }
  const PIPELINE_HEADER_DISPLAY_LABELS = Object.freeze({
    launchpad: 'Launchpad',
    queued: 'Queued',
    running: 'Running',
  });
  const PIPELINE_HEADER_DISPLAY_TITLES = Object.freeze({
    launchpad: 'Launchpad — approval section and runs that need the operator',
    queued: 'Queued — Queued + Waiting sections',
    running: 'Running — Running + Verifying sections',
  });
  const TERMINAL_RANK = Object.freeze({
    partial: 1,
    failed_setup: 2,
    launch_failed: 2,
    guard_dead: 2,
    error: 2,
    failed: 3,
    cancelled: 3,
    canceled: 3,
    superseded: 3,
    moved: 3,
    cleared_error: 3,
    completed: 4,
    done: 4,
    archived: 4,
  });

  function statusOf(item) {
    return String(item?.status ?? item?.state ?? 'unknown').trim().toLowerCase() || 'unknown';
  }

  // Placement is server-authored. A row that arrives without a valid section
  // is a producer defect, but it must never take the board down: #7413 made
  // this throw, and one failed coordinator child without a section blanked the
  // whole dashboard until restart (crash-log 2026-09-30 18:53:57). The row is
  // placed in Needs attention, tagged unresolved, and warned once per identity.
  const SECTION_FALLBACK = 'needs-attention';
  const warnedUnresolvedSections = new Set();

  function sectionResolution(item) {
    const section = String(item?.section ?? '').trim().toLowerCase();
    if (PIPELINE_SECTIONS.includes(section)) return { section, resolved: true };
    const identity = String(item?.renderKey || syntheticRenderKey(item) || item?.id || 'unidentified');
    if (!warnedUnresolvedSections.has(identity)) {
      if (warnedUnresolvedSections.size >= 500) warnedUnresolvedSections.clear();
      warnedUnresolvedSections.add(identity);
      try {
        console.warn(`[pipeline] PIPELINE_SECTION_MISSING: item ${identity} (status: ${statusOf(item)}) has no valid server-authored section; placed in ${SECTION_FALLBACK}`);
      } catch { /* console may be unavailable in an isolated renderer */ }
    }
    return { section: SECTION_FALLBACK, resolved: false };
  }

  function sectionOf(item) {
    return sectionResolution(item).section;
  }

  // #7910d — admission asks whether the row NAMES its own server-authored lane,
  // not where the renderer would fall back to place it. The fallback above keeps
  // a stray row on screen; it is not an admission credential.
  function hasServerAuthoredSection(item) {
    return sectionResolution(item).resolved === true;
  }

  function isTerminalStatus(status) {
    const normalized = statusOf({ status });
    return contract?.isTerminalPipelineStatus ? contract.isTerminalPipelineStatus(normalized) : false;
  }

  function dependencyTokens(item) {
    const raw = item?.dependsOn ?? item?.depends_on ?? '';
    const direct = String(raw)
      .split(',')
      .map((token) => token.trim().replace(/^#/, ''))
      .filter(Boolean);
    if (direct.length > 0) return direct;
    const deferral = dependencyDeferral(item);
    if (String(deferral?.reason || '').toLowerCase() !== 'depends_on') return [];
    return (Array.isArray(deferral?.waitingFor) ? deferral.waitingFor : [])
      .map((value) => String(value).match(/(?:^|#|dependency\s+#?)([0-9]+[a-z]*)/i)?.[1] || '')
      .filter(Boolean);
  }

  function dependencyDeferral(item) {
    return item?.metadata?.prelaunchDeferral
      ?? item?.metadata?.prelaunch_deferral
      ?? item?.prelaunchDeferral
      ?? item?.prelaunch_deferral
      ?? null;
  }

  // WAITING is reserved for a real depends_on edge. Capacity, pre-launch,
  // checkout, and project-pause gates are operator attention, even when the
  // backend parks the row with status='waiting'. This keeps the lane semantic
  // instead of making every queue hold look like dependency work.
  function isDependencyWaiting(item) {
    const status = statusOf(item);
    if (!['waiting', 'pending'].includes(status)) return false;
    const deferral = dependencyDeferral(item);
    if (String(deferral?.state || '').toLowerCase() === 'needs-attention') return false;
    const raw = item?.dependsOn ?? item?.depends_on ?? '';
    const direct = String(raw)
      .split(',')
      .map((token) => token.trim().replace(/^#/, ''))
      .filter(Boolean);
    // Pending with no stored depends_on is queue-ready even if a stale
    // prelaunchDeferral still says "depends_on" after the operator removed it.
    if (status === 'pending' && direct.length === 0) return false;
    return direct.length > 0
      || dependencyTokens(item).length > 0
      || String(deferral?.reason || '').toLowerCase() === 'depends_on';
  }

  function isWaitingStatus(item) {
    return isDependencyWaiting(item);
  }

  function gateHoldInfo(item) {
    const status = statusOf(item);
    // Holds describe why a row cannot launch. Once the row is terminal they are
    // stale diagnostics, never current placement authority.
    if (isTerminalStatus(status)) return null;
    const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const preLaunchHold = metadata.preLaunchHold || item?.preLaunchHold || null;
    const prelaunchDeferral = dependencyDeferral(item);
    const prePullStaleness = metadata.prePullStaleness || item?.prePullStaleness || null;
    const pause = item?.queuePauseReason || item?.queuePausedReason || metadata.queuePauseReason || null;
    // A capacity wait is NOT a gate hold. Being behind the parallelism cap is
    // ordinary queue position: nobody needs to do anything, and the queue clears
    // it without help. Surfacing it as a hold put approved rows into Needs You
    // citing a capacity snapshot taken at approval time and never refreshed --
    // rows read "no execution slot (3/3)" while the project sat at 0 of 3.
    // Gate holds are for conditions a PERSON must clear: a pre-launch hold, a
    // pause, a stale checkout.
    const hasCapacityHold = status === 'pending'
      && String(prelaunchDeferral?.reason || '').toLowerCase() === 'no_execution_slot';
    const hasGateHold = !!preLaunchHold || !!pause || !!(prePullStaleness && prePullStaleness.stale)
      || (status === 'waiting' && !isDependencyWaiting(item));
    if (!hasGateHold || isDependencyWaiting(item)) return null;
    const files = [...new Set([
      ...(Array.isArray(preLaunchHold?.files) ? preLaunchHold.files : []),
      ...(Array.isArray(prePullStaleness?.files) ? prePullStaleness.files : []),
      ...(Array.isArray(pause?.files) ? pause.files : []),
      ...(Array.isArray(item?.files) ? item.files : []),
    ].map((file) => String(file).trim()).filter(Boolean))];
    const reason = String(
      preLaunchHold?.reason
      || pause?.reason
      || (prePullStaleness?.stale ? 'stale-checkout' : '')
      || (hasCapacityHold ? 'no-execution-slot' : '')  // retained for display when another hold co-occurs
      || (status === 'waiting' ? 'queue-hold' : ''),
    ).trim();
    const message = String(
      preLaunchHold?.message
      || pause?.headline
      || pause?.detail
      || item?.error
      || item?.notes
      || '',
    ).trim();
    const heldAt = preLaunchHold?.setAt
      || pause?.detectedAt
      || prePullStaleness?.detectedAt
      || item?.heldAt
      || item?.updatedAt
      || item?.createdAt
      || item?.time
      || null;
    return Object.freeze({
      action: 'rescan',
      files: Object.freeze(files),
      heldAt,
      message,
      reason,
      source: preLaunchHold ? 'pre-launch' : pause ? 'project-pause' : prePullStaleness ? 'stale-checkout' : 'queue-gate',
    });
  }

  function syntheticRenderKey(item) {
    if (!item || typeof item !== 'object') return '';
    if (contract?.pipelineRenderKey) return contract.pipelineRenderKey(item);
    const coordinatorId = item.coordinatorId ?? item.coordinator_id;
    if (coordinatorId != null && coordinatorId !== '') return `coordinator:${String(coordinatorId)}`;
    const outboundId = item.promptId
      ?? item.remotePromptId
      ?? (item._outbound && String(item.id || '').replace(/^outbound-/, ''));
    if (outboundId != null && outboundId !== '') return `outbound:${String(outboundId)}`;
    if (item.id != null && item.id !== '') return `synthetic:${String(item.syntheticType || item.kind || 'item')}:${String(item.id)}`;
    const project = String(item.project || item.slug || '');
    const prompt = item.promptNumber ?? item.prompt_number;
    if (project && prompt != null && prompt !== '') return `prompt:${project}:${String(prompt)}`;
    return '';
  }

  // #6067 — a latched completion report is evidence, not delivery. Until the row
  // is terminal with its work integrated, the badge says "Verified — integrating",
  // never "Shipped": the dependent-release gate is (correctly) still holding, and
  // the two must not contradict each other on screen.
  function reportLatched(item) {
    return !!(item?.reportSeenAt
      || item?.report_seen_at
      || item?.reportStatus
      || item?.report_status
      || item?.agentReport?.status
      || item?.completionReport?.status
      || item?.completion_report?.status);
  }

  function resolveWorkElapsedSeconds(item, now = Date.now()) {
    const reported = item?.reportedDurationSeconds;
    if (reported != null && Number.isFinite(Number(reported)) && Number(reported) >= 0) return Math.floor(Number(reported));
    const ended = parseTerminalCompletionTimestamp(item?.reportWorkEndedAt || item?.reportSeenAt || item?.report_seen_at);
    const started = parseTerminalCompletionTimestamp(item?.startedAt || item?.started_at);
    // A failed preflight ended a launch attempt, not a day-long agent run.
    // Keep the renderer from substituting createdAt as a work start.
    if (!started && contract?.resolveRunEndTime?.(item)?.field === 'launchFailureAt') return 0;
    if (ended && started) return Math.floor(Math.max(0, ended - started) / 1000);
    if (reportLatched(item) && item?.elapsed != null) return Math.max(0, Math.floor(Number(item.elapsed) || 0));
    if (started && !isTerminalStatus(statusOf(item))) return Math.floor(Math.max(0, now - started) / 1000);
    return item?.elapsed ?? null;
  }

  function idleFinishNeedsOperator(item) {
    const record = item?.idleFinishEscalation || item?.metadata?.idleFinishEscalation || null;
    return !!(record && record.state === 'decision-required');
  }

  // #8527 pulse, moved here by #8641 so the display authority (#7296) owns the
  // whole card class rather than pipeline.js appending to it.
  function needsYouPulseClass(status, terminal, needsOperator) {
    if (terminal === true) return '';
    return needsOperator === true || ['needs_input', 'awaiting_input', 'pending_approval', 'pending_confirmation'].includes(String(status || '').trim().toLowerCase())
      ? ' rp-pipeline-card--needs-you-pulse'
      : '';
  }

  function derivePresentation(item) {
    const completion = completionOutcome(item);
    const status = statusOf(item);
    const { section, resolved: sectionResolved } = sectionResolution(item);
    const terminal = status === 'evidence_incomplete' ? section !== 'verifying' : isTerminalStatus(status);
    const dependencyWaiting = isDependencyWaiting(item);
    const hold = gateHoldInfo(item);
    const verifying = section === 'verifying';
    const waiting = section === 'waiting';
    const live = section === 'running' && item?.liveSession === true;
    const failure = item?.pipelineOutcome?.kind === 'actionable_failure';
    const manualShip = completion.verdict === 'shipped' && completion.source === 'manual';
    const shippedLabel = manualShip
      ? `Shipped - Operator ${completion.evidence.raw?.source === 'operator_assertion' ? 'asserted' : 'verified'}`
      : 'Shipped';
    // #8640: display only. Complete work pushed to a non-canonical branch awaits a merge.
    const notMerged = item?.pipelineOutcome?.kind === 'not_merged' ? (item.pipelineOutcome.notMerged || item.notMerged || {}) : null;
    const outcomeBadge = notMerged
      ? { kind: 'not_merged', label: 'Not merged', className: 'rp-badge-not_merged' }
      : {
      shipped: { kind: 'completed', label: shippedLabel, className: 'rp-badge-completed' },
      integrated_not_published: { kind: 'review', label: 'Integrated · awaiting publish', className: 'rp-badge-integrated_not_published' },
      partial: { kind: 'review', label: 'Partial implementation', className: 'rp-badge-partial' },
      failed: { kind: 'failed', label: 'Failed', className: 'rp-badge-failed' },
      evidence_incomplete: { kind: 'review', label: 'Evidence incomplete', className: 'rp-badge-evidence_incomplete' },
      evidence_conflict: { kind: 'review', label: 'Evidence conflict', className: 'rp-badge-evidence_conflict' },
      cancelled: { kind: 'pending', label: 'Cancelled', className: 'rp-badge-cancelled' },
      superseded: { kind: 'pending', label: 'Superseded', className: 'rp-badge-superseded' },
    }[completion.verdict] || null;
    const badgeKind = outcomeBadge?.kind
      // #7370 dropped `status === 'partial'` from this chain while rewriting it
      // around outcomeBadge. A partial row whose completion verdict has not been
      // projected yet then fell through to 'pending' — the amber, pulsing
      // "still waiting" pill — instead of the neutral review pill its own outcome
      // badge (outcomeBadge.partial, above) uses. #7296 added this clause
      // deliberately and tests/prompt-display-authority-7296.test.js pins it.
      || (failure ? 'failed' : live || verifying || status === 'launching' ? 'running' : status === 'partial' || section === 'needs-attention' ? 'review' : status === 'pending_review' ? 'review' : 'pending');
    const badgeLabels = {
      approval: status === 'pending_confirmation' ? 'Confirm Intent' : status === 'pending_review' ? 'In review' : 'Launchpad',
      history: status.replaceAll('_', ' '),
      launchpad: item?._outbound ? 'Outbound' : status === 'launching' ? 'Starting…' : 'Queued',
      'needs-attention': status === 'blocked_usage' ? 'Usage blocked' : 'Needs attention',
      running: live ? 'In flight' : 'Running',
      verifying: verifying && reportLatched(item) ? 'Verified — integrating' : 'Verifying',
      waiting: dependencyTokens(item).length === 1
        ? `Waiting on #${dependencyTokens(item)[0]}`
        : dependencyTokens(item).length > 1
          ? `Waiting on ${dependencyTokens(item).map((token) => `#${token}`).join(', ')}`
          : 'Waiting on dependency',
    };
    // Header counts use the exact section classification consumed by the
    // reducer/list. Terminal History is intentionally not a live bucket;
    // every other visible section must remain countable, including settling
    // Verifying rows and non-live Running rows.
    const headerCountBucket = PIPELINE_HEADER_SECTIONS.includes(section) ? section : null;
    const needsOperator = idleFinishNeedsOperator(item);
    let headerDisplayBucket = headerCountBucket
      ? PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET[headerCountBucket] || null
      : null;
    // The card stays in the running lane. The compact Launchpad counter is the
    // number that stayed at 0 while this row still read as an ordinary run.
    if (needsOperator && headerDisplayBucket) headerDisplayBucket = 'launchpad';
    return Object.freeze({
      actionPolicyInputs: Object.freeze({
        live,
        section,
        status,
        terminal,
        verifying,
      }),
      badge: Object.freeze({
        kind: needsOperator ? 'review' : badgeKind,
        key: needsOperator ? 'idle-finish-decision' : (completion.verdict ? `outcome:${completion.verdict}` : terminal ? `terminal:${status}` : section),
        label: needsOperator ? 'Needs You' : (notMerged ? 'Not merged' : (outcomeBadge && item?.outcomeLabel) || outcomeBadge?.label || badgeLabels[section] || status),
        className: needsOperator ? 'rp-badge-needs_input' : (outcomeBadge?.className || (verifying || status === 'launching' ? 'rp-badge-running' : section === 'needs-attention' || status === 'awaiting_input' ? 'rp-badge-needs_input' : `rp-badge-${status}`)),
      }),
      cardClass: `rp-pipeline-card${live || verifying || status === 'launching' || (section === 'needs-attention' && !terminal) ? ' rp-running' : !notMerged && ['failed', 'failed_setup', 'launch_failed', 'guard_dead'].includes(status) ? ' rp-failed' : status === 'partial' || notMerged ? ' rp-partial' : status === 'paused' ? ' rp-paused' : ''}${needsYouPulseClass(item?.status, terminal, needsOperator)}`,
      filterBucket: notMerged ? 'not_merged' : failure ? 'failed' : terminal ? 'completed' : live || verifying ? 'running' : 'pending',
      conflictingStateCount: 0,
      elapsedLiveEligible: live && !needsOperator && !reportLatched(item) && !item?.reportWorkEndedAt,
      headerCountBucket,
      headerDisplayBucket,
      needsOperator,
      notMerged,
      dependencyWaiting,
      inFlight: live,
      hold,
      live,
      liveRunningCountEligible: live,
      section,
      sectionUnresolved: !sectionResolved,
      terminal,
      terminalPresentation: Object.freeze({
        status,
        terminal,
        verdict: completion.verdict,
      }),
      verifying,
    });
  }

  // Lifecycle placement is server-authored: derivePresentation validates every
  // payload row's section. Operator filters are separate, reversible
  // view choices and may narrow the rendered rows without becoming a second
  // placement authority.
  function pipelineFilterMatches(item, options = {}) {
    const feedFilter = String(options.feedFilter || 'all').toLowerCase();
    if (feedFilter === 'active' && derivePresentation(item).section === 'history') return false;
    if (feedFilter === 'errors' && options.isActionableFailure?.(item) !== true) return false;
    if (feedFilter === 'ghosts' && options.isGhost?.(item) !== true) return false;
    if (typeof options.nodeMatches === 'function' && options.nodeMatches(item) !== true) return false;
    if (typeof options.projectMatches === 'function' && options.projectMatches(item) !== true) return false;
    if (typeof options.searchMatches === 'function' && options.searchMatches(item) !== true) return false;
    return true;
  }

  function partitionPipelineView(items, options = {}) {
    const all = Object.freeze([...(Array.isArray(items) ? items : [])]);
    const emphasized = [];
    const deEmphasized = [];
    for (const item of all) {
      (pipelineFilterMatches(item, options) ? emphasized : deEmphasized).push(item);
    }
    return Object.freeze({
      // Preserve the complete lifecycle view when nothing is excluded. Once an
      // operator filter excludes a row, render only its matching partition but
      // retain the complete partition below for disclosure and Show all.
      items: deEmphasized.length > 0 ? Object.freeze([...emphasized]) : all,
      emphasized: Object.freeze(emphasized),
      deEmphasized: Object.freeze(deEmphasized),
      hiddenCount: deEmphasized.length,
    });
  }

  function selectPipelineRenderWindow(items, requestedLimit = 25, pageSize = 25) {
    const source = Array.isArray(items) ? items : [];
    const batchSize = Math.max(1, Math.floor(Number(pageSize) || 25));
    const effectiveLimit = Math.max(batchSize, Math.floor(Number(requestedLimit) || batchSize));
    // History is the last claim on the render budget.
    //
    // This used to mount a flat slice of the first `effectiveLimit` items in feed
    // order, so a long history could push live lanes off the end. On 2026-09-10 the
    // feed held 28 items against a 25 limit and both dependency-waiting rows sat at
    // positions 26 and 27: the header counted them, because counts read the full
    // filtered list, and no card mounted, because the window is the sole admission
    // boundary. Waiting prompts had looked like they "vanish" since 2026-06-15; they
    // were being truncated, which is why it came and went with how much other work
    // existed rather than with anything about the prompts themselves.
    //
    // Admit every live lane in feed order first, then let history fill what is left.
    // Relative order inside each group is preserved, so sections render unchanged.
    const live = [];
    const historyLast = [];
    for (const item of source) {
      if (derivePresentation(item).section === 'history') historyLast.push(item);
      else live.push(item);
    }
    const admissionOrder = live.concat(historyLast);
    const mounted = Object.freeze(admissionOrder.slice(0, effectiveLimit));
    const remainingCount = Math.max(0, source.length - mounted.length);
    return Object.freeze({
      items: mounted,
      totalCount: source.length,
      mountedCount: mounted.length,
      remainingCount,
      nextBatchSize: Math.min(batchSize, remainingCount),
      batchSize,
      effectiveLimit,
    });
  }

  function normalizeItem(item) {
    const source = item && typeof item === 'object' ? item : {};
    const normalized = contract?.normalizePipelineItem
      ? { ...contract.normalizePipelineItem(source) }
      : { ...source };
    normalized.status = statusOf(normalized);
    if (!normalized.renderKey) normalized.renderKey = syntheticRenderKey(normalized);
    if (!normalized.renderKey) return normalized;
    if (normalized.coordinatorId != null || normalized.coordinator_id != null || normalized._isCoordinator) {
      normalized._isCoordinator = true;
      normalized.syntheticType = 'coordinator';
      normalized.liveSession = ['executing', 'running'].includes(normalized.status);
    } else if (normalized._outbound) {
      normalized.syntheticType = 'outbound';
      normalized.liveSession = normalized.status === 'running';
    }
    if (isTerminalStatus(normalized.status)) normalized.liveSession = false;
    return normalized;
  }

  function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== 'object') return value;
    const next = {};
    Object.keys(value).sort().forEach((key) => {
      if (value[key] !== undefined) next[key] = stableValue(value[key]);
    });
    return next;
  }

  function stableStringify(value) {
    return JSON.stringify(stableValue(value));
  }

  let selectorCacheByCanonical = new WeakMap();
  const selectorFunctionIds = new WeakMap();
  let nextSelectorFunctionId = 1;
  let selectorCacheInstrumentation = {
    hits: 0,
    misses: 0,
    derivations: 0,
    historyDerivations: 0,
    evictions: 0,
  };

  function selectorFunctionId(value) {
    if (typeof value !== 'function') return null;
    let id = selectorFunctionIds.get(value);
    if (!id) {
      id = nextSelectorFunctionId++;
      selectorFunctionIds.set(value, id);
    }
    return id;
  }

  function finiteSelectorNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  // Selector options contain one callback and one mutable Set in production.
  // Capture their effective inputs rather than the wrapper object's identity so
  // a stable generation can be reused, while a changed filter/window cannot
  // accidentally receive models derived for an older view.
  function selectorInputsFingerprint(options = {}) {
    const allowedKeys = options.allowedKeys && typeof options.allowedKeys[Symbol.iterator] === 'function'
      ? Array.from(options.allowedKeys, String).sort()
      : null;
    return stableStringify({
      allowedKeys,
      densityMode: options.densityMode == null ? null : String(options.densityMode),
      feedFilter: options.feedFilter == null ? null : String(options.feedFilter),
      includeItem: selectorFunctionId(options.includeItem),
      limit: finiteSelectorNumber(options.limit),
      project: options.project == null ? null : String(options.project),
      search: options.search == null ? null : String(options.search),
      sectionCollapsed: options.sectionCollapsed === true,
      sinceMs: finiteSelectorNumber(options.sinceMs),
      untilMs: finiteSelectorNumber(options.untilMs),
    });
  }

  function selectorCacheFor(canonical, client) {
    let byOverlay = selectorCacheByCanonical.get(canonical);
    if (!byOverlay) {
      byOverlay = new WeakMap();
      selectorCacheByCanonical.set(canonical, byOverlay);
    }
    let cache = byOverlay.get(client);
    if (!cache) {
      cache = new Map();
      byOverlay.set(client, cache);
    }
    return cache;
  }

  function selectorCacheKey(canonical, client, section, options) {
    return `${Number(canonical.revision) || 0}:${Number(client.revision) || 0}:${String(section || '')}:${selectorInputsFingerprint(options)}`;
  }

  function selectorCacheRead(cache, key) {
    if (!cache.has(key)) {
      selectorCacheInstrumentation.misses += 1;
      return null;
    }
    const models = cache.get(key);
    // Touch the entry so changing virtual/filter windows evicts the oldest view
    // instead of allowing a long session to accumulate selector variants.
    cache.delete(key);
    cache.set(key, models);
    selectorCacheInstrumentation.hits += 1;
    return models;
  }

  function selectorCacheWrite(cache, key, models) {
    cache.set(key, models);
    while (cache.size > SELECTOR_CACHE_MAX_ENTRIES) {
      cache.delete(cache.keys().next().value);
      selectorCacheInstrumentation.evictions += 1;
    }
    return models;
  }

  function resetSelectorCacheInstrumentation() {
    selectorCacheByCanonical = new WeakMap();
    selectorCacheInstrumentation = {
      hits: 0,
      misses: 0,
      derivations: 0,
      historyDerivations: 0,
      evictions: 0,
    };
  }

  function selectorCacheInstrumentationSnapshot() {
    return Object.freeze({ ...selectorCacheInstrumentation });
  }

  function sameValue(left, right) {
    if (left === right) return true;
    // Canonical queue payloads preserve property order across snapshots. The
    // native serializer is substantially cheaper for that dominant path; keep
    // the stable-order comparison as the semantic fallback for callers whose
    // object construction order differs.
    try {
      if (JSON.stringify(left) === JSON.stringify(right)) return true;
    } catch {}
    return stableStringify(left) === stableStringify(right);
  }

  // Perf recovery: fields the server rewrites on every poll tick / heartbeat
  // for a running row without any semantic change. They are ALREADY excluded
  // from the outer render hash (_fpPipelineList) and from live-timer HTML
  // comparison, but the reducer compared raw items, so every tick looked like
  // a store change and admitted a fresh bounded reconcile plan — measured as
  // near-continuous plan churn (rAF + Layerize + Paint) during three-agent
  // streaming. itemVersion() still reads the REAL updatedAt from the incoming
  // item during merge; only the changed-decision ignores these fields.
  const VOLATILE_ITEM_FIELDS = Object.freeze(['elapsed', 'updatedAt', 'updated_at']);
  function sameValueIgnoringVolatile(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
      return sameValue(left, right);
    }
    const strip = (item) => {
      const copy = { ...item };
      for (const field of VOLATILE_ITEM_FIELDS) delete copy[field];
      return copy;
    };
    return sameValue(strip(left), strip(right));
  }

  function itemVersion(item, fallback = 0) {
    const explicit = Number(item?._historyVersion ?? item?.revision ?? item?.sequence ?? item?.seq);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    for (const value of [item?.updatedAt, item?.updated_at, item?.completedAt, item?.completed_at, item?.time, item?.timestamp, item?.ts]) {
      if (value == null || value === '') continue;
      const parsed = typeof value === 'number' ? value : Date.parse(String(value));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return Number(fallback) || 0;
  }

  function mergeExplicit(previous, incoming) {
    const merged = { ...(previous || {}) };
    Object.entries(incoming || {}).forEach(([key, value]) => {
      if (value !== undefined) merged[key] = value;
    });
    return merged;
  }

  function mergeCanonical(previous, incoming, fallbackVersion = 0, allowTerminalRegression = false, normalized = false, allowVersionRegression = false) {
    const next = normalized ? incoming : normalizeItem(incoming);
    if (!previous) return next;
    const prior = normalized ? previous : normalizeItem(previous);
    const priorTerminal = isTerminalStatus(prior.status);
    const nextTerminal = isTerminalStatus(next.status);
    const priorVersion = itemVersion(prior, fallbackVersion);
    const nextVersion = itemVersion(next, fallbackVersion);

    if (priorTerminal && !nextTerminal && !allowTerminalRegression) return prior;
    // canary-a q11067 #38 — a non-terminal row's timestamp fields (updatedAt,
    // elapsed) are rewritten on every heartbeat/progress tick with no semantic
    // change (see VOLATILE_ITEM_FIELDS), so a cached running item's itemVersion
    // can run well ahead of the real wall-clock time a subsequent terminal
    // event was recorded at. The version-regression guard below exists to
    // reject genuinely stale RESENDS, not to referee the one transition that
    // must always be believed: a row's first arrival at a terminal status is
    // authoritative settlement truth and can never be outranked by heartbeat
    // noise. Without this, that guard could reject the terminal payload on
    // every subsequent poll forever, leaving a "running" card on screen after
    // the DB row had already settled in an already-open window (a fresh
    // reload was unaffected because it starts with no cached prior).
    if (nextTerminal && !priorTerminal) return normalized ? mergeExplicit(prior, next) : normalizeItem(mergeExplicit(prior, next));
    // An authoritative active-feed snapshot can prove that a row moved out of
    // a gate even when its transport version trails the cached hold record.
    // Placement change is the stronger fact here; retaining the old object
    // would keep the selector generation (and its rendered hold) unchanged.
    if (!allowVersionRegression && priorVersion > 0 && nextVersion > 0 && nextVersion < priorVersion) return prior;
    if (priorTerminal && nextTerminal && nextVersion === priorVersion) {
      const priorRank = TERMINAL_RANK[statusOf(prior)] || 0;
      const nextRank = TERMINAL_RANK[statusOf(next)] || 0;
      if (nextRank < priorRank) return prior;
    }
    const merged = mergeExplicit(prior, next);
    return normalized ? merged : normalizeItem(merged);
  }

  function createPipelineState() {
    return Object.freeze({ itemsByKey: Object.freeze({}), order: Object.freeze([]), revision: 0 });
  }

  function _reduceUpserts(state, items, options = {}) {
    const current = state || createPipelineState();
    const nextByKey = options.replace ? {} : { ...current.itemsByKey };
    const nextOrder = options.replace ? [] : current.order.slice();
    const seen = new Set();
    let changed = false;

    for (const raw of Array.isArray(items) ? items : []) {
      const incoming = normalizeItem(raw);
      // The restore snapshot is a paint-time cache, not a second authority.
      // Its fields must never survive beneath the first live item merely because
      // that live payload omitted a now-empty optional field.
      if (options.startupSnapshot === true) {
        Object.defineProperty(incoming, '_rpStartupSnapshot', { value: true, configurable: true });
      }
      const key = String(incoming.renderKey || '');
      if (!key) continue;
      const prior = current.itemsByKey[key] || nextByKey[key] || null;
      // A full poll that omits the advisory clears an earlier waiting-card warning.
      if (options.replace && prior?.mergePrediction && !incoming.mergePrediction) incoming.mergePrediction = null;
      // Only the authoritative queue feed's explicit server section
      // may correct a stale terminal-looking cache entry back to active. This
      // keeps the ordinary stale-resend guard intact for payloads that merely
      // repeat `status` without proving current database placement.
      const incomingResolution = sectionResolution(incoming);
      const priorResolution = sectionResolution(prior);
      const incomingSection = incomingResolution.resolved ? incomingResolution.section : '';
      const priorSection = priorResolution.resolved ? priorResolution.section : '';
      // #7910d — a prior row that cannot name a server-authored lane is not
      // placement authority. Asking must not throw (that killed the whole poll),
      // and the invalid row cannot keep its key by winning on version ordering:
      // a valid incoming row replaces it outright. An invalid incoming row still
      // takes the ordinary merge path so direct store callers keep their old
      // semantics.
      const invalidPriorReplaced = !!prior && !priorSection && incomingSection !== '';
      const startupCacheReplaced = prior?._rpStartupSnapshot === true && options.startupSnapshot !== true;
      const authoritativePlacementCorrection = options.authoritativeForNonTerminal === true
        && incomingSection !== ''
        && incomingSection !== 'history'
        && !isTerminalStatus(statusOf(incoming))
        && (!prior || !priorSection || incomingSection !== priorSection);
      const merged = invalidPriorReplaced || startupCacheReplaced
        ? incoming
        : mergeCanonical(
          prior,
          incoming,
          options.version,
          options.allowTerminalRegression === true || authoritativePlacementCorrection,
          true,
          authoritativePlacementCorrection,
        );
      if (!Object.prototype.hasOwnProperty.call(nextByKey, key)) nextOrder.push(key);
      if (prior && sameValueIgnoringVolatile(prior, merged)) {
        // Volatile-only tick (elapsed/updatedAt): keep the PRIOR object
        // identity so the final same-state check below can collapse to
        // `current` — no revision bump, no reconcile plan. Visible run timers
        // are safe: they tick from data-started/START timestamps via
        // _rpTickRelativeAgoLabels, never from this store's item.elapsed.
        nextByKey[key] = prior;
      } else {
        nextByKey[key] = merged;
        changed = true;
      }
      seen.add(key);
    }

    if (options.replace && !options.authoritativeForSelectedWindow) {
      // Absence in a filtered snapshot is not deletion (#5912). Poll snapshots are
      // filtered by the server (days window) and may be narrowed by activeOnly /
      // limit, so a row that falls outside the window is simply not present in
      // `items` — it has NOT been deleted. Dropping it here made live cards vanish
      // for tens of seconds and resurface on the next wider poll. Retain every
      // prior row the snapshot did not mention, verbatim. A card is removed only by
      // an explicit REMOVE_ITEM or a terminal SSE_TRANSITION — never by omission,
      // UNLESS the caller has told us this snapshot is authoritativeForNonTerminal
      // (#5958): an activeOnly, non-capped /queue/all response enumerates every
      // currently non-terminal item across all sources (queue rows, outbound,
      // drafts) with no windowing, so a previously-tracked non-terminal item
      // missing from it is provably gone server-side (e.g. cancel-and-delete),
      // not merely outside a narrower view. Terminal/history rows are still
      // always retained here — activeOnly never enumerates them, so their
      // absence tells us nothing. A complete selected-window read opts out of
      // this retention: its rows are the current population for that exact UI
      // window, so carrying a prior payload forward makes counts and listings
      // disagree with the selected filter.
      for (const key of current.order) {
        if (seen.has(key)) continue;
        const existing = current.itemsByKey[key];
        // `partial` is actionable active-feed work even though completion and
        // retry bookkeeping still treats it as a terminal verdict. An uncapped
        // activeOnly snapshot is authoritative for it just like every other
        // non-history row; ordinary/windowed snapshots remain omission-safe.
        const authoritativeActive = existing
          && (statusOf(existing) === 'partial' || !isTerminalStatus(statusOf(existing)));
        if (options.authoritativeForNonTerminal && authoritativeActive) continue;
        nextByKey[key] = existing;
        nextOrder.push(key);
      }
    }

    const dedupedOrder = [...new Set(nextOrder)].filter((key) => nextByKey[key]);
    if (!changed && sameValue(current.order, dedupedOrder) && sameValue(current.itemsByKey, nextByKey)) return current;
    return Object.freeze({
      itemsByKey: Object.freeze(nextByKey),
      order: Object.freeze(dedupedOrder),
      revision: current.revision + 1,
    });
  }

  function reducePipeline(state, action) {
    const current = state || createPipelineState();
    if (!action || typeof action !== 'object') return current;
    const dismissedRenderKeys = new Set(Array.isArray(action.dismissedRenderKeys)
      ? action.dismissedRenderKeys.map(String)
      : []);
    const acceptsIncomingItem = (item) => !dismissedRenderKeys.has(String(normalizeItem(item).renderKey || ''));
    switch (action.type) {
      case 'POLL_SNAPSHOT': {
        const pollItems = Array.isArray(action.items) ? action.items : [];
        return _reduceUpserts(current, dismissedRenderKeys.size > 0 ? pollItems.filter(acceptsIncomingItem) : pollItems, {
          replace: true,
          provisional: action.provisional === true,
          startupSnapshot: action.startupSnapshot === true,
          version: action.version,
          authoritativeForNonTerminal: action.authoritativeForNonTerminal === true,
          authoritativeForSelectedWindow: action.authoritativeForSelectedWindow === true,
        });
      }
      case 'SSE_TRANSITION':
      case 'COMPLETION_OVERLAY':
      case 'OPTIMISTIC_ACTION':
        if (action.type !== 'OPTIMISTIC_ACTION' && !acceptsIncomingItem(action.item || action.patch)) return current;
        return _reduceUpserts(current, [action.item || action.patch], {
          replace: false,
          version: action.version,
          allowTerminalRegression: action.type === 'OPTIMISTIC_ACTION',
        });
      case 'REMOVE_ITEM': {
        const key = String(action.renderKey || '');
        if (!key || !current.itemsByKey[key]) return current;
        const nextByKey = { ...current.itemsByKey };
        delete nextByKey[key];
        return Object.freeze({
          itemsByKey: Object.freeze(nextByKey),
          order: Object.freeze(current.order.filter((entry) => entry !== key)),
          revision: current.revision + 1,
        });
      }
      default:
        return current;
    }
  }

  function createOverlayState(limit = DEFAULT_OVERLAY_LIMIT) {
    return Object.freeze({
      entries: Object.freeze({}),
      order: Object.freeze([]),
      limit: Math.max(10, Number(limit) || DEFAULT_OVERLAY_LIMIT),
      revision: 0,
    });
  }

  function overlayEntry(state, key) {
    return state?.entries?.[key] || null;
  }

  function _replaceOverlayEntry(state, key, patch) {
    const current = state || createOverlayState();
    const previous = current.entries[key] || null;
    const next = Object.freeze(mergeExplicit(previous || { renderKey: key }, patch));
    if (previous && sameValue(previous, next)) return current;
    const entries = { ...current.entries, [key]: next };
    const order = current.order.includes(key) ? current.order.slice() : [...current.order, key];
    return Object.freeze({
      ...current,
      entries: Object.freeze(entries),
      order: Object.freeze(order),
      revision: current.revision + 1,
    });
  }

  function reduceOverlay(state, action) {
    const current = state || createOverlayState();
    const key = String(action?.renderKey || '');
    if (!key) return current;
    switch (action.type) {
      case 'SET_EXPANDED': {
        return _replaceOverlayEntry(current, key, {
          expanded: action.expanded === true,
          lastTouched: Number(action.now) || 0,
        });
      }
      case 'SET_PROMPT_CONTENT':
        return _replaceOverlayEntry(current, key, {
          promptContent: action.content == null ? action.content : String(action.content),
          promptContentNote: action.note == null ? action.note : String(action.note),
          contentLoaded: action.loaded !== false,
          contentLoading: action.loading === true,
          lastTouched: Number(action.now) || 0,
        });
      case 'SET_DISMISSED':
        return _replaceOverlayEntry(current, key, {
          dismissed: action.dismissed === true,
          ...(action.dismissed === true ? { expanded: false } : {}),
          lastTouched: Number(action.now) || 0,
        });
      case 'SET_OPTIMISTIC':
        return _replaceOverlayEntry(current, key, {
          optimisticGuard: action.guard == null ? null : action.guard,
          lastTouched: Number(action.now) || 0,
        });
      case 'SET_PENDING_INTERACTION':
        return _replaceOverlayEntry(current, key, {
          pendingInteraction: action.pending == null ? null : action.pending,
          lastTouched: Number(action.now) || 0,
        });
      case 'SET_SECTION_PRESENTATION':
        return _replaceOverlayEntry(current, key, {
          sectionPresentation: action.presentation == null
            ? null
            : { ...(overlayEntry(current, key)?.sectionPresentation || {}), ...action.presentation },
          lastTouched: Number(action.now) || 0,
        });
      case 'REMOVE_ITEM': {
        if (!current.entries[key]) return current;
        const entries = { ...current.entries };
        delete entries[key];
        return Object.freeze({
          ...current,
          entries: Object.freeze(entries),
          order: Object.freeze(current.order.filter((entryKey) => entryKey !== key)),
          revision: current.revision + 1,
        });
      }
      default:
        return current;
    }
  }

  function pruneOverlay(state, liveKeys, options = {}) {
    const current = state || createOverlayState(options.limit);
    const limit = Math.max(10, Number(options.limit) || current.limit || DEFAULT_OVERLAY_LIMIT);
    const live = new Set(Array.from(liveKeys || [], String));
    const protectedKey = String(options.protectedKey || '');
    const entries = { ...current.entries };
    let order = current.order.filter((key) => entries[key]);
    const removable = order
      .filter((key) => key !== protectedKey && !live.has(key))
      .sort((a, b) => {
        const left = Number(entries[a]?.lastTouched || 0);
        const right = Number(entries[b]?.lastTouched || 0);
        return left - right || a.localeCompare(b);
      });
    while (order.length > limit && removable.length) {
      const key = removable.shift();
      delete entries[key];
      order = order.filter((entry) => entry !== key);
    }
    if (order.length > limit) {
      for (const key of order.slice()) {
        if (order.length <= limit) break;
        if (key === protectedKey) continue;
        const entry = entries[key];
        if (entry?.expanded || entry?.pendingInteraction || entry?.optimisticGuard) continue;
        delete entries[key];
        order = order.filter((entryKey) => entryKey !== key);
      }
    }
    if (order.length > limit) {
      for (const key of order.slice()) {
        if (order.length <= limit) break;
        if (key === protectedKey) continue;
        delete entries[key];
        order = order.filter((entryKey) => entryKey !== key);
      }
    }
    if (sameValue(entries, current.entries) && sameValue(order, current.order)) return current;
    return Object.freeze({
      ...current,
      entries: Object.freeze(entries),
      order: Object.freeze(order),
      limit,
      revision: current.revision + 1,
    });
  }

  // Terminal history has one timestamp authority. Producers have historically
  // used `time`, `timestamp`, and `date` for projected completion records, but
  // completedAt/completed_at remain canonical whenever present. Never fall back
  // to updated/created/observed time: those describe a different event.
  const TERMINAL_COMPLETION_TIMESTAMP_FIELDS = Object.freeze([
    'completedAt', 'completed_at',
    'time', 'timestamp', 'date',
    'finishedAt', 'finished_at', 'endedAt', 'ended_at',
    'terminalAt', 'terminal_at',
  ]);

  // The end-evidence stamps resolveTerminalCompletionTimestamp() reads ahead of
  // the producer vocabulary above. Same names as the shared contract's
  // RUN_END_EVIDENCE_FIELDS and its snake_case columns.
  const TERMINAL_END_EVIDENCE_FIELDS = Object.freeze([
    'lastStreamActivityAt', 'last_stream_activity_at',
    'reportSeenAt', 'report_seen_at',
    'commitVerifiedAt', 'commit_verified_at',
  ]);

  function parseTerminalCompletionTimestamp(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
    const raw = String(value ?? '').trim();
    if (!raw) return 0;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
      ? raw.replace(' ', 'T') + (raw.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z')
      : raw;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function resolveTerminalCompletionTimestamp(item) {
    // #7579 — the shared run-dating authority first: end evidence (completed_at
    // when it reflects the run, else last stream activity / report time /
    // verified commit time) in the same order the server's /queue/all window
    // filter uses, with a repair's stamps skipped on a row that records a
    // resolution. The producer vocabulary below stays as the fallback for
    // projected records that carry only time/timestamp/date/finishedAt.
    if (typeof contract?.resolveRunEndTime === 'function') {
      const runEnd = contract.resolveRunEndTime(item);
      const runEndMs = Number(runEnd?.ms);
      if (Number.isFinite(runEndMs) && runEndMs > 0) {
        return Object.freeze({ value: runEnd.value, ms: runEndMs });
      }
    }
    for (const field of TERMINAL_COMPLETION_TIMESTAMP_FIELDS) {
      const value = item?.[field];
      const ms = parseTerminalCompletionTimestamp(value);
      if (ms > 0) return Object.freeze({ value, ms });
    }
    return null;
  }

  function completionTime(item) {
    return resolveTerminalCompletionTimestamp(item)?.ms || 0;
  }

  /**
   * The timestamp a date window compares, which is NOT the same question as
   * "when was this finished": end evidence first, then the run's own activity
   * stamps, so a row with no finish time belongs to one window instead of every
   * window. Same vocabulary and same order as the server's window filter, so the
   * two cannot disagree about a row's window. Returns 0 only for an item nothing
   * can date, which then matches no bounded window rather than all of them.
   */
  function windowTime(item) {
    const activity = typeof contract?.resolveRunActivityTime === 'function'
      ? contract.resolveRunActivityTime(item)
      : null;
    const activityMs = Number(activity?.ms);
    if (Number.isFinite(activityMs) && activityMs > 0) return activityMs;
    return completionTime(item);
  }

  function historyIdentity(item) {
    return [item?.project ?? item?.slug ?? '', item?.promptNumber ?? item?.prompt_number ?? '', item?.id ?? item?.renderKey ?? '']
      .map((value) => String(value))
      .join('\u0000');
  }

  function historyStructuralItem(item) {
    const structural = { ...(item || {}) };
    for (const field of TERMINAL_COMPLETION_TIMESTAMP_FIELDS) delete structural[field];
    // #7579 — end-evidence stamps the completion resolver now reads too. A late
    // report/commit stamp moves the card's finished label without changing its
    // DOM structure, which is the in-place patch this fingerprint exists for.
    for (const field of TERMINAL_END_EVIDENCE_FIELDS) delete structural[field];
    return structural;
  }

  function itemMatchesFilters(item, options = {}) {
    if (typeof options.includeItem === 'function' && options.includeItem(item) !== true) return false;
    if (options.project && String(item.project || item.slug || '') !== String(options.project)) return false;
    if (options.search) {
      const needle = String(options.search).toLowerCase();
      const haystack = [
        item.project, item.projectName, item.promptNumber, item.title, item.content,
        item.notes, item.status, item.verdict, item.finalState,
      ].filter((value) => value != null).join(' ').toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    if (options.feedFilter === 'errors') {
      if (item?.pipelineOutcome?.kind !== 'actionable_failure' || item.pipelineOutcome.actionAvailable !== true) return false;
    }
    if (Number.isFinite(Number(options.sinceMs)) && windowTime(item) < Number(options.sinceMs)) return false;
    if (Number.isFinite(Number(options.untilMs)) && windowTime(item) > Number(options.untilMs)) return false;
    if (options.allowedKeys && !options.allowedKeys.has(String(item.renderKey))) return false;
    return true;
  }

  function isDismissedPipelineItem(overlay, item) {
    return overlay?.entries?.[item?.renderKey]?.dismissed === true;
  }

  function selectHistoryViewModels(state, overlay, options = {}) {
    const canonical = state || createPipelineState();
    const client = overlay || createOverlayState();
    const historyItems = canonical.order
      .map((key) => canonical.itemsByKey[key])
      .filter((item) => item && derivePresentation(item).section === 'history')
      .filter((item) => !isDismissedPipelineItem(client, item))
      .filter((item) => itemMatchesFilters(item, options));
    const models = historyItems
      .map((item) => {
        const clientState = client.entries[item.renderKey] || {};
        const renderedItem = {
          ...item,
          ...(clientState.contentLoaded ? {
            content: clientState.promptContent,
            contentOmitted: false,
          } : {}),
        };
        const presentation = derivePresentation(renderedItem);
        return Object.freeze({
          renderKey: item.renderKey,
          item: Object.freeze(renderedItem),
          overlay: Object.freeze({ ...clientState }),
          completion: resolveTerminalCompletionTimestamp(item),
          presentation,
          structuralFingerprint: stableStringify({
            // A completion timestamp can arrive after the terminal status. It
            // changes the card's position and its finished label, not its DOM
            // structure, so it is patched in place before keyed reordering.
            item: historyStructuralItem(item),
            optimisticGuard: clientState.optimisticGuard ?? null,
            pendingInteraction: clientState.pendingInteraction ?? null,
            sectionPresentation: presentation,
            densityMode: options.densityMode ?? null,
            sectionCollapsed: options.sectionCollapsed === true,
          }),
          visibleFingerprint: stableStringify({
            item: renderedItem,
            presentation,
            expanded: clientState.expanded === true,
            contentLoaded: clientState.contentLoaded === true,
            contentLoading: clientState.contentLoading === true,
            pendingInteraction: clientState.pendingInteraction ?? null,
            densityMode: options.densityMode ?? null,
            sectionCollapsed: options.sectionCollapsed === true,
          }),
        });
      })
      .sort((left, right) => {
        const leftTime = left.completion?.ms || 0;
        const rightTime = right.completion?.ms || 0;
        // Timestamped cards always come first. A missing authoritative
        // completion time is deliberately not replaced with observation time.
        if (Boolean(rightTime) !== Boolean(leftTime)) return rightTime ? 1 : -1;
        if (rightTime !== leftTime) return rightTime - leftTime;
        // Queue row IDs are permitted only for genuine timestamp ties.
        if (leftTime && rightTime) {
          const leftQueue = Number(left.item.queueRowId);
          const rightQueue = Number(right.item.queueRowId);
          if (Number.isFinite(leftQueue) && Number.isFinite(rightQueue) && rightQueue !== leftQueue) return rightQueue - leftQueue;
        }
        return historyIdentity(right.item).localeCompare(historyIdentity(left.item));
      });
    const limit = Number(options.limit);
    return Number.isFinite(limit) && limit >= 0 ? models.slice(0, limit) : models;
  }

  function activeSortTime(item) {
    for (const value of [item?.updatedAt, item?.updated_at, item?.time, item?.timestamp, item?.createdAt, item?.created_at]) {
      if (value == null || value === '') continue;
      const parsed = typeof value === 'number' ? value : Date.parse(String(value));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
  }

  const RUNNING_VOLATILE_FIELDS = new Set([
    '_fingerprint', '_historyVersion', 'activity', 'cost', 'costTotal', 'costUsd', 'elapsed', 'elapsedMs',
    'heartbeatAgeMinutes', 'heartbeatLastBeatAt', 'heartbeatLostNotified', 'heartbeatStale',
    'inputTokens', 'lastActivityAt', 'lastOutputAt', 'liveOutput', 'liveProcess', 'output', 'outputActivity',
    'outputTokens', 'progress', 'progressMessage', 'progressPct', 'silentFlashMessage',
    'silentMinutes', 'silentStuck', 'tokenCount', 'tokens', 'totalCost', 'totalTokens',
    'revision', 'seq', 'sequence', 'updated_at', 'updatedAt',
  ]);

  function runningStructuralFingerprint(item, clientState) {
    const structuralItem = {};
    Object.entries(item || {}).forEach(([key, value]) => {
      if (!RUNNING_VOLATILE_FIELDS.has(key)) structuralItem[key] = value;
    });
    return stableStringify({
      item: structuralItem,
      optimisticGuard: clientState.optimisticGuard ?? null,
      pendingInteraction: clientState.pendingInteraction ?? null,
      sectionPresentation: clientState.sectionPresentation ?? null,
      densityMode: clientState.densityMode ?? null,
      sectionCollapsed: clientState.sectionCollapsed === true,
    });
  }

  function selectSectionViewModels(state, overlay, section, options = {}) {
    const canonical = state || createPipelineState();
    const client = overlay || createOverlayState();
    const cache = selectorCacheFor(canonical, client);
    const cacheKey = selectorCacheKey(canonical, client, section, options);
    const cached = selectorCacheRead(cache, cacheKey);
    if (cached) return cached;
    selectorCacheInstrumentation.derivations += 1;
    if (section === 'history') {
      selectorCacheInstrumentation.historyDerivations += 1;
      return selectorCacheWrite(cache, cacheKey, selectHistoryViewModels(canonical, client, options));
    }
    const models = canonical.order
      .map((key) => canonical.itemsByKey[key])
      .filter((item) => item && derivePresentation(item).section === section)
      .filter((item) => !isDismissedPipelineItem(client, item))
      .filter((item) => itemMatchesFilters(item, options))
      .map((item) => {
        const clientState = client.entries[item.renderKey] || {};
        const renderedItem = {
          ...item,
          ...(clientState.contentLoaded ? {
            content: clientState.promptContent,
            contentOmitted: false,
          } : {}),
        };
        const presentation = derivePresentation(renderedItem);
        const visibleFingerprint = stableStringify({
          item: renderedItem,
          expanded: clientState.expanded === true,
          contentLoaded: clientState.contentLoaded === true,
          contentLoading: clientState.contentLoading === true,
          optimisticGuard: clientState.optimisticGuard ?? null,
          pendingInteraction: clientState.pendingInteraction ?? null,
          sectionPresentation: presentation,
          densityMode: options.densityMode ?? null,
          sectionCollapsed: options.sectionCollapsed === true,
        });
        return Object.freeze({
          renderKey: item.renderKey,
          item: Object.freeze(renderedItem),
          overlay: Object.freeze({ ...clientState }),
          presentation,
          sortTime: activeSortTime(item),
          structuralFingerprint: section === 'running'
            ? runningStructuralFingerprint(renderedItem, { ...clientState, sectionPresentation: presentation, densityMode: options.densityMode, sectionCollapsed: options.sectionCollapsed })
            : stableStringify({
                item,
                optimisticGuard: clientState.optimisticGuard ?? null,
                pendingInteraction: clientState.pendingInteraction ?? null,
                sectionPresentation: presentation,
                densityMode: options.densityMode ?? null,
                sectionCollapsed: options.sectionCollapsed === true,
              }),
          visibleFingerprint,
        });
      })
      .sort((left, right) => {
        const leftQueue = Number(left.item.queueRowId || 0);
        const rightQueue = Number(right.item.queueRowId || 0);
        if (rightQueue !== leftQueue) return rightQueue - leftQueue;
        if (right.sortTime !== left.sortTime) return right.sortTime - left.sortTime;
        return left.renderKey.localeCompare(right.renderKey);
      });
    const limit = Number(options.limit);
    return selectorCacheWrite(
      cache,
      cacheKey,
      Number.isFinite(limit) && limit >= 0 ? models.slice(0, limit) : models,
    );
  }

  function createReconcileMetrics() {
    return {
      inserts: 0,
      removals: 0,
      replacements: 0,
      moves: 0,
      fieldPatches: 0,
      scrollWrites: 0,
      overlayLosses: 0,
    };
  }

  function moveNodePreservingFocus(rootElement, node, before) {
    const active = rootElement?.ownerDocument?.activeElement || null;
    const focused = active && (active === node || node?.contains?.(active)) ? active : null;
    rootElement.insertBefore(node, before || null);
    if (focused && rootElement.ownerDocument?.activeElement !== focused) {
      try { focused.focus({ preventScroll: true }); } catch { try { focused.focus(); } catch {} }
    }
  }

  function createKeyedSectionReconcilePlan(rootElement, viewModels, adapter, metrics = createReconcileMetrics()) {
    if (!rootElement || !adapter) return null;
    const desired = Array.isArray(viewModels) ? viewModels : [];
    const existing = new Map();
    Array.from(rootElement.children || []).forEach((node) => {
      const key = node?.dataset?.renderKey;
      if (key) existing.set(String(key), node);
    });
    return {
      rootElement,
      desired,
      adapter,
      metrics,
      existing,
      keep: new Set(),
      cursor: rootElement.firstElementChild,
      desiredIndex: 0,
      removalNodes: null,
      removalIndex: 0,
      done: false,
      wholeSectionTraversals: 1,
    };
  }

  function reconcileKeyedSectionPlanSlice(plan, options = {}) {
    if (!plan || plan.done) return { done: true, processed: 0, phase: 'complete' };
    const maxOperations = Number.isFinite(Number(options.maxOperations))
      ? Math.max(1, Number(options.maxOperations))
      : Number.POSITIVE_INFINITY;
    const shouldYield = typeof options.shouldYield === 'function' ? options.shouldYield : () => false;
    const { rootElement, desired, adapter, metrics, existing, keep } = plan;
    let processed = 0;

    while (plan.desiredIndex < desired.length && processed < maxOperations && !shouldYield()) {
      const model = desired[plan.desiredIndex++];
      processed++;
      const key = String(model.renderKey);
      let node = existing.get(key) || null;
      let inserted = false;
      let relocated = false;
      // The interaction lock holds MOTION, never INFORMATION. A locked card still
      // receives its in-place content patch; only operations that relocate or
      // recreate the node (replace, move) are deferred until the lock clears.
      let locked = false;
      if (!node && typeof adapter.findNode === 'function') {
        node = adapter.findNode(key, model, rootElement) || null;
        if (node && node.parentElement !== rootElement) {
          locked = adapter.isInteractionLocked?.(node, model) === true;
          if (locked) {
            adapter.markDeferred?.('relocate', node, model);
            continue;
          }
          adapter.markMutation?.('relocate', node, model);
          moveNodePreservingFocus(rootElement, node, plan.cursor);
          metrics.moves++;
          relocated = true;
          if (adapter.relocateNode?.(node, model, rootElement) === true) {
            node.dataset.historyFingerprint = model.visibleFingerprint;
            node.dataset.structuralFingerprint = model.structuralFingerprint || model.visibleFingerprint;
            metrics.fieldPatches++;
          }
        }
      }
      if (!node) {
        // An insert shifts every card after it. An adapter holding all motion (the
        // operator's cursor is in the Pipeline) defers it; the first reconcile after
        // the hold releases lands it.
        if (adapter.shouldDeferInsert?.(model, rootElement) === true) {
          adapter.markDeferred?.('insert', null, model);
          continue;
        }
        node = adapter.createNode(model);
        if (!node) continue;
        node.dataset.renderKey = key;
        node.dataset.historyFingerprint = model.visibleFingerprint;
        node.dataset.structuralFingerprint = model.structuralFingerprint || model.visibleFingerprint;
        adapter.markMutation?.('insert', node, model);
        rootElement.insertBefore(node, plan.cursor || null);
        metrics.inserts++;
        inserted = true;
        adapter.didMount?.(node, model);
      } else {
        if (!relocated) locked = adapter.isInteractionLocked?.(node, model) === true;
        const visibleFingerprintChanged = node.dataset.historyFingerprint !== model.visibleFingerprint;
        const adapterPatchNeeded = typeof adapter.needsPatch === 'function'
          && adapter.needsPatch(node, model, rootElement) === true;
        if (visibleFingerprintChanged || adapterPatchNeeded) {
          const structuralFingerprint = model.structuralFingerprint || model.visibleFingerprint;
          // Content is never withheld: attempt the in-place field patch even while the
          // card is locked. A patch only succeeds when the structural fingerprint is
          // unchanged, so it can never smuggle motion past the lock.
          const canPatch = node.dataset.structuralFingerprint === structuralFingerprint
            && typeof adapter.patchNode === 'function'
            && adapter.patchNode(node, model, adapter.preparedNode?.(model) || null) === true;
          if (canPatch) {
            node.dataset.historyFingerprint = model.visibleFingerprint;
            node.dataset.structuralFingerprint = structuralFingerprint;
            adapter.markMutation?.('field-patch', node, model);
            metrics.fieldPatches++;
          } else if (!locked) {
            const replacement = adapter.createNode(model);
            if (replacement) {
              const replacedCursor = node === plan.cursor;
              replacement.dataset.renderKey = key;
              replacement.dataset.historyFingerprint = model.visibleFingerprint;
              replacement.dataset.structuralFingerprint = structuralFingerprint;
              adapter.markMutation?.('replace', node, model);
              adapter.willUnmount?.(node, model);
              node.replaceWith(replacement);
              node = replacement;
              adapter.didMount?.(node, model);
              if (replacedCursor) plan.cursor = replacement;
              metrics.replacements++;
            }
          } else {
            adapter.markDeferred?.('replace', node, model);
          }
          // Locked with a structural change that could not be applied in place: the
          // node is left untouched and its historyFingerprint is NOT advanced, so the
          // replace is retried on the next reconcile once the lock clears. Leaving it
          // pending is deliberate — marking it up to date would turn the deferral into
          // a silent drop.
        }
      }
      keep.add(node);
      adapter.didRetain?.(node, model);
      // A locked card is never moved: relocating the node the reader is engaged with
      // is exactly the motion the lock exists to hold. Non-locked cards still flow
      // around it, so the deferred ordering is corrected on the reconcile after unlock.
      if (!inserted && !locked && node !== plan.cursor) {
        adapter.markMutation?.('move', node, model);
        moveNodePreservingFocus(rootElement, node, plan.cursor);
        metrics.moves++;
      } else if (!inserted && locked && node !== plan.cursor) {
        adapter.markDeferred?.('move', node, model);
      }
      plan.cursor = node.nextElementSibling;
    }

    if (plan.desiredIndex < desired.length) {
      return { done: false, processed, phase: 'desired', desiredIndex: plan.desiredIndex, removalIndex: 0 };
    }
    if (!plan.removalNodes) plan.removalNodes = Array.from(rootElement.children || []);
    while (plan.removalIndex < plan.removalNodes.length && processed < maxOperations && !shouldYield()) {
      const node = plan.removalNodes[plan.removalIndex++];
      processed++;
      if (!node?.dataset?.renderKey || keep.has(node)) continue;
      if (adapter.shouldDeferRemoval?.(node, rootElement) === true) {
        adapter.markDeferred?.('remove', node, null);
        continue;
      }
      adapter.markMutation?.('remove', node, null);
      adapter.willUnmount?.(node, null);
      node.remove();
      metrics.removals++;
    }
    plan.done = plan.removalIndex >= plan.removalNodes.length;
    return {
      done: plan.done,
      processed,
      phase: plan.done ? 'complete' : 'removal',
      desiredIndex: plan.desiredIndex,
      removalIndex: plan.removalIndex,
    };
  }

  function reconcileKeyedSection(rootElement, viewModels, adapter, metrics = createReconcileMetrics()) {
    const plan = createKeyedSectionReconcilePlan(rootElement, viewModels, adapter, metrics);
    if (!plan) return metrics;
    while (!plan.done) reconcileKeyedSectionPlanSlice(plan);
    return metrics;
  }

  const reconcileKeyedHistory = reconcileKeyedSection;

  function selectPresentationProjection(state) {
    const canonical = state || createPipelineState();
    return Object.freeze(canonical.order
      .map((key) => canonical.itemsByKey[key])
      .filter(Boolean)
      .map((item) => Object.freeze({
        item,
        presentation: derivePresentation(item),
        renderKey: item.renderKey,
      })));
  }

  function selectHeaderCounts(state, population = null) {
    const counts = Object.fromEntries(PIPELINE_HEADER_SECTIONS.map((section) => [section, 0]));
    const entries = Array.isArray(population)
      ? population.map((item) => ({ item, presentation: derivePresentation(item) }))
      : selectPresentationProjection(state);
    for (const entry of entries) {
      const bucket = entry.presentation.headerCountBucket;
      if (bucket && Object.prototype.hasOwnProperty.call(counts, bucket)) counts[bucket] += 1;
    }
    return Object.freeze(counts);
  }

  function selectHeaderDisplayCounts(state, population = null) {
    const counts = Object.fromEntries(PIPELINE_HEADER_DISPLAY_BUCKETS.map((bucket) => [bucket, 0]));
    const entries = Array.isArray(population)
      ? population.map((item) => ({ item, presentation: derivePresentation(item) }))
      : selectPresentationProjection(state);
    let headerEligibleCount = 0;
    for (const entry of entries) {
      if (entry.presentation.terminal) continue;
      const bucket = entry.presentation.headerDisplayBucket;
      // History and Needs attention remain real rendered sections, but neither
      // belongs to the compact live header. Exclude both from conservation so
      // an admitted attention row cannot inflate Queued/Running or trip the
      // displayed-total invariant.
      if (['history', 'needs-attention'].includes(entry.presentation.section)) continue;
      headerEligibleCount += 1;
      if (bucket && Object.prototype.hasOwnProperty.call(counts, bucket)) counts[bucket] += 1;
    }
    const displayedTotal = PIPELINE_HEADER_DISPLAY_BUCKETS
      .reduce((total, bucket) => total + counts[bucket], 0);
    if (displayedTotal !== headerEligibleCount) {
      throw new Error(`Pipeline header total mismatch: displayed ${displayedTotal}, rendered ${headerEligibleCount}`);
    }
    return Object.freeze(counts);
  }

  return {
    DEFAULT_OVERLAY_LIMIT,
    SELECTOR_CACHE_MAX_ENTRIES,
    PIPELINE_HEADER_SECTIONS,
    PIPELINE_HEADER_DISPLAY_BUCKETS,
    PIPELINE_HEADER_DISPLAY_LABELS,
    PIPELINE_HEADER_DISPLAY_TITLES,
    PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET,
    PIPELINE_SECTIONS,
    PIPELINE_SECTION_LABELS,
    completionTime,
    createOverlayState,
    createPipelineState,
    createReconcileMetrics,
    createKeyedSectionReconcilePlan,
    derivePresentation,
    resolveWorkElapsedSeconds,
    isTerminalStatus,
    itemVersion,
    mergeCanonical,
    normalizeItem,
    partitionPipelineView,
    pipelineFilterMatches,
    hasServerAuthoredSection,
    sectionResolution,
    dependencyTokens,
    gateHoldInfo,
    isDependencyWaiting,
    pruneOverlay,
    reconcileKeyedHistory,
    reconcileKeyedSection,
    reconcileKeyedSectionPlanSlice,
    reduceOverlay,
    reducePipeline,
    resetSelectorCacheInstrumentation,
    resolveTerminalCompletionTimestamp,
    selectPipelineRenderWindow,
    selectHeaderCounts,
    selectHeaderDisplayCounts,
    selectHistoryViewModels,
    selectPresentationProjection,
    selectSectionViewModels,
    selectorCacheInstrumentationSnapshot,
    selectorInputsFingerprint,
    stableStringify,
    syntheticRenderKey,
  };
}));
