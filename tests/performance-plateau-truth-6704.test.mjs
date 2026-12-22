// Prompt #6704 — the endurance memory-plateau gate must measure what the raw
// process trajectories actually show. Each test pins one way the parent
// instrument manufactured growth that no raw series contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  bucketOverlaps,
  buildMemoryPlateau,
  buildPopulationSeries,
  buildServerPlateauSamples,
  buildSteadyStateDelta,
  classifyServerProcess,
  evaluatePopulationGrowth,
} from '../scripts/performance-plateau-model.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Dynamic import, not createRequire: the module is a classic script inside an
// ESM package, and require() of it throws under the Electron test runtime.
await import(pathToFileURL(path.join(root, 'src', 'modules', 'renderer-performance-recovery.js')).href);
const recovery = globalThis.OrbitRendererPerformanceRecovery;

// The predicate the parent harness used to fill the terminal-helper bucket.
const PARENT_HELPER_PATTERN = /conhost|openconsole|terminal|pty|helper/i;

const HOUR_MS = 3_600_000;
const SAMPLE_GAP_MS = 30_000;

function plateauSeries({ count = 60, base = 100_000_000, growthPctPerHour = 0, spikeAt = [], spikeFactor = 3 }) {
  return Array.from({ length: count }, (_, index) => {
    const elapsedMs = index * SAMPLE_GAP_MS;
    const level = base * (1 + ((growthPctPerHour / 100) * (elapsedMs / HOUR_MS)));
    const value = spikeAt.includes(index) ? level * spikeFactor : level;
    return {
      elapsedMs,
      memoryBytes: { renderer: value },
      retainedResources: { domNodes: Math.round(value / 10_000) },
    };
  });
}

test('#6704 a flat plateau with transient bursts passes and a 5%/hour ramp still fails', () => {
  const options = { warmupMs: 0, minSamples: 8, maxGrowthPerHourPct: 5, requiredGroups: ['renderer'], requiredResources: ['domNodes'] };

  // Bursts near the window end are exactly what tilted the parent's
  // least-squares fit; the raw level before and after them is unchanged.
  const flat = recovery.evaluateMemoryPlateau(plateauSeries({ spikeAt: [51, 53, 56, 58] }), options);
  assert.equal(flat.groups.renderer.verdict, 'pass', 'flat-with-spike memory must not read as growth');
  assert.equal(flat.retainedResources.domNodes.verdict, 'pass', 'flat-with-spike DOM must not read as a leak');
  assert.equal(flat.verdict, 'pass');
  assert.ok(
    Math.abs(flat.groups.renderer.leastSquaresBytesPerHour) > Math.abs(flat.groups.renderer.slopeBytesPerHour) * 4,
    'the fixture must actually be one a least-squares fit gets wrong',
  );

  const leak = recovery.evaluateMemoryPlateau(plateauSeries({ growthPctPerHour: 5 }), options);
  assert.equal(leak.groups.renderer.verdict, 'fail', 'a genuine 5%/hour memory ramp must fail');
  assert.equal(leak.retainedResources.domNodes.verdict, 'fail', 'a genuine 5%/hour DOM ramp must fail');
  assert.ok(leak.groups.renderer.growthPerHourPct > 4.9 && leak.groups.renderer.growthPerHourPct < 5.1,
    `the reported rate must match the injected rate, got ${leak.groups.renderer.growthPerHourPct}`);

  // A leak the robust estimator would reject as noise if it were not sustained.
  const smallLeak = recovery.evaluateMemoryPlateau(plateauSeries({ growthPctPerHour: 5, spikeAt: [4, 22, 47] }), options);
  assert.equal(smallLeak.groups.renderer.verdict, 'fail', 'bursts must not mask a sustained ramp');
});

test('#6704 process buckets are classified by identity, so a checkout path cannot move a process', () => {
  // Reproduces the measured run4 evidence: the worktree was named
  // "repair-pty-wt", so every process launched from it matched /pty/ and the
  // authority server landed in both the server bucket and terminal-helper.
  const authorityServer = {
    pid: 4242,
    name: 'electron.exe',
    commandLine: '"C:\\repo\\.orbit\\tmp\\repair-pty-wt\\node_modules\\electron\\dist\\electron.exe"'
      + ' "C:\\repo\\.orbit\\tmp\\repair-pty-wt\\scripts\\performance-recovery-production-authority-6603.mjs" --server-child',
    workingSetBytes: 500_000_000,
  };
  const inspectorProbe = {
    pid: 4243,
    name: 'powershell.exe',
    commandLine: 'powershell.exe -NoProfile -File "C:\\repo\\src\\windows-process-inspector-helper.ps1"',
    workingSetBytes: 95_000_000,
  };
  const enumerator = {
    pid: 4244,
    name: 'powershell.exe',
    commandLine: 'powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId"',
    workingSetBytes: 77_000_000,
  };
  const broker = {
    pid: 4245,
    name: 'electron.exe',
    commandLine: '"C:\\repo\\node_modules\\electron\\dist\\electron.exe" "C:\\repo\\src\\agent-pty-broker-child.js"',
    workingSetBytes: 80_000_000,
  };
  const consoleHost = { pid: 4246, name: 'conhost.exe', commandLine: '\\??\\C:\\WINDOWS\\system32\\conhost.exe --headless', workingSetBytes: 8_000_000 };
  const agent = { pid: 4247, name: 'codex.exe', commandLine: 'C:\\Users\\x\\codex.exe exec', workingSetBytes: 300_000_000 };

  assert.ok(PARENT_HELPER_PATTERN.test(`${authorityServer.name} ${authorityServer.commandLine}`),
    'the parent predicate must match the authority server via its checkout path');
  assert.equal(classifyServerProcess(authorityServer, 4242), 'server');
  assert.equal(classifyServerProcess(inspectorProbe, 4242), 'instrument');
  assert.equal(classifyServerProcess(enumerator, 4242), 'instrument');
  assert.equal(classifyServerProcess(broker, 4242), 'terminal-helper');
  assert.equal(classifyServerProcess(consoleHost, 4242), 'terminal-helper');
  assert.equal(classifyServerProcess(agent, 4242), 'owned-child');

  const processes = [authorityServer, inspectorProbe, enumerator, broker, consoleHost, agent];
  const parentServerBytes = processes.filter((entry) => entry.pid === 4242)
    .reduce((total, entry) => total + entry.workingSetBytes, 0);
  const parentHelperBytes = processes.filter((entry) => PARENT_HELPER_PATTERN.test(`${entry.name} ${entry.commandLine}`))
    .reduce((total, entry) => total + entry.workingSetBytes, 0);
  assert.ok(parentHelperBytes > parentServerBytes,
    'the parent terminal-helper bucket swallowed the server it already counted');
  assert.equal(parentHelperBytes, 500_000_000 + 95_000_000 + 80_000_000 + 8_000_000,
    'parent bucket includes the server, the inspector probe, the broker and the console host');

  const run = { serverAuthority: { serverPid: 4242, processSamples: [{ phase: 'workload', elapsedMs: 0, processes }] } };
  assert.deepEqual(bucketOverlaps(run), [], 'no process may land in two buckets');
  const [sample] = buildServerPlateauSamples(run);
  assert.equal(sample.memoryBytes.server, 500_000_000);
  assert.equal(sample.memoryBytes['terminal-helper'], 88_000_000, 'broker plus console host, nothing else');
  assert.equal(sample.memoryBytes['owned-child'], 300_000_000);
  assert.equal(sample.memoryBytes['server-aggregate'], 888_000_000, 'the enumerator that produced the sample is not part of it');
});

function serverProcess(pid, name, commandLine, workingSetBytes) {
  return { pid, name, commandLine, workingSetBytes };
}

function aliasingRun() {
  // 6 server enumerations at 200s cadence against 40 browser samples at 30s:
  // the parent nearest-sample join replicated each server enumeration ~7x.
  const serverSamples = Array.from({ length: 12 }, (_, index) => {
    const processes = [
      serverProcess(1, 'electron.exe', 'C:\\repo\\scripts\\authority.mjs --server-child', 500_000_000),
      serverProcess(2, 'electron.exe', 'C:\\repo\\src\\agent-pty-broker-child.js', 80_000_000),
      serverProcess(3, 'conhost.exe', 'conhost.exe --headless', 8_000_000),
      serverProcess(9, 'codex.exe', 'codex.exe exec', 300_000_000),
    ];
    // A transient instrument probe the parent filed under terminal-helper.
    if (index % 3 === 0) {
      processes.push(serverProcess(100 + index, 'powershell.exe', 'powershell.exe -File "C:\\repo\\src\\windows-process-inspector-helper.ps1"', 95_000_000));
    }
    // Console hosts appear and vanish as terminals open; near the window end
    // two extra ones are alive, which is exactly the shape a least-squares fit
    // turns into a trend.
    if (index >= 9) {
      processes.push(serverProcess(200 + index, 'conhost.exe', 'conhost.exe --headless', 8_000_000));
      processes.push(serverProcess(300 + index, 'conhost.exe', 'conhost.exe --headless', 8_000_000));
    }
    return { phase: 'workload', elapsedMs: index * 200_000, processes };
  });
  const browserSamples = Array.from({ length: 60 }, (_, index) => ({
    phase: 'steady-state',
    elapsedMs: 60_000 + (index * 30_000),
    dom: { documents: 5, nodes: 12_000, jsEventListeners: 1_150, attachedNodes: 3_868 },
    ownerResources: { totals: {} },
    process: { workingSetBytes: 400_000_000 },
    processes: [
      { pid: 11, type: 'Tab', privateBytes: 360_000_000 },
      { pid: 12, type: 'Utility', privateBytes: 15_000_000 },
    ],
  }));
  return {
    browser: { samples: browserSamples },
    serverAuthority: { serverPid: 1, processSamples: serverSamples },
  };
}

test('#6704 the server grid is never replicated onto the browser grid', () => {
  const run = aliasingRun();
  assert.equal(buildServerPlateauSamples(run).length, 12, 'one plateau sample per server enumeration');

  const plateau = buildMemoryPlateau(run, recovery.evaluateMemoryPlateau, { warmupMs: 0, minSamples: 8, maxGrowthPerHourPct: 5 });
  assert.equal(plateau.postWarmupSampleCount.server, 12,
    'the server series must never be longer than the number of server enumerations');
  assert.equal(plateau.postWarmupSampleCount.browser, 60);
  assert.deepEqual(plateau.bucketOverlaps, []);

  // Every member process is flat; only the population moves. The transient
  // inspector probe belongs to no bucket at all.
  assert.equal(plateau.groups['terminal-helper'].verdict, 'pass',
    `console-host churn is not a leak, got ${plateau.groups['terminal-helper'].growthPerHourPct}%/h`);
  assert.equal(plateau.groups.server.verdict, 'pass');
  assert.equal(plateau.groups['owned-child'].verdict, 'pass');
  assert.equal(plateau.verdict, 'pass');
  assert.ok(
    plateau.groups['terminal-helper'].leastSquaresBytesPerHour > plateau.groups['terminal-helper'].slopeBytesPerHour,
    'the fixture must be one the parent estimator gets wrong',
  );
});

test('#6704 the steady-state delta honours warm-up and is not anchored on the run-end burst', () => {
  const level = (index) => {
    if (index < 10) return 8_000; // warm-up: the DOM has not been built yet
    if (index >= 84) return 15_400; // the scenario deliberately grows the DOM at the end
    return 11_900 + (index % 3);
  };
  const samples = Array.from({ length: 92 }, (_, index) => ({
    phase: 'steady-state',
    elapsedMs: index * 30_000,
    dom: { documents: 5, nodes: level(index), jsEventListeners: 1_150, attachedNodes: 3_868 },
  }));
  const run = { browser: { samples } };

  const recordedDelta = samples.at(-1).dom.nodes - samples[0].dom.nodes;
  assert.equal(recordedDelta, 7_400, 'the recorded endpoint delta straddles warm-up and the closing burst');

  const corrected = buildSteadyStateDelta(run, { warmupMs: 5 * 60_000 });
  assert.equal(corrected.warmupMs, 5 * 60_000);
  assert.equal(corrected.postWarmupSampleCount, 82, 'the first 5 minutes are outside the plateau');
  assert.ok(Math.abs(corrected.delta.nodes) <= 2, `plateau delta must be flat, got ${corrected.delta.nodes}`);
  assert.ok(corrected.growthPerHourPct.nodes < 2, `plateau growth must be bounded, got ${corrected.growthPerHourPct.nodes}%/h`);
  assert.equal(corrected.delta.documents, 0);

  // A DOM that really does climb across the plateau must still show up.
  const leaking = {
    browser: {
      samples: Array.from({ length: 92 }, (_, index) => ({
        phase: 'steady-state',
        elapsedMs: index * 30_000,
        dom: { documents: 5, nodes: 12_000 + (index * 40), jsEventListeners: 1_150, attachedNodes: 3_868 },
      })),
    },
  };
  const leakingDelta = buildSteadyStateDelta(leaking, { warmupMs: 5 * 60_000 });
  assert.ok(leakingDelta.growthPerHourPct.nodes > 2,
    `a real DOM climb must exceed the budget, got ${leakingDelta.growthPerHourPct.nodes}%/h`);
});

// --- Population-aware decomposition -----------------------------------
//
// Endurance run 9 measured terminal-helper growing +59.9%/hour under the
// honest #6704 classifier, but the only persistent (same-pid, full-window)
// member actually shrank; the growth was ~100% attributable to a population
// of 85 distinct short-lived pids over 54 samples (2..13 concurrent). An
// aggregate-bytes-vs-budget verdict cannot separate "a process leaks" from
// "the workload isn't reaping its short-lived helpers" — both fixtures below
// pin one half of that distinction, and the third pins the case with neither
// problem.

const SERVER_SAMPLE_GAP_MS = 30_000;
const SERVER_PID = 1;

function flatBrowserSamples(count = 40) {
  return Array.from({ length: count }, (_, index) => ({
    phase: 'steady-state',
    elapsedMs: index * 30_000,
    dom: { documents: 5, nodes: 12_000, jsEventListeners: 1_150, attachedNodes: 3_868 },
    ownerResources: { totals: {} },
    process: { workingSetBytes: 400_000_000 },
    processes: [{ pid: 11, type: 'Tab', privateBytes: 360_000_000 }],
  }));
}

// Builds a workload series for one server-side population bucket: a fixed set
// of persistent (every-sample) console-host pids whose size can ramp, plus an
// optional count of purely transient console-host pids (a unique pid each
// sample, gone the next) whose count can ramp. Both ramps are linear in the
// sample index, matching the plateauSeries() convention already used above.
function populationRun({
  sampleCount = 40,
  persistentCount = 4,
  persistentBase = 8_000_000,
  persistentGrowthPctPerHour = 0,
  transientBase = 0,
  transientGrowthPerSample = 0,
  transientBytes = 4_000_000,
}) {
  const processSamples = Array.from({ length: sampleCount }, (_, index) => {
    const elapsedMs = index * SERVER_SAMPLE_GAP_MS;
    const elapsedHours = elapsedMs / 3_600_000;
    const persistentLevel = Math.round(persistentBase * (1 + ((persistentGrowthPctPerHour / 100) * elapsedHours)));
    const processes = [
      { pid: SERVER_PID, name: 'electron.exe', commandLine: 'authority.mjs --server-child', workingSetBytes: 500_000_000 },
    ];
    for (let member = 0; member < persistentCount; member += 1) {
      processes.push({
        pid: 100 + member,
        name: 'conhost.exe',
        commandLine: 'conhost.exe --headless',
        workingSetBytes: persistentLevel,
      });
    }
    const transientCount = Math.max(0, Math.round(transientBase + (transientGrowthPerSample * index)));
    for (let extra = 0; extra < transientCount; extra += 1) {
      processes.push({
        pid: 1000 + (index * 100) + extra,
        name: 'conhost.exe',
        commandLine: 'conhost.exe --headless',
        workingSetBytes: transientBytes,
      });
    }
    return { phase: 'workload', elapsedMs, processes };
  });
  return {
    browser: { samples: flatBrowserSamples(sampleCount) },
    serverAuthority: { serverPid: SERVER_PID, processSamples },
  };
}

const POPULATION_OPTIONS = { warmupMs: 0, minSamples: 8, maxGrowthPerHourPct: 5, maxPopulationGrowthPerHourPct: 5 };

test('#6704 constant population, growing members: a real per-process leak still fails', () => {
  const run = populationRun({ persistentGrowthPctPerHour: 8, transientBase: 0, transientGrowthPerSample: 0 });

  const decomposition = evaluatePopulationGrowth(run, 'terminal-helper', recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(decomposition.persistentPidCount, 4, 'all four console hosts must be observed the whole window');
  assert.equal(decomposition.memberVerdict, 'fail', `a genuine 8%/hour member ramp must fail, got ${decomposition.persistentGrowthPerHourPct}%/h`);
  assert.equal(decomposition.verdict, 'fail', 'member growth beyond budget must still fail, not read as population growth');
  assert.ok(decomposition.memberCount.growthPerHourPct < 1,
    `population count must be flat in this fixture, got ${decomposition.memberCount.growthPerHourPct}%/h`);

  const plateau = buildMemoryPlateau(run, recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(plateau.population['terminal-helper'].verdict, 'fail');
  assert.equal(plateau.verdict, 'fail', 'a real member leak must still fail the overall gate');
});

test('#6704 growing population, flat members: a lifecycle failure to reap is POPULATION_GROWTH, not a member fail or a pass', () => {
  const run = populationRun({
    persistentGrowthPctPerHour: 0,
    transientBase: 1,
    transientGrowthPerSample: 0.05,
  });

  const decomposition = evaluatePopulationGrowth(run, 'terminal-helper', recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(decomposition.memberVerdict, 'pass', `the persistent console hosts do not grow, got ${decomposition.persistentGrowthPerHourPct}%/h`);
  assert.ok(decomposition.memberCount.growthPerHourPct > POPULATION_OPTIONS.maxPopulationGrowthPerHourPct,
    `the population must actually be growing in this fixture, got ${decomposition.memberCount.growthPerHourPct}%/h`);
  assert.equal(decomposition.verdict, 'population-growth',
    'unbounded population growth with flat members must be its own verdict');
  assert.ok(decomposition.populationAttributableSharePct > 90,
    `nearly all aggregate growth must be population-attributable, got ${decomposition.populationAttributableSharePct}%`);

  const plateau = buildMemoryPlateau(run, recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(plateau.population['terminal-helper'].verdict, 'population-growth');
  assert.notEqual(plateau.verdict, 'pass', 'population growth must not be silently converted into a pass');
  assert.notEqual(plateau.verdict, 'fail', 'population growth is not the same failure as a member leak');
  assert.equal(plateau.verdict, 'population-growth');

  // The run-9 shape: essentially all growth explained by population, none by
  // the one member that survives the whole window.
  const series = buildPopulationSeries(run, 'terminal-helper', { warmupMs: 0 });
  assert.ok(series.arrivals > 0 && series.departures > 0, 'the fixture must actually churn pids, not merely grow one');
});

test('#6704 flat population and flat members both pass', () => {
  const run = populationRun({ persistentGrowthPctPerHour: 0, transientBase: 2, transientGrowthPerSample: 0 });

  const decomposition = evaluatePopulationGrowth(run, 'terminal-helper', recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(decomposition.memberVerdict, 'pass');
  assert.equal(decomposition.verdict, 'pass', `a genuinely flat bucket must not be flagged, got ${JSON.stringify(decomposition)}`);

  const plateau = buildMemoryPlateau(run, recovery.evaluateMemoryPlateau, POPULATION_OPTIONS);
  assert.equal(plateau.population['terminal-helper'].verdict, 'pass');
  assert.equal(plateau.verdict, 'pass');
});
