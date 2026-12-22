import test from 'node:test';
import assert from 'node:assert/strict';

import { mountAgentRoutes } from '../src/routes/agent.js';

function fakeResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('session list route uses the server session authority and removes private child handles', () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
  };
  const privateChild = { pid: 42 };
  const calls = [];
  mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: 'C:\\Sivants Projects\\Orbit' } } },
    activeCodeProcesses: new Map(),
    _pipelineDismissedIds: new Set(),
    getAllSessionsForSlug(slug) {
      calls.push(slug);
      return [{ sessionId: 'orbit--q6477', slug, state: 'completed', _child: privateChild }];
    },
  });

  const handler = routes.get('GET /agent/sessions/:slug');
  const response = fakeResponse();
  handler({ params: { slug: 'orbit' } }, response);

  assert.deepEqual(calls, ['orbit']);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, [{ sessionId: 'orbit--q6477', slug: 'orbit', state: 'completed' }]);
  assert.equal(Object.hasOwn(response.body[0], '_child'), false);
});

test('agent config and manual-session routes use injected server authorities', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
  };
  const diskConfig = { projects: { orbit: {} } };
  const saved = [];
  const manualCalls = [];
  mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: 'C:\\Sivants Projects\\Orbit' } } },
    activeCodeProcesses: new Map(),
    _pipelineDismissedIds: new Set(),
    loadConfig: () => diskConfig,
    saveConfig: (value) => saved.push(value),
    spawnManualSession: async (...args) => {
      manualCalls.push(args);
      return { success: true, sessionId: 'orbit--manual' };
    },
  });

  const configResponse = fakeResponse();
  routes.get('POST /agent/config/:project')({
    params: { project: 'orbit' },
    body: { command: 'codex', args: ['exec'] },
  }, configResponse);
  assert.equal(configResponse.statusCode, 200);
  assert.deepEqual(saved, [diskConfig]);
  assert.deepEqual(diskConfig.projects.orbit.agent, { command: 'codex', args: ['exec'] });

  const sessionResponse = fakeResponse();
  await routes.get('POST /agent/sessions/:slug')({
    params: { slug: 'orbit' },
    body: { label: 'manual', worktreePath: 'C:\\tmp\\run' },
  }, sessionResponse);
  assert.equal(sessionResponse.statusCode, 200);
  assert.deepEqual(sessionResponse.body, { success: true, sessionId: 'orbit--manual' });
  assert.deepEqual(manualCalls, [['orbit', 'manual', { worktreePath: 'C:\\tmp\\run' }]]);
});
