// #8612 — Swarm settings: wake-on-note on every machine, changeable from any
// machine. The typed command carries only swarmWakeOnNote and
// swarmWakeCapPerThread, is an owner action (agents and MCP callers are refused),
// is logged on the receiving node, and takes effect without a restart.
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = resolve(root, '.orbit/tmp', `swarm-settings-8612-${randomUUID()}`);
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const SOURCE = '11111111-1111-4111-8111-111111111111'; // node A, the controller
const TARGET = '22222222-2222-4222-8222-222222222222'; // node B, the receiver
const SECRET = 'swarm-settings-fixture-shared-oauth-secret';
const configPath = join(scratch, 'config.json');
writeFileSync(join(scratch, 'node_id'), TARGET);
writeFileSync(configPath, JSON.stringify({ projectsRoot: scratch, settings: { nodeName: 'NodeB', sentinel: 'keep' }, projects: {} }));

const config = await import('../src/config.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const { getLogPath } = await import('../src/logger.js');
const swarm = await import('../src/node-swarm-settings.js');
const { LOCAL_NODE_CAPABILITIES } = await import('../src/node-capabilities.js');
const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const notes = await import('../src/node-notes.js');
const relay = await import('../src/relay-client.js');
const wake = await import('../src/note-wake.js');
const { ProjectOperationJournalV1 } = await import('../src/project-operation-routing.js');
const {
  createLocalWorkspaceDispatcher,
  createWorkspaceDelegationVerifier,
  createWorkspaceMcpDispatcher,
  mountWorkspaceNodeRoutes,
  validateWorkspaceOperation,
} = await import('../src/routes/workspace-node-operations.js');
const { createWorkspaceDesktopProofVerifier } = await import('../src/workspace-desktop-proof.js');
const { createWorkspaceRequestHandler } = await import('../electron/workspace-request.js');
relay.__setRelayNodeNameForTests('NodeB', TARGET);

process.on('exit', () => {
  try { rmSync(scratch, { recursive: true, force: true }); }
  catch (error) { if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error; }
});

// Node B's real settings routes (the receiving node's own save path).
const routes = new Map();
const live = config.loadConfig();
const fakeApp = {
  locals: {},
  ...Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map((method) => [method,
    (route, ...handlers) => routes.set(`${method} ${route}`, handlers.at(-1))])),
};
mountSettingsRoutes({ app: fakeApp, config: live, requireLocalhost(_req, _res, next) { next(); },
  broadcastDeployEvent() {}, syncProjectsFromDisk() {}, getRemoteMcpDevBypassStatus() { return false; },
  resolveSivantsJwt() { return null; }, resolveCodexBinary() {}, resolveGeminiBinary() {},
  antigravityHealthCheck: async () => ({ ok: true }), getClaudePath() {}, getClaudeCliFound() { return false; },
  normalizePromptReviewSettings: (value) => value, normalizePromptReviewModel: (value) => value,
  PROMPT_REVIEW_KEY_SERVICE: 'fixture', __dirname: scratch });

async function invoke(route, body, headers = {}) {
  let status = 200; let payload;
  await routes.get(route)({ body, params: {}, query: {}, headers }, {
    status(code) { status = code; return this; }, json(value) { payload = value; return this; },
  });
  return { status, payload };
}

function diskSettings() {
  return JSON.parse(readFileSync(configPath, 'utf8')).settings;
}

async function listening(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolveListen) => server.once('listening', resolveListen));
  return server;
}

const settle = () => new Promise((resolveTick) => setImmediate(resolveTick));

test('the node advertises node-swarm-settings-v1', () => {
  assert.ok(LOCAL_NODE_CAPABILITIES.includes(swarm.NODE_SWARM_SETTINGS_CAPABILITY));
  assert.equal(swarm.NODE_SWARM_SETTINGS_CAPABILITY, 'node-swarm-settings-v1');
});

test('the command rejects unknown keys, non-boolean wake values and an out-of-range cap', async () => {
  const cases = [
    [{ swarmWakeOnNote: true, maxParallelSessions: 5 }, 'swarm_settings_unknown_key'],
    [{ nodeName: 'Hijacked' }, 'swarm_settings_unknown_key'],
    [{ swarmWakeOnNote: 'true' }, 'swarm_settings_invalid_value'],
    [{ swarmWakeOnNote: 1 }, 'swarm_settings_invalid_value'],
    [{ swarmWakeCapPerThread: 51 }, 'swarm_settings_invalid_value'],
    [{ swarmWakeCapPerThread: -1 }, 'swarm_settings_invalid_value'],
    [{ swarmWakeCapPerThread: 2.5 }, 'swarm_settings_invalid_value'],
    [{ swarmWakeCapPerThread: '6' }, 'swarm_settings_invalid_value'],
    [{}, 'swarm_settings_invalid'],
    [[], 'swarm_settings_invalid'],
    [null, 'swarm_settings_invalid'],
  ];
  for (const [body, code] of cases) {
    assert.equal(swarm.validateSwarmSettingsPatch(body).code, code, JSON.stringify(body));
    // The workspace transport refuses the same bodies before any dispatch.
    assert.equal(validateWorkspaceOperation({ method: 'PUT', path: '/api/swarm-settings', body, idempotencyKey: randomUUID() }), null);
    const before = readFileSync(configPath, 'utf8');
    const result = await invoke('put /api/swarm-settings', body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.payload.error, code);
    assert.equal(readFileSync(configPath, 'utf8'), before, 'a refused write must not touch config.json');
  }
  assert.deepEqual(swarm.validateSwarmSettingsPatch({ swarmWakeOnNote: false, swarmWakeCapPerThread: 0 }).value,
    { swarmWakeOnNote: false, swarmWakeCapPerThread: 0 });
  assert.equal(swarm.validateSwarmSettingsPatch({ swarmWakeCapPerThread: 50 }).ok, true);
});

test('an accepted write persists and the waker sees it without a restart', async () => {
  // installAgentSessionNoteWaker reads settings exactly this way, live.
  const waker = wake.installNoteWaker({ getSettings: () => config.loadConfig().settings || {}, ops: {} });
  assert.equal(wake.noteWakeSettings(waker.getSettings()).enabled, false);
  const result = await invoke('put /api/swarm-settings', { swarmWakeOnNote: true, swarmWakeCapPerThread: 3 });
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.settings, { swarmWakeOnNote: true, swarmWakeCapPerThread: 3 });
  assert.deepEqual(result.payload.previous, { swarmWakeOnNote: false, swarmWakeCapPerThread: 6 });
  assert.equal(diskSettings().swarmWakeOnNote, true);
  assert.equal(diskSettings().swarmWakeCapPerThread, 3);
  assert.equal(diskSettings().sentinel, 'keep', 'other settings are untouched');
  assert.deepEqual(wake.noteWakeSettings(waker.getSettings()), { enabled: true, capPerThread: 3 });
  assert.equal(live.settings.swarmWakeOnNote, true, 'the live config is updated too');
  const read = await invoke('get /api/swarm-settings');
  assert.deepEqual(read.payload.settings, { swarmWakeOnNote: true, swarmWakeCapPerThread: 3 });

  // A stale renderer's whole-settings save can no longer revert it.
  for (const route of ['post /config/settings', 'patch /api/settings']) {
    const stale = await invoke(route, { swarmWakeOnNote: false, swarmWakeCapPerThread: 49 });
    assert.equal(stale.status, 200);
    assert.equal(diskSettings().swarmWakeOnNote, true, route);
    assert.equal(diskSettings().swarmWakeCapPerThread, 3, route);
  }
  wake.installNoteWaker({ getSettings: () => ({}), ops: {} });
});

test('agent-claimed and MCP callers cannot write, locally or remotely', async () => {
  const before = readFileSync(configPath, 'utf8');
  // Local route: a request that identifies itself as an agent session.
  for (const header of ['x-orbit-agent-mcp-scope', 'x-orbit-agent-project', 'x-orbit-project']) {
    const refused = await invoke('put /api/swarm-settings', { swarmWakeOnNote: false }, { [header]: 'orbit' });
    assert.equal(refused.status, 403, header);
    assert.equal(refused.payload.error, 'swarm_settings_owner_only');
  }
  // Receiving node: an MCP call that did not arrive from the relay with an
  // operator delegation (a local agent calling the tool directly, or a forged
  // relay call) is refused before dispatch.
  const dispatch = createWorkspaceMcpDispatcher({
    executeMcpTool: async () => ({ isError: true, content: [] }),
    verifyDelegation: createWorkspaceDelegationVerifier({
      readOwnership: () => ({ nodeId: TARGET, accountId: 'one-account' }),
      readNodeId: () => TARGET,
      readOauthSecret: () => SECRET,
    }),
    dispatchLocal: createLocalWorkspaceDispatcher({ port: 1, swarmSettings: fakeApp.locals.swarmSettings }),
    journal: new ProjectOperationJournalV1({ persist: false }),
  });
  const operation = { method: 'PUT', path: '/api/swarm-settings', body: { swarmWakeOnNote: false }, idempotencyKey: randomUUID() };
  const agentToken = jwt.sign({ iss: 'orbit-node', sub: SOURCE, aud: TARGET, act: 'one-account', scope: 'workspace', cls: 'agent',
    jti: randomUUID(), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 }, SECRET, { algorithm: 'HS256' });
  for (const origin of [
    { origin: 'mcp', sourceNodeId: SOURCE },
    { origin: 'relay', sourceNodeId: SOURCE },
    { origin: 'relay', sourceNodeId: SOURCE, forwardedCredential: { authorization: `Bearer ${agentToken}` } },
  ]) {
    const result = await dispatch('orbit_workspace_operation', operation, {}, origin);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /workspace_authentication_failed/);
  }
  // Controller: the remote write route needs the desktop operator's proof; an
  // agent (bearer token, or loopback without proof) is refused before the relay.
  let relayCalls = 0;
  const source = express();
  const verifyDesktop = createWorkspaceDesktopProofVerifier({
    readOwnership: () => ({ nodeId: SOURCE, accountId: 'one-account' }), readSecret: () => SECRET,
  });
  mountWorkspaceNodeRoutes(source, {
    requireLocalhost: (_req, _res, next) => next(),
    localNodeId: () => SOURCE,
    listNodes: () => [{ nodeId: TARGET, online: true, capabilities: ['node-workspace-v1', 'node-swarm-settings-v1'] }],
    mintDelegation: () => ({ authorization: 'Bearer unused' }),
    requestRemoteMcpTool: async () => { relayCalls += 1; throw new Error('must not be reached'); },
    dispatchLocal: async () => ({ status: 501, body: {} }),
    authorizeController: async (req, nodeId, op) => {
      if (req.headers.authorization) return false;
      return verifyDesktop(req.headers['x-orbit-workspace-desktop-proof'], {
        nodeId, method: req.method, path: req.path, query: req.query, body: req.body ?? null,
        binding: op?.binding || null, idempotencyKey: op?.idempotencyKey || null,
      });
    },
  });
  const server = await listening(source);
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/workspace-nodes/v1/${TARGET}/api/swarm-settings`;
    for (const headers of [
      { 'content-type': 'application/json', 'x-orbit-workspace-idempotency-key': randomUUID() },
      { 'content-type': 'application/json', 'x-orbit-workspace-idempotency-key': randomUUID(), authorization: 'Bearer agent-mcp-token' },
      { 'content-type': 'application/json', 'x-orbit-workspace-idempotency-key': randomUUID(), 'x-orbit-workspace-desktop-proof': 'forged' },
    ]) {
      const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ swarmWakeOnNote: false }) });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error, 'workspace_controller_forbidden');
    }
    assert.equal(relayCalls, 0);
  } finally {
    server.close();
  }
  assert.equal(readFileSync(configPath, 'utf8'), before);
});

test('two nodes: A turns wake-on-note on for B, B changes, logs it, and a note to an idle bound session on B wakes it', async () => {
  await invoke('put /api/swarm-settings', { swarmWakeOnNote: false, swarmWakeCapPerThread: 6 });
  assert.equal(diskSettings().swarmWakeOnNote, false);

  // Node B: the receiving side, wired as server.js wires it.
  const targetDispatch = createWorkspaceMcpDispatcher({
    executeMcpTool: async () => ({ isError: true, content: [] }),
    verifyDelegation: createWorkspaceDelegationVerifier({
      readOwnership: () => ({ nodeId: TARGET, accountId: 'one-account' }),
      readNodeId: () => TARGET,
      readOauthSecret: () => SECRET,
    }),
    dispatchLocal: createLocalWorkspaceDispatcher({
      port: 1,
      swarmSettings: () => fakeApp.locals.swarmSettings,
      describeNode: (nodeId) => (nodeId === SOURCE ? 'NodeA' : null),
    }),
    journal: new ProjectOperationJournalV1({ persist: false }),
  });
  // Node B's waker, reading B's config live, with one idle Orbit-launched Session.
  const typed = [];
  const sessions = new Map([['sess-b', { state: 'idle' }]]);
  wake.installNoteWaker({
    getSettings: () => config.loadConfig().settings || {},
    ops: {
      targetState: (id) => sessions.get(id) || { state: 'not-live' },
      typeInto: (id, text) => { typed.push({ id, text }); return { ok: true }; },
      verifyToken: (id, token) => token === `token-for-${id}`,
    },
  });
  const { db } = notes.getNodeNoteStore();
  wake.ensureNoteWakeSchema(db);
  const lead = relay.identifyNoteAgent({ agent_kind: 'claude', label: 'Lead' }).agent;
  const worker = relay.identifyNoteAgent({ agent_kind: 'codex', label: 'Worker' }).agent;
  const claim = wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-b', agentSessionToken: 'token-for-sess-b' });
  assert.equal(claim.bound, true);
  assert.equal(claim.wakeOnNote, wake.NOTE_WAKE_OFF_TEXT, 'off at first, with the off text pointing at Settings -> Swarm');

  // Node A: the controller, with the real desktop proof and relay delegation.
  let capabilities = ['node-workspace-v1', 'node-swarm-settings-v1'];
  let online = true;
  const source = express();
  const verifyDesktop = createWorkspaceDesktopProofVerifier({
    readOwnership: () => ({ nodeId: SOURCE, accountId: 'one-account' }), readSecret: () => SECRET,
  });
  mountWorkspaceNodeRoutes(source, {
    requireLocalhost: (_req, _res, next) => next(),
    localNodeId: () => SOURCE,
    listNodes: () => [{ nodeId: TARGET, online, capabilities }],
    mintDelegation: () => {
      const issued = Math.floor(Date.now() / 1000);
      return { authorization: `Bearer ${jwt.sign({
        iss: 'orbit-node', sub: SOURCE, aud: TARGET, act: 'one-account',
        scope: 'workspace', cls: 'operator', jti: randomUUID(), iat: issued, exp: issued + 60,
      }, SECRET, { algorithm: 'HS256' })}` };
    },
    // The relay carries the call to B unchanged and stamps the authenticated sender.
    requestRemoteMcpTool: async (_target, tool, operation, { headers }) => targetDispatch(tool, operation, {}, {
      origin: 'relay', sourceNodeId: SOURCE, forwardedCredential: headers,
    }),
    dispatchLocal: async () => ({ status: 501, body: {} }),
    authorizeController: async (req, nodeId, op) => {
      if (req.headers.authorization) return false;
      return verifyDesktop(req.headers['x-orbit-workspace-desktop-proof'], {
        nodeId, method: req.method, path: req.path, query: req.query, body: req.body ?? null,
        binding: op?.binding || null, idempotencyKey: op?.idempotencyKey || null,
      });
    },
  });
  const server = await listening(source);
  try {
    const frame = { url: `http://127.0.0.1:${server.address().port}/dashboard.html` };
    const webContents = { mainFrame: frame };
    const window = { webContents, isDestroyed: () => false };
    const event = { sender: webContents, senderFrame: frame };
    const bridge = createWorkspaceRequestHandler({
      getWindow: () => window,
      getPort: () => server.address().port,
      readOwnership: () => ({ nodeId: SOURCE, accountId: 'one-account' }),
      readSecret: () => SECRET,
    });

    const read = await bridge(event, { nodeId: TARGET, method: 'GET', path: '/api/swarm-settings' });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.settings, { swarmWakeOnNote: false, swarmWakeCapPerThread: 6 });

    const unknown = await bridge(event, { nodeId: TARGET, method: 'PUT', path: '/api/swarm-settings',
      body: { swarmWakeOnNote: true, requireQueueApproval: false }, idempotencyKey: randomUUID() });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'swarm_settings_unknown_key');
    assert.equal(diskSettings().swarmWakeOnNote, false);

    const written = await bridge(event, { nodeId: TARGET, method: 'PUT', path: '/api/swarm-settings',
      body: { swarmWakeOnNote: true }, idempotencyKey: randomUUID() });
    assert.equal(written.status, 200);
    assert.deepEqual(written.body.settings, { swarmWakeOnNote: true, swarmWakeCapPerThread: 6 });
    assert.equal(diskSettings().swarmWakeOnNote, true, "node B's config changed");
    const logText = readFileSync(getLogPath(), 'utf8');
    assert.match(logText, new RegExp(`\\[swarm-settings\\] REMOTE change by desktop operator on node ${SOURCE} \\(NodeA\\): swarmWakeOnNote: false -> true`));

    // No restart: the very next note to the idle bound Session wakes it.
    relay.sendNodeNote({ as_agent: lead.agentId, to: `${TARGET}/${worker.agentId}`, note_type: 'question', body: 'Ready for review?' });
    await settle();
    await settle();
    assert.equal(typed.length, 1);
    assert.equal(typed[0].id, 'sess-b');
    const row = db.prepare(`SELECT * FROM node_note_wakes WHERE agent_id = ? ORDER BY wake_id DESC LIMIT 1`).get(worker.agentId);
    assert.equal(row.outcome, 'woken');
    assert.equal(row.method, 'type');

    // A node without the capability is "needs update", and an offline node is
    // offline: neither is written or reported as changed.
    capabilities = ['node-workspace-v1'];
    const old = await bridge(event, { nodeId: TARGET, method: 'PUT', path: '/api/swarm-settings',
      body: { swarmWakeOnNote: false }, idempotencyKey: randomUUID() });
    assert.equal(old.status, 409);
    assert.equal(old.body.error, 'swarm_settings_needs_update');
    capabilities = ['node-workspace-v1', 'node-swarm-settings-v1'];
    online = false;
    const offline = await bridge(event, { nodeId: TARGET, method: 'GET', path: '/api/swarm-settings' });
    assert.equal(offline.status, 503);
    assert.equal(offline.body.error, 'workspace_node_offline');
    assert.equal(diskSettings().swarmWakeOnNote, true);
  } finally {
    server.close();
    wake.installNoteWaker({ getSettings: () => ({}), ops: {} });
  }
});
