#!/usr/bin/env node
// Repeatable, isolated startup readiness measurement (#7218).
//
// Every run starts the clock BEFORE the server process is launched, so the
// spawn cost is inside the measurement rather than inferred from
// `process.uptime()`. Each run reports three separate numbers:
//
//   launch -> port bound        the bind-first listener answers
//   launch -> first response    the first successful HTTP response
//   launch -> essential ready   the full application is mounted and usable
//
// The first successful HTTP response is explicitly NOT readiness. The gap
// between those last two columns is the thing this harness exists to show.
//
// Isolation: each run gets its own ORBIT_CONFIG_DIR and its own ephemeral port,
// and runs with ORBIT_SANDBOX=1, so it never adopts, restarts, or shares state
// with the operator's live instance.
//
// Usage:
//   node scripts/measure-startup-readiness.mjs --runs=3 --mode=cold
//   node scripts/measure-startup-readiness.mjs --runs=3 --mode=warm --json=out.json

import { spawn } from '../src/managed-child-process.js';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const electronBin = process.platform === 'win32'
  ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  : join(repoRoot, 'node_modules', '.bin', 'electron');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find(item => item.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const RUNS = Math.max(1, Number(arg('runs', '3')) || 3);
const MODE = String(arg('mode', 'cold')).toLowerCase() === 'warm' ? 'warm' : 'cold';
const TIMEOUT_MS = Math.max(30_000, Number(arg('timeout', '240000')) || 240_000);
const POLL_MS = Math.max(50, Number(arg('poll', '100')) || 100);
const JSON_OUT = arg('json', '');
const KEEP_LOGS = process.argv.includes('--keep-logs');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function probeHealth(port, timeoutMs = 2_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, status: response.status };
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { ok: true, body };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Seed the smallest config the CLI accepts. No projects are registered, so the
 * run never touches a real repository, and nothing here is shared with the
 * operator's own ~/.orbit.
 */
function seedIsolatedConfig(configDir, port) {
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, 'config.json');
  if (existsSync(configPath)) return;
  // A sandbox data dir refuses to default its projects root to the operator's
  // real ~/Projects, so point it at an empty directory inside the scratch dir.
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify({ port, projectsRoot, projects: {} }, null, 2)}\n`);
}

async function measureRun({ index, configDir, port }) {
  seedIsolatedConfig(configDir, port);
  const bootId = `measure-${Date.now()}-${index}`;
  // The launcher boundary. Everything after this line is inside the number.
  const launchEpochMs = Date.now();
  const child = spawn(
    electronBin,
    [join(repoRoot, 'src', 'index.js'), 'start', '--foreground', '--port', String(port)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_SANDBOX: '1',
        ORBIT_SERVER_MODE: '1',
        ORBIT_CONFIG_DIR: configDir,
        ORBIT_PORT: String(port),
        ORBIT_BOOT_ID: bootId,
        // Headless: no BrowserWindow will ever paint, so the boot-readiness
        // gate fails open on its short headless cap instead of waiting.
        ORBIT_BOOT_HAS_WINDOW: '0',
        ORBIT_LAUNCH_EPOCH_MS: String(launchEpochMs),
        ORBIT_SERVER_RESTART_ATTEMPT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: process.platform === 'win32',
    },
  );

  const output = [];
  child.stdout.on('data', chunk => output.push(String(chunk)));
  child.stderr.on('data', chunk => output.push(String(chunk)));
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const result = {
    run: index,
    mode: MODE,
    port,
    bootId,
    launchEpochMs,
    portBoundMs: null,
    firstResponseMs: null,
    essentialReadyMs: null,
    serverReported: null,
    firstResponseStatus: null,
    outstandingAtFirstResponse: null,
    stalled: false,
    timedOut: false,
    exit: null,
  };

  const deadline = launchEpochMs + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) {
      result.exit = exited;
      break;
    }
    const probe = await probeHealth(port);
    if (probe.ok) {
      const elapsed = Date.now() - launchEpochMs;
      if (result.firstResponseMs == null) {
        result.firstResponseMs = elapsed;
        result.firstResponseStatus = probe.body?.status || null;
        result.outstandingAtFirstResponse = probe.body?.startup?.outstandingPhase || null;
      }
      const startup = probe.body?.startup || null;
      if (startup?.marks?.['bootstrap-listening'] != null && result.portBoundMs == null) {
        result.portBoundMs = startup.marks['bootstrap-listening'];
      }
      if (startup?.stalled === true) result.stalled = true;
      const ready = startup ? startup.ready === true : probe.body?.ready !== false;
      if (ready) {
        result.essentialReadyMs = elapsed;
        result.serverReported = startup
          ? { durations: startup.durations, marks: startup.marks, launchEpochSource: startup.launchEpochSource, coversProcessLaunch: startup.coversProcessLaunch }
          : null;
        break;
      }
    }
    await sleep(POLL_MS);
  }

  if (result.essentialReadyMs == null && !result.exit) result.timedOut = true;

  if (!exited) {
    child.kill('SIGTERM');
    const killDeadline = Date.now() + 10_000;
    while (!exited && Date.now() < killDeadline) await sleep(100);
    if (!exited) child.kill('SIGKILL');
  }
  result.exit = result.exit || exited;
  if (KEEP_LOGS) result.output = output.join('').split('\n').slice(-80).join('\n');
  return result;
}

function fmt(value) {
  return value == null ? 'n/a' : `${value}ms`;
}

async function main() {
  const scratchRoot = join(repoRoot, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const warmDir = MODE === 'warm' ? mkdtempSync(join(scratchRoot, 'startup-measure-warm-')) : null;
  const runs = [];
  const created = [];
  try {
    for (let index = 1; index <= RUNS; index++) {
      const configDir = MODE === 'warm' ? warmDir : mkdtempSync(join(scratchRoot, `startup-measure-cold-${index}-`));
      if (MODE !== 'warm') created.push(configDir);
      const port = await freePort();
      process.stderr.write(`[measure] run ${index}/${RUNS} mode=${MODE} port=${port}\n`);
      const result = await measureRun({ index, configDir, port });
      runs.push(result);
      process.stderr.write(
        `[measure] run ${index}: port-bound=${fmt(result.portBoundMs)} first-response=${fmt(result.firstResponseMs)} `
        + `essential-ready=${fmt(result.essentialReadyMs)}${result.timedOut ? ' TIMED-OUT' : ''}\n`,
      );
      // Warm runs reuse the directory; give the previous process time to
      // release its pid file and SQLite handles.
      if (MODE === 'warm' && index < RUNS) await sleep(3_000);
    }
  } finally {
    if (warmDir) rmSync(warmDir, { recursive: true, force: true });
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  }

  const ready = runs.map(run => run.essentialReadyMs).filter(value => value != null);
  const first = runs.map(run => run.firstResponseMs).filter(value => value != null);
  const summary = {
    mode: MODE,
    runs: runs.length,
    completed: ready.length,
    medianFirstResponseMs: median(first),
    medianEssentialReadyMs: median(ready),
    medianReadinessGapMs: median(runs
      .filter(run => run.firstResponseMs != null && run.essentialReadyMs != null)
      .map(run => run.essentialReadyMs - run.firstResponseMs)),
    measuredFromProcessLaunch: true,
  };
  const report = { generatedAt: new Date().toISOString(), summary, runs };
  if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

function median(values) {
  if (!values.length) return null;
  const ordered = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : Math.round((ordered[middle - 1] + ordered[middle]) / 2);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
