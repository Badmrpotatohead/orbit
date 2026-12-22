#!/usr/bin/env node
// Re-evaluate a preserved renderer-soak evidence file with the corrected
// plateau instrument and print the verdict for every group and retained
// resource beside the verdict the file was published with.
//
//   node scripts/performance-plateau-reevaluate.mjs <evidence.json> [--run=stabilized|control] [--json]
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildMemoryPlateau,
  buildServerPlateauSamples,
  buildSteadyStateDelta,
  classifyServerProcess,
  decomposeServerGroup,
} from './performance-plateau-model.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await import(pathToFileURL(path.join(root, 'src', 'modules', 'renderer-performance-recovery.js')).href);
const performanceRecovery = globalThis.OrbitRendererPerformanceRecovery;

const args = process.argv.slice(2);
const evidencePath = args.find((arg) => !arg.startsWith('--'));
if (!evidencePath) {
  process.stderr.write('usage: performance-plateau-reevaluate.mjs <evidence.json> [--run=stabilized] [--json]\n');
  process.exit(2);
}
const runName = (args.find((arg) => arg.startsWith('--run=')) || '--run=stabilized').slice('--run='.length);
const asJson = args.includes('--json');

const document = JSON.parse(await readFile(path.resolve(evidencePath), 'utf8'));
const run = document[runName] || document;
// The combined evidence publishes one memoryPlateau, and it is the stabilized
// arm's; comparing the control arm against it would report a false flip.
const published = runName === 'stabilized' ? (document.memoryPlateau || null) : null;

const corrected = buildMemoryPlateau(run, performanceRecovery.evaluateMemoryPlateau);
const steadyState = buildSteadyStateDelta(run);

// Attribution of the published terminal-helper bucket: which processes the
// parent predicate pulled in, and where the corrected classifier files them.
const PARENT_HELPER_PATTERN = /conhost|openconsole|terminal|pty|helper/i;
const authority = run.serverAuthority || run.fixture || {};
const serverPid = Number(authority.serverPid) || null;
const misfiled = new Map();
for (const sample of authority.processSamples || []) {
  for (const entry of sample.processes || []) {
    if (!PARENT_HELPER_PATTERN.test(`${entry.name || ''} ${entry.commandLine || ''}`)) continue;
    const bucket = classifyServerProcess(entry, serverPid);
    if (bucket === 'terminal-helper') continue;
    const key = `${entry.name}::${bucket}`;
    const record = misfiled.get(key) || { name: entry.name, correctedBucket: bucket, samples: 0, maxBytes: 0, pids: new Set() };
    record.samples += 1;
    record.pids.add(entry.pid);
    record.maxBytes = Math.max(record.maxBytes, Number(entry.workingSetBytes || 0));
    misfiled.set(key, record);
  }
}

const report = {
  evidence: path.resolve(evidencePath),
  run: runName,
  publishedVerdict: published?.verdict ?? null,
  correctedVerdict: corrected.verdict,
  populationAwareVerdicts: Object.fromEntries(Object.entries(corrected.population || {}).map(([name, entry]) => [name, {
    verdict: entry.verdict,
    memberVerdict: entry.memberVerdict,
    aggregateGrowthPerHourPct: entry.aggregateGrowthPerHourPct == null ? null : Number(entry.aggregateGrowthPerHourPct.toFixed(3)),
    persistentGrowthPerHourPct: entry.persistentGrowthPerHourPct == null ? null : Number(entry.persistentGrowthPerHourPct.toFixed(3)),
    populationAttributableGrowthPerHourPct: Number(entry.populationAttributableGrowthPerHourPct.toFixed(3)),
    populationAttributableSharePct: entry.populationAttributableSharePct == null ? null : Number(entry.populationAttributableSharePct.toFixed(1)),
    memberCountGrowthPerHourPct: entry.memberCount.growthPerHourPct == null ? null : Number(entry.memberCount.growthPerHourPct.toFixed(3)),
    distinctPidCount: entry.distinctPidCount,
    persistentPidCount: entry.persistentPidCount,
    arrivals: entry.arrivals,
    departures: entry.departures,
    maxMemberGrowthPerHourPct: entry.maxMemberGrowthPerHourPct,
    maxPopulationGrowthPerHourPct: entry.maxPopulationGrowthPerHourPct,
  }])),
  postWarmupSampleCount: corrected.postWarmupSampleCount,
  evenlySpaced: corrected.evenlySpaced,
  bucketOverlapCount: corrected.bucketOverlaps.length,
  serverPlateauSamples: buildServerPlateauSamples(run).length,
  groups: Object.fromEntries(Object.entries(corrected.groups).map(([name, entry]) => [name, {
    verdict: entry.verdict,
    publishedVerdict: published?.groups?.[name]?.verdict ?? null,
    baselineMB: entry.baselineBytes == null ? null : Number((entry.baselineBytes / 1e6).toFixed(1)),
    robustMBPerHour: entry.slopeBytesPerHour == null ? null : Number((entry.slopeBytesPerHour / 1e6).toFixed(1)),
    leastSquaresMBPerHour: entry.leastSquaresBytesPerHour == null ? null : Number((entry.leastSquaresBytesPerHour / 1e6).toFixed(1)),
    growthPerHourPct: entry.growthPerHourPct == null ? null : Number(entry.growthPerHourPct.toFixed(3)),
    publishedGrowthPerHourPct: published?.groups?.[name]?.growthPerHourPct == null
      ? null : Number(published.groups[name].growthPerHourPct.toFixed(3)),
  }])),
  retainedResources: Object.fromEntries(Object.entries(corrected.retainedResources).map(([name, entry]) => [name, {
    verdict: entry.verdict,
    publishedVerdict: published?.retainedResources?.[name]?.verdict ?? null,
    baselineCount: entry.baselineCount,
    robustPerHour: entry.slopePerHour == null ? null : Number(entry.slopePerHour.toFixed(2)),
    leastSquaresPerHour: entry.leastSquaresPerHour == null ? null : Number(entry.leastSquaresPerHour.toFixed(2)),
    growthPerHourPct: entry.growthPerHourPct == null ? null : Number(entry.growthPerHourPct.toFixed(3)),
  }])),
  steadyState: steadyState && {
    warmupMs: steadyState.warmupMs,
    windowSamples: steadyState.windowSamples,
    recordedDelta: run.browser?.steadyState?.delta ?? null,
    correctedDelta: steadyState.delta,
    correctedBefore: steadyState.before,
    correctedAfter: steadyState.after,
    growthPerHourPct: Object.fromEntries(Object.entries(steadyState.growthPerHourPct)
      .map(([field, value]) => [field, Number(value.toFixed(3))])),
  },
  population: Object.fromEntries(['terminal-helper', 'owned-child'].map((group) => {
    const decomposition = decomposeServerGroup(run, group);
    return [group, {
      sampleCount: decomposition.sampleCount,
      memberCount: decomposition.memberCount,
      distinctPids: decomposition.distinctPids,
      persistent: decomposition.persistentMembers.map((entry) => ({
        pid: entry.pid,
        name: entry.name,
        firstMB: Number((entry.first / 1e6).toFixed(1)),
        lastMB: Number((entry.last / 1e6).toFixed(1)),
        growthPct: Number(entry.growthPct.toFixed(2)),
      })),
      transientCount: decomposition.transientMembers.length,
      transientMaxMB: Number((Math.max(0, ...decomposition.transientMembers.map((entry) => entry.max)) / 1e6).toFixed(1)),
    }];
  })),
  misfiledByParentPredicate: [...misfiled.values()].map((entry) => ({
    name: entry.name,
    correctedBucket: entry.correctedBucket,
    distinctPids: entry.pids.size,
    sampleAppearances: entry.samples,
    maxMB: Number((entry.maxBytes / 1e6).toFixed(1)),
  })),
  reasons: corrected.reasons,
};

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const line = (label, value) => process.stdout.write(`${String(label).padEnd(24)} ${value}\n`);
  process.stdout.write(`evidence: ${report.evidence} (${runName})\n`);
  line('published verdict', report.publishedVerdict);
  line('corrected verdict', report.correctedVerdict);
  process.stdout.write('\nPOPULATION-AWARE DECOMPOSITION (member leak vs population/lifecycle growth)\n');
  for (const [name, entry] of Object.entries(report.populationAwareVerdicts)) {
    process.stdout.write(`  ${name.padEnd(18)} verdict=${entry.verdict.padEnd(16)} memberVerdict=${entry.memberVerdict}\n`);
    process.stdout.write(`    aggregate=${entry.aggregateGrowthPerHourPct}%/h`
      + ` persistentMember=${entry.persistentGrowthPerHourPct}%/h`
      + ` populationAttributable=${entry.populationAttributableGrowthPerHourPct}%/h (${entry.populationAttributableSharePct}% of aggregate growth)`
      + ` memberCountGrowth=${entry.memberCountGrowthPerHourPct}%/h\n`);
    process.stdout.write(`    ${entry.distinctPidCount} distinct pids, ${entry.persistentPidCount} persistent,`
      + ` ${entry.arrivals} arrivals, ${entry.departures} departures`
      + ` | budgets: member<${entry.maxMemberGrowthPerHourPct}%/h population<${entry.maxPopulationGrowthPerHourPct}%/h\n`);
  }
  line('post-warmup samples', JSON.stringify(report.postWarmupSampleCount));
  line('evenly spaced', JSON.stringify(report.evenlySpaced));
  line('bucket overlaps', report.bucketOverlapCount);
  process.stdout.write('\nGROUPS (published -> corrected)\n');
  for (const [name, entry] of Object.entries(report.groups)) {
    process.stdout.write(`  ${name.padEnd(18)} ${String(entry.publishedVerdict).padEnd(20)} -> ${entry.verdict.padEnd(6)}`
      + ` baseline=${entry.baselineMB}MB robust=${entry.robustMBPerHour}MB/h ls=${entry.leastSquaresMBPerHour}MB/h`
      + ` growth=${entry.growthPerHourPct}%/h (published ${entry.publishedGrowthPerHourPct}%/h)\n`);
  }
  process.stdout.write('\nRETAINED RESOURCES (published -> corrected)\n');
  for (const [name, entry] of Object.entries(report.retainedResources)) {
    process.stdout.write(`  ${name.padEnd(18)} ${String(entry.publishedVerdict).padEnd(20)} -> ${entry.verdict.padEnd(6)}`
      + ` baseline=${entry.baselineCount} robust=${entry.robustPerHour}/h ls=${entry.leastSquaresPerHour}/h`
      + ` growth=${entry.growthPerHourPct}%/h\n`);
  }
  if (report.steadyState) {
    process.stdout.write('\nSTEADY-STATE DELTA\n');
    process.stdout.write(`  recorded  ${JSON.stringify(report.steadyState.recordedDelta)}\n`);
    process.stdout.write(`  corrected ${JSON.stringify(report.steadyState.correctedDelta)} (warmupMs=${report.steadyState.warmupMs}, window=${report.steadyState.windowSamples})\n`);
    process.stdout.write(`  growth%/h ${JSON.stringify(report.steadyState.growthPerHourPct)}\n`);
  }
  process.stdout.write('\nSERVER GROUP POPULATION (is the total moved by members growing, or by members appearing?)\n');
  for (const [group, entry] of Object.entries(report.population)) {
    process.stdout.write(`  ${group}: members ${entry.memberCount.min}..${entry.memberCount.max} over ${entry.sampleCount} samples,`
      + ` ${entry.distinctPids} distinct pids, ${entry.transientCount} transient (max ${entry.transientMaxMB}MB)\n`);
    for (const member of entry.persistent) {
      process.stdout.write(`    persistent pid=${member.pid} ${member.name} ${member.firstMB}MB -> ${member.lastMB}MB (${member.growthPct}%)\n`);
    }
  }
  process.stdout.write('\nPROCESSES THE PARENT PREDICATE CALLED terminal-helper\n');
  for (const entry of report.misfiledByParentPredicate) {
    process.stdout.write(`  ${String(entry.name).padEnd(24)} -> ${entry.correctedBucket.padEnd(12)} pids=${entry.distinctPids} appearances=${entry.sampleAppearances} maxWS=${entry.maxMB}MB\n`);
  }
  if (report.reasons.length) process.stdout.write(`\nreasons: ${report.reasons.join('; ')}\n`);
}
