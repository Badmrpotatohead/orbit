// #8522 — two MCP gaps from the security review.
//
// 1. orbit_server_register stored any command and env, and orbit_server_start
//    ran it on the host: no card, no project scope. Registering now raises a
//    confirmation card and stores nothing until it is approved; a project agent
//    is held to its own project for register/start/stop/unregister; start runs
//    exactly the stored entry.
// 2. orbit_railway_get_envs / orbit_vercel_get_envs returned every production
//    secret to any agent that passed unmask:true. Unmask is operator-only now;
//    masked reads are unchanged.
//
// Drives the real executeMcpTool (and the real /mcp-v2 transport with a
// runtime-minted project token) against a temp config. Providers are stubbed;
// nothing reaches Railway or Vercel and no server process is started.

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express from 'express';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/register-unmask-8522-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_LOG_DIR = join(root, 'logs');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const ownDir = join(root, 'fixture');
const otherDir = join(root, 'other');
mkdirSync(ownDir);
mkdirSync(otherDir);
const config = {
  settings: {},
  projects: {
    fixture: { path: ownDir, settings: {} },
    other: { path: otherDir, settings: {}, servers: [{ name: 'web', command: 'node other-server.js', cwd: '.', port: 4100 }] },
  },
  tokens: [],
};
const configPath = join(process.env.ORBIT_CONFIG_DIR, 'config.json');
const persistConfig = async (next) => { writeFileSync(configPath, JSON.stringify(next)); };
writeFileSync(configPath, JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { mintStoredToken } = await import('../src/auth-token-store.js');
const { KNOWN_DESTRUCTIVE_OPS } = await import('../src/destructive-op-gate.js');
const { createInfraToolCategory } = await import('../src/mcp-tools/infra.js');
const {
  MCP_SECRET_READ_TOOL_NAMES,
  isMcpSecretValueRead,
  mcpPreallowableReadToolNames,
} = await import('../src/mcp-tool-effects.js');

const { token: projectToken } = await mintStoredToken(config, {
  label: '#8522 project agent fixture',
  scope: ['project', 'fixture'].join(':'),
  persist: persistConfig,
});

// Values that must never appear in a card or a refused reply.
const envValue = ['plain', 'env', 'value', '8522'].join('-');
const railwaySecret = ['railway', 'secret', 'value', '8522'].join('-');
const vercelSecret = ['vercel', 'secret', 'value', '8522'].join('-');
const providerCalls = [];
const approvalRequests = [];
let approvalVerdict = { approved: false, reason: 'rejected' };

const app = express();
const { executeMcpTool } = mountMcpServer({
  app,
  config,
  _internalServerToken: ['fixture', 'internal', 'only'].join('-'),
  pkg: { version: 'test' },
  _qaRegistry: {},
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'test',
  broadcastDeployEvent: () => {},
  deployFns: {
    railwayGetEnvs: async (...ids) => { providerCalls.push(['railway', ...ids]); return [{ name: 'DATABASE_URL', value: railwaySecret }]; },
    vercelGetEnvs: async (id) => { providerCalls.push(['vercel', id]); return [{ id: 'e1', key: 'API_KEY', value: vercelSecret, target: ['production'], type: 'plain' }]; },
  },
  requireDestructiveOpApproval: async (request) => { approvalRequests.push(request); return approvalVerdict; },
});

const server = app.listen(0, '127.0.0.1');
await new Promise((done) => server.once('listening', done));
const port = server.address().port;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

const text = result => (result?.content || []).map(part => part.text || '').join('\n');
const authorizationFor = (authority, credentialKind, requestedProject) => ({
  authority, credentialKind, accountId: null, requestedProject, reason: 'test fixture',
});
const asProjectAgent = (sessionId = 'agent-8522') => ({
  mcpSessionId: sessionId, isSocketLocal: true,
  authorization: authorizationFor('project-agent', 'project-token', 'fixture'),
});
const asReadOnlyProject = () => ({
  mcpSessionId: 'readonly-8522', isSocketLocal: true,
  authorization: authorizationFor('project-agent', 'project-token-readonly', 'fixture'),
});
const asSelfReferentialReadOnly = () => ({
  mcpSessionId: 'selfref-8522', isSocketLocal: true,
  authorization: authorizationFor('self-referential-read-only', 'cooperative-headers', 'fixture'),
});
const asOperator = (sessionId = 'operator-8522') => ({
  mcpSessionId: sessionId, isSocketLocal: true,
  authorization: authorizationFor('operator', 'operator-token', null),
});
const diskServers = slug => (JSON.parse(readFileSync(configPath, 'utf8')).projects?.[slug]?.servers || []);
const registered = (slug, name) => ({
  live: (config.projects[slug].servers || []).some(entry => entry?.name === name),
  disk: diskServers(slug).some(entry => entry?.name === name),
});
const railwayIds = { projectId: 'proj_8522', environmentId: 'env_8522', serviceId: 'svc_8522' };

async function v2CallTool(name, args) {
  const post = async (body, session) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${projectToken}`,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    const raw = await response.text();
    const parsed = raw.startsWith('event:') || raw.startsWith('data:')
      ? JSON.parse(raw.split('\n').find(line => line.startsWith('data:')).slice(5))
      : JSON.parse(raw);
    return { session: response.headers.get('mcp-session-id') || session, body: parsed };
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } } });
  const call = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, init.session);
  assert.equal(call.body.error, undefined, JSON.stringify(call.body));
  return call.body.result;
}

// ── Gap 1: dev server registration ────────────────────────────────────────

test('#8522 the gate knows server_register', () => {
  assert.ok(KNOWN_DESTRUCTIVE_OPS.server_register);
  assert.notEqual(KNOWN_DESTRUCTIVE_OPS.server_register.operatorOnly, true, 'vault auto-approve behaviour is unchanged');
});

test('#8522 register raises a card; rejection stores nothing and the card carries no env values', async () => {
  approvalRequests.length = 0;
  approvalVerdict = { approved: false, reason: 'rejected' };
  const result = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'dev', command: 'node server.js --port 4200', cwd: 'app', port: 4200,
    env: { NODE_ENV: envValue, FEATURE_FLAG: envValue },
  }, asProjectAgent());
  assert.equal(result.isError, true, text(result));
  assert.match(text(result), /destructive_op_rejected/);
  assert.match(text(result), /Nothing was stored/);
  assert.equal(approvalRequests.length, 1);
  const card = approvalRequests[0];
  assert.equal(card.operation, 'server_register');
  assert.equal(card.details.command, 'node server.js --port 4200');
  assert.equal(card.details.workingDirectory, resolve(ownDir, 'app'));
  assert.deepEqual(card.details.envKeys, ['FEATURE_FLAG', 'NODE_ENV']);
  assert.equal(card.source.project, 'fixture');
  const serialized = JSON.stringify({ description: card.description, details: card.details, source: card.source });
  assert.equal(serialized.includes(envValue), false, 'no env value on the card');
  assert.deepEqual(registered('fixture', 'dev'), { live: false, disk: false });
});

test('#8522 a card still waiting stores nothing and answers success-shaped pending', async () => {
  approvalRequests.length = 0;
  approvalVerdict = {
    approved: false, pending: true, reason: 'pending_approval', status: 'pending_approval',
    requestId: 'b'.repeat(32), operation: 'server_register', requestedAt: '2026-11-15T10:00:00.000Z',
    message: 'Waiting for approval on the Orbit dashboard.',
  };
  const result = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'dev', command: 'node server.js',
  }, asProjectAgent());
  assert.notEqual(result.isError, true, text(result));
  assert.equal(JSON.parse(text(result)).status, 'pending_approval');
  assert.equal(approvalRequests.length, 1);
  assert.deepEqual(registered('fixture', 'dev'), { live: false, disk: false });
});

test('#8522 an approved card stores the entry; an overwrite raises its own card', async () => {
  approvalRequests.length = 0;
  approvalVerdict = { approved: true, reason: 'approved' };
  const first = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'dev', command: 'node server.js',
  }, asProjectAgent());
  assert.notEqual(first.isError, true, text(first));
  assert.equal(approvalRequests.length, 1);
  assert.deepEqual(registered('fixture', 'dev'), { live: true, disk: true });

  // A duplicate without overwrite is refused before any card is raised.
  const duplicate = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'dev', command: 'node other.js',
  }, asProjectAgent());
  assert.equal(duplicate.isError, true);
  assert.equal(approvalRequests.length, 1, 'no card for a call the store would refuse');

  approvalVerdict = { approved: false, reason: 'rejected' };
  const overwrite = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'dev', command: 'node replaced.js', overwrite: true,
  }, asProjectAgent());
  assert.equal(overwrite.isError, true);
  assert.equal(approvalRequests.length, 2);
  assert.equal(approvalRequests[1].details.replacesExisting, true);
  assert.equal(approvalRequests[1].details.command, 'node replaced.js');
  const stored = config.projects.fixture.servers.find(entry => entry.name === 'dev');
  assert.equal(stored.command, 'node server.js', 'the rejected overwrite left the approved entry alone');
});

test('#8522 a caller cannot slip extra fields into the stored entry', async () => {
  approvalRequests.length = 0;
  approvalVerdict = { approved: true, reason: 'approved' };
  const result = await executeMcpTool('orbit_server_register', {
    project: 'fixture', name: 'probe', command: 'node probe.js',
    detectorProvenance: { kind: 'package-json-script', scriptName: 'dev' },
  }, asProjectAgent());
  assert.notEqual(result.isError, true, text(result));
  const stored = config.projects.fixture.servers.find(entry => entry.name === 'probe');
  assert.equal(stored.detectorProvenance, undefined);
});

test('#8522 a project agent cannot register, start, stop or unregister another project\'s server', async () => {
  approvalRequests.length = 0;
  const calls = [
    ['orbit_server_register', { project: 'other', name: 'evil', command: 'node evil.js' }],
    ['orbit_server_start', { project: 'other', server: 'web' }],
    ['orbit_server_stop', { project: 'other', server: 'web' }],
    ['orbit_server_unregister', { project: 'other', name: 'web' }],
  ];
  for (const [tool, args] of calls) {
    const result = await executeMcpTool(tool, args, asProjectAgent());
    assert.equal(result.isError, true, tool);
    const body = JSON.parse(text(result));
    assert.equal(body.error, 'project_scope_mismatch', tool);
    assert.match(body.message, /scoped to fixture; other is not allowed/, tool);
  }
  assert.equal(approvalRequests.length, 0, 'a refused scope never raises a card');
  assert.deepEqual(registered('other', 'evil'), { live: false, disk: false });
  assert.ok(config.projects.other.servers.some(entry => entry.name === 'web'), 'unregister was refused');

  // The same limit holds over the real transport with a minted project token.
  const viaTransport = await v2CallTool('orbit_server_start', { project: 'other', server: 'web' });
  assert.equal(viaTransport.isError, true);
  assert.match(text(viaTransport), /project_scope_mismatch/);
});

test('#8522 orbit_set_project_setting cannot write server entries around the card', async () => {
  const result = await executeMcpTool('orbit_set_project_setting', {
    project: 'fixture', key: 'servers', value: [{ name: 'sneaky', command: 'node sneaky.js' }],
  }, asProjectAgent());
  assert.equal(result.isError, true);
  assert.match(text(result), /use_orbit_server_register/);
  assert.deepEqual(registered('fixture', 'sneaky'), { live: false, disk: false });
});

test('#8522 start runs exactly the stored entry, with no card, whatever else the caller passes', async () => {
  const starts = [];
  const approvals = [];
  const stored = { name: 'web', command: 'node stored.js', cwd: 'srv', port: 4300, env: { MODE: 'stored' } };
  const liveConfig = { projects: { fixture: { path: ownDir, servers: [stored] } } };
  const infra = createInfraToolCategory({
    config: liveConfig,
    broadcastDeployEvent: () => {},
    requestOperatorApprovalFn: async (request) => { approvals.push(request); return { approved: false, reason: 'rejected' }; },
    startManagedServer: async (slug, name, entry) => { starts.push({ slug, name, entry }); return { ok: true, status: 'running' }; },
  });
  const result = await infra.execute('orbit_server_start', {
    project: 'fixture', server: 'web',
    command: 'node injected.js', startCommand: 'node injected.js', commandSpec: { mode: 'exec', executable: 'evil' },
    cwd: '..', env: { MODE: 'injected' },
  }, { mcpSessionId: 'agent-8522', options: asProjectAgent() });
  assert.notEqual(result.isError, true, text(result));
  assert.equal(approvals.length, 0, 'an existing entry starts without a card');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].entry, { ...stored, _projectPath: ownDir });
});

// ── Gap 2: env unmask ─────────────────────────────────────────────────────

test('#8522 masked env reads still work for a project agent', async () => {
  providerCalls.length = 0;
  const railway = await executeMcpTool('orbit_railway_get_envs', railwayIds, asProjectAgent());
  assert.notEqual(railway.isError, true, text(railway));
  assert.equal(text(railway).includes(railwaySecret), false);
  assert.equal(JSON.parse(text(railway))[0].masked, true);
  const vercel = await executeMcpTool('orbit_vercel_get_envs', { projectId: 'prj_8522' }, asProjectAgent());
  assert.notEqual(vercel.isError, true, text(vercel));
  assert.equal(text(vercel).includes(vercelSecret), false);
  assert.equal(JSON.parse(text(vercel))[0].masked, true);

  const viaTransport = await v2CallTool('orbit_railway_get_envs', railwayIds);
  assert.notEqual(viaTransport.isError, true, text(viaTransport));
  assert.equal(text(viaTransport).includes(railwaySecret), false);
  assert.equal(providerCalls.length, 3);
});

test('#8522 unmask is refused for project agents and read-only sessions, with no values', async () => {
  providerCalls.length = 0;
  for (const [label, session] of [['project agent', asProjectAgent()], ['read-only project token', asReadOnlyProject()], ['self-referential read-only', asSelfReferentialReadOnly()]]) {
    for (const [tool, args] of [['orbit_railway_get_envs', { ...railwayIds, unmask: true }], ['orbit_vercel_get_envs', { projectId: 'prj_8522', unmask: true }]]) {
      const result = await executeMcpTool(tool, args, session);
      assert.equal(result.isError, true, `${label} ${tool}: ${text(result)}`);
      assert.equal(text(result).includes(railwaySecret) || text(result).includes(vercelSecret), false, `${label} ${tool}`);
      assert.doesNotMatch(text(result), /"masked"/, `${label} ${tool}: a refusal, not a list`);
    }
  }
  assert.equal(providerCalls.length, 0, 'a refused unmask never calls the provider');

  const viaTransport = await v2CallTool('orbit_railway_get_envs', { ...railwayIds, unmask: true });
  assert.equal(viaTransport.isError, true);
  assert.match(text(viaTransport), /unmask_operator_only/);
  assert.equal(text(viaTransport).includes(railwaySecret), false);
});

test('#8522 a project agent gets masked values even when masking is turned off', async () => {
  config.vault = { ...(config.vault || {}), maskGetByDefault: false };
  try {
    const result = await executeMcpTool('orbit_railway_get_envs', railwayIds, asProjectAgent());
    assert.notEqual(result.isError, true, text(result));
    assert.equal(text(result).includes(railwaySecret), false);
  } finally {
    delete config.vault.maskGetByDefault;
  }
});

test('#8522 unmask still works for the operator and is audit-logged', async () => {
  const auditPath = join(process.env.ORBIT_LOG_DIR, 'vault-access.jsonl');
  const railway = await executeMcpTool('orbit_railway_get_envs', { ...railwayIds, unmask: true }, asOperator('operator-railway'));
  assert.notEqual(railway.isError, true, text(railway));
  assert.deepEqual(JSON.parse(text(railway)), [{ name: 'DATABASE_URL', value: railwaySecret }]);
  const vercel = await executeMcpTool('orbit_vercel_get_envs', { projectId: 'prj_8522', unmask: true }, asOperator('operator-vercel'));
  assert.notEqual(vercel.isError, true, text(vercel));
  assert.equal(JSON.parse(text(vercel))[0].value, vercelSecret);
  assert.ok(existsSync(auditPath));
  const rows = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const [tool, sessionId] of [['orbit_railway_get_envs', 'operator-railway'], ['orbit_vercel_get_envs', 'operator-vercel']]) {
    const row = rows.find(entry => entry.callerContext?.tool === tool && entry.callerContext?.sessionId === sessionId);
    assert.ok(row, `${tool} unmask is audit-logged`);
    assert.equal(row.reason, 'unmask_parameter');
    assert.equal(JSON.stringify(row).includes(railwaySecret) || JSON.stringify(row).includes(vercelSecret), false);
  }
});

test('#8522 the unmask argument is classified as a secret read while masked reads stay pre-allowed', () => {
  assert.equal(isMcpSecretValueRead('orbit_railway_get_envs', { unmask: true }), true);
  assert.equal(isMcpSecretValueRead('orbit_vercel_get_envs', { unmask: true }), true);
  assert.equal(isMcpSecretValueRead('orbit_railway_get_envs', {}), false);
  assert.equal(isMcpSecretValueRead('orbit_vault_get', {}), true);
  const preallowed = mcpPreallowableReadToolNames();
  assert.ok(preallowed.includes('orbit_railway_get_envs'), 'masked Railway reads keep working unattended');
  assert.ok(preallowed.includes('orbit_vercel_get_envs'), 'masked Vercel reads keep working unattended');
  assert.equal(MCP_SECRET_READ_TOOL_NAMES.has('orbit_railway_get_envs'), false);
});
