import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-tasks-api-'));

const { registerTasksRoutes } = await import('../src/routes/tasks.js');

const app = express();
app.use(express.json());
registerTasksRoutes(app, (_req, _res, next) => next(), join(tempOrbitDir, 'tasks.json'));

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});

const baseUrl = `http://127.0.0.1:${server.address().port}`;
const tasksPath = join(tempOrbitDir, 'tasks.json');

async function request(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { response, data };
}

try {
  writeFileSync(tasksPath, JSON.stringify({ tasks: [{ id: 'legacy', text: 'Old task', done: false, createdAt: 1 }] }, null, 2), 'utf8');
  const originalLegacyFile = readFileSync(tasksPath, 'utf8');
  const legacyGet = await request('GET', '/tasks');
  assert.equal(legacyGet.response.status, 200);
  assert.deepEqual(
    {
      project: legacyGet.data[0].project,
      priority: legacyGet.data[0].priority,
      due: legacyGet.data[0].due,
      est: legacyGet.data[0].est,
      note: legacyGet.data[0].note,
      assignee_node: legacyGet.data[0].assignee_node,
      doneAt: legacyGet.data[0].doneAt,
    },
    { project: null, priority: null, due: null, est: null, note: null, assignee_node: null, doneAt: null },
  );
  assert.equal(readFileSync(tasksPath, 'utf8'), originalLegacyFile);

  const validPost = await request('POST', '/tasks', {
    text: 'Ship metadata',
    project: 'orbit',
    priority: 'high',
    due: 'today',
    est: '20m',
    note: 'Keep this scoped.',
    assignee_node: 'node-chrismac',
  });
  assert.equal(validPost.response.status, 200);
  assert.equal(validPost.data.priority, 'high');
  assert.equal(validPost.data.due, 'today');
  assert.equal(validPost.data.est, '20m');
  assert.equal(validPost.data.note, 'Keep this scoped.');
  assert.equal(validPost.data.assignee_node, 'node-chrismac');
  assert.equal(validPost.data.doneAt, null);

  for (const due of ['tomorrow', '2026-05-28', null]) {
    const posted = await request('POST', '/tasks', { text: `Due ${due ?? 'none'}`, due });
    assert.equal(posted.response.status, 200);
    assert.equal(posted.data.due, due);
  }

  const invalidPriority = await request('POST', '/tasks', { text: 'Bad priority', priority: 'urgent' });
  assert.equal(invalidPriority.response.status, 400);

  const invalidDate = await request('POST', '/tasks', { text: 'Bad due', due: '05/28/2026' });
  assert.equal(invalidDate.response.status, 400);

  const partialTarget = await request('POST', '/tasks', { text: 'Partial target', priority: 'med' });
  assert.equal(partialTarget.response.status, 200);
  const partialUpdate = await request('PUT', `/tasks/${partialTarget.data.id}`, { note: 'Only note changed', assignee_node: 'node-chrismac' });
  assert.equal(partialUpdate.response.status, 200);
  assert.equal(partialUpdate.data.note, 'Only note changed');
  assert.equal(partialUpdate.data.done, false);
  assert.equal(partialUpdate.data.priority, 'med');
  assert.equal(partialUpdate.data.assignee_node, 'node-chrismac');

  const doneOnce = await request('PUT', `/tasks/${partialTarget.data.id}`, { done: true });
  assert.equal(doneOnce.response.status, 200);
  assert.equal(typeof doneOnce.data.doneAt, 'number');
  const firstDoneAt = doneOnce.data.doneAt;

  const stillDone = await request('PUT', `/tasks/${partialTarget.data.id}`, { done: true, note: 'Still done' });
  assert.equal(stillDone.response.status, 200);
  assert.equal(stillDone.data.doneAt, firstDoneAt);

  const reopened = await request('PUT', `/tasks/${partialTarget.data.id}`, { done: false });
  assert.equal(reopened.response.status, 200);
  assert.equal(reopened.data.doneAt, firstDoneAt);

  const doneAgain = await request('PUT', `/tasks/${partialTarget.data.id}`, { done: true });
  assert.equal(doneAgain.response.status, 200);
  assert.equal(doneAgain.data.doneAt, firstDoneAt);

  const persisted = JSON.parse(readFileSync(tasksPath, 'utf8')).tasks.find(task => task.id === partialTarget.data.id);
  assert.equal(persisted.doneAt, firstDoneAt);

  const longEst = await request('POST', '/tasks', { text: 'Long est', est: 'x'.repeat(21) });
  assert.equal(longEst.response.status, 400);

  const longNote = await request('PUT', `/tasks/${partialTarget.data.id}`, { note: 'x'.repeat(2001) });
  assert.equal(longNote.response.status, 400);

  const longAssignee = await request('POST', '/tasks', { text: 'Long assignee', assignee_node: 'x'.repeat(201) });
  assert.equal(longAssignee.response.status, 400);

  console.log('tasks API metadata checks passed');
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(tempOrbitDir, { recursive: true, force: true });
}
