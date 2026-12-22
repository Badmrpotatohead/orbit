export const RUN_PROGRESS_STATES = Object.freeze({
  GONE: 'gone',
  PROGRESSING: 'progressing',
  BLOCKED_DETERMINISTIC: 'blocked_deterministic',
  INDETERMINATE_IDLE: 'indeterminate_idle',
});

export const RUN_PROGRESS_OPERATOR_COPY = Object.freeze({
  BLOCKED_DETERMINISTIC: 'Run interrupted - waiting for unavailable input. This session requested input but was launched without an input channel. Existing commits and branch work were preserved.',
  INDETERMINATE_IDLE: 'No progress observed. Orbit can still see the agent process, but its process tree showed no CPU or I/O activity during the latest check. This run has not been marked failed.',
});

const COUNTER_FIELDS = Object.freeze([
  'cpuSeconds',
  'ioReadOperations',
  'ioWriteOperations',
  'ioOtherOperations',
  'ioReadBytes',
  'ioWriteBytes',
  'ioOtherBytes',
]);

function positivePids(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(value => Number(value))
    .filter(value => Number.isSafeInteger(value) && value > 0))]
    .sort((left, right) => left - right);
}

function finiteOrNull(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function normalizeProcess(processRow) {
  if (!processRow) return null;
  const pid = Number(processRow.pid ?? processRow.ProcessId);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return {
    pid,
    name: String(processRow.name ?? processRow.Name ?? '').trim() || null,
    executablePath: String(processRow.executablePath ?? processRow.ExecutablePath ?? processRow.Path ?? '').trim() || null,
    commandLine: String(processRow.commandLine ?? processRow.CommandLine ?? '').trim() || null,
    startedAt: String(processRow.startedAt ?? processRow.CreationDate ?? '').trim() || null,
    ...Object.fromEntries(COUNTER_FIELDS.map(field => [field, finiteOrNull(processRow[field])])),
  };
}

async function captureOwnedTree(job, readProcess) {
  let memberPids;
  try {
    memberPids = positivePids(await job.memberPids());
  } catch (error) {
    return { complete: false, reason: 'owned-tree-members-unreadable', error: error?.message || String(error) };
  }
  if (!memberPids.length) return { complete: false, reason: 'owned-tree-empty', memberPids };
  let rows;
  try {
    rows = await Promise.all(memberPids.map(pid => readProcess(pid)));
  } catch (error) {
    return { complete: false, reason: 'owned-tree-counters-unreadable', memberPids, error: error?.message || String(error) };
  }
  const processes = rows.map(normalizeProcess);
  if (processes.some((row, index) => !row
      || row.pid !== memberPids[index]
      || COUNTER_FIELDS.some(field => row[field] == null))) {
    return { complete: false, reason: 'owned-tree-counters-incomplete', memberPids, processes };
  }
  return { complete: true, memberPids, processes };
}

/**
 * Take two snapshots of the kernel-owned job membership. There is deliberately
 * no elapsed-time threshold here: the inspector round trip itself is the
 * observation window, and a quiet result remains uncertainty rather than kill
 * authority. Tests inject snapshots directly; production reads only PIDs that
 * the Windows Job Object reports as members of this run.
 */
export async function sampleOwnedProcessTreeActivity({ job, readProcess, yieldObservation = null } = {}) {
  if (!job?.owned || typeof job.memberPids !== 'function' || typeof readProcess !== 'function') {
    return { complete: false, reason: 'owned-tree-authority-unavailable' };
  }
  const before = await captureOwnedTree(job, readProcess);
  if (!before.complete) return { complete: false, reason: before.reason, before };
  if (typeof yieldObservation === 'function') await yieldObservation();
  else await new Promise(resolve => setImmediate(resolve));
  const after = await captureOwnedTree(job, readProcess);
  if (!after.complete) return { complete: false, reason: after.reason, before, after };
  return { complete: true, before, after };
}

function processMap(snapshot) {
  return new Map((snapshot?.processes || []).map(row => [Number(row.pid), row]));
}

function observedTreeActivity(observation) {
  if (!observation?.complete || !observation.before?.complete || !observation.after?.complete) {
    return { complete: false, reason: observation?.reason || 'owned-tree-observation-incomplete' };
  }
  const beforePids = positivePids(observation.before.memberPids);
  const afterPids = positivePids(observation.after.memberPids);
  const createdPids = afterPids.filter(pid => !beforePids.includes(pid));
  const exitedPids = beforePids.filter(pid => !afterPids.includes(pid));
  if (createdPids.length || exitedPids.length) {
    return { complete: true, active: true, createdPids, exitedPids, deltas: {} };
  }
  if (!beforePids.length || beforePids.length !== afterPids.length) {
    return { complete: false, reason: 'owned-tree-membership-incomplete' };
  }
  const beforeByPid = processMap(observation.before);
  const afterByPid = processMap(observation.after);
  const deltas = Object.fromEntries(COUNTER_FIELDS.map(field => [field, 0]));
  const available = Object.fromEntries(COUNTER_FIELDS.map(field => [field, true]));
  for (const pid of beforePids) {
    const before = beforeByPid.get(pid);
    const after = afterByPid.get(pid);
    if (!before || !after) return { complete: false, reason: 'owned-tree-process-row-missing' };
    if (!before.startedAt || !after.startedAt || before.startedAt !== after.startedAt) {
      return { complete: false, reason: 'owned-tree-process-identity-rotated', pid };
    }
    for (const field of COUNTER_FIELDS) {
      if (before[field] == null || after[field] == null) {
        available[field] = false;
        continue;
      }
      const delta = after[field] - before[field];
      if (delta < 0) return { complete: false, reason: 'owned-tree-counter-rotated', pid, field };
      deltas[field] += delta;
    }
  }
  const active = COUNTER_FIELDS.some(field => available[field] && deltas[field] > 0);
  return { complete: true, active, createdPids, exitedPids, deltas, available };
}

export function classifyOwnedProcessTreeProgress({
  processLiveness,
  observation,
  directWaitEvidence = null,
  inputChannelAvailable = null,
} = {}) {
  if (processLiveness?.verdict === 'dead') {
    return {
      state: RUN_PROGRESS_STATES.GONE,
      reason: processLiveness.reason || 'exact-owned-process-absent',
      processLiveness,
    };
  }
  if (processLiveness?.verdict !== 'alive') {
    return {
      state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE,
      reason: processLiveness?.reason || 'exact-process-liveness-indeterminate',
      processLiveness,
    };
  }
  const activity = observedTreeActivity(observation);
  if (!activity.complete) {
    return {
      state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE,
      reason: activity.reason,
      processLiveness,
      activity,
    };
  }
  if (activity.active) {
    return {
      state: RUN_PROGRESS_STATES.PROGRESSING,
      reason: activity.createdPids?.length || activity.exitedPids?.length
        ? 'owned-tree-membership-changed'
        : 'owned-tree-counters-advanced',
      processLiveness,
      activity,
    };
  }
  if (directWaitEvidence?.direct === true && inputChannelAvailable === false) {
    return {
      state: RUN_PROGRESS_STATES.BLOCKED_DETERMINISTIC,
      reason: 'direct-input-wait-without-usable-channel',
      processLiveness,
      activity,
      waitEvidence: directWaitEvidence,
      inputChannelAvailable: false,
    };
  }
  return {
    state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE,
    reason: 'no-progress-observed',
    processLiveness,
    activity,
  };
}

// Prompt #7602: Threshold measured 2026-09-17 from incidents #7586 (58m busy loop)
// and #882 (34m idle hang) where long-running descendant commands hung agent runs.
// 15 minutes (900 seconds) is well past normal test/build steps (typically < 5m)
// while catching wedged commands before typical multi-hour stalls.
export const LONG_RUNNING_COMMAND_THRESHOLD_MS = 15 * 60 * 1000;

export const AGENT_AND_WRAPPER_EXECUTABLES = Object.freeze([
  'claude.exe', 'codex.exe', 'codewhale.exe', 'agy.exe', 'electron.exe',
  'powershell.exe', 'pwsh.exe', 'cmd.exe', 'conhost.exe', 'orbit.exe',
  'memcore-server.exe', 'memcortex-daemon.exe', 'memtrace.exe',
]);

function formatCommandSummary(proc) {
  if (!proc) return 'unknown';
  const cmd = (proc.commandLine || '').trim();
  if (cmd) {
    // Sanitize and simplify long command lines if needed
    const firstLine = cmd.split(/\r?\n/)[0].trim();
    if (firstLine.length > 80) return firstLine.slice(0, 77) + '...';
    return firstLine;
  }
  return proc.name || (proc.executablePath ? proc.executablePath.split(/[\\/]/).pop() : 'command');
}

export function classifyLongestRunningDescendant({
  processes = [],
  observation = null,
  rootPids = [],
  thresholdMs = LONG_RUNNING_COMMAND_THRESHOLD_MS,
  now = Date.now(),
} = {}) {
  const rootSet = new Set((Array.isArray(rootPids) ? rootPids : [rootPids]).map(Number).filter(n => Number.isSafeInteger(n) && n > 0));
  const ignoredExeNames = new Set(AGENT_AND_WRAPPER_EXECUTABLES.map(s => s.toLowerCase()));

  // Extract process list from observation.after or observation.before or passed processes
  let procs = [];
  if (Array.isArray(processes) && processes.length > 0) {
    procs = processes;
  } else if (observation?.after?.processes?.length) {
    procs = observation.after.processes;
  } else if (observation?.before?.processes?.length) {
    procs = observation.before.processes;
  }

  const beforeMap = observation?.before ? processMap(observation.before) : new Map();
  const afterMap = observation?.after ? processMap(observation.after) : new Map();

  let longest = null;

  for (const p of procs) {
    if (!p || !p.pid) continue;
    if (rootSet.has(p.pid)) continue;

    const exeName = (p.name || (p.executablePath ? p.executablePath.split(/[\\/]/).pop() : '')).toLowerCase();
    if (ignoredExeNames.has(exeName)) continue;

    const startedTime = p.startedAt ? new Date(p.startedAt).getTime() : null;
    let elapsedMs = 0;
    if (startedTime && !isNaN(startedTime) && startedTime <= now) {
      elapsedMs = Math.max(0, now - startedTime);
    } else {
      continue;
    }

    const elapsedSeconds = Math.floor(elapsedMs / 1000);

    // Determine CPU state
    let cpuDelta = 0;
    const beforeProc = beforeMap.get(p.pid);
    const afterProc = afterMap.get(p.pid);
    if (beforeProc && afterProc && beforeProc.cpuSeconds != null && afterProc.cpuSeconds != null) {
      cpuDelta = Math.max(0, afterProc.cpuSeconds - beforeProc.cpuSeconds);
    }

    // Classify cpuState: if active delta > 0.05s or total CPU vs elapsed is substantial
    const isBusy = cpuDelta > 0.05 || (elapsedSeconds > 10 && (p.cpuSeconds || 0) / elapsedSeconds > 0.5);
    const cpuPercent = isBusy
      ? (elapsedSeconds > 0 && p.cpuSeconds != null ? Math.min(100, Math.max(1, Math.round(((p.cpuSeconds || 0) / elapsedSeconds) * 100))) : 100)
      : 0;
    const cpuState = isBusy ? (cpuPercent > 0 ? `busy (${cpuPercent}% CPU)` : 'busy (100% CPU)') : 'idle';

    const command = formatCommandSummary(p);
    const pastThreshold = elapsedMs >= thresholdMs;

    const candidate = {
      pid: p.pid,
      name: p.name || exeName,
      command,
      commandLine: p.commandLine || null,
      startedAt: p.startedAt,
      elapsedMs,
      elapsedSeconds,
      cpuState,
      isBusy,
      cpuPercent,
      cpuSeconds: p.cpuSeconds ?? null,
      pastThreshold,
    };

    if (!longest || candidate.elapsedMs > longest.elapsedMs) {
      longest = candidate;
    }
  }

  return longest;
}

