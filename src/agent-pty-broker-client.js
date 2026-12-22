import { spawn } from './managed-child-process.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { queueDb, orbitDir } from './paths.js';
import { StringDecoder } from 'node:string_decoder';
import { log as orbitLog } from './logger.js';
import { runnerCredentials, runnerPipePath, readRunnerGenerations, RunnerConnection } from './runner-transport.js';
import { BROKER_EXIT_CONTRACT, acceptBrokerExit, acceptedExitReplay, brokerExitReleasePayload, brokerExitReleaseRequestId, brokerExitReleaseReceipt, releaseBrokerExitByGenerationDeath, completeBrokerExitResources, pendingBrokerExits, recordBrokerExitSettlement, recordBrokerProcessOwner } from './broker-exit-delivery.js';
import {
  brokerControlOutcomeResult,
  brokerControlPayloadHash,
  brokerGrantFingerprint,
  ensureBrokerControlLedgerSchema,
  issueBrokerControlRequest,
  openBrokerControlDatabase,
  readBrokerControlOutcome,
  safeControlFingerprint,
} from './broker-control-ledger.js';

const DEFAULT_SPAWN_TIMEOUT_MS = 30_000;
const BUFFER_LIMIT_BYTES = 256 * 1024;
const WORKER_PATH = fileURLToPath(new URL('./agent-pty-broker-child.js', import.meta.url));

// PTY_HELPER_KINDS.AGENT_BROKER, inlined. See the bookkeeping note below: this
// module deliberately has NO static dependency on the registry.
const AGENT_BROKER_KIND = 'agent-pty-broker';

// ── Helper bookkeeping is entirely OFF the spawn path ──────────────────────
//
// This transport exists so that native PTY spawn waits never occupy the event
// loop, and its gate measures exactly that (≥3 ticks of a 1ms interval across a
// ~10ms spawn). On Windows timer granularity that assertion clears by roughly one
// tick, so it is the wrong place to spend anything at all — and helper reaping is
// pure housekeeping with no claim on a spawn's latency budget.
//
// So nothing about helper reaping is allowed to touch a spawn. Bookkeeping calls
// are appended to a queue and replayed, in order, on one deferred unref'd timer
// that also performs the dynamic imports. The delay is sound for identity
// purposes: the parent still holds the child handle, so the OS cannot reissue the
// helper's pid before we read its start time.
const BOOKKEEPING_DELAY_MS = 250;

async function defaultResolveHelperIdentity(pid) {
  const authority = await import('./process-identity-authority.js');
  return authority.processStartIdentityAsync(pid);
}

async function defaultHelperRegistry() {
  const module = await import('./pty-helper-registry.js');
  return module.ptyHelperRegistry;
}

function brokerError(message, detail = {}) {
  return Object.assign(new Error(message), detail);
}

function compact(value, maxChars = 500) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

export function createAgentPtyBroker({
  spawnWorker = spawn,
  workerPath = WORKER_PATH,
  spawnTimeoutMs = DEFAULT_SPAWN_TIMEOUT_MS,
  evidencePath = process.env.ORBIT_BROKER_TERMINATION_EVIDENCE_PATH,
  workerEnv = {},
  controlTimeoutMs = 2_000,
  controlDb = null,
  controlDbPath = queueDb,
  helperRegistry = null,
  registryRoot = orbitDir,
  resolveHelperIdentity = defaultResolveHelperIdentity,
  verifyExitProcess,
  log = message => console.log(message),
} = {}) {
  let worker = null;
  let launchingWorker = null;
  let workerGeneration = 0;
  const workers = new Map();
  let credentials = null;
  // Deferred, order-preserving bookkeeping queue. Every entry is a closure that
  // receives the registry; nothing here runs on a spawn.
  const bookkeepingQueue = [];
  let bookkeepingTimer = null;
  const enqueueBookkeeping = (operation) => {
    bookkeepingQueue.push(operation);
    if (bookkeepingTimer) return;
    bookkeepingTimer = setTimeout(() => {
      bookkeepingTimer = null;
      const pending = bookkeepingQueue.splice(0);
      void (async () => {
        let registry;
        try { registry = helperRegistry || await defaultHelperRegistry(); }
        catch { return; } // no registry means no reaping, never a broken spawn
        for (const run of pending) {
          try { await run(registry); } catch { /* bookkeeping is advisory */ }
        }
      })();
    }, BOOKKEEPING_DELAY_MS);
    bookkeepingTimer.unref?.();
  };
  let workerStderr = '';
  const sessions = new Map();
  const treeJobs = new Map(); // Remote handles only; the broker owns holder stdin.
  const replayedExits = new Set(); // Adoption replaces inventory-hydrate retries.
  const controlRequests = new Map();
  let ownedControlDb = controlDb;
  const getControlDb = () => {
    if (!ownedControlDb) ownedControlDb = openBrokerControlDatabase(controlDbPath);
    ensureBrokerControlLedgerSchema(ownedControlDb);
    return ownedControlDb;
  };

  const emitData = (state, data) => {
    const text = String(data ?? '');
    if (!text) return;
    if (!state.dataListeners.size) {
      state.bufferedData.push(text);
      state.bufferedBytes += Buffer.byteLength(text);
      while (state.bufferedBytes > BUFFER_LIMIT_BYTES && state.bufferedData.length) {
        state.bufferedBytes -= Buffer.byteLength(state.bufferedData.shift());
      }
      return;
    }
    for (const listener of state.dataListeners) {
      try { listener(text); } catch { /* listener-owned failure */ }
    }
  };

  const emitExit = (state, exitCode, signal, infrastructureFailure = null, event = null) => {
    if (state.exited) return;
    state.exited = true;
    state.exitResult = { exitCode, signal, ...(event ? { brokerExit: event } : {}), ...(infrastructureFailure ? { infrastructureFailure } : {}) };
    if (state.timer) clearTimeout(state.timer);
    sessions.delete(state.sessionId);
    for (const listener of state.exitListeners) {
      try { listener(state.exitResult); } catch { /* listener-owned failure */ }
    }
  };

  function disconnectGeneration(generation, cause, error) {
    const affected = [...sessions.values()].filter(state => state.brokerGeneration === generation);
    for (const state of affected) {
      if (!state.settled) rejectPending(state, error);
    }
    // Transport loss does not say anything about payload death. Reconnect once
    // in response to the socket event, then replay from each proxy's byte cursor.
    const connection = workers.get(generation);
    if (connection instanceof RunnerConnection) {
      void connection.connect().then(() => {
        for (const state of affected.filter(state => state.settled && !state.exited)) {
          connection.send({ type: 'attach', sessionId: state.sessionId, fromOffset: state.offset });
        }
      }).catch(() => {}); // boot adoption can reconnect later; never synthesize exit
    }
    for (const [requestId, pending] of controlRequests) {
      if (pending.brokerGeneration !== generation) continue;
      controlRequests.delete(requestId);
      pending.resolve({ accepted: null, reason: 'broker-disconnected', requestId, error: error?.message, reconciliationRequired: true });
    }
  }

  function rejectPending(state, error) {
    if (state.settled) return;
    state.settled = true;
    if (state.timer) clearTimeout(state.timer);
    sessions.delete(state.sessionId);
    state.reject(error);
  }

  function send(message, state = null) {
    const connection = state ? workers.get(state.brokerGeneration) : workers.get(message.brokerGeneration) || worker;
    if (!connection) return false;
    if (!(connection instanceof RunnerConnection) && !connection.connected) return false;
    try {
      connection.send(message, error => {
        if (error && state && !state.settled) {
          rejectPending(state, brokerError(`agent PTY broker IPC failed: ${compact(error.message || error)}`, {
            code: 'AGENT_PTY_BROKER_IPC_FAILED',
          }));
        }
      });
      return true;
    } catch (error) {
      if (state) rejectPending(state, brokerError(`agent PTY broker IPC failed: ${compact(error?.message || error)}`, {
        code: 'AGENT_PTY_BROKER_IPC_FAILED',
      }));
      return false;
    }
  }

  const requestControl = (state, type, payload = {}, timeoutMs = controlTimeoutMs, requestOptions = {}) => new Promise((resolve) => {
    const requestId = String(requestOptions.requestId || randomUUID());
    const brokerGeneration = Number(state.brokerGeneration || workerGeneration);
    const payloadHash = brokerControlPayloadHash(type, state.sessionId, brokerGeneration, payload);
    const grant = payload.grant && typeof payload.grant === 'object' ? payload.grant : null;
    const issue = issueBrokerControlRequest(getControlDb(), {
      requestId,
      queueRowId: grant?.queueRowId ?? requestOptions.queueRowId,
      launchAttemptId: grant?.launchAttemptId ?? requestOptions.launchAttemptId,
      brokerSessionId: state.sessionId,
      brokerGeneration,
      controlMessageType: type,
      canonicalPayloadHash: payloadHash,
      pid: grant?.pid ?? state.payloadPid,
      runTokenFingerprint: grant ? safeControlFingerprint(grant.runToken, 'run') : requestOptions.runTokenFingerprint,
      grantFingerprint: grant ? brokerGrantFingerprint(grant) : requestOptions.grantFingerprint,
    });
    if (!issue.ok) {
      resolve({ accepted: false, reason: issue.reason, requestId, payloadHash, protocolCorruption: issue.conflict === true });
      return;
    }
    if (typeof requestOptions.onIssued === 'function') {
      try {
        requestOptions.onIssued({
          requestId,
          payloadHash,
          brokerSessionId: state.sessionId,
          brokerGeneration,
          pid: grant?.pid ?? state.payloadPid ?? null,
          runTokenFingerprint: grant ? safeControlFingerprint(grant.runToken, 'run') : requestOptions.runTokenFingerprint ?? null,
          grantFingerprint: grant ? brokerGrantFingerprint(grant) : requestOptions.grantFingerprint ?? null,
        });
      } catch (error) {
        resolve({ accepted: null, reason: `broker-control-issued-callback-failed:${compact(error?.message || error)}`, requestId, payloadHash, reconciliationRequired: true });
        return;
      }
    }
    const timer = setTimeout(() => {
      controlRequests.delete(requestId);
      // The broker settles the durable ledger row BEFORE it sends the IPC reply
      // (agent-pty-broker-child.js settleControl). Under event-loop pressure the
      // reply can still be queued behind this timer, so a deadline does not by
      // itself mean the outcome is unknown. Measured 2026-10-06 (#7961 N): a
      // verified SIGTERM the broker had delivered — the PTY exited with
      // STATUS_CONTROL_C_EXIT — was recorded as signalAccepted:false because this
      // timer fired at 2012ms. Read the same ledger queryControlResult reads; only
      // a still-unsettled (or mismatched) request is reported as a deadline.
      let durable = null;
      try { if (type !== 'release-exit') durable = readBrokerControlOutcome(getControlDb(), requestId); } catch { durable = null; }
      if (durable?.terminal_state && durable.canonical_payload_hash === payloadHash) {
        resolve({ ...brokerControlOutcomeResult(durable), settledAfterReplyDeadline: true });
        return;
      }
      resolve({
        accepted: null,
        reason: 'broker-control-deadline',
        requestId,
        payloadHash,
        reconciliationRequired: true,
      });
    }, Math.max(1, Number(timeoutMs) || controlTimeoutMs));
    timer.unref?.();
    controlRequests.set(requestId, {
      brokerGeneration,
      resolve(result) {
        clearTimeout(timer);
        resolve(result);
      },
    });
    if (!send({
      type,
      sessionId: state.sessionId,
      brokerGeneration,
      requestId,
      payloadHash,
      queueRowId: grant?.queueRowId ?? requestOptions.queueRowId ?? null,
      launchAttemptId: grant?.launchAttemptId ?? requestOptions.launchAttemptId ?? null,
      pid: grant?.pid ?? state.payloadPid ?? null,
      runTokenFingerprint: grant ? safeControlFingerprint(grant.runToken, 'run') : requestOptions.runTokenFingerprint ?? null,
      grantFingerprint: grant ? brokerGrantFingerprint(grant) : requestOptions.grantFingerprint ?? null,
      ...payload,
    }, state)) {
      const pending = controlRequests.get(requestId);
      controlRequests.delete(requestId);
      pending?.resolve({
        accepted: null,
        reason: 'broker-disconnected',
        requestId,
        payloadHash,
        reconciliationRequired: true,
      });
    }
  });

  const queryControlResult = (requestId, payloadHash, timeoutMs = controlTimeoutMs) => new Promise((resolve) => {
    const durable = readBrokerControlOutcome(getControlDb(), requestId);
    if (!durable || durable.canonical_payload_hash !== String(payloadHash || '')) {
      resolve({ accepted: false, reason: durable ? 'request-id-payload-mismatch' : 'broker-control-request-not-issued', requestId, payloadHash });
      return;
    }
    const queryId = randomUUID();
    const brokerGeneration = Number(durable.broker_generation);
    const timer = setTimeout(() => {
      controlRequests.delete(queryId);
      resolve({ accepted: null, pending: true, reason: 'broker-control-query-deadline', requestId, payloadHash, reconciliationRequired: true });
    }, Math.max(1, Number(timeoutMs) || controlTimeoutMs));
    timer.unref?.();
    controlRequests.set(queryId, {
      brokerGeneration,
      resolve(result) {
        clearTimeout(timer);
        resolve(result);
      },
    });
    // Queries use the broker generation that issued the durable request.
    if (!send({ type: 'query-control-result', queryId, requestId, payloadHash, brokerGeneration })) {
      const pending = controlRequests.get(queryId);
      controlRequests.delete(queryId);
      pending?.resolve({ accepted: null, pending: true, reason: 'broker-disconnected', requestId, payloadHash, reconciliationRequired: true });
    }
  });

  const queryBrokerState = (timeoutMs = controlTimeoutMs, connection = worker, type = 'query-broker-state') => new Promise(resolve => {
    const queryId = randomUUID();
    const timer = setTimeout(() => {
      controlRequests.delete(queryId);
      resolve({ ok: false, reason: 'broker-state-query-deadline' });
    }, Math.max(1, Number(timeoutMs) || controlTimeoutMs));
    timer.unref?.();
    controlRequests.set(queryId, {
      brokerGeneration: Number(connection?.record?.generation ?? workerGeneration),
      resolve(result) {
        clearTimeout(timer);
        resolve(result);
      },
    });
    if (connection instanceof RunnerConnection) {
      void connection.connect().catch(() => { controlRequests.get(queryId)?.resolve({ ok: false, reason: 'broker-disconnected' }); controlRequests.delete(queryId); });
      connection.send({ type, queryId });
    } else if (!send({ type, queryId })) {
      controlRequests.delete(queryId);
      clearTimeout(timer);
      resolve({ ok: false, reason: 'broker-disconnected' });
    }
  });

  const requestTree = (connection, op, payload) => new Promise(resolve => {
    const queryId = randomUUID();
    // Reuse the spawn request ceiling: holder acquisition already has its
    // existing ready/assignment deadlines inside the broker.
    const timer = setTimeout(() => {
      controlRequests.delete(queryId);
      resolve({ ok: false, code: 'assign-timeout', detail: 'broker tree request deadline' });
    }, spawnTimeoutMs);
    controlRequests.set(queryId, {
      brokerGeneration: Number(connection?.record?.generation ?? workerGeneration),
      resolve(result) { clearTimeout(timer); resolve(result); },
    });
    try { connection.send({ type: 'process-tree', queryId, op, ...payload }); }
    catch (error) {
      controlRequests.delete(queryId);
      clearTimeout(timer);
      resolve({ ok: false, code: 'holder-exited', detail: compact(error.message) });
    }
  });

  const treeProxy = (connection, description) => {
    let closed = false;
    const { runKey } = description;
    const job = Object.freeze({
      ...description,
      get closed() { return closed; },
      assign: pid => requestTree(connection, 'assign', { runKey, pid }),
      async memberPids() {
        const result = await requestTree(connection, 'members', { runKey });
        if (!result.ok) throw new Error(result.detail || result.code || 'broker tree unavailable');
        return result.pids;
      },
      async close(reason = 'run-end') {
        if (closed) return { closed: true, alreadyClosed: true, reason };
        const result = await requestTree(connection, 'close', { runKey, reason,
          onlyIfEmpty: /^(run-end|terminal-|accepted-exit)/.test(reason) });
        if (result.closed) {
          closed = true;
          if (treeJobs.get(runKey) === job) treeJobs.delete(runKey);
        }
        return result;
      },
    });
    treeJobs.set(runKey, job);
    return job;
  };

  const acquireProcessTreeJob = async (options = {}) => {
    try {
      if (!launchingWorker) launchingWorker = ensureWorker().finally(() => { launchingWorker = null; });
      const connection = await launchingWorker;
      const result = await requestTree(connection, 'acquire', options);
      if (!result.ok) return result;
      return { ...result, job: treeProxy(connection, result.job) };
    } catch (error) {
      return { ok: false, code: 'holder-spawn-failed', detail: compact(error.message) };
    }
  };

  const releaseExit = async event => {
    const prior = brokerExitReleaseReceipt(getControlDb(), event);
    if (prior) return Promise.resolve(prior); // server bookkeeping crash window
    if (!recordBrokerExitSettlement(getControlDb(), event)) return Promise.resolve({ accepted: false, reason: 'exit-settlement-pending' });
    const record = workers.get(event.brokerGeneration)?.record
      || readRunnerGenerations(registryRoot).find(candidate => candidate.generation === event.brokerGeneration)
      || { generation: event.brokerGeneration, helperPid: event.description?.brokerPid };
    const death = await releaseBrokerExitByGenerationDeath(getControlDb(), event, record, verifyExitProcess);
    if (death) return death;
    return requestControl({ sessionId: event.sessionId, brokerGeneration: event.brokerGeneration,
      payloadPid: event.grant.pid }, 'release-exit', brokerExitReleasePayload(event), controlTimeoutMs,
    { requestId: brokerExitReleaseRequestId(event) });
  };

  const createProxy = (state, message) => ({
    pid: Number(message.pid) || null,
    cols: Number(state.options.cols) || 220,
    rows: Number(state.options.rows) || 50,
    _workerPid: workers.get(state.brokerGeneration)?.pid || null,
    _brokerSessionId: state.sessionId,
    _brokerGeneration: state.brokerGeneration || workerGeneration,
    _brokerExitContract: message.exitDeliveryContract || state.options.exitDeliveryContract || null,
    _brokerExitEvent: () => state.exitResult?.brokerExit || null,
    _workerSpawnMetrics: message.metrics || null,
    _brokerOwnsRawTranscript: Boolean(state.options.rawTranscriptPath),
    closeProcessTreeJob(reason = 'run-end-observed-close') {
      const event = state.exitResult?.brokerExit;
      if (event) return releaseExit(event);
      const runKey = state.options.processTreeRunKey || state.options.processTree?.runKey;
      const job = treeJobs.get(runKey);
      if (job) return job.close(reason);
      return requestTree(workers.get(state.brokerGeneration), 'close', {
        runKey,
        serverSessionId: state.options.serverSessionId || state.options.grant?.sessionId,
        queueRowId: state.options.queueRowId || state.options.grant?.queueRowId,
        reason, onlyIfEmpty: true,
      });
    },
    onData(listener) {
      state.dataListeners.add(listener);
      if (state.bufferedData.length) {
        const buffered = state.bufferedData.splice(0);
        state.bufferedBytes = 0;
        for (const chunk of buffered) {
          try { listener(chunk); } catch { /* listener-owned failure */ }
        }
      }
      return { dispose: () => state.dataListeners.delete(listener) };
    },
    onExit(listener) {
      state.exitListeners.add(listener);
      if (state.exited) queueMicrotask(() => listener(state.exitResult));
      return { dispose: () => state.exitListeners.delete(listener) };
    },
    write(data) { return send({ type: 'write', sessionId: state.sessionId, data: String(data ?? '') }, state); },
    resize(cols, rows) { return send({ type: 'resize', sessionId: state.sessionId, cols, rows }, state); },
    kill(signal, options = {}) {
      return requestControl(state, 'abort-spawn', {
        signal: typeof signal === 'string' ? signal : undefined,
      }, controlTimeoutMs, options);
    },
    installTerminationGrant(grant, options = {}) {
      return requestControl(state, 'install-termination-grant', { grant }, controlTimeoutMs, options);
    },
    terminateVerified(grant, signal, reason, options = {}) {
      return requestControl(state, 'terminate', {
        grant,
        signal: typeof signal === 'string' ? signal : 'SIGTERM',
        reason: String(reason || 'accepted-durable-termination-decision'),
      }, controlTimeoutMs, options);
    },
    queryControlResult,
    unref() { /* the shared broker lifetime belongs to Orbit, not one PTY */ },
  });

  async function ensureWorker() {
    if (worker?.connected) return worker;
    if (worker instanceof RunnerConnection) { await worker.connect(); return worker; }
    const nativeTransport = spawnWorker === spawn;
    if (nativeTransport) credentials ||= await runnerCredentials(registryRoot);
    const generation = nativeTransport ? randomBytes(6).readUIntBE(0, 6) : ++workerGeneration;
    workerGeneration = generation;
    workerStderr = '';
    const pipePath = nativeTransport ? runnerPipePath(credentials.userSid, generation, registryRoot) : null;
    const child = spawnWorker(process.execPath, [workerPath], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      // The broker preserves exact PTY ownership across server loss. Keep it out
      // of the server's process group so a server restart cannot tear down an
      // owned PTY while its durable runtime review awaits an operator.
      detached: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ...(evidencePath ? { ORBIT_BROKER_TERMINATION_EVIDENCE_PATH: evidencePath } : {}),
        ORBIT_BROKER_CONTROL_DB_PATH: String(controlDbPath),
        ORBIT_BROKER_GENERATION: String(generation),
        ...(nativeTransport ? { ORBIT_CONFIG_DIR: registryRoot, ORBIT_RUNNER_PIPE: pipePath, ORBIT_RUNNER_TOKEN: credentials.token } : {}),
        ...workerEnv,
      },
    });
    worker = nativeTransport ? new RunnerConnection({ generation, helperPid: child.pid, pipePath }, credentials.token, child) : child;
    workers.set(generation, worker);
    if (nativeTransport) {
      child.on('message', message => {
        if (message?.type === 'broker-ready') void worker.connect().catch(error => worker.emit('error', error));
      });
      child.on('error', error => worker.emit('error', error));
    }
    const ownedWorker = worker;
    const brokerPid = ownedWorker?.pid || null;
    // `reapWhenPayloadsGone` is false: the shared broker legitimately idles with
    // zero ptys between agent sessions. Only an explicitly superseded generation
    // is ever an orphan candidate.
    if (brokerPid) {
      enqueueBookkeeping(async (registry) => {
        // `reapWhenPayloadsGone: false` — the shared broker legitimately idles with
        // zero ptys between agent sessions. Only an explicitly superseded
        // generation is ever an orphan candidate.
        registry.record({
          helperPid: brokerPid,
          kind: AGENT_BROKER_KIND, pipePath, generation,
          ownerKey: `agent-pty-broker:gen${generation}`,
          label: `agent-pty-broker-gen${generation}`,
          reapWhenPayloadsGone: false,
        });
        const identity = await resolveHelperIdentity(brokerPid);
        // No identity means the reaper will never touch this pid.
        if (identity) registry.attachHelperIdentity(brokerPid, identity);
      });
    }
    ownedWorker.stderr?.on?.('data', chunk => {
      workerStderr = `${workerStderr}${String(chunk || '')}`.slice(-4096);
    });
    bindWorker(ownedWorker, generation, brokerPid);
    return worker;
  }

  function bindWorker(ownedWorker, generation, brokerPid) {
    ownedWorker.on('message', message => {
      if (workers.get(generation) !== ownedWorker) return;
      if (message?.type === 'process-tree-log') { log(message.message); return; }
      if (message?.type === 'termination-evidence' || message?.type === 'control-result' || message?.type === 'broker-state' || message?.type === 'broker-sessions' || message?.type === 'process-tree-result') {
        const pendingKey = String(message.queryId || message.requestId || '');
        const pending = controlRequests.get(pendingKey);
        if (pending) {
          controlRequests.delete(pendingKey);
          pending.resolve(message);
        }
        return;
      }
      const state = sessions.get(String(message?.sessionId || ''));
      if (message?.type === 'broker-error') {
        const error = brokerError(`agent PTY broker failed: ${compact(message.error || workerStderr)}`, {
          code: message.code || 'AGENT_PTY_BROKER_ERROR',
        });
        disconnectGeneration(generation, message.code || 'broker-error', error);
        return;
      }
      if (!state) return;
      if (message?.type === 'data') {
        if (message.encoding === 'base64') {
          const bytes = Buffer.from(message.data, 'base64');
          if (message.toOffset <= state.offset) return;
          if (message.fromOffset > state.offset) { state.error = 'runner-output-gap'; return; }
          const fresh = bytes.subarray(Math.max(0, state.offset - message.fromOffset));
          state.offset = message.toOffset;
          emitData(state, state.decoder.write(fresh));
        } else emitData(state, message.data);
      }
      if (message?.type === 'spawned' && !state.settled) {
        state.settled = true;
        state.offset = Number(message.outputOffset) || 0;
        if (state.timer) clearTimeout(state.timer);
        const payloadPid = Number(message.pid) || null;
        state.brokerGeneration = generation;
        if (payloadPid && brokerPid) {
          state.payloadPid = payloadPid;
          enqueueBookkeeping(async (registry) => {
            registry.addPayload(brokerPid, payloadPid);
            const identity = await resolveHelperIdentity(payloadPid);
            // An unidentifiable payload counts as ALIVE and preserves the broker.
            if (identity) registry.attachPayloadIdentity(brokerPid, payloadPid, identity);
          });
        }
        // Resolve on a later timer turn so concurrent callers and request
        // timers get a measurable event-loop opportunity even with an
        // in-memory/fake worker that answers both spawns in one callback turn.
        setTimeout(() => state.resolve(createProxy(state, message)), 2);
      }
      if (message?.type === 'spawn-error') {
        const error = brokerError(`agent PTY spawn failed: ${compact(message.error || workerStderr || 'unknown error')}`, {
          code: message.code || 'AGENT_PTY_BROKER_SPAWN_FAILED',
        });
        if (!state.settled) rejectPending(state, error);
        else emitExit(state, 1, 'spawn-error');
      }
      if (message?.type === 'exit') {
        if (message.contract === BROKER_EXIT_CONTRACT && message.grant) {
          try {
            log(`[runner-exit] received event=${message.eventId} q${message.grant.queueRowId}`);
            const { type, ...event } = message;
            const acceptance = acceptBrokerExit(getControlDb(), event);
            if (!acceptance.accepted) { log(`[runner-exit] acceptance refused event=${event.eventId} reason=${acceptance.reason}`); return; }
            log(`[runner-exit] durably accepted event=${event.eventId} q${event.grant.queueRowId} replay=${acceptance.replay === true}`);
            // The obligation is now crash recoverable. Ack does not wait for
            // transcript rendering, git integration, publication or listeners.
            send({ type: 'ack-exit', sessionId: state.sessionId, eventId: event.eventId }, state);
          } catch (error) { log(`[runner-exit] acceptance failed event=${message.eventId}: ${error.message}`); return; }
        }
        const exitedPayloadPid = state.payloadPid || null;
        if (brokerPid && exitedPayloadPid) enqueueBookkeeping(registry => registry.removePayload(brokerPid, exitedPayloadPid));
        emitData(state, state.decoder.end());
        const { type, ...event } = message;
        emitExit(state, message.exitCode, message.signal, null, message.contract === BROKER_EXIT_CONTRACT ? event : null);
        if (message.contract !== BROKER_EXIT_CONTRACT || !message.grant) send({ type: 'ack-exit', sessionId: state.sessionId }, state);
      }
    });
    ownedWorker.on('error', error => {
      if (workers.get(generation) !== ownedWorker || ownedWorker._orbitIntentionalShutdown) return;
      const wrapped = brokerError(`agent PTY broker process error: ${compact(error?.message || error)}`, {
        code: 'AGENT_PTY_BROKER_PROCESS_ERROR',
      });
      disconnectGeneration(generation, 'broker-process-error', wrapped);
    });
    ownedWorker.on('disconnect', () => {
      if (workers.get(generation) !== ownedWorker || ownedWorker._orbitIntentionalShutdown) return;
      disconnectGeneration(generation, 'broker-transport-disconnected', brokerError('agent PTY broker transport disconnected', {
        code: 'AGENT_PTY_BROKER_DISCONNECTED',
      }));
    });
    ownedWorker.on('exit', (code, signal) => {
      // Release on EVERY generation's exit, including a superseded one: an
      // observed exit is the strongest possible proof there is nothing to reap.
      if (brokerPid) enqueueBookkeeping(registry => registry.release(brokerPid));
      if (workers.get(generation) !== ownedWorker || ownedWorker._orbitIntentionalShutdown) return;
      if (worker === ownedWorker) worker = null;
      const wrapped = brokerError(`agent PTY broker exited (code=${code ?? 'null'}, signal=${signal || 'none'}): ${compact(workerStderr)}`,  {
        code: 'AGENT_PTY_BROKER_EXIT',
      });
      disconnectGeneration(generation, 'broker-process-exited', wrapped);
    });
  }

  const spawnPty = async (options = {}) => {
    if (!launchingWorker) launchingWorker = ensureWorker().finally(() => { launchingWorker = null; });
    const ownedWorker = await launchingWorker;
    return new Promise((resolve, reject) => {
      const sessionId = randomUUID();
      const state = {
        sessionId, options, resolve, reject, settled: false, exited: false, exitResult: null,
        brokerGeneration: workerGeneration, offset: 0, decoder: new StringDecoder('utf8'),
        dataListeners: new Set(), exitListeners: new Set(), bufferedData: [], bufferedBytes: 0, timer: null,
      };
      sessions.set(sessionId, state);
      state.timer = setTimeout(() => {
        rejectPending(state, brokerError(`agent PTY broker spawn timed out after ${spawnTimeoutMs}ms`, {
          code: 'AGENT_PTY_BROKER_TIMEOUT',
        }));
        send({ type: 'abort-spawn', sessionId });
      }, Math.max(1, Number(spawnTimeoutMs)));
      state.timer.unref?.();
      if (!(ownedWorker instanceof RunnerConnection) && !ownedWorker?.connected) {
        rejectPending(state, brokerError('agent PTY broker is not connected', { code: 'AGENT_PTY_BROKER_DISCONNECTED' }));
        return;
      }
      // Yield once before IPC so even a very fast/fake broker cannot collapse two
      // concurrent spawn waits into one event-loop turn. Real native spawn still
      // happens wholly in the broker process; this preserves request responsiveness.
      setImmediate(() => {
        if (state.settled) return;
        if (!send({ type: 'spawn', sessionId, options }, state)) {
          rejectPending(state, brokerError('agent PTY broker is not connected', { code: 'AGENT_PTY_BROKER_DISCONNECTED' }));
        }
      });
    });
  };

  const shutdown = () => {
    for (const connection of workers.values()) {
      if (connection === worker || !(connection instanceof RunnerConnection)) continue;
      connection._orbitIntentionalShutdown = true;
      connection.intentional = true;
      connection.send({ type: 'shutdown' });
      connection.socket?.end();
    }
    if (!worker) {
      if (!controlDb && ownedControlDb) {
        try { ownedControlDb.close?.(); } catch { /* already closed */ }
        ownedControlDb = null;
      }
      return { requested: false, workerPid: null };
    }
    const ownedWorker = worker;
    ownedWorker._orbitIntentionalShutdown = true;
    if (ownedWorker instanceof RunnerConnection) ownedWorker.intentional = true;
    send({ type: 'shutdown' });
    if (ownedWorker instanceof RunnerConnection) ownedWorker.socket?.end();
    else try { ownedWorker.disconnect?.(); } catch { /* already disconnected */ }
    // Superseded generations retain their pipe until their last payload exits.
    const shutdownPid = ownedWorker.pid || null;
    if (shutdownPid) enqueueBookkeeping(registry => registry.supersede(shutdownPid, 'broker-shutdown-requested'));
    worker = null;
    if (!controlDb && ownedControlDb) {
      try { ownedControlDb.close?.(); } catch { /* already closed */ }
      ownedControlDb = null;
    }
    return { requested: true, workerPid: ownedWorker.pid || null };
  };

  const shutdownAndWait = (timeoutMs = 5_000, { forceIdleBroker = false } = {}) => {
    const ownedWorker = worker;
    if (!ownedWorker) {
      shutdown();
      return Promise.resolve({ requested: false, exited: true, workerPid: null });
    }
    return new Promise(resolve => {
      let settled = false;
      let forcedIdleExit = false;
      let timer = null;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...result, forcedIdleExit });
      };
      timer = setTimeout(() => {
        if (forceIdleBroker && sessions.size === 0 && controlRequests.size === 0) {
          forcedIdleExit = true;
          try { ownedWorker.kill(); } catch { /* exact idle helper may already be gone */ }
          timer = setTimeout(() => finish({ requested: true, exited: false, workerPid: ownedWorker.pid || null }), 2_000);
          timer.unref?.();
          return;
        }
        finish({ requested: true, exited: false, workerPid: ownedWorker.pid || null });
      }, Math.max(1, Number(timeoutMs) || 5_000));
      timer.unref?.();
      ownedWorker.once?.('exit', () => finish({ requested: true, exited: true, workerPid: ownedWorker.pid || null }));
      shutdown();
    });
  };

  const adopt = async ({ inspectOnly = false } = {}) => {
    credentials ||= await runnerCredentials(registryRoot);
    const adopted = [];
    const failures = [];
    for (const record of readRunnerGenerations(registryRoot)) {
      const connection = new RunnerConnection(record, credentials.token);
      const generation = Number(record.generation);
      workers.set(generation, connection);
      bindWorker(connection, generation, record.helperPid);
      try {
        const listing = await queryBrokerState(controlTimeoutMs, connection, 'list-sessions');
        if (!listing?.ok || listing.brokerPid !== record.helperPid || listing.brokerGeneration !== generation) throw new Error('runner-generation-identity-mismatch');
        if (!inspectOnly) enqueueBookkeeping(async registry => {
          registry.record({ helperPid: record.helperPid, kind: AGENT_BROKER_KIND,
            pipePath: record.pipePath, generation, ownerKey: `agent-pty-broker:gen${generation}`, reapWhenPayloadsGone: false });
          const identity = await resolveHelperIdentity(record.helperPid);
          if (identity) registry.attachHelperIdentity(record.helperPid, identity);
          for (const session of listing.sessions.filter(session => !session.exitResult)) registry.addPayload(record.helperPid, session.pid, session.grant?.processStartIdentity);
        });
        const eligibleSessions = listing.sessions.filter(description => {
          if (description.exitResult || isBrokerSessionTreeLive(description)) return true;
          failures.push({ generation, reason: `payload-holder-not-assigned:${description.sessionId}` });
          return false;
        });
        if (inspectOnly) { adopted.push(...eligibleSessions); connection.disconnect(); continue; }
        // Recover a crash after grant acknowledgement but before the launching
        // server recorded the advertised delivery contract. Older generations
        // never advertise it, and cannot be promoted by runner name.
        for (const description of eligibleSessions) {
          if (description.exitDeliveryContract !== BROKER_EXIT_CONTRACT || !description.grant) continue;
          if (!getControlDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prompts'").get()) continue;
          const row = getControlDb().prepare('SELECT launch_attempt_id FROM prompts WHERE id = ?').get(description.grant.queueRowId);
          if (row?.launch_attempt_id === description.grant.launchAttemptId) recordBrokerProcessOwner(getControlDb(), {
            grant: description.grant, brokerSessionId: description.sessionId, brokerGeneration: generation, contract: description.exitDeliveryContract,
          });
        }
        const pendingAttachments = new Set(eligibleSessions.map(session => session.sessionId));
        const finishAttachment = sessionId => {
          pendingAttachments.delete(sessionId);
          if (!pendingAttachments.size && eligibleSessions.length === listing.sessions.length) connection.send({ type: 'drain' });
        };
        for (const description of eligibleSessions) {
          if (description.processTree?.runKey) treeProxy(connection, description.processTree);
          const state = { sessionId: description.sessionId, options: description,
            payloadPid: description.pid, brokerGeneration: generation, offset: 0, decoder: new StringDecoder('utf8'),
            settled: true, exited: false, dataListeners: new Set(), exitListeners: new Set(),
            bufferedData: [], bufferedBytes: 0, timer: null };
          sessions.set(state.sessionId, state);
          const proxy = createProxy(state, description);
          adopted.push({ ...description, async acknowledgeExit() {
            const event = description.exitResult;
            if (event?.contract === BROKER_EXIT_CONTRACT && event.grant) {
              log(`[runner-exit] received event=${event.eventId} q${event.grant.queueRowId}`);
              if (!acceptBrokerExit(getControlDb(), event).accepted) return;
              log(`[runner-exit] durably accepted event=${event.eventId} q${event.grant.queueRowId} replay=true`);
            }
            // A live boot owner has no exit to acknowledge or job to release.
            if (!event) return;
            connection.send({ type: 'ack-exit', sessionId: state.sessionId, eventId: event?.eventId });
            const result = event.contract === BROKER_EXIT_CONTRACT ? await releaseExit(event)
              : await proxy.closeProcessTreeJob('terminal-accepted-exit');
            if (event.contract === BROKER_EXIT_CONTRACT) completeBrokerExitResources(getControlDb(), event, result, log);
            finishAttachment(state.sessionId);
            return result;
          }, proxy,
            attach(fromOffset = 0) {
              state.offset = fromOffset;
              connection.send({ type: 'attach', sessionId: state.sessionId, fromOffset });
              finishAttachment(state.sessionId);
            } });
        }
        // Existing generation upgrades drain alongside the newly spawned one.
        if (!listing.sessions.length && (!getControlDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prompt_launch_attempts'").get()
          || !pendingBrokerExits(getControlDb()).some(event => event.brokerGeneration === generation))) connection.send({ type: 'drain' });
      } catch (error) { connection.disconnect(); failures.push({ generation, reason: error.message }); }
    }
    return { sessions: adopted, failures };
  };

  const replayAcceptedExits = (db, adoption) => {
    for (const event of pendingBrokerExits(db)) {
      if (replayedExits.has(event.eventId)) continue;
      replayedExits.add(event.eventId);
      if (adoption.sessions.some(session => session.sessionId === event.sessionId && session.brokerGeneration === event.brokerGeneration)) continue;
      log(`[runner-exit] received event=${event.eventId} q${event.grant.queueRowId} source=accepted-replay`);
      log(`[runner-exit] durably accepted event=${event.eventId} q${event.grant.queueRowId} replay=true`);
      adoption.sessions.push(acceptedExitReplay(event, {
        closeJob: () => releaseExit(event),
        onComplete: result => completeBrokerExitResources(db, event, result, log), log,
      }));
    }
    return adoption;
  };

  const snapshot = () => ({
    workerPid: worker?.pid || null,
    connected: [...workers.values()].some(connection => connection.connected === true),
    generations: [...workers.values()].map(connection => ({ generation: connection.record?.generation, pid: connection.pid, connected: connection.connected })),
    activeSessions: sessions.size,
    pendingControlRequests: controlRequests.size,
    workerGeneration,
  });
  return Object.freeze({ spawn: spawnPty, adopt, queryBrokerState, shutdown, shutdownAndWait, snapshot,
    acquireProcessTreeJob, getProcessTreeJob: runKey => treeJobs.get(runKey) || null, replayAcceptedExits });
}

export function isBrokerSessionTreeLive(session) {
  return session?.payloadAlive === true && !session.exitResult
    && session.processTree?.assigned === true;
}

export const defaultAgentPtyBroker = createAgentPtyBroker({ log: orbitLog });

export function shutdownAgentPtyBrokers() { return defaultAgentPtyBroker.shutdown(); }

export function spawnAgentPtyOffThread(options = {}) {
  return defaultAgentPtyBroker.spawn(options);
}

export function agentPtyBrokerSnapshot() {
  return defaultAgentPtyBroker.snapshot();
}


export function adoptAgentPtyBrokers() { return defaultAgentPtyBroker.adopt(); }
export function replayAcceptedAgentPtyExits(db, adoption) { return defaultAgentPtyBroker.replayAcceptedExits(db, adoption); }

export async function probeAgentPtyBrokers() { return createAgentPtyBroker().adopt({ inspectOnly: true }); }
