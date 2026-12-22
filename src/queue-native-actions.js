// #8002: one mutation owner for desktop clicks and permitted automation.
// Replaces the four route-local dependency/wait repair implementations.
import { randomUUID } from 'node:crypto';
import { nativeSubjectHash, snapshotNativeQueueActions } from './native-approval-authority.js';
import { carryNativeDependencyApproval, computeApprovalSubjectHash, resolveDispatchApproval, approveQueueRow } from './dispatch-approval-authority.js';
import contract from './modules/native-queue-action-contract.cjs';
import { validateQueueContentDependencies, setWaiting, releaseFromWaiting } from './queue.js';

const CLEARABLE = new Set(['waiting', 'pending', 'pending_approval', 'pending_review', 'staged', 'staged-approved', 'queued', 'retrying']);
const EDITABLE = new Set(['waiting', 'pending', 'pending_approval', 'retrying']);
function refuse(message) { const error = new Error(message); error.status = 409; throw error; }
function metadata(row) { try { return JSON.parse(row.metadata || '{}') || {}; } catch { return {}; } }
function validApproval(row, db) { return ['human_approved', 'policy_auto_approved'].includes(resolveDispatchApproval(row, { db }).authority); }

export async function performQueueActions({ db, targets, nativeOperationId = null,
  normalizeDependency, applyDependency, resolveDependencies, classifyForcePending }) {
  const selected = contract.normalizeTargets(targets);
  const snapshot = snapshotNativeQueueActions(db, selected);
  let operation = null;
  if (nativeOperationId) {
    operation = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(nativeOperationId);
    if (!operation || operation.action !== 'queue-actions' || operation.subject_hash !== nativeSubjectHash(snapshot)
      || operation.subject_hash !== nativeSubjectHash(JSON.parse(operation.subject_json))) refuse('Desktop queue action subject changed.');
    const result = JSON.parse(operation.result_json);
    if (!result.authorized || result.consumed) refuse('Desktop queue action was already consumed or not authorized.');
  }
  // Preflight every selected row before any write, including asynchronous identity inspection.
  for (const member of snapshot.rows) {
    if (member.action === 'clear-dependency' && !CLEARABLE.has(member.status)) refuse('Dependency can only be cleared before launch.');
    if (member.action === 'depends-on') {
      if (!EDITABLE.has(member.status)) refuse('Dependency can only be changed on a waiting or pending prompt.');
      normalizeDependency(member.parameters.depends_on);
    }
    if (member.action === 'override-parallel-guard') {
      if (member.status !== 'waiting' || !['parallel_overlap', 'parallel_unknown_shared_tree'].includes(member.hold.preLaunchHold?.reason)) refuse('Prompt is not held by the parallel guard.');
      if (!['human_approved', 'policy_auto_approved'].includes(member.approvalAuthority)) refuse('Approve this prompt before overriding its parallel hold.');
    }
    if (member.action === 'force-pending') {
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(member.rowId);
      await classifyForcePending(row);
      if (!validApproval(row, db)) refuse('Approve this prompt before releasing its wait.');
      if (!member.parameters.force && !resolveDependencies(row, { approved: true }).ready) refuse('This prompt still has unmet dependencies.');
    }
  }
  return db.transaction(() => {
    if (operation) {
      const latest = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(nativeOperationId);
      const result = latest && JSON.parse(latest.result_json);
      if (latest?.subject_hash !== operation.subject_hash || !result?.authorized || result.consumed) refuse('Desktop queue action was already consumed or not authorized.');
    }
    if (nativeSubjectHash(snapshotNativeQueueActions(db, selected)) !== nativeSubjectHash(snapshot)) refuse('Queue action subject changed before mutation.');
    const results = [];
    const carries = [];
    const waits = [];
    for (const member of snapshot.rows) {
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(member.rowId);
      const approved = validApproval(row, db);
      let meta = metadata(row), status = row.status, content = row.content, dependency = row.depends_on;
      if (['clear-dependency', 'depends-on'].includes(member.action)) {
        dependency = member.action === 'clear-dependency' ? null : normalizeDependency(member.parameters.depends_on);
        content = applyDependency(row.content || '', dependency);
        ({ content, dependsOn: dependency } = validateQueueContentDependencies(row, content));
        if (!dependency) {
          for (const key of ['dependsOn', 'depends_on', 'prelaunchDeferral', 'prelaunch_deferral', 'dependencyReleaseStuck']) delete meta[key];
        }
        if (row.status === 'waiting') {
          const resolution = dependency ? resolveDependencies({ ...row, content, depends_on: dependency }, { approved, approvalAuthority: member.approvalAuthority, freeSlotAvailable: true }) : { ready: true };
          status = resolution.ready ? (approved ? 'pending' : 'pending_approval') : resolution.nextStatus || 'waiting';
          if (!resolution.ready) waits.push({ id: row.id, resolution, approved });
        }
      } else if (member.action === 'override-parallel-guard') {
        const hold = meta.preLaunchHold;
        meta.parallelGuardOverride = { oneShot: true, actor: nativeOperationId ? 'local_user' : 'automation',
          timestamp: new Date().toISOString(), guardReason: String(hold.message || 'Parallel guard hold').slice(0, 1000), guardSource: hold.reason };
        delete meta.preLaunchHold;
        status = 'pending';
      } else status = 'pending';
      const releaseWait = row.status === 'waiting' && status === 'pending';
      if (releaseWait) waits.push({ id: row.id, release: true });
      db.prepare(`UPDATE prompts SET metadata = ?, content = ?, depends_on = ?, status = ?, pre_approved = ?,
        error = NULL, stderr = NULL, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(meta), content, dependency, releaseWait ? 'waiting' : status, approved ? 1 : 0, new Date().toISOString(), row.id);
      const after = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
      const changesSubject = computeApprovalSubjectHash(row) !== computeApprovalSubjectHash(after);
      const receiptId = nativeOperationId && approved && changesSubject ? randomUUID() : null;
      const outcome = { action: member.action, project: row.project, rowId: row.id, ok: true, status,
        beforeHash: member.hash, afterHash: computeApprovalSubjectHash(after), receiptId };
      results.push(outcome);
      if (receiptId) carries.push({ before: row, after, receiptId });
      else if (!nativeOperationId && approved && changesSubject) {
        // Existing policy owner remains the only way automation can mint authority.
        const grant = approveQueueRow(db, { rowId: row.id, actor: 'automation', surface: 'policy_claim', allowWaiting: true });
        if (!grant.ok) refuse(grant.error || 'Project automation approval is no longer enabled.');
      }
    }
    const result = { ok: true, authorized: true, consumed: true, results };
    if (operation) db.prepare('UPDATE native_approval_operations SET result_json = ? WHERE operation_id = ?')
      .run(JSON.stringify(result), nativeOperationId);
    for (const carry of carries) carryNativeDependencyApproval(db, carry.before, carry.after, { operationId: nativeOperationId, receiptId: carry.receiptId });
    for (const wait of waits) {
      if (wait.release) {
        releaseFromWaiting(wait.id, { deferEmit: true });
      } else setWaiting(wait.id, wait.resolution.waitingFor, { preApproved: wait.approved,
        status: wait.resolution.nextStatus, reason: 'depends_on', deferEmit: true });
      const status = db.prepare('SELECT status FROM prompts WHERE id = ?').get(wait.id).status;
      results.find(item => item.rowId === wait.id).status = status;
    }
    if (operation) db.prepare('UPDATE native_approval_operations SET result_json = ? WHERE operation_id = ?')
      .run(JSON.stringify(result), nativeOperationId);
    for (const item of results) {
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(item.rowId);
      if (item.receiptId && !validApproval(row, db)) refuse('Approval renewal did not preserve dispatch authority.');
    }
    return result;
  }).immediate();
}
