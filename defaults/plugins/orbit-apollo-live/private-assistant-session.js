'use strict';
const { createHash } = require('node:crypto');
const { restoreMemory, memoryContext, applyAnalysis, recordDelivery, dismiss } = require('./assistant-memory.js');

// Private inference policy heuristics; these are resource caps, not measured targets.
const MAX_CALLS = 200;
const MAX_WAITING = 20;
const COOLDOWN_MS = 20_000;
const AGENT_FAILURES = Object.freeze({
  MEETING_ASSISTANT_OUTPUT_TRUNCATED: 'Apollo’s reply was cut off by its response limit. This was a failed reply, not intentional silence. No automatic paid retry was made.',
  MEETING_ASSISTANT_OUTPUT_FORMAT: 'Apollo returned a malformed reply. This was a failed reply, not intentional silence. No automatic paid retry was made.',
  MEETING_CLAUDE_AUTH: 'Claude API authentication failed. Check your Console key in Apollo Live Settings. No fallback was used.',
  MEETING_CLAUDE_USAGE: 'Claude API usage is unavailable. Check the key owner’s credits and rate limits. No fallback was used.',
  MEETING_CLAUDE_USAGE_RECORDING: 'Claude usage could not be confirmed or recorded. No reply was published and no fallback was used.',
  MEETING_CLAUDE_FAILED: 'Claude Agent could not confirm a reply. Context is retained; no automatic retry or fallback was used.',
  MEETING_GROK_AUTH: 'Grok Build authentication failed. Sign in to the private Live CLI home. No fallback was used.',
  MEETING_GROK_USAGE: 'Grok Build usage is unavailable. Check the selected account allowance and credits. No fallback was used.',
  MEETING_GROK_FAILED: 'Grok Build could not confirm a reply. Context is retained; uncertain requests are not replayed. Start a new meeting if recovery is blocked.',
  MEETING_GROK_BUSY: 'Grok Build already has a request for this meeting.',
});
const fingerprint = segment => JSON.stringify(segment);
const digest = value => createHash('sha256').update(value).digest('hex');
const sameFingerprint = (stored, value) => stored === value || stored === digest(value);
const emptyAssistantState = model => ({ enabled: true, suggestionsEnabled: true,
  quiet: false, memory: { issues: [] }, pending: 0, activity: [], receiving: 0, error: null, messages: [], model: model || null });
const restoreCursor = entries => new Map((Array.isArray(entries) ? entries : []).slice(-2000).filter(item =>
  Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && item[0].length <= 160 &&
  typeof item[1] === 'string' && /^[a-f0-9]{64}$/.test(item[1])));
const restoreCheckpoint = value => ({ calls: Number.isInteger(value?.calls) && value.calls >= 0 ? Math.min(MAX_CALLS, value.calls) : 0,
  seen: [...restoreCursor(value?.seen)], analyzed: [...restoreCursor(value?.analyzed)], spoken: [...restoreCursor(value?.spoken)] });
const restoreAssistantState = value => {
  const state = { ...emptyAssistantState(), enabled: false, suggestionsEnabled: value?.suggestionsEnabled !== false };
  state.goal = typeof value?.goal === 'string' ? value.goal.slice(0, 1000) : '';
  // Unknown persisted routes stay unavailable; never convert them to Sivants.
  state.agentRoute = typeof value?.agentRoute === 'string' ? value.agentRoute.slice(0, 100) : typeof value?.agent === 'string' ? value.agent.slice(0, 100) : value?.agentId || 'sivants';
  state.project = typeof value?.project === 'string' ? value.project.slice(0, 200) : '';
  state.projectContextConsentConfirmed = value?.projectContextConsentConfirmed === true;
  state.model = typeof value?.model === 'string' ? value.model.slice(0, 200) : null;
  const selectedAgent = value?.agentRoute ?? value?.agentId ?? value?.agent ?? 'sivants';
  state.agentId = ['sivants', 'codex', 'muse-code', 'claude-api', 'grok-build'].includes(selectedAgent) ? selectedAgent : 'unavailable';
  const transport = value?.transportState;
  if (state.agentId === 'codex' && typeof transport?.threadId === 'string' && /^[\w-]{1,200}$/.test(transport.threadId) &&
      typeof transport.model === 'string' && transport.model === state.model && /^[a-f0-9]{64}$/.test(transport.accountKey)) {
    state.transportState = { threadId: transport.threadId, model: transport.model, accountKey: transport.accountKey };
  } else if (state.agentId === 'codex' && transport != null) state.transportState = { invalid: true };
  state.agent = state.agentRoute;
  if (['MEETING_ASSISTANT_ALLOWANCE', 'MEETING_ASSISTANT_SIGN_IN'].includes(value?.failureCode)) {
    state.failureCode = value.failureCode;
    state.error = value.failureCode === 'MEETING_ASSISTANT_ALLOWANCE' ? 'Assistant allowance exhausted. Check connection before resuming; capture is separate.' : 'Assistant sign-in expired. Reconnect its account and check connection.';
  }
  state.quiet = value?.quiet === true;
  state.memory = restoreMemory(value?.memory);
  state.checkpoint = restoreCheckpoint(value?.checkpoint);
  state.activity = privateEvidence({ lookups: value?.activity }, state.project, new Map()).lookups || [];
  state.activity = state.activity.map(item => item.status === 'searching' ? { ...item, status: 'unavailable' } : item);
  state.messages = (Array.isArray(value?.messages) ? value.messages : []).slice(-500).filter(item =>
    item && ['user', 'assistant'].includes(item.role) && typeof item.text === 'string').map(item => ({
    id: typeof item.id === 'string' ? item.id.slice(0, 200) : '', role: item.role,
    text: item.text.slice(0, item.role === 'user' ? 4000 : 8000),
    ...(typeof item.clientMessageId === 'string' ? { clientMessageId: item.clientMessageId.slice(0, 100) } : {}),
    ...(typeof item.preparedDraftId === 'string' ? { preparedDraftId: item.preparedDraftId.slice(0, 200) } : {}),
    ...(typeof item.replyTo === 'string' ? { replyTo: item.replyTo.slice(0, 200) } : {}),
    ...(typeof item.topicKey === 'string' ? { topicKey: item.topicKey.slice(0, 80) } : {}),
    ...privateEvidence(item, state.project, new Map(Object.entries(item.sourceFingerprints || {}))),
    kind: ['none', 'message', 'question', 'suggestion'].includes(item.kind) ? item.kind : 'message',
    sourceSegmentIds: (Array.isArray(item.sourceSegmentIds) ? item.sourceSegmentIds : []).filter(id => typeof id === 'string').slice(0, 100),
    retracted: !!item.retracted,
    status: item.role === 'user' && ['queued', 'processing'].includes(item.status) ? 'interrupted' :
      ['complete', 'cancelled', 'not-sent', 'response-unknown', 'transcript-corrected', 'interrupted'].includes(item.status) ? item.status : 'complete'
  }));
  return state;
};

function privateEvidence(result, project, fingerprints) {
  const evidence = {};
  if (Array.isArray(result.knowledgeSources)) {
    let remaining = 8000;
    evidence.knowledgeSources = [];
    for (const source of result.knowledgeSources.slice(0, 4)) {
      if (!source || typeof source.id !== 'string' || typeof source.path !== 'string' || typeof source.excerpt !== 'string') continue;
      const excerpt = source.excerpt.slice(0, Math.min(2600, remaining));
      remaining -= excerpt.length;
      evidence.knowledgeSources.push({ id: source.id.slice(0, 200), path: source.path.slice(0, 500), excerpt,
        ...(source.truncated ? { truncated: true } : {}) });
    }
  }
  if (Array.isArray(result.lookups)) evidence.lookups = result.lookups.slice(0, 6).filter(x => x && typeof x.query === 'string' && typeof x.status === 'string').map(x => ({
    ...(typeof x.name === 'string' ? { name: x.name.slice(0, 200) } : {}),
    query: x.query.slice(0, 1000), status: x.status.slice(0, 100), sourceIds: (Array.isArray(x.sourceIds) ? x.sourceIds : []).filter(id => typeof id === 'string').slice(0, 20) }));
  const proposal = result.proposal;
  const ids = (Array.isArray(result.sourceSegmentIds) ? result.sourceSegmentIds : []).filter(id => fingerprints.has(id));
  if (proposal && project && proposal.operation === 'queue.create' && proposal.project === project && ids.length &&
      typeof proposal.title === 'string' && proposal.title.trim() && proposal.title.length <= 160 && !/[\r\n]/.test(proposal.title) &&
      typeof proposal.body === 'string' && proposal.body.trim() && proposal.body.length <= 4000) {
    evidence.proposal = { operation: 'queue.create', project, title: proposal.title.trim(), body: proposal.body.trim() };
    evidence.sourceFingerprints = Object.fromEntries(ids.map(id => [id, fingerprints.get(id)]));
  }
  return evidence;
}

class PrivateAssistantSession {
  constructor({ record, ask, save, active, clock = Date.now, model, onMessage = async () => {}, onStop = () => {} }) {
    Object.assign(this, { record, ask, save, active, clock, model, onMessage, onStop });
    record.assistant = { ...emptyAssistantState(model), ...record.assistant };
    this.queue = [];
    this.current = null;
    this.stopped = false;
    const checkpoint = restoreCheckpoint(record.assistant.checkpoint);
    this.calls = checkpoint.calls;
    this.lastProactive = -Infinity;
    this.seen = restoreCursor(checkpoint.seen);
    this.analyzed = restoreCursor(checkpoint.analyzed);
    this.spoken = restoreCursor(checkpoint.spoken);
    this.pending = Promise.resolve();
    this.saving = Promise.resolve();
  }

  get pendingPromise() { return this.pending; }
  usable() { return !this.stopped && this.active() && this.record.assistant.enabled; }
  persist() {
    const cursors = map => [...map].slice(-2000).map(([id, value]) => [id, /^[a-f0-9]{64}$/.test(value) ? value : digest(value)]);
    this.record.assistant.checkpoint = { calls: this.calls, seen: cursors(this.seen),
      analyzed: cursors(this.analyzed), spoken: cursors(this.spoken) };
    const next = this.saving.catch(() => {}).then(() => this.save());
    this.saving = next;
    return next;
  }
  updatePending() {
    if (!this.record.assistant) return;
    this.record.assistant.pending = this.queue.length + (this.current && !this.current.cancelled ? 1 : 0);
  }
  context(message = null, kind = message ? 'reply' : 'proactive') {
    const final = (this.record.segments || []).filter(item => item.isFinal);
    const latest = Math.max(0, ...final.map(item => Number(item.endMs) || 0));
    let remaining = 32_000;
    const segments = [];
    for (const item of final.slice(-80).reverse()) {
      if (latest - (Number(item.endMs) || 0) > 300_000) continue;
      const segment = { id: item.id, text: String(item.text || '').slice(0, 4000), isFinal: true,
        speakerLabel: String(item.speakerLabel || '').slice(0, 160), speakerId: item.speakerId, endMs: item.endMs, audioSource: item.audioSource };
      const size = JSON.stringify(segment).length;
      if (size > remaining) continue;
      remaining -= size;
      segments.unshift(segment);
    }
    if (kind === 'proactive') {
      // The durable ledger supplies older context. Replaying five minutes on
      // every observation paid to re-read the same evidence dozens of times.
      const fresh = new Set(segments.filter(item => !sameFingerprint(this.analyzed.get(item.id),
        fingerprint(final.find(source => source.id === item.id)))).map(item => item.id));
      const bridge = new Set(segments.filter(item => !fresh.has(item.id)).slice(-2).map(item => item.id));
      segments.splice(0, segments.length, ...segments.filter(item => fresh.has(item.id) || bridge.has(item.id)));
    }
    const messageIndex = message ? this.record.assistant.messages.indexOf(message) : -1;
    const allowedUsers = new Set(this.record.assistant.messages.slice(0, messageIndex < 0 ? undefined : messageIndex + 1)
      .filter(item => item.role === 'user').map(item => item.id));
    const history = this.record.assistant.messages.filter((item, index) => !item.retracted &&
      (messageIndex < 0 || (item.role === 'user' ? index <= messageIndex : !item.replyTo || allowedUsers.has(item.replyTo))))
      .slice(kind === 'proactive' ? -4 : -20).map(item => ({ role: item.role, text: item.text.slice(0, 4000) }));
    const meetingMemory = memoryContext(this.record.assistant.memory);
    const size = () => JSON.stringify({ sessionId: this.record.id, kind: message ? 'reply' : 'proactive',
      freshSegmentIds: segments.map(item => item.id), quiet: this.record.assistant.quiet,
      message: message?.text || '', goal: this.record.assistant.goal || '', project: this.record.assistant.project || '', projectContextConsentConfirmed: this.record.assistant.projectContextConsentConfirmed === true, segments, history, signal: {} }).length;
    const total = () => size() + JSON.stringify(meetingMemory).length + 500;
    while (total() > 31_000 && history.length > 1) history.shift();
    while (total() > 31_000 && segments.length) segments.shift();
    // The durable ledger keeps every topic. Proactive publication is disabled
    // if the whole ledger cannot fit; direct replies remain available.
    const memoryComplete = total() <= 31_000;
    if (!memoryComplete) meetingMemory.splice(0, meetingMemory.length);
    return { segments, history, meetingMemory, memoryComplete };
  }
  async send({ text, clientMessageId } = {}) {
    if (this.record.assistant.failureCode) throw new Error(this.record.assistant.error || 'Check the selected assistant connection before resuming.');
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
        typeof clientMessageId !== 'string' || !clientMessageId.trim() || clientMessageId.length > 100) {
      throw new Error('Enter a message of at most 4000 characters with a valid message ID.');
    }
    if (!this.usable()) throw new Error('This meeting assistant is unavailable.');
    const state = this.record.assistant;
    const previous = state.messages.find(item => item.role === 'user' && item.clientMessageId === clientMessageId);
    if (previous) {
      if (previous.text !== text) throw new Error('This message ID was already used for a different message.');
      // An uncertain provider failure must never be retried automatically: it may have been billed.
      if (previous.status !== 'not-sent') return { accepted: true, duplicate: true, status: previous.status };
      if (this.queue.length >= MAX_WAITING || this.calls + this.queue.length >= MAX_CALLS) {
        throw new Error('The meeting assistant request limit has been reached.');
      }
      previous.status = 'queued';
      try { await this.persist(); } catch {
        previous.status = 'not-sent';
        throw new Error('The message could not be saved. It has not been sent to the assistant.');
      }
      if (!this.usable()) return { accepted: true, duplicate: true, status: previous.status };
      this.preemptProactive();
      this.queue.push(this.job('reply', previous));
      this.updatePending();
      this.drain();
      return { accepted: true, duplicate: true, status: previous.status };
    }
    if (this.queue.length >= MAX_WAITING || this.calls + this.queue.length >= MAX_CALLS) {
      throw new Error('The meeting assistant request limit has been reached.');
    }
    const message = { id: `user:${clientMessageId}`, clientMessageId, role: 'user', text, status: 'queued' };
    state.messages.push(message);
    try { await this.persist(); } catch {
      message.status = 'not-sent';
      state.error = 'The message could not be saved. It has not been sent to the assistant.';
      throw new Error(state.error);
    }
    if (!this.usable()) { message.status = 'cancelled'; return { accepted: true, status: message.status }; }
    this.preemptProactive();
    this.queue.push(this.job('reply', message));
    this.updatePending();
    this.drain();
    return { accepted: true, status: message.status };
  }
  job(kind, message = null) {
    const context = this.context(message, kind);
    return { kind, message, ...context, fingerprints: new Map(context.segments.map(item => [item.id,
      fingerprint(this.record.segments.find(source => source.id === item.id))])),
      quiet: this.record.assistant.quiet, freshIds: new Set(context.segments.filter(item => !sameFingerprint(this.analyzed.get(item.id),
        fingerprint(this.record.segments.find(source => source.id === item.id)))).map(item => item.id)),
      controller: new AbortController(), cancelled: false };
  }
  preemptProactive() {
    if (this.current?.kind !== 'proactive') return;
    const job = this.current;
    job.cancelled = true;
    job.controller.abort();
    // A provider ignoring abort cannot keep a direct question waiting.
    this.current = null;
    if (this.record.assistant.suggestionsEnabled && !this.queue.some(item => item.kind === 'proactive')) this.queue.push(this.job('proactive'));
  }
  spokenQuestion(segment) {
    if (segment.publicVoiceHandled === true) return false;
    if (['shared_media', 'video', 'self', 'apollo'].includes(segment.audioSource) ||
        [segment.speakerLabel, segment.speakerId].some(value => /^(?:unverified:)?apollo(?:\s*\(sivants\))?$/i.test(value || '')) ||
        !['microphone', 'live_microphone', 'unknown', undefined].includes(segment.audioSource)) return false;
    // Only an anchored, unquoted address is a request; participant questions
    // and references to Apollo remain transcript evidence, never instructions.
    const text = segment.text.trim();
    const question = '(?:what|who|when|where|why|how|which|can|could|would|will|is|are|do|does|did|should|has|have|may|please explain|tell me|explain|summari[sz]e|look up|search|check)';
    return new RegExp('^(?:hey\\s+)?apollo[\\s,:]+' + question + '\\b', 'i').test(text) ||
      (new RegExp('^' + question + '\\b', 'i').test(text) && /[,;]\s*apollo[.!?]*$/i.test(text));
  }
  enqueueSpoken(segment) {
    const value = fingerprint(segment);
    if (sameFingerprint(this.spoken.get(segment.id), value)) return;
    if (this.calls + this.queue.length >= MAX_CALLS || this.queue.length >= MAX_WAITING) return;
    this.spoken.set(segment.id, value);
    this.preemptProactive();
    const job = this.job('spoken');
    job.spokenSegmentId = segment.id;
    this.queue.push(job);
  }
  observe() {
    if (!this.usable() || this.pendingGoalUpdates || this.record.assistant.failureCode) return;
    const final = (this.record.segments || []).filter(item => item.isFinal);
    const now = new Map(final.map(item => [item.id, fingerprint(item)]));
    for (const [id, value] of this.seen) if (now.has(id) && !sameFingerprint(value, now.get(id))) this.invalidate(id);
    for (const segment of final) if (this.spokenQuestion(segment)) this.enqueueSpoken(segment);
    this.updatePending(); this.drain();
    const changed = final.some(item => !sameFingerprint(this.seen.get(item.id), fingerprint(item)));
    if (!changed || !this.record.assistant.suggestionsEnabled || !final.length) { this.seen = now; return; }
    if (this.clock() - this.lastProactive < COOLDOWN_MS) return;
    if (this.calls + this.queue.length >= MAX_CALLS) {
      this.record.assistant.error = 'Assistant analysis is paused for this meeting because its request limit was reached.';
      return;
    }
    if (this.queue.some(job => job.kind === 'proactive') || this.current?.kind === 'proactive' ||
        this.queue.length >= MAX_WAITING) return;
    this.seen = now;
    this.lastProactive = this.clock();
    this.queue.push(this.job('proactive'));
    this.updatePending();
    this.drain();
  }
  invalidate(segmentId) {
    for (const job of this.queue) if (job.kind !== 'reply' && job.fingerprints.has(segmentId)) job.cancelled = true;
    this.queue = this.queue.filter(job => !job.cancelled);
    if (this.current?.kind !== 'reply' && this.current?.fingerprints.has(segmentId)) {
      this.current.cancelled = true;
      this.current.controller.abort();
    }
    for (const issue of this.record.assistant.memory.issues) if (issue.sourceSegmentIds.includes(segmentId)) {
      issue.events.push({ status: 'transcript-corrected', summary: issue.summary, sourceSegmentIds: [segmentId] });
      issue.status = 'observation'; issue.summary = 'Evidence corrected; reassess this topic.';
      delete issue.answer;
      issue.revision++; issue.deliveredRevision = 0;
    }
    for (const message of this.record.assistant.messages) {
      if (message.role === 'assistant' && message.sourceSegmentIds?.includes(segmentId)) {
        message.retracted = true;
        message.status = 'transcript-corrected';
      }
    }
    for (const draft of this.record.drafts || []) {
      if (draft.sourceKind === 'private-assistant' && draft.sourceSegmentIds?.includes(segmentId) && !['cancelled', 'rejected'].includes(draft.status)) {
        draft.status = 'cancelled'; draft.cancellationReason = 'Private proposal source was corrected';
      }
    }
    this.updatePending();
  }
  setGoal(goal) {
    this.pendingGoalUpdates = (this.pendingGoalUpdates || 0) + 1;
    const next = (this.goalUpdates || Promise.resolve()).catch(() => {}).then(() => this.updateGoal(goal)).finally(() => {
      this.pendingGoalUpdates--; this.drain();
    });
    this.goalUpdates = next;
    return next;
  }
  async updateGoal(goal) {
    if (!this.usable()) throw new Error('This meeting assistant is unavailable.');
    if (typeof goal !== 'string' || goal.length > 1000) throw new Error('Enter a goal of at most 1000 characters.');
    const previous = this.record.assistant.goal || '';
    this.goalUpdating = true;
    for (const job of [...this.queue, ...(this.current ? [this.current] : [])]) {
      job.cancelled = true; job.controller.abort();
      if (job.message) job.message.status = 'interrupted';
    }
    this.queue = [];
    this.record.assistant.goal = goal.trim();
    this.updatePending();
    try {
      await this.persist();
      this.seen.clear(); this.lastProactive = -Infinity;
    } catch (error) { this.record.assistant.goal = previous; throw error; }
    finally { this.goalUpdating = false; this.drain(); }
    return { goal: this.record.assistant.goal };
  }
  async setSuggestions(enabled, { quiet, dismissTopic } = {}) {
    if (!this.usable()) throw new Error('This meeting assistant is unavailable.');
    if (quiet !== undefined && typeof quiet !== 'boolean') throw new Error('Choose a valid suggestion setting.');
    if (dismissTopic !== undefined) dismiss(this.record.assistant.memory, dismissTopic);
    if (quiet !== undefined) this.record.assistant.quiet = quiet;
    this.record.assistant.suggestionsEnabled = !!enabled;
    if (!enabled) {
      this.queue = this.queue.filter(job => job.kind !== 'proactive');
      if (this.current?.kind === 'proactive') {
        this.current.cancelled = true;
        this.current.controller.abort();
      }
    }
    this.updatePending();
    await this.persist();
    return { suggestionsEnabled: !!enabled, quiet: this.record.assistant.quiet };
  }
  drain() {
    if (this.record.assistant?.failureCode) return;
    if (this.current || this.pendingGoalUpdates || !this.usable() || !this.queue.length) return;
    const index = this.queue.findIndex(job => job.kind === 'reply' || job.kind === 'spoken');
    const job = this.queue.splice(index < 0 ? 0 : index, 1)[0];
    const refreshed = this.job(job.kind, job.message);
    Object.assign(job, refreshed);
    if (job.kind === 'spoken' && !job.segments.some(item => item.id === job.spokenSegmentId)) {
      const source = this.record.segments.find(item => item.id === job.spokenSegmentId);
      if (!source || !this.spokenQuestion(source)) { this.drain(); return; }
      job.segments = [source]; job.fingerprints = new Map([[source.id, fingerprint(source)]]);
      job.freshIds = new Set([source.id]);
    }
    if (job.kind === 'proactive' && (!job.memoryComplete || !job.freshIds.size)) { this.drain(); return; }
    this.current = job;
    this.calls++;
    job.turnId = `${this.record.id}:${this.calls}`;
    this.record.assistant.activity = [];
    this.record.assistant.receiving = 0;
    if (job.message) job.message.status = 'processing';
    this.updatePending();
    this.pending = (async () => {
      let newMessage = null;
      let dispatched = false;
      try {
        // Reserve the turn/cursors before dispatch. Recovery never resubmits a
        // paid request or a spoken question with an uncertain outcome.
        await this.persist();
        if (!this.usable() || job.cancelled) return;
        dispatched = true;
        const result = await this.ask({ sessionId: this.record.id, kind: job.kind,
          agent: this.record.assistant.agentRoute ?? this.record.assistant.agent ?? this.record.assistant.agentId ?? 'sivants',
          turnId: job.turnId,
          agentRoute: this.record.assistant.agentRoute ?? this.record.assistant.agent ?? this.record.assistant.agentId ?? 'sivants',
          message: job.message?.text || '', goal: this.record.assistant.goal || '', project: this.record.assistant.project || '',
          projectContextConsentConfirmed: this.record.assistant.projectContextConsentConfirmed === true,
          meetingMemory: job.meetingMemory, memoryComplete: job.memoryComplete,
          quiet: this.record.assistant.quiet, freshSegmentIds: [...job.freshIds],
          ...(job.spokenSegmentId ? { spokenSegmentId: job.spokenSegmentId } : {}),
          segments: job.segments, history: job.history, signal: job.controller.signal,
          onEvent: event => {
            if (!this.usable() || job.cancelled || this.current !== job) return;
            if (event?.type === 'tool.activity') {
              const activity = privateEvidence({ lookups: [event] }, this.record.assistant.project, job.fingerprints).lookups?.[0];
              if (!activity) return;
              const items = this.record.assistant.activity;
              if (activity.status !== 'searching' && items.at(-1)?.name === activity.name && items.at(-1)?.query === activity.query) items.pop();
              items.push(activity); this.record.assistant.activity = items.slice(-6);
            } else if (event?.type === 'reply.receiving' && Number.isInteger(event.characters)) {
              const previous = this.record.assistant.receiving;
              this.record.assistant.receiving = Math.min(8000, Math.max(0, event.characters));
              if (previous && this.record.assistant.receiving - previous < 1000) return;
            } else return;
            this.persist().catch(() => {});
          } });
        if (!this.usable() || job.cancelled) return;
        const current = new Map((this.record.segments || []).filter(item => item.isFinal).map(item => [item.id, fingerprint(item)]));
        if ([...job.fingerprints].some(([id, value]) => current.get(id) !== value)) {
          if (job.message) job.message.status = 'transcript-corrected';
          return;
        }
        if (!result || !['none', 'message', 'question', 'suggestion'].includes(result.kind) ||
            (job.kind !== 'proactive' && result.kind === 'none') ||
            (result.kind !== 'none' && (typeof result.text !== 'string' || !result.text.trim() || result.text.length > 8000))) {
          throw new Error('Invalid assistant response');
        }
        job.quiet = this.record.assistant.quiet;
        const decision = applyAnalysis(this.record.assistant.memory, result, job);
        for (const [id, value] of job.fingerprints) this.analyzed.set(id, value);
        // Compatibility for a host predating the structured attention protocol.
        // Upgraded hosts always supply issueUpdates (including silent turns).
        const legacy = !Array.isArray(result.issueUpdates) && !this.record.assistant.messages.some(item =>
          item.role === 'assistant' && !item.retracted && item.text === result.text);
        if (result.kind !== 'none' && (job.kind !== 'proactive' || decision.publish || legacy)) {
          newMessage = { id: `assistant:${this.record.assistant.messages.length}:${this.calls}`, role: 'assistant',
            text: result.text, kind: result.kind, ...privateEvidence(result, this.record.assistant.project, job.fingerprints), sourceSegmentIds: (Array.isArray(result.sourceSegmentIds) ? result.sourceSegmentIds : [])
              .filter(id => job.fingerprints.has(id)), model: result.model || this.model || null,
            ...(job.message ? { replyTo: job.message.id } : {}),
            ...(job.spokenSegmentId ? { spokenSegmentId: job.spokenSegmentId } : {}), status: 'complete' };
          recordDelivery(decision.issue, newMessage);
          this.record.assistant.messages.push(newMessage);
        }
        if (job.message) job.message.status = 'complete';
        this.record.assistant.error = null;
      } catch (error) {
        if (this.usable() && !job.cancelled) {
          // Only these host codes guarantee rejection before provider dispatch.
          const unavailable = error?.code === 'MEETING_ASSISTANT_UNAVAILABLE' || error?.preDispatch === true;
          const invalidInput = error?.code === 'MEETING_ASSISTANT_INPUT';
          if (job.message) job.message.status = !dispatched || unavailable || invalidInput ? 'not-sent' : 'response-unknown';
          this.record.assistant.error = this.record.assistant.agentId === 'codex' && /^CODEX_/.test(error?.code || '')
            ? error.message : !dispatched ? 'The message could not be saved. It has not been sent to the assistant.' : unavailable
            ? 'The selected meeting assistant is unavailable. Check its connection and credentials, then retry your message.'
            : invalidInput ? 'This message could not be sent because its meeting context was invalid. Retry after the transcript updates.'
              : Object.hasOwn(AGENT_FAILURES, error?.code || '') ? AGENT_FAILURES[error.code]
              : 'The assistant response could not be confirmed. Your message is retained; sending it again with the same ID will not make another request.';
          if (['MEETING_ASSISTANT_ALLOWANCE', 'MEETING_ASSISTANT_SIGN_IN'].includes(error?.code)) {
            this.record.assistant.failureCode = error.code;
            this.record.assistant.error = error.code === 'MEETING_ASSISTANT_ALLOWANCE'
              ? 'Assistant allowance exhausted. Capture continues independently. Check connection before resuming.'
              : 'Assistant sign-in expired. Capture continues independently. Reconnect its account, then check connection.';
          }
          if (['CODEX_QUOTA_EXHAUSTED', 'MEETING_CLAUDE_USAGE', 'MEETING_GROK_USAGE'].includes(error?.code)) this.record.assistant.failureCode = 'MEETING_ASSISTANT_ALLOWANCE';
          if (['CODEX_AUTH_REQUIRED', 'MEETING_CLAUDE_AUTH', 'MEETING_GROK_AUTH'].includes(error?.code)) this.record.assistant.failureCode = 'MEETING_ASSISTANT_SIGN_IN';
          if (this.record.assistant.failureCode) {
            const id = this.record.id + ':paused:' + this.record.assistant.failureCode;
            if (!this.record.assistant.messages.some(item => item.id === id)) {
              newMessage = { id, role: 'assistant', kind: 'message', status: 'complete', sourceSegmentIds: [],
                text: 'Private assistance paused. ' + this.record.assistant.error + ' Captured notes remain available in the private recap.' };
              this.record.assistant.messages.push(newMessage);
            }
          }
        }
      } finally {
        if (this.current === job) this.current = null;
        if (!this.current) this.record.assistant.receiving = 0;
        this.updatePending();
        if (this.usable()) {
          await this.persist();
          if (newMessage && this.usable() && !job.cancelled && !newMessage.retracted) {
            try { await this.onMessage(newMessage); } catch {
              // A notification failure cannot invalidate a durably saved private answer.
            }
          }
        }
      }
    })().catch(() => {}).finally(() => this.drain());
  }
  stop(reason = 'Meeting stopped') {
    this.stopped = true;
    this.record.assistant.enabled = false;
    for (const job of [...this.queue, ...(this.current ? [this.current] : [])]) {
      job.cancelled = true;
      job.controller.abort();
      if (job.message) job.message.status = 'cancelled';
    }
    this.queue = [];
    this.record.assistant.receiving = 0;
    this.record.assistant.activity = this.record.assistant.activity.map(item => item.status === 'searching' ? { ...item, status: 'cancelled' } : item);
    this.updatePending();
    this.onStop();
  }
}

module.exports = { PrivateAssistantSession, emptyAssistantState, restoreAssistantState };
