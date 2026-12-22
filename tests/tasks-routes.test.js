import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { registerTasksRoutes } from '../src/routes/tasks.js';

function makeHarness(initialTasks = []) {
  const root = join(tmpdir(), `orbit-tasks-routes-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  const tasksPath = join(root, 'tasks.json');
  writeFileSync(tasksPath, JSON.stringify({ tasks: initialTasks }, null, 2), 'utf8');

  const routes = new Map();
  const app = {
    get(path, _middleware, handler) { routes.set(`GET ${path}`, handler); },
    post(path, _middleware, handler) { routes.set(`POST ${path}`, handler); },
    put(path, _middleware, handler) { routes.set(`PUT ${path}`, handler); },
    delete(path, _middleware, handler) { routes.set(`DELETE ${path}`, handler); },
  };
  registerTasksRoutes(app, (_req, _res, next) => next(), tasksPath);

  const invoke = (method, path, { body = {}, params = {} } = {}) => {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `missing route ${method} ${path}`);
    const res = {
      statusCode: 200,
      payload: undefined,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.payload = payload;
        return this;
      },
    };
    handler({ body, params }, res);
    return res;
  };

  return {
    root,
    tasksPath,
    invoke,
    readStoredTasks() {
      return JSON.parse(readFileSync(tasksPath, 'utf8')).tasks;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('POST /tasks persists valid task metadata fields', () => {
  const h = makeHarness();
  try {
    const res = h.invoke('POST', '/tasks', {
      body: {
        text: 'Ship tasks metadata',
        project: 'orbit',
        priority: 'high',
        due: '2026-05-22',
        est: '20m',
        note: 'Needed for sidebar redesign.',
        assignee_node: 'node-chrismac',
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.priority, 'high');
    assert.equal(res.payload.due, '2026-05-22');
    assert.equal(res.payload.est, '20m');
    assert.equal(res.payload.note, 'Needed for sidebar redesign.');
    assert.equal(res.payload.assignee_node, 'node-chrismac');
    assert.equal(res.payload.doneAt, null);
    assert.deepEqual(h.readStoredTasks(), [res.payload]);
  } finally {
    h.cleanup();
  }
});

test('POST /tasks rejects invalid priority and malformed due date', () => {
  const h = makeHarness();
  try {
    const badPriority = h.invoke('POST', '/tasks', {
      body: { text: 'Bad priority', priority: 'urgent' },
    });
    assert.equal(badPriority.statusCode, 400);
    assert.match(badPriority.payload.error, /priority/);

    const badDue = h.invoke('POST', '/tasks', {
      body: { text: 'Bad date', due: '05/22/2026' },
    });
    assert.equal(badDue.statusCode, 400);
    assert.match(badDue.payload.error, /due/);
  } finally {
    h.cleanup();
  }
});

test('PUT /tasks/:id partially merges metadata without wiping existing fields', () => {
  const h = makeHarness([{
    id: 'task_1',
    text: 'Existing task',
    done: false,
    project: 'orbit',
    createdAt: 1,
    priority: 'med',
    due: 'today',
    est: '1h',
    note: null,
    assignee_node: 'node-chrismac',
    doneAt: null,
  }]);
  try {
    const res = h.invoke('PUT', '/tasks/:id', {
      params: { id: 'task_1' },
      body: { note: 'Preserve everything else.' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.note, 'Preserve everything else.');
    assert.equal(res.payload.done, false);
    assert.equal(res.payload.priority, 'med');
    assert.equal(res.payload.due, 'today');
    assert.equal(res.payload.est, '1h');
    assert.equal(res.payload.assignee_node, 'node-chrismac');
    assert.deepEqual(h.readStoredTasks(), [res.payload]);
  } finally {
    h.cleanup();
  }
});

test('PUT /tasks/:id sets doneAt only on the initial false to true transition', () => {
  const originalNow = Date.now;
  const h = makeHarness([{
    id: 'task_1',
    text: 'Toggle task',
    done: false,
    project: null,
    createdAt: 1,
    priority: null,
    due: null,
    est: null,
    note: null,
    assignee_node: null,
    doneAt: null,
  }]);

  try {
    Date.now = () => 1000;
    const firstDone = h.invoke('PUT', '/tasks/:id', {
      params: { id: 'task_1' },
      body: { done: true },
    });
    assert.equal(firstDone.statusCode, 200);
    assert.equal(firstDone.payload.doneAt, 1000);

    Date.now = () => 2000;
    const stillDone = h.invoke('PUT', '/tasks/:id', {
      params: { id: 'task_1' },
      body: { done: true, note: 'Already done.' },
    });
    assert.equal(stillDone.payload.doneAt, 1000);

    Date.now = () => 3000;
    const reopened = h.invoke('PUT', '/tasks/:id', {
      params: { id: 'task_1' },
      body: { done: false },
    });
    assert.equal(reopened.payload.doneAt, 1000);

    Date.now = () => 4000;
    const doneAgain = h.invoke('PUT', '/tasks/:id', {
      params: { id: 'task_1' },
      body: { done: true },
    });
    assert.equal(doneAgain.payload.doneAt, 1000);
  } finally {
    Date.now = originalNow;
    h.cleanup();
  }
});

test('GET /tasks returns null metadata fields for legacy records', () => {
  const h = makeHarness([{
    id: 'legacy',
    text: 'Legacy task',
    done: false,
    project: 'orbit',
    createdAt: 1,
  }]);
  try {
    const res = h.invoke('GET', '/tasks');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, [{
      id: 'legacy',
      text: 'Legacy task',
      done: false,
      project: 'orbit',
      createdAt: 1,
      priority: null,
      due: null,
      est: null,
      note: null,
      assignee_node: null,
      doneAt: null,
    }]);
  } finally {
    h.cleanup();
  }
});
