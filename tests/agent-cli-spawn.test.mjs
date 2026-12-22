import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  QUEUE_SESSION_ENV_DENYLIST,
  buildAgentCliChildEnv,
  buildBenchmarkAgentEnv,
  buildClaudePrintArgs,
  buildAntigravityPrintArgs,
  buildCodexExecArgs,
  buildCodewhaleTuiArgs,
  buildCodewhaleExecArgs,
  buildOpenCodeArgs,
  buildWarmupAgentEnv,
  memtraceConditionFromConfig,
  prepareAgentCliSpawn,
  spawnAgentCli,
} from '../src/agent-cli-spawn.js';
import { openCodeAuthority } from '../src/harness-permissions.js';
import {
  assertNonContamination,
  snapshotNonContaminationState,
} from '../src/benchmark-agentic-spawn-harness.js';

// Benchmark children intentionally exclude Electron's run-as-Node switch.
const NODE_BIN = process.versions.electron ? 'node' : process.execPath;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'orbit-agent-cli-spawn-'));
}

function stubAgentArgs({ exitCode = 0, outputMetadata = false } = {}) {
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const out = process.argv[1];",
    "fs.writeFileSync(path.join(process.cwd(), 'stub-agent-ran.txt'), 'ok', 'utf8');",
    "const envKeys = Object.keys(process.env).filter(k => k.startsWith('ORBIT_')).sort();",
    "const payload = { cwd: process.cwd(), argv: process.argv.slice(2), envKeys };",
    outputMetadata
      ? "payload.promptNumber = 4470; payload.queueRowId = 8071;"
      : '',
    "fs.writeFileSync(out, JSON.stringify({ env: process.env, payload }), 'utf8');",
    "process.stdout.write(JSON.stringify(payload));",
    `process.exit(${Number(exitCode) || 0});`,
  ].join('');
  return ['-e', script];
}

test('queue mode preserves caller env while forcing non-interactive Git editors', () => {
  const env = {
    ORBIT_MANAGED: 'true',
    ORBIT_QUEUE_ROW_ID: 'q1',
    ANTHROPIC_API_KEY: 'not-filtered-in-queue-mode',
    PATH: 'C:\\bin',
  };
  const childEnv = buildAgentCliChildEnv({ mode: 'queue', env });
  assert.deepEqual(childEnv, {
    ...env,
    MEMTRACE_MCP_ATTACH_ONLY: '1',
    MEMTRACE_OWNER_ATTACH: '1',
    MEMTRACE_PRECOMMIT: 'off',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
  });
  assert.equal(env.GIT_EDITOR, undefined);
  assert.equal(env.GIT_SEQUENCE_EDITOR, undefined);
});

test('benchmark mode builds allowlisted env and strips queue/session markers', () => {
  const sourceEnv = {
    PATH: 'C:\\bin',
    PATHEXT: '.CPL',
    ComSpec: 'cmd',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    HOME: 'C:\\Users\\u',
    ORBIT_MANAGED: 'true',
    ORBIT_SESSION_ID: 's1',
    SECRET_THAT_SHOULD_NOT_COPY: 'secret',
    ANTHROPIC_API_KEY: 'anthropic-secret',
  };
  const env = buildBenchmarkAgentEnv({ ORBIT_PROJECT_ROOT: 'C:\\project', CUSTOM_ALLOWED: 'x' }, { sourceEnv });
  assert.equal(env.PATH, sourceEnv.PATH);
  assert.equal(env.APPDATA, sourceEnv.APPDATA);
  if (process.platform === 'win32') {
    assert.ok(env.PATHEXT.split(';').includes('.EXE'));
    assert.equal(env.ComSpec, join(process.env.SystemRoot, 'System32', 'cmd.exe'));
  }
  assert.equal(env.CUSTOM_ALLOWED, 'x');
  assert.equal(env.SECRET_THAT_SHOULD_NOT_COPY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  for (const key of QUEUE_SESSION_ENV_DENYLIST) {
    assert.equal(env[key], undefined, `${key} leaked into benchmark env`);
  }
});

test('warmup mode carries no managed queue or Memtrace environment', () => {
  const env = buildWarmupAgentEnv({}, {
    sourceEnv: {
      PATH: '/bin',
      USERPROFILE: '/home/tester',
      ORBIT_QUEUE_ROW_ID: 'q123',
      ORBIT_PROJECT_ROOT: '/project',
      MEMTRACE_WORKSPACE: '/memtrace',
      ANTHROPIC_API_KEY: 'secret',
    },
  });
  assert.deepEqual(env, { PATH: '/bin', USERPROFILE: '/home/tester' });
});

test('Antigravity print args (API-key login) keep their invocation shape', () => {
  assert.deepEqual(buildAntigravityPrintArgs({ cwd: '/scratch', prompt: 'hello', timeoutSeconds: 30, geminiLogin: 'api_key' }), [
    '--add-dir', '/scratch',
    '--dangerously-skip-permissions',
    '--print-timeout', '60s',
    '--print', 'hello',
  ]);
});

test('Antigravity print args insert --model without changing omitted-model output', () => {
  const baseline = buildAntigravityPrintArgs({ cwd: '/scratch', prompt: 'hello', timeoutSeconds: 30, geminiLogin: 'api_key' });
  assert.deepEqual(baseline, [
    '--add-dir', '/scratch',
    '--dangerously-skip-permissions',
    '--print-timeout', '60s',
    '--print', 'hello',
  ]);
  assert.deepEqual(buildAntigravityPrintArgs({
    cwd: '/scratch',
    prompt: 'hello',
    timeoutSeconds: 30,
    model: 'gemini-3.1-flash-lite',
    geminiLogin: 'api_key',
  }), [
    '--add-dir', '/scratch',
    '--dangerously-skip-permissions',
    '--print-timeout', '60s',
    '--model', 'gemini-3.1-flash-lite',
    '--print', 'hello',
  ]);
});

test('claude subscription/OAuth shape does not inject API-key auth env', () => {
  const args = buildClaudePrintArgs({ model: 'claude-sonnet-4-6', effort: 'medium' });
  const config = prepareAgentCliSpawn({
    runner: 'claude',
    mode: 'benchmark',
    command: NODE_BIN,
    args,
    cwd: process.cwd(),
    env: { ANTHROPIC_API_KEY: 'must-strip' },
  });

  assert.deepEqual(args.slice(0, 6), [
    '--print',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--dangerously-skip-permissions',
  ]);
  assert.equal(config.options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(config.args.includes('--model'), true);
  assert.equal(config.args.includes('claude-sonnet-4-6'), true);
});

test('CodeWhale TUI args are positional and never confuse never-ask with Full access', () => {
  const prompt = 'Reply with PTY_OK and stop.';
  const args = buildCodewhaleTuiArgs({
    cwd: 'C:\\work',
    prompt,
    model: 'deepseek-v4-flash',
    authorityArgs: ['--yolo'],
  });
  assert.deepEqual(args.slice(0, 10), [
    '--skip-onboarding',
    '--provider', 'deepseek',
    '--model', 'deepseek-v4-flash',
    '--telemetry', 'false',
    '--workspace', 'C:\\work',
    '--yolo',
  ]);
  assert.equal(args.at(-1), prompt);
  assert.equal(args.includes('exec'), false);
  assert.equal(args.includes('--print'), false);
  assert.equal(args.includes('-p'), false);
  assert.equal(args.includes('--approval-policy'), false);
});

test('CodeWhale autonomous headless args use exec --auto', () => {
  const args = buildCodewhaleExecArgs({ cwd: 'C:\\work', model: 'deepseek-v4-pro', prompt: 'fix it' });
  const execIndex = args.indexOf('exec');
  for (const flag of ['--workspace', '--provider', '--model', '--telemetry']) {
    assert.ok(args.indexOf(flag) >= 0 && args.indexOf(flag) < execIndex, `${flag} must precede exec`);
  }
  for (const flag of ['--auto', '--output-format']) {
    assert.ok(args.indexOf(flag) > execIndex, `${flag} must follow exec`);
  }
  assert.equal(args.at(-1), 'fix it');
});

test('CodeWhale TUI does not elevate authority unless the selected posture requests it', () => {
  const args = buildCodewhaleTuiArgs({ cwd: 'C:\\work', prompt: 'inspect only' });
  assert.equal(args.includes('--yolo'), false);
});

test('CodeWhale TUI args require a workspace', () => {
  assert.throws(() => buildCodewhaleTuiArgs({ prompt: 'x' }), /cwd is required/);
});

test('queued interactive OpenCode launch has a final --prompt value rather than a project positional', () => {
  const prompt = 'Read the complete task prompt and execute it.';
  const authority = openCodeAuthority({ posture: 'full-access', boundary: 'workspace-only', interactive: true });
  const args = buildOpenCodeArgs({
    prompt,
    model: 'opencode-go/deepseek-v4.1-flash',
    authorityArgs: authority.args,
    interactive: true,
  });
  assert.deepEqual(args, [
    '--auto', '--agent', 'build', '--model', 'opencode-go/deepseek-v4.1-flash', '--prompt', prompt,
  ]);
  assert.deepEqual(args.slice(-2), ['--prompt', prompt]);
  assert.equal(args.includes('run'), false);

  const headless = openCodeAuthority({ posture: 'full-access', boundary: 'workspace-only', interactive: false });
  assert.deepEqual(buildOpenCodeArgs({ prompt, authorityArgs: headless.args, interactive: false }), [
    'run', '--auto', '--agent', 'build', prompt,
  ]);
});

test('codex exec delivers prompt positionally and never via stdin', () => {
  const prompt = 'implement dd5e4442 regression guard';
  const args = buildCodexExecArgs({
    codexCwd: 'C:\\worktree',
    reasoningEffort: 'high',
    model: 'gpt-5.5',
    prompt,
  });
  const config = prepareAgentCliSpawn({
    runner: 'codex',
    mode: 'benchmark',
    command: NODE_BIN,
    args,
    cwd: process.cwd(),
  });

  assert.equal(config.args.includes('--ephemeral'), true);
  assert.equal(config.args.at(-1), prompt);
  assert.equal(config.stdinPrompt, null);
  assert.equal(config.options.stdio, 'pipe');
});

test('codex memtrace-off args remain valid for an HTTP Orbit MCP entry', () => {
  const args = buildCodexExecArgs({
    codexCwd: 'C:\\worktree',
    prompt: 'hello',
    memtraceCondition: 'off',
  });
  assert.equal(args.includes('mcp_servers.memtrace.enabled=false'), true);
  assert.equal(args.includes('mcp_servers.orbit.enabled=false'), true);
  assert.equal(args.some(arg => String(arg).includes('mcp_servers.orbit.env.')), false);
});

test('Orbit master switch controls queued Codex Memtrace MCP startup', () => {
  assert.equal(memtraceConditionFromConfig({ memtrace: { enabled: true } }), 'on');
  assert.equal(memtraceConditionFromConfig({ memtrace: { enabled: false } }), 'off');
  assert.equal(memtraceConditionFromConfig({}), 'off');
  const queueSpawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(queueSpawnSource, /memtraceCondition:\s*memtraceConditionFromConfig\(config\)/);
  assert.match(queueSpawnSource, /disableOrbitMcpWithMemtrace:\s*false/);
  const args = buildCodexExecArgs({
    codexCwd: 'C:\\worktree',
    memtraceCondition: 'off',
    disableOrbitMcpWithMemtrace: false,
  });
  assert.equal(args.includes('mcp_servers.memtrace.enabled=false'), true);
  assert.equal(args.includes('mcp_servers.orbit.enabled=false'), false);
});

test('Orbit updater targets the same managed Memtrace package Electron launches', () => {
  const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(electronSource, /ORBIT_MEMTRACE_UPDATE_PREFIX\s*=\s*_getMemtraceLocalInstallDir\(\)/);
});

test('stub-agent benchmark spawn harness asserts non-contamination', async () => {
  const dir = makeTempDir();
  const completionLogPath = join(dir, 'COMPLETION_LOG.md');
  const completionArchivePath = join(dir, 'COMPLETION_LOG.archive.md');
  const orchestratorPath = join(dir, 'ORCHESTRATOR.md');
  const capturePath = join(dir, 'capture.json');
  let queueRows = 10;

  writeFileSync(completionLogPath, 'completion log bytes', 'utf8');
  writeFileSync(completionArchivePath, 'archive bytes', 'utf8');
  writeFileSync(orchestratorPath, 'orchestrator bytes', 'utf8');

  try {
    const before = snapshotNonContaminationState({
      getQueueRowCount: () => queueRows,
      completionLogPath,
      completionArchivePath,
      orchestratorPath,
    });
    const spawnConfig = prepareAgentCliSpawn({
      runner: 'codex',
      mode: 'benchmark',
      command: NODE_BIN,
      args: [...stubAgentArgs(), capturePath],
      cwd: dir,
      env: {
        ORBIT_MANAGED: 'true',
        ORBIT_QUEUE_ROW_ID: '8071',
        ORBIT_SESSION_ID: 's1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const child = spawnAgentCli(spawnConfig);
    const stdout = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exit, 0);

    const captured = JSON.parse(String(readFileSync(capturePath, 'utf8')));
    const output = Buffer.concat(stdout).toString('utf8');
    const after = snapshotNonContaminationState({
      getQueueRowCount: () => queueRows,
      completionLogPath,
      completionArchivePath,
      orchestratorPath,
    });

    assertNonContamination({
      before,
      after,
      allowedQueueRowDelta: 0,
      childOutput: output,
      childEnv: captured.env,
      expectedCwd: dir,
      actualCwd: captured.payload.cwd,
      denylist: QUEUE_SESSION_ENV_DENYLIST,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-contamination harness rejects prompt metadata in child output', () => {
  const snapshot = {
    queueRows: 1,
    completionLog: Buffer.from('a'),
    completionArchive: Buffer.from('b'),
    orchestrator: null,
  };
  assert.throws(
    () => assertNonContamination({
      before: snapshot,
      after: snapshot,
      childOutput: '{"promptNumber":4470}',
    }),
    /promptNumber\/queueRowId/,
  );
});
