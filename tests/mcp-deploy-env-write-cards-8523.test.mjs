// #8523 — Railway/Vercel deploys and env-variable writes over MCP raise the
// same confirmation card orbit_vercel_deploy does.
//
// These tests drive the real executeMcpTool against the REAL destructive-op
// gate (its fingerprinting, stored results and replay denials), with every
// provider call stubbed. No request ever reaches Railway or Vercel: provider
// functions are injected stubs and globalThis.fetch refuses any provider host.

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildToolCallRecord } from '../src/agent-scorecard/record.js';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/deploy-cards-8523-'));
const orbitConfigDir = join(root, 'config');
mkdirSync(orbitConfigDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
process.env.ORBIT_LOG_DIR = join(root, 'logs');

// Any provider request is a test failure; nothing here may go to the network.
const providerFetches = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const href = String(url?.url || url);
  if (/vercel\.com|railway\.app/i.test(href)) providerFetches.push({ href, init });
  throw new Error(`network disabled in #8523 test: ${href}`);
};

const project = 'fixture8523';
const projects = {
  [project]: {
    path: join(root, 'project'),
    settings: {},
    vercelProjectId: 'prj_fixture8523',
    railwayProjectId: 'rwp_fixture8523',
    railwayServiceId: 'rws_fixture8523',
    railwayEnvironmentId: 'rwe_fixture8523',
  },
};
mkdirSync(projects[project].path, { recursive: true });
writeFileSync(join(orbitConfigDir, 'config.json'), JSON.stringify({ settings: {}, projects }, null, 2), 'utf8');

const queue = await import('../src/queue.js');
await queue.initQueue();
const gate = await import('../src/destructive-op-gate.js');
const { getLogPath } = await import('../src/logger.js');
const { mountMcpServer } = await import('../src/mcp-server.js');

test.after(() => {
  globalThis.fetch = realFetch;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

// Credential-looking strings are built at runtime.
const vercelCredential = ['fixture', 'vercel', 'cred', '8523'].join('-');
const secretValue = (label) => ['sv', label, randomUUID().slice(0, 8)].join('-');

const providerCalls = [];
const record = (fn) => async (...callArgs) => { providerCalls.push({ fn, args: callArgs }); return { ok: true, fn }; };
const approvalRequests = [];
const existingVercel = new Map();
const existingRailway = new Map();
const mutationFailures = new Map();
const batchWrite = (fn) => async (...args) => {
  const result = await record(fn)(...args);
  const failure = mutationFailures.get(args[1]);
  if (failure) throw new Error(`provider echoed a value: ${failure}`);
  return result;
};
const config = { settings: {}, projects };
const noopApp = () => ({ get() {}, post() {}, use() {}, delete() {} });
const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: ['fixture', 'internal', '8523'].join('-'),
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:0' }),
  _getMcpDiscoveryUrls: () => ({}),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'cards-8523-node', isLocalhost: () => true, enrichWithColor: value => value, getProjectColor: () => null,
  applyPromptNumberToContent: content => content, detectClaudeFailure: () => null, runOauthDebugTest: async () => ({}),
  getClaudePath: () => null, getCachedOauthSecret: () => null, normalizePromptReviewSettings: settings => settings || {},
  promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '', getNextPromptNumber: () => 1,
  reserveNextPromptNumber: () => 1, executeShellExec: async () => ({ ok: true }),
  getSecret: name => (name === 'vercel' ? vercelCredential : null),
  loadVault: () => ({ secrets: {} }), setQueuePauseState: () => {},
  deployFns: {
    railwayDeploy: record('railwayDeploy'),
    railwayGetEnvs: async (projectId) => existingRailway.get(projectId) || [],
    railwaySetEnv: async (...args) => {
      const result = await record('railwaySetEnv')(...args);
      const [projectId, , , key, value, options] = args;
      if (options?.skipDeploys) {
        const vars = (existingRailway.get(projectId) || []).filter(({ name }) => name !== key);
        existingRailway.set(projectId, [...vars, { name: key, value }]);
      }
      return result;
    },
    railwaySyncEnvs: record('railwaySyncEnvs'),
    railwayDeleteEnv: record('railwayDeleteEnv'),
    vercelSetEnv: record('vercelSetEnv'),
    vercelDeploy: record('vercelDeploy'),
    vercelGetEnvs: async (projectId) => existingVercel.get(projectId) || [],
    vercelWriteEnv: batchWrite('vercelWriteEnv'),
    vercelSyncEnvs: record('vercelSyncEnvs'),
    vercelDeleteEnv: record('vercelDeleteEnv'),
    vercelEnvSet: record('vercelEnvSet'),
  },
  notifyFns: {},
  requireDestructiveOpApproval: (request) => { approvalRequests.push(request); return gate.requireDestructiveOpApproval(request); },
  uiActionQueue: new Map(),
});

const operator = (sessionId = `ext-${randomUUID()}`) => ({
  mcpSessionId: sessionId,
  authorization: { authority: 'operator', credentialKind: 'local-token', accountId: null, requestedProject: null, reason: 'operator fixture' },
  isSocketLocal: true,
});
const text = result => result?.content?.[0]?.text || '';
const unique = () => randomUUID().replace(/-/g, '').slice(0, 10);
const railIds = (tag = unique()) => ({ projectId: `rwp_${tag}`, environmentId: `rwe_${tag}`, serviceId: `rws_${tag}` });

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

function cardFor(requestId) {
  return gate.listPendingDestructiveOps().find(card => card.requestId === requestId);
}

function logText() {
  const path = getLogPath();
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

// One call → a pending card, and no provider call. Returns the card.
async function expectCard(tool, args, operation) {
  const before = providerCalls.length;
  const result = await executeMcpTool(tool, args, operator());
  assert.equal(result.isError, undefined, text(result));
  const body = JSON.parse(text(result));
  assert.equal(body.status, 'pending_approval', text(result));
  assert.equal(body.operation, operation);
  assert.equal(providerCalls.length, before, `${tool} made a provider call before approval`);
  assert.deepEqual(providerFetches, [], 'no request reached Railway or Vercel');
  const card = cardFor(body.requestId);
  assert.ok(card, 'the card is on the dashboard');
  return { card, body, result };
}

function assertNoValues(values, ...surfaces) {
  for (const value of values) {
    for (const surface of surfaces) {
      assert.equal(String(surface).includes(String(value)), false, `a value leaked: ${String(surface).slice(0, 400)}`);
    }
  }
}

// Approve the card, let the gate run the operation, then fetch the result with
// the same arguments, as the description tells the caller to.
async function approveAndCollect(tool, args, card) {
  const before = providerCalls.length;
  assert.deepEqual(gate.respondToDestructiveOp(card.requestId, true), { status: 'ok', approved: true });
  await settle();
  const ran = providerCalls.slice(before);
  const result = await executeMcpTool(tool, args, operator());
  assert.equal(result.isError, undefined, text(result));
  assert.equal(providerCalls.length, before + 1, 'the approved operation ran exactly once');
  return { ran, result };
}

const TOOL_CASES = [
  {
    tool: 'orbit_railway_deploy', operation: 'railway_deploy',
    args: () => railIds(),
    expectCall: (a) => ({ fn: 'railwayDeploy', args: [a.projectId, a.serviceId, a.environmentId] }),
    expectDetails: (a) => ({ host: 'railway', action: 'redeploy', tool: 'orbit_railway_deploy', project: null, railway_project: a.projectId, environment: a.environmentId, service: a.serviceId }),
    values: () => [],
  },
  {
    tool: 'orbit_railway_set_env', operation: 'railway_set_env',
    args: () => ({ ...railIds(), key: 'API_TOKEN_8523', value: secretValue('rail') }),
    expectCall: (a) => ({ fn: 'railwaySetEnv', args: [a.projectId, a.environmentId, a.serviceId, a.key, a.value] }),
    expectDetailsSubset: (a) => ({ host: 'railway', action: 'set_env', railway_project: a.projectId, environment: a.environmentId, service: a.serviceId, variables: [a.key] }),
    values: (a) => [a.value],
  },
  {
    tool: 'orbit_railway_sync_envs', operation: 'railway_sync_envs',
    args: () => ({ ...railIds(), envMap: { ALPHA_8523: secretValue('ra'), BETA_8523: secretValue('rb') } }),
    expectCall: (a) => ({ fn: 'railwaySyncEnvs', args: [a.projectId, a.environmentId, a.serviceId, a.envMap] }),
    expectDetailsSubset: (a) => ({ host: 'railway', action: 'sync_envs', service: a.serviceId, variable_count: 2, variables: ['ALPHA_8523', 'BETA_8523'] }),
    values: (a) => Object.values(a.envMap),
  },
  {
    tool: 'orbit_railway_delete_env', operation: 'railway_delete_env',
    args: () => ({ ...railIds(), key: 'OLD_KEY_8523' }),
    expectCall: (a) => ({ fn: 'railwayDeleteEnv', args: [a.projectId, a.environmentId, a.serviceId, a.key] }),
    expectDetails: (a) => ({ host: 'railway', action: 'delete_env', tool: 'orbit_railway_delete_env', railway_project: a.projectId, environment: a.environmentId, service: a.serviceId, variables: [a.key] }),
    values: () => [],
  },
  {
    tool: 'orbit_vercel_set_env', operation: 'vercel_set_env',
    args: () => ({ projectId: `prj_${unique()}`, key: 'NEXT_PUBLIC_8523', value: secretValue('vs') }),
    // targets omitted: the old call passed undefined, so does the new one.
    expectCall: (a) => ({ fn: 'vercelSetEnv', args: [a.projectId, a.key, a.value, undefined] }),
    expectDetailsSubset: (a) => ({ host: 'vercel', action: 'set_env', vercel_project: a.projectId, targets: ['production', 'preview', 'development'], variables: [a.key] }),
    values: (a) => [a.value],
  },
  {
    tool: 'orbit_vercel_env_set', operation: 'vercel_set_env',
    args: () => ({ project, key: `SLUG_KEY_${unique().toUpperCase()}`, value: secretValue('ve') }),
    expectCall: (a) => ({ fn: 'vercelEnvSet', args: ['prj_fixture8523', a.key, a.value, 'production'] }),
    expectDetailsSubset: (a) => ({ host: 'vercel', tool: 'orbit_vercel_env_set', project, vercel_project: 'prj_fixture8523', targets: ['production'], variables: [a.key] }),
    values: (a) => [a.value],
  },
  {
    tool: 'orbit_vercel_sync_envs', operation: 'vercel_sync_envs',
    args: () => ({ projectId: `prj_${unique()}`, envMap: { ONE_8523: secretValue('v1'), TWO_8523: secretValue('v2') } }),
    expectCall: (a) => ({ fn: 'vercelSyncEnvs', args: [a.projectId, a.envMap] }),
    expectDetailsSubset: (a) => ({ host: 'vercel', action: 'sync_envs', vercel_project: a.projectId, targets: ['production', 'preview', 'development'], variable_count: 2, variables: ['ONE_8523', 'TWO_8523'] }),
    values: (a) => Object.values(a.envMap),
  },
  {
    tool: 'orbit_vercel_delete_env', operation: 'vercel_delete_env',
    args: () => ({ projectId: `prj_${unique()}`, envId: `env_${unique()}` }),
    expectCall: (a) => ({ fn: 'vercelDeleteEnv', args: [a.projectId, a.envId] }),
    expectDetails: (a) => ({ host: 'vercel', action: 'delete_env', tool: 'orbit_vercel_delete_env', vercel_project: a.projectId, env_id: a.envId }),
    values: () => [],
  },
];

for (const c of TOOL_CASES) {
  test(`#8523 ${c.tool}: card first, approval runs exactly the old call, no value anywhere`, async () => {
    const args = c.args();
    const { card, result } = await expectCard(c.tool, args, c.operation);
    assert.ok(gate.KNOWN_DESTRUCTIVE_OPS[c.operation], 'the operation is registered with the gate');
    if (c.expectDetails) assert.deepEqual(card.details, c.expectDetails(args));
    if (c.expectDetailsSubset) {
      for (const [key, value] of Object.entries(c.expectDetailsSubset(args))) assert.deepEqual(card.details[key], value, key);
    }
    if (c.values(args).length) assert.match(card.details.values_digest, /^[0-9a-f]{32}$/, 'writes bind the values by digest');
    assert.equal(card.source.callerName, c.tool);

    const { ran, result: final } = await approveAndCollect(c.tool, args, card);
    assert.deepEqual(ran, [c.expectCall(args)], 'approval makes exactly the call the tool made before #8523');
    const { ok, fn } = JSON.parse(text(final));
    assert.deepEqual({ ok, fn }, { ok: true, fn: c.expectCall(args).fn }, 'the caller receives the operation result');
    assert.deepEqual(providerFetches, []);

    // The gate logged this card (with its arguments) — and still no value.
    assert.ok(logText().includes(`[destructive-op] ${c.operation} pending`), 'the gate log line exists, so the check below is not vacuous');
    assertNoValues(c.values(args), JSON.stringify(card), card.description, text(result), logText());
  });

  test(`#8523 ${c.tool}: rejection makes no provider call`, async () => {
    const args = c.args();
    const { card } = await expectCard(c.tool, args, c.operation);
    const before = providerCalls.length;
    assert.deepEqual(gate.respondToDestructiveOp(card.requestId, false), { status: 'ok', approved: false });
    await settle();
    const retry = await executeMcpTool(c.tool, args, operator());
    assert.equal(retry.isError, true);
    assert.equal(JSON.parse(text(retry)).error, 'destructive_op_rejected');
    assert.equal(providerCalls.length, before, 'a rejected change never reaches the host');
    assertNoValues(c.values(args), text(retry), logText());
  });
}

test('#8523 an approved env write cannot be replayed for a different value, variable or service', async () => {
  const base = { ...railIds('replay8523'), key: 'REPLAY_KEY', value: secretValue('first') };
  const { card } = await expectCard('orbit_railway_set_env', base, 'railway_set_env');
  await approveAndCollect('orbit_railway_set_env', base, card);

  const variants = [
    { ...base, value: secretValue('second') },
    { ...base, key: 'OTHER_KEY' },
    { ...base, serviceId: 'rws_other8523' },
    { ...base, environmentId: 'rwe_other8523' },
    { ...base, projectId: 'rwp_other8523' },
  ];
  for (const variant of variants) {
    const { card: next } = await expectCard('orbit_railway_set_env', variant, 'railway_set_env');
    assert.notEqual(next.requestId, card.requestId, 'a different change needs its own card');
  }
  // The same change asked for again after its result was collected needs a new
  // card too: an approval is spent once.
  const { card: again } = await expectCard('orbit_railway_set_env', base, 'railway_set_env');
  assert.notEqual(again.requestId, card.requestId);
});

test('#8523 a sync approval is bound to every name and value, including ones past the card cap', async () => {
  const envMap = {};
  for (let i = 0; i < 25; i++) envMap[`BULK_${String(i).padStart(2, '0')}`] = secretValue(`b${i}`);
  const args = { projectId: `prj_${unique()}`, envMap };
  const { card } = await expectCard('orbit_vercel_sync_envs', args, 'vercel_sync_envs');
  assert.equal(card.details.variable_count, 25);
  assert.equal(card.details.variables.length, 20, 'the card lists at most 20 names');
  assert.equal(card.details.more_variables, 5, 'and says how many more');
  assert.match(card.description, /and 5 more/);
  assertNoValues(Object.values(envMap), JSON.stringify(card), logText());

  // Change only a value of a name the card does not list: still a new card.
  const changed = { ...args, envMap: { ...envMap, BULK_24: secretValue('changed') } };
  const { card: next } = await expectCard('orbit_vercel_sync_envs', changed, 'vercel_sync_envs');
  assert.notEqual(next.requestId, card.requestId);
  assert.notEqual(next.details.values_digest, card.details.values_digest);
  assert.deepEqual(next.details.variables, card.details.variables, 'the visible names are the same; the digest tells them apart');
});

test('#8523 orbit_railway_deploy by project slug uses the configured IDs and still asks', async () => {
  const { card } = await expectCard('orbit_railway_deploy', { project }, 'railway_deploy');
  assert.equal(card.details.project, project);
  assert.equal(card.details.railway_project, 'rwp_fixture8523');
  assert.equal(card.details.service, 'rws_fixture8523');
  assert.equal(card.details.environment, 'rwe_fixture8523');
  assert.match(card.description, /rws_fixture8523/);
  const { ran } = await approveAndCollect('orbit_railway_deploy', { project }, card);
  assert.deepEqual(ran, [{ fn: 'railwayDeploy', args: ['rwp_fixture8523', 'rws_fixture8523', 'rwe_fixture8523'] }]);
});

test('#8523 a project-scoped agent session gets the same card', async () => {
  const args = { ...railIds(), key: 'AGENT_KEY_8523', value: secretValue('agent') };
  const before = providerCalls.length;
  const result = await executeMcpTool('orbit_railway_set_env', args, {
    mcpSessionId: `agent-${randomUUID()}`,
    authorization: { authority: 'project-agent', credentialKind: 'project-token', accountId: null, requestedProject: project, reason: 'project fixture' },
    isSocketLocal: true,
  });
  const body = JSON.parse(text(result));
  assert.equal(body.status, 'pending_approval', text(result));
  assert.equal(providerCalls.length, before);
});

test('#8523 tool descriptions say each one asks for confirmation; env_set states its production default', async () => {
  const { readFileSync: read } = await import('node:fs');
  const server = read(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  for (const c of TOOL_CASES) {
    const def = new RegExp(`name: '${c.tool}',\\s*description: '([^\\n]*)',`).exec(server);
    assert.ok(def, `${c.tool} definition found`);
    assert.match(def[1], /asks for confirmation in the Orbit app/, c.tool);
  }
  assert.match(/name: 'orbit_vercel_env_set',\s*description: '([^\n]*)',/.exec(server)[1], /Writes to PRODUCTION unless/);
  assert.match(/name: 'orbit_vercel_set_env',\s*description: '([^\n]*)',/.exec(server)[1], /default to production, preview AND development/);
});

test('#8675 a Vercel batch raises one card, shows safe opt-ins, and reports partial provider failure', { timeout: 5000 }, async () => {
  const tool = 'orbit_vercel_set_env_batch';
  const projectId = `prj_${unique()}`;
  const sensitiveValue = secretValue('sensitive');
  const tokenValue = secretValue('token');
  const defaultValue = secretValue('unmarked');
  const connectionString = ['postgres', '://fixture:', secretValue('dsn'), '@localhost/fixture'].join('');
  const syntaxDsn = ['Server=fixture;Database=db;Pwd=', secretValue('dsn-legacy')].join('');
  const changedValue = 'new configuration';
  const args = { projectId, environment: 'production', variables: [
    { key: 'CREATED', value: 'postgres', secret: false },
    { key: 'UNMARKED', value: defaultValue },
    { key: 'ON_SWITCH', value: 'false' },
    { key: 'SYNC_ENABLED', value: 'test', secret: false },
    { key: 'API_TOKEN', value: tokenValue, secret: false },
    { key: 'OVERRIDE', value: sensitiveValue, secret: false },
    { key: 'EXISTING', value: changedValue, secret: false },
    { key: 'BACKEND', value: connectionString, secret: false },
    { key: 'LEGACY_BACKEND', value: syntaxDsn, secret: false },
  ] };
  existingVercel.set(projectId, [
    { id: 'env_sensitive', key: 'OVERRIDE', target: ['production'], type: 'sensitive' },
    { id: 'env_existing', key: 'EXISTING', target: ['production'], type: 'encrypted' },
  ]);
  mutationFailures.set('BACKEND', connectionString);
  const beforeCards = gate.listPendingDestructiveOps().length;
  const { card, result } = await expectCard(tool, args, 'vercel_set_env_batch');
  assert.equal(gate.listPendingDestructiveOps().length, beforeCards + 1);
  assert.equal(card.severity, 'high');
  assert.deepEqual(card.envPreview.map(({ key }) => key), [
    'ON_SWITCH', 'SYNC_ENABLED', 'OVERRIDE', 'EXISTING', 'CREATED', 'UNMARKED', 'API_TOKEN', 'BACKEND', 'LEGACY_BACKEND',
  ]);
  const rows = new Map(card.envPreview.map(row => [row.key, row]));
  assert.deepEqual(rows.get('CREATED'), { key: 'CREATED', action: 'create', risk: 'low', targets: ['production'], value: 'postgres' });
  assert.deepEqual(rows.get('EXISTING'), { key: 'EXISTING', action: 'overwrite', risk: 'high', targets: ['production'], value: changedValue });
  assert.equal(rows.get('SYNC_ENABLED').toggle, true);
  assert.equal(rows.get('ON_SWITCH').toggle, true);
  for (const key of ['OVERRIDE', 'API_TOKEN', 'UNMARKED', 'BACKEND', 'LEGACY_BACKEND', 'ON_SWITCH']) assert.equal(Object.hasOwn(rows.get(key), 'value'), false, key);
  const before = providerCalls.length;
  const duplicate = await executeMcpTool(tool, args, operator());
  assert.equal(JSON.parse(text(duplicate)).requestId, card.requestId);
  assert.equal(providerCalls.length, before);
  assert.deepEqual(gate.respondToDestructiveOp(card.requestId, true), { status: 'ok', approved: true });
  assert.equal(gate.respondToDestructiveOp(card.requestId, true).status, 'already_settled');
  await settle();
  assert.equal(providerCalls.length, before + args.variables.length);
  assert.deepEqual(providerCalls.find(call => call.fn === 'vercelWriteEnv' && call.args[1] === 'OVERRIDE').args.slice(3), [['production'], 'env_sensitive', 'sensitive']);
  const collected = await executeMcpTool(tool, args, operator());
  assert.deepEqual(JSON.parse(text(collected)).results.map(({ key, status }) => [key, status]), [
    ['CREATED', 'created'], ['UNMARKED', 'created'], ['ON_SWITCH', 'created'], ['SYNC_ENABLED', 'created'],
    ['API_TOKEN', 'created'], ['OVERRIDE', 'updated'], ['EXISTING', 'updated'], ['BACKEND', 'failed'], ['LEGACY_BACKEND', 'created'],
  ]);
  assert.equal(providerCalls.length, before + args.variables.length, 'collecting results never writes again');
  assertNoValues([sensitiveValue, tokenValue, defaultValue, connectionString, syntaxDsn], JSON.stringify(card), text(result), text(collected), logText());
  assertNoValues([changedValue], text(result), text(collected), logText());
});

test('#8675 Railway batch denial blocks identical replay and permits independent pending requests', { timeout: 5000 }, async () => {
  const tool = 'orbit_railway_set_env_batch';
  const args = { ...railIds(), variables: [{ key: 'MODE', value: 'worker', secret: false }, { key: 'OLD_MODE', value: 'replica' }] };
  existingRailway.set(args.projectId, [{ name: 'OLD_MODE', value: secretValue('prior') }]);
  const sameCaller = operator();
  const before = providerCalls.length;
  const denied = JSON.parse(text(await executeMcpTool(tool, args, sameCaller)));
  const otherArgs = { ...args, environmentId: 'rwe_other' };
  const other = JSON.parse(text(await executeMcpTool(tool, otherArgs, sameCaller)));
  assert.equal(denied.status, 'pending_approval');
  assert.equal(other.status, 'pending_approval');
  assert.notEqual(other.requestId, denied.requestId);
  assert.equal(cardFor(denied.requestId).envPreview[0].action, 'overwrite');
  assert.equal(cardFor(other.requestId).envPreview[0].targets[0], 'rwe_other');
  assert.equal(providerCalls.length, before);
  gate.respondToDestructiveOp(denied.requestId, false);
  const retry = await executeMcpTool(tool, args, sameCaller);
  assert.equal(JSON.parse(text(retry)).reason, 'rejected');
  assert.equal(providerCalls.length, before);
  gate.respondToDestructiveOp(other.requestId, true);
  await settle();
  assert.deepEqual(JSON.parse(text(await executeMcpTool(tool, otherArgs, sameCaller))).results, [
    { key: 'MODE', status: 'created' }, { key: 'OLD_MODE', status: 'updated' },
  ]);
  assert.equal(providerCalls.length, before + 2);
  assert.deepEqual(providerCalls.slice(before).map(call => call.args.at(-1)), [{ skipDeploys: true }, { skipDeploys: true }]);
});

test('#8675 deploys and deletions remain high-risk approvals', { timeout: 5000 }, async () => {
  const args = { projectId: `prj_${unique()}` };
  const { card } = await expectCard('orbit_vercel_deploy', args, 'vercel_deploy');
  assert.equal(card.severity, 'high');
  const { ran } = await approveAndCollect('orbit_vercel_deploy', args, card);
  assert.deepEqual(ran, [{ fn: 'vercelDeploy', args: [args.projectId] }]);
  const deletion = await expectCard('orbit_vercel_delete_env', { ...args, envId: 'env_fixture' }, 'vercel_delete_env');
  assert.equal(deletion.card.severity, 'high');
  gate.respondToDestructiveOp(deletion.card.requestId, false);
});

test('#8675 a lone write keeps its client form while the caller raises another card', { timeout: 5000 }, async () => {
  const tool = 'orbit_railway_set_env';
  const caller = operator();
  const args = { ...railIds(), key: 'MODE', value: 'worker' };
  let acknowledgeForm;
  let formAsks = 0;
  let formShown;
  const asked = new Promise(resolve => { formShown = resolve; });
  const channel = { ask: ({ message }) => new Promise(resolve => {
    acknowledgeForm = resolve;
    formAsks++;
    formShown(message);
  }) };
  const first = gate.runWithClientApprovalChannel(channel, () => executeMcpTool(tool, args, caller));
  const message = await asked;
  assert.ok(message.includes('Create MODE'));
  assert.ok(!message.includes('worker'));

  const second = await gate.runWithClientApprovalChannel(channel, () => executeMcpTool(tool, { ...args, key: 'OTHER' }, caller));
  assert.equal(JSON.parse(text(second)).status, 'pending_approval');
  assert.equal(formAsks, 1);
  acknowledgeForm({ action: 'decline' });
  const body = JSON.parse(text(await first));
  assert.equal(body.status, 'pending_approval');
  assert.ok(cardFor(body.requestId), 'a client decline leaves the dashboard card available');
  gate.respondToDestructiveOp(body.requestId, false);
  gate.respondToDestructiveOp(JSON.parse(text(second)).requestId, false);
});

test('#8675 full tool-call logging stores no env write values, including through orbit_call', () => {
  const value = secretValue('opaque-log-fixture');
  const directArgs = { key: 'MODE', value };
  const batchArgs = { variables: [{ key: 'MODE', value }] };
  for (const [tool, args] of [
    ['orbit_railway_set_env', directArgs],
    ['orbit_vercel_sync_envs', { envMap: { MODE: value } }],
    ['orbit_vercel_set_env_batch', batchArgs],
    ['orbit_call', { tool: 'orbit_railway_set_env_batch', args: batchArgs }],
  ]) {
    const record = buildToolCallRecord({ tool, args, intent: value, startedAt: 0, finishedAt: 0 }, { logging: 'full' });
    assert.equal(record.logging, 'shape');
    assert.deepEqual(JSON.parse(record.arg_keys), Object.keys(args));
    assertNoValues([value], JSON.stringify(record));
  }
});

test('#8675 a pending batch cannot execute after its card is closed by restart', { timeout: 5000 }, async () => {
  const tool = 'orbit_vercel_set_env_batch';
  const args = { projectId: `prj_${unique()}`, environment: 'preview', variables: [{ key: 'MODE', value: 'worker' }] };
  const { card } = await expectCard(tool, args, 'vercel_set_env_batch');
  const before = providerCalls.length;
  gate.rejectAllPendingDestructiveOps('server_restart');
  assert.deepEqual(gate.respondToDestructiveOp(card.requestId, true), { status: 'already_settled', approved: false });
  const { card: retry } = await expectCard(tool, args, 'vercel_set_env_batch');
  assert.notEqual(retry.requestId, card.requestId);
  assert.equal(providerCalls.length, before);
  gate.respondToDestructiveOp(retry.requestId, false);
});

test('#8675 an approval for a Vercel create never overwrites a variable added while pending', { timeout: 5000 }, async () => {
  const tool = 'orbit_vercel_set_env_batch';
  const args = { projectId: `prj_${unique()}`, environment: 'development', variables: [{ key: 'MODE', value: 'worker' }] };
  const { card } = await expectCard(tool, args, 'vercel_set_env_batch');
  assert.equal(card.severity, 'low');
  existingVercel.set(args.projectId, [{ id: 'env_added', key: 'MODE', target: ['development'], type: 'encrypted' }]);
  const before = providerCalls.length;
  gate.respondToDestructiveOp(card.requestId, true);
  await settle();
  const result = JSON.parse(text(await executeMcpTool(tool, args, operator())));
  assert.equal(result.results[0].error.code, 'ENV_CHANGED');
  assert.equal(providerCalls.length, before);
});

test('#8675 concurrent Railway create approvals cannot overwrite each other', { timeout: 5000 }, async () => {
  const tool = 'orbit_railway_set_env_batch';
  const one = { ...railIds(), variables: [{ key: 'MODE', value: 'worker' }] };
  const two = { ...one, variables: [{ key: 'MODE', value: 'replica' }] };
  const { card: first } = await expectCard(tool, one, 'railway_set_env_batch');
  const { card: second } = await expectCard(tool, two, 'railway_set_env_batch');
  assert.equal(first.severity, 'low');
  assert.equal(second.severity, 'low');
  const before = providerCalls.length;
  gate.respondToDestructiveOp(first.requestId, true);
  gate.respondToDestructiveOp(second.requestId, true);
  await settle();
  assert.equal(providerCalls.length, before + 1);
  const result = JSON.parse(text(await executeMcpTool(tool, two, operator())));
  assert.equal(result.results[0].error.code, 'ENV_CHANGED');
});
