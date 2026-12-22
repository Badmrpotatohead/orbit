import {
  ensureStallIncidentSchema,
  recordImmediateAutonomyAlarm,
} from './autonomy-stall-detector.js';

export const PROMPT_NUMBER_DISAGREEMENT_CONDITION = 'prompt-number-disagreement';

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * RECORD-only prompt-number disagreement alarm. One stable incident stays in
 * Needs You, while last_seen_at is updated at most once per project/day.
 */
export function recordPromptNumberDisagreementWithDb(db, {
  project,
  incoming,
  kept,
  source = 'prompt-number-authority',
  at = new Date().toISOString(),
} = {}) {
  const projectKey = String(project || '').trim().toLowerCase();
  const incomingNumber = positiveInteger(incoming);
  const keptNumber = positiveInteger(kept);
  if (!db?.prepare || !projectKey || incomingNumber == null || keptNumber == null || incomingNumber === keptNumber) {
    return { recorded: false, reason: 'invalid-disagreement' };
  }
  ensureStallIncidentSchema(db);
  const instanceKey = `project:${projectKey}`;
  const active = db.prepare(`
    SELECT id, last_seen_at
      FROM autonomy_stall_incidents
     WHERE condition_id = ? AND instance_key = ? AND cleared_at IS NULL
  `).get(PROMPT_NUMBER_DISAGREEMENT_CONDITION, instanceKey);
  const day = String(at).slice(0, 10);
  if (active && String(active.last_seen_at || '').slice(0, 10) === day) {
    return { recorded: false, rateLimited: true, incidentId: Number(active.id) };
  }
  const remedy = 'Inspect the project-owned dense prompt run and foreign-number evidence; repair the shared allocator authority rather than adding a per-project suppression workaround or blocking numbering.';
  const event = recordImmediateAutonomyAlarm(db, {
    conditionId: PROMPT_NUMBER_DISAGREEMENT_CONDITION,
    instanceKey,
    project: projectKey,
    entity: `${projectKey} prompt numbering disagreement`,
    diagnosis: `${projectKey} prompt-number authorities disagree: clustered/current #${incomingNumber}, competing #${keptNumber}. Remedy: ${remedy}`,
    clearDiagnosis: `Cleared: ${projectKey} prompt-number authorities agree again.`,
    metadata: {
      incomingNumber,
      keptNumber,
      source: String(source || 'prompt-number-authority'),
      remedy,
      posture: 'record',
    },
    at,
  });
  return { recorded: true, event };
}
