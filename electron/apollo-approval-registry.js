/**
 * Apollo destructive command approval IPC contract.
 *
 * Event: apollo:approval-request
 * Direction: main -> Apollo renderer
 * Payload: { requestId, type, command (display only), description, consequence, risk, project, cwd, conversationId, turnId, expiresAt }
 *
 * Event: apollo:approval-response
 * Direction: Apollo renderer -> main
 * Payload: { requestId, decision: 'approve' | 'cancel' }
 * NOTE: renderer may only send requestId + decision. Command text from renderer is NEVER used for execution.
 *
 * Event: apollo:approval-status
 * Direction: main -> Apollo renderer
 * Payload: { requestId, status: 'pending'|'approved'|'running'|'done'|'failed'|'cancelled'|'expired', message?, stdoutPreview?, stderrPreview? }
 *
 * orbit_exec_shell approval result shapes reserved for B3:
 * cancelled result: { ok: false, cancelled: true, reason: 'user_cancelled' }
 * timeout result: { ok: false, timedOut: true, reason: 'approval_timeout' }
 * stale state result: { ok: false, staleState: true, reason: 'git_state_changed' }
 * not-approved result: { ok: false, timedOut: true, reason: 'approval_not_approved' }
 *
 * Delivery contract (#7687):
 * - A request that cannot be delivered (transport throws or reports false)
 *   rejects with { timedOut: true, reason: 'renderer_closed' } after removing
 *   its record; a command is never executed without approval.
 * - Expiry and cancellation settle the waiter and remove the record even when
 *   status delivery throws. Status delivery is best-effort and never throws.
 * - An approval response that arrives after expiry, cancellation, or execution
 *   finds no pending record and is harmless.
 */

import { spawnSync } from '../src/managed-child-process.js';
import { randomUUID } from 'node:crypto';

const APPROVAL_TTL_MS = 5 * 60 * 1000;
const APPROVAL_CLEANUP_MS = 60 * 1000;

// Map<requestId, ApprovalRecord>
const pendingApprovals = new Map();

let _approvalCleanupInterval = null;

/**
 * Deliver a status event. Status delivery is a notification, never the
 * authority for settlement: a transport that throws must not be able to keep
 * the record or its waiter alive, so this returns false instead of throwing.
 */
function sendApprovalStatus(targetWindow, payload) {
  try {
    if (targetWindow && typeof targetWindow.sendApprovalStatus === 'function') {
      return targetWindow.sendApprovalStatus(payload) !== false;
    }
    if (!targetWindow || targetWindow.isDestroyed()) return false;
    if (!targetWindow.webContents || targetWindow.webContents.isDestroyed()) return false;
    targetWindow.webContents.send('apollo:approval-status', payload);
    return true;
  } catch {
    return false;
  }
}

function _sendApprovalRequest(targetWindow, record) {
  const payload = {
    requestId: record.requestId,
    type: 'apollo-approval-request',
    command: record.command,
    description: record.description,
    consequence: record.consequence,
    risk: record.risk,
    project: record.project,
    cwd: record.cwd,
    conversationId: record.conversationId,
    turnId: record.turnId,
    expiresAt: record.expiresAt,
  };
  if (targetWindow && typeof targetWindow.sendApprovalRequest === 'function') {
    return targetWindow.sendApprovalRequest(payload) !== false;
  }
  if (!targetWindow || targetWindow.isDestroyed()) return false;
  if (!targetWindow.webContents || targetWindow.webContents.isDestroyed()) return false;
  targetWindow.webContents.send('apollo:approval-request', payload);
  return true;
}

function classifyApprovalMetadata(command) {
  const raw = String(command || '');
  if (/git stash drop/.test(raw)) return {
    risk: 'high',
    description: 'Drop a git stash entry',
    consequence: 'Permanently deletes the stash. Cannot be undone.',
  };
  if (/git stash pop/.test(raw)) return {
    risk: 'medium',
    description: 'Apply and remove a git stash entry',
    consequence: 'Applies changes to working directory and removes the stash.',
  };
  if (/git stash apply/.test(raw)) return {
    risk: 'low',
    description: 'Apply a git stash entry (stash kept)',
    consequence: 'Applies changes to working directory. Stash is preserved.',
  };
  return {
    risk: 'medium',
    description: 'Run a destructive shell command',
    consequence: 'This action may not be reversible.',
  };
}

function captureGitStashFingerprint(command, cwd) {
  if (!/git stash (drop|pop|apply)/.test(String(command || ''))) return undefined;
  if (!cwd) return undefined;
  try {
    const result = spawnSync('git', ['-C', String(cwd), 'stash', 'list', '--format=%H %s'], {
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return undefined;
    return String(result.stdout || '')
      .trim();
  } catch {
    return undefined;
  }
}

function buildApolloApprovalRecord({
  command,
  cwd,
  project,
  conversationId,
  turnId,
} = {}) {
  const createdAt = Date.now();
  const metadata = classifyApprovalMetadata(command);
  const record = {
    requestId: randomUUID(),
    command: String(command || ''),
    cwd: String(cwd || ''),
    project: String(project || ''),
    conversationId: String(conversationId || ''),
    turnId: String(turnId || ''),
    risk: metadata.risk,
    description: metadata.description,
    consequence: metadata.consequence,
    createdAt,
    expiresAt: createdAt + APPROVAL_TTL_MS,
    status: 'pending',
    resolve: null,
    reject: null,
  };
  const gitFingerprint = captureGitStashFingerprint(record.command, record.cwd);
  if (gitFingerprint !== undefined) record.gitFingerprint = gitFingerprint;
  return record;
}

function _expireRecord(requestId, record, targetWindow) {
  if (!record || record.status !== 'pending') return false;
  record.status = 'expired';
  // Expiry is decided here, not by the renderer. Delivery is best-effort and
  // must never prevent the waiter from being settled or the record removed.
  sendApprovalStatus(targetWindow, {
    requestId,
    status: 'expired',
    message: 'Approval timed out - ask Apollo to try again.',
  });
  try {
    if (typeof record.reject === 'function') {
      record.reject({ timedOut: true, reason: 'approval_timeout' });
    }
  } finally {
    pendingApprovals.delete(requestId);
  }
  return true;
}

function startApolloApprovalCleanup(getApolloWindow) {
  if (_approvalCleanupInterval) return;
  _approvalCleanupInterval = setInterval(() => {
    const now = Date.now();
    const targetWindow = typeof getApolloWindow === 'function' ? getApolloWindow() : null;
    for (const [requestId, record] of pendingApprovals) {
      if (record.status === 'pending' && record.expiresAt <= now) {
        _expireRecord(requestId, record, targetWindow);
      }
    }
  }, APPROVAL_CLEANUP_MS);
  if (typeof _approvalCleanupInterval.unref === 'function') _approvalCleanupInterval.unref();
}

async function requestApolloApproval(record, targetWindow) {
  if (!record || typeof record !== 'object') {
    throw new Error('Approval record is required.');
  }

  const metadata = classifyApprovalMetadata(record.command);
  record.requestId = record.requestId || randomUUID();
  record.risk = metadata.risk;
  record.description = metadata.description;
  record.consequence = metadata.consequence;
  record.createdAt = Number.isFinite(record.createdAt) ? record.createdAt : Date.now();
  record.expiresAt = Number.isFinite(record.expiresAt) ? record.expiresAt : record.createdAt + APPROVAL_TTL_MS;
  record.status = 'pending';
  const gitFingerprint = captureGitStashFingerprint(record.command, record.cwd);
  if (gitFingerprint !== undefined) record.gitFingerprint = gitFingerprint;

  return await new Promise((resolve, reject) => {
    record.resolve = resolve;
    record.reject = reject;
    pendingApprovals.set(record.requestId, record);

    // A transport that throws is a delivery failure, exactly like one that
    // reports false. In both cases the record is removed before the promise
    // rejects so nothing can approve - or execute - an unseen request.
    let sent = false;
    try {
      sent = _sendApprovalRequest(targetWindow, record);
    } catch {
      sent = false;
    }
    if (!sent) {
      pendingApprovals.delete(record.requestId);
      reject({ timedOut: true, reason: 'renderer_closed' });
      return;
    }

    const timeout = setTimeout(() => {
      _expireRecord(record.requestId, record, targetWindow);
    }, Math.max(0, record.expiresAt - record.createdAt));
    if (typeof timeout.unref === 'function') timeout.unref();
  });
}

function registerApolloApprovalResponseHandler(ipcMain, getApolloWindow) {
  ipcMain.on('apollo:approval-response', (event, payload = {}) => {
    const targetWindow = typeof getApolloWindow === 'function' ? getApolloWindow() : null;
    if (!targetWindow || targetWindow.isDestroyed()) return;
    if (event.sender !== targetWindow.webContents) return;

    settleApolloApprovalResponse(payload, targetWindow);
  });
}

function settleApolloApprovalResponse(payload = {}, targetWindow = null) {
  const requestId = String(payload.requestId || '');
  const decision = payload.decision === 'approve' ? 'approve' : 'cancel';
  const record = pendingApprovals.get(requestId);
  if (!record || record.status !== 'pending') return false;
  // The timeout callback and periodic cleanup are scheduling aids, not the
  // authority for expiry. A response that races either callback must still be
  // rejected once the signed request's deadline has passed.
  if (record.expiresAt <= Date.now()) {
    _expireRecord(requestId, record, targetWindow);
    return false;
  }

  if (decision === 'approve') {
    record.status = 'approved';
    if (typeof record.resolve === 'function') record.resolve(record);
    return true;
  }

  record.status = 'cancelled';
  // The cancellation is already decided; a throwing status transport must not
  // leave the waiter unsettled or the record stranded.
  sendApprovalStatus(targetWindow, {
    requestId,
    status: 'cancelled',
    message: 'Command cancelled.',
  });
  try {
    if (typeof record.reject === 'function') {
      record.reject({ cancelled: true, reason: 'user_cancelled' });
    }
  } finally {
    pendingApprovals.delete(requestId);
  }
  return true;
}

function rejectPendingApolloApprovals(reason = 'renderer_closed') {
  for (const [requestId, record] of pendingApprovals) {
    try {
      if (record.status === 'pending' || record.status === 'approved') {
        if (typeof record.reject === 'function') {
          record.reject({ timedOut: true, reason });
        }
      }
    } catch {
      // A settle callback that throws must not strand the remaining records.
    }
    pendingApprovals.delete(requestId);
  }
}

export {
  APPROVAL_TTL_MS,
  pendingApprovals,
  buildApolloApprovalRecord,
  captureGitStashFingerprint,
  classifyApprovalMetadata,
  rejectPendingApolloApprovals,
  registerApolloApprovalResponseHandler,
  requestApolloApproval,
  sendApprovalStatus,
  settleApolloApprovalResponse,
  startApolloApprovalCleanup,
};
