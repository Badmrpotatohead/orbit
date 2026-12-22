import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import {
  HARNESS_STATUSES,
  clearHarnessProbeCache,
  harnessExecutableCandidates,
  inspectAllHarnesses,
  inspectHarness,
  parseHarnessVersion,
  parseOpenCodeAuthenticatedProviders,
  resolveHarnessExecutable,
  resolveHarnessRoute,
} from '../src/agent-harness-runtime.js';
import {
  CODING_RUNNER_REGISTRY,
  defaultHarnessForProvider,
  harnessSupportsProvider,
  listAgentHarnessDefinitions,
} from '../src/coding-runner-registry.js';
import { buildMuseArgs, buildOpenCodeArgs } from '../src/agent-cli-spawn.js';
import { _validateModelProfileConfig } from '../src/model-profile-utils.js';

function fakeChild({ stdout = '', stderr = '', code = 0, hold = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
    return true;
  };
  queueMicrotask(() => {
    if (stdout) child.stdout.write(stdout);
    if (stderr) child.stderr.write(stderr);
    if (!hold) child.emit('exit', code, null);
  });
  return child;
}

test('authoritative registry exposes the first-class harnesses once', () => {
  assert.deepEqual(listAgentHarnessDefinitions().map((row) => row.id), [
    'claude', 'codex', 'antigravity', 'grok', 'muse', 'codewhale', 'opencode', 'commandcode', 'api-executor',
  ]);
  assert.equal(new Set(CODING_RUNNER_REGISTRY.map((row) => row.id)).size, CODING_RUNNER_REGISTRY.length);
  assert.equal(defaultHarnessForProvider('openai'), 'codex');
  assert.equal(defaultHarnessForProvider('deepseek'), 'codewhale');
  assert.equal(defaultHarnessForProvider('meta'), 'muse');
  assert.equal(harnessSupportsProvider('muse', 'meta'), true);
  assert.equal(harnessSupportsProvider('opencode', 'xai'), true);
  assert.equal(harnessSupportsProvider('codex', 'xai'), false);
});

test('portable OpenCode discovery includes override, PATH, and normal user locations', () => {
  const definition = CODING_RUNNER_REGISTRY.find((row) => row.id === 'opencode');
  const candidates = harnessExecutableCandidates(definition, {
    env: { ORBIT_OPENCODE_BIN: 'C:\\tools\\opencode.exe', PATH: 'C:\\bin', LOCALAPPDATA: 'C:\\Local', APPDATA: 'C:\\Roaming' },
    platform: 'win32',
    home: 'C:\\Users\\tester',
  });
  assert.ok(candidates.some((path) => /tools[\\/]opencode\.exe$/i.test(path)));
  assert.ok(candidates.some((path) => /\.opencode[\\/]bin[\\/]opencode\.exe$/i.test(path)));
  assert.ok(candidates.some((path) => /bin[\\/]opencode\.exe$/i.test(path)));
});

test('Muse discovery includes the standard LocalAppData launcher directory and native sibling binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-muse-win32-'));
  const museDir = join(dir, 'Programs', 'muse');
  const launcher = join(museDir, 'muse.cmd');
  const nativeBinary = join(museDir, 'muse-bin-1.3.0.exe');
  mkdirSync(museDir, { recursive: true });
  writeFileSync(launcher, '@echo off\n');
  writeFileSync(nativeBinary, 'stub');
  try {
    const definition = CODING_RUNNER_REGISTRY.find((row) => row.id === 'muse');
    const candidates = harnessExecutableCandidates(definition, {
      env: { LOCALAPPDATA: dir, PATH: '' }, platform: 'win32', home: join(dir, 'home'),
    });
    assert.ok(candidates.some((path) => /Programs[\\/]muse[\\/]muse\.cmd$/i.test(path)));
    const found = await resolveHarnessExecutable(definition, {
      env: { LOCALAPPDATA: dir, PATH: '' }, platform: 'win32', home: join(dir, 'home'),
    });
    assert.equal(found.executable, nativeBinary);
    assert.equal(found.command, nativeBinary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version and OpenCode auth parsing expose provider names, never credential values', () => {
  assert.equal(parseHarnessVersion('opencode v1.2.3'), '1.2.3');
  assert.equal(parseHarnessVersion('Muse Code 1.3.0 (1.3.0-R3401.1)'), '1.3.0');
  const secret = 'sk-do-not-return-this';
  const providers = parseOpenCodeAuthenticatedProviders(`Anthropic ${secret}\nOpenAI connected`);
  assert.deepEqual(providers.sort(), ['anthropic', 'openai']);
  assert.equal(JSON.stringify(providers).includes(secret), false);
  assert.deepEqual(buildMuseArgs({ cwd: 'C:\\work', prompt: 'queued prompt', model: 'muse-spark-1.3', authorityArgs: ['exec', '--yolo'] }), ['exec', '--yolo', '--model', 'muse-spark-1.3', 'queued prompt']);
  assert.deepEqual(buildMuseArgs({ cwd: 'C:\\work', prompt: 'queued prompt', model: 'muse-wonder-1.0', effort: 'high', authorityArgs: ['exec', '--yolo'] }), ['exec', '--yolo', '--model', 'muse-wonder-1.0', '--reasoning-effort', 'high', 'queued prompt']);
});

test('OpenCode inspection uses bounded version/auth probes and redacts their output', async () => {
  clearHarnessProbeCache();
  const dir = mkdtempSync(join(tmpdir(), 'orbit-harness-'));
  const executable = join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  writeFileSync(executable, 'fake');
  try {
    const spawnImpl = (_command, args) => {
      if (args[0] === '--version') return fakeChild({ stdout: 'opencode 1.4.2\n' });
      if (args[0] === 'auth') return fakeChild({ stdout: 'anthropic token=super-secret\nxai connected\n' });
      return fakeChild({ code: 1 });
    };
    const result = await inspectHarness('opencode', {
      provider: 'xai', force: true, spawnImpl,
      env: { ...process.env, ORBIT_OPENCODE_BIN: executable, PATH: '' },
    });
    assert.equal(result.status, HARNESS_STATUSES.READY);
    assert.equal(result.version, '1.4.2');
    assert.deepEqual(result.authenticatedProviders.sort(), ['anthropic', 'xai']);
    assert.equal(JSON.stringify(result).includes('super-secret'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode treats a custom provider route as harness-managed authentication', async () => {
  clearHarnessProbeCache();
  const dir = mkdtempSync(join(tmpdir(), 'orbit-opencode-custom-'));
  const executable = join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  writeFileSync(executable, 'fake');
  try {
    const spawnImpl = (_command, args) => {
      if (args[0] === '--version') return fakeChild({ stdout: 'opencode 1.4.2\n' });
      if (args[0] === 'auth') return fakeChild({ code: 1 });
      return fakeChild({ code: 1 });
    };
    const route = await resolveHarnessRoute({
      requestedHarness: 'opencode', provider: 'custom', model: 'openrouter/stealth/ox-alpha',
      inspectOptions: { force: true, spawnImpl, env: { ...process.env, ORBIT_OPENCODE_BIN: executable, PATH: '' } },
    });
    assert.equal(route.ok, true);
    assert.equal(route.harnessId, 'opencode');
    assert.equal(route.status.status, HARNESS_STATUSES.READY);
    assert.deepEqual(buildOpenCodeArgs({
      model: 'openrouter/stealth/ox-alpha', prompt: 'queued prompt',
    }), ['--model', 'openrouter/stealth/ox-alpha', 'queued prompt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/settings/agent-harnesses preserves the harness inventory response shape', () => {
  const route = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  const runtime = readFileSync(new URL('../src/agent-harness-runtime.js', import.meta.url), 'utf8');
  assert.match(route, /const result = await inspectAllHarnesses\([\s\S]*?\);\s*res\.json\(result\)/);
  assert.match(runtime, /return \{\s*harnesses,[\s\S]*defaults:/);
});

test('missing and unauthenticated OpenCode preflight return Setup Required without a silent API fallback', async () => {
  const notInstalled = async (id) => ({ id, label: id, status: HARNESS_STATUSES.NOT_INSTALLED, reason: 'missing' });
  const stopped = await resolveHarnessRoute({
    requestedHarness: 'opencode', provider: 'xai', model: 'grok-4', inspect: notInstalled,
  });
  assert.equal(stopped.ok, false);
  assert.match(stopped.reason, /Setup Required/i);
  assert.doesNotMatch(stopped.reason, /API Executor/i);

  const needsAuth = await resolveHarnessRoute({
    requestedHarness: 'opencode', provider: 'xai', model: 'grok-4',
    inspect: async (id) => ({ id, label: 'OpenCode', status: HARNESS_STATUSES.NEEDS_AUTH, reason: 'login required' }),
  });
  assert.equal(needsAuth.ok, false);
  assert.match(needsAuth.reason, /login required/i);
});

test('fallback harness is used only when explicitly configured and compatible', async () => {
  const inspect = async (id) => id === 'opencode'
    ? { id, label: 'OpenCode', status: HARNESS_STATUSES.NOT_INSTALLED, reason: 'missing' }
    : { id, label: 'Orbit API Executor', status: HARNESS_STATUSES.READY };
  const resolved = await resolveHarnessRoute({
    requestedHarness: 'opencode', fallbackHarness: 'api-executor',
    provider: 'xai', model: 'grok-4', inspect,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.harnessId, 'api-executor');
  assert.equal(resolved.usedFallback, true);

  const incompatible = await resolveHarnessRoute({
    requestedHarness: 'opencode', fallbackHarness: 'codex',
    provider: 'xai', model: 'grok-4', inspect,
  });
  assert.equal(incompatible.ok, false);
  assert.match(incompatible.reason, /incompatible/i);
});

test('settings and model-tier UI consume server registry data and persist separate harness fields', () => {
  const ui = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  const tierUi = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const route = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  const profiles = readFileSync(new URL('../src/model-profile-utils.js', import.meta.url), 'utf8');
  assert.match(ui, /snapshot\.harnesses\.filter\(availableHarness\)/);
  assert.match(ui, /rows\.map\(rowHtml\)/);
  assert.doesNotMatch(ui, /\['Claude Code',\s*'Codex CLI'/);
  assert.match(tierUi, /Agent harness/);
  assert.match(tierUi, /If harness unavailable/);
  assert.match(tierUi, /via \$\{esc\(resolvedHarnessLabel\)\}/);
  assert.match(tierUi, /_pdCliRenderMetric\('Harness'/);
  assert.match(tierUi, /entry\.resolvedHarness = proc\.resolvedHarness/);
  assert.match(route, /'harness', 'harnessFallback'/);
  assert.match(profiles, /'harness', 'harnessFallback'/);
  assert.deepEqual(_validateModelProfileConfig({
    high: { provider: 'xai', model: 'grok-4.6', harness: 'opencode', harnessFallback: 'api-executor' },
  }).high, {
    provider: 'xai', model: 'grok-4.6', harness: 'opencode', harnessFallback: 'api-executor',
  });
});

test('harness preflight and startup failures release the queue lock before returning', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const preflightStart = source.indexOf("if (!_harnessRoute.ok)");
  const preflightEnd = source.indexOf('runner = _harnessRoute.harnessId', preflightStart);
  const preflightBlock = source.slice(preflightStart, preflightEnd);
  assert.match(preflightBlock, /releaseLock\(sessionId\)/);
  assert.match(preflightBlock, /_exitPreRegistration\('harness-preflight'/);
  const openCodeStart = source.indexOf("} else if (runner === 'opencode')");
  const startupStart = source.indexOf('if (!detection.cliDetected)', openCodeStart);
  const startupEnd = source.indexOf('useOpenCode = true', startupStart);
  const startupBlock = source.slice(startupStart, startupEnd);
  // #8579 — a missing CLI parks the row on the no_agent_available hold; the shared
  // hold helper is what releases the session lock before it parks the row.
  assert.match(startupBlock, /holdForNoAgentAvailable\('OpenCode'/);
  assert.match(startupBlock, /_exitPreRegistration\('opencode-binary-resolution'/);
  const holdHelper = source.slice(source.indexOf('const holdForNoAgentAvailable ='));
  assert.match(holdHelper.slice(0, 400), /releaseLock\(sessionId\)/);
});

test('settings surface retains keyboard-accessible buttons, labels, details, and status roles', () => {
  const ui = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  assert.match(ui, /type="button"/);
  assert.match(ui, /Refresh statuses/);
  assert.match(ui, /Permissions & diagnostics/);
  assert.match(ui, /Advanced path & diagnostics/);
  assert.match(ui, /Technical details/);
  assert.match(ui, /aria-label=/);
  assert.match(ui, /role="status"/);
});

test('Agent Harnesses exposes only truthful controls and separates unavailable runners', () => {
  const ui = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  assert.match(ui, /Detected on this computer/);
  assert.match(ui, /Unavailable on this computer/);
  assert.match(ui, /Orbit cannot install or repair external harnesses/);
  assert.doesNotMatch(ui, /agentHarnessAction/);
  assert.doesNotMatch(ui, /agentHarnessTest/);
  assert.doesNotMatch(ui, /openExternal|window\.open/);
  assert.doesNotMatch(ui, />Install<|>Setup<|>Configure</);
});

test('model-tier harness routing covers every configurable provider without duplicating diagnostics', () => {
  const tierUi = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const harnessUi = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  for (const provider of ['anthropic', 'openai', 'google', 'deepseek', 'xai', 'meta', 'minimax', 'zhipu', 'custom']) {
    assert.match(tierUi, new RegExp(`id: '${provider}'`));
  }
  assert.match(tierUi, /settingsSetProviderHarness\('\$\{provider\.id\}',this\.value\)/);
  assert.match(tierUi, /mt-harness-route-list/);
  assert.match(tierUi, /orbitSettingsActivateTab\('agent-harnesses'\)/);
  assert.doesNotMatch(tierUi, /_mtHarnessRunnerCard/);
  assert.match(harnessUi, /Requested permission posture/);
  assert.match(harnessUi, /Execution boundary/);
  assert.match(harnessUi, /Executable path/);
  assert.match(harnessUi, /api\/settings\/agent-harness\/diagnostics/);
});

test('settings data-load failures do not create automatic full-render retry loops', () => {
  const harnessUi = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
  const settingsUi = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const tierUi = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  assert.match(harnessUi, /let attempted = false;/);
  assert.match(harnessUi, /if \(!attempted && !loading\)/);
  assert.match(harnessUi, /attempted = true;\s*loading = true;/);
  assert.doesNotMatch(harnessUi, /loading = true;\s*error = '';\s*if \(typeof rerenderSettingsContent/);

  const subTabInit = settingsUi.slice(
    settingsUi.indexOf('function _settingsSubTabInit()'),
    settingsUi.indexOf('function _settingsSubTabInit()') + 500,
  );
  assert.match(subTabInit, /_settingsSubTab === 'agent-harnesses'/);
  assert.doesNotMatch(subTabInit, /model-tiers-agents/);

  assert.match(tierUi, /var _mtProfilesAttempted = false;/);
  assert.match(tierUi, /_mtProfilesLoading \|\| _mtProfilesAttempted/);
  assert.match(tierUi, /_mtProfilesAttempted = true;\s*_mtProfilesLoading = true;/);
  assert.match(tierUi, /function mtRetryProfilesLoad\(\)/);
  assert.match(tierUi, /onclick="mtRetryProfilesLoad\(\)"/);
});

test('win32 resolves npm .cmd shims cleanly without triggering command wrapper incompatibility', async () => {
  clearHarnessProbeCache();
  const dir = mkdtempSync(join(tmpdir(), 'orbit-npm-shim-test-'));
  const cmdFile = join(dir, 'fakecli.cmd');
  const targetJs = join(dir, 'node_modules', 'fakecli', 'bin', 'fakecli.js');
  mkdirSync(join(dir, 'node_modules', 'fakecli', 'bin'), { recursive: true });
  writeFileSync(targetJs, 'process.stdout.write("fakecli 2.1.0\\n");');
  writeFileSync(cmdFile, `@ECHO off\n"%dp0%\\node_modules\\fakecli\\bin\\fakecli.js" %*\n`);

  try {
    const definition = {
      id: 'grok',
      label: 'Grok CLI',
      executableNames: ['fakecli'],
      versionArgs: ['--version'],
      settingsVisible: true,
      providers: ['xai'],
    };
    const found = await resolveHarnessExecutable(definition, {
      configuredPath: cmdFile,
      platform: 'win32',
      env: {},
    });
    assert.equal(found.executable, cmdFile);
    assert.equal(found.command, process.execPath);
    assert.deepEqual(found.args, [targetJs]);
    assert.equal(found.installationSource, 'User configuration');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('win32 skips no-extension shebang script candidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-shebang-test-'));
  const shebangFile = join(dir, 'codex');
  const exeFile = join(dir, 'codex.exe');
  writeFileSync(shebangFile, '#!/bin/sh\necho "unix shim"\n');
  writeFileSync(exeFile, 'stub');

  try {
    const definition = CODING_RUNNER_REGISTRY.find((row) => row.id === 'codex');
    const found = await resolveHarnessExecutable(definition, {
      env: { PATH: dir },
      platform: 'win32',
      home: dir,
    });
    assert.equal(found.executable, exeFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectAllHarnesses and resolveHarnessExecutable honor configuredPath ahead of env override', async () => {
  clearHarnessProbeCache();
  const dir = mkdtempSync(join(tmpdir(), 'orbit-config-path-test-'));
  const configuredExe = join(dir, 'configured-opencode.exe');
  const envExe = join(dir, 'env-opencode.exe');
  writeFileSync(configuredExe, 'stub');
  writeFileSync(envExe, 'stub');

  try {
    const spawnImpl = (command, args) => {
      if (command === configuredExe) return fakeChild({ stdout: 'opencode 1.9.0\n' });
      return fakeChild({ stdout: 'opencode 1.0.0\n' });
    };
    const result = await inspectHarness('opencode', {
      configuredPath: configuredExe,
      env: { ORBIT_OPENCODE_BIN: envExe },
      force: true,
      spawnImpl,
    });
    assert.equal(result.executable, configuredExe);
    assert.equal(result.installationSource, 'User configuration');
    assert.equal(result.version, '1.9.0');

    const all = await inspectAllHarnesses({
      configuredPaths: { opencode: configuredExe },
      env: { ORBIT_OPENCODE_BIN: envExe },
      force: true,
      spawnImpl,
    });
    const openCodeCard = all.harnesses.find((h) => h.id === 'opencode');
    assert.equal(openCodeCard.executable, configuredExe);
    assert.equal(openCodeCard.installationSource, 'User configuration');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

