import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';

import {
  EXECUTION_BOUNDARIES,
  PERMISSION_POSTURES,
  adapterAuthority,
  authorityDiagnostics,
  autonomousAuthorityFailure,
  buildOpenCodePermission,
  codewhaleAuthority,
  grokAuthority,
  mergeOpenCodeRuntimePermission,
  openCodeAuthority,
  museAuthority,
  resolveHarnessAuthority,
} from '../src/harness-permissions.js';
import {
  detectOpenCode,
  detectMuseCli,
  probeOpenCodeAuth,
  runNativeHarnessCanary,
  runNativeHarnessCanaryAsync,
  writeManagedOpenCodeConfig,
} from '../src/native-harness-runners.js';
import {
  buildCodewhaleExecArgs,
  buildCodewhaleTuiArgs,
  buildGrokArgs,
  buildMuseArgs,
  buildOpenCodeArgs,
  normalizeOpenCodeModel,
} from '../src/agent-cli-spawn.js';
import { writeManagedCodewhaleConfig } from '../src/codewhale-runner.js';
import { CODING_RUNNER_REGISTRY } from '../src/coding-runner-registry.js';
import { preflightNativeHarnessBeforeSlot, preflightNativeHarnessBeforeSlotAsync } from '../src/runner-permission-preflight.js';
import { createNativeHarnessPreflightCoordinator } from '../src/spawn/spawn-claude-code.js';
import { migrateAgentHarnessPermissions } from '../src/config.js';
import { sanitizeGitEnv } from './helpers/git.mjs';

test('permission model is independent from provider/model and defaults new installs to Ask', () => {
  const authority = resolveHarnessAuthority({
    config: { modelTiers: { high: { provider: 'xai', model: 'grok-4.6' } } },
    projectSlug: 'orbit',
    runner: 'grok',
  });
  assert.equal(authority.requestedPosture, PERMISSION_POSTURES.ASK);
  assert.equal(authority.executionBoundary, EXECUTION_BOUNDARIES.WORKSPACE_ONLY);
});

test('one-time permission migration gives existing installs explicit Full access while fresh installs remain Ask', () => {
  const existing = { settings: {} };
  assert.equal(migrateAgentHarnessPermissions(existing, { freshInstall: false }), true);
  for (const runner of ['codewhale', 'grok', 'muse', 'opencode']) {
    assert.equal(existing.settings.agentHarnesses[runner].permissionPosture, 'full-access');
    assert.equal(existing.settings.agentHarnesses[runner].executionBoundary, 'workspace-only');
  }
  assert.equal(migrateAgentHarnessPermissions(existing, { freshInstall: false }), false);

  const fresh = {};
  migrateAgentHarnessPermissions(fresh, { freshInstall: true });
  for (const runner of ['codewhale', 'grok', 'muse', 'opencode']) {
    assert.equal(fresh.settings.agentHarnesses[runner].permissionPosture, 'ask');
  }

  const explicit = { settings: { agentHarnesses: { opencode: {
    permissionPosture: 'auto-review', executionBoundary: 'unrestricted-host',
  } } } };
  migrateAgentHarnessPermissions(explicit, { freshInstall: false });
  assert.equal(explicit.settings.agentHarnesses.opencode.permissionPosture, 'auto-review');
  assert.equal(explicit.settings.agentHarnesses.opencode.executionBoundary, 'unrestricted-host');
});

test('project Agent Harness authority overrides global authority explicitly', () => {
  const authority = resolveHarnessAuthority({
    config: {
      settings: { agentHarnesses: { grok: { permissionPosture: 'ask' } } },
      projects: { orbit: { settings: { agentHarnesses: { grok: {
        permissionPosture: 'full-access', executionBoundary: 'unrestricted-host',
      } } } } },
    },
    projectSlug: 'orbit', runner: 'grok',
  });
  assert.equal(authority.requestedPosture, PERMISSION_POSTURES.FULL_ACCESS);
  assert.equal(authority.executionBoundary, EXECUTION_BOUNDARIES.UNRESTRICTED_HOST);
});

test('CodeWhale never is not Full Access and interactive Full Access uses native bypass', () => {
  const authority = codewhaleAuthority({ posture: 'full-access', boundary: 'workspace-only', interactive: true });
  assert.deepEqual(authority.args, ['--yolo']);
  assert.equal(authority.runtimePosture, 'bypass');
  assert.notEqual(authority.approvalPolicy, 'never');
  assert.equal(authority.allowShell, true);
});

test('CodeWhale headless automation uses exec --auto and explicit boundary', () => {
  const authority = codewhaleAuthority({ posture: 'full-access', boundary: 'unrestricted-host' });
  const args = buildCodewhaleExecArgs({ cwd: 'C:\\work', prompt: 'change it', authorityArgs: authority.args });
  const execIndex = args.indexOf('exec');
  for (const flag of ['--workspace', '--provider', '--model', '--telemetry']) assert.ok(args.indexOf(flag) < execIndex);
  assert.ok(args.indexOf('--auto') > execIndex);
  assert.ok(args.indexOf('--output-format') > execIndex);
  assert.equal(authority.sandboxMode, 'danger-full-access');
  assert.equal(args.at(-1), 'change it');
});

test('CodeWhale allow_shell omitted false and true remain distinguishable', () => {
  assert.equal(codewhaleAuthority({ posture: 'ask' }).allowShell, true);
  assert.throws(() => writeManagedCodewhaleConfig({ home: '', allowShell: true }), /HOME/);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cw-managed-'));
  try {
    const omitted = writeManagedCodewhaleConfig({ home: dir });
    assert.match(readFileSync(omitted.managedConfigPath, 'utf8'), /allow_shell = true/);
    const paths = writeManagedCodewhaleConfig({ home: dir, allowShell: false });
    assert.match(readFileSync(paths.managedConfigPath, 'utf8'), /allow_shell = false/);
    const enabled = writeManagedCodewhaleConfig({ home: dir, allowShell: true });
    assert.match(readFileSync(enabled.managedConfigPath, 'utf8'), /allow_shell = true/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('managed CodeWhale config rejects never and records sandbox requirements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cw-policy-'));
  try {
    assert.throws(() => writeManagedCodewhaleConfig({ home: dir, approvalPolicy: 'never' }), /cannot represent autonomous/);
    const result = writeManagedCodewhaleConfig({ home: dir, sandboxMode: 'workspace-write' });
    assert.match(readFileSync(result.requirementsPath, 'utf8'), /workspace-write/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CodeWhale MCP config uses the shared stdio bridge and preserves operator servers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cw-mcp-'));
  try {
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({
      timeouts: { connect_timeout: 3, execute_timeout: 4, read_timeout: 5 },
      servers: { operator: { command: 'operator-mcp', args: ['--keep'], env: { KEEP: '1' } } },
    }));
    const result = writeManagedCodewhaleConfig({ home: dir, orbitPort: 4861, projectSlug: 'fixture', queueRowId: 6449 });
    const config = JSON.parse(readFileSync(result.mcpConfigPath, 'utf8'));
    assert.deepEqual(config.servers.operator, { command: 'operator-mcp', args: ['--keep'], env: { KEEP: '1' } });
    assert.equal(config.servers.orbit.command, result.orbitEntry.command);
    assert.match(config.servers.orbit.args[0], /codex-mcp-bridge\.cjs$/);
    assert.equal(config.servers.orbit.env.ORBIT_PORT, '4861');
    assert.equal(config.servers.orbit.env.ORBIT_PROJECT, 'fixture');
    assert.equal(config.servers.orbit.env.ORBIT_QUEUE_ROW_ID, '6449');
    assert.deepEqual(config.timeouts, { connect_timeout: 3, execute_timeout: 4, read_timeout: 5 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CodeWhale interactive args no longer inject approval_policy=never', () => {
  const authority = codewhaleAuthority({ posture: 'full-access', interactive: true });
  const args = buildCodewhaleTuiArgs({ cwd: 'C:\\work', prompt: 'x', authorityArgs: authority.args });
  assert.equal(args.includes('--yolo'), true);
  assert.equal(args.includes('--approval-policy'), false);
  assert.equal(args.includes('never'), false);
});

test('Grok Full access maps canonically to --always-approve with explicit sandbox', () => {
  const authority = grokAuthority({ posture: 'full-access', boundary: 'workspace-only' });
  const args = buildGrokArgs({ prompt: 'fix', authorityArgs: authority.args });
  assert.equal(args.includes('--always-approve'), true);
  assert.deepEqual(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2), ['--sandbox', 'workspace']);
  assert.equal(args.at(-2), '-p');
  assert.equal(args.at(-1), 'fix');
  const auto = grokAuthority({ posture: 'auto-review', boundary: 'unrestricted-host' });
  assert.deepEqual(auto.args.slice(auto.args.indexOf('--permission-mode'), auto.args.indexOf('--permission-mode') + 2), ['--permission-mode', 'auto']);
  assert.deepEqual(auto.args.slice(auto.args.indexOf('--sandbox'), auto.args.indexOf('--sandbox') + 2), ['--sandbox', 'off']);
});

test('queued interactive OpenCode launch uses --prompt while headless run stays positional', () => {
  const interactive = openCodeAuthority({ posture: 'full-access', interactive: true });
  const headless = openCodeAuthority({ posture: 'full-access', interactive: false });
  const interactiveArgs = buildOpenCodeArgs({
    prompt: 'queued interactive prompt', model: 'opencode-go/deepseek-v4.1-flash',
    authorityArgs: interactive.args, interactive: true,
  });
  const headlessArgs = buildOpenCodeArgs({ prompt: 'x', authorityArgs: headless.args, interactive: false });
  assert.deepEqual(interactiveArgs, [
    '--auto', '--agent', 'build', '--model', 'opencode-go/deepseek-v4.1-flash',
    '--prompt', 'queued interactive prompt',
  ]);
  assert.equal(interactiveArgs.at(-2), '--prompt');
  assert.equal(interactiveArgs.at(-1), 'queued interactive prompt');
  assert.equal(interactiveArgs.includes('run'), false, 'interactive OpenCode must launch the TUI, not headless run');
  assert.deepEqual(headlessArgs, ['run', '--auto', '--agent', 'build', 'x']);
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawnSource,
    /buildOpenCodeArgs\(\{ prompt: _agentEffectiveContent, model: effectiveModel, authorityArgs: _nativeAuthority\.args, interactive: _nativeInteractive \}\)/,
    'the queued launch forwards the authority decision that selected the PTY TUI');
});

test('Muse headless execution uses exec --yolo only for full access and stays workspace-bound', () => {
  const headless = museAuthority({ posture: 'full-access', boundary: 'workspace-only' });
  const interactive = museAuthority({ posture: 'full-access', boundary: 'workspace-only', interactive: true });
  assert.deepEqual(buildMuseArgs({ cwd: 'C:\\work', prompt: 'x', authorityArgs: headless.args }), ['exec', '--yolo', 'x']);
  assert.deepEqual(buildMuseArgs({ cwd: 'C:\\work', prompt: 'x', authorityArgs: interactive.args, interactive: true }), ['--yolo', 'x']);
  assert.equal(headless.invocationMode, 'headless-exec');
  assert.equal(interactive.invocationMode, 'interactive-pty');
  assert.throws(() => museAuthority({ posture: 'full-access', boundary: 'unrestricted-host' }), /Orbit-managed workspace/);
});

test('Muse prefers its native sibling binary over the Windows command wrapper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-muse-native-'));
  const museDir = join(dir, 'Programs', 'muse');
  const wrapper = join(museDir, 'muse.cmd');
  const binary = join(museDir, 'muse-bin-1.3.0.exe');
  mkdirSync(museDir, { recursive: true });
  writeFileSync(wrapper, '@echo off\n');
  writeFileSync(binary, 'stub');
  try {
    const detection = detectMuseCli({
      configuredPath: wrapper, env: { LOCALAPPDATA: dir, PATH: '' }, platform: 'win32',
      spawnSyncImpl: () => ({ status: 0, stdout: 'Muse Code 1.3.0 (1.3.0-R3401.1)' }),
    });
    assert.equal(detection.executablePath, binary);
    assert.equal(detection.version, 'Muse Code 1.3.0 (1.3.0-R3401.1)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode model routing uses native provider/model identifiers', () => {
  assert.equal(normalizeOpenCodeModel('grok-4.6'), 'xai/grok-4.6');
  assert.equal(normalizeOpenCodeModel('deepseek-v4-pro'), 'deepseek/deepseek-v4-pro');
  assert.equal(normalizeOpenCodeModel('openai/gpt-5.5'), 'openai/gpt-5.5');
});

test('OpenCode authentication preflight uses the native auth list command', () => {
  const calls = [];
  const available = probeOpenCodeAuth({
    executablePath: 'opencode',
    spawnSyncImpl: (_bin, args) => { calls.push(args); return { status: 0, stdout: 'xAI oauth' }; },
  });
  assert.equal(available.ok, true);
  assert.deepEqual(calls, [['auth', 'list']]);
  assert.equal(probeOpenCodeAuth({
    executablePath: 'opencode', spawnSyncImpl: () => ({ status: 0, stdout: 'Credentials: 0' }),
  }).ok, false);
});

function resolveBashActionLikeOpenCode(bashPermission, command) {
  const literal = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [pattern, action] of Object.entries(bashPermission)) {
    if (pattern === '*') continue;
    if (new RegExp(`^${pattern.split('*').map(literal).join('.*')}$`).test(command)) return action;
  }
  return bashPermission['*'];
}

test('OpenCode permission config allows coding tools, preserves operator denies, and maps boundaries', () => {
  const workspace = buildOpenCodePermission({
    posture: 'full-access', boundary: 'workspace-only',
    explicitPermission: { bash: { 'git commit *': 'allow', 'custom-danger *': 'deny' }, webfetch: 'deny' },
  });
  assert.equal(workspace.edit, 'allow');
  assert.equal(workspace.task, 'allow');
  assert.equal(workspace.bash['*'], 'allow');
  assert.equal(workspace.bash['custom-danger *'], 'deny');
  assert.equal(workspace.question, 'deny');
  assert.equal(workspace.external_directory, 'deny');
  assert.equal(workspace.webfetch, 'deny');
  for (const posture of ['ask', 'auto-review', 'full-access']) {
    for (const boundary of ['workspace-only', 'unrestricted-host']) {
      const permission = buildOpenCodePermission({ posture, boundary });
      assert.deepEqual(permission.bash, { '*': posture === 'full-access' ? 'allow' : 'ask' }, `${posture}/${boundary}`);
      assert.equal(permission.question, posture === 'full-access' ? 'deny' : 'ask', `${posture}/${boundary}`);
      for (const command of ['git push origin HEAD:master', 'npm publish', 'npx vercel deploy', 'vercel deploy', 'npm run test']) {
        assert.equal(resolveBashActionLikeOpenCode(permission.bash, command), permission.bash['*'], `${posture}/${boundary}: ${command}`);
      }
    }
  }
  const unrestricted = buildOpenCodePermission({ posture: 'full-access', boundary: 'unrestricted-host' });
  assert.equal(unrestricted.external_directory, 'allow');
  const mergedRuntime = mergeOpenCodeRuntimePermission(unrestricted, JSON.stringify({
    bash: { 'custom protected command *': 'deny' }, edit: { 'protected/**': 'deny' },
  }));
  assert.equal(mergedRuntime.bash['custom protected command *'], 'deny');
  assert.equal(mergedRuntime.edit['*'], 'allow');
  assert.equal(mergedRuntime.edit['protected/**'], 'deny');
  assert.equal(resolveBashActionLikeOpenCode(mergedRuntime.bash, 'git push origin HEAD:master'), mergedRuntime.bash['*']);
  assert.throws(() => mergeOpenCodeRuntimePermission(unrestricted, '{not-json'), /refusing to discard/);
});

test('queued OpenCode launch and preflight write a config where git push follows the posture alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-oc-push-parity-'));
  const executable = join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  writeFileSync(executable, 'stub');
  if (process.platform !== 'win32') chmodSync(executable, 0o755);
  try {
    const spawnAuthority = adapterAuthority({
      runner: 'opencode', posture: 'full-access', boundary: 'workspace-only', interactive: false,
      explicitPermission: { bash: { 'operator protected command *': 'deny' } },
    });
    const spawnPermission = mergeOpenCodeRuntimePermission(spawnAuthority.permission, JSON.stringify({
      bash: { 'operator runtime deny *': 'deny' },
    }));
    const spawnConfig = writeManagedOpenCodeConfig({
      configPath: join(dir, 'spawn', 'opencode.json'),
      permission: spawnPermission,
      orbitMcp: { type: 'remote', url: 'http://127.0.0.1:4861/mcp-v2', enabled: true },
    }).config;
    assert.deepEqual(spawnConfig.permission.bash, {
      '*': 'allow', 'operator protected command *': 'deny', 'operator runtime deny *': 'deny',
    });
    assert.equal(resolveBashActionLikeOpenCode(spawnConfig.permission.bash, 'git push origin HEAD:master'), spawnConfig.permission.bash['*']);
    assert.equal(resolveBashActionLikeOpenCode(spawnConfig.permission.bash, 'npm run test'), spawnConfig.permission.bash['*']);

    let preflightConfig = null;
    const preflight = preflightNativeHarnessBeforeSlot({
      runner: 'opencode',
      config: { settings: { agentHarnesses: { opencode: { permissionPosture: 'full-access', executionBoundary: 'workspace-only' } } } },
      model: 'opencode-go/deepseek-v4.1-flash',
      canaryRootDir: dir,
      env: { OPENCODE_PERMISSION: JSON.stringify({ bash: { 'operator runtime deny *': 'deny' } }) },
      explicitAuthAvailable: true,
      managedOpenCodePath: executable,
      versionSpawnSync: () => ({ status: 0, stdout: 'opencode 1.4.11' }),
      runCanary: ({ env: canaryEnv }) => {
        preflightConfig = JSON.parse(readFileSync(canaryEnv.OPENCODE_CONFIG, 'utf8'));
        return { ok: true, status: 'passed', writesAvailable: true, shellAvailable: true };
      },
    });
    assert.equal(preflight.ok, true);
    assert.deepEqual(preflightConfig.permission.bash, { '*': 'allow', 'operator runtime deny *': 'deny' });
    assert.equal(resolveBashActionLikeOpenCode(preflightConfig.permission.bash, 'git push origin HEAD:master'), preflightConfig.permission.bash['*']);
    assert.equal(preflightConfig.permission.external_directory, 'deny');

    const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
    assert.match(spawnSource, /mergeOpenCodeRuntimePermission\(_nativeAuthority\.permission, _nativeEnv\.OPENCODE_PERMISSION\)/);
    assert.match(spawnSource, /writeManagedOpenCodeConfig\(\{[\s\S]{0,400}?permission: _runtimePermission/);
    const preflightSource = readFileSync(new URL('../src/runner-permission-preflight.js', import.meta.url), 'utf8');
    assert.match(preflightSource, /mergeOpenCodeRuntimePermission\(authority\.permission, canaryEnv\.OPENCODE_PERMISSION\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode managed config uses current native permission mechanism without touching global config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-oc-config-'));
  try {
    const path = join(dir, 'managed', 'opencode.json');
    const permission = buildOpenCodePermission({ posture: 'full-access', boundary: 'workspace-only' });
    const result = writeManagedOpenCodeConfig({ configPath: path, permission });
    assert.equal(result.config.agent.build.permission.edit, 'allow');
    assert.equal(result.config.agent.build.permission.external_directory, 'deny');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode managed config round-trips Orbit remote MCP alongside operator servers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-oc-mcp-'));
  try {
    const path = join(dir, 'managed', 'opencode.json');
    const permission = buildOpenCodePermission({ posture: 'full-access', boundary: 'workspace-only' });
    const result = writeManagedOpenCodeConfig({
      configPath: path,
      permission,
      existingConfig: { mcp: { operator: { type: 'local', command: 'operator-mcp' } } },
      orbitMcp: { type: 'remote', url: 'http://127.0.0.1:4861/mcp-v2', headers: { 'X-Orbit-Project': 'fixture' }, enabled: true },
    });
    assert.deepEqual(result.config.mcp.operator, { type: 'local', command: 'operator-mcp' });
    assert.deepEqual(result.config.mcp.orbit, { type: 'remote', url: 'http://127.0.0.1:4861/mcp-v2', headers: { 'X-Orbit-Project': 'fixture' }, enabled: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode Desktop-only installation does not pass CLI preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-oc-detect-'));
  try {
    const local = join(dir, 'Local');
    const desktop = join(local, 'Programs', 'OpenCode', 'OpenCode.exe');
    mkdirSync(join(local, 'Programs', 'OpenCode'), { recursive: true });
    writeFileSync(desktop, 'desktop');
    const detection = detectOpenCode({ env: { LOCALAPPDATA: local, USERPROFILE: dir, PATH: '' }, platform: 'win32' });
    assert.equal(detection.desktopDetected, true);
    assert.equal(detection.cliDetected, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode CLI discovery supports configured path, PATH, and managed install', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-oc-cli-'));
  try {
    const configured = join(dir, 'configured.exe');
    const onPath = join(dir, 'opencode.exe');
    const managed = join(dir, 'managed.exe');
    for (const file of [configured, onPath, managed]) writeFileSync(file, 'stub');
    const versionProbe = () => ({ status: 0, stdout: 'opencode 1.4.11' });
    assert.equal(detectOpenCode({ configuredPath: configured, env: { PATH: '' }, platform: 'win32', spawnSyncImpl: versionProbe }).executablePath, configured);
    assert.equal(detectOpenCode({ env: { PATH: dir }, platform: 'win32', spawnSyncImpl: versionProbe }).executablePath, onPath);
    assert.equal(detectOpenCode({ managedPath: managed, env: { PATH: '' }, platform: 'win32', spawnSyncImpl: versionProbe }).executablePath, managed);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('preflight canary reports success/failure and approval requirements deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-'));
  try {
    const executable = join(dir, 'fake.exe');
    writeFileSync(executable, 'stub');
    const pass = runNativeHarnessCanary({
      executablePath: executable, cwd: dir, args: ['run', '--auto'],
      spawnSyncImpl: () => {
        writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
        return { status: 0, stdout: 'ORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK' };
      },
    });
    assert.equal(pass.ok, true);
    assert.equal(pass.approvalRequired, false);
    const benignApprovalText = runNativeHarnessCanary({
      executablePath: executable, cwd: dir, args: ['run', '--auto'],
      spawnSyncImpl: () => {
        writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
        return { status: 0, stdout: 'approval policy: always-approve\nORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK' };
      },
    });
    assert.equal(benignApprovalText.ok, true);
    assert.equal(benignApprovalText.approvalRequired, false);
    const fail = runNativeHarnessCanary({
      executablePath: executable, cwd: dir, args: ['run'],
      spawnSyncImpl: () => ({ status: 1, stderr: 'Permission approval required' }),
    });
    assert.equal(fail.ok, false);
    assert.equal(fail.approvalRequired, true);
    for (const blockingText of [
      'Approval is required before tool execution',
      'Waiting for user confirmation',
      'Permission prompt is active',
      'Tool execution denied because it was not approved',
    ]) {
      const blocked = runNativeHarnessCanary({
        executablePath: executable, cwd: dir, args: ['run'],
        spawnSyncImpl: () => ({ status: 1, stderr: blockingText }),
      });
      assert.equal(blocked.approvalRequired, true, blockingText);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode headless canary closes stdin in sync and async paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-opencode-'));
  const executable = join(dir, 'opencode.exe');
  writeFileSync(executable, 'stub');
  try {
    const sync = runNativeHarnessCanary({
      executablePath: executable,
      runner: 'opencode',
      cwd: dir,
      args: ['run', '--auto'],
      spawnSyncImpl: (_bin, _args, options) => {
        assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
        writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
        return { status: 0, stdout: 'ORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK' };
      },
    });
    assert.equal(sync.ok, true);

    let eofSeen = false;
    const asyncResult = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      runner: 'opencode',
      cwd: dir,
      args: ['run', '--auto'],
      timeoutMs: 1_000,
      spawnImpl: (_bin, _args, options) => {
        assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        child.stdin.once('finish', () => {
          eofSeen = true;
          writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
          child.stdout.write('ORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK');
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    assert.equal(eofSeen, true, 'the headless fake runner must observe stdin EOF before acting');
    assert.equal(asyncResult.ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('async native canary leaves the event loop responsive while the real child is running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-async-'));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  try {
    let siblingTimerRan = false;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setTimeout(() => {
        writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
        child.stdout.write('ORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK');
        child.emit('close', 0, null);
      }, 20);
      return child;
    };
    setTimeout(() => { siblingTimerRan = true; }, 0);
    const result = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      cwd: dir,
      args: ['run', '--auto'],
      spawnImpl,
      timeoutMs: 1_000,
    });
    assert.equal(result.ok, true);
    assert.equal(siblingTimerRan, true, 'the main loop must advance while canary execution is pending');
    assert.equal(result.markerRemoved, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Grok unknown-model output is a runner failure, not a Git permission refusal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-grok-model-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  const result = await runNativeHarnessCanaryAsync({
    executablePath: executable, runner: 'grok', cwd: dir, args: ['-p'],
    gitMetadataProbe: { scriptPath: join(dir, 'probe.cjs'), markerPath: join(dir, 'probe.ok') },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        child.stderr.write(`Couldn't set model 'grok-4.7': Invalid params: "unknown model id". Run 'grok models' to see available models.`);
        child.emit('close', 1, null);
      });
      return child;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'runner-model-unavailable');
  assert.match(result.reason, /Grok rejected.*grok-4\.7.*Git access was not tested/);
  assert.equal(result.writesAvailable, null);
  assert.equal(result.shellAvailable, null);
  assert.match(result.output, /unknown model id/);
});

test('a missing linked-probe helper remains a runtime failure with captured evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-runtime-failure-'));
  const executable = join(dir, 'fake.exe');
  const scriptPath = join(dir, 'git-metadata-probe.mjs');
  const markerPath = join(dir, 'git-metadata-probe.ok');
  writeFileSync(executable, 'stub');
  try {
    const result = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      runner: 'codex',
      cwd: dir,
      args: ['exec'],
      gitMetadataProbe: { scriptPath, markerPath },
      spawnImpl: (_bin, args) => {
        assert.match(args.at(-1), /git-metadata-probe\.mjs/);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        setImmediate(() => {
          child.stderr.write(`Error: Cannot find module './test-process-termination-guard.cjs'\nRequire stack:\n- ${join(dir, 'git-metadata-probe-managed-child-process.cjs')}`);
          child.stderr.write('\n' + 'diagnostic context '.repeat(300));
          child.emit('close', 1, null);
        });
        return child;
      },
    });
    assert.equal(result.status, 'runner-runtime-load-failed');
    assert.match(result.reason, /runtime component; Git access was not tested/);
    assert.match(result.output, /test-process-termination-guard\.cjs/);
    assert.ok(result.output.length > 4000, 'runtime failure must retain the missing-module evidence before a long diagnostic tail');
    assert.equal(result.gitMetadataAvailable, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('async native canary answers a trust gate through writable stdin and the shared prompt rule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-trust-'));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  let received = '';
  try {
    const result = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      cwd: dir,
      timeoutMs: 1_000,
      spawnImpl: (_bin, _args, options) => {
        assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        child.stdin.on('data', chunk => {
          received += chunk.toString('utf8');
          if (!received.includes('y\r')) return;
          writeFileSync(join(dir, '.orbit-runner-permission-canary'), 'ok');
          child.stdout.write('ORBIT_CANARY_WRITE_OK ORBIT_CANARY_SHELL_OK');
          setImmediate(() => child.emit('close', 0, null));
        });
        setImmediate(() => child.stdout.write('Do you trust this folder?'));
        return child;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(received, 'y\r', 'the fake CLI must receive the shared rule keystroke');
    assert.equal(result.lastWaitingOn, 'harness completion after answering workspace-trust-gate');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('async native canary surfaces an unrecognised menu as operator attention without claiming a permission failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-question-'));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  let terminated = false;
  try {
    const result = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      cwd: dir,
      timeoutMs: 1_000,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        setImmediate(() => child.stdout.write([
          'Choose a canary profile',
          '> 1. Restricted',
          '  2. Custom',
          'Press enter to confirm or esc to go back',
        ].join('\n')));
        return child;
      },
      terminateImpl: async () => { terminated = true; },
    });
    assert.equal(terminated, true);
    assert.equal(result.status, 'needs_input');
    assert.equal(result.operatorAttentionRequired, true);
    assert.equal(result.operatorAttentionQuestion, 'Choose a canary profile');
    assert.equal(result.writesAvailable, null);
    const diagnostics = authorityDiagnostics({
      requested: { runner: 'grok', requestedPosture: 'full-access' },
      effective: { runtimePosture: 'always-approve', writesAvailable: result.writesAvailable, allowShell: result.shellAvailable },
      detection: { cliDetected: true },
      preflight: result,
    });
    assert.equal(autonomousAuthorityFailure(diagnostics), null);
    assert.doesNotMatch(result.reason, /does not permit file writes/i);
    const preflight = await preflightNativeHarnessBeforeSlotAsync({
      runner: 'codewhale',
      config: { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } },
      model: 'deepseek-v4-pro',
      env: { DEEPSEEK_API_KEY: 'test' },
      codewhaleBinary: executable,
      explicitAuthAvailable: true,
      versionSpawnSync: () => ({ status: 0, stdout: 'codewhale test' }),
      runCanaryAsync: async () => result,
    });
    assert.equal(preflight.status, 'needs_input');
    assert.equal(preflight.needsInput.question, 'Choose a canary profile');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a canary write refusal remains an observed writes-unavailable signal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-refusal-'));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  try {
    const result = runNativeHarnessCanary({
      executablePath: executable,
      cwd: dir,
      spawnSyncImpl: () => ({ status: 1, stderr: 'Write operation denied by repository policy' }),
    });
    assert.equal(result.writesAvailable, false);
    assert.equal(result.writeRefused, true);
    const diagnostics = authorityDiagnostics({
      requested: { runner: 'grok', requestedPosture: 'full-access' },
      effective: { runtimePosture: 'always-approve', writesAvailable: result.writesAvailable, allowShell: result.shellAvailable },
      detection: { cliDetected: true },
      preflight: result,
    });
    assert.match(autonomousAuthorityFailure(diagnostics), /does not permit file writes/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a silent canary timeout stays unknown and reports what the probe awaited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-canary-timeout-'));
  const executable = join(dir, 'fake.exe');
  writeFileSync(executable, 'stub');
  try {
    const result = await runNativeHarnessCanaryAsync({
      executablePath: executable,
      cwd: dir,
      timeoutMs: 15,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        return child;
      },
      terminateImpl: async child => { child.emit('close', null, 'SIGTERM'); },
    });
    assert.equal(result.status, 'timed_out');
    assert.equal(result.writesAvailable, null);
    assert.equal(result.shellAvailable, null);
    const diagnostics = authorityDiagnostics({
      requested: { runner: 'grok', requestedPosture: 'full-access' },
      effective: { runtimePosture: 'always-approve', writesAvailable: result.writesAvailable, allowShell: result.shellAvailable },
      detection: { cliDetected: true },
      preflight: result,
    });
    const failure = autonomousAuthorityFailure(diagnostics);
    assert.match(failure, /probe timed out/i);
    assert.match(failure, /last waiting on harness completion/i);
    assert.doesNotMatch(failure, /does not permit file writes|harness permissions/i);
    const preflight = await preflightNativeHarnessBeforeSlotAsync({
      runner: 'codewhale',
      config: { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } },
      model: 'deepseek-v4-pro',
      env: { DEEPSEEK_API_KEY: 'test' },
      codewhaleBinary: executable,
      explicitAuthAvailable: true,
      versionSpawnSync: () => ({ status: 0, stdout: 'codewhale test' }),
      runCanaryAsync: async () => result,
    });
    assert.equal(preflight.status, 'configuration-failure');
    assert.match(preflight.reason, /probe timed out/i);
    assert.doesNotMatch(preflight.reason, /does not permit file writes/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unknown canary questions use the existing queue Needs You transition', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const branchAt = source.indexOf("_harnessPreflight.status === 'needs_input'");
  assert.ok(branchAt > 0);
  const branch = source.slice(branchAt, branchAt + 1400);
  assert.match(branch, /queueMarkNeedsInput\(preClaimRow\.id, _canaryQuestion/);
  assert.match(branch, /type: 'queue-updated'/);
  assert.doesNotMatch(branch, /Fix it in Settings/);
});

test('async native preflight awaits canary proof and single-flights concurrent verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-preflight-async-'));
  const executable = join(dir, 'codewhale.exe');
  writeFileSync(executable, 'stub');
  try {
    const result = await preflightNativeHarnessBeforeSlotAsync({
      runner: 'codewhale',
      config: { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } },
      model: 'deepseek-v4-pro',
      canaryWorktree: dir,
      env: { DEEPSEEK_API_KEY: 'test' },
      codewhaleBinary: executable,
      explicitAuthAvailable: true,
      versionSpawnSync: () => ({ status: 0, stdout: 'codewhale 0.9.7' }),
      runCanaryAsync: async () => ({ ok: true, status: 'passed', writesAvailable: true, shellAvailable: true }),
    });
    assert.equal(result.ok, true);

    let calls = 0;
    let now = 100;
    const coordinator = createNativeHarnessPreflightCoordinator({ ttlMs: 500, now: () => now });
    const task = async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      return { ok: true, diagnostics: { runner: 'codewhale' }, env: { TEMP_ONLY: '1' } };
    };
    const [first, joined] = await Promise.all([
      coordinator.run('codewhale:deepseek', task),
      coordinator.run('codewhale:deepseek', task),
    ]);
    assert.equal(calls, 1);
    assert.equal(first.ok, true);
    assert.equal(joined.singleFlightHit, true);
    const cached = await coordinator.run('codewhale:deepseek', task);
    assert.equal(calls, 1);
    assert.equal(cached.cacheHit, true);
    assert.equal(cached.env, undefined, 'temporary managed-config paths must not be cached');
    now += 501;
    await coordinator.run('codewhale:deepseek', task);
    assert.equal(calls, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('diagnostics keep requested and effective authority separate', () => {
  const diagnostics = authorityDiagnostics({
    requested: { runner: 'opencode', requestedPosture: 'full-access', executionBoundary: 'workspace-only' },
    effective: { runtimePosture: 'ask', allowShell: true, writesAvailable: false, blockingRuleSource: 'repository policy', invocationMode: 'headless-run' },
    detection: { desktopDetected: true, cliDetected: true, executablePath: 'opencode', version: '1.4.11' },
    preflight: { status: 'failed' },
  });
  assert.equal(diagnostics.requestedPermissionPosture, 'full-access');
  assert.equal(diagnostics.effectiveHarnessPosture, 'ask');
  assert.match(autonomousAuthorityFailure(diagnostics), /does not permit file writes/);
});

test('registry exposes Grok, CodeWhale, and OpenCode as first-class CLIs', () => {
  for (const id of ['grok', 'codewhale', 'opencode']) {
    assert.ok(CODING_RUNNER_REGISTRY.some(entry => entry.id === id && entry.kind === 'cli'));
  }
});

test('runner adapters preserve Claude and Codex Full access behavior', () => {
  assert.deepEqual(adapterAuthority({ runner: 'claude', posture: 'full-access' }).args, ['--permission-mode', 'bypassPermissions']);
  assert.deepEqual(adapterAuthority({ runner: 'codex', posture: 'full-access' }).args, ['--dangerously-bypass-approvals-and-sandbox']);
});

test('native preflight distinguishes missing runner, missing auth, and insufficient permission before launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-preflight-'));
  const executable = join(dir, 'codewhale.exe');
  writeFileSync(executable, 'stub');
  const fullConfig = { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } };
  try {
    const missing = preflightNativeHarnessBeforeSlot({
      runner: 'codewhale', config: fullConfig, model: 'deepseek-v4-pro', canaryWorktree: dir,
      env: {}, codewhaleBinary: join(dir, 'missing.exe'), explicitAuthAvailable: true,
    });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /runner is missing/);

    const auth = preflightNativeHarnessBeforeSlot({
      runner: 'codewhale', config: fullConfig, model: 'deepseek-v4-pro', canaryWorktree: dir,
      env: {}, codewhaleBinary: executable, explicitAuthAvailable: false,
    });
    assert.equal(auth.ok, false);
    assert.match(auth.reason, /authentication is unavailable/);

    const permission = preflightNativeHarnessBeforeSlot({
      runner: 'codewhale', config: { settings: { agentHarnesses: { codewhale: { permissionPosture: 'ask' } } } },
      model: 'deepseek-v4-pro', canaryWorktree: dir, env: {}, codewhaleBinary: executable, explicitAuthAvailable: true,
    });
    assert.equal(permission.ok, false);
    assert.match(permission.reason, /requires Full access/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('successful native preflight records proven shell/write authority separately from the request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-proof-'));
  const executable = join(dir, 'codewhale.exe');
  writeFileSync(executable, 'stub');
  try {
    const result = preflightNativeHarnessBeforeSlot({
      runner: 'codewhale',
      config: { settings: { agentHarnesses: { codewhale: {
        permissionPosture: 'full-access', executionBoundary: 'workspace-only',
      } } } },
      model: 'deepseek-v4-pro', canaryWorktree: dir, env: { DEEPSEEK_API_KEY: 'test' },
      codewhaleBinary: executable, explicitAuthAvailable: true,
      versionSpawnSync: () => ({ status: 0, stdout: 'codewhale 0.9.7' }),
      runCanary: () => ({ ok: true, status: 'passed', writesAvailable: true, shellAvailable: true }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.diagnostics.requestedPermissionPosture, 'full-access');
    assert.equal(result.diagnostics.effectiveHarnessPosture, 'source-write-verified');
    assert.equal(result.diagnostics.writesAvailable, true);
    assert.equal(result.diagnostics.shellAvailable, true);
    assert.equal(result.diagnostics.version, 'codewhale 0.9.7');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stricter CodeWhale managed layer remains active and is identified when canary fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-managed-deny-'));
  const executable = join(dir, 'codewhale.exe');
  const adminPolicy = join(dir, 'admin-managed.toml');
  writeFileSync(executable, 'stub');
  writeFileSync(adminPolicy, 'allow_shell = false\n');
  try {
    const result = preflightNativeHarnessBeforeSlot({
      runner: 'codewhale',
      config: { settings: { agentHarnesses: { codewhale: { permissionPosture: 'full-access' } } } },
      model: 'deepseek-v4-pro', canaryWorktree: dir,
      env: { DEEPSEEK_API_KEY: 'test', CODEWHALE_MANAGED_CONFIG_PATH: adminPolicy },
      codewhaleBinary: executable, explicitAuthAvailable: true,
      runCanary: ({ env }) => ({
        ok: false, status: 'failed', writesAvailable: false, shellAvailable: false,
        reason: env.CODEWHALE_MANAGED_CONFIG_PATH,
      }),
    });
    assert.equal(result.ok, false);
    assert.match(result.diagnostics.blockingRuleSource, /admin-managed\.toml/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed harness preflight is ordered before queue claim and slot ownership', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const preflightAt = source.indexOf('preflightNativeHarnessBeforeSlotAsync({');
  const claimAt = source.indexOf('const row = targetRowId');
  assert.ok(preflightAt > 0 && claimAt > preflightAt);
  const block = source.slice(preflightAt, claimAt);
  assert.match(block, /deferred before claim; slotHeld=0 rowFailed=0/);
  // #6506 reverses the disposition this gate reaches while keeping #6449's
  // ordering invariant: a recoverable harness misconfiguration loses nothing, so
  // it defers the row instead of writing a terminal status. See
  // tests/agent-harness-preflight-deferral.test.mjs.
  assert.match(block, /_deferLaunchRowAndContinue\(_harnessDisposition\.rowDeferral/);
  assert.equal(/queueUpdateStatus\(preClaimRow\.id/.test(block), false);
});

test('native preflight rechecks pause and row eligibility before invoking a harness', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const freshAt = source.indexOf('const _freshHarnessRow = queueGetById(preClaimRow.id)');
  const asyncAt = source.indexOf('preflightNativeHarnessBeforeSlotAsync({');
  assert.ok(freshAt > 0 && asyncAt > freshAt);
  assert.match(source.slice(freshAt, asyncAt), /queueGetProjectPauseState\(slug\)/);
  assert.match(source.slice(freshAt, asyncAt), /pending', 'queued', 'retrying/);
});

test('native runner failures use the shared process lifecycle settlement path', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /runner: _nativeRunner, mode: 'queue'/);
  assert.match(source, /activeCodeProcesses\.set\(sessionId,[\s\S]{0,1200}runner,/);
  assert.match(source, /registerSpawnedProcess\([\s\S]{0,800}initialHead: _hashBefore/);
  assert.match(source, /child\.on\('exit'/);
});

test('fake CodeWhale, Grok, and OpenCode harnesses each edit, test, and commit successfully', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-e2e-'));
  const unrelatedRepo = join(root, 'unrelated-repo');
  const fixtureGit = (args, baseEnv = process.env) => spawnSync('git', args, {
    cwd: root,
    env: sanitizeGitEnv(baseEnv),
    encoding: 'utf8',
  });
  const unrelatedGit = args => spawnSync('git', args, {
    cwd: unrelatedRepo,
    env: sanitizeGitEnv(),
    encoding: 'utf8',
  });
  const fakeHarness = join(root, 'fake-harness.mjs');
  writeFileSync(fakeHarness, `
    import { spawnSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const runner = process.env.FAKE_RUNNER;
    const target = \`change-\${runner}.js\`;
    writeFileSync(target, 'const result = true;\\n');
    const check = spawnSync(process.execPath, ['--check', target], { stdio: 'inherit' });
    if (check.status !== 0) process.exit(check.status || 1);
    if (process.env.FAKE_FAIL === '1') process.exit(23);
    spawnSync('git', ['add', target], { stdio: 'inherit' });
    const commit = spawnSync('git', ['commit', '-m', \`fake \${runner} change\`], { stdio: 'inherit' });
    process.exit(commit.status || 0);
  `);
  try {
    assert.equal(fixtureGit(['init']).status, 0);
    mkdirSync(unrelatedRepo);
    assert.equal(unrelatedGit(['init']).status, 0);
    assert.equal(unrelatedGit(['config', 'user.email', 'unrelated@example.invalid']).status, 0);
    assert.equal(unrelatedGit(['config', 'user.name', 'Unrelated Fixture']).status, 0);
    const contaminatedEnv = { ...process.env, GIT_DIR: join(unrelatedRepo, '.git') };
    assert.equal(fixtureGit(['config', 'user.email', 'orbit-tests@example.invalid'], contaminatedEnv).status, 0);
    assert.equal(fixtureGit(['config', 'user.name', 'Orbit Tests'], contaminatedEnv).status, 0);
    assert.equal(fixtureGit(['config', '--local', '--get', 'user.email']).stdout.trim(), 'orbit-tests@example.invalid');
    assert.equal(unrelatedGit(['config', '--local', '--get', 'user.email']).stdout.trim(), 'unrelated@example.invalid',
      'fixture identity configuration must not be redirected into a repository the fixture did not create');
    for (const runner of ['codewhale', 'grok', 'muse', 'opencode']) {
      const authority = adapterAuthority({ runner, posture: 'full-access', boundary: 'workspace-only' });
      const nativeArgs = runner === 'codewhale'
        ? buildCodewhaleExecArgs({ cwd: root, model: 'test-model', prompt: 'edit test commit', authorityArgs: authority.args })
        : runner === 'grok'
          ? buildGrokArgs({ model: 'test-model', prompt: 'edit test commit', authorityArgs: authority.args })
          : runner === 'muse'
            ? buildMuseArgs({ cwd: root, model: 'test-model', prompt: 'edit test commit', authorityArgs: authority.args })
            : buildOpenCodeArgs({ model: 'test-model', prompt: 'edit test commit', authorityArgs: authority.args });
      const result = spawnSync(process.execPath, [fakeHarness, ...nativeArgs], {
        cwd: root, env: sanitizeGitEnv(process.env, { FAKE_RUNNER: runner }), encoding: 'utf8',
      });
      assert.equal(result.status, 0, `${runner}: ${result.stderr}`);
      assert.equal(readFileSync(join(root, `change-${runner}.js`), 'utf8'), 'const result = true;\n');
    }
    const log = fixtureGit(['log', '--format=%s']);
    for (const runner of ['codewhale', 'grok', 'muse', 'opencode']) assert.match(log.stdout, new RegExp(`fake ${runner} change`));
    const failed = spawnSync(process.execPath, [fakeHarness], {
      cwd: root, env: sanitizeGitEnv(process.env, { FAKE_RUNNER: 'grok-failure', FAKE_FAIL: '1' }), encoding: 'utf8',
    });
    assert.equal(failed.status, 23);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Agent Harness settings and queue/completion cards expose requested versus effective diagnostics', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const label of [
    'Agent Harness', 'Requested permission posture', 'Effective harness posture',
    'Execution boundary', 'Shell available', 'Writes available', 'Blocking rule source',
    'Exact runner and invocation mode', 'Preflight result', 'Desktop detected',
    'CLI detected', 'Resolved executable path and version',
  ]) assert.match(html, new RegExp(label));
  assert.match(html, /Orbit API Executor/);
  assert.match(html, /data-agent-harness-diagnostics/);
  assert.match(html, /entry\._isGrokRunner \? 'Grok CLI'/);
  assert.match(html, /entry\._isOpenCodeRunner \? 'OpenCode CLI'/);
  assert.doesNotMatch(html, /effectiveHarnessPosture\s*:\s*requested/);
});

test('headless OpenCode, Muse, and Command Code launch ignore stdin while preserving output pipes', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /const _nativeStdio = \['opencode', 'muse', 'commandcode'\]\.includes\(_nativeRunner\)/);
  assert.match(source, /\['ignore', 'pipe', 'pipe'\]/);
  assert.match(source, /stdio: _nativeStdio/);
});

test('silent killed or unspawnable Git probes report process failure, not Git denial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-canary-process-'));
  try {
    for (const failure of [{ signal: 'SIGKILL' }, { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }]) {
      const result = await runNativeHarnessCanaryAsync({
        executablePath: join(dir, 'codex'), cwd: dir, runner: 'codex',
        gitMetadataProbe: { markerPath: join(dir, 'missing-proof'), scriptPath: join(dir, 'probe.cjs') },
        spawnImpl: () => {
          const child = new EventEmitter();
          child.stdout = new PassThrough(); child.stderr = new PassThrough();
          queueMicrotask(() => failure.error ? child.emit('error', failure.error) : child.emit('close', null, failure.signal));
          return child;
        },
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'runner-process-failed');
      assert.equal(result.writesAvailable, null);
      assert.equal(result.gitMetadataAvailable, false);
      assert.match(result.reason, failure.error ? /ENOENT/ : /SIGKILL/);
      assert.doesNotMatch(result.reason, /Git metadata write probe/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
