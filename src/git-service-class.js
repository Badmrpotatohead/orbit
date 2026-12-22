// #7188 — explicit Git service classes and background admission fairness.
//
// The Git executor has two worker lanes. Before this, priority was expressed
// only as a dispatch lane ('interactive' | 'recovery' | 'default'), which says
// who is waiting but not what KIND of work a job is. Background metrics
// sampling and settlement reconciliation both land on 'default', so a sampling
// burst across 30 registered projects could hold both workers while a launch
// or a completion verification sat behind it.
//
// A service class names the work. There are exactly three, and they map onto
// the scheduling that already exists rather than adding a second scheduler:
//
//   foreground        launch, integration and anything a person is waiting on
//   completion        completion verification and settlement evidence
//   background        metrics sampling and housekeeping observation
//
// The policy is intentionally pure so fairness is provable without a worker,
// a repository or a clock.

export const GIT_SERVICE_CLASSES = Object.freeze({
  FOREGROUND: 'foreground',
  COMPLETION: 'completion',
  BACKGROUND: 'background',
});

// Strictly ordered. Index 0 is admitted first.
export const GIT_SERVICE_CLASS_ORDER = Object.freeze([
  GIT_SERVICE_CLASSES.FOREGROUND,
  GIT_SERVICE_CLASSES.COMPLETION,
  GIT_SERVICE_CLASSES.BACKGROUND,
]);

// Background work must always leave at least one worker free for foreground
// and completion work. With a two-worker pool that means one background job at
// a time; the bound is expressed against the pool size so it survives a pool
// resize without becoming "background may have everything".
export function maxConcurrentBackground(poolSize) {
  return Math.max(1, Math.max(1, Number(poolSize) || 1) - 1);
}

// Anti-starvation ceiling. Background work that has waited longer than this is
// admitted even while higher classes are queued. Without it a studio with
// continuous launch traffic would never sample its repositories again, and the
// dashboard would show a silently frozen metric rather than an honest one.
export const BACKGROUND_STARVATION_CEILING_MS = 90_000;
// Completion verification is not foreground, but a settlement that never runs
// is a row that never converges. Its ceiling is shorter than background.
export const COMPLETION_STARVATION_CEILING_MS = 30_000;

export const SERVICE_CLASS_STARVATION_CEILING_MS = Object.freeze({
  [GIT_SERVICE_CLASSES.FOREGROUND]: 0,
  [GIT_SERVICE_CLASSES.COMPLETION]: COMPLETION_STARVATION_CEILING_MS,
  [GIT_SERVICE_CLASSES.BACKGROUND]: BACKGROUND_STARVATION_CEILING_MS,
});

const KNOWN = new Set(GIT_SERVICE_CLASS_ORDER);

// Dispatch lanes predate service classes and remain the caller-declared "a
// person is waiting" signal. A caller that declares only a lane still gets a
// sensible class; a caller that declares a class is taken at its word.
const LANE_DEFAULT_CLASS = Object.freeze({
  interactive: GIT_SERVICE_CLASSES.FOREGROUND,
  recovery: GIT_SERVICE_CLASSES.FOREGROUND,
  default: GIT_SERVICE_CLASSES.COMPLETION,
});

export function normalizeGitServiceClass(value, { lane = 'default' } = {}) {
  const named = String(value ?? '').trim().toLowerCase();
  if (KNOWN.has(named)) return named;
  return LANE_DEFAULT_CLASS[String(lane || 'default').trim().toLowerCase()] || GIT_SERVICE_CLASSES.COMPLETION;
}

export function isBackgroundServiceClass(value) {
  return normalizeGitServiceClass(value) === GIT_SERVICE_CLASSES.BACKGROUND;
}

function classRank(value) {
  const index = GIT_SERVICE_CLASS_ORDER.indexOf(normalizeGitServiceClass(value));
  return index < 0 ? GIT_SERVICE_CLASS_ORDER.length : index;
}

/**
 * Choose the next dispatchable job.
 *
 * `candidates` are already filtered for repository serialization by the caller
 * — this function never reorders around a mutation and never preempts running
 * work. It only decides which of the jobs that MAY start does start.
 *
 * Each candidate is `{ index, serviceClass, lane, queuedAtMs, mutating }`.
 * `running` is the set of currently dispatched jobs, used for the background
 * occupancy bound.
 */
export function planGitAdmission({
  candidates = [],
  running = [],
  poolSize = 2,
  nowMs = Date.now(),
  priorityLanes = ['interactive', 'recovery'],
  backgroundCeilingMs = BACKGROUND_STARVATION_CEILING_MS,
  completionCeilingMs = COMPLETION_STARVATION_CEILING_MS,
} = {}) {
  const entries = (Array.isArray(candidates) ? candidates : []).map(candidate => ({
    ...candidate,
    serviceClass: normalizeGitServiceClass(candidate?.serviceClass, { lane: candidate?.lane }),
    queuedAtMs: Number(candidate?.queuedAtMs) || nowMs,
  }));
  if (entries.length === 0) return { index: -1, reason: 'no-dispatchable-candidate', serviceClass: null };

  const runningBackground = (Array.isArray(running) ? running : [])
    .filter(job => normalizeGitServiceClass(job?.serviceClass, { lane: job?.lane }) === GIT_SERVICE_CLASSES.BACKGROUND)
    .length;
  const backgroundLimit = maxConcurrentBackground(poolSize);
  const higherClassBacklog = entries.some(entry => entry.serviceClass !== GIT_SERVICE_CLASSES.BACKGROUND);

  const ageOf = entry => Math.max(0, nowMs - entry.queuedAtMs);
  const starved = entry => {
    const ceiling = entry.serviceClass === GIT_SERVICE_CLASSES.BACKGROUND
      ? backgroundCeilingMs
      : entry.serviceClass === GIT_SERVICE_CLASSES.COMPLETION
        ? completionCeilingMs
        : 0;
    return ceiling > 0 && ageOf(entry) >= ceiling;
  };

  // Starvation protection is checked first and in class order, so a background
  // job past its ceiling still loses to a completion job past its own.
  const overdue = entries
    .filter(starved)
    .sort((left, right) => (classRank(left.serviceClass) - classRank(right.serviceClass))
      || (left.queuedAtMs - right.queuedAtMs));
  if (overdue.length > 0) {
    const chosen = overdue[0];
    if (chosen.serviceClass !== GIT_SERVICE_CLASSES.BACKGROUND || runningBackground < backgroundLimit) {
      return { index: chosen.index, reason: 'starvation-ceiling', serviceClass: chosen.serviceClass };
    }
  }

  for (const serviceClass of GIT_SERVICE_CLASS_ORDER) {
    const inClass = entries.filter(entry => entry.serviceClass === serviceClass);
    if (inClass.length === 0) continue;
    if (serviceClass === GIT_SERVICE_CLASSES.BACKGROUND) {
      // Yield admission whenever anything of a higher class is waiting, and
      // never occupy the whole pool even when nothing else is queued.
      if (higherClassBacklog) {
        return { index: -1, reason: 'background-yields-to-foreground-backlog', serviceClass: null };
      }
      if (runningBackground >= backgroundLimit) {
        return { index: -1, reason: 'background-occupancy-bound', serviceClass: null };
      }
    }
    // Within a class the caller-declared lane still orders the work, then FIFO.
    for (const lane of priorityLanes) {
      const preferred = inClass.filter(entry => String(entry.lane || 'default') === lane)
        .sort((left, right) => left.queuedAtMs - right.queuedAtMs)[0];
      if (preferred) return { index: preferred.index, reason: `lane:${lane}`, serviceClass };
    }
    const oldest = inClass.sort((left, right) => left.queuedAtMs - right.queuedAtMs)[0];
    return { index: oldest.index, reason: 'class-fifo', serviceClass };
  }
  return { index: -1, reason: 'no-admissible-candidate', serviceClass: null };
}

/**
 * Summarize a queue by service class for diagnostics. Callers report these
 * separately from raw command counts so "background is being held back" and
 * "background is starving" are distinguishable in one snapshot.
 */
export function summarizeServiceClasses(jobs = [], nowMs = Date.now()) {
  const summary = {};
  for (const serviceClass of GIT_SERVICE_CLASS_ORDER) {
    summary[serviceClass] = { count: 0, oldestAgeMs: 0 };
  }
  for (const job of Array.isArray(jobs) ? jobs : []) {
    const serviceClass = normalizeGitServiceClass(job?.serviceClass, { lane: job?.lane });
    const bucket = summary[serviceClass] || (summary[serviceClass] = { count: 0, oldestAgeMs: 0 });
    bucket.count += 1;
    bucket.oldestAgeMs = Math.max(bucket.oldestAgeMs, Math.max(0, nowMs - (Number(job?.queuedAtMs) || nowMs)));
  }
  return summary;
}
