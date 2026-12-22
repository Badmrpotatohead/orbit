import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const configDir = join(process.cwd(), '.orbit', 'tmp', 'operator-errors-6208');
await mkdir(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const { toUserFacingError } = await import('../src/user-facing-errors.js');
const { mountAgentRoutes } = await import('../src/routes/agent.js');

function mountedRoutes() {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
  };
  mountAgentRoutes({
    app,
    config: { projects: {} },
    activeCodeProcesses: new Map(),
    _pipelineDismissedIds: new Set(),
  });
  return routes;
}

test.after(async () => {
  await rm(configDir, { recursive: true, force: true });
});

test('#6208 user-facing errors reach the redacted operator feed with a known cause', () => {
  const error = new Error('GitHub OAuth is not configured; token=super-secret; vault://github/oauth/config.json');
  error.stack = `${error.message}\n    at start (/Users/operator/orbit/oauth.js:2:1)`;
  toUserFacingError(error, 'electron-ipc');

  const handler = mountedRoutes().get('GET /agent/operator-errors');
  assert.equal(typeof handler, 'function');
  let body = null;
  handler({}, { json(value) { body = value; } });

  assert.equal(body.ok, true);
  const entry = body.items.find(item => item.referenceId === 'electron-ipc');
  assert.ok(entry);
  assert.match(entry.message, /Something went wrong starting this prompt/);
  assert.match(entry.cause, /GitHub OAuth is not configured/);
  assert.match(entry.cause, /token=\[redacted\]/);
  assert.match(entry.cause, /\[vault reference\]/);
  assert.doesNotMatch(JSON.stringify(entry), /super-secret|config\.json|\/Users\/operator/);
});
