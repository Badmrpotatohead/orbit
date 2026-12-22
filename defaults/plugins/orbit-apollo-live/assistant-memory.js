'use strict';

// Semantic topic matching is performed by the model against this persistent
// ledger. Publication is host-owned: a paraphrase does not create a new revision.
const STATUSES = ['open', 'answered', 'resolved', 'dismissed', 'observation'];
const { createHash } = require('node:crypto');
const evidenceHash = value => createHash('sha256').update(String(value).toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
const key = value => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(value);
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;
function validIssue(issue) {
  return issue && key(issue.topicKey) && text(issue.title, 120) && text(issue.summary, 400) &&
    STATUSES.includes(issue.status) && Array.isArray(issue.sourceSegmentIds) &&
    issue.sourceSegmentIds.length <= 80 && issue.sourceSegmentIds.every(id => typeof id === 'string' && id.length <= 160);
}
function restoreMemory(value) {
  return { issues: (Array.isArray(value?.issues) ? value.issues : []).filter(validIssue).map(issue => ({
    ...issue, sourceSegmentIds: [...issue.sourceSegmentIds], events: Array.isArray(issue.events) ? issue.events : [],
    revision: Number.isInteger(issue.revision) && issue.revision > 0 ? issue.revision : 1,
    deliveredRevision: Number.isInteger(issue.deliveredRevision) ? issue.deliveredRevision : 0
  })) };
}
function memoryContext(memory) {
  return memory.issues.map(({ topicKey, title, summary, status, revision, deliveredRevision, answer }) =>
    ({ topicKey, title, summary, status, revision, deliveredRevision, ...(answer ? { answer: answer.slice(0, 400) } : {}) }));
}
function applyAnalysis(memory, result, job) {
  const updates = Array.isArray(result.issueUpdates) ? result.issueUpdates : [];
  const revisions = new Set();
  for (const update of updates) {
    if (!validIssue(update) || (job.kind !== 'reply' && !update.sourceSegmentIds.length) ||
        update.sourceSegmentIds.some(id => !job.fingerprints.has(id))) continue;
    let issue = memory.issues.find(item => item.topicKey === update.topicKey);
    // Exact titles cannot evade the ledger by changing a topic key.
    issue ||= memory.issues.find(item => item.title.toLowerCase() === update.title.toLowerCase());
    if (!issue) {
      issue = { topicKey: update.topicKey, title: update.title, summary: update.summary, status: update.status,
        sourceSegmentIds: [...update.sourceSegmentIds], revision: 1, deliveredRevision: 0, events: [] };
      memory.issues.push(issue);
      revisions.add(issue.topicKey);
    } else {
      const newEvidence = (job.kind === 'reply' && job.message?.text && issue.privateMessageHash !== evidenceHash(job.message.text)) ||
        update.sourceSegmentIds.some(id => job.freshIds.has(id) &&
          !(issue.evidenceHashes || []).includes(evidenceHash(JSON.parse(job.fingerprints.get(id)).text)));
      const material = update.materialChange === true && text(update.changeReason, 300) &&
        update.previousSummary === issue.summary && update.summary !== issue.summary &&
        newEvidence;
      if (['answered', 'resolved', 'dismissed'].includes(issue.status) &&
          ['open', 'observation'].includes(update.status) && !material) continue;
      if (issue.status === 'dismissed' && !material) continue;
      if (material) { issue.revision++; revisions.add(issue.topicKey); }
      if (issue.summary === update.summary && issue.status === update.status) continue;
      issue.summary = update.summary;
      issue.status = update.status;
      issue.sourceSegmentIds = [...update.sourceSegmentIds];
    }
    issue.evidenceHashes = update.sourceSegmentIds.map(id => evidenceHash(JSON.parse(job.fingerprints.get(id)).text));
    if (job.message) issue.privateMessageHash = evidenceHash(job.message.text);
    issue.events.push({ status: issue.status, summary: issue.summary, sourceSegmentIds: [...update.sourceSegmentIds],
      ...(text(update.changeReason, 300) ? { changeReason: update.changeReason } : {}) });
  }
  const attention = result.attention;
  const issue = memory.issues.find(item => item.topicKey === attention?.topicKey);
  // Direct answers never pass through a proactive suppression rule.
  if (job.kind !== 'proactive') return { publish: result.kind !== 'none', issue };
  if (!issue || !['risk', 'clarification', 'research', 'opportunity'].includes(attention?.reason) || attention?.urgency !== 'now' ||
      (job.quiet && ['clarification', 'opportunity'].includes(attention.reason)) ||
      ['answered', 'resolved', 'dismissed', 'observation'].includes(issue.status) ||
      (issue.deliveredRevision >= issue.revision && !revisions.has(issue.topicKey))) return { publish: false, issue };
  return { publish: result.kind !== 'none', issue };
}
function recordDelivery(issue, message) {
  if (!issue) return;
  issue.deliveredRevision = issue.revision;
  issue.answer = message.text;
  issue.events.push({ status: 'raised', summary: message.text, sourceSegmentIds: message.sourceSegmentIds,
    messageId: message.id });
  message.topicKey = issue.topicKey;
}
function dismiss(memory, topicKey) {
  const issue = memory.issues.find(item => item.topicKey === topicKey);
  if (!issue) throw new Error('This suggestion topic is no longer available.');
  if (issue.status === 'dismissed') return;
  issue.status = 'dismissed';
  issue.events.push({ status: 'dismissed', summary: 'Dismissed by the private user', sourceSegmentIds: [] });
}
module.exports = { restoreMemory, memoryContext, applyAnalysis, recordDelivery, dismiss };
