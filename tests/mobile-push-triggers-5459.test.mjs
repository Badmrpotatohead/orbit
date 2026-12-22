import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';

test('production trigger payloads use the established categories, allowlisted URLs, and distinct completion text', async () => {
  const configDir = join(tmpdir(), `orbit-push-triggers-${randomUUID()}`);
  mkdirSync(configDir, { recursive: true });
  process.env.ORBIT_CONFIG_DIR = configDir;

  const push = await import('../src/mobile-push-send.js');
  const finalization = await import('../src/queue-finalization.js');
  const diary = await import('../src/routes/run-diary.js');
  const queue = await import('../src/queue.js');

  const completionPayloads = ['completed', 'partial', 'failed'].map(status => (
    finalization.buildPromptCompletedPushPayload({ project: 'orbit', promptId: 5459, queueRowId: 9607, status })
  ));
  assert.equal(new Set(completionPayloads.map(payload => payload.body)).size, 3);
  for (const payload of completionPayloads) {
    assert.equal(payload.category, 'prompt_completed');
    assert.equal(payload.url, '/mobile/#pipeline');
    assert.deepEqual(payload.data, { project: 'orbit', promptId: '5459' });
    assert.deepEqual(push.validateMobilePushPayload(payload).payload, payload);
  }

  const diaryPayload = diary.buildDiaryUpdatePushPayload({ project: 'orbit', runId: 'run-5459', kind: 'directive' });
  assert.equal(diaryPayload.category, 'diary_update');
  assert.equal(diaryPayload.url, '/mobile/#diary');
  assert.deepEqual(push.validateMobilePushPayload(diaryPayload).payload, diaryPayload);

  const queuePayload = queue.buildQueueUpdatePushPayload({
    type: 'queue:changed', project: 'orbit', id: 9607, status: 'running', prompt_number: 5459,
  });
  assert.equal(queuePayload.category, 'queue_update');
  assert.equal(queuePayload.url, '/mobile/#pipeline');
  assert.deepEqual(push.validateMobilePushPayload(queuePayload).payload, queuePayload);
  const completedQueuePayload = queue.buildQueueUpdatePushPayload({
    type: 'queue:changed', project: 'orbit', id: 9607, status: 'completed', prompt_number: 5459,
  }, { beforeRow: { status: 'running' } });
  assert.match(completedQueuePayload.body, /moved to completed/);
  assert.deepEqual(push.validateMobilePushPayload(completedQueuePayload).payload, completedQueuePayload);

  const delegated = [];
  push.configureMobilePushRuntime({
    ownerNode: () => 'node-5459',
    sender: { async send(...args) { delegated.push(args); return { sent: 1 }; } },
  });
  assert.deepEqual(await push.sendMobilePushNotification('prompt_completed', completionPayloads[0]), { sent: 1 });
  assert.deepEqual(delegated, [['prompt_completed', completionPayloads[0], { ownerNode: 'node-5459' }]]);

  try {
    await queue.initQueue();
  } catch (error) {
    assert.equal(error.code, 'ERR_DLOPEN_FAILED');
    rmSync(configDir, { recursive: true, force: true });
    return;
  }
  const queueCalls = [];
  queue.setQueuePushNotifier(async (...args) => { queueCalls.push(args); });
  const id = queue.enqueue('orbit', '[Orbit] Prompt #5459 — push trigger test', null, 'pending');
  queue.updateStatus(id, 'running');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    queueCalls.map(([category]) => category),
    ['queue_update', 'queue_update'],
    JSON.stringify(queueCalls.map(([, payload]) => payload.body)),
  );
  assert.deepEqual(queueCalls.map(([, payload]) => payload.url), [
    '/mobile/#pipeline', '/mobile/#pipeline',
  ]);
  assert.match(queueCalls[1][1].body, /started running/);

  queue.getDb().close();
  rmSync(configDir, { recursive: true, force: true });
});

test('diary feedback append invokes the diary_update sender hook', async () => {
  const fixtureRoot = join(tmpdir(), `orbit-diary-push-${randomUUID()}`);
  const diaryDir = join(fixtureRoot, 'results', 'diaries');
  mkdirSync(diaryDir, { recursive: true });
  writeFileSync(join(diaryDir, 'run-5459.html'), '<!doctype html><html><body><p>Run</p></body></html>');

  const { mountRunDiaryRoutes } = await import('../src/routes/run-diary.js');
  const calls = [];
  const app = express();
  app.use(express.json());
  mountRunDiaryRoutes({
    app,
    getProjects: () => ({ orbit: { path: fixtureRoot, diaryPath: 'results/diaries' } }),
    sendPush: async (...args) => { calls.push(args); },
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const selected = encodeURIComponent('results/diaries/run-5459.html');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/projects/orbit/diary/feedback?file=${selected}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Check the notification trigger.', kind: 'observation' }),
    });
    assert.equal(response.status, 201);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'diary_update');
    assert.equal(calls[0][1].url, '/mobile/#diary');
    assert.deepEqual(calls[0][1].data, { project: 'orbit', promptId: 'run-5459' });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
