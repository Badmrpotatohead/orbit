'use strict';
// Fit the existing host's 32k request envelope without changing provider budgets.
function summaryContext(record) {
  const finals = record.segments.filter(s => s.isFinal && typeof s.text === 'string' && s.text.trim());
  const transcript = finals.map(s => String(s.speakerLabel || 'Unknown').slice(0, 160) + ': ' + s.text).join('\n');
  const partial = !!record.historyTruncated || transcript.length > 23000;
  const text = transcript.length > 23000 ? transcript.slice(0, 11500) + '\n[Middle transcript omitted]\n' + transcript.slice(-11500) : transcript;
  const segments = [];
  for (let offset = 0; offset < text.length; offset += 3500)
    segments.push({ id: 'summary-excerpt-' + segments.length, text: text.slice(offset, offset + 3500), isFinal: true });
  const issues = record.assistant?.memory?.issues || [];
  let memory = '';
  for (const issue of issues) {
    const line = JSON.stringify({ title: issue.title, summary: issue.summary, status: issue.status }) + '\n';
    if (memory.length + line.length > 3000) break;
    memory += line;
  }
  return { segments, partial, history: memory ? [{ role: 'assistant', text: 'Earlier meeting observations (may be incomplete or superseded):\n' + memory }] : [] };
}

async function summarizeMeeting(runtime, record) {
  if (!record?.assistant || record.endSummary || !['stopped', 'ended'].includes(record.status) ||
      runtime.disposed || runtime.disposing || runtime.storageError || typeof runtime.api.askMeetingAssistant !== 'function') return;
  const context = summaryContext(record);
  const message = { id: record.id + ':summary', role: 'assistant', kind: 'message',
    text: context.segments.length ? 'Preparing meeting summary…' : 'Meeting summary unavailable: no final transcript was captured.',
    sourceSegmentIds: [], status: 'complete' };
  record.assistant.messages.push(message);
  record.endSummary = { status: context.segments.length ? 'pending' : 'empty', partial: context.partial };
  const controller = new AbortController();
  runtime.auxiliary.add(controller);
  const current = () => !controller.signal.aborted && !runtime.disposed && !runtime.disposing && runtime.record === record &&
    runtime.clock() < record.expiresAt && !runtime.storageError;
  try {
    await runtime.persist();
    if (!current() || !context.segments.length) return;
    // Do not race a cancelled live turn on a persistent provider session.
    await runtime.privateAssistant?.pendingPromise;
    if (!current()) return;
    const route = record.assistant.agentRoute || record.assistant.agentId || record.assistant.agent || 'sivants';
    const result = await runtime.api.askMeetingAssistant({
      sessionId: record.id + '.summary', turnId: record.id + ':summary', kind: 'reply',
      agent: route, agentRoute: route, agentId: route, model: record.assistant.model,
      transportState: record.endSummary.transportState,
      saveTransportState: async state => {
        if (!current()) throw new Error('Summary cancelled');
        record.endSummary.transportState = state; await runtime.persist();
        if (!current()) throw new Error('Summary could not be saved');
      },
      message: 'The meeting has ended. Write a concise meeting summary with: overview, decisions, action items with owners and due dates when explicitly stated, and unresolved questions. Say when an owner or date was not agreed. Distinguish participant commitments from completed actions. Do not propose tools, take actions, or invent facts. Return a message, not a follow-up question. ' +
        (context.partial ? 'Transcript coverage is partial; do not imply this covers the entire meeting.' : 'Summarize the supplied captured transcript.'),
      goal: record.assistant.goal || '', project: '', segments: context.segments, history: context.history,
      signal: controller.signal,
    });
    if (!current()) return;
    if (typeof result?.text !== 'string' || !result.text.trim() || result.text.length > 8000 || result.kind === 'none')
      throw new Error('No summary returned');
    message.text = 'Meeting summary\n' + (context.partial ? 'Partial transcript coverage — some discussion is not included.\n\n' : '\n') + result.text.trim();
    record.endSummary.status = 'complete';
    await runtime.persist();
    if (current()) {
      try { await runtime.api.showToast?.('Your meeting summary is ready in Apollo Live.', 'info'); } catch {}
    }
  } catch {
    if (current()) {
      record.endSummary.status = 'unavailable';
      message.text = 'Meeting summary unavailable. The selected assistant could not complete it; your transcript is retained. No automatic retry or provider fallback was used.';
      const notes = record.assistant.memory?.issues || [];
      if (notes.length) message.text += '\n\nSaved running notes (partial; not a final summary):\n' + notes.map(issue => issue.title + ': ' + issue.summary).join('\n\n');
      await runtime.persist();
    }
  } finally {
    runtime.auxiliary.delete(controller);
    try { await runtime.api.closeMeetingAssistant?.(record.id + '.summary'); } catch {}
  }
}
module.exports = { summaryContext, summarizeMeeting };
