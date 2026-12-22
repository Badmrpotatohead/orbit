import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAuthorityRouteHarness, freshCore } from './helpers/approval-handler-harness.mjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-authority-routes-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  manual: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  policy: { path: root, settings: { dispatchWithoutHumanApproval: false } },
} }));
const h = await createAuthorityRouteHarness();
const authority = await import('../src/dispatch-approval-authority.js');
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handles */ } });
const add = (project = 'manual', metadata = null, status = 'pending_approval') =>
  h.queue.enqueue(project, `[Fixture] Prompt #NEXT — approval test\ncomplexity: low\n\nDo fixture work.`, metadata, status);
const row = id => h.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => h.db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid').all(id);
const snapshot = () => JSON.stringify({ rows: h.db.prepare('SELECT * FROM prompts ORDER BY id').all(),
  receipts: h.db.prepare('SELECT * FROM queue_approval_receipts ORDER BY rowid').all(),
  launches: h.launches, broadcasts: h.broadcasts });
const forged = cdp => ({ origin: 'http://localhost:4853', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors',
  'x-orbit-actor': 'operator', 'x-orbit-surface': 'dashboard', authorization: 'Bearer disposable', 'x-orbit-cdp': String(cdp) });
const nativeApprove = ids => h.native.execute(h.native.prepare({ action: 'approve', project: 'manual', rowIds: ids }));

test('move sender refuses forged proof without touching the row; native authority moves with its receipt identity', async () => {
  const id = add(), before = snapshot();
  const denied = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, headers: forged(true),
    body: { targetNodeId: 'fixture-receiver', approvedBy: 'operator', approvalReceipt: { receiptId: 'invented' } } });
  assert.equal(denied.status, 403); assert.equal(denied.body.code, 'automated_approval_not_permitted');
  assert.equal(snapshot(), before); assert.equal(h.moveFrames.length, 0);
  await nativeApprove([id]);
  const receipt = receipts(id).at(-1);
  const moved = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, body: { targetNodeId: 'fixture-receiver' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body)); assert.equal(row(id).status, 'moved');
  assert.deepEqual(h.moveFrames.at(-1).metadata.relayMove.approvalReceipt,
    { receiptId: receipt.id, eventType: 'approved', nodeId: 'fixture-sender', approvedAt: receipt.approved_at });
  assert.equal(h.moveFrames.at(-1).metadata.relayMove.approvedBy, undefined);
});

test('workspace move entry consumes the canonical sender gate; delegation alone cannot approve', async () => {
  const { createLocalWorkspaceDispatcher, validateWorkspaceOperation } = await import('../src/routes/workspace-node-operations.js');
  const id = add();
  const operation = validateWorkspaceOperation({ method: 'POST', path: `/api/prompts/${id}/move-to-node`,
    body: { targetNodeId: 'fixture-receiver' }, idempotencyKey: '8b499c7e-0684-448c-80b8-6a660a17ff9d' });
  assert.ok(operation);
  const dispatcher = createLocalWorkspaceDispatcher({ port: 1, fetchFn: async (_url, init) => {
    const response = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } });
  } });
  const before = snapshot();
  assert.equal((await dispatcher(operation)).status, 403); assert.equal(snapshot(), before);
  await nativeApprove([id]); assert.equal((await dispatcher(operation)).status, 200);
});

test('native move holds the row and moves from main without local dispatch', async () => {
  const id = add(), launches = h.launches.length;
  const result = await h.native.execute(h.native.prepare({ action: 'approve-move', project: 'manual',
    rowIds: [id], targetNodeId: 'fixture-receiver' }));
  assert.equal(result.ok, true); assert.equal(row(id).status, 'moved');
  assert.equal(h.launches.length, launches); assert.equal(receipts(id).at(-1).event_type, 'approved');
});

test('changed work cannot move using a stale native receipt', async () => {
  const id = add(); await nativeApprove([id]);
  h.db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run('Unapproved changed work', id);
  const before = snapshot();
  const result = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, body: { targetNodeId: 'fixture-receiver' } });
  assert.equal(result.status, 403); assert.equal(snapshot(), before);
});

test('all real queue approval, review approval, wait, dependency and staged entry points refuse before mutation', async () => {
  for (const cdp of [false, true]) {
    const id = add(), waiting = add('manual', null, 'waiting');
    const stagedPath = join(root, `refused-${cdp}.txt`);
    const staged = add('manual', { type: 'file_write', path: stagedPath, content: 'never written', createDirectories: true });
    for (const [route, params, body] of [
      ['post /queue/:project/:id/approve', { project: 'manual', id }, {}],
      ['post /queue/:project/:id/approve', { project: 'manual', id: waiting }, {}],
      ['post /queue/:project/:id/approve', { project: 'manual', id: staged }, {}],
      ['post /queue/:project/bulk-approve', { project: 'manual' }, { ids: [id, staged] }],
      ['post /queue/approve-all', {}, {}],
      ['post /queue/approve-all', {}, { project: 'manual' }],
      ['post /api/needs-you/bulk/pending-approval/:action', { action: 'approve' }, { items: [{ project: 'manual', queueRowId: staged }], confirm: true, confirmText: 'APPROVE ALL 1 PROMPTS' }],
      ['post /api/prompts/:id/review-approve-only', { id }, { rewrittenContent: 'must not be applied' }],
      ['post /api/prompts/:id/review-apply', { id }, { action: 'run-original', rewrittenContent: 'must not be applied' }],
      ['post /queue/:project/:id/force-pending', { project: 'manual', id: waiting }, {}],
      ['post /api/queue/:id/depends-on', { id: waiting }, { depends_on: null }],
      ['patch /api/queue/:id/depends-on', { id: waiting }, { depends_on: null }],
      ['patch /api/queue/:id/clear-dependency', { id: waiting }, {}],
      ['post /api/queue/:id/override-parallel-guard', { id: waiting }, {}],
      ['post /api/queue/:id/bypass', { id }, {}],
      ['post /queue/:project/:id/dispatch-approved', { project: 'manual', id: staged }, {}],
    ]) {
      const before = snapshot();
      const response = await h.invoke(route, { params, body, headers: forged(cdp), query: { force: 'true' } });
      assert.equal(response.status, 403, `${route}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.code, 'automated_approval_not_permitted', route);
      assert.equal(snapshot(), before, route);
      assert.equal(existsSync(stagedPath), false);
    }
  }
});

test('chained settings enable then approve cannot change config, queue or receipts', async () => {
  const id = add();
  for (const [route, body] of [
    ['post /projects/:slug/settings', { settings: { dispatchWithoutHumanApproval: true } }],
    ['post /config/settings', { nested: { dispatchWithoutHumanApproval: 1 } }],
    ['patch /api/settings', { projects: { manual: { settings: { dispatchWithoutHumanApproval: 'true' } } } }],
    ['post /api/projects/:slug/settings', { settings: { nested: { dispatchWithoutHumanApproval: true } } }],
    ['post /api/projects/:slug/settings', { key: 'settings.dispatchWithoutHumanApproval', value: true }],
  ]) {
    const beforeConfig = readFileSync(join(cfg, 'config.json'), 'utf8'), before = snapshot();
    assert.equal((await h.invoke(route, { params: { slug: 'manual' }, body, headers: forged(true) })).status, 403);
    const result = await h.invoke('post /queue/:project/:id/approve', { params: { project: 'manual', id }, headers: forged(true) });
    assert.equal(result.status, 403); assert.equal(snapshot(), before);
    assert.equal(readFileSync(join(cfg, 'config.json'), 'utf8'), beforeConfig);
  }
});

test('production smoke and Build & Ship handlers refuse before release/approval side effects', async () => {
  add();
  for (const cdp of [false, true]) for (const [route, params] of [
    ['post /api/projects/:slug/ship', { slug: 'manual' }], ['post /api/smoke/auto-approve', {}],
  ]) {
    const before = snapshot();
    const result = await h.invoke(route, { params, body: {}, headers: forged(cdp) });
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.equal(result.body.code, 'automated_approval_not_permitted'); assert.equal(snapshot(), before);
  }
});

test('native confirmation enables only disposable policy; cross-project URL and mixed selection cannot borrow it', async () => {
  await h.native.execute(h.native.prepare({ action: 'enable-policy', project: 'policy' }));
  const id = add('policy');
  const result = await h.invoke('post /queue/:project/:id/approve', { params: { project: 'policy', id }, headers: forged(true) });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(receipts(id).at(-1).event_type, 'auto_approved_by_policy');
  const other = add('manual');
  for (const [route, params, body, status] of [
    ['post /queue/:project/:id/approve', { project: 'policy', id: other }, {}, 404],
    ['post /queue/:project/bulk-approve', { project: 'policy' }, { ids: [other] }, 404],
    ['post /queue/approve-all', {}, {}, 403],
  ]) {
    const before = snapshot(); const denied = await h.invoke(route, { params, body, headers: forged(false) });
    assert.equal(denied.status, status, route); assert.equal(snapshot(), before);
  }
});

test('legacy reconstruction is refused at receipt, claim and final launch', () => {
  const id = add('manual', null, 'pending');
  h.db.prepare("UPDATE prompts SET pre_approved = 1, approval_requirement = 'grandfathered_pre_receipt' WHERE id = ?").run(id);
  const before = row(id);
  assert.equal(h.queue.approvePrompt(id, { actor: 'operator', surface: 'dashboard' }).ok, false);
  assert.deepEqual(row(id), before); assert.equal(receipts(id).length, 0);
  assert.equal(authority.resolveDispatchApproval(row(id), { db: h.db }).authority, 'legacy_unverified');
  assert.equal(h.queue.claimPromptForRunner(id).ok, false);
  assert.equal(h.queue.validateFinalLaunchAuthority(id, 'forged-attempt').allowed, false);
});

test('agent approval follows only the selected project toggle, including after it is switched off', async () => {
  const { approvePrompt } = await import('../src/apollo/bindings/queue.js');
  const permitted = add('policy'), forbidden = add('manual');
  const allowed = await approvePrompt(h.live, { projectSlug: 'policy', promptId: permitted });
  assert.equal(receipts(permitted).at(-1)?.event_type, 'auto_approved_by_policy', JSON.stringify(allowed));
  const denied = await approvePrompt(h.live, { projectSlug: 'manual', promptId: forbidden });
  assert.equal(denied.code, 'automated_approval_not_permitted');
  assert.equal(receipts(forbidden).length, 0);
  h.config.mutateConfig(config => { config.projects.policy.settings.dispatchWithoutHumanApproval = false; });
  const disabled = add('policy');
  const refused = await approvePrompt(h.live, { projectSlug: 'policy', promptId: disabled });
  assert.equal(refused.code, 'automated_approval_not_permitted');
  assert.equal(receipts(disabled).length, 0);
  await h.native.execute(h.native.prepare({ action: 'enable-policy', project: 'policy' }));
});

test('policy staged operations commit policy receipts and native staged receipts bind the actual bytes/path', async () => {
  const path = join(root, 'policy-effect.txt');
  const policy = add('policy', { type: 'file_write', path, content: 'policy effect', createDirectories: true });
  const effect = await h.invoke('post /queue/:project/:id/approve', { params: { project: 'policy', id: policy }, headers: forged(false) });
  assert.equal(effect.status, 200, JSON.stringify(effect.body));
  assert.equal(readFileSync(path, 'utf8'), 'policy effect');
  assert.equal(receipts(policy).at(-1).event_type, 'auto_approved_by_policy');
  const nativePath = join(root, 'native-effect.txt');
  const id = add('manual', { type: 'file_write', path: nativePath, content: 'native effect', createDirectories: true });
  await nativeApprove([id]);
  assert.equal(h.queue.claimPromptForRunner(id).reason, 'approval_effect_requires_executor');
  const original = row(id).metadata;
  h.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(original), content: 'changed bytes' }), id);
  const before = snapshot();
  const refused = await h.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'manual', id } });
  assert.equal(refused.status, 403); assert.equal(snapshot(), before); assert.equal(existsSync(nativePath), false);
  h.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(original, id);
  const allowed = await h.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'manual', id } });
  assert.equal(allowed.status, 200); assert.equal(readFileSync(nativePath, 'utf8'), 'native effect');
});

test('relay and Apollo/MCP automation use policy authority, never caller labels', async () => {
  const before = snapshot();
  assert.throws(() => h.queue.enqueueRelayMovedPrompt('manual', 'moved fixture', {}, { approvedBy: 'operator' }), { code: 'automated_approval_not_permitted' });
  assert.equal(snapshot(), before);
  const { authorizeRelayMoveFrame } = await import('../src/relay-move-approval.js');
  const relayMoveCapability = authorizeRelayMoveFrame({ id: 'disposable-relay', project: 'policy', content: 'moved fixture', sourceNodeId: 'sender' }, [{ nodeId: 'sender' }]);
  const moved = h.queue.enqueueRelayMovedPrompt('policy', 'moved fixture', {}, { approvedBy: 'operator', relayPromptId: 'disposable-relay', relayMoveCapability });
  assert.equal(receipts(moved.id).at(-1).event_type, 'auto_approved_by_policy');
  const { approvePrompt } = await import('../src/apollo/bindings/queue.js');
  const id = add(); const blocked = await approvePrompt(h.live, { projectSlug: 'manual', promptId: id });
  assert.equal(blocked.code, 'automated_approval_not_permitted'); assert.equal(blocked.statusCode, 403);
  const { createQueueToolCategory } = await import('../src/mcp-tools/queue.js');
  const category = createQueueToolCategory({ config: h.live, spawnClaudeCode: (...args) => h.launches.push(args) });
  const beforeMcp = snapshot();
  const mcp = await category.execute('orbit_bypass_queue_prompt', { project: 'manual', prompt_id: id });
  assert.equal(JSON.parse(mcp.content[0].text).code, 'automated_approval_not_permitted');
  assert.equal(snapshot(), beforeMcp);
});

test('coordinator plan approval, retries and exact lineage fail before state or launch changes', async () => {
  const created = h.queue.createCoordinatorWithSubtasks({ project: 'manual', projectPath: root, title: 'Disposable coordinator',
    shared_context: 'fixture context', subtasks: [{ title: 'First', prompt: 'Exact work', phase: 1 }, { title: 'Later', prompt: 'Later work', phase: 2 }] });
  const coordinatorId = Number(created.coordinatorId);
  const coordinatorSnapshot = () => JSON.stringify({ queue: snapshot(), coordinator: h.queue.getCoordinator(coordinatorId), subtasks: h.queue.getSubtasksByCoordinator(coordinatorId) });
  const before = coordinatorSnapshot();
  const rejected = await h.invoke('post /coordinators/:id/approve-gate1', { params: { id: coordinatorId }, headers: forged(true) });
  assert.equal(rejected.status, 403); assert.equal(coordinatorSnapshot(), before);
  const staged = await h.invoke('post /coordinators/:id/prepare-native-approval', { params: { id: coordinatorId } });
  await nativeApprove([staged.body.rowId]);
  assert.equal(h.queue.validateCoordinatorApproval(coordinatorId).allowed, true);
  h.db.prepare('UPDATE subtasks SET prompt = ? WHERE id = ?').run('Widened work', created.subtaskIds[0]);
  const changed = coordinatorSnapshot();
  const stale = await h.invoke('post /coordinators/:id/approve-gate1', { params: { id: coordinatorId } });
  assert.equal(stale.status, 403); assert.equal(coordinatorSnapshot(), changed);
  await assert.rejects(h.queue.createSubtaskQueueEntry(created.subtaskIds[0], 'manual', 'Widened work', coordinatorId), { code: 'automated_approval_not_permitted' });
  assert.equal(coordinatorSnapshot(), changed);
});

test('browser native submissions fail closed without network effects', async () => {
  const core = freshCore(); let calls = 0;
  const result = await core.submitApproval({ url: '/queue/manual/1/approve', fetchImpl: async () => { calls++; } });
  assert.equal(result.outcome, 'rejected'); assert.equal(result.status, 403); assert.equal(calls, 0);
  assert.match(result.reason, /Approve click in Orbit desktop/);
  const coordinator = await core.submitApproval({ url: '/coordinators/1/approve-gate1', fetchImpl: async () => { calls++; } });
  assert.equal(coordinator.status, 403); assert.equal(calls, 0);
  for (const url of ['/api/security/fixes/fixture/approve', '/api/security/plans/fixture/steps/1/approve']) {
    const security = await core.submitApproval({ url, fetchImpl: async () => { calls++; } });
    assert.equal(security.status, 403); assert.equal(calls, 0);
  }
});

test('renderer-supplied affirmative IPC results cannot stand in for a durable native receipt', async () => {
  const id = add(), before = snapshot(), previous = globalThis.orbit;
  globalThis.orbit = { approval: { requestNative: async request => {
    assert.deepEqual(request, { action: 'approve', project: 'manual', rowIds: [id] });
    return { approved: true, actor: 'operator', surface: 'native', operationId: 'forged' };
  } } };
  try {
    const result = await freshCore().submitApproval({ url: `/queue/manual/${id}/approve`, fetchImpl: async (url, init) => {
      assert.equal(url, `/queue/manual/${id}/dispatch-approved`); assert.deepEqual(init, { method: 'POST' });
      const response = await h.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'manual', id } });
      return { ok: false, status: response.status, json: async () => response.body };
    } });
    assert.equal(result.outcome, 'uncertain'); assert.equal(snapshot(), before);
  } finally { globalThis.orbit = previous; }
});

test('native receipt consumption launches once and final launch rejects material changes', async () => {
  const id = add(); await nativeApprove([id]);
  const dispatched = await h.invoke('post /queue/:project/:id/dispatch-approved', { params: { project: 'manual', id } });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  assert.ok(h.launches.length > 0);
  const claimed = h.queue.claimPromptForRunner(id);
  assert.equal(claimed.ok, true);
  assert.equal(h.queue.validateFinalLaunchAuthority(id, claimed.row.launch_attempt_id).allowed, true);
  h.db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run('Material change after claim', id);
  const launches = h.launches.length;
  if (h.queue.validateFinalLaunchAuthority(id, claimed.row.launch_attempt_id).allowed) h.launches.push(['unexpected']);
  assert.equal(h.launches.length, launches);
});

test('waiting release consumes receipts and never reconstructs legacy preapproval', async () => {
  const id = add('manual', null, 'waiting');
  h.db.prepare('UPDATE prompts SET pre_approved = 1 WHERE id = ?').run(id);
  const before = row(id); assert.equal(h.queue.releaseFromWaiting(id), false); assert.deepEqual(row(id), before);
  await nativeApprove([id]); assert.equal(h.queue.releaseFromWaiting(id), true);
  assert.equal(authority.resolveDispatchApproval(row(id), { db: h.db }).authority, 'human_approved');
});

test('coordinator delegation and retry bind the exact plan and immutable subtask lineage', async () => {
  const created = h.queue.createCoordinatorWithSubtasks({ project: 'manual', projectPath: root, title: 'Lineage coordinator',
    shared_context: 'Bound context', subtasks: [{ title: 'Exact child', prompt: 'Exact child body', phase: 1 }] });
  const id = Number(created.coordinatorId), staged = h.queue.stageCoordinatorApproval(id);
  await nativeApprove([staged.rowId]);
  h.queue.configurePromptNumberAssignments({ localNodeId: 'fixture-node', authorityNodeId: 'fixture-node',
    authorityReady: true, inspectAuthorityEvidence: async () => ({ ok: true,
      refresh: { ok: true, refreshed: false, reason: 'disposable-fixture', projectRoot: root }, repo: { logNums: [], gitNums: [] } }) });
  h.queue.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'Disposable fixture has no Git worktree' }));
  const gate = await h.invoke('post /coordinators/:id/approve-gate1', { params: { id } });
  assert.equal(gate.status, 200, JSON.stringify(gate.body));
  const child = gate.body.queueEntryIds[0];
  assert.ok(child);
  const childContent = h.queue.coordinatorApprovalPlan(id).subtasks[0].queueContent;
  assert.match(childContent, /Shared context[^\n]*\n\nBound context$/);
  assert.equal(row(child).content, childContent);
  assert.equal(authority.resolveDispatchApproval(row(child), { db: h.db }).authority, 'human_approved');
  const retry = add();
  h.db.prepare('UPDATE prompts SET content = ?, coordinator_id = ?, retry_of_queue_id = ? WHERE id = ?')
    .run(childContent, id, child, retry);
  assert.equal(authority.inheritQueueApproval(h.db, { sourceRowId: child, successorRowId: retry }).inherited, true);
  h.db.prepare('UPDATE subtasks SET queue_entry_id = ? WHERE id = ?').run(retry, created.subtaskIds[0]);
  assert.equal(authority.resolveDispatchApproval(row(retry), { db: h.db }).authority, 'human_approved');
  const wrong = add();
  h.db.prepare('UPDATE prompts SET content = ?, retry_of_queue_id = ? WHERE id = ?').run(childContent, child, wrong);
  const before = row(wrong);
  assert.equal(authority.inheritQueueApproval(h.db, { sourceRowId: child, successorRowId: wrong }).inherited, false);
  assert.deepEqual(row(wrong), before); assert.equal(receipts(wrong).length, 0);
  await assert.rejects(h.queue.createFollowUpSubtask(id, 'manual', 'New work', 'Unapproved new scope'), { code: 'automated_approval_not_permitted' });
  h.db.prepare('UPDATE subtasks SET phase = 2 WHERE id = ?').run(created.subtaskIds[0]);
  assert.equal(authority.resolveDispatchApproval(row(retry), { db: h.db }).authority, 'invalid');
  assert.equal(h.queue.claimPromptForRunner(retry).ok, false);
});

test('Plan Review shared-context edits reach every approved child and stay bound to the approval', async () => {
  const created = h.queue.createCoordinatorWithSubtasks({ project: 'manual', projectPath: root, title: 'Shared context coordinator',
    shared_context: 'Decomposer context', subtasks: [
      { title: 'Model', prompt: 'Build the model\nBody A', phase: 1 },
      { title: 'View', prompt: 'Build the view\nBody B', phase: 1 }] });
  const id = Number(created.coordinatorId);
  const subtasks = h.db.prepare('SELECT id, title, prompt, phase FROM subtasks WHERE coordinator_id = ? ORDER BY id').all(id);
  h.queue.updateCoordinatorPlan(id, { sharedContext: 'Edited contract: ids are UUIDs', subtasks });
  const staged = h.queue.stageCoordinatorApproval(id);
  await nativeApprove([staged.rowId]);
  h.queue.configurePromptNumberAssignments({ localNodeId: 'fixture-node', authorityNodeId: 'fixture-node',
    authorityReady: true, inspectAuthorityEvidence: async () => ({ ok: true,
      refresh: { ok: true, refreshed: false, reason: 'disposable-fixture', projectRoot: root }, repo: { logNums: [], gitNums: [] } }) });
  h.queue.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'Disposable fixture has no Git worktree' }));
  const gate = await h.invoke('post /coordinators/:id/approve-gate1', { params: { id } });
  assert.equal(gate.status, 200, JSON.stringify(gate.body));
  assert.equal(gate.body.queueEntryIds.length, 2);
  const plan = h.queue.coordinatorApprovalPlan(id);
  for (const [index, child] of gate.body.queueEntryIds.entries()) {
    const content = row(child).content;
    assert.match(content.split('\n')[0], /^complexity: /);
    assert.match(content, /\n\n## Shared context[^\n]*\n\nEdited contract: ids are UUIDs$/);
    assert.doesNotMatch(content, /Decomposer context/);
    assert.equal(content, plan.subtasks[index].queueContent);
    assert.equal(authority.resolveDispatchApproval(row(child), { db: h.db }).authority, 'human_approved');
  }
  // Changing the shared context after approval invalidates the approved children.
  h.db.prepare('UPDATE coordinators SET shared_context = ? WHERE id = ?').run('Unapproved context', id);
  assert.equal(authority.resolveDispatchApproval(row(gate.body.queueEntryIds[0]), { db: h.db }).authority, 'invalid');
});

test('Agent Sessions transfer remains a fresh native approval even in a policy project', async () => {
  const { commitTransferToPipeline } = await import('../src/agent-sessions/pipeline-candidate.js');
  const transferred = commitTransferToPipeline(h.db, { originKey: 'disposable-session-transfer', sessionId: 'fixture',
    candidateId: 'fixture', candidateRevision: 1, approvalNonce: 'fixture', bindingDigest: 'fixture', subjectDigest: 'fixture',
    enqueue: () => ({ id: add('policy') }) });
  const id = transferred.queueRowId, before = snapshot();
  const move = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, body: { targetNodeId: 'fixture-receiver' } });
  assert.equal(move.status, 403); assert.equal(move.body.code, 'automated_approval_not_permitted'); assert.equal(snapshot(), before);
  const refused = await h.invoke('post /queue/:project/:id/approve', { params: { project: 'policy', id }, headers: forged(true) });
  assert.equal(refused.status, 403); assert.equal(snapshot(), before); assert.equal(receipts(id).length, 0);
  assert.equal(h.queue.claimPromptForRunner(id).ok, false);
  await h.native.execute(h.native.prepare({ action: 'approve', project: 'policy', rowIds: [id] }));
  assert.equal(receipts(id).at(-1).event_type, 'approved');
  const approved = snapshot();
  const nativeMove = await h.invoke('post /api/prompts/:id/move-to-node', { params: { id }, body: { targetNodeId: 'fixture-receiver' } });
  assert.equal(nativeMove.status, 403); assert.equal(snapshot(), approved);
});

test('creation, copy, clone, template, import, migration and bulk settings share the canonical persistence gate', async () => {
  const { cloneProjectRecord } = await import('../src/project-identity.js');
  const evidence = structuredClone(h.config.loadConfig().dispatchWithoutHumanApprovalAudit);
  h.config.mutateConfig(config => {
    cloneProjectRecord(config, 'policy', 'copy');
    for (const destination of ['created', 'cloned', 'template', 'imported']) {
      config.projects[destination] = structuredClone(config.projects.policy);
    }
    // A normal migration may preserve an already confirmed source policy.
    config.projects.policy.display_name = 'Migrated disposable project';
  });
  const current = h.config.loadConfig();
  for (const destination of ['copy', 'created', 'cloned', 'template', 'imported']) {
    assert.equal(current.projects[destination].settings.dispatchWithoutHumanApproval, false);
  }
  assert.equal(current.projects.policy.settings.dispatchWithoutHumanApproval, true);
  assert.deepEqual(current.dispatchWithoutHumanApprovalAudit, evidence);
  for (const write of [
    () => h.config.patchProject('manual', project => ({ ...project, settings: { dispatchWithoutHumanApproval: true } })),
    () => h.config.mutateConfig(config => { for (const project of Object.values(config.projects)) project.settings.dispatchWithoutHumanApproval = true; }),
    () => { const config = h.config.loadConfig(); config.projects.manual.settings.dispatchWithoutHumanApproval = true; h.config.saveConfig(config); },
  ]) {
    const before = readFileSync(join(cfg, 'config.json'), 'utf8');
    assert.throws(write, { code: 'dispatch_auto_approval_human_authorization_required' });
    assert.equal(readFileSync(join(cfg, 'config.json'), 'utf8'), before);
  }
});

test('security fix and campaign routes consume only an exact single-row native preview receipt', async () => {
  const store = h.security.getStore();
  const run = store.createRun({ projects: ['manual'], profile: 'standard' });
  store.reconcileProjectResult(run.id, 'manual', { status: 'completed', coverage: [], surfaces: [], findings: [{
    type: 'code', scanner: 'sast', ruleId: 'fixture', container: 'module:auth', title: 'Fixture auth finding',
    severity: 'important', path: 'auth.js', occurrences: [{ path: 'auth.js', line: 1, evidence: 'fixture' }],
  }] });
  const finding = store.listFindings({ baselineId: run.baselineId })[0];
  const content = 'const allowed = false;'; writeFileSync(join(root, 'auth.js'), content);
  const git = args => execFileSync('git', ['-c', `core.hooksPath=${join(root, 'fixture-hooks')}`,
    '-c', 'user.name=Approval Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  git(['init']); git(['add', '--', 'auth.js']); git(['commit', '--no-gpg-sign', '-m', 'Disposable source baseline']);
  const fix = await h.security.getService().fixes.preview(finding.id, { baselineId: run.baselineId });
  const initialStage = await h.invoke('post /api/security/fixes/:id/prepare-native-approval', {
    params: { id: fix.id }, body: { previewHash: fix.previewHash } });
  assert.equal(initialStage.status, 200, JSON.stringify(initialStage.body));
  const id = initialStage.body.rowId;
  assert.equal(initialStage.body.subjectHash, authority.computeApprovalSubjectHash(row(id)));
  assert.equal(initialStage.body.fixId, fix.id);
  assert.equal(initialStage.body.previewHash, fix.previewHash);
  assert.equal(receipts(id).length, 0);
  const plan = store.createPlan({ runId: run.id, baselineId: run.baselineId, phases: [{ steps: [{ n: 1, kind: 'code',
    findings: [finding.id], fixId: fix.id }] }] });
  const securitySnapshot = () => JSON.stringify({ queue: snapshot(), fixes: h.db.prepare('SELECT * FROM security_fixes ORDER BY id').all(),
    plans: h.db.prepare('SELECT * FROM security_plans ORDER BY id').all() });
  for (const cdp of [false, true]) {
    for (const [route, params] of [
      ['post /api/security/fixes/:id/approve', { id: fix.id }],
      ['post /api/security/plans/:id/steps/:step/approve', { id: plan.id, step: 1 }],
    ]) {
      const before = securitySnapshot();
      const result = await h.invoke(route, { params, body: { previewHash: fix.previewHash }, headers: forged(cdp) });
      assert.equal(result.status, 403, JSON.stringify(result.body)); assert.equal(securitySnapshot(), before);
    }
  }
  const before = securitySnapshot();
  await assert.rejects(h.security.getService().fixes.approve(fix.id, { previewHash: fix.previewHash, actor: 'operator' }),
    { code: 'automated_approval_not_permitted' });
  await assert.rejects(h.security.getService().approveCampaignStep(plan.id, 1, { previewHash: fix.previewHash, actor: 'operator' }),
    { code: 'automated_approval_not_permitted' });
  assert.equal(securitySnapshot(), before);
  const beforeRestage = row(id);
  const staged = await h.invoke('post /api/security/fixes/:id/prepare-native-approval', { params: { id: fix.id }, body: { previewHash: fix.previewHash } });
  assert.equal(staged.status, 200, JSON.stringify(staged.body));
  assert.deepEqual(staged.body, { project: 'manual', rowId: id,
    subjectHash: authority.computeApprovalSubjectHash(beforeRestage), fixId: fix.id, previewHash: fix.previewHash });
  assert.deepEqual(row(id), beforeRestage); assert.equal(receipts(id).length, 0);
  assert.throws(() => h.native.prepare({ action: 'approve', project: 'manual', rowIds: [id, add()] }), /one security preview/);
  await nativeApprove([id]);
  const result = await h.invoke('post /api/security/fixes/:id/approve', { params: { id: fix.id }, body: { previewHash: fix.previewHash } });
  assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(receipts(id).length, 1);
  writeFileSync(join(root, 'auth.js'), 'changed after confirmation');
  const changed = securitySnapshot();
  const refused = await h.invoke('post /api/security/fixes/:id/approve', { params: { id: fix.id }, body: { previewHash: fix.previewHash } });
  assert.equal(refused.status, 403); assert.equal(securitySnapshot(), changed);
  // Exercise real source validation and staging, not just an already-bound row.
  writeFileSync(join(root, 'auth.js'), content);
  const draftRun = store.createRun({ projects: ['manual'], profile: 'standard' });
  store.reconcileProjectResult(draftRun.id, 'manual', { status: 'completed', coverage: [], surfaces: [], findings: [{
    type: 'code', scanner: 'sast', ruleId: 'fixture-new', container: 'module:auth-new', title: 'Second fixture auth finding',
    severity: 'important', path: 'auth.js', occurrences: [{ path: 'auth.js', line: 1, evidence: 'fixture' }],
  }] });
  const draftFinding = store.listFindings({ baselineId: draftRun.baselineId }).find(item => item.ruleId === 'fixture-new');
  const draft = await h.security.getService().fixes.preview(draftFinding.id, { baselineId: draftRun.baselineId });
  const prepared = await h.invoke('post /api/security/fixes/:id/prepare-native-approval', {
    params: { id: draft.id }, body: { previewHash: draft.previewHash } });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal(row(prepared.body.rowId).status, 'pending_approval');
  assert.equal(receipts(prepared.body.rowId).length, 0);
  assert.equal(h.queue.claimPromptForRunner(prepared.body.rowId).ok, false);
  await nativeApprove([prepared.body.rowId]);
  assert.equal(authority.resolveDispatchApproval(row(prepared.body.rowId), { db: h.db }).authority, 'human_approved');
});
