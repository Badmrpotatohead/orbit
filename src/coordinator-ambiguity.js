import { parseCoordinatorPrompt } from './coordinator-prompt-parser.js';

export const ERR_COORDINATOR_AMBIGUITY = 'ERR_COORDINATOR_AMBIGUITY';

export const COORDINATOR_AMBIGUITY_MESSAGE =
  'This prompt asks Orbit to run as a coordinator but does not use the structured coordinator format. Answer this pending queue row in place with `confirm-as-standard`, `confirm-as-coordinator`, or `cancel`. Orbit will never infer the answer from the prompt text; do not resubmit it.';

export const COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE =
  'This prompt has `coordinator: true` but no coordinator structure. A coordinator prompt must contain one or more numbered phase headings and numbered subtasks, for example:\n\n## Phase 1:\n**Subtask 1 — Build the API**\nImplement the API.\n\nAnswer this pending queue row in place with `confirm-as-standard`, `confirm-as-coordinator`, or `cancel`; do not resubmit it.';

export function hasCoordinatorHeader(content) {
  return String(content || '')
    .split(/\r?\n/)
    .slice(0, 10)
    .some(line => /^coordinator\s*:\s*true\s*$/i.test(String(line || '').trim()));
}

function _withoutFencedCode(content) {
  const kept = [];
  let inFence = false;
  for (const line of String(content || '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Detect only directive-position coordinator intent. Product/UI prose such as
 * "In Coordinator mode, enlarge the button" is topical context and must not
 * ask Orbit to choose a routing mode on the submitter's behalf.
 */
export function hasCoordinatorDirective(content) {
  const text = _withoutFencedCode(content);
  const lines = text.split(/\r?\n/);
  const routingLines = lines.slice(0, 10);
  if (routingLines.some((line) => _isCoordinatorRoutingHeaderLine(line))) return true;

  const title = routingLines[0] || '';
  if (/(?:^|[—–-]\s*)Coordinator\s*:/i.test(title)) return true;

  return [
    /\b(?:run|execute|queue|submit|process|handle|treat)\s+(?:this\s+)?(?:prompt\s+)?as\s+(?:a\s+)?coordinator\b/i,
    /\b(?:use|enable|invoke|start)\s+(?:the\s+)?coordinator(?:\s+mode)?\s+(?:for|to|on)\s+(?:this|the)\b/i,
  ].some((pattern) => pattern.test(text));
}

export function isCoordinatorChildSubmission(metadata = null) {
  if (!metadata || typeof metadata !== 'object') return false;
  return metadata.parent_id != null
    || metadata.parentId != null
    || metadata.coordinator_id != null
    || metadata.coordinatorId != null
    || metadata.subtask_id != null
    || metadata.subtaskId != null
    || metadata.source === 'coordinator';
}

export function shouldHoldForCoordinatorConfirmation(content, metadata = null) {
  const text = String(content || '');
  if (isCoordinatorChildSubmission(metadata)) return false;
  if (hasCoordinatorHeader(text)) return !parseCoordinatorPrompt(text);
  return hasCoordinatorDirective(text);
}

export function coordinatorConfirmationMessage(content) {
  return hasCoordinatorHeader(content)
    ? COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE
    : COORDINATOR_AMBIGUITY_MESSAGE;
}

export function coordinatorConfirmationRecipe(project, confirmId) {
  const id = Number(confirmId);
  const projectArg = JSON.stringify(String(project || ''));
  const standardCall = `orbit_queue_prompt({ project: ${projectArg}, confirm_id: ${id}, confirmation_action: "confirm-as-standard" })`;
  const coordinatorCall = `orbit_queue_prompt({ project: ${projectArg}, confirm_id: ${id}, confirmation_action: "confirm-as-coordinator" })`;
  return {
    confirm_id: id,
    standard: {
      tool: 'orbit_queue_prompt',
      arguments: { project: String(project || ''), confirm_id: id, confirmation_action: 'confirm-as-standard' },
      call: standardCall,
    },
    coordinator: {
      tool: 'orbit_queue_prompt',
      arguments: { project: String(project || ''), confirm_id: id, confirmation_action: 'confirm-as-coordinator' },
      call: coordinatorCall,
    },
    text: `confirm_id: ${id}\n\nConfirm as standard:\n${standardCall}\n\nConfirm as coordinator:\n${coordinatorCall}`,
  };
}

function _stripCoordinatorTitleSignal(line) {
  const text = String(line || '');
  if (!/(?:^|[—–-]\s*)Coordinator\s*:/i.test(text)) return text;
  return text
    .replace(/^(\s*)Coordinator\s*:\s*/i, '$1')
    .replace(/([—–-]\s*)Coordinator\s*:\s*/i, '$1')
    .replace(/[ \t]+$/g, '');
}

function _isCoordinatorRoutingHeaderLine(line) {
  const trimmed = String(line || '').trim();
  return /^coordinator\s*:\s*true\s*$/i.test(trimmed)
    || /^coordinatorMode\s*:/i.test(trimmed)
    || /^coordinator_mode\s*:/i.test(trimmed)
    || /^requestCoordinator\s*:\s*true\s*$/i.test(trimmed)
    || /^request_coordinator\s*:\s*true\s*$/i.test(trimmed)
    || /^queueCoordinator\s*:\s*true\s*$/i.test(trimmed)
    || /^queue_coordinator\s*:\s*true\s*$/i.test(trimmed);
}

export function stripCoordinatorHeader(content) {
  const lines = String(content || '').split(/\r?\n/);
  let inFence = false;
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && i === 0) {
      kept.push(_stripCoordinatorTitleSignal(line));
      continue;
    }
    if (!inFence && i < 10 && _isCoordinatorRoutingHeaderLine(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export function stripCoordinatorMetadata(metadata = null) {
  if (!metadata || typeof metadata !== 'object') return metadata;
  const next = { ...metadata };
  delete next.coordinatorAmbiguity;
  delete next.coordinatorAmbiguityKind;
  delete next.coordinatorHeaderWithoutStructure;
  delete next.coordinatorConfirmed;
  delete next.coordinatorMode;
  delete next.coordinator_mode;
  delete next.isCoordinator;
  delete next.coordinatorPrompt;
  delete next.parsedCoordinator;
  delete next.requestCoordinator;
  delete next.request_coordinator;
  delete next.queueCoordinator;
  delete next.queue_coordinator;
  delete next.coordinator_id;
  delete next.coordinatorId;
  delete next.parent_id;
  delete next.parentId;
  delete next.subtask_id;
  delete next.subtaskId;
  if (next.source === 'coordinator') delete next.source;
  return next;
}
