// src/plugins/plugin-queue.js
// Plugin → Orbit queue capability (#8050).
//
// A plugin (e.g. Reach's "Send to an agent") may put ONE kind of thing into
// Orbit's queue: a prompt for a registered project that waits for a human.
// The queue entry point is the same one orbit_queue_prompt uses; the MCP
// handler recognises the internal `pluginQueue` option (never reachable from
// an MCP client's arguments) and then:
//   - always lands the row awaiting a human (pending_review → pending_approval,
//     or pending_approval directly), whatever requireQueueApproval says;
//   - never spawns a run;
//   - stamps metadata { queuedByPlugin, requiresHumanReceipt: true } so the
//     project auto-dispatch policy (dispatchWithoutHumanApproval) can never
//     approve it on the person's behalf.
// A plugin gets no approve, cancel, edit or launch capability, and can read
// back only the safe completion projection of rows it queued itself.

import { resolveVerdict } from '../queue.js';
import completionReader from '../completion-verdict-reader.cjs';
import { PLUGIN_QUEUE_PHASES } from './plugin-queue-phase.js';
export { PLUGIN_QUEUE_PHASES } from './plugin-queue-phase.js';

/** Routing-tag lines the queue reads from the first ten lines of a prompt. */
export const PLUGIN_PROMPT_HEADER_LINES = 12;

function oneLine(value, max) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Build queue content for a plugin prompt. The fixed header carries the
 * routing tags (complexity, audit) and is padded to PLUGIN_PROMPT_HEADER_LINES
 * lines, so nothing in the plugin-supplied body can land in the first ten
 * lines where the queue reads routing tags (model:, depends_on:, coordinator:).
 */
export function buildPluginPromptContent({ projectName, pluginName, title, body, origin }) {
  validatePluginOrigin(origin);
  const header = [
    `[${oneLine(projectName, 80).replace(/[[\]]/g, '') || 'Project'}] Prompt #NEXT — ${oneLine(title, 160).replace(/\bcoordinator\s*:/gi, 'coordinator -')}`,
    'complexity: medium',
    'audit: false',
    '',
    '## Context',
    origin === undefined
      ? `Queued from the ${oneLine(pluginName, 60) || 'plugin'} panel in Orbit by the person using it.`
      : `Requested through the ${oneLine(pluginName, 60) || 'plugin'} plugin: ${origin}`,
    'Orbit holds this prompt for their approval; nothing runs until they approve it.',
    'Follow this project\'s rules files. Never send email, and never activate, resume or enroll',
    'anything that sends email: those always go through Orbit\'s approval popup.',
    '',
    '## Task',
  ];
  while (header.length < PLUGIN_PROMPT_HEADER_LINES) header.splice(header.length - 1, 0, '');
  return `${header.join('\n')}\n${String(body || '').trim()}\n`;
}

/** Interpret orbit_queue_prompt's MCP result for a plugin caller. */
export function interpretQueueResult(result, project) {
  const text = result && Array.isArray(result.content) && result.content[0] ? String(result.content[0].text || '') : '';
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (parsed && parsed.id && ['pending_review', 'pending_approval', 'pending_confirmation', 'waiting'].includes(parsed.status)) {
    return {
      queued: true,
      id: parsed.id,
      promptNumber: parsed.assignedNumber ?? null,
      status: parsed.status,
      project,
    };
  }
  if (parsed && parsed.id && !result.isError) {
    // A status outside the human-wait set would mean the safety contract broke.
    throw new Error(`Queue returned unexpected status '${parsed.status}' for a plugin prompt.`);
  }
  const message = (parsed && (parsed.message || parsed.error)) || text.replace(/^Error:\s*/, '') || 'The queue refused the prompt.';
  throw new Error(message);
}

function metadata(row) {
  if (typeof row?.metadata === 'string') { try { return JSON.parse(row.metadata) || {}; } catch { return {}; } }
  return row?.metadata || {};
}

/** A bounded, ownership-checked walk. Cycles and dangling links stop safely. */
export function pluginQueuedPromptHead(getById, pluginId, row) {
  const seen = new Set([row.id]);
  for (let hop = 0; hop < 20; hop++) {
    const nextId = Number(row.replaced_by_queue_id);
    if (!Number.isSafeInteger(nextId) || nextId <= 0 || seen.has(nextId)) break;
    const next = getById(nextId, { decorateDispatch: false });
    if (!next || metadata(next).queuedByPlugin !== pluginId) break;
    seen.add(nextId);
    row = next;
  }
  return row;
}

/** Explicit allowlist: never return the row, prompt content, or run resources. */
export function readPluginQueuedPrompt(getById, pluginId, id) {
  const rowId = Number(id);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return null;
  const row = getById(rowId, { decorateDispatch: false });
  if (!row) return null;
  const meta = metadata(row);
  if (meta.queuedByPlugin !== pluginId) return null;
  return projectPluginQueuedPrompt(row, pluginQueuedPromptHead(getById, pluginId, row).id);
}

function projectPluginQueuedPrompt(row, headQueueId) {
  const meta = metadata(row);
  const phase = Object.hasOwn(PLUGIN_QUEUE_PHASES, row.status) ? PLUGIN_QUEUE_PHASES[row.status] : null;
  if (!phase) throw new Error(`Queue status '${row.status}' has no plugin phase.`);
  const verdict = resolveVerdict(row);
  const completion = completionReader.completionVerdictForRow(row);
  const summary = typeof row.report_summary === 'string' ? row.report_summary : '';
  return {
    readbackVersion: 2,
    id: row.id,
    project: row.project,
    promptNumber: row.prompt_number ?? null,
    status: row.status,
    phase,
    verdict,
    deliveryStatus: completion.deliveryStatus,
    implementationCompleteness: completion.implementationCompleteness,
    verificationStatus: completion.verificationStatus,
    commitHash: row.commit_verified_hash ?? null,
    integratedCommitHash: row.integrated_commit_hash ?? null,
    pushConfirmedAt: row.push_confirmed_at ?? null,
    pushRef: row.push_ref ?? null,
    pushRemote: row.push_remote ?? null,
    createdAt: row.created_at ?? null,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    reportSummary: summary.slice(0, 4000),
    reportSummaryTruncated: summary.length > 4000,
    externalRef: meta.pluginExternalRef ?? null,
    retryOfQueueId: row.retry_of_queue_id ?? null,
    replacedByQueueId: row.replaced_by_queue_id ?? null,
    rootQueueRowId: row.root_queue_row_id ?? row.id,
    headQueueId,
  };
}

export function validatePluginExternalRef(ref) {
  if (ref !== undefined && (typeof ref !== 'string' || ref.length > 128 || !/^[A-Za-z0-9:_-]+$/.test(ref))) {
    throw new Error('externalRef must be 1–128 characters using only letters, numbers, colon, underscore or hyphen.');
  }
}

export function validatePluginOrigin(origin) {
  if (origin !== undefined && (typeof origin !== 'string' || origin.length > 120 || /[\r\n\u2028\u2029]/.test(origin))) {
    throw new Error('origin must be one line of at most 120 characters.');
  }
}

/** Host-only queue adapter. Coalesce concurrent crash-recovery requests too. */
export function createPluginQueueService({ getById, findByExternalRef, enqueue }) {
  const inFlight = new Map();
  function find(pluginId, ref, project = null) {
    validatePluginExternalRef(ref);
    if (ref === undefined) throw new Error('externalRef is required.');
    const match = findByExternalRef(pluginId, ref, project);
    const row = match && getById(match.id, { decorateDispatch: false });
    if (!row || metadata(row).queuedByPlugin !== pluginId) return null;
    const head = pluginQueuedPromptHead(getById, pluginId, row);
    return projectPluginQueuedPrompt(head, head.id);
  }
  async function queue(request) {
    validatePluginExternalRef(request.externalRef);
    validatePluginOrigin(request.origin);
    if (request.externalRef === undefined) return enqueue(request);
    const key = JSON.stringify([request.pluginId, request.externalRef]);
    if (inFlight.has(key)) {
      await inFlight.get(key);
      const head = find(request.pluginId, request.externalRef);
      if (!head) throw new Error('Queued prompt could not be read back. Retry using the same externalRef.');
      return { ...head, queued: true, deduplicated: true };
    }
    const existing = find(request.pluginId, request.externalRef);
    if (existing) return { ...existing, queued: true, deduplicated: true };
    const pending = Promise.resolve().then(() => enqueue(request));
    inFlight.set(key, pending);
    try { return await pending; } finally { inFlight.delete(key); }
  }
  return { queuePluginPrompt: queue, findPluginQueuedPromptByExternalRef: find };
}

/** True when a queue row's metadata demands a fresh human approval receipt. */
export function metadataRequiresHumanReceipt(metadata) {
  let meta = metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { return false; } }
  return !!(meta && typeof meta === 'object' && meta.requiresHumanReceipt === true);
}
