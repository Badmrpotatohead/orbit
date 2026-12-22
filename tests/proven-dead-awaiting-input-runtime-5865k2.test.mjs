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

async function request(baseUrl, route, { method = 'GET', body, token, timeoutMs = 5000 } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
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
  if (!response.ok) payload.httpStatus = response.status;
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

test('real PTY dead-awaiting fixture proves the synthetic handoff reached one canonical finalizer', { timeout: 360_000 }, async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-dead-awaiting-runtime-5865k2-'));
  const configDir = path.join(state, 'state');
  const project = path.join(configDir, 'project');
  const token = 'dead-awaiting-runtime-5865k2-token';
  const runId = `dead-awaiting-runtime-5865k2-${process.pid}`;
  const localElectron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const questionBarrier = path.join(state, 'show-question');
  const answerFile = path.join(state, 'answer-must-not-exist');
  const finishBarrier = path.join(state, 'finish-must-not-exist');
  let server;
  let output = '';
  let passed = false;

  try {
    await mkdir(project, { recursive: true });
    await writeFile(path.join(configDir, 'node_id'), '5865c200-0000-4000-8000-000000000001');
    await git(project, 'init');
    await git(project, 'config', 'user.email', 'dead-awaiting-5865k2@example.invalid');
    await git(project, 'config', 'user.name', 'Orbit Dead Awaiting Probe');
    await writeFile(path.join(project, 'README.md'), 'dead awaiting runtime probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.md'), '# Completion Log — Dead Awaiting Runtime Probe\n');
    await writeFile(path.join(project, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Dead Awaiting Runtime Probe\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-m', 'fixture baseline');
    const baseline = await git(project, 'rev-parse', 'HEAD');

    const stubPath = path.join(configDir, 'agent.mjs');
    await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);
    const configPath = path.join(configDir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      usePTYAgents: true,
      settings: {
        claudePath: localElectron,
        parallelMode: 'shared',
        maxParallelSessions: 1,
        maxGlobalParallelSessions: 1,
        codeImpactCheckEnabled: false,
        smokeRunner: { enabled: true, command: localElectron, args: [stubPath] },
      },
      modelTiers: {
        low: { model: 'claude-haiku-4-5', provider: 'anthropic', authMode: 'subscription' },
      },
      projects: {
        gate_dead_awaiting: {
          path: project,
          completion_log: 'COMPLETION_LOG.md',
          autoExecute: true,
          settings: { worktree: { isolation: 'disabled', dependencyMode: 'none' } },
        },
      },
    }, null, 2));

    server = spawn(localElectron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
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
    server.stdout.on('data', chunk => { output += chunk; });
    server.stderr.on('data', chunk => { output += chunk; });

    const readyDeadline = Date.now() + 60_000;
    while (!output.includes('RELEASE_GATE_READY') && Date.now() < readyDeadline) {
      if (server.exitCode != null) assert.fail(`server exited ${server.exitCode}:\n${output}`);
      await sleep(100);
    }
    const port = output.match(/RELEASE_GATE_READY (\d+)/)?.[1];
    assert.ok(port, `server did not start:\n${output}`);
    const baseUrl = `http://127.0.0.1:${port}`;

    const queued = await request(baseUrl, '/prompt/gate_dead_awaiting', {
      method: 'POST',
      token,
      body: {
        content: [
          '[Orbit] Prompt #1 — Proven-dead awaiting-input handoff',
          'complexity: low',
          'STUB_VARIANT: pty-needs-input-commit',
          `STUB_QUESTION_BARRIER_FILE: ${questionBarrier}`,
          `STUB_ANSWER_FILE: ${answerFile}`,
          `STUB_BARRIER_FILE: ${finishBarrier}`,
          'STUB_FILE: must-not-exist.txt',
          '',
        ].join('\n'),
        complexity: 'low',
        model: 'claude-haiku-4-5',
        source: 'release-gate',
        metadata: {
          smokeTest: true,
          smokeRunId: runId,
          smokeQueuedAtMs: Date.now(),
          expectedOutcome: 'commit',
          expectedOutcomeSource: 'explicit',
        },
      },
    });
    assert.ok(queued.id, JSON.stringify(queued));
    const rowId = queued.id;
    const approval = await request(baseUrl, '/api/smoke/auto-approve', {
      method: 'POST',
      token,
      body: { ids: [rowId] },
    });
    assert.deepEqual(approval.rejected || [], []);
    await writeFile(questionBarrier, 'show question\n');

    let awaiting = null;
    const awaitingDeadline = Date.now() + 120_000;
    while (Date.now() < awaitingDeadline) {
      let payload;
      try {
        payload = await request(baseUrl, `/api/queue/item/${rowId}`);
      } catch {
        if (server.exitCode != null) assert.fail(`server exited ${server.exitCode}:\n${output}`);
        await sleep(100);
        continue;
      }
      const row = payload.item || payload.prompt || payload.row || payload.data || payload;
      if (row.status === 'awaiting_input' && row.needs_input_question === 'Which release color should I use?') {
        awaiting = row;
        break;
      }
      if (server.exitCode != null) assert.fail(`server exited ${server.exitCode}:\n${output}`);
      await sleep(100);
    }
    assert.ok(awaiting, output.slice(-12000));
    const originalPid = Number(awaiting.owner_pid);
    const originalSession = String(awaiting.owner_session_id || '');
    assert.ok(originalPid > 0);
    assert.ok(originalSession);

    let handoff = null;
    const handoffDeadline = Date.now() + 45_000;
    while (Date.now() < handoffDeadline) {
      const result = await request(baseUrl, `/api/smoke/proven-dead-awaiting-input/${rowId}`, {
        method: 'POST',
        token,
        body: {},
        timeoutMs: 120_000,
      });
      if (result.stage === 'coordinator-handoff') {
        handoff = result;
        break;
      }
      assert.ok(
        result.stage === 'kill-requested'
          || result.error === 'process_alive'
          || result.httpStatus === 409,
        JSON.stringify(result),
      );
      await sleep(150);
    }
    assert.equal(handoff?.stage, 'coordinator-handoff', `${JSON.stringify(handoff)}\n${output.slice(-12000)}`);
    assert.equal(Number(handoff.pid), originalPid);
    assert.equal(handoff.sessionId, originalSession);

    let terminal = null;
    const terminalDeadline = Date.now() + 240_000;
    while (Date.now() < terminalDeadline) {
      let payload;
      try {
        payload = await request(baseUrl, `/api/queue/item/${rowId}`);
      } catch {
        if (server.exitCode != null) assert.fail(`server exited ${server.exitCode}:\n${output}`);
        await sleep(100);
        continue;
      }
      const row = payload.item || payload.prompt || payload.row || payload.data || payload;
      if (row.status === 'failed'
          && row.owner_pid == null
          && row.owner_session_id == null) {
        terminal = row;
        break;
      }
      if (server.exitCode != null) assert.fail(`server exited ${server.exitCode}:\n${output}`);
      await sleep(100);
    }
    assert.ok(terminal, output.slice(-16000));
    assert.match(String(terminal.error || ''), /died while awaiting user input/i);
    assert.equal(terminal.needs_input_question, null);
    assert.equal(terminal.needs_input_raw, null);
    assert.equal(terminal.needs_input_answer, null);
    assert.equal(terminal.reported_commit_hash, null);
    assert.equal(terminal.commit_verified_hash, null);
    let terminalHead = await git(project, 'rev-parse', 'HEAD');
    const housekeepingDeadline = Date.now() + 60_000;
    while (terminalHead === baseline && Date.now() < housekeepingDeadline) {
      await sleep(250);
      terminalHead = await git(project, 'rev-parse', 'HEAD');
    }
    assert.notEqual(terminalHead, baseline, 'completion-log housekeeping commit should be preserved');
    assert.deepEqual(
      (await git(project, 'diff', '--name-only', `${baseline}..${terminalHead}`)).split(/\r?\n/).filter(Boolean),
      ['COMPLETION_LOG.md'],
    );
    assert.match(await git(project, 'log', '-1', '--format=%s'), /\[orbit-auto\]/);
    const residual = (await git(project, 'status', '--porcelain=v1', '--untracked-files=all'))
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(residual.every(line => /^\?\? \.orbit\//.test(line)), true, residual.join('\n'));

    const deadDeadline = Date.now() + 10_000;
    while (processIsAlive(originalPid) && Date.now() < deadDeadline) await sleep(100);
    assert.equal(processIsAlive(originalPid), false, `fixture agent survived pid=${originalPid}`);

    const result = JSON.parse(await readFile(path.join(project, '.orbit', 'runs', `${rowId}.result.json`), 'utf8'));
    assert.equal(result.exitCode, 1);
    assert.equal(result.needsInput.pending, false);
    assert.equal(result.needsInput.question, null);
    assert.equal(result.killedByMonitor, false);
    assert.equal(result.monitorTermination, null);
    assert.equal(result.observedDeadAwaitingInput.originalPid, originalPid);
    assert.match(result.observedDeadAwaitingInput.reason, /died while awaiting user input/i);

    const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8');
    const syntheticNeedle = `[release-gate] gate_dead_awaiting: q${rowId} synthetic proven-dead awaiting-input handoff ok=true`;
    const coordinatorNeedle = `[dead-awaiting-input] gate_dead_awaiting: q${rowId} exact dead PTY handoff reached the canonical exit coordinator`;
    assert.ok(orbitLog.includes(syntheticNeedle), orbitLog.slice(-16000));
    assert.ok(orbitLog.includes(coordinatorNeedle), orbitLog.slice(-16000));
    const normalFinalizers = orbitLog.match(new RegExp(
      `\\[finalize-trace\\] q${rowId} event=finalizer-enter detail=finalizer=normal-exit`,
      'g',
    )) || [];
    assert.equal(normalFinalizers.length, 1, orbitLog.slice(-16000));
    assert.doesNotMatch(orbitLog, /finalizer=classification-fallback.*q1|writeTerminalFailureCompletionEntry/);
    passed = true;
  } finally {
    if (server) {
      server.kill('SIGTERM');
      await Promise.race([new Promise(resolve => server.once('exit', resolve)), sleep(3000)]);
      if (server.exitCode == null) server.kill('SIGKILL');
    }
    if (passed) {
      await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    } else {
      process.stderr.write(`PRESERVED_DEAD_AWAITING_FIXTURE ${state}\n`);
    }
  }
});
