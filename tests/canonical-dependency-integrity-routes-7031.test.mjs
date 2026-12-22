import test from 'node:test';
import assert from 'node:assert/strict';

import { mountCanonicalDependencyIntegrityRoutes } from '../src/routes/dependency-integrity.js';

function routeHarness() {
  const routes = new Map();
  const app = {
    post(path, ...handlers) {
      routes.set(`POST ${path}`, handlers);
    },
  };
  return { app, routes };
}

function responseHarness() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

function invoke(handlers, req) {
  const res = responseHarness();
  let index = 0;
  const next = () => handlers[index++]?.(req, res, next);
  next();
  return res;
}

test('Prompt #7031: dependency canary reset is localhost-only and targets one project', () => {
  const { app, routes } = routeHarness();
  const resetRoots = [];
  const requireLocalhost = (req, res, next) => {
    if (req.ip !== '127.0.0.1') return res.status(403).json({ error: 'localhost_only' });
    return next();
  };
  mountCanonicalDependencyIntegrityRoutes({
    app,
    requireLocalhost,
    getProjects: () => ({
      alpha: { path: 'C:\\projects\\alpha' },
      beta: { path: 'C:\\projects\\beta' },
    }),
    resetMonitor: options => {
      resetRoots.push(options.projectRoot);
      return { rearmed: true, reason: 'rearmed', status: { healthy: true } };
    },
  });

  const handlers = routes.get('POST /api/projects/:slug/dependency-canary/reset');
  assert.equal(handlers.length, 2);

  const local = invoke(handlers, { ip: '127.0.0.1', params: { slug: 'alpha' } });
  assert.equal(local.statusCode, 200);
  assert.equal(local.payload.ok, true);
  assert.equal(local.payload.project, 'alpha');
  assert.deepEqual(resetRoots, ['C:\\projects\\alpha']);

  const remote = invoke(handlers, { ip: '203.0.113.7', params: { slug: 'beta' } });
  assert.equal(remote.statusCode, 403);
  assert.deepEqual(resetRoots, ['C:\\projects\\alpha'], 'remote requests must not reach the reset function');
});
