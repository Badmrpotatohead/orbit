// Truthful construction of the endurance memory-plateau series.
//
// Two instruments produce the raw evidence on two independent clocks: the
// renderer samples the browser process tree every ~2s, the authority server
// enumerates its own owned process tree every ~30s. Joining the coarse series
// onto the fine one replicates each server enumeration ~15x, which manufactures
// statistical weight the measurement never had. Each grid is therefore
// evaluated on its own clock and the verdicts are merged.

export const CONSOLE_HOST_NAMES = new Set(['conhost.exe', 'openconsole.exe']);

// Explicit process identity, never a substring guess. Path fragments such as
// "helper" and "pty" occur in instrumentation and probe scripts that are not
// terminal helpers; filing those under terminal-helper moves an agent-sized
// working set into a bucket whose real members are ~8MB console hosts.
export const TERMINAL_HELPER_SCRIPTS = Object.freeze([
  'agent-pty-broker-child.js',
  'probe-pty-worker-child.js',
]);

// The observer is not the subject. These processes exist only because the run
// is being measured, and whether one is captured in a given enumeration is a
// race with the enumeration itself.
export const INSTRUMENT_MARKERS = Object.freeze([
  'get-ciminstance win32_process',
  'windows-process-inspector-helper.ps1',
]);

const RENDERER_PROCESS_TYPES = new Set(['tab', 'renderer']);

export function classifyServerProcess(entry, serverPid) {
  const name = String(entry?.name || '').toLowerCase();
  const commandLine = String(entry?.commandLine || '').toLowerCase();
  const haystack = `${name} ${commandLine}`;
  if (INSTRUMENT_MARKERS.some((marker) => haystack.includes(marker))) return 'instrument';
  if (serverPid != null && Number(entry?.pid) === Number(serverPid)) return 'server';
  if (CONSOLE_HOST_NAMES.has(name)) return 'terminal-helper';
  if (TERMINAL_HELPER_SCRIPTS.some((script) => commandLine.includes(script))) return 'terminal-helper';
  return 'owned-child';
}

export function classifyBrowserProcess(entry) {
  return RENDERER_PROCESS_TYPES.has(String(entry?.type || '').toLowerCase()) ? 'renderer' : 'browser-support';
}

function bytesOf(entry) {
  return Number(entry?.privateBytes ?? entry?.workingSetBytes ?? 0) || 0;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = Array.from(values).sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function steadyBrowserSamples(run) {
  return (run?.browser?.samples || []).filter((sample) => sample.phase === 'steady-state');
}

export function buildBrowserPlateauSamples(run) {
  const steady = steadyBrowserSamples(run);
  const firstElapsed = Number(steady[0]?.elapsedMs || 0);
  return steady.map((sample) => {
    const processes = Array.isArray(sample.processes) ? sample.processes : [];
    const renderer = Number(sample.process?.workingSetBytes || 0)
      || processes.filter((entry) => classifyBrowserProcess(entry) === 'renderer').reduce((total, entry) => total + bytesOf(entry), 0);
    const totals = sample.ownerResources?.totals || {};
    return {
      elapsedMs: Math.max(0, Number(sample.elapsedMs || 0) - firstElapsed),
      memoryBytes: {
        renderer,
        'browser-aggregate': processes.reduce((total, entry) => total + bytesOf(entry), 0),
      },
      retainedResources: {
        listeners: Number(sample.dom?.jsEventListeners || 0),
        domNodes: Number(sample.dom?.nodes || 0),
        observers: Number(totals['resize-observer'] || 0)
          + Number(totals['intersection-observer'] || 0)
          + Number(totals['mutation-observer'] || 0),
        eventSources: Number(totals['event-source'] || 0),
        documents: Number(sample.dom?.documents || 0),
        timers: Number(totals.timeout || 0) + Number(totals.interval || 0),
        workers: Number(totals.worker || 0),
        terminals: Number(totals.terminal || 0),
      },
    };
  });
}

export function buildServerPlateauSamples(run) {
  const authority = run?.serverAuthority || run?.fixture || {};
  const serverPid = Number(authority.serverPid) || null;
  // 'launch' and 'post-terminal-30s' are not plateau: the tree is still being
  // built in one and deliberately torn down in the other.
  const workload = (Array.isArray(authority.processSamples) ? authority.processSamples : [])
    .filter((sample) => sample.phase === 'workload')
    .sort((left, right) => Number(left.elapsedMs) - Number(right.elapsedMs));
  const firstElapsed = Number(workload[0]?.elapsedMs || 0);
  return workload.map((sample) => {
    const processes = Array.isArray(sample.processes) ? sample.processes : [];
    const buckets = { server: 0, 'terminal-helper': 0, 'owned-child': 0 };
    for (const entry of processes) {
      const bucket = classifyServerProcess(entry, serverPid);
      if (bucket === 'instrument') continue;
      buckets[bucket] += Number(entry.workingSetBytes || 0) || 0;
    }
    return {
      elapsedMs: Math.max(0, Number(sample.elapsedMs || 0) - firstElapsed),
      memoryBytes: {
        ...buckets,
        // Recomputed rather than read from aggregateWorkingSetBytes, which
        // still counts the enumerator that produced the sample.
        'server-aggregate': buckets.server + buckets['terminal-helper'] + buckets['owned-child'],
      },
      retainedResources: {},
    };
  });
}

// A process must land in exactly one bucket. Overlapping predicates double
// count a working set and invent group growth.
export function bucketOverlaps(run) {
  const authority = run?.serverAuthority || run?.fixture || {};
  const serverPid = Number(authority.serverPid) || null;
  const overlaps = [];
  for (const sample of Array.isArray(authority.processSamples) ? authority.processSamples : []) {
    const seen = new Map();
    for (const entry of sample.processes || []) {
      const bucket = classifyServerProcess(entry, serverPid);
      const previous = seen.get(entry.pid);
      if (previous && previous !== bucket) overlaps.push({ pid: entry.pid, buckets: [previous, bucket] });
      seen.set(entry.pid, bucket);
    }
  }
  return overlaps;
}

// Buckets that sum over a population of short-lived processes (as opposed to
// 'server', which is the one long-lived authority pid, or the browser groups,
// which are Chrome's own process list). Only these can be growing because the
// workload legitimately spawns more of them, rather than because one of them
// leaks.
const POPULATION_GROUPS = Object.freeze(['terminal-helper', 'owned-child']);

export function buildMemoryPlateau(run, evaluate, options = {}) {
  const warmupMs = Number.isFinite(options.warmupMs) ? Number(options.warmupMs) : 5 * 60_000;
  const minSamples = Number.isFinite(options.minSamples) ? Number(options.minSamples) : 8;
  const maxGrowthPerHourPct = Number.isFinite(options.maxGrowthPerHourPct) ? Number(options.maxGrowthPerHourPct) : 5;
  // Justified against run-9 evidence (ENDURANCE-RUN9-COMPLETE.json): the
  // legitimately-churning owned-child bucket (agent processes the 3-agent
  // workload actually spawns) grows 1.215%/h end to end. A 5%/h population
  // budget leaves ~4x headroom above that observed legitimate-churn floor
  // while still failing terminal-helper's observed 59.85%/h aggregate growth
  // (which population attribution shows is ~100% population-driven, see
  // evaluatePopulationGrowth) by more than 10x.
  const maxPopulationGrowthPerHourPct = Number.isFinite(options.maxPopulationGrowthPerHourPct)
    ? Number(options.maxPopulationGrowthPerHourPct) : 5;
  const shared = { warmupMs, minSamples, maxGrowthPerHourPct };
  const browser = evaluate(buildBrowserPlateauSamples(run), {
    ...shared,
    requiredGroups: ['renderer', 'browser-aggregate'],
  });
  // A run without an owned server tree has no server groups to speak to; the
  // deterministic fixture lane is scored on the browser grid alone.
  const serverSamples = buildServerPlateauSamples(run);
  const server = serverSamples.length ? evaluate(serverSamples, {
    ...shared,
    requiredGroups: ['server', 'terminal-helper', 'owned-child', 'server-aggregate'],
    requiredResources: [],
  }) : null;
  const groups = { ...browser.groups, ...(server ? server.groups : {}) };

  // The population-bearing buckets' own group verdict above (aggregate bytes
  // vs a flat budget) cannot tell a leak inside a process apart from a
  // lifecycle failure to reap short-lived processes. Decompose each into a
  // member-level verdict (same-pid growth) and a population-level verdict
  // (member count / composition growth) and let those, not the raw aggregate
  // verdict, decide the gate for these two buckets.
  const population = {};
  if (server) {
    for (const group of POPULATION_GROUPS) {
      if (!groups[group]) continue;
      population[group] = evaluatePopulationGrowth(run, group, evaluate, {
        warmupMs, minSamples, maxGrowthPerHourPct, maxPopulationGrowthPerHourPct,
      });
    }
  }

  const gateVerdicts = [
    ...Object.entries(groups)
      .filter(([name]) => !POPULATION_GROUPS.includes(name))
      .map(([, entry]) => entry.verdict),
    ...Object.values(population).map((entry) => entry.verdict),
    ...Object.values(browser.retainedResources).map((entry) => entry.verdict),
  ];
  let verdict = 'insufficient-evidence';
  if (browser.verdict !== 'insufficient-evidence' && (!server || server.verdict !== 'insufficient-evidence')) {
    if (gateVerdicts.includes('fail')) verdict = 'fail';
    else if (gateVerdicts.includes('insufficient-evidence')) verdict = 'insufficient-evidence';
    else if (gateVerdicts.includes('population-growth')) verdict = 'population-growth';
    else verdict = 'pass';
  }
  return {
    verdict,
    warmupMs,
    minSamples,
    maxGrowthPerHourPct,
    maxPopulationGrowthPerHourPct,
    postWarmupSampleCount: { browser: browser.postWarmupSampleCount, server: server ? server.postWarmupSampleCount : null },
    evenlySpaced: { browser: browser.evenlySpaced, server: server ? server.evenlySpaced : null },
    groups,
    population,
    retainedResources: browser.retainedResources,
    bucketOverlaps: bucketOverlaps(run),
    reasons: [...browser.reasons, ...(server ? server.reasons : [])],
  };
}

const STEADY_DELTA_FIELDS = Object.freeze(['documents', 'nodes', 'jsEventListeners', 'attachedNodes']);

// The recorded browser.steadyState.delta is a raw endpoint difference: 'before'
// is the first steady sample (taken ~1 minute in, still inside the plateau's own
// warm-up) and 'after' is whatever single sample the run ended on. Both windows
// are recomputed here so the gate honours the same warm-up the plateau does.
//
// Thirds, not a fixed tail: the scenario deliberately grows the DOM near the end
// of the run and holds it there for tens of samples, so a median of the last N
// still lands on the burst. A third-window median is only moved by a level
// change that occupies most of the third.
export function buildSteadyStateDelta(run, options = {}) {
  const warmupMs = Number.isFinite(options.warmupMs) ? Number(options.warmupMs) : 5 * 60_000;
  const minWindowSamples = Math.max(3, Number(options.minWindowSamples) || 8);
  const steady = steadyBrowserSamples(run);
  const firstElapsed = Number(steady[0]?.elapsedMs || 0);
  const postWarmup = steady.filter((sample) => Number(sample.elapsedMs) - firstElapsed >= warmupMs);
  const width = Math.floor(postWarmup.length / 3);
  if (width < minWindowSamples) return null;
  const head = postWarmup.slice(0, width);
  const tail = postWarmup.slice(-width);
  const centroid = (window) => median(window.map((sample) => Number(sample.elapsedMs || 0)));
  const hoursApart = Math.max(1e-9, (centroid(tail) - centroid(head)) / 3_600_000);
  const levelOf = (window) => Object.fromEntries(STEADY_DELTA_FIELDS
    .map((field) => [field, median(window.map((sample) => Number(sample.dom?.[field] || 0)))]));
  const before = levelOf(head);
  const after = levelOf(tail);
  const delta = Object.fromEntries(STEADY_DELTA_FIELDS.map((field) => [field, after[field] - before[field]]));
  return {
    warmupMs,
    windowSamples: width,
    hoursApart,
    postWarmupSampleCount: postWarmup.length,
    before,
    after,
    delta,
    growthPerHourPct: Object.fromEntries(STEADY_DELTA_FIELDS
      .map((field) => [field, (delta[field] / Math.max(1, before[field])) / hoursApart * 100])),
  };
}

// A bucket total is a sum over a population that changes as terminals and
// agents come and go. Growth in the total is only a leak when the members
// themselves grow, so the two are reported apart.
export function decomposeServerGroup(run, group, options = {}) {
  const warmupMs = Number.isFinite(options.warmupMs) ? Number(options.warmupMs) : 5 * 60_000;
  const authority = run?.serverAuthority || run?.fixture || {};
  const serverPid = Number(authority.serverPid) || null;
  const workload = (Array.isArray(authority.processSamples) ? authority.processSamples : [])
    .filter((sample) => sample.phase === 'workload')
    .sort((left, right) => Number(left.elapsedMs) - Number(right.elapsedMs));
  const firstElapsed = Number(workload[0]?.elapsedMs || 0);
  const window = workload.filter((sample) => Number(sample.elapsedMs) - firstElapsed >= warmupMs);
  const byPid = new Map();
  const counts = [];
  for (const sample of window) {
    let members = 0;
    for (const entry of sample.processes || []) {
      if (classifyServerProcess(entry, serverPid) !== group) continue;
      members += 1;
      const record = byPid.get(entry.pid) || { pid: entry.pid, name: entry.name, samples: 0, first: null, last: null, min: Infinity, max: 0 };
      const bytes = Number(entry.workingSetBytes || 0) || 0;
      record.samples += 1;
      if (record.first == null) record.first = bytes;
      record.last = bytes;
      record.min = Math.min(record.min, bytes);
      record.max = Math.max(record.max, bytes);
      byPid.set(entry.pid, record);
    }
    counts.push(members);
  }
  const members = [...byPid.values()].map((record) => ({
    ...record,
    growthBytes: Number(record.last) - Number(record.first),
    growthPct: record.first ? ((record.last - record.first) / record.first) * 100 : 0,
  }));
  return {
    group,
    sampleCount: window.length,
    memberCount: { min: counts.length ? Math.min(...counts) : 0, max: counts.length ? Math.max(...counts) : 0 },
    distinctPids: members.length,
    // Members present for the whole window are the only ones whose own growth
    // a plateau can speak to; short-lived members change the total by existing.
    persistentMembers: members.filter((entry) => entry.samples === window.length),
    transientMembers: members.filter((entry) => entry.samples !== window.length),
  };
}

// A per-sample time series for one server-side population bucket: how many
// members it has, what the whole bucket weighs, and what just the members
// that survived the entire post-warm-up window weigh. The last field is what
// makes member-level growth (a real leak) separable from population-level
// growth (churn, or a genuinely larger workload) without asserting a leak
// from processes that were never observed continuously.
export function buildPopulationSeries(run, group, options = {}) {
  const warmupMs = Number.isFinite(options.warmupMs) ? Number(options.warmupMs) : 5 * 60_000;
  const authority = run?.serverAuthority || run?.fixture || {};
  const serverPid = Number(authority.serverPid) || null;
  const workload = (Array.isArray(authority.processSamples) ? authority.processSamples : [])
    .filter((sample) => sample.phase === 'workload')
    .sort((left, right) => Number(left.elapsedMs) - Number(right.elapsedMs));
  const firstElapsed = Number(workload[0]?.elapsedMs || 0);
  const window = workload.filter((sample) => Number(sample.elapsedMs) - firstElapsed >= warmupMs);

  // Pass 1: a pid counts as persistent only if it is present in every sample
  // of the window actually scored, not merely somewhere in the run.
  const sampleCountByPid = new Map();
  for (const sample of window) {
    const seenThisSample = new Set();
    for (const entry of sample.processes || []) {
      if (classifyServerProcess(entry, serverPid) !== group) continue;
      if (seenThisSample.has(entry.pid)) continue;
      seenThisSample.add(entry.pid);
      sampleCountByPid.set(entry.pid, (sampleCountByPid.get(entry.pid) || 0) + 1);
    }
  }
  const persistentPids = new Set([...sampleCountByPid.entries()]
    .filter(([, count]) => count === window.length)
    .map(([pid]) => pid));

  // Pass 2: build the series and, in the same pass, the arrival/departure
  // ledger — a pid whose first appearance is after index 0 arrived during the
  // window; one whose last appearance is before the final index departed
  // during it. A pid present start-to-end is neither.
  const firstSeenIndex = new Map();
  const lastSeenIndex = new Map();
  const series = window.map((sample, index) => {
    let memberCount = 0;
    let aggregateBytes = 0;
    let persistentBytes = 0;
    const seenThisSample = new Set();
    for (const entry of sample.processes || []) {
      if (classifyServerProcess(entry, serverPid) !== group) continue;
      if (seenThisSample.has(entry.pid)) continue;
      seenThisSample.add(entry.pid);
      const bytes = Number(entry.workingSetBytes || 0) || 0;
      memberCount += 1;
      aggregateBytes += bytes;
      if (persistentPids.has(entry.pid)) persistentBytes += bytes;
      if (!firstSeenIndex.has(entry.pid)) firstSeenIndex.set(entry.pid, index);
      lastSeenIndex.set(entry.pid, index);
    }
    return { elapsedMs: Number(sample.elapsedMs) - firstElapsed, memberCount, aggregateBytes, persistentBytes };
  });
  const lastIndex = window.length - 1;
  let arrivals = 0;
  let departures = 0;
  for (const [pid, first] of firstSeenIndex) {
    if (first > 0) arrivals += 1;
    if (lastSeenIndex.get(pid) < lastIndex) departures += 1;
  }
  return {
    group,
    warmupMs,
    sampleCount: window.length,
    distinctPidCount: firstSeenIndex.size,
    persistentPidCount: persistentPids.size,
    arrivals,
    departures,
    series,
  };
}

// Decompose one population bucket's aggregate growth into a member-level
// verdict (do the same-pid processes that lived the whole window grow?) and a
// population-level verdict (does the bucket's member count / composition
// grow?). Both robust budgets and the Theil-Sen/median-baseline machinery are
// the exact ones `evaluate` (evaluateMemoryPlateau) already uses for every
// other group, applied here to synthetic series built for this purpose, so a
// population verdict is held to the same statistical standard as a member
// verdict rather than a bespoke one.
export function evaluatePopulationGrowth(run, group, evaluate, options = {}) {
  const warmupMs = Number.isFinite(options.warmupMs) ? Number(options.warmupMs) : 5 * 60_000;
  const minSamples = Number.isFinite(options.minSamples) ? Number(options.minSamples) : 8;
  const maxMemberGrowthPerHourPct = Number.isFinite(options.maxGrowthPerHourPct) ? Number(options.maxGrowthPerHourPct) : 5;
  const maxPopulationGrowthPerHourPct = Number.isFinite(options.maxPopulationGrowthPerHourPct)
    ? Number(options.maxPopulationGrowthPerHourPct) : 5;

  const population = buildPopulationSeries(run, group, { warmupMs });
  const bytesSeries = population.series.map((sample) => ({
    elapsedMs: sample.elapsedMs,
    memoryBytes: { aggregate: sample.aggregateBytes, persistent: sample.persistentBytes },
  }));
  const countSeries = population.series.map((sample) => ({
    elapsedMs: sample.elapsedMs,
    memoryBytes: { count: sample.memberCount },
  }));
  const bytesEval = evaluate(bytesSeries, {
    warmupMs: 0, minSamples, maxGrowthPerHourPct: maxMemberGrowthPerHourPct,
    requiredGroups: ['aggregate', 'persistent'], requiredResources: [],
  });
  const countEval = evaluate(countSeries, {
    warmupMs: 0, minSamples, maxGrowthPerHourPct: maxPopulationGrowthPerHourPct,
    requiredGroups: ['count'], requiredResources: [],
  });

  const insufficient = bytesEval.verdict === 'insufficient-evidence' || countEval.verdict === 'insufficient-evidence';
  const aggregate = bytesEval.groups.aggregate;
  const persistent = bytesEval.groups.persistent;
  const count = countEval.groups.count;
  const hasPersistentCoverage = population.persistentPidCount > 0;

  // A member can only be said to grow (or not) if it was observed for the
  // whole window; pure churn (every member transient) leaves no member to
  // make that claim about, so it is reported honestly rather than as a pass.
  const memberVerdict = insufficient ? 'insufficient-evidence'
    : (!hasPersistentCoverage ? 'no-persistent-members' : persistent.verdict);

  // Attribute the aggregate's own hourly growth: the share explained by the
  // persistent members' own growth is member-attributable; whatever is left
  // (composition turnover into differently-sized members, or the population
  // literally getting bigger) is population-attributable.
  const persistentContributionBytesPerHour = hasPersistentCoverage ? (persistent.slopeBytesPerHour || 0) : 0;
  const aggregateSlopeBytesPerHour = aggregate?.slopeBytesPerHour ?? 0;
  const populationAttributableBytesPerHour = aggregateSlopeBytesPerHour - persistentContributionBytesPerHour;
  const populationAttributableGrowthPerHourPct = aggregate?.baselineBytes
    ? (populationAttributableBytesPerHour / aggregate.baselineBytes) * 100 : 0;
  const populationAttributableSharePct = aggregate?.growthPerHourPct
    ? Math.min(100, Math.max(0, (populationAttributableGrowthPerHourPct / aggregate.growthPerHourPct) * 100))
    : null;

  let verdict = 'insufficient-evidence';
  if (!insufficient) {
    if (memberVerdict === 'fail') {
      verdict = 'fail';
    } else if (populationAttributableGrowthPerHourPct >= maxPopulationGrowthPerHourPct - 1e-9 || count.verdict === 'fail') {
      verdict = 'population-growth';
    } else {
      verdict = 'pass';
    }
  }

  return {
    group,
    verdict,
    memberVerdict,
    warmupMs,
    minSamples,
    maxMemberGrowthPerHourPct,
    maxPopulationGrowthPerHourPct,
    sampleCount: population.sampleCount,
    distinctPidCount: population.distinctPidCount,
    persistentPidCount: population.persistentPidCount,
    arrivals: population.arrivals,
    departures: population.departures,
    memberCount: {
      baseline: count?.baselineBytes ?? null,
      slopePerHour: count?.slopeBytesPerHour ?? null,
      growthPerHourPct: count?.growthPerHourPct ?? null,
      verdict: count?.verdict ?? 'insufficient-evidence',
    },
    aggregateGrowthPerHourPct: aggregate?.growthPerHourPct ?? null,
    persistentGrowthPerHourPct: hasPersistentCoverage ? (persistent?.growthPerHourPct ?? null) : null,
    populationAttributableGrowthPerHourPct,
    populationAttributableSharePct,
  };
}
