import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';

const root = mkdtempSync(join(tmpdir(), 'orbit-forwarded-relay-identity-'));
const configDir = join(root, 'config');
const delegationSecret = 'fixture-relay-secret';
process.env.ORBIT_CONFIG_DIR = configDir;
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  tunnel: { accountId: 'acct-owned', nodeId: 'node-b', url: 'https://node-b.orbit.sivants.com' },
  projectsRoot: root, settings: {}, projects: { orbit: { path: root } },
}));

const { mountMcpServer } = await import('../src/mcp-server.js');
const { createGatewayDelegationVerifier, setMcpToolDispatcher, __handleRelayPromptMessageForTests, __setPromptNumberBlockRelayTestHooks } = await import('../src/relay-client.js');

let approvalRequests = 0;
function mountTarget() {
  return mountMcpServer({
    app: express(), config: { projectsRoot: root, settings: {}, projects: { orbit: { path: root } } }, pkg: { version: 'test' },
    _qaRegistry: {}, _internalServerToken: 'test-token',
    broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, getExecutionSlotStatus: () => ({}),
    activeCodeProcesses: new Map(), killProcessTree: () => {}, _kickOffMemtracePreflight: () => {},
    getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
    _getOnboardingUrls: () => ({ orbitUrl: 'https://node-b.orbit.sivants.com' }),
    _getMcpDiscoveryUrls: () => ({}), shouldEscalateLowPromptReview: () => false,
    _isPromptLabelTaken: () => false, _isPromptNumberTaken: () => false, _findAvailablePromptSuffix: () => null,
    memtraceProxy: null, callSivants: async () => null, callGeminiReview: async () => null,
    callReviewFallback: async () => null, _recordApiUsage: () => {}, computePrimaryIsDeepSeek: () => false,
    parseComplexityLevel: value => value, getLocalNodeName: () => 'node-b', isLocalhost: () => false,
    enrichWithColor: value => value, getProjectColor: () => null, applyPromptNumberToContent: value => value,
    detectClaudeFailure: () => null, runOauthDebugTest: async () => ({}), getClaudePath: () => null,
    getCachedOauthSecret: () => delegationSecret,
    requireDestructiveOpApproval: async () => { approvalRequests++; return { approved: false, reason: 'rejected' }; },
  });
}

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import producer from './fixtures/gateway-delegation-8240.cjs';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.MCP_DELEGATION_PRIVATE_KEY = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const jwks = { keys: [producer.publicJwk()] };
writeFileSync(join(configDir, 'node_id'), 'node-b');
const originalFetch = globalThis.fetch;
globalThis.fetch = async url => {
  assert.equal(url, 'https://api.sivants.com/.well-known/orbit-mcp-jwks.json');
  return { ok: true, json: async () => jwks };
};

function frame({ accountId = 'acct-owned', nodeId = 'node-b', method = 'tools/call',
  tool = 'orbit_list_projects', params = {}, ...overrides } = {}) {
  const f = { requestId: randomUUID(), targetNodeId: nodeId, method, tool, params, ...overrides };
  f.delegation = producer.issueDelegation({ accountId, nodeId, sessionId: 'signed-session',
    requestId: f.requestId, method, tool, params, expiresAt: Date.now() + 60_000 });
  return f;
}
function verifier(accountId = 'acct-owned', nodeId = 'node-b') {
  return createGatewayDelegationVerifier({ readOwnership: () => ({ accountId, nodeId }),
    readNodeId: () => nodeId, fetchJwks: async () => jwks });
}
function resign(f, claims) {
  const payload = { ...jwt.decode(f.delegation), ...claims };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  f.delegation = jwt.sign(payload, keys.privateKey,
    { algorithm: 'RS256', keyid: jwks.keys[0].kid });
  return f;
}
function payload(result) {
  return JSON.parse(result.content.find(item => item.type === 'text').text);
}

test('pinned gateway producer reaches only the owning node/account; same-account wrong-node rejected', async () => {
  for (const [account, node] of [['acct-owned', 'node-b'], ['acct-other', 'node-c']]) {
    const accepted = await verifier(account, node)(frame({ accountId: account, nodeId: node }));
    assert.equal(accepted.authorization.authority, 'operator');
    assert.equal(accepted.authorization.accountId, account);
    assert.equal(accepted.mcpSessionId, 'signed-session');
    await assert.rejects(verifier('foreign', node)(frame({ accountId: account, nodeId: node })));
    await assert.rejects(verifier(account, 'another-owned-node')(frame({ accountId: account, nodeId: node })));
  }
});

test('invalid signatures, claims, tampering, expiry and replay fail closed', async () => {
  const cases = [
    f => resign(f, { aud: 'urn:orbit:node:other' }),
    f => resign(f, { node_id: 'other' }),
    f => resign(f, { resource: 'https://foreign.example/mcp' }),
    f => resign(f, { iss: 'https://foreign.example' }),
    f => resign(f, { sub: 'foreign' }),
    f => resign(f, { scope: 'profile' }),
    f => resign(f, { exp: Math.floor(Date.now() / 1000) - 1 }),
    f => resign(f, { exp: undefined }),
    f => resign(f, { iat: Math.floor(Date.now() / 1000) + 1 }),
    f => resign(f, { exp: Math.floor(Date.now() / 1000) + 31 }),
    f => resign(f, { jti: 'different-request' }),
    f => resign(f, { session_id: '' }),
    f => resign(f, { human_approved: true }),
    f => resign(f, { method: 'tools/list' }),
    f => ({ ...f, tool: 'orbit_vault_get' }),
    f => ({ ...f, params: { project: 'foreign' } }),
    f => ({ ...f, targetNodeId: 'other' }),
    f => ({ ...f, delegation: jwt.sign(jwt.decode(f.delegation), 'wrong-secret', { algorithm: 'HS256', keyid: jwks.keys[0].kid }) }),
  ];
  for (const mutate of cases) await assert.rejects(verifier()(mutate(frame())));
  const verify = verifier(), f = frame();
  await verify(f);
  await assert.rejects(verify(f));
  const unavailable = createGatewayDelegationVerifier({ fetchJwks: async () => { throw new Error('offline'); } });
  await assert.rejects(unavailable(frame()));
});

const target = mountTarget();
setMcpToolDispatcher(target.executeMcpTool, target.listRelayMcpTools);
const responses = [];
__setPromptNumberBlockRelayTestHooks({ send: f => { responses.push(f); return true; } });
async function relayCall(f) {
  __handleRelayPromptMessageForTests({ type: 'mcp:tool:call', ...f });
  for (let i = 0; i < 500; i++) {
    const result = responses.find(r => r.requestId === f.requestId);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Relay result not returned');
}

test('actual relay dispatch ignores account/role hints, lists catalog, and refuses replay before returning cached data', async () => {
  const listed = await relayCall(frame({ method: 'tools/list', tool: undefined, params: { cursor: 'opaque' }, accountId: 'acct-owned' }));
  assert.ok(listed.result.tools.some(t => t.name === 'orbit_read_file'));
  const f = frame({ accountId: 'acct-other' });
  f.accountId = 'acct-owned'; f.role = 'operator';
  assert.equal((await relayCall(f)).error.code, 'INVALID_DELEGATION');
  const readable = join(root, 'readable.txt'); writeFileSync(readable, 'owned-node-content');
  const good = frame({ tool: 'orbit_read_file', params: { project: 'orbit', path: readable } });
  const accepted = await relayCall(good);
  assert.equal(accepted.error, null);
  assert.notEqual(accepted.result.isError, true);
  assert.match(JSON.stringify(accepted.result), /owned-node-content/);
  responses.length = 0;
  assert.equal((await relayCall(good)).error.code, 'INVALID_DELEGATION');
  responses.length = 0;
  const { delegation, method, ...stripped } = good;
  const refused = await relayCall(stripped);
  assert.equal(payload(refused.result).error, 'mcp_authority_forbidden');
  assert.doesNotMatch(JSON.stringify(refused), /owned-node-content/);
});

test('delegated working-session handle unknown here fails without workspace provisioning', async () => {
  const result = await relayCall(frame({ tool: 'orbit_read_file', params: {
    project: 'orbit', path: join(root, 'missing.txt'), working_session: `ows_${'a'.repeat(43)}`,
  } }));
  assert.equal(payload(result.result).error, 'working_session_handle_unknown');
});

test('delegation never supplies destructive-operation approval', async () => {
  const file = join(root, 'keep.txt'); writeFileSync(file, 'keep');
  const result = await relayCall(frame({ tool: 'orbit_delete_file', params: { project: 'orbit', path: file } }));
  assert.equal(approvalRequests, 1, JSON.stringify(result));
  assert.equal(result.error.reason, 'rejected');
  assert.equal((await import('node:fs')).readFileSync(file, 'utf8'), 'keep');
});

test.after(() => {
  globalThis.fetch = originalFetch;
  delete process.env.MCP_DELEGATION_PRIVATE_KEY;
  rmSync(root, { recursive: true, force: true });
});
