// Orbit demo mode — the live timeline, user-write handlers and scenes. Owner: fixtures/scenario workstream.
//
// A looping story drives the dashboard exactly like a real server would: state is mutated in
// __demo.state.queue, the matching SSE events are emitted on /events/stream, and the fixture
// functions in queue.js read that state on the dashboard's next fetch.
//
//   approve → queued → running (cli.startSession) → shipped (cli.endSession) → a new prompt lands on the Launchpad
//
// Public surface (for scenes, the CLI workstream and the capture script):
//   __demo.scenario   { play(), pause(), reset(), api, timing, running, cycle }
//   __demo.scenes     { name: { title, run } }
//   __demo.ui         small helpers that drive the dashboard UI (openPipeline, openProject, ...)
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const Q = S.Q;
  const cast = S.cast;
  const fx = demo.fixtures;
  const { sqlTime, iso, sleep } = U;
  // Events raised while a write handler runs are held back ~350 ms so they arrive after the HTTP response,
  // the way a real server's SSE push follows the request the dashboard is still settling.
  let deferDepth = 0;
  const pendingEmits = [];
  const emit = (type, payload = {}) => { if (deferDepth > 0) pendingEmits.push({ type, ...payload }); else demo.sse.emit({ type, ...payload }); };
  const deferred = (fn) => {
    deferDepth += 1;
    try { return fn(); } finally {
      deferDepth -= 1;
      if (deferDepth === 0 && pendingEmits.length) { const batch = pendingEmits.splice(0); setTimeout(() => batch.forEach((e) => demo.sse.emit(e)), 350); }
    }
  };
  const wroute = (method, re, handler) => demo.route(method, re, (ctx) => deferred(() => handler(ctx)));
  const now = () => Date.now();
  const parseSql = (s) => Date.parse(String(s).replace(' ', 'T') + (/Z$/.test(String(s)) ? '' : 'Z'));

  // The Apollo window (an iframe of this page at #apollo) shares state with its parent; every write it makes is
  // forwarded to the parent's runtime so the parent's UI, SSE feed and timeline react.
  if (demo.frame === 'apollo') {
    demo.route('*', /.*/, async (ctx) => {
      if (ctx.method === 'GET' || ctx.method === 'HEAD') return undefined;
      if (/^\/(apollo|chat)(\/|$)|^\/api\/apollo(\/|$)/.test(ctx.path)) return undefined;
      try {
        const r = await window.parent.fetch(ctx.path + (ctx.url ? ctx.url.search : ''), { method: ctx.method, headers: { 'Content-Type': 'application/json' }, body: typeof ctx.body === 'string' ? ctx.body : (ctx.body ? JSON.stringify(ctx.body) : undefined) });
        const body = await r.json().catch(() => ({}));
        return { __status: r.status, __body: body };
      } catch { return undefined; }
    });
    return;
  }

  // ── backlog: what lands on the Launchpad next ──────────────────────────
  const BACKLOG = [
    { project: 'acme-web', description: 'Add keyboard shortcuts to the product grid', complexity: 'medium' },
    { project: 'pocket-notes', description: 'Guard the WAL migration on Android API 28', complexity: 'medium' },
    { project: 'acme-api', description: 'Add a per-key usage metrics endpoint', complexity: 'medium' },
    { project: 'acme-web', description: 'Empty and error states for the wishlist', complexity: 'low' },
    { project: 'pocket-notes', description: 'Reduce cold-start time below 1.5 seconds', complexity: 'medium' },
    { project: 'acme-api', description: 'Return rate-limit details in the problem+json body', complexity: 'low' },
    { project: 'acme-web', description: 'Persist the selected currency in a cookie', complexity: 'low' },
    { project: 'pocket-notes', description: 'Share sheet: export a note as Markdown', complexity: 'medium' },
    { project: 'acme-api', description: 'Add ETag support to catalog reads', complexity: 'medium' },
    { project: 'acme-web', description: 'Show a delivery estimate on the product page', complexity: 'medium' },
  ];
  const SUMMARIES = [
    'Implemented as described; tests added and passing, no unrelated files touched.',
    'Change is small and follows the existing patterns. Verified locally; the suite is green.',
    'Done. Added coverage for the new path and confirmed the old behaviour is unchanged.',
  ];

  const scn = (S.scn = {
    cycle: 0, timers: new Set(), started: false, backlogIndex: 0, cliStarted: new Set(),
    // ms from the start of a cycle
    timing: { approveAt: 9000, shipAt: 34000, startAt: 37000, landAt: 43000, cycleMs: 75000 },
  });

  const rows = (filter) => Q.items.filter(filter).sort((a, b) => a.queueRowId - b.queueRowId);
  const inSection = (name) => rows((r) => r.section === name);

  function nextNumber(slug) {
    const nums = Q.items.filter((r) => r.project === slug).map((r) => Number(r.promptNumber) || 0);
    return String(Math.max(...nums, cast.bySlug[slug].lastN) + 1);
  }
  // The sidebar's project status refresh is staggered behind the pipeline reconcile: two renders in the same
  // frame make the pipeline's conservation check log a transient 'missing card' diagnostic.
  const fireStatus = () => setTimeout(() => demo.sse.emit({ type: 'status-revision', revision: S.queue.dataVersion }), 2500);
  const fireQueue = (row) => {
    emit('queue-updated', { project: row.project, slug: row.project, queueRowId: row.queueRowId });
    if (demo.refreshNeedsYou) demo.refreshNeedsYou();
  };

  // ── CLI workstream hooks (optional) ────────────────────────────────────
  // The replay speaks the row's own agent: a project's script is used when it was written for that agent, otherwise
  // the generic script of that agent (the Acme API script is a Codex run; a Claude Code run there gets the generic one).
  function transcriptFor(row) {
    const all = demo.cliTranscripts || {};
    const want = row.runner || 'claude';
    const own = all[row.project];
    if (own && own.runner === want) return undefined;
    if (all.default && all.default.runner === want) return 'default';
    return Object.keys(all).find((k) => all[k] && all[k].runner === want);
  }
  function cliStart(row) {
    if (scn.cliStarted.has(row.queueRowId)) return;
    scn.cliStarted.add(row.queueRowId);
    try {
      if (demo.cli && typeof demo.cli.startSession === 'function') {
        demo.cli.startSession({ sessionId: row.sessionId, project: row.project, queueRowId: row.queueRowId,
          promptNumber: Number(row.promptNumber), description: row.description, transcript: transcriptFor(row) });
      }
    } catch (e) { console.warn('[demo] cli.startSession failed', e); }
  }
  function cliEnd(sessionId, verdict) {
    try {
      if (demo.cli && typeof demo.cli.endSession === 'function') demo.cli.endSession(sessionId, { verdict });
    } catch (e) { console.warn('[demo] cli.endSession failed', e); }
  }

  // ── state transitions (shared by the timeline and by user writes) ──────
  const api = (scn.api = {
    // Launchpad → Queued
    approve(row) {
      if (!row || row.section !== 'approval') return row;
      Q.transition(row, 'queued', { createdAt: parseSql(row.createdAt), position: inSection('launchpad').length + 1 });
      fireQueue(row); fireStatus();
      return row;
    },
    // Queued → Launchpad (the real "Unqueue": back to the Launchpad, number and content unchanged)
    unqueue(row) {
      if (!row || row.section === 'approval') return row;
      Q.transition(row, 'launchpad', { createdAt: parseSql(row.createdAt) });
      fireQueue(row); fireStatus();
      return row;
    },
    // Queued → Running. opts: { model, startedMinsAgo } (a model override picks its own agent, as a `model:` line does).
    start(row, opts = {}) {
      if (!row || row.section === 'running') return row;
      const r = U.rng(Number(row.promptNumber) * 13);
      const over = { startedAt: undefined, startedMinsAgo: opts.startedMinsAgo ?? (4 + Math.round(r() * 6)), sessionId: `demo-session-${row.promptNumber}` };
      if (opts.model) { over.model = opts.model; over.runner = undefined; }
      Q.transition(row, 'running', over);
      row.sessionId = `demo-session-${row.promptNumber}`;
      row.launchState = 'accepted';
      emit('prompt-started', { project: row.project, slug: row.project, queueRowId: row.queueRowId, promptNumber: row.promptNumber,
        status: 'running', resolvedModel: row.model, resolvedProvider: row.runner === 'codex' ? 'openai' : 'anthropic' });
      fireQueue(row); fireStatus();
      cliStart(row);
      return row;
    },
    // Running → Shipped (or partial / failed) with a completion record
    finish(row, verdict = 'shipped', extra = {}) {
      if (!row) return row;
      const sessionId = row.sessionId;
      const startedAt = row.startedAt ? parseSql(row.startedAt) : now() - 9 * 60000;
      const kind = verdict;
      const summary = extra.reportSummary || SUMMARIES[Number(row.promptNumber) % SUMMARIES.length];
      const generated = row.generated;
      Q.transition(row, kind, { startedAt, completedMinsAgo: 0, reportSummary: summary, ...extra });
      row.generated = generated;
      const terminalReason = row.terminalReason;
      cliEnd(sessionId, verdict);
      emit('prompt-completed', { project: row.project, slug: row.project, queueRowId: row.queueRowId, promptNumber: row.promptNumber,
        status: row.status, finalState: row.finalState, verdict: row.verdict, commit: row.commit, terminalReason,
        completedAt: row.completedAt, report_status: row.reportStatus, sessionId });
      emit('completion:appended', { project: row.project, slug: row.project, queueRowId: row.queueRowId, promptNumber: row.promptNumber,
        status: row.status === 'completed' ? 'completed' : row.status, commit: row.commit, completedAt: row.completedAt });
      fireQueue(row); fireStatus();
      return row;
    },
    // A new prompt arrives (pending approval)
    land(spec) {
      const p = spec || BACKLOG[scn.backlogIndex++ % BACKLOG.length];
      const row = Q.makeRow({ kind: 'launchpad', project: p.project, promptNumber: p.promptNumber ?? nextNumber(p.project), description: p.description,
        complexity: p.complexity || 'medium', createdMinsAgo: 0.2 });
      Q.add(row);
      fireQueue(row); fireStatus();
      return row;
    },
    cancel(row) {
      if (!row) return row;
      Q.transition(row, 'failed', { description: row.description });
      row.status = 'cancelled'; row.displayStatus = 'cancelled'; row.verdict = 'cancelled'; row.finalState = 'CANCELLED';
      row.pipelineOutcome = { kind: 'neutral', finalState: 'CANCELLED', actionAvailable: false };
      row.terminalReason = { state: 'CANCELLED', headline: 'Cancelled by the operator', evidence: {} };
      row.error = null; row.retryable = false; row.reportStatus = null; row.report_status = null;
      fireQueue(row);
      return row;
    },
    dismiss(row) {
      if (!row) return;
      Q.remove(row.queueRowId);
      fireQueue(row); fireStatus();
    },
    // A parked question answered (POST /api/queue/:id/answer-input on a needs_input row): the approved prompt is kept, the
    // row goes back to pending and the dispatcher starts the continuation a moment later (src/server.js answer-input).
    answer(row, answer) {
      if (!row || row.status !== 'needs_input') return row;
      Q.transition(row, 'queued', { createdAt: parseSql(row.createdAt), startedAt: undefined });
      row.needsInputAnswer = answer;
      fireQueue(row); fireStatus();
      const id = row.queueRowId;
      later(1600, () => { const r = Q.find(id); if (r && r.section === 'launchpad') api.start(r, { startedMinsAgo: 0.02 }); });
      return row;
    },
    // "Release dependency" (PATCH /api/queue/:id/clear-dependency): an approved waiting row drops its depends_on and is
    // queued; an unapproved one goes back to the Launchpad (src/routes/queue.js).
    release(row) {
      if (!row || row.status !== 'waiting') return row;
      Q.transition(row, row.preApproved ? 'queued' : 'launchpad', { createdAt: parseSql(row.createdAt), dependsOn: null });
      fireQueue(row); fireStatus();
      return row;
    },
    // A terminal parent retried for its dependents (POST /queue/:p/:id/retry-parent): the parent is retired as superseded
    // and a fresh successor with the same prompt number inherits its approval (src/retry-successor.js).
    retryParent(row) {
      if (!row || !['failed', 'cancelled', 'superseded'].includes(row.status)) return null;
      row.status = 'superseded'; row.displayStatus = 'superseded'; row.finalState = 'SUPERSEDED';
      const fresh = Q.makeRow({ kind: 'queued', project: row.project, promptNumber: row.promptNumber, description: row.description,
        complexity: row.complexity, createdMinsAgo: 0.05 });
      fresh.retryOfQueueId = row.queueRowId; fresh.parentQueueRowId = row.queueRowId; fresh.rootQueueRowId = row.rootQueueRowId;
      row.replacedByQueueId = fresh.queueRowId;
      row.terminalReason = { state: 'RETRY_SUPERSEDED', headline: `Superseded — retried as q${fresh.queueRowId}`, evidence: { source: 'fresh-successor', retryQueueRowId: fresh.queueRowId, predecessorQueueRowId: row.queueRowId } };
      Q.add(fresh);
      fireQueue(fresh); fireStatus();
      return fresh;
    },
  });

  // ── the loop ───────────────────────────────────────────────────────────
  function later(ms, fn) {
    const id = setTimeout(() => { scn.timers.delete(id); try { fn(); } catch (e) { console.warn('[demo] scenario step failed', e); } }, ms);
    scn.timers.add(id);
  }
  function pruneGenerated() {
    const gen = Q.items.filter((r) => r.generated && r.section === 'history').sort((a, b) => parseSql(a.completedAt) - parseSql(b.completedAt));
    while (gen.length > 10) Q.remove(gen.shift().queueRowId);
  }
  function runCycle() {
    if (!scn.started) return;
    const pace = demo.tour?.offered ? 3 : 1;
    const t = Object.fromEntries(Object.entries(scn.timing).map(([key, value]) => [key, value * pace]));
    const landingRow = t.landingFinishAt ? inSection('approval')[0] : null;
    scn.cycle += 1;
    // At most two prompts wait on the Launchpad and two in the queue, however the visitor interferes.
    later(t.approveAt, () => { const row = landingRow || inSection('approval')[0]; if (row && (landingRow || inSection('launchpad').length < 2)) api.approve(row); });
    later(t.shipAt, () => {
      const row = inSection('running')[0];
      if (row) { const done = api.finish(row, 'shipped'); done.generated = true; pruneGenerated(); }
    });
    later(t.startAt, () => { if (!inSection('running').length) { const row = landingRow?.section === 'launchpad' ? landingRow : inSection('launchpad')[0]; if (row) api.start(row); } });
    if (t.landingFinishAt) later(t.landingFinishAt, () => {
      const row = inSection('running')[0];
      if (row) { const done = api.finish(row, 'shipped'); done.generated = true; pruneGenerated(); }
    });
    later(t.landAt, () => { if (inSection('approval').length < 2) api.land(); });
    later(t.cycleMs, runCycle);
  }
  // play({ intro }) — intro makes the first beat land within ~2 s (used when the page is revealed on a website).
  // scn.manual: a scene drives the board itself (queue-batch, needs-you, apollo, ...), so the looping story stays off.
  scn.play = (opts = {}) => {
    if (scn.started) return;
    scn.started = true;
    // The CLI replay for the run that is already in flight when the page opens.
    const live = Q.find(cast.running.queueRowId);
    if (live && live.section === 'running') cliStart(live);
    if (scn.manual) return;
    if (opts.intro && !demo.tour?.offered) {
      later(1200, () => { const row = inSection('approval')[0]; if (row && inSection('launchpad').length < 2) api.approve(row); else if (inSection('approval').length < 2) api.land(); });
      later(3600, () => { if (inSection('approval').length < 2) api.land(); });
    }
    runCycle();
  };
  scn.pause = () => { scn.started = false; scn.timers.forEach(clearTimeout); scn.timers.clear(); };
  // Tour approvals use the same transitions, CLI replay and timer cancellation as the loop.
  // The actual Approve button/route must have moved the row before this is called.
  scn.runApproved = (row) => {
    if (!row || !['launchpad', 'running'].includes(row.section)) return false;
    if (row.section === 'launchpad') later(scn.timing.approveAt, () => { if (row.section === 'launchpad') api.start(row); });
    later(scn.timing.shipAt, () => { if (row.section === 'running') api.finish(row, 'shipped'); });
    return true;
  };
  scn.reset = () => { scn.pause(); };  demo.scenario = scn;

  // ── user writes ────────────────────────────────────────────────────────
  const ok = (extra = {}) => ({ ok: true, success: true, ...extra });
  const notFound = () => ({ __status: 404, __body: { error: 'Prompt not found in this demo' } });
  const byRoute = (ctx) => Q.find(ctx.match[2]);

  wroute('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/approve$/, (ctx) => {
    const row = byRoute(ctx);
    if (!row) return notFound();
    const was = row.section;
    if (was === 'approval') api.approve(row);
    return ok({ entry: Q.publicRow(row), status: row.status, alreadyApproved: was !== 'approval' });
  });
  wroute('POST', /^\/queue\/approve-all$/, () => {
    const pending = inSection('approval');
    pending.forEach((r) => api.approve(r));
    return ok({ approved: pending.length, count: pending.length, entries: pending.map(Q.publicRow) });
  });
  wroute('POST', /^\/queue\/([a-z0-9-]+)\/bulk-approve$/, (ctx) => {
    const pending = inSection('approval').filter((r) => r.project === ctx.match[1]);
    pending.forEach((r) => api.approve(r));
    return ok({ approved: pending.length, count: pending.length });
  });
  wroute('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/unqueue$/, (ctx) => {
    const row = byRoute(ctx);
    if (!row) return notFound();
    api.unqueue(row);
    return ok({ entry: Q.publicRow(row) });
  });
  wroute('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/cancel$/, (ctx) => {
    const row = byRoute(ctx);
    if (!row) return notFound();
    if (row.section === 'running') cliEnd(row.sessionId, 'cancelled');
    api.cancel(row);
    return ok({ entry: Q.publicRow(row) });
  });
  wroute('POST', /^\/api\/queue\/dismiss\/(\d+)$/, (ctx) => { const row = Q.find(ctx.match[1]); if (row) api.dismiss(row); return ok(); });
  wroute('DELETE', /^\/queue\/([a-z0-9-]+|all)\/failed$/, (ctx) => {
    const slug = ctx.match[1];
    const gone = Q.items.filter((r) => r.verdict === 'failed' && r.section === 'history' && (slug === 'all' || r.project === slug));
    gone.forEach((r) => Q.remove(r.queueRowId));
    if (gone.length) { fireQueue(gone[0]); fireStatus(); }
    return ok({ deleted: gone.length });
  });
  const retry = (row) => {
    if (!row) return notFound();
    if (S.needs && S.needs.dismissed) S.needs.dismissed.add(row.queueRowId);   // a retried failure no longer needs a decision
    const fresh = Q.makeRow({ kind: 'queued', project: row.project, promptNumber: row.promptNumber, description: row.description,
      complexity: row.complexity, createdMinsAgo: 0.1, position: inSection('launchpad').length + 1 });
    fresh.retryOfQueueId = row.queueRowId; fresh.parentQueueRowId = row.queueRowId; fresh.rootQueueRowId = row.rootQueueRowId;
    Q.add(fresh);
    fireQueue(fresh); fireStatus();
    return ok({ queued: true, queueRowId: fresh.queueRowId, successorQueueRowId: fresh.queueRowId, retryOfQueueRowId: row.queueRowId });
  };
  wroute('POST', /^\/queue\/(\d+)\/retry$/, (ctx) => retry(Q.find(ctx.match[1])));
  wroute('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/(retry|requeue)$/, (ctx) => retry(byRoute(ctx)));
  wroute('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/retry-parent$/, (ctx) => {
    const row = byRoute(ctx);
    if (!row || !['failed', 'superseded', 'cancelled'].includes(row.status)) return { __status: 409, __body: { ok: false, error: 'ROW_NOT_RETRYABLE' } };
    const fresh = api.retryParent(row);
    return { success: true, ok: true, queueRowId: fresh.queueRowId, successorQueueRowId: fresh.queueRowId, retryOfQueueRowId: row.queueRowId,
      resultingState: 'pending', nextAction: 'queued', attemptIdentity: 'assigned_on_dispatch', idempotent: false };
  });
  wroute('POST', /^\/api\/queue\/(\d+)\/answer-input$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    const answer = String((ctx.body && ctx.body.answer) || '').trim();
    if (!row || !answer) return { __status: 400, __body: { error: 'A queue row and non-empty answer are required.' } };
    if (row.status !== 'needs_input') return { __status: 409, __body: { error: `q${row.queueRowId} is no longer waiting for input.` } };
    api.answer(row, answer);
    return { ok: true, id: row.queueRowId, project: row.project, status: 'pending', resumed: true };
  });
  wroute('PATCH', /^\/api\/queue\/(\d+)\/clear-dependency$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    if (!row) return { __status: 404, __body: { ok: false, error: 'Not found' } };
    if (row.status !== 'waiting') return { __status: 409, __body: { ok: false, error: 'This prompt has already started or reached a terminal state; its dependency cannot be cleared.' } };
    api.release(row);
    return { ok: true, id: row.queueRowId, status: row.status, dependsOn: null, entry: Q.publicRow(row) };
  });
  wroute('POST', /^\/queue\/(\d+)\/prioritize$/, (ctx) => {
    const row = Q.find(ctx.match[1]);
    return ok({ project: row && row.project, dataVersion: S.queue.dataVersion, queueDisplay: { position: 1, label: 'Moved to queue position 1.' }, queuePositions: [] });
  });
  wroute('POST', /^\/prompt\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (!cast.bySlug[slug]) return { __status: 404, __body: { success: false, error: 'Unknown project' } };
    const content = String((ctx.body && ctx.body.content) || '').trim();
    const header = content.match(/Prompt\s+#?(\d+[a-z]?)\s*[—–-]\s*(.+)/i);
    const description = (header ? header[2] : content.split('\n')[0]).replace(/^\[Orbit\]\s*/i, '').trim().slice(0, 110) || 'New prompt';
    const cx = (content.match(/complexity:\s*(low|medium|high|ludicrous)/i) || [])[1] || 'medium';
    const row = api.land({ project: slug, description, complexity: cx.toLowerCase() });
    row.content = content;
    return ok({ id: row.queueRowId, queueRowId: row.queueRowId, promptNumber: row.promptNumber, status: 'pending_approval', project: slug });
  });
  wroute('POST', /^\/api\/queue\/pause$/, (ctx) => {
    const paused = !!(ctx.body && (ctx.body.paused ?? ctx.body.pause));
    fx['GET /api/queue/pause'] = { ...(typeof fx['GET /api/queue/pause'] === 'object' ? fx['GET /api/queue/pause'] : {}), paused, userPaused: paused, updatedAt: iso(0) };
    emit(paused ? 'queue-paused' : 'queue-unpaused', { project: ctx.body && ctx.body.project || null });
    return ok({ paused });
  });

  // ── UI helpers used by scenes (every DOM lookup is guarded: the dashboard may not be the desktop one) ──
  const wait = async (fn, timeout = 6000, step = 80) => {
    const t0 = now();
    while (now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const ui = (demo.ui = Object.assign(demo.ui || {}, {
    wait,
    $: (sel, root = document) => root.querySelector(sel),
    click: (sel) => { const el = typeof sel === 'string' ? document.querySelector(sel) : sel; if (el) { el.click(); return true; } return false; },
    closeModals() {
      try {
        document.getElementById('needs-you-overlay')?.remove();
        if (typeof closeModal === 'function') closeModal();
      } catch { /* none open */ }
    },
    home() {
      try { if (typeof showMissionControlMode === 'function') showMissionControlMode(); } catch { /* already home */ }
    },
    pipelineOpen: () => { const l = document.getElementById('rp-pipeline-list'); return !!(l && l.getBoundingClientRect().width > 50); },
    async openPipeline() {
      ui.home();
      if (!ui.pipelineOpen()) { ui.click('#rp-btn-pipeline'); await wait(() => ui.pipelineOpen() && document.querySelector('.rp-pipeline-card')); }
      if (demo.options.scene !== 'landing') await sleep(400);
    },
    closePipeline() { if (ui.pipelineOpen()) ui.click('#rp-btn-pipeline'); },
    projectWindow(slug) {
      try { return state.windows.find((w) => w.tabs.some((t) => t.type === 'project-detail' && t.project === slug)) || null; } catch { return null; }
    },
    // Free area of the workspace to the left of the pipeline panel (or the whole workspace when it is closed).
    freeRect() {
      const ws = document.getElementById('workspace');
      if (!ws) return null;
      const w = ws.offsetWidth, h = ws.offsetHeight;
      let right = w;
      if (ui.pipelineOpen()) {
        const rp = document.getElementById('right-panel-grid');
        const wr = ws.getBoundingClientRect();
        if (rp) right = Math.max(0, rp.getBoundingClientRect().left - wr.left - 10);
      }
      return { x: 14, y: 14, width: Math.min(820, right - 28), height: h - 28 };
    },
    layout(win, rect) {
      if (!win || !rect) return;
      try {
        if (win.maximized) toggleMaximize(win.id);
        Object.assign(win, rect);
        if (typeof renderAllWindows === 'function') renderAllWindows();
        if (typeof saveLayoutDebounced === 'function') saveLayoutDebounced();
      } catch { /* cosmetic */ }
    },
    async openProject(slug, tab, { maximize = false, rect = null } = {}) {
      ui.home();
      let win = ui.projectWindow(slug);
      if (!win) { try { openWindow('project-detail', { project: slug, label: cast.bySlug[slug].project }, { userInitiated: true }); } catch (e) { console.warn(e); } }
      else if (win.minimized) { try { restoreWindow(win.id); } catch { /* ignore */ } }
      else { try { focusWindow(win.id); } catch { /* ignore */ } }
      win = await wait(() => ui.projectWindow(slug));
      if (!win) return null;
      await wait(() => document.querySelector('.pw-sidebar-nav-btn'));
      if (maximize) { if (!win.maximized) { try { toggleMaximize(win.id); } catch { /* ignore */ } } }
      else if (rect) ui.layout(win, rect);
      await sleep(250);
      if (tab) await ui.tab(tab);
      return win;
    },
    async tab(label) {
      const btn = await wait(() => [...document.querySelectorAll('.pw-sidebar-nav-btn')].find((b) => (b.querySelector('.pw-sidebar-nav-label') || b).textContent.trim() === label));
      if (btn) { btn.click(); await sleep(700); }
      return !!btn;
    },
    async closeProjectWindows() {
      try { [...state.windows].forEach((w) => { if (w.tabs.some((t) => t.type === 'project-detail')) closeWindow(w.id); }); } catch { /* none */ }
      await sleep(150);
    },
    // Resolves once the dashboard has booted (so a scene run by a capture script before then does not race page init).
    async booted() { const t0 = now(); while (!S.booted && now() - t0 < 25000) await sleep(100); },
    async reset() {
      await ui.booted();
      S.landingResize?.disconnect();
      ui.closeModals();
      if (ui.closeApollo) ui.closeApollo();
      await ui.closeProjectWindows();
      document.body?.classList.remove('demo-landing-scene', 'demo-landing-single');
      Object.assign(scn.timing, { approveAt: 9000, shipAt: 34000, startAt: 37000, landAt: 43000, cycleMs: 75000 });
      delete scn.timing.landingFinishAt;
      ui.home();
      await sleep(150);
    },
  }));

  // ── scenes ─────────────────────────────────────────────────────────────
  // Scene helpers. A scene that drives the board itself sets scn.manual first, so the looping story stays off
  // (demo-chrome.js starts the timeline only after scene.run() has returned). Long scenes do their setup in run() and
  // play the rest without being awaited, so the page reports "ready" as soon as the first frame is right.
  const scenes = (demo.scenes = demo.scenes || {});
  const manual = () => { scn.manual = true; };
  const background = (fn) => { (async () => { try { await fn(); } catch (e) { console.warn('[demo] scene step failed', e); } })(); };
  const pipelineList = () => document.getElementById('rp-pipeline-list');
  // Scroll the Pipeline feed so `el` sits `frac` of the way down the visible list.
  function scrollListTo(el, frac = 0, offset = 6) {
    const list = pipelineList();
    if (!list || !el) return;
    const top = el.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    list.scrollTo({ top: Math.max(0, top - offset - frac * list.clientHeight), behavior: 'smooth' });
  }
  const sectionHeader = (section) => document.querySelector(`#rp-pipeline-list [data-rp-reducer-header="${section}"]`);
  const cardOf = (row) => row && document.querySelector(`#rp-pipeline-list .rp-pipeline-card[data-queue-row-id="${row.queueRowId}"]`);
  const byNumber = (slug, n) => Q.items.find((r) => r.project === slug && String(r.promptNumber) === String(n) && r.status !== 'superseded') || null;
  // Type into a field the way a person does (the dashboard reads .value on submit; input events keep drafts in step).
  // `target` may be a function returning the field: some panels re-render (and replace the element) while you type.
  async function typeInto(target, text, perChar = 45) {
    const get = typeof target === 'function' ? target : () => target;
    if (!get()) return;
    for (let i = 1; i <= text.length; i++) {
      const el = get();
      if (!el) return;
      if (document.activeElement !== el && el.ownerDocument.activeElement !== el) el.focus();
      el.value = text.slice(0, i);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(perChar);
    }
  }
  const buttonByText = (root, re) => [...(root || document).querySelectorAll('button')].find((b) => re.test((b.textContent || '').trim()) && b.offsetParent !== null) || null;

  scenes.landing = { title: 'Landing - Basic pipeline, approve, run and ship', async run() {
    await ui.reset();
    try { applyUiMode('basic'); rpSetDensityMode('basic'); } catch { /* desktop startup already uses Basic */ }
    try { _applySidebarCollapsed(true); } catch { /* mobile has no desktop sidebar */ }
    // Close any restored side panels before opening the pipeline on its own.
    try { [..._rightPanels].filter((name) => name !== 'pipeline').forEach((name) => toggleRightPanel(name)); } catch { /* none */ }
    await ui.openPipeline();
    document.body?.classList.add('demo-landing-scene');
    const free = ui.freeRect();
    if (free && free.width >= 700) await ui.openProject('acme-web', 'Status', { rect: free });
    else document.body?.classList.add('demo-landing-single');
    // Keep the project inside the space left by the app's resizable panel.
    const panel = document.getElementById('right-panel-overlay');
    if (panel && typeof ResizeObserver !== 'undefined') {
      S.landingResize?.disconnect();
      let arranging = false;
      S.landingResize = new ResizeObserver(async () => {
        if (arranging) return;
        if (!document.body.classList.contains('demo-landing-scene')) return;
        arranging = true;
        const transition = panel.style.transition;
        panel.style.transition = 'none';
        try {
          const win = ui.projectWindow('acme-web');
          document.body.classList.remove('demo-landing-single');
          const rect = ui.freeRect();
          if (rect && rect.width >= 700) {
            if (win) { win.minimized = false; ui.layout(win, rect); }
            else await ui.openProject('acme-web', 'Status', { rect });
          } else {
            if (win) { win.minimized = true; if (typeof renderAllWindows === 'function') renderAllWindows(); }
            document.body.classList.add('demo-landing-single');
          }
        } finally {
          panel.style.transition = transition;
          arranging = false;
        }
      });
      S.landingResize.observe(panel);
      const workspace = document.getElementById('workspace');
      if (workspace) S.landingResize.observe(workspace);
    }
    // A short capture and the embedded live demo tell the same approve -> run -> ship story.
    // Reuse the existing timeline rather than adding an independent animation/state machine.
    Object.assign(scn.timing, { approveAt: 1500, shipAt: 4500, startAt: 6500, landingFinishAt: 10500, landAt: 12000, cycleMs: 15000 });
  } };
  scenes.overview = { title: 'Overview - pipeline and the Acme Web project window', async run() {
    await ui.reset();
    await ui.openPipeline();
    await ui.openProject('acme-web', 'Status', { rect: ui.freeRect() });
  } };
  scenes.pipeline = { title: 'Pipeline - Launchpad, Queued, Running and History', async run() {
    await ui.reset();
    await ui.openPipeline();
  } };
  // #89 approved from its card; the story runs #143 to Shipped (~37 s after load). When it lands, the feed scrolls to
  // History and Acme Web > Completions opens beside it on #143 (the newest entry is the focused one).
  scenes['approve-flow'] = { title: 'Approve a prompt and watch it run and ship', async run() {
    await ui.reset();
    await ui.openPipeline();
    await sleep(900);
    const row = inSection('approval')[0];
    if (row) {
      ui.click(`#approve-btn-${row.queueRowId}`);
      await sleep(600);
      if (Q.find(row.queueRowId) && Q.find(row.queueRowId).section === 'approval') api.approve(row);
    }
    background(async () => {
      const live = await wait(() => { const r = Q.find(cast.running.queueRowId); return r && r.section === 'history' ? r : null; }, 70000, 250);
      if (!live) return;
      await sleep(1400);
      scrollListTo(sectionHeader('history'));
      await sleep(3200);
      await ui.openProject('acme-web', 'Completions', { rect: ui.freeRect() });
      await sleep(600);
      scrollListTo(sectionHeader('history'));
    });
  } };
  scenes.history = { title: 'Pipeline history - shipped, partial and failed', async run() {
    await ui.reset();
    await ui.openPipeline();
    // Scroll the feed so the History header sits at the top (Today's shipped / partial / failed rows below it).
    const list = document.getElementById('rp-pipeline-list');
    const head = document.querySelector('[data-rp-reducer-header="history"]');
    if (list && head) list.scrollTop = Math.max(0, head.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - 6);
    // The project's full record beside it: delivery and verification counts, filters, and the focused entry.
    await ui.openProject('acme-web', 'Completions', { rect: ui.freeRect() });
  } };
  // History with today's Partial (#57) and Failed (#56) cards in the middle of the feed.
  scenes['history-failed'] = { title: 'Pipeline history - the Partial and Failed cards in view', async run() {
    manual();
    await ui.reset();
    await ui.openPipeline();
    await sleep(600);
    // #57 (Partial) at the top of the view, #56 (Failed) right below it.
    scrollListTo(cardOf(byNumber('pocket-notes', 57)) || sectionHeader('history'), 0.01);
  } };
  // Acme Web > Completions, full window: the record, then the "Verification pending" filter (~4 s).
  scenes['history-pending'] = { title: 'Acme Web - Completions filtered to Verification pending', async run() {
    manual();
    await ui.reset();
    await ui.openProject('acme-web', 'Completions', { maximize: true });
    background(async () => {
      await wait(() => document.querySelector('.bold-completions-__feed .bold-completions-__row:not(.is-loading), .bold-completions-__feed article'), 9000);
      await sleep(3200);
      const chips = document.querySelector('.bold-completions-__chips[aria-label="Delivery and verification filters"]');
      const chip = chips && [...chips.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Verification pending');
      if (chip) chip.click();
    });
  } };
  scenes['project-status'] = { title: 'Acme Web - project status', async run() {
    await ui.reset();
    await ui.openProject('acme-web', 'Status', { maximize: true });
  } };

  // ── Queue: five prompts, Approve all, several at once ─────────────────
  // Launchpad: Acme Web #144 and #145, Acme API #89 and #90 (High), Pocket Notes #58 (moved back from Queued with the
  // real Unqueue). Approve all (5) approves four and leaves the High one, as the client does by default
  // (approveAllIncludesHigh off); then its own check. Five run at once (two Acme Web, two Acme API, one Pocket Notes; the
  // limit is per project); #90 runs on Codex because the High tier is a GPT model. They ship one by one, #145 as Partial.
  // Timings (s from the scene start, which follows the page boot by ~2 s): Approve all 3.5 · #90 approved 7 · starts
  // 9-14 · ships 22, 26.5, 31 (Partial), 35.5, 40.
  scenes['queue-batch'] = { title: 'Queue - five prompts, Approve all skips the High one, several run at once', async run() {
    manual();
    await ui.reset();
    const live = Q.find(cast.running.queueRowId);
    if (live && live.section === 'running') api.finish(live, 'shipped');
    const notes = Q.find(9003);
    if (notes && notes.section === 'launchpad') api.unqueue(notes);
    const landed = [
      api.land({ project: 'acme-web', description: 'Add keyboard shortcuts to the product grid', complexity: 'medium' }),
      api.land({ project: 'acme-web', description: 'Empty and error states for the wishlist', complexity: 'low' }),
      api.land({ project: 'acme-api', description: 'Add a per-key usage metrics endpoint', complexity: 'high' }),
    ];
    const [web1, web2, high] = landed;
    const api89 = Q.find(9002);
    await ui.openPipeline();
    scrollListTo(sectionHeader('approval'));
    background(async () => {
      const t0 = now();
      const at = async (s) => { const ms = s * 1000 - (now() - t0); if (ms > 0) await sleep(ms); };
      await at(3.5);
      const all = document.getElementById('rp-approve-all-btn');
      if (all) all.click(); else inSection('approval').filter((r) => r.complexity !== 'high').forEach((r) => api.approve(r));
      await at(7);
      if (high && high.section === 'approval') { if (!ui.click(`#approve-btn-${high.queueRowId}`)) api.approve(high); }
      await at(8.6);
      if (high && high.section === 'approval') api.approve(high);
      const order = [web1, api89, notes, web2, high];
      for (let i = 0; i < order.length; i++) {
        await at(9 + i * 1.2);
        const r = order[i] && Q.find(order[i].queueRowId);
        if (r && r.section === 'launchpad') api.start(r, { startedMinsAgo: 0.02 });
        if (i === 0) scrollListTo(sectionHeader('running'));
      }
      await at(15.5);
      scrollListTo(sectionHeader('running'));
      // The "high or ludicrous" notice Approve all raised, closed by hand once the High prompt has its own approval.
      const notice = [...document.querySelectorAll('.hn-close')].find((b) => b.offsetParent !== null);
      if (notice) notice.click();
      const ships = [
        [22, api89, 'shipped'], [26.5, web1, 'shipped'],
        [31, web2, 'partial', 'The error state: a wishlist that fails to load still shows an empty page instead of the retry message.'],
        [35.5, notes, 'shipped'], [40, high, 'shipped'],
      ];
      for (const [s, row, verdict, summary] of ships) {
        await at(s);
        const r = row && Q.find(row.queueRowId);
        if (r && r.section === 'running') api.finish(r, verdict, summary ? { reportSummary: summary } : {});
        await sleep(900);
        scrollListTo(sectionHeader('history'), 0.38);
      }
    });
  } };

  // The New Prompt dialog with a High prompt typed for Acme API (nothing is submitted).
  scenes['new-prompt'] = { title: 'Queue - the New Prompt dialog with a High-tier prompt', async run() {
    manual();
    await ui.reset();
    await ui.openPipeline();
    try { openNewPromptModal(); } catch (e) { console.warn(e); return; }
    const proj = await wait(() => document.getElementById('np-project'));
    if (proj) { proj.value = 'acme-api'; proj.dispatchEvent(new Event('change', { bubbles: true })); }
    const cx = document.getElementById('np-complexity');
    if (cx) { cx.value = 'high'; cx.dispatchEvent(new Event('change', { bubbles: true })); }
    background(async () => {
      await sleep(800);
      await typeInto(document.getElementById('np-content'), '[Orbit] Prompt #90 — Add a per-key usage metrics endpoint\ncomplexity: high\naudit: false\n\n## Context\nCustomers ask how close each API key is to its rate limit.\n\n## Task\nAdd GET /v1/keys/:id/usage with requests per minute, the current window and the limit.\n\n## Verification\n- npm test passes\n- the OpenAPI spec documents the endpoint', 14);
    });
  } };

  // ── Needs You ─────────────────────────────────────────────────────────
  // The inventory the panel shows (fixtures/workspaces.js builds it the way src/needs-you.js does):
  //   pending_approval            Acme API #89 (on the Launchpad)
  //   failed_dependency_decision  Pocket Notes #56 failed and #58 waits on it (depends_on: #56)
  //   needs_input                 Acme Web #144, parked with a question
  //   reported_partial            Pocket Notes #57, listed under System activity (a per-prompt outcome, never counted)
  function seedNeedsYou() {
    manual();
    const r58 = Q.find(9003);
    if (r58 && r58.section === 'launchpad') { Q.transition(r58, 'waiting', { createdAt: parseSql(r58.createdAt), dependsOn: '#56' }); fireQueue(r58); }
    if (!Q.items.some((r) => r.status === 'needs_input')) {
      const q = Q.makeRow({ kind: 'needs-input', project: 'acme-web', promptNumber: nextNumber('acme-web'), description: 'Add a retry to the flaky checkout e2e test',
        complexity: 'low', createdMinsAgo: 46, startedMinsAgo: 38, question: 'Should the retry wrap the whole spec, or only the payment step?' });
      Q.add(q); fireQueue(q);
    }
    if (demo.refreshNeedsYou) demo.refreshNeedsYou();
  }
  async function openNeedsYouPanel() {
    await ui.openPipeline();
    try { openNeedsYou(); } catch (e) { console.warn(e); }
    // The panel's own load can race the dashboard's startup requests: re-ask until it shows a complete inventory.
    for (let i = 0; i < 4; i++) {
      await sleep(900);
      const list = document.getElementById('needs-you-list');
      if (list && !/could not prove|Loading decisions/i.test(list.textContent || '')) break;
      try { await needsYouRefresh({ full: true }); } catch { /* retry */ }
    }
  }
  scenes['needs-you'] = { title: 'Needs You - decisions Orbit will not make alone', async run() {
    await ui.reset();
    seedNeedsYou();
    await openNeedsYouPanel();
  } };
  // Clear the list: Approve #89 (3 -> 2, ~4 s), answer #144's question and resume it (2 -> 1, ~10 s), release #58 from the
  // failed #56 (1 -> 0, ~16 s; the panel's confirmation is part of the take). Ends on "Nothing needs you", badge 0.
  scenes['needs-you-clear'] = { title: 'Needs You - three decisions made, the count goes to 0', async run() {
    await ui.reset();
    seedNeedsYou();
    await openNeedsYouPanel();
    background(async () => {
      const t0 = now();
      const at = async (s) => { const ms = s * 1000 - (now() - t0); if (ms > 0) await sleep(ms); };
      const panel = () => document.getElementById('needs-you-list');
      const card = (re) => [...(panel() ? panel().querySelectorAll('article') : [])].find((a) => re.test(a.textContent || ''));
      await at(3);
      const approval = card(/#89/);
      const approve = approval && buttonByText(approval, /^Approve$/);
      if (approve) approve.click(); else api.approve(Q.find(9002));
      await at(6.5);
      const answerField = () => { const q = card(/needs input/i); return q && q.querySelector('input[id^="needs-you-answer-"]'); };
      await typeInto(answerField, 'Only the payment step', 55);
      await sleep(700);
      const question = card(/needs input/i);
      const send = question && buttonByText(question, /^Send answer/);
      if (send) send.click();
      await at(13);
      const dep = card(/failed dependency decision/i);
      const release = dep && buttonByText(dep, /^Release dependency$/);
      if (release) release.click();
      await at(15.5);
      const confirm = [...document.querySelectorAll('button')].reverse().find((b) => /^Release dependency$/.test(b.textContent.trim()) && !(panel() && panel().contains(b)) && b.offsetParent !== null);
      if (confirm) confirm.click();
    });
  } };

  // ── Apollo ────────────────────────────────────────────────────────────
  // Apollo's strip offers Approve for #89, so the Pipeline story stays still here (no approval behind the panel).
  scenes.apollo = { title: 'Apollo - ask the orchestrator about your projects', async run() {
    manual();
    await ui.reset();
    await ui.openPipeline();
    if (ui.openApollo) await ui.openApollo();
  } };
  // The thread continues: "Queue it." (~2.5 s) -> Apollo's confirmation card for orbit_queue_prompt -> Approve (~8.5 s)
  // -> #59 lands on the Launchpad and in Apollo's Awaiting approval row (~10 s) -> Approve in the row (~14 s) -> Queued.
  scenes['apollo-queue'] = { title: 'Apollo - queue the drafted prompt, approve the gate, then approve #59', async run() {
    manual();
    await ui.reset();
    await ui.openPipeline();
    if (ui.openApollo) await ui.openApollo();
    // Keep the Pipeline in view to the right of the Apollo window.
    const win = document.getElementById('orbit-demo-apollo');
    const rp = document.getElementById('right-panel-grid');
    if (win && rp) { const left = 270; win.style.left = `${left}px`; win.style.width = `${Math.max(640, Math.min(880, rp.getBoundingClientRect().left - left - 14))}px`; }
    const frame = win && win.querySelector('iframe');
    const fw = frame && frame.contentWindow;
    const fd = frame && frame.contentDocument;
    if (!fw || !fd) return;
    background(async () => {
      const t0 = now();
      const at = async (s) => { const ms = s * 1000 - (now() - t0); if (ms > 0) await sleep(ms); };
      await at(1.2);
      const input = fd.getElementById('apollo-input');
      await typeInto(input, 'Queue it.', 70);
      await sleep(500);
      const send = fd.getElementById('apollo-send-btn');
      if (send) send.click(); else if (fw.apolloHandleSubmit) fw.apolloHandleSubmit();
      const approve = await wait(() => fd.querySelector('.apollo-confirm-card-approve'), 15000, 120);
      await sleep(1200);
      // Apollo refreshes its onboarding card after every turn, which opens the Artifacts rail; close it as a person would.
      const closeRail = fd.querySelector('.apollo-artifacts-close-btn');
      if (closeRail && closeRail.offsetParent !== null) closeRail.click();
      await sleep(3800);
      if (approve) approve.click();
      await wait(() => byNumber('pocket-notes', 59), 6000, 100);
      await sleep(900);
      try { if (fw.apolloUpdateQueue) await fw.apolloUpdateQueue(); } catch { /* the strip refreshes on its own timer */ }
      const r59 = byNumber('pocket-notes', 59);
      if (r59) scrollListTo(cardOf(r59) || sectionHeader('approval'), 0.1);
      await sleep(3600);
      const btn = r59 && fd.querySelector(`.apollo-queue-item[data-queue-id="${r59.queueRowId}"] .apollo-queue-item-approve`);
      if (btn) btn.click(); else if (r59) api.approve(r59);
      await sleep(1800);
      const q = byNumber('pocket-notes', 59);
      if (q) scrollListTo(cardOf(q) || sectionHeader('launchpad'), 0.1);
    });
  } };

  // ── CLI: the live terminal, and a Message Agent note delivered into it ──
  // ~6 s: the note is typed into the dock; ~9.5 s: Send message. The dock steps through Queued -> Writing to terminal ->
  // Delivered to session -> Acknowledged by agent (cli-replay.js), and the agent adds the note to its todo list.
  scenes.cli = { title: 'Acme Web - live CLI, with a Message Agent note', async run() {
    await ui.reset();
    if (demo.cli) demo.cli.scriptedReplies = true;
    await ui.openProject('acme-web', 'CLI', { maximize: true });
    background(async () => {
      const findBox = () => [...document.querySelectorAll('textarea[id^="pd-cli-message-input-"]')].find((t) => t.offsetParent !== null);
      if (!(await wait(findBox, 15000, 150))) return;
      await sleep(4500);
      await typeInto(findBox, "Also update the dark switch's focus ring.", 60);
      await sleep(900);
      const box = findBox();
      const send = box && box.closest('.pw-cli-message-content') && box.closest('.pw-cli-message-content').querySelector('.pw-cli-send-btn');
      if (send) send.click();
    });
  } };
})();
