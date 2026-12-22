import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { JSDOM } from 'jsdom';

import Database from 'better-sqlite3';
import express from 'express';

import { NODE_NOTE_THREAD_BUDGET, NodeNoteStore, normalizeNodeNoteInput } from '../src/node-notes.js';
import { mountNodeChannelRoutes } from '../src/routes/node-channel.js';

const LOCAL = '11111111-1111-4111-8111-111111111111';
const NODE_A = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = 'account-one';

function exhaustThread(notes, clock) {
  const first = notes.createOutgoing({ note_type: 'note', body: 'start' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  for (let index = 1; index < NODE_NOTE_THREAD_BUDGET; index++) {
    clock.now += 61_000;
    if (index % 2 === 1) {
      notes.receiveIncoming(normalizeNodeNoteInput({
        note_type: 'note', body: `remote   update ${index}`, thread_id: first.threadId,
      }), { fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL });
    } else {
      notes.createOutgoing({ note_type: 'note', body: `local ${index}`, thread_id: first.threadId },
        { fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A] });
    }
  }
  return first.threadId;
}

test('pausedThreads lists a paused thread with its latest note and drops it once resumed', () => {
  const clock = { now: Date.parse('2026-11-25T12:00:00Z') };
  const db = new Database(':memory:');
  const notes = new NodeNoteStore(db, { now: () => clock.now });
  assert.deepEqual(notes.pausedThreads(), []);
  const threadId = exhaustThread(notes, clock);
  const [paused, ...rest] = notes.pausedThreads();
  assert.equal(rest.length, 0);
  assert.equal(paused.threadId, threadId);
  assert.equal(paused.threadState.paused, true);
  assert.equal(paused.threadState.pauseReason, 'budget_exhausted');
  assert.equal(paused.lastNote.fromNodeId, NODE_A);
  assert.equal(paused.lastNote.preview, `remote update ${NODE_NOTE_THREAD_BUDGET - 1}`);
  notes.recordHumanEngagement(threadId, { reason: 'resume_prompt' });
  assert.deepEqual(notes.pausedThreads(), []);
  db.close();
});

test('GET /api/node-channel/threads/paused returns the paused list', async () => {
  const app = express();
  const threads = [{ threadId: 't1', threadState: { paused: true }, lastNote: null }];
  mountNodeChannelRoutes(app, {
    requireLocalhost: (_req, _res, next) => next(),
    listNodes: () => [],
    listPausedNodeThreads: () => threads,
  });
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/node-channel/threads/paused`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, threads });
  } finally {
    server.close();
  }
});

test('the dashboard prompt keys each pause separately and explains the reason plainly', () => {
  const source = readFileSync(new URL('../src/modules/node-thread-resume-prompt.js', import.meta.url), 'utf8');
  const sandbox = { globalThis: null };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  const prompt = sandbox.nodeThreadResumePrompt;
  const a = prompt._pauseKey({ threadId: 't1', threadState: { pausedAt: '2026-11-25T12:00:00Z' } });
  const b = prompt._pauseKey({ threadId: 't1', threadState: { pausedAt: '2026-11-25T13:00:00Z' } });
  assert.notEqual(a, b, 'a new pause after a resume must prompt again');
  assert.match(prompt._reasonText({ pauseReason: 'budget_exhausted', sessionExchangesUsed: 20, sessionBudget: 20 }), /20 of 20 exchanges/);
  assert.match(prompt._reasonText({ pauseReason: 'no_progress' }), /same evidence/);
  assert.match(prompt._reasonText({ pauseReason: 'rate_limit' }), /one minute/);
});

test('the dashboard loads the resume prompt module', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="modules\/node-thread-resume-prompt\.js"><\/script>/);
});

test('the pop-up appears for a paused thread, resumes it in one click, and stays closed', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'http://localhost' });
  const w = dom.window;
  const thread = {
    threadId: 'aaaaaaaa-1111-4111-8111-111111111111',
    threadState: { paused: true, pauseReason: 'budget_exhausted', pausedAt: '2026-11-25T12:00:00Z', sessionExchangesUsed: 20, sessionBudget: 20 },
    lastNote: { fromLabel: 'Mac', preview: 'Engine back, Threads publish ready.' },
  };
  let paused = [thread];
  const posts = [];
  const notifications = [];
  w.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      paused = [];
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, threads: paused }) };
  };
  w.orbit = { send: (channel, payload) => notifications.push({ channel, payload }) };
  w.document.hasFocus = () => false;
  w.eval(readFileSync(new URL('../src/modules/node-thread-resume-prompt.js', import.meta.url), 'utf8'));

  await w.nodeThreadResumePrompt.poll();
  const dialog = w.document.querySelector('[data-node-thread-resume-prompt]');
  assert.ok(dialog, 'dialog opens');
  assert.match(dialog.textContent, /20 of 20 exchanges/);
  assert.match(dialog.textContent, /Last note from Mac/);
  assert.equal(notifications.length, 1, 'OS notification when Orbit is not in front');
  assert.equal(notifications[0].channel, 'notify:os');

  const resumeButton = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Resume thread');
  resumeButton.click();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, new RegExp(`/api/node-channel/threads/${thread.threadId}/engage$`));
  assert.equal(posts[0].body.reason, 'resume_prompt');
  assert.equal(w.document.querySelector('[data-node-thread-resume-prompt]'), null, 'dialog closes');

  // The same pause never prompts twice, even if the list is stale.
  paused = [thread];
  await w.nodeThreadResumePrompt.poll();
  assert.equal(w.document.querySelector('[data-node-thread-resume-prompt]'), null);

  // A later pause of the same thread prompts again; resuming elsewhere closes it.
  paused = [{ ...thread, threadState: { ...thread.threadState, pausedAt: '2026-11-25T14:00:00Z' } }];
  await w.nodeThreadResumePrompt.poll();
  assert.ok(w.document.querySelector('[data-node-thread-resume-prompt]'));
  paused = [];
  await w.nodeThreadResumePrompt.poll();
  assert.equal(w.document.querySelector('[data-node-thread-resume-prompt]'), null);
  dom.window.close();
});
