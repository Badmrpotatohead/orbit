import {
  classifyRetryIdentityAsync,
  decideRetryRoute,
  evaluateSameRowRetrySafety,
  normalizeSameRowRetryIdentity,
  RETRY_CLASSIFICATIONS,
  RETRY_RESPONSE_CODES,
} from './retry-identity.js';
import { dependencyBaselineBlockerFromRow } from './dependency-baseline-wait.js';
import { deliberatePreconditionStopFromRow } from './deliberate-precondition-stop.js';
export const AUTO_RELAUNCH_CANDIDATE_SQL = `SELECT * FROM prompts
 WHERE status = 'launch_failed'
    OR (status = 'launching' AND lower(COALESCE(launch_state, '')) = 'paused_launch_failed')
 ORDER BY project ASC, COALESCE(next_recheck_at, created_at) ASC, id ASC`;

// Row id -> the retry stop already logged for it; pruned to the live candidates
// every cycle, so it holds at most the parked rows.
const loggedRetryStops = new Map();

function isoMs(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function metadataObject(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(String(row?.metadata || '{}')); }
  catch { return {}; }
}

/**
 * The launch writer owns the retry budget. Once it parks a row at that cap,
 * unattended recovery must leave the row for the operator-facing manual Retry
 * action. A manually requested retry may intentionally create a fresh successor;
 * this maintenance loop may not erase the writer's terminal decision by doing so.
 */
export function automaticLaunchRetryCapReached(row) {
  const retry = metadataObject(row).launchRetry;
  if (!retry || String(retry.state || row?.launch_state || '').toLowerCase() !== 'paused_launch_failed') return false;
  const attempt = Number(retry.attempt);
  const maxAttempts = Number(retry.maxAttempts);
  return Number.isFinite(attempt) && Number.isFinite(maxAttempts)
    && maxAttempts > 0 && attempt >= maxAttempts;
}

function evidenceForLog(row, identity) {
  return {
    queueRowId: Number(row.id),
    project: row.project,
    classification: identity.classification,
    evidence: identity.evidence || [],
    history: identity.history || [],
    probeFailures: identity.probeFailures || [],
    runTruth: identity.runTruth || null,
  };
}

/**
 * Run one bounded unattended retry maintenance cycle. The caller injects the
 * exact same mutation/sanitization callback used by the manual retry route.
 */
export async function runAutoRelaunchRecoveryCycle({
  db,
  classify = classifyRetryIdentityAsync,
  normalizeIdentity = normalizeSameRowRetryIdentity,
  retrySameRow,
  deferDependencyWait = null,
  settleFailure = () => ({ ok: false, code: 'CANONICAL_SETTLEMENT_WRITER_REQUIRED' }),
  spawn = () => {},
  policyAllows = () => true,
  projectRootFor = () => null,
  activeCodeProcesses = null,
  now = new Date(),
  log = () => {},
} = {}) {
  if (!db?.prepare) throw new Error('auto relaunch recovery requires a database');
  if (typeof retrySameRow !== 'function') throw new Error('auto relaunch recovery requires the shared retry mutation');
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const relaunchedProjects = new Set();
  const result = { examined: 0, relaunched: [], deferred: [], refused: [] };
  const rows = db.prepare(AUTO_RELAUNCH_CANDIDATE_SQL).all();
  const candidateIds = new Set(rows.map(row => Number(row.id)));
  for (const id of loggedRetryStops.keys()) if (!candidateIds.has(id)) loggedRetryStops.delete(id);
  for (const row of rows) {
    const projectKey = String(row.project);
    if (relaunchedProjects.has(projectKey)) continue;
    result.examined += 1;
    const deliberateStop = deliberatePreconditionStopFromRow(row);
    if (deliberateStop) {
      result.refused.push({ queueRowId: Number(row.id), project: row.project, ...deliberateStop });
      log(`[auto-relaunch] decision=refused code=DELIBERATE_PRECONDITION_STOP queueRowId=${Number(row.id)} project=${JSON.stringify(row.project)} requiresHumanDecision=true`);
      continue;
    }
    const recheckMs = isoMs(row.next_recheck_at);
    if (recheckMs != null && Number.isFinite(nowMs) && recheckMs > nowMs) {
      result.deferred.push({ queueRowId: Number(row.id), project: row.project, code: 'BACKOFF' });
      log(`[auto-relaunch] decision=deferred code=BACKOFF queueRowId=${Number(row.id)} project=${JSON.stringify(row.project)} nextRecheckAt=${JSON.stringify(row.next_recheck_at)}`);
      continue;
    }
    const retryStop = metadataObject(row).launchRetry?.retryable === false
      ? 'AUTOMATIC_LAUNCH_RETRY_DISABLED'
      : automaticLaunchRetryCapReached(row) ? 'AUTOMATIC_LAUNCH_RETRY_CAP_REACHED' : null;
    if (retryStop) {
      const code = retryStop;
      result.refused.push({ queueRowId: Number(row.id), project: row.project, code });
      // #8630 — a parked row is refused identically on every cycle. State the
      // refusal once; the row's Retry action is the only thing that changes it.
      const stopKey = `${code}:${metadataObject(row).launchRetry?.attempt ?? ''}`;
      if (loggedRetryStops.get(Number(row.id)) !== stopKey) {
        loggedRetryStops.set(Number(row.id), stopKey);
        log(`[auto-relaunch] decision=refused code=${code} queueRowId=${Number(row.id)} project=${JSON.stringify(row.project)} manualRetryAvailable=true`);
      }
      continue;
    }
    loggedRetryStops.delete(Number(row.id));
    const dependencyBlocker = dependencyBaselineBlockerFromRow(row);
    if (dependencyBlocker) {
      const mutation = typeof deferDependencyWait === 'function'
        ? await deferDependencyWait(row, dependencyBlocker)
        : { ok: false, code: 'DEPENDENCY_WAIT_WRITER_REQUIRED' };
      const code = mutation?.ok ? 'DEPENDENCY_BASELINE_WAIT' : (mutation?.code || 'DEPENDENCY_WAIT_WRITER_REQUIRED');
      result.deferred.push({
        queueRowId: Number(row.id),
        project: row.project,
        code,
        retainedQueueRowId: Number(mutation?.retainedRowId || row.id),
      });
      log(`[auto-relaunch] decision=dependency-wait code=${code} queueRowId=${Number(row.id)} project=${JSON.stringify(row.project)} registered=false stage=${JSON.stringify(dependencyBlocker.lifecycleStage)}`);
      continue;
    }
    const rawIdentity = await classify({
      row,
      db,
      projectRoot: projectRootFor(row.project),
      activeCodeProcesses,
    });
    const safety = evaluateSameRowRetrySafety({ db, row, identity: rawIdentity });
    if (!safety.allowed) {
      const target = safety.code === RETRY_RESPONSE_CODES.ACTIVE_PROJECT_RUN ? result.deferred : result.refused;
      const evidence = evidenceForLog(row, rawIdentity);
      target.push({ queueRowId: Number(row.id), project: row.project, code: safety.code, evidence });
      log(`[auto-relaunch] decision=${target === result.deferred ? 'deferred' : 'refused'} code=${safety.code} ${JSON.stringify(evidence)}`);
      continue;
    }
    const identity = normalizeIdentity(rawIdentity);
    const decision = decideRetryRoute({ route: 'retry', ...identity, status: row.status });
    if (!decision.allowed || identity.classification !== RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK || !policyAllows(row, identity)) {
      const evidence = evidenceForLog(row, identity);
      const code = decision.body?.code || 'POLICY_REFUSAL';
      result.refused.push({ queueRowId: Number(row.id), project: row.project, code, evidence });
      log(`[auto-relaunch] decision=refused code=${code} ${JSON.stringify(evidence)}`);
      continue;
    }
    const evidence = evidenceForLog(row, identity);
    log(`[auto-relaunch] decision=relaunch ${JSON.stringify(evidence)}`);
    let mutation;
    try {
      mutation = await retrySameRow(row, evidence);
    } catch (error) {
      mutation = { ok: false, code: error?.code || 'RETRY_CREATION_FAILED', error };
    }
    if (!mutation?.ok) {
      const code = mutation?.code || 'RETRY_CREATION_FAILED';
      const settlement = await settleFailure(row, mutation);
      result.refused.push({
        queueRowId: Number(row.id),
        project: row.project,
        code,
        evidence,
        terminal: settlement?.ok === true,
        message: settlement?.message || null,
      });
      log(`[auto-relaunch] decision=terminal code=${code} queueRowId=${Number(row.id)} project=${JSON.stringify(row.project)} message=${JSON.stringify(settlement?.message || 'Automatic retry creation failed')}`);
      continue;
    }
    result.relaunched.push({ queueRowId: Number(row.id), project: row.project, evidence, idempotent: mutation.idempotent === true });
    relaunchedProjects.add(projectKey);
    if (!mutation.idempotent) await spawn(row.project, row.id);
  }
  return result;
}
