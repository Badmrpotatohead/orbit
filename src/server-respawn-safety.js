import { queueDb } from './paths.js';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import { probeAgentPtyBrokers } from './agent-pty-broker-client.js';
import { ownershipTuplesMatch } from './ownership-grant-comparator.js';

const ACTIVE_RUN_STATUSES = [
  'launching', 'running', 'awaiting_input', 'needs_input', 'blocked_usage',
  'finalizing', 'verifying', 'integrating', 'publishing',
];

function ownershipTupleProblem(owner, prompt) {
  const pid = Number(owner.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'missing-pid';
  for (const field of ['project', 'run_token', 'intent_token', 'launch_attempt_id',
    'session_id', 'runner_type', 'server_instance_id']) {
    if (!String(owner[field] || '').trim()) return `missing-${field.replaceAll('_', '-')}`;
  }
  for (const field of ['lease_deadline', 'max_attempt_deadline']) {
    if (!Number.isFinite(Date.parse(owner[field] || ''))) return `invalid-${field.replaceAll('_', '-')}`;
  }
  let registration;
  try { registration = JSON.parse(owner.registration_evidence_json || 'null'); } catch { /* mismatch below */ }
  if (registration?.intentToken !== owner.intent_token) return 'registration-evidence-mismatch';
  if (prompt) {
    if (prompt.project !== owner.project) return 'project-mismatch';
    if (Number(prompt.owner_pid) !== pid) return 'queue-pid-mismatch';
    if (prompt.owner_session_id !== owner.session_id) return 'queue-session-mismatch';
    if (prompt.launch_attempt_id !== owner.launch_attempt_id) return 'queue-attempt-mismatch';
  }
  return null;
}

// Read-only: compatibility PID indexes are not ownership authority. An active
// queue row with unverifiable ownership blocks replacement; a historical record
// blocks only when its complete tuple still identifies the exact live process.
export async function readRespawnRunSafety({
  databasePath = queueDb,
  verifyIdentity = verifyProcessIdentity,
  listBrokerSessions = probeAgentPtyBrokers,
} = {}) {
  let db;
  const evidence = {
    currentLiveOwners: [], currentUnknownOwners: [], staleIncidents: [],
    releasedOwners: 0, terminatedOwners: 0, identityMismatches: [],
  };
  try {
    const { openNativeDatabase } = await import('./db-driver.js');
    db = openNativeDatabase(databasePath, { readonly: true, fileMustExist: true, timeout: 1000 });
    const active = db.prepare(`
      SELECT id, project, status, owner_pid, owner_session_id, launch_attempt_id
        FROM prompts WHERE status IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(', ')})
    `).all(...ACTIVE_RUN_STATUSES);
    const owners = db.prepare('SELECT * FROM runner_process_ownership').all();
    let brokerSessions = [];
    try { brokerSessions = (await listBrokerSessions()).sessions || []; } catch { /* pipe absence proves no ownership */ }
    const activeById = new Map(active.map(row => [row.id, row]));
    const ownerById = new Map(owners.map(row => [row.queue_row_id, row]));

    for (const prompt of active) {
      if (!ownerById.has(prompt.id)) {
        evidence.currentUnknownOwners.push({ queueRowId: prompt.id, reason: 'missing-ownership-record' });
      }
    }

    for (const owner of owners) {
      const queueRowId = owner.queue_row_id;
      const prompt = activeById.get(queueRowId);
      const state = owner.ownership_state;
      if (state === 'released' || state === 'terminated') {
        if (state === 'released') evidence.releasedOwners++;
        else evidence.terminatedOwners++;
        if (prompt) evidence.currentUnknownOwners.push({ queueRowId, reason: `owner-${state}` });
        continue;
      }

      const problem = ownershipTupleProblem(owner, prompt);
      if (problem) {
        if (prompt) {
          evidence.currentUnknownOwners.push({ queueRowId, reason: problem });
          if (problem.endsWith('-mismatch')) evidence.identityMismatches.push({ queueRowId, reason: problem });
        } else if (state === 'incident') {
          evidence.staleIncidents.push({ queueRowId, reason: problem });
        }
        continue;
      }

      let identity;
      const brokerOwner = brokerSessions.find(session => !session.exitResult
        && Number(session.pid) === Number(owner.pid)
        && session.serverSessionId === owner.session_id
        && ownershipTuplesMatch(session.grant, {
          queueRowId: owner.queue_row_id, project: owner.project, runToken: owner.run_token,
          intentToken: owner.intent_token, launchAttemptId: owner.launch_attempt_id,
          sessionId: owner.session_id, runnerType: owner.runner_type, pid: Number(owner.pid),
          processStartIdentity: owner.process_start_identity || '', serverInstanceId: owner.server_instance_id,
          leaseDeadline: owner.lease_deadline, maxAttemptDeadline: owner.max_attempt_deadline,
        }));
      if (brokerOwner) {
        evidence.currentLiveOwners.push({ queueRowId, pid: Number(owner.pid), status: prompt?.status || null,
          authority: 'authenticated-runner-pipe', brokerGeneration: brokerOwner.brokerGeneration });
        continue;
      }
      try {
        identity = await verifyIdentity({
          pid: Number(owner.pid),
          expectedStartedAt: owner.process_start_identity || null,
          expectedRegistrationToken: owner.run_token,
        });
      } catch {
        identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
      }
      if (identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
        evidence.currentLiveOwners.push({ queueRowId, pid: Number(owner.pid), status: prompt?.status || null });
      } else if (identity === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
        evidence.identityMismatches.push({ queueRowId, reason: 'process-start-identity-mismatch' });
        if (state === 'incident' && !prompt) evidence.staleIncidents.push({ queueRowId, reason: 'pid-reused' });
      } else if (identity === PROCESS_IDENTITY_RESULTS.DEAD) {
        if (state === 'incident' && !prompt) evidence.staleIncidents.push({ queueRowId, reason: 'process-gone' });
      } else if (prompt) {
        evidence.currentUnknownOwners.push({ queueRowId, reason: 'process-identity-unknown' });
      } else if (state === 'incident') {
        evidence.staleIncidents.push({ queueRowId, reason: 'process-identity-unknown' });
      }
    }
    return {
      safe: evidence.currentLiveOwners.length === 0 && evidence.currentUnknownOwners.length === 0,
      liveRunCount: evidence.currentLiveOwners.length,
      unknownOwners: evidence.currentUnknownOwners.length,
      ownershipEvidence: evidence,
    };
  } catch (error) {
    return {
      safe: false, liveRunCount: null, unknownOwners: null,
      ownershipEvidence: evidence,
      reason: `run-ownership-unavailable:${error.message}`,
    };
  } finally {
    db?.close();
  }
}

// /api/health responsiveness.maxMs: 2.66 s on 10/5 and 0.21 s on 10/6.
// Twenty seconds clears those legitimate stalls; adopted runner sessions now
// survive replacement, so live/unknown owners are no longer a restart gate.
export const SERVER_UNRESPONSIVE_RESTART_MS = 20_000;

export async function assessServerRespawn({ origin, readRuns, fetchImpl = globalThis.fetch,
  timeoutMs = SERVER_UNRESPONSIVE_RESTART_MS, unresponsiveSince = Date.now(), now = Date.now } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let responsiveness = 'unreachable';
  let dominantSignal = 'HTTP health probe failed';
  try {
    const response = await fetchImpl(`${origin}/api/health`, { cache: 'no-store', signal: controller.signal });
    // Even an HTTP error proves the event loop is answering requests.
    responsiveness = `responding:http-${response.status}`;
    dominantSignal = 'HTTP response';
    try {
      const health = await response.json();
      dominantSignal = health.pressure?.dominantFactor || health.pressureStatus || dominantSignal;
      responsiveness = { observed: responsiveness, reported: health.responsiveness ?? null };
    } catch { /* HTTP response itself is sufficient evidence */ }
  } catch (error) {
    if (error.name === 'AbortError') responsiveness = `timeout:${timeoutMs}ms`;
  } finally {
    clearTimeout(timer);
  }
  // Optional read-only diagnostics, never an ownership scan on the restart path.
  const runs = readRuns ? await readRuns() : {};
  const responding = typeof responsiveness === 'object' || responsiveness.startsWith('responding:');
  const unresponsiveMs = Math.max(0, now() - unresponsiveSince);
  const sustained = unresponsiveMs >= SERVER_UNRESPONSIVE_RESTART_MS;
  return {
    allowed: !responding && sustained,
    dominantSignal,
    responsiveness,
    liveRunCount: runs.liveRunCount,
    unknownOwners: runs.unknownOwners,
    ownershipEvidence: runs.ownershipEvidence,
    unresponsiveMs,
    reason: responding ? 'server-responding' : sustained ? 'server-unresponsive' : 'health-failure-window-pending',
  };
}
