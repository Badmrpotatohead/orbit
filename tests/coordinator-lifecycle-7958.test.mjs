import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createAuthorityRouteHarness } from './helpers/approval-handler-harness.mjs';

const root = join(process.cwd(), '.orbit/tmp', `coordinator-7958-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {
  manual: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  policy: { path: root, settings: { dispatchWithoutHumanApproval: true } },
  incident: { path: root, nextPromptNumber: 7962, settings: { dispatchWithoutHumanApproval: false } },
} }));
const h = await createAuthorityRouteHarness();
const { queue: q, db } = h;
const authority = await import('../src/dispatch-approval-authority.js');
q.configurePromptNumberAssignments({ localNodeId: 'local-only', authorityNodeId: 'local-only', authorityReady: true,
  inspectAuthorityEvidence: async () => ({ ok: true, refresh: { ok: true, projectRoot: root }, repo: { logNums: [], gitNums: [] } }) });
q.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'fake worktree fixture' }));
q.configureCoordinatorReconcileFactCollectorForTests(async () => ({ ok: true, committed: false }));
test.after(async () => { await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  db.close(); h.config.resetConfigCacheForTests(); await new Promise(resolve => setImmediate(resolve));
});
process.once('exit', () => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  catch (error) { if (error.code !== 'EBUSY') throw error; console.warn(`Scratch fixture retained after shutdown: ${root}`); }
});
const sub = (title, phase = 1, deps = []) => ({ title, prompt: `Implement ${title}.`, phase, depends_on: deps, files_touched: [`src/${title}.js`] });
const create = (subtasks, project = 'manual') => q.createCoordinatorWithSubtasks({ project, projectPath: root,
  title: 'Reviewed coordinator', shared_context: 'Exact context', subtasks });
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const task = id => db.prepare('SELECT * FROM subtasks WHERE id = ?').get(id);
const receipt = id => db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(row(id).approval_receipt_id);
const counts = () => ({ prompts: db.prepare('SELECT COUNT(*) n FROM prompts').get().n,
  assignments: db.prepare('SELECT COUNT(*) n FROM prompt_number_assignments').get().n,
  receipts: db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts').get().n });
async function review(created) {
  const staged = q.stageCoordinatorApproval(created.coordinatorId);
  const result = await h.native.execute(h.native.prepare({ action: 'approve', project: staged.project, rowIds: [staged.rowId] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  return staged.rowId;
}
const gate = created => q.approveCoordinatorGate1(created.coordinatorId, 'manual', 'Reviewed coordinator');
const snapshot = created => JSON.stringify({ coordinator: q.getCoordinator(created.coordinatorId),
  subtasks: q.getSubtasksByCoordinator(created.coordinatorId), rows: db.prepare('SELECT * FROM prompts ORDER BY id').all(), counts: counts() });

test('creation and decomposition reject malformed or ambiguous dependency indexes atomically', () => {
  for (const deps of ['bad', null, [null], [999], [-1], [0]]) {
    const before = counts(), coordinators = db.prepare('SELECT COUNT(*) n FROM coordinators').get().n;
    assert.throws(() => create([sub('invalid-plan', 1, deps)]), { code: 'COORDINATOR_PLAN_INVALID' });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM coordinators').get().n, coordinators);
    assert.deepEqual(counts(), before);
    const id = q.createDecomposingCoordinator({ project: 'manual', title: 'Malformed decomposition' });
    assert.throws(() => q.finalizeDecomposingCoordinator(id, { subtasks: [sub('invalid-decomposition', 1, deps)], projectPath: root }), { code: 'COORDINATOR_PLAN_INVALID' });
    assert.equal(q.getCoordinator(id).status, 'decomposing'); assert.deepEqual(q.getSubtasksByCoordinator(id), []);
    assert.deepEqual(counts(), before);
  }
});

test('create GET PATCH GET preserves metadata; new client references become durable same-Coordinator IDs', async () => {
  const created = create([sub('foundation'), sub('consumer', 2, [0])]);
  const get = () => h.invoke('get /coordinators/:id', { params: { id: created.coordinatorId } });
  const original = (await get()).body.subtasks;
  assert.deepEqual(original[1].depends_on, [created.subtaskIds[0]]);
  const changed = [...original, { ...sub('new-prerequisite', 2), client_id: 'new-parent' },
    { ...sub('new-dependent', 3), client_id: 'new-child', depends_on: [{ client_id: 'new-parent' }, created.subtaskIds[1]] }];
  changed[1].files_touched = ['src/changed.js'];
  const patched = await h.invoke('patch /coordinators/:id/plan', { params: { id: created.coordinatorId },
    body: { sharedContext: 'Updated context', subtasks: changed } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const after = (await get()).body.subtasks;
  assert.deepEqual(after[1].files_touched, ['src/changed.js']);
  assert.deepEqual(after[1].depends_on, original[1].depends_on);
  assert.deepEqual(after[3].depends_on, [after[2].id, after[1].id]);
  assert.deepEqual(after[2].files_touched, ['src/new-prerequisite.js']);
  const before = snapshot(created);
  assert.throws(() => q.updateCoordinatorPlan(created.coordinatorId, { sharedContext: 'must roll back', subtasks: after.slice(1) }), { code: 'COORDINATOR_PLAN_INVALID' });
  assert.equal(snapshot(created), before);
  const foreign = create([sub('foreign')]);
  const current = snapshot(created);
  assert.throws(() => q.updateCoordinatorPlan(created.coordinatorId, { subtasks: [{ ...after[0], depends_on: foreign.subtaskIds }] }), { code: 'COORDINATOR_PLAN_INVALID' });
  assert.equal(snapshot(created), current);
});

test('active child plan fencing agrees for direct/PATCH calls and completion still finds linkage', async () => {
  for (const status of ['provisioning', 'pending', 'launching', 'running', 'waiting', 'cancel_requested']) {
    const created = create([sub(`owned-${status}`)]); await review(created);
    const child = (await gate(created)).queueEntryIds[0];
    db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, child);
    const before = snapshot(created);
    const replacement = [sub('replacement')];
    assert.throws(() => q.updateCoordinatorPlan(created.coordinatorId, { subtasks: replacement }), { code: 'COORDINATOR_PLAN_ACTIVE_CHILD' });
    const result = await h.invoke('patch /coordinators/:id/plan', { params: { id: created.coordinatorId }, body: { subtasks: replacement } });
    assert.equal(result.status, 409); assert.equal(snapshot(created), before);
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(child);
    const completion = await q.handleSubtaskQueueCompletion(child, 'completed');
    assert.equal(completion.subtaskId, created.subtaskIds[0]);
    assert.equal(task(created.subtaskIds[0]).queue_entry_id, child);
  }
});

test('Gate 1, retry and restart resume share strict prerequisite readiness without allocations', async () => {
  for (const state of ['pending', 'failed', 'retired', 'missing', 'foreign', 'malformed']) {
    const created = create([sub(`parent-${state}`), sub(`child-${state}`, 1, [0])]);
    const [parent, child] = created.subtaskIds;
    let deps = [parent];
    if (state === 'foreign') deps = create([sub('foreign-dependency')]).subtaskIds;
    if (state === 'missing') deps = [999999];
    if (state === 'malformed') deps = ['garbage'];
    db.prepare("UPDATE subtasks SET status = 'skipped' WHERE id = ?").run(parent);
    db.prepare('UPDATE subtasks SET phase = 2 WHERE id = ?').run(parent);
    if (['pending','failed','retired'].includes(state)) {
      db.prepare('UPDATE subtasks SET status = ? WHERE id = ?').run(state, parent);
    }
    db.prepare('UPDATE subtasks SET depends_on = ? WHERE id = ?').run(JSON.stringify(deps), child);
    await review(created);
    assert.equal(q.coordinatorSubtaskReadiness(child, created.coordinatorId).ready, false);
    const before = counts();
    await assert.rejects(q.createSubtaskQueueEntry(child, 'manual', task(child).prompt, created.coordinatorId), { code: 'COORDINATOR_PREREQUISITE_BLOCKED' });
    assert.deepEqual(counts(), before);
    // An insertion barrier proves Gate 1 and resume cannot bypass the relation.
    db.exec(`CREATE TEMP TRIGGER blocked_child_7958 BEFORE INSERT ON prompts WHEN NEW.coordinator_id = ${created.coordinatorId}
      BEGIN SELECT RAISE(ABORT, 'BLOCKED_CHILD_INSERTED'); END`);
    try { await gate(created); } catch (error) { assert.doesNotMatch(error.message, /BLOCKED_CHILD_INSERTED/); }
    db.prepare("UPDATE coordinators SET status = 'executing' WHERE id = ?").run(created.coordinatorId);
    q.resetStuckCoordinators();
    const resumed = await q.resumeStalledCoordinator(created.coordinatorId, root, { minIdleMs: 0 });
    assert.notEqual(resumed.action, 'redriven');
    db.exec('DROP TRIGGER blocked_child_7958');
    assert.deepEqual(counts(), before);
  }
  for (const status of ['completed', 'skipped']) {
    const created = create([sub(`allowed-parent-${status}`), sub(`allowed-child-${status}`, 2, [0])]);
    db.prepare('UPDATE subtasks SET status = ? WHERE id = ?').run(status, created.subtaskIds[0]);
    await review(created);
    assert.equal(q.coordinatorSubtaskReadiness(created.subtaskIds[1], created.coordinatorId).ready, true);
    assert.ok(await q.createSubtaskQueueEntry(created.subtaskIds[1], 'manual', task(created.subtaskIds[1]).prompt, created.coordinatorId));
  }
});

test('cancel signals once and preserves detachment/orphan evidence; late completion never credits parent', async () => {
  for (const signalResult of [{ ok: true, pending: true }, { ok: false, reason: 'fake signal refusal' }, { ok: false, orphaned: true, pid: 12345 }]) {
    const created = create([sub('cancel-me')]); await review(created);
    const child = (await gate(created)).queueEntryIds[0];
    db.prepare("UPDATE prompts SET status = 'running' WHERE id = ?").run(child);
    db.prepare("UPDATE subtasks SET status = 'running' WHERE id = ?").run(created.subtaskIds[0]);
    let signals = 0;
    const cancel = () => q.cancelCoordinatorCascade(created.coordinatorId, { signalChild: () => { signals++; return signalResult; } });
    cancel(); const after = row(child); cancel(); cancel();
    assert.equal(signals, 1); assert.deepEqual(row(child), after);
    assert.equal(after.status, signalResult.ok ? 'cancel_requested' : signalResult.orphaned ? 'orphaned' : 'detachment_failed');
    const completion = await q.handleSubtaskQueueCompletion(child, 'completed', { commitHash: 'a'.repeat(40) });
    assert.equal(completion.discarded, true); assert.equal(q.getCoordinator(created.coordinatorId).status, 'cancelled');
  }
});

test('October incident: exact reviewed Gate 1 delegates receipts through later phases, claim/final launch and replay', async () => {
  const created = create([sub('phase-one'), sub('phase-two', 2, [0]), sub('phase-three', 3, [1])]);
  const parent = await review(created), parentReceipt = receipt(parent);
  const lineage = JSON.parse(parentReceipt.coordinator_lineage);
  assert.equal(lineage.approvedChildSubjectHashes.length, 3);
  assert.equal(lineage.approvedChildQueueContents.length, 3);
  const results = await Promise.all([gate(created), gate(created), gate(created)]);
  assert.deepEqual(results[0].queueEntryIds, results[1].queueEntryIds);
  assert.deepEqual(results[0].queueEntryIds, results[2].queueEntryIds);
  for (const id of created.subtaskIds) {
    const child = task(id).queue_entry_id;
    assert.ok(child); const r = receipt(child), live = row(child);
    assert.equal(r.surface, 'coordinator_delegate'); assert.equal(r.parent_receipt_id, parentReceipt.id);
    assert.equal(r.approval_subject_hash, authority.computeApprovalSubjectHash(live));
    const childLineage = JSON.parse(r.coordinator_lineage);
    assert.equal(childLineage.coordinatorId, created.coordinatorId); assert.equal(childLineage.subtaskId, id);
    const claimed = q.claimPromptForRunner(child); assert.equal(claimed.ok, true);
    assert.equal(q.validateFinalLaunchAuthority(child, claimed.row.launch_attempt_id).allowed, true);
    assert.equal(q.claimPromptForRunner(child).ok, false);
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(child);
    const completion = await q.handleSubtaskQueueCompletion(child, 'completed', { launchAttemptId: claimed.row.launch_attempt_id });
    const next = created.subtaskIds[created.subtaskIds.indexOf(id) + 1];
    if (next) assert.ok(task(next).queue_entry_id, JSON.stringify(completion));
  }
  assert.equal(q.getCoordinator(created.coordinatorId).status, 'pending_gate2');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM prompts WHERE coordinator_id = ?').get(created.coordinatorId).n, 3);
  assert.equal(h.launches.length, 0, 'manual recovery/dispatch endpoint was never invoked');
});

test('recovered exact-plan incident already delegates first/later-phase receipts without manual recovery', async () => {
  const created = create([sub('recovered-first'), sub('recovered-later', 2, [0])]);
  const parent = await review(created), approved = receipt(parent);
  assert.equal(JSON.parse(approved.coordinator_lineage).approvedChildPrompts.length, 2);
  await gate(created);
  for (const id of created.subtaskIds) {
    const child = task(id).queue_entry_id, delegated = receipt(child);
    assert.equal(delegated.surface, 'coordinator_delegate'); assert.equal(delegated.parent_receipt_id, approved.id);
    assert.equal(delegated.approval_subject_hash, authority.computeApprovalSubjectHash(row(child)));
    const claim = q.claimPromptForRunner(child); assert.equal(claim.ok, true);
    assert.equal(q.validateFinalLaunchAuthority(child, claim.row.launch_attempt_id).allowed, true);
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(child);
    await q.handleSubtaskQueueCompletion(child, 'completed', { launchAttemptId: claim.row.launch_attempt_id });
  }
  assert.equal(q.getCoordinator(created.coordinatorId).status, 'pending_gate2');
});

test('receipt-insertion failure rolls promotion back; Gate 1 retry reuses one child, number and receipt', async () => {
  const created = create([sub('atomic-receipt')]); await review(created);
  const before = counts();
  db.exec(`CREATE TEMP TRIGGER fail_delegation_7958 BEFORE INSERT ON queue_approval_receipts
    WHEN NEW.surface = 'coordinator_delegate' BEGIN SELECT RAISE(ABORT, 'DELEGATION_BARRIER'); END`);
  let child;
  try {
    await assert.rejects(gate(created), { code: 'COORDINATOR_CHILD_APPROVAL_REQUIRED' });
    child = task(created.subtaskIds[0]).queue_entry_id;
    assert.equal(row(child).status, 'provisioning'); assert.equal(row(child).approval_receipt_id, null);
    assert.equal(q.claimPromptForRunner(child).ok, false); assert.equal(counts().assignments, before.assignments + 1);
  } finally { db.exec('DROP TRIGGER fail_delegation_7958'); }
  const retry = await gate(created); assert.deepEqual(retry.queueEntryIds, [child]);
  assert.equal(receipt(child).surface, 'coordinator_delegate');
  const after = counts(); await gate(created); assert.deepEqual(counts(), after);
});

test('duplicate completion callbacks write terminal/accounting evidence only once', async () => {
  for (const status of ['completed', 'failed']) {
    const created = create([sub(`complete-once-${status}`)]); await review(created);
    const child = (await gate(created)).queueEntryIds[0];
    const claimed = q.claimPromptForRunner(child); assert.equal(claimed.ok, true);
    db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, child);
    await q.handleSubtaskQueueCompletion(child, status, { launchAttemptId: claimed.row.launch_attempt_id });
    const before = snapshot(created), usage = db.prepare('SELECT COUNT(*) n FROM api_usage').get().n;
    const again = await q.handleSubtaskQueueCompletion(child, status, { launchAttemptId: claimed.row.launch_attempt_id });
    assert.equal(again.replayed, true); assert.equal(snapshot(created), before);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM api_usage').get().n, usage);
    assert.equal(task(created.subtaskIds[0]).retry_count, status === 'failed' ? 1 : 0);
  }
});

test('a failed exact child retries with the reviewed subject and current delegated lineage', async () => {
  const created = create([sub('failed-exact-retry')]); const parent = await review(created);
  const original = (await gate(created)).queueEntryIds[0];
  const claimed = q.claimPromptForRunner(original); assert.equal(claimed.ok, true);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(original);
  const settled = await q.handleSubtaskQueueCompletion(original, 'failed', { launchAttemptId: claimed.row.launch_attempt_id });
  assert.equal(settled.retryAvailable, true);
  const before = counts();
  const retry = await q.createSubtaskQueueEntry(created.subtaskIds[0], 'manual', task(created.subtaskIds[0]).prompt, created.coordinatorId);
  assert.notEqual(retry, original);
  assert.equal(row(retry).approval_subject_hash, row(original).approval_subject_hash);
  assert.equal(receipt(retry).surface, 'coordinator_delegate');
  assert.equal(receipt(retry).parent_receipt_id, receipt(parent).id);
  assert.deepEqual(counts(), { prompts: before.prompts + 1, assignments: before.assignments + 1, receipts: before.receipts + 1 });
  const retried = q.claimPromptForRunner(retry); assert.equal(retried.ok, true);
  assert.equal(q.validateFinalLaunchAuthority(retry, retried.row.launch_attempt_id).allowed, true);
});

test('changed, stale, revoked and foreign child authority fails closed at claim and final launch', async () => {
  for (const change of ['child', 'parent', 'revoked', 'foreign']) {
    const created = create([sub(`refuse-${change}`)]); const parent = await review(created);
    const child = (await gate(created)).queueEntryIds[0];
    const claimed = q.claimPromptForRunner(child); assert.equal(claimed.ok, true);
    if (change === 'child') db.prepare("UPDATE prompts SET content = content || ' changed' WHERE id = ?").run(child);
    if (change === 'parent') db.prepare("UPDATE prompts SET content = content || ' changed' WHERE id = ?").run(parent);
    if (change === 'revoked') authority.revokeQueueApproval(db, { rowId: parent, actor: 'fixture', reason: 'explicit fixture revocation' });
    if (change === 'foreign') db.prepare('UPDATE prompts SET coordinator_id = ? WHERE id = ?').run(create([sub('other-parent')]).coordinatorId, child);
    assert.equal(q.validateFinalLaunchAuthority(child, claimed.row.launch_attempt_id).allowed, false);
    db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(child);
    assert.equal(q.claimPromptForRunner(child).ok, false);
  }
});

test('revocation during provisioning leaves no runnable child without a receipt; reapproval reuses child', async () => {
  const created = create([sub('barrier')]); const parent = await review(created);
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  q.configureCoordinatorWorktreeProvisionerForTests(async () => { entered(); await barrier; return { ok: false, error: 'fake worktree' }; });
  const approval = gate(created); await ready;
  const child = task(created.subtaskIds[0]).queue_entry_id;
  assert.equal(row(child).status, 'provisioning'); assert.equal(row(child).approval_receipt_id, null);
  authority.revokeQueueApproval(db, { rowId: parent, actor: 'fixture', reason: 'revoked at deterministic barrier' });
  release(); await approval;
  assert.equal(row(child).status, 'provisioning'); assert.equal(q.claimPromptForRunner(child).ok, false);
  q.configureCoordinatorWorktreeProvisionerForTests(async () => ({ ok: false, error: 'fake worktree' }));
  await review(created); const before = counts();
  const retried = await gate(created);
  assert.deepEqual(retried.queueEntryIds, [child]); assert.equal(receipt(child).surface, 'coordinator_delegate');
  assert.equal(counts().assignments, before.assignments);
});

test('exact 204 unused-reservation incident and measured 254 continuation reuse allocate zero numbers, including concurrency/reopen', async () => {
  const created = create([sub('259'), sub('260'), sub('262')], 'incident');
  for (const [index, id] of [259,260,262].entries()) db.prepare('UPDATE subtasks SET id = ? WHERE id = ?').run(id, created.subtaskIds[index]);
  created.subtaskIds = [259,260,262]; await review(created);
  const initial = await q.approveCoordinatorGate1(created.coordinatorId, 'incident', 'Reviewed coordinator');
  assert.equal(row(initial.queueEntryIds[0]).prompt_number, '7962');
  const originals = initial.queueEntryIds.map(row);
  let before = counts();
  const orphanedBefore = db.prepare("SELECT COUNT(*) n FROM prompt_number_assignments WHERE state = 'orphaned'").get().n;
  const repeat = async (index, repeats) => {
    const id = created.subtaskIds[index], child = initial.queueEntryIds[index];
    for (let n = 0; n < repeats; n++) assert.equal(await q.createSubtaskQueueEntry(id, 'incident', task(id).prompt, created.coordinatorId), child);
    assert.deepEqual(row(child), originals[index]);
  };
  await repeat(0, 202);
  // Preserve the three unrelated assignments between the incident's two
  // reservation ranges. They are bound history, never unused reservations.
  for (const number of [8167,8168,8169]) {
    const external = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('incident', 'unrelated fixture history', 'completed', ?)").run(String(number)).lastInsertRowid);
    db.prepare(`INSERT INTO prompt_number_assignments (assignment_id, project, assigned_number, canonical_number, authority_node_id, source_node_id, request_key, state, queue_row_id, created_at)
      VALUES (?, 'incident', ?, ?, 'local-only', 'local-only', ?, 'assigned', ?, '2000-01-01')`)
      .run(`external-${number}`, number, number, `external-${number}`, external);
  }
  before = { ...before, prompts: before.prompts + 3, assignments: before.assignments + 3 };
  await repeat(1, 2);
  const incidentReservations = db.prepare("SELECT assigned_number FROM prompt_number_assignments WHERE project = 'incident' AND state = 'orphaned' ORDER BY assigned_number").all().map(r => r.assigned_number);
  assert.deepEqual(incidentReservations, [], `historical incident ranges: ${JSON.stringify(incidentReservations)}`);
  assert.deepEqual(counts(), before, 'the exact 204 reservation reuse deliveries allocate zero numbers');
  await repeat(2, 254); assert.deepEqual(counts(), before, 'measured continuation allocates zero numbers');
  for (const [index, id] of created.subtaskIds.entries()) {
    const concurrent = await Promise.all(Array.from({ length: 40 }, () => q.createSubtaskQueueEntry(id, 'incident', task(id).prompt, created.coordinatorId)));
    assert.ok(concurrent.every(value => value === initial.queueEntryIds[index])); assert.deepEqual(row(initial.queueEntryIds[index]), originals[index]);
  }
  assert.deepEqual(counts(), before);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM prompt_number_assignments WHERE state = 'orphaned'").get().n, orphanedBefore);
  const reopened = execFileSync(process.execPath, [join(import.meta.dirname, 'helpers/coordinator-reopen-7958.mjs'), String(created.coordinatorId), String(process.pid)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true });
  assert.match(reopened, /REOPEN_REUSE_OK/); assert.deepEqual(counts(), before);
});
