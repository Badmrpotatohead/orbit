import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const orbitRoot = mkdtempSync(join(tmpdir(), 'orbit-agent-discovery-cache-7290-'));
const homeRoot = join(orbitRoot, 'home');
mkdirSync(join(homeRoot, '.claude'), { recursive: true });
process.env.HOME = homeRoot;
process.env.USERPROFILE = homeRoot;
delete process.env.ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG;
const projectsRoot = join(orbitRoot, 'projects');
mkdirSync(projectsRoot, { recursive: true });
writeFileSync(join(orbitRoot, 'config.json'), JSON.stringify({ projectsRoot, projects: {} }));
process.env.ORBIT_CONFIG_DIR = orbitRoot;
process.env.ORBIT_AGENT_SESSIONS = '1';
process.env.ORBIT_IS_PACKAGED = '1';

const routes = await import('../src/routes/agent-sessions.js');
const queue = await import('../src/queue.js');
await queue.initQueue();

function fakeApp() {
  const handlers = new Map();
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (path, guard, handler) => handlers.set(`${method.toUpperCase()} ${path}`, { guard, handler });
  }
  return { app, handlers };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

const mounted = fakeApp();
routes.mountAgentSessionRoutes({ app: mounted.app, requireLocalhost: () => {} });
const agentsRoute = mounted.handlers.get('GET /api/agent-sessions/agents');

async function invoke() {
  const res = response();
  await agentsRoute.handler({ query: {}, params: {}, body: {} }, res);
  return res;
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const result = await predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the Agent Sessions discovery cache');
}

test('Agent Sessions discovery is cached and credential changes invalidate it', async () => {
  const first = await waitFor(async () => {
    const current = await invoke();
    return current.statusCode === 200 ? current : null;
  });
  assert.ok(first.body.computedAt);
  const firstAgents = structuredClone(first.body.agents);

  const started = performance.now();
  const second = await invoke();
  const elapsedMs = performance.now() - started;
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.body.agents, firstAgents);
  assert.ok(elapsedMs < 50, `cached discovery took ${elapsedMs.toFixed(1)}ms`);

  const initialClaude = first.body.agents.find(agent => agent.runnerId === 'claude');
  assert.equal(initialClaude.signedIn, false);
  const configRoot = join(homeRoot, '.claude');
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(join(configRoot, '.credentials.json'), '{}');
  const refreshed = await waitFor(async () => {
    const current = await invoke();
    return current.body.computedAt !== first.body.computedAt ? current : null;
  });
  const claude = refreshed.body.agents.find(agent => agent.runnerId === 'claude');
  assert.equal(claude.signedIn, true);
  assert.equal(claude.reusesExistingLogin, true);
  assert.equal(claude.expectSignIn, false);
  assert.equal(claude.authPlanMode, 'shared-existing-login');
  assert.match(claude.authPlanReason, /same one your terminal uses/);
  assert.doesNotMatch(claude.authPlanReason, /Not established/);
});
