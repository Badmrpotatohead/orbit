// Capture semantic approval intent before renderer preparation can outlive the
// click. Main uses fixed routes and the existing native receipt authority.
export function normalizePreparedApprovalRequest(request) {
  if (!request || request.action !== 'prepared-approval') throw new Error('Invalid prepared approval.');
  const fields = request.kind === 'coordinator' ? ['action', 'kind', 'id', 'planEdits']
    : request.kind === 'security-fix' ? ['action', 'kind', 'id', 'previewHash']
    : request.kind === 'security-step' ? ['action', 'kind', 'planId', 'stepId', 'previewHash'] : null;
  if (!fields || Object.keys(request).some(key => !fields.includes(key))) throw new Error('Unknown prepared approval identity.');
  const result = JSON.parse(JSON.stringify(request));
  if (request.kind === 'coordinator') {
    if (!Number.isSafeInteger(request.id) || request.id <= 0) throw new Error('Invalid coordinator identity.');
    if (request.planEdits !== undefined) {
      const edits = request.planEdits;
      if (!edits || Array.isArray(edits) || Object.keys(edits).some(key => !['sharedContext', 'subtasks'].includes(key))
        || typeof edits.sharedContext !== 'string' || !Array.isArray(edits.subtasks)) throw new Error('Invalid coordinator plan edits.');
    }
  } else {
    const id = request.kind === 'security-fix' ? request.id : request.planId;
    if (typeof id !== 'string' || !id.trim() || typeof request.previewHash !== 'string' || !request.previewHash.trim()) throw new Error('An exact reviewed security preview is required.');
    if (request.kind === 'security-step' && (!Number.isSafeInteger(request.stepId) || request.stepId <= 0)) throw new Error('Invalid security step identity.');
  }
  return result;
}

export async function executePreparedApproval(request, { service, requestJson, validateContext = () => {} }) {
  const intent = normalizePreparedApprovalRequest(request);
  const call = async (path, method = 'POST', body = {}) => {
    validateContext();
    const result = await requestJson(path, method, body);
    validateContext();
    return result;
  };
  const coordinator = intent.kind === 'coordinator';
  const base = coordinator ? `/coordinators/${intent.id}`
    : intent.kind === 'security-fix' ? `/api/security/fixes/${encodeURIComponent(intent.id)}`
    : `/api/security/plans/${encodeURIComponent(intent.planId)}/steps/${intent.stepId}`;
  const body = coordinator ? {} : { previewHash: intent.previewHash };
  if (coordinator && intent.planEdits) await call(`${base}/plan`, 'PATCH', intent.planEdits);
  const identities = await call(`${base}/prepare-native-approval`, 'POST', body);
  if (typeof identities?.project !== 'string' || !identities.project
    || !Number.isSafeInteger(identities.rowId) || identities.rowId <= 0
    || typeof identities.subjectHash !== 'string' || !identities.subjectHash) throw new Error('Preparation did not identify the exact approval row.');
  if (coordinator ? identities.coordinatorId !== intent.id
    : identities.previewHash !== intent.previewHash || (intent.kind === 'security-fix'
      ? identities.fixId !== intent.id : identities.planId !== intent.planId || identities.stepId !== intent.stepId)) {
    throw new Error('Preparation changed the reviewed approval identity.');
  }
  validateContext();
  const prepared = service.prepare({ action: 'approve', project: identities.project, rowIds: [identities.rowId] });
  const selected = prepared.subject.rows[0];
  if (selected.hash !== identities.subjectHash || (coordinator
    ? selected.risk?.coordinatorId !== intent.id
    : selected.risk?.fixId !== identities.fixId || selected.risk?.previewHash !== intent.previewHash)) {
    throw new Error('The reviewed approval subject changed during preparation.');
  }
  const approval = await service.execute(prepared);
  if (approval?.ok !== true) throw new Error('Approval was not committed.');
  try {
    validateContext();
    const result = await call(`${base}/${coordinator ? 'approve-gate1' : 'approve'}`, 'POST', body);
    if (result?.success === false || result?.ok === false) throw new Error(result.error || result.message || 'Execution was refused.');
    // Security consumes the saved receipt and rechecks Vault coverage before
    // main requests execution. A lost bridge must never dispatch stale source.
    if (!coordinator) await call(`/queue/${encodeURIComponent(identities.project)}/${identities.rowId}/dispatch-approved`);
    return { refresh: true, ok: true, approved: true, result };
  } catch (error) {
    // A failed response cannot undo the receipt already committed above.
    return { refresh: true, ok: false, approved: true,
      result: { error: `Approval was saved; execution could not be confirmed: ${error.message}` } };
  }
}
