import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createDraft, editDraft, reviewDraft } = require('../defaults/plugins/orbit-apollo-live/action-ledger.js');
const { createActionExecutor } = require('../defaults/plugins/orbit-apollo-live/execution-engine.js');

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function draft(intent = 'outward', overrides = {}) {
  return createDraft({ sessionId: 'meeting-1', segment: { id: 's1',
    text: 'Hey Apollo, handle this', isFinal: true }, decision: {
    addressed: true, intent, summary: 'Send the report', target: 'orbit',
    body: 'Exact approved words', addressedConfidence: 0.95,
    intentConfidence: 0.9, referentConfidence: 0.9, ...overrides,
  } });
}

function approved(item) {
  return reviewDraft(item, { expectedRevision: item.revision,
    expectedDigest: item.digest, verdict: 'approve' });
}

function harness(item, overrides = {}) {
  const session = { id: 'meeting-1', drafts: [item], executions: [] };
  const calls = { approvals: [], queues: [], chats: [], speaks: [], reads: [], projects: 0, saves: 0 };
  const api = {
    requestApproval: async request => {
      calls.approvals.push(request);
      return overrides.approval ? overrides.approval(request) : { approved: true };
    },
    queuePrompt: async params => {
      calls.queues.push(params);
      return overrides.queue ? overrides.queue(params) : { queued: true, id: 7, status: 'pending_approval' };
    },
    getQueuedPrompt: async id => ({ id, status: 'approved' }),
    getProjects: () => { calls.projects++; return [{ slug: 'orbit', name: 'Orbit' }]; },
    readProjectContextFile: (project, name) => {
      calls.reads.push({ project, name });
      return { exists: true, path: `context/${name}`, content: 'Project context' };
    },
  };
  const provider = {
    sendChat: async (text, options) => {
      calls.chats.push({ text, options });
      return overrides.chat ? overrides.chat(text, options) : { confirmed: true, messageId: 'm1' };
    },
    speak: async (text, options) => {
      calls.speaks.push({ text, options });
      return overrides.speak ? overrides.speak(text, options) : { confirmed: true, utteranceId: 'u1' };
    },
  };
  const executor = createActionExecutor({ api, provider, getSession: () => session,
    save: async () => { calls.saves++; if (overrides.save) await overrides.save(); },
    active: () => overrides.active ? overrides.active() : true });
  const args = operation => ({ sessionId: session.id, draftId: item.id,
    expectedRevision: item.revision, expectedDigest: item.digest, operation });
  return { executor, session, calls, args };
}

test('outward action needs a current approved draft and exact Orbit approval', async () => {
  const pending = draft();
  const first = harness(pending);
  await assert.rejects(first.executor.execute(first.args('queue.create')), /exact draft review/i);
  assert.equal(first.calls.approvals.length, 0);
  const item = approved(pending);
  const h = harness(item);
  const result = await h.executor.execute(h.args('queue.create'));
  assert.equal(result.status, 'confirmed');
  assert.equal(result.approved, true);
  assert.deepEqual(h.calls.queues, [{ project: 'orbit', title: 'Send the report', body: 'Exact approved words' }]);
  assert.equal(h.calls.approvals[0].operation, 'apollo_live_action');
  assert.deepEqual(h.calls.approvals[0].details.params, h.calls.queues[0]);
  assert.equal(h.calls.approvals[0].details.digest, item.digest);
  const again = await h.executor.execute(h.args('queue.create'));
  assert.equal(again.id, result.id);
  assert.equal(h.calls.queues.length, 1);
  const refreshed = await h.executor.refresh();
  assert.equal(refreshed[0].queueStatus, 'approved');
  assert.equal(refreshed[0].result.status, 'approved');
  assert.equal(h.calls.chats.length, 0);
});

test('editing during approval discards the stale approval before dispatch', async () => {
  const gate = deferred();
  const requested = deferred();
  const item = approved(draft());
  const h = harness(item, { approval: () => { requested.resolve(); return gate.promise; } });
  const attempt = h.executor.execute(h.args('meeting.chat'));
  await requested.promise;
  h.session.drafts[0] = editDraft(item, { expectedRevision: 1, body: 'Edited words' });
  gate.resolve({ approved: true });
  const result = await attempt;
  assert.equal(result.status, 'cancelled');
  assert.equal(h.calls.chats.length, 0);
  await assert.rejects(h.executor.execute(h.args('meeting.chat')), /draft changed/i);
});

test('kill during approval or dispatch prevents new calls and records uncertain outcomes', async () => {
  const approvalGate = deferred();
  const requested = deferred();
  const item = approved(draft());
  const waiting = harness(item, { approval: () => { requested.resolve(); return approvalGate.promise; } });
  const pending = waiting.executor.execute(waiting.args('meeting.chat'));
  await requested.promise;
  await waiting.executor.kill();
  approvalGate.resolve({ approved: true });
  assert.equal((await pending).status, 'cancelled');
  assert.equal(waiting.calls.chats.length, 0);

  const sendGate = deferred();
  const sent = deferred();
  const sending = harness(item, { chat: () => { sent.resolve(); return sendGate.promise; } });
  const flight = sending.executor.execute(sending.args('meeting.chat'));
  await sent.promise;
  await sending.executor.kill();
  sendGate.resolve({ confirmed: true, messageId: 'late' });
  assert.equal((await flight).status, 'unknown_outcome');
  assert.equal(sending.calls.chats.length, 1);
  await assert.rejects(sending.executor.execute(sending.args('meeting.chat')), /no longer active/i);
});

test('unconfirmed provider response never becomes success or automatically retries', async () => {
  const item = approved(draft());
  const h = harness(item, { speak: async () => ({ accepted: true }) });
  const result = await h.executor.execute(h.args('meeting.speak'));
  assert.equal(result.status, 'unknown_outcome');
  assert.equal(h.calls.speaks.length, 1);
  assert.equal((await h.executor.execute(h.args('meeting.speak'))).id, result.id);
  assert.equal(h.calls.speaks.length, 1);
});

test('read operations use only draft-bound targets and require no destructive approval', async () => {
  const projects = harness(draft('answer', { target: '', body: '' }));
  assert.equal((await projects.executor.execute(projects.args('project.list'))).status, 'confirmed');
  assert.equal(projects.calls.projects, 1);
  assert.equal(projects.calls.approvals.length, 0);

  const context = harness(draft('research', { target: 'orbit', body: 'brief.md' }));
  assert.equal((await context.executor.execute(context.args('context.read'))).status, 'confirmed');
  assert.deepEqual(context.calls.reads, [{ project: 'orbit', name: 'brief.md' }]);
  assert.equal(context.calls.approvals.length, 0);
  await assert.rejects(context.executor.execute({ ...context.args('context.read'),
    operation: 'shell.exec' }), /allowlist/i);
  const invalid = harness(draft('research', { target: 'orbit', body: '../secret' }));
  await assert.rejects(invalid.executor.execute(invalid.args('context.read')), /context file/i);
});

test('rejected approval and pre-dispatch storage failure never send', async () => {
  const item = approved(draft());
  const denied = harness(item, { approval: async () => ({ approved: false, reason: 'rejected' }) });
  assert.equal((await denied.executor.execute(denied.args('queue.create'))).status, 'denied');
  assert.equal(denied.calls.queues.length, 0);
  const failed = harness(item, { save: async () => { throw new Error('disk full'); } });
  assert.equal((await failed.executor.execute(failed.args('meeting.chat'))).status, 'cancelled');
  assert.equal(failed.calls.approvals.length, 0);
  assert.equal(failed.calls.chats.length, 0);
});

test('restart marks uncertain dispatches without replaying host operations', async () => {
  const item = approved(draft());
  const h = harness(item);
  h.session.executions.push(
    { id: 'a', status: 'dispatching', operation: 'meeting.chat' },
    { id: 'b', status: 'awaiting_approval', operation: 'queue.create' },
  );
  const changed = await h.executor.recover();
  assert.equal(changed.length, 2);
  assert.deepEqual(h.session.executions.map(record => record.status), ['unknown_outcome', 'cancelled']);
  assert.equal(h.calls.chats.length + h.calls.queues.length, 0);
});
