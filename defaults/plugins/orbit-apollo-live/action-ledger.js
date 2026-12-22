'use strict';

const { createHash, randomUUID } = require('node:crypto');

const INTENTS = new Set(['clarify', 'answer', 'research', 'outward']);
const STATUSES = new Set(['pending', 'approved_for_rehearsal', 'rejected', 'cancelled']);
const MAX_SOURCE = 4000;
// Match the decision engine's validated output bounds so accepted model output
// cannot fail only when a review draft is materialized.
const MAX_SUMMARY = 500;
const MAX_TARGET = 200;
const MAX_BODY = 4000;
const MAX_CLARIFICATION = 500;
const MAX_RECAP_SEGMENTS = 200;
const MAX_RECAP_DRAFTS = 100;
const MAX_RECAP_EXECUTIONS = 100;

function bounded(value, name, limit, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || value.length > limit) throw new TypeError(`${name} must be a string of at most ${limit} characters`);
  return value.trim();
}

function required(value, name, limit) {
  const result = bounded(value, name, limit);
  if (!result) throw new TypeError(`${name} is required`);
  return result;
}

function digestFor(draft) {
  const content = ['apollo-live-draft-v1', draft.id, draft.sessionId, draft.segmentId,
    draft.sourceText, draft.intent, draft.summary, draft.target, draft.body,
    draft.clarification, draft.revision];
  if (draft.sourceKind === 'private-assistant') content.push(draft.sourceKind, draft.assistantMessageId, draft.sourceSegmentIds, draft.proposalOperation);
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function validConfidence(value, threshold) {
  return typeof value === 'number' && Number.isFinite(value) &&
    value >= threshold && value <= 1;
}

function validateDraft(draft) {
  if (!draft || typeof draft !== 'object' || !STATUSES.has(draft.status) ||
      !Number.isSafeInteger(draft.revision) || draft.revision < 1 ||
      draft.executable !== false || draft.needsApproval !== true ||
      typeof draft.digest !== 'string' || draft.digest !== digestFor(draft)) {
    throw new Error('Draft content or revision is invalid');
  }
}

function createDraft({ sessionId, segment, decision } = {}) {
  const session = required(sessionId, 'sessionId', 200);
  if (!segment || segment.isFinal !== true) throw new Error('Only final transcript segments can create drafts');
  const segmentId = required(segment.id, 'segment.id', 200);
  const sourceText = required(segment.text, 'segment.text', MAX_SOURCE);
  if (!decision || decision.addressed !== true || !INTENTS.has(decision.intent)) {
    throw new Error('An addressed shadow decision is required');
  }
  const lowAddress = !validConfidence(decision.addressedConfidence, 0.9);
  const lowIntent = !validConfidence(decision.intentConfidence, 0.8);
  const lowReferent = !validConfidence(decision.referentConfidence, 0.85);
  const intent = lowAddress || lowIntent || lowReferent ? 'clarify' : decision.intent;
  const clarification = intent === 'clarify'
    ? (lowAddress ? 'Was that addressed to Apollo?'
      : lowIntent ? 'What would you like Apollo to do?'
        : lowReferent ? 'Which person or item do you mean?'
          : bounded(decision.clarification, 'clarification', MAX_CLARIFICATION,
            'What would you like Apollo to do?'))
    : bounded(decision.clarification, 'clarification', MAX_CLARIFICATION);
  const draft = {
    id: randomUUID(), sessionId: session, segmentId, sourceText, intent,
    summary: bounded(decision.summary, 'summary', MAX_SUMMARY, sourceText.slice(0, MAX_SUMMARY)),
    target: bounded(decision.target, 'target', MAX_TARGET),
    body: bounded(decision.body, 'body', MAX_BODY), clarification,
    revision: 1, digest: '', status: 'pending', executable: false, needsApproval: true,
  };
  draft.digest = digestFor(draft);
  return draft;
}

// Private operator proposals are not addressed transcript decisions.
function createPrivateDraft({ sessionId, message } = {}) {
  const proposal = message?.proposal;
  if (!proposal || proposal.operation !== 'queue.create' || !message.sourceSegmentIds?.length) throw new Error('A grounded private proposal is required');
  const draft = { id: randomUUID(), sessionId: required(sessionId, 'sessionId', 200),
    segmentId: null, sourceKind: 'private-assistant', assistantMessageId: required(message.id, 'message.id', 200),
    sourceSegmentIds: [...message.sourceSegmentIds], proposalOperation: proposal.operation,
    sourceText: 'Prepared by the private user from an Apollo suggestion.', intent: 'outward',
    summary: required(proposal.title, 'title', 160), target: required(proposal.project, 'project', MAX_TARGET),
    body: required(proposal.body, 'body', MAX_BODY), clarification: '', revision: 1, digest: '',
    status: 'pending', executable: false, needsApproval: true };
  if (/[\r\n]/.test(draft.summary)) throw new Error('Title must be one line');
  draft.digest = digestFor(draft);
  return draft;
}

function editDraft(draft, { expectedRevision, target, body } = {}) {
  validateDraft(draft);
  if (draft.status === 'rejected' || draft.status === 'cancelled') throw new Error('Terminal draft cannot be edited');
  if (expectedRevision !== draft.revision) throw new Error('Stale draft revision');
  if (draft.sourceKind === 'private-assistant' && target !== undefined && target !== draft.target) throw new Error('Private work must stay in the selected project');
  if (target === undefined && body === undefined) throw new Error('An edit must change target or body');
  const next = { ...draft,
    target: target === undefined ? draft.target : bounded(target, 'target', MAX_TARGET),
    body: body === undefined ? draft.body : bounded(body, 'body', MAX_BODY),
    revision: draft.revision + 1, status: 'pending' };
  next.digest = digestFor(next);
  return next;
}

function reviewDraft(draft, { expectedRevision, expectedDigest, verdict } = {}) {
  validateDraft(draft);
  if (expectedRevision !== draft.revision || expectedDigest !== draft.digest) {
    throw new Error('Stale draft approval');
  }
  if (verdict !== 'approve' && verdict !== 'reject') throw new Error('Invalid review verdict');
  if (draft.status === 'cancelled' || draft.status === 'rejected') throw new Error('Terminal draft cannot be reviewed');
  if (draft.status === 'approved_for_rehearsal' && verdict === 'approve') return draft;
  return { ...draft, status: verdict === 'approve' ? 'approved_for_rehearsal' : 'rejected' };
}

function cancelDraft(draft, reason) {
  validateDraft(draft);
  if (draft.status === 'cancelled' || draft.status === 'rejected') return draft;
  return { ...draft, status: 'cancelled', cancellationReason: required(reason, 'reason', 200) };
}

function safeMarkdown(value, limit) {
  const plain = typeof value === 'string' ? value.slice(0, limit).replace(/\s+/g, ' ').trim() : '';
  return plain.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\`*_{}\[\]()#+.!|\-])/g, '\\$1');
}

function buildRecap(record) {
  const segments = Array.isArray(record?.segments) ? record.segments : [];
  const drafts = (Array.isArray(record?.drafts) ? record.drafts : []).filter(d => d.sourceKind !== 'private-assistant');
  const privateIds = new Set((record?.drafts || []).filter(d => d.sourceKind === 'private-assistant').map(d => d.id));
  const executions = (Array.isArray(record?.executions) ? record.executions : []).filter(e => e.sourceKind !== 'private-assistant' && !privateIds.has(e.draftId));
  const latest = new Map();
  for (const segment of segments) {
    if (!segment || segment.isFinal !== true || typeof segment.id !== 'string') continue;
    latest.delete(segment.id);
    latest.set(segment.id, segment);
  }
  const finalSegments = [...latest.values()];
  const shownSegments = finalSegments.slice(-MAX_RECAP_SEGMENTS);
  const shownDrafts = drafts.slice(-MAX_RECAP_DRAFTS);
  const shownExecutions = executions.slice(-MAX_RECAP_EXECUTIONS);
  const truncated = record?.historyTruncated === true ||
    finalSegments.length > MAX_RECAP_SEGMENTS || drafts.length > MAX_RECAP_DRAFTS ||
    executions.length > MAX_RECAP_EXECUTIONS;
  const shadow = !record?.phase || record.phase === 'shadow';
  const lines = [shadow ? '# Apollo Live shadow recap' : '# Apollo Live meeting recap', '',
    record?.hostVerified === true
      ? 'The meeting provider verified the selected host participant. Transcript labels and words are provider supplied; other speaker identities are not verified.'
      : 'Transcript labels and words are provider supplied. Speaker identity was not verified.', '',
    '## Retained transcript'];
  if (!shownSegments.length) lines.push('', 'No final transcript segments were retained.');
  const speakers = new Map();
  for (const segment of shownSegments) {
    const key = segment.speakerId || segment.speakerLabel || 'unknown';
    if (!speakers.has(key)) speakers.set(key, {
      label: segment.speakerLabel || 'Unknown speaker', id: segment.speakerId || null, words: [],
    });
    speakers.get(key).words.push(safeMarkdown(segment.text, MAX_SOURCE));
  }
  for (const speaker of speakers.values()) {
    const label = safeMarkdown(speaker.label, 100);
    const id = speaker.id ? ` (${safeMarkdown(speaker.id, 200)})` : '';
    lines.push('', `### ${label}${id}`);
    for (const words of speaker.words) lines.push('', `- ${words}`);
  }
  lines.push('', '## Review drafts');
  if (!shownDrafts.length) lines.push('', 'No review drafts were retained.');
  for (const draft of shownDrafts) {
    lines.push('', `- ${safeMarkdown(draft?.status || 'unknown', 40)}: ${safeMarkdown(draft?.summary, MAX_SUMMARY)}`);
  }
  lines.push('', '## Action log');
  if (!shownExecutions.length) lines.push('', 'No action requests were retained.');
  for (const execution of shownExecutions) {
    const operation = safeMarkdown(execution?.operation || 'unknown operation', 80);
    const status = safeMarkdown(execution?.status || 'unknown', 40);
    const queue = execution?.queueStatus ? `; queue state: ${safeMarkdown(execution.queueStatus, 80)}` : '';
    lines.push('', `- ${operation}: ${status}${queue}`);
  }
  if (truncated) lines.push('', 'This recap is incomplete because earlier retained history or display entries were truncated.');
  const confirmedMessages = executions.filter(item => ['meeting.chat', 'meeting.speak'].includes(item?.operation) && item.status === 'confirmed').length;
  const uncertain = executions.filter(item => item?.status === 'unknown_outcome' || item?.status === 'dispatching').length;
  if (shadow && !executions.length) lines.push('', 'Apollo Live sent no messages and completed no actions. Approval means rehearsal review only.');
  else {
    lines.push('', `${confirmedMessages} meeting ${confirmedMessages === 1 ? 'message or speech request has' : 'message or speech requests have'} a confirmed provider receipt. A confirmed queue request means queued, not completed.`);
    if (uncertain) lines.push('', `${uncertain} action ${uncertain === 1 ? 'outcome is' : 'outcomes are'} unconfirmed; verify outside this recap before retrying.`);
    lines.push('', 'Draft review alone does not execute an action.');
  }
  return { markdown: lines.join('\n'), segmentCount: shownSegments.length,
    draftCount: shownDrafts.length, truncated };
}

module.exports = { createPrivateDraft, createDraft, editDraft, reviewDraft, cancelDraft, buildRecap };
