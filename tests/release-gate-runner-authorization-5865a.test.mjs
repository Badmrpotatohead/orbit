import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  buildReleaseGateRunnerEnv,
  ReleaseGateRunnerConfigurationError,
  resolveReleaseGateRunnerOverride,
} from '../src/release-gate-runner.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureServer = path.join(root, 'tests', 'fixtures', 'release-gate-server.mjs');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const childExited = (child) => child.exitCode != null || child.signalCode != null;

function readCompletionEvidence(configDir, queueRowId) {
  const db = new DatabaseSync(path.join(configDir, 'queue.db'), { readOnly: true });
  try {
    return db.prepare(`
      SELECT queue_row_id, project, prompt_number, launch_attempt_id, status,
             commit_hash, summary, final_state, source, evidence_json
        FROM prompt_completion_evidence
       WHERE queue_row_id = ?
       ORDER BY id ASC
    `).all(Number(queueRowId)).map(record => ({
      ...record,
      evidence: JSON.parse(record.evidence_json || '{}'),
    }));
  } finally {
    db.close();
  }
}

function isolatedEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    'ORBIT_RELEASE_GATE_RUNNER_OVERRIDE',
    'ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST',
    'ORBIT_RELEASE_GATE_RUN_ID',
    'ORBIT_SMOKE_AUTO_APPROVE',
    'ORBIT_SMOKE_RUN_ID',
    'ORBIT_SMOKE_TOKEN',
    'ORBIT_SMOKE_STARTED_AT_MS',
    'ORBIT_CONFIG_DIR',
    'ORBIT_RELEASE_GATE_CONFIG',
    'ORBIT_RELEASE_GATE_PORT',
  ]) {
    delete env[key];
  }
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  return {
    ...env,
    MEMTRACE_PRECOMMIT: 'off',
    ELECTRON_RUN_AS_NODE: '1',
    ...overrides,
  };
}

async function makeRuntime(label, mutateConfig = (config) => config) {
  const state = await mkdtemp(path.join(os.tmpdir(), `orbit-runner-auth-5865a-${label}-`));
  const configDir = path.join(state, 'orbit-state');
  const projectsRoot = path.join(state, 'projects');
  await mkdir(configDir, { recursive: true });
  await mkdir(projectsRoot, { recursive: true });
  await writeFile(path.join(configDir, 'node_id'), '58650000-0000-4000-8000-00000000000a');
  const scriptPath = path.join(configDir, 'release-gate-stub.mjs');
  await writeFile(scriptPath, 'throw new Error("release-gate runner must not execute in authorization tests");\n');
  const configPath = path.join(configDir, 'config.json');
  const baseConfig = {
    projectsRoot,
    usePTYAgents: false,
    settings: {
      usePTYAgents: false,
      // Match the fixture's existing node_id, as the production numbering
      // authority requires before ordinary enqueue can exercise this journey.
      promptNumberAuthorityNodeId: '58650000-0000-4000-8000-00000000000a',
      requireQueueApproval: true,
      codeImpactCheckEnabled: false,
      smokeRunner: {
        enabled: true,
        command: electron,
        args: [scriptPath],
      },
    },
    modelTiers: {},
    projects: {},
  };
  const config = mutateConfig(structuredClone(baseConfig), {
    state,
    configDir,
    configPath,
    scriptPath,
  });
  await writeFile(configPath, JSON.stringify(config, null, 2));
  return {
    state,
    configDir,
    configPath,
    scriptPath,
    config,
  };
}

function startRuntime(runtime, {
  runId = 'runner-auth-5865a',
  env: extraEnv = {},
} = {}) {
  const child = spawn(electron, [fixtureServer], {
    cwd: root,
    windowsHide: true,
    env: isolatedEnv({
      ORBIT_CONFIG_DIR: runtime.configDir,
      ORBIT_RELEASE_GATE_CONFIG: runtime.configPath,
      ORBIT_RELEASE_GATE_PORT: '0',
      ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
      ORBIT_RELEASE_GATE_RUN_ID: runId,
      ...extraEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, output: () => output, runId, runtime };
}

async function waitForReady(runtimeProcess) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const ready = runtimeProcess.output().match(/RELEASE_GATE_READY (\d+)/);
    if (ready) return Number(ready[1]);
    if (childExited(runtimeProcess.child)) {
      assert.fail(`release-gate server exited before readiness:\n${runtimeProcess.output()}`);
    }
    await sleep(50);
  }
  assert.fail(`release-gate server did not become ready:\n${runtimeProcess.output()}`);
}

async function waitForExit(runtimeProcess) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (childExited(runtimeProcess.child)) return runtimeProcess.child.exitCode;
    await sleep(50);
  }
  runtimeProcess.child.kill();
  assert.fail(`invalid release-gate server did not exit:\n${runtimeProcess.output()}`);
}

async function stopRuntime(runtimeProcess) {
  if (!runtimeProcess || childExited(runtimeProcess.child)) return;
  runtimeProcess.child.kill('SIGTERM');
  let deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !childExited(runtimeProcess.child)) {
    await sleep(50);
  }
  if (!childExited(runtimeProcess.child)) {
    runtimeProcess.child.kill('SIGKILL');
    deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !childExited(runtimeProcess.child)) {
      await sleep(50);
    }
  }
  if (!childExited(runtimeProcess.child)) {
    throw new Error(`release-gate server cleanup did not finish:\n${runtimeProcess.output()}`);
  }
}

async function removeRuntime(state) {
  await rm(state, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 100,
  });
}

async function request(port, route, {
  method = 'GET',
  headers = {},
  body,
  audit = null,
} = {}) {
  if (Array.isArray(audit)) audit.push({ method: String(method).toUpperCase(), route });
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  return { status: response.status, payload };
}

test('PROMPT #5865a resolves one immutable canonical runner independently of smoke autoapproval', async () => {
  const runtime = await makeRuntime('resolver');
  try {
    runtime.config.settings.smokeRunner.command = process.execPath;
    const resolved = resolveReleaseGateRunnerOverride({
      env: {
        ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
        ORBIT_RELEASE_GATE_RUN_ID: 'resolver-run',
        ORBIT_CONFIG_DIR: runtime.configDir,
      },
      config: runtime.config,
    });
    assert.equal(Object.isFrozen(resolved), true);
    assert.equal(Object.isFrozen(resolved.args), true);
    assert.equal(Object.isFrozen(resolved.identity), true);
    assert.equal(resolved.command, await realpath(process.execPath));
    assert.equal(resolved.scriptPath, await realpath(runtime.scriptPath));
    assert.deepEqual(resolved.args, [await realpath(runtime.scriptPath)]);
    assert.equal(resolved.identity.args, resolved.args);
    assert.equal(resolved.runId, 'resolver-run');

    runtime.config.settings.smokeRunner.command = fixtureServer;
    runtime.config.settings.smokeRunner.args[0] = path.join(runtime.state, 'outside.mjs');
    assert.equal(resolved.command, await realpath(process.execPath));
    assert.deepEqual(resolved.args, [await realpath(runtime.scriptPath)]);

    assert.equal(resolveReleaseGateRunnerOverride({
      env: { ORBIT_CONFIG_DIR: runtime.configDir },
      config: runtime.config,
    }), null);

    const env = buildReleaseGateRunnerEnv(resolved, {
      SystemRoot: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32',
      TEMP: runtime.state,
      ELECTRON_RUN_AS_NODE: '1',
      HOME: 'must-not-cross',
      USERPROFILE: 'must-not-cross',
      ANTHROPIC_API_KEY: 'must-not-cross',
      ORBIT_SMOKE_TOKEN: 'must-not-cross',
      ORBIT_ARBITRARY_CANARY: 'must-not-cross',
    });
    assert.equal(Object.isFrozen(env), true);
    assert.equal(env.SystemRoot, 'C:\\Windows');
    assert.equal(env.PATH, 'C:\\Windows\\System32');
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(env.ORBIT_CONFIG_DIR, await realpath(runtime.configDir));
    assert.equal(env.ORBIT_RELEASE_GATE_RUN_ID, 'resolver-run');
    assert.equal(env.HOME, undefined);
    assert.equal(env.USERPROFILE, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ORBIT_SMOKE_TOKEN, undefined);
    assert.equal(env.ORBIT_ARBITRARY_CANARY, undefined);
  } finally {
    await removeRuntime(runtime.state);
  }
});

test('PROMPT #5902 mutable command seam is explicit, config-local, and preserves canonical authorization', async () => {
  const runtime = await makeRuntime('mutable-command');
  try {
    const commandAlias = path.join(runtime.configDir, 'mutable-electron.exe');
    await symlink(process.execPath, commandAlias, 'file');
    runtime.config.settings.smokeRunner.command = commandAlias;
    const resolved = resolveReleaseGateRunnerOverride({
      env: {
        ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
        ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST: '1',
        ORBIT_CONFIG_DIR: runtime.configDir,
      },
      config: runtime.config,
    });
    assert.equal(resolved.command, path.resolve(commandAlias));
    assert.equal(resolved.identity.command, path.resolve(commandAlias));

    assert.throws(
      () => resolveReleaseGateRunnerOverride({
        env: {
          ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
          ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST: 'invalid',
          ORBIT_CONFIG_DIR: runtime.configDir,
        },
        config: runtime.config,
      }),
      /ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST must equal 1 when set/,
    );

    const outsideAlias = path.join(runtime.state, 'outside-electron.exe');
    await symlink(process.execPath, outsideAlias, 'file');
    runtime.config.settings.smokeRunner.command = outsideAlias;
    assert.throws(
      () => resolveReleaseGateRunnerOverride({
        env: {
          ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
          ORBIT_RELEASE_GATE_MUTABLE_COMMAND_TEST: '1',
          ORBIT_CONFIG_DIR: runtime.configDir,
        },
        config: runtime.config,
      }),
      /mutable test runner command must be strictly inside ORBIT_CONFIG_DIR/,
    );
  } finally {
    await removeRuntime(runtime.state);
  }
});

test('PROMPT #5865a runner-only startup has no HTTP diagnostic or smoke mutation authority', async () => {
  const runtime = await makeRuntime('valid');
  let runtimeProcess;
  let primaryError;
  let cleanupError;
  try {
    runtimeProcess = startRuntime(runtime);
    const port = await waitForReady(runtimeProcess);

    const removedDiagnostic = await request(port, '/api/internal/release-gate/runner');
    assert.equal(removedDiagnostic.status, 404);

    const mutationRoutes = [
      ['/api/smoke/runtime-paths', 'GET', null],
      ['/api/smoke/auto-approve', 'POST', { ids: [] }],
      ['/api/smoke/reconcile-push', 'POST', {}],
      ['/api/smoke/reconcile-verdict', 'POST', {}],
      ['/api/smoke/recover-dead-process', 'POST', { queueRowId: 1 }],
      ['/api/smoke/retry/1', 'POST', {}],
    ];
    for (const [route, method, body] of mutationRoutes) {
      const result = await request(port, route, {
        method,
        body,
      });
      assert.equal(result.status, 404, `${method} ${route}: ${JSON.stringify(result.payload)}`);
    }

    assert.doesNotMatch(runtimeProcess.output(), /spawned claude|spawning claude-code|claude auth|oauth/i);
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      await stopRuntime(runtimeProcess);
      await removeRuntime(runtime.state);
    } catch (error) {
      cleanupError = error;
    }
  }
  if (primaryError) {
    if (cleanupError) primaryError.message += `\nSecondary cleanup failure: ${cleanupError.message}`;
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
});

test('PROMPT #5865a every invalid requested override fails before readiness without provider fallback', async (t) => {
  const cases = [
    {
      name: 'missing script',
      expected: /runner script does not exist/,
      mutate: (config, paths) => {
        config.settings.smokeRunner.args = [path.join(paths.configDir, 'missing.mjs')];
        return config;
      },
    },
    {
      name: 'outside-config script',
      expected: /runner script must be strictly inside ORBIT_CONFIG_DIR/,
      prepare: async (paths) => {
        const outside = path.join(paths.state, 'outside.mjs');
        await writeFile(outside, 'throw new Error("must not run");\n');
      },
      mutate: (config, paths) => {
        config.settings.smokeRunner.args = [path.join(paths.state, 'outside.mjs')];
        return config;
      },
    },
    {
      name: 'wrong executable',
      expected: /runner command must equal process\.execPath/,
      mutate: (config) => {
        config.settings.smokeRunner.command = fixtureServer;
        return config;
      },
    },
    {
      name: 'extra configured argument',
      expected: /runner args must contain exactly one script path/,
      mutate: (config, paths) => {
        config.settings.smokeRunner.args = [paths.scriptPath, '--unexpected'];
        return config;
      },
    },
    {
      name: 'junction escape',
      expected: /runner script must be strictly inside ORBIT_CONFIG_DIR/,
      prepare: async (paths) => {
        const outsideDir = path.join(paths.state, 'junction-target');
        await mkdir(outsideDir, { recursive: true });
        await writeFile(path.join(outsideDir, 'escaped.mjs'), 'throw new Error("must not run");\n');
        await symlink(outsideDir, path.join(paths.configDir, 'linked-outside'), 'junction');
      },
      mutate: (config, paths) => {
        config.settings.smokeRunner.args = [path.join(paths.configDir, 'linked-outside', 'escaped.mjs')];
        return config;
      },
    },
    {
      name: 'malformed gate value',
      expected: /ORBIT_RELEASE_GATE_RUNNER_OVERRIDE must equal 1 when set/,
      env: { ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: 'yes' },
      mutate: (config) => config,
    },
    {
      name: 'disabled config with normalization-shaped top-level fallback',
      expected: /settings\.smokeRunner\.enabled must be true/,
      mutate: (config) => {
        config.settings.smokeRunner.enabled = false;
        config.smokeRunner = {
          enabled: true,
          command: process.execPath,
          args: config.settings.smokeRunner.args,
        };
        return config;
      },
    },
  ];

  for (const invalidCase of cases) {
    await t.test(invalidCase.name, async () => {
      const runtime = await makeRuntime(
        invalidCase.name.replaceAll(' ', '-'),
        invalidCase.mutate,
      );
      let runtimeProcess;
      let primaryError;
      let cleanupError;
      try {
        await invalidCase.prepare?.(runtime);
        // Rewrite after prepare in case the invalid variant needs an outside file.
        await writeFile(runtime.configPath, JSON.stringify(runtime.config, null, 2));
        runtimeProcess = startRuntime(runtime, { env: invalidCase.env });
        const exitCode = await waitForExit(runtimeProcess);
        assert.notEqual(exitCode, 0);
        assert.doesNotMatch(runtimeProcess.output(), /RELEASE_GATE_READY/);
        assert.match(runtimeProcess.output(), invalidCase.expected);
        assert.doesNotMatch(runtimeProcess.output(), /spawned claude|spawning claude-code|claude auth|oauth/i);
      } catch (error) {
        primaryError = error;
      } finally {
        try {
          await stopRuntime(runtimeProcess);
          await removeRuntime(runtime.state);
        } catch (error) {
          cleanupError = error;
        }
      }
      if (primaryError) {
        if (cleanupError) primaryError.message += `\nSecondary cleanup failure: ${cleanupError.message}`;
        throw primaryError;
      }
      if (cleanupError) throw cleanupError;
    });
  }
});

test('PROMPT #5865a validation errors name conditions without echoing credential values', async () => {
  const secret = 'credential-value-must-not-appear';
  assert.throws(
    () => resolveReleaseGateRunnerOverride({
      env: {
        ORBIT_RELEASE_GATE_RUNNER_OVERRIDE: '1',
        ORBIT_CONFIG_DIR: secret,
        ORBIT_SMOKE_TOKEN: secret,
      },
      config: {
        settings: {
          smokeRunner: {
            enabled: true,
            command: process.execPath,
            args: [secret],
          },
        },
      },
    }),
    (error) => {
      assert.equal(error instanceof ReleaseGateRunnerConfigurationError, true);
      assert.match(error.message, /ORBIT_CONFIG_DIR does not exist/);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return true;
    },
  );
});

test('PROMPT #5865a central synthetic lane precedes every provider-specific executor', async () => {
  const source = await readFile(path.join(root, 'src', 'server.js'), 'utf8');
  assert.equal((source.match(/resolveReleaseGateRunnerOverride\(/g) || []).length, 1);
  assert.doesNotMatch(source, /function _smokeRunnerOverride/);
  assert.doesNotMatch(source, /\/api\/internal\/release-gate\/runner/);
  assert.match(source, /Object\.defineProperty\(app, '_getReleaseGateRunnerDecision'/);
  assert.match(source, /value: releaseGateRunnerAccessor/);
  assert.match(source, /const _releaseGateSyntheticAgent = Boolean\(releaseGateRunner\) && _releaseGateEligibleAgentRow/);
  assert.match(source, /buildReleaseGateRunnerEnv\(releaseGateRunner, process\.env\)/);
  assert.match(source, /const smokeRunner = releaseGateRunner;/);
  assert.match(source, /const _ptySmokeRunner = releaseGateRunner;/);
  assert.match(source, /!_releaseGateSyntheticAgent && !_claudePretrustFailed && usePTYAgents/);
  assert.doesNotMatch(source, /ORBIT_SMOKE_AUTO_APPROVE[^]*smokeRunner\?\.enabled/);

  const lane = source.indexOf('const _releaseGateSyntheticAgent');
  assert.ok(lane > 0);
  for (const providerSideEffect of [
    'resolveClaudeCli()',
    'resolveAntigravityCli()',
    'antigravityHealthCheck()',
    'resolveCodexBinary()',
    'resolveGoogleApiKey()',
    'executeOllamaLocal(slug, row',
    'runApiExecutor({',
    "ensureAgentTrust('antigravity'",
    "ensureAgentTrust('codex'",
    "ensureAgentTrust('claude'",
  ]) {
    const sideEffect = source.indexOf(providerSideEffect, lane);
    assert.ok(sideEffect > lane, `${providerSideEffect} must remain after the central release-gate lane`);
  }
});

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  }).trim();
}

async function waitForTerminalRow(port, id, runtimeProcess, requestAudit = null, deadlineAt = null) {
  const terminal = new Set(['completed', 'partial', 'failed', 'evidence_incomplete', 'launch_failed', 'failed_setup']);
  const persistedDeadline = Date.parse(String(deadlineAt || ''));
  const deadline = Number.isFinite(persistedDeadline) ? persistedDeadline + 2_000 : Date.now() + 30_000;
  let row = null;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await request(port, `/api/queue/item/${id}`, { audit: requestAudit });
    } catch (error) {
      if (childExited(runtimeProcess.child)) {
        assert.fail(`release-gate server exited while polling q${id}: ${error.message}\n${runtimeProcess.output()}`);
      }
      await sleep(100);
      continue;
    }
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    row = result.payload.item || result.payload.prompt || result.payload.row || result.payload.data || result.payload;
    if (terminal.has(String(row.status))) return row;
    if (childExited(runtimeProcess.child)) {
      assert.fail(`release-gate server exited while q${id} was ${row.status}:\n${runtimeProcess.output()}`);
    }
    await sleep(100);
  }
  const [observations, promptLog, completionLog] = await Promise.all([
    readFile(
      path.join(runtimeProcess.runtime.configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    ).catch(error => `<unavailable: ${error.code || error.message}>`),
    row?.log_path
      ? readFile(row.log_path, 'utf8').catch(error => `<unavailable: ${error.code || error.message}>`)
      : Promise.resolve('<no prompt log path>'),
    readFile(
      path.join(runtimeProcess.runtime.state, 'journey-project', 'COMPLETION_LOG.md'),
      'utf8',
    ).catch(error => `<unavailable: ${error.code || error.message}>`),
  ]);
  assert.fail(
    `q${id} did not reach a terminal state: ${JSON.stringify(row)}`
      + `\nchild observations:\n${observations}`
      + `\nprompt log:\n${promptLog}`
      + `\ncompletion log:\n${completionLog}`
      + `\nserver output:\n${runtimeProcess.output().slice(-8000)}`,
  );
}

async function waitForRegisteredRunningRow(port, id, runtimeProcess, requestAudit = null) {
  let deadline = Date.now() + 30_000;
  let row = null;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await request(port, `/api/queue/item/${id}`, { audit: requestAudit });
    } catch (error) {
      if (childExited(runtimeProcess.child)) {
        assert.fail(`release-gate server exited while polling registered running q${id}: ${error.message}\n${runtimeProcess.output()}`);
      }
      await sleep(100);
      continue;
    }
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    row = result.payload.item || result.payload.prompt || result.payload.row || result.payload.data || result.payload;
    const stageDeadlineMs = Date.parse(String(row.launch_stage_deadline_at || ''));
    if (Number.isFinite(stageDeadlineMs)) deadline = Math.max(deadline, stageDeadlineMs + 2_000);
    if (
      row.status === 'running'
      && row.launch_stage === 'registered_running'
      && Number(row.owner_pid) > 0
      && row.owner_session_id
    ) {
      return row;
    }
    if (childExited(runtimeProcess.child)) {
      assert.fail(`release-gate server exited while q${id} awaited registered running:\n${runtimeProcess.output()}`);
    }
    await sleep(100);
  }
  assert.fail(`q${id} did not reach registered running ownership: ${JSON.stringify(row)}`);
}

async function waitForFinalizingRow(port, id, runtimeProcess, requestAudit = null) {
  const deadline = Date.now() + 30_000;
  let row = null;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await request(port, `/api/queue/item/${id}`, { audit: requestAudit });
    } catch (error) {
      if (childExited(runtimeProcess.child)) {
        assert.fail(`release-gate server exited while polling finalizing q${id}: ${error.message}\n${runtimeProcess.output()}`);
      }
      await sleep(100);
      continue;
    }
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    row = result.payload.item || result.payload.prompt || result.payload.row || result.payload.data || result.payload;
    if (
      row.status === 'finalizing'
      && row.launch_state === 'finalizing'
      && row.owner_pid == null
      && row.owner_session_id == null
    ) {
      return row;
    }
    if (childExited(runtimeProcess.child)) {
      assert.fail(`release-gate server exited while q${id} was ${row.status}:\n${runtimeProcess.output()}`);
    }
    await sleep(100);
  }
  assert.fail(`q${id} did not reach truthful owner-cleared finalizing: ${JSON.stringify(row)}`);
}

async function waitForFinalizingReportEvidence(port, id, runtimeProcess, requestAudit = null) {
  const deadline = Date.now() + 30_000;
  let row = null;
  while (Date.now() < deadline) {
    const result = await request(port, `/api/queue/item/${id}`, { audit: requestAudit });
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    row = result.payload.item || result.payload.prompt || result.payload.row || result.payload.data || result.payload;
    if (
      row.status === 'finalizing'
      && row.launch_state === 'finalizing'
      && row.owner_pid == null
      && row.owner_session_id == null
      && /No repository changes were expected or produced\./.test(String(row.report_summary || ''))
    ) {
      return row;
    }
    if (childExited(runtimeProcess.child)) {
      assert.fail(`release-gate server exited while q${id} awaited finalizing report evidence:\n${runtimeProcess.output()}`);
    }
    await sleep(100);
  }
  assert.fail(`q${id} did not retain ownerless finalizing while report evidence settled: ${JSON.stringify(row)}`);
}

async function runProviderJourneyContract({ focusedRace = false } = {}) {
  const runtime = await makeRuntime(focusedRace ? 'zero-delay-race' : 'provider-agnostic-journeys');
  const projectRoot = path.join(runtime.state, 'journey-project');
  const poisonDir = path.join(runtime.state, 'provider-poison');
  const poisonMarker = path.join(runtime.state, 'PROVIDER_FALLTHROUGH.txt');
  let runtimeProcess;
  let primaryError;
  let cleanupError;
  try {
    await mkdir(projectRoot, { recursive: true });
    await mkdir(poisonDir, { recursive: true });
    await writeFile(path.join(projectRoot, 'README.md'), 'release-gate provider journeys\n');
    await writeFile(path.join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log — Release Gate Journeys\n');
    git(projectRoot, 'init');
    git(projectRoot, 'config', 'user.email', 'release-gate@example.invalid');
    git(projectRoot, 'config', 'user.name', 'Orbit Release Gate');
    git(projectRoot, 'add', '.');
    git(projectRoot, 'commit', '-m', 'fixture baseline');

    for (const executable of ['claude', 'codex', 'agy', 'gemini', 'aider']) {
      await writeFile(
        path.join(poisonDir, `${executable}.cmd`),
        `@echo ${executable}>>"${poisonMarker}"\r\n@exit /b 91\r\n`,
      );
    }
    await copyFile(
      path.join(root, 'tests', 'fixtures', 'release-gate-stub-agent.mjs'),
      runtime.scriptPath,
    );

    runtime.config.settings = {
      ...runtime.config.settings,
      requireQueueApproval: true,
      promptReview: { enabled: false },
      usePTYAgents: false,
      maxParallelSessions: 1,
      maxGlobalParallelSessions: 1,
      claudePath: path.join(poisonDir, 'claude.cmd'),
      googleCliRunner: 'antigravity',
      parallelMode: 'shared',
    };
    runtime.config.modelTiers = {
      medium: { model: 'claude-sonnet-4-6', provider: 'anthropic', authMode: 'subscription' },
    };
    runtime.config.projects = {
      gate: {
        path: projectRoot,
        completion_log: 'COMPLETION_LOG.md',
        autoExecute: true,
        gitPublish: { mode: 'commit-only' },
        settings: { worktree: { isolation: 'disabled' } },
      },
    };
    await writeFile(runtime.configPath, JSON.stringify(runtime.config, null, 2));

    const poisonPort = 9;
    runtimeProcess = startRuntime(runtime, {
      runId: focusedRace ? 'zero-delay-no-change' : 'provider-agnostic-four',
      env: {
        PATH: `${poisonDir};${process.env.PATH || ''}`,
        ORBIT_MEMTRACE_PREFLIGHT_DISABLED: 'true',
        ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
        ANTHROPIC_API_KEY: 'provider-secret-must-not-cross',
        OPENAI_API_KEY: 'provider-secret-must-not-cross',
        GOOGLE_API_KEY: 'provider-secret-must-not-cross',
        DEEPSEEK_API_KEY: 'provider-secret-must-not-cross',
        ORBIT_SMOKE_TOKEN: 'smoke-secret-must-not-cross',
        ORBIT_UNRELATED_CANARY: 'arbitrary-orbit-value-must-not-cross',
        RELEASE_GATE_ARBITRARY_CANARY: 'arbitrary-canary-must-not-cross',
        CLAUDE_CONFIG_DIR: path.join(runtime.state, 'claude-auth-poison'),
        CODEX_HOME: path.join(runtime.state, 'codex-auth-poison'),
        GEMINI_CONFIG_DIR: path.join(runtime.state, 'gemini-auth-poison'),
        ORBIT_CUSTOM_API_BASE_URL: `http://127.0.0.1:${poisonPort}`,
      },
    });
    const port = await waitForReady(runtimeProcess);

    const journeys = focusedRace
      ? [{
          label: 'zero-delay-no-change',
          number: 101,
          model: 'claude-sonnet-4-6',
          variant: 'expected-no-commit',
          expectedOutcome: 'none',
          file: null,
        }]
      : [
          { label: 'claude', number: 101, model: 'claude-sonnet-4-6', variant: 'plain', file: 'runs/provider-claude.txt' },
          { label: 'alternate-cli', number: 102, model: 'gemini-2.5-pro', variant: 'plain', file: 'runs/provider-alternate-cli.txt' },
          { label: 'api-executor', number: 103, model: 'deepseek-chat', variant: 'plain', file: 'runs/provider-api-executor.txt' },
          { label: 'malformed-unknown', number: 104, model: 'unknown-provider/not-a-model', variant: 'plain', file: 'runs/provider-malformed-unknown.txt' },
        ];
    const rows = [];
    for (const journey of journeys) {
      const requestAudit = [];
      const queuedContent = `[Orbit] Prompt #${journey.number} — ${journey.label}\n`
        + 'complexity: medium\n'
        + (journey.expectedOutcome ? `expected_outcome: ${journey.expectedOutcome}\n` : '')
        + `STUB_VARIANT: ${journey.variant}\n`
        + (journey.file ? `STUB_FILE: ${journey.file}\n` : '');
      const queued = await request(port, '/prompt/gate', {
        method: 'POST',
        audit: requestAudit,
        body: {
          content: queuedContent,
          complexity: 'medium',
          model: journey.model,
          ...(journey.expectedOutcome ? { expected_outcome: journey.expectedOutcome } : {}),
          source: 'release-gate',
          metadata: {
            smokeTest: true,
            smokeRunId: 'must-be-discarded',
            smokeQueuedAtMs: Date.now(),
          },
        },
      });
      assert.equal(queued.status, 200, `${journey.label}: ${JSON.stringify(queued.payload)}`);
      const id = Number(queued.payload.id || queued.payload.queueId || queued.payload.promptId);
      assert.ok(id > 0, `${journey.label}: queue id missing`);
      const assignedNumber = String(queued.payload.assignedNumber || queued.payload.promptNumber || journey.number);
      const beforeEdit = await request(port, `/queue/gate/${id}/content`, { audit: requestAudit });
      assert.equal(beforeEdit.status, 200, `${journey.label}: ${JSON.stringify(beforeEdit.payload)}`);
      const canonicalContent = `${beforeEdit.payload.content}\n**Queue Row ID:** q${id}\n`;
      const edited = await request(port, `/queue/gate/${id}`, {
        method: 'PATCH',
        audit: requestAudit,
        body: { content: canonicalContent,
          expected_content_hash: createHash('sha256').update(beforeEdit.payload.content).digest('hex') },
      });
      assert.equal(edited.status, 200, `${journey.label}: ${JSON.stringify(edited.payload)}`);
      const approved = await request(port, `/queue/gate/${id}/approve`, {
        method: 'POST',
        audit: requestAudit,
        headers: {
          'x-orbit-review-observed-at': new Date(Date.now() - 60_000).toISOString(),
        },
      });
      assert.equal(approved.status, 200, `${journey.label}: ${JSON.stringify(approved.payload)}`);
      if (!focusedRace) {
        await waitForRegisteredRunningRow(port, id, runtimeProcess, requestAudit);
      }
      let row = await waitForFinalizingRow(port, id, runtimeProcess, requestAudit);
      let finalizingDeadlineMs = null;
      if (!focusedRace) {
        const observationsAtHandoff = (await readFile(
          path.join(runtime.configDir, 'release-gate-child-observations.ndjson'),
          'utf8',
        )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
        const exactChild = observationsAtHandoff.filter(item => String(item.number) === assignedNumber);
        assert.equal(exactChild.length, 1, `${journey.label}: exact child identity missing at finalizing handoff`);
        assert.throws(
          () => process.kill(Number(exactChild[0].pid), 0),
          `${journey.label}: finalizing must follow exact child exit`,
        );
        const promptLogAtHandoff = await readFile(row.log_path, 'utf8');
        assert.match(promptLogAtHandoff, /<completion_report>/);
        assert.match(promptLogAtHandoff, new RegExp(`FILES: ${journey.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        assert.equal(row.verdict, null, `${journey.label}: coordinator verdict must still be unresolved`);
        assert.equal(Number(row.verdict_write_seq || 0), 0, `${journey.label}: no terminal writer may run before evidence settlement`);
        assert.equal(row.finalization_evaluated_at, null, `${journey.label}: coordinator must not claim an early evaluation`);
        const finalizingStartedMs = Date.parse(String(row.finalizing_started_at || ''));
        finalizingDeadlineMs = Date.parse(String(row.finalizing_deadline_at || ''));
        assert.ok(Number.isFinite(finalizingStartedMs), `${journey.label}: finalizing_started_at missing`);
        assert.ok(Number.isFinite(finalizingDeadlineMs), `${journey.label}: finalizing_deadline_at missing`);
        assert.ok(
          finalizingDeadlineMs - finalizingStartedMs >= 290_000,
          `${journey.label}: persisted finalization interval was unexpectedly shortened`,
        );
        assert.ok(
          finalizingDeadlineMs - Date.now() >= 240_000,
          `${journey.label}: test observed an already-stalled finalizing row`,
        );
        row = await waitForTerminalRow(
          port,
          id,
          runtimeProcess,
          requestAudit,
          row.finalizing_deadline_at,
        );
        assert.ok(
          Date.now() <= finalizingDeadlineMs + 2_000,
          `${journey.label}: terminal settlement missed the persisted finalization deadline`,
        );
      }
      if (focusedRace) {
        row = await waitForFinalizingReportEvidence(port, id, runtimeProcess, requestAudit);
      }
      const snapshotDiagnostic = row.status === 'completed' || !row.initial_snapshot_id
        ? ''
        : await readFile(
            path.join(
              runtime.configDir,
              'run-artifacts',
              'repository-snapshots',
              `${row.initial_snapshot_id}.json`,
            ),
            'utf8',
          ).catch(error => `<snapshot unavailable: ${error.code || error.message}>`);
      if (focusedRace) {
        assert.equal(row.status, 'finalizing', `${journey.label}: ${JSON.stringify(row)}`);
        assert.equal(row.launch_state, 'finalizing', `${journey.label}: ${JSON.stringify(row)}`);
        assert.equal(row.owner_pid, null, `${journey.label}: stale owner PID`);
        assert.equal(row.owner_session_id, null, `${journey.label}: stale owner session`);
        assert.equal(['running', 'launching', 'claimed'].includes(String(row.status)), false);
        assert.equal(['running', 'launching', 'claimed'].includes(String(row.launch_state)), false);
        assert.equal(row.report_status, 'Unchanged', `${journey.label}: Unchanged must remain a truthful non-terminal report status`);
        assert.match(String(row.report_summary || ''), /No repository changes were expected or produced\./);
        assert.equal(row.expected_outcome, 'none', `${journey.label}: ${JSON.stringify(row)}`);
        assert.ok(!row.reported_commit_hash || row.reported_commit_hash === 'none', `${journey.label}: ${JSON.stringify(row)}`);
      } else {
        assert.equal(
          row.status,
          'completed',
          `${journey.label}: ${JSON.stringify(row)}`
            + `\nsnapshot:\n${snapshotDiagnostic}`
            + `\n${runtimeProcess.output().slice(-12000)}`,
        );
        assert.equal(row.report_status, 'Shipped', `${journey.label}: ${JSON.stringify(row)}`);
        assert.match(String(row.report_summary || ''), /deterministic release gate plain/);
        assert.match(String(row.reported_commit_hash || ''), /^[0-9a-f]{40,64}$/i);
        assert.equal(row.owner_pid, null, `${journey.label}: terminal row retained owner PID`);
        assert.equal(row.owner_session_id, null, `${journey.label}: terminal row retained owner session`);
        assert.equal(Number(row.verdict_write_seq || 0), 1, `${journey.label}: expected one terminal verdict write`);
        assert.ok(row.finalization_evaluated_at, `${journey.label}: finalization evaluation timestamp missing`);
        assert.equal(
          row.finalization_evaluation_source,
          'completion-finalization-coordinator:process-exit-evidence-ready',
          `${journey.label}: commit-bearing evidence must settle through the canonical coordinator`,
        );
        git(projectRoot, 'merge-base', '--is-ancestor', row.reported_commit_hash, 'HEAD');
        const committedPaths = git(projectRoot, 'show', '--format=', '--name-only', row.reported_commit_hash)
          .split(/\r?\n/)
          .filter(Boolean);
        assert.deepEqual(committedPaths, [journey.file], `${journey.label}: commit attribution must name only its unique file`);
        assert.equal(await readFile(path.join(projectRoot, ...journey.file.split('/')), 'utf8'), `release-gate ${assignedNumber} attempt 1\n`);
      }
      assert.equal(Number(row.pre_approved || 0), 0, `${journey.label}: synthetic lane must use ordinary approval`);
      assert.doesNotMatch(String(row.metadata || ''), /smokeTest|smokeRunId|smokeQueuedAtMs/);
      const approvalRequests = requestAudit.filter(item => (
        item.method === 'POST' && item.route === `/queue/gate/${id}/approve`
      ));
      assert.equal(approvalRequests.length, 1, `${journey.label}: expected exactly one public approval request`);
      const editRequests = requestAudit.filter(item => (
        item.method === 'PATCH' && item.route === `/queue/gate/${id}`
      ));
      assert.equal(editRequests.length, 1, `${journey.label}: expected exactly one public pending-row identity edit`);
      const editIndex = requestAudit.indexOf(editRequests[0]);
      const approvalIndex = requestAudit.indexOf(approvalRequests[0]);
      assert.ok(editIndex >= 0 && editIndex < approvalIndex, `${journey.label}: queue identity edit must precede approval and launch`);
      assert.equal(
        requestAudit.slice(approvalIndex + 1).some(item => item.method === 'PATCH'),
        false,
        `${journey.label}: queue identity must not be edited after launch`,
      );
      const directCompletionRequests = requestAudit.filter(item => (
        item.method !== 'GET' && /(?:complete|completion|verdict|finaliz)/i.test(item.route)
      ));
      assert.deepEqual(directCompletionRequests, [], `${journey.label}: direct completion endpoint is forbidden`);
      const completionEvidence = readCompletionEvidence(runtime.configDir, id);
      assert.equal(completionEvidence.length, 1, `${journey.label}: expected one immutable completion record`);
      const [completionRecord] = completionEvidence;
      assert.equal(completionRecord.queue_row_id, id);
      assert.equal(completionRecord.prompt_number, assignedNumber);
      assert.equal(completionRecord.launch_attempt_id, row.launch_attempt_id);
      assert.equal(completionRecord.status, 'completed');
      assert.equal(completionRecord.source, 'canonical-finalization');
      if (focusedRace) {
        const report = '<completion_report>\n'
          + 'STATUS: Unchanged\n'
          + 'COMMIT: none\n'
          + 'SUMMARY: No repository changes were expected or produced.\n'
          + 'FILES: none\n'
          + 'NOTES: attempt 1\n'
          + '</completion_report>';
        const expectedStdout = JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: report }] },
        }) + '\n' + JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: report,
        }) + '\n';
        const promptLog = await readFile(row.log_path, 'utf8');
        const observedStdout = promptLog
          .split(/\r?\n/)
          .filter(line => /\[stdout\] /.test(line))
          .map(line => line.replace(/^.*?\[stdout\] /, ''))
          .join('\n') + '\n';
        assert.equal(observedStdout, expectedStdout, `${journey.label}: stdout must be byte-exact canonical JSONL`);
        assert.equal(completionRecord.commit_hash, 'none');
        assert.equal(completionRecord.summary, 'No repository changes were expected or produced.');
      } else {
        assert.equal(completionRecord.commit_hash, row.reported_commit_hash);
        assert.match(completionRecord.summary, /deterministic release gate plain/);
      }
      const projectedMarkdown = await readFile(path.join(projectRoot, 'COMPLETION_LOG.md'), 'utf8');
      assert.match(projectedMarkdown, /^# Completion Log — Release Gate Journeys\r?\n/);
      assert.doesNotMatch(
        projectedMarkdown,
        new RegExp(`(?:PROMPT\\s+#${assignedNumber}\\b|Queue Row ID:\\s*q${id}\\b)`, 'i'),
        `${journey.label}: tracked Markdown must not receive a live terminal completion entry`,
      );
      rows.push({ ...journey, assignedNumber, id, row, requestAudit });
    }

    const observations = (await readFile(
      path.join(runtime.configDir, 'release-gate-child-observations.ndjson'),
      'utf8',
    )).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    assert.equal(observations.length, journeys.length, JSON.stringify(observations));
    for (const journey of rows) {
      const matching = observations.filter(item => String(item.number) === journey.assignedNumber);
      assert.equal(matching.length, 1, `${journey.label}: ${JSON.stringify(observations)}`);
      const [observation] = matching;
      assert.equal(observation.runId, focusedRace ? 'zero-delay-no-change' : 'provider-agnostic-four');
      assert.equal(path.resolve(observation.argv[1]), path.resolve(runtime.scriptPath));
      assert.match(observation.argv[2], new RegExp(`Prompt #${journey.assignedNumber}\\b`));
      assert.match(observation.argv[2], new RegExp(`^\\*\\*Queue Row ID:\\*\\* q${journey.id}$`, 'm'));
      const envKeys = new Set(observation.envKeys.map(key => key.toUpperCase()));
      // Windows can synthesize USERPROFILE/HOMEDRIVE/HOMEPATH after CreateProcess.
      // The exact pre-spawn allowlist (including HOME/USERPROFILE exclusion) is
      // asserted against buildReleaseGateRunnerEnv above; this runtime boundary
      // proves provider credentials, auth homes, smoke authority, and canaries
      // did not cross into the child.
      for (const forbidden of [
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GOOGLE_API_KEY',
        'DEEPSEEK_API_KEY',
        'ORBIT_SMOKE_TOKEN',
        'ORBIT_UNRELATED_CANARY',
        'RELEASE_GATE_ARBITRARY_CANARY',
        'CLAUDE_CONFIG_DIR',
        'CODEX_HOME',
        'GEMINI_CONFIG_DIR',
      ]) {
        assert.equal(envKeys.has(forbidden), false, `${journey.label}: child inherited ${forbidden}`);
      }
      assert.equal(envKeys.has('ORBIT_CONFIG_DIR'), true);
      assert.equal(envKeys.has('ORBIT_RELEASE_GATE_RUN_ID'), true);
    }

    await assert.rejects(readFile(poisonMarker, 'utf8'), /ENOENT/);
    const output = runtimeProcess.output()
      + '\n'
      + await readFile(path.join(runtime.configDir, 'orbit.log'), 'utf8').catch(() => '');
    assert.doesNotMatch(output, /spawning claude-code|Codex spawned|Antigravity spawned|routing directly to Apollo|\[api-executor\]|\[agent-pretrust\]|\[local-provider\]|authentication failed/i);
    for (const { id, label } of rows) {
      const normalExitEntries = output.match(new RegExp(`\\[finalize-trace\\] q${id} event=finalizer-enter detail=finalizer=normal-exit`, 'g')) || [];
      assert.equal(normalExitEntries.length, 1, `${label}: expected one normal-exit finalizer`);
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      await stopRuntime(runtimeProcess);
      await removeRuntime(runtime.state);
    } catch (error) {
      cleanupError = error;
    }
  }
  if (primaryError) {
    if (cleanupError) primaryError.message += `\nSecondary cleanup failure: ${cleanupError.message}`;
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
}

test('PROMPT #5865a zero-delay no-change child preserves output and exits into truthful finalizing', {
  timeout: 120_000,
}, async () => {
  await runProviderJourneyContract({ focusedRace: true });
});

test('PROMPT #5865a four provider families use one poisoned non-PTY synthetic lane after ordinary approval', {
  timeout: 600_000,
}, async () => {
  await runProviderJourneyContract();
});
