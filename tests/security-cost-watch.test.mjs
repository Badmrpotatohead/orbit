import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  analyzeVercelDeployments,
  analyzeNeonEndpoints,
  analyzeGitHubRuns,
  checkVercelCostActivity,
  checkNeonCostActivity,
  checkGitHubCostActivity,
  normalizeCostWatchSettings,
} from '../src/security/cost-watch.js';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';
import { renderCostWatchGroup } from '../src/modules/security-mode.js';
import { SECURITY_MCP_READ_TOOL_NAMES, SECURITY_MCP_TOOL_DEFINITIONS } from '../src/mcp-security-tool-definitions.js';
import { executeSecurityMcpTool } from '../src/mcp-security-tools.js';

const NOW = '2026-09-15T00:00:00.000Z';
const DAY = 86_400_000;
const at = hoursAgo => Date.parse(NOW) - hoursAgo * 3_600_000;
let fixtureId = 0;
const vercelDeployment = (hoursAgo, extra = {}) => ({ uid: `d-${hoursAgo}-${++fixtureId}`, createdAt: at(hoursAgo), ...extra });
const githubRun = (hoursAgo, workflowId = 1, extra = {}) => ({ id: `${workflowId}-${hoursAgo}-${++fixtureId}`, workflow_id: workflowId, name: `Workflow ${workflowId}`, created_at: new Date(at(hoursAgo)).toISOString(), event: 'workflow_dispatch', ...extra });

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body };
}

function queuedFetch(responses) {
  const queue = [...responses];
  return async () => queue.shift() || jsonResponse(200, { deployments: [], pagination: {} });
}

test('Vercel normal, non-overlapping spike, and near-zero baseline fixtures', () => {
  const normal = analyzeVercelDeployments([
    ...Array.from({ length: 2 }, (_, index) => vercelDeployment(index + 1)),
    ...Array.from({ length: 14 }, (_, index) => vercelDeployment(25 + index * 10)),
  ], { project: 'app', now: NOW });
  assert.deepEqual(normal.findings, []);

  const spike = analyzeVercelDeployments([
    ...Array.from({ length: 12 }, (_, index) => vercelDeployment(index + 1, { meta: { githubCommitRef: 'main', githubCommitSha: `sha-${index}` } })),
    ...Array.from({ length: 14 }, (_, index) => vercelDeployment(25 + index * 10)),
  ], { project: 'app', now: NOW });
  assert.equal(spike.findings[0].severity, 'important');
  assert.equal(spike.findings[0].details.deployments24h, 12);
  assert.equal(spike.findings[0].details.baselineDeployments, 14, 'the current spike is excluded from its baseline');
  assert.deepEqual(spike.findings[0].details.branches, ['main']);
  assert.equal(spike.findings[0].details.commits.length, 12);

  const nearZero = analyzeVercelDeployments(Array.from({ length: 10 }, (_, index) => vercelDeployment(index + 1)), { project: 'app', now: NOW });
  assert.equal(nearZero.findings[0].severity, 'important');
  assert.match(nearZero.findings[0].summary, /10 deployments.*0\/day/);
  const urgent = analyzeVercelDeployments([
    ...Array.from({ length: 50 }, (_, index) => vercelDeployment((index % 23) + 1)),
    ...Array.from({ length: 35 }, (_, index) => vercelDeployment(25 + index * 4)),
  ], { project: 'app', now: NOW });
  assert.equal(urgent.findings[0].severity, 'urgent');
  const absolute = analyzeVercelDeployments([
    ...Array.from({ length: 200 }, (_, index) => vercelDeployment((index % 23) + 1)),
    ...Array.from({ length: 700 }, (_, index) => vercelDeployment(25 + (index % 160))),
  ], { project: 'app', now: NOW });
  assert.equal(absolute.findings[0].severity, 'urgent');
});

test('Vercel classifies 403, rate limit, missing fields, and malformed body without findings', async () => {
  const base = { project: 'app', projectConfig: { vercelProjectId: 'prj_fixture' }, credential: 'fixture', now: NOW };
  assert.equal((await checkVercelCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(403, {})]) })).status, 'unavailable');
  assert.equal((await checkVercelCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(429, {})]) })).status, 'error');
  assert.equal((await checkVercelCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(200, { deployments: [{ uid: 'missing-time' }], pagination: {} })]) })).status, 'gap');
  assert.equal((await checkVercelCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(200, { nope: [] })]) })).status, 'gap');
});

test('Neon normal and policy fixtures use endpoint configuration but never infer missing active hours', () => {
  const normal = analyzeNeonEndpoints({ project: 'app', now: NOW, branches: [{ id: 'b-prod', name: 'production' }], endpoints: [{ id: 'ep-prod', branch_id: 'b-prod', current_state: 'active', suspend_timeout_seconds: 0, last_active: NOW }] });
  assert.equal(normal.status, 'checked');
  assert.deepEqual(normal.findings, [], 'production policy is unset by default');
  assert.equal(Object.hasOwn(normal.resources[0], 'activeHours'), false, 'last_active is not an active-duration signal');

  const policy = analyzeNeonEndpoints({ project: 'app', now: NOW, branches: [{ id: 'b-dev', name: 'feature-x' }], endpoints: [{ id: 'ep-dev', branch_id: 'b-dev', current_state: 'active', suspend_timeout_seconds: 0, active_time_seconds: 8 * DAY / 1000 }] });
  assert.deepEqual(policy.findings.map(item => item.fingerprint), ['neon:configuration:ep-dev', 'neon:activity:ep-dev']);
  assert.equal(policy.findings[1].severity, 'urgent');
  assert.equal(policy.findings[1].details.activeHours, 192);
  const important = analyzeNeonEndpoints({ project: 'app', now: NOW, branches: [{ id: 'b-test', name: 'test' }], endpoints: [{ id: 'ep-test', branch_id: 'b-test', current_state: 'active', suspend_timeout_seconds: 300, active_hours: 72 }] });
  assert.equal(important.findings[0].severity, 'important');
  const overridden = analyzeNeonEndpoints({ project: 'app', now: NOW, endpointPolicies: { 'ep-dev': false }, branches: [{ id: 'b-dev', name: 'feature-x' }], endpoints: [{ id: 'ep-dev', branch_id: 'b-dev', current_state: 'active', suspend_timeout_seconds: 0, active_hours: 200 }] });
  assert.deepEqual(overridden.findings, []);
});

test('Neon classifies 403, rate limit, missing fields, and malformed body', async () => {
  const base = { project: 'app', projectConfig: { neonProjectId: 'neon-fixture' }, credential: 'fixture', settings: normalizeCostWatchSettings(), now: NOW };
  assert.equal((await checkNeonCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(403, {})]) })).status, 'unavailable');
  assert.equal((await checkNeonCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(429, {})]) })).status, 'error');
  const missing = await checkNeonCostActivity({ ...base, fetchImpl: queuedFetch([
    jsonResponse(200, { projects: [{ id: 'neon-fixture', name: 'app' }] }),
    jsonResponse(200, { branches: [{ id: 'b', name: 'dev' }] }),
    jsonResponse(200, { endpoints: [{ id: 'ep', branch_id: 'b', current_state: 'active' }] }),
  ]) });
  assert.equal(missing.status, 'gap');
  const malformed = await checkNeonCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(200, { projects: 'not-an-array' })]) });
  assert.equal(malformed.status, 'gap');
});

test('GitHub Actions normal, spike, near-zero baseline, and manual-only policy fixtures are separate', () => {
  const normal = analyzeGitHubRuns([
    ...Array.from({ length: 2 }, (_, index) => githubRun(index + 1)),
    ...Array.from({ length: 14 }, (_, index) => githubRun(25 + index * 10)),
  ], { project: 'app', repo: 'owner/app', now: NOW });
  assert.deepEqual(normal.findings, []);
  const spike = analyzeGitHubRuns([
    ...Array.from({ length: 20 }, (_, index) => githubRun(index + 1, 7)),
    ...Array.from({ length: 7 }, (_, index) => githubRun(25 + index * 20, 7)),
  ], { project: 'app', repo: 'owner/app', now: NOW });
  assert.equal(spike.findings[0].fingerprint, 'github:workflow:owner/app:7');
  assert.equal(spike.findings[0].details.baselineRuns, 7, 'the current spike is excluded from its baseline');
  const nearZero = analyzeGitHubRuns(Array.from({ length: 20 }, (_, index) => githubRun(index + 1, 9)), { project: 'app', repo: 'owner/app', now: NOW });
  assert.equal(nearZero.findings[0].details.baselineDailyAverage, 0);
  const policy = analyzeGitHubRuns([githubRun(1, 3, { event: 'push' })], { project: 'app', repo: 'owner/app', policy: 'manual-only', now: NOW });
  assert.equal(policy.findings[0].fingerprint, 'github:policy:owner/app');
  assert.notEqual(policy.findings[0].fingerprint, 'github:activity:owner/app');
  const urgent = analyzeGitHubRuns(Array.from({ length: 200 }, (_, index) => githubRun((index % 23) + 1, 11)), { project: 'app', repo: 'owner/app', now: NOW });
  assert.equal(urgent.findings.find(item => item.fingerprint === 'github:activity:owner/app')?.severity, 'urgent');
});

test('GitHub classifies 403, rate limit, missing fields, and malformed body', async () => {
  const base = { project: 'app', projectConfig: { github_repo: 'owner/app' }, credential: 'fixture', now: NOW };
  assert.equal((await checkGitHubCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(403, {})]) })).status, 'unavailable');
  assert.equal((await checkGitHubCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(429, {})]) })).status, 'error');
  assert.equal((await checkGitHubCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(200, { workflow_runs: [{ workflow_id: 1 }] })]) })).status, 'gap');
  assert.equal((await checkGitHubCostActivity({ ...base, fetchImpl: queuedFetch([jsonResponse(200, { workflow_runs: {} })]) })).status, 'gap');
});

test('provider errors keep a spike active and stale until a successful contradictory check resolves it', async () => {
  const db = new Database(':memory:');
  const store = createSecurityStore(db, { now: () => NOW });
  try {
    const spike = { provider: 'vercel', project: 'app', status: 'checked', checkedAt: NOW, findings: [{ fingerprint: 'vercel:activity:app', severity: 'important', summary: 'Vercel spike', details: {} }] };
    store.reconcileCostWatchResult(spike);
    const denied = await checkVercelCostActivity({ project: 'app', projectConfig: { vercelProjectId: 'prj_fixture' }, credential: 'fixture', now: new Date(Date.parse(NOW) + DAY).toISOString(), fetchImpl: queuedFetch([jsonResponse(403, {})]) });
    store.reconcileCostWatchResult(denied);
    store.reconcileCostWatchResult({ provider: 'vercel', project: 'app', status: 'error', checkedAt: new Date(Date.parse(NOW) + 2 * DAY).toISOString(), reason: 'Rate limited.', findings: [] });
    let result = store.getCostWatchResult('app', 'vercel');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].stale, true);
    assert.equal(store.listSecurityNotifications().filter(item => /couldn't be checked/.test(item.message)).length, 1, 'consecutive unavailable/error checks emit one stale notice');
    store.reconcileCostWatchResult({ provider: 'vercel', project: 'app', status: 'checked', checkedAt: new Date(Date.parse(NOW) + 3 * DAY).toISOString(), findings: [] });
    result = store.getCostWatchResult('app', 'vercel');
    assert.equal(result.findings.length, 0);
    assert.equal(store.listSecurityNotifications().filter(item => /returned to normal/.test(item.message)).length, 1);
  } finally { db.close(); }
});

test('unchanged findings do not notify, worsened findings do, and resolved recurrence has a new keyed notice', () => {
  const db = new Database(':memory:');
  const store = createSecurityStore(db, { now: () => NOW });
  const input = severity => ({ provider: 'github', project: 'app', status: 'checked', checkedAt: NOW, findings: [{ fingerprint: 'github:workflow:owner/app:1', severity, summary: 'Workflow spike', details: {} }] });
  try {
    store.reconcileCostWatchResult(input('important'));
    store.reconcileCostWatchResult(input('important'));
    assert.equal(store.listSecurityNotifications().length, 1);
    store.reconcileCostWatchResult(input('urgent'));
    assert.equal(store.listSecurityNotifications().length, 2);
    store.reconcileCostWatchResult({ provider: 'github', project: 'app', status: 'checked', checkedAt: NOW, findings: [] });
    store.reconcileCostWatchResult(input('important'));
    const result = store.getCostWatchResult('app', 'github');
    assert.equal(result.findings[0].recurrenceCount, 1);
    assert.equal(store.listSecurityNotifications().filter(item => /recurred/.test(item.message)).length, 1);
  } finally { db.close(); }
});

test('provider watches default off, run daily on the Security scheduler, and Check now is explicit', async () => {
  const db = new Database(':memory:');
  let clock = Date.parse(NOW);
  const calls = [];
  const store = createSecurityStore(db, { now: () => new Date(clock).toISOString() });
  const service = createSecurityService({
    store,
    scanProject: async () => ({ status: 'completed', findings: [], coverage: [] }),
    resolveProject: async () => ({ path: '.' }),
    getProjects: () => ({ app: { display_name: 'App', path: '.', vercelProjectId: 'prj_fixture' } }),
    now: () => new Date(clock).toISOString(),
    checkCostProvider: async input => { calls.push(input.provider); return { provider: input.provider, project: input.project, status: 'checked', checkedAt: new Date(clock).toISOString(), findings: [] }; },
  });
  try {
    assert.equal(store.getCostWatchSettings('app').providers.vercel.enabled, false);
    await service.tick();
    assert.equal(calls.length, 0);
    await service.updateCostWatchSettings('app', { providers: { vercel: { enabled: true } } });
    await service.tick();
    await service.tick();
    assert.deepEqual(calls, ['vercel']);
    await service.checkCostWatchNow({ projects: ['app'] });
    assert.deepEqual(calls, ['vercel', 'vercel']);
    clock += DAY + 1;
    await service.tick();
    assert.deepEqual(calls, ['vercel', 'vercel', 'vercel']);
  } finally { await service.dispose(); db.close(); }
});

test('cost-watch UI uses plain stale copy and credential labels without values', () => {
  const html = renderCostWatchGroup({ results: [{ provider: 'neon', project: 'app', status: 'unavailable', checkedAt: NOW, stale: true, reason: "The connected account doesn't expose usage details on this plan.", findings: [{ lastConfirmedAt: NOW }] }] });
  assert.match(html, /Neon activity couldn't be checked/);
  assert.match(html, /Stale — last confirmed/);
  assert.doesNotMatch(html, /Bearer|token prefix/);
});

test('MCP cost watch is read-only and always returns status and checkedAt', async () => {
  assert.equal(SECURITY_MCP_READ_TOOL_NAMES.has('orbit_security_cost_watch'), true);
  assert.equal(SECURITY_MCP_TOOL_DEFINITIONS.some(item => item.name === 'orbit_security_cost_watch'), true);
  const securityMode = {
    getProjects: () => ({ app: {} }),
    getService: () => ({ costWatch: async () => ({ results: [{ provider: 'vercel', project: 'app', status: 'checked', checkedAt: NOW, stale: false, findings: [] }] }) }),
    getStore: () => ({}),
  };
  const response = await executeSecurityMcpTool('orbit_security_cost_watch', { projects: ['app'] }, { securityMode, authorization: { authority: 'operator' } });
  const body = JSON.parse(response.content[0].text);
  assert.deepEqual(body.result.results[0], { provider: 'vercel', project: 'app', status: 'checked', checkedAt: NOW, stale: false, findings: [] });
  assert.equal(SECURITY_MCP_TOOL_DEFINITIONS.some(item => /cost.watch/i.test(item.name) && /(enable|disable|check_now)/i.test(item.name)), false);
});
