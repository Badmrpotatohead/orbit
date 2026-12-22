// In-process native approval protocol. Only Electron main owns the confirmer.
// Nothing returned by this service is a transferable authorization token.
import { createHash, randomUUID } from 'node:crypto';
import { relabelPromptTitle } from './prompt-numbering.js';
import { getLiveProjectEntry } from './utils/projects-config.js';
import { approveQueueRow, computeApprovalSubjectHash, resolveDispatchApproval, previewApprovalRevocation, revokeApprovalGraph, providerForApprovalScope, isAgentSessionOriginRow } from './dispatch-approval-authority.js';
import queueActionContract from './modules/native-queue-action-contract.cjs';
import { readBootCdpState } from './remote-debugging.js';
import pipelineActionPolicy from './modules/pipeline-action-policy.cjs';
import { getManualQueuePauseStateWithDb, getQueueProjectPauseStateWithDb } from './queue.js';
import { PhoneApprovalError, bindPhoneChallengeOperation, ensurePhoneApprovalSchema, snapshotPhoneEnrollment,
  storePhoneChallenge, verifyPhoneSessionSignature } from './phone-approval-webauthn.js';

const capabilities = new WeakMap();
export const DISPATCH_SETTING = 'dispatchWithoutHumanApproval';
export function isDispatchSettingEnabledValue(value) {
  return [true, 'true', 1, '1'].includes(value);
}
export function nativeSubjectHash(subject) {
  return createHash('sha256').update(JSON.stringify(subject)).digest('hex');
}
export function nativeCapabilityContext(capability, { owner, action, project, subjectHash, rowId = null }) {
  const context = capability && capabilities.get(capability);
  return context?.active && context.owner === owner && context.action === action
    && context.project === project && context.subjects.some(subject => subject.hash === subjectHash
      && (action !== 'approve' || subject.id === rowId)) ? context : null;
}
export function ensureNativeOperationSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_approval_operations (
    operation_id TEXT PRIMARY KEY, action TEXT NOT NULL, project TEXT NOT NULL,
    subject_hash TEXT NOT NULL, subject_json TEXT NOT NULL, result_json TEXT NOT NULL
  )`);
}

export function snapshotNativeQueueActions(db, targets) {
  const selected = queueActionContract.normalizeTargets(targets);
  const rows = selected.map(target => {
    const project = getLiveProjectEntry(target.project);
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(target.rowId);
    if (!project || !row || row.project !== target.project) throw new Error('Queue action project/row mismatch.');
    const approval = resolveDispatchApproval(row, { db });
    let meta = {}; try { meta = JSON.parse(row.metadata || '{}'); } catch { /* fail closed below */ }
    const subjectMetadata = Object.fromEntries(['executionMode', 'coordinator', 'attachments', 'files', 'images',
      'coordinatorApprovalPlan', 'type', 'path', 'content', 'createDirectories', 'security',
      ...(Number(row.is_fallback) === 1 ? ['resolvedProvider', 'provider', 'resolvedModel', 'model'] : [])].filter(key => key in meta).map(key => [key, meta[key]]));
    const rowSnapshot = Object.fromEntries(['id', 'project', 'content', 'depends_on', 'expected_outcome', 'outcome_paths',
      'review_verdict', 'review_text', 'coordinator_id', 'coordinator_answer', 'entry_type', 'build_version', 'build_type',
      'build_track', 'build_number', 'parent_queue_row_id', 'retry_of_queue_id', 'is_fallback', 'fallback_from', 'approval_receipt_id',
      'approval_subject_hash', 'pre_approved'].map(key => [key, row[key] ?? null]));
    rowSnapshot.metadata = JSON.stringify(subjectMetadata);
    if (Number(row.is_fallback) === 1) rowSnapshot.model = row.model;
    return { ...target, projectIdentity: project.id, projectPath: project.path,
      hash: computeApprovalSubjectHash(row), status: row.status, preApproved: Number(row.pre_approved) === 1,
      approvalAuthority: approval.authority, receiptId: approval.receipt?.id || null,
      hold: { preLaunchHold: meta.preLaunchHold || null, parallelGuardOverride: meta.parallelGuardOverride || null },
      rowSnapshot };
  });
  return { action: 'queue-actions', project: rows[0].project, targets: selected, rows };
}
export function hasNativeReceiptOperation(db, receipt, row = null, visited = new Set()) {
  // #8055: phone receipts keep surface 'mobile'; each surface admits only its own kinds.
  if (!db?.prepare || !['native', 'mobile'].includes(receipt.surface)) return false;
  try {
    if (visited.has(receipt.id)) return false;
    visited.add(receipt.id);
    const context = JSON.parse(receipt.approval_context || '{}');
    if (context.kind === 'phone_approval') return receipt.surface === 'mobile' && hasPhoneReceiptOperation(db, receipt, context);
    if (context.kind === 'orbit_native_row_action') {
      const carried = validateNativeDependencyReceipt(db, receipt, row);
      return !!carried && hasNativeReceiptOperation(db, carried.source, carried.before, visited);
    }
    if (context.kind === 'orbit_prompt_relabel') {
      const original = db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(context.carriedReceiptId);
      if (!row || !original || original.queue_row_id !== receipt.queue_row_id
        || original.project_id !== receipt.project_id || original.event_type !== receipt.event_type
        || original.approval_subject_hash !== context.carriedSubjectHash) return false;
      const previousRow = { ...row, content: relabelPromptTitle(row.content, context.toLabel, context.fromLabel) };
      return computeApprovalSubjectHash(previousRow) === original.approval_subject_hash
        && hasNativeReceiptOperation(db, original, previousRow, visited);
    }
    if (!['desktop_approval', 'native_confirmation'].includes(context.kind) || receipt.surface !== 'native') return false;
    const operation = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(context.operationId);
    if (!operation || !['approve', 'approve-move', 'bypass'].includes(operation.action) || operation.project !== receipt.project_id) return false;
    const subject = JSON.parse(operation.subject_json);
    const result = JSON.parse(operation.result_json);
    const projectEntry = getLiveProjectEntry(receipt.project_id);
    return subject.projectIdentity === projectEntry?.id && subject.projectPath === projectEntry?.path
      && operation.subject_hash === nativeSubjectHash(subject)
      && subject.rows.some(member => member.id === receipt.queue_row_id && member.hash === receipt.approval_subject_hash)
      && result.receipts.includes(receipt.id);
  } catch { return false; }
}

// #8055: a phone receipt is valid only when the phone ledger shows the
// consumed single-use challenge, the exact signed subject and this receipt.
function hasPhoneReceiptOperation(db, receipt, context) {
  const operation = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(context.operationId);
  if (!operation || operation.action !== 'phone-approve') return false;
  const subject = JSON.parse(operation.subject_json);
  const result = JSON.parse(operation.result_json);
  if (operation.subject_hash !== nativeSubjectHash(subject) || result.ok !== true || !result.receipts?.includes(receipt.id)
    || result.credential?.enrollmentId !== context.phoneEnrollmentId) return false;
  const challenge = db.prepare('SELECT * FROM phone_approval_challenges WHERE id = ?').get(result.challengeId);
  if (!challenge?.consumed_at_ms || challenge.operation_id !== operation.operation_id
    || challenge.subject_hash !== operation.subject_hash) return false;
  const batch = subject.batches?.find(item => item.project === receipt.project_id);
  const projectEntry = getLiveProjectEntry(receipt.project_id);
  return !!batch && batch.projectIdentity === projectEntry?.id && batch.projectPath === projectEntry?.path
    && batch.rows.some(member => member.id === receipt.queue_row_id && member.hash === receipt.approval_subject_hash);
}

export function validateNativeDependencyReceipt(db, receipt, row) {
  try {
    const context = JSON.parse(receipt.approval_context || '{}');
    if (!row || context.kind !== 'orbit_native_row_action') return null;
    const operation = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(context.operationId);
    if (operation?.action !== 'queue-actions') return null;
    const subject = JSON.parse(operation.subject_json), result = JSON.parse(operation.result_json);
    if (operation.subject_hash !== nativeSubjectHash(subject) || result.consumed !== true) return null;
    const member = subject.rows.find(item => item.rowId === row.id && item.project === row.project);
    const outcome = result.results?.find(item => item.rowId === row.id && item.receiptId === receipt.id);
    const project = getLiveProjectEntry(row.project);
    if (!member || !['clear-dependency', 'depends-on'].includes(member.action)
      || member.projectIdentity !== project?.id || member.projectPath !== project?.path
      || !outcome || outcome.action !== member.action || outcome.beforeHash !== member.hash
      || outcome.afterHash !== receipt.approval_subject_hash || computeApprovalSubjectHash(row) !== outcome.afterHash) return null;
    const source = db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(context.carriedReceiptId);
    const before = member.rowSnapshot;
    if (Number(before?.is_fallback) === 1 && (Number(row.is_fallback) !== 1
      || Number(row.fallback_from) !== Number(before.fallback_from)
      || providerForApprovalScope(row) !== providerForApprovalScope(before))) return null;
    if (!source || source.id !== member.receiptId || source.queue_row_id !== row.id || source.project_id !== row.project
      || source.approval_subject_hash !== member.hash || context.carriedSubjectHash !== member.hash
      || computeApprovalSubjectHash(before) !== member.hash
      || computeApprovalSubjectHash({ ...row, content: before.content, depends_on: before.depends_on }) !== member.hash
      || receipt.event_type !== source.event_type || receipt.surface !== source.surface) return null;
    return { source, before };
  } catch { return null; }
}

export function snapshotNativeRows(db, project, ids) {
    if (!project || !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw new Error('Invalid exact approval batch.');
    const projectEntry = getLiveProjectEntry(project);
    if (!projectEntry) throw new Error('Approval project is not registered.');
    const rows = ids.map(id => {
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid row identity.');
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
      if (!row || row.project !== project) throw new Error('Approval project/row mismatch.');
      let metadata = {};
      try { metadata = JSON.parse(row.metadata || '{}'); } catch { /* invalid metadata stays non-authoritative */ }
      if (metadata.security && ids.length !== 1) throw new Error('Confirm one security preview at a time.');
      return { id, hash: computeApprovalSubjectHash(row), content: row.content,
        number: row.prompt_number || null, complexity: row.complexity || null, status: row.status, review: { status: row.review_status || null, verdict: row.review_verdict || null, text: row.review_text || null },
        risk: metadata.security || metadata.coordinatorApprovalPlan || null,
        stagedOperation: ['file_write', 'file_delete'].includes(metadata.type)
          ? { type: metadata.type, path: metadata.path, content: metadata.content ?? null,
            createDirectories: metadata.createDirectories === true } : null,
        dependencies: row.depends_on || null, effect: row.status === 'waiting' ? 'preapprove' : 'approve-and-run' };
    });
    return { action: 'approve', project, projectIdentity: projectEntry.id, projectPath: projectEntry.path,
      projectName: projectEntry.display_name || project, rows };
}

// Reuse the native operation ledger. No recent-click flag, renderer label,
// bypass table or transferable renderer token can authorize a paused claim.
// Consume only in the same transaction as the winning row ownership claim.
export function validateNativeBypassOperation(db, operationId, row) {
  try {
    const operation = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(operationId);
    if (!operation || operation.action !== 'bypass' || operation.project !== row?.project) throw new Error('Desktop Bypass operation does not match this project and row.');
    const subject = JSON.parse(operation.subject_json), result = JSON.parse(operation.result_json);
    if (result.claimed === true) throw new Error('Desktop Bypass operation was already consumed.');
    if (result.ok !== true || subject.action !== 'bypass' || subject.rows.length !== 1
      || subject.rows[0].id !== row.id || operation.subject_hash !== nativeSubjectHash(subject)
      || !result.receipts.includes(row.approval_receipt_id)) throw new Error('Desktop Bypass operation has no exact approval authority.');
    const current = snapshotNativeRows(db, row.project, [row.id]);
    current.action = 'bypass';
    // Approval may move pending_approval to pending and acknowledge review.
    // Dispatch is bound to the authoritative snapshot AFTER that transition.
    if (nativeSubjectHash(current) !== result.dispatchSubjectHash) throw new Error('Desktop Bypass subject changed before launch.');
    return { ok: true, operation, result };
  } catch (error) { return { ok: false, error: error.message, code: 'native_bypass_refused' }; }
}

export function consumeNativeBypassOperation(db, operationId, decision) {
  if (!db.inTransaction) throw new Error('Desktop Bypass consumption requires the atomic launch transaction.');
  if (!decision?.ok || decision.operation.operation_id !== operationId) throw new Error('Desktop Bypass claim has no validated operation.');
  db.prepare('UPDATE native_approval_operations SET result_json = ? WHERE operation_id = ?')
    .run(JSON.stringify({ ...decision.result, claimed: true }), operationId);
}

// #8055 — Phone approval. HTTP may only request a challenge for an exact
// selection and hand back the phone session key's signature over it. The
// session key was bound by a user-verified passkey unlock (six hours). Authority
// is minted here, inside one immediate transaction, only after that signature,
// the single-use unexpired challenge and the unchanged exact subject all check
// out. Nothing returned is a transferable token.
const PHONE_MAX_ROWS = 50;
const PHONE_APPROVABLE_STATUSES = new Set(['pending_approval', 'pending_review', 'pending', 'queued', 'retrying', 'waiting']);

export function snapshotPhoneApprovalSubject(db, targets, { origin, rpId }) {
  if (!Array.isArray(targets) || !targets.length || targets.length > PHONE_MAX_ROWS) {
    throw new PhoneApprovalError(`Select between 1 and ${PHONE_MAX_ROWS} prompts.`, 'phone_approval_selection', 400);
  }
  const groups = new Map();
  const seen = new Set();
  for (const target of targets) {
    const project = typeof target?.project === 'string' ? target.project.trim() : '';
    const rowId = Number(target?.rowId);
    if (!project || !Number.isSafeInteger(rowId) || rowId <= 0 || seen.has(rowId)) {
      throw new PhoneApprovalError('Invalid exact prompt selection.', 'phone_approval_selection', 400);
    }
    seen.add(rowId);
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(rowId);
  }
  let batches;
  try { batches = [...groups].map(([project, ids]) => snapshotNativeRows(db, project, ids)); }
  catch (error) { throw new PhoneApprovalError(error.message, 'phone_approval_selection', 409); }
  for (const batch of batches) {
    for (const row of batch.rows) {
      if (!PHONE_APPROVABLE_STATUSES.has(String(row.status))) {
        throw new PhoneApprovalError(`Prompt ${row.number ? `#${row.number}` : row.id} is '${row.status}', not waiting for approval.`, 'phone_approval_not_approvable', 409);
      }
      let metadata = {};
      try { metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(row.id)?.metadata || '{}'); } catch { /* not security */ }
      if (metadata.security && seen.size !== 1) throw new PhoneApprovalError('Confirm one security preview at a time.', 'phone_approval_selection', 409);
    }
  }
  return { action: 'phone-approve', origin, rpId, batches };
}

const phoneTitle = content => String(content || '').split('\n').map(line => line.trim()).find(Boolean)?.slice(0, 200) || 'Untitled prompt';

function phoneDisplaySubject(subject) {
  return subject.batches.map(batch => ({ project: batch.project, projectName: batch.projectName,
    rows: batch.rows.map(row => ({ id: row.id, number: row.number, title: phoneTitle(row.content), content: row.content,
      complexity: row.complexity, status: row.status, effect: row.effect, dependencies: row.dependencies,
      reviewVerdict: row.review?.verdict || null, stagedOperation: row.stagedOperation
        ? { type: row.stagedOperation.type, path: row.stagedOperation.path } : null,
      coordinatorSubtasks: Array.isArray(row.risk?.subtasks) ? row.risk.subtasks.length : null,
      security: !!row.risk && !Array.isArray(row.risk.subtasks), hash: row.hash })) }));
}

export function issuePhoneApprovalChallenge(db, { targets, origin, rpId, now = Date.now() }) {
  ensureNativeOperationSchema(db);
  ensurePhoneApprovalSchema(db);
  const subject = snapshotPhoneApprovalSubject(db, targets, { origin, rpId });
  const subjectHash = nativeSubjectHash(subject);
  const stored = storePhoneChallenge(db, { origin, rpId, subject, subjectHash, now });
  return { challengeId: stored.id, challenge: stored.challenge, expiresAt: stored.expiresAt, subjectHash,
    batches: phoneDisplaySubject(subject) };
}

export function executePhoneApproval(db, { challengeId, sessionId, signature, origin, configAuthority = null, now = Date.now() }) {
  ensureNativeOperationSchema(db);
  const commit = () => db.transaction(() => {
    const verified = verifyPhoneSessionSignature(db, { challengeId, sessionId, signature, origin, now });
    const { subject, challenge } = verified;
    if (nativeSubjectHash(subject) !== challenge.subject_hash) throw new PhoneApprovalError('Phone approval ledger mismatch.');
    const targets = subject.batches.flatMap(batch => batch.rows.map(row => ({ project: batch.project, rowId: row.id })));
    let current;
    try { current = snapshotPhoneApprovalSubject(db, targets, { origin: subject.origin, rpId: subject.rpId }); }
    catch (error) { throw new PhoneApprovalError(`${error.message} Nothing was approved.`, 'phone_subject_changed', 409); }
    if (nativeSubjectHash(current) !== challenge.subject_hash) {
      throw new PhoneApprovalError('These prompts changed after your phone showed them. Nothing was approved; review them and approve again.', 'phone_subject_changed', 409);
    }
    const operationId = randomUUID();
    const receipts = [];
    for (const batch of subject.batches) {
      const capability = Object.freeze({});
      const context = { active: true, owner: db, action: 'approve', project: batch.project, operationId,
        batchHash: challenge.subject_hash, bootCdpState: null, phone: { enrollmentId: verified.credential.enrollmentId },
        subjects: batch.rows.map(row => ({ id: row.id, hash: row.hash })) };
      capabilities.set(capability, context);
      try {
        for (const row of batch.rows) {
          const result = approveQueueRow(db, { rowId: row.id, actor: 'operator', surface: 'mobile',
            nativeCapability: capability, allowWaiting: true });
          if (!result.ok) throw new PhoneApprovalError(`${result.error} Nothing was approved.`, result.code || 'phone_approval_refused', 409);
          receipts.push(result.receipt.id);
        }
      } finally { context.active = false; capabilities.delete(capability); }
    }
    const result = { ok: true, operationId, challengeId: challenge.id, receipts,
      credential: verified.credential, evidence: verified.evidence };
    db.prepare('INSERT INTO native_approval_operations VALUES (?, ?, ?, ?, ?, ?)')
      .run(operationId, 'phone-approve', subject.batches.length === 1 ? subject.batches[0].project : '*',
        challenge.subject_hash, JSON.stringify(subject), JSON.stringify(result));
    bindPhoneChallengeOperation(db, challenge.id, operationId);
    // Read back through the claim-time authority before committing anything.
    for (const batch of subject.batches) {
      for (const member of batch.rows) {
        const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(member.id);
        const resolution = resolveDispatchApproval(row, { db });
        if (resolution.authority !== 'human_approved') {
          throw new PhoneApprovalError(`Phone approval did not produce verified authority (${resolution.reason}). Nothing was approved.`, 'phone_approval_unverified', 500);
        }
      }
    }
    return { ok: true, approved: subject.batches.map(batch => ({ project: batch.project, rowIds: batch.rows.map(row => row.id) })) };
  }).immediate();
  if (configAuthority?.withSnapshotLock) return configAuthority.withSnapshotLock(commit);
  if (process.env.NODE_TEST_CONTEXT) return commit();
  throw new Error('Phone approval requires the canonical config snapshot lock.');
}

function activatePhoneEnrollment(db, { subject, hash, capability, operationId }) {
  if (!db.inTransaction || !nativeCapabilityContext(capability, { owner: db, action: 'enroll-phone', project: '*', subjectHash: hash })) {
    throw new Error('Phone approval keys are confirmed only by native desktop confirmation.');
  }
  if (nativeSubjectHash(snapshotPhoneEnrollment(db, subject.enrollmentId)) !== hash) throw new Error('Phone enrollment changed during confirmation.');
  db.prepare(`UPDATE phone_approval_credentials SET status = 'active', activated_at_ms = ?, activation_operation_id = ?
    WHERE enrollment_id = ? AND status = 'awaiting-desktop'`).run(Date.now(), operationId, subject.enrollmentId);
  return { ok: true, operationId, enrollmentId: subject.enrollmentId };
}

/** Main owns confirmation and the dispatch callback; neither factory nor
 * callback is an HTTP/IPC tool. Tests inject these only in disposable fixtures.
 */
export function createNativeApprovalService({ db, configAuthority, confirmNative, dispatchBypass, dispatchQueueActions, dispatchMove, bootCdpState = readBootCdpState() }) {
  if (process.type !== 'browser' && !process.env.NODE_TEST_CONTEXT) {
    throw new Error('Native approval service must be owned by Electron main.');
  }
  if (typeof confirmNative !== 'function') throw new TypeError('A main-owned native confirmer is required.');
  ensureNativeOperationSchema(db);
  const pending = new Map();
  const boot = Object.freeze({ ...bootCdpState });
  const snapshotRows = (project, ids) => snapshotNativeRows(db, project, ids);
  const snapshot = (action, project, ids) => ({ ...snapshotRows(project, ids), action });
  function prepare({ action, project, rowIds, targetNodeId, targets, receiptIds, previewDigest, enrollmentId, operationId = randomUUID() }) {
    if (typeof operationId !== 'string' || !operationId.trim()) throw new Error('Operation identity required.');
    const subject = action === 'queue-actions' ? snapshotNativeQueueActions(db, targets)
      : ['approve', 'approve-move', 'bypass'].includes(action) ? snapshot(action, project, rowIds)
      : action === 'enable-policy' ? configAuthority.snapshot(project)
      : action === 'enroll-phone' ? snapshotPhoneEnrollment(db, enrollmentId)
      : action === 'revoke' ? db.transaction(() => previewApprovalRevocation(db, { project, receiptIds })).deferred() : null;
    if (!subject) throw new Error('Unknown native approval action.');
    if (action === 'approve-move') {
      if (subject.rows.length !== 1 || !['pending_approval', 'pending_review', 'pending', 'queued'].includes(subject.rows[0].status)
        || isAgentSessionOriginRow(db, subject.rows[0].id)) throw new Error('This prompt cannot move to another node.');
      if (typeof targetNodeId !== 'string' || !targetNodeId.trim() || typeof dispatchMove !== 'function') throw new Error('Choose an available node for this move.');
      subject.targetNodeId = targetNodeId.trim();
    }
    if (action === 'queue-actions' && typeof dispatchQueueActions !== 'function') throw new Error('Desktop queue actions are unavailable.');
    if (action === 'bypass' && (subject.rows.length !== 1
      || !['pending_approval', 'pending', 'queued', 'retrying'].includes(subject.rows[0].status)
      || subject.rows[0].stagedOperation || subject.rows[0].risk?.subtasks)) throw new Error('Bypass requires one launchable prompt.');
    if (action === 'bypass' && typeof dispatchBypass !== 'function') throw new Error('Desktop Bypass dispatch is unavailable.');
    if (action === 'revoke' && subject.digest !== previewDigest) throw new Error('Revocation preview is stale; preview the graph again.');
    if (action === 'enable-policy' && isDispatchSettingEnabledValue(subject.record?.settings?.[DISPATCH_SETTING])) {
      throw new Error('Automatic dispatch is already enabled for this project.');
    }
    return Object.freeze({ operationId, subject: JSON.parse(JSON.stringify(subject)), hash: nativeSubjectHash(subject) });
  }
  async function execute(operation, confirm = confirmNative) {
    // Capture before any await: even a main caller cannot alter the modal subject.
    const request = JSON.parse(JSON.stringify(operation));
    if (request.hash !== nativeSubjectHash(request.subject)) throw new Error('Approval subject mismatch.');
    const { operationId, subject, hash } = request;
    const { action, project } = subject;
    const previous = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(operationId)
      || configAuthority?.findOperation(operationId);
    if (previous) {
      if (previous.action !== action || previous.project !== project || previous.subject_hash !== hash) throw new Error('Operation identity already bound to another subject.');
      return JSON.parse(previous.result_json);
    }
    if (pending.has(operationId)) {
      const current = pending.get(operationId);
      if (current.hash !== hash) throw new Error('Operation identity already bound to another subject.');
      return current.promise;
    }
    const promise = (async () => {
      const display = structuredClone(subject);
      const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
      freeze(display);
      if (await confirm(display) !== true) return { ok: false, cancelled: true, operationId };
      if (action === 'queue-actions') {
        const authorize = () => db.transaction(() => {
          if (nativeSubjectHash(snapshotNativeQueueActions(db, subject.targets)) !== hash) throw new Error('Queue action subject changed.');
          db.prepare('INSERT INTO native_approval_operations VALUES (?, ?, ?, ?, ?, ?)')
            .run(operationId, action, project, hash, JSON.stringify(subject), JSON.stringify({ authorized: true, consumed: false }));
        }).immediate();
        if (configAuthority?.withSnapshotLock) configAuthority.withSnapshotLock(authorize);
        else if (process.env.NODE_TEST_CONTEXT) authorize();
        else throw new Error('Native row operations require the canonical config snapshot lock.');
        return dispatchQueueActions({ operationId, targets: subject.targets });
      }
      const capability = Object.freeze({});
      const context = { active: true, owner: action === 'enable-policy' ? configAuthority : db,
        action: ['bypass', 'approve-move'].includes(action) ? 'approve' : action, project, operationId, batchHash: hash, bootCdpState: boot,
        subjects: ['approve', 'approve-move', 'bypass'].includes(action) ? subject.rows.map(row => ({ id: row.id, hash: row.hash }))
          : [{ hash: action === 'revoke' ? subject.digest : hash }] };
      capabilities.set(capability, context);
      try {
        if (action === 'enable-policy') {
          if (db.prepare('SELECT 1 FROM native_approval_operations WHERE operation_id = ?').get(operationId)) throw new Error('Operation identity conflict.');
          return configAuthority.commit(request, capability);
        }
        const commitRows = () => db.transaction(() => {
          if (configAuthority?.findOperation(operationId)) throw new Error('Operation identity conflict.');
          // Same ID may have committed while a second confirmation was open.
          const prior = db.prepare('SELECT * FROM native_approval_operations WHERE operation_id = ?').get(operationId);
          if (prior) {
            if (prior.subject_hash !== hash || prior.action !== action || prior.project !== project) throw new Error('Operation identity conflict.');
            return JSON.parse(prior.result_json);
          }
          if (['approve', 'approve-move', 'bypass'].includes(action)) {
            const current = snapshot(action, project, subject.rows.map(row => row.id));
            if (action === 'approve-move') current.targetNodeId = subject.targetNodeId;
            if (nativeSubjectHash(current) !== hash) throw new Error('Approval subject changed during confirmation.');
          }
          if (action === 'bypass') {
            const projectPause = getQueueProjectPauseStateWithDb(db, project);
            if (projectPause.systemPaused) throw new Error('This project is held by a system safety pause; Bypass cannot launch it.');
            if (!getManualQueuePauseStateWithDb(db).paused && !projectPause.userPaused) throw new Error('Bypass is available only while this queue is manually or user paused.');
            const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(subject.rows[0].id);
            if (row.status === 'pending_approval') {
              const policy = pipelineActionPolicy.evaluatePipelineAction('approve', row);
              if (!policy.allowed) throw new Error(policy.disabledReason);
            }
          }
          if (action === 'enroll-phone') {
            const enrolled = activatePhoneEnrollment(db, { subject, hash, capability, operationId });
            db.prepare('INSERT INTO native_approval_operations VALUES (?, ?, ?, ?, ?, ?)')
              .run(operationId, action, project, hash, JSON.stringify(subject), JSON.stringify(enrolled));
            return enrolled;
          }
          const receipts = action === 'revoke' ? [] : subject.rows.map(row => {
            const result = approveQueueRow(db, { rowId: row.id, actor: 'operator', surface: 'native',
              nativeCapability: capability, allowWaiting: true });
            if (!result.ok) throw new Error(result.error);
            return result.receipt.id;
          });
          const result = action === 'revoke' ? revokeApprovalGraph(db, { preview: subject, nativeCapability: capability })
            : { ok: true, operationId, receipts };
          if (action === 'bypass') result.dispatchSubjectHash = nativeSubjectHash(snapshot(action, project, subject.rows.map(row => row.id)));
          db.prepare('INSERT INTO native_approval_operations VALUES (?, ?, ?, ?, ?, ?)')
            .run(operationId, action, project, hash, JSON.stringify(subject), JSON.stringify(result));
          // A move receipt must never expose a locally launchable row between
          // main's approval commit and the sender's atomic move reservation.
          if (action === 'approve-move') db.prepare("UPDATE prompts SET status = 'pending_approval' WHERE id = ?")
            .run(subject.rows[0].id);
          return result;
        }).immediate();
        let result;
        if (configAuthority?.withSnapshotLock) result = configAuthority.withSnapshotLock(commitRows);
        else {
          if (!process.env.NODE_TEST_CONTEXT) throw new Error('Native row operations require the canonical config snapshot lock.');
          result = commitRows();
        }
        // Main performs the dispatch; IPC never carries the operation identity.
        // Replaying execute returns the prior result above and never dispatches.
        if (action === 'bypass') return dispatchBypass({ project, rowId: subject.rows[0].id, operationId });
        if (action === 'approve-move') return dispatchMove({ project, rowId: subject.rows[0].id, targetNodeId: subject.targetNodeId });
        return result;
      } finally { context.active = false; capabilities.delete(capability); }
    })();
    pending.set(operationId, { hash, promise });
    try { return await promise; } finally { pending.delete(operationId); }
  }
  return Object.freeze({ prepare, execute });
}
