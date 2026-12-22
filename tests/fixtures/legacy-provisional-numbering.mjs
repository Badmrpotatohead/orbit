import { assignProvisionalPromptNumberWithDb, bindPromptNumberAssignmentWithDb } from '../../src/prompt-number-block-leases.js';

// Pre-8406 persisted shape. Production admission can no longer create this;
// historical rows must still recover on reconnect.
export function seedLegacyProvisional(db, { project, sourceNodeId, authorityNodeId }) {
  const provisional = assignProvisionalPromptNumberWithDb(db, { project, sourceNodeId, authorityNodeId });
  const row = db.prepare(`INSERT INTO prompts (project, content, status, prompt_number, metadata)
    VALUES (?, ?, 'pending', ?, ?)`).run(project,
    `[Orbit] Prompt #${provisional.number} — historical provisional`, String(provisional.number), JSON.stringify({
      promptNumberAssignmentId: provisional.assignmentId,
      promptNumberProvisional: true, promptNumberReconciliationRequired: true,
    }));
  const queued = { id: Number(row.lastInsertRowid) };
  bindPromptNumberAssignmentWithDb(db, provisional.assignmentId, queued.id);
  return { provisional, queued };
}
