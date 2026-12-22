#!/usr/bin/env node
// #7617 — Git spawn attribution: live window sampler (read-only).
//
// Samples the ALREADY-RUNNING Orbit instance while a real batch runs, so a
// measurement of "where do Orbit's Git spawns come from" can be taken without
// restarting it. Nothing here mutates Orbit: every write is a JSONL file under
// the directory passed to --out-dir (default `.orbit/tmp/git-spawn-window`).
//
// Two independent channels:
//   1. `health.jsonl` — `/api/health`'s `gitExecutor` block, sampled on an
//      interval. This is the *in-process* channel: spawn and process-start
//      counters keyed by the caller label, which the executor derives from the
//      caller's stack frame when the caller did not pass a label.
//   2. `process-samples.jsonl` — `Get-CimInstance Win32_Process` filtered to
//      git.exe, sampled on an interval. This is the *process-table* channel the
//      #7617 brief used (3x/second, 90 seconds). It undercounts short-lived
//      calls; it is kept as an independent cross-check on the per-process trace.
//   3. `concurrency.jsonl` — Orbit's running-session count per tick, so the
//      audit can state exactly how many prompts were live during the window.
//
// Usage:
//   node scripts/git-spawn-attribution-sample.mjs --minutes=30 [--out-dir=<p>]
//                                                 [--health-ms=10000] [--proc-ms=3000]
//
// Exit: writes a `window.json` manifest (start, end, ticks, errors) and exits 0.

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFile, spawn } from '../src/managed-child-process.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = new Map(
  process.argv.slice(2)
    .filter(arg => arg.startsWith('--'))
    .map(arg => {
      const [key, ...rest] = arg.slice(2).split('=');
      return [key, rest.join('=')];
    }),
);
const minutes = Math.max(0.1, Number(args.get('minutes') || 30));
const outDir = resolve(args.get('out-dir') || '.orbit/tmp/git-spawn-window');
const healthMs = Math.max(1000, Number(args.get('health-ms') || 10_000));
const procMs = Math.max(500, Number(args.get('proc-ms') || 3_000));
const baseUrl = args.get('base-url') || 'http://127.0.0.1:4853';
const projectSlug = args.get('project') || 'orbit';
const oneShot = args.has('one-shot-health');
const HEALTH_CHILD_TIMEOUT_MS = 45_000;

mkdirSync(outDir, { recursive: true });
const healthPath = resolve(outDir, 'health.jsonl');
const procPath = resolve(outDir, 'process-samples.jsonl');
const concurrencyPath = resolve(outDir, 'concurrency.jsonl');

// One-shot health mode: a single fetch in a throwaway process. `/api/health`
// builds the entire diagnostic payload, and on a busy desktop (measured
// 2026-09-17: 178 Git processes/min) it can take longer than the caller's
// patience — when the in-process sampler awaited it, the whole sampling loop
// stopped with no error. Isolating each fetch in a child that the parent kills
// after HEALTH_CHILD_TIMEOUT_MS keeps the series going, because a stalled
// request costs one sample, not the window.
async function oneShotHealth() {
  try {
    const sample = await sampleHealth();
    jsonl(healthPath, sample);
    jsonl(concurrencyPath, {
      at: sample.at,
      runningSessions: sample.runningSessions,
      projectCounts: sample.projectCounts,
    });
    process.exitCode = 0;
  } catch (error) {
    appendFileSync(resolve(outDir, 'health-errors.jsonl'), `${JSON.stringify({ at: Date.now(), error: String(error?.message || error) })}\n`);
    process.exitCode = 1;
  }
}

const startedAtMs = Date.now();
const deadlineMs = startedAtMs + minutes * 60_000;
const stats = { healthTicks: 0, healthErrors: 0, procTicks: 0, procErrors: 0, errors: [] };

function jsonl(path, value) {
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

function log(value) {
  process.stdout.write(`${new Date().toISOString()} ${value}\n`);
}

// A single PowerShell invocation per tick: `Get-CimInstance` is the only
// built-in source of git.exe command lines, and it costs ~300 ms per call, so
// the sample interval (not the query) sets the duty cycle.
function sampleGitProcesses() {
  return new Promise(resolveSample => {
    const command = "Get-CimInstance Win32_Process -Filter \"Name='git.exe'\" | "
      + 'Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress';
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          stats.procErrors += 1;
          resolveSample({ error: String(error.message || error) });
          return;
        }
        const text = String(stdout || '').trim();
        let rows = [];
        if (text) {
          try {
            const parsed = JSON.parse(text);
            rows = Array.isArray(parsed) ? parsed : [parsed];
          } catch (parseError) {
            resolveSample({ error: `parse: ${parseError.message}` });
            return;
          }
        }
        resolveSample({
          rows: rows.map(row => ({
            pid: row.ProcessId,
            ppid: row.ParentProcessId,
            createdAt: row.CreationDate,
            // argv[1] of the git command line, kept whole: the audit groups by
            // normalized subcommand and needs the raw value when it differs.
            commandLine: row.CommandLine || null,
          })),
        });
      });
  });
}

async function sampleHealth() {
  const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`health ${response.status}`);
  const body = await response.json();
  const projectCounts = body?.queue_runner?.projects?.[projectSlug]?.counts || null;
  return {
    at: Date.now(),
    uptimeSeconds: body?.uptime_seconds ?? null,
    runningSessions: body?.queue_runner?.runningSessions ?? null,
    projectCounts,
    gitExecutor: body?.gitExecutor ?? null,
  };
}

// `log` is shared with the parent-only path, so the one-shot child does not
// announce a window it is not going to sample.
if (!oneShot) log(`sampling ${baseUrl} for ${minutes} min -> ${outDir}`);

let healthTimer = null;
let procTimer = null;

async function healthTick() {
  await new Promise(resolveTick => {
    const child = spawn(process.execPath, [
      fileURLToPath(import.meta.url),
      `--one-shot-health=${outDir}`,
      `--out-dir=${outDir}`,
      `--base-url=${baseUrl}`,
      `--project=${projectSlug}`,
    ], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      stats.healthErrors += 1;
      if (stats.errors.length < 20) stats.errors.push('health: child timed out');
    }, HEALTH_CHILD_TIMEOUT_MS);
    child.once('close', () => {
      clearTimeout(timer);
      stats.healthTicks += 1;
      resolveTick();
    });
    child.once('error', () => {
      clearTimeout(timer);
      stats.healthErrors += 1;
      resolveTick();
    });
  });
}

async function procTick() {
  const sample = await sampleGitProcesses();
  stats.procTicks += 1;
  jsonl(procPath, { at: Date.now(), ...sample });
}

const stop = () => {
  clearInterval(healthTimer);
  clearInterval(procTimer);
  writeFileSync(resolve(outDir, 'window.json'), JSON.stringify({
    startedAtMs,
    endedAtMs: Date.now(),
    minutes,
    outDir,
    baseUrl,
    projectSlug,
    healthMs,
    procMs,
    healthPath,
    procPath,
    concurrencyPath,
    stats,
  }, null, 2));
  log(`stopped; stats=${JSON.stringify(stats)}`);
  process.exit(0);
};

if (oneShot) {
  // No timers, no keepsake handles: the fetch and the append have both
  // finished by the time this resolves, and the process is allowed to end on
  // its own. `process.exit()` here trips libuv's handle-closing assertion on
  // Windows, which made a stalled-but-written sample look like a crash.
  await oneShotHealth();
} else {
  await healthTick();
  await procTick();
  healthTimer = setInterval(healthTick, healthMs);
  procTimer = setInterval(procTick, procMs);
  setTimeout(stop, Math.max(1000, deadlineMs - Date.now())).unref();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
