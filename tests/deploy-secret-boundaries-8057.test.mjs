// #8057 — security gaps found while fact-checking the explainer videos.
//
// 1. "Sync Env Vars" pushed every unscoped (global) vault secret to the host.
// 2. Deploy env values were "masked" on screen but copyable, and returned in
//    full over MCP by orbit_railway_get_envs.
// 3. orbit_vercel_deploy promised approval but never asked for it.
// 4. Rotation confirmation is covered in tests/security-mcp-tools.test.mjs.
// 5. The calling agent could lift its own per-session spend cap.

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// The runner's cwd is not necessarily this checkout; read sources beside the test.
const source = relative => readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8');

const root = join(tmpdir(), `orbit-deploy-secret-boundaries-${randomUUID()}`);
const orbitConfigDir = join(root, 'orbit-config');
mkdirSync(orbitConfigDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
process.env.ORBIT_LOG_DIR = join(root, 'logs');

const project = 'deploy-boundary';
const projects = { [project]: { path: join(root, 'project'), settings: {}, vercelProjectId: 'prj_boundary' } };
mkdirSync(projects[project].path, { recursive: true });
writeFileSync(join(orbitConfigDir, 'config.json'), JSON.stringify({ settings: {}, projects }, null, 2), 'utf8');

const { buildVaultEnvEntries } = await import('../src/routes/deploy.js');
const { maskDeployEnvList } = await import('../src/vault-boundary.js');
const { createBillingToolCategory } = await import('../src/mcp-tools/billing.js');
const { KNOWN_DESTRUCTIVE_OPS } = await import('../src/destructive-op-gate.js');
const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
await queue.initQueue();

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

// ── 1. Sync Env Vars scope ─────────────────────────────────────────────────

test('#8057 automatic env sync carries only secrets scoped to this project', () => {
  const vault = { secrets: {
    anthropic: { service: 'anthropic', key: 'sk-ant-global', projects: [] },
    'stripe::project::deploy-boundary': { service: 'stripe', key: 'sk-live-project', project_id: 'deploy-boundary', projects: ['deploy-boundary'] },
    'resend::project::deploy-boundary': { service: 'resend', key: 'off', projects: ['deploy-boundary'], disabled: true },
    'stripe::project::other': { service: 'stripe', key: 'sk-live-other', projects: ['other'] },
  } };
  const result = buildVaultEnvEntries(vault, project);

  assert.deepEqual(result.entries, { STRIPE: 'sk-live-project' },
    'global keys never sync automatically; scoped keys use the service name');
  assert.deepEqual(result.sourceEntries.map(entry => [entry.source, entry.key, entry.scope]), [
    ['anthropic', 'ANTHROPIC', 'global'],
    ['stripe::project::deploy-boundary', 'STRIPE', 'project'],
  ], 'the explicit picker still offers globals, labelled; disabled and foreign keys are omitted');
  assert.deepEqual(result.syncCollisions, []);
});

test('#8057 a vault with only global secrets syncs nothing', () => {
  const result = buildVaultEnvEntries({ secrets: {
    openai: { service: 'openai', key: 'sk-openai', projects: [] },
    gemini: { service: 'gemini', key: 'AIza-global', projects: [] },
  } }, project);
  assert.deepEqual(result.entries, {});
  assert.equal(result.sourceEntries.length, 2);
});

test('#8057 the Deploy tab explains why global keys are not synced', () => {
  const html = source('src/dashboard.html');
  assert.match(html, /Global vault keys are never synced automatically/);
});

// ── 2. Masking ─────────────────────────────────────────────────────────────

test('#8057 deploy env lists are masked the way orbit_vault_get masks', () => {
  assert.deepEqual(maskDeployEnvList([
    { name: 'DATABASE_URL', value: 'postgres://user:pw@host/db' },
    { id: 'env1', key: 'EMPTY', value: null, target: ['production'] },
  ]), [
    { name: 'DATABASE_URL', value: 'post…26', length: 26, masked: true },
    { id: 'env1', key: 'EMPTY', value: null, target: ['production'], masked: true },
  ]);
});

test('#8057 the dashboard never loads or copies a deploy env value', () => {
  const html = source('src/dashboard.html');
  assert.doesNotMatch(html, /navigator\.clipboard\.writeText\('\$\{es\(e\.value/,
    'a masked row must not carry its value in an onclick handler');
  const routes = source('src/routes/deploy.js');
  assert.match(routes, /res\.json\(maskDeployEnvList\(await vercelGetEnvs\(/);
  assert.match(routes, /res\.json\(maskDeployEnvList\(await railwayGetEnvs\(/);
  const apollo = source('src/tools.js');
  assert.match(apollo, /return maskDeployEnvList\(await vercelGetEnvs\(/);
  assert.match(apollo, /return maskDeployEnvList\(await railwayGetEnvs\(/);
});

// ── MCP dispatch harness (real executeMcpTool, stubbed providers) ─────────

const providerSecret = ['railway', 'env', 'secret', '5523'].join('-');
const deployCalls = [];
const approvalRequests = [];
let approvalVerdict = { approved: false, reason: 'rejected' };
const config = { settings: {}, projects };
const noopApp = () => ({ get() {}, post() {}, use() {}, delete() {} });
const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'boundary-test-node', isLocalhost: () => true, enrichWithColor: value => value, getProjectColor: () => null,
  applyPromptNumberToContent: content => content, detectClaudeFailure: () => null, runOauthDebugTest: async () => ({}),
  getClaudePath: () => null, getCachedOauthSecret: () => null, normalizePromptReviewSettings: settings => settings || {},
  promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '', getNextPromptNumber: () => 1,
  reserveNextPromptNumber: () => 1, executeShellExec: async () => ({ ok: true }), getSecret: () => null,
  loadVault: () => ({ secrets: {} }), setQueuePauseState: () => {},
  deployFns: {
    vercelDeploy: async id => { deployCalls.push(id); return { id: 'dpl_1', url: 'boundary.vercel.app' }; },
    vercelGetEnvs: async () => [{ id: 'e1', key: 'API_KEY', value: 'vercel-plain-value-1', target: ['production'], type: 'plain' }],
    railwayGetEnvs: async () => [{ name: 'DATABASE_URL', value: providerSecret }],
  },
  notifyFns: {},
  requireDestructiveOpApproval: async request => { approvalRequests.push(request); return approvalVerdict; },
  uiActionQueue: new Map(),
});

const operator = (sessionId = `ext-${randomUUID()}`) => ({
  mcpSessionId: sessionId,
  authorization: { authority: 'operator', credentialKind: 'local-token', accountId: null, requestedProject: null, reason: 'valid operator token' },
  isSocketLocal: true,
});
const text = result => result?.content?.[0]?.text || '';
const railwayIds = { projectId: 'proj_boundary', environmentId: 'env_boundary', serviceId: 'svc_boundary' };

test('#8057 orbit_railway_get_envs masks values by default', async () => {
  const result = await executeMcpTool('orbit_railway_get_envs', railwayIds, operator());
  assert.equal(result.isError, undefined, text(result));
  assert.equal(text(result).includes(providerSecret), false);
  assert.deepEqual(JSON.parse(text(result)), [{ name: 'DATABASE_URL', value: 'rail…23', length: 23, masked: true }]);
});

test('#8057 orbit_railway_get_envs unmask:true returns values and is audit-logged', async () => {
  const auditPath = join(process.env.ORBIT_LOG_DIR, 'vault-access.jsonl');
  const result = await executeMcpTool('orbit_railway_get_envs', { ...railwayIds, unmask: true }, operator('audited-session'));
  assert.equal(result.isError, undefined, text(result));
  assert.deepEqual(JSON.parse(text(result)), [{ name: 'DATABASE_URL', value: providerSecret }]);
  assert.ok(existsSync(auditPath), 'unmask writes the vault access audit log');
  const rows = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const row = rows.find(entry => entry.callerContext?.tool === 'orbit_railway_get_envs');
  assert.ok(row, JSON.stringify(rows));
  assert.equal(row.service, 'railway:env');
  assert.equal(row.reason, 'unmask_parameter');
  assert.equal(row.callerContext.sessionId, 'audited-session');
  assert.equal(row.callerContext.target, 'proj_boundary/env_boundary/svc_boundary');
  assert.equal(JSON.stringify(row).includes(providerSecret), false, 'the audit row never stores the value');
});

test('#8057 orbit_vercel_get_envs masks values by default', async () => {
  const result = await executeMcpTool('orbit_vercel_get_envs', { projectId: 'prj_boundary' }, operator());
  assert.equal(text(result).includes('vercel-plain-value-1'), false);
  assert.equal(JSON.parse(text(result))[0].masked, true);
});

// ── 3. orbit_vercel_deploy approval ───────────────────────────────────────

test('#8057 orbit_vercel_deploy asks the dashboard and does not deploy when rejected', async () => {
  deployCalls.length = 0;
  approvalRequests.length = 0;
  approvalVerdict = { approved: false, reason: 'rejected' };
  const rejected = await executeMcpTool('orbit_vercel_deploy', { project }, operator('outside-agent'));
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(text(rejected)).error, 'destructive_op_rejected');
  assert.deepEqual(deployCalls, [], 'a rejected deploy never reaches Vercel');
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].operation, 'vercel_deploy');
  assert.deepEqual(approvalRequests[0].details, { project, vercelProjectId: 'prj_boundary' });
  assert.equal(approvalRequests[0].source.mcpSessionId, 'outside-agent');
  assert.ok(KNOWN_DESTRUCTIVE_OPS.vercel_deploy, 'the gate accepts the operation name');

  approvalVerdict = { approved: true, reason: 'approved' };
  const approved = await executeMcpTool('orbit_vercel_deploy', { project }, operator('outside-agent'));
  assert.equal(approved.isError, undefined, text(approved));
  assert.deepEqual(deployCalls, ['prj_boundary']);
});

test('#8474 a deploy whose card is still waiting returns success-shaped pending_approval, not a rejection', async () => {
  deployCalls.length = 0;
  approvalRequests.length = 0;
  approvalVerdict = {
    approved: false, pending: true, reason: 'pending_approval', status: 'pending_approval',
    requestId: 'a'.repeat(32), operation: 'vercel_deploy', requestedAt: '2026-11-07T10:00:00.000Z',
    message: 'Waiting for approval on the Orbit dashboard. The operation runs when approved; call this tool again with the same arguments to get the result.',
  };
  const pending = await executeMcpTool('orbit_vercel_deploy', { project }, operator('outside-agent'));
  assert.equal(pending.isError, undefined, 'pending is not an error');
  const body = JSON.parse(text(pending));
  assert.equal(body.status, 'pending_approval');
  assert.equal(body.requestId, 'a'.repeat(32));
  assert.notEqual(body.error, 'destructive_op_rejected');
  assert.doesNotMatch(text(pending), /timed out/i);
  assert.deepEqual(deployCalls, [], 'the deploy has not run; the gate runs it on approval');
});

// ── 5. Spend cap override ─────────────────────────────────────────────────

function billing({ approval = null, internal = false } = {}) {
  let providerCalls = 0;
  const requests = [];
  const category = createBillingToolCategory({
    config: { projects: {} },
    getSecretFn: () => 'test-api-key',
    getProviderApiKeyFn: lookup => lookup('anthropic'),
    logFn: () => {},
    chatOnceFn: async () => { providerCalls += 1; return { text: 'paid', usage: { input: 400_000, output: 0 } }; },
    requestOperatorApprovalFn: approval ? async request => { requests.push(request); return approval(request); } : null,
    isInternalSessionFn: () => internal,
  });
  return { category, requests, providerCalls: () => providerCalls };
}
const chat = (category, sessionId, extra = {}) => category.execute('orbit_chat_send', { message: 'metered', provider: 'anthropic', ...extra }, { mcpSessionId: sessionId });

test('#8057 confirm_spend alone no longer lifts the cap for an outside agent', async () => {
  const { category, providerCalls } = billing();
  await chat(category, 'agent-a');
  const result = await chat(category, 'agent-a', { confirm_spend: true });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(text(result)).reason, 'operator_approval_required');
  assert.equal(providerCalls(), 1, 'the provider is not billed again');

  const image = await category.execute('orbit_image_generate', { prompt: 'x', confirm_spend: true }, { mcpSessionId: 'agent-a' });
  assert.equal(image.isError, true, 'the shared session cap also holds image generation');
  assert.equal(JSON.parse(text(image)).reason, 'operator_approval_required');
});

test('#8057 a rejected operator approval keeps the cap; an approved one adds one allowance', async () => {
  let verdict = { approved: false, reason: 'rejected' };
  const { category, requests, providerCalls } = billing({ approval: () => verdict });
  await chat(category, 'agent-b');
  const refused = await chat(category, 'agent-b', { confirm_spend: true });
  assert.equal(refused.isError, true);
  assert.equal(JSON.parse(text(refused)).reason, 'rejected');
  assert.equal(providerCalls(), 1);
  assert.equal(requests[0].operation, 'raise_session_spend_cap');
  assert.deepEqual(requests[0].details, { tool: 'orbit_chat_send', sessionTotal: 1.2, currentCap: 1, newCap: 2.2 });
  assert.ok(KNOWN_DESTRUCTIVE_OPS.raise_session_spend_cap);

  verdict = { approved: true, reason: 'approved' };
  const allowed = await chat(category, 'agent-b', { confirm_spend: true });
  assert.equal(allowed.isError, undefined, text(allowed));
  assert.equal(providerCalls(), 2);
  const capped = await chat(category, 'agent-b');
  assert.equal(capped.isError, true, 'the raised cap is spent again after $1.00 more');
  assert.equal(JSON.parse(text(capped)).cap, 2.2);
});

test('#8057 Orbit internal sessions keep the direct confirm_spend override', async () => {
  const { category, requests, providerCalls } = billing({ internal: true });
  await chat(category, 'internal');
  const result = await chat(category, 'internal', { confirm_spend: true });
  assert.equal(result.isError, undefined, text(result));
  assert.equal(requests.length, 0);
  assert.equal(providerCalls(), 2);
});

test('#8057 the MCP server wires spend and rotation approval to the dashboard gate', () => {
  const server = source('src/mcp-server.js');
  assert.match(server, /requestOperatorApprovalFn: requireDestructiveOpApproval/);
  assert.match(server, /executeSecurityMcpTool\(name, args, \{[^}]*confirmHuman: requireDestructiveOpApproval/);
  assert.ok(KNOWN_DESTRUCTIVE_OPS.confirm_credential_rotation);
});

// ── Deploy health logs (reported by a peer session) ───────────────────────

test('#8057 deploy health returns only redacted build logs, never rawLogs', async () => {
  const { getDeploymentHealth } = await import('../src/deploy.js');
  const { setVaultRedactionEntries } = await import('../src/vault-redaction.js');
  const { refreshVaultRedactionCache } = await import('../src/vault-boundary.js');
  const vaultValue = ['sk', 'live', 'vault', 'value', '7711', 'abcdef'].join('-');
  refreshVaultRedactionCache(() => ({ secrets: { stripe: { service: 'stripe', key: vaultValue } } }), { force: true });
  try {
    const health = await getDeploymentHealth({ vercelProjectId: 'prj_boundary' }, {
      includeLogs: true,
      getVercelLatest: async () => ({ id: 'dpl_1', state: 'ERROR' }),
      getVercelLogs: async () => ({ logs: [
        { text: 'Error: build failed' },
        { text: `STRIPE_SECRET_KEY=${vaultValue}` },
        { text: `using ${vaultValue} without a label` },
        { text: 'DATABASE_URL=postgres://user:pw@db.internal/app' },
      ] }),
    });
    assert.equal(health.status, 'failed');
    assert.equal('rawLogs' in health, false);
    const wire = JSON.stringify(health);
    assert.equal(wire.includes(vaultValue), false, 'known vault values are removed even without a KEY= label');
    assert.equal(wire.includes('user:pw'), false);
    assert.match(health.fullLogs, /Error: build failed/);
  } finally {
    setVaultRedactionEntries([]);
  }
});

test('#8057 the failure toast reads redacted logs and provider log fetchers redact at the source', () => {
  const html = source('src/dashboard.html');
  assert.doesNotMatch(html, /health\.rawLogs/);
  assert.match(html, /const rawError = health\.fullLogs \|\| health\.failureReason/);
  const deploy = source('src/deploy.js');
  assert.match(deploy, /text: redactDeployLogText\(e\.text \|\| e\.payload\?\.text \|\| ''\)/);
  assert.match(deploy, /text: redactDeployLogText\(l\.message\)/);
});
