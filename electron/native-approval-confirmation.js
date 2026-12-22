// Main owns the operation; preload requires user activation for approval clicks.
// IPC carries identities only and never returns transferable approval authority.
import queueActionContract from '../src/modules/native-queue-action-contract.cjs';
import { normalizePreparedApprovalRequest } from './native-prepared-approval.js';
export const NATIVE_APPROVAL_REFRESH = Object.freeze({ refresh: true });

export function validateNativeApprovalSender(event, window, origin, requireFocus = true) {
  if (!window || window.isDestroyed() || (requireFocus && (!window.isVisible() || !window.isFocused()))
    || event.sender !== window.webContents || event.sender.isDestroyed()
    || !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('Native confirmation requires the focused Orbit desktop main frame.');
  }
  let url;
  try { url = new URL(event.senderFrame.url); }
  catch { throw new Error('Native confirmation sender origin refused.'); }
  if (url.origin !== origin || !['/', '/dashboard.html'].includes(url.pathname)
    || url.username || url.password) throw new Error('Native confirmation sender origin refused.');
}

function identityRequest(request) {
  if (request?.action === 'prepared-approval') return normalizePreparedApprovalRequest(request);
  if (request?.action === 'queue-actions') {
    if (Object.keys(request).some(key => !['action', 'targets'].includes(key))) throw new Error('Only action identities may cross IPC.');
    return { action: 'queue-actions', targets: queueActionContract.normalizeTargets(request.targets) };
  }
  if (request?.action === 'enroll-phone') {
    // #8055: only the enrollment identity crosses IPC; main reads the key,
    // origin and pairing code from the ledger and shows them itself.
    if (Object.keys(request).some(key => !['action', 'enrollmentId'].includes(key))
      || typeof request.enrollmentId !== 'string' || !/^[0-9a-f-]{36}$/.test(request.enrollmentId)) throw new Error('Invalid phone enrollment identity.');
    return { action: 'enroll-phone', enrollmentId: request.enrollmentId };
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || !['approve', 'approve-move', 'bypass', 'enable-policy', 'revoke'].includes(request.action)
    || typeof request.project !== 'string' || !request.project.trim()) throw new Error('Invalid approval identity.');
  const rowAction = ['approve', 'approve-move', 'bypass'].includes(request.action);
  const allowed = rowAction ? ['action', 'project', 'rowIds', ...(request.action === 'approve-move' ? ['targetNodeId'] : [])]
    : request.action === 'revoke' ? ['action', 'project', 'receiptIds', 'previewDigest'] : ['action', 'project'];
  if (Object.keys(request).some(key => !allowed.includes(key))) throw new Error('Only approval identities may cross IPC.');
  if (rowAction && (!Array.isArray(request.rowIds) || !request.rowIds.length
    || request.rowIds.some(id => !Number.isSafeInteger(id) || id <= 0)
    || new Set(request.rowIds).size !== request.rowIds.length)) throw new Error('Invalid exact ordered row identities.');
  if (request.action === 'bypass' && request.rowIds.length !== 1) throw new Error('Bypass selects exactly one row.');
  if (request.action === 'approve-move' && (request.rowIds.length !== 1 || typeof request.targetNodeId !== 'string' || !request.targetNodeId.trim())) throw new Error('Move selects exactly one row and node.');
  if (request.action === 'revoke') {
    if (!Array.isArray(request.receiptIds) || !request.receiptIds.length
      || request.receiptIds.some(id => typeof id !== 'string' || !id.trim())
      || new Set(request.receiptIds).size !== request.receiptIds.length
      || !/^[a-f0-9]{64}$/.test(request.previewDigest)) throw new Error('Invalid revocation preview identities.');
    return { action: 'revoke', project: request.project, receiptIds: [...request.receiptIds], previewDigest: request.previewDigest };
  }
  return rowAction
    ? { action: request.action, project: request.project, rowIds: [...request.rowIds],
      ...(request.action === 'approve-move' ? { targetNodeId: request.targetNodeId } : {}) }
    : { action: request.action, project: request.project };
}

const plain = value => String(value ?? 'none').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
export function nativeApprovalDialogOptions(subject) {
  if (subject.action === 'enroll-phone') {
    return { type: 'warning', title: 'Orbit native confirmation',
      message: `Does your phone show ${plain(subject.pairingCode)}?`,
      detail: [
        `Phone: ${plain(subject.label)}`,
        `Pairing code: ${plain(subject.pairingCode)}`,
        `Address: ${plain(subject.origin)}`,
        `Key fingerprint: ${plain(subject.fingerprint)}`,
        'Effect: this phone can approve and run prompts with its fingerprint, face or PIN, like clicking Approve here.',
        'Only confirm if the code on your phone matches exactly. If you did not just start this on your phone, cancel.',
        'Remove the phone any time in Settings → Mobile Setup.',
      ].join('\n'),
      buttons: ['Cancel', 'Allow this phone to approve'], defaultId: 0, cancelId: 0, noLink: true };
  }
  const enabling = subject.action === 'enable-policy';
  if (!enabling && subject.action !== 'revoke') throw new Error('Queue clicks do not require a confirmation dialog.');
  const project = enabling ? subject.record : { display_name: subject.projectName, path: subject.projectPath };
  const detail = [
    `Project: ${plain(project.display_name || subject.project)} (${plain(subject.project)})`,
    `Path: ${plain(project.path)}`,
    ...(enabling ? [
      'Change: dispatchWithoutHumanApproval from false/absent to true for this project only.',
      'Effect: allow automated callers to approve and dispatch prompts without asking first.',
      'Each automatic approval is recorded as policy automation. Turn this off in project settings to stop future automatic approvals.',
    ] : [
      `Selected receipts: ${subject.receiptIds.join(', ')}`,
      `Preview digest: ${subject.digest}`,
      'Effect: revoke selected and derived authority. Only unlaunched work returns to manual approval.',
      'Running and terminal work retains its status, history and code. No code is reverted.',
      `Current automatic dispatch policy: ${subject.currentPolicy === true ? 'enabled' : 'disabled'}`,
      ...subject.rows.map(row => `Row ${row.id} · ${plain(row.title)} · ${row.group} · ${plain(row.status)} · ${row.active ? 'revoke current authority' : 'history only'} · ${row.hash}`),
    ]),
  ].join('\n');
  return { type: 'warning', title: 'Orbit native confirmation',
    message: enabling ? 'Allow this project to run without asking first?' : 'Revoke the displayed approval graph?',
    detail, buttons: ['Cancel', enabling ? 'Enable for this project' : 'Revoke displayed authority'],
    defaultId: 0, cancelId: 0, noLink: true };
}

export function createNativeApprovalController({ getWindow, getOrigin, bootCdpState, createService, showMessageBox, executePreparedApproval, dispatchApproved, onRefresh = () => {} }) {
  // Coalesce duplicates, never discard a different accepted click. Each request
  // owns its sender context instead of sharing a modal-era global lock/context.
  const active = new Map();
  let servicePromise = null;
  return Object.freeze({
    request(event, payload) {
      const window = getWindow();
      validateNativeApprovalSender(event, window, getOrigin());
      const request = identityRequest(payload);
      const key = JSON.stringify(request);
      if (active.has(key)) return active.get(key);
      // The click already passed the focused-frame check. Later focus changes
      // cannot revoke it; navigation/frame replacement still invalidates it.
      const validateContext = () => validateNativeApprovalSender(event, window, getOrigin(), false);
      const confirmNative = async subject => {
        validateContext();
        if (['approve', 'approve-move', 'bypass', 'queue-actions'].includes(subject.action)) return true;
        const result = await showMessageBox(window, nativeApprovalDialogOptions(subject));
        validateContext();
        return result?.response === 1;
      };
      const promise = Promise.resolve().then(async () => {
        // No ambient confirmation context is retained on the shared service.
        servicePromise ||= Promise.resolve().then(() => createService(() => false));
        let service;
        try { service = await servicePromise; } catch (error) { servicePromise = null; throw error; }
        validateContext();
        const scopedService = { prepare: service.prepare, execute: operation => service.execute(operation, confirmNative) };
        const result = request.action === 'prepared-approval'
          ? await executePreparedApproval(request, scopedService, validateContext)
          : await scopedService.execute(scopedService.prepare(request));
        if (request.action === 'prepared-approval') {
          // Prepared owner returns factual API projections, never grants.
          return { refresh: true, ok: result?.ok === true, approved: result?.approved === true,
            result: result?.result || null };
        }
        if (request.action === 'queue-actions') {
          return { refresh: true, ok: result?.ok === true, error: result?.error || null,
            results: (result?.results || []).map(item => ({ action: item.action, project: item.project, rowId: item.rowId, ok: item.ok === true })),
            approved: result?.approved === true };
        }
        if (request.action === 'bypass') {
          if (result?.launched !== true) throw new Error(result?.error || 'Bypass did not launch this prompt.');
          // Factual settlement only. No operation ID or receipt crosses IPC.
          return { refresh: true, launched: true, queueRowId: request.rowIds[0] };
        }
        if (request.action === 'approve-move') return { refresh: true, ok: result?.ok === true,
          state: result?.state, error: result?.error || null };
        if (request.action === 'approve') {
          // Main owns dispatch after commit. Renderer teardown or a lost IPC
          // reply cannot strand an approval between two different requests.
          const dispatch = result?.ok === true && dispatchApproved
            ? await dispatchApproved(request.project, request.rowIds) : null;
          return { refresh: true, approved: result?.ok === true,
            project: request.project, rowIds: [...request.rowIds], dispatch };
        }
      })
        .finally(() => { active.delete(key); try { onRefresh(); } catch { /* notification is not authority */ } })
        .then(result => result || NATIVE_APPROVAL_REFRESH);
      active.set(key, promise);
      return promise;
    },
  });
}
