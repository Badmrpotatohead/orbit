const INSTRUMENTED_QUEUE_TOOLS = new Set([
  'orbit_queue_prompt',
  'orbit_queue_list',
  'orbit_server_logs',
]);

function hrtimeMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1_000_000;
}

function roundMs(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

function isSqliteLockError(err) {
  const code = String(err?.code || err?.errno || '').toUpperCase();
  const message = String(err?.message || err || '');
  return code.includes('SQLITE_BUSY')
    || code.includes('SQLITE_LOCKED')
    || /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

function isProjectionWaitError(err) {
  const message = String(err?.message || err || '');
  return /status snapshot timed out|projection|completion projection|snapshot/i.test(message);
}

export function shouldInstrumentMcpQueueTool(toolName) {
  return INSTRUMENTED_QUEUE_TOOLS.has(toolName);
}

export function createMcpQueueToolTiming(toolName, { timeoutMs } = {}) {
  const startedNs = process.hrtime.bigint();
  const timings = {
    durationMs: 0,
    queueDbMs: 0,
    queueDbLockWaitMs: 0,
    projectionWaitMs: 0,
    gitTagPrimeMs: 0,
    authorityEvidenceMs: 0,
    mcpResponseTimeoutBoundaryMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
  };
  const phases = [];
  const activeGit = new Map();
  let classification = 'success';

  const record = (field, phase, startNs, err = null) => {
    const ms = hrtimeMs(startNs);
    timings[field] = roundMs((timings[field] || 0) + ms);
    if (field === 'queueDbMs') {
      // better-sqlite3's busy wait happens inside the synchronous call; elapsed DB
      // time is the only observable lock/wait budget without adding polling.
      timings.queueDbLockWaitMs = roundMs((timings.queueDbLockWaitMs || 0) + ms);
    }
    phases.push({ phase, ms: roundMs(ms), ...(err ? { error: err?.code || err?.message || String(err) } : {}) });
    return ms;
  };

  const api = {
    tool: toolName,
    async measureGit(field, fn) {
      const startNs = process.hrtime.bigint();
      activeGit.set(field, startNs);
      try { return await fn(); }
      finally { activeGit.delete(field); record(field, field, startNs); }
    },
    measureDb(phase, fn) {
      const startNs = process.hrtime.bigint();
      try {
        return fn();
      } catch (err) {
        record('queueDbMs', phase, startNs, err);
        if (isSqliteLockError(err)) {
          classification = 'db_lock';
        }
        throw err;
      } finally {
        if (phases[phases.length - 1]?.phase !== phase) {
          record('queueDbMs', phase, startNs);
        }
      }
    },
    async measureProjection(phase, fn) {
      const startNs = process.hrtime.bigint();
      try {
        return await fn();
      } catch (err) {
        record('projectionWaitMs', phase, startNs, err);
        classification = isProjectionWaitError(err) ? 'projection_wait' : 'handler_exception';
        throw err;
      } finally {
        if (phases[phases.length - 1]?.phase !== phase) {
          record('projectionWaitMs', phase, startNs);
        }
      }
    },
    classifyFailure(err) {
      if (classification === 'db_lock' || classification === 'projection_wait' || classification === 'timeout') return classification;
      if (isSqliteLockError(err)) return 'db_lock';
      if (isProjectionWaitError(err)) return 'projection_wait';
      return 'handler_exception';
    },
    markTimeout() {
      classification = 'timeout';
      return api.snapshot('timeout');
    },
    snapshot(nextClassification = classification) {
      timings.durationMs = roundMs(hrtimeMs(startedNs));
      const currentTimings = { ...timings };
      for (const [field, startNs] of activeGit) currentTimings[field] = roundMs(currentTimings[field] + hrtimeMs(startNs));
      return {
        tool: toolName,
        classification: nextClassification || 'success',
        timings: currentTimings,
        phases: phases.slice(),
      };
    },
    logLine(nextClassification = classification) {
      const snap = api.snapshot(nextClassification);
      return `[mcp/queue-tools] phase-breakdown tool=${toolName} classification=${snap.classification} durationMs=${snap.timings.durationMs} queueDbMs=${snap.timings.queueDbMs} queueDbLockWaitMs=${snap.timings.queueDbLockWaitMs} projectionWaitMs=${snap.timings.projectionWaitMs} gitTagPrimeMs=${snap.timings.gitTagPrimeMs} authorityEvidenceMs=${snap.timings.authorityEvidenceMs} mcpResponseTimeoutBoundaryMs=${snap.timings.mcpResponseTimeoutBoundaryMs}`;
    },
  };

  return api;
}

export function buildMcpQueueToolTimeoutResult(timing, submission = null) {
  const snapshot = timing.markTimeout();
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: submission ? `Queue response timed out. ${submission.rowCreated ? 'A row was already created.' : 'No row was created and pending insertion was abandoned.'} Retry with the supplied idempotency_key.` : 'Tool timed out — Orbit server may be busy. Try again in a moment.',
        ...(submission || {}),
        tool: snapshot.tool,
        classification: snapshot.classification,
        timings: snapshot.timings,
        phases: snapshot.phases,
      }, null, 2),
    }],
    isError: true,
  };
}

export function buildMcpQueueToolErrorResult(toolName, err, timing) {
  const classification = timing?.classifyFailure(err) || 'handler_exception';
  const snapshot = timing?.snapshot(classification) || {
    tool: toolName,
    classification,
    timings: {},
    phases: [],
  };
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: err?.message || 'Unknown error',
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.retryable ? { retryable: true } : {}),
        tool: toolName,
        classification: snapshot.classification,
        timings: snapshot.timings,
        phases: snapshot.phases,
      }, null, 2),
    }],
    isError: true,
  };
}

export function attachMcpQueueToolTimingToErrorResult(result, timing, classification = 'handler_exception') {
  if (!result?.isError || !timing) return result;
  const snapshot = timing.snapshot(classification);
  const first = Array.isArray(result.content) ? result.content[0] : null;
  const text = first?.text == null ? '' : String(first.text);
  let payload;
  try {
    payload = JSON.parse(text);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = { error: text };
  } catch {
    payload = { error: text || 'Tool failed' };
  }
  payload.tool = payload.tool || snapshot.tool;
  payload.classification = payload.classification || snapshot.classification;
  payload.timings = payload.timings || snapshot.timings;
  payload.phases = payload.phases || snapshot.phases;
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}
