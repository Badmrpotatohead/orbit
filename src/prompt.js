import { retiredProvisionalNumberOverrideError } from './prompt-number-options.js';
import { validatePromptHeader } from './prompt-contract.js';
// ============================================================
// Orbit — Prompt Queuing
// ============================================================
// Inserts a prompt into the SQLite queue (queue.db).
// The server dequeues and executes prompts automatically.

import { assignAndEnqueue, getDb, parseDependsOn, waitForPromptNumberBlockForAllocation } from './queue.js';
import {
  applyPromptNumberToContent,
  parsePromptNumberFromContent,
} from './prompt-numbering.js';

function isPromptLabelTaken(projectSlug, label) {
  const rawLabel = String(label || '').toLowerCase();
  if (!rawLabel) return false;
  try {
    const row = getDb().prepare(
      `SELECT id FROM prompts WHERE project = ? AND lower(prompt_number) = ? LIMIT 1`,
    ).get(projectSlug, rawLabel);
    if (row) return 'queue_history';
  } catch { /* queue not initialized */ }
  return false;
}

function queuePromptWithProjectSequence(projectSlug, content, appConfig, status, model, metadata, options = {}) {
  const submittedMatch = String(content || '').match(/(\bPrompt\s*#)(\d+[a-z]*|NEXT|next)/i);
  const submittedAs = submittedMatch ? submittedMatch[2] : null;
  const submittedLabel = submittedAs ? String(submittedAs).toLowerCase() : null;
  const submittedInt = submittedLabel && /^\d+$/.test(submittedLabel) ? parseInt(submittedLabel, 10) : null;
  const submittedSuffix = submittedLabel && /^\d+[a-z]+$/.test(submittedLabel) ? submittedLabel : null;
  let collisionSource = null;

  if (submittedSuffix) {
    collisionSource = isPromptLabelTaken(projectSlug, submittedSuffix);
  } else if (submittedInt) {
    collisionSource = isPromptLabelTaken(projectSlug, String(submittedInt));
  }

  return assignAndEnqueue(projectSlug, content.trim(), {
    ...(metadata || {}),
    ...(submittedAs ? { submittedAs } : {}),
    ...(collisionSource ? { collisionSource } : {}),
  }, status, model, {
    applyPromptNumber: options.applyPromptNumber || applyPromptNumberToContent,
    requestedNumber: submittedSuffix,
    explicitSuffixed: !!submittedSuffix,
    allowCollisionSuffix: !!(submittedSuffix || collisionSource),
    promptNumberAssignment: options.promptNumberAssignment,
    ...(Object.prototype.hasOwnProperty.call(options, 'expectedOutcome') ? { expectedOutcome: options.expectedOutcome } : {}),
    ...(Object.prototype.hasOwnProperty.call(options, 'expected_outcome') ? { expected_outcome: options.expected_outcome } : {}),
    ...(Object.prototype.hasOwnProperty.call(options, 'outcomePaths') ? { outcomePaths: options.outcomePaths } : {}),
    ...(Object.prototype.hasOwnProperty.call(options, 'outcome_paths') ? { outcome_paths: options.outcome_paths } : {}),
  });
}

/**
 * Queue a prompt for execution.
 *
 * @param {string} projectSlug
 * @param {string} content — the prompt text to queue
 * @param {object} appConfig — { projects }
 * @param {string} status — initial status ('pending' or 'pending_approval')
 * @returns {Promise<{ success: boolean, project: string, id?: number, error?: string }>}
 */
export async function queuePrompt(projectSlug, content, appConfig, status = 'pending', model = null, metadata = null, options = {}) {
  const retiredOverride = retiredProvisionalNumberOverrideError(options);
  if (retiredOverride) return { ...retiredOverride, project: projectSlug, id: null };
  const project = appConfig.projects?.[projectSlug];
  if (!project) {
    return {
      success: false,
      project: projectSlug,
      id: null,
      error: `Project '${projectSlug}' not found.`,
    };
  }

  if (!content || !content.trim()) {
    return {
      success: false,
      project: projectSlug,
      id: null,
      error: 'Prompt content cannot be empty.',
    };
  }

  const header = validatePromptHeader(content);
  if (!header.valid) return { success: false, project: projectSlug, id: null, code: 'INVALID_PROMPT_HEADER', error: header.error };

  try {
    parseDependsOn(content);
    const promptNumberAssignment = await waitForPromptNumberBlockForAllocation(projectSlug);
    const result = queuePromptWithProjectSequence(
      projectSlug,
      content,
      appConfig,
      status,
      model,
      metadata,
      { ...options, promptNumberAssignment },
    );
    return {
      success: true,
      project: projectSlug,
      id: result.id,
      status: result.status || status,
      model: model || null,
      assignedNumber: result.promptNumber,
      content: result.content,
      expectedOutcome: result.expectedOutcome,
      expectedOutcomeSource: result.expectedOutcomeSource,
      outcomeSummary: result.outcomeSummary,
      dependencyPlacement: result.dependencyPlacement || null,
      numberAllocationEmergency: result.numberAllocationEmergency === true,
      numberAllocationProvisional: result.numberAllocationProvisional === true,
      numberAllocationWarning: result.numberAllocationWarning || null,
      numberReconciliationRequired: result.numberReconciliationRequired === true,
    };
  } catch (err) {
    return {
      success: false,
      project: projectSlug,
      id: null,
      code: err.code || null,
      error: err.message,
    };
  }
}
