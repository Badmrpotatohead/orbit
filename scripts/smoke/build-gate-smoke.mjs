#!/usr/bin/env node
/**
 * Build gate — a fast yes/no answer to "does this build actually start?"
 *
 * The heavy `smoke-test:full` needs agent CLIs, credentials and ~20 minutes, so in
 * practice nothing ran per build. On 2026-07-27 a build shipped to a tester that could
 * not start at all: an unprovisioned machine has no Sivants node id, the browser
 * controller refused a non-UUID, and the server exited 1 before serving anything. The
 * user's own machine was fine because it was already provisioned. That class of failure
 * — works here, dead on a clean machine — is what this gate exists to catch.
 *
 * Everything runs in a pristine sandbox: its own Orbit config dir, its own Electron
 * user-data dir, and a free port. It never touches the operator's real profile or a
 * running Orbit, so it is safe to run while you work.
 *
 *   node scripts/smoke/build-gate-smoke.mjs                  # packaged build in dist/
 *   node scripts/smoke/build-gate-smoke.mjs --target dev     # current source
 *   node scripts/smoke/build-gate-smoke.mjs --exe "C:\\path\\to\\Orbit by Sivants.exe"
 *
 * Exit code 0 = every check passed. 1 = at least one failed. No credentials required.
 */
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Any of these in a sandbox log means the build is broken regardless of what else passed.
const FATAL_LOG_PATTERNS = [
  { pattern: /Cannot find module '([^']+)'/, label: 'missing module' },
  { pattern: /Cannot find package '([^']+)'/, label: 'missing package' },
  { pattern: /ERR_MODULE_NOT_FOUND/, label: 'module resolution failure' },
  { pattern: /\[server-sidecar\] Fatal:/, label: 'server sidecar fatal' },
  { pattern: /\[exit\] Server exited — code=[1-9]/, label: 'server exited non-zero' },
  { pattern: /App threw an error during load/, label: 'main process load failure' },
];

function parseArgs(argv) {
  const args = { target: 'packaged', timeoutMs: 150_000, keep: false, exe: null, json: null, port: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') args.target = String(argv[++i] || '').trim();
    else if (arg === '--exe') args.exe = String(argv[++i] || '').trim();
    else if (arg === '--timeout') args.timeoutMs = Math.max(10_000, Number(argv[++i]) || 0);
    else if (arg === '--json') args.json = String(argv[++i] || '').trim();
    else if (arg === '--port') args.port = Number(argv[++i]) || 0;
    else if (arg === '--keep') args.keep = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

function resolveLaunch(args) {
  if (args.exe) {
    if (!existsSync(args.exe)) throw new Error(`--exe not found: ${args.exe}`);
    return { command: args.exe, argv: [], label: `installed: ${args.exe}` };
  }
  if (args.target === 'dev') {
    const electron = join(repoRoot, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    if (!existsSync(electron)) throw new Error('dev target needs node_modules/electron — run npm install');
    return { command: electron, argv: ['.'], label: 'dev (source)' };
  }
  const packaged = process.platform === 'win32'
    ? join(repoRoot, 'dist', 'win-unpacked', 'Orbit by Sivants.exe')
    : join(repoRoot, 'dist', 'mac', 'Orbit by Sivants.app', 'Contents', 'MacOS', 'Orbit by Sivants');
  if (!existsSync(packaged)) {
    throw new Error(`no packaged build at ${packaged} — build first, or pass --exe/--target dev`);
  }
  return { command: packaged, argv: [], label: 'packaged (dist/)' };
}

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

function portIsFree(port) {
  return new Promise(resolvePort => {
    const server = createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text.slice(0, 400); }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function readSandboxLogs(configDir) {
  const out = [];
  for (const relative of ['orbit.log', join('logs', 'server.log')]) {
    const path = join(configDir, relative);
    if (!existsSync(path)) continue;
    try { out.push({ relative, text: readFileSync(path, 'utf8') }); } catch { /* unreadable is not evidence */ }
  }
  return out;
}

/** Kill whatever is listening on a port — used for instances that outlived our child. */
function killListenerOnPort(port) {
  try {
    if (process.platform === 'win32') {
      const found = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
      for (const line of String(found.stdout || '').split(/\r?\n/)) {
        const match = line.match(new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`));
        if (match) killTree(Number(match[1]));
      }
    } else {
      const found = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' });
      for (const pid of String(found.stdout || '').split(/\s+/).filter(Boolean)) killTree(Number(pid));
    }
  } catch { /* best effort — the sandbox is disposable */ }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*?/, ''));
    return 0;
  }

  const launch = resolveLaunch(args);
  // Full port isolation needs BOTH levers, which is why earlier attempts kept landing on
  // 4853: the server child reads ORBIT_PORT, while the main process takes the port it
  // health-checks and loads the dashboard from out of `config.port` (top level — NOT
  // settings.port). Set one and the run silently talks to whatever Orbit is already
  // running. With both, the gate runs on a free port beside a live Orbit.
  const port = args.port || await freePort();
  // Check before creating the disposable profile so an occupied production
  // port returns inconclusive without leaking an unused sandbox directory.
  if (!(await portIsFree(port))) {
    console.log(`BUILD GATE INCONCLUSIVE — 127.0.0.1:${port} is already in use. Close Orbit (and any prior gate run) and try again.`);
    return 2;
  }
  const sandbox = join(tmpdir(), `orbit-build-gate-${randomUUID()}`);
  const configDir = join(sandbox, 'config');
  const userDataDir = join(sandbox, 'userdata');
  const projectsRoot = join(sandbox, 'projects');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  // Orbit refuses to boot against a sandbox data dir that has no explicit projectsRoot —
  // it will not risk defaulting to the operator's real ~/Projects. Seed one inside the
  // sandbox, or every gate run fails on that guard instead of on the build.
  // `port` is TOP LEVEL in config.json — electron/main.js does `serverPort =
  // loadConfig().port || 4853`, and everything it health-checks, opens and shuts down
  // flows from that. settings.port is a different key and is ignored here; seeding it was
  // why earlier runs silently attached to the operator's live Orbit on 4853.
  writeFileSync(
    join(configDir, 'config.json'),
    `${JSON.stringify({ projectsRoot, projects: {}, port }, null, 2)}\n`,
    'utf8',
  );

  const checks = [];
  const record = (name, pass, detail) => {
    checks.push({ name, pass, detail });
    console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };

  console.log(`Orbit build gate\n  target : ${launch.label}\n  port   : ${port}\n  sandbox: ${sandbox}\n`);

  let child = null;
  let exitInfo = null;
  let inconclusive = null;

  try {
    const childEnv = { ...process.env };
    // Electron's test wrapper exports this for child Node invocations. Passing
    // it through would make the packaged executable act like plain Node and
    // reject Chromium flags before Orbit starts.
    delete childEnv.ELECTRON_RUN_AS_NODE;
    for (const inheritedLaunchKey of [
      'ORBIT_APP_LAUNCH_EPOCH_MS',
      'ORBIT_LAUNCH_EPOCH_MS',
      'ORBIT_SERVER_INSTANCE_ID',
      'ORBIT_SERVER_RESTART_ATTEMPT',
    ]) delete childEnv[inheritedLaunchKey];
    // Its own user-data dir is what lets this gate run while Orbit is open: without it
    // Electron's single-instance lock makes the second copy quit cleanly (exit 0) and the
    // run proves nothing.
    child = spawn(launch.command, [...launch.argv, `--user-data-dir=${userDataDir}`], {
      cwd: repoRoot,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...childEnv,
        ORBIT_CONFIG_DIR: configDir,
        ORBIT_PORT: String(port),
        ELECTRON_USER_DATA_DIR: userDataDir,
        // Never let a gate run seize or kill the operator's Memtrace daemon: this is
        // designed to be safe to run while Orbit is open.
        ORBIT_MEMTRACE_SEIZE_AND_OWN: '0',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += String(d); });
    child.stderr.on('data', d => { stderr += String(d); });
    child.on('exit', (code, signal) => { exitInfo = { code, signal }; });

    record('process launches', true, `pid ${child.pid}`);

    // 1. server binds and answers health inside the timeout
    const deadline = Date.now() + args.timeoutMs;
    let health = null;
    while (Date.now() < deadline) {
      // A clean exit is NOT necessarily death: Orbit calls relaunchPreservingServer()
      // during first run, so the process we spawned quits (code 0) and a fresh one takes
      // over the same port. Treating that as failure both misreports the build and leaves
      // the relaunched instance orphaned. Keep polling; only a non-zero exit is fatal.
      if (exitInfo && exitInfo.code !== 0) break;
      try {
        const probe = await fetchJson(`http://127.0.0.1:${port}/api/health`, 3_000);
        if (probe.ok) { health = probe; break; }
      } catch { /* not up yet */ }
      await sleep(1_000);
    }

    if (exitInfo && exitInfo.code !== 0 && !health) {
      record('server answers /api/health', false, `app exited (code=${exitInfo.code} signal=${exitInfo.signal})`);
    } else {
      record('server answers /api/health', !!health, health ? `HTTP ${health.status}` : `no response in ${Math.round(args.timeoutMs / 1000)}s`);
      if (health) console.log(`  HEALTH RESPONSE  ${JSON.stringify(health.body)}`);
    }

    // 2. something is still serving. After a self-relaunch the process we spawned is gone
    // by design, so the port answering is the real liveness signal, not our child's pid.
    let stillServing = false;
    if (health) {
      try { stillServing = (await fetchJson(`http://127.0.0.1:${port}/api/health`, 3_000)).ok; } catch { stillServing = false; }
    }
    record('still serving after health', stillServing,
      stillServing ? (exitInfo ? 'relaunched instance serving' : 'running') : `no longer answering (exit code=${exitInfo?.code ?? 'n/a'})`);

    // 3. the HTTP surface is really being served, not just the health shortcut. A fresh
    // profile is unauthenticated, so most routes legitimately 401/404 — anything under 500
    // proves a real server is answering. A 5xx or a dead socket does not.
    if (health) {
      let root = null;
      try { root = await fetchJson(`http://127.0.0.1:${port}/`, 8_000); } catch (error) { root = { status: 0, body: error.message }; }
      const serving = Number(root?.status) > 0 && Number(root?.status) < 500;
      record('HTTP surface serving', serving, `HTTP ${root?.status || 0}`);
    } else {
      record('HTTP surface serving', false, 'skipped — no health');
    }

    // The Security settings panel is driven by this DTO. Checking its catalog and
    // package inventory here proves the launched packaged process can read the
    // external security-tools resources, rather than merely proving they were copied.
    if (health) {
      let tools = null;
      while (Date.now() < deadline) {
        try { tools = await fetchJson(`http://127.0.0.1:${port}/api/security/tools`, 8_000); } catch (error) { tools = { status: 0, body: error.message }; }
        if (tools?.ok) break;
        await sleep(500);
      }
      const expected = JSON.parse(readFileSync(join(repoRoot, 'security-tools', 'tools.json'), 'utf8'));
      const listed = Array.isArray(tools?.body?.tools) ? tools.body.tools : [];
      const complete = ['semgrep', 'pip-audit'].every((name) => {
        const item = listed.find(entry => entry.tool === name);
        return item?.pinnedVersion === expected[name]?.version
          && item.packages?.some(pkg => pkg.name.toLowerCase() === name && pkg.version === expected[name].version);
      });
      record('Security tool catalog loads', tools?.ok && complete, tools?.ok && complete ? 'exact locked Semgrep and pip-audit packages listed' : `HTTP ${tools?.status || 0}`);
    } else {
      record('Security tool catalog loads', false, 'skipped — no health');
    }

    // 4. nothing fatal in the sandbox logs, even if the port came up
    const logs = readSandboxLogs(configDir);
    const combined = `${logs.map(l => l.text).join('\n')}\n${stdout}\n${stderr}`;
    const found = FATAL_LOG_PATTERNS
      .map(({ pattern, label }) => { const m = combined.match(pattern); return m ? `${label}: ${m[0].slice(0, 120)}` : null; })
      .filter(Boolean);
    record('no fatal errors in logs', found.length === 0, found.length ? found[0] : `${logs.length} log file(s) scanned`);

    // 5. a clean profile must produce a usable config, not a half-written one
    record('sandbox profile initialised', logs.length > 0, logs.length ? logs.map(l => l.relative).join(', ') : 'no logs written at all');

    const report = {
      target: launch.label,
      command: launch.command,
      port,
      sandbox,
      startedAt: new Date().toISOString(),
      checks,
      passed: checks.every(c => c.pass),
      exit: exitInfo,
      fatalMatches: found,
      stdout,
      stderr,
    };
    const reportPath = args.json || join(sandbox, 'build-gate-report.json');
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch { /* the console summary is the contract; the file is a convenience */ }

    const failed = checks.filter(c => !c.pass);
    if (inconclusive) {
      report.passed = false;
      report.inconclusive = inconclusive;
      console.log(`\nBUILD GATE INCONCLUSIVE — ${inconclusive}`);
      console.log(`report: ${reportPath}`);
      return 2;
    }
    console.log(`\n${report.passed ? 'BUILD GATE PASSED' : 'BUILD GATE FAILED'} — ${checks.length - failed.length}/${checks.length} checks passed`);
    if (!report.passed) console.log(`first failure: ${failed[0].name}${failed[0].detail ? ` — ${failed[0].detail}` : ''}`);
    if (!report.passed && stdout.trim()) console.log(`captured stdout:\n${stdout.trim().slice(-4_000)}`);
    if (!report.passed && stderr.trim()) console.log(`captured stderr:\n${stderr.trim().slice(-4_000)}`);
    console.log(`report: ${reportPath}`);
    return report.passed ? 0 : 1;
  } finally {
    if (child?.pid) killTree(child.pid);
    // A self-relaunched instance is no longer our child, so killing the pid we spawned is
    // not enough — find whatever now holds the sandbox port and take that down too, or
    // every gate run leaks an Orbit.
    killListenerOnPort(port);
    await sleep(500);
    if (!args.keep) { try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }); } catch { /* temp dir */ } }
    else console.log(`sandbox kept: ${sandbox}`);
  }
}

main().then(code => process.exit(code)).catch(error => {
  console.error(`build gate error: ${error?.message || error}`);
  process.exit(2);
});
