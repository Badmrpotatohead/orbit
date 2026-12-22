'use strict';

// #8091: live dispatch is gated by evidence, provider identity, and exact approval.
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createShadowSession, scoreReplay } = require('./core.js');
const { VexaProvider } = require('./vexa-provider.js');
const { createProvider } = require('./provider-factory.js');
const { ManagedProvider, captureStatus } = require('./managed-provider.js');
const { createDecisionEngine, compareDecisions } = require('./decision-engine-factory.js');
const { createActionExecutor } = require('./execution-engine.js');
const { evaluateAcceptance } = require('./acceptance.js');
const { MeetingServices } = require('./meeting-services.js');
const { readPreferences, savePreferences, loadInitialConnection } = require('./configuration.js');
const { MediaBridge, SpeechSynthesizer } = require('./voice.js');
const { generateRecap } = require('./semantic-recap.js');
const { summarizeMeeting } = require('./end-summary.js');
const { archiveMeeting, meetingHistory } = require('./meeting-history.js');
const { readableTranscript } = require('./readable-transcript.js');
const { planFromDraft } = require('./action-planner.js');
const { ModelSession, emptyModelState, fingerprint } = require('./model-session.js');
const { PrivateAssistantSession, restoreAssistantState } = require('./private-assistant-session.js');
const { deliverBatch } = require('./codex-chat-relay.js');
const { createPrivateDraft, createDraft, editDraft, reviewDraft, cancelDraft, buildRecap } = require('./action-ledger.js');
const replay = require('./replay.json');

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HISTORY = 2000;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_FILE_BYTES = 12_000_000;
const TERMINAL = new Set(['stopped', 'ended']);
const clone = value => JSON.parse(JSON.stringify(value));

class ApolloLiveRuntime {
  constructor(api, { dataDir = path.join(__dirname, 'data'), providerFactory = config => createProvider(config),
    decisionEngineFactory = config => createDecisionEngine(config),
    clock = () => Date.now(), schedule = setTimeout, unschedule = clearTimeout } = {}) {
    this.api = api;
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'session.json');
    this.providerFactory = providerFactory;
    this.decisionEngineFactory = decisionEngineFactory;
    this.modelSession = null;
    this.privateAssistant = null;
    this.clock = clock;
    this.schedule = schedule;
    this.unschedule = unschedule;
    this.record = null;
    this.provider = null;
    this.core = null;
    this.timer = null;
    this.retentionTimer = null;
    this.stopping = false;
    this.disposed = false;
    this.polling = false;
    this.write = Promise.resolve();
    this.pending = Promise.resolve();
    this.storageError = null;
    this.setupError = null;
    this.initialConnection = {};
    this.executor = null;
    this.mediaBridge = null;
    this.actionPending = Promise.resolve();
    this.auxiliary = new Set();
    this.services = new MeetingServices({ dataDir, clock, schedule, unschedule,
      join: args => this.join(args), canJoin: () => !this.record && !this.disposed && !this.storageError });
    this.ready = this.load();
  }

  config() {
    return { baseUrl: String(this.api.getSecret('BASE_URL') || ''), apiKey: String(this.api.getSecret('API_KEY') || '') };
  }

  preferences() { return readPreferences(this.api, this.initialConnection); }

  release() {
    const result = evaluateAcceptance(this.services.evidence || {});
    const digest = createHash('sha256').update(JSON.stringify(this.services.evidence || {})).digest('hex');
    let attestation;
    try { attestation = JSON.parse(this.api.getSecret('ACCEPTANCE_ATTESTATION') || 'null'); } catch { attestation = null; }
    const attested = attestation?.approved === true && attestation.digest === digest;
    return { ...result, metricsPassed: result.acceptancePassed, acceptancePassed: result.acceptancePassed && attested,
      attested, pendingApproval: this.evidenceApprovalPending === true, checks: result.gates,
      allowedPhases: result.acceptancePassed && attested ? ['shadow', 'read_only', 'actions'] : ['shadow'] };
  }

  providerConfig({ withMedia = false } = {}) {
    const preferences = this.preferences();
    const provider = this.record?.providerName || preferences.provider;
    if (provider === 'managed') return { provider: 'managed', baseUrl: 'https://api.sivants.com' };
    if (provider === 'vexa') return { ...this.config(), provider: 'vexa' };
    const config = { provider: 'recall', baseUrl: this.record?.providerName === 'recall' && this.record.gatewayUrl || preferences.recallBaseUrl,
      apiKey: this.api.getSecret('RECALL_API_KEY'), verificationSecret: this.api.getSecret('RECALL_WEBHOOK_SECRET'),
      realtimeEndpointUrl: preferences.publicBaseUrl ? `${preferences.publicBaseUrl}/api/plugins/orbit-apollo-live/webhooks/recall` : undefined };
    if (withMedia && preferences.voiceEnabled) {
      if (preferences.monthlyBudgetUsd !== null) throw new Error('Voice pricing is not available. Disable voice to enforce the monthly AI budget.');
      const apiKey = this.api.getSecret('OPENAI_API_KEY');
      if (!apiKey) throw new Error('Voice requires an OpenAI API key.');
      this.mediaBridge = new MediaBridge({ publicBaseUrl: preferences.publicBaseUrl, clock: this.clock });
      this.speech = new SpeechSynthesizer({ apiKey });
      config.mediaPageUrl = this.mediaBridge.url;
      config.synthesizeSpeech = async (text, options) => {
        if (!this.speech.cache.has(text.trim())) await this.services.recordUnpriced('openai_tts', { monthlyBudgetUsd: preferences.monthlyBudgetUsd });
        return this.speech.synthesize(text, options);
      };
      config.enqueueAudio = (bytes, options) => this.mediaBridge.enqueueAudio(bytes, options);
    }
    return config;
  }

  makeProvider(config, requestKey) {
    return config.provider === 'managed'
      ? new ManagedProvider({ api: this.api, requestKey: requestKey || this.record?.captureRequestKey, publicVoice: this.preferences().speakInMeeting })
      : this.providerFactory(config);
  }

  async managedStatus() {
    if (typeof this.api.meetingCapture !== 'function') return { managedSupported: false };
    try { return { ...captureStatus(await this.api.meetingCapture('status')), managedSupported: true }; }
    catch (error) { return { managedSupported: true, serviceAvailable: false, account: { signedIn: error.status === 401 ? false : null },
      entitlement: null, serviceMessage: error.message || 'Managed capture status is unavailable.' }; }
  }

  async setSpend({ authorized, limit } = {}) {
    if (typeof authorized !== 'boolean' || !Number.isSafeInteger(limit) || limit < 0) throw new Error('Enter a valid capture spending limit.');
    await this.api.meetingCapture('spending', { enabled: authorized, monthly_credit_limit: limit });
    return this.status();
  }

  attachExecutor(record = this.record) {
    if (!record) return;
    this.executor = createActionExecutor({ api: this.api, provider: this.provider,
      getSession: () => this.record === record ? record : null,
      active: () => this.record === record && !this.stopping && !this.disposed && !this.storageError && !this.services.error &&
        this.clock() < record.expiresAt && record.hostVerified === true &&
        this.release().allowedPhases.includes(record.phase) && record.phase !== 'shadow',
      save: async () => {
        if (this.record !== record) return;
        await this.persist();
        if (this.storageError) throw new Error(this.storageError);
      } });
  }

  stopAuxiliary() {
    for (const controller of this.auxiliary) controller.abort();
    this.auxiliary.clear();
  }

  async toolContext() {
    const projects = (await this.api.getProjects?.() || []).slice(0, 100);
    const tools = await this.api.listConnectedTools?.() || [];
    return { projects, tools, contextFiles: require('./manifest.json').contextFiles };
  }

  createModelSession(record, engine) {
    return new ModelSession({ record, engine, save: () => this.persist(),
      active: () => this.record === record && !this.stopping && !this.disposed && !this.storageError &&
        this.clock() < record.expiresAt,
      getToolContext: () => this.toolContext(),
      onDraft: async (draft, context) => {
        const plan = planFromDraft(draft, context);
        draft.plan = plan;
        await this.persist();
        const source = record.segments.find(s => s.id === draft.segmentId);
        // Unknown audio provenance remains review-only, even with a verified host.
        if (record.hostVerified && source?.speakerId === record.hostSpeakerId &&
            ['microphone', 'live_microphone'].includes(source.audioSource) &&
            ['project.list', 'context.read', 'connected.read'].includes(plan.operation) && record.phase !== 'shadow') {
          await this.executeDraft({ sessionId: record.id, draftId: draft.id,
            expectedRevision: draft.revision, expectedDigest: draft.digest, operation: plan.operation });
        }
      } });
  }

  async assistantAvailability(route = this.record?.codexChat ? 'codex-chat' : this.record?.assistant?.agentRoute || this.record?.assistant?.agent || this.record?.assistant?.agentId || this.preferences().assistantAgent) {
    const unavailable = { available: false, model: null, billingLabel: '',
      unavailableReason: 'Private meeting assistance requires an Orbit host with Apollo support.' };
    const chat = typeof this.api.getCodexMeetingChatStatus === 'function'
      ? await Promise.resolve().then(() => this.api.getCodexMeetingChatStatus({ threadId: this.record?.codexChat?.threadId || this.preferences().codexChatThreadId })).catch(() => ({ available: false, installed: false, supported: true, agent: 'codex-chat' }))
      : { available: false, installed: false, supported: false, agent: 'codex-chat' };
    if (route === 'codex-chat') {
      const catalog = typeof this.api.getMeetingAssistantStatus === 'function' ? await Promise.resolve().then(() => this.api.getMeetingAssistantStatus({ agent: 'sivants', includeAgents: true })).catch(() => null) : null;
      return { ...chat, agents: [...(catalog?.agents || []), chat], projectContextAvailable: false };
    }
    if (typeof this.api.getMeetingAssistantStatus !== 'function' || typeof this.api.askMeetingAssistant !== 'function') return unavailable;
    try {
      const status = await this.api.getMeetingAssistantStatus({ agent: route, agentId: route, includeAgents: true,
        model: this.record?.assistant?.model || this.preferences().assistantModel });
      return { available: status?.available === true, projectContextAvailable: status?.projectContextAvailable === true,
        agent: status?.agent || (route === 'sivants' ? route : null), routes: Array.isArray(status?.routes) ? status.routes : [],
        route: status?.route || null, preview: status?.preview === true,
        provider: status?.provider || null, installed: status?.installed === true, supported: status?.supported === true,
        accountReady: status?.accountReady ?? null, connection: status?.connection || 'unavailable',
        allowance: status?.allowance || null, agents: [...(Array.isArray(status?.agents) ? status.agents : []), chat],
        model: typeof status?.model === 'string' ? status.model.slice(0, 100) : null,
        models: status?.models || [], modelAccess: status?.modelAccess,
        memoryLabel: status?.memoryLabel || '',
        billingLabel: typeof status?.billingLabel === 'string' ? status.billingLabel.slice(0, 300) : '',
        unavailableReason: status?.available === true ? null :
          typeof status?.unavailableReason === 'string' ? status.unavailableReason.slice(0, 300) : 'Apollo is unavailable. Check your Orbit account.' };
    } catch { return { ...unavailable, unavailableReason: 'Apollo availability could not be checked. Try again.' }; }
  }

  async selectAssistant({ agent } = {}) {
    await this.ready;
    if (this.record && !TERMINAL.has(this.record.status)) throw new Error('Assistant provider is locked until capture has stopped and removal is confirmed.');
    if (!['sivants', 'claude-api', 'codex', 'codex-chat', 'muse-code', 'grok-build'].includes(agent) || typeof this.api.getMeetingAssistantStatus !== 'function') throw new Error('No supported meeting adapter is available.');
    const status = agent === 'codex-chat' ? await this.assistantAvailability(agent) : await this.api.getMeetingAssistantStatus({ agent, model: this.preferences().assistantModel });
    if (status?.installed !== true || status.supported !== true) throw new Error(status?.unavailableReason || 'The selected assistant is unavailable. Check its installation and account.');
    if (this.disposed || this.record && !TERMINAL.has(this.record.status)) throw new Error('Meeting state changed before provider selection.');
    await savePreferences(this.api, { assistantAgent: agent }, this.release().allowedPhases, this.initialConnection);
    if (this.api.getSecret('ASSISTANT_AGENT') !== agent) throw new Error('Assistant provider selection could not be saved.');
    return this.status();
  }

  async codexChatProbe() {
    await this.ready;
    if (typeof this.api.enqueueCodexMeetingChat !== 'function') throw new Error('Restart Orbit to enable Codex chat delivery.');
    await this.api.enqueueCodexMeetingChat({ threadId: this.preferences().codexChatThreadId, sessionId: 'connection-test', delivery: { type: 'probe' } });
    return { queued: true, message: 'Test queued. Confirm that it appears in the selected Codex chat.' };
  }

  pumpCodexChat(record = this.record, drain = false) {
    if (!record?.codexChat || this.disposed || this.storageError) return Promise.resolve();
    if (this.codexChatPending) return this.codexChatPending.then(() => drain ? this.pumpCodexChat(record, true) : undefined);
    const state = record.codexChat;
    if (state.paused || state.done || state.error) return Promise.resolve();
    this.codexChatPending = (async () => {
      do {
        if (this.record !== record || this.disposed || state.paused || this.storageError) break;
        const outcome = await deliverBatch({ state, session: record, now: this.clock(),
          save: async () => { await this.persist(); if (this.storageError) throw new Error('Local storage failed; delivery stopped.'); },
          send: async (_message, delivery) => {
            if (this.record !== record || this.disposed) throw new Error('Meeting changed before delivery.');
            await this.api.enqueueCodexMeetingChat({ threadId: state.threadId, sessionId: record.id, delivery, goal: state.goal || '' });
          } });
        state.status = state.done ? 'summary_queued' : outcome === 'speech' ? 'updates_queued' : 'waiting';
        await this.persist();
      } while (drain && !state.done && !state.paused);
    })().catch(async error => {
      state.paused = true; state.status = 'delivery_failed';
      state.error = state.pending ? 'Delivery is uncertain. Check the Codex chat before marking this batch delivered or retrying it.' : error.message;
      await this.persist();
    }).finally(() => { this.codexChatPending = null; });
    return this.codexChatPending;
  }

  async codexChatControl({ sessionId, action, expectedDelivery, confirmed } = {}) {
    await this.ready;
    const record = this.record, state = record?.codexChat;
    if (!state || sessionId !== record.id) throw new Error('The meeting changed. Refresh before changing delivery.');
    if (!['pause', 'resume', 'delivered', 'retry'].includes(action)) throw new Error('Invalid Codex delivery action.');
    if (action === 'pause') { state.paused = true; await this.codexChatPending; await this.persist(); return this.status(); }
    await this.codexChatPending;
    if (this.record !== record) throw new Error('The meeting changed.');
    if (state.pending) {
      const digest = createHash('sha256').update(JSON.stringify(state.pending)).digest('hex');
      if (!['retry', 'delivered'].includes(action) || confirmed !== true || digest !== expectedDelivery) throw new Error('Inspect the selected chat and confirm this exact uncertain delivery first.');
      if (action === 'delivered') {
        state.seen.push(...state.pending.ids); state.done = state.pending.type === 'end'; state.lastSent = this.clock();
      }
      delete state.pending;
    }
    if (record.status === 'recovery_required') {
      // Reattach only an existing provider handle. Never call join/recover here.
      if (!(record.providerName === 'managed' && record.meetingRowId || record.providerName === 'recall' && record.botId)) throw new Error('Cannot reconnect capture without its saved provider handle. Stop the old meeting first.');
      const provider = this.makeProvider(this.providerConfig());
      provider.restore(record.meetingUrl, { meetingRowId: record.meetingRowId, botId: record.botId, requestKey: record.captureRequestKey });
      this.provider = provider;
      this.positionMs = Math.max(0, ...record.segments.map(s => s.endMs || 0)); this.positionObservedAt = this.clock();
      this.core = createShadowSession({ id: record.id, hostSpeakerId: record.hostSpeakerId, clock: () => this.positionMs });
      this.attachExecutor(); this.stopping = false; record.status = 'waiting_for_transcript'; record.error = null;
      this.armPoll(0);
    }
    state.paused = false; state.error = null;
    await this.persist();
    void this.pumpCodexChat(record, TERMINAL.has(record.status));
    return this.status();
  }

  async checkAssistant() {
    await this.ready;
    const record = this.record;
    const status = await this.assistantAvailability();
    if (status.available && this.record === record && this.record?.assistant?.failureCode) {
      delete this.record.assistant.failureCode;
      this.record.assistant.error = null;
      await this.persist();
    }
    return this.status();
  }

  createPrivateAssistant(record, model) {
    return new PrivateAssistantSession({ record, model, clock: this.clock,
      ask: input => this.api.askMeetingAssistant({ ...input, agentId: record.assistant.agentId || 'sivants',
        model: record.assistant.model, transportState: record.assistant.transportState,
        saveTransportState: async state => {
          if (this.record !== record || !record.assistant?.enabled) throw new Error('Meeting stopped');
          record.assistant.transportState = state;
          await this.persist();
          if (this.storageError) throw new Error('Thread identity could not be saved');
        } }),
      onStop: () => this.api.closeMeetingAssistant?.(record.id),
      onMessage: message => {
        if (message.replyTo || message.spokenSegmentId) return;
        const kind = message.kind === 'question' ? 'question' : 'suggestion';
        this.api.showToast?.(`Apollo has a private ${kind} for you. Open the Apollo Live meeting panel.`, 'info');
      },
      active: () => this.record === record && !this.stopping && !this.disposed && !this.storageError &&
        !this.services.error && this.clock() < record.expiresAt &&
        ['waiting_for_transcript', 'transcribing', 'degraded'].includes(record.status),
      save: async () => {
        if (this.record !== record || this.clock() >= record.expiresAt) throw new Error('Meeting is no longer available.');
        await this.persist();
        if (this.storageError) throw new Error('Private conversation could not be saved.');
      } });
  }

  async assistantProjects() {
    try { return (await this.api.getProjects?.() || []).slice(0, 100).filter(p => p && typeof p.slug === 'string' && /^[\w.-]{1,100}$/.test(p.slug)).map(p => ({ slug: p.slug, name: typeof p.name === 'string' ? p.name.slice(0, 200) : p.slug })); } catch { return []; }
  }

  async prepareAssistantAction({ sessionId, messageId } = {}) {
    await this.ready; await this.expire();
    const record = this.record, assistant = record?.assistant;
    if (!record || record.id !== sessionId || !this.privateAssistant?.usable() || !assistant?.enabled) throw new Error('Private assistance is no longer active.');
    const message = assistant.messages.find(m => m.id === messageId && m.role === 'assistant');
    if (!message?.proposal || message.retracted || message.status !== 'complete' || !message.sourceSegmentIds?.length ||
        message.proposal.project !== assistant.project || assistant.projectContextConsentConfirmed !== true ||
        message.sourceSegmentIds.some(id => message.sourceFingerprints?.[id] !== JSON.stringify(record.segments.find(s => s.id === id)))) throw new Error('This private proposal is no longer current.');
    if (!(await this.assistantProjects()).some(p => p.slug === assistant.project)) throw new Error('The selected project is no longer available.');
    if (this.record !== record || !this.privateAssistant?.usable() || message.retracted) throw new Error('Meeting changed before review.');
    const existing = record.drafts.find(d => d.sourceKind === 'private-assistant' && d.assistantMessageId === messageId);
    if (existing) { message.preparedDraftId = existing.id; return this.status(); }
    const draft = createPrivateDraft({ sessionId, message });
    draft.plan = planFromDraft(draft, { projects: [{ slug: assistant.project }] });
    record.drafts.push(draft);
    message.preparedDraftId = draft.id;
    if (record.drafts.length > 100) { record.drafts.shift(); record.historyTruncated = true; }
    try {
      await this.persist();
      if (this.storageError) throw new Error(this.storageError);
    } catch {
      delete message.preparedDraftId;
      record.drafts = record.drafts.filter(d => d !== draft);
      throw new Error('Private action could not be saved.');
    }
    return this.status();
  }

  async assistantMessage({ sessionId, text, clientMessageId } = {}) {
    await this.ready;
    await this.expire();
    if (!this.record || sessionId !== this.record.id || !this.privateAssistant) throw new Error('Private Apollo assistance is not enabled for this meeting.');
    await this.privateAssistant.send({ text, clientMessageId });
    return this.status();
  }

  async assistantGoal({ sessionId, goal } = {}) {
    await this.ready; await this.expire();
    if (!this.record || this.record.id !== sessionId || !this.privateAssistant) throw new Error('Private assistance is not enabled for this meeting.');
    await this.privateAssistant.setGoal(goal);
    return this.status();
  }

  publishAssistantState(record = this.record, requestOpen = false) {
    if (typeof this.api.publishMeetingAssistantState !== 'function') return;
    const value = { sessionId: record?.id || this.lastPublishedSessionId, status: record?.status || 'cleared',
      assistantEnabled: record?.assistant?.enabled === true, requestOpen: requestOpen === true };
    if (!value.sessionId) return;
    const signature = JSON.stringify({ ...value, requestOpen: false });
    if (!requestOpen && signature === this.lastAssistantState) return;
    this.lastAssistantState = signature; this.lastPublishedSessionId = value.sessionId;
    try { Promise.resolve(this.api.publishMeetingAssistantState(value)).catch(() => {}); } catch {}
  }

  async assistantSuggestions({ sessionId, enabled, quiet, dismissTopic } = {}) {
    await this.ready;
    await this.expire();
    if (!this.record || sessionId !== this.record.id || !this.privateAssistant || typeof enabled !== 'boolean') throw new Error('Private Apollo assistance is not enabled for this meeting.');
    await this.privateAssistant.setSuggestions(enabled, { quiet, dismissTopic });
    return this.status();
  }

  acknowledge(segment) {
    const record = this.record;
    if (!record || record.phase === 'shadow' || !record.hostVerified || !this.preferences().voiceEnabled ||
        segment.speakerId !== record.hostSpeakerId || !['microphone', 'live_microphone'].includes(segment.audioSource) ||
        this.provider?.capabilities?.speak !== true || this.stopping || this.disposed || this.storageError ||
        !this.release().allowedPhases.includes(record.phase)) return;
    record.acknowledgments ||= [];
    if (record.acknowledgments.some(a => a.segmentId === segment.id) || record.acknowledgments.length >= 200) return;
    const ack = { segmentId: segment.id, text: 'Got it.', status: 'pending', playbackCompletedMs: null };
    record.acknowledgments.push(ack);
    const controller = new AbortController();
    this.auxiliary.add(controller);
    const started = this.clock();
    void (async () => {
      await this.persist();
      const source = record.segments.find(s => s.id === segment.id);
      if (this.record !== record || this.stopping || this.disposed || this.storageError ||
          controller.signal.aborted || !source || fingerprint(source) !== fingerprint(segment)) {
        ack.status = 'cancelled'; return;
      }
      const result = await this.provider.speak('Got it.', { signal: controller.signal });
      ack.status = result?.confirmed === true ? 'played' : 'unknown_outcome';
      // This receipt measures playback completion, not the audio onset acceptance target.
      ack.playbackCompletedMs = result?.confirmed === true ? Math.max(0, this.clock() - started) : null;
    })().catch(() => { ack.status = controller.signal.aborted ? 'cancelled' : 'unknown_outcome'; })
      .finally(async () => {
        this.auxiliary.delete(controller);
        if (this.record === record && this.clock() < record.expiresAt) await this.persist();
      }).catch(() => {});
  }

  async queueReports(changed, record) {
    if (this.record !== record || this.stopping || this.disposed) return;
    for (const execution of changed || []) {
      if (execution.sourceKind === 'private-assistant' || !['completed', 'failed', 'cancelled', 'partial', 'shipped'].includes(execution.queueStatus) || execution.reportDraftId) continue;
      const original = record.drafts.find(d => d.id === execution.draftId);
      if (original?.sourceKind === 'private-assistant') continue;
      const segment = original && record.segments.find(s => s.id === original.segmentId);
      if (!segment) continue;
      const draft = createDraft({ sessionId: record.id, segment, decision: { addressed: true, intent: 'outward',
        summary: 'Report Orbit work status to the meeting', target: 'meeting',
        body: `Orbit reports prompt #${execution.result.promptNumber || execution.result.id} as ${execution.queueStatus}. Review the work and its result in Orbit.`,
        addressedConfidence: 1, intentConfidence: 1, referentConfidence: 1 } });
      execution.reportDraftId = draft.id;
      draft.reportFor = execution.id;
      record.drafts.push(draft);
      if (record.drafts.length > 100) { record.drafts.shift(); record.historyTruncated = true; }
    }
    if (changed?.length) await this.persist();
  }

  async load() {
    try {
      if (!this.api.getSecret('PREFERENCES')) this.initialConnection = await loadInitialConnection(this.dataDir);
    } catch {
      this.setupError = 'Initial connection settings could not be read. Save a valid connection in the panel before joining.';
    }
    await this.services.load();
    try {
      const stat = await fs.stat(this.file);
      if (stat.size > MAX_FILE_BYTES) throw new Error('Stored transcript exceeds the supported size.');
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (saved.version !== 1 || !saved.session || !Array.isArray(saved.session.segments) ||
          !Array.isArray(saved.session.decisions) || !Number.isFinite(saved.session.expiresAt)) {
        throw new Error('Stored transcript has an unsupported format.');
      }
      this.record = saved.session;
      this.record.drafts = Array.isArray(this.record.drafts) ? this.record.drafts : [];
      this.record.modelState = { ...emptyModelState(), ...this.record.modelState, pending: 0 };
      if (this.record.assistant) this.record.assistant = restoreAssistantState(this.record.assistant);
      if (this.record.codexChat && !this.record.codexChat.done) {
        this.record.codexChat.paused = true;
        this.record.codexChat.error = this.record.codexChat.pending ? 'Delivery was interrupted. Check Codex before retrying or marking it delivered.' : null;
        this.record.codexChat.status = 'reconnect_required';
      }
      if (this.record.endSummary?.status === 'pending') {
        this.record.endSummary.status = 'interrupted';
        const summary = this.record.assistant?.messages.find(m => m.id === this.record.id + ':summary');
        if (summary) summary.text = 'Meeting summary interrupted by restart. Your transcript is retained; the request was not automatically retried.';
      }
      this.record.drafts = this.record.drafts.slice(-100).flatMap(draft => {
        try { return [cancelDraft(draft, 'Session restored; review is closed')]; }
        catch { this.record.historyTruncated = true; return []; }
      });
      this.record.executions = Array.isArray(this.record.executions) ? this.record.executions : [];
      this.record.hostVerified = false;
      this.attachExecutor();
      await this.executor.recover();
      if (!TERMINAL.has(this.record.status)) {
        this.record.status = 'recovery_required';
        this.record.error = 'Orbit restarted. Stop the existing bot before starting another meeting.';
      }
      if (TERMINAL.has(this.record.status)) await archiveMeeting(this, this.record);
      await this.expire();
      this.armRetention();
    } catch (error) {
      if (error.code !== 'ENOENT') this.storageError = 'The saved session could not be read. Clear local data before joining.';
    }
  }

  async expire() {
    if (!this.record || this.clock() < this.record.expiresAt) return;
    this.privateAssistant?.stop('Retention expired');
    this.privateAssistant = null;
    delete this.record.assistant;
    this.stopAuxiliary();
    if (TERMINAL.has(this.record.status)) {
      this.modelSession?.stop('Retention expired');
      await this.executor?.kill();
      this.mediaBridge?.close();
      this.modelSession = null;
      this.core = null;
      this.provider = null;
      await this.write;
      await fs.rm(this.file, { force: true });
      await fs.rm(this.file + '.tmp', { force: true });
      this.record = null;
      this.publishAssistantState(null);
    } else {
      // Keep only the bot handle needed for stop recovery, never expired transcript content.
      this.record.segments = [];
      this.record.decisions = [];
      this.modelSession?.stop('Retention expired');
      await this.executor?.kill();
      this.mediaBridge?.close();
      this.record.drafts = [];
      this.record.executions = [];
      this.record.acknowledgments = [];
      delete this.record.semanticRecap;
      this.record.historyTruncated = true;
      this.core?.stop();
      this.core = null;
      await this.persist();
      if (!this.stopping) void this.leave().catch(() => {
        if (this.record) this.record.error = 'Retention expired; local capture stopped. Remove Apollo from Meet or retry Stop.';
      });
    }
  }

  armRetention() {
    if (this.retentionTimer) this.unschedule(this.retentionTimer);
    this.retentionTimer = null;
    if (!this.record || this.disposed) return;
    const remaining = this.record.expiresAt - this.clock();
    if (remaining <= 0) return;
    this.retentionTimer = this.schedule(() => {
      this.retentionTimer = null;
      void this.expire().then(() => this.armRetention()).catch(() => {
        this.storageError = 'Expired meeting data could not be deleted. Use Clear local data.';
      });
    }, Math.min(remaining, 2_147_483_647));
    this.retentionTimer?.unref?.();
  }

  async persist() {
    const savedRecord = this.record ? { id: this.record.id, status: this.record.status, assistant: { enabled: this.record.assistant?.enabled === true } } : null;
    const payload = JSON.stringify({ version: 1, session: this.record });
    this.write = this.write.catch(() => {}).then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const temp = this.file + '.tmp';
      try {
        await fs.writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(temp, this.file);
      } finally {
        await fs.rm(temp, { force: true });
      }
    });
    try { await this.write; this.storageError = null; this.publishAssistantState(savedRecord); }
    catch {
      this.storageError = 'The transcript could not be saved locally. Stop the meeting and check storage.';
      this.modelSession?.stop('Local storage failed');
      this.privateAssistant?.stop('Local storage failed');
      this.core?.stop();
      this.stopAuxiliary();
      this.mediaBridge?.close();
      if (this.record && !TERMINAL.has(this.record.status)) {
        this.stopping = true;
        this.record.status = 'storage_failed';
      }
    }
  }

  async reconcileClosedSession() {
    const record = this.record;
    if (!record || !['leave_failed', 'stop_unconfirmed', 'recovery_required'].includes(record.status)) return;
    if (this.closurePending) return this.closurePending;
    // Restore a known Recall handle for read-only reconciliation, never a new bot.
    if (!this.provider) {
      if (record.providerName !== 'recall' || !record.botId) return;
      try {
        this.provider = this.makeProvider(this.providerConfig());
        this.provider.restore(record.meetingUrl, { botId: record.botId });
      } catch { this.provider = null; return; }
    }
    const provider = this.provider;
    if (typeof provider.refreshStatus !== 'function') return;
    this.closurePending = (async () => {
      await provider.refreshStatus();
      if (this.disposed || this.record !== record || this.provider !== provider ||
          !['leave_failed', 'stop_unconfirmed', 'recovery_required'].includes(record.status) ||
          !provider.status?.termination || !(await provider.checkStopped())) return;
      this.stopping = true;
      this.core?.stop();
      this.modelSession?.stop();
      this.privateAssistant?.stop('Meeting ended');
      this.stopAuxiliary();
      await this.executor?.kill();
      this.mediaBridge?.close();
      if (this.timer) this.unschedule(this.timer);
      this.timer = null;
      record.status = 'ended';
      record.stopVerifiedBy = 'provider';
      record.error = null;
      await this.persist();
      this.startEndSummary(record);
    })();
    try { await this.closurePending; }
    finally { this.closurePending = null; }
  }

  async status() {
    await this.ready;
    await this.expire();
    await this.reconcileClosedSession();
    const config = this.config();
    const session = this.record ? clone(this.record) : null;
    if (session) {
      session.captureNotice = require('./capture-notice.js').captureNotice(session);
      session.totalSegments = session.segments.length;
      session.segments = session.segments.slice(-200);
      session.decisions = session.decisions.slice(-100);
      session.providerStatus = this.provider?.status || null;
      if (session.codexChat) {
        const chat = session.codexChat;
        session.codexChat = { threadId: chat.threadId, status: chat.status, paused: chat.paused, done: chat.done, error: chat.error,
          queuedSegments: chat.seen.length, expectedDelivery: chat.pending ? createHash('sha256').update(JSON.stringify(chat.pending)).digest('hex') : null };
      }
    }
    const preferences = this.preferences();
    const services = this.services.status();
    const assistant = await this.assistantAvailability();
    const managed = await this.managedStatus();
    assistant.projects = await this.assistantProjects();
    // #8132: capability availability describes implemented backend support,
    // not provider connectivity or a fabricated managed account/entitlement.
    const providerName = preferences.provider;
    const platforms = {
      meet: { available: true, provider: providerName, message: 'Google Meet is supported with your own provider.' },
      zoom: { available: providerName === 'managed', provider: providerName, message: providerName === 'managed' ? 'Zoom is supported by Sivants capture.' : 'Zoom is not available with your own provider in this build. Select Sivants capture.' },
      teams: { available: providerName === 'recall', provider: providerName,
        message: providerName === 'recall' ? 'Microsoft Teams is supported with your own Recall account.' :
          'Microsoft Teams requires your own Recall account. Vexa supports Google Meet only.' },
    };
    return { mode: session?.phase || 'shadow', configured: { ...preferences, baseUrl: config.baseUrl, hasApiKey: !!config.apiKey,
      hasOpenAiKey: !!this.api.getSecret('OPENAI_API_KEY') },
      service: providerName === 'managed' ? 'managed' : 'byo', serviceAvailable: false,
      serviceMessage: 'Sivants managed meeting service is not available in this build. Use your own provider.',
      ...managed,
      platforms,
      assistant, history: await meetingHistory(this),
      release: this.release(), calendar: services.calendar, usage: services.usage,
      session, publicVoiceSession: this.provider?.status?.publicVoice,
      error: this.setupError || this.storageError || this.services.error, retentionDays: 30,
      capabilities: { liveActions: session?.phase === 'actions' && session?.hostVerified === true,
        privateAssistant: typeof this.api.askMeetingAssistant === 'function',
        privateProjectContext: assistant.projectContextAvailable === true,
        managedMeeting: managed.managedSupported === true, managedAi: false,
        creditSpending: managed.capture?.paid_capture_configured === true, tools: Object.keys(pluginTools),
        voice: this.provider?.capabilities?.speak === true, chat: this.provider?.capabilities?.postChat === true,
        verifiedSpeakerIdentity: session?.hostVerified === true },
      evaluation: this.release().acceptancePassed ? 'Imported acceptance evidence passed. Provider capabilities and approval still apply.' :
        'Shadow rehearsal only. Real audio replay and two weeks of shadow acceptance are still required.' };
  }

  async configure(args = {}) {
    await this.ready;
    if (args.speakInMeeting === false && Object.keys(args).length === 1 && this.record && !TERMINAL.has(this.record.status)) {
      await this.provider?.disableVoice?.();
      await savePreferences(this.api, args, this.release().allowedPhases, this.initialConnection);
      return this.status();
    }
    const { baseUrl = this.config().baseUrl, apiKey, openAiApiKey, clearOpenAiKey } = args;
    if (this.record && !TERMINAL.has(this.record.status)) throw new Error('Stop the current bot before changing its connection.');
    if (typeof baseUrl !== 'string' || baseUrl.length > 2048) throw new Error('A Vexa gateway URL is required.');
    const old = this.config();
    const key = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : old.apiKey;
    if (openAiApiKey !== undefined && (typeof openAiApiKey !== 'string' || openAiApiKey.length > 4096)) {
      throw new Error('The OpenAI API key must be text under 4096 characters.');
    }
    const modelKey = clearOpenAiKey === true ? '' : (openAiApiKey?.trim() || this.api.getSecret('OPENAI_API_KEY') || '');
    if (key.length > 4096) throw new Error('The API key is too long.');
    // Validate without opening a network connection; never return the key.
    if ((args.provider || this.preferences().provider) === 'vexa') this.providerFactory({ baseUrl, apiKey: key });
    await savePreferences(this.api, args, this.release().allowedPhases, this.initialConnection);
    await this.api.setSecret('BASE_URL', baseUrl.trim());
    await this.api.setSecret('API_KEY', key);
    await this.api.setSecret('OPENAI_API_KEY', modelKey);
    const stored = this.config();
    if (stored.baseUrl !== baseUrl.trim() || stored.apiKey !== key) throw new Error('Orbit could not save the connection in its vault.');
    if ((this.api.getSecret('OPENAI_API_KEY') || '') !== modelKey) throw new Error('Orbit could not save the OpenAI key in its vault.');
    this.setupError = null;
    return this.status();
  }

  async join({ meetingUrl, hostSpeakerId, consentConfirmed, modelConsentConfirmed, assistantConsentConfirmed, assistantAgent, assistantAgentRoute, assistantGoal = '', assistantProject = '', assistantProjectContextConsentConfirmed = false } = {}) {
    await this.ready;
    if (this.disposed) throw new Error('The plugin has stopped.');
    if (this.setupError) throw new Error(this.setupError);
    if (this.storageError) throw new Error(this.storageError);
    if (this.services.error) throw new Error(this.services.error);
    const previousName = this.record?.hostSpeakerId?.startsWith('unverified:') &&
      !this.record.hostSpeakerId.startsWith('unverified:unassigned-')
      ? this.record.hostSpeakerId.slice('unverified:'.length) : '';
    if (this.record && TERMINAL.has(this.record.status)) await this.startNewMeeting({ sessionId: this.record.id });
    if (this.record) throw new Error('Stop the previous session before starting another meeting.');
    if (consentConfirmed !== true) throw new Error('Confirm participant permission to transcribe this meeting before joining.');
    if (hostSpeakerId !== undefined && (typeof hostSpeakerId !== 'string' || hostSpeakerId.length > 200)) {
      throw new Error('Enter the host speaker identifier or exact display name for shadow mapping.');
    }
    const preferences = this.preferences();
    // Display-name mapping is optional; it never establishes a verified host.
    hostSpeakerId = hostSpeakerId?.trim() || preferences.meetingDisplayName || previousName || '';
    if (!this.release().allowedPhases.includes(preferences.phase)) throw new Error('The selected phase has not passed meeting acceptance.');
    if (typeof meetingUrl !== 'string' || (preferences.provider === 'vexa' && !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(meetingUrl))) {
      throw new Error('Use a Google Meet link such as https://meet.google.com/abc-defg-hij.');
    }
    const modelEnabled = modelConsentConfirmed === true;
    const assistantEnabled = assistantConsentConfirmed === true;
    if (assistantAgentRoute === undefined) assistantAgentRoute = this.api.getSecret('ASSISTANT_AGENT') || 'sivants';
    if (!['sivants', 'codex', 'codex-chat', 'claude-api', 'muse-code', 'grok-build'].includes(assistantAgentRoute)) throw new Error('Select a supported private assistant account route.');
    const useCodexChat = assistantEnabled && assistantAgentRoute === 'codex-chat';
    if (useCodexChat && (modelEnabled || preferences.voiceEnabled || preferences.phase !== 'shadow')) throw new Error('Existing Codex chat uses private observation only. Turn off legacy AI drafts and meeting voice.');
    const assistant = assistantEnabled ? await this.assistantAvailability(assistantAgentRoute) : null;
    if (assistantEnabled && assistantAgentRoute !== 'sivants' && assistant.agent !== assistantAgentRoute) throw new Error('This Orbit host does not support the selected meeting agent account route.');
    if (assistantEnabled && assistantAgent !== undefined && assistantAgent !== assistant.agent) throw new Error('The selected assistant provider changed. Refresh and confirm consent again.');
    if (typeof assistantGoal !== 'string' || assistantGoal.length > 1000 || typeof assistantProject !== 'string' || assistantProject.length > 100) throw new Error('Enter a valid project and a goal of at most 1000 characters.');
    assistantGoal = assistantGoal.trim(); assistantProject = assistantProject.trim();
    if (assistantEnabled && assistantProject && (!(await this.assistantProjects()).some(p => p.slug === assistantProject) || assistantProjectContextConsentConfirmed !== true || assistant.projectContextAvailable !== true)) throw new Error('Select an available project and explicitly allow its private context.');
    if (assistantEnabled && !assistant.available) throw new Error(assistant.unavailableReason || 'Apollo is unavailable.');
    if (this.record || this.disposed || this.storageError || this.services.error) throw new Error('The previous session changed. Refresh before joining.');
    const modelKey = this.api.getSecret('OPENAI_API_KEY');
    if (modelEnabled && !(preferences.decisionEngine === 'jev' ? this.api.getSecret('JEV_API_KEY') : modelKey)) {
      throw new Error('Save an OpenAI API key or the selected Jev key before enabling AI-assisted decisions.');
    }
    const engine = modelEnabled ? this.services.wrapEngine(this.decisionEngineFactory({ apiKey: modelKey,
      jevApiKey: this.api.getSecret('JEV_API_KEY'), decisionEngine: preferences.decisionEngine }), preferences) : null;
    if (preferences.voiceEnabled && !modelEnabled) throw new Error('Voice requires model-processing consent for this meeting.');
    const config = this.providerConfig({ withMedia: true });
    const captureRequestKey = randomUUID();
    if (preferences.provider === 'managed') {
      if (preferences.phase !== 'shadow' || preferences.voiceEnabled) throw new Error('Managed capture currently supports private observation only.');
      const managed = await this.managedStatus();
      if (managed.serviceAvailable !== true || managed.capture?.allowed !== true) throw new Error(managed.serviceMessage || 'Managed capture is unavailable.');
      if (preferences.speakInMeeting && managed.publicVoice?.available !== true) throw new Error('Public meeting voice is not available on the service yet. Turn it off in Settings to join privately.');
      if (this.record || this.disposed) throw new Error('The previous session changed. Refresh before joining.');
    }
    if (typeof this.api.setSecret === 'function') await savePreferences(this.api, { meetingDisplayName: hostSpeakerId,
      assistantDefaultEnabled: assistantEnabled }, this.release().allowedPhases, this.initialConnection);
    if (this.record || this.disposed) throw new Error('The previous session changed. Refresh before joining.');
    this.provider = this.makeProvider(config, captureRequestKey);
    const now = this.clock();
    this.stopping = false;
    this.polling = false;
    const hostLabel = hostSpeakerId ? hostSpeakerId.replace(/^unverified:/i, '').toLowerCase() : 'unassigned-' + randomUUID();
    this.record = { id: randomUUID(), mode: preferences.phase, meetingUrl: meetingUrl.replace(/\/$/, ''), hostSpeakerId: `unverified:${hostLabel}`,
      gatewayUrl: config.baseUrl,
      providerName: preferences.provider, captureRequestKey, phase: preferences.phase, hostVerified: false,
      startedAtMs: now, executions: [], providerDataDeleted: false,
      status: 'joining', error: null, expiresAt: now + RETENTION_MS, segments: [], decisions: [],
      historyTruncated: false, identityUnverified: true,
      consentConfirmed: true,
      modelEnabled, model: modelEnabled ? preferences.decisionEngine : null, modelState: emptyModelState(), drafts: [] };
    this.attachExecutor();
    const modelRecord = this.record;
    this.modelSession = engine ? this.createModelSession(modelRecord, engine) : null;
    if (useCodexChat) modelRecord.codexChat = { threadId: preferences.codexChatThreadId, sessionId: modelRecord.id,
      seen: [], lastSent: 0, paused: false, status: 'waiting', goal: assistantGoal };
    if (assistantEnabled && !useCodexChat) modelRecord.assistant = { agent: assistant.agent, agentId: assistantAgentRoute, agentRoute: assistantAgentRoute,
      model: assistant.model, goal: assistantGoal, project: assistantProject, projectContextConsentConfirmed: assistantProjectContextConsentConfirmed === true };
    this.privateAssistant = assistantEnabled && !useCodexChat ? this.createPrivateAssistant(modelRecord, assistant.model) : null;
    this.positionMs = 0;
    this.positionObservedAt = now;
    this.core = createShadowSession({ id: this.record.id, hostSpeakerId: this.record.hostSpeakerId,
      clock: () => this.positionMs + Math.max(0, this.clock() - this.positionObservedAt) });
    // Return a pending state within the panel bridge deadline. Never label acceptance as admission.
    // Publish the entire join operation before the first disk await so a simultaneous Stop waits for it.
    this.pending = (async () => {
      await this.persist();
      if (this.storageError) {
        this.record.status = 'stopped';
        this.record.error = this.storageError;
        return;
      }
      if (assistantEnabled && !useCodexChat && !this.stopping && !this.disposed) this.publishAssistantState(this.record, true);
      this.armRetention();
      if (this.stopping || this.disposed) {
        this.record.status = 'stopped';
        await this.persist();
        return;
      }
      await this.provider.join(this.record.meetingUrl);
      this.record.meetingRowId = this.provider.status?.meetingRowId || null;
      this.record.botId = this.provider.status?.botId || null;
      if (this.stopping || this.disposed) return;
      this.record.status = 'waiting_for_transcript';
      if (preferences.voiceEnabled && preferences.phase !== 'shadow' && this.provider.capabilities?.speak === true) {
        const controller = new AbortController();
        this.auxiliary.add(controller);
        // Warm only the fixed acknowledgment after explicit meeting processing consent.
        void config.synthesizeSpeech('Got it.', { signal: controller.signal })
          .catch(() => {}).finally(() => this.auxiliary.delete(controller));
      }
      await this.persist();
      this.armPoll(0);
    })().catch(async () => {
      this.privateAssistant?.stop('Meeting join failed');
      this.record.status = 'join_failed';
      this.record.error = 'The provider did not confirm the join. Use Stop to resolve any bot that may have started.';
      await this.persist();
    });
    return this.status();
  }

  armPoll(delay = 2000) {
    if (this.stopping || this.disposed || this.timer || !this.record) return;
    this.timer = this.schedule(() => { this.timer = null; void this.poll(); }, delay);
    this.timer?.unref?.();
  }

  async poll() {
    if (this.polling || this.stopping || this.disposed || !this.provider || !this.record) return;
    if (this.clock() >= this.record.expiresAt) { await this.expire(); return; }
    const currentRecord = this.record;
    const currentProvider = this.provider;
    this.polling = true;
    try {
      const segments = await currentProvider.poll();
      if (currentRecord.providerName === 'managed') {
        currentRecord.capture = currentProvider.status.capture;
        currentRecord.usage = { ...currentRecord.usage, creditsCharged: currentRecord.capture?.credits_charged };
      }
      if (this.stopping || this.disposed || this.record !== currentRecord) return;
      if (this.clock() >= this.record.expiresAt) { await this.expire(); return; }
      const verifiedHost = this.provider.status?.participants?.filter(p => p.isHost === true && p.presence !== 'left');
      if (this.record.hostVerified && !verifiedHost?.some(p => p.id === this.record.hostSpeakerId)) {
        this.record.hostVerified = false;
        this.record.identityUnverified = true;
        this.modelSession?.stop('Provider host verification ended');
        this.stopAuxiliary();
        await this.executor?.kill();
        this.core.stop();
        this.record.error = 'Host verification ended. Select the current provider-verified host before continuing.';
      }
      if (!this.record.hostVerified && verifiedHost?.length === 1 &&
          verifiedHost[0].name?.trim().toLowerCase() === this.record.hostSpeakerId.replace(/^unverified:/, '')) {
        this.record.hostSpeakerId = verifiedHost[0].id;
        this.record.hostVerified = true;
        this.record.identityUnverified = false;
        this.core = createShadowSession({ id: this.record.id, hostSpeakerId: this.record.hostSpeakerId,
          clock: () => this.positionMs + Math.max(0, this.clock() - this.positionObservedAt) });
      }
      const newestEnd = segments.reduce((end, s) => Number.isFinite(s.endMs) ? Math.max(end, s.endMs) : end, this.positionMs);
      if (newestEnd > this.positionMs) {
        this.positionMs = newestEnd;
        this.positionObservedAt = this.clock();
      }
      const history = new Map(this.record.segments.map(s => [s.id, s]));
      const modelCandidates = new Map();
      for (const segment of segments) {
        const decision = this.core.ingest(segment);
        const previous = history.get(segment.id);
        if (previous?.isFinal && !segment.isFinal) continue;
        if (previous && fingerprint(previous) !== fingerprint(segment)) {
          this.modelSession?.invalidate(segment.id);
          this.privateAssistant?.invalidate(segment.id);
          modelCandidates.delete(segment.id);
        }
        if (previous) Object.assign(previous, segment);
        else { this.record.segments.push(segment); history.set(segment.id, segment); }
        if (decision) {
          this.record.decisions = this.record.decisions.filter(d => d.segmentId !== decision.segmentId);
          this.record.decisions.push(decision);
          if (decision.addressed) modelCandidates.set(segment.id, { segment: clone(segment), decision });
        }
      }
      this.trimHistory();
      for (const candidate of modelCandidates.values()) {
        this.acknowledge(candidate.segment);
        this.modelSession?.enqueue(candidate.segment, candidate.decision,
          this.core.snapshot().segments.filter(s => s.endMs <= candidate.segment.endMs));
      }
      const ended = this.provider.status?.termination;
      this.record.status = segments.length ? 'transcribing' : 'waiting_for_transcript';
      if (!this.modelSession?.stopped || this.record.hostVerified) this.record.error = null;
      if (ended) {
        const confirmed = await this.provider.checkStopped();
        if (this.stopping || this.disposed || this.record !== currentRecord) return;
        this.record.status = confirmed ? 'ended' : 'stop_unconfirmed';
        this.record.error = confirmed ? null : 'The transcript ended, but bot departure is unconfirmed. Use Stop to check.';
        this.stopping = true;
        this.core.stop();
        this.modelSession?.stop('Meeting ended');
        this.privateAssistant?.stop('Meeting ended');
        this.stopAuxiliary();
        await this.executor?.kill();
        this.mediaBridge?.close();
      }
      if (!ended) this.privateAssistant?.observe();
      await this.persist();
      if (!ended) void this.pumpCodexChat(currentRecord);
      if (ended && this.record.status === 'ended') this.startEndSummary(currentRecord);
      const changed = await this.executor?.refresh();
      await this.queueReports(changed, currentRecord);
      if (this.storageError) {
        this.stopping = true;
        this.core.stop();
        this.modelSession?.stop('Local storage failed');
        this.record.status = 'storage_failed';
      }
    } catch {
      if (!this.stopping && !this.disposed && this.record === currentRecord) {
        this.record.status = 'degraded';
        this.record.error = 'Transcript retrieval failed. The bot may still be in the meeting; retrying. Stop remains available.';
        await this.persist();
      }
    } finally {
      if (this.record === currentRecord) {
        this.polling = false;
        this.armPoll(this.webhookPending ? 0 : 2000);
        this.webhookPending = false;
      }
    }
  }

  trimHistory() {
    let bytes = this.record.segments.reduce((total, s) => total + Buffer.byteLength(s.text || '', 'utf8'), 0);
    while (this.record.segments.length > MAX_HISTORY || bytes > MAX_TEXT_BYTES) {
      const removed = this.record.segments.shift();
      bytes -= Buffer.byteLength(removed.text || '', 'utf8');
      this.record.historyTruncated = true;
    }
    const ids = new Set(this.record.segments.map(s => s.id));
    this.record.decisions = this.record.decisions.filter(d => ids.has(d.segmentId)).slice(-MAX_HISTORY);
    this.record.drafts = this.record.drafts.filter(draft => draft.sourceKind === 'private-assistant' ? draft.sourceSegmentIds?.every(id => ids.has(id)) : ids.has(draft.segmentId));
  }

  startEndSummary(record = this.record) {
    this.endSummaryPending = (async () => {
      if (record?.codexChat) await this.pumpCodexChat(record, true);
      else await summarizeMeeting(this, record);
      if (this.record !== record || !TERMINAL.has(record?.status)) return;
      await this.write;
      await archiveMeeting(this, record);
    })().catch(() => {
      if (this.record === record) record.error = 'Meeting could not be saved automatically. Your transcript is retained; retry before joining another meeting.';
    });
  }

  async leave({ sessionId } = {}) {
    await this.ready;
    if (sessionId !== undefined && sessionId !== this.record?.id) throw new Error('Meeting changed. Refresh before stopping.');
    if (!this.record || TERMINAL.has(this.record.status)) return this.status();
    if (this.record.status === 'stopping') return this.status();
    if (!this.provider) {
      const config = this.providerConfig();
      if (this.record.gatewayUrl && this.record.gatewayUrl !== config.baseUrl) {
        throw new Error('Restore the original Vexa gateway in plugin settings before stopping this saved bot.');
      }
      this.provider = this.makeProvider(config);
      this.provider.restore(this.record.meetingUrl, { meetingRowId: this.record.meetingRowId, botId: this.record.botId, requestKey: this.record.captureRequestKey });
    }
    this.stopping = true;
    this.core?.stop();
    this.modelSession?.stop();
    this.privateAssistant?.stop('Meeting stopped');
    this.stopAuxiliary();
    await this.executor?.kill();
    this.mediaBridge?.close();
    if (this.timer) this.unschedule(this.timer);
    this.timer = null;
    this.record.status = 'stopping';
    this.record.error = null;
    const prior = this.pending;
    this.pending = prior.then(() => this.record.status === 'stopped'
      ? { state: 'not_started' } : (async () => {
        if (this.record.providerName === 'managed') await this.provider.recover(this.record.meetingUrl);
        return this.provider.leave();
      })()).then(async result => {
      const stopped = result?.state === 'not_started' || await this.provider.checkStopped();
      this.record.status = stopped ? 'stopped' : 'stop_unconfirmed';
      this.record.stopVerifiedBy = stopped ? 'provider' : null;
      this.record.error = stopped ? null : 'Stop was requested. The provider has not confirmed that the bot left; retry Stop to check again.';
      await this.persist();
      if (stopped) this.startEndSummary();
    }).catch(async () => {
      this.record.status = 'leave_failed';
      this.record.error = 'The provider did not confirm stopping. Retry Stop or remove Apollo from the meeting yourself.';
      await this.persist();
    });
    await this.persist();
    return this.status();
  }

  async confirmRemoved({ sessionId, confirmed } = {}) {
    await this.ready;
    if (sessionId !== undefined && sessionId !== this.record?.id) throw new Error('Meeting changed. Refresh before confirming removal.');
    const recoverable = ['join_failed', 'stop_unconfirmed', 'leave_failed', 'recovery_required', 'storage_failed'];
    if (confirmed !== true || !this.record || !recoverable.includes(this.record.status)) {
      throw new Error('Only confirm removal after personally removing Apollo from Meet and checking it is absent.');
    }
    this.stopping = true;
    this.core?.stop();
    this.modelSession?.stop();
    this.privateAssistant?.stop('Meeting removed');
    this.stopAuxiliary();
    await this.executor?.kill();
    this.mediaBridge?.close();
    if (this.timer) this.unschedule(this.timer);
    this.timer = null;
    await this.pending;
    this.record.status = 'stopped';
    this.record.stopVerifiedBy = 'host';
    this.record.error = null;
    await this.persist();
    this.startEndSummary();
    return this.status();
  }

  async startNewMeeting({ sessionId } = {}) {
    await this.ready;
    const record = this.record;
    if (!record || record.id !== sessionId || !TERMINAL.has(record.status))
      throw new Error('Stop and confirm removal of the current meeting first.');
    if (record.endSummary?.status === 'pending') throw new Error('Your meeting summary is still being prepared. Try again when it finishes.');
    if (this.archiving) throw new Error('The previous meeting is already being saved.');
    this.archiving = true;
    try {
      await this.endSummaryPending;
      await this.write;
      await archiveMeeting(this, record);
      if (this.record !== record) throw new Error('Meeting changed while saving.');
      if (typeof this.api.meetingCapture === 'function') {
        await savePreferences(this.api, { provider: 'managed' }, this.release().allowedPhases, this.initialConnection);
      }
      return await this.clear({ archivedRecord: record });
    } finally { this.archiving = false; }
  }

  async savedMeeting(args = {}) {
    await this.ready;
    return meetingHistory(this, args);
  }

  async clear({ archivedRecord } = {}) {
    await this.ready;
    if (this.archiving && archivedRecord !== this.record) throw new Error('Wait for the previous meeting to finish saving.');
    if (this.record && !TERMINAL.has(this.record.status)) throw new Error('Stop the bot before deleting local meeting data.');
    this.modelSession?.stop('Local data deleted');
    this.privateAssistant?.stop('Local data deleted');
    this.privateAssistant = null;
    this.stopAuxiliary();
    await this.executor?.kill();
    this.mediaBridge?.close();
    this.modelSession = null;
    if (this.record && !this.services.error) await this.services.removeMeetingData(this.record.meetingUrl);
    await this.write.catch(() => {});
    await fs.rm(this.file, { force: true });
    await fs.rm(this.file + '.tmp', { force: true });
    this.record = null;
    this.publishAssistantState(null);
    this.storageError = null;
    this.core = null;
    this.provider = null;
    this.armRetention();
    return this.status();
  }

  async exportTranscript() {
    await this.ready;
    await this.expire();
    const session = this.record ? clone(this.record) : null;
    // A meeting transcript export may be shared; keep the operator's private conversation local.
    if (session) {
      delete session.assistant;
      delete session.endSummary;
      delete session.codexChat;
      const privateIds = new Set(session.drafts.filter(d => d.sourceKind === 'private-assistant').map(d => d.id));
      session.drafts = session.drafts.filter(d => !privateIds.has(d.id));
      session.executions = session.executions.filter(e => e.sourceKind !== 'private-assistant' && !privateIds.has(e.draftId));
    }
    return { mode: this.record?.phase || 'shadow', synthetic: false, session,
      ...(session ? readableTranscript(session) : {}) };
  }

  async updateDraft(args = {}, review = false) {
    await this.ready;
    await this.expire();
    if (!this.record || this.record.id !== args.sessionId || this.stopping || this.disposed ||
        !['transcribing', 'waiting_for_transcript', 'degraded'].includes(this.record.status)) {
      throw new Error('This meeting is no longer open for draft review.');
    }
    const index = this.record.drafts.findIndex(draft => draft.id === args.draftId);
    if (index < 0) throw new Error('This draft is no longer available. Refresh the panel.');
    this.record.drafts[index] = review ? reviewDraft(this.record.drafts[index], args) : editDraft(this.record.drafts[index], args);
    await this.persist();
    if (this.storageError) throw new Error(this.storageError);
    return this.status();
  }

  async recap() {
    await this.ready;
    await this.expire();
    if (!this.record) throw new Error('There is no retained meeting to recap.');
    return buildRecap(this.record);
  }

  async executeDraft(args = {}) {
    await this.ready;
    await this.expire();
    if (this.stopping || this.disposed || this.storageError || !this.record ||
        !['transcribing', 'waiting_for_transcript', 'degraded'].includes(this.record.status)) {
      throw new Error('This meeting is no longer active.');
    }
    const privateDraft = this.record.drafts.find(d => d.id === args.draftId && d.sourceKind === 'private-assistant');
    if (privateDraft && (args.operation !== 'queue.create' || privateDraft.target !== this.record.assistant?.project)) throw new Error('Private proposals can only queue work in the selected project.');
    const read = ['project.list', 'context.read', 'connected.read'].includes(args.operation);
    if (!this.record || this.record.id !== args.sessionId || this.record.phase === 'shadow' ||
        (!read && this.record.phase !== 'actions') || !this.release().allowedPhases.includes(this.record.phase)) {
      throw new Error('This meeting phase does not allow that action.');
    }
    if (!this.record.hostVerified) throw new Error('Select the provider-verified host before executing meeting commands.');
    // Approval may take longer than a panel request. Publish progress through status.
    this.actionPending = this.executor.execute(args).catch(error => {
      if (this.record?.id === args.sessionId) this.record.error = error.message;
    });
    return this.status();
  }

  async prepareReply({ sessionId, draftId, expectedRevision, expectedDigest } = {}) {
    await this.ready;
    await this.expire();
    const record = this.record;
    const source = record?.drafts.find(d => d.id === draftId);
    const lookup = record?.executions?.find(e => e.draftId === draftId && e.status === 'confirmed' &&
      ['project.list', 'context.read', 'connected.read'].includes(e.operation));
    if (!record || record.id !== sessionId || this.stopping || this.disposed || this.storageError || !source ||
        !['transcribing', 'waiting_for_transcript', 'degraded'].includes(record.status) || source.sourceKind === 'private-assistant' ||
        source.revision !== expectedRevision || source.digest !== expectedDigest ||
        (!['answer', 'clarify'].includes(source.intent) && !(source.intent === 'research' && lookup)) ||
        ['rejected', 'cancelled'].includes(source.status)) {
      throw new Error('This reply is no longer available.');
    }
    const resultText = lookup && (typeof lookup.result === 'string' ? lookup.result : JSON.stringify(lookup.result, null, 2));
    const body = resultText ? `Lookup result:\n${resultText.slice(0, 3500)}${resultText.length > 3500 ? '\n[Truncated; full retained result is in Orbit.]' : ''}`
      : source.intent === 'clarify' ? source.clarification : source.body;
    if (!body) throw new Error('There is no answer text to prepare.');
    const segment = record.segments.find(s => s.id === source.segmentId);
    const draft = createDraft({ sessionId, segment, decision: { addressed: true, intent: 'outward',
      summary: 'Reply to the meeting host', target: 'meeting', body,
      addressedConfidence: 1, intentConfidence: 1, referentConfidence: 1 } });
    if (record.drafts.some(d => d.replyTo === source.id)) throw new Error('A reply draft already exists.');
    draft.replyTo = source.id;
    record.drafts.push(draft);
    if (record.drafts.length > 100) { record.drafts.shift(); record.historyTruncated = true; }
    await this.persist();
    return this.status();
  }

  async bindHost({ sessionId, participantId } = {}) {
    await this.ready;
    if (!this.record || this.record.id !== sessionId || this.stopping || this.disposed) throw new Error('Meeting is not active');
    const participant = this.provider?.status?.participants?.find(p => p.id === participantId && p.isHost === true && p.presence !== 'left');
    if (!participant) throw new Error('The provider has not verified that participant as host.');
    this.modelSession?.stop('Host binding changed');
    await this.executor?.kill();
    this.record.hostSpeakerId = participant.id;
    this.record.hostVerified = true;
    this.record.identityUnverified = false;
    this.core = createShadowSession({ id: sessionId, hostSpeakerId: participant.id,
      clock: () => this.positionMs + Math.max(0, this.clock() - this.positionObservedAt) });
    this.attachExecutor();
    if (this.modelSession) {
      const previous = this.modelSession;
      this.modelSession = this.createModelSession(this.record, previous.engine);
    }
    await this.persist();
    return this.status();
  }

  async importAcceptance({ evidence } = {}) {
    await this.ready;
    if (this.record && !TERMINAL.has(this.record.status)) throw new Error('Stop the meeting before changing acceptance evidence.');
    const evaluated = evaluateAcceptance(evidence);
    if (evidence?.sessions?.some(session => session?.endedAtMs > this.clock())) {
      throw new Error('Acceptance evidence cannot contain future meetings.');
    }
    if (this.evidenceApprovalPending) throw new Error('Evidence approval is already pending.');
    this.evidenceApprovalPending = true;
    try { await this.services.setEvidence(evidence); }
    catch (error) { this.evidenceApprovalPending = false; throw error; }
    await this.api.setSecret('ACCEPTANCE_ATTESTATION', '');
    if (evaluated.acceptancePassed) {
      const digest = createHash('sha256').update(JSON.stringify(this.services.evidence)).digest('hex');
      this.actionPending = (async () => {
        const approval = await this.api.requestApproval?.({ operation: 'apollo_live_action',
          description: 'Attest Apollo Live field measurements and enable live phase selection',
          details: { digest, gates: evaluated.gates,
            attestation: 'I checked these are actual recorded-audio and live-shadow measurements, including at least two weeks of shadow sessions. Synthetic fixtures are not field evidence.' } });
        if (approval?.approved && !this.disposed &&
            createHash('sha256').update(JSON.stringify(this.services.evidence)).digest('hex') === digest) {
          await this.api.setSecret('ACCEPTANCE_ATTESTATION', JSON.stringify({ digest, approved: true }));
        }
      })().catch(() => {}).finally(() => { this.evidenceApprovalPending = false; });
    } else this.evidenceApprovalPending = false;
    return this.status();
  }

  async calendarAction(method, args) {
    await this.ready;
    await this.services[method](args);
    return this.status();
  }

  async deleteProviderData({ sessionId, confirmed } = {}) {
    await this.ready;
    const record = this.record;
    if (!record || record.id !== sessionId || !TERMINAL.has(record.status) || confirmed !== true) throw new Error('Confirm provider deletion after stopping the meeting.');
    if (!this.provider) {
      this.provider = this.providerFactory(this.providerConfig());
      this.provider.restore(record.meetingUrl, { meetingRowId: record.meetingRowId, botId: record.botId });
    }
    const approval = await this.api.requestApproval?.({ operation: 'apollo_live_action',
      description: 'Delete retained meeting data from the meeting provider', details: { sessionId, provider: record.providerName, meetingUrl: record.meetingUrl } });
    if (!approval?.approved || this.record !== record) throw new Error('Provider deletion was not approved.');
    const result = await this.provider.deleteData();
    if (this.record !== record) return { result };
    record.providerDataDeleted = result?.deleted === true;
    record.providerDeletion = result;
    await this.persist();
    return this.status();
  }

  async connectedTools({ project } = {}) {
    await this.ready;
    return { tools: await this.api.listConnectedTools?.(project) || [] };
  }

  async semanticRecap({ sessionId, modelConsentConfirmed } = {}) {
    await this.ready;
    await this.expire();
    const record = this.record;
    if (!record || record.id !== sessionId || modelConsentConfirmed !== true) throw new Error('Explicit model consent and a retained meeting are required.');
    const apiKey = this.api.getSecret('OPENAI_API_KEY');
    if (!apiKey) throw new Error('Save an OpenAI key to generate a meeting summary.');
    const controller = new AbortController();
    this.auxiliary.add(controller);
    try {
      const engine = this.services.wrapEngine({ decide: () => generateRecap({ segments: record.segments, drafts: record.drafts.filter(d => d.sourceKind !== 'private-assistant') },
        { apiKey, signal: controller.signal }) }, { ...this.preferences(), decisionEngine: 'openai' });
      const result = await engine.decide();
      if (controller.signal.aborted || this.record !== record || this.clock() >= record.expiresAt) throw new Error('The meeting changed while generating the summary.');
      record.semanticRecap = result;
      await this.persist();
      return result;
    } finally { this.auxiliary.delete(controller); }
  }

  async compare({ fixtures, modelConsentConfirmed } = {}) {
    await this.ready;
    // Comparisons are explicit paid work, never a side effect of normal observation.
    return compareDecisions(fixtures, modelConsentConfirmed === true ? {
      modelConsentConfirmed: true,
      jevEngine: this.services.wrapEngine(createDecisionEngine({ decisionEngine: 'jev', jevApiKey: this.api.getSecret('JEV_API_KEY') }), this.preferences()),
      openaiEngine: this.services.wrapEngine(createDecisionEngine({ decisionEngine: 'openai', apiKey: this.api.getSecret('OPENAI_API_KEY') }), this.preferences()),
    } : {});
  }

  async ingestWebhook(body, headers) {
    await this.ready;
    if (!this.provider?.ingestWebhook || !this.record || TERMINAL.has(this.record.status)) throw new Error('No matching meeting');
    this.provider.ingestWebhook(body, headers);
    if (!this.stopping) {
      if (this.polling) this.webhookPending = true;
      else {
        if (this.timer) this.unschedule(this.timer);
        this.timer = null;
        this.armPoll(0);
      }
    }
    return { accepted: true };
  }

  async dispose() {
    this.disposing = true;
    this.stopAuxiliary();
    this.services.dispose();
    if (this.timer) this.unschedule(this.timer);
    this.timer = null;
    await this.leave();
    this.disposed = true;
    if (this.retentionTimer) this.unschedule(this.retentionTimer);
    this.retentionTimer = null;
    await this.pending;
    await this.endSummaryPending;
    await this.codexChatPending;
    await this.write;
  }
}

let runtime;
function panelTool(name, handler) {
  return { name, description: 'Apollo Live meeting panel control.', panelOnly: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    async handler(args = {}) {
      if (!runtime) return { error: 'Apollo Live has not been activated.' };
      try { return await handler(args); } catch (error) { return { error: error.message }; }
    } };
}
const pluginTools = {
  apollo_live_status: panelTool('apollo_live_status', () => runtime.status()),
  apollo_live_configure: panelTool('apollo_live_configure', args => runtime.configure(args)),
  apollo_live_set_spend: panelTool('apollo_live_set_spend', args => runtime.setSpend(args)),
  apollo_live_join: panelTool('apollo_live_join', args => runtime.join(args)),
  apollo_live_assistant_prepare_action: panelTool('apollo_live_assistant_prepare_action', args => runtime.prepareAssistantAction(args)),
  apollo_live_assistant_select: panelTool('apollo_live_assistant_select', args => runtime.selectAssistant(args)),
  apollo_live_assistant_check: panelTool('apollo_live_assistant_check', () => runtime.checkAssistant()),
  apollo_live_codex_chat_probe: panelTool('apollo_live_codex_chat_probe', () => runtime.codexChatProbe()),
  apollo_live_codex_chat_control: panelTool('apollo_live_codex_chat_control', args => runtime.codexChatControl(args)),
  apollo_live_assistant_message: panelTool('apollo_live_assistant_message', args => runtime.assistantMessage(args)),
  apollo_live_assistant_goal: panelTool('apollo_live_assistant_goal', args => runtime.assistantGoal(args)),
  apollo_live_assistant_suggestions: panelTool('apollo_live_assistant_suggestions', args => runtime.assistantSuggestions(args)),
  apollo_live_leave: panelTool('apollo_live_leave', args => runtime.leave(args)),
  apollo_live_confirm_removed: panelTool('apollo_live_confirm_removed', args => runtime.confirmRemoved(args)),
  apollo_live_start_new: panelTool('apollo_live_start_new', args => runtime.startNewMeeting(args)),
  apollo_live_history: panelTool('apollo_live_history', args => runtime.savedMeeting(args)),
  apollo_live_delete: panelTool('apollo_live_delete', () => runtime.clear()),
  apollo_live_export: panelTool('apollo_live_export', () => runtime.exportTranscript()),
  apollo_live_replay: panelTool('apollo_live_replay', () => scoreReplay(replay)),
  apollo_live_edit_draft: panelTool('apollo_live_edit_draft', args => runtime.updateDraft(args)),
  apollo_live_review_draft: panelTool('apollo_live_review_draft', args => runtime.updateDraft(args, true)),
  apollo_live_recap: panelTool('apollo_live_recap', () => runtime.recap()),
  apollo_live_execute_draft: panelTool('apollo_live_execute_draft', args => runtime.executeDraft(args)),
  apollo_live_prepare_reply: panelTool('apollo_live_prepare_reply', args => runtime.prepareReply(args)),
  apollo_live_bind_host: panelTool('apollo_live_bind_host', args => runtime.bindHost(args)),
  apollo_live_acceptance_import: panelTool('apollo_live_acceptance_import', args => runtime.importAcceptance(args)),
  apollo_live_calendar_import: panelTool('apollo_live_calendar_import', args => runtime.calendarAction('importCalendar', args)),
  apollo_live_calendar_approve: panelTool('apollo_live_calendar_approve', args => runtime.calendarAction('approveCalendar', args)),
  apollo_live_calendar_cancel: panelTool('apollo_live_calendar_cancel', args => runtime.calendarAction('cancelCalendar', args)),
  apollo_live_delete_provider_data: panelTool('apollo_live_delete_provider_data', args => runtime.deleteProviderData(args)),
  apollo_live_connected_tools: panelTool('apollo_live_connected_tools', args => runtime.connectedTools(args)),
  apollo_live_semantic_recap: panelTool('apollo_live_semantic_recap', args => runtime.semanticRecap(args)),
  apollo_live_compare: panelTool('apollo_live_compare', args => runtime.compare(args)),
};
function activate(api) {
  runtime = new ApolloLiveRuntime(api);
  api.log('Apollo Live is available in shadow mode. No meeting joins or actions start automatically.');
}
const webhooks = { recall: (body, headers) => runtime?.ingestWebhook(body, headers) };
const media = request => runtime?.mediaBridge?.handle(request);
module.exports = { activate, pluginTools, ApolloLiveRuntime, webhooks, media };
