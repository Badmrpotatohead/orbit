import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'tests', 'fixtures');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const { buildAgentPtyChildEnv } = await import('../src/server.js');

function releaseGateEnv() {
  const env = { ...process.env, MEMTRACE_PRECOMMIT: 'off' };
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return env;
}

const run = (command, args, cwd) => execFileAsync(command, args, {
  cwd,
  env: releaseGateEnv(),
  windowsHide: true,
  maxBuffer: 8 * 1024 * 1024,
});

async function git(cwd, ...args) {
  return (await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd)).stdout.trim();
}

async function makeRepo(base) {
  const work = path.join(base, 'synthetic-pty-project');
  const origin = path.join(base, 'synthetic-pty-project-origin.git');
  await mkdir(work, { recursive: true });
  await git(base, 'init', '--bare', origin);
  await git(work, 'init');
  await git(work, 'config', 'user.email', 'release-gate@example.invalid');
  await git(work, 'config', 'user.name', 'Orbit Release Gate');
  await writeFile(path.join(work, 'README.md'), 'synthetic PTY gate\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.md'), '# Completion Log — Synthetic PTY Gate\n');
  await writeFile(path.join(work, 'COMPLETION_LOG.archive.md'), '# Completion Log Archive — Synthetic PTY Gate\n');
  await git(work, 'add', '.');
  await git(work, 'commit', '-m', 'fixture baseline');
  await git(work, 'remote', 'add', 'origin', origin);
  await git(work, 'push', '-u', 'origin', 'HEAD');
  return work;
}

async function request(baseUrl, route, { method = 'GET', body } = {}) {
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      break;
    } catch (error) {
      if (method !== 'GET' || attempt >= 4) throw error;
      await sleep(200);
    }
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  assert.equal(response.ok, true, `${method} ${route} failed: ${response.status} ${text}`);
  return payload;
}

async function waitFor(predicate, {
  timeoutMs = 90_000,
  description = 'condition',
  logs = () => '',
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(100);
  }
  assert.fail(`${description} timed out; last=${JSON.stringify(last)}\n${logs().slice(-12000)}`);
}

test('PROMPT #5865a2 PTY child env inheritance defaults on and can be disabled without reading parent env', () => {
  const parentEnv = {
    PARENT_ONLY: 'parent',
    SHARED_VALUE: 'parent',
  };
  const callerEnv = {
    CALLER_ONLY: 'caller',
    SHARED_VALUE: 'caller',
    LANG: 'caller-lang',
  };
  const omitted = buildAgentPtyChildEnv({ env: callerEnv, parentEnv });
  const explicitTrue = buildAgentPtyChildEnv({
    env: callerEnv,
    inheritParentEnv: true,
    parentEnv,
  });
  assert.deepEqual(explicitTrue, omitted);
  assert.equal(omitted.PARENT_ONLY, 'parent');
  assert.equal(omitted.CALLER_ONLY, 'caller');
  assert.equal(omitted.SHARED_VALUE, 'caller');
  assert.equal(omitted.LANG, 'en_US.UTF-8');
  assert.equal(omitted.FORCE_COLOR, '1');
  assert.equal(omitted.TERM, 'xterm-256color');

  const unreadableParent = new Proxy({}, {
    ownKeys() {
      throw new Error('disabled parent environment was read');
    },
  });
  const isolated = buildAgentPtyChildEnv({
    env: callerEnv,
    inheritParentEnv: false,
    parentEnv: unreadableParent,
  });
  assert.equal(isolated.PARENT_ONLY, undefined);
  assert.equal(isolated.CALLER_ONLY, 'caller');
  assert.equal(isolated.SHARED_VALUE, 'caller');
  assert.equal(isolated.LANG, 'en_US.UTF-8');
  assert.equal(isolated.FORCE_COLOR, '1');
  assert.equal(isolated.TERM, 'xterm-256color');
});

test('PROMPT #5865a2 validated synthetic runner enters the existing PTY path exactly once', {
  timeout: 150_000,
}, async () => {
  assert.equal(process.platform, 'win32', 'PROMPT #5865a2 production PTY gate requires Windows');
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-synthetic-pty-5865a2-'));
  const configDir = path.join(state, 'orbit-state');
  const poisonDir = path.join(state, 'provider-poison');
  const poisonMarker = path.join(state, 'PROVIDER_FALLTHROUGH.txt');
  const barrierFile = path.join(state, 'hold-synthetic-pty-child');
  await mkdir(configDir, { recursive: true });
  await mkdir(poisonDir, { recursive: true });
  for (const executable of ['claude', 'codex', 'agy', 'gemini', 'aider']) {
    await writeFile(
      path.join(poisonDir, `${executable}.cmd`),
      `@echo ${executable}>>"${poisonMarker}"\r\n@exit /b 91\r\n`,
    );
  }
  await writeFile(path.join(configDir, 'node_id'), '5865a200-0000-4000-8000-000000000001');
  const projectRoot = await makeRepo(state);
  const stubPath = path.join(configDir, 'release-gate-stub-agent.mjs');
  await copyFile(path.join(fixtureDir, 'release-gate-stub-agent.mjs'), stubPath);

  const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const configPath = path.join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    usePTYAgents: true,
    settings: {
      requireQueueApproval: true,
      usePTYAgents: true,
      parallelMode: 'shared',
      maxParallelSessions: 1,
      maxGlobalParallelSessions: 1,
      codeImpactCheckEnabled: false,
      claudePath: path.join(poisonDir, 'claude.cmd'),
      smokeRunner: {
        enabled: true,
        command: electron,
        args: [stubPath],
      },
    },
    modelTiers: {
      low: {
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        authMode: 'subscription',
      },
    },
    projects: {
      synthetic_pty_gate: {
        path: projectRoot,
        completion_log: 'COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: {
          worktree: { isolation: 'disabled', dependencyMode: 'none' },
        },
      },
    },
  }, null, 2));

  const child = spawn(electron, [path.join(fixtureDir, 'release-gate-server.mjs')], {
    cwd: root,
    windowsHide: true,
    env: {
      ...releaseGateEnv(),
      PATH: `${poisonDir};${process.env.PATH || ''}`,
      ELECTRON_RUN_AS_NODE: '1',
      ORBIT_CONFIG_DIR: configDir,
      ORBIT_RELEASE_GATE_CONFIG: configPath,
      ORBIT_RELEASE_GATE_PORT: '0',
      ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
      ORBIT_RELEASE_GATE_RUN_ID: `synthetic-pty-5865a2-${process.pid}`,
      ORBIT_SMOKE_TOKEN: 'synthetic-pty-token',
      ORBIT_SMOKE_STARTED_AT_MS: String(Date.now() - 1000),
      ORBIT_UNRELATED_CANARY: 'must-not-cross',
      RELEASE_GATE_ARBITRARY_CANARY: 'must-not-cross',
      MiXeD_CaSe_CaNaRy: 'must-not-cross',
      ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
      CLAUDE_CONFIG_DIR: path.join(state, 'claude-auth-poison'),
      CODEX_HOME: path.join(state, 'codex-auth-poison'),
      GEMINI_CONFIG_DIR: path.join(state, 'gemini-auth-poison'),
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '*',
      NODE_OPTIONS: '--no-warnings',
      NODE_PATH: path.join(state, 'node-path-poison'),
      ANTHROPIC_API_KEY: 'provider-secret-must-not-cross',
      OPENAI_API_KEY: 'provider-secret-must-not-cross',
      GOOGLE_API_KEY: 'provider-secret-must-not-cross',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const logs = () => output;

  try {
    const ready = await waitFor(() => {
      const match = output.match(/RELEASE_GATE_READY (\d+)/);
      if (match) return match;
      if (child.exitCode != null) assert.fail(`release-gate server exited ${child.exitCode}:\n${output}`);
      return null;
    }, { timeoutMs: 45_000, description: 'release-gate server readiness', logs });
    const baseUrl = `http://127.0.0.1:${ready[1]}`;
    const queued = await request(baseUrl, '/prompt/synthetic_pty_gate', {
      method: 'POST',
      body: {
        content: [
          '[Orbit] Prompt #5865a2 — Synthetic PTY registration',
          'complexity: low',
          'expected_outcome: none',
          'STUB_VARIANT: pty-capacity-blocker',
          'STUB_FILE: unused-synthetic-pty-fixture.txt',
          `STUB_BARRIER_FILE: ${barrierFile}`,
          '',
        ].join('\n'),
        complexity: 'low',
        model: 'claude-sonnet-4-6',
        source: 'release-gate',
      },
    });
    const queueRowId = Number(queued.id || queued.queueId || queued.promptId);
    assert.equal(Number.isSafeInteger(queueRowId) && queueRowId > 0, true, JSON.stringify(queued));
    await request(baseUrl, `/queue/synthetic_pty_gate/${queueRowId}/approve`, { method: 'POST' });

    const registered = await waitFor(async () => {
      const row = await request(baseUrl, `/api/queue/item/${queueRowId}`);
      const processes = await request(baseUrl, '/agent/processes?project=synthetic_pty_gate');
      const owners = processes.filter(entry => Number(entry.queueRowId) === queueRowId && entry.running);
      if (row.status !== 'running'
        || row.launch_stage !== 'registered_running'
        || !Number(row.owner_pid)
        || !row.owner_session_id
        || owners.length !== 1
        || owners[0]._ptyMode !== true
        || owners[0]._spawnMode !== 'pty') return null;
      return { row, owner: owners[0], processes };
    }, { description: 'one registered release-gate synthetic PTY owner', logs });

    assert.equal(registered.owner.pid, registered.row.owner_pid);
    assert.equal(registered.owner.sessionId, registered.row.owner_session_id);
    assert.equal(registered.owner.sessionId, `synthetic_pty_gate--q${queueRowId}`);
    assert.equal(registered.processes.filter(entry => entry.running).length, 1);

    const observations = await waitFor(async () => {
      const text = await readFile(
        path.join(configDir, 'release-gate-child-observations.ndjson'),
        'utf8',
      ).catch(() => '');
      const rows = text.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      return rows.length === 1 ? rows : null;
    }, { description: 'one deterministic synthetic child observation', logs });
    assert.equal(Number.isSafeInteger(observations[0].pid) && observations[0].pid > 0, true);
    assert.equal(observations[0].argv[0], electron);
    assert.equal(observations[0].argv[1], stubPath);
    const envKeys = new Set(observations[0].envKeys.map(key => key.toUpperCase()));
    for (const forbidden of [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GOOGLE_API_KEY',
      'DEEPSEEK_API_KEY',
      'ORBIT_SMOKE_TOKEN',
      'ORBIT_SMOKE_STARTED_AT_MS',
      'ORBIT_RELEASE_GATE_RUNNER_OVERRIDE',
      'ORBIT_UNRELATED_CANARY',
      'RELEASE_GATE_ARBITRARY_CANARY',
      'MIXED_CASE_CANARY',
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'GEMINI_CONFIG_DIR',
      'ORBIT_CUSTOM_API_BASE_URL',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'NODE_OPTIONS',
      'NODE_PATH',
      'BROWSER',
      'CHROME_PATH',
      'PLAYWRIGHT_BROWSERS_PATH',
    ]) {
      assert.equal(envKeys.has(forbidden), false, `synthetic PTY child inherited ${forbidden}`);
    }
    assert.equal(envKeys.has('ORBIT_CONFIG_DIR'), true);
    assert.equal(envKeys.has('ORBIT_RELEASE_GATE_RUN_ID'), true);
    assert.equal(envKeys.has('ELECTRON_RUN_AS_NODE'), true);
    assert.equal(envKeys.has('FORCE_COLOR'), true);
    assert.equal(envKeys.has('TERM'), true);

    const combinedLogs = output
      + '\n'
      + await readFile(path.join(configDir, 'orbit.log'), 'utf8').catch(() => '');
    assert.match(combinedLogs, /selected central synthetic agent executor before provider routing/);
    assert.match(combinedLogs, /spawning release-gate synthetic agent via PTY/);
    assert.doesNotMatch(
      combinedLogs,
      /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed|sign.?in|open.*browser/i,
    );
    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
  } catch (error) {
    const orbitLog = await readFile(path.join(configDir, 'orbit.log'), 'utf8')
      .catch(() => 'orbit.log unavailable');
    throw new Error(
      `${error.stack || error}\n`
      + `Server exit: code=${child.exitCode} signal=${child.signalCode}\n`
      + `Release-gate output:\n${output.slice(-12000)}\n`
      + `Orbit log:\n${orbitLog.slice(-16000)}`,
    );
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
    if (child.exitCode == null) child.kill('SIGKILL');
    await rm(state, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
