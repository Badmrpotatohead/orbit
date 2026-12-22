import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';

const root = mkdtempSync(join(tmpdir(), 'orbit-forwarded-relay-identity-'));
const configDir = join(root, 'config');
const delegationSecret = 'forwarded-relay-shared-secret';
const accountJwtSecret = 'account-jwt-is-not-shared-with-nodes';
process.env.ORBIT_CONFIG_DIR = configDir;
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  tunnel: { accountId: 'acct-owned', nodeId: 'node-b', url: 'https://node-b.orbit.sivants.com' },
  projectsRoot: join(root, 'projects'), settings: {}, projects: {},
}));

const { mountMcpServer } = await import('../src/mcp-server.js');
const { mintFindingsRelayDelegation } = await import('../src/relay-client.js');

function mountTarget() {
  return mountMcpServer({
    app: express(), config: { settings: {}, projects: {} }, pkg: { version: 'test' },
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
  });
}

function delegation({ target = 'node-b', act = 'acct-owned', cls = 'operator', project, exp, jti, ...claims } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign({
    iss: 'orbit-node', sub: 'node-a', aud: target, act, scope: 'findings', cls,
    jti: jti || `jti-${Math.random()}`, iat, exp: exp ?? iat + 60,
    ...(cls === 'project-agent' ? { project: project ?? 'orbit' } : {}), ...claims,
  }, delegationSecret, { algorithm: 'HS256' });
}

function forwarded(authorization) {
  return { origin: 'relay', mcpSessionId: `relay-${Math.random()}`, forwardedCredential: { authorization: `Bearer ${authorization}` } };
}

function payload(result) {
  return JSON.parse(result.content.find(item => item.type === 'text').text);
}

async function invoke(target, bearer, project = 'orbit') {
  return target.executeMcpTool('orbit_findings_home_internal', { project, frame: {} }, {}, forwarded(bearer));
}

test('forwarding node mints only delegation for #7423 operator or project-agent authority', () => {
  const deps = {
    readOwnership: () => ({ accountId: 'acct-owned', nodeId: 'node-a' }), readNodeId: () => 'node-a',
    readOauthSecret: () => delegationSecret, now: () => 1_000, newJti: () => 'minted-jti',
  };
  assert.equal(mintFindingsRelayDelegation('node-b', { authority: 'loopback-anonymous' }, deps), null);
  assert.equal(mintFindingsRelayDelegation('node-b', { authority: 'unauthenticated' }, deps), null);
  const operator = mintFindingsRelayDelegation('node-b', { authority: 'operator' }, deps);
  const operatorClaims = jwt.decode(operator.authorization.slice(7));
  assert.deepEqual(operatorClaims, {
    iss: 'orbit-node', sub: 'node-a', aud: 'node-b', act: 'acct-owned', scope: 'findings',
    cls: 'operator', jti: 'minted-jti', iat: 1_000, exp: 1_060,
  });
  const agent = mintFindingsRelayDelegation('node-b', { authority: 'project-agent', requestedProject: 'orbit' }, deps);
  assert.equal(jwt.decode(agent.authorization.slice(7)).project, 'orbit');
});

test('two-node reproduction refuses an account JWT signed with the account key, then accepts shared-secret delegation', async () => {
  const target = mountTarget();
  const accountJwt = jwt.sign({ iss: 'https://api.sivants.com', accountId: 'acct-owned', aud: 'https://node-a.orbit.sivants.com/mcp-v2' }, accountJwtSecret, { algorithm: 'HS256', expiresIn: 60 });
  const refused = payload(await invoke(target, accountJwt));
  assert.equal(refused.error, 'mcp_authority_forbidden');
  assert.equal(refused.reason, 'signature');
  assert.match(refused.message, /could not be verified/i);
  const accepted = payload(await invoke(target, delegation()));
  assert.notEqual(accepted?.error, 'mcp_authority_forbidden', JSON.stringify(accepted));
});

test('delegation rejects wrong target, account, expiry, replay, and class/project escalation', async () => {
  const target = mountTarget();
  const replay = delegation({ jti: 'replayed-jti' });
  assert.notEqual(payload(await invoke(target, replay))?.error, 'mcp_authority_forbidden');
  const cases = [
    ['audience', delegation({ target: 'node-other' })],
    ['account mismatch', delegation({ act: 'acct-other' })],
    ['expired', delegation({ exp: Math.floor(Date.now() / 1000) - 30 })],
    ['replayed', replay],
    ['class-exceeded', delegation({ cls: 'project-agent', project: 'other-project' })],
  ];
  for (const [reason, bearer] of cases) {
    const refused = payload(await invoke(target, bearer));
    assert.equal(refused.error, 'mcp_authority_forbidden', reason);
    assert.equal(refused.reason, reason, reason);
    assert.doesNotMatch(refused.message, /invalid-bearer|class-exceeded/i, reason);
  }
});

test('project-agent delegation remains project-scoped for both PC-to-Mac and Mac-to-PC claim shapes', async () => {
  for (const source of ['node-a', 'node-b']) {
    const targetNode = 'node-b';
    const target = mountTarget();
    const bearer = jwt.sign({
      iss: 'orbit-node', sub: source, aud: targetNode, act: 'acct-owned', scope: 'findings', cls: 'project-agent', project: 'orbit',
      jti: `${source}-to-${targetNode}`, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60,
    }, delegationSecret, { algorithm: 'HS256' });
    assert.notEqual(payload(await invoke(target, bearer, 'orbit'))?.error, 'mcp_authority_forbidden');
    const wrongProject = payload(await invoke(target, delegation({ target: targetNode, cls: 'project-agent', project: 'other' }), 'orbit'));
    assert.equal(wrongProject.reason, 'class-exceeded');
  }
});

test.after(() => rmSync(root, { recursive: true, force: true }));
