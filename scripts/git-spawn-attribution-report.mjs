#!/usr/bin/env node
// #7617 — Git spawn attribution: reduce one live window into the numbers the
// audit quotes. Read-only over the window's own artifacts; it writes the
// normalized per-spawn JSONL and a summary JSON next to them.
//
//   node scripts/git-spawn-attribution-report.mjs \
//     --window-dir=.orbit/tmp/git-spawn-window \
//     --trace=git-trace2.jsonl --out-dir=.orbit/tmp/git-spawn-window
//
// Inputs, all produced during a real batch:
//   trace2.jsonl        — Git's own trace2 event stream, armed in the running
//                         process (see the audit for how). One process = one
//                         `sid`; `start` carries argv, `def_repo` the worktree,
//                         `exit` the status, and the event timestamps give the
//                         process's real wall-clock life.
//   health.jsonl        — `/api/health` samples: in-process counters keyed by
//                         the caller label the executor derived from the stack.
//   process-samples.jsonl — Get-CimInstance samples of git.exe, the same
//                         instrument the brief used, kept as a cross-check.
//
// Everything is derived from those; no number is carried over from a previous
// run and none is synthesized.
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = new Map(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
  const [key, ...rest] = a.slice(2).split('=');
  return [key, rest.join('=')];
}));
const windowDir = resolve(args.get('window-dir') || '.orbit/tmp/git-spawn-window');
const outDir = resolve(args.get('out-dir') || windowDir);
const tracePath = resolve(windowDir, args.get('trace') || 'trace2.jsonl');
const healthPath = resolve(windowDir, args.get('health') || 'health.jsonl');
const samplesPath = resolve(windowDir, args.get('samples') || 'process-samples.jsonl');
const concurrencyPath = resolve(windowDir, args.get('concurrency') || 'concurrency.jsonl');

const DUPLICATE_WINDOW_MS = 5_000;

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// ── one record per Git process ─────────────────────────────────────────────

const events = readJsonl(tracePath);
const sessions = new Map();
for (const event of events) {
  const sid = event.sid;
  if (!sid) continue;
  let session = sessions.get(sid);
  if (!session) {
    session = { sid, pid: pidFromSid(sid), argv: null, ancestry: null, worktree: null, startedAt: null, endedAt: null, status: null, events: 0 };
    sessions.set(sid, session);
  }
  session.events += 1;
  if (event.event === 'start') {
    session.argv = event.argv || null;
    session.startedAt = timeMs(event.time) ?? session.startedAt;
  }
  if (event.event === 'def_repo' && !session.worktree) session.worktree = event.worktree || null;
  if (event.event === 'data_json' && event.key === 'windows/ancestry') {
    session.ancestry = Array.isArray(event.value) ? event.value : null;
  }
  if (event.event === 'exit') {
    session.endedAt = timeMs(event.time) ?? session.endedAt;
    session.status = event.code ?? null;
  }
  if (event.event === 'atexit' && session.endedAt == null) session.endedAt = timeMs(event.time) ?? null;
}

// `sid` is `YYYYMMDDTHHMMSS.ffffffZ-<host>-P<hex pid>`: the pid is free here and
// lets a process record be matched against the sampler's pid list.
function pidFromSid(sid) {
  const match = String(sid).match(/-P([0-9a-f]{4,})$/i);
  return match ? parseInt(match[1], 16) : null;
}

function timeMs(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function durationMsOf(session) {
  if (session.startedAt == null || session.endedAt == null) return null;
  return Math.max(0, session.endedAt - session.startedAt);
}

// Git programs only. A trace file can also receive Git's own helpers (sh, the
// hook interpreters) because the environment is inherited; `git.exe` is the
// only argv[0] this audit counts as a Git process. Declared before `processes`
// because the subcommand normalizer reads it while that list is built.
const GLOBAL_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source']);
const processes = [...sessions.values()]
  .filter(session => session.argv && /^git(\.exe)?$/i.test(session.argv[0]))
  .map(session => {
    const request = session.argv.slice(1);
    const immediateParent = session.ancestry && session.ancestry.length > 1 ? session.ancestry[1] : null;
    return {
      sid: session.sid,
      pid: session.pid,
      argv: session.argv,
      subcommand: subcommandOf(request),
      rawArgv1: request[0] ?? null,
      ref: firstPositional(request),
      worktree: session.worktree,
      startedAt: session.startedAt,
      durationMs: durationMsOf(session),
      status: session.status,
      ancestry: session.ancestry,
      origin: /^electron\.exe$/i.test(String(immediateParent || '')) ? 'orbit-server' : 'other-process-tree',
      events: session.events,
    };
  })
  .sort((left, right) => (left.startedAt || 0) - (right.startedAt || 0));

function subcommandOf(request) {
  let index = 0;
  while (index < request.length) {
    const token = request[index];
    if (GLOBAL_OPTIONS_WITH_VALUE.has(token)) { index += 2; continue; }
    if (String(token).startsWith('-')) { index += 1; continue; }
    break;
  }
  return String(request[index] ?? '').toLowerCase() || null;
}
function firstPositional(request) {
  const subcommandIndex = request.findIndex(token => token && !String(token).startsWith('-'));
  if (subcommandIndex < 0) return null;
  return request.slice(subcommandIndex + 1).find(token => token && !String(token).startsWith('-')) || null;
}

// Everything below analyses the Orbit server's own Git traffic. Records whose
// immediate parent is another process tree are other agents' Git on the same
// host; they are counted in `totals` for honesty but excluded from every table
// that claims to describe Orbit, because mixing them would attribute an agent's
// `git status` to Orbit's code.
const scoped = processes.filter(process => process.origin === 'orbit-server');

// ── duplicate analysis ─────────────────────────────────────────────────────

// A command whose payload arrives on stdin has an identity that cannot tell two
// different payloads apart (`git apply ... -`). Those identities are counted
// separately so the duplicate number is not silently an upper bound: measured
// in this window, `apply` alone accounted for the majority of them.
function identityIsComplete(process) {
  const request = process.argv.slice(1);
  return !(process.subcommand === 'apply' || request.some(token => token === '-' || token === '--stdin' || token === '--batch' || token === '--batch-check'));
}

const byIdentity = new Map();
for (const process of scoped) {
  const key = `${process.subcommand}\u0000${JSON.stringify(canonicalArgs(process.argv.slice(1)))}\u0000${String(process.worktree || '').toLowerCase()}`;
  if (!byIdentity.has(key)) byIdentity.set(key, []);
  byIdentity.get(key).push(process);
}
function canonicalArgs(request) {
  return request.map(token => {
    const text = String(token);
    return /[\\/]/.test(text) || /^[A-Za-z]:/.test(text) ? text.replace(/\\/g, '/').toLowerCase() : text;
  });
}

let duplicateProcesses = 0;
let duplicateProcessesArgvComplete = 0;
const duplicateGroups = [];
for (const [key, members] of byIdentity) {
  const sorted = [...members].sort((left, right) => left.startedAt - right.startedAt);
  let duplicatesHere = 0;
  let last = null;
  for (const member of sorted) {
    if (last && member.startedAt - last < DUPLICATE_WINDOW_MS) duplicatesHere += 1;
    last = member.startedAt;
  }
  if (duplicatesHere > 0) {
    duplicateProcesses += duplicatesHere;
    if (identityIsComplete(sorted[0])) duplicateProcessesArgvComplete += duplicatesHere;
    duplicateGroups.push({
      key,
      total: sorted.length,
      duplicates: duplicatesHere,
      identityComplete: identityIsComplete(sorted[0]),
      subcommand: sorted[0].subcommand,
      argv: sorted[0].argv,
      worktree: sorted[0].worktree,
      firstAt: sorted[0].startedAt,
      lastAt: sorted[sorted.length - 1].startedAt,
      durationMsTotal: sorted.reduce((total, member) => total + (member.durationMs || 0), 0),
      origin: sorted[0].origin,
    });
  }
}
duplicateGroups.sort((left, right) => right.duplicates - left.duplicates);

// ── per-subcommand wall clock ──────────────────────────────────────────────

function percentile(samples, fraction) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

const bySubcommand = new Map();
for (const process of scoped) {
  const key = process.subcommand || '(none)';
  if (!bySubcommand.has(key)) bySubcommand.set(key, { subcommand: key, count: 0, durations: [], totalMs: 0, serverCount: 0, duplicateCount: 0 });
  const entry = bySubcommand.get(key);
  entry.count += 1;
  entry.serverCount += process.origin === 'orbit-server' ? 1 : 0;
  const duration = process.durationMs || 0;
  entry.totalMs += duration;
  entry.durations.push(duration);
}

const duplicatesByIdentity = new Set(duplicateGroups.map(group => group.key));
for (const process of scoped) {
  const key = `${process.subcommand}\u0000${JSON.stringify(canonicalArgs(process.argv.slice(1)))}\u0000${String(process.worktree || '').toLowerCase()}`;
  if (duplicatesByIdentity.has(key)) bySubcommand.get(process.subcommand || '(none)').duplicateCount += 1;
}

const subcommandTable = [...bySubcommand.values()]
  .map(entry => ({
    subcommand: entry.subcommand,
    count: entry.count,
    serverCount: entry.serverCount,
    duplicateCount: entry.duplicateCount,
    totalSeconds: Number((entry.totalMs / 1000).toFixed(2)),
    p50Ms: percentile(entry.durations, 0.5),
    p95Ms: percentile(entry.durations, 0.95),
    maxMs: Math.max(0, ...entry.durations),
  }))
  .sort((left, right) => right.count - left.count);

// ── per-worktree wall clock ────────────────────────────────────────────────

const byWorktree = new Map();
for (const process of scoped) {
  const key = process.worktree || '(no repository)';
  const entry = byWorktree.get(key) || { worktree: key, count: 0, totalMs: 0 };
  entry.count += 1;
  entry.totalMs += process.durationMs || 0;
  byWorktree.set(key, entry);
}
const worktreeTable = [...byWorktree.values()]
  .map(entry => ({ ...entry, totalSeconds: Number((entry.totalMs / 1000).toFixed(2)) }))
  .sort((left, right) => right.totalMs - left.totalMs);

// ── in-process caller counters ─────────────────────────────────────────────

const health = readJsonl(healthPath);
const firstHealth = health[0] || null;
const lastHealth = health[health.length - 1] || null;

function deltaOf(field) {
  if (!firstHealth || !lastHealth) return { deltas: {}, totals: { first: 0, last: 0 } };
  const before = firstHealth.gitExecutor?.[field] || {};
  const after = lastHealth.gitExecutor?.[field] || {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const deltas = {};
  for (const key of keys) {
    const delta = (Number(after[key]) || 0) - (Number(before[key]) || 0);
    if (delta !== 0) deltas[key] = delta;
  }
  const sum = source => Object.values(source).reduce((total, value) => total + (Number(value) || 0), 0);
  return { deltas, totals: { first: sum(before), last: sum(after) } };
}

const processDeltas = deltaOf('gitProcessesStartedByLabel');
const spawnDeltas = deltaOf('spawnCountByLabel');

// Label → file:line. One `git grep` over the runtime trees, so the table can
// name the emitting call site rather than only the label string.
function resolveLabels(labels) {
  const mapping = new Map();
  const list = [...new Set(labels)];
  for (let index = 0; index < list.length; index += 40) {
    const batch = list.slice(index, index + 40);
    const grepArgs = ['grep', '-n', '-F', '--no-color'];
    for (const label of batch) grepArgs.push('-e', label);
    grepArgs.push('--', 'src', 'electron');
    let output = '';
    try {
      output = execFileSync('git', grepArgs, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      output = String(error.stdout || '');
    }
    for (const line of output.split('\n')) {
      const match = line.match(/^([^:]+):(\d+):(.*)$/);
      if (!match) continue;
      const [, file, lineNumber, text] = match;
      for (const label of batch) {
        if (!mapping.has(label) && text.includes(label)) mapping.set(label, `${file}:${lineNumber}`);
      }
    }
  }
  return mapping;
}

const labelsNeedingSites = [...Object.keys(processDeltas.deltas), ...Object.keys(spawnDeltas.deltas)];
const labelSites = resolveLabels(labelsNeedingSites);

const callerTable = Object.entries(processDeltas.deltas)
  .map(([label, count]) => ({
    label,
    caller: labelSites.get(label) || (/^source:/.test(label) ? label.slice('source:'.length) : null),
    processes: count,
    spawns: spawnDeltas.deltas[label] || 0,
  }))
  .sort((left, right) => right.processes - left.processes);

// ── concurrency + cross-check ──────────────────────────────────────────────

const concurrency = readJsonl(concurrencyPath);
const runningCounts = concurrency
  .map(sample => Number(sample?.projectCounts?.running))
  .filter(value => Number.isFinite(value));
const samples = readJsonl(samplesPath);
const sampledPids = new Set();
for (const sample of samples) {
  for (const row of sample.rows || []) sampledPids.add(row.pid);
}
const tracePids = new Set(processes.map(process => process.pid).filter(Boolean));

const windowStart = Math.min(
  ...[firstHealth?.at, processes[0]?.startedAt, ...(concurrency.map(sample => sample.at))].filter(Number.isFinite),
);
const windowEnd = Math.max(
  ...[lastHealth?.at, processes[processes.length - 1]?.endedAt, ...(concurrency.map(sample => sample.at))].filter(Number.isFinite),
);
const windowMinutes = (windowEnd - windowStart) / 60_000;

const summary = {
  schema: 'orbit.git-spawn-window/1',
  window: {
    startedAt: new Date(windowStart).toISOString(),
    endedAt: new Date(windowEnd).toISOString(),
    minutes: Number(windowMinutes.toFixed(2)),
    healthSamples: health.length,
    processSamples: samples.length,
    concurrencySamples: runningCounts.length,
  },
  batch: {
    runningPromptsMin: runningCounts.length ? Math.min(...runningCounts) : null,
    runningPromptsMax: runningCounts.length ? Math.max(...runningCounts) : null,
    runningPromptsMedian: percentile(runningCounts, 0.5),
    samplesBelowThree: runningCounts.filter(value => value < 3).length,
  },
  totals: {
    gitProcesses: processes.length,
    gitProcessesPerMinute: Number((processes.length / windowMinutes).toFixed(1)),
    orbitServerProcesses: processes.filter(process => process.origin === 'orbit-server').length,
    orbitServerProcessesPerMinute: Number((processes.filter(process => process.origin === 'orbit-server').length / windowMinutes).toFixed(1)),
    otherProcessTreeProcesses: processes.filter(process => process.origin !== 'orbit-server').length,
    otherProcessTreeProcessesPerMinute: Number((processes.filter(process => process.origin !== 'orbit-server').length / windowMinutes).toFixed(1)),
    otherProcessTrees: (() => {
      const counts = new Map();
      for (const process of processes) {
        if (process.origin === 'orbit-server') continue;
        const parent = process.ancestry?.[1] || 'unknown';
        counts.set(parent, (counts.get(parent) || 0) + 1);
      }
      return Object.fromEntries([...counts.entries()].sort((left, right) => right[1] - left[1]));
    })(),
    traceEvents: events.length,
    distinctPids: tracePids.size,
    wallClockSeconds: Number((processes.reduce((total, process) => total + (process.durationMs || 0), 0) / 1000).toFixed(2)),
    serverWallClockSeconds: Number((processes.filter(process => process.origin === 'orbit-server')
      .reduce((total, process) => total + (process.durationMs || 0), 0) / 1000).toFixed(2)),
    executorSpawns: lastHealth?.gitExecutor?.spawnCount != null && firstHealth?.gitExecutor?.spawnCount != null
      ? lastHealth.gitExecutor.spawnCount - firstHealth.gitExecutor.spawnCount
      : null,
    executorProcessesStarted: processDeltas.totals.last - processDeltas.totals.first,
    executorProcessesStartedByLabel: processDeltas.deltas,
  },
  duplicates: {
    windowMs: DUPLICATE_WINDOW_MS,
    processes: duplicateProcesses,
    processesWithCompleteIdentity: duplicateProcessesArgvComplete,
    processesWithStdinBlindIdentity: duplicateProcesses - duplicateProcessesArgvComplete,
    distinctIdentities: duplicateGroups.length,
    wallClockSeconds: Number((duplicateGroups.reduce((total, group) => total + group.durationMsTotal, 0) / 1000).toFixed(2)),
  },
  crossCheck: {
    processesSampledByPolling: sampledPids.size,
    processSampleTicks: samples.length,
    processesInTrace: tracePids.size,
    note: 'The polling instrument only sees a process that is alive at a tick; the trace2 stream sees every start.',
  },
  subcommands: subcommandTable,
  worktrees: worktreeTable.slice(0, 25),
  analysisScope: 'orbit-server (records whose immediate parent is electron.exe)',
  otherTreeSubcommands: (() => {
    const counts = new Map();
    for (const process of processes) {
      if (process.origin === 'orbit-server') continue;
      const key = process.subcommand || '(none)';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1]).slice(0, 8)
      .map(([subcommand, count]) => ({ subcommand, count }));
  })(),
  callers: callerTable,
  duplicateGroups: duplicateGroups.slice(0, 40),
};

writeFileSync(resolve(outDir, 'spawns.jsonl'), `${processes.map(process => JSON.stringify(process)).join('\n')}\n`);
writeFileSync(resolve(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

// The audit quotes these tables verbatim, so they are emitted in markdown next
// to the JSON: one artifact is the machine's answer, the other is the one a
// reader checks it against.
function table(rows, headers) {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

const markdown = [
  '## Total spawns and rate',
  '',
  table([
    ['Git processes started (trace2 stream)', summary.totals.gitProcesses, `${summary.totals.gitProcessesPerMinute}/min`],
    ['— started by the Orbit server process tree', summary.totals.orbitServerProcesses, `**${summary.totals.orbitServerProcessesPerMinute}/min**`],
    ['— started by other process trees on the same host', summary.totals.otherProcessTreeProcesses, `${summary.totals.otherProcessTreeProcessesPerMinute}/min`],
    ['Executor jobs dispatched (in-process counter)', summary.totals.executorSpawns ?? 'n/a', ''],
    ['Executor Git process starts (in-process counter)', summary.totals.executorProcessesStarted, ''],
    ['Distinct git.exe pids seen by process-table polling', summary.crossCheck.processesSampledByPolling, `${summary.crossCheck.processSampleTicks} ticks`],
    ['Process-seconds inside Git (server tree)', summary.totals.serverWallClockSeconds, 'seconds'],
  ], ['measure', 'value', 'rate or unit']),
  '',
  '## Top callers by process count',
  '',
  table(
    callerTable.slice(0, 20).map(row => [row.label, row.processes, row.spawns, row.caller || 'unresolved']),
    ['caller label', 'processes', 'jobs', 'call site'],
  ),
  '',
  '## Wall clock by subcommand',
  '',
  table(
    subcommandTable.slice(0, 15).map(row => [row.subcommand, row.count, row.serverCount, row.duplicateCount, row.totalSeconds, row.p50Ms, row.p95Ms, row.maxMs]),
    ['subcommand', 'count', 'server', 'in a dup group', 'seconds', 'p50 ms', 'p95 ms', 'max ms'],
  ),
  '',
  '## Duplicate identities inside 5 s',
  '',
  table(
    duplicateGroups.slice(0, 15).map(group => [group.subcommand, group.duplicates, group.total, group.identityComplete ? 'argv-complete' : 'stdin-blind', (group.durationMsTotal / 1000).toFixed(2), group.worktree || '', (group.argv || []).join(' ').slice(0, 80)]),
    ['subcommand', 'duplicates', 'total', 'identity', 'seconds', 'repository', 'argv'],
  ),
].join('\n');
writeFileSync(resolve(outDir, 'audit-tables.md'), `${markdown}\n`);
process.stdout.write(`${JSON.stringify({
  window: summary.window,
  batch: summary.batch,
  totals: summary.totals,
  duplicates: summary.duplicates,
  crossCheck: summary.crossCheck,
  topSubcommands: subcommandTable.slice(0, 12),
  topCallers: callerTable.slice(0, 15),
  topDuplicateGroups: duplicateGroups.slice(0, 8),
}, null, 2)}\n`);
