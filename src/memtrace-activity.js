// Runtime-only Memtrace activity accounting. This module is the authoritative
// owner for auto-update idle detection; do not persist or reimplement this state.

const activity = {
  activeSearches: 0,
  activeImpactChecks: 0,
  searchesInitialized: false,
  impactChecksInitialized: false,
};

function _counterKey(kind) {
  if (kind === 'search') return 'activeSearches';
  if (kind === 'impact-check') return 'activeImpactChecks';
  throw new TypeError(`Unknown Memtrace activity kind: ${kind}`);
}

function _assertNonNegative(key) {
  const value = activity[key];
  const valid = Number.isInteger(value) && value >= 0;
  console.assert(valid, `[memtrace-activity] ${key} became invalid: ${value}`);
  if (!valid) activity[key] = Math.max(0, Number.isFinite(value) ? Math.trunc(value) : 0);
}

export function initializeMemtraceActivityInstrumentation({ searches = false, impactChecks = false } = {}) {
  if (searches) activity.searchesInitialized = true;
  if (impactChecks) activity.impactChecksInitialized = true;
  return getMemtraceActivityState();
}

export function beginMemtraceActivity(kind) {
  const key = _counterKey(kind);
  _assertNonNegative(key);
  activity[key] += 1;
  let released = false;

  return function finishMemtraceActivity() {
    if (released) return false;
    released = true;
    const next = activity[key] - 1;
    console.assert(next >= 0, `[memtrace-activity] ${key} would become negative`);
    activity[key] = Math.max(0, next);
    return true;
  };
}

export function getMemtraceActivityState() {
  _assertNonNegative('activeSearches');
  _assertNonNegative('activeImpactChecks');
  const idleDetectionReliable = activity.searchesInitialized && activity.impactChecksInitialized;
  return {
    idleDetectionReliable,
    idle: activity.activeSearches === 0 && activity.activeImpactChecks === 0,
    activeSearches: activity.activeSearches,
    activeImpactChecks: activity.activeImpactChecks,
  };
}

// Test seam only. Production state resets naturally with the process.
export function resetMemtraceActivityStateForTests() {
  activity.activeSearches = 0;
  activity.activeImpactChecks = 0;
  activity.searchesInitialized = false;
  activity.impactChecksInitialized = false;
}
