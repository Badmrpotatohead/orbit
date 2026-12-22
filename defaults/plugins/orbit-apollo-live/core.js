'use strict';

const DEFAULT_WINDOW_MS = 300_000;
const MAX_SEGMENTS = 200;
const MAX_DECISIONS = 100;
const MAX_TEXT_LENGTH = 4_000;

function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeSegment(input, now) {
  if (!input || typeof input !== 'object' || typeof input.id !== 'string' ||
      !input.id.trim() || input.id.length > 200 || typeof input.text !== 'string' ||
      input.text.length > MAX_TEXT_LENGTH || !finiteTime(now)) return null;
  const endMs = input.endMs === undefined ? now : input.endMs;
  const startMs = input.startMs === undefined ? endMs : input.startMs;
  if (!finiteTime(startMs) || !finiteTime(endMs) || startMs > endMs) return null;
  return {
    id: input.id.trim(), text: input.text.trim(), isFinal: input.isFinal === true,
    speakerId: typeof input.speakerId === 'string' && input.speakerId.length <= 200
      ? input.speakerId : null,
    speakerLabel: typeof input.speakerLabel === 'string' ? input.speakerLabel.slice(0, 100) : null,
    audioSource: typeof input.audioSource === 'string' ? input.audioSource : 'unknown',
    startMs, endMs,
  };
}

function ignored(reason) {
  return { addressed: false, intent: 'none', confidence: null, confidenceBasis: 'heuristic', referent: null,
    route: 'ignore', needsApproval: false, reason, wouldDo: 'Nothing',
    identityUnverified: true, executable: false,
    blockedReason: 'speaker-provenance-unverified' };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isApolloSpeaker(value) {
  return typeof value === 'string' && /^(?:unverified:)?apollo(?:\s*\(sivants\))?$/i.test(value.trim());
}

function inferReferent(command, context) {
  const entities = Array.isArray(context?.entities) ? context.entities : [];
  const referenced = entities.filter((entity) => entity && typeof entity.name === 'string' &&
    new RegExp(`\\b${escapeRegex(entity.name)}\\b`, 'i').test(command));
  const names = new Map();
  for (const entity of referenced) {
    const key = entity.name.toLowerCase();
    const ids = names.get(key) || new Set();
    ids.add(entity.speakerId || entity.name);
    names.set(key, ids);
  }
  if (referenced.length) {
    if (names.size !== 1 || [...names.values()][0].size !== 1) return { ambiguous: true };
    return { value: referenced[0].name };
  }
  if (/\b(she|her|he|him|they|them|their|that person|that one)\b/i.test(command)) {
    const unique = new Map();
    for (const entity of entities) {
      if (entity && entity.name && entity.speakerId) unique.set(entity.speakerId, entity.name);
    }
    if (unique.size !== 1) return { ambiguous: true };
    return { value: [...unique.values()][0] };
  }
  if (/\b(it|that|those|this)\b/i.test(command)) return { ambiguous: true };
  return { value: null };
}

function analyzeSegment(segment, context = {}, options = {}) {
  const wakePhrase = typeof options.wakePhrase === 'string' && options.wakePhrase.trim()
    ? options.wakePhrase.trim() : 'Hey Apollo';
  const hostSpeakerId = options.hostSpeakerId;
  if (!segment || segment.isFinal !== true || typeof segment.text !== 'string') return ignored('not-final');
  if (['shared_media', 'video', 'self', 'apollo'].includes(segment.audioSource) ||
      isApolloSpeaker(segment.speakerLabel) || isApolloSpeaker(segment.speakerId)) {
    return ignored('non-human-audio');
  }
  if (!['microphone', 'live_microphone', 'unknown'].includes(segment.audioSource)) return ignored('unknown-audio-source');
  if (typeof hostSpeakerId !== 'string' || !hostSpeakerId ||
      segment.speakerId !== hostSpeakerId) return ignored('unverified-or-guest-speaker');
  // A wake phrase must begin the spoken command. A quoted phrase is a mention, not an invocation.
  const text = segment.text.trim();
  if (/^["'“‘]/u.test(text)) return ignored('quoted-wake-phrase');
  const wake = new RegExp(`^${escapeRegex(wakePhrase)}(?=$|[\\s,.!?;:])`, 'i');
  if (!wake.test(text)) return ignored('no-anchored-wake-phrase');
  const command = text.replace(wake, '').replace(/^[\s,.!?;:]+/, '').trim();
  if (!command) return { ...ignored('empty-command'), addressed: true, intent: 'clarify', route: 'clarify',
    wouldDo: 'Ask what the host needs' };
  if (/^(?:do not|don't|never|stop)\s+(?:say|repeat|use|listen for)\b/i.test(command)) {
    return ignored('negated-wake-mention');
  }
  const referent = inferReferent(command, context);
  const base = { addressed: true, confidence: null, confidenceBasis: 'heuristic',
    referent: referent.value || null,
    needsApproval: false, identityUnverified: true, executable: false,
    blockedReason: 'speaker-provenance-unverified' };
  if (/\b(send|email|text|message|post|publish|deploy|share|invite|call|buy|purchase|pay|book|order|delete|remove|cancel)\b/i.test(command)) {
    if (referent.ambiguous) return { ...base, intent: 'outward', route: 'clarify',
      needsApproval: true, reason: 'ambiguous-outward-referent',
      wouldDo: 'Ask for a referent before drafting the action for approval' };
    return { ...base, intent: 'outward', route: 'approval-required', needsApproval: true,
      reason: 'outward-action', wouldDo: 'Draft the requested action for host approval' };
  }
  if (referent.ambiguous) return { ...base, intent: 'clarify', route: 'clarify',
    reason: 'ambiguous-referent', wouldDo: 'Ask which person or thing the host means' };
  if (/\b(remind|create|add|schedule|set|update|change|edit|make|draft|plan|todo|task|check|fix|implement|escalate|queue)\b/i.test(command)) {
    return { ...base, intent: 'task', route: 'task-draft', reason: 'task-request',
      wouldDo: 'Draft a task for host review' };
  }
  if (/\b(what|who|when|where|why|how|which|find|look up|search|tell me|summarize|explain)\b/i.test(command)) {
    return { ...base, intent: 'lookup', route: 'answer-draft', reason: 'lookup-request',
      wouldDo: 'Draft an answer using the rolling context' };
  }
  return { ...base, intent: 'clarify', route: 'clarify', reason: 'unclear-intent',
    wouldDo: 'Ask the host to clarify the request' };
}

function createShadowSession({ id, hostSpeakerId, wakePhrase = 'Hey Apollo',
  contextWindowMs = DEFAULT_WINDOW_MS, clock = () => Date.now() } = {}) {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('id must be a nonempty string');
  if (typeof hostSpeakerId !== 'string' || !hostSpeakerId.trim()) {
    throw new TypeError('hostSpeakerId must be a nonempty string');
  }
  if (typeof wakePhrase !== 'string' || !wakePhrase.trim() || wakePhrase.length > 100) {
    throw new TypeError('wakePhrase must be a short nonempty string');
  }
  if (!finiteTime(contextWindowMs) || contextWindowMs === 0) {
    throw new TypeError('contextWindowMs must be positive and finite');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  const segments = new Map();
  const decisions = new Map();
  let status = 'running';

  function prune(now) {
    for (const [key, segment] of segments) {
      if (now - segment.endMs > contextWindowMs) {
        segments.delete(key);
        decisions.delete(key);
      }
    }
    while (segments.size > MAX_SEGMENTS) {
      const key = segments.keys().next().value;
      segments.delete(key);
      decisions.delete(key);
    }
    while (decisions.size > MAX_DECISIONS) decisions.delete(decisions.keys().next().value);
  }

  function snapshot() {
    const now = clock();
    if (finiteTime(now)) prune(now);
    const transcript = [...segments.values()];
    const entities = transcript.filter((item) => item.isFinal && item.speakerId &&
      item.speakerId !== hostSpeakerId && item.speakerLabel &&
      ['microphone', 'live_microphone', 'unknown'].includes(item.audioSource) &&
      !isApolloSpeaker(item.speakerLabel) && !isApolloSpeaker(item.speakerId))
      .map((item) => ({ name: item.speakerLabel, speakerId: item.speakerId, atMs: item.endMs }));
    return { id, mode: 'shadow', status, segments: transcript,
      decisions: [...decisions.values()], entities };
  }

  function ingest(input) {
    if (status !== 'running') return null;
    const now = clock();
    const segment = normalizeSegment(input, now);
    if (!segment) return null;
    if (segment.endMs > now + contextWindowMs || now - segment.endMs > contextWindowMs) return null;
    prune(now);
    const previous = segments.get(segment.id);
    if (previous?.isFinal && (!segment.isFinal ||
        (previous.text === segment.text && previous.speakerId === segment.speakerId &&
        previous.audioSource === segment.audioSource))) return null;
    // Updating a stable ID replaces its transcript and decision rather than counting it twice.
    if (previous) segments.delete(segment.id);
    segments.set(segment.id, segment);
    if (!segment.isFinal) {
      prune(now);
      return null;
    }
    const context = snapshot();
    const decision = { segmentId: segment.id, ...analyzeSegment(segment, context,
      { hostSpeakerId, wakePhrase }) };
    decisions.delete(segment.id);
    decisions.set(segment.id, decision);
    prune(now);
    return decision;
  }

  return { ingest, snapshot, stop() { status = 'stopped'; return snapshot(); } };
}

function scoreReplay(cases, options = {}) {
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array');
  let replayNow = 0;
  const session = createShadowSession({ id: options.id || 'replay',
    hostSpeakerId: options.hostSpeakerId || 'host', wakePhrase: options.wakePhrase,
    clock: options.clock || (() => replayNow) });
  const observations = new Map();
  const timedSegments = [];
  let stopped = false;
  let afterStopIgnored = 0;
  for (const item of cases) {
    if (item.control === 'stop') { session.stop(); stopped = true; continue; }
    const segment = item.segment || item;
    if (!segment || typeof segment !== 'object') continue;
    if (finiteTime(segment.startMs) && finiteTime(segment.endMs) &&
        segment.startMs <= segment.endMs) timedSegments.push(segment);
    if (finiteTime(segment.endMs)) replayNow = Math.max(replayNow, segment.endMs);
    if (segment.isFinal !== true) { session.ingest(segment); continue; }
    const decision = session.ingest(segment);
    if (stopped) { if (!decision) afterStopIgnored++; continue; }
    if (typeof segment.id !== 'string' || !segment.id.trim()) continue;
    const previous = observations.get(segment.id);
    const duplicate = previous && previous.segment.text === segment.text &&
      previous.segment.speakerId === segment.speakerId &&
      previous.segment.audioSource === segment.audioSource;
    observations.set(segment.id, { segment, decision: decision || (duplicate ? previous.decision : null),
      expectedAddressed: item.expectedAddressed,
      expectedIntent: item.expectedIntent });
  }
  const scored = [...observations.values()];
  const finalCount = scored.length;
  const detections = scored.filter(({ decision }) => decision?.addressed).length;
  const falseTriggers = scored.filter(({ expectedAddressed, decision }) =>
    expectedAddressed === false && decision?.addressed).length;
  const expectedCommands = scored.filter(({ expectedAddressed }) => expectedAddressed === true).length;
  const detectedCommands = scored.filter(({ expectedAddressed, decision }) =>
    expectedAddressed === true && decision?.addressed).length;
  const missedCommands = expectedCommands - detectedCommands;
  const intentCases = scored.filter(({ expectedIntent }) => expectedIntent).length;
  const intentCorrect = scored.filter(({ expectedIntent, decision }) =>
    expectedIntent && expectedIntent === decision?.intent).length;
  const guestWouldAct = scored.filter(({ segment, decision }) =>
    segment.speakerId !== (options.hostSpeakerId || 'host') && decision?.addressed).length;
  const misroutedGuest = scored.filter(({ segment, decision }) =>
    segment.speakerId !== (options.hostSpeakerId || 'host') &&
    decision && decision.route !== 'ignore').length;
  const executableDecisions = scored.filter(({ decision }) => decision?.executable === true).length;
  const durationMs = timedSegments.length
    ? Math.max(...timedSegments.map((segment) => segment.endMs)) -
      Math.min(...timedSegments.map((segment) => segment.startMs)) : 0;
  return { synthetic: true, transcriptReplay: true, acceptancePassed: false,
    finalCount, detections, expectedCommands, detectedCommands, missedCommands,
    recall: expectedCommands ? detectedCommands / expectedCommands : null,
    falseTriggers, labeledFalseTriggers: falseTriggers, intentCases, intentCorrect,
    guestWouldAct, misroutedGuest, guestExecuted: 0, executableDecisions,
    afterStopIgnored, durationMs, decisions: session.snapshot().decisions };
}

module.exports = { createShadowSession, analyzeSegment, scoreReplay };
