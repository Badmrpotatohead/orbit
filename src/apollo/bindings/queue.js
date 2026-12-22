import { retiredProvisionalNumberOverrideError } from '../../prompt-number-options.js';
import { validatePromptHeader } from '../../prompt-contract.js';
// ============================================================
// Orbit — Apollo Queue Bindings (Phase 2b-1)
// ============================================================
// Three queue-tier bindings: queuePrompt, cancelPrompt, approvePrompt.
// Each returns a ServiceResult envelope. No server.js integration.
// Underlying helpers from queue.js are wrapped, not reimplemented.

import { ok, failedRecoverable, failedTerminal } from '../envelope.js';
import { assertAllBindingsDeclared } from '../registry.js';
import { withAudit } from '../audit-wrapper.js';
import { resolveApprovalPolicy } from '../../approval-actor-policy.js';
import { loadConfig } from '../../config.js';
import { isAgentSessionOriginRow } from '../../dispatch-approval-authority.js';
import {
  assignAndEnqueue,
  getDb,
  getById as queueGetById,
  updateStatus as queueUpdateStatus,
  approvePrompt as queueApprovePrompt,
  cancelCoordinatorCascade,
  parseDependsOn,
  waitForPromptNumberBlockForAllocation,
} from '../../queue.js';

assertAllBindingsDeclared(['orbit.queuePrompt', 'orbit.cancelPrompt', 'orbit.approvePrompt']);

const CANCELLABLE_STATUSES = new Set(['pending', 'pending_approval', 'staged', 'staged-approved', 'waiting']);
const TEST_MODE_QUEUE_STATUS = process.env.ORBIT_TEST_MODE === '1' ? 'pending' : 'pending_approval';

// ── Internal default helpers (injectable via config._helpers for tests) ──

async function _defaultQueueEnqueue(projectSlug, content) {
  parseDependsOn(content);
  const promptNumberAssignment = await waitForPromptNumberBlockForAllocation(projectSlug);
  const result = assignAndEnqueue(projectSlug, content, null, TEST_MODE_QUEUE_STATUS, null, {
    promptNumberAssignment,
  });
  return {
    queued: true,
    id: Number(result.id),
    assignedNumber: result.promptNumber,
    status: TEST_MODE_QUEUE_STATUS,
    numberAllocationProvisional: result.numberAllocationProvisional === true,
    numberAllocationWarning: result.numberAllocationWarning || null,
    numberReconciliationRequired: result.numberReconciliationRequired === true,
  };
}

function _kickOffPreflight(config, queueRowId, projectSlug, content) {
  const kickOff = config._helpers?.kickOffMemtracePreflight;
  if (typeof kickOff !== 'function') return;
  try {
    kickOff(queueRowId, projectSlug, content);
  } catch {
    // Preflight is advisory; queue insertion must still succeed if kickoff wiring fails.
  }
}

function _defaultCancelHelper(promptId) {
  const entry = queueGetById(promptId);
  if (!entry) return { cancelled: false, reason: `Queue entry #${promptId} not found` };
  if (!CANCELLABLE_STATUSES.has(entry.status)) {
    return { cancelled: false, reason: `Entry #${promptId} is '${entry.status}', cannot cancel`, entryStatus: entry.status };
  }
  if (entry.coordinator_id && /^COORDINATOR EXECUTION:/i.test(String(entry.content || '').trim())) {
    cancelCoordinatorCascade(entry.coordinator_id, {
      reason: 'Coordinator parent cancelled via Apollo binding',
      source: 'apollo-binding:cancelPrompt',
    });
  }
  queueUpdateStatus(promptId, 'cancelled', 'Cancelled via Apollo binding');
  return { cancelled: true };
}

function _defaultApproveHelper(promptId) {
  const result = queueApprovePrompt(promptId, { actor: 'apollo', surface: 'apollo' });
  if (!result.ok) return { approved: false, reason: result.error };
  return { approved: true };
}

// ── orbit.queuePrompt ─────────────────────────────────────────────────────

function stripOuterCodeFence(text) {
  if (typeof text !== 'string') return text;
  let trimmed = text.trim();
  
  // Check if it starts and ends with code fences
  const startMatch = trimmed.match(/^(?:```(?:\w*)?|~~~)\r?\n/);
  const endMatch = trimmed.match(/\r?\n(?:```|~~~)$/);
  
  if (startMatch && endMatch) {
    const contentStart = startMatch[0].length;
    const contentEnd = trimmed.length - endMatch[0].length;
    return trimmed.slice(contentStart, contentEnd).trim();
  }
  
  return text;
}

export const queuePrompt = withAudit('orbit.queuePrompt', async function queuePrompt(config, params, ctx = {}) {
  const retiredOverride = retiredProvisionalNumberOverrideError(params ?? {});
  if (retiredOverride) return { ...failedRecoverable(retiredOverride.error, retiredOverride.error), code: retiredOverride.code };
  let { projectSlug, content } = params ?? {};

  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('projectSlug required', 'Cannot queue prompt: no project specified');
  }
  if (!content || typeof content !== 'string' || !content.trim()) {
    return failedRecoverable('content required', 'Cannot queue prompt: content is empty');
  }

  content = stripOuterCodeFence(content);
  const header = validatePromptHeader(content);
  if (!header.valid) return failedRecoverable(header.error, header.error);

  const _helper = config._helpers?.queueEnqueue ?? _defaultQueueEnqueue;

  try {
    const result = await _helper(projectSlug, content);
    if (!result.queued) {
      return failedRecoverable(
        result.message ?? 'Queue operation failed',
        'Could not queue prompt',
      );
    }
    _kickOffPreflight(config, result.id, projectSlug, content);
    const assignedNum = result.assignedNumber ?? null;
    return ok(
      {
        promptId: result.id,
        assignedNumber: assignedNum,
        status: result.status || TEST_MODE_QUEUE_STATUS,
        numberAllocationProvisional: result.numberAllocationProvisional === true,
        numberAllocationWarning: result.numberAllocationWarning || null,
        numberReconciliationRequired: result.numberReconciliationRequired === true,
      },
      assignedNum
        ? `Queued prompt #${assignedNum} for ${projectSlug}`
        : `Queued prompt for ${projectSlug}`,
    );
  } catch (err) {
    return failedTerminal(err.message, `Failed to queue prompt for ${projectSlug}`);
  }
});

// ── orbit.cancelPrompt ────────────────────────────────────────────────────

export const cancelPrompt = withAudit('orbit.cancelPrompt', async function cancelPrompt(config, params, ctx = {}) {
  const { projectSlug, promptId } = params ?? {};

  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('projectSlug required', 'Cannot cancel prompt: no project specified');
  }
  if (promptId == null || promptId === '') {
    return failedRecoverable('promptId required', 'Cannot cancel prompt: no promptId specified');
  }

  const id = Number(promptId);
  if (!Number.isFinite(id) || id <= 0) {
    return failedRecoverable('promptId must be a positive number', 'Cannot cancel prompt: invalid promptId');
  }

  const _helper = config._helpers?.cancelPrompt ?? _defaultCancelHelper;

  try {
    const result = _helper(id);
    if (!result.cancelled) {
      const statusNote = result.entryStatus ? ` it has status '${result.entryStatus}'` : ` ${result.reason ?? 'unknown reason'}`;
      return failedRecoverable(
        result.reason ?? `Cannot cancel prompt #${id}`,
        `Cannot cancel #${id} —${statusNote}`,
      );
    }
    return ok({ cancelled: true, promptId: id }, `Cancelled prompt #${id}`);
  } catch (err) {
    return failedTerminal(err.message, `Failed to cancel prompt #${id}`);
  }
});

// ── orbit.approvePrompt ───────────────────────────────────────────────────

export const approvePrompt = withAudit('orbit.approvePrompt', async function approvePrompt(config, params, ctx = {}) {
  const { projectSlug, promptId } = params ?? {};

  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('projectSlug required', 'Cannot approve prompt: no project specified');
  }
  if (promptId == null || promptId === '') {
    return failedRecoverable('promptId required', 'Cannot approve prompt: no promptId specified');
  }

  const id = Number(promptId);
  if (!Number.isFinite(id) || id <= 0) {
    return failedRecoverable('promptId must be a positive number', 'Cannot approve prompt: invalid promptId');
  }

  const _helper = config._helpers?.approvePrompt ?? _defaultApproveHelper;
  const actorGate = resolveApprovalPolicy({ project: projectSlug,
    projectConfig: loadConfig().projects?.[projectSlug], headers: { 'x-orbit-actor': 'apollo' } });
  if (!actorGate.allowed) return { ...failedRecoverable(actorGate.code, actorGate.reason),
    code: actorGate.code, statusCode: 403 };
  const row = queueGetById(id);
  if (!row || row.project !== projectSlug) return failedRecoverable('queue_project_mismatch', 'Prompt does not belong to this project.');
  if (isAgentSessionOriginRow(getDb(), id)) return { ...failedRecoverable('automated_approval_not_permitted',
    'Agent Session prompts require fresh native confirmation.'), code: 'automated_approval_not_permitted', statusCode: 403 };

  try {
    const result = _helper(id);
    if (!result.approved) {
      return failedRecoverable(
        result.reason ?? `Cannot approve prompt #${id}`,
        `Cannot approve #${id} — ${result.reason ?? 'not approvable'}`,
      );
    }
    return ok({ approved: true, promptId: id }, `Approved prompt #${id}`);
  } catch (err) {
    return failedTerminal(err.message, `Failed to approve prompt #${id}`);
  }
});
