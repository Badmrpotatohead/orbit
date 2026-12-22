import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { createSecurityStore } from '../src/security/store.js';
import { scanSecrets } from '../src/security/scanners.js';
import { createSecurityService } from '../src/security/service.js';
import {
  SECURITY_MCP_READ_TOOL_NAMES, SECURITY_MCP_TOOL_DEFINITIONS, SECURITY_MCP_WRITE_TOOL_NAMES,
} from '../src/mcp-security-tool-definitions.js';
import { executeSecurityMcpTool } from '../src/mcp-security-tools.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { CONTROL_PLANE_WRITE_TOOLS, classifyMcpRepositoryEffect } from '../src/mcp-repo-effect-classifier.js';
import { filterMcpToolsForAuthorization, isMcpToolAllowedForAuthorization } from '../src/mcp-project-auth.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = resolve('.orbit/tmp');
const token = 'ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzAQ7';
const OPERATOR = { authority: 'operator', credentialKind: 'local-operator-token' };
const ACTOR = 'mcp:operator:session-7';
const names = SECURITY_MCP_TOOL_DEFINITIONS.map(tool => tool.name);

async function fixture(t, { projects } = {}) {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'security mcp '));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'config.js'), `export const token = "${token}";\n`);
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']); git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  const db = new Database(':memory:');
  const store = createSecurityStore(db);
  const queue = new Map(); const approvals = []; let submissions = 0;
  const scanner = async args => { const result = await scanSecrets(args); return { ...result, status: result.cancelled ? 'cancelled' : result.issue ? 'partial' : 'completed', surfaces: [] }; };
  let registered = projects || { demo: { path: root, name: 'Demo' } };
  const service = createSecurityService({
    store, scanProject: scanner, getProjects: () => registered, resolveProject: () => ({ project: { path: root } }),
    getReadiness: async () => ({ available: false, reason: 'No account' }),
    queueFix: async input => { submissions++; queue.set(submissions, { id: submissions, status: 'pending_approval', metadata: input.metadata, content: input.content }); return { success: true, id: submissions }; },
    approveQueueRow: async (id, options) => { approvals.push({ id, ...options }); queue.get(id).status = 'pending'; return { ok: true }; },
    getQueueRow: async id => queue.get(id), getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
  });
  const securityMode = { getService: () => service, getStore: () => store, getProjects: () => registered, readiness: async () => ({ available: false, reason: 'No account' }) };
  t.after(async () => { await service.dispose(); db.close(); await rm(root, { recursive: true, force: true }); });
  const call = async (name, args = {}, authorization = OPERATOR, extra = {}) => {
    const response = await executeSecurityMcpTool(name, args, { securityMode, authorization, mcpSessionId: 'session-7', ...extra });
    assert.equal(response.content.length, 1);
    const text = response.content[0].text;
    assert.equal(text.includes(token), false, `${name} response never contains the source secret`);
    return { ...JSON.parse(text), isError: response.isError === true };
  };
  const audit = async () => {
    const started = await call('orbit_security_audit_start', { projects: ['demo'] });
    assert.equal(started.isError, false, JSON.stringify(started));
    await service.waitForRun(started.result.run.id);
    const results = await call('orbit_security_audit_results', { run_id: started.result.run.id });
    return { run: results.result.run, finding: results.result.findings[0] };
  };
  return { root, db, store, service, call, audit, approvals, counts: () => ({ submissions, approvals: approvals.length }), setProjects: next => { registered = next; } };
}

test('Security MCP tools publish strict schemas and one read/write classification each', () => {
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.length >= 32);
  for (const tool of SECURITY_MCP_TOOL_DEFINITIONS) {
    assert.match(tool.name, /^orbit_security_[a-z_]+$/);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const key of tool.inputSchema.required) assert.ok(Object.hasOwn(tool.inputSchema.properties, key), `${tool.name} requires a declared ${key}`);
    const read = SECURITY_MCP_READ_TOOL_NAMES.has(tool.name);
    assert.notEqual(read, SECURITY_MCP_WRITE_TOOL_NAMES.has(tool.name), `${tool.name} is exactly one of read or write`);
    assert.equal(MCP_READ_TOOL_NAMES.has(tool.name), read);
    assert.equal(MCP_WRITE_TOOL_NAMES.has(tool.name), !read);
    if (read) assert.equal(classifyMcpRepositoryEffect(tool.name, {}).effect, 'read_only');
    else assert.ok(CONTROL_PLANE_WRITE_TOOLS.has(tool.name), `${tool.name} is a declared control-plane mutation`);
  }
  const builtIns = extractBuiltInMcpToolNames(repoRoot);
  assert.deepEqual(names.filter(name => !builtIns.includes(name)), [], 'Security tools are registered in the MCP tool list');
  for (const mutation of ['orbit_security_audit_start', 'orbit_security_checklist_record', 'orbit_security_finding_triage', 'orbit_security_suppression_disable', 'orbit_security_fix_approve', 'orbit_security_plan_start', 'orbit_security_plan_pause', 'orbit_security_finding_confirm_rotation', 'orbit_security_plan_step_confirm_rotation', 'orbit_security_schedule_create', 'orbit_security_schedule_set_enabled']) {
    assert.ok(SECURITY_MCP_WRITE_TOOL_NAMES.has(mutation), `${mutation} is declared as a mutation`);
  }
});

test('Security MCP offers no bulk, implicit, or generic approval path', () => {
  assert.deepEqual(names.filter(name => /approve_all|bulk|batch|auto_approve/.test(name)), []);
  const approvals = SECURITY_MCP_TOOL_DEFINITIONS.filter(tool => /approve/.test(tool.name)).map(tool => [tool.name, Object.keys(tool.inputSchema.properties).sort()]);
  assert.deepEqual(approvals, [
    ['orbit_security_fix_approve', ['fix_id', 'preview_hash']],
    ['orbit_security_plan_step_approve', ['plan_id', 'preview_hash', 'step']],
  ]);
  for (const [name] of approvals) assert.ok(SECURITY_MCP_TOOL_DEFINITIONS.find(tool => tool.name === name).inputSchema.required.includes('preview_hash'));
  const arrays = SECURITY_MCP_TOOL_DEFINITIONS.flatMap(tool => Object.entries(tool.inputSchema.properties).filter(([, rule]) => rule.type === 'array').map(([key]) => `${tool.name}.${key}`));
  assert.deepEqual(arrays, ['orbit_security_cost_watch.projects', 'orbit_security_audit_start.projects', 'orbit_security_schedule_create.projects'], 'only project scopes accept lists; no tool accepts a list of findings, fixes, or steps');
});

test('Security MCP tools are operator-only for listing and calling', async t => {
  const tools = SECURITY_MCP_TOOL_DEFINITIONS;
  assert.equal(filterMcpToolsForAuthorization(tools, OPERATOR).length, tools.length);
  for (const authorization of [
    { authority: 'project-agent', credentialKind: 'project-token' },
    { authority: 'project-agent', credentialKind: 'project-token-readonly' },
    { authority: 'self-referential-read-only', credentialKind: 'cooperative-headers' },
    { authority: 'loopback-anonymous', credentialKind: 'none' },
    { authority: 'unauthenticated', credentialKind: 'none' },
  ]) {
    assert.deepEqual(filterMcpToolsForAuthorization(tools, authorization), [], `${authorization.authority} cannot list Security tools`);
    for (const name of names) assert.equal(isMcpToolAllowedForAuthorization(name, authorization), false);
  }
  const { call, store } = await fixture(t);
  for (const authorization of [{ authority: 'project-agent', credentialKind: 'project-token' }, null]) {
    const refused = await call('orbit_security_audit_start', { projects: ['demo'] }, authorization);
    assert.equal(refused.isError, true);
    assert.equal(refused.error, 'security_operator_required');
  }
  assert.equal(store.listRuns({ limit: 10 }).length, 0, 'refused calls never reach the service');
});

test('Security MCP arguments are schema-validated before the service is reached', async t => {
  const { call, store } = await fixture(t);
  const invalid = [
    ['orbit_security_audit_start', { projects: ['demo'], approve: true }],
    ['orbit_security_audit_start', { projects: 'demo' }],
    ['orbit_security_audit_start', {}],
    ['orbit_security_audit_start', { projects: ['demo'], profile: 'fast' }],
    ['orbit_security_audit_start', { projects: Array.from({ length: 31 }, (_, index) => `p${index}`) }],
    ['orbit_security_fix_approve', { fix_id: 'fix-1', preview_hash: 'not-a-hash' }],
    ['orbit_security_fix_approve', { fix_ids: ['fix-1'], preview_hash: 'a'.repeat(64) }],
    ['orbit_security_plan_step_approve', { plan_id: 'plan-1', step: '1', preview_hash: 'a'.repeat(64) }],
    ['orbit_security_finding_triage', { finding_id: '../etc', kind: 'not_problem', reason: 'x' }],
    ['orbit_security_finding_triage', { finding_id: 'f1', kind: 'not_problem', reason: 'x', suppress_pattern: 'yes' }],
    ['orbit_security_schedule_set_enabled', { schedule_id: 's1', enabled: 1 }],
    ['orbit_security_checklist', { baseline_id: 'b1', project: 'demo', level: 4 }],
  ];
  for (const [name, args] of invalid) {
    const response = await call(name, args);
    assert.equal(response.isError, true, `${name} ${JSON.stringify(args)} is rejected`);
    assert.equal(response.error, 'invalid_arguments', `${name} ${JSON.stringify(args)}: ${response.message}`);
  }
  const arrayArgs = await executeSecurityMcpTool('orbit_security_dashboard', [], { securityMode: { getService: () => { throw new Error('unreachable'); } }, authorization: OPERATOR });
  assert.equal(JSON.parse(arrayArgs.content[0].text).error, 'invalid_arguments');
  assert.equal(store.listRuns({ limit: 10 }).length, 0);
});

test('Security MCP scope accepts only registered projects', async t => {
  const { call, audit, setProjects, root } = await fixture(t);
  for (const [name, args] of [
    ['orbit_security_audit_start', { projects: ['not-registered'] }],
    ['orbit_security_schedule_create', { projects: ['not-registered'] }],
    ['orbit_security_checklist', { baseline_id: 'baseline-1', project: 'not-registered' }],
  ]) {
    const response = await call(name, args);
    assert.equal(response.error, 'unknown_project', `${name}: ${JSON.stringify(response)}`);
  }
  const { finding } = await audit();
  setProjects({ other: { path: root } });
  for (const [name, args] of [
    ['orbit_security_finding', { finding_id: finding.id }],
    ['orbit_security_finding_triage', { finding_id: finding.id, kind: 'not_problem', reason: 'scope check' }],
    ['orbit_security_fix_preview', { finding_id: finding.id }],
  ]) {
    const response = await call(name, args);
    assert.equal(response.error, 'unknown_project', `${name} fails closed once the project is unregistered`);
  }
});

test('Security MCP mutations record the MCP actor and redact stored and returned text', async t => {
  const { call, audit, db, store } = await fixture(t);
  const { run, finding } = await audit();
  assert.ok(finding, 'the fixture secret is found');
  const triaged = await call('orbit_security_finding_triage', { finding_id: finding.id, kind: 'risk_accepted', reason: `Accepted while rotating ${token}` });
  assert.equal(triaged.isError, false, JSON.stringify(triaged));
  assert.equal(triaged.actor, ACTOR);
  const triageRow = db.prepare('SELECT actor, reason FROM security_triage WHERE finding_id = ? ORDER BY id DESC').get(finding.id);
  assert.equal(triageRow.actor, ACTOR);
  assert.equal(triageRow.reason.includes(token), false);
  const restored = await call('orbit_security_finding_restore', { finding_id: finding.id });
  assert.equal(restored.isError, false);
  assert.equal(db.prepare("SELECT actor FROM security_triage WHERE finding_id = ? AND kind = 'restored' ORDER BY id DESC").get(finding.id).actor, ACTOR);

  const control = store.getChecklist({ baselineId: run.baselineId, projectId: 'demo', level: 1 }).controls[0];
  const recorded = await call('orbit_security_checklist_record', { baseline_id: run.baselineId, project: 'demo', control_id: control.controlId, status: 'needs-work', evidence: `Reviewed; found ${token}`, expected_version: 0 });
  assert.equal(recorded.isError, false, JSON.stringify(recorded));
  assert.equal(recorded.result.assessment.actor, ACTOR);
  assert.equal(recorded.result.assessment.version, 1);
  const stale = await call('orbit_security_checklist_record', { baseline_id: run.baselineId, project: 'demo', control_id: control.controlId, status: 'evidence-recorded', evidence: 'late', expected_version: 0 });
  assert.equal(stale.error, 'VERSION_CONFLICT');
  assert.equal(stale.status, 409);
  const checklist = await call('orbit_security_checklist', { baseline_id: run.baselineId, project: 'demo', limit: 5 });
  assert.equal(checklist.result.controls.length, 5);
  assert.equal(checklist.result.truncated, true);

  assert.equal((await call('orbit_security_finding_mark_fixed', { finding_id: finding.id })).isError, false);
  assert.equal(db.prepare('SELECT actor FROM security_fix_marks WHERE finding_id = ? ORDER BY id DESC').get(finding.id).actor, ACTOR);
  const personConfirms = async () => ({ approved: true, reason: 'approved' });
  assert.equal((await call('orbit_security_finding_confirm_rotation', { finding_id: finding.id }, OPERATOR, { confirmHuman: personConfirms })).isError, false);
  assert.equal(db.prepare('SELECT actor FROM security_rotations WHERE finding_id = ? ORDER BY id DESC').get(finding.id).actor, ACTOR);

  for (const name of ['orbit_security_dashboard', 'orbit_security_trends', 'orbit_security_schedules', 'orbit_security_notifications', 'orbit_security_readiness']) {
    const response = await call(name);
    assert.equal(response.isError, false, `${name}: ${JSON.stringify(response)}`);
    assert.equal(response.effect, 'read');
    assert.equal(response.actor, undefined, 'reads carry no mutation actor');
  }
});

test('#8057 Security MCP rotation confirmation needs the person, not just an operator credential', async t => {
  const { call, audit, db } = await fixture(t);
  const { finding } = await audit();
  const rotations = () => db.prepare('SELECT COUNT(*) AS n FROM security_rotations WHERE finding_id = ?').get(finding.id).n;

  const unattended = await call('orbit_security_finding_confirm_rotation', { finding_id: finding.id });
  assert.equal(unattended.isError, true);
  assert.equal(unattended.error, 'user_confirmation_required');
  assert.equal(rotations(), 0, 'an operator credential alone records no rotation');

  const requests = [];
  const rejected = await call('orbit_security_finding_confirm_rotation', { finding_id: finding.id }, OPERATOR, {
    confirmHuman: async request => { requests.push(request); return { approved: false, reason: 'rejected' }; },
  });
  assert.equal(rejected.error, 'user_confirmation_required');
  assert.equal(rotations(), 0, 'a rejected confirmation records no rotation');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].operation, 'confirm_credential_rotation');
  assert.deepEqual(requests[0].details, { findingId: finding.id, project: 'demo' });
  assert.equal(requests[0].source.callerName, 'orbit_security_finding_confirm_rotation');
  assert.equal(requests[0].source.mcpSessionId, 'session-7');

  const confirmed = await call('orbit_security_finding_confirm_rotation', { finding_id: finding.id }, OPERATOR, {
    confirmHuman: async () => ({ approved: true, reason: 'approved' }),
  });
  assert.equal(confirmed.isError, false, JSON.stringify(confirmed));
  assert.equal(rotations(), 1);
});

test('Security MCP internal failures are redacted and never echo exception text', async () => {
  const securityMode = {
    getService: () => ({ finding: () => { throw new Error(`database exploded near ${token} at C:\\Users\\someone\\queue.db`); } }),
    getStore: () => ({}), getProjects: () => ({ demo: {} }),
  };
  const response = await executeSecurityMcpTool('orbit_security_finding', { finding_id: 'finding-1' }, { securityMode, authorization: OPERATOR });
  const text = response.content[0].text;
  assert.equal(response.isError, true);
  assert.equal(text.includes(token), false);
  assert.equal(text.includes('exploded'), false);
  assert.equal(text.includes('queue.db'), false);
  assert.equal(JSON.parse(text).status, 500);
});

test('Security MCP cannot manufacture native fix approval even with a reviewed hash', async t => {
  const { call, audit, approvals, counts } = await fixture(t);
  const { finding } = await audit();
  const preview = await call('orbit_security_fix_preview', { finding_id: finding.id });
  assert.equal(preview.isError, false, JSON.stringify(preview));
  const fix = preview.result.fix;
  assert.match(fix.previewHash, /^[a-f0-9]{64}$/);
  const mismatch = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: 'f'.repeat(64) });
  assert.equal(mismatch.error, 'automated_approval_not_permitted');
  assert.deepEqual(counts(), { submissions: 0, approvals: 0 }, 'a mismatched hash queues nothing');
  const approved = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assert.equal(approved.isError, true);
  assert.equal(approved.error, 'automated_approval_not_permitted');
  assert.equal(approvals.length, 0);
  await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assert.deepEqual(counts(), { submissions: 0, approvals: 0 }, 'replaying one approval never queues twice');
  const readBack = await call('orbit_security_fix', { fix_id: fix.id });
  assert.equal(readBack.effect, 'write', 'fix reads refresh queue-derived status and are declared as writes');
});

test('Security MCP approval fails closed on source drift after preview', async t => {
  const { call, audit, root, counts } = await fixture(t);
  const { finding } = await audit();
  const { result: { fix } } = await call('orbit_security_fix_preview', { finding_id: finding.id });
  await writeFile(join(root, 'src', 'config.js'), `export const token = "${token}";\nexport const changed = true;\n`);
  const drifted = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assert.equal(drifted.isError, true);
  assert.equal(drifted.error, 'automated_approval_not_permitted');
  assert.deepEqual(counts(), { submissions: 0, approvals: 0 });
});

test('Security MCP campaigns retain individual previews and refuse non-native approval', async t => {
  const { call, audit, approvals } = await fixture(t);
  const { run } = await audit();
  const created = await call('orbit_security_plan_create', { run_id: run.id });
  assert.equal(created.isError, false, JSON.stringify(created));
  const planId = created.result.plan.id;
  const early = await call('orbit_security_plan_step_approve', { plan_id: planId, step: 1, preview_hash: 'a'.repeat(64) });
  assert.equal(early.error, 'automated_approval_not_permitted');
  const started = await call('orbit_security_plan_start', { plan_id: planId });
  assert.equal(started.isError, false, JSON.stringify(started));
  const rotation = started.result.plan.steps.find(step => step.userAction === 'confirm-rotation');
  assert.ok(rotation, 'secret campaigns keep a separate user-only rotation step');
  let rotationPrompts = 0;
  const blockedRotation = await call('orbit_security_plan_step_confirm_rotation', { plan_id: planId, step: rotation.n }, OPERATOR, {
    confirmHuman: async () => { rotationPrompts++; return { approved: true }; },
  });
  assert.equal(blockedRotation.error, 'campaign_dependency_pending');
  assert.equal(rotationPrompts, 0, '#8057 the person is asked only once every rotation precondition holds');
  const previewed = await call('orbit_security_plan_step_preview', { plan_id: planId, step: 1 });
  assert.equal(previewed.isError, false, JSON.stringify(previewed));
  const hash = previewed.result.fix.previewHash;
  const wrong = await call('orbit_security_plan_step_approve', { plan_id: planId, step: 1, preview_hash: 'b'.repeat(64) });
  assert.equal(wrong.error, 'automated_approval_not_permitted');
  const approved = await call('orbit_security_plan_step_approve', { plan_id: planId, step: 1, preview_hash: hash });
  assert.equal(approved.isError, true);
  assert.equal(approved.error, 'automated_approval_not_permitted');
  assert.equal(approvals.length, 0);
  const exported = await call('orbit_security_plan_export', { plan_id: planId });
  assert.equal(exported.isError, false);
  assert.match(exported.result.markdown, /^# Orbit Security Fix Plan/);
  assert.equal(approvals.length, 0, 'export never approves or queues');
  const paused = await call('orbit_security_plan_pause', { plan_id: planId });
  assert.equal(paused.result.plan.id, planId);
});
