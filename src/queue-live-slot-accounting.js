// Keep one canonical enumeration for slot diagnostics and capacity accounting.
export const ACTIVE_RUN_STATUSES = Object.freeze([
  'launching',
  'running',
  'finalizing',
]);

// `claimed` is accepted as a legacy status as well as launch_state='claimed'.
export const SLOT_CLAIMING_STATUSES = Object.freeze([
  'claimed',
  ...ACTIVE_RUN_STATUSES,
]);

const SLOT_CLAIMING_STATUS_SET = new Set(SLOT_CLAIMING_STATUSES);
const SLOT_LIVENESS_REPROBE_MS = 1_000;
const slotLivenessByEntry = new WeakMap();

export const MIN_PARALLEL_SESSIONS = 1;
export const MAX_PARALLEL_SESSIONS = 5;
export const DEFAULT_PARALLEL_SESSIONS = 3;

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function iterableSessions(sessions) {
  if (sessions instanceof Map) return sessions.entries();
  if (Array.isArray(sessions)) return sessions.map((entry, index) => [String(index), entry]);
  if (sessions && typeof sessions === 'object') return Object.entries(sessions);
  return [];
}

export function rowClaimsDispatchSlot(row) {
  const status = normalized(row?.status);
  return SLOT_CLAIMING_STATUS_SET.has(status)
    || normalized(row?.launch_state) === 'claimed';
}

export function sessionClaimsDispatchSlot(entry) {
  if (!entry || entry.exitCode != null || entry._tombstoned === true) return false;
  // A provider usage wall parks the exact live session so it can be resumed,
  // but it must not occupy an execution lane for hours or days while no work is
  // possible. The process/worktree remain owned; only dispatch capacity is freed.
  if (entry._slotReleasedForUsage === true) return false;
  if (!['queue', 'relay'].includes(normalized(entry.source))) return false;
  if (entry._slotReservation === true) return true;
  // Several legitimate in-process runners use pid=-1 as their registry
  // sentinel. A null PID means the session has been tombstoned.
  return entry.pid != null;
}

/**
 * Enumerate the sessions that currently consume dispatch capacity.
 *
 * A process-exit finalizer can retain its registry entry while completion
 * evidence and projection finish. The process handle's exit observation sets
 * exitCode, making that retained entry historical rather than capacity-consuming.
 */
export function activeDispatchSessions(sessions, {
  slug = null,
  isSessionStale = null,
} = {}) {
  const active = [];
  for (const [sessionId, entry] of iterableSessions(sessions)) {
    if (!sessionClaimsDispatchSlot(entry)) continue;
    if (typeof isSessionStale === 'function' && isSessionStale(entry, sessionId)) continue;
    if (slug && entry.slug !== slug) continue;
    active.push({ sessionId, entry });
  }
  return active;
}

/**
 * A session entry that still claims a slot but whose OS process is gone.
 *
 * Occupancy above is decided purely from this in-memory entry: it holds a slot
 * while `exitCode` stays null. Nothing consults the database or the OS. So when
 * a process dies without Orbit recording its exit, the entry keeps a slot for
 * the life of the server, and every later dispatch is refused with "No
 * execution slot available (project: 3/3)" while the queue shows nothing
 * running and no claimed launch attempts.
 *
 * Observed 2026-08-15: zero rows in running/launching, zero claimed attempts,
 * and the queue still held every approved prompt for capacity. Only a server
 * restart cleared it; reloading the window never could, because the stale state
 * lives in the server's memory.
 *
 * Deliberately narrow — this can only release an entry naming a real process
 * that is provably gone:
 *   - pid -1 is the in-process-runner sentinel and keeps its slot;
 *   - a pre-spawn reservation without a pid yet keeps its slot;
 *   - any error probing the process is treated as "still alive".
 */
export function sessionSlotIsStale(entry, { isAlive, now = () => Date.now() } = {}) {
  if (!entry || entry._slotReservation === true) return false;
  if (typeof isAlive !== 'function') return false;
  const pid = Number(entry.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const cached = slotLivenessByEntry.get(entry);
  if (cached?.pid === pid) {
    if (cached.alive === false) return true;
    if (now() - cached.probedAt < SLOT_LIVENESS_REPROBE_MS) return false;
  }
  try {
    const alive = isAlive(pid) !== false;
    slotLivenessByEntry.set(entry, { pid, alive, probedAt: now() });
    return !alive;
  } catch {
    slotLivenessByEntry.set(entry, { pid, alive: true, probedAt: now() });
    return false;
  }
}

export function sessionMatchesRow(entry, row, sessionId = '') {
  if (!entry || !row) return false;
  if (Number(entry.queueRowId) === Number(row.id)) return true;
  const expected = `${String(row.project || '').trim()}--q${row.id}`;
  return !!expected && String(sessionId || entry.sessionId || '') === expected;
}

export function hasLiveSessionForSlotRow(row, sessions, {
  isSessionLive = sessionClaimsDispatchSlot,
} = {}) {
  for (const [sessionId, entry] of iterableSessions(sessions)) {
    if (!sessionMatchesRow(entry, row, sessionId)) continue;
    if (isSessionLive(entry, row, sessionId)) return true;
  }
  return false;
}

export function deriveLiveSlotSnapshot({
  rows = [],
  sessions = new Map(),
  isSessionLive = sessionClaimsDispatchSlot,
} = {}) {
  const byProject = {};
  const ensureProject = (project) => {
    const slug = String(project || 'unknown');
    if (!byProject[slug]) byProject[slug] = { liveCount: 0, statusCount: 0 };
    return byProject[slug];
  };

  let statusCount = 0;
  for (const row of rows) {
    if (!rowClaimsDispatchSlot(row)) continue;
    statusCount++;
    ensureProject(row?.project).statusCount++;
  }

  let liveCount = 0;
  const liveRowIds = new Set();
  for (const [sessionId, entry] of iterableSessions(sessions)) {
    if (!isSessionLive(entry, null, sessionId)) continue;
    const rowId = Number(entry?.queueRowId);
    const uniquenessKey = Number.isSafeInteger(rowId) && rowId > 0
      ? `q${rowId}`
      : `s:${sessionId}`;
    if (liveRowIds.has(uniquenessKey)) continue;
    liveRowIds.add(uniquenessKey);
    liveCount++;
    ensureProject(entry?.slug || entry?.project).liveCount++;
  }

  return {
    liveCount,
    statusCount,
    diverging: liveCount !== statusCount,
    byProject,
  };
}

export function computeDispatchCapacity({ maxSlots, liveCount }) {
  const maximum = Math.max(0, Number(maxSlots) || 0);
  const occupied = Math.max(0, Number(liveCount) || 0);
  return {
    maxSlots: maximum,
    occupied,
    available: Math.max(0, maximum - occupied),
  };
}

export function normalizeParallelSessions(value, fallback = DEFAULT_PARALLEL_SESSIONS) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= MIN_PARALLEL_SESSIONS && parsed <= MAX_PARALLEL_SESSIONS
    ? parsed
    : fallback;
}

export function resolveExecutionLimits(settings = {}, _options = {}) {
  const project = normalizeParallelSessions(settings?.maxParallelSessions);
  return Object.freeze({
    project,
    global: null,
    globalSource: 'monitoring-only',
  });
}

export function resolveProjectParallelSessions(project = {}, globalLimit = DEFAULT_PARALLEL_SESSIONS) {
  const fallback = normalizeParallelSessions(globalLimit);
  const override = project?.settings?.maxParallelSessions;
  return override === undefined || override === null
    ? fallback
    : (Number.isInteger(override) ? normalizeParallelSessions(override, fallback) : fallback);
}

export function buildProjectOccupancy(projects = {}, countRunning = () => 0, projectLimit = DEFAULT_PARALLEL_SESSIONS) {
  return Object.fromEntries(Object.keys(projects || {}).sort().map((project) => {
    const limit = resolveProjectParallelSessions(projects[project], projectLimit);
    const running = Math.max(0, Number(countRunning(project)) || 0);
    return [project, Object.freeze({ running, limit, available: Math.max(0, limit - running) })];
  }));
}

function frozenCapacity(occupied, limit) {
  const normalizedOccupied = Math.max(0, Number(occupied) || 0);
  const normalizedLimit = Math.max(0, Number(limit) || 0);
  return Object.freeze({
    occupied: normalizedOccupied,
    limit: normalizedLimit,
    available: normalizedOccupied < normalizedLimit,
    remaining: Math.max(0, normalizedLimit - normalizedOccupied),
  });
}

function executionOccupantKind(value) {
  const normalizedKind = normalized(value);
  if (normalizedKind === 'probe' || normalizedKind === 'canary') return normalizedKind;
  return 'queue run';
}

/**
 * Keep lane occupants content-free and stable across the route and dashboard.
 * `age` is elapsed milliseconds so a refusal can be rendered without exposing
 * a wall-clock timestamp or making the client guess from a start date.
 */
export function normalizeExecutionSlotOccupants(occupants = [], { now = Date.now() } = {}) {
  return Object.freeze((Array.isArray(occupants) ? occupants : [])
    .map((occupant) => {
      const startedAt = Number(occupant?.startedAt ?? occupant?.startTime ?? occupant?.createdAt);
      const explicitAge = Number(occupant?.age);
      const age = Number.isFinite(explicitAge)
        ? Math.max(0, explicitAge)
        : Number.isFinite(startedAt)
          ? Math.max(0, Number(now) - startedAt)
          : null;
      const promptNumber = occupant?.promptNumber ?? occupant?.prompt_number ?? null;
      const pid = Number(occupant?.pid);
      return Object.freeze({
        kind: executionOccupantKind(occupant?.kind ?? occupant?.source),
        project: occupant?.project == null ? null : String(occupant.project),
        promptNumber: promptNumber == null || promptNumber === '' ? null : String(promptNumber).replace(/^#/, ''),
        pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        age,
      });
    })
    .filter((occupant) => occupant.project || occupant.promptNumber || occupant.pid != null));
}

function pluralizeOccupantKind(kind, count) {
  if (count === 1) return kind;
  return kind === 'queue run' ? 'queue runs' : `${kind}s`;
}

export function executionLaneRefusalMessage(project, slots = {}) {
  const constraint = String(slots?.constraint || 'project');
  const capacity = slots?.[constraint] || slots?.project || {};
  const occupants = Array.isArray(slots?.occupants) ? slots.occupants : [];
  const grouped = new Map();
  for (const occupant of occupants) {
    const kind = executionOccupantKind(occupant?.kind);
    if (!grouped.has(kind)) grouped.set(kind, []);
    grouped.get(kind).push(occupant);
  }
  const details = [...grouped.entries()].map(([kind, entries]) => {
    const prompts = entries.map((entry) => entry?.promptNumber != null ? `#${entry.promptNumber}` : null).filter(Boolean);
    return `${entries.length} ${pluralizeOccupantKind(kind, entries.length)}${prompts.length ? ` (${prompts.join(', ')})` : ''}`;
  });
  const heldBy = details.length ? details.join(', ') : 'active work';
  const limit = capacity?.limit == null ? '?' : String(capacity.limit);
  return `No execution lane for ${String(project || 'project')}: ${heldBy} hold all ${limit} ${constraint} lanes.`;
}

export function buildExecutionSlotStatus({
  projectOccupied = 0,
  globalOccupied = 0,
  limits = {},
  occupants = [],
  now = Date.now(),
} = {}) {
  const project = frozenCapacity(projectOccupied, limits.project);
  const global = Object.freeze({
    occupied: Math.max(0, Number(globalOccupied) || 0),
    limit: null,
    available: true,
    remaining: null,
    monitoringOnly: true,
  });
  const constraint = !project.available ? 'project' : null;
  const normalizedOccupants = normalizeExecutionSlotOccupants(occupants, { now });
  return Object.freeze({
    available: constraint === null,
    constraint,
    project,
    global,
    ...(normalizedOccupants.length ? { occupants: normalizedOccupants } : {}),
  });
}

export function createSlotDivergenceTracker({ requiredPolls = 2 } = {}) {
  const threshold = Math.max(2, Number(requiredPolls) || 2);
  let consecutivePolls = 0;
  let active = false;
  let last = {
    active: false,
    consecutivePolls: 0,
    liveCount: 0,
    statusCount: 0,
    diverging: false,
    activated: false,
    cleared: false,
  };

  return {
    observe({ liveCount = 0, statusCount = 0 } = {}) {
      const diverging = Number(liveCount) !== Number(statusCount);
      consecutivePolls = diverging ? consecutivePolls + 1 : 0;
      const nextActive = diverging && consecutivePolls >= threshold;
      const activated = nextActive && !active;
      const cleared = !nextActive && active;
      active = nextActive;
      last = {
        active,
        consecutivePolls,
        liveCount: Math.max(0, Number(liveCount) || 0),
        statusCount: Math.max(0, Number(statusCount) || 0),
        diverging,
        activated,
        cleared,
      };
      return { ...last };
    },
    snapshot() {
      return { ...last, activated: false, cleared: false };
    },
  };
}
