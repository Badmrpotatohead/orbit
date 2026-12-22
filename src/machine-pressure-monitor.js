// Cached host-machine pressure snapshot. Synchronous sampling uses Node's in-memory
// os APIs; platform probes run asynchronously on the sampler cadence, never on HTTP requests.
import * as os from 'node:os';
import { createMachinePressureProbe, collectMachinePressureProbe } from './machine-pressure-probe.js';

export const HISTORY_LIMIT = 50;
export const SAMPLE_INTERVAL_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
const GIGABYTE = 1024 ** 3;
const WINDOWS_METRICS_INTERVAL_SAMPLES = 3;

function n(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value) {
  return Math.max(0, Math.min(100, n(value)));
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(n(value) * factor) / factor;
}

function levelFor(value, amberAt, redAbove) {
  const measured = n(value);
  if (measured < amberAt) return 'green';
  if (measured <= redAbove) return 'amber';
  return 'red';
}

function urgencyScore(value, amberAt, redAbove) {
  const measured = Math.max(0, n(value));
  // The display score is a severity scale, not a capacity percentage. Keeping
  // every green factor below 40 prevents a healthy host from looking urgent.
  if (measured < amberAt) return measured / amberAt * 40;
  if (measured <= redAbove) return 40 + ((measured - amberAt) / (redAbove - amberAt)) * 35;
  return Math.min(100, 75 + ((measured - redAbove) / Math.max(1, redAbove)) * 25);
}

function worstLevel(levels) {
  if (levels.includes('red')) return 'red';
  if (levels.includes('amber')) return 'amber';
  return 'green';
}

function adviceFor(level, dominantFactor, metrics) {
  if (level !== 'red') return null;
  // Advice is gated on the measured value, not just the factor label. It also
  // deliberately avoids repeating numbers rendered in the detail panel.
  if (metrics.pagedPoolBytes > 9 * GIGABYTE || metrics.spawnLatencyMs > 500) {
    return 'Reboot the computer to clear kernel paging pressure and restore process-launch responsiveness.';
  }
  if (metrics.uptimeDays > 10) {
    return 'Reboot the computer to clear accumulated kernel and paging pressure.';
  }
  if (metrics.ramUsedPct > 88) {
    return 'Close memory-heavy applications or restart them before continuing work.';
  }
  if (metrics.sustainedCpuPct > 90) {
    return 'Pause or close the workload consuming the processor, then let the machine settle.';
  }
  return dominantFactor === 'uptime'
    ? 'Reboot the computer to clear accumulated kernel and paging pressure.'
    : 'Close the heaviest host workload and let the machine settle.';
}

export function scoreMachinePressure({
  ramUsedPct = 0,
  sustainedCpuPct = 0,
  uptimeDays = 0,
  spawnLatencyMs = 0,
  commitChargePct = 0,
  pagedPoolBytes = 0,
} = {}) {
  const metrics = {
    ramUsedPct: clamp(ramUsedPct),
    sustainedCpuPct: clamp(sustainedCpuPct),
    uptimeDays: Math.max(0, n(uptimeDays)),
    spawnLatencyMs: Math.max(0, n(spawnLatencyMs)),
    commitChargePct: clamp(commitChargePct),
    pagedPoolBytes: Math.max(0, n(pagedPoolBytes)),
  };
  const levels = {
    ram: levelFor(metrics.ramUsedPct, 75, 88),
    cpu: levelFor(metrics.sustainedCpuPct, 70, 90),
    uptime: levelFor(metrics.uptimeDays, 5, 10),
    spawnLatency: levelFor(metrics.spawnLatencyMs, 150, 500),
    commitCharge: levelFor(metrics.commitChargePct, 80, 90),
    pagedPool: levelFor(metrics.pagedPoolBytes, 6 * GIGABYTE, 9 * GIGABYTE),
  };
  const scores = {
    ram: urgencyScore(metrics.ramUsedPct, 75, 88),
    cpu: urgencyScore(metrics.sustainedCpuPct, 70, 90),
    uptime: urgencyScore(metrics.uptimeDays, 5, 10),
    spawnLatency: urgencyScore(metrics.spawnLatencyMs, 150, 500),
    commitCharge: urgencyScore(metrics.commitChargePct, 80, 90),
    pagedPool: urgencyScore(metrics.pagedPoolBytes, 6 * GIGABYTE, 9 * GIGABYTE),
  };
  const level = worstLevel(Object.values(levels));
  const dominantFactor = Object.keys(scores).sort((a, b) => scores[b] - scores[a])[0];
  const score = round(Math.max(...Object.values(scores)), 1);
  return {
    score,
    level,
    dominantFactor,
    advice: adviceFor(level, dominantFactor, metrics),
    metrics: {
      ramUsedPct: round(metrics.ramUsedPct),
      sustainedCpuPct: round(metrics.sustainedCpuPct),
      uptimeDays: round(metrics.uptimeDays, 2),
      spawnLatencyMs: round(metrics.spawnLatencyMs),
      commitChargePct: round(metrics.commitChargePct),
      pagedPoolBytes: round(metrics.pagedPoolBytes, 0),
    },
    levels,
    components: {
      ram: { value: round(metrics.ramUsedPct), level: levels.ram, score: round(scores.ram) },
      cpu: { value: round(metrics.sustainedCpuPct), level: levels.cpu, score: round(scores.cpu) },
      uptime: { value: round(metrics.uptimeDays, 2), level: levels.uptime, score: round(scores.uptime) },
      spawnLatency: { value: round(metrics.spawnLatencyMs), level: levels.spawnLatency, score: round(scores.spawnLatency) },
      commitCharge: { value: round(metrics.commitChargePct), level: levels.commitCharge, score: round(scores.commitCharge) },
      pagedPool: { value: round(metrics.pagedPoolBytes, 0), level: levels.pagedPool, score: round(scores.pagedPool) },
    },
  };
}

function cpuTotals(cpus) {
  return (Array.isArray(cpus) ? cpus : []).reduce((totals, cpu) => {
    const times = cpu?.times || {};
    const user = n(times.user);
    const nice = n(times.nice);
    const sys = n(times.sys);
    const irq = n(times.irq);
    const idle = n(times.idle);
    totals.total += user + nice + sys + irq + idle;
    totals.idle += idle;
    return totals;
  }, { total: 0, idle: 0 });
}

function readHostSample(osModule) {
  const totalmem = Math.max(0, n(osModule.totalmem()));
  const freemem = Math.max(0, Math.min(totalmem, n(osModule.freemem())));
  return {
    totalmem,
    freemem,
    ramUsedPct: totalmem > 0 ? (totalmem - freemem) / totalmem * 100 : 0,
    cpu: cpuTotals(osModule.cpus()),
    uptimeSeconds: Math.max(0, n(osModule.uptime())),
  };
}

export function createMachinePressureMonitor({
  osModule = os,
  log = () => {},
  intervalMs = SAMPLE_INTERVAL_MS,
  now = () => Date.now(),
  platform = process.platform,
  spawnFn = null,
  probeFactory = createMachinePressureProbe,
} = {}) {
  let previousCpu = null;
  let cpuHistory = [];
  let timer = null;
  let probeTimer = null;
  let probeInFlight = false;
  let probe = null;
  let probeGeneration = 0;
  let probeHealth = { status: 'pending', errors: [] };
  let sampleCount = 0;
  let spawnLatencyMs = 0;
  let windowsMetrics = { commitChargePct: 0, pagedPoolBytes: 0 };
  let snapshot = {
    score: 0,
    level: 'green',
    dominantFactor: 'ram',
    advice: null,
    sampledAt: null,
    metrics: { ramUsedPct: 0, sustainedCpuPct: 0, uptimeDays: 0, spawnLatencyMs: 0, commitChargePct: 0, pagedPoolBytes: 0 },
    components: {},
    history: [],
  };

  function queueBackgroundProbe() {
    if (probeTimer || probeInFlight) return;
    // Schedule the worker outside the synchronous sampler. The worker, rather
    // than this timer boundary, isolates child creation from the main loop.
    probeTimer = setImmediate(() => {
      probeTimer = null;
      if (probeInFlight) return;
      probeInFlight = true;
      const readWindowsMetrics = platform === 'win32'
        && (sampleCount === 1 || sampleCount % WINDOWS_METRICS_INTERVAL_SAMPLES === 0);
      const generation = probeGeneration;
      const options = { platform, readWindowsMetrics };
      // A supplied spawn function is a test seam. Production always uses the
      // reusable worker: setImmediate alone does not isolate Windows spawn.
      let pending;
      try {
        pending = spawnFn
          ? collectMachinePressureProbe({ ...options, spawnFn })
          : (probe ||= probeFactory()).sample(options);
      } catch (error) { pending = Promise.reject(error); }
      void Promise.resolve(pending).then(result => {
        if (generation !== probeGeneration) return;
        if (Number.isFinite(result.spawnLatencyMs)) spawnLatencyMs = result.spawnLatencyMs;
        if (result.windowsMetrics) windowsMetrics = result.windowsMetrics;
        probeHealth = { status: result.errors?.length ? 'degraded' : 'ok', errors: result.errors || [] };
      }, error => {
        if (generation === probeGeneration) probeHealth = { status: 'unavailable', errors: [String(error?.message || error)] };
      }).finally(() => { if (generation === probeGeneration) probeInFlight = false; });
    });
  }

  function sample() {
    sampleCount += 1;
    const host = readHostSample(osModule);
    const totalDelta = host.cpu.total - (previousCpu?.total || host.cpu.total);
    const idleDelta = host.cpu.idle - (previousCpu?.idle || host.cpu.idle);
    const cpuPct = totalDelta > 0 ? clamp((1 - idleDelta / totalDelta) * 100) : 0;
    previousCpu = host.cpu;
    cpuHistory = [...cpuHistory, cpuPct].slice(-3);
    const sustainedCpuPct = cpuHistory.reduce((sum, value) => sum + value, 0) / Math.max(1, cpuHistory.length);
    const next = scoreMachinePressure({
      ramUsedPct: host.ramUsedPct,
      sustainedCpuPct,
      uptimeDays: host.uptimeSeconds * 1000 / DAY_MS,
      spawnLatencyMs,
      ...windowsMetrics,
    });
    const sampledAt = new Date(now()).toISOString();
    const history = [...snapshot.history, {
      sampledAt,
      probeHealth,
      score: next.score,
      level: next.level,
      dominantFactor: next.dominantFactor,
      metrics: next.metrics,
      components: next.components,
    }].slice(-HISTORY_LIMIT);
    if (next.level !== snapshot.level) {
      log(`[machine-pressure] transition ${snapshot.level}->${next.level} score=${next.score} dominant=${next.dominantFactor} ramUsedPct=${next.metrics.ramUsedPct} sustainedCpuPct=${next.metrics.sustainedCpuPct} uptimeDays=${next.metrics.uptimeDays} spawnLatencyMs=${next.metrics.spawnLatencyMs} commitChargePct=${next.metrics.commitChargePct} pagedPoolBytes=${next.metrics.pagedPoolBytes}`);
    }
    snapshot = { ...next, sampledAt, probeHealth, history };
    queueBackgroundProbe();
    return snapshot;
  }

  return {
    sample,
    getSnapshot: () => snapshot,
    start() {
      if (!timer) {
        sample();
        timer = setInterval(sample, Math.max(SAMPLE_INTERVAL_MS, n(intervalMs, SAMPLE_INTERVAL_MS)));
        timer.unref?.();
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (probeTimer) clearImmediate(probeTimer);
      probeTimer = null;
      probeGeneration += 1;
      probeInFlight = false;
      probe?.stop();
      probe = null;
      previousCpu = null;
      cpuHistory = [];
    },
    isRunning: () => !!timer,
  };
}
