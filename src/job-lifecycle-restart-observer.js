import { compareExactRegisteredProcess } from './process-identity-authority.js';
import { currentShadowServerInstanceId, observeJobLifecycleEvent } from './job-lifecycle-ledger.js';
import { readRestartObservationCandidates } from './job-lifecycle-reader.js';

export async function observeShadowLifecycleAfterRestart({
  db,
  serverInstanceId = currentShadowServerInstanceId,
  compareProcess = compareExactRegisteredProcess,
  limit = 50,
} = {}) {
  let candidates = [];
  try { candidates = readRestartObservationCandidates(db, { serverInstanceId, limit }); }
  catch { return Object.freeze({ observed: 0, unavailable: true }); }
  let observed = 0;
  for (const candidate of candidates) {
    let comparison = { verdict: 'unknown', reason: 'probe-unavailable' };
    try {
      comparison = await compareProcess(candidate.process_pid, candidate.exact_process_started_at || candidate.process_started_at);
    } catch { /* uncertainty is recorded, never recovered or mutated */ }
    let queueRecognizesRun = null;
    try {
      const row = db.prepare('SELECT id, status, session_id FROM prompts WHERE id = ?').get(candidate.queue_row_id);
      queueRecognizesRun = !!row && (!candidate.process_session_id || row.session_id === candidate.process_session_id);
    } catch { /* read failure is unknown */ }
    observeJobLifecycleEvent({
      queueRowId: candidate.queue_row_id,
      projectSlug: candidate.project_slug,
      runToken: candidate.run_token,
      attemptId: candidate.attempt_id,
      eventType: 'restart_process_observed',
      idempotencyKey: `restart:${serverInstanceId}:${candidate.id}`,
      sourceSubsystem: 'restart-survival-observer',
      serverInstanceId,
      processSessionId: candidate.process_session_id,
      processPid: candidate.process_pid,
      processStartedAt: candidate.process_started_at,
      reason: comparison.reason || comparison.signal || comparison.verdict,
      evidence: { result: comparison.verdict, queueRecognizesRun },
    });
    observed += 1;
    await new Promise(resolve => setImmediate(resolve));
  }
  return Object.freeze({ observed, unavailable: false });
}
