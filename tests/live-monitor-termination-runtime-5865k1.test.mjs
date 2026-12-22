import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function git(cwd, ...args) {
  return (await execFileAsync('git', args, { cwd, windowsHide: true })).stdout.trim();
}

async function request(baseUrl, route, { method = 'GET', body, token } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    signal: AbortSignal.timeout(5000),
    headers: {
      accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { 'x-orbit-smoke-token': token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  return payload;
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// This suite exercises Phase 1.6 `liveness-watchdog`.
//
// The monitor's allow-list also names `session-cap-time`, `max-runtime` and
// `lease-expired`:
//   - `session-cap-time` has no emitter anywhere in the product; it is a dead
//     entry in the allow-list.
//   - `max-runtime` remains superseded by aggregate liveness for observed runs.
//   - `lease-expired` is evaluated before that liveness guard so the durable
//     hard attempt deadline still applies to headless and PTY runners alike.
//
// So this probe drives the real watchdog instead: the fixture agent blocks on
// a barrier that is never released, all observable activity goes quiet, and
// the heartbeat watchdog terminates it. A kill that lands must still settle
// the row to `failed`, release owner_pid/owner_session_id, and pass through
// exactly one canonical exit finalizer. Do NOT relax those assertions.
//
// Config notes:
//   - heartbeat.notifyMin AND heartbeat.terminateMin are both required.
//     terminateMin alone leaves notifyMin at its 15 default, and
//     heartbeat-watchdog.js:325 then rewrites terminateMin to 45 because
//     2 <= 15. terminateMin's floor is 2 (finiteInRange(..., 2, 2880)).
//   - STUB_BARRIER_TIMEOUT_MS keeps the stub alive past its 120s default so
//     the watchdog, not the stub's own barrier timeout, ends the run.
test('real liveness-watchdog kill settles through one canonical exit finalizer', { timeout: 540_000 }, async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-monitor-runtime-5865k1-'));
  const configDir = path.join(state, 'state');
  const project = path.join(configDir, 'project');
  const token = 'monitor-runtime-5865k1-token';
  const runId = `monitor-runtime-5865k1-${process.pid}`;
  const localElectron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const barrierPath = path.join(state, 'never-release-monitor-child');
  let child;
  let output = '';

  try {
    await mkdir(project, { recursive: true });
    const nodeId = '5865c100-0000-4000-8000-000000000001';
    await writeFile(path.join(configDir, 'node_id'), nodeId);
    await git(project, 'init');
    await git(project, 'config', 'user.email', 'monitor-5865k1@example.invalid');
    await git(project, 'config', 'user.name', 'Orbit Monitor Probe');
    await writeFile(path.join(project, 'README.md'), 'monitor runtime probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.md'), '# Completion Log — Monitor Runtime Probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Monitor Runtime Probe\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-m', 'fixture baseline');

    const stubPath = path.join(configDir, 'agent.mjs');
    await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);
    const configPath = path.join(configDir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      settings: {
        claudePath: localElectron,
        usePTYAgents: false,
        parallelMode: 'shared',
        maxParallelSessions: 1,
        maxGlobalParallelSessions: 1,
        codeImpactCheckEnabled: false,
        // #6136/#6138 (55bdd2807, f3d5a764d) made prompt numbering refuse to
        // issue on a node with no designated primary — POST /prompt then 400s
        // with PROMPT_NUMBER_AUTHORITY_UNAVAILABLE before this probe can queue
        // anything. Pin the authority to this fixture's own node_id, the same
        // way tests/helpers/pipeline-acceptance-harness.mjs and
        // tests/release-gate-pty-golden-5865.test.mjs already do.
        promptNumberAuthorityNodeId: nodeId,
        smokeRunner: { enabled: true, command: localElectron, args: [stubPath] },
      },
      modelTiers: {
        low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' },
      },
      projects: {
        gate_monitor: {
          path: project,
          completion_log: 'COMPLETION_LOG.md',
          autoExecute: true,
          settings: {
            worktree: { isolation: 'disabled', dependencyMode: 'none' },
            heartbeat: { notifyMin: 1, terminateMin: 2 },
          },
        },
      },
    }, null, 2));

    child = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: configDir,
        ORBIT_RELEASE_GATE_CONFIG: configPath,
        ORBIT_RELEASE_GATE_PORT: '0',
        ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
        ORBIT_RELEASE_GATE_RUN_ID: runId,
        ORBIT_SMOKE_AUTO_APPROVE: '1',
        ORBIT_SMOKE_RUN_ID: runId,
        ORBIT_SMOKE_TOKEN: token,
        ORBIT_SMOKE_STARTED_AT_MS: String(Date.now() - 1000),
        ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    const readyDeadline = Date.now() + 60_000;
    while (!output.includes('RELEASE_GATE_READY') && Date.now() < readyDeadline) {
      if (child.exitCode != null) assert.fail(`server exited ${child.exitCode}:\n${output}`);
      await sleep(100);
    }
    const port = output.match(/RELEASE_GATE_READY (\d+)/)?.[1];
    assert.ok(port, `server did not start:\n${output}`);
    const baseUrl = `http://127.0.0.1:${port}`;

    const queued = await request(baseUrl, '/prompt/gate_monitor', {
      method: 'POST',
      token,
      body: {
        content: [
          '[Orbit] Prompt #1 — Monitor-owned session cap',
          'complexity: low',
          'STUB_VARIANT: pty-capacity-blocker',
          `STUB_BARRIER_FILE: ${barrierPath}`,
          'STUB_BARRIER_TIMEOUT_MS: 300000',
          '',
        ].join('\n'),
        complexity: 'low',
        model: 'claude-haiku-4-5',
        source: 'release-gate',
        metadata: {
          smokeTest: true,
          smokeRunId: runId,
          smokeQueuedAtMs: Date.now(),
        },
      },
    });
    const rowId = queued.id;
    assert.ok(rowId);
    const approval = await request(baseUrl, '/api/smoke/auto-approve', {
      method: 'POST',
      token,
      body: { ids: [rowId] },
    });
    assert.deepEqual(approval.rejected || [], []);

    let row = null;
    // Full release-gate suites run several real Electron/ConPTY servers in
    // parallel. Keep this bound generous enough for saturated Windows hosts
    // while every individual HTTP poll remains capped at five seconds.
    const terminalDeadline = Date.now() + 300_000;
    while (Date.now() < terminalDeadline) {
      let payload;
      try {
        payload = await request(baseUrl, `/api/queue/item/${rowId}`);
      } catch (error) {
        if (child.exitCode != null) {
          assert.fail(`server exited ${child.exitCode} signal=${child.signalCode || 'none'} (${error.message}):\n${output}`);
        }
        await sleep(100);
        continue;
      }
      row = payload.item || payload.prompt || payload.row || payload.data || payload;
      if (
        String(row.status) === 'failed'
        && row.owner_pid == null
        && row.owner_session_id == null
      ) break;
      await sleep(100);
    }
    assert.equal(row?.status, 'failed', JSON.stringify(row));
    assert.equal(row.owner_pid, null);
    assert.equal(row.owner_session_id, null);
    assert.match(String(row.error || row.error_message || row.summary || ''), /liveness watchdog terminated/i);

    const observationsText = await readFile(
      path.join(configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    );
    const observations = observationsText.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const observation = observations.find(item => item.runId === runId);
    assert.ok(observation?.pid, observationsText);

    const deadDeadline = Date.now() + 10_000;
    while (processIsAlive(observation.pid) && Date.now() < deadDeadline) await sleep(100);
    assert.equal(processIsAlive(observation.pid), false, `fixture agent survived pid=${observation.pid}`);

    const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8');
    // The heartbeat watchdog is the subsystem that actually kills on this path:
    // it SIGTERMs the child, and the live monitor only OBSERVES the resulting
    // exit. Assert the causal killer, not a racy echo of it — the live-monitor
    // "kill requested" line is logged only after its awaited terminate()
    // resolves, so the child can already be dead and its exit recorded before
    // that line lands (measured: 7s late in one run, absent in the next). The
    // watchdog line is emitted synchronously before the kill, so it always
    // precedes the exit.
    const killPattern = new RegExp(
      `\\[liveness-watchdog\\] Liveness watchdog terminated[^\\n]*session gate_monitor--q${rowId}\\b`,
    );
    const killMatch = orbitLog.match(killPattern);
    const killIndex = killMatch ? killMatch.index : -1;
    const exitNeedle = `[live-monitor] gate_monitor: q${rowId} exact liveness-watchdog exit observed`;
    const exitIndex = orbitLog.indexOf(exitNeedle);
    assert.ok(killIndex >= 0, orbitLog.slice(-12000));
    assert.ok(exitIndex > killIndex, orbitLog.slice(-12000));
    const normalFinalizers = orbitLog.match(new RegExp(
      `\\[finalize-trace\\] q${rowId} event=finalizer-enter detail=finalizer=normal-exit`,
      'g',
    )) || [];
    assert.equal(normalFinalizers.length, 1, orbitLog.slice(-12000));
    assert.doesNotMatch(
      orbitLog.slice(killIndex, exitIndex),
      /queue status|prompt-failed|queue-updated|classification-fallback/,
    );
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
      if (child.exitCode == null) child.kill('SIGKILL');
    }
    await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
