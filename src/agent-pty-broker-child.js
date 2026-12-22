import { createRequire } from 'node:module';
import { execFileSync } from './managed-child-process.js';
import { appendFileSync } from 'node:fs';
import {
  brokerControlOutcomeResult,
  brokerControlPayloadHash,
  brokerGrantFingerprint,
  ensureBrokerControlLedgerSchema,
  findExactSettledBrokerControl,
  issueBrokerControlRequest,
  openBrokerControlDatabase,
  readBrokerControlOutcome,
  recordBrokerControlConflict,
  safeControlFingerprint,
  safeOwnershipTupleEvidence,
  settleBrokerControlRequest,
} from './broker-control-ledger.js';
import { requestRuntimeReview } from './runtime-review.js';
import { ownershipTupleMismatches, ownershipTuplesMatch } from './ownership-grant-comparator.js';
import { join } from 'node:path';
import { orbitDir } from './paths.js';
import { listenRunnerPipe, writeRunnerFrame, recordRunnerGeneration, releaseRunnerGeneration } from './runner-transport.js';
import { RunnerOutputRing } from './runner-output-ring.js';
import { observeExit } from './exit-shadow.js';
import { BROKER_EXIT_CONTRACT, brokerExitAccepted, releaseBrokerExitJob } from './broker-exit-delivery.js';
import { appendPtyGeometryEvent } from './pty-capture-geometry.js';
import { createProcessTreeAuthority } from './process-tree-job-owner.js';
import { createAgentHostRuntime } from './agent-host-runtime.js';
import { cleanupAgentBrowserScope } from './agent-browser-runtime.js';

const require = createRequire(import.meta.url);
const ptys = new Map();
let shuttingDown = false;
const evidencePath = String(process.env.ORBIT_BROKER_TERMINATION_EVIDENCE_PATH || '').trim();
const ungrantedHardCapMs = Number.isFinite(Number(process.env.ORBIT_BROKER_UNGRANTED_HARD_CAP_MS))
  ? Math.max(1_000, Number(process.env.ORBIT_BROKER_UNGRANTED_HARD_CAP_MS))
  : 15 * 60_000;
const brokerGeneration = Number(process.env.ORBIT_BROKER_GENERATION || 0);
const controlDbPath = String(process.env.ORBIT_BROKER_CONTROL_DB_PATH || '').trim();
let controlDb = null;
let pipe = null;
let replySocket = null;
const completedSessions = new Map();
// Lifetime logs use the adoptable pipe too. The original server's stderr read
// end can disappear, so writing holder logs to it after adoption risks EPIPE.
const treeAuthority = createProcessTreeAuthority({ log: message => send({ type: 'process-tree-log', message }) });

function treeDescription(job) {
  if (!job) return null;
  return { runKey: job.runKey, queueRowId: job.queueRowId, sessionId: job.sessionId,
    platform: job.platform, mode: job.mode, owned: job.owned,
    jobId: job.jobId, holderPid: job.holderPid, holderIdentity: job.holderIdentity || null };
}

async function sessionDescription(state) {
  const job = treeAuthority.get(state.options.processTreeRunKey);
  let assigned = false;
  if (job && !job.closed) {
    try { assigned = !job.owned || (await job.memberPids()).includes(Number(state.pty.pid)); }
    catch { /* no holder response is not proof of containment */ }
  }
  return { sessionId: state.sessionId, pid: state.pty.pid, brokerGeneration,
    payloadAlive: ptys.get(state.sessionId) === state,
    processTree: job ? { ...treeDescription(job), assigned: assigned && !job.closed } : null,
    serverSessionId: state.options.serverSessionId || state.grant?.sessionId || null,
    queueRowId: state.options.queueRowId || state.grant?.queueRowId || null,
    cols: state.options.cols || 220, rows: state.options.rows || 50,
    rawTranscriptPath: state.options.rawTranscriptPath || null,
    processTreeRunKey: state.options.processTreeRunKey || null,
    transcriptPath: state.output.path, outputOffset: state.output.offset,
    grant: state.grant, exitDeliveryContract: BROKER_EXIT_CONTRACT, exitResult: state.exitResult || null };
}

function getControlDb() {
  if (!controlDbPath) return null;
  if (!controlDb) {
    controlDb = openBrokerControlDatabase(controlDbPath);
    ensureBrokerControlLedgerSchema(controlDb);
  }
  return controlDb;
}

function send(message) {
  if (pipe) {
    const state = ptys.get(message.sessionId) || completedSessions.get(message.sessionId);
    const recipients = replySocket ? [replySocket]
      : state ? state.subscribers : pipe.clients;
    for (const socket of recipients) {
      if (!socket.destroyed) writeRunnerFrame(socket, message);
    }
    return;
  }
  if (!process.connected) return;
  try { process.send(message); } catch { /* parent is gone */ }
}

function maybeExit() {
  if (shuttingDown && ptys.size === 0 && completedSessions.size === 0 && treeAuthority.openJobCount() === 0) {
    setImmediate(() => {
      if (pipe) {
        releaseRunnerGeneration(brokerGeneration);
        for (const socket of pipe.clients) socket.end?.();
        pipe.server.close(() => process.exit(0));
      } else process.exit(0);
    });
  }
}

function recordTerminationEvidence(evidence) {
  const record = { component: 'agent-pty-broker', brokerPid: process.pid, ...evidence };
  if (evidencePath) {
    try { appendFileSync(evidencePath, `${JSON.stringify(record)}\n`, 'utf8'); } catch { /* evidence also travels over IPC while connected */ }
  }
  send({ type: 'termination-evidence', ...record });
}

function normalizedGrant(grant) {
  const value = grant && typeof grant === 'object' ? grant : {};
  const normalized = {
    queueRowId: Number(value.queueRowId),
    project: String(value.project || ''),
    runToken: String(value.runToken || ''),
    intentToken: String(value.intentToken || ''),
    launchAttemptId: String(value.launchAttemptId || ''),
    sessionId: String(value.sessionId || ''),
    runnerType: String(value.runnerType || ''),
    pid: Number(value.pid),
    processStartIdentity: String(value.processStartIdentity || ''),
    serverInstanceId: String(value.serverInstanceId || ''),
    leaseDeadline: String(value.leaseDeadline || ''),
    maxAttemptDeadline: String(value.maxAttemptDeadline || ''),
  };
  const valid = Number.isSafeInteger(normalized.queueRowId) && normalized.queueRowId > 0
    && Number.isSafeInteger(normalized.pid) && normalized.pid > 0
    && Number.isFinite(Date.parse(normalized.maxAttemptDeadline))
    // processStartIdentity joins queueRowId/pid as non-required: #6802 registers
    // a launch on the live child handle Orbit holds and stamps the OS start
    // time onto the DB row lazily, so the grant issued at launch legitimately
    // carries none. The broker never interprets this field -- it matches the
    // tuple byte-for-byte -- and the tuple stays uniquely fenced by
    // intentToken, launchAttemptId, sessionId, runToken and pid, all of which
    // remain required.
    && Object.entries(normalized).every(([key, item]) => ['queueRowId', 'pid', 'processStartIdentity'].includes(key) || String(item).length > 0);
  return valid ? Object.freeze(normalized) : null;
}

function forceKillPtyTree(pty) {
  const pid = Number(pty?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('force-kill-pty-pid-invalid');
  let treeKillError = null;
  let treeKillAccepted = false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        // Keep a wedged taskkill invocation inside the hard-stop budget; the
        // node-pty handle is still force-closed immediately after this bound.
        timeout: 500,
      });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
    treeKillAccepted = true;
  } catch (error) {
    treeKillError = error;
  }
  let ptyKillAccepted = false;
  let ptyKillError = null;
  try {
    // Force-close node-pty's own session handle too. This promptly drives
    // onExit and remains a hard-stop fallback if taskkill itself wedges.
    pty.kill('SIGKILL');
    ptyKillAccepted = true;
  } catch (error) {
    ptyKillError = error;
    // A successful OS tree kill is authoritative. node-pty can report that the
    // already-dead process no longer exists while it closes its local handle.
  }
  const forceTermination = {
    treeKillAccepted,
    treeKillError: treeKillError?.message || null,
    treeKillTimedOut: treeKillError?.code === 'ETIMEDOUT' || treeKillError?.signal === 'SIGTERM',
    ptyKillAccepted,
    ptyKillError: ptyKillError?.message || null,
  };
  if (!treeKillAccepted && !ptyKillAccepted) {
    const error = treeKillError || ptyKillError || new Error('force-kill-pty-rejected');
    error.forceTermination = forceTermination;
    throw error;
  }
  return forceTermination;
}

function killPty(state, signal, evidence = {}, emitEvidence = true) {
  const pty = state?.pty;
  if (!pty) return false;
  const requestedSignal = typeof signal === 'string' ? signal : 'SIGTERM';
  try {
    const forceTermination = requestedSignal === 'SIGKILL'
      ? forceKillPtyTree(pty)
      : null;
    if (requestedSignal !== 'SIGKILL') pty.kill(process.platform === 'win32' ? undefined : requestedSignal);
    const result = {
      accepted: true,
      sessionId: state.sessionId,
      queueRowId: state.grant?.queueRowId || null,
      pid: pty.pid || null,
      signal: requestedSignal,
      ...(forceTermination ? { forceTermination } : {}),
      ...evidence,
    };
    if (emitEvidence) recordTerminationEvidence(result);
    return result;
  } catch (error) {
    const result = {
      accepted: false,
      sessionId: state.sessionId,
      queueRowId: state.grant?.queueRowId || null,
      pid: pty.pid || null,
      signal: requestedSignal,
      reason: 'pty-kill-failed',
      error: error?.message || String(error),
      ...(error?.forceTermination ? { forceTermination: error.forceTermination } : {}),
      ...evidence,
    };
    if (emitEvidence) recordTerminationEvidence(result);
    return result;
  }
}

function installGrant(state, suppliedGrant, requestId) {
  const grant = normalizedGrant(suppliedGrant);
  if (!grant || grant.pid !== Number(state?.pty?.pid)) {
    return {
      requestId,
      accepted: false,
      sessionId: state?.sessionId || null,
      pid: state?.pty?.pid || null,
      source: 'grant-install',
      reason: 'termination-grant-invalid',
    };
  }
  if (state.grant) {
    if (ownershipTuplesMatch(grant, state.grant)) {
      return {
        requestId,
        accepted: true,
        sessionId: state.sessionId,
        queueRowId: grant.queueRowId,
        pid: state.pty.pid,
        source: 'grant-install',
        reason: 'durable-termination-grant-already-installed-exact',
        maxAttemptDeadline: grant.maxAttemptDeadline,
      };
    }
    return {
      requestId,
      accepted: false,
      sessionId: state.sessionId,
      queueRowId: state.grant.queueRowId,
      pid: state.pty.pid,
      source: 'grant-install',
      reason: 'termination-grant-mismatched',
    };
  }
  state.grant = grant;
  if (state.ungrantedHardTimer) {
    clearTimeout(state.ungrantedHardTimer);
    state.ungrantedHardTimer = null;
  }
  const remainingMs = Math.max(0, Date.parse(grant.maxAttemptDeadline) - Date.now());
  state.runtimeReviewTimer = setTimeout(() => {
    state.runtimeReviewTimer = null;
    const database = getControlDb();
    const review = database
      ? requestRuntimeReview(database, {
          grant,
          source: 'broker-runtime-review-checkpoint',
          responsive: true,
        })
      : { ok: false, reason: 'runtime-review-database-unavailable' };
    // Elapsed time is never process-control authority. The detached broker keeps
    // the exact PTY alive even if no dashboard or controlling server is present.
    send({
      type: 'runtime-review-required',
      sessionId: state.sessionId,
      queueRowId: grant.queueRowId,
      launchAttemptId: grant.launchAttemptId,
      pid: state.pty.pid,
      accepted: review.ok === true,
      reason: review.reason || 'runtime-review-checkpoint-recorded',
      review: review.state || null,
    });
  }, remainingMs);
  state.runtimeReviewTimer.unref?.();
  return {
    requestId,
    accepted: true,
    sessionId: state.sessionId,
    queueRowId: grant.queueRowId,
    pid: state.pty.pid,
    source: 'grant-install',
    reason: 'durable-termination-grant-installed',
    maxAttemptDeadline: grant.maxAttemptDeadline,
  };
}

function controlPayload(message) {
  if (message?.type === 'release-exit') return { grant: message.grant, event: message.event };
  if (message?.type === 'install-termination-grant') return { grant: message.grant };
  if (message?.type === 'terminate') {
    return {
      grant: message.grant,
      signal: typeof message.signal === 'string' ? message.signal : 'SIGTERM',
      reason: String(message.reason || 'accepted-durable-termination-decision'),
    };
  }
  if (message?.type === 'abort-spawn') {
    return { signal: typeof message.signal === 'string' ? message.signal : undefined };
  }
  return {};
}

function requestIdentity(message) {
  const grant = message?.grant && typeof message.grant === 'object' ? message.grant : null;
  return {
    requestId: String(message?.requestId || ''),
    queueRowId: grant?.queueRowId ?? message?.queueRowId ?? null,
    launchAttemptId: grant?.launchAttemptId ?? message?.launchAttemptId ?? null,
    brokerSessionId: String(message?.sessionId || ''),
    brokerGeneration: Number(message?.brokerGeneration),
    controlMessageType: String(message?.type || ''),
    canonicalPayloadHash: String(message?.payloadHash || ''),
    pid: grant?.pid ?? message?.pid ?? null,
    runTokenFingerprint: grant ? safeControlFingerprint(grant.runToken, 'run') : (message?.runTokenFingerprint || null),
    grantFingerprint: grant ? brokerGrantFingerprint(grant) : (message?.grantFingerprint || null),
  };
}

function ensureDurableControlRequest(message) {
  const db = getControlDb();
  if (!db) return { ok: false, reason: 'broker-control-ledger-unavailable', db: null };
  const identity = requestIdentity(message);
  const computedHash = brokerControlPayloadHash(
    message.type,
    message.sessionId,
    message.brokerGeneration,
    controlPayload(message),
  );
  if (computedHash !== identity.canonicalPayloadHash) {
    const existing = readBrokerControlOutcome(db, identity.requestId);
    if (existing) {
      recordBrokerControlConflict(db, {
        requestId: identity.requestId,
        recordedPayloadHash: existing.canonical_payload_hash,
        conflictingPayloadHash: identity.canonicalPayloadHash || computedHash,
        brokerSessionId: identity.brokerSessionId,
        brokerGeneration: identity.brokerGeneration,
        reasonCode: 'canonical-payload-hash-invalid',
      });
    }
    return { ok: false, reason: 'canonical-payload-hash-invalid', db, identity, computedHash, existing };
  }
  let existing = readBrokerControlOutcome(db, identity.requestId);
  if (!existing) {
    issueBrokerControlRequest(db, identity);
    existing = readBrokerControlOutcome(db, identity.requestId);
    settleBrokerControlRequest(db, {
      requestId: identity.requestId,
      canonicalPayloadHash: identity.canonicalPayloadHash,
      terminalState: 'REJECTED',
      accepted: false,
      reasonCode: 'broker-request-not-parent-issued',
      result: { accepted: false, reason: 'broker-request-not-parent-issued' },
    });
    return { ok: false, reason: 'broker-request-not-parent-issued', db, identity, existing };
  }
  if (existing.canonical_payload_hash !== identity.canonicalPayloadHash) {
    recordBrokerControlConflict(db, {
      requestId: identity.requestId,
      recordedPayloadHash: existing.canonical_payload_hash,
      conflictingPayloadHash: identity.canonicalPayloadHash,
      brokerSessionId: identity.brokerSessionId,
      brokerGeneration: identity.brokerGeneration,
    });
    return { ok: false, reason: 'request-id-payload-mismatch', db, identity, existing };
  }
  if (existing.terminal_state) return { ok: true, replayed: true, db, identity, existing };
  const mismatch = existing.broker_session_id !== identity.brokerSessionId
    || Number(existing.broker_generation) !== identity.brokerGeneration
    || existing.control_message_type !== identity.controlMessageType
    || Number(existing.pid || 0) !== Number(identity.pid || 0)
    || String(existing.launch_attempt_id || '') !== String(identity.launchAttemptId || '')
    || String(existing.run_token_fingerprint || '') !== String(identity.runTokenFingerprint || '')
    || String(existing.grant_fingerprint || '') !== String(identity.grantFingerprint || '');
  if (mismatch || identity.brokerGeneration !== brokerGeneration) {
    const reason = identity.brokerGeneration !== brokerGeneration ? 'stale-broker-generation' : 'broker-control-identity-mismatch';
    settleBrokerControlRequest(db, {
      requestId: identity.requestId,
      canonicalPayloadHash: identity.canonicalPayloadHash,
      terminalState: 'REJECTED',
      accepted: false,
      reasonCode: reason,
      result: { accepted: false, reason },
    });
    return { ok: false, reason, db, identity, existing };
  }
  return { ok: true, replayed: false, db, identity, existing };
}

function settleControl(context, result, terminalState = result.accepted ? 'ACCEPTED' : 'REJECTED') {
  const settled = settleBrokerControlRequest(context.db, {
    requestId: context.identity.requestId,
    canonicalPayloadHash: context.identity.canonicalPayloadHash,
    terminalState,
    accepted: result.accepted === true,
    reasonCode: result.reason,
    result,
  });
  const durableResult = brokerControlOutcomeResult(settled.outcome) || result;
  recordTerminationEvidence({
    ...result,
    ...durableResult,
    requestId: context.identity.requestId,
    payloadHash: context.identity.canonicalPayloadHash,
  });
  return durableResult;
}

function rejectUndurableControl(message, context) {
  const result = {
    accepted: false,
    requestId: String(message?.requestId || ''),
    payloadHash: String(message?.payloadHash || ''),
    sessionId: String(message?.sessionId || ''),
    reason: context.reason,
    source: 'broker-control-validation',
  };
  if (context.db && context.identity && readBrokerControlOutcome(context.db, context.identity.requestId)?.terminal_state) {
    return recordTerminationEvidence({ ...result, ...brokerControlOutcomeResult(readBrokerControlOutcome(context.db, context.identity.requestId)) });
  }
  return recordTerminationEvidence(result);
}

function handleControlMessage(message, state) {
  const context = ensureDurableControlRequest(message);
  if (!context.ok) {
    rejectUndurableControl(message, context);
    return;
  }
  if (context.replayed) {
    recordTerminationEvidence({
      ...brokerControlOutcomeResult(context.existing),
      requestId: context.identity.requestId,
      sessionId: context.identity.brokerSessionId,
      source: 'broker-control-replay',
    });
    return;
  }
  if (message.type === 'release-exit') {
    const originalJob = completedSessions.get(message.event?.sessionId)?.processTreeJob;
    void releaseBrokerExitJob(context.db, message.event, brokerGeneration, treeAuthority, originalJob).then(result => {
      if (result.released) {
        settleControl(context, result, 'COMPLETED');
        completedSessions.delete(message.event.sessionId);
      }
      else recordTerminationEvidence({ ...result, pending: true, requestId: message.requestId });
      maybeExit();
    }).catch(error => recordTerminationEvidence({ accepted: false, pending: true,
      reason: error.message, requestId: message.requestId }));
    return;
  }
  if (message.type === 'install-termination-grant') {
    if (!state) {
      settleControl(context, {
        accepted: false,
        sessionId: message.sessionId,
        pid: message.grant?.pid || null,
        source: 'grant-install',
        reason: 'exact-child-not-present',
      });
      return;
    }
    settleControl(context, installGrant(state, message.grant, message.requestId));
    return;
  }
  if (message.type === 'terminate') {
    const suppliedGrant = normalizedGrant(message.grant);
    const requestedSignal = typeof message.signal === 'string' ? message.signal : 'SIGTERM';
    if (!state) {
      const prior = findExactSettledBrokerControl(context.db, {
        launchAttemptId: suppliedGrant?.launchAttemptId,
        brokerSessionId: message.sessionId,
        pid: suppliedGrant?.pid,
        grantFingerprint: context.identity.grantFingerprint,
        controlMessageType: 'terminate',
      });
      settleControl(context, {
        accepted: Boolean(prior),
        alreadyTerminated: Boolean(prior),
        sessionId: message.sessionId,
        pid: suppliedGrant?.pid || null,
        source: 'verified-termination',
        reason: prior ? 'exact-runner-already-terminated' : 'termination-target-unknown',
      }, prior ? 'COMPLETED' : 'REJECTED');
      return;
    }
    if (!state.grant || !ownershipTuplesMatch(suppliedGrant, state.grant)) {
      const mismatches = ownershipTupleMismatches(suppliedGrant, state.grant);
      settleControl(context, {
        accepted: false,
        sessionId: message.sessionId,
        queueRowId: state.grant?.queueRowId || suppliedGrant?.queueRowId || null,
        pid: state.pty?.pid || suppliedGrant?.pid || null,
        signal: message.signal || 'SIGTERM',
        source: 'verified-termination',
        reason: state.grant ? 'termination-grant-mismatched' : 'termination-grant-missing',
        mismatches,
        suppliedOwnership: safeOwnershipTupleEvidence(suppliedGrant),
        brokerOwnership: safeOwnershipTupleEvidence(state.grant),
      });
      return;
    }
    const priorSignalResult = state.terminationResults.get(requestedSignal);
    if (priorSignalResult) {
      settleControl(context, { ...priorSignalResult, reason: 'exact-runner-termination-replayed' }, 'COMPLETED');
      return;
    }
    // SIGTERM acceptance is only the graceful phase. It must never consume the
    // later SIGKILL request: a parked TUI can acknowledge a graceful broker close yet keep its
    // process tree alive, which made the verified authority's escalation a no-op.
    const terminationResult = killPty(state, requestedSignal, {
      requestId: message.requestId,
      source: 'verified-termination',
      reason: String(message.reason || 'accepted-durable-termination-decision'),
    }, false);
    state.terminationResults.set(requestedSignal, terminationResult);
    settleControl(context, terminationResult, terminationResult.accepted ? 'COMPLETED' : 'REJECTED');
    return;
  }
  if (message.type === 'abort-spawn') {
    if (state?.grant) {
      settleControl(context, {
        accepted: false,
        grantAccepted: true,
        sessionId: message.sessionId,
        queueRowId: state.grant.queueRowId,
        pid: state.pty.pid,
        source: 'pre-registration-abort',
        reason: 'accepted-grant-requires-verified-termination',
      });
    } else if (state) {
      const killed = killPty(state, message.signal, {
        requestId: message.requestId,
        source: 'pre-registration-abort',
        reason: 'fresh-local-spawn-handle',
      }, false);
      settleControl(context, killed, killed.accepted ? 'COMPLETED' : 'REJECTED');
    } else {
      settleControl(context, {
        accepted: true,
        alreadyTerminated: true,
        sessionId: message.sessionId,
        source: 'pre-registration-abort',
        reason: 'exact-ungranted-child-already-gone',
      }, 'COMPLETED');
    }
  }
}

async function spawnPty(sessionId, options = {}) {
  const requestingSocket = replySocket;
  if (!sessionId || ptys.has(sessionId)) {
    send({ type: 'spawn-error', sessionId, code: 'AGENT_PTY_BROKER_DUPLICATE', error: 'duplicate or missing PTY session id' });
    return;
  }
  const startedAt = process.hrtime.bigint();
  let agentHost = null;
  try {
    if (options.processTreeRunKey && !treeAuthority.get(options.processTreeRunKey)) {
      throw new Error('process-tree-preflight-job-missing');
    }
    const nodePty = require(options.nodePtyEntry || 'node-pty');
    if (options.agentHost) {
      if (process.platform !== 'darwin') throw new Error('Mac run host requested on another platform');
      agentHost = createAgentHostRuntime(options.agentHost);
      await agentHost.ready;
    }
    const pty = nodePty.spawn(options.command, Array.isArray(options.args) ? options.args : [], {
      name: 'xterm-256color',
      cols: options.cols ?? 220,
      rows: options.rows ?? 50,
      cwd: options.cwd,
      env: options.env,
      useConpty: options.useConpty,
    });
    const state = {
      sessionId,
      pty,
      grant: null,
      runtimeReviewTimer: null,
      ungrantedHardTimer: null,
      terminationResults: new Map(),
      options,
      agentHost,
      processTreeJob: treeAuthority.get(options.processTreeRunKey),
      subscribers: new Set(requestingSocket ? [requestingSocket] : []),
      output: new RunnerOutputRing(options.rawTranscriptPath || join(orbitDir, 'runner-transcripts', `${sessionId}.raw`)),
    };
    ptys.set(sessionId, state);
    if (options.rawTranscriptPath) appendPtyGeometryEvent(state.output.path, {
      offset: state.output.offset, cols: options.cols ?? 220, rows: options.rows ?? 50,
    });
    state.ungrantedHardTimer = setTimeout(() => {
      killPty(state, 'SIGKILL', {
        source: 'ungranted-hard-cap-expiry',
        reason: 'bounded-ungranted-runner-cost-containment',
      });
    }, ungrantedHardCapMs);
    pty.onData(data => {
      const frame = state.output.append(data);
      send({ type: 'data', sessionId, ...(pipe ? { ...frame, encoding: 'base64' } : { data }) });
    });
    pty.onExit(async ({ exitCode, signal }) => {
      if (state.runtimeReviewTimer) clearTimeout(state.runtimeReviewTimer);
      if (state.ungrantedHardTimer) clearTimeout(state.ungrantedHardTimer);
      if (state.agentHost) {
        await state.agentHost.close();
        const cleanup = cleanupAgentBrowserScope(options.agentHost.scopeDir, 'broker-pty-exit');
        if (options.agentHost.socketDir) cleanupAgentBrowserScope(options.agentHost.socketDir, 'broker-pty-exit');
        if (!cleanup.cleaned) send({ type: 'process-tree-log', message: `[agent-browser] q${options.queueRowId}: broker cleanup failed: ${cleanup.error}` });
      }
      ptys.delete(sessionId);
      state.exitResult = { exitCode, signal: signal ?? null, contract: BROKER_EXIT_CONTRACT,
        eventId: `broker-exit:${brokerGeneration}:${sessionId}`, sessionId, brokerGeneration,
        grant: state.grant,
        description: { sessionId, pid: pty.pid, serverSessionId: options.serverSessionId || state.grant?.sessionId,
          brokerPid: process.pid,
          queueRowId: options.queueRowId || state.grant?.queueRowId, cols: options.cols, rows: options.rows,
          transcriptPath: state.output.path, outputOffset: state.output.offset,
          processTreeRunKey: options.processTreeRunKey || null,
          processTree: treeDescription(state.processTreeJob) } };
      if (shuttingDown !== 'quit') completedSessions.set(sessionId, state);
      // Completed state lives only until the exact controller acknowledges exit.
      send({ type: 'exit', sessionId, ...state.exitResult });
      maybeExit();
    });
    send({
      type: 'spawned',
      sessionId,
      pid: pty.pid,
      exitDeliveryContract: BROKER_EXIT_CONTRACT,
      outputOffset: state.output.offset,
      metrics: {
        elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        brokerPid: process.pid,
        brokerUptimeSec: process.uptime(),
        activeSessions: ptys.size,
      },
    });
  } catch (error) {
    await agentHost?.close();
    send({
      type: 'spawn-error',
      sessionId,
      code: error?.code || error?.name || 'AGENT_PTY_BROKER_SPAWN_FAILED',
      error: error?.stack || error?.message || String(error),
    });
  }
}

function handleMessage(message, socket = replySocket) {
  const sessionId = String(message?.sessionId || '');
  // Capture the requesting connection before awaiting holder I/O. A reconnect
  // or a second controller cannot redirect the response to another socket.
  const reply = response => {
    if (socket) { if (!socket.destroyed) writeRunnerFrame(socket, response); }
    else send(response);
  };
  if (message?.type === 'process-tree') {
    void (async () => {
      const matchedJob = !message.runKey && message.serverSessionId && message.queueRowId
        ? treeAuthority.openRunKeys().map(key => treeAuthority.get(key)).find(job =>
          job.sessionId === message.serverSessionId && Number(job.queueRowId) === Number(message.queueRowId)) : null;
      const runKey = String(message.runKey || matchedJob?.runKey || '');
      let result;
      try {
        const job = treeAuthority.get(runKey);
        if (message.op === 'acquire' && !shuttingDown && runKey) {
          const acquired = job ? { ok: true, job, required: treeAuthority.required }
            : await treeAuthority.acquire({ runKey, queueRowId: message.queueRowId, sessionId: message.sessionId });
          if (acquired.ok && shuttingDown) {
            await acquired.job.close('shutdown-during-acquisition');
            result = { ok: false, code: 'job-already-closed', detail: 'broker shutdown during acquisition' };
            maybeExit();
          } else result = acquired.ok ? { ...acquired, job: treeDescription(acquired.job) } : acquired;
        } else if (message.op === 'close') {
          const members = message.onlyIfEmpty && job?.owned ? await job.memberPids() : [];
          result = members.length
            ? { closed: false, code: 'job-still-live', pids: members }
            : await treeAuthority.close(runKey, String(message.reason || 'run-end'));
          maybeExit();
        } else if (job && message.op === 'assign') {
          const state = [...ptys.values()].find(state => state.options.processTreeRunKey === runKey);
          result = state && Number(state.pty.pid) !== Number(message.pid)
            ? { ok: false, code: 'assign-refused', detail: 'payload PID mismatch' }
            : await job.assign(message.pid);
        } else if (job && message.op === 'members') {
          result = { ok: !job.closed, pids: job.owned ? await job.memberPids() : [] };
        } else result = { ok: false, code: 'job-already-closed', detail: 'run job unavailable' };
      } catch (error) { result = { ok: false, code: 'holder-exited', detail: error.message }; }
      reply({ type: 'process-tree-result', queryId: message.queryId, ...result });
    })();
    return;
  }
  if (message?.type === 'list-sessions') {
    void Promise.all([...ptys.values(), ...completedSessions.values()].map(sessionDescription)).then(sessions =>
      reply({ type: 'broker-sessions', queryId: message.queryId, ok: true,
        brokerPid: process.pid, brokerGeneration, sessions }));
    return;
  }
  if (message?.type === 'ack-exit') {
    const completed = completedSessions.get(sessionId);
    // The controller cannot acknowledge a queued, granted exit by claiming it
    // was accepted. Read the exact durable receipt ourselves before forgetting.
    if (completed?.exitResult?.grant) {
      try {
        if (message.eventId !== completed.exitResult.eventId) return;
        if (!brokerExitAccepted(getControlDb(), completed.exitResult)) {
          observeExit(controlDbPath, completed.exitResult, 'ack-refused');
          return;
        }
      } catch { return; }
      observeExit(controlDbPath, completed.exitResult, 'ack');
      return; // retain this resource obligation until confirmed release
    }
    completedSessions.delete(sessionId);
    maybeExit(); // acceptance retires output; only release-exit closes resources
    return;
  }
  if (message?.type === 'attach') {
    const state = ptys.get(sessionId) || completedSessions.get(sessionId);
    if (!state || !replySocket) return;
    try {
      state.output.replay(message.fromOffset, frame => send({ type: 'data', sessionId, ...frame, encoding: 'base64' }));
      state.subscribers.add(replySocket);
      send({ type: 'attached', sessionId, outputOffset: state.output.offset });
      if (state.exitResult) send({ type: 'exit', sessionId, ...state.exitResult });
    } catch (error) { send({ type: 'attach-error', sessionId, error: error.message }); }
    return;
  }
  if (message?.type === 'query-broker-state') {
    send({
      type: 'broker-state',
      queryId: String(message.queryId || ''),
      ok: true,
      brokerPid: process.pid,
      brokerGeneration,
      activePtys: ptys.size,
      grantedPtys: [...ptys.values()].filter(state => state.grant).length,
      shuttingDown,
    });
    return;
  }
  if (message?.type === 'query-control-result') {
    const db = getControlDb();
    const outcome = db ? readBrokerControlOutcome(db, message.requestId) : null;
    const payloadMatches = outcome?.canonical_payload_hash === String(message.payloadHash || '');
    send({
      type: 'control-result',
      queryId: String(message.queryId || ''),
      requestId: String(message.requestId || ''),
      payloadHash: String(message.payloadHash || ''),
      ...(payloadMatches
        ? brokerControlOutcomeResult(outcome)
        : { accepted: false, pending: false, reason: outcome ? 'request-id-payload-mismatch' : 'broker-control-request-not-issued' }),
    });
    return;
  }
  if (message?.type === 'spawn') {
    if (shuttingDown) {
      send({ type: 'spawn-error', sessionId, code: 'AGENT_PTY_BROKER_SHUTTING_DOWN', error: 'PTY broker is shutting down' });
      return;
    }
    spawnPty(sessionId, message.options);
    return;
  }
  const state = ptys.get(sessionId);
  const pty = state?.pty;
  if (message?.type === 'write') {
    try { pty?.write(String(message.data ?? '')); } catch { /* session owns error handling */ }
    return;
  }
  if (message?.type === 'resize') {
    if (state) { state.options.cols = Number(message.cols); state.options.rows = Number(message.rows); }
    if (state?.options.rawTranscriptPath) appendPtyGeometryEvent(state.output.path, {
      offset: state.output.offset, cols: Number(message.cols), rows: Number(message.rows),
    });
    try { pty?.resize(Number(message.cols), Number(message.rows)); } catch { /* best effort */ }
    return;
  }
  if (message?.type === 'install-termination-grant' || message?.type === 'release-exit') {
    handleControlMessage(message, state);
    return;
  }
  if (message?.type === 'terminate') {
    handleControlMessage(message, state);
    return;
  }
  if (message?.type === 'abort-spawn') {
    handleControlMessage(message, state);
    return;
  }
  if (message?.type === 'drain') {
    if (shuttingDown !== 'quit') shuttingDown = 'drain';
    maybeExit();
    return;
  }
  if (message?.type === 'shutdown') {
    shuttingDown = 'quit';
    void treeAuthority.closeAll('explicit-app-quit').then(() => {
      completedSessions.clear();
      maybeExit();
    });
  }
}

if (process.env.ORBIT_RUNNER_PIPE) {
  pipe = await listenRunnerPipe({
    path: process.env.ORBIT_RUNNER_PIPE,
    token: process.env.ORBIT_RUNNER_TOKEN,
    onMessage(message, socket) {
      replySocket = socket;
      try { handleMessage(message); } finally { replySocket = null; }
    },
    onDisconnect(socket) {
      for (const state of [...ptys.values(), ...completedSessions.values()]) state.subscribers.delete(socket);
    },
  });
  const record = { generation: brokerGeneration, helperPid: process.pid,
    kind: 'agent-pty-broker', pipePath: process.env.ORBIT_RUNNER_PIPE };
  recordRunnerGeneration(record);
  process.send?.({ type: 'broker-ready', record });
  process.disconnect?.();
} else process.on('message', handleMessage);

process.on('disconnect', () => {
  if (pipe) return;
  shuttingDown = true;
  maybeExit();
});

process.on('uncaughtException', error => {
  send({ type: 'broker-error', code: error?.code || 'AGENT_PTY_BROKER_EXCEPTION', error: error?.stack || String(error) });
  shuttingDown = true;
  maybeExit();
});
