const PROMPT_LABEL_RE = /^\d+[a-z]*$/i;

function normalizePromptLabel(value) {
  if (value == null) return null;
  const label = String(value).trim().replace(/^#/, '').toLowerCase();
  return label && PROMPT_LABEL_RE.test(label) ? label : null;
}

export function isCoordinatorExecutionContent(content) {
  return /^COORDINATOR EXECUTION:/i.test(String(content || '').trim());
}

export function isCoordinatorChildRow(row) {
  return !!row?.coordinator_id && !isCoordinatorExecutionContent(row?.content);
}

export function coordinatorChildLabel(row = {}, subtask = null) {
  const coordinatorId = row?.coordinator_id ?? subtask?.coordinator_id ?? null;
  const subtaskId = subtask?.id ?? row?.subtask_id ?? null;
  if (coordinatorId && subtaskId) return `coord-${coordinatorId}-sub-${subtaskId}`;
  if (coordinatorId && row?.id) return `coord-${coordinatorId}-q${row.id}`;
  return null;
}

export function promptLabelEqualsQueueId(label, row) {
  const normalized = normalizePromptLabel(label);
  if (!normalized || row?.id == null) return false;
  return Number.parseInt(normalized, 10) === Number(row.id);
}

export function safeCoordinatorPromptLabel(row, label) {
  if (!isCoordinatorChildRow(row)) return normalizePromptLabel(label);
  return promptLabelEqualsQueueId(label, row) ? null : normalizePromptLabel(label);
}

export function shouldPersistCompletionQueueRowId(row) {
  return !isCoordinatorChildRow(row);
}

export function completionIdentityForRow(row = {}, parsedLabel = null, subtask = null) {
  const durable = safeCoordinatorPromptLabel(row, row?.prompt_number);
  if (durable) return { kind: 'prompt', label: durable };
  const parsed = safeCoordinatorPromptLabel(row, parsedLabel);
  if (parsed) return { kind: 'prompt', label: parsed };
  if (isCoordinatorChildRow(row)) {
    return { kind: 'coordinator-child', label: coordinatorChildLabel(row, subtask) };
  }
  return { kind: 'prompt', label: normalizePromptLabel(parsedLabel) };
}
