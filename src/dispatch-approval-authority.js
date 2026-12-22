// Dispatch approval authority (#6511).
//
// SCOPE HONESTY — this is a dispatch-authority inversion, not a security
// boundary. The queue is a SQLite file; any process running as this user can
// write it. resolveDispatchApproval / approveQueueRow prevent accidental and
// convenience bypass and give every dispatch reviewable provenance. They are
// not tamper-proof against a determined same-user local writer. Do not
// describe this as "secure approval", "verified", or "tamper-proof".
//
// After this inversion: approval receipt → dispatch eligibility → queue status.
// Status answers "where is this row in execution". A receipt answers "was this
// exact work authorized to execute". status='pending' alone is never sufficient.

import { createHash, randomUUID } from 'node:crypto';
import { swarmQueueCapabilityContext, hasSwarmQueueReceipt } from './swarm-queue-authority.js';
import { nativeCapabilityContext, hasNativeReceiptOperation, ensureNativeOperationSchema, validateNativeDependencyReceipt } from './native-approval-authority.js';
import { readBootCdpState } from './remote-debugging.js';
import { relayMoveApprovalContext, hasRelayMoveReceiptProvenance, sameSenderReceipt } from './relay-move-approval.js';
import { getLiveProjectEntry } from './utils/projects-config.js';
import { parseCoordinatorPrompt } from './coordinator-prompt-parser.js';
import { securityApprovalRefusal } from './security/approval.js';
import { parsePromptNumberLabel, relabelPromptTitle } from './prompt-numbering.js';
import { isOrbitAuditFalseHeaderInsertion } from './prompt-contract.js';
import { metadataRequiresHumanReceipt } from './plugins/plugin-queue.js';
import {
  ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID,
  recordPromptNumberLabelWithDb,
} from './prompt-number-block-leases.js';

const approvalBootCdpState = readBootCdpState();


export const DISPATCH_APPROVAL_AUTHORITIES = Object.freeze([
  'human_approved',
  'policy_auto_approved',
  'legacy_unverified',
  'missing',
  'stale',
  'invalid',
]);

export const APPROVAL_EVENT_TYPES = Object.freeze([
  'approved',
  'auto_approved_by_policy',
  'revoked',
  'superseded',
]);

export const APPROVAL_SURFACES = Object.freeze([
  'swarm',
  'native',
  'dashboard',
  'security',
  'mobile',
  'mcp',
  'apollo',
  'cli',
  'approve_all',
  'review_approve',
  'coordinator_delegate',
  'ship',
  'policy_claim',
  'test_fixture',
  // #7838 — a prompt moved here from another node carries that node's approval.
  'relay_move',
]);

export const APPROVAL_SURFACE_SET = new Set(APPROVAL_SURFACES);

export const DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING = 'dispatchWithoutHumanApproval';
export const APPROVAL_POLICY_VERSION_CURRENT = 1;
export const GRANDFATHER_REQUIREMENT = 'grandfathered_pre_receipt';
export const LEGACY_UNVERIFIED_REQUIREMENT = 'legacy_unverified';

export const DISPATCH_ELIGIBILITY_REASONS = Object.freeze({
  missing: 'approval_receipt_missing',
  stale: 'approval_receipt_stale',
  invalid: 'approval_receipt_invalid',
  legacyUnverified: 'approval_legacy_unverified',
});

export const HELD_APPROVAL_COPY = 'Approval needed. This prompt is ready, but Orbit has no approval record for it. Review it before it runs.';

export const APPROVE_AND_RUN_LABEL = 'Approve & run';
export const DISPATCH_WITHOUT_HUMAN_APPROVAL_LABEL = 'Allow this project to run prompts without asking first. Orbit will record each automatic approval. This applies only to this project.';
export const DISPATCH_WITHOUT_HUMAN_APPROVAL_SUBLABEL = 'Advanced setting. Off by default.';

const CLAIMABLE_FOR_POLICY = new Set(['pending', 'queued', 'retrying']);
const APPROVABLE_STATUSES = new Set(['pending_approval', 'pending_review', 'pending', 'queued', 'retrying']);
const TERMINAL_RECEIPT_EVENTS = new Set(['revoked', 'superseded']);

function text(value) {
  return value == null ? '' : String(value);
}

function parseMetadata(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function stableJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function complexityFromContent(content) {
  return String(content || '').match(/^complexity\s*:\s*(\w+)/im)?.[1]?.toLowerCase() || null;
}

function normalizeAttachments(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item) => {
    if (item == null) return null;
    if (typeof item === 'string') return item;
    if (typeof item === 'object') {
      return {
        name: text(item.name || item.filename || item.path || ''),
        hash: text(item.hash || item.sha256 || item.digest || ''),
        size: item.size == null ? null : Number(item.size),
      };
    }
    return String(item);
  }).filter((item) => item != null);
}

function inferApprovalRunner(model, provider = null) {
  const family = String(provider || '').toLowerCase() || (() => {
    const value = String(model || '').toLowerCase();
    if (value.startsWith('gpt-') || value.startsWith('openai/') || /^o[34]/.test(value)) return 'openai';
    if (value.startsWith('claude-') || value.startsWith('anthropic/')) return 'anthropic';
    if (value.startsWith('gemini') || value.startsWith('google/')) return 'google';
    if (value.startsWith('deepseek')) return 'deepseek';
    if (value.startsWith('grok-') || value.startsWith('xai/')) return 'xai';
    if (value.startsWith('minimax')) return 'minimax';
    return '';
  })();
  return ({ openai: 'codex', anthropic: 'claude', google: 'antigravity', deepseek: 'deepseek', xai: 'grok', minimax: 'minimax' })[family]
    || 'claude';
}

export function providerForApprovalScope(row) {
  const metadata = parseMetadata(row);
  const explicit = text(metadata.resolvedProvider || metadata.provider).trim().toLowerCase();
  if (explicit) return explicit;
  const model = text(row?.model || metadata.resolvedModel || metadata.model).trim().toLowerCase();
  if (model.startsWith('gpt-') || model.startsWith('openai/') || /^o[34]/.test(model)) return 'openai';
  if (model.startsWith('claude-') || model.startsWith('anthropic/')) return 'anthropic';
  if (model.startsWith('gemini') || model.startsWith('google/')) return 'google';
  if (model.startsWith('deepseek')) return 'deepseek';
  if (model.startsWith('grok-') || model.startsWith('xai/')) return 'xai';
  if (model.startsWith('minimax')) return 'minimax';
  return null;
}

function parseCoordinatorLineage(receipt) {
  let lineage = receipt?.coordinator_lineage;
  if (typeof lineage === 'string') {
    try { lineage = JSON.parse(lineage); } catch { lineage = null; }
  }
  return lineage && typeof lineage === 'object' ? lineage : null;
}

function isFallbackDelegation(parentRow, childRow) {
  return Number(childRow?.fallback_from || 0) > 0
    && Number(childRow.fallback_from) === Number(parentRow?.id);
}

function fallbackExceedsParentReceiptScope(parentRow, childRow, parentReceipt) {
  const lineage = parseCoordinatorLineage(parentReceipt);
  const parentProvider = text(lineage?.fallbackProviderScope?.provider || providerForApprovalScope(parentRow)).trim().toLowerCase();
  const childProvider = text(providerForApprovalScope(childRow)).trim().toLowerCase();
  return Number(childRow?.is_fallback) !== 1
    || text(childRow?.content) !== text(parentRow?.content)
    || !parentProvider || !childProvider || parentProvider !== childProvider;
}

export function approvalSubjectPayload(row) {
  const metadata = parseMetadata(row);
  // CHRIS'S RULING (8/21, overturning the same-day merge resolution): "if I
  // approved it, I approved it." An approval covers the PROMPT the operator
  // reviewed — content, project, outcome, complexity, attachments. Model and
  // runner are launch-time routing facts: spawn preparation restamps them
  // (classifier, fallback-model retries), and binding them to the approval
  // bounced already-approved prompts back to pending_approval. They are
  // excluded here (#6538's exclusion, kept by ruling), while the
  // settle-and-surface machinery below still turns any change to the fields
  // that DO define the approved subject into a named, actionable decision.
  return {
    content: text(row?.content),
    project: text(row?.project),
    expectedOutcome: text(row?.expected_outcome || 'commit'),
    outcomePaths: text(row?.outcome_paths || '[]'),
    dependsOn: text(row?.depends_on),
    reviewVerdict: row?.review_verdict || null,
    reviewText: text(row?.review_text),
    complexity: complexityFromContent(row?.content),
    model: null,
    runner: null,
    executionMode: metadata.executionMode
      || (row?.coordinator_id || metadata.coordinator || /(?:^|\n)\s*coordinator\s*:\s*true\b/i.test(text(row?.content))
        ? 'coordinator'
        : 'standard'),
    attachments: normalizeAttachments(metadata.attachments || metadata.files || metadata.images),
    coordinatorAnswer: row?.coordinator_answer ?? null,
    ...(metadata.coordinatorApprovalPlan ? { coordinatorApprovalPlan: metadata.coordinatorApprovalPlan } : {}),
    ...(['file_write', 'file_delete'].includes(metadata.type) ? {
      stagedOperation: { type: metadata.type, path: text(metadata.path),
        content: metadata.type === 'file_write' ? text(metadata.content) : null,
        createDirectories: metadata.createDirectories === true },
    } : {}),
    ...(metadata.security ? { security: metadata.security } : {}),
    // Existing v1 receipts retain their original subject. A new native scope
    // must be deliberately approved; changing metadata cannot upgrade v1.
    ...(metadata.nativeVerification && metadata.nativeVerification.version !== 1
      ? { nativeVerification: metadata.nativeVerification } : {}),
    ...(text(row?.entry_type) === 'build' ? {
      build: {
        version: text(row?.build_version),
        platform: text(row?.build_type),
        track: text(row?.build_track),
        buildNumber: row?.build_number == null ? null : Number(row.build_number),
      },
    } : {}),
  };
}

export function computeApprovalSubjectHash(row) {
  return sha256(stableJson(approvalSubjectPayload(row)));
}

/**
 * A retry successor is the approved subject when its hash matches the parent's,
 * or when the only difference is the `audit: false` header line Orbit adds to a
 * prompt that never declared an audit answer (see isOrbitAuditFalseHeaderInsertion).
 * Every other approval-bound field must still match, because the comparison
 * runs with the parent's own content substituted back in.
 */
function retrySubjectMatchesParent(candidate, parentRow) {
  const parentHash = computeApprovalSubjectHash(parentRow);
  return computeApprovalSubjectHash(candidate) === parentHash
    || (isOrbitAuditFalseHeaderInsertion(parentRow.content, candidate.content)
      && computeApprovalSubjectHash({ ...candidate, content: parentRow.content }) === parentHash);
}

/** Set every approval-bound routing field before a receipt is minted. */
export function settleApprovalBoundFields(db, row) {
  const metadata = parseMetadata(row);
  const model = row?.model || metadata.resolvedModel || metadata.model || null;
  const runner = metadata.resolvedRunner || row?.runner || metadata.runner
    || inferApprovalRunner(model, metadata.resolvedProvider);
  const executionMode = metadata.executionMode
    || (row?.coordinator_id || metadata.coordinator || /(?:^|\n)\s*coordinator\s*:\s*true\b/i.test(text(row?.content))
      ? 'coordinator'
      : 'standard');
  const nextMetadata = {
    ...metadata,
    resolvedModel: model,
    resolvedRunner: runner,
    executionMode,
  };
  delete nextMetadata.needsYou;
  delete nextMetadata.approvalChangeDecision;
  delete nextMetadata.unqueueReturn;
  nextMetadata.approvalSubject = approvalSubjectPayload({ ...row, metadata: nextMetadata });
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(nextMetadata), Number(row.id));
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(row.id));
}

function changedApprovalFields(row) {
  const metadata = parseMetadata(row);
  const approved = metadata.approvalSubject;
  if (!approved || typeof approved !== 'object') return ['approval subject'];
  const current = approvalSubjectPayload(row);
  // model/runner deliberately absent (Chris's 8/21 ruling): they are routing
  // facts, not part of the approved subject — and snapshots minted during the
  // brief settle-them-in window carry real values that would false-flag every
  // such row as changed if compared against the null placeholders.
  return ['content', 'project', 'expectedOutcome', 'complexity', 'executionMode', 'attachments', 'coordinatorAnswer', 'build', 'security', 'nativeVerification']
    .filter(key => stableJson(approved[key] ?? null) !== stableJson(current[key] ?? null));
}

function transitionStaleApprovalToActionable(db, row, resolution) {
  if (!['pending', 'queued', 'retrying'].includes(String(row?.status || ''))) return false;
  const fields = changedApprovalFields(row);
  const message = `Approval is needed because the approved execution subject changed: ${fields.join(', ')}. Review the change, then choose Approve & run.`;
  const metadata = parseMetadata(row);
  const decisionId = `approval-change-q${Number(row.id)}-${String(resolution?.subjectHash || '').slice(0, 12)}`;
  metadata.needsYou = {
    decisionId,
    kind: 'approval-subject-changed',
    message,
    actionLabel: APPROVE_AND_RUN_LABEL,
    changedFields: fields,
  };
  metadata.approvalChangeDecision = { decisionId, changedFields: fields, message };
  const changed = db.prepare(`UPDATE prompts
    SET status = 'pending_approval', next_recheck_at = NULL, error = ?, metadata = ?
    WHERE id = ? AND status IN ('pending', 'queued', 'retrying')`)
    .run(message, JSON.stringify(metadata), Number(row.id));
  if (Number(changed.changes || 0) === 1) {
    recordAudit(db, {
      queueRowId: row.id,
      project: row.project,
      event: 'approval-change-actionable',
      reason: resolution?.reason || DISPATCH_ELIGIBILITY_REASONS.stale,
      detail: { decisionId, changedFields: fields },
    });
    return true;
  }
  return false;
}

export function snapshotApprovedCoordinatorOperation(row) {
  const parsed = parseCoordinatorPrompt(row?.content || '');
  const childHashes = [];
  if (parsed?.subtasks?.length) {
    for (const subtask of parsed.subtasks) {
      childHashes.push(sha256(stableJson({
        title: text(subtask.title),
        prompt: text(subtask.prompt),
        phase: Number(subtask.phase) || 1,
      })));
    }
  }
  return {
    coordinatorId: row?.coordinator_id || null,
    parentSubjectHash: computeApprovalSubjectHash(row),
    approvedChildSubjectHashes: childHashes,
  };
}

export function childExceedsApprovedCoordinatorOperation(childRow, parentReceipt) {
  let lineage = parentReceipt?.coordinator_lineage;
  if (typeof lineage === 'string') {
    try { lineage = JSON.parse(lineage); } catch { lineage = null; }
  }
  if (!lineage || typeof lineage !== 'object') return true;
  if (Array.isArray(lineage.approvedChildQueueContents)) {
    return !lineage.approvedChildQueueContents.includes(text(childRow?.content));
  }
  const allowed = Array.isArray(lineage.approvedChildSubjectHashes)
    ? lineage.approvedChildSubjectHashes
    : [];
  if (!allowed.length) return true;
  const parsed = parseCoordinatorPrompt(childRow?.content || '');
  const candidates = [];
  if (parsed?.subtasks?.length === 1) {
    candidates.push(sha256(stableJson({
      title: text(parsed.subtasks[0].title),
      prompt: text(parsed.subtasks[0].prompt),
      phase: Number(parsed.subtasks[0].phase) || 1,
    })));
  }
  candidates.push(sha256(stableJson({
    title: '',
    prompt: text(childRow?.content),
    phase: 1,
  })));
  const body = text(childRow?.content);
  if (candidates.some((hash) => allowed.includes(hash))) return false;
  return !childMatchesStoredSubtaskPrompt(body, lineage);
}

function childMatchesStoredSubtaskPrompt(body, lineage) {
  const prompts = Array.isArray(lineage.approvedChildPrompts) ? lineage.approvedChildPrompts : [];
  const normalized = text(body).replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;
  const lines = normalized.split('\n');
  // Queue construction may add a display title and one routing declaration.
  // Only those wrappers may differ from the approved subtask body.
  for (let i = 0; i < 2; i += 1) {
    if (/^\[Orbit\] Prompt #\S+\s*[—-]/i.test(lines[0]?.trim() || '')
      || /^(?:complexity|model)\s*:\s*\S+/i.test(lines[0]?.trim() || '')) {
      lines.shift();
      continue;
    }
    break;
  }
  const unwrapped = lines.join('\n').trim();
  return prompts.some((prompt) => {
    const candidate = text(prompt).replace(/\r\n/g, '\n').trim();
    return candidate && (normalized === candidate || unwrapped === candidate);
  });
}

export function snapshotApprovedCoordinatorOperationDetailed(row) {
  const parsed = parseMetadata(row).coordinatorApprovalPlan || parseCoordinatorPrompt(row?.content || '');
  const childHashes = [];
  const childPrompts = [];
  if (parsed?.subtasks?.length) {
    for (const subtask of parsed.subtasks) {
      childHashes.push(sha256(stableJson({
        title: text(subtask.title),
        prompt: text(subtask.prompt),
        phase: Number(subtask.phase) || 1,
      })));
      childPrompts.push(text(subtask.prompt));
    }
  }
  return {
    coordinatorId: parsed?.coordinatorId || parseMetadata(row).coordinatorLaunch?.coordinatorId || row?.coordinator_id || null,
    parentSubjectHash: computeApprovalSubjectHash(row),
    approvedChildSubjectHashes: childHashes,
    approvedChildPrompts: childPrompts,
    ...(parseMetadata(row).coordinatorApprovalPlan ? {
      approvedChildQueueContents: parsed.subtasks.map(st => text(st.queueContent)),
    } : {}),
  };
}

// Structured native plans bind both the work and its coordinator/subtask
// identities. Retry parents may no longer be the subtask's current queue row,
// so their immutable receipt lineage names the subtask instead of that pointer.
function coordinatorPlanMatchesChild(db, parentRow, childRow, childLineage = null) {
  const plan = parseMetadata(parentRow).coordinatorApprovalPlan;
  if (!plan) return true;
  if (Number(childRow.coordinator_id) !== Number(plan.coordinatorId)) return false;
  const coordinator = db.prepare('SELECT * FROM coordinators WHERE id = ?').get(plan.coordinatorId);
  if (!coordinator || coordinator.project !== plan.project || coordinator.title !== plan.title
    || text(coordinator.shared_context) !== text(plan.sharedContext)) return false;
  const tasks = db.prepare('SELECT * FROM subtasks WHERE coordinator_id = ? ORDER BY phase, id').all(plan.coordinatorId);
  const current = tasks.map(st => ({ id: st.id, title: st.title, prompt: st.prompt, phase: st.phase,
    depends_on: st.depends_on, files_touched: st.files_touched, complexity: st.complexity, model: st.model }));
  if (stableJson(current) !== stableJson(plan.subtasks.map(({ queueContent, ...fields }) => fields))) return false;
  return tasks.some(st => childLineage?.subtaskId
    ? Number(st.id) === Number(childLineage.subtaskId)
    : Number(st.queue_entry_id) === Number(childRow.id));
}

function tableExists(db, name) {
  try {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
  } catch {
    return false;
  }
}

function columnNames(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  } catch {
    return [];
  }
}

export function isDispatchWithoutHumanApprovalEnabled(projectSlug, config = null) {
  const project = config?.projects?.[projectSlug];
  const settings = project?.settings && typeof project.settings === 'object' ? project.settings : {};
  const value = settings[DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING];
  return value === true || value === 'true' || value === 1 || value === '1';
}

export function readProjectDispatchPolicy(projectSlug, config = null) {
  const enabled = isDispatchWithoutHumanApprovalEnabled(projectSlug, config);
  return {
    enabled,
    settingKey: DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING,
    observedValue: enabled,
  };
}

function loadEvents(db, queueRowId) {
  if (!db || !tableExists(db, 'queue_approval_receipts')) return [];
  return db.prepare(`
    SELECT *
      FROM queue_approval_receipts
     WHERE queue_row_id = ?
     ORDER BY rowid ASC
  `).all(Number(queueRowId));
}

export function deriveCurrentReceipt(events = []) {
  const list = Array.isArray(events) ? events : [];
  if (!list.length) return null;
  const last = list[list.length - 1];
  if (TERMINAL_RECEIPT_EVENTS.has(String(last.event_type || ''))) return null;
  if (last.event_type === 'approved' || last.event_type === 'auto_approved_by_policy') return last;
  return null;
}

function invalidResult(row, extra = {}) {
  return {
    authority: 'invalid',
    receipt: extra.receipt || null,
    reason: extra.reason || 'invalid_receipt',
    subjectHash: extra.subjectHash || (row ? computeApprovalSubjectHash(row) : null),
  };
}

function hasUnverifiedLegacyApproval(row) {
  if (!row) return false;
  if (String(row.approval_requirement || '') === GRANDFATHER_REQUIREMENT) return true;
  if (String(row.approval_requirement || '') === LEGACY_UNVERIFIED_REQUIREMENT) return true;
  if (row.approval_policy_version != null && Number(row.approval_policy_version) === 0) return true;
  return Number(row.pre_approved) === 1 || Boolean(row.approval_receipt_id || row.approval_subject_hash);
}

/**
 * Did this queue row arrive from an Agent Session candidate transfer?
 *
 * Apollo Agent Sessions spec v0.4 section 11.2 and acceptance 17.7 require that
 * "every Pipeline dispatch from a Session candidate requires a fresh human receipt
 * despite project auto-dispatch settings." Once a transfer creates a row, that row
 * would otherwise be an ordinary prompt to this module, and a project with
 * `dispatchWithoutHumanApproval` enabled would auto-approve it exactly like any
 * other — which is precisely the bypass the spec forbids.
 *
 * The lookup is deliberately cheap and fail-open-to-safe: the table only exists
 * once a Session transfer has ever been attempted, so its absence means "no Session
 * origin", while any read failure is treated as "cannot rule out a Session origin"
 * and therefore refuses the policy shortcut rather than granting it.
 */
export function isAgentSessionOriginRow(db, rowId) {
  const id = Number(rowId);
  if (!db || !Number.isSafeInteger(id) || id <= 0) return false;
  // #8050 — rows a plugin queued (metadata.requiresHumanReceipt) get the same
  // rule: a project auto-dispatch policy may never approve them. Every caller
  // of this predicate guards the policy shortcut, so the plugin rows ride it.
  if (rowRequiresHumanReceiptByMetadata(db, id)) return true;
  try {
    const exists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_pipeline_transfers'`,
    ).get();
    if (!exists) return false;
    return Boolean(db.prepare(
      `SELECT 1 FROM agent_session_pipeline_transfers WHERE queue_row_id = ?`,
    ).get(id));
  } catch {
    // Fail closed: an unreadable origin table must not become permission to skip a
    // human receipt. The cost of a false positive is one extra human approval; the
    // cost of a false negative is an unapproved dispatch.
    return true;
  }
}

function rowRequiresHumanReceiptByMetadata(db, id) {
  let row = null;
  try {
    row = db.prepare(`SELECT metadata FROM prompts WHERE id = ?`).get(id)
      || db.prepare(`SELECT metadata FROM prompts_archive WHERE id = ?`).get(id);
  } catch {
    // Databases without a prompts table (unit-test doubles) have no plugin rows;
    // the Session-origin check below keeps its own fail-closed behaviour.
    return false;
  }
  return metadataRequiresHumanReceipt(row && row.metadata);
}

export function resolveDispatchApproval(row, {
  db = null,
  projectPolicy = null,
  events = null,
  visited = new Set(),
  carriedVisited = new Set(),
} = {}) {
  if (!row || !Number.isSafeInteger(Number(row.id)) || Number(row.id) <= 0) {
    return { authority: 'invalid', receipt: null, reason: 'invalid_row_id', subjectHash: null };
  }
  if (!text(row.project).trim()) {
    return { authority: 'invalid', receipt: null, reason: 'invalid_project_id', subjectHash: null };
  }
  const subjectHash = computeApprovalSubjectHash(row);
  if (visited.has(Number(row.id))) return invalidResult(row, { reason: 'approval_lineage_cycle', subjectHash });
  const lineageVisited = new Set(visited);
  lineageVisited.add(Number(row.id));
  const sequence = events || loadEvents(db, row.id);
  const receipt = deriveCurrentReceipt(sequence);
  if (!receipt) {
    if (sequence.length && TERMINAL_RECEIPT_EVENTS.has(String(sequence.at(-1)?.event_type || ''))) {
      return invalidResult(row, { reason: 'approval_receipt_revoked_or_superseded', subjectHash });
    }
    if (hasUnverifiedLegacyApproval(row)) {
      return { authority: 'legacy_unverified', receipt: null, reason: LEGACY_UNVERIFIED_REQUIREMENT, subjectHash };
    }
    return { authority: 'missing', receipt: null, reason: DISPATCH_ELIGIBILITY_REASONS.missing, subjectHash };
  }

  const securityRefusal = securityApprovalRefusal(row, {
    surface: receipt.surface,
    eventType: receipt.event_type,
    checkSource: ['pending_approval', 'pending_review', 'pending', 'queued', 'retrying', 'waiting'].includes(String(row.status)),
  });
  if (securityRefusal) return { authority: 'invalid', receipt, reason: securityRefusal, subjectHash };

  if (!text(receipt.id).trim()
    || Number(receipt.queue_row_id) !== Number(row.id)
    || text(receipt.project_id) !== text(row.project)
    || !APPROVAL_EVENT_TYPES.includes(String(receipt.event_type || ''))
    || !text(receipt.actor).trim()
    || !text(receipt.approved_at).trim()) {
    return invalidResult(row, { receipt, reason: 'receipt_fields_invalid', subjectHash });
  }

  if (!APPROVAL_SURFACE_SET.has(String(receipt.surface || ''))) {
    return invalidResult(row, { receipt, reason: 'receipt_surface_invalid', subjectHash });
  }

  if (text(receipt.approval_subject_hash) !== subjectHash) {
    // A metadata reconciliation label is not independent authorization for a
    // different subject. The durable receipt must bind the current hash.
    return {
      authority: 'stale',
      receipt,
      reason: DISPATCH_ELIGIBILITY_REASONS.stale,
      subjectHash,
    };
  }

  let carriedSource = null;
  try {
    const context = JSON.parse(receipt.approval_context || '{}');
    if (context.kind === 'orbit_native_row_action') {
      if (carriedVisited.has(receipt.id)) return invalidResult(row, { receipt, reason: 'approval_lineage_cycle', subjectHash });
      carriedSource = validateNativeDependencyReceipt(db, receipt, row);
      const index = sequence.findIndex(item => item.id === carriedSource?.source.id);
      const currentIndex = sequence.findIndex(item => item.id === receipt.id);
      if (!carriedSource || index < 0 || currentIndex <= index
        || sequence.slice(index + 1, currentIndex).some(item => TERMINAL_RECEIPT_EVENTS.has(item.event_type))) return invalidResult(row, { receipt, reason: 'native_action_source_invalid', subjectHash });
      const prior = resolveDispatchApproval(carriedSource.before, { db, projectPolicy,
        events: sequence.slice(0, index + 1), visited, carriedVisited: new Set([...carriedVisited, receipt.id]) });
      if (!['human_approved', 'policy_auto_approved'].includes(prior.authority)
        || prior.receipt?.id !== carriedSource.source.id) return invalidResult(row, { receipt, reason: 'native_action_source_invalid', subjectHash });
    }
  } catch { return invalidResult(row, { receipt, reason: 'native_action_source_invalid', subjectHash }); }
  if (receipt.event_type === 'approved' && !receipt.parent_receipt_id
    && !hasNativeReceiptOperation(db, receipt, row) && !hasRelayMoveReceiptProvenance(receipt, row) && !hasSwarmQueueReceipt(db, receipt, row)) {
    return { authority: 'legacy_unverified', receipt, reason: LEGACY_UNVERIFIED_REQUIREMENT, subjectHash };
  }
  if (receipt.event_type === 'auto_approved_by_policy' && !receipt.parent_receipt_id) {
    if (receipt.parent_receipt_id || receipt.surface !== 'policy_claim'
      || receipt.policy_setting_key !== DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING
      || !['true', '1'].includes(String(receipt.policy_setting_value))) {
      return invalidResult(row, { receipt, reason: 'policy_receipt_scope_invalid', subjectHash });
    }
    let policyContext = {};
    try { policyContext = JSON.parse(receipt.approval_context || '{}'); } catch { /* fail closed below */ }
    const configuredProject = getLiveProjectEntry(row.project);
    if (!carriedSource && (policyContext.kind !== 'project_policy' || policyContext.projectId !== configuredProject?.id
      || policyContext.projectPath !== configuredProject?.path)) return invalidResult(row, { receipt, reason: 'policy_project_identity_mismatch', subjectHash });
    // A row that came from an Agent Session candidate can never ride a policy
    // receipt, however that receipt came to exist (spec 11.2 / acceptance 17.7).
    if (isAgentSessionOriginRow(db, row.id)) {
      return {
        authority: 'invalid',
        receipt,
        reason: 'agent_session_origin_requires_fresh_human_receipt',
        subjectHash,
      };
    }
    const policyOn = (projectPolicy || readProjectDispatchPolicy(row.project, { projects: { [row.project]: getLiveProjectEntry(row.project) } })).enabled === true;
    if (!policyOn) {
      return {
        authority: 'invalid',
        receipt,
        reason: 'policy_disabled_at_claim',
        subjectHash,
      };
    }
    return {
      authority: 'policy_auto_approved',
      receipt,
      reason: 'policy_auto_approved',
      subjectHash,
    };
  }

  if (receipt.surface === 'coordinator_delegate' || receipt.parent_receipt_id) {
    const parent = db && receipt.parent_receipt_id
      ? db.prepare(`SELECT * FROM queue_approval_receipts WHERE id = ?`).get(receipt.parent_receipt_id)
      : null;
    if (!parent) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_missing', subjectHash });
    }
    const parentCurrent = deriveCurrentReceipt(loadEvents(db, parent.queue_row_id));
    if (!parentCurrent || String(parentCurrent.id) !== String(receipt.parent_receipt_id)) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_inactive', subjectHash });
    }
    const parentRow = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(parent.queue_row_id);
    if (!parentRow) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_row_missing', subjectHash });
    }
    if (text(parentRow.project) !== text(row.project)
      || text(parent.project_id) !== text(parentRow.project)
      || Number(parent.queue_row_id) !== Number(parentRow.id)) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_identity_mismatch', subjectHash });
    }
    const lineage = parseCoordinatorLineage(receipt);
    if (text(lineage?.parentReceiptId) !== text(parent.id)
      || text(lineage?.parentSubjectHash) !== computeApprovalSubjectHash(parentRow)) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_lineage_mismatch', subjectHash });
    }
    const parentResolution = resolveDispatchApproval(parentRow, { db, projectPolicy, visited: lineageVisited });
    if (!['human_approved', 'policy_auto_approved'].includes(parentResolution.authority)
      || text(parentResolution.receipt?.id) !== text(parent.id)) {
      return invalidResult(row, { receipt, reason: 'delegated_parent_authority_invalid', subjectHash });
    }
    if (!isFallbackDelegation(parentRow, row)
      && Number(row.retry_of_queue_id || row.parent_queue_row_id) !== Number(parentRow.id)
      && !coordinatorPlanMatchesChild(db, parentRow, row, lineage)) {
      return invalidResult(row, { receipt, reason: 'coordinator_plan_lineage_changed', subjectHash });
    }
    if (receipt.event_type !== parent.event_type) return invalidResult(row, { receipt, reason: 'derived_authority_classification_mismatch', subjectHash });
    let derivedSubjectRow = row;
    if (carriedSource) derivedSubjectRow = carriedSource.before;
    try {
      const carried = JSON.parse(receipt.approval_context || '{}');
      if (carried.kind === 'orbit_prompt_relabel') {
        const source = db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(carried.carriedReceiptId);
        const restored = { ...row, content: relabelPromptTitle(row.content, carried.toLabel, carried.fromLabel) };
        if (!source || source.queue_row_id !== row.id || source.parent_receipt_id !== parent.id
          || source.approval_subject_hash !== computeApprovalSubjectHash(restored)) return invalidResult(row, { receipt, reason: 'derived_relabel_source_invalid', subjectHash });
        derivedSubjectRow = restored;
      }
    } catch { return invalidResult(row, { receipt, reason: 'derived_context_invalid', subjectHash }); }
    if (isFallbackDelegation(parentRow, derivedSubjectRow)
      ? fallbackExceedsParentReceiptScope(parentRow, derivedSubjectRow, parent)
      : Number(row.retry_of_queue_id || row.parent_queue_row_id) === Number(parentRow.id)
        ? (Number(row.retry_of_queue_id) === Number(parentRow.id)
          ? !retrySubjectMatchesParent(derivedSubjectRow, parentRow)
          : computeApprovalSubjectHash(derivedSubjectRow) !== computeApprovalSubjectHash(parentRow))
        : childExceedsApprovedCoordinatorOperation(derivedSubjectRow, parent)) {
      return invalidResult(row, { receipt, reason: 'child_exceeds_parent_operation', subjectHash });
    }
  }

  return {
    authority: receipt.event_type === 'auto_approved_by_policy' ? 'policy_auto_approved' : 'human_approved',
    receipt,
    reason: receipt.event_type === 'auto_approved_by_policy' ? 'policy_auto_approved' : 'human_approved',
    subjectHash,
  };
}

export function buildDispatchEligibility(resolution) {
  const authority = resolution?.authority || 'missing';
  if (authority === 'human_approved' || authority === 'policy_auto_approved') {
    return { eligible: true, reason: null, authority };
  }
  const reason = authority === 'stale'
    ? DISPATCH_ELIGIBILITY_REASONS.stale
    : authority === 'legacy_unverified'
      ? DISPATCH_ELIGIBILITY_REASONS.legacyUnverified
      : authority === 'invalid'
        ? DISPATCH_ELIGIBILITY_REASONS.invalid
        : DISPATCH_ELIGIBILITY_REASONS.missing;
  return { eligible: false, reason, authority };
}

/**
 * Canonical approval read model shared by every queue projection. Presentation
 * provenance is emitted only after the receipt has passed the same authority
 * checks used by dispatch. A stale/invalid receipt remains useful diagnostic
 * evidence, but must never be rendered as a successful approval.
 */
export function buildDispatchApprovalProjection(resolution) {
  const dispatchEligibility = buildDispatchEligibility(resolution);
  const authoritative = dispatchEligibility.eligible === true;
  const hasRejectedReceipt = !authoritative && Boolean(resolution?.receipt);
  const reason = String(dispatchEligibility.reason || resolution?.reason || 'approval_receipt_invalid');
  return {
    dispatchEligibility,
    dispatchApprovalAuthority: resolution?.authority || 'invalid',
    hasApprovalHistory: Boolean(resolution?.receipt)
      || resolution?.reason === 'approval_receipt_revoked_or_superseded',
    approvalProvenance: authoritative
      ? formatApprovalProvenance(resolution?.receipt)
      : null,
    approvalReconciliation: hasRejectedReceipt || resolution?.authority === 'legacy_unverified'
      ? {
          state: resolution?.authority === 'stale'
            ? 'stale'
            : resolution?.authority === 'legacy_unverified' ? 'legacy_unverified' : 'invalid',
          reason,
          message: resolution?.authority === 'legacy_unverified'
            ? 'Orbit cannot verify an earlier approval for this prompt. Review and approve it before it runs.'
            : resolution?.authority === 'stale'
              ? 'A previous approval no longer matches this prompt. Review the current prompt before it runs.'
              : 'Orbit found approval history, but it could not verify a current approval record. This prompt will not run until the record is reconciled.',
        }
      : null,
  };
}

/**
 * Fail-honest projection used when a read model cannot reconstruct the exact
 * approval subject. Unavailable is neither approved nor stale: no claim is made
 * about whether the operator approved different work.
 */
export function buildUnavailableDispatchApprovalProjection() {
  return {
    dispatchEligibility: {
      eligible: false,
      reason: 'approval_projection_unavailable',
      authority: 'invalid',
    },
    approvalProvenance: null,
    dispatchApprovalAuthority: 'invalid',
    approvalReconciliation: {
      state: 'invalid',
      reason: 'approval_projection_unavailable',
      message: 'Orbit could not verify approval state. This prompt will not run until approval records are available.',
    },
  };
}

export function formatApprovalProvenance(receipt, { now = new Date() } = {}) {
  if (!receipt) return null;
  if (receipt.event_type === 'auto_approved_by_policy') {
    return 'Auto-approved - Project developer setting';
  }
  const actor = prettyActor(receipt.actor);
  const surface = prettySurface(receipt.surface);
  const when = prettyTime(receipt.approved_at, now);
  return `Approved by ${actor} - ${surface} - ${when}`;
}

function prettyActor(actor) {
  const raw = text(actor).trim();
  if (!raw) return 'operator';
  if (/^operator$/i.test(raw) || /^human$/i.test(raw)) return 'Chris';
  if (/chris/i.test(raw)) return 'Chris';
  if (raw.startsWith('claude:')) return raw.slice('claude:'.length);
  return raw;
}

function prettySurface(surface) {
  switch (String(surface || '')) {
    case 'dashboard': return 'Dashboard';
    case 'mobile': return 'Mobile';
    case 'mcp': return 'MCP';
    case 'apollo': return 'Apollo';
    case 'cli': return 'CLI';
    case 'approve_all': return 'Dashboard';
    case 'review_approve': return 'Dashboard';
    case 'coordinator_delegate': return 'Coordinator';
    case 'ship': return 'Build & Ship';
    case 'native': return 'Native confirmation';
    case 'policy_claim': return 'Project developer setting';
    case 'test_fixture': return 'Test fixture';
    default: return 'Dashboard';
  }
}

function prettyTime(value, now = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return text(value);
  return date.toLocaleString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}

function assertSurface(surface) {
  const normalized = String(surface || '').trim();
  if (!APPROVAL_SURFACE_SET.has(normalized)) {
    throw new Error(`approveQueueRow: surface '${surface}' is not a known approval surface`);
  }
  return normalized;
}

function insertReceipt(db, {
  id = randomUUID(),
  queueRowId,
  promptNumber,
  projectId,
  approvalSubjectHash,
  eventType,
  actor,
  surface,
  nodeIdentity,
  parentReceiptId = null,
  coordinatorLineage = null,
  policySettingKey = null,
  policySettingValue = null,
  approvalContext = null,
  approvedAt = null,
}) {
  const at = approvedAt || new Date().toISOString();
  db.prepare(`
    INSERT INTO queue_approval_receipts (
      id, queue_row_id, prompt_number, project_id, approval_subject_hash,
      event_type, actor, surface, node_identity, approved_at,
      parent_receipt_id, coordinator_lineage, policy_setting_key, policy_setting_value,
      approval_context
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    Number(queueRowId),
    promptNumber == null ? null : String(promptNumber),
    String(projectId),
    String(approvalSubjectHash),
    eventType,
    String(actor),
    surface,
    nodeIdentity == null ? null : String(nodeIdentity),
    at,
    parentReceiptId,
    coordinatorLineage == null ? null : (typeof coordinatorLineage === 'string' ? coordinatorLineage : JSON.stringify(coordinatorLineage)),
    policySettingKey,
    policySettingValue == null ? null : String(policySettingValue),
    approvalContext == null ? null : (typeof approvalContext === 'string' ? approvalContext : stableJson(approvalContext)),
  );
  const receipt = db.prepare(`SELECT * FROM queue_approval_receipts WHERE id = ?`).get(id);
  recordApprovalEvidenceAudit(db, receipt);
  return receipt;
}

function recordApprovalEvidenceAudit(db, receipt) {
  let context = {};
  try { context = JSON.parse(receipt.approval_context || '{}'); } catch { /* legacy context is unverified */ }
  const parent = receipt.parent_receipt_id
    ? db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(receipt.parent_receipt_id) : null;
  const parentRow = parent ? db.prepare('SELECT * FROM prompts WHERE id = ?').get(parent.queue_row_id) : null;
  const inheritedHuman = parentRow && resolveDispatchApproval(parentRow, { db }).authority === 'human_approved';
  const carriedNative = ['orbit_prompt_relabel', 'orbit_native_row_action'].includes(context.kind) && hasNativeReceiptOperation(db, receipt,
    db.prepare('SELECT * FROM prompts WHERE id = ?').get(receipt.queue_row_id));
  const phone = context.kind === 'phone_approval';
  const relayHuman = hasRelayMoveReceiptProvenance(receipt, db.prepare('SELECT * FROM prompts WHERE id = ?').get(receipt.queue_row_id));
  const native = context.kind === 'desktop_approval' || context.kind === 'native_confirmation' || context.kind === 'native_revocation' || phone || carriedNative
    || hasSwarmQueueReceipt(db, receipt, db.prepare('SELECT * FROM prompts WHERE id=?').get(receipt.queue_row_id));
  const classification = receipt.event_type === 'auto_approved_by_policy' ? 'policy_auto_approved'
    : receipt.event_type === 'approved' ? (native || inheritedHuman || relayHuman ? 'human_approved' : 'legacy_unverified') : 'revoked_or_superseded';
  const policy = readProjectDispatchPolicy(receipt.project_id, { projects: { [receipt.project_id]: getLiveProjectEntry(receipt.project_id) } });
  let origin = receipt, originContext = context;
  const visited = new Set();
  while (origin && !visited.has(origin.id)) {
    visited.add(origin.id);
    const sourceId = origin.parent_receipt_id || (['orbit_prompt_relabel', 'orbit_native_row_action'].includes(originContext.kind) ? originContext.carriedReceiptId : null);
    if (!sourceId) break;
    origin = db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(sourceId);
    try { originContext = JSON.parse(origin?.approval_context || '{}'); } catch { originContext = {}; }
  }
  // Every receipt gets its own record. Do not apply refusal debounce to evidence.
  db.prepare(`INSERT INTO queue_dispatch_approval_audit
    (queue_row_id, project, event, reason, actor, source, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(receipt.queue_row_id, receipt.project_id, receipt.event_type, 'receipt-evidence', receipt.actor,
      'dispatch-approval-authority', JSON.stringify({ operationId: originContext.operationId || `receipt:${origin?.id || receipt.id}`,
        classification, receiptId: receipt.id, receiptEvent: receipt.event_type,
        verifiedSurface: relayHuman ? 'relay_move' : phone ? 'phone_passkey' : native || inheritedHuman ? 'native' : null, surface: receipt.surface,
        ...(relayHuman ? { senderNodeId: receipt.node_identity, senderReceiptId: context.senderReceipt.receiptId } : {}),
        currentPolicy: policy.enabled === true, bootCdpState: originContext.bootCdpState || approvalBootCdpState,
        subjectHash: receipt.approval_subject_hash, result: 'evidence-appended',
        revocationLineage: context.revocationLineage || null, parentReceiptId: receipt.parent_receipt_id }));
}

function recordAudit(db, {
  queueRowId,
  project,
  event,
  reason,
  actor = 'system:dispatch-approval',
  source = 'dispatch-approval-authority',
  detail = null,
}) {
  if (!tableExists(db, 'queue_dispatch_approval_audit')) return null;
  const last = db.prepare(`
    SELECT id, created_at FROM queue_dispatch_approval_audit
     WHERE queue_row_id = ? AND event = ? AND reason = ?
     ORDER BY id DESC LIMIT 1
  `).get(Number(queueRowId), String(event), String(reason || ''));
  if (last?.created_at) {
    const then = Date.parse(last.created_at);
    if (Number.isFinite(then) && Date.now() - then < 30_000) return last;
  }
  db.prepare(`
    INSERT INTO queue_dispatch_approval_audit (
      queue_row_id, project, event, reason, actor, source, detail
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(queueRowId),
    project == null ? null : String(project),
    String(event),
    reason == null ? null : String(reason),
    String(actor),
    String(source),
    detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)),
  );
  return db.prepare(`SELECT * FROM queue_dispatch_approval_audit WHERE id = last_insert_rowid()`).get();
}

export function recordDispatchApprovalRefusal(db, row, resolution, extra = {}) {
  const evidence = resolution?.receipt || loadEvents(db, row?.id).at(-1);
  let context = {};
  try { context = JSON.parse(evidence?.approval_context || '{}'); } catch { /* legacy evidence */ }
  return recordAudit(db, {
    queueRowId: row?.id,
    project: row?.project,
    event: 'refused',
    reason: resolution?.reason || resolution?.authority || 'missing',
    actor: extra.actor || 'system:dispatch-approval',
    source: extra.source || 'claim-gate',
    detail: {
      authority: resolution?.authority || null,
      classification: resolution?.authority || 'missing',
      subjectHash: resolution?.subjectHash || null,
      operationId: row?.launch_attempt_id || context.operationId || `refusal:${row?.id}:${resolution?.subjectHash || 'unknown'}`,
      receiptEvent: evidence?.event_type || null,
      verifiedSurface: null, bootCdpState: approvalBootCdpState,
      currentPolicy: readProjectDispatchPolicy(row?.project, { projects: { [row?.project]: getLiveProjectEntry(row?.project) } }).enabled,
      result: 'refused', revocationLineage: context.revocationLineage || null,
    },
  });
}

function rowStillRequiresApproval(row, resolution) {
  const status = String(row?.status || '');
  if (status === 'pending_approval' || status === 'pending_review') return true;
  if (!CLAIMABLE_FOR_POLICY.has(status) && status !== 'waiting') return false;
  return !resolution || ['missing', 'stale', 'invalid'].includes(resolution.authority);
}

export function approveQueueRow(db, {
  rowId,
  actor,
  surface,
  nodeIdentity = null,
  parentReceiptId = null,
  coordinatorLineage = null,
  eventType = 'approved',
  policySettingKey = null,
  policySettingValue = null,
  approvalContext = null,
  projectPolicy = null,
  nativeCapability = null,
  relayMoveCapability = null,
  swarmCapability = null,
  allowPendingHeld = true,
  allowWaiting = false,
} = {}) {
  if (!db) return { ok: false, error: 'approveQueueRow requires a database' };
  const id = Number(rowId);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'approveQueueRow: invalid row id' };
  let normalizedSurface = assertSurface(surface);
  let normalizedActor = text(actor).trim() || 'operator';
  if (!['approved', 'auto_approved_by_policy'].includes(eventType)) return { ok: false, error: 'invalid_approval_event' };
  let normalizedEvent = eventType;

  const run = () => {
    let row = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id);
    if (!row) return { ok: false, error: `Entry #${id} not found` };
    const projectEntry = getLiveProjectEntry(row.project);
    const projectPolicyLive = readProjectDispatchPolicy(row.project, { projects: { [row.project]: projectEntry } });
    const nativeContext = nativeCapabilityContext(nativeCapability, {
      owner: db, action: 'approve', project: row.project, rowId: row.id, subjectHash: computeApprovalSubjectHash(row),
    });
    const relayContext = relayMoveApprovalContext(relayMoveCapability);
    const swarmContext = normalizedSurface === 'swarm' ? swarmQueueCapabilityContext(swarmCapability, db, row.project) : null;
    const metadata = parseMetadata(row);
    const relayHuman = normalizedSurface === 'relay_move' && relayContext?.receipt?.eventType === 'approved'
      && relayContext.content === row.content && relayContext.relayPromptId === metadata.relayPromptId
      && relayContext.nodeId === metadata.sourceNodeId?.toLowerCase()
      && sameSenderReceipt(relayContext.receipt, metadata.relayMove?.approvalReceipt);
    // The in-process test stamp is the existing fixture seam. It is not an
    // HTTP, MCP, or Apollo approval, and it stays off outside a node:test worker.
    const testFixtureApproval = normalizedSurface === 'test_fixture'
      && process.env.NODE_TEST_CONTEXT
      && process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP !== '1';
    if (normalizedEvent === 'approved' && !parentReceiptId && !nativeContext && !swarmContext && !relayHuman && !testFixtureApproval && projectPolicyLive.enabled) {
      normalizedEvent = 'auto_approved_by_policy';
      normalizedSurface = 'policy_claim';
    }
    if (normalizedEvent === 'approved' && !parentReceiptId && !nativeContext && !swarmContext && !relayHuman && !testFixtureApproval) {
      return { ok: false, error: 'automated_approval_not_permitted', code: 'automated_approval_not_permitted' };
    }
    if (normalizedEvent === 'auto_approved_by_policy' && (!projectPolicyLive.enabled || isAgentSessionOriginRow(db, row.id))) {
      return { ok: false, error: 'automated_approval_not_permitted', code: 'automated_approval_not_permitted' };
    }
    // #8055: a verified phone passkey assertion is its own receipt kind, so its
    // evidence is checked against the phone ledger and never mistaken for a click.
    if (nativeContext) approvalContext = nativeContext.phone
      ? { kind: 'phone_approval', operationId: nativeContext.operationId, phoneEnrollmentId: nativeContext.phone.enrollmentId }
      : { kind: 'desktop_approval', operationId: nativeContext.operationId, bootCdpState: nativeContext.bootCdpState };
    if (swarmContext) { approvalContext = swarmContext; normalizedActor = `swarm:${swarmContext.swarmId}/${swarmContext.memberId}`; }
    if (relayHuman) {
      normalizedActor = `node:${relayContext.nodeId} receipt:${relayContext.receipt.receiptId}`;
      nodeIdentity = relayContext.nodeId;
      approvalContext = { kind: 'relay_move', relayPromptId: relayContext.relayPromptId, senderReceipt: relayContext.receipt };
    }
    if (normalizedEvent === 'auto_approved_by_policy') {
      if (!parentReceiptId) {
        normalizedSurface = 'policy_claim';
        normalizedActor = 'system:project-policy';
      }
      policySettingKey = projectPolicyLive.settingKey;
      policySettingValue = projectPolicyLive.observedValue;
      approvalContext = { kind: 'project_policy', projectId: projectEntry.id, projectPath: projectEntry.path };
    }
    const securityRefusal = securityApprovalRefusal(row, { surface: normalizedSurface, eventType: normalizedEvent });
    if (securityRefusal) return { ok: false, error: securityRefusal, code: securityRefusal };
    const waiting = String(row.status) === 'waiting';
    if (waiting && !allowWaiting) {
      return { ok: false, error: `Entry #${id} is waiting; pre-approve that row separately.`, waiting: true };
    }
    if (!APPROVABLE_STATUSES.has(String(row.status || '')) && !waiting) {
      return { ok: false, error: `Entry #${id} is '${row.status}', not approvable.` };
    }
    const current = resolveDispatchApproval(row, { db, projectPolicy: projectPolicyLive });
    if (normalizedEvent === 'auto_approved_by_policy'
      && !parentReceiptId && !['missing', 'policy_auto_approved'].includes(current.authority)) {
      return { ok: false, error: 'policy_cannot_approve_unverified_or_changed_work', authority: current.authority };
    }
    if (!rowStillRequiresApproval(row, current) && current.authority === 'human_approved' && normalizedEvent === 'approved') {
      if (waiting && Number(row.pre_approved) !== 1) {
        db.prepare(`UPDATE prompts SET pre_approved = 1 WHERE id = ? AND status = 'waiting'`).run(row.id);
        row = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id);
      }
      return { ok: true, reused: true, receipt: current.receipt, row, authority: current.authority };
    }
    if (!allowPendingHeld && !['pending_approval', 'pending_review'].includes(String(row.status || ''))) {
      return { ok: false, error: `Entry #${id} is '${row.status}', not pending_approval or pending_review.` };
    }
    if (normalizedSurface === 'coordinator_delegate' || parentReceiptId) {
      const parentReceipt = parentReceiptId
        ? db.prepare('SELECT * FROM queue_approval_receipts WHERE id = ?').get(parentReceiptId)
        : null;
      const parentRow = parentReceipt
        ? db.prepare('SELECT * FROM prompts WHERE id = ?').get(parentReceipt.queue_row_id)
        : null;
      const parentAuthority = parentRow ? resolveDispatchApproval(parentRow, { db, projectPolicy: projectPolicyLive }) : null;
      if (!parentRow || parentRow.project !== row.project
        || !['human_approved', 'policy_auto_approved'].includes(parentAuthority?.authority)
        || String(parentAuthority.receipt?.id) !== String(parentReceiptId)
        || (!isFallbackDelegation(parentRow, row)
          && Number(row.retry_of_queue_id || row.parent_queue_row_id) !== Number(parentRow.id)
          && !coordinatorPlanMatchesChild(db, parentRow, row, coordinatorLineage))
        || (isFallbackDelegation(parentRow, row)
          ? fallbackExceedsParentReceiptScope(parentRow, row, parentReceipt)
          : Number(row.retry_of_queue_id || row.parent_queue_row_id) === Number(parentRow.id)
            ? (Number(row.retry_of_queue_id) === Number(parentRow.id)
              ? !retrySubjectMatchesParent(row, parentRow)
              : computeApprovalSubjectHash(row) !== computeApprovalSubjectHash(parentRow))
            : childExceedsApprovedCoordinatorOperation(row, parentReceipt))) {
        return { ok: false, error: 'parent_has_no_delegatable_receipt' };
      }
      normalizedEvent = parentAuthority.receipt.event_type;
      policySettingKey = parentAuthority.receipt.policy_setting_key;
      policySettingValue = parentAuthority.receipt.policy_setting_value;
    }
    row = settleApprovalBoundFields(db, row);
    const subjectHash = computeApprovalSubjectHash(row);
    if (current.receipt && current.authority !== 'missing') {
      insertReceipt(db, {
        queueRowId: row.id,
        promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
        projectId: row.project,
        approvalSubjectHash: current.receipt.approval_subject_hash || subjectHash,
        eventType: 'superseded',
        actor: normalizedActor,
        surface: normalizedSurface,
        nodeIdentity,
      });
    }
    const lineage = coordinatorLineage || (
      normalizedSurface === 'coordinator_delegate'
        ? snapshotApprovedCoordinatorOperationDetailed(row)
        : (row.coordinator_id || /(?:^|\n)\s*coordinator\s*:\s*true\b/i.test(text(row.content))
          ? snapshotApprovedCoordinatorOperationDetailed(row)
          : null)
    );
    const receipt = insertReceipt(db, {
      queueRowId: row.id,
      promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
      projectId: row.project,
      approvalSubjectHash: subjectHash,
      eventType: normalizedEvent,
      actor: normalizedActor,
      surface: normalizedSurface,
      nodeIdentity,
      parentReceiptId,
      coordinatorLineage: lineage,
      policySettingKey,
      policySettingValue,
      approvalContext,
    });
    const fromApprovalHold = ['pending_approval', 'pending_review'].includes(String(row.status || ''));
    const update = waiting
      ? db.prepare(`
           UPDATE prompts
              SET pre_approved = 1,
                  review_ack = 1,
                  review_skipped = 0,
                  review_status = 'acknowledged',
                  approval_receipt_id = ?,
                 approval_subject_hash = ?,
                  approval_policy_version = ?,
                  approval_requirement = NULL
           WHERE id = ?
             AND status = 'waiting'
        `).run(receipt.id, subjectHash, APPROVAL_POLICY_VERSION_CURRENT, row.id)
      : fromApprovalHold
      ? db.prepare(`
           UPDATE prompts
              SET status = 'pending',
                  review_ack = 1,
                  review_skipped = 0,
                  review_status = 'acknowledged',
                  approval_receipt_id = ?,
                 approval_subject_hash = ?,
                 approval_policy_version = ?,
                 approval_requirement = NULL
           WHERE id = ?
             AND status IN ('pending_approval', 'pending_review')
        `).run(receipt.id, subjectHash, APPROVAL_POLICY_VERSION_CURRENT, row.id)
      : db.prepare(`
          UPDATE prompts
             SET review_ack = 1,
                 review_skipped = 0,
                 review_status = 'acknowledged',
                 approval_receipt_id = ?,
                 approval_subject_hash = ?,
                 approval_policy_version = ?,
                 approval_requirement = NULL
           WHERE id = ?
             AND status IN ('pending', 'queued', 'retrying')
        `).run(receipt.id, subjectHash, APPROVAL_POLICY_VERSION_CURRENT, row.id);
    if (update.changes !== 1) {
      throw new Error(`approveQueueRow: row ${id} changed before the receipt could be recorded`);
    }
    const next = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id);
    return {
      ok: true,
      receipt,
      row: next,
      authority: normalizedEvent === 'auto_approved_by_policy' ? 'policy_auto_approved' : 'human_approved',
    };
  };

  try {
    if (db.inTransaction) return run();
    if (typeof db.transaction === 'function') return db.transaction(run).immediate();
    return run();
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

/**
 * Carry an existing approval onto a byte-for-byte retry successor.
 *
 * A retry is a new queue identity, so it needs its own receipt. Reusing the
 * predecessor's receipt id would fail the receipt/row identity check at claim
 * time. This helper deliberately recomputes the successor subject and only
 * mints the new receipt when it is identical to the subject that was approved
 * on the predecessor. Changed content therefore falls back to the normal
 * pending-approval path.
 */
export function inheritQueueApproval(db, {
  sourceRowId,
  successorRowId,
  projectPolicy = null,
  nodeIdentity = null,
} = {}) {
  if (!db?.prepare) return { ok: false, inherited: false, error: 'approval inheritance requires a database' };
  const source = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(sourceRowId));
  const successor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(successorRowId));
  if (!source || !successor) return { ok: false, inherited: false, error: 'retry approval source or successor was not found' };
  if (source.project !== successor.project
    || Number(source.coordinator_id || 0) !== Number(successor.coordinator_id || 0)
    || Number(successor.retry_of_queue_id || successor.parent_queue_row_id) !== Number(source.id)) {
    return { ok: true, inherited: false, requiresApproval: true, reason: 'approval-lineage-mismatch' };
  }

  const sourceResolution = resolveDispatchApproval(source, { db, projectPolicy });
  const successorHash = computeApprovalSubjectHash(successor);
  // The one Orbit-made content change a retry may carry approval across: the
  // `audit: false` line added to a header that had no audit answer. Same carry
  // shape as relabelPromptInTransaction: the new receipt keeps the source's
  // actor, surface, event type, policy and parent link (below), and claim-time
  // checks still run against the source receipt. Anything else is a new subject.
  const auditHeaderCarry = sourceResolution.subjectHash !== successorHash
    && retrySubjectMatchesParent(successor, source);
  if (sourceResolution.subjectHash !== successorHash && !auditHeaderCarry) {
    return {
      ok: true,
      inherited: false,
      requiresApproval: true,
      reason: 'approval-subject-changed',
      sourceHash: sourceResolution.subjectHash,
      successorHash,
    };
  }

  if (!['human_approved', 'policy_auto_approved'].includes(sourceResolution.authority)) {
    return { ok: true, inherited: false, requiresApproval: true, reason: sourceResolution.reason || 'approval-missing' };
  }

  const receipt = sourceResolution.receipt || {};
  const policyApproval = sourceResolution.authority === 'policy_auto_approved';
  const surface = policyApproval
    ? 'policy_claim'
    : (APPROVAL_SURFACE_SET.has(String(receipt.surface || '')) ? receipt.surface : 'dashboard');
  const approved = approveQueueRow(db, {
    rowId: Number(successorRowId),
    actor: `approved-by-inheritance-from q${Number(sourceRowId)}`,
    surface,
    nodeIdentity: nodeIdentity || receipt.node_identity || null,
    parentReceiptId: receipt.id,
    coordinatorLineage: { parentReceiptId: receipt.id, parentSubjectHash: sourceResolution.subjectHash },
    eventType: policyApproval ? 'auto_approved_by_policy' : 'approved',
    policySettingKey: policyApproval ? (receipt.policy_setting_key || DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING) : null,
    policySettingValue: policyApproval ? (receipt.policy_setting_value ?? 'true') : null,
    approvalContext: auditHeaderCarry
      ? { kind: 'orbit_retry_audit_header', insertedLine: 'audit: false', sourceReceiptId: receipt.id, sourceSubjectHash: sourceResolution.subjectHash }
      : null,
    projectPolicy,
    allowPendingHeld: true,
  });
  if (!approved.ok) return { ok: false, inherited: false, error: approved.error || 'retry approval inheritance failed' };
  return { ...approved, inherited: true, ...(auditHeaderCarry ? { auditHeaderCarried: true } : {}) };
}

/**
 * The single writer for an Orbit-made prompt-number relabel: the dispatch
 * history suffix (#6263) and the retry-successor label (#6815 successors).
 *
 * The relabel rewrites the prompt's own `#<label>` title reference, which is
 * approval-bound content. Before this writer existed the content changed under
 * a receipt that still named the old subject hash, so the next claim found the
 * approval stale and bounced the row back to pending_approval ("the approved
 * execution subject changed: content") although the operator's prompt was
 * untouched (q12590 #7910b -> #7910c, 2026-10-01). Ruling: "if I approved it,
 * I approved it."
 *
 * The approval is carried only when the current receipt covered the exact
 * pre-relabel subject and the relabel is the only subject change; the carried
 * receipt keeps the original actor, surface, event type, policy and parent
 * scope, so claim-time checks still apply. A stale or missing approval stays
 * stale or missing, and any other content edit still bounces.
 *
 * The new label is recorded in the prompt-number ledger in the same write,
 * bound to this queue row, so the push gate recognises the row's own commits.
 * Before #7934 nothing recorded it: a retry successor's base allocation points
 * at the original row, the gate's suffix fallback found no base bound to a row
 * carrying the label, and q12592's #7926d push was refused ("has no ledger
 * allocation") until an operator ran git:claim by hand.
 * Must run inside the caller's IMMEDIATE transaction.
 */
export function relabelPromptInTransaction(db, row, {
  newLabel,
  metadata = null,
  reason = 'orbit-relabel',
} = {}) {
  const oldLabel = text(row?.prompt_number).trim().toLowerCase();
  const nextLabel = text(newLabel).trim().toLowerCase();
  if (!row?.id || !row?.project || !oldLabel || !nextLabel || oldLabel === nextLabel) {
    return { row, changed: false, approvalCarried: false };
  }
  const oldParsed = parsePromptNumberLabel(oldLabel);
  const nextParsed = parsePromptNumberLabel(nextLabel);
  if (!oldParsed || !nextParsed || nextParsed.base !== oldParsed.base || nextParsed.suffix.length !== 1) {
    throw new Error(`Dispatch suffix '${nextLabel}' must preserve canonical numeric base #${oldLabel}.`);
  }
  const nextMetadata = { ...(metadata && typeof metadata === 'object' ? metadata : parseMetadata(row)) };
  const after = {
    ...row,
    prompt_number: nextLabel,
    authoritative_prompt_number: nextLabel,
    content: relabelPromptTitle(row.content, oldLabel, nextLabel),
    metadata: nextMetadata,
  };
  const beforeHash = computeApprovalSubjectHash(row);
  const receipt = deriveCurrentReceipt(loadEvents(db, row.id));
  const verifiedSource = resolveDispatchApproval(row, { db, projectPolicy: readProjectDispatchPolicy(row.project, { projects: { [row.project]: getLiveProjectEntry(row.project) } }) });
  const carried = receipt
    && ['human_approved', 'policy_auto_approved'].includes(verifiedSource.authority)
    && text(receipt.approval_subject_hash) === beforeHash
    // Everything but the relabelled content must be the approved subject.
    && computeApprovalSubjectHash({ ...after, content: row.content }) === beforeHash
    ? receipt
    : null;
  if (carried) nextMetadata.approvalSubject = approvalSubjectPayload(after);
  const info = db.prepare(`UPDATE prompts
    SET prompt_number = ?, authoritative_prompt_number = ?, content = ?, metadata = ?
    WHERE id = ? AND prompt_number = ?`)
    .run(nextLabel, nextLabel, after.content, JSON.stringify(nextMetadata), row.id, row.prompt_number);
  if (info.changes !== 1) throw new Error(`Dispatch suffix compare-and-set failed for row ${row.id}.`);
  const ledgerLabel = recordPromptNumberLabelWithDb(db, {
    project: row.project,
    label: nextLabel,
    authorityNodeId: ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID,
    requestKey: `${ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID}:${row.project}:q${row.id}:${nextLabel}`,
    queueRowId: row.id,
  });
  if (carried) {
    const afterHash = computeApprovalSubjectHash(after);
    // Receipts order by approved_at, then a random id: the carried receipt must
    // sort after the one it replaces. It keeps the operator's approval time.
    const carriedAt = Date.parse(carried.approved_at);
    const reissued = insertReceipt(db, {
      queueRowId: row.id,
      promptNumber: nextLabel,
      projectId: row.project,
      approvalSubjectHash: afterHash,
      eventType: carried.event_type,
      actor: carried.actor,
      surface: carried.surface,
      nodeIdentity: carried.node_identity,
      parentReceiptId: carried.parent_receipt_id || null,
      coordinatorLineage: carried.coordinator_lineage || null,
      policySettingKey: carried.policy_setting_key || null,
      policySettingValue: carried.policy_setting_value ?? null,
      approvalContext: {
        kind: 'orbit_prompt_relabel',
        reason,
        fromLabel: oldLabel,
        toLabel: nextLabel,
        carriedReceiptId: carried.id,
        carriedSubjectHash: beforeHash,
      },
      approvedAt: Number.isFinite(carriedAt) ? new Date(carriedAt + 1).toISOString() : null,
    });
    db.prepare('UPDATE prompts SET approval_receipt_id = ?, approval_subject_hash = ? WHERE id = ?')
      .run(reissued.id, afterHash, row.id);
  }
  return {
    row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id),
    changed: true,
    approvalCarried: Boolean(carried),
    oldNumber: oldLabel,
    newNumber: nextLabel,
    ledgerAssignmentId: ledgerLabel.assignmentId,
  };
}

// Carry only a currently valid approval, in the native action's mutation transaction.
// The ledger outcome must already bind this exact replacement receipt.
export function carryNativeDependencyApproval(db, before, after, { operationId, receiptId }) {
  if (!db.inTransaction) throw new Error('Dependency approval renewal requires the mutation transaction.');
  const source = resolveDispatchApproval(before, { db });
  if (!['human_approved', 'policy_auto_approved'].includes(source.authority)) return null;
  if (computeApprovalSubjectHash({ ...after, content: before.content, depends_on: before.depends_on }) !== source.subjectHash) {
    throw new Error('Dependency action changed another approved field.');
  }
  const carried = source.receipt;
  const afterHash = computeApprovalSubjectHash(after);
  const at = Date.parse(carried.approved_at);
  const receipt = insertReceipt(db, {
    id: receiptId, queueRowId: after.id, promptNumber: after.prompt_number, projectId: after.project,
    approvalSubjectHash: afterHash, eventType: carried.event_type, actor: carried.actor,
    surface: carried.surface, nodeIdentity: carried.node_identity,
    parentReceiptId: carried.parent_receipt_id, coordinatorLineage: carried.coordinator_lineage,
    policySettingKey: carried.policy_setting_key, policySettingValue: carried.policy_setting_value,
    approvalContext: { kind: 'orbit_native_row_action', operationId,
      carriedReceiptId: carried.id, carriedSubjectHash: source.subjectHash },
    approvedAt: Number.isFinite(at) ? new Date(at + 1).toISOString() : null,
  });
  const meta = parseMetadata(after);
  meta.approvalSubject = approvalSubjectPayload(after);
  db.prepare('UPDATE prompts SET approval_receipt_id = ?, approval_subject_hash = ?, metadata = ? WHERE id = ?')
    .run(receipt.id, afterHash, JSON.stringify(meta), after.id);
  return receipt;
}

const REVOCATION_UNLAUNCHED = new Set(['pending_approval', 'pending_review', 'pending', 'queued', 'retrying',
  'waiting', 'blocked', 'blocked_usage', 'suspended', 'pending_confirmation']);
const REVOCATION_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'superseded', 'replaced', 'merged', 'done', 'shipped']);

/** Read-only, deterministic receipt graph. Historical edges remain in the
 * digest; independently reapproved rows are shown but their new authority is
 * not revoked by selecting an old unrelated receipt. */
export function previewApprovalRevocation(db, { project, receiptIds } = {}) {
  if (!project || !Array.isArray(receiptIds) || !receiptIds.length
    || receiptIds.some(id => typeof id !== 'string' || !id.trim())
    || new Set(receiptIds).size !== receiptIds.length) throw new Error('Invalid selected receipt identities.');
  const entry = getLiveProjectEntry(project);
  if (!entry) throw new Error('Revocation project is not registered.');
  const selected = [...receiptIds].sort();
  // Read only the selected closure and all historical/current events for its
  // rows. UNION prevents cycles. The LIMIT is the measured result cardinality,
  // not a truncation budget: every relevant event must participate in the hash.
  const closure = `WITH RECURSIVE graph(id) AS (
    SELECT id FROM queue_approval_receipts WHERE id IN (${selected.map(() => '?').join(',')})
    UNION
    SELECT r.id FROM queue_approval_receipts r JOIN graph g ON r.parent_receipt_id = g.id
      OR CASE WHEN json_valid(r.approval_context) THEN
        CASE WHEN json_extract(r.approval_context, '$.kind') IN ('orbit_prompt_relabel', 'orbit_native_row_action')
          THEN json_extract(r.approval_context, '$.carriedReceiptId') END END = g.id
  ), members AS (SELECT queue_row_id FROM queue_approval_receipts WHERE id IN (SELECT id FROM graph))`;
  const count = db.prepare(`${closure} SELECT COUNT(*) AS count FROM queue_approval_receipts
    WHERE queue_row_id IN (SELECT queue_row_id FROM members)`).get(...selected).count;
  const evidence = db.prepare(`${closure} SELECT r.*, EXISTS(SELECT 1 FROM graph g WHERE g.id = r.id) AS graph_member
    FROM queue_approval_receipts r WHERE r.queue_row_id IN (SELECT queue_row_id FROM members)
    ORDER BY r.rowid LIMIT ?`).all(...selected, count);
  const affected = new Set(evidence.filter(receipt => receipt.graph_member).map(receipt => receipt.id));
  const all = evidence.map(({ graph_member: _membership, ...receipt }) => receipt);
  const byId = new Map(all.map(receipt => [receipt.id, receipt]));
  for (const id of selected) {
    const receipt = byId.get(id);
    if (!receipt || receipt.project_id !== project || !['approved', 'auto_approved_by_policy'].includes(receipt.event_type)) {
      throw new Error('Selected receipt/project mismatch or non-granting evidence.');
    }
  }
  const edges = receipt => {
    let context = {};
    try { context = JSON.parse(receipt.approval_context || '{}'); } catch { /* legacy has no carried edge */ }
    return [receipt.parent_receipt_id, ['orbit_prompt_relabel', 'orbit_native_row_action'].includes(context.kind) ? context.carriedReceiptId : null].filter(Boolean);
  };
  const rowEvents = new Map();
  for (const receipt of all) {
    if (affected.has(receipt.id) && receipt.project_id !== project) throw new Error('Revocation lineage crosses project identity.');
    if (!rowEvents.has(receipt.queue_row_id)) rowEvents.set(receipt.queue_row_id, []);
    rowEvents.get(receipt.queue_row_id).push(receipt);
  }
  const graph = all.filter(receipt => affected.has(receipt.id));
  const rows = [...new Set(graph.map(receipt => receipt.queue_row_id))].sort((a, b) => a - b).map(id => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    if (!row || row.project !== project) throw new Error('Revocation graph row/project mismatch.');
    const events = rowEvents.get(id);
    const current = deriveCurrentReceipt(events);
    const active = Boolean(current && affected.has(current.id));
    // Launching/unknown states are reported with in-flight work. Historical
    // started_at belongs to prior attempts and must not authorize a retry.
    const unlaunched = REVOCATION_UNLAUNCHED.has(row.status) && row.launch_state !== 'running';
    const group = REVOCATION_TERMINAL.has(row.status) ? 'terminal' : unlaunched ? 'unlaunched' : 'running';
    return { id, number: row.prompt_number || null, title: text(row.content).split(/\r?\n/)[0], status: row.status,
      group, active, currentReceiptId: current?.id || null, hash: computeApprovalSubjectHash(row),
      authority: resolveDispatchApproval(row, { db }).authority, dependencies: row.depends_on || null,
      snapshotHash: sha256(stableJson(row)), evidenceHash: sha256(stableJson(events)) };
  });
  const subject = { action: 'revoke', project, projectIdentity: entry.id, projectName: entry.display_name || project,
    projectPath: entry.path, currentPolicy: readProjectDispatchPolicy(project, { projects: { [project]: entry } }).enabled,
    receiptIds: selected, graph: graph.map(receipt => ({ id: receipt.id, rowId: receipt.queue_row_id,
      event: receipt.event_type, parents: edges(receipt), evidenceHash: sha256(stableJson(receipt)) })), rows };
  const digest = sha256(stableJson(subject));
  return { ...subject, digest, unlaunched: rows.filter(row => row.group === 'unlaunched'),
    running: rows.filter(row => row.group === 'running'), terminal: rows.filter(row => row.group === 'terminal') };
}

export function revokeApprovalGraph(db, { preview, nativeCapability } = {}) {
  const capability = nativeCapabilityContext(nativeCapability, { owner: db, action: 'revoke',
    project: preview?.project, subjectHash: preview?.digest });
  if (!capability || !db.inTransaction) throw new Error('Revocation requires a native-confirmed atomic operation.');
  const current = previewApprovalRevocation(db, preview);
  if (current.digest !== preview.digest) throw new Error('Revocation preview changed during confirmation.');
  const receipts = [];
  for (const member of current.rows.filter(row => row.active)) {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(member.id);
    const receipt = insertReceipt(db, { queueRowId: row.id, projectId: row.project, promptNumber: row.prompt_number,
      approvalSubjectHash: member.hash, eventType: 'revoked', actor: 'operator', surface: 'native', nodeIdentity: null,
      approvalContext: { kind: 'native_revocation', operationId: capability.operationId, bootCdpState: capability.bootCdpState,
        revocationLineage: { selectedReceiptIds: current.receiptIds, sourceReceiptId: member.currentReceiptId, previewDigest: current.digest } } });
    receipts.push(receipt.id);
    if (member.group === 'unlaunched') db.prepare(`UPDATE prompts SET status = 'pending_approval', pre_approved = 0,
      approval_receipt_id = NULL, approval_subject_hash = NULL, approval_requirement = 'receipt_revoked',
      next_recheck_at = NULL WHERE id = ?`).run(member.id);
  }
  return { ok: true, operationId: capability.operationId, receipts, previewDigest: current.digest,
    reparks: current.rows.filter(row => row.active && row.group === 'unlaunched').map(row => row.id),
    running: current.running.map(row => row.id), terminal: current.terminal.map(row => row.id) };
}

export function revokeQueueApproval(db, {
  rowId,
  actor = 'operator',
  surface = 'dashboard',
  nodeIdentity = null,
  allowedStatuses = ['waiting'],
} = {}) {
  if (!db) return { ok: false, error: 'revokeQueueApproval requires a database' };
  const id = Number(rowId);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'revokeQueueApproval: invalid row id' };
  const normalizedSurface = assertSurface(surface);
  const allowedStatusSet = new Set(
    (Array.isArray(allowedStatuses) ? allowedStatuses : [allowedStatuses])
      .map(status => String(status || '').trim())
      .filter(Boolean),
  );

  const run = () => {
    const row = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id);
    if (!row) return { ok: false, error: `Entry #${id} not found` };
    if (!allowedStatusSet.has(String(row.status))) {
      if (allowedStatusSet.size === 1 && allowedStatusSet.has('waiting')) {
        return { ok: false, error: `Entry #${id} is '${row.status}', not waiting.` };
      }
      return { ok: false, error: `Entry #${id} is '${row.status}', not in an approval-revocable state.` };
    }
    const current = deriveCurrentReceipt(loadEvents(db, row.id));
    let receipt = null;
    if (current) {
      receipt = insertReceipt(db, {
        queueRowId: row.id,
        promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
        projectId: row.project,
        approvalSubjectHash: current.approval_subject_hash || computeApprovalSubjectHash(row),
        eventType: 'revoked',
        actor: text(actor).trim() || 'operator',
        surface: normalizedSurface,
        nodeIdentity,
      });
    }
    const update = db.prepare(`
      UPDATE prompts
         SET pre_approved = 0,
             approval_receipt_id = NULL,
             approval_subject_hash = NULL
       WHERE id = ? AND status = ?
    `).run(row.id, row.status);
    if (update.changes !== 1) throw new Error(`revokeQueueApproval: row ${id} changed before revocation`);
    return { ok: true, receipt, row: db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id) };
  };

  try {
    if (db.inTransaction) return run();
    if (typeof db.transaction === 'function') return db.transaction(run).immediate();
    return run();
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export function confirmPolicyAutoApprovalAtClaim(db, row, projectPolicy, {
  actor = 'system:project-policy',
  nodeIdentity = null,
} = {}) {
  if (!projectPolicy?.enabled) {
    return { ok: false, error: 'policy_disabled', authority: 'missing' };
  }
  const live = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(row.id);
  if (!live) return { ok: false, error: 'not-found' };
  // Refuse to MINT a policy receipt for a Session-origin row, not merely to honour
  // one. Guarding only the read path would let this function create the very
  // receipt that path then rejects, stranding the row instead of routing it to a
  // human.
  if (isAgentSessionOriginRow(db, live.id)) {
    return { ok: false, error: 'agent_session_origin_requires_fresh_human_receipt', authority: 'missing' };
  }
  if (String(live.status) === 'launching' || String(live.status) === 'running') {
    return { ok: false, error: 'already_launching' };
  }
  const current = resolveDispatchApproval(live, { db, projectPolicy });
  if (current.authority === 'policy_auto_approved' || current.authority === 'human_approved') {
    return { ok: true, reused: true, authority: current.authority, receipt: current.receipt, row: live };
  }
  if (current.authority !== 'missing') {
    return { ok: false, error: 'policy_cannot_approve_unverified_or_changed_work', authority: current.authority };
  }
  const result = approveQueueRow(db, {
    rowId: live.id,
    actor,
    surface: 'policy_claim',
    nodeIdentity,
    eventType: 'auto_approved_by_policy',
    policySettingKey: projectPolicy.settingKey || DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING,
    policySettingValue: projectPolicy.observedValue === undefined ? true : projectPolicy.observedValue,
    allowPendingHeld: true,
  });
  if (!result.ok) return result;
  return { ...result, authority: 'policy_auto_approved' };
}

export function issueDelegatedChildReceipt(db, {
  parentRow,
  childRow,
  actor = 'system:coordinator-delegate',
  nodeIdentity = null,
  projectPolicy = null,
} = {}) {
  if (!parentRow || !childRow) return { ok: false, error: 'missing parent or child' };
  const liveParent = db.prepare('SELECT * FROM prompts WHERE id = ?').get(parentRow.id);
  if (!liveParent || liveParent.project !== childRow.project) return { ok: false, error: 'parent_project_mismatch' };
  const parentResolution = resolveDispatchApproval(liveParent, { db, projectPolicy });
  if (parentResolution.authority !== 'human_approved' && parentResolution.authority !== 'policy_auto_approved') {
    return { ok: false, error: 'parent_has_no_delegatable_receipt', authority: parentResolution.authority };
  }
  const fallbackDelegation = isFallbackDelegation(liveParent, childRow);
  if (!fallbackDelegation && !coordinatorPlanMatchesChild(db, liveParent, childRow)) {
    return { ok: false, error: 'coordinator_plan_lineage_changed' };
  }
  if (fallbackDelegation
    ? fallbackExceedsParentReceiptScope(liveParent, childRow, parentResolution.receipt)
    : childExceedsApprovedCoordinatorOperation(childRow, parentResolution.receipt)) {
    recordDispatchApprovalRefusal(db, childRow, {
      authority: 'invalid',
      reason: 'child_exceeds_parent_operation',
    }, { source: 'coordinator-delegate' });
    return { ok: false, error: 'child_exceeds_parent_operation' };
  }
  return approveQueueRow(db, {
    rowId: childRow.id,
    actor,
    surface: 'coordinator_delegate',
    nodeIdentity,
    parentReceiptId: parentResolution.receipt.id,
    eventType: parentResolution.authority === 'policy_auto_approved' ? 'auto_approved_by_policy' : 'approved',
    policySettingKey: parentResolution.receipt.policy_setting_key,
    policySettingValue: parentResolution.receipt.policy_setting_value,
    projectPolicy,
    coordinatorLineage: {
      ...(parseCoordinatorLineage(parentResolution.receipt) || {}),
      parentReceiptId: parentResolution.receipt.id,
      parentSubjectHash: parentResolution.subjectHash,
      coordinatorId: liveParent.coordinator_id || childRow.coordinator_id || null,
      kind: fallbackDelegation ? 'fallback_child' : 'coordinator_child',
      ...(!fallbackDelegation && parseMetadata(liveParent).coordinatorApprovalPlan ? {
        subtaskId: db.prepare('SELECT id FROM subtasks WHERE queue_entry_id = ? AND coordinator_id = ?')
          .get(childRow.id, childRow.coordinator_id)?.id,
      } : {}),
      ...(fallbackDelegation ? {
        fallbackProviderScope: { provider: providerForApprovalScope(liveParent) },
      } : {}),
    },
  });
}

/**
 * Mint the same first-class human receipt used by normal approvals, but only
 * after the explicit Build & Ship handler has created this exact build row.
 */
export function issueShipBuildReceipt(db, {
  childRow,
  actor = 'operator',
  nodeIdentity = null,
} = {}) {
  if (!childRow || text(childRow.entry_type) !== 'build') {
    return { ok: false, error: 'ship_receipt_requires_build_row' };
  }
  const build = {
    project: text(childRow.project),
    version: text(childRow.build_version),
    platform: text(childRow.build_type),
    track: text(childRow.build_track),
    buildNumber: childRow.build_number == null ? null : Number(childRow.build_number),
  };
  if (!build.project || !build.version || !build.platform || !build.track || !Number.isSafeInteger(build.buildNumber) || build.buildNumber <= 0) {
    return { ok: false, error: 'ship_receipt_requires_complete_build_identity' };
  }
  return approveQueueRow(db, {
    rowId: childRow.id,
    actor,
    surface: 'ship',
    nodeIdentity,
    approvalContext: { kind: 'ship_build', build },
    allowPendingHeld: true,
  });
}

export function supersedeReceiptsForPayloadChange(db, row, {
  actor = 'system:payload-mutation',
  surface = 'dashboard',
  nodeIdentity = null,
} = {}) {
  if (!db || !row?.id) return { changed: false };
  const current = deriveCurrentReceipt(loadEvents(db, row.id));
  if (!current) return { changed: false };
  insertReceipt(db, {
    queueRowId: row.id,
    promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
    projectId: row.project,
    approvalSubjectHash: current.approval_subject_hash,
    eventType: 'superseded',
    actor,
    surface: APPROVAL_SURFACE_SET.has(surface) ? surface : 'dashboard',
    nodeIdentity,
  });
  db.prepare(`
    UPDATE prompts
       SET approval_receipt_id = NULL
     WHERE id = ?
  `).run(row.id);
  return { changed: true };
}

export function stampTestFixtureApproval(db, rowOrId, {
  actor = 'test:fixture',
  surface = 'test_fixture',
  nodeIdentity = 'test-node',
} = {}) {
  const row = typeof rowOrId === 'object'
    ? rowOrId
    : db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(rowOrId);
  if (!row) return { ok: false, error: 'not-found' };
  return approveQueueRow(db, {
    rowId: row.id,
    actor,
    surface,
    nodeIdentity,
    allowPendingHeld: true,
  });
}

export function maybeStampTestFixtureApproval(db, rowId) {
  if (!process.env.NODE_TEST_CONTEXT) return { skipped: true };
  if (process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP === '1') return { skipped: true };
  return stampTestFixtureApproval(db, rowId);
}

export function ensureDispatchApprovalSchema(db) {
  if (!db) return { legacyUnverified: 0, migrated: false };
  ensureNativeOperationSchema(db);
  const cols = columnNames(db, 'prompts');
  const addColumn = (name, ddl) => {
    if (!columnNames(db, 'prompts').includes(name)) {
      db.exec(ddl);
    }
  };
  addColumn('approval_requirement', `ALTER TABLE prompts ADD COLUMN approval_requirement TEXT`);
  addColumn('approval_policy_version', `ALTER TABLE prompts ADD COLUMN approval_policy_version INTEGER NOT NULL DEFAULT ${APPROVAL_POLICY_VERSION_CURRENT}`);
  addColumn('approval_receipt_id', `ALTER TABLE prompts ADD COLUMN approval_receipt_id TEXT`);
  addColumn('approval_subject_hash', `ALTER TABLE prompts ADD COLUMN approval_subject_hash TEXT`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_approval_receipts (
      id TEXT PRIMARY KEY,
      queue_row_id INTEGER NOT NULL,
      prompt_number TEXT,
      project_id TEXT NOT NULL,
      approval_subject_hash TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('approved', 'auto_approved_by_policy', 'revoked', 'superseded')),
      actor TEXT NOT NULL,
      surface TEXT NOT NULL,
      node_identity TEXT,
      approved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      parent_receipt_id TEXT,
      coordinator_lineage TEXT,
      policy_setting_key TEXT,
      policy_setting_value TEXT,
      approval_context TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_queue_approval_receipts_row
      ON queue_approval_receipts(queue_row_id, approved_at, id);
    CREATE TABLE IF NOT EXISTS queue_dispatch_approval_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT,
      event TEXT NOT NULL,
      reason TEXT,
      actor TEXT,
      source TEXT,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_queue_dispatch_approval_audit_row
      ON queue_dispatch_approval_audit(queue_row_id, created_at, id);
    CREATE TABLE IF NOT EXISTS queue_approval_schema_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      grandfather_migration_at TEXT,
      grandfathered_count INTEGER NOT NULL DEFAULT 0,
      waiting_preapproval_migration_at TEXT,
      waiting_preapproval_count INTEGER NOT NULL DEFAULT 0,
      legacy_unverified_migration_at TEXT,
      legacy_unverified_count INTEGER NOT NULL DEFAULT 0
    );
  `);

  if (!columnNames(db, 'queue_approval_receipts').includes('approval_context')) {
    db.exec(`ALTER TABLE queue_approval_receipts ADD COLUMN approval_context TEXT`);
  }

  if (!columnNames(db, 'queue_approval_schema_state').includes('waiting_preapproval_migration_at')) {
    db.exec(`ALTER TABLE queue_approval_schema_state ADD COLUMN waiting_preapproval_migration_at TEXT`);
  }
  if (!columnNames(db, 'queue_approval_schema_state').includes('waiting_preapproval_count')) {
    db.exec(`ALTER TABLE queue_approval_schema_state ADD COLUMN waiting_preapproval_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (!columnNames(db, 'queue_approval_schema_state').includes('legacy_unverified_migration_at')) {
    db.exec(`ALTER TABLE queue_approval_schema_state ADD COLUMN legacy_unverified_migration_at TEXT`);
  }
  if (!columnNames(db, 'queue_approval_schema_state').includes('legacy_unverified_count')) {
    db.exec(`ALTER TABLE queue_approval_schema_state ADD COLUMN legacy_unverified_count INTEGER NOT NULL DEFAULT 0`);
  }

  const existingState = db.prepare(`SELECT * FROM queue_approval_schema_state WHERE id = 1`).get();
  let legacyUnverified = Number(existingState?.legacy_unverified_count || 0);
  let migrated = !!existingState?.legacy_unverified_migration_at;
  if (!migrated) {
    // Old flags and transition labels cannot prove who approved the current
    // subject. Re-park only work that has not launched; leave terminal history
    // untouched. A retained receipt stays available for normal validation.
    const park = () => {
      const info = db.prepare(`
        UPDATE prompts
           SET status = 'pending_approval',
               approval_requirement = ?,
               ${columnNames(db, 'prompts').includes('pre_approved') ? 'pre_approved = 0,' : ''}
               approval_policy_version = ?
         WHERE status IN ('pending', 'queued', 'retrying', 'waiting', 'pending_approval', 'pending_review')
           AND NOT EXISTS (
             SELECT 1 FROM queue_approval_receipts receipt
              WHERE receipt.queue_row_id = prompts.id
           )
      `).run(LEGACY_UNVERIFIED_REQUIREMENT, APPROVAL_POLICY_VERSION_CURRENT);
      legacyUnverified = Number(info.changes || 0);
      db.prepare(`
        INSERT INTO queue_approval_schema_state (id, legacy_unverified_migration_at, legacy_unverified_count)
        VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
        ON CONFLICT(id) DO UPDATE SET
          legacy_unverified_migration_at = excluded.legacy_unverified_migration_at,
          legacy_unverified_count = excluded.legacy_unverified_count
      `).run(legacyUnverified);
    };
    if (typeof db.transaction === 'function') db.transaction(park).immediate();
    else park();
    migrated = true;
    try {
      console.log(`[queue] Migration: held ${legacyUnverified} unverified legacy queue row(s) for manual approval`);
    } catch { /* ignore */ }
  }

  installApprovalAttributionTrigger(db);
  return { legacyUnverified, migrated };
}

function installApprovalAttributionTrigger(db) {
  if (!tableExists(db, 'prompt_state_transitions')) return;
  db.exec(`
    DROP TRIGGER IF EXISTS prompts_state_transition_update;
    CREATE TRIGGER prompts_state_transition_update
    AFTER UPDATE OF status ON prompts
    FOR EACH ROW
    WHEN OLD.status IS NOT NEW.status
    BEGIN
      INSERT INTO prompt_state_transitions(
        queue_row_id, project, from_status, to_status, reason,
        actor, source, confirmation_action_id
      )
      VALUES (NEW.id, NEW.project, OLD.status, NEW.status,
        CASE
          WHEN NEW.terminal_reason IS NOT NULL THEN NEW.terminal_reason
          WHEN NEW.error IS NOT NULL THEN NEW.error
          ELSE 'status-transition'
        END,
        CASE
          WHEN OLD.status IN ('pending_approval', 'pending_review')
            AND NEW.status = 'pending'
            AND NEW.approval_receipt_id IS NOT NULL
          THEN COALESCE(
            (SELECT actor FROM queue_approval_receipts WHERE id = NEW.approval_receipt_id),
            'unattributed-db-writer'
          )
          WHEN OLD.status = 'pending_confirmation'
          THEN COALESCE(
            (SELECT actor FROM prompt_confirmation_actions WHERE id = NEW.coordinator_confirmation_action_id),
            'unattributed-confirmation-writer'
          )
          ELSE 'unattributed-db-writer'
        END,
        CASE
          WHEN OLD.status IN ('pending_approval', 'pending_review')
            AND NEW.status = 'pending'
            AND NEW.approval_receipt_id IS NOT NULL
          THEN COALESCE(
            (SELECT 'approval-receipt:' || surface FROM queue_approval_receipts WHERE id = NEW.approval_receipt_id),
            'direct-status-write'
          )
          WHEN OLD.status = 'pending_confirmation'
          THEN COALESCE(
            (SELECT source FROM prompt_confirmation_actions WHERE id = NEW.coordinator_confirmation_action_id),
            'direct-confirmation-write'
          )
          ELSE 'direct-status-write'
        END,
        CASE WHEN OLD.status = 'pending_confirmation' THEN NEW.coordinator_confirmation_action_id ELSE NULL END
      );
    END;
  `);
}

export function evaluateClaimDispatchApproval(db, row, {
  projectPolicy = null,
  nodeIdentity = null,
  source = 'claim-gate',
} = {}) {
  const live = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(row.id) || row;
  let resolution = resolveDispatchApproval(live, { db, projectPolicy });
  if (resolution.authority === 'missing' && projectPolicy?.enabled) {
    const created = confirmPolicyAutoApprovalAtClaim(db, live, projectPolicy, { nodeIdentity });
    if (created.ok) {
      const next = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(live.id);
      resolution = resolveDispatchApproval(next, { db, projectPolicy });
    }
  }
  if (['human_approved', 'policy_auto_approved'].includes(resolution.authority)) {
    return {
      allowed: true,
      resolution,
      row: db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(live.id) || live,
    };
  }
  if (resolution.authority === 'stale') {
    const transitioned = transitionStaleApprovalToActionable(db, live, resolution);
    if (transitioned) {
      const actionable = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(live.id));
      return {
        allowed: false,
        resolution,
        reason: 'approval-change-requires-approval',
        dispatchEligibility: buildDispatchEligibility(resolution),
        row: actionable,
      };
    }
  }
  recordDispatchApprovalRefusal(db, live, resolution, { source });
  return {
    allowed: false,
    resolution,
    reason: resolution.authority === 'stale'
      ? 'approval-receipt-stale'
      : resolution.authority === 'invalid'
        ? 'approval-receipt-invalid'
        : resolution.authority === 'legacy_unverified'
          ? 'approval-legacy-unverified'
          : 'approval-receipt-missing',
    dispatchEligibility: buildDispatchEligibility(resolution),
    row: live,
  };
}

export function isApprovalReceiptClaimRefusal(reason) {
  const value = String(reason || '');
  return value === 'approval-receipt-missing'
    || value === 'approval-receipt-stale'
    || value === 'approval-receipt-invalid'
    || value === 'approval-legacy-unverified'
    || value === 'approval-change-requires-approval';
}
