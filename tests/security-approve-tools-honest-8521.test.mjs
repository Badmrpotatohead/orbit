// #8521 — the two Security MCP approve tools only confirm an approval a person
// already gave in Orbit desktop. Their descriptions must say so, an agent call
// before that approval must get a structured human-only refusal, no MCP call may
// create the approval, and behaviour after a real native approval is unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = resolve(repoRoot, '.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const suiteRoot = mkdtempSync(join(scratch, 'security-approve-8521-'));
const configRoot = join(suiteRoot, 'config');
mkdirSync(configRoot);
process.env.ORBIT_CONFIG_DIR = configRoot;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ settings: {}, projects: { demo: { path: suiteRoot, settings: { dispatchWithoutHumanApproval: false } } } }));

const Database = (await import('better-sqlite3')).default;
const { createSecurityStore } = await import('../src/security/store.js');
const { scanSecrets } = await import('../src/security/scanners.js');
const { createSecurityService } = await import('../src/security/service.js');
const { SECURITY_MCP_TOOL_DEFINITIONS } = await import('../src/mcp-security-tool-definitions.js');
const { executeSecurityMcpTool } = await import('../src/mcp-security-tools.js');
const { resolveDispatchApproval } = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const queue = await import('../src/queue.js');
const config = await import('../src/config.js');
await queue.initQueue();
const queueDb = queue.getDb();

test.after(async () => {
  queueDb.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(suiteRoot, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
});

// Built at runtime so no credential-shaped literal sits in the source.
const token = ['ghp', ['aB3dE5fG7hI9', 'jK2mN4pQ6rS8', 'tU0vW1xYzAQ7'].join('')].join('_');
const OPERATOR_KIND = ['local', 'operator', 'token'].join('-');
const OPERATOR = { authority: 'operator', credentialKind: OPERATOR_KIND };
const APPROVE_TOOLS = ['orbit_security_fix_approve', 'orbit_security_plan_step_approve'];
const describe = name => SECURITY_MCP_TOOL_DEFINITIONS.find(tool => tool.name === name).description;
const receiptCount = () => queueDb.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts').get().n;
const promptCount = () => queueDb.prepare('SELECT COUNT(*) AS n FROM prompts').get().n;

async function fixture(t) {
  const root = mkdtempSync(join(suiteRoot, 'project-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'config.js'), `export const token = "${token}";\n`);
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']);
  git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  config.patchProject('demo', project => ({ ...project, path: root }));
  const db = new Database(':memory:');
  const store = createSecurityStore(db);
  const registered = { demo: { path: root, name: 'Demo' } };
  const scanner = async args => { const result = await scanSecrets(args); return { ...result, status: result.cancelled ? 'cancelled' : result.issue ? 'partial' : 'completed', surfaces: [] }; };
  const service = createSecurityService({
    queueDb, store, scanProject: scanner, getProjects: () => registered, resolveProject: () => ({ project: { path: root } }),
    getReadiness: async () => ({ available: false, reason: 'No account' }),
    // The same queue the desktop stages into; staging is a desktop-only route.
    queueFix: async ({ project, content, metadata }) => ({ success: true, id: queue.enqueue(project, content, metadata, 'pending_approval') }),
    getQueueRow: async id => queueDb.prepare('SELECT * FROM prompts WHERE id = ?').get(id),
    findQueuedFix: fixId => queueDb.prepare("SELECT id FROM prompts WHERE json_valid(metadata) AND json_extract(metadata, '$.security.fixId') = ? ORDER BY id LIMIT 1").get(fixId),
    approveQueueRow: async () => { throw new Error('Security never approves a queue row itself.'); },
    getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
  });
  const securityMode = { getService: () => service, getStore: () => store, getProjects: () => registered, readiness: async () => ({ available: false }) };
  t.after(async () => { await service.dispose(); db.close(); });
  const call = async (name, args = {}) => {
    const response = await executeSecurityMcpTool(name, args, { securityMode, authorization: OPERATOR, mcpSessionId: 'session-8521' });
    const text = response.content[0].text;
    assert.equal(text.includes(token), false, `${name} never returns the source secret`);
    return { ...JSON.parse(text), isError: response.isError === true };
  };
  const audit = async () => {
    const started = await call('orbit_security_audit_start', { projects: ['demo'] });
    assert.equal(started.isError, false, JSON.stringify(started));
    await service.waitForRun(started.result.run.id);
    const results = await call('orbit_security_audit_results', { run_id: started.result.run.id });
    assert.ok(results.result.findings[0], 'the fixture secret is found');
    return { run: results.result.run, finding: results.result.findings[0] };
  };
  // What the person does in Orbit desktop: the final approval screen stages the
  // exact preview, then native confirmation approves that queue row.
  const humanApproves = async (fixId, previewHash) => {
    const staged = await service.fixes.stage(fixId, { previewHash });
    const native = createNativeApprovalService({ db: queueDb, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
    await native.execute(native.prepare({ action: 'approve', project: 'demo', rowIds: [staged.rowId] }));
    const row = queueDb.prepare('SELECT * FROM prompts WHERE id = ?').get(staged.rowId);
    assert.equal(resolveDispatchApproval(row, { db: queueDb }).authority, 'human_approved', 'the native confirmation is a real human approval');
    return staged;
  };
  return { service, store, call, audit, humanApproves };
}

function assertHumanOnlyRefusal(response, name) {
  assert.equal(response.isError, true, JSON.stringify(response));
  assert.equal(response.error, 'automated_approval_not_permitted', 'the stable code is unchanged for existing clients');
  assert.equal(response.status, 403);
  assert.equal(response.human_action_required, true);
  assert.equal(response.retryable, false);
  assert.match(response.message, /A person must approve/);
  assert.match(response.message, /Orbit desktop app/);
  assert.match(response.message, /cannot approve it/);
  assert.match(response.message, /retrying this call will not help/);
  assert.match(response.approve_in, /^Orbit desktop > Security > /);
  assert.ok(Array.isArray(response.next_steps) && response.next_steps.length === 3);
  assert.ok(response.next_steps.some(step => step.includes(name)), 'says to call the tool again once approved');
  assert.equal(response.result, undefined, 'a refusal carries no result');
}

test('#8521 approve tool descriptions lead with the human-only step and say what to do instead', () => {
  const fix = describe('orbit_security_fix_approve');
  const step = describe('orbit_security_plan_step_approve');
  for (const description of [fix, step]) {
    const first = description.split('; ')[0];
    assert.match(first, /^Confirm one .+ that a person has already approved in the Orbit desktop app/, 'first sentence says what the tool really does');
    assert.match(description, /an agent cannot approve/);
    assert.match(description, /automated_approval_not_permitted \(retryable: false\)/);
    assert.match(description, /retrying will not help/);
    assert.doesNotMatch(description, /^Approve/, 'no longer reads as an agent approval');
  }
  assert.match(fix, /orbit_security_fix_preview/);
  assert.match(fix, /Security > the finding's proposed fix > "Approve this change" > "Approve & run this step"/);
  assert.match(step, /orbit_security_plan_step_preview/);
  assert.match(step, /Security > "Your fix plan" > this step > "Approve this step"/);
  assert.match(describe('orbit_security_plan_start'), /must be approved by a person in Orbit desktop/);
  assert.match(describe('orbit_security_plan_start'), /starting a campaign approves nothing/);
  for (const name of ['orbit_security_finding_confirm_rotation', 'orbit_security_plan_step_confirm_rotation']) {
    assert.match(describe(name), /^Ask the person, on the Orbit dashboard, to confirm/);
    assert.match(describe(name), /An agent cannot attest it/);
  }
  // The UI names quoted in the descriptions are the real button and heading text.
  const ui = readFileSync(join(repoRoot, 'src', 'modules', 'security-mode.js'), 'utf8');
  for (const label of ['Approve this change', 'Approve &amp; run this step', 'Your fix plan', 'Approve this step']) assert.ok(ui.includes(label), `Security UI shows "${label}"`);
});

test('#8521 MCP has no path that stages or grants a security approval', () => {
  const names = SECURITY_MCP_TOOL_DEFINITIONS.map(tool => tool.name);
  assert.deepEqual(names.filter(name => /stage|prepare|grant|native|confirm_approval|approve_all|bulk|auto_approve/.test(name)), []);
  assert.deepEqual(names.filter(name => /approve/.test(name)), APPROVE_TOOLS, 'still exactly the two existing tools, not renamed');
  const handlers = readFileSync(join(repoRoot, 'src', 'mcp-security-tools.js'), 'utf8');
  for (const forbidden of ['.stage(', 'approveQueueRow', 'native-approval-authority', 'prepare-native-approval', 'createNativeApprovalService', 'issueApprovalReceipt']) {
    assert.equal(handlers.includes(forbidden), false, `MCP Security handlers never reach ${forbidden}`);
  }
});

test('#8521 fix approve: agent call before human approval is refused and creates nothing; after it, unchanged', async t => {
  const { call, audit, service, store, humanApproves } = await fixture(t);
  const { finding } = await audit();
  const preview = await call('orbit_security_fix_preview', { finding_id: finding.id });
  assert.equal(preview.isError, false, JSON.stringify(preview));
  const fix = preview.result.fix;
  const before = { receipts: receiptCount(), prompts: promptCount() };

  const unstaged = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assertHumanOnlyRefusal(unstaged, 'orbit_security_fix_approve');
  assert.match(unstaged.approve_in, /"Approve this change"/);
  const retried = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assertHumanOnlyRefusal(retried, 'orbit_security_fix_approve');
  assert.deepEqual({ receipts: receiptCount(), prompts: promptCount() }, before, 'refused calls stage no queue row and mint no receipt');
  assert.equal(store.getFix(fix.id).queueId ?? null, null);

  // The person opened the final approval screen (staged) but has not confirmed.
  const staged = await service.fixes.stage(fix.id, { previewHash: fix.previewHash });
  const stagedRow = () => queueDb.prepare('SELECT * FROM prompts WHERE id = ?').get(staged.rowId);
  const pending = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assertHumanOnlyRefusal(pending, 'orbit_security_fix_approve');
  assert.equal(stagedRow().status, 'pending_approval', 'an MCP call never approves the staged row');
  assert.notEqual(resolveDispatchApproval(stagedRow(), { db: queueDb }).authority, 'human_approved');
  assert.equal(queueDb.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts WHERE queue_row_id = ?').get(staged.rowId).n, 0);

  // Behaviour once a real native human approval exists: the MCP tool succeeds
  // exactly as the desktop route's service call does, and adds nothing.
  await humanApproves(fix.id, fix.previewHash);
  const afterHuman = { receipts: receiptCount(), prompts: promptCount() };
  const viaMcp = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: fix.previewHash });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp));
  assert.equal(viaMcp.effect, 'write');
  assert.equal(viaMcp.actor, 'mcp:operator:session-8521');
  const direct = await service.fixes.approve(fix.id, { previewHash: fix.previewHash, actor: 'operator' });
  assert.equal(viaMcp.result.fix.id, direct.id);
  assert.equal(viaMcp.result.fix.status, direct.status);
  assert.equal(viaMcp.result.fix.previewHash, direct.previewHash);
  assert.deepEqual({ receipts: receiptCount(), prompts: promptCount() }, afterHuman, 'confirming adds no row or receipt');

  // A wrong hash after approval keeps its existing, non-human-only error.
  const wrong = await call('orbit_security_fix_approve', { fix_id: fix.id, preview_hash: 'f'.repeat(64) });
  assert.equal(wrong.error, 'preview_mismatch');
  assert.equal(wrong.human_action_required, undefined);
});

test('#8521 plan step approve: refused before human approval, unchanged after it', async t => {
  const { call, audit, service, store, humanApproves } = await fixture(t);
  const { run } = await audit();
  const planId = (await call('orbit_security_plan_create', { run_id: run.id })).result.plan.id;
  assert.equal((await call('orbit_security_plan_start', { plan_id: planId })).isError, false);
  const previewed = await call('orbit_security_plan_step_preview', { plan_id: planId, step: 1 });
  assert.equal(previewed.isError, false, JSON.stringify(previewed));
  const fix = previewed.result.fix;
  const before = { receipts: receiptCount(), prompts: promptCount() };

  const refused = await call('orbit_security_plan_step_approve', { plan_id: planId, step: 1, preview_hash: fix.previewHash });
  assertHumanOnlyRefusal(refused, 'orbit_security_plan_step_approve');
  assert.match(refused.approve_in, /"Your fix plan" > this step > "Approve this step"/);
  assert.deepEqual({ receipts: receiptCount(), prompts: promptCount() }, before, 'a refused step approval stages and approves nothing');
  assert.equal(store.getFix(fix.id).queueId ?? null, null);

  await humanApproves(fix.id, fix.previewHash);
  const afterHuman = { receipts: receiptCount(), prompts: promptCount() };
  const viaMcp = await call('orbit_security_plan_step_approve', { plan_id: planId, step: 1, preview_hash: fix.previewHash });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp));
  const direct = await service.approveCampaignStep(planId, 1, { previewHash: fix.previewHash, actor: 'operator' });
  assert.equal(viaMcp.result.step.n, direct.step.n);
  assert.equal(viaMcp.result.step.fixId, fix.id);
  assert.equal(viaMcp.result.step.status, direct.step.status);
  assert.deepEqual({ receipts: receiptCount(), prompts: promptCount() }, afterHuman, 'confirming adds no row or receipt');
});
