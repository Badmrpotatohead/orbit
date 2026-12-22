import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'orbit-runpod-settings-5398-'));
process.env.ORBIT_CONFIG_DIR = configDir;
const {
  mountSettingsRoutes,
  syncClaudeCodeMcpServersForProject,
} = await import('../src/routes/settings.js');

function makeConfig(disabledTools = ['delete-tag']) {
  return {
    port: 4853,
    projectsRoot: join(configDir, 'projects'),
    global_context_dir: join(configDir, 'global'),
    projects: {},
    settings: { preserved: true },
    mcpServers: [
      {
        name: 'runpod',
        type: 'stdio',
        command: 'node',
        args: ['bridge.cjs'],
        env: {},
        enabled: false,
        disabledTools,
      },
      { name: 'other', type: 'http', url: 'https://example.test/mcp', enabled: true },
    ],
  };
}

function writeConfig(value) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(value), 'utf8');
}

function readConfig() {
  return JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
}

function makeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    app[method] = (path, ...handlers) => routes.push({ method: method.toUpperCase(), path, handlers });
  }
  app.findRoute = (method, path) => routes.find((route) => route.method === method && route.path === path);
  return app;
}

async function invoke(route, { body = {}, headers = {}, params = {}, query = {} } = {}) {
  assert.ok(route, 'expected route to be registered');
  const req = { body, headers, params, query };
  const res = {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[String(name).toLowerCase()] = String(value); return this; },
    json(value) { this.payload = value; return this; },
  };

  async function run(index) {
    const handler = route.handlers[index];
    if (!handler || res.payload !== null) return;
    if (handler.length < 3) {
      await handler(req, res);
      return run(index + 1);
    }
    let nextCalled = false;
    await handler(req, res, () => { nextCalled = true; });
    if (nextCalled) await run(index + 1);
  }

  await run(0);
  return res;
}

function mount(liveConfig, {
  enumerate = async () => ({
    ok: true,
    tools: [
      { name: 'delete-tag', description: 'Permanently delete a tag.', ignoredSecret: 'never-return-this' },
      { name: 'list-pods', description: 'List pods.' },
      { name: 'custom.Tool/Ω', description: 'A newly introduced exact-name tool.' },
    ],
  }),
  requireLocalhost = (_req, _res, next) => next(),
} = {}) {
  const app = makeApp();
  mountSettingsRoutes({
    app,
    config: liveConfig,
    requireLocalhost,
    conflictState: new Map(),
    broadcastDeployEvent: () => {},
    syncProjectsFromDisk: () => {},
    getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null,
    resolveCodexBinary: () => null,
    resolveGeminiBinary: () => null,
    antigravityHealthCheck: async () => true,
    getClaudePath: () => null,
    getClaudeCliFound: () => false,
    normalizePromptReviewSettings: () => ({}),
    normalizePromptReviewModel: (model) => model,
    PROMPT_REVIEW_KEY_SERVICE: 'prompt-review',
    __dirname: join(process.cwd(), 'src'),
    enumerateRunpodToolsForOperator: enumerate,
  });
  return app;
}

test.after(() => rmSync(configDir, { recursive: true, force: true }));

test('operator GET returns the unfiltered exact-name inventory with server-side risks and no secret fields', async () => {
  const liveConfig = makeConfig(['delete-tag']);
  writeConfig(liveConfig);
  const app = mount(liveConfig);

  const response = await invoke(app.findRoute('GET', '/api/settings/mcp-servers/runpod/tools'));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.payload, [
    { name: 'delete-tag', description: 'Permanently delete a tag.', disabled: true, risk: 'destructive' },
    { name: 'list-pods', description: 'List pods.', disabled: false, risk: 'read-only' },
    { name: 'custom.Tool/Ω', description: 'A newly introduced exact-name tool.', disabled: false, risk: 'unknown' },
  ]);
  assert.equal(response.headers['x-orbit-config-revision'], Buffer.from(JSON.stringify(['delete-tag'])).toString('base64url'));
  assert.doesNotMatch(JSON.stringify(response.payload), /never-return-this/);
});

test('targeted PUT round-trips an enumerated exact name and preserves every unrelated config field', async () => {
  const liveConfig = makeConfig(['delete-tag']);
  writeConfig(liveConfig);
  const app = mount(liveConfig);
  const getResponse = await invoke(app.findRoute('GET', '/api/settings/mcp-servers/runpod/tools'));

  const response = await invoke(app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools'), {
    body: { disabledTools: ['custom.Tool/Ω'], revision: getResponse.headers['x-orbit-config-revision'] },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.payload.disabledTools, ['custom.Tool/Ω']);
  const saved = readConfig();
  assert.equal(saved.settings.preserved, true);
  assert.deepEqual(saved.mcpServers[1], liveConfig.mcpServers[1]);
  assert.equal(saved.mcpServers[0].enabled, false);
  assert.deepEqual(saved.mcpServers[0].args, ['bridge.cjs']);
  assert.deepEqual(saved.mcpServers[0].disabledTools, ['custom.Tool/Ω']);
  assert.deepEqual(liveConfig.mcpServers[0].disabledTools, ['custom.Tool/Ω']);
});

test('stale revisions cannot overwrite a newer disabled-tools write', async () => {
  const liveConfig = makeConfig(['delete-tag']);
  writeConfig(liveConfig);
  const app = mount(liveConfig);
  const staleRevision = Buffer.from(JSON.stringify(['delete-tag'])).toString('base64url');

  const first = await invoke(app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools'), {
    body: { disabledTools: ['custom.Tool/Ω'], revision: staleRevision },
  });
  assert.equal(first.statusCode, 200);

  const stale = await invoke(app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools'), {
    body: { disabledTools: ['list-pods'], revision: staleRevision },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.payload.refresh, true);
  assert.deepEqual(readConfig().mcpServers[0].disabledTools, ['custom.Tool/Ω']);
});

test('PUT rejects whole-array writes, display labels, and names absent from the exact upstream inventory', async () => {
  const liveConfig = makeConfig(['delete-tag']);
  writeConfig(liveConfig);
  const app = mount(liveConfig);
  const revision = Buffer.from(JSON.stringify(['delete-tag'])).toString('base64url');
  const route = app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools');

  const wholeArray = await invoke(route, {
    body: { disabledTools: ['delete-tag'], revision, mcpServers: [] },
  });
  assert.equal(wholeArray.statusCode, 400);

  const displayLabel = await invoke(route, {
    body: { disabledTools: ['Delete Tag'], revision },
  });
  assert.equal(displayLabel.statusCode, 400);

  const padded = await invoke(route, {
    body: { disabledTools: [' delete-tag '], revision },
  });
  assert.equal(padded.statusCode, 400);
  assert.deepEqual(readConfig().mcpServers[0].disabledTools, ['delete-tag']);
});

test('operator enumeration remains available when tools/list-like names are disabled', async () => {
  const liveConfig = makeConfig(['tools/list']);
  writeConfig(liveConfig);
  let calls = 0;
  const app = mount(liveConfig, {
    enumerate: async () => {
      calls += 1;
      return { ok: true, tools: [{ name: 'delete-tag', description: 'Delete a tag.' }] };
    },
  });

  const response = await invoke(app.findRoute('GET', '/api/settings/mcp-servers/runpod/tools'));
  assert.equal(response.statusCode, 200);
  assert.equal(calls, 1);
  assert.equal(response.payload[0].name, 'delete-tag');
});

test('current exact values can be retained during enumeration outage but new values cannot be added', async () => {
  const liveConfig = makeConfig(['legacy-exact']);
  writeConfig(liveConfig);
  const app = mount(liveConfig, { enumerate: async () => ({ ok: false, reason: 'unavailable' }) });
  const revision = Buffer.from(JSON.stringify(['legacy-exact'])).toString('base64url');
  const route = app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools');

  const retain = await invoke(route, { body: { disabledTools: ['legacy-exact'], revision } });
  assert.equal(retain.statusCode, 200);

  const add = await invoke(route, {
    body: { disabledTools: ['legacy-exact', 'new-name'], revision: retain.payload.revision },
  });
  assert.equal(add.statusCode, 503);
  assert.deepEqual(readConfig().mcpServers[0].disabledTools, ['legacy-exact']);
});

test('localhost/settings authorization runs before either operator endpoint', async () => {
  const liveConfig = makeConfig();
  writeConfig(liveConfig);
  let enumerationCalls = 0;
  const app = mount(liveConfig, {
    enumerate: async () => { enumerationCalls += 1; return { ok: true, tools: [] }; },
    requireLocalhost: (_req, res, _next) => res.status(401).json({ error: 'unauthorized' }),
  });

  const getResponse = await invoke(app.findRoute('GET', '/api/settings/mcp-servers/runpod/tools'));
  const putResponse = await invoke(app.findRoute('PUT', '/api/settings/mcp-servers/runpod/disabled-tools'), {
    body: { disabledTools: [], revision: 'unused' },
  });
  assert.equal(getResponse.statusCode, 401);
  assert.equal(putResponse.statusCode, 401);
  assert.equal(enumerationCalls, 0);
});

test('managed RunPod removal clears the Claude project entry and ownership marker', async () => {
  const projectRoot = join(configDir, 'managed-removal-project');
  const markerDir = join(projectRoot, '.orbit');
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(join(projectRoot, '.mcp.json'), JSON.stringify({
    mcpServers: {
      orbit: { type: 'http', url: 'http://127.0.0.1:4853/mcp' },
      runpod: { type: 'stdio', command: 'node', args: ['bridge.cjs'] },
    },
  }), 'utf8');
  writeFileSync(join(markerDir, 'claude-code-mcp-managed.json'), JSON.stringify({
    managedBy: 'orbit',
    names: ['orbit', 'runpod'],
  }), 'utf8');

  await syncClaudeCodeMcpServersForProject(projectRoot, [], { removeNames: ['runpod'] });

  const projectConfig = JSON.parse(readFileSync(join(projectRoot, '.mcp.json'), 'utf8'));
  const marker = JSON.parse(readFileSync(join(markerDir, 'claude-code-mcp-managed.json'), 'utf8'));
  assert.equal(projectConfig.mcpServers.runpod, undefined);
  assert.deepEqual(projectConfig.mcpServers.orbit, { type: 'http', url: 'http://127.0.0.1:4853/mcp' });
  assert.deepEqual(marker.names, ['orbit']);
});
