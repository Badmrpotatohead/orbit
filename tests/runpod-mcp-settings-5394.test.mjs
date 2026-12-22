import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'orbit-runpod-settings-'));
process.env.ORBIT_CONFIG_DIR = configDir;
const { mountSettingsRoutes } = await import('../src/routes/settings.js');

function config() {
  return {
    port: 4853, global_context_dir: join(configDir, 'global'), projects: {}, settings: {},
    mcpServers: [{ name: 'runpod', type: 'stdio', command: 'node', args: [], env: {}, enabled: false, disabledTools: ['delete-tag'] }],
  };
}

function writeConfig(value) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(value), 'utf8');
}

function makeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) app[method] = (path, ...handlers) => routes.push({ method: method.toUpperCase(), path, handlers });
  app.findRoute = (method, path) => routes.find((route) => route.method === method && route.path === path);
  return app;
}

async function invoke(route, body = {}) {
  const req = { body, params: {}, query: {}, headers: {} };
  const res = {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[String(name).toLowerCase()] = String(value); return this; },
    json(value) { this.payload = value; return this; },
  };
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler(req, res, resolve));
    else await handler(req, res);
  }
  return res;
}

function mount(liveConfig) {
  const app = makeApp();
  mountSettingsRoutes({
    app, config: liveConfig, requireLocalhost: (_req, _res, next) => next(), conflictState: new Map(),
    broadcastDeployEvent: () => {}, syncProjectsFromDisk: () => {}, getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null, resolveCodexBinary: () => null, antigravityHealthCheck: async () => true,
    getClaudePath: () => null, getClaudeCliFound: () => false, normalizePromptReviewSettings: () => ({}),
    normalizePromptReviewModel: (model) => model, PROMPT_REVIEW_KEY_SERVICE: 'prompt-review', __dirname: join(process.cwd(), 'src'),
    enumerateRunpodToolsForOperator: async () => ({
      ok: true,
      tools: [
        { name: 'delete-tag', description: 'Delete a tag.' },
        { name: 'delete-network-volume', description: 'Delete a network volume.' },
        { name: 'delete-endpoint', description: 'Delete an endpoint.' },
      ],
    }),
  });
  return app;
}

test.after(() => rmSync(configDir, { recursive: true, force: true }));

test('RunPod tool policy updates exact protocol names with a revision and preserves server-off state', async () => {
  const liveConfig = config();
  writeConfig(liveConfig);
  const app = mount(liveConfig);
  const update = app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools');
  const revision = Buffer.from(JSON.stringify(['delete-tag']), 'utf8').toString('base64url');
  const result = await invoke(update, { disabledTools: ['delete-network-volume'], revision });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.payload.disabledTools, ['delete-network-volume']);
  const saved = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.equal(saved.mcpServers[0].enabled, false);
  assert.deepEqual(saved.mcpServers[0].disabledTools, ['delete-network-volume']);
  assert.equal(liveConfig.mcpServers[0].enabled, false);
  assert.deepEqual(liveConfig.mcpServers[0].disabledTools, ['delete-network-volume']);
});

test('RunPod tool policy rejects stale revisions without changing configured names', async () => {
  const liveConfig = config();
  writeConfig(liveConfig);
  const app = mount(liveConfig);
  const update = app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools');
  const result = await invoke(update, { disabledTools: ['delete-endpoint'], revision: 'stale' });
  assert.equal(result.statusCode, 409);
  const saved = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.mcpServers[0].disabledTools, ['delete-tag']);
});

test('RunPod settings UI makes blocking state, outage policy, and fresh-session lifecycle explicit', async () => {
  const source = readFileSync(join(process.cwd(), 'src/modules/settings.js'), 'utf8');
  assert.match(source, /\/api\/settings\/mcp-servers\/runpod\/tools/);
  assert.match(source, /\/api\/settings\/mcp-servers\/runpod\/disabled-tools/);
  assert.match(source, /Blocked.*Allowed/);
  assert.match(source, /RunPod tools could not be refreshed/);
  assert.match(source, /Start a new agent session to apply changes/);
  assert.match(source, /RunPod is off, so none of these tools are available/);
});
