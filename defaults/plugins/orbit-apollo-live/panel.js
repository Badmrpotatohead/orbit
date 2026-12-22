(function () {
  'use strict';

  const endpoint = '/api/plugins/orbit-apollo-live/call-tool';
  const pollBaseMs = 5000;
  const timeoutMs = 10000;
  const $ = (id) => document.getElementById(id);
  const ui = Object.fromEntries(['notice', 'phase-badge', 'release-state', 'usage-state', 'ack-state', 'session-state', 'session-detail', 'provider-state', 'retention', 'connection-state', 'provider-choice', 'engine-choice', 'phase-choice', 'voice-enabled', 'base-url', 'api-key', 'recall-url', 'recall-key', 'public-base-url', 'webhook-ingress', 'recall-webhook-secret', 'jev-url', 'jev-key', 'openai-key', 'clear-openai-key', 'model-key-state', 'monthly-budget', 'input-price', 'output-price', 'configure-form', 'configure', 'meeting-url', 'host-speaker', 'provider-limit', 'consent', 'model-consent', 'join-form', 'join', 'kill', 'host-removal', 'removed-confirmation', 'mark-removed', 'host-binding', 'verified-host', 'bind-host', 'provider-delete-row', 'provider-delete-confirm', 'provider-delete', 'delete', 'export', 'recap', 'semantic-consent', 'semantic-recap', 'semantic-download', 'semantic-result', 'replay', 'replay-result', 'transcript', 'decisions', 'drafts', 'draft-count', 'model-state', 'actions', 'action-count', 'evidence-file', 'import-evidence', 'ics-file', 'import-ics', 'calendar', 'calendar-count', 'segment-count', 'decision-count', 'history-note'].map((id) => [id, $(id)]));
  let assistantBusy = false, assistantRetry = null, assistantError = '', assistantSignature = '';
  let snapshot = null;
  let closed = false;
  let busy = false;
  let polling = false;
  let pollTimer = null;
  let failures = 0;
  let statusFresh = false;
  let semanticReport = null;
  let lastSessionId;
  let draftFilter = "pending";
  const draftCards = new Map();
  const calendarCards = new Map();
  const secretCards = new Map();
  const expandedActions = new Set();
  const hostRecoveryStates = new Set(['join_failed', 'stop_unconfirmed', 'leave_failed', 'recovery_required', 'storage_failed']);
  const controllers = new Set();
  const themeKeys = new Set([
    ...['background', 'background-raised', 'surface', 'surface-high', 'surface-low', 'border', 'border-strong', 'text-high', 'text', 'text-muted-accessible', 'text-dim', 'amber', 'amber-high', 'green', 'red', 'yellow', 'blue'].map(key => '--parchment-' + key),
    ...['background', 'surface', 'surface-container', 'surface-container-high', 'on-background', 'on-surface', 'on-surface-variant', 'outline', 'outline-variant', 'primary', 'on-primary', 'error', 'error-container', 'on-error-container'].map(key => '--theme-color-' + key),
  ]);
  let hostThemeReceived = false;
  const mediaTheme = window.matchMedia?.('(prefers-color-scheme: dark)');
  const themeOrigin = (() => { try { return document.referrer ? new URL(document.referrer).origin : location.origin; } catch { return location.origin; } })();
  function fallbackTheme() { if (!hostThemeReceived) document.documentElement.dataset.theme = mediaTheme?.matches ? 'dark' : 'light'; }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== themeOrigin || event.data?.type !== 'orbit:theme') return;
    const { mode, tokens } = event.data;
    if (!['light', 'dark'].includes(mode) || !tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return;
    hostThemeReceived = true;
    document.documentElement.dataset.theme = mode;
    for (const key of themeKeys) {
      const value = tokens[key];
      // Accept color values only; never allow arbitrary CSS, URLs, or custom properties.
      if (typeof value === 'string' && value.length <= 100 && /^(#[a-f\d]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%]+\))$/i.test(value.trim())) document.documentElement.style.setProperty(key, value.trim());
      else document.documentElement.style.removeProperty(key);
    }
  });
  fallbackTheme();
  mediaTheme?.addEventListener?.('change', fallbackTheme);
  if (window.parent !== window) window.parent.postMessage({ type: 'orbit:theme-request' }, '*');

  let liveAvailable = false;
  const liveRequests = new Map();
  const liveButton = node('button', 'button secondary', 'Open in Apollo');
  liveButton.id = 'open-apollo-live'; liveButton.type = 'button'; liveButton.hidden = true;
  $('assistant-card').prepend(liveButton);
  function liveRequest(type, payload = {}) {
    if (window.parent === window) return Promise.reject(new Error('Apollo window unavailable.'));
    const requestId = window.crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { liveRequests.delete(requestId); reject(new Error('Apollo window unavailable.')); }, timeoutMs);
      liveRequests.set(requestId, { resolve, reject, timer });
      window.parent.postMessage({ ...payload, type, requestId }, themeOrigin);
    });
  }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== themeOrigin || event.data?.type !== 'plugin:response') return;
    const request = liveRequests.get(event.data.requestId);
    if (!request) return;
    liveRequests.delete(event.data.requestId); clearTimeout(request.timer);
    if (event.data.error) request.reject(new Error(event.data.error)); else request.resolve(event.data.result);
  });
  liveButton.addEventListener('click', async () => {
    if (!liveAvailable || !snapshot?.session?.assistant || !statusFresh) return;
    const sessionId = snapshot.session.id;
    liveButton.disabled = true;
    try { await liveRequest('plugin:openApolloLive', { sessionId }); }
    catch (error) { show(messageOf(error), 'error'); }
    finally { liveButton.disabled = false; }
  });
  if (window.parent !== window) liveRequest('plugin:apolloLiveStatus').then(result => {
    liveAvailable = result?.available === true; renderAssistant();
  }).catch(() => {});
  const reviewParams = new URLSearchParams(location.search);
  let reviewHandoff = reviewParams.has('reviewSession') || reviewParams.has('reviewDraft')
    ? { sessionId: reviewParams.get('reviewSession'), draftId: reviewParams.get('reviewDraft') } : null;
  function applyReviewHandoff(status) {
    if (!reviewHandoff) return;
    const requested = reviewHandoff; reviewHandoff = null;
    const valid = value => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
    const draft = valid(requested.sessionId) && valid(requested.draftId) && status.session?.id === requested.sessionId
      ? status.session.drafts?.find(d => d.id === requested.draftId) : null;
    if (!draft) { show('This review link is unavailable for the current meeting.', 'error'); return; }
    draftFilter = draft.status; renderDrafts(status.session); selectTab('review');
    const card = draftCards.get(requested.sessionId + ':' + requested.draftId);
    card?.article.scrollIntoView?.({ block: 'nearest' }); card?.edit.focus();
  }

  function selectTab(name, focus = false) {
    if (!['meeting', 'review', 'settings'].includes(name)) return;
    for (const tab of ['meeting', 'review', 'settings']) {
      $('view-' + tab).hidden = name !== tab;
      $('tab-' + tab).setAttribute('aria-selected', String(name === tab));
      $('tab-' + tab).tabIndex = name === tab ? 0 : -1;
    }
    if (focus) $('tab-' + name).focus();
  }
  for (const [index, name] of ['meeting', 'review', 'settings'].entries()) {
    $('tab-' + name).addEventListener('click', () => selectTab(name));
    $('tab-' + name).addEventListener('keydown', event => {
      const next = event.key === 'ArrowRight' ? (index + 1) % 3 : event.key === 'ArrowLeft' ? (index + 2) % 3 : event.key === 'Home' ? 0 : event.key === 'End' ? 2 : -1;
      if (next < 0) return;
      event.preventDefault(); selectTab(['meeting', 'review', 'settings'][next], true);
    });
  }
  document.querySelectorAll('[data-open-tab]').forEach(button => button.addEventListener('click', () => { if (button.closest('#pending-review-callout')) { draftFilter = 'pending'; renderDrafts(snapshot?.session); } selectTab(button.dataset.openTab); }));
  $('mode-toggle').addEventListener('click', () => {
    $('mode-explanation').hidden = !$('mode-explanation').hidden;
    $('mode-toggle').setAttribute('aria-expanded', String(!$('mode-explanation').hidden));
  });
  $('open-diagnostics').addEventListener('click', () => { selectTab('settings'); $('diagnostics').open = true; $('diagnostics').querySelector('summary').focus(); });
  $('mobile-stop').addEventListener('click', () => ui.kill.click());
  for (const [id, flags, clearField] of [
    ['api-key', ['hasApiKey'], null], ['recall-key', ['hasRecallApiKey'], 'clearRecallKey'],
    ['recall-webhook-secret', ['hasRecallWebhookSecret'], 'clearWebhookSecret'],
    ['claude-key', ['hasClaudeApiKey'], 'clearClaudeKey'],
    ['openai-key', ['hasOpenAiKey'], 'clearOpenAiKey'], ['jev-key', ['hasJevApiKey', 'hasJevKey'], 'clearJevKey'],
  ]) {
    const input = $(id), saved = node('div', 'secret-saved'); saved.hidden = true;
    const text = node('span', 'secret-saved-label', 'Saved');
    const replace = node('button', 'link-button', 'Replace'); replace.type = 'button';
    replace.addEventListener('click', () => { input.dataset.replacing = 'true'; input.hidden = false; saved.hidden = true; input.focus(); });
    saved.append(text, replace);
    if (clearField) {
      const remove = node('button', 'link-button', 'Remove'); remove.type = 'button';
      remove.addEventListener('click', async () => {
        if (ui.configure.disabled || busy || !statusFresh || !online()) return;
        await mutate('apollo_live_configure', { [clearField]:true }, 'Removing saved credential…', 'Credential removal returned.');
      }); saved.append(remove);
    }
    input.after(saved); secretCards.set(id, { input, saved, flags });
  }

  function node(tag, className, value) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (value !== undefined && value !== null) el.textContent = String(value);
    return el;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ui-icon'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '15'); svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', { key:'M14 3a7 7 0 00-6 11L3 19v3h4v-3h3l3-3a7 7 0 101-13Z', check:'M20 6L9 17l-5-5', info:'M12 8v1M12 11v6M12 2a10 10 0 100 20 10 10 0 000-20Z', circle:'M12 3a9 9 0 100 18 9 9 0 000-18Z', warning:'M12 3L2 21h20L12 3ZM12 9v5M12 17v1' }[name] || 'M12 3a9 9 0 100 18 9 9 0 000-18Z');
    svg.append(path); return svg;
  }
  function indicator(element, text, name) { element.classList.add('service-indicator'); element.replaceChildren(icon(name), node('span', '', text)); }
  function billingCallout(element, lead, detail) { element.classList.add('billing-callout'); const copy = node('div', 'billing-copy'); copy.append(node('strong', '', lead), node('span', '', detail)); element.replaceChildren(icon('info'), copy); }
  function show(message, kind) {
    ui.notice.textContent = message;
    ui.notice.dataset.kind = kind || 'info';
    if (snapshot?.session?.usage?.coverage === 'uncovered' && kind === 'ok') ui.notice.dataset.kind = 'warning';
  }
  function messageOf(error) { return error && error.message ? error.message : String(error); }
  function errorOf(body) {
    if (!body) return null;
    if (typeof body.error === 'string') return body.error;
    if (body.error && body.error.message) return body.error.message;
    return null;
  }
  async function call(tool, args, limitMs = timeoutMs) {
    if (['apollo_live_status', 'apollo_live_assistant_select', 'apollo_live_assistant_check'].includes(tool)) limitMs = 120000;
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), limitMs);
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, args: args || {} }), signal: controller.signal,
      });
      const body = await response.json();
      if (!response.ok || body.ok === false) throw new Error(errorOf(body) || 'Tool request failed (' + response.status + ')');
      const result = body && Object.prototype.hasOwnProperty.call(body, 'result') ? body.result : body;
      const statusResult = result && result.configured && Object.prototype.hasOwnProperty.call(result, 'session') &&
        ['shadow', 'read_only', 'actions'].includes(result.mode);
      if (result && result.error && !statusResult) throw new Error(errorOf(result) || 'Tool request failed');
      return result;
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('Request timed out. Status is unconfirmed.');
      throw error;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  function fieldValue(value) { return value == null ? '' : String(value); }
  function online() { return navigator.onLine !== false; }
  function allowedPhases(status) { return Array.isArray(status && status.release && status.release.allowedPhases) ? status.release.allowedPhases : ['shadow']; }
  function currentPhase(status) { return status && (status.phase || (status.configured && status.configured.phase) || (status.session && status.session.phase)) || 'shadow'; }
  function freshOperationAllowed(status, operation) {
    if (!online() || !status) return false;
    const phase = currentPhase(status);
    if (!allowedPhases(status).includes(phase)) return false;
    return phase === 'actions' || (phase === 'read_only' && ['project.list', 'context.read', 'connected.read'].includes(operation));
  }
  function inactive(session) { return !!session && ['stopped', 'ended'].includes(session.status); }
  function label(session) {
    if (!session) return 'Inactive';
    return ({ joining: 'Joining', waiting_for_transcript: 'Waiting for transcript', transcribing: 'Transcribing', degraded: 'Degraded', stopping: 'Stopping', join_failed: 'Join failed', leave_failed: 'Stop failed', stop_unconfirmed: 'Stop unconfirmed', storage_failed: 'Storage failed', recovery_required: 'Recovery required', stopped: 'Stopped', ended: 'Ended' })[session.status] || fieldValue(session.status || 'Unknown');
  }
  function minute(ms) {
    if (!Number.isFinite(Number(ms))) return '';
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  function renderSegments(segments, total = segments.length) {
    ui.transcript.replaceChildren();
    ui['segment-count'].textContent = (total > segments.length ? segments.length + ' of ' + total : segments.length) + (total === 1 ? ' segment' : ' segments');
    if (!segments.length) { ui.transcript.append(node('p', 'empty', 'No transcript yet.')); return; }
    for (const segment of segments.slice(-200)) {
      const item = node('article', 'feed-item transcript-row');
      const head = node('div', 'feed-head');
      head.append(node('strong', '', segment.speakerLabel || segment.speakerId || 'Speaker'));
      const timing = minute(segment.startMs) + (segment.isFinal === false ? ' · draft' : '');
      head.append(node('span', segment.isFinal === false ? 'draft-marker' : '', timing));
      item.append(head, node('p', '', fieldValue(segment.text)));
      ui.transcript.append(item);
    }
  }
  function renderDecisions(decisions) {
    ui.decisions.replaceChildren();
    ui['decision-count'].textContent = decisions.length + (decisions.length === 1 ? ' decision' : ' decisions');
    if (!decisions.length) { ui.decisions.append(node('p', 'empty', 'No command decisions yet.')); return; }
    for (const decision of decisions.slice(-100)) {
      const item = node('article', 'feed-item');
      const top = node('div', 'decision-top');
      top.append(node('span', 'route', decision.route || 'Unrouted'));
      top.append(node('span', decision.needsApproval ? 'badge' : 'badge no-approval', decision.needsApproval ? 'Would require approval' : 'No approval indicated'));
      item.append(top);
      if (decision.intent) item.append(node('p', '', decision.intent));
      if (decision.wouldDo) item.append(node('p', '', 'Would do: ' + decision.wouldDo));
      if (decision.reason) item.append(node('div', 'decision-meta', decision.reason));
      ui.decisions.append(item);
    }
  }
  function renderRelease(status) {
    const phases = allowedPhases(status);
    for (const option of ui['phase-choice'].options) option.disabled = !phases.includes(option.value);
    if (!ui['phase-choice'].dataset.edited && phases.includes(currentPhase(status))) ui['phase-choice'].value = currentPhase(status);
    ui['phase-badge'].textContent = ({shadow:'Observation mode', read_only:'Read-only mode', actions:'Actions mode'})[currentPhase(status)] || 'Observation mode';
    const checks = status.release && status.release.checks;
    const details = Array.isArray(checks) ? checks.map((check) => typeof check === 'string' ? check : JSON.stringify(check))
      : checks && typeof checks === 'object' ? Object.entries(checks).map(([name, value]) => name + ': ' + (typeof value === 'object' ? JSON.stringify(value) : value)) : [];
    const release = status.release || {};
    const evidence = release.metricsPassed === true ? 'Field metrics reported passing' : release.metricsPassed === false ? 'Field metrics not passing' : 'Not tested yet';
    const attestation = release.attested === true ? 'operator attestation recorded'
      : release.pendingApproval === true ? 'operator attestation pending' : 'operator attestation absent';
    ui['release-state'].textContent = 'Allowed phases: ' + phases.join(', ') + ' · ' + evidence + ' · ' + attestation +
      (details.length ? ' · Checks: ' + details.join(' · ') : ' · No release checks reported.');
  }
  function renderUsage(status) {
    const usage = status && (status.usage || (status.session && status.session.usage));
    if (!usage || typeof usage !== 'object') { ui['usage-state'].textContent = 'Usage and pricing unavailable.'; return; }
    const fields = Object.entries(usage).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => key + ': ' + (typeof value === 'object' ? JSON.stringify(value) : value));
    ui['usage-state'].textContent = fields.length ? 'Reported usage · ' + fields.join(' · ') : 'Usage and pricing unavailable.';
  }
  function renderAcknowledgments(session) {
    const acknowledgments = Array.isArray(session && session.acknowledgments) ? session.acknowledgments : [];
    if (!acknowledgments.length) { ui['ack-state'].textContent = 'No voice acknowledgment receipts recorded.'; return; }
    const counts = new Map();
    for (const entry of acknowledgments) {
      const state = fieldValue(entry && entry.status || 'unknown');
      counts.set(state, (counts.get(state) || 0) + 1);
    }
    ui['ack-state'].textContent = 'Voice acknowledgment receipts · ' + [...counts].map(([state, count]) => `${state}: ${count}`).join(' · ') +
      '. Played means a provider playback receipt, not measured speech onset.';
  }
  function renderExecutions(session) {
    const actions = Array.isArray(session && session.executions) ? session.executions : Array.isArray(session && session.actions) ? session.actions : [];
    ui['action-count'].textContent = actions.length + (actions.length === 1 ? ' action' : ' actions');
    ui.actions.replaceChildren();
    if (!actions.length) { ui.actions.append(node('p', 'empty', 'No actions requested.')); return; }
    for (const [index, action] of actions.slice(-100).entries()) {
      const item = node('article', 'feed-item');
      item.append(node('strong', '', fieldValue(action.operation || action.type || 'Action')));
      item.append(node('p', 'execution-state', 'State: ' + fieldValue(action.state || action.status || 'unknown')));
      if (action.queueStatus) item.append(node('p', 'execution-state', 'Queue: ' + fieldValue(action.queueStatus)));
      if (action.error) item.append(node('p', 'execution-state', 'Error: ' + fieldValue(action.error)));
      if (action.result !== null && action.result !== undefined) {
        let raw;
        try { raw = typeof action.result === 'string' ? action.result : JSON.stringify(action.result, null, 2); }
        catch { raw = '[result could not be rendered]'; }
        const truncated = raw.length > 20000;
        const details = node('details', 'action-result');
        const key = fieldValue(action.id || action.key || `${action.draftId || 'action'}:${index}`);
        details.open = expandedActions.has(key);
        details.addEventListener('toggle', () => { if (details.open) expandedActions.add(key); else expandedActions.delete(key); });
        details.append(node('summary', '', truncated ? 'Result (first 20,000 characters; truncated)' : 'Result'),
          node('pre', '', raw.slice(0, 20000) + (truncated ? '\n[Result truncated in panel]' : '')));
        item.append(details);
      }
      ui.actions.append(item);
    }
  }
  function verifiedHosts(session) {
    const participants = session && session.providerStatus && session.providerStatus.participants;
    return Array.isArray(participants) ? participants.filter((item) => item && item.isHost === true && (item.participantId || item.id)) : [];
  }
  function renderHostBinding(session) {
    const hosts = verifiedHosts(session);
    const selected = ui['verified-host'].value;
    ui['verified-host'].replaceChildren();
    for (const host of hosts) {
      const option = node('option', '', host.displayName || host.name || host.participantId || host.id);
      option.value = host.participantId || host.id;
      ui['verified-host'].append(option);
    }
    if (hosts.some((host) => (host.participantId || host.id) === selected)) ui['verified-host'].value = selected;
    ui['host-binding'].hidden = !session || !hosts.length || inactive(session);
  }
  function calendarEvents(status) {
    if (Array.isArray(status && status.calendar)) return status.calendar;
    if (Array.isArray(status && status.calendar && status.calendar.events)) return status.calendar.events;
    return [];
  }
  function updateCalendarControls() {
    const configured = snapshot && snapshot.configured || {};
    const hasEngineKey = modelAvailable();
    for (const card of calendarCards.values()) {
      const event = card.latest;
      const canArm = statusFresh && online() && !busy && event.status === 'pending';
      card.approve.disabled = !canArm || !card.consent.checked || !card.host.value.trim();
      card.cancel.disabled = !statusFresh || !online() || busy || !['pending', 'approved'].includes(event.status);
      card.model.disabled = !canArm || !hasEngineKey;
      if (!hasEngineKey) card.model.checked = false;
    }
  }
  function makeCalendarCard(event) {
    const article = node('article', 'feed-item calendar-card'); article.dataset.eventId = fieldValue(event.id);
    const title = node('strong'); const detail = node('p', 'hint'); const state = node('p', 'execution-state');
    const hostLabel = node('label', '', 'Host speaker identifier or exact display name');
    const host = node('input'); host.type = 'text'; host.maxLength = 200;
    const consentLabel = node('label', 'consent'); const consent = node('input'); consent.type = 'checkbox';
    consentLabel.append(consent, node('span', '', 'I confirm participants were told about transcription and this specific meeting may be joined.'));
    const modelLabel = node('label', 'consent'); const model = node('input'); model.type = 'checkbox';
    const modelCopy = node('span', '', 'Also send recent transcript to the configured AI decision engine; API usage may be billed.');
    modelLabel.append(model, modelCopy);
    const controls = node('div', 'tool-row');
    const approve = node('button', 'button primary', 'Approve auto-join for this event'); approve.type = 'button';
    const cancel = node('button', 'button quiet', 'Cancel event'); cancel.type = 'button';
    controls.append(approve, cancel);
    article.append(title, detail, state, hostLabel, host, consentLabel, modelLabel, controls);
    const card = { article, title, detail, state, host, consent, model, modelCopy, approve, cancel, latest: event };
    for (const input of [host, consent, model]) input.addEventListener(input.type === 'text' ? 'input' : 'change', updateCalendarControls);
    approve.addEventListener('click', () => approveCalendar(card));
    cancel.addEventListener('click', () => mutate('apollo_live_calendar_cancel', { id: card.latest.id }, 'Cancelling calendar event…', 'Cancellation returned.'));
    return card;
  }
  function renderCalendar(status) {
    const events = calendarEvents(status);
    ui['calendar-count'].textContent = events.length + (events.length === 1 ? ' event' : ' events');
    if (events.length) ui.calendar.querySelector('.empty')?.remove();
    const keys = new Set();
    for (const event of events) {
      const key = fieldValue(event.id); keys.add(key);
      let card = calendarCards.get(key);
      if (!card) { card = makeCalendarCard(event); calendarCards.set(key, card); }
      card.latest = event;
      card.modelCopy.textContent = snapshot?.aiSource === 'managed'
        ? 'Use AI for this meeting · ' + (snapshot.entitlement?.ai?.priceMessage || 'Unavailable until pricing is defined.')
        : 'Also send recent transcript to your AI provider with your own key; billed by them.';
      card.title.textContent = fieldValue(event.summary || event.title || 'Meeting');
      const start = Number.isFinite(event.startMs) ? new Date(event.startMs).toLocaleString() : event.startAt;
      const end = Number.isFinite(event.endMs) ? new Date(event.endMs).toLocaleString() : event.endAt;
      card.detail.textContent = [event.meetingUrl, start, end].filter(Boolean).join(' · ');
      card.state.textContent = 'State: ' + fieldValue(event.status) + (event.status === 'approved' ? ' · auto-join approved for this event' : ' · not approved');
      if (card.article.parentNode !== ui.calendar) ui.calendar.append(card.article);
    }
    for (const [key, card] of calendarCards) if (!keys.has(key)) { card.article.remove(); calendarCards.delete(key); }
    if (!events.length) ui.calendar.replaceChildren(node('p', 'empty', 'No scheduled meetings.'));
    updateCalendarControls();
  }
  async function approveCalendar(card) {
    if (!online() || busy || !card.consent.checked || !card.host.value.trim()) return;
    busy = true; updateControls(); show('Checking this calendar event before approval…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      const event = calendarEvents(fresh).find((item) => item.id === card.latest.id);
      if (!event || event.status !== 'pending') throw new Error('Event changed. Refresh before approving.');
      const configured = fresh.configured || {};
      if (card.model.checked && !modelAvailable(fresh)) throw new Error('AI processing is no longer available.');
      await call('apollo_live_calendar_approve', { id: event.id, consentConfirmed: true,
        modelConsentConfirmed: card.model.checked, hostSpeakerId: card.host.value.trim() }, 120000);
      card.consent.checked = false; card.model.checked = false;
      show('Auto-join approval returned for this event. Checking status…', 'info');
      busy = false; await refresh();
    } catch (error) { show('Calendar approval not confirmed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { updateControls(); }
  }
  function syncDraftFields(card, draft) {
    card.target.value = fieldValue(draft.target);
    card.body.value = fieldValue(draft.body);
    card.revision = draft.revision;
    card.digest = draft.digest;
    card.dirty = false;
    card.stale = false;
    card.awaitingOwnUpdate = false;
  }
  function updateDraftControls() {
    const session = snapshot && snapshot.session;
    const editableSession = !!session && ['waiting_for_transcript', 'transcribing', 'degraded'].includes(session.status);
    for (const card of draftCards.values()) {
      const draft = card.latest;
      const editableDraft = draft && ['pending', 'approved_for_rehearsal'].includes(draft.status);
      const canEdit = editableSession && editableDraft && !busy && !card.stale && !card.awaitingOwnUpdate;
      card.edit.disabled = !canEdit;
      card.cancel.disabled = busy || card.awaitingOwnUpdate;
      card.editor.hidden = !card.editing;
      card.preview.hidden = card.editing;
      card.approve.hidden = card.editing || draft.status !== 'pending'; card.reject.hidden = card.editing || draft.status === 'rejected';
      card.save.hidden = !card.editing; card.cancel.hidden = !card.editing; card.edit.hidden = card.editing;
      card.article.hidden = draft.status !== draftFilter && !card.editing && !card.dirty && !card.stale;
      card.target.disabled = !canEdit;
      card.body.disabled = !canEdit;
      const withinBounds = card.target.value.length <= 200 && card.body.value.length <= 4000;
      card.save.disabled = !canEdit || !card.dirty || !withinBounds;
      card.approve.disabled = !canEdit || draft.status !== 'pending' || card.dirty;
      card.reject.disabled = !canEdit || card.dirty;
      card.prepareReply.hidden = !draft || !['answer', 'clarify'].includes(draft.intent) &&
        !(draft.intent === 'research' && confirmedReadFor(session, draft));
      card.replyNote.hidden = card.prepareReply.hidden;
      card.prepareReply.disabled = !canEdit || card.dirty || !statusFresh || !online();
      const connected = card.operation.value.startsWith('connected.');
      const outward = ['queue.create', 'meeting.chat', 'meeting.speak', 'connected.write'].includes(card.operation.value);
      let connectedReady = true;
      if (connected) {
        try {
          const body = JSON.parse(card.body.value);
          connectedReady = !!card.target.value.trim() && !!body && typeof body.project === 'string' && !!body.project.trim() &&
            !!body.args && typeof body.args === 'object' && !Array.isArray(body.args);
        } catch { connectedReady = false; }
      }
      card.execute.disabled = !canEdit || !statusFresh || !freshOperationAllowed(snapshot, card.operation.value) || !session.hostVerified || card.dirty ||
        !connectedReady || (outward && draft.status !== 'approved_for_rehearsal');
      card.connectedChooser.hidden = !connected;
      card.loadTools.disabled = busy || !online() || !card.connectedProject.value.trim();
      card.applyConnected.disabled = !canEdit || !card.connectedTool.value;
      card.executionNote.textContent = !online() ? 'Offline: actions require a fresh online status.'
        : !freshOperationAllowed(snapshot, card.operation.value) ? 'This operation is not released for the current phase.'
          : !session.hostVerified ? 'Bind a provider-verified host before execution.'
          : !connectedReady ? 'Choose a connected tool and save a JSON body with project and args first.'
            : outward && draft.status !== 'approved_for_rehearsal' ? 'Approve for rehearsal before requesting this outward action.'
            : 'Execution is separate from rehearsal review and may wait for Orbit approval.';
      card.refresh.hidden = !card.stale;
      card.refresh.disabled = busy;
      card.staleNote.hidden = !card.stale;
    }
  }
  function confirmedReadFor(session, draft) {
    return Array.isArray(session && session.executions) && session.executions.some(action =>
      action.draftId === draft.id && action.status === 'confirmed' &&
      ['project.list', 'context.read', 'connected.read'].includes(action.operation));
  }
  async function draftAction(card, tool, args, pendingMessage) {
    if (busy || closed || card.stale || card.awaitingOwnUpdate) return;
    busy = true;
    clearTimeout(pollTimer);
    updateControls();
    show(pendingMessage, 'info');
    try {
      if (tool === 'apollo_live_review_draft' && args.verdict === 'approve') {
        if (!online()) throw new Error('Online status is required before approval.');
        const fresh = await call('apollo_live_status', {});
        const current = fresh && fresh.session && fresh.session.drafts && fresh.session.drafts.find((item) => item.id === args.draftId);
        if (!current || fresh.session.id !== args.sessionId || current.revision !== args.expectedRevision || current.digest !== args.expectedDigest ||
            !['waiting_for_transcript', 'transcribing', 'degraded'].includes(fresh.session.status)) throw new Error('Draft changed or meeting is no longer open.');
      }
      await call(tool, args);
      card.awaitingOwnUpdate = true;
      if (tool === 'apollo_live_edit_draft') { card.dirty = false; card.editing = false; }
      show('Rehearsal draft update accepted. Checking current status…', 'info');
      busy = false;
      await refresh();
    } catch (error) {
      card.stale = true;
      show('Draft update failed: ' + messageOf(error) + ' Refresh this draft before retrying.', 'error');
      busy = false;
      schedule(pollBaseMs);
    } finally { updateControls(); }
  }
  function makeDraftCard(sessionId, draft) {
    const article = node('article', 'feed-item draft-card');
    article.dataset.draftId = fieldValue(draft.id);
    const title = node('div', 'draft-title');
    const state = node('span', 'badge');
    const summary = node('p', 'draft-summary');
    const source = node('p', 'draft-source');
    const clarification = node('p', 'draft-clarification');
    const plan = node('p', 'draft-plan');
    const targetLabel = node('label', '', 'Target');
    const target = node('input', 'draft-target'); target.type = 'text'; target.setAttribute('maxlength', '200');
    const bodyLabel = node('label', '', 'Body');
    const body = node('textarea', 'draft-body'); body.rows = 4; body.setAttribute('maxlength', '4000');
    target.setAttribute('aria-label', 'Target'); body.setAttribute('aria-label', 'Body');
    const preview = node('div', 'draft-preview');
    const previewTarget = node('p', 'draft-preview-target'); const previewBody = node('p', 'draft-body-preview'); preview.append(previewTarget, previewBody);
    const editor = node('div', 'draft-editor'); editor.hidden = true; editor.append(targetLabel, target, bodyLabel, body);
    const edit = node('button', 'button secondary draft-edit', 'Edit'); edit.type = 'button';
    const cancel = node('button', 'button quiet draft-cancel', 'Cancel'); cancel.type = 'button';
    const staleNote = node('p', 'draft-stale', 'A newer draft revision is available. Your text is preserved. Refresh this draft before editing or review.');
    const controls = node('div', 'tool-row draft-actions');
    const save = node('button', 'button secondary', 'Save draft'); save.type = 'button';
    const approve = node('button', 'button primary', 'Approve for rehearsal'); approve.type = 'button';
    const reject = node('button', 'button quiet', 'Reject'); reject.type = 'button';
    const prepareReply = node('button', 'button secondary', 'Prepare reply draft'); prepareReply.type = 'button';
    const refreshButton = node('button', 'button secondary', 'Refresh draft'); refreshButton.type = 'button';
    controls.append(approve, edit, reject, save, cancel, prepareReply, refreshButton);
    const replyNote = node('p', 'hint', 'Preparing a reply creates a separate outward draft. Review is required; nothing is sent automatically.');
    const executionForm = node('details', 'execution-form');
    executionForm.append(node('summary', '', 'Request action · separate release checks'));
    const operationLabel = node('label', '', 'Separate action');
    const operation = node('select', 'operation-choice');
    for (const value of ['project.list', 'context.read', 'queue.create', 'meeting.chat', 'meeting.speak', 'connected.read', 'connected.write']) {
      const option = node('option', '', value); option.value = value; operation.append(option);
    }
    const executionNote = node('p', 'hint');
    const execute = node('button', 'button danger', 'Request execution'); execute.type = 'button';
    executionForm.append(operationLabel, operation, executionNote, execute);
    const connectedChooser = node('div', 'execution-form connected-chooser');
    const connectedProjectLabel = node('label', '', 'Project for connected tools');
    const connectedProject = node('input'); connectedProject.type = 'text';
    const loadTools = node('button', 'button secondary', 'Load connected tools'); loadTools.type = 'button';
    const connectedToolLabel = node('label', '', 'Connected tool');
    const connectedTool = node('select');
    const connectedDoc = node('pre', 'connected-doc');
    const connectedArgsLabel = node('label', '', 'Tool arguments JSON');
    const connectedArgs = node('textarea', 'draft-body'); connectedArgs.rows = 3; connectedArgs.value = '{}';
    const applyConnected = node('button', 'button secondary', 'Use in draft'); applyConnected.type = 'button';
    connectedChooser.append(connectedProjectLabel, connectedProject, loadTools, connectedToolLabel, connectedTool, connectedDoc, connectedArgsLabel, connectedArgs, applyConnected,
      node('p', 'hint', 'Save the filled draft before execution. Execution uses saved target and body, not these chooser fields.'));
    executionForm.append(connectedChooser);
    for (const [input, label] of [[operation, "Separate action"], [connectedProject, "Project for connected tools"], [connectedTool, "Connected tool"], [connectedArgs, "Tool arguments JSON"]]) input.setAttribute("aria-label", label);
    const metadata = node("details", "disclosure sub draft-metadata"); metadata.append(node("summary", "", "Draft details"), clarification, plan);
    const heading = node("div", "draft-heading"); heading.append(title, state);
    article.append(heading, summary, source, preview, editor, metadata, staleNote, controls, replyNote, executionForm);
    const card = { editor, preview, previewTarget, previewBody, edit, cancel, editing: false, article, title, state, summary, source, clarification, plan, target, body, staleNote, save, approve, reject, prepareReply, replyNote, refresh: refreshButton, operation, execute, executionNote, connectedChooser, connectedProject, loadTools, connectedTool, connectedDoc, connectedArgs, applyConnected, catalog: [], latest: draft, sessionId, dirty: false, stale: false, awaitingOwnUpdate: false };
    syncDraftFields(card, draft);
    edit.addEventListener("click", () => { if (edit.disabled) return; card.editing = true; updateDraftControls(); target.focus(); });
    cancel.addEventListener("click", () => { if (cancel.disabled) return; syncDraftFields(card, card.latest); card.editing = false; updateDraftControls(); edit.focus(); });
    function markDirty() { card.editing = true; card.dirty = true; updateDraftControls(); }
    target.addEventListener('input', markDirty);
    body.addEventListener('input', markDirty);
    refreshButton.addEventListener('click', () => { syncDraftFields(card, card.latest); updateDraftControls(); });
    save.addEventListener('click', () => draftAction(card, 'apollo_live_edit_draft', {
      sessionId: card.sessionId, draftId: card.latest.id, expectedRevision: card.revision,
      target: card.target.value, body: card.body.value,
    }, 'Saving rehearsal draft…'));
    function review(verdict) {
      if (card.dirty || (verdict === 'approve' && card.latest.status !== 'pending') ||
          (verdict === 'reject' && !['pending', 'approved_for_rehearsal'].includes(card.latest.status))) return;
      draftAction(card, 'apollo_live_review_draft', {
        sessionId: card.sessionId, draftId: card.latest.id, expectedRevision: card.revision,
        expectedDigest: card.digest, verdict,
      }, verdict === 'approve' ? 'Recording rehearsal approval…' : 'Recording draft rejection…');
    }
    approve.addEventListener('click', () => review('approve'));
    reject.addEventListener('click', () => review('reject'));
    prepareReply.addEventListener('click', () => prepareReplyDraft(card));
    operation.addEventListener('change', () => { card.catalog = []; connectedTool.replaceChildren(); connectedDoc.textContent = ''; updateDraftControls(); });
    connectedProject.addEventListener('input', () => { card.catalog = []; connectedTool.replaceChildren(); connectedDoc.textContent = ''; updateDraftControls(); });
    connectedTool.addEventListener('change', () => {
      const tool = card.catalog.find((item) => item.name === connectedTool.value);
      connectedDoc.textContent = tool ? fieldValue(tool.description) + '\nSchema: ' + JSON.stringify(tool.schema || {}, null, 2) : '';
      updateDraftControls();
    });
    loadTools.addEventListener('click', () => loadConnectedTools(card));
    applyConnected.addEventListener('click', () => {
      const tool = card.catalog.find((item) => item.name === connectedTool.value);
      if (!tool) return;
      let args;
      try { args = JSON.parse(connectedArgs.value); if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be a JSON object.'); }
      catch (error) { show('Tool arguments invalid: ' + messageOf(error), 'error'); return; }
      const bodyValue = JSON.stringify({ project: connectedProject.value.trim(), args });
      if (tool.name.length > 200 || bodyValue.length > 4000) { show('Connected tool draft exceeds target or body limit.', 'error'); return; }
      card.target.value = tool.name;
      card.body.value = bodyValue;
      card.editing = true;
      card.dirty = true;
      updateDraftControls();
    });
    execute.addEventListener('click', () => executeDraft(card));
    return card;
  }
  async function prepareReplyDraft(card) {
    if (busy || closed || !online() || card.dirty || card.stale || card.awaitingOwnUpdate) return;
    busy = true; clearTimeout(pollTimer); updateControls(); show('Checking source draft before preparing reply…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      const session = fresh && fresh.session;
      const source = session && Array.isArray(session.drafts) && session.drafts.find(item => item.id === card.latest.id);
      if (!session || session.id !== card.sessionId || !['waiting_for_transcript', 'transcribing', 'degraded'].includes(session.status) ||
          !source || !(['answer', 'clarify'].includes(source.intent) || source.intent === 'research' && confirmedReadFor(session, source)) ||
          !['pending', 'approved_for_rehearsal'].includes(source.status) ||
          source.revision !== card.revision || source.digest !== card.digest) throw new Error('Source draft changed. Refresh before preparing a reply.');
      await call('apollo_live_prepare_reply', { sessionId: session.id, draftId: source.id,
        expectedRevision: source.revision, expectedDigest: source.digest });
      show('Reply draft prepared. Review the new outward draft before requesting any meeting response.', 'info');
      busy = false; await refresh();
    } catch (error) { show('Reply draft not prepared: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { updateControls(); }
  }
  async function loadConnectedTools(card) {
    const project = card.connectedProject.value.trim();
    if (busy || !online() || !project) return;
    card.catalog = []; card.connectedTool.replaceChildren(); card.connectedDoc.textContent = '';
    busy = true; updateControls(); show('Loading connected tool catalog…', 'info');
    try {
      const result = await call('apollo_live_connected_tools', { project });
      const write = card.operation.value === 'connected.write';
      card.catalog = Array.isArray(result && result.tools) ? result.tools.filter((item) => item && typeof item.name === 'string' && item.readOnly === !write) : [];
      card.connectedTool.replaceChildren();
      for (const tool of card.catalog) { const option = node('option', '', tool.name); option.value = tool.name; card.connectedTool.append(option); }
      card.connectedTool.dispatchEvent(new Event('change'));
      show(card.catalog.length + ' matching connected tools loaded for ' + project + '.', 'ok');
    } catch (error) { show('Connected tools unavailable: ' + messageOf(error), 'error'); }
    finally { busy = false; updateControls(); }
  }
  async function executeDraft(card) {
    if (busy || closed || !online() || card.dirty || card.stale || card.awaitingOwnUpdate) return;
    const operation = card.operation.value;
    if (!['project.list', 'context.read', 'queue.create', 'meeting.chat', 'meeting.speak', 'connected.read', 'connected.write'].includes(operation)) return;
    busy = true; clearTimeout(pollTimer); updateControls();
    show('Checking release and draft before execution…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      const session = fresh && fresh.session;
      const draft = session && Array.isArray(session.drafts) && session.drafts.find((item) => item.id === card.latest.id);
      const outward = ['queue.create', 'meeting.chat', 'meeting.speak', 'connected.write'].includes(operation);
      if (!freshOperationAllowed(fresh, operation) || !session || !session.hostVerified || session.id !== card.sessionId ||
          !['waiting_for_transcript', 'transcribing', 'degraded'].includes(session.status) ||
          !draft || draft.revision !== card.revision || draft.digest !== card.digest ||
          !['pending', 'approved_for_rehearsal'].includes(draft.status) ||
          (outward && draft.status !== 'approved_for_rehearsal')) throw new Error('Release, meeting, or draft changed. Refresh before retrying.');
      show('Execution request pending. Orbit approval may be required…', 'info');
      await call('apollo_live_execute_draft', { sessionId: card.sessionId, draftId: draft.id,
        expectedRevision: draft.revision, expectedDigest: draft.digest, operation }, 120000);
      show('Execution request returned. Checking the action log for its outcome…', 'info');
      busy = false; await refresh();
    } catch (error) {
      show('Execution not confirmed: ' + messageOf(error) + ' Check the action log before retrying.', 'error');
      busy = false; schedule(pollBaseMs);
    } finally { updateControls(); }
  }
  function renderDrafts(session) {
    const drafts = Array.isArray(session && session.drafts) ? session.drafts : [];
    ui['draft-count'].textContent = drafts.length + (drafts.length === 1 ? ' draft' : ' drafts');
    const model = session && session.modelState;
    if (!session || !session.modelEnabled) ui['model-state'].textContent = 'Model processing off for this session.';
    else {
      const parts = ['Model on'];
      for (const [key, label] of [['pending', 'pending'], ['processed', 'processed'], ['failed', 'failed'], ['inputTokens', 'input tokens'], ['outputTokens', 'output tokens'], ['totalTokens', 'total tokens']]) {
        if (model && Number.isFinite(model[key])) parts.push(label + ': ' + model[key]);
      }
      if (model && model.lastError) parts.push('Last error: ' + model.lastError);
      ui['model-state'].textContent = parts.join(' · ');
    }
    const keys = new Set();
    if (drafts.length) ui.drafts.querySelector('.empty')?.remove();
    for (const draft of drafts) {
      const key = fieldValue(session.id) + ':' + fieldValue(draft.id);
      keys.add(key);
      let card = draftCards.get(key);
      if (!card) { card = makeDraftCard(session.id, draft); draftCards.set(key, card); }
      else {
        const changed = card.revision !== draft.revision || card.digest !== draft.digest;
        const reviewed = card.awaitingOwnUpdate && card.latest.status !== draft.status;
        card.latest = draft;
        if ((changed || reviewed) && card.awaitingOwnUpdate) syncDraftFields(card, draft);
        else if (changed) card.stale = true;
      }
      card.latest = draft;
      card.title.textContent = draft.intent || 'Shadow draft';
      card.state.textContent = (({pending:'Needs review', approved_for_rehearsal:'approved for rehearsal', rejected:'Rejected'})[draft.status] || fieldValue(draft.status || 'pending').replaceAll('_', ' ')) + ' · rehearsal only' + (draft.needsApproval ? ' · would require approval' : '');
      card.summary.textContent = fieldValue(draft.summary);
      card.previewTarget.textContent = fieldValue(draft.target); card.previewBody.textContent = fieldValue(draft.body);
      card.source.textContent = draft.sourceText ? 'Source: ' + draft.sourceText : ''; card.source.hidden = !draft.sourceText;
      card.clarification.textContent = draft.clarification ? 'Clarification: ' + draft.clarification : ''; card.clarification.hidden = !draft.clarification;
      card.plan.textContent = draft.plan && draft.plan.operation ? 'Planned operation: ' + draft.plan.operation
        : draft.plan && draft.plan.reason ? 'No automatic operation: ' + draft.plan.reason : '';
      if (card.article.parentNode !== ui.drafts) ui.drafts.append(card.article);
    }
    for (const [key, card] of draftCards) if (!keys.has(key)) { card.article.remove(); draftCards.delete(key); }
    if (!drafts.length) ui.drafts.replaceChildren(node('p', 'empty', 'No drafts yet.'));
    for (const button of document.querySelectorAll('[data-draft-filter]')) { const status = button.dataset.draftFilter; const name = {pending:'Needs review',approved_for_rehearsal:'Approved',rejected:'Rejected'}[status]; button.textContent = name + ' · ' + drafts.filter(item => item.status === status).length; button.setAttribute('aria-pressed', String(status === draftFilter)); }
    updateDraftControls();
  }
  for (const button of document.querySelectorAll('[data-draft-filter]')) button.addEventListener('click', () => { draftFilter = button.dataset.draftFilter; renderDrafts(snapshot?.session); });
  function providerName() { return ({managed:'Sivants',recall:'Recall',vexa:'Vexa'})[snapshot?.configured?.provider] || 'Vexa'; }
  function managedEnabled() { return snapshot?.capabilities?.managedMeeting === true; }
  function managedSelected() { return snapshot?.service === 'managed'; }
  function toolDeclared(name) { return Array.isArray(snapshot?.capabilities?.tools) && snapshot.capabilities.tools.includes(name); }
  function declaredAction(name) {
    const action = snapshot?.capabilities?.toolActions?.[name];
    return action && typeof action.tool === 'string' && toolDeclared(action.tool) && action.args && typeof action.args === 'object' && !Array.isArray(action.args) ? action : null;
  }
  function detectPlatform(value) {
    if (!value.trim()) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) return { id: 'unknown', name: 'Unknown link' };
      const host = url.hostname.toLowerCase();
      if (host === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:\/|$)/i.test(url.pathname)) return { id: 'meet', name: 'Google Meet' };
      if ((host === 'zoom.us' || host.endsWith('.zoom.us')) && /^\/(j|my|w)\//i.test(url.pathname)) return { id: 'zoom', name: 'Zoom' };
      if (['teams.microsoft.com', 'teams.live.com'].includes(host) && url.pathname !== '/') return { id: 'teams', name: 'Microsoft Teams' };
    } catch {}
    return { id: 'unknown', name: 'Unknown link' };
  }
  function platformStatus(platform) {
    if (!platform || platform.id === 'unknown') return { available: false, message: 'Use a Google Meet, Zoom, or Teams meeting link.' };
    const reported = snapshot?.platforms?.[platform.id];
    if (reported && typeof reported.available === 'boolean') return reported;
    // Compatibility with installed own-provider runtimes before the additive status map.
    const available = platform.id === 'meet' || platform.id === 'teams' && providerName() === 'Recall';
    return { available, message: available ? platform.name : platform.name + ' is not available with your current provider.' };
  }
  function spentNow(status = snapshot) {
    const spend = status?.entitlement?.spend || {};
    if (Number.isFinite(spend.spentNow) && spend.spentNow >= 0) return spend.spentNow;
    const receipt = status?.session?.usage || {};
    // Period total is authoritative. Current meeting is a lower bound, never an added charge.
    const values = [spend.spentThisPeriod, receipt.creditsCharged].filter(value => Number.isFinite(value) && value >= 0);
    return values.length ? Math.max(...values) : NaN;
  }
  function managedAiAvailable(status = snapshot) {
    if (status?.capabilities?.managedAi !== true || !status?.entitlement || status.serviceAvailable !== true || status.account?.signedIn !== true) return false;
    const entitlement = status.entitlement, ai = entitlement.ai;
    if (!ai) return false;
    if (ai.pricing === 'included') return true;
    return status.capabilities.creditSpending === true && ai.pricing === 'credits' && typeof ai.priceMessage === 'string' && !!ai.priceMessage.trim() &&
      Number.isFinite(ai.minimumToStart) && ai.minimumToStart > 0 && entitlement.spend?.authorized === true &&
      Number.isFinite(entitlement.spend.limit) && entitlement.spend.limit - spentNow(status) >= ai.minimumToStart &&
      Number.isFinite(entitlement.creditBalance) && entitlement.creditBalance >= ai.minimumToStart;
  }
  function modelAvailable(status = snapshot) {
    if (status?.aiSource === 'managed') return managedAiAvailable(status);
    const cfg = status?.configured || {};
    return (cfg.decisionEngine || ui['engine-choice'].value) === 'jev' ? !!(cfg.hasJevApiKey || cfg.hasJevKey) : !!cfg.hasOpenAiKey;
  }
  function managedJoinReason() {
    if (!managedSelected()) return null;
    if (!managedEnabled()) return snapshot?.serviceMessage || 'Managed capture is unavailable. Select your own provider explicitly to continue.';
    if (!toolDeclared('apollo_live_join')) return 'Managed joining is unavailable in this build.';
    if (snapshot.account?.signedIn !== true) return 'Sign into Sivants to use managed meetings.';
    if (snapshot.serviceAvailable !== true) return snapshot.serviceMessage || 'Sivants meeting service is unavailable.';
    const e = snapshot.entitlement;
    if (!e) return snapshot.entitlementError || 'Usage and balance are unavailable.';
    if (e.subscriptionActive !== true) return e.message || 'Your subscription is inactive.';
    if (e.joinAllowed === false) return e.message || 'This meeting is not covered.';
    if (e.scope === 'capture' && e.joinAllowed === true) return null;
    if (!Number.isFinite(e.includedMinutes) || !Number.isFinite(e.usedMinutes) || e.includedMinutes < 0 || e.usedMinutes < 0) return 'Included meeting usage is unavailable.';
    if (e.includedMinutes > e.usedMinutes) return null;
    if (snapshot.capabilities.creditSpending !== true) return 'Included time is used up. Credit spending is not available.';
    if (e.spend?.authorized !== true) return 'Included time is used up. Credit spending is off.';
    if (!Number.isFinite(e.minimumToStart) || e.minimumToStart <= 0 || !e.meetingRate?.display) return e.message || 'Meeting pricing is unavailable.';
    if (!Number.isFinite(e.creditBalance) || e.creditBalance < e.minimumToStart) return 'Credit balance is too low to start this meeting.';
    if (!Number.isFinite(spentNow())) return 'Actual capture charges are unavailable.';
    if (!Number.isFinite(e.spend.limit) || e.spend.limit - spentNow() < e.minimumToStart) return 'Apollo capture spending limit has too little room to start this meeting.';
    return null;
  }
  function joinReason() {
    if (!snapshot || !statusFresh || !online()) return 'Waiting for a fresh online status.';
    if (snapshot.session && !inactive(snapshot.session)) return 'Stop the current meeting before joining another meeting.';
    if (snapshot.session?.endSummary?.status === 'pending') return 'Saving the previous meeting summary…';
    const platform = detectPlatform(ui['meeting-url'].value);
    if (!platform) return 'Paste a meeting link.';
    const availability = platformStatus(platform);
    if (!availability.available) return availability.message || platform.name + ' is not available yet.';
    const managedReason = managedJoinReason();
    if (managedReason) return managedReason;
    if (!managedSelected()) {
      const cfg = snapshot.configured || {};
      const ready = providerName() === 'Recall' ? cfg.hasRecallApiKey && cfg.recallBaseUrl && cfg.hasRecallWebhookSecret && cfg.publicBaseUrl : cfg.hasApiKey && cfg.baseUrl;
      if (!ready) return 'Finish your provider setup in Settings to join.';
    }
    if ($('assistant-consent').checked && !assistantAvailable()) return 'Private Apollo assistance is unavailable. Turn off the option to join.';
    if ($('assistant-consent').checked && $('assistant-project').value) {
      if (!projectContextAvailable() || !assistantProjects().some(project => project.slug === $('assistant-project').value)) return 'Project knowledge is unavailable. Select Transcript and goal only to join.';
      if (!$('assistant-project-consent').checked) return 'Confirm private project knowledge permission, or select Transcript and goal only to join.';
    }

    return null;
  }
  function coverageSummary() {
    if (!managedSelected()) return 'Meeting time billed by ' + providerName() + ' to your own account. Not covered by Sivants.';
    const reason = managedJoinReason();
    if (reason) return reason;
    const e = snapshot.entitlement;
    if (snapshot.capture?.paid_capture_configured === false) return Math.max(0, e.includedMinutes - e.usedMinutes) + ' included minutes remain. Credit continuation is unavailable until the service is configured.';
    if (e.spend?.authorized === false) return Math.max(0, e.includedMinutes - e.usedMinutes) + ' included minutes remain. Credit continuation is off; capture stops when included time runs out.';
    return e.coverageMessage || (e.includedMinutes > e.usedMinutes ? (e.includedMinutes - e.usedMinutes) + ' included minutes left this month.' : 'Using credits · ' + (e.meetingRate?.display || 'server-authorized capture rate') + ' · within your Apollo spending limit.');
  }
  function renderReceipt(session) {
    const receipt = session?.receipt;
    $('receipt-card').hidden = !receipt && !inactive(session);
    const container = $('receipt'); container.replaceChildren();
    $('receipt-state').textContent = receipt ? receipt.final === true ? 'Final' : 'Pending' : '';
    const row = (label, value) => { if (value !== undefined && value !== null) container.append(node('span', '', label), node('strong', '', value)); };
    if (!managedSelected()) row('Meeting billing', 'By ' + providerName() + ' · not covered by Sivants');
    if (!receipt) return;
    const duration = seconds => Number.isFinite(seconds) ? Math.floor(seconds / 60) + ' min ' + Math.floor(seconds % 60) + ' sec' : undefined;
    row('Meeting length', duration(receipt.durationSec)); row('Included time', duration(receipt.includedSec));
    row('Meeting credits', receipt.meetingCredits); if (receipt.uncoveredSec > 0) row('Not covered', duration(receipt.uncoveredSec));
    row('AI processing', receipt.aiCredits ?? (session?.modelEnabled ? snapshot.aiSource === 'managed' ? snapshot.entitlement?.ai?.priceMessage : 'Billed to your own AI key' : 'Off'));
    const e = snapshot.entitlement;
    if (managedSelected() && e) {
      if (Number.isFinite(e.includedMinutes) && Number.isFinite(e.usedMinutes)) row('Included time left', Math.max(0, e.includedMinutes - e.usedMinutes) + ' minutes');
      row('Credit balance', e.creditBalance);
    }
  }
  function renderDesign(status) {
    const session = status.session, cfg = status.configured || {}, active = !!session && !inactive(session);
    const credentials = providerName() === 'Recall' ? !!cfg.hasRecallApiKey : !!cfg.hasApiKey;
    const provider = session?.providerStatus;
    const verified = provider && provider.state === 'transcribing' || session?.status === 'transcribing';
    const failed = session?.status === 'join_failed';
    $('service-name').textContent = managedSelected() ? 'Managed by Sivants' : 'Your ' + providerName();
    indicator($('service-credentials'), managedSelected() ? status.account?.signedIn ? 'Signed in' : 'Signed out' : credentials ? 'Saved' : 'Not saved', 'key');
    indicator($('service-verification'), failed ? 'Join failed · ' + (session.error || 'See recovery') : verified ? 'Transcript received' : 'Not tested yet', failed ? 'warning' : verified ? 'check' : 'circle');
    $('credential-state').textContent = credentials ? 'Saved' : 'Not saved';
    $('verification-state').textContent = $('service-verification').textContent;
    $('service-billing').textContent = managedSelected() ? 'Included time, then credits if authorized' : 'By your provider · not Sivants';
    billingCallout($('own-billing'), 'Billed by ' + providerName() + ' to your own account.', ' Not covered by Sivants.');
    $('idle-status').hidden = active;
    $('meeting-summary').hidden = !active;
    $('meeting-consent-state').textContent = session?.consentConfirmed === true ? 'Confirmed before joining' : 'Required before joining';
    $('meeting-ai-state').textContent = session?.modelEnabled ? 'On · consent for this meeting' : 'Off';
    $('meeting-service-state').textContent = managedSelected() ? 'Managed by Sivants' : 'Your ' + providerName();
    $('meeting-retention-state').textContent = ui.retention.textContent;
    $('session-card').hidden = !active;
    $('join-card').hidden = active && !failed;
    $('data-card').hidden = !session && !status.error;
    $('transcript-card').hidden = !active;
    ui.kill.textContent = session?.status === 'joining' || session?.status === 'waiting_for_transcript' ? 'Cancel join' : session && hostRecoveryStates.has(session.status) ? 'Retry stop' : 'Stop Apollo';
    $('mobile-stop').textContent = ui.kill.textContent;
    $('mobile-stop-bar').hidden = !active;
    $('join-progress').hidden = !session || !['joining', 'waiting_for_transcript'].includes(session.status);
    $('step-request').dataset.complete = String(!!session);
    $('step-admission').dataset.complete = String(session?.providerStatus?.admission === 'admitted' || session?.status === 'transcribing');
    $('step-transcript').dataset.complete = String(!!session?.segments?.length);
    const platform = detectPlatform(session?.meetingUrl || '');
    $('removed-copy').textContent = 'I have removed Apollo from ' + (platform && platform.id !== 'unknown' ? platform.name : 'the meeting') + ' and confirmed it is no longer present';
    const pending = (session?.drafts || []).filter(draft => draft.status === 'pending').length;
    $('pending-review-callout').hidden = !pending || !session;
    $('pending-review-copy').textContent = pending + (pending === 1 ? ' draft needs review' : ' drafts need review');
    $('review-count').textContent = pending; $('review-count').hidden = !pending;
    document.querySelector('.review-support').hidden = !session || !(session.drafts || []).length;
    $('review-summary').textContent = pending ? pending + (pending === 1 ? ' draft needs review.' : ' drafts need review.') : 'No drafts waiting for review.';
    $('review-preview').replaceChildren();
    for (const draft of (session?.drafts || []).filter(item => item.status === 'pending').slice(0, 4)) {
      const button = node('button', 'review-preview-row'); button.type = 'button';
      button.append(node('strong', '', draft.summary || draft.intent || 'Draft to review'), node('span', 'hint', draft.target || 'Needs review'));
      button.addEventListener('click', () => { draftFilter = 'pending'; renderDrafts(snapshot?.session); selectTab('review'); const card = draftCards.get(session.id + ':' + draft.id); if (card) { card.article.scrollIntoView?.({block:'nearest'}); card.edit.focus(); } });
      $('review-preview').append(button);
    }
    $('setup-badge').hidden = credentials || managedSelected();
    if (managedSelected()) billingCallout($('meeting-coverage'), 'Sivants meeting coverage.', ' ' + coverageSummary());
    else billingCallout($('meeting-coverage'), 'Meeting time billed by ' + providerName() + ' to your own account.', ' Not covered by Sivants.');
    ui['model-consent'].parentElement.querySelector('span').textContent = status.aiSource === 'managed'
      ? 'Use AI to suggest drafts · optional · this meeting only · ' + (status.entitlement?.ai?.priceMessage || 'Sivants AI unavailable until pricing is defined.')
      : 'Use AI to suggest drafts · optional · this meeting only · recent transcript is sent to ' + (cfg.decisionEngine === 'jev' ? 'Jev' : 'OpenAI') + ' with your own key, billed by them.';
    ui['model-consent'].disabled = status.aiSource === 'managed' && !managedAiAvailable();
    ui['semantic-consent'].parentElement.querySelector('span').textContent = status.aiSource === 'managed'
      ? 'Send retained meeting text to Sivants AI for a summary · ' + (status.entitlement?.ai?.priceMessage || 'Unavailable until pricing is defined.')
      : 'Send retained meeting text to your AI provider for a summary. Billed to your own key.';
    $('managed-plan').hidden = !managedEnabled();
    const e = status.entitlement;
    $('managed-account').textContent = status.account?.signedIn ? status.account.email || 'Signed into Sivants' : 'Sivants · signed out';
    $('managed-entitlement').replaceChildren();
    if (managedEnabled()) {
      if (e && (!Number.isFinite(e.includedMinutes) || !Number.isFinite(e.usedMinutes) || e.includedMinutes < 0 || e.usedMinutes < 0)) $('managed-entitlement').append(node('p', 'hint', 'Included meeting usage unavailable.'));
      if (!e) $('managed-entitlement').append(node('p', 'hint', status.entitlementError || 'Usage and balance unavailable.'));
      else {
        if (Number.isFinite(e.includedMinutes) && Number.isFinite(e.usedMinutes) && e.includedMinutes >= 0 && e.usedMinutes >= 0) {
          const remaining = Math.max(0, e.includedMinutes - e.usedMinutes); const meter = node('progress', 'included-meter usage-meter'); meter.max = Math.max(1, e.includedMinutes); meter.value = Math.min(meter.max, remaining); meter.setAttribute('aria-label', 'Included meeting minutes remaining');
          $('managed-entitlement').append(node('p', '', remaining + ' of ' + e.includedMinutes + ' included minutes left this month'), meter);
        }
        if (e.renewsAt) $('managed-entitlement').append(node('p', 'hint', 'Renews ' + fieldValue(e.renewsAt)));
        if (Number.isFinite(e.creditBalance)) $('managed-entitlement').append(node('p', 'hint', e.creditBalance + ' credits available'));
        if (e.meetingRate?.display) $('managed-entitlement').append(node('p', 'hint', (e.meetingRate?.display || 'server-authorized capture rate')));
      }
    }
    $('credit-controls').hidden = !(managedEnabled() && status.serviceAvailable === true && status.account?.signedIn === true && status.capabilities.creditSpending === true && toolDeclared('apollo_live_set_spend') && typeof e?.spend?.authorized === 'boolean' && Number.isFinite(e.spend.limit) && e.spend.limit >= 0 && Number.isFinite(spentNow()));
    if (e?.spend && !$('credit-authorized').dataset.edited) $('credit-authorized').checked = e.spend.authorized === true;
    if (e?.spend && !$('credit-limit').dataset.edited && document.activeElement !== $('credit-limit')) $('credit-limit').value = Number.isFinite(e.spend.limit) ? e.spend.limit : '';
    $('credit-used').textContent = Number.isFinite(spentNow()) ? spentNow() + ' credits used this month (reported Apollo total). Capture-only period accounting unavailable.' : 'Capture charges unavailable.';
    $('add-credits').hidden = !declaredAction('addCredits');
    const usage = session?.usage, uncovered = usage?.coverage === 'uncovered';
    $('meeting-attention').hidden = !uncovered && !failed && !session?.status?.includes('unconfirmed');
    $('live-usage').hidden = !usage?.coverage;
    $('live-usage').textContent = usage?.coverage === 'credits' ? 'Using Sivants credits · ' + (usage.creditsCharged ?? 'Amount pending') + ' so far' : usage?.coverage === 'included' ? 'Using included meeting time' : uncovered ? 'Not covered' : '';
    $('coverage-warning').hidden = !uncovered && !session?.captureNotice; $('coverage-warning').replaceChildren();
    if (session?.captureNotice) $('coverage-warning').append(node('p', '', session.captureNotice));
    if (uncovered) {
      const reasons = { included_exhausted:'Included time is used up.', balance_exhausted:'Credit balance is used up.', limit_reached:'Apollo spending limit reached.' };
      $('coverage-warning').append(node('strong', '', reasons[usage.uncoveredReason] || 'This meeting is not covered.'));
      if (usage.policy?.message) $('coverage-warning').append(node('p', '', usage.policy.message));
      if (usage.policy?.actionAt) $('coverage-warning').append(node('p', 'hint', usage.policy.actionAt));
      const controls = node('div', 'tool-row');
      if (!$('credit-controls').hidden) {
        const change = node('button', 'button secondary', 'Change credit settings'); change.type = 'button';
        change.addEventListener('click', () => { selectTab('meeting'); $('credit-controls').scrollIntoView?.({block:'nearest'}); $('credit-limit').focus(); }); controls.append(change);
      }
      const stop = node('button', 'button danger', 'Stop Apollo now'); stop.type = 'button'; stop.id = 'coverage-stop'; stop.disabled = ui.kill.disabled; stop.addEventListener('click', () => ui.kill.click()); controls.append(stop);
      $('coverage-warning').append(controls);
    }
    renderReceipt(session);
    // Config contains only public fields, but raw diagnostics must never expose unknown future secrets.
    $('raw-status').textContent = JSON.stringify({ mode:status.mode, phase:status.phase, provider:cfg.provider, service:status.service, platforms:status.platforms, release:status.release, session:session && { id:session.id, status:session.status, providerStatus:session.providerStatus, error:session.error } }, null, 2);
  }
  function selectedAssistant(status = snapshot) {
    const route = status?.session?.assistant?.agentRoute || status?.session?.assistant?.agent || $('assistant-agent').value || 'sivants';
    if (status?.assistant?.agent === route || route === 'sivants' && !status?.assistant?.agent) return status?.assistant;
    return status?.assistant?.routes?.find(item => item.agent === route) || { available: false,
      unavailableReason: 'The selected account route is unavailable on this host. No fallback will be used.' };
  }
  function assistantAvailable(status = snapshot) {
    const selected = selectedAssistant(status);
    return selected?.available === true && status?.capabilities?.privateAssistant === true &&
      selected.accountReady !== false && selected.allowance?.blocked !== true && (!status.session || inactive(status.session) || !status.session.assistant?.failureCode) &&
      ['apollo_live_assistant_message', 'apollo_live_assistant_suggestions'].every(tool => status.capabilities.tools?.includes(tool));
  }
  function assistantActive(status = snapshot) {
    return assistantAvailable(status) && status?.session?.assistant?.enabled === true &&
      ['waiting_for_transcript', 'transcribing', 'degraded'].includes(status.session.status);
  }
  function projectContextAvailable(status = snapshot) {
    return assistantAvailable(status) && status?.assistant?.projectContextAvailable === true && status?.capabilities?.privateProjectContext === true;
  }
  function assistantProjects(status = snapshot) {
    return (Array.isArray(status?.assistant?.projects) ? status.assistant.projects : []).filter(project => typeof project.slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(project.slug));
  }
  function proposalCurrent(status, message) {
    return assistantActive(status) && message?.role === 'assistant' && message.status === 'complete' && !message.retracted &&
      message.proposal?.operation === 'queue.create' && !message.preparedDraftId && status?.capabilities?.tools?.includes('apollo_live_assistant_prepare_action');
  }
  async function prepareAssistantAction(message) {
    if (busy || assistantBusy || !statusFresh || !online() || !proposalCurrent(snapshot, message)) return;
    const sessionId = snapshot.session.id, signature = JSON.stringify(message.proposal);
    assistantBusy = true; assistantError = ''; renderAssistant();
    try {
      const fresh = await call('apollo_live_status', {});
      const current = fresh.session?.assistant?.messages?.find(item => item.id === message.id);
      snapshot = fresh;
      if (fresh.session?.id !== sessionId || !proposalCurrent(fresh, current) || JSON.stringify(current.proposal) !== signature) throw new Error('Proposal or meeting changed. Refresh before preparing it.');
      await call('apollo_live_assistant_prepare_action', { sessionId, messageId: current.id });
      await refresh(true);
      draftFilter = 'pending'; renderDrafts(snapshot?.session); selectTab('review');
      show('Draft prepared for review. Nothing has been queued or completed.', 'info');
    } catch (error) { assistantError = 'Draft not prepared: ' + messageOf(error); }
    finally { assistantBusy = false; assistantSignature = ''; updateControls(); }
  }
  function renderAssistant() {
    renderCodexChat();
    const session = snapshot?.session, assistant = session?.assistant;
    const choiceRoot = $('live-service-choices');
    if (choiceRoot && window.ApolloLiveAllowanceUI) {
      if (!choiceRoot._allowanceControls) choiceRoot.replaceChildren();
      window.ApolloLiveAllowanceUI.render(choiceRoot, snapshot, { fresh: statusFresh && online(), busy,
        changeAssistant: agent => { $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; $('assistant-project-consent').checked = false; mutate('apollo_live_assistant_select', { agent }, 'Checking selected assistant…', 'Assistant provider saved.'); },
        changeCapture: provider => { ui.consent.checked = false; mutate('apollo_live_configure', { provider }, 'Saving capture provider…', 'Capture provider saved.'); },
        changeModel: assistantModel => { $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; delete $('assistant-model').dataset.edited; mutate('apollo_live_configure', { assistantAgent: 'codex', assistantModel }, 'Checking Codex model…', 'Codex model saved.'); },
        check: () => mutate('apollo_live_assistant_check', {}, 'Checking assistant connection…', 'Assistant connection checked.') });
    }
    liveButton.hidden = !liveAvailable || !assistant;
    liveButton.disabled = !statusFresh || busy;
    const meetingLocked = !!session && !inactive(session);
    const agentSelect = $('assistant-agent'), modelInput = $('assistant-model');
    if (choiceRoot && window.ApolloLiveAllowanceUI) { agentSelect.hidden = true; document.querySelector('label[for="assistant-agent"]').hidden = true; }
    if (!agentSelect.dataset.edited) agentSelect.value = snapshot?.configured?.assistantAgent || 'sivants';
    if (!modelInput.dataset.edited) modelInput.value = snapshot?.configured?.assistantModel || '';
    agentSelect.disabled = modelInput.disabled = $('assistant-save-agent').disabled = !!session || busy || !statusFresh;
    modelInput.hidden = agentSelect.value !== 'codex';
    document.querySelector('label[for="assistant-model"]').hidden = modelInput.hidden;
    if (choiceRoot && window.ApolloLiveAllowanceUI) { modelInput.hidden = true; document.querySelector('label[for="assistant-model"]').hidden = true; $('assistant-save-agent').hidden = true; }
    const modelCatalog = JSON.stringify(snapshot?.assistant?.models || []);
    if ($('assistant-models').dataset.catalog !== modelCatalog) {
      $('assistant-models').dataset.catalog = modelCatalog;
      $('assistant-models').replaceChildren(...(snapshot?.assistant?.models || []).map(model => {
        const option = node('option', '', model.label || model.id); option.value = model.id; return option;
      }));
    }
    $('assistant-account-details').textContent = agentSelect.value === 'codex'
      ? 'Sign in with ChatGPT in Codex on this computer. Catalog entries do not guarantee model access; a completed turn verifies access for that request. ' + (snapshot?.assistant?.memoryLabel || 'ChatGPT memory and Projects are not inherited.') : '';
    const selected = selectedAssistant();
    for (const option of agentSelect.options) option.disabled = option.value === 'claude-subscription' || ['claude-api', 'grok-build'].includes(option.value) && !snapshot?.assistant?.routes?.some(route => route.agent === option.value && route.available);
    if (assistant?.agentRoute || assistant?.agent) agentSelect.value = assistant.agentRoute || assistant.agent;
    $('assistant-consent').disabled = meetingLocked || busy || !statusFresh || !assistantAvailable() && !$('assistant-consent').checked;
    $('assistant-consent-copy').textContent = selected?.agent === 'codex-chat' ? 'Send this meeting to my saved Codex chat for suggestions, questions, and a closing summary. Uses that chat’s model and limits.' : 'Let Apollo help privately with suggestions, questions, and a closing summary.' + (selected?.agent !== 'sivants' && selected?.billingLabel ? ' ' + selected.billingLabel : ' Uses your Apollo allowance.');
    $('assistant-availability').textContent = assistantAvailable() ? selected?.agent === 'codex-chat' ? 'Replies appear in Codex. Orbit keeps the transcript.' : 'Join with private Apollo assistance to chat during the meeting.' : selected?.unavailableReason || 'Private Apollo assistance is unavailable in this build.';
    const projects = assistantProjects(), projectSelect = $('assistant-project'), selectedProject = projectSelect.value;
    const catalog = JSON.stringify(projects);
    if (projectSelect.dataset.catalog !== catalog) {
      projectSelect.dataset.catalog = catalog;
      projectSelect.replaceChildren(node('option', '', 'Transcript and goal only')); projectSelect.firstElementChild.value = '';
      for (const project of projects) { const option = node('option', '', project.name || project.slug); option.value = project.slug; projectSelect.append(option); }
      if (projects.some(project => project.slug === selectedProject)) projectSelect.value = selectedProject;
      else $('assistant-project-consent').checked = false;
    }
    $('assistant-goal').disabled = meetingLocked || busy || !statusFresh || !assistantAvailable();
    projectSelect.disabled = meetingLocked || busy || !statusFresh || !projectContextAvailable() && !projectSelect.value;
    for (const option of projectSelect.options) option.disabled = !!option.value && !projectContextAvailable();
    $('assistant-project-consent').disabled = meetingLocked || busy || !statusFresh || !projectContextAvailable() || !projectSelect.value || !$('assistant-consent').checked;
    $('assistant-project-availability').textContent = projectContextAvailable() ? 'Choose a project and give separate consent to use its knowledge privately.' : 'Project knowledge is unavailable on this host. Private chat can use the transcript and goal.';
    const card = $('assistant-card'); card.hidden = !session || !assistant || inactive(session);
    const support = document.querySelector('#view-meeting .support-column'), anchor = window.innerWidth <= 900 ? $('session-card') : null;
    if (anchor && card.previousElementSibling !== anchor) anchor.after(card);
    else if (!anchor && support && support.firstElementChild !== card) support.prepend(card);
    $('transcript-card').classList.toggle('assistant-secondary', !card.hidden);
    $('assistant-context').textContent = [selected?.provider, assistant?.model || selected?.model, selected?.billingLabel, 'Consumer chat memories are not inherited.'].filter(Boolean).join(' · ');
    $('assistant-scope').textContent = [assistant?.goal ? 'Goal: ' + assistant.goal : 'No specific goal set.', assistant?.project ? 'Project: ' + (projects.find(item => item.slug === assistant.project)?.name || assistant.project) + ' · private project research' : 'Scope: meeting transcript and goal only'].join(' · ');
    let research = $('assistant-research');
    if (!research) {
      research = node('div', 'assistant-research hint'); research.id = 'assistant-research';
      research.setAttribute('role', 'status'); research.setAttribute('aria-live', 'polite');
      $('assistant-card').insertBefore(research, $('assistant-messages'));
    }
    research.replaceChildren();
    const toolStates = { searching: 'Reading', ok: 'Read complete', empty: 'No matching evidence', denied: 'Access denied', unavailable: 'Research unavailable', cancelled: 'Research cancelled' };
    for (const activity of assistant?.activity || []) research.append(node('p', '',
      (toolStates[activity.status] || 'Research') + ': ' + (activity.name || 'Project knowledge') + ' · ' + (activity.query || '')));
    if (assistant?.receiving) research.append(node('p', '', 'Receiving Apollo’s reply…'));
    const messages = Array.isArray(assistant?.messages) ? assistant.messages : [], signature = JSON.stringify([session?.id, messages, session?.status, assistantBusy, busy, statusFresh, online(), snapshot?.capabilities]);
    if (signature !== assistantSignature) {
      assistantSignature = signature;
      const feed = $('assistant-messages'), nearEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
      feed.replaceChildren();
      for (const message of messages) {
        const row = node('article', 'assistant-message assistant-' + (message.role === 'user' ? 'user' : 'reply'));
        row.setAttribute('aria-label', message.role === 'user' ? 'You' : 'Apollo');
        row.append(node('strong', 'assistant-speaker', message.role === 'user' ? 'You' : 'Apollo'), node('p', '', message.text || ''));
        if (message.kind === 'suggestion' || message.kind === 'question') row.append(node('span', 'small-state', message.kind === 'question' ? 'Question' : 'Suggestion'));
        if (message.topicKey && message.role === 'assistant') {
          const dismiss = node('button', 'link-button', 'Dismiss topic'); dismiss.type = 'button';
          dismiss.disabled = !assistantActive() || busy || assistantBusy || !statusFresh || !online();
          dismiss.addEventListener('click', () => assistantRequest('apollo_live_assistant_suggestions', { dismissTopic: message.topicKey }));
          row.append(dismiss);
        }
        const retracted = message.role === 'assistant' && (message.retracted === true || message.status === 'transcript-corrected' || message.status === 'superseded');
        row.classList.toggle('assistant-retracted', retracted);
        const messageStates = { queued:'Queued', processing:'Apollo is responding', complete:'Answered', cancelled:'Cancelled', 'not-sent':'Not sent', 'response-unknown':'Reply unconfirmed', interrupted:'Reply interrupted', failed:'Failed' };
        if (retracted) row.append(node('p', 'assistant-message-state', 'Withdrawn · transcript corrected. This advice is no longer current.'));
        else if (message.role === 'user' && message.status === 'transcript-corrected') row.append(node('span', 'assistant-message-state', 'Reply interrupted · transcript changed. Send a new message to ask again.'));
        else if (messageStates[message.status] && (message.status !== 'complete' || message.role === 'user')) row.append(node('span', 'assistant-message-state', messageStates[message.status]));
        if (Array.isArray(message.lookups)) for (const lookup of message.lookups) {
          const states = {ok:'Lookup complete',denied:'Access denied',unavailable:'Lookup unavailable',pending:'Looking up',searching:'Looking up',processing:'Looking up',complete:'Lookup complete',completed:'Lookup complete',failed:'Lookup unavailable',empty:'No matching knowledge'};
          row.append(node('p', 'assistant-lookup hint', (states[lookup.status] || 'Knowledge lookup') + ': ' + (lookup.query || '') + (lookup.sourceIds?.length ? ' · ' + lookup.sourceIds.length + ' sources' : '')));
        }
        if (Array.isArray(message.knowledgeSources)) for (const source of message.knowledgeSources) {
          if (typeof source.path !== 'string' || /^[a-z]:|^[/\\]|(?:^|[/\\])\.\.(?:[/\\]|$)|^[a-z]+:/i.test(source.path)) continue;
          const citation = node('details', 'assistant-citation'); citation.append(node('summary', '', source.path), node('p', 'hint', source.excerpt || ''));
          if (source.truncated) citation.append(node('p', 'hint', 'Excerpt shortened. Ask Apollo to read the relevant range.'));
          row.append(citation);
        }
        if (message.proposal?.operation === 'queue.create') {
          const proposal = node('section', 'assistant-proposal'); proposal.append(node('strong', '', message.proposal.title || 'Proposed task'), node('p', '', message.proposal.body || ''));
          if (message.preparedDraftId) {
            proposal.append(node('p', 'hint', 'Prepared for review'));
            const review = node('button', 'button secondary', 'Review draft'); review.type = 'button'; review.addEventListener('click', () => { draftFilter = 'pending'; renderDrafts(snapshot?.session); selectTab('review'); }); proposal.append(review);
          } else {
            const prepare = node('button', 'button secondary assistant-prepare', 'Prepare for review'); prepare.type = 'button'; prepare.disabled = retracted || busy || assistantBusy || !statusFresh || !online() || !proposalCurrent(snapshot, message); prepare.addEventListener('click', () => prepareAssistantAction(message)); proposal.append(prepare);
            proposal.append(node('p', 'hint', 'Creates a review draft. Queueing requires separate approval and release checks.'));
          }
          row.append(proposal);
        }
        feed.append(row);
      }
      if (nearEnd) feed.scrollTop = feed.scrollHeight;
    }
    $('assistant-state').textContent = assistantError || assistant?.error || (inactive(session) ? 'Meeting ended · private history is read-only.' : !assistant?.enabled ? 'Private assistance is off · history is read-only.' : assistantBusy ? 'Sending request to Apollo…' : !assistantAvailable() ? selected?.unavailableReason || 'Private Apollo assistance is unavailable.' : assistant?.pending ? 'Apollo is responding…' : assistant?.suggestionsEnabled === false ? 'Suggestions paused. You can still message Apollo.' : assistant?.quiet ? 'Quiet suggestions: consequential risks and useful research. Direct questions are always welcome.' : 'Apollo is listening. Routine observations collect in the private recap.');
    $('assistant-form').hidden = !assistant?.enabled || !session || inactive(session);
    $('assistant-input').disabled = !assistantActive();
    $('assistant-send').disabled = busy || assistantBusy || !statusFresh || !online() || !assistantActive() || !$('assistant-input').value.trim();
    $('assistant-suggestions').hidden = !assistant?.enabled || inactive(session);
    $('assistant-suggestions').disabled = busy || assistantBusy || !statusFresh || !online() || !assistantActive();
    $('assistant-suggestions').textContent = assistant?.suggestionsEnabled === false ? 'Resume suggestions' : 'Pause suggestions';
    $('assistant-quiet').hidden = $('assistant-suggestions').hidden;
    $('assistant-quiet').disabled = $('assistant-suggestions').disabled;
    $('assistant-quiet').textContent = assistant?.quiet ? 'Use selective suggestions' : 'Be quieter';
    $('assistant-quiet').setAttribute('aria-pressed', String(assistant?.quiet === true));
    const issues = $('assistant-issues'); issues.replaceChildren();
    for (const issue of assistant?.memory?.issues || []) {
      const section = node('section', 'assistant-issue'); section.append(node('strong', '', issue.title),
        node('p', 'hint', issue.status + ' · ' + issue.summary));
      if (issue.answer) section.append(node('p', 'hint', 'Apollo: ' + issue.answer));
      for (const event of issue.events || []) if (event.changeReason) section.append(node('p', 'hint', 'Changed: ' + event.changeReason));
      issues.append(section);
    }
    if (!issues.children.length) issues.append(node('p', 'hint', 'Routine observations, answers and decisions will collect here. Pausing suggestions keeps direct questions available.'));
  }
  async function assistantRequest(tool, settings = null) {
    const session = snapshot?.session, composition = $('assistant-input').value;
    if (busy || assistantBusy || !statusFresh || !online() || !assistantActive() || tool === 'apollo_live_assistant_message' && !composition.trim()) return;
    assistantBusy = true; assistantError = ''; renderAssistant();
    try {
      const fresh = await call('apollo_live_status', {});
      if (fresh.session?.id !== session.id || !assistantActive(fresh)) throw new Error('Meeting or private assistant availability changed.');
      snapshot = fresh;
      let args = { sessionId: session.id, enabled: fresh.session.assistant.suggestionsEnabled === false };
      if (settings) args = { sessionId: session.id, enabled: fresh.session.assistant.suggestionsEnabled !== false,
        ...(settings.quiet !== undefined ? { quiet: fresh.session.assistant.quiet !== true } : {}),
        ...(settings.dismissTopic ? { dismissTopic: settings.dismissTopic } : {}) };
      if (tool === 'apollo_live_assistant_message') {
        if (!assistantRetry || assistantRetry.sessionId !== session.id || assistantRetry.text !== composition) assistantRetry = { sessionId: session.id, text: composition, clientMessageId: window.crypto.randomUUID() };
        args = assistantRetry;
      }
      await call(tool, args, 120000);
      if (tool === 'apollo_live_assistant_message') {
        if ($('assistant-input').value === composition) $('assistant-input').value = '';
        assistantRetry = null;
      }
      await refresh();
    } catch (error) { assistantError = 'Private assistant: ' + messageOf(error); }
    finally { assistantBusy = false; updateControls(); }
  }
  $('assistant-form').addEventListener('submit', event => { event.preventDefault(); assistantRequest('apollo_live_assistant_message'); });
  $('assistant-input').addEventListener('input', renderAssistant);
  $('assistant-consent').addEventListener('change', () => { $('assistant-consent').dataset.edited = 'true'; updateControls(); });
  $('assistant-goal').addEventListener('input', updateControls);
  $('assistant-project').addEventListener('change', () => { $('assistant-project-consent').checked = false; updateControls(); });
  $('assistant-project-consent').addEventListener('change', updateControls);
  $('assistant-suggestions').addEventListener('click', () => assistantRequest('apollo_live_assistant_suggestions'));
  $('assistant-quiet').addEventListener('click', () => assistantRequest('apollo_live_assistant_suggestions', { quiet: true }));
  window.addEventListener('resize', renderAssistant);
  function updateControls() {
    const session = snapshot && snapshot.session;
    const hasSession = !!session;
    const configured = snapshot && snapshot.configured || {};
    const engine = ui['engine-choice'].value;
    const hasEngineKey = engine === 'jev' ? !!(configured.hasJevApiKey || configured.hasJevKey) : !!configured.hasOpenAiKey;
    const reason = joinReason();
    ui.join.disabled = busy || !!reason;
    $('start-new').hidden = true;
    $('start-new').disabled = busy || !statusFresh || !online() || session?.endSummary?.status === 'pending';
    $('start-new').textContent = session?.endSummary?.status === 'pending' ? 'Preparing meeting summary…' : 'Start new meeting';
    $('join-reason').textContent = reason || '';
    $('join-assistant-summary').textContent = $('assistant-consent').checked
      ? 'Apollo assistance is on · private replies, suggestions and a closing summary.'
      : 'Transcription only · turn on private Apollo assistance in Options.';
    const selectedPlatform = detectPlatform(ui['meeting-url'].value), availablePlatform = platformStatus(selectedPlatform);
    $('platform-detection').textContent = selectedPlatform ? selectedPlatform.id === 'unknown' ? availablePlatform.message : availablePlatform.available ? selectedPlatform.name : availablePlatform.message : '';
    $('platform-detection').dataset.available = String(!selectedPlatform || availablePlatform.available);
    const settingsLocked = hasSession && !inactive(session);
    ui.configure.disabled = busy || !statusFresh || !online() || settingsLocked || ui['phase-choice'].selectedOptions[0]?.disabled;
    $('settings-lock').hidden = !settingsLocked;
    for (const button of document.querySelectorAll('[data-provider]')) button.disabled = ui.configure.disabled;
    for (const input of ui['configure-form'].querySelectorAll('input,select')) input.disabled = settingsLocked || busy || input.id === 'openai-key' && ui['clear-openai-key'].checked;
    ui.kill.disabled = busy || !online() || !hasSession || inactive(session);
    $('mobile-stop').disabled = ui.kill.disabled;
    if ($('coverage-stop')) $('coverage-stop').disabled = ui.kill.disabled;
    $('save-spend').disabled = busy || !online() || !statusFresh || $('credit-controls').hidden;
    $('credit-authorized').disabled = $('save-spend').disabled;
    $('credit-limit').disabled = $('save-spend').disabled;
    $('add-credits').disabled = busy || !online() || !statusFresh || !declaredAction('addCredits');
    ui['bind-host'].disabled = busy || !online() || !statusFresh || ui['host-binding'].hidden || !ui['verified-host'].value;
    ui['provider-delete-row'].hidden = !inactive(session);
    ui['provider-delete'].disabled = busy || !online() || !statusFresh || !inactive(session) || !ui['provider-delete-confirm'].checked;
    const hostRecovery = hasSession && hostRecoveryStates.has(session.status);
    ui['host-removal'].hidden = !hostRecovery;
    ui['mark-removed'].disabled = busy || !online() || !hostRecovery || !ui['removed-confirmation'].checked;
    ui.delete.disabled = busy || !online() || !(inactive(session) || (!hasSession && snapshot && snapshot.error));
    ui.export.disabled = busy || !hasSession;
    ui.recap.disabled = busy || !hasSession;
    ui['semantic-recap'].disabled = busy || !online() || !statusFresh || !hasSession || session.modelEnabled !== true || !ui['semantic-consent'].checked || snapshot?.aiSource === 'managed' && !modelAvailable();
    ui['semantic-download'].disabled = !semanticReport;
    ui.replay.disabled = busy;
    ui['import-evidence'].disabled = busy || !online() || !ui['evidence-file'].files?.length;
    ui['import-ics'].disabled = busy || !online() || !ui['ics-file'].files?.length;
    for (const {input, saved, flags} of secretCards.values()) {
      const providerMatches = !['api-key','recall-key','recall-webhook-secret'].includes(input.id) || (input.id === 'api-key' ? ui['provider-choice'].value === 'vexa' : ui['provider-choice'].value === 'recall');
      const engineMatches = !['openai-key','jev-key'].includes(input.id) || (input.id === 'openai-key' ? ui['engine-choice'].value === 'openai' : ui['engine-choice'].value === 'jev');
      const present = flags.some(flag => configured[flag] === true), visible = providerMatches && engineMatches;
      saved.hidden = !present || !visible || input.dataset.replacing === 'true';
      input.hidden = !visible || present && input.dataset.replacing !== 'true';
      document.querySelector('label[for="' + input.id + '"]').hidden = !visible;
      for (const button of saved.querySelectorAll('button')) button.disabled = ui.configure.disabled;
    }
    const jev = ui['engine-choice'].value === 'jev';
    ui['jev-url'].hidden = !jev; document.querySelector('label[for="jev-url"]').hidden = !jev;
    renderAssistant();
    updateDraftControls();
    updateCalendarControls();
  }
  function syncProviderControls() {
    ui['base-url'].required = ui['provider-choice'].value === 'vexa';
    ui['recall-url'].required = ui['provider-choice'].value === 'recall';
    const recall = ui['provider-choice'].value === 'recall';
    for (const id of ['base-url', 'api-key', 'recall-url', 'recall-key', 'public-base-url', 'recall-webhook-secret']) {
      const input = ui[id], visible = ['base-url','api-key'].includes(id) ? !recall : recall;
      input.hidden = !visible;
      const label = document.querySelector('label[for="' + id + '"]'); if (label) label.hidden = !visible;
    }
    ui['webhook-ingress'].hidden = !recall;
    $('recall-region').hidden = !recall; document.querySelector('label[for="recall-region"]').hidden = !recall;
    const region = $('recall-region'); const known = Array.from(region.options).some(option => option.value === ui['recall-url'].value); region.value = known && !region.dataset.custom ? ui['recall-url'].value : 'custom';
    ui['recall-url'].hidden = !recall || known && !region.dataset.custom; document.querySelector('label[for="recall-url"]').hidden = ui['recall-url'].hidden;
    for (const button of document.querySelectorAll('[data-provider]')) { button.setAttribute('aria-pressed', String(button.dataset.provider === ui['provider-choice'].value)); button.disabled = ui.configure.disabled; }
  }
  function setUntouched(id, value) {
    const input = ui[id];
    if (!input.dataset.edited && document.activeElement !== input) input.value = fieldValue(value);
  }
  function renderWebhookIngress() {
    const base = ui['public-base-url'].value.trim();
    if (!base) { ui['webhook-ingress'].textContent = 'Recall ingress: enter a public base URL. Keep its signature secret private.'; return; }
    try {
      const url = new URL(base);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid protocol');
      ui['webhook-ingress'].textContent = 'Recall ingress: ' + new URL('/api/plugins/orbit-apollo-live/webhooks/recall', url).href + ' · Keep its signature secret private.';
    } catch { ui['webhook-ingress'].textContent = 'Recall ingress: enter a valid public base URL.'; }
  }
  function render(status) {
    snapshot = status;
    const session = status.session || null;
    const saved = $('saved-meetings');
    saved.replaceChildren();
    for (const meeting of status.history || []) {
      const row = node('div', 'tool-row');
      const label = node('div', 'saved-meeting-label');
      const date = Number.isFinite(meeting.startedAtMs) ? meeting.startedAtMs : meeting.savedAtMs;
      label.append(node('strong', '', (Number.isFinite(date) ? (Number.isFinite(meeting.startedAtMs) ? 'Meeting · ' : 'Saved · ') + new Date(date).toLocaleString() : 'Date unavailable') + ' · ' + meeting.id.slice(0, 8)),
        node('div', 'hint', (meeting.meetingUrl || 'Saved meeting') + (Number.isFinite(meeting.segmentCount) ? ' · ' + meeting.segmentCount + ' segments' : '')));
      row.append(label);
      const exportButton = node('button', 'button secondary', 'Download transcript'); exportButton.type = 'button';
      exportButton.addEventListener('click', async () => {
        try { const data = await call('apollo_live_history', { id: meeting.id });
          if (typeof data.text !== 'string' || !data.filename) throw new Error('Readable transcript is unavailable. Refresh after Orbit loads the updated plugin.');
          download(data.text, 'text/plain;charset=utf-8', data.filename);
        } catch (error) { show(messageOf(error), 'error'); }
      });
      const removeButton = node('button', 'button quiet', 'Delete saved meeting'); removeButton.type = 'button';
      removeButton.addEventListener('click', () => mutate('apollo_live_history', { id: meeting.id, remove: true }, 'Deleting saved meeting…', 'Saved meeting deleted.'));
      const advanced = node('details', 'disclosure');
      advanced.append(node('summary', '', 'More'));
      const backup = node('button', 'button secondary', 'Private data (JSON)'); backup.type = 'button';
      backup.addEventListener('click', async () => {
        try { const data = await call('apollo_live_history', { id: meeting.id });
          download(JSON.stringify(data, null, 2), 'application/json', 'apollo-live-private-' + meeting.id + '.json');
        } catch (error) { show(messageOf(error), 'error'); }
      });
      advanced.append(backup, removeButton);
      row.append(exportButton, advanced); saved.append(row);
    }

    const configured = status.configured || {};
    if (!ui['host-speaker'].dataset.edited && !ui['host-speaker'].value.trim()) {
      ui['host-speaker'].value = configured.meetingDisplayName || '';
    }
    if (!$('assistant-consent').dataset.edited) $('assistant-consent').checked = configured.assistantDefaultEnabled === true;
    const sessionId = session && session.id;
    if (sessionId !== lastSessionId) {
      assistantRetry = null; assistantError = '';
      $('assistant-input').value = '';
      delete $('assistant-consent').dataset.edited;
      $('assistant-consent').checked = configured.assistantDefaultEnabled === true;
      ui['removed-confirmation'].checked = false;
      ui['model-consent'].checked = false;
      ui['semantic-consent'].checked = false;
      semanticReport = null;
      ui['semantic-result'].textContent = '';
      ui['provider-delete-confirm'].checked = false;
      lastSessionId = sessionId;
    }
    const hostConfirmed = session && session.status === 'stopped' && session.stopVerifiedBy === 'host';
    const state = hostConfirmed ? 'Removal confirmed by host' : label(session);
    ui['session-state'].textContent = state;
    ui['session-state'].dataset.state = session ? fieldValue(session.status) : 'inactive';
    ui['session-detail'].textContent = session ? (session.meetingUrl || 'Meeting URL unavailable') + (session.hostSpeakerId ? ' · Host speaker ID: ' + session.hostSpeakerId + (session.hostVerified ? ' (provider-verified participant)' : ' (unverified)') : '') + (hostConfirmed ? ' · Removal confirmed by host; provider verification unavailable.' : '') : 'No local meeting session.';
    ui['provider-limit'].textContent = configured.provider === 'managed' ? 'Sivants capture supports private Apollo assistance. Public speech and meeting actions are unavailable.' : configured.provider === 'recall'
      ? 'Recall may report an unknown audio source. Automatic read actions stay off for those segments; review them manually.'
      : 'Vexa does not verify speaker identity or audio source. Vexa meetings stay in shadow mode.';
    const provider = session && session.providerStatus;
    ui['provider-state'].textContent = provider && typeof provider === 'object'
      ? [provider.state, provider.admission && 'admission: ' + provider.admission, provider.termination && 'termination: ' + provider.termination].filter(Boolean).join(' · ') || 'Unknown'
      : fieldValue(provider || status.providerStatus || 'Unknown');
    ui.retention.textContent = (Number.isFinite(Number(status.retentionDays)) ? status.retentionDays : 30) + ' days';
    ui['connection-state'].textContent = fieldValue(configured.provider || 'vexa') + ' / ' + fieldValue(configured.decisionEngine || 'openai');
    ui['model-key-state'].textContent = configured.hasOpenAiKey || configured.hasJevApiKey || configured.hasJevKey ? 'Decision engine key saved' : 'Decision engine key not configured';
    if (!ui['provider-choice'].dataset.edited) ui['provider-choice'].value = configured.provider || 'vexa';
    if (!ui['engine-choice'].dataset.edited) ui['engine-choice'].value = configured.decisionEngine || 'openai';
    syncProviderControls();
    // Only initialize the saved URL while the field is untouched. Polling must not erase edits or focus.
    setUntouched('base-url', configured.baseUrl);
    setUntouched('recall-url', configured.recallBaseUrl);
    syncProviderControls();
    setUntouched('public-base-url', configured.publicBaseUrl);
    renderWebhookIngress();
    setUntouched('jev-url', configured.jevBaseUrl);
    setUntouched('monthly-budget', configured.monthlyBudgetUsd);
    setUntouched('input-price', configured.inputPricePerMillion);
    setUntouched('output-price', configured.outputPricePerMillion);
    if (!ui['voice-enabled'].dataset.edited) ui['voice-enabled'].checked = configured.voiceEnabled === true;
    if (!$('speak-in-meeting').dataset.edited) $('speak-in-meeting').checked = configured.speakInMeeting === true;
    const voice = status.publicVoice;
    $('public-voice-price').textContent = voice?.available
      ? voice.compute_credits_per_hour + ' credits/hour for voice connection, plus ' +
        voice.speech_credits_per_1000_characters + ' credits per 1,000 spoken characters and AI at cost + 12%. Separate from included capture and private Apollo. The capture limit covers connection charges; replies use available credits.'
      : 'Public voice is not configured on the service yet. Private Apollo remains available.';
    $('join-voice-notice').hidden = !configured.speakInMeeting;
    $('join-voice-notice').textContent = 'Public voice is on. Address Apollo to hear a reply in the meeting. Uses Sivants credits; change this in Settings.';
    $('mute-public-voice').hidden = status.publicVoiceSession?.enabled !== true;
    $('public-voice-state').textContent = status.publicVoiceSession?.error
      ? 'Public voice: ' + status.publicVoiceSession.error
      : status.publicVoiceSession?.reply?.state === 'played' ? 'Apollo said: ' + status.publicVoiceSession.reply.text
      : status.publicVoiceSession?.reply ? 'Public reply: ' + status.publicVoiceSession.reply.state + '. Playback is not yet confirmed.'
      : status.publicVoiceSession?.enabled ? 'Public voice on · answers are heard by everyone. Connection and spoken replies use credits.' : '';
    renderRelease(status);
    renderUsage(status);
    renderAcknowledgments(session);
    ui['history-note'].hidden = !session;
    ui['history-note'].textContent = (Number.isFinite(session?.startedAtMs) ? 'Meeting started ' + new Date(session.startedAtMs).toLocaleString() + '. ' : '') +
      'This preview shows the latest 200 segments. Download transcript includes all retained segments.' +
      (session?.historyTruncated ? ' Older history was truncated locally; missing content cannot be included.' : '');
    renderSegments(Array.isArray(session && session.segments) ? session.segments : [], session?.totalSegments);
    renderDecisions(Array.isArray(session && session.decisions) ? session.decisions : []);
    renderDrafts(session);
    renderExecutions(session);
    renderHostBinding(session);
    renderCalendar(status);
    renderDesign(status);
    updateControls();
  }
  function schedule(ms) {
    clearTimeout(pollTimer);
    if (!closed) pollTimer = setTimeout(refresh, ms);
  }
  async function refresh() {
    if (closed || busy || polling) { if (!closed) schedule(pollBaseMs); return; }
    polling = true;
    try {
      const status = await call('apollo_live_status', {});
      if (!status || !['shadow', 'read_only', 'actions'].includes(status.mode)) throw new Error('Unexpected status response');
      render(status);
      statusFresh = true;
      failures = 0;
      const errors = [status.error, status.session && status.session.error].filter(Boolean);
      if (errors.length) show('Shadow status: ' + errors.join(' · '), 'error');
      else if (status.session && status.session.status === 'stopping') show('Stop requested; awaiting provider confirmation.', 'info');
      else if (status.session && ['join_failed', 'leave_failed', 'stop_unconfirmed', 'storage_failed', 'recovery_required', 'degraded'].includes(status.session.status)) show('Shadow session needs attention: ' + label(status.session), 'error');
      else if (status.session?.usage?.coverage === 'uncovered') show('Meeting not covered · ' + (status.session.usage.policy?.message || 'Review meeting coverage.'), 'warning');
      else {
        const saved = providerName() === 'Recall' ? status.configured?.hasRecallApiKey : status.configured?.hasApiKey;
        show((managedSelected() ? 'Sivants' : 'Your ' + providerName()) + ' · ' + (status.session ? label(status.session).toLowerCase()
          : managedSelected() ? managedJoinReason() || 'signed in · meeting service available' : saved ? 'credentials saved · not tested yet' : 'not set up'), 'ok');
      }
      applyReviewHandoff(status);
    } catch (error) {
      statusFresh = false;
      failures = Math.min(failures + 1, 4);
      show('Status unavailable: ' + messageOf(error) + ' Last known state may be stale.', 'error');
    } finally {
      polling = false;
      updateControls();
      schedule(Math.min(pollBaseMs * (2 ** failures), 60000));
    }
  }
  async function mutate(tool, args, pendingMessage, successMessage) {
    if (closed || busy) return;
    busy = true;
    clearTimeout(pollTimer);
    updateControls();
    show(pendingMessage, 'info');
    try {
      await call(tool, args);
      show(successMessage + ' Checking current status…', 'info');
      // A successful request is not proof that a provider has joined or left.
      busy = false;
      await refresh();
    } catch (error) {
      if (tool === 'apollo_live_leave') {
        ui['session-state'].textContent = 'Failed to leave';
        ui['session-state'].dataset.state = 'failed';
      }
      show(messageOf(error) + ' Session state is unconfirmed.', 'error');
      statusFresh = false;
      busy = false;
      schedule(pollBaseMs);
    } finally { updateControls(); }
  }
  ui['base-url'].addEventListener('input', () => { ui['base-url'].dataset.edited = 'true'; });
  for (const id of ['recall-url', 'jev-url', 'public-base-url', 'monthly-budget', 'input-price', 'output-price']) ui[id].addEventListener('input', () => { ui[id].dataset.edited = 'true'; });
  ui['public-base-url'].addEventListener('input', renderWebhookIngress);
  for (const button of document.querySelectorAll('[data-provider]')) button.addEventListener('click', () => { if (button.disabled) return; ui['provider-choice'].value = button.dataset.provider; ui['provider-choice'].dispatchEvent(new Event('change')); });
  $('recall-region').addEventListener('change', () => { if ($('recall-region').value !== 'custom') { delete $('recall-region').dataset.custom; ui['recall-url'].value = $('recall-region').value; ui['recall-url'].dataset.edited = 'true'; } else { $('recall-region').dataset.custom = 'true'; ui['recall-url'].hidden = false; document.querySelector('label[for="recall-url"]').hidden = false; ui['recall-url'].focus(); return; } syncProviderControls(); });
  ui['recall-url'].addEventListener('input', syncProviderControls);
  ui['provider-choice'].addEventListener('change', () => { ui['provider-choice'].dataset.edited = 'true'; syncProviderControls(); updateControls(); });
  $('assistant-agent').addEventListener('change', () => { $('assistant-agent').dataset.edited = 'true'; $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; updateControls(); });
  ui['engine-choice'].addEventListener('change', () => { ui['engine-choice'].dataset.edited = 'true'; updateControls(); });
  ui['phase-choice'].addEventListener('change', () => { ui['phase-choice'].dataset.edited = 'true'; updateControls(); });
  ui['voice-enabled'].addEventListener('change', () => { ui['voice-enabled'].dataset.edited = 'true'; });
  ui.consent.addEventListener('change', updateControls);
  ui['meeting-url'].addEventListener('input', updateControls);
  ui['host-speaker'].addEventListener('input', () => { ui['host-speaker'].dataset.edited = 'true'; updateControls(); });
  ui['model-consent'].addEventListener('change', updateControls);
  ui['semantic-consent'].addEventListener('change', updateControls);
  ui['clear-openai-key'].addEventListener('change', () => {
    ui['openai-key'].disabled = ui['clear-openai-key'].checked;
    if (ui['clear-openai-key'].checked) ui['openai-key'].value = '';
  });
  ui['removed-confirmation'].addEventListener('change', updateControls);
  ui['provider-delete-confirm'].addEventListener('change', updateControls);
  ui['evidence-file'].addEventListener('change', updateControls);
  ui['ics-file'].addEventListener('change', updateControls);
  function numericValue(id) {
    const raw = ui[id].value.trim();
    if (!raw) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error('Pricing and budget values must be nonnegative numbers.');
    return value;
  }
  ui['configure-form'].addEventListener('submit', (event) => {
    event.preventDefault();
    if (!snapshot || !online() || !allowedPhases(snapshot).includes(ui['phase-choice'].value)) {
      show('Selected phase is not released. Refresh status before saving.', 'error'); return;
    }
    const args = { provider: ui['provider-choice'].value, decisionEngine: ui['engine-choice'].value,
      phase: ui['phase-choice'].value, voiceEnabled: ui['voice-enabled'].checked, speakInMeeting: $('speak-in-meeting').checked,
      baseUrl: ui['base-url'].value.trim(), recallBaseUrl: ui['recall-url'].value.trim(), jevBaseUrl: ui['jev-url'].value.trim(),
      publicBaseUrl: ui['public-base-url'].value.trim() };
    if (ui['api-key'].value) args.apiKey = ui['api-key'].value;
    if (ui['recall-key'].value) args.recallApiKey = ui['recall-key'].value;
    if (ui['recall-webhook-secret'].value) args.recallWebhookSecret = ui['recall-webhook-secret'].value;
    if (ui['jev-key'].value) args.jevApiKey = ui['jev-key'].value;
    if (ui['clear-openai-key'].checked) args.clearOpenAiKey = true;
    else if (ui['openai-key'].value) args.openAiApiKey = ui['openai-key'].value;
    if ($('claude-key').value) args.claudeApiKey = $('claude-key').value;
    try {
      for (const [id, key] of [['monthly-budget', 'monthlyBudgetUsd'], ['input-price', 'inputPricePerMillion'], ['output-price', 'outputPricePerMillion']]) {
        const value = numericValue(id);
        if (value !== undefined) args[key] = value;
      }
    } catch (error) { show(messageOf(error), 'error'); return; }
    mutate('apollo_live_configure', args, 'Saving connection…', 'Connection saved.');
    ui['api-key'].value = '';
    ui['recall-key'].value = '';
    ui['recall-webhook-secret'].value = '';
    ui['jev-key'].value = '';
    ui['openai-key'].value = '';
    $('claude-key').value = '';
    ui['openai-key'].disabled = false;
    ui['clear-openai-key'].checked = false;
    for (const {input} of secretCards.values()) delete input.dataset.replacing;
  });
  ui['join-form'].addEventListener('submit', (event) => {
    event.preventDefault();
    const reason = joinReason();
    if (busy || reason) { if (reason) show(reason, 'error'); return; }
    const configured = snapshot && snapshot.configured || {};
    if (ui['model-consent'].checked && !modelAvailable()) return;
    const modelConsentConfirmed = false;
    const args = { meetingUrl: ui['meeting-url'].value.trim(), hostSpeakerId: ui['host-speaker'].value.trim(), consentConfirmed: true, modelConsentConfirmed, assistantConsentConfirmed: $('assistant-consent').checked };
    if (args.assistantConsentConfirmed) {
      args.assistantAgentRoute = $('assistant-agent').value;
      args.assistantAgent = args.assistantAgentRoute;
      args.assistantGoal = $('assistant-goal').value.trim().slice(0, 1000);
      const project = $('assistant-project').value;
      if (projectContextAvailable() && assistantProjects().some(item => item.slug === project) && $('assistant-project-consent').checked) { args.assistantProject = project; args.assistantProjectContextConsentConfirmed = true; }
    }
    if (managedSelected() && snapshot.aiSource) args.aiSource = snapshot.aiSource;
    mutate('apollo_live_join', args, 'Requesting meeting observation…', 'Join request accepted.');
    ui.consent.checked = false;
    $('assistant-project-consent').checked = false;
    ui['model-consent'].checked = false;
    updateControls();
  });
  $('assistant-agent').addEventListener('change', () => {
    $('assistant-agent').dataset.edited = 'true'; $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; renderAssistant();
  });
  $('assistant-model').addEventListener('input', () => { $('assistant-model').dataset.edited = 'true'; $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; });
  function renderCodexChat() {
    const input = $('codex-chat-id'), session = snapshot?.session, chat = session?.codexChat;
    if (!input.dataset.edited) input.value = snapshot?.configured?.codexChatThreadId || '';
    const locked = !!session && !inactive(session);
    input.disabled = $('codex-chat-save').disabled = $('codex-chat-disable').disabled = busy || !statusFresh || locked;
    $('codex-chat-test').disabled = busy || !statusFresh || !snapshot?.configured?.codexChatThreadId || !!input.dataset.edited;
    $('codex-chat-setup-status').textContent = snapshot?.configured?.assistantAgent === 'codex-chat'
      ? (snapshot?.configured?.assistantDefaultEnabled ? 'Saved for future meetings. ' : 'Saved, but assistance is off by default. ') + (snapshot?.assistant?.unavailableReason || 'Updates queue to this chat. Send a test and confirm it appears in Codex.')
      : 'Paste the UUID of the Codex chat you want to use. No new chat or separate assistant is created.';
    $('codex-chat-live').hidden = !chat;
    if (!chat) return;
    const pending = !!chat.expectedDelivery;
    $('codex-chat-live-status').textContent = (chat.done ? 'Closing-summary request queued in Codex.' : chat.error || (chat.paused ? 'Sending paused. Reconnect to continue.' : 'Sending updates to Codex.')) + ' Chat: ' + chat.threadId + ' · ' + chat.queuedSegments + ' transcript parts queued. Queue acceptance does not confirm a reply.';
    $('codex-chat-pause').disabled = busy || !statusFresh || chat.paused || chat.done;
    $('codex-chat-resume').disabled = busy || !statusFresh || pending || chat.done || !chat.paused;
    $('codex-chat-confirm-label').hidden = $('codex-chat-delivered').hidden = $('codex-chat-retry').hidden = !pending;
    if ($('codex-chat-confirm').dataset.delivery !== chat.expectedDelivery) {
      $('codex-chat-confirm').checked = false;
      $('codex-chat-confirm').dataset.delivery = chat.expectedDelivery || '';
    }
    $('codex-chat-delivered').disabled = $('codex-chat-retry').disabled = busy || !statusFresh || !$('codex-chat-confirm').checked;
  }
  $('codex-chat-id').addEventListener('input', () => { $('codex-chat-id').dataset.edited = 'true'; renderCodexChat(); });
  $('codex-chat-save').addEventListener('click', async () => {
    const codexChatThreadId = $('codex-chat-id').value.trim();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(codexChatThreadId)) { show('Enter the Codex chat UUID.', 'error'); return; }
    $('assistant-project').value = ''; $('assistant-project-consent').checked = false;
    delete $('codex-chat-id').dataset.edited; delete $('assistant-agent').dataset.edited; delete $('assistant-consent').dataset.edited;
    await mutate('apollo_live_configure', { assistantAgent: 'codex-chat', codexChatThreadId, assistantDefaultEnabled: true }, 'Saving Codex chat…', 'Chat saved for future meetings.');
  });
  $('codex-chat-disable').addEventListener('click', () => mutate('apollo_live_configure', { assistantDefaultEnabled: false }, 'Turning off automatic assistance…', 'Private assistance is off by default for future meetings.'));
  $('speak-in-meeting').addEventListener('change', () => { $('speak-in-meeting').dataset.edited = 'true'; });
  $('mute-public-voice').addEventListener('click', () => mutate('apollo_live_configure', { speakInMeeting: false }, 'Muting public voice…', 'Public voice is off. Private assistance continues. Voice connection charges continue until the bot leaves.'));
  $('codex-chat-test').addEventListener('click', () => mutate('apollo_live_codex_chat_probe', {}, 'Sending connection test…', 'Test queued. Confirm it appears in your Codex chat.'));
  $('codex-chat-confirm').addEventListener('change', renderCodexChat);
  for (const action of ['pause', 'resume', 'delivered', 'retry']) $('codex-chat-' + action).addEventListener('click', () => {
    const chat = snapshot?.session?.codexChat;
    if (!chat) return;
    mutate('apollo_live_codex_chat_control', { sessionId: snapshot.session.id, action, expectedDelivery: chat.expectedDelivery,
      confirmed: $('codex-chat-confirm').checked }, 'Updating Codex delivery…', 'Codex delivery updated.');
  });
  $('assistant-save-agent').addEventListener('click', async () => {
    if (busy || !statusFresh || snapshot?.session) return;
    const assistantAgent = $('assistant-agent').value, assistantModel = $('assistant-model').value.trim();
    delete $('assistant-agent').dataset.edited; delete $('assistant-model').dataset.edited;
    await mutate('apollo_live_configure', { assistantAgent, assistantModel }, 'Checking assistant account…', 'Assistant selection saved. Review its access and billing before joining.');
  });
  $('credit-authorized').addEventListener('change', async () => {
    $('credit-authorized').dataset.edited = 'true';
    // Switching off is an explicit action that applies immediately; never change it on join or AI selection.
    if (!$('credit-authorized').checked) await saveSpend(false);
  });
  $('credit-limit').addEventListener('input', () => { $('credit-limit').dataset.edited = 'true'; });
  $('save-spend').addEventListener('click', () => saveSpend($('credit-authorized').checked));
  async function saveSpend(authorized) {
    if (busy || !online() || !statusFresh || !managedEnabled() || snapshot.capabilities?.creditSpending !== true || !toolDeclared('apollo_live_set_spend')) {
      $('credit-authorized').checked = snapshot?.entitlement?.spend?.authorized === true;
      delete $('credit-authorized').dataset.edited;
      return;
    }
    const limit = Number($('credit-limit').value);
    if (authorized && (!$('credit-limit').value.trim() || !Number.isFinite(limit) || limit <= spentNow())) { show('Enter a monthly limit above the credits already used.', 'error'); return; }
    busy = true; clearTimeout(pollTimer); updateControls();
    try {
      const fresh = await call('apollo_live_status', {});
      if (fresh.capabilities?.managedMeeting !== true || fresh.capabilities?.creditSpending !== true || !fresh.capabilities.tools?.includes('apollo_live_set_spend')) throw new Error('Credit spending is no longer available.');
      const freshSpend = fresh.entitlement?.spend;
      if (!freshSpend) throw new Error('Usage is unavailable.');
      snapshot = fresh;
      if (authorized && limit <= spentNow()) throw new Error('Usage changed. Enter a limit above the credits already used.');
      await call('apollo_live_set_spend', authorized ? { authorized:true, limit } : { authorized:false, limit: freshSpend.limit });
      delete $('credit-authorized').dataset.edited; delete $('credit-limit').dataset.edited;
      busy = false; await refresh();
    } catch (error) {
      $('credit-authorized').checked = snapshot?.entitlement?.spend?.authorized === true;
      delete $('credit-authorized').dataset.edited;
      show('Spending choice not confirmed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs);
    }
    finally { updateControls(); }
  }
  $('add-credits').addEventListener('click', async () => {
    if (busy || !online() || !statusFresh || !managedEnabled()) return;
    busy = true; updateControls();
    try {
      const fresh = await call('apollo_live_status', {}); snapshot = fresh;
      const action = declaredAction('addCredits');
      if (!managedEnabled() || !action) throw new Error('Purchase handoff is unavailable.');
      await call(action.tool, action.args);
      busy = false; await refresh();
    } catch (error) { show('Credit purchase handoff failed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { updateControls(); }
  });
  ui.kill.addEventListener('click', () => {
    if (!online()) { show('Offline: stop cannot be confirmed. Reconnect and retry.', 'error'); return; }
    ui['session-state'].textContent = 'Stopping';
    ui['session-state'].dataset.state = 'stopping';
    mutate('apollo_live_leave', {}, 'Leaving meeting…', 'Leave request accepted.');
  });
  ui['mark-removed'].addEventListener('click', () => {
    const session = snapshot && snapshot.session;
    if (busy || !session || !hostRecoveryStates.has(session.status) || !ui['removed-confirmation'].checked) return;
    ui['removed-confirmation'].checked = false;
    updateControls();
    mutate('apollo_live_confirm_removed', { confirmed: true }, 'Recording your removal confirmation…', 'Host removal confirmation recorded.');
  });
  ui['bind-host'].addEventListener('click', async () => {
    const participantId = ui['verified-host'].value;
    const session = snapshot && snapshot.session;
    if (!online() || busy || !session || !verifiedHosts(session).some((item) => (item.participantId || item.id) === participantId)) return;
    busy = true; updateControls(); show('Checking verified host before binding…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      if (!fresh.session || fresh.session.id !== session.id || !verifiedHosts(fresh.session).some((item) => (item.participantId || item.id) === participantId)) throw new Error('Host verification changed.');
      await call('apollo_live_bind_host', { sessionId: session.id, participantId });
      show('Host binding returned. Checking current status…', 'info'); busy = false; await refresh();
    } catch (error) { show('Host binding failed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { updateControls(); }
  });
  ui['provider-delete'].addEventListener('click', async () => {
    const session = snapshot && snapshot.session;
    if (!online() || busy || !inactive(session) || !ui['provider-delete-confirm'].checked) return;
    ui['provider-delete-confirm'].checked = false;
    busy = true; updateControls(); show('Checking stopped session before provider deletion…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      if (!fresh.session || fresh.session.id !== session.id || !inactive(fresh.session)) throw new Error('Session is no longer confirmed stopped.');
      await call('apollo_live_delete_provider_data', { sessionId: session.id, confirmed: true }, 120000);
      show('Provider deletion request returned. Checking status…', 'info'); busy = false; await refresh();
    } catch (error) { show('Provider deletion not confirmed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { updateControls(); }
  });
  $('start-new').addEventListener('click', async () => {
    if (busy || !inactive(snapshot?.session)) return;
    const id = snapshot.session.id;
    await mutate('apollo_live_start_new', { sessionId: id }, 'Saving the previous meeting…', 'Previous meeting saved. Paste the next meeting link to join.');
    if (!snapshot?.session) {
      ui['meeting-url'].value = ''; ui.consent.checked = false;
      $('assistant-consent').checked = false; $('assistant-consent').dataset.edited = 'true'; $('assistant-project-consent').checked = false;
      ui['model-consent'].checked = false; updateControls();
    }
  });
  ui.delete.addEventListener('click', () => mutate('apollo_live_delete', {}, 'Deleting local transcript…', 'Local transcript delete requested.'));
  function readLocalFile(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error); reader.readAsText(file);
    });
  }
  ui['import-evidence'].addEventListener('click', async () => {
    const file = ui['evidence-file'].files?.[0];
    if (!file || busy || !online()) return;
    if (file.size > 1_048_576) { show('Evidence file is too large (1 MB limit).', 'error'); return; }
    try {
      const raw = await readLocalFile(file);
      const evidence = JSON.parse(raw);
      await mutate('apollo_live_acceptance_import', { evidence }, 'Importing acceptance evidence…', 'Evidence import returned.');
    } catch (error) { show('Evidence import failed: ' + messageOf(error), 'error'); }
    ui['evidence-file'].value = '';
    updateControls();
  });
  ui['import-ics'].addEventListener('click', async () => {
    const file = ui['ics-file'].files?.[0];
    if (!file || busy || !online()) return;
    if (file.size > 1_048_576) { show('Calendar file is too large (1 MB limit).', 'error'); return; }
    try {
      const ics = await readLocalFile(file);
      if (typeof ics !== 'string' || !ics.includes('BEGIN:VCALENDAR')) throw new Error('Select an ICS calendar file.');
      await mutate('apollo_live_calendar_import', { ics }, 'Importing calendar…', 'Calendar import returned.');
    } catch (error) { show('Calendar import failed: ' + messageOf(error), 'error'); }
    ui['ics-file'].value = '';
    updateControls();
  });
  ui.replay.addEventListener('click', async () => {
    if (busy || closed) return;
    busy = true;
    updateControls();
    ui['replay-result'].textContent = 'Running bundled synthetic fixture…';
    try {
      const report = await call('apollo_live_replay', {});
      ui['replay-result'].textContent = 'Synthetic smoke check only; not real acceptance evidence.\n' + JSON.stringify(report, null, 2);
    } catch (error) { ui['replay-result'].textContent = 'Synthetic replay failed: ' + messageOf(error); }
    finally { busy = false; updateControls(); }
  });
  function download(content, mimeType, filename) {
    const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    const link = document.createElement('a');
    link.href = url; link.download = filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  ui.export.addEventListener('click', async () => {
    if (busy || closed) return;
    busy = true; updateControls();
    try {
      const data = await call('apollo_live_export', {});
      if (!data || typeof data.text !== 'string' || !data.filename) throw new Error('Readable transcript is unavailable. Refresh after Orbit loads the updated plugin.');
      download(data.text, 'text/plain;charset=utf-8', data.filename);
      show('Full retained transcript downloaded as readable text.', 'ok');
    } catch (error) { show('Download failed: ' + messageOf(error), 'error'); }
    finally { busy = false; updateControls(); }
  });
  ui.recap.addEventListener('click', async () => {
    if (busy || closed) return;
    busy = true; updateControls();
    try {
      const data = await call('apollo_live_recap', {});
      if (!data || typeof data.markdown !== 'string') throw new Error('Unexpected recap response');
      download(data.markdown, 'text/markdown', 'apollo-live-shadow-recap.md');
      show('Shadow recap downloaded' + (data.truncated ? ' (retained history was truncated).' : '.'), 'ok');
    } catch (error) { show('Recap failed: ' + messageOf(error), 'error'); }
    finally { busy = false; updateControls(); }
  });
  ui['semantic-recap'].addEventListener('click', async () => {
    const session = snapshot && snapshot.session;
    if (busy || !online() || !statusFresh || !session || !session.modelEnabled || !ui['semantic-consent'].checked || snapshot?.aiSource === 'managed' && !modelAvailable()) return;
    busy = true; updateControls(); show('Checking meeting before semantic recap…', 'info');
    try {
      const fresh = await call('apollo_live_status', {});
      if (!fresh.session || fresh.session.id !== session.id || fresh.session.modelEnabled !== true) throw new Error('Meeting or model consent changed.');
      if (fresh.aiSource === 'managed' && !modelAvailable(fresh)) throw new Error('AI pricing or spending authorization changed.');
      const report = await call('apollo_live_semantic_recap', { sessionId: session.id, modelConsentConfirmed: true }, 120000);
      if (!report || typeof report.summary !== 'string' || !Array.isArray(report.decisions) || !Array.isArray(report.actionItems) || !Array.isArray(report.openQuestions)) throw new Error('Unexpected semantic recap response.');
      semanticReport = report;
      ui['semantic-result'].textContent = JSON.stringify(report, null, 2);
      ui['semantic-consent'].checked = false;
      show('Semantic recap returned. Check reported model usage.', 'ok');
      busy = false; await refresh();
    } catch (error) { show('Semantic recap failed: ' + messageOf(error), 'error'); busy = false; schedule(pollBaseMs); }
    finally { ui['semantic-consent'].checked = false; updateControls(); }
  });
  ui['semantic-download'].addEventListener('click', () => {
    if (!semanticReport) return;
    try { download(JSON.stringify(semanticReport, null, 2), 'application/json', 'apollo-live-semantic-recap.json'); }
    catch (error) { show('Semantic recap download failed: ' + messageOf(error), 'error'); }
  });
  window.addEventListener('pagehide', () => {
    closed = true;
    clearTimeout(pollTimer);
    for (const controller of controllers) controller.abort();
  }, { once: true });
  window.addEventListener('offline', () => { statusFresh = false; show('Offline. Approval and execution require a fresh online status.', 'error'); updateControls(); });
  window.addEventListener('online', () => { statusFresh = false; refresh(); });
  syncProviderControls();
  updateControls();
  refresh();
})();
