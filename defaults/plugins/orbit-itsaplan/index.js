'use strict';
// itsaplan ↔ Orbit bridge. Pull model only: Orbit polls itsaplan; there is no webhook
// receiver and no public URL. Cards assigned to a paired itsaplan agent become Orbit
// prompts that wait for human approval; Orbit lifecycle changes are written back to
// the card; a card moved to the mapped "sent back" state is re-queued once per move.
const { createHash } = require('node:crypto');
const { createClient, DEFAULT_BASE_URL, normalizeBaseUrl } = require('./itsaplan-client');
const { createStore } = require('./state-store');
const { LIFECYCLES, STATE_KEYS, COMMENT_MARKER, writeBackComment, intakeBody, requeueBody,
  promptTitle, sanitizeLine } = require('./privacy');

const VERSION = '1.0.1';
const TICK_MS = 15000;            // local row reads, pending results, write-back outbox
const POLL_MS = 60000;            // claim + linked-card poll, per agent
const BACKOFF_MS = 30000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const CLAIMS_PER_POLL = 5;
const MAX_AGENTS = 5;
const RECENT = 20;
const AUTO_FIRE = Object.freeze({ available: false,
  reason: 'Orbit gives plugins no way to skip human approval, so every itsaplan prompt waits for a person to approve it.' });

function createBridge(api, { store = createStore(), fetchImpl = globalThis.fetch, now = Date.now,
  random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const lifecycle = api.workLifecycle || require('../../../src/work-lifecycle.cjs').lifecycle;
  let state, timer, disposed = false, serial = Promise.resolve();
  const exclusive = work => {
    const result = serial.then(work);
    serial = result.catch(() => {});
    return result;
  };
  const save = () => store.save(state);
  const projects = () => api.getProjects() || [];
  const keyFor = slot => api.getSecret(`AGENT_KEY_${slot}`);
  const agents = () => Object.values(state.agents);
  const reachable = agent => agent && ['connected', 'endpoint_configured'].includes(agent.connection) && !!keyFor(agent.slot);
  const active = () => !!state && !disposed && agents().some(reachable);
  const clientFor = slot => createClient({ baseUrl: state.baseUrl, getKey: () => keyFor(slot), fetchImpl });
  const instanceTag = () => createHash('sha256').update(String(state.baseUrl)).digest('hex').slice(0, 12);
  const privateValues = () => [...agents().map(a => keyFor(a.slot)), ...projects().map(p => p.path)].filter(Boolean);
  // Remote text can quote a paired key back at Orbit; it never enters a prompt.
  const scrubKeys = text => agents().map(a => keyFor(a.slot)).filter(Boolean)
    .reduce((value, key) => value.split(key).join('[redacted]'), String(text ?? ''));
  const backoff = attempts => Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** Math.min(Math.max(attempts - 1, 0), 6));
  const fixedError = error => error?.status ? `itsaplan answered HTTP ${error.status}.` : 'itsaplan could not be reached.';

  function schedule() {
    clearTimer(timer); timer = null;
    if (!active()) return;
    timer = setTimer(() => { void tick(); }, TICK_MS + Math.floor(random() * 3000));
    timer?.unref?.();
  }
  function stop() { clearTimer(timer); timer = null; }

  // ── Orbit row reads (mirrors orbit-triage readRow: follow the retry head) ──
  function readRow(link) {
    let row = api.getQueuedPrompt(link.rowId, { strict: true });
    if (row?.replacedByQueueId && row.headQueueId && String(row.headQueueId) !== String(row.id)) {
      const head = api.getQueuedPrompt(row.headQueueId, { strict: true });
      if (head) row = head;
    }
    return row;
  }
  function trackLinks() {
    for (const link of Object.values(state.links)) {
      let row;
      try { row = readRow(link); } catch { continue; } // A strict read failure keeps the last known lifecycle.
      let kind;
      if (!row) {
        // Definitively absent (deleted from the queue): report it once as cancelled.
        if (link.removed) continue;
        link.removed = true;
        kind = 'cancelled';
      } else {
        kind = lifecycle(row);
        if (!kind || kind === link.lifecycle) continue;
        if (row.promptNumber != null) link.promptNumber = String(row.promptNumber);
        // A run that started and finished between two local reads still reaches the
        // card as Running first; startedAt proves it ran.
        if (['completed', 'partial', 'failed'].includes(kind) && row.startedAt && !link.ran) {
          enqueue(link, 'running', null, 'Orbit started this prompt; it finished before the next check.');
        }
      }
      if (kind === 'running') link.ran = true;
      link.lifecycle = kind;
      enqueue(link, kind, row);
    }
  }
  function enqueue(link, kind, row, note = null) {
    if (kind === 'running') link.ran = true;
    const mapping = state.mappings[link.projectId];
    const columnId = mapping?.states?.[kind] ?? null;
    const text = writeBackComment({ lifecycle: kind, promptNumber: link.promptNumber, row, note,
      originalPromptNumber: link.originalPromptNumber, removed: !row && !note }, privateValues());
    state.outbox.push({ id: `${link.rowId}:${kind}:${now()}:${state.outbox.length}`, issueId: link.issueId, slot: link.slot,
      identifier: link.identifier, rowId: link.rowId, lifecycle: kind, promptNumber: link.promptNumber ?? null,
      text, columnId, commentDone: false, moveDone: columnId == null, attempts: 0, nextAt: 0, lastError: null, createdAt: now() });
  }

  // ── write-back outbox: comment + state move, retried with backoff, never dropped ──
  function writer(entry) {
    const own = state.agents[entry.slot];
    return reachable(own) ? own : agents().find(reachable);
  }
  async function deliver() {
    const blocked = new Set();
    for (const entry of [...state.outbox]) {
      // Preserve per-card order: a failing earlier entry holds later ones back.
      if (blocked.has(entry.issueId)) continue;
      if (entry.nextAt > now()) { blocked.add(entry.issueId); continue; }
      const agent = writer(entry);
      if (!agent) { entry.lastError = 'No connected itsaplan agent can write to this card.'; blocked.add(entry.issueId); continue; }
      const client = clientFor(agent.slot);
      try {
        if (!entry.commentDone) {
          await client.call('comment', { issueId: entry.issueId, body: { body: entry.text } });
          entry.commentDone = true; await save();
        }
        if (!entry.moveDone) {
          await client.call('moveIssue', { issueId: entry.issueId, body: { columnId: entry.columnId } });
          entry.moveDone = true;
          const issue = state.issues[entry.issueId];
          if (issue) issue.columnId = entry.columnId;
        }
        state.outbox.splice(state.outbox.indexOf(entry), 1);
        state.lastWriteBack = { at: now(), ok: true, issueId: entry.issueId, identifier: entry.identifier, lifecycle: entry.lifecycle,
          promptNumber: entry.promptNumber, moved: entry.columnId != null, error: null };
        state.recentWriteBacks = [state.lastWriteBack, ...state.recentWriteBacks].slice(0, RECENT);
      } catch (error) {
        entry.attempts++;
        entry.nextAt = now() + Math.max(backoff(entry.attempts), (error.retryAfterSec || 0) * 1000);
        entry.lastError = fixedError(error) + (entry.commentDone ? ' The comment was posted; the state move will retry.' : ' Orbit will retry.');
        state.lastWriteBack = { at: now(), ok: false, issueId: entry.issueId, identifier: entry.identifier, lifecycle: entry.lifecycle,
          promptNumber: entry.promptNumber, moved: false, error: entry.lastError };
        blocked.add(entry.issueId);
        api.log(`itsaplan write-back for ${entry.lifecycle} failed (${error.status || 'network'}); retry scheduled.`);
      }
      await save();
    }
  }

  // ── intake ──
  async function postResult(record) {
    const agent = state.agents[record.slot];
    if (!reachable(agent)) return;
    const body = { attempt: record.attempt, status: record.result.status,
      ...(record.result.status === 'success' ? { output: record.result.output } : { error: record.result.error }) };
    try {
      const answer = await clientFor(record.slot).call('result', { runId: record.runId, body });
      Object.assign(record, { resultPosted: true, resultAt: now(), resultError: null, canceled: answer.canceled });
    } catch (error) {
      if (error.status === 404) {
        // The lease of this attempt ended; a re-delivery will be answered from state.
        Object.assign(record, { resultPosted: true, resultAt: now(), resultError: 'Lease ended before the result; awaiting re-delivery.' });
      } else {
        record.resultError = fixedError(error);
        // Keep the lease alive while the result is retried.
        try { await clientFor(record.slot).call('heartbeat', { runId: record.runId, body: { attempt: record.attempt } }); } catch { /* retried next tick */ }
      }
    }
    await save();
  }
  function refuse(record, reason) {
    Object.assign(record, { phase: 'refused', result: { status: 'failed', error: `Orbit did not accept this card: ${reason}` }, resultPosted: false });
  }
  function link({ rowId, promptNumber, issue, slot, projectId, kind, runId, originalPromptNumber, mapping }) {
    state.links[rowId] = { rowId: String(rowId), promptNumber: promptNumber == null ? null : String(promptNumber), issueId: issue.id,
      identifier: issue.identifier, slot, projectId, kind, runId: runId ?? null, originalPromptNumber: originalPromptNumber ?? null,
      lifecycle: null, removed: false };
    const known = state.issues[issue.id];
    state.issues[issue.id] = { issueId: issue.id, identifier: issue.identifier, slot, projectId, headRowId: String(rowId),
      columnId: issue.columnId, inSentBack: known ? known.inSentBack : issue.columnId === mapping?.states?.sent_back,
      sendBacks: known?.sendBacks || 0, pendingRequeue: known?.pendingRequeue ?? null };
  }
  async function queue({ project, title, body, externalRef, origin }) {
    const existing = api.findQueuedPromptByExternalRef(externalRef);
    if (existing) return { queued: true, id: existing.id, promptNumber: existing.promptNumber, deduplicated: true };
    let result;
    try { result = await api.queuePrompt({ project, title, body, externalRef, origin }); } catch { result = { error: 'queue_error' }; }
    if (result?.queued && result.id) return result;
    // An error after the row landed (e.g. a failed read-back) must not be reported
    // to itsaplan as a refusal while a prompt waits in Orbit.
    const landed = api.findQueuedPromptByExternalRef(externalRef);
    if (landed) return { queued: true, id: landed.id, promptNumber: landed.promptNumber, deduplicated: false };
    // Do not echo the host error (it can contain paths).
    const error = String(result?.error || '');
    return { error: /too long/i.test(error) ? 'the card text is too long for an Orbit prompt' : /not registered/i.test(error)
      ? 'the mapped Orbit project is not registered' : 'Orbit refused the prompt' };
  }
  async function intake(agent, run) {
    const id = String(run.id);
    let record = state.runs[id];
    if (record && record.phase !== 'claimed') {
      // Re-delivered run (lease expired before Orbit's result landed): never queue twice.
      Object.assign(record, { attempt: run.attempts, resultPosted: false, slot: agent.slot });
      await save(); await postResult(record); return;
    }
    record = state.runs[id] ||= { runId: run.id, slot: agent.slot, issueId: run.issueId, claimedAt: now(), phase: 'claimed' };
    Object.assign(record, { attempt: run.attempts, slot: agent.slot });
    await save();
    if (run.issueId == null) { refuse(record, 'the run has no card. Orbit only accepts runs for an issue.'); await save(); await postResult(record); return; }
    let issue;
    try { issue = await clientFor(agent.slot).call('issue', { issueId: run.issueId }); }
    catch (error) {
      if ([403, 404].includes(error.status)) { refuse(record, 'the card could not be read with this agent key.'); await save(); await postResult(record); return; }
      // Transient: keep the lease and retry this run on the next tick.
      try { await clientFor(agent.slot).call('heartbeat', { runId: run.id, body: { attempt: run.attempts } }); } catch { /* next tick */ }
      record.pendingRun = { id: run.id, attempts: run.attempts, trigger: run.trigger, prompt: String(run.prompt).slice(0, 20000), issueId: run.issueId, issueIdentifier: run.issueIdentifier };
      await save(); throw error;
    }
    const mapping = state.mappings[issue.projectId];
    if (!mapping?.orbitProject || !projects().some(p => p.slug === mapping.orbitProject)) {
      refuse(record, 'its itsaplan project is not mapped to an Orbit project in the Orbit itsaplan panel.');
      await save(); await postResult(record); return;
    }
    const identifier = issue.identifier || run.issueIdentifier || `issue ${issue.id}`;
    const result = await queue({ project: mapping.orbitProject, externalRef: `isp:${instanceTag()}:run:${run.id}`,
      title: scrubKeys(promptTitle('itsaplan', identifier, issue.title)),
      origin: sanitizeLine(`itsaplan card ${identifier}`, 120),
      body: scrubKeys(intakeBody({ identifier, issueId: issue.id, runId: run.id, trigger: run.trigger, title: issue.title,
        text: run.prompt || issue.description })) });
    if (result.error) { refuse(record, result.error + '.'); await save(); await postResult(record); return; }
    delete record.pendingRun;
    Object.assign(record, { phase: 'queued', rowId: String(result.id), promptNumber: result.promptNumber ?? null, identifier,
      result: { status: 'success', output: `Accepted into Orbit as #${result.promptNumber ?? result.id}. It waits for human approval in Orbit.` },
      resultPosted: false });
    link({ rowId: result.id, promptNumber: result.promptNumber, issue: { ...issue, identifier }, slot: agent.slot,
      projectId: issue.projectId, kind: 'intake', runId: run.id, mapping });
    await save(); // Queued: a crash now resumes at the result post, never a second prompt.
    if (!result.deduplicated) api.showToast(`itsaplan queued #${result.promptNumber ?? result.id} — awaiting your approval`, 'info');
    await postResult(record);
    trackLinks(); await save();
  }
  async function pendingRuns() {
    for (const record of Object.values(state.runs)) {
      if (record.phase === 'claimed' && record.pendingRun) {
        const agent = state.agents[record.slot];
        if (reachable(agent)) { try { await intake(agent, record.pendingRun); } catch { /* retried next tick */ } }
      } else if (record.result && !record.resultPosted) await postResult(record);
    }
    // Bound local history: keep unfinished runs and the newest finished ones.
    const finished = Object.values(state.runs).filter(r => r.resultPosted).sort((a, b) => b.claimedAt - a.claimedAt);
    for (const old of finished.slice(500)) delete state.runs[old.runId];
  }

  // ── send-back requeue ──
  async function requeue(issueState) {
    const pending = issueState.pendingRequeue;
    const mapping = state.mappings[issueState.projectId];
    const agent = writer(issueState);
    if (!pending || !mapping?.orbitProject || !agent) return;
    const client = clientFor(agent.slot);
    const issue = await client.call('issue', { issueId: issueState.issueId });
    const comments = await client.call('comments', { issueId: issueState.issueId });
    const latest = comments.find(item => !item.body.startsWith(COMMENT_MARKER));
    const head = state.links[issueState.headRowId];
    const original = head?.promptNumber ?? null;
    const result = await queue({ project: mapping.orbitProject, externalRef: `isp:${instanceTag()}:sb:${issueState.issueId}:${pending.seq}`,
      title: scrubKeys(promptTitle('itsaplan send-back', issueState.identifier, issue.title)),
      origin: sanitizeLine(`itsaplan send-back of ${issueState.identifier || 'a card'}`, 120),
      body: scrubKeys(requeueBody({ identifier: issueState.identifier, issueId: issueState.issueId, originalPromptNumber: original,
        title: issue.title, comment: latest?.body || '', sendBack: pending.seq })) });
    if (result.error) { pending.error = result.error; return; }
    issueState.pendingRequeue = null;
    link({ rowId: result.id, promptNumber: result.promptNumber, issue: { ...issue, identifier: issueState.identifier },
      slot: issueState.slot, projectId: issueState.projectId, kind: 'requeue', originalPromptNumber: original, mapping });
    if (!result.deduplicated) api.showToast(`itsaplan send-back queued #${result.promptNumber ?? result.id} — awaiting your approval`, 'info');
    trackLinks();
  }
  async function pollIssues(agent) {
    for (const issueState of Object.values(state.issues)) {
      if (writer(issueState)?.slot !== agent.slot) continue;
      const sentBack = state.mappings[issueState.projectId]?.states?.sent_back ?? null;
      if (sentBack == null && !issueState.pendingRequeue) continue;
      let issue;
      try { issue = await clientFor(agent.slot).call('issue', { issueId: issueState.issueId }); }
      catch (error) { if (error.status === 404) { issueState.missing = true; continue; } throw error; }
      issueState.missing = false;
      const inSentBack = sentBack != null && issue.columnId === sentBack;
      // Exactly once per transition into the sent-back state. Persist the intent
      // before queueing; the externalRef keeps a crash retry idempotent.
      if (inSentBack && !issueState.inSentBack) {
        issueState.sendBacks++;
        issueState.pendingRequeue = { seq: issueState.sendBacks, at: now(), error: null };
      }
      Object.assign(issueState, { inSentBack, columnId: issue.columnId });
      await save();
      if (issueState.pendingRequeue) { await requeue(issueState); await save(); }
    }
  }

  // ── per-agent poll ──
  async function poll(agent) {
    const client = clientFor(agent.slot);
    try {
      let claimed = 0;
      if (agent.connection === 'connected' || now() >= agent.endpointRetryAt) {
        for (let i = 0; i < CLAIMS_PER_POLL; i++) {
          let answer;
          try { answer = await client.call('claim'); }
          catch (error) {
            if (error.status !== 409) throw error;
            Object.assign(agent, { connection: 'endpoint_configured', endpointRetryAt: now() + MAX_BACKOFF_MS,
              message: 'This itsaplan agent has an endpoint URL configured, so its runs are not offered to Orbit. Clear the URL in the agent\'s Connection section.' });
            break;
          }
          if (agent.connection === 'endpoint_configured') Object.assign(agent, { connection: 'connected', message: null });
          if (!answer.run) break;
          claimed++;
          await intake(agent, answer.run);
        }
      }
      await pollIssues(agent);
      Object.assign(agent, { lastPoll: now(), lastPollOk: true, lastClaimed: claimed, lastError: null, failures: 0, retryAt: 0,
        nextPollAt: now() + POLL_MS });
    } catch (error) {
      if ([401, 403].includes(error.status)) {
        Object.assign(agent, { connection: 'disconnected', message: 'itsaplan rejected this agent key. Unpair it and pair again with a valid key.' });
      }
      agent.failures = (agent.failures || 0) + 1;
      agent.retryAt = now() + Math.max(backoff(agent.failures), (error.retryAfterSec || 0) * 1000);
      Object.assign(agent, { lastPoll: now(), lastPollOk: false, lastError: fixedError(error), nextPollAt: agent.retryAt });
    }
    await save();
  }
  async function work({ force = false } = {}) {
    trackLinks();
    await pendingRuns();
    await deliver();
    for (const agent of agents()) {
      if (!['connected', 'endpoint_configured'].includes(agent.connection) || !keyFor(agent.slot)) continue;
      if (!force && now() < Math.max(agent.nextPollAt || 0, agent.retryAt || 0)) continue;
      if (force && now() < (agent.retryAt || 0)) continue; // Sync now honors an active backoff.
      await poll(agent);
    }
    trackLinks();
    await deliver();
    await save();
  }
  function tick(options) {
    return exclusive(async () => {
      try { await ready; if (active()) await work(options); }
      catch { api.log('itsaplan sync failed; Orbit will try again.'); }
      finally { schedule(); }
      return status();
    });
  }

  // ── projections ──
  function status({ project } = {}) {
    if (!state) return { error: 'itsaplan local data is unavailable.' };
    const scoped = project ? Object.values(state.mappings).filter(m => m.orbitProject === project) : Object.values(state.mappings);
    const projectIds = new Set(scoped.map(m => String(m.itsaplanProjectId)));
    const inScope = item => !project || projectIds.has(String(item.projectId));
    const issueProject = id => state.issues[id]?.projectId;
    return {
      connection: !agents().length ? 'unpaired' : agents().some(a => a.connection === 'connected') ? 'connected' : 'attention',
      instance: state.baseUrl, pluginVersion: VERSION,
      agents: agents().map(a => ({ slot: a.slot, label: a.label, connection: a.connection, message: a.message || null,
        lastPoll: a.lastPoll ?? null, lastPollOk: a.lastPollOk ?? null, lastClaimed: a.lastClaimed ?? 0, lastError: a.lastError ?? null,
        nextPoll: reachable(a) ? Math.max(a.nextPollAt || 0, a.retryAt || 0) : null })),
      mappings: scoped.map(m => ({ itsaplanProjectId: m.itsaplanProjectId, ref: m.ref, name: m.name, orbitProject: m.orbitProject,
        states: Object.fromEntries(STATE_KEYS.map(key => [key, m.states?.[key] ?? null])) })),
      linked: Object.values(state.links).filter(l => inScope(l)).slice(-50).map(l => ({ identifier: l.identifier, kind: l.kind,
        promptNumber: l.promptNumber, lifecycle: l.lifecycle, originalPromptNumber: l.originalPromptNumber })),
      writeBack: { pending: state.outbox.filter(e => inScope({ projectId: issueProject(e.issueId) })).length,
        last: !project || state.lastWriteBack && inScope({ projectId: issueProject(state.lastWriteBack.issueId) }) ? state.lastWriteBack : null,
        failing: state.outbox.filter(e => e.attempts > 0 && inScope({ projectId: issueProject(e.issueId) })).map(e => ({
          identifier: e.identifier, lifecycle: e.lifecycle, promptNumber: e.promptNumber, attempts: e.attempts,
          commentPosted: e.commentDone, lastError: e.lastError, nextAttempt: e.nextAt })) },
      runs: { awaitingResult: Object.values(state.runs).filter(r => !r.resultPosted).length,
        recent: Object.values(state.runs).filter(r => !project || inScope({ projectId: issueProject(r.issueId) }))
          .sort((a, b) => b.claimedAt - a.claimedAt).slice(0, 10)
          .map(r => ({ runId: r.runId, identifier: r.identifier || null, phase: r.phase, promptNumber: r.promptNumber ?? null,
            result: r.result?.status ?? null, resultPosted: !!r.resultPosted, resultError: r.resultError || null })) },
      sendBacks: Object.values(state.issues).filter(i => inScope(i) && i.pendingRequeue)
        .map(i => ({ identifier: i.identifier, sendBack: i.pendingRequeue.seq, error: i.pendingRequeue.error || null })),
      autoFire: AUTO_FIRE,
    };
  }
  function panelStatus() {
    const base = status();
    if (base.error) return base;
    const mapped = new Map(Object.values(state.mappings).map(m => [String(m.itsaplanProjectId), m]));
    return { ...base, defaultBaseUrl: DEFAULT_BASE_URL,
      itsaplanProjects: state.projects.map(p => ({ id: p.id, ref: p.ref, name: p.name,
        columns: (state.columns[p.id] || []).map(c => ({ id: c.id, name: c.name, stateType: c.stateType })),
        mapping: mapped.get(String(p.id)) ? { orbitProject: mapped.get(String(p.id)).orbitProject, states: mapped.get(String(p.id)).states } : null })),
      orbitProjects: projects().map(p => ({ slug: p.slug, name: p.name || p.slug })),
      lifecycles: STATE_KEYS };
  }

  const ready = (async () => {
    const loaded = await store.load();
    state = { baseUrl: null, agents: {}, projects: [], columns: {}, mappings: {}, runs: {}, links: {}, issues: {}, outbox: [],
      lastWriteBack: null, recentWriteBacks: [], ...loaded };
    if (active()) schedule();
  })();
  void ready.catch(() => { stop(); api.log('itsaplan local initialization failed.'); });

  // The union of the projects every reachable agent is a member of, with each
  // project's own states (columns). Names always come from itsaplan.
  async function refreshProjects() {
    const seen = new Map();
    let reached = 0;
    for (const agent of agents().filter(reachable)) {
      let list;
      try { list = await clientFor(agent.slot).call('projects'); reached++; } catch { continue; }
      for (const p of list) if (!seen.has(p.id)) seen.set(p.id, { id: p.id, ref: p.ref, name: p.name, slot: agent.slot });
    }
    if (!reached) throw new Error('No agent reached itsaplan.');
    const columns = {};
    for (const p of [...seen.values()].slice(0, 50)) {
      try { columns[p.id] = (await clientFor(p.slot).call('project', { ref: p.ref })).columns; }
      catch { columns[p.id] = state.columns[p.id] || []; }
    }
    state.projects = [...seen.values()].map(({ id, ref, name }) => ({ id, ref, name }));
    state.columns = columns;
  }
  function panelWork(fn) {
    return exclusive(async () => {
      try { await ready; await fn(); await save(); }
      catch (error) { return { error: error.userMessage || 'itsaplan could not complete this action. Check the address and key, then try again.' }; }
      finally { if (state) schedule(); }
      return panelStatus();
    });
  }
  const userError = message => Object.assign(new Error(message), { userMessage: message });

  return {
    ready,
    tick,
    sync: () => tick({ force: true }),
    status: async () => { try { await ready; return panelStatus(); } catch { return { error: 'itsaplan local data is unavailable.' }; } },
    agentStatus: async (args = {}) => {
      try { await ready; return status({ project: typeof args.project === 'string' && args.project ? args.project : undefined }); }
      catch { return { error: 'itsaplan local data is unavailable.' }; }
    },
    pair: args => panelWork(async () => {
      const apiKey = typeof args.apiKey === 'string' ? args.apiKey.trim() : '';
      if (apiKey.length < 8 || apiKey.length > 512 || /\s/.test(apiKey)) throw userError('Paste the agent API key exactly as itsaplan showed it.');
      const baseUrl = normalizeBaseUrl(args.baseUrl || state.baseUrl || DEFAULT_BASE_URL);
      if (state.baseUrl && agents().length && baseUrl !== state.baseUrl) throw userError('Unpair every agent before changing the itsaplan address.');
      if (agents().length >= MAX_AGENTS) throw userError(`Orbit pairs at most ${MAX_AGENTS} itsaplan agents.`);
      const label = sanitizeLine(args.label || 'itsaplan agent', 80) || 'itsaplan agent';
      // Verify the key with a read-only call. Claiming here would lease a run.
      const probe = createClient({ baseUrl, getKey: () => apiKey, fetchImpl });
      try { await probe.call('projects'); }
      catch (error) { throw userError(error.status === 401 || error.status === 403 ? 'itsaplan rejected this key.' : 'itsaplan could not be reached at that address.'); }
      const slot = Array.from({ length: MAX_AGENTS }, (_, i) => `a${i + 1}`).find(s => !state.agents[s]);
      const saved = await api.setSecret(`AGENT_KEY_${slot}`, apiKey);
      if (saved?.ok === false || keyFor(slot) !== apiKey) throw userError('Orbit could not save the key in its vault.');
      if (!agents().length) Object.assign(state, { baseUrl });
      state.agents[slot] = { slot, label, connection: 'connected', message: null, lastPoll: null, lastPollOk: null, lastError: null,
        failures: 0, retryAt: 0, nextPollAt: now(), endpointRetryAt: 0 };
      await save();
      try { await refreshProjects(); } catch { state.agents[slot].message = 'Paired. Refresh projects once itsaplan is reachable.'; }
    }),
    unpair: args => panelWork(async () => {
      const slot = String(args.slot || '');
      if (!state.agents[slot]) throw userError('That agent is not paired.');
      await api.setSecret(`AGENT_KEY_${slot}`, '');
      if (keyFor(slot)) throw userError('Orbit could not clear the key from its vault.');
      delete state.agents[slot];
      // Links and undelivered write-backs stay visible; another paired agent can deliver them.
      if (!agents().length) { state.baseUrl = null; stop(); }
    }),
    refresh: () => panelWork(async () => {
      const agent = agents().find(reachable);
      if (!agent) throw userError('Pair an itsaplan agent first.');
      await refreshProjects();
    }),
    setMapping: args => panelWork(async () => {
      const id = Number(args.itsaplanProjectId);
      const known = state.projects.find(p => p.id === id);
      if (!known) throw userError('Refresh itsaplan projects, then choose one from the list.');
      if (args.orbitProject === null || args.orbitProject === '') { delete state.mappings[id]; return; }
      if (!projects().some(p => p.slug === args.orbitProject)) throw userError('Choose a registered Orbit project.');
      const columns = new Set((state.columns[id] || []).map(c => c.id));
      const states = {};
      for (const key of STATE_KEYS) {
        const value = args.states?.[key];
        if (value === undefined || value === null || value === '') { states[key] = null; continue; }
        if (!columns.has(Number(value))) throw userError('Choose states from the itsaplan project\'s own list.');
        states[key] = Number(value);
      }
      if (args.states && Object.keys(args.states).some(key => !STATE_KEYS.includes(key))) throw userError('Unknown lifecycle.');
      if (states.sent_back != null && LIFECYCLES.some(key => states[key] === states.sent_back)) {
        throw userError('The sent-back state must differ from every state Orbit moves cards into.');
      }
      state.mappings[id] = { itsaplanProjectId: id, ref: known.ref, name: known.name, orbitProject: args.orbitProject, states };
    }),
    dispose() { disposed = true; stop(); },
  };
}

let bridge;
function panelTool(name, properties, required, handler) {
  return { name, description: `itsaplan panel: ${name.slice(9).replaceAll('_', ' ')}.`, panelOnly: true, isListed: () => false,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    handler: args => bridge ? handler(args || {}) : { error: 'itsaplan is starting.' } };
}
const stateProperties = Object.fromEntries(STATE_KEYS.map(key => [key, { type: ['integer', 'null'] }]));
const pluginTools = {
  itsaplan_pair: panelTool('itsaplan_pair', { baseUrl: { type: 'string' }, apiKey: { type: 'string' }, label: { type: 'string' } }, ['apiKey'], args => bridge.pair(args)),
  itsaplan_unpair: panelTool('itsaplan_unpair', { slot: { type: 'string' } }, ['slot'], args => bridge.unpair(args)),
  itsaplan_status: panelTool('itsaplan_status', {}, [], () => bridge.status()),
  itsaplan_sync_now: panelTool('itsaplan_sync_now', {}, [], () => bridge.sync()),
  itsaplan_refresh: panelTool('itsaplan_refresh', {}, [], () => bridge.refresh()),
  itsaplan_set_mapping: panelTool('itsaplan_set_mapping', { itsaplanProjectId: { type: 'integer' }, orbitProject: { type: ['string', 'null'] },
    states: { type: 'object', properties: stateProperties, additionalProperties: false } }, ['itsaplanProjectId', 'orbitProject'], args => bridge.setMapping(args)),
};
function activate(api) { bridge?.dispose(); bridge = createBridge(api); }
// Reached only through Orbit's scoped core dispatcher (callItsaplanAgentTool).
const agentTools = {
  orbit_itsaplan_status: args => bridge ? bridge.agentStatus(args) : { error: 'itsaplan is starting.' },
};
module.exports = { activate, pluginTools, agentTools, createBridge, VERSION };
