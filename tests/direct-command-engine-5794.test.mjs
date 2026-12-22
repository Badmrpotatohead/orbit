import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CommandEngineError,
  _directCommandInternalsForTests,
  buildCommandEnvironment,
  clearDirectCommandIdempotencyForTests,
  createLocalAuthority,
  resolveCommandCwd,
  resolveNativeExecutable,
  runDirectCommand,
  startDirectCommand,
  validateCommandSpecV1,
  verifyResolvedExecutable,
} from '../src/direct-command-engine.js';
import {
  LOCAL_TYPED_COMMAND_CAPABILITIES,
  TYPED_COMMAND_RESULT_CAPABILITY,
  TYPED_COMMAND_SPEC_CAPABILITY,
} from '../src/command-capabilities.js';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-command-5794-'));
const nestedCwd = join(fixtureRoot, 'nested');
mkdirSync(nestedCwd);

const platform = process.platform === 'win32' ? 'windows' : process.platform;
const authority = createLocalAuthority({
  nodeId: 'test-local',
  projectRoot: fixtureRoot,
  platform,
  nodeKind: 'desktop',
});

function spec(overrides = {}) {
  const base = {
    schemaVersion: 1,
    mode: 'exec',
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("ok")'],
    cwd: { base: 'project', relative: '.' },
    environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    owner: {
      source: 'project-authority',
      nodeId: authority.nodeId,
      platform: authority.platform,
      nodeKind: authority.nodeKind,
    },
    timeout: { milliseconds: 5000, graceMilliseconds: 250 },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      maxLogBytes: 8192,
    },
    label: 'test command',
  };
  return {
    ...base,
    ...overrides,
    cwd: overrides.cwd || base.cwd,
    environment: overrides.environment || base.environment,
    owner: overrides.owner || base.owner,
    timeout: overrides.timeout || base.timeout,
    output: overrides.output || base.output,
  };
}

function expectCode(fn, code) {
  assert.throws(fn, error => error instanceof CommandEngineError && error.code === code);
}

test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
test.beforeEach(() => clearDirectCommandIdempotencyForTests());

test('capability layer exposes both typed protocol identifiers', () => {
  assert.deepEqual(
    LOCAL_TYPED_COMMAND_CAPABILITIES,
    [TYPED_COMMAND_SPEC_CAPABILITY, TYPED_COMMAND_RESULT_CAPABILITY],
  );
});

test('CommandSpecV1 accepts exact exec shape and preserves every argv element', () => {
  const args = ['', ' ', '雪', '"quoted"', 'a b', '$HOME', '&&', '|', ';', '*', '--flag=value'];
  const normalized = validateCommandSpecV1(spec({ args }));
  assert.deepEqual(normalized.args, args);
  assert.notEqual(normalized.args, args);
});

test('schema rejects unknown version, mode, fields, and all shell fields', () => {
  expectCode(() => validateCommandSpecV1(spec({ schemaVersion: 2 })), 'command_schema_unsupported');
  expectCode(() => validateCommandSpecV1(spec({ mode: 'shell' })), 'command_mode_unsupported');
  expectCode(() => validateCommandSpecV1({ ...spec(), command: 'node -v' }), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1({ ...spec(), shell: false }), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1({ ...spec(), surprise: true }), 'command_validation_failed');
});

test('schema rejects invalid owner, timeout, output, cwd, PATH, and environment shapes', () => {
  expectCode(() => validateCommandSpecV1(spec({ cwd: { base: 'absolute', relative: '.' } })), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1(spec({ timeout: { milliseconds: 0, graceMilliseconds: 0 } })), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1(spec({ output: { ...spec().output, encoding: 'latin1' } })), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1(spec({
    owner: { ...spec().owner, nodeId: '' },
  })), 'command_validation_failed');
  expectCode(() => validateCommandSpecV1(spec({
    environment: {
      inherit: 'orbit-safe-v1',
      set: { PATH: { kind: 'literal', value: '/attacker' } },
      unset: [],
    },
  })), 'command_validation_failed');
});

test('cwd is canonical, contained, and authority-owned', () => {
  assert.equal(resolveCommandCwd(validateCommandSpecV1(spec()), authority), fixtureRoot);
  assert.equal(
    resolveCommandCwd(validateCommandSpecV1(spec({ cwd: { base: 'project', relative: 'nested' } })), authority),
    nestedCwd,
  );
  expectCode(
    () => resolveCommandCwd(validateCommandSpecV1(spec({ cwd: { base: 'project', relative: '../escape' } })), authority),
    'unsafe_cwd',
  );
  expectCode(
    () => resolveCommandCwd(validateCommandSpecV1(spec({
      owner: { ...spec().owner, nodeId: 'other-node' },
    })), authority),
    'command_platform_incompatible',
  );
});

test('preflight rejection is a typed idempotent terminal result and never spawns', async () => {
  let launches = 0;
  const options = {
    spec: spec({ cwd: { base: 'project', relative: '../escape' } }),
    authority,
    requestKey: 'rejected-preflight',
    spawnImpl: () => {
      launches += 1;
      throw new Error('must not spawn');
    },
  };
  const first = await startDirectCommand(options);
  const second = await startDirectCommand({
    ...options,
    spec: spec({ args: ['-e', 'process.exit(0)'] }),
  });
  assert.equal(first, second);
  assert.equal((await first.result).outcome, 'unsafe_cwd');
  assert.equal(launches, 0);
});

test('cwd symlink escape is rejected where symlinks are available', t => {
  const link = join(fixtureRoot, 'escape-link');
  try {
    symlinkSync(tmpdir(), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlink creation unavailable');
    return;
  }
  expectCode(
    () => resolveCommandCwd(validateCommandSpecV1(spec({ cwd: { base: 'project', relative: 'escape-link' } })), authority),
    'unsafe_cwd',
  );
});

test('native executable resolves, missing executable is distinct, and replacement is detected', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  assert.equal(resolution.path.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(resolution.resolutionSource, 'absolute');
  assert.equal(verifyResolvedExecutable(resolution), true);
  await assert.rejects(
    resolveNativeExecutable('orbit-certainly-missing-5794', authority),
    error => error.code === 'executable_missing',
  );

  const mutable = join(fixtureRoot, process.platform === 'win32' ? 'mutable.exe' : 'mutable');
  writeFileSync(mutable, '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(mutable, 0o755);
    const mutableResolution = await resolveNativeExecutable(mutable, authority);
    writeFileSync(mutable, '#!/bin/sh\nexit 1\n');
    expectCode(() => verifyResolvedExecutable(mutableResolution), 'unsafe_executable');
    const invalidType = join(fixtureRoot, 'invalid-executable-type');
    writeFileSync(invalidType, 'plain text without a native header\n');
    chmodSync(invalidType, 0o755);
    await assert.rejects(
      resolveNativeExecutable(invalidType, authority),
      error => error.code === 'unsafe_executable',
    );
  }
});

test('native executable format checks preserve Windows, macOS, and Linux program types', () => {
  const { validExecutableType } = _directCommandInternalsForTests;
  assert.equal(validExecutableType(Buffer.from('MZfixture'), 'windows'), true);
  assert.equal(validExecutableType(Buffer.from([0x7f, 0x45, 0x4c, 0x46]), 'linux'), true);
  assert.equal(validExecutableType(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), 'darwin'), true);
  assert.equal(validExecutableType(Buffer.from('#!/bin/sh\n'), 'linux'), true);
  assert.equal(validExecutableType(Buffer.from('#!/bin/sh\n'), 'darwin'), true);
  assert.equal(validExecutableType(Buffer.from('#!cmd.exe\r\n'), 'windows'), false);
  assert.equal(validExecutableType(Buffer.from('MZfixture'), 'linux'), false);
  assert.equal(validExecutableType(Buffer.from([0x7f, 0x45, 0x4c, 0x46]), 'darwin'), false);
});

test('sanitized PATH rejects temporary-directory hijacks and unsafe interpreter chains', async t => {
  const hijackDir = join(fixtureRoot, 'hijack-bin');
  mkdirSync(hijackDir);
  const hijackName = process.platform === 'win32' ? 'aider.exe' : 'aider';
  const hijackPath = join(hijackDir, hijackName);
  writeFileSync(hijackPath, '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(hijackDir, 0o777);
    chmodSync(hijackPath, 0o755);
  }
  await assert.rejects(
    resolveNativeExecutable('aider', authority, { pathValue: hijackDir }),
    error => error.code === 'executable_missing',
  );

  if (process.platform === 'win32') {
    t.diagnostic('POSIX shebang-chain escape check is not applicable on Windows');
    return;
  }
  const unsafeInterpreter = join(fixtureRoot, 'unsafe-interpreter');
  const script = join(fixtureRoot, 'script-with-unsafe-interpreter');
  writeFileSync(unsafeInterpreter, '#!/bin/sh\nexit 0\n');
  writeFileSync(script, `#!${unsafeInterpreter}\nexit 0\n`);
  const { chmodSync } = await import('node:fs');
  chmodSync(unsafeInterpreter, 0o755);
  chmodSync(script, 0o755);
  writeFileSync(unsafeInterpreter, `#!${script}\nexit 0\n`);
  await assert.rejects(
    resolveNativeExecutable(script, authority),
    error => error.code === 'unsafe_executable',
  );
});

test('WSL rejects Windows mounts, aliases, suffixes, and unavailable/unsupported authorities before spawn', async () => {
  const wslAuthority = createLocalAuthority({
    nodeId: 'wsl:Ubuntu-22.04',
    projectRoot: '/home/orbit/project',
    platform: 'linux',
    nodeKind: 'wsl',
  });
  for (const executable of [
    '/mnt/c/Windows/System32/cmd.exe',
    '\\\\server\\share\\aider.exe',
    '\\\\wsl$\\Ubuntu-22.04\\usr\\bin\\aider',
    '/usr/local/bin/aider.cmd',
    '/usr/local/bin/aider.bat',
    '/usr/local/bin/aider.ps1',
  ]) {
    await assert.rejects(resolveNativeExecutable(executable, wslAuthority), error => error.code === 'unsafe_executable');
  }
  const unavailable = { ...authority, available: false };
  const unsupported = { ...authority, capabilities: [] };
  assert.equal((await runDirectCommand({ spec: spec(), authority: unavailable, requestKey: 'unavailable' })).outcome, 'node_unavailable');
  assert.equal((await runDirectCommand({ spec: spec(), authority: unsupported, requestKey: 'unsupported' })).outcome, 'command_protocol_unsupported');
});

test('secret references resolve at runtime, remain redacted, and missing secrets fail closed', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const secretSpec = validateCommandSpecV1(spec({
    args: ['-e', 'process.stdout.write(process.env.TEST_SECRET)'],
    environment: {
      inherit: 'orbit-safe-v1',
      set: { TEST_SECRET: { kind: 'secretRef', service: 'test-vault', field: 'token' } },
      unset: [],
    },
  }));
  const built = await buildCommandEnvironment(secretSpec, resolution, {
    resolveSecret: async () => 'not-for-logs-5794',
  });
  assert.equal(built.env.TEST_SECRET, 'not-for-logs-5794');
  const audits = [];
  const result = await runDirectCommand({
    spec: secretSpec,
    authority,
    resolvedExecutable: resolution,
    requestKey: 'secret-success',
    resolveSecret: async () => 'not-for-logs-5794',
    audit: record => audits.push(record),
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.stdout, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(audits), /not-for-logs-5794/);
  assert.match(JSON.stringify(audits), /test-vault/);

  const missing = await runDirectCommand({
    spec: secretSpec,
    authority,
    resolvedExecutable: resolution,
    requestKey: 'secret-missing',
    resolveSecret: async () => null,
  });
  assert.equal(missing.outcome, 'secret_unavailable');
});

test('secret redaction survives stdout and callback chunk boundaries', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const secret = 'chunk-boundary-secret-5794';
  const streamed = [];
  const splitSpec = validateCommandSpecV1(spec({
    args: [
      '-e',
      'const s=process.env.TEST_SECRET;process.stdout.write(s.slice(0,7));setTimeout(()=>process.stdout.write(s.slice(7)),30)',
    ],
    environment: {
      inherit: 'orbit-safe-v1',
      set: { TEST_SECRET: { kind: 'secretRef', service: 'test-vault', field: 'token' } },
      unset: [],
    },
  }));
  const result = await runDirectCommand({
    spec: splitSpec,
    authority,
    resolvedExecutable: resolution,
    requestKey: 'secret-split',
    resolveSecret: async () => secret,
    onStdout: chunk => streamed.push(chunk.toString('utf8')),
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.stdout, '[REDACTED]');
  assert.equal(streamed.join(''), '[REDACTED]');
  assert.doesNotMatch(JSON.stringify({ result, streamed }), /chunk-boundary-secret-5794/);
});

test('direct execution preserves metacharacters as inert arguments with shell false', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const literalArgs = ['a b', '$HOME', '&&', '|', ';', '"quoted"', '雪'];
  const result = await runDirectCommand({
    spec: spec({
      args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...literalArgs],
    }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'argv',
  });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(JSON.parse(result.stdout), literalArgs);
});

test('success, nonzero, spawn failure, and bounded output return typed results', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const success = await runDirectCommand({
    spec: spec(),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'success',
  });
  assert.equal(success.outcome, 'completed');
  assert.equal(success.exitCode, 0);

  const nonzero = await runDirectCommand({
    spec: spec({ args: ['-e', 'process.stderr.write("bad");process.exit(7)'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'nonzero',
  });
  assert.equal(nonzero.outcome, 'nonzero_exit');
  assert.equal(nonzero.exitCode, 7);

  const failed = await runDirectCommand({
    spec: spec(),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'spawn-failure',
    spawnImpl: () => { throw new Error('native detail must not leak'); },
  });
  assert.equal(failed.outcome, 'failed_to_spawn');
  assert.doesNotMatch(JSON.stringify(failed), /native detail/);

  const bounded = await runDirectCommand({
    spec: spec({
      args: ['-e', 'process.stdout.write("x".repeat(100000));process.stderr.write("y".repeat(100000))'],
      output: { ...spec().output, maxStdoutBytes: 128, maxStderrBytes: 128, maxLogBytes: 64 },
    }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'bounded',
  });
  assert.equal(bounded.outcome, 'completed');
  assert.equal(bounded.outputTruncated, true);
  assert.ok(Buffer.byteLength(bounded.stdout) <= 128);
  assert.ok(Buffer.byteLength(bounded.stderr) <= 128);
});

test('timeout, cancellation, close race, idempotency, and node loss have one terminal owner', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const timeout = await runDirectCommand({
    spec: spec({
      args: ['-e', 'setInterval(()=>{},1000)'],
      timeout: { milliseconds: 100, graceMilliseconds: 100 },
    }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'timeout',
  });
  assert.ok(['timed_out', 'killed_after_grace'].includes(timeout.outcome));
  assert.equal(timeout.timedOut, true);

  const cancelHandle = await startDirectCommand({
    spec: spec({ args: ['-e', 'setInterval(()=>{},1000)'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'cancel',
  });
  const cancelled = await cancelHandle.cancel();
  assert.ok(['cancelled', 'killed_after_grace'].includes(cancelled.outcome));
  assert.equal(cancelled.cancelled, true);
  assert.equal(await cancelHandle.result, cancelled);

  const first = await startDirectCommand({
    spec: spec({ args: ['-e', 'setTimeout(()=>{},200)'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'same-request',
  });
  const second = await startDirectCommand({
    spec: spec({ args: ['-e', 'throw new Error("must not launch")'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'same-request',
  });
  assert.equal(first, second);
  await first.cancel();

  const lostHandle = await startDirectCommand({
    spec: spec({ args: ['-e', 'setInterval(()=>{},1000)'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'node-lost',
  });
  const lost = await lostHandle.markNodeLost();
  assert.equal(lost.outcome, 'node_lost');
  assert.equal(lost.requestKey, 'node-lost');
});

test('cancellation owns and cleans the spawned process tree', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const handle = await startDirectCommand({
    spec: spec({
      args: [
        '-e',
        'const{spawn}=require("child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});process.stdout.write(String(c.pid));setInterval(()=>{},1000)',
      ],
      timeout: { milliseconds: 5000, graceMilliseconds: 1000 },
    }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'tree-cleanup',
  });
  await new Promise(resolveDelay => setTimeout(resolveDelay, 150));
  const cancelled = await handle.cancel();
  assert.equal(cancelled.cancelled, true);
  const descendantPid = Number(cancelled.stdout);
  assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
  await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  assert.throws(() => process.kill(descendantPid, 0));
});

test('audit evidence is structured, bounded, and proves no fallback', async () => {
  const resolution = await resolveNativeExecutable(process.execPath, authority);
  const audits = [];
  const result = await runDirectCommand({
    spec: spec({ args: ['-e', 'process.stdout.write("audit")'] }),
    authority,
    resolvedExecutable: resolution,
    requestKey: 'audit',
    site: 'test-site',
    project: 'fixture',
    audit: record => audits.push(record),
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(audits.length, 2);
  assert.equal(audits[0].decision, 'start');
  assert.equal(audits[0].processIdentity.pid > 0, true);
  assert.match(audits[0].processTreeIdentity, /^(?:pid|pgid):\d+$/);
  assert.equal(audits[1].decision, 'terminal');
  assert.equal(audits[1].fallbackAttempted, false);
  assert.equal(audits[1].fallbackNodeId, null);
  assert.equal(audits[1].argvCount, 2);
  assert.equal(audits[1].executable.resolutionSource, 'absolute');
  assert.equal(Object.hasOwn(audits[1], 'args'), false);
});

test('Aider production integration has one direct resolver and no executable shell path', async () => {
  const adapter = await import('../src/aider-direct-command.js');
  assert.equal(typeof adapter.prepareAiderDirectExecution, 'function');
  const serverSource = await import('node:fs').then(fs => fs.readFileSync(join(projectRoot, '..', 'src', 'server.js'), 'utf8'));
  const adapterSource = await import('node:fs').then(fs => fs.readFileSync(join(projectRoot, '..', 'src', 'aider-direct-command.js'), 'utf8'));
  assert.match(serverSource, /prepareAiderDirectExecution/);
  assert.match(serverSource, /aiderDirect\.probe/);
  assert.match(serverSource, /aiderDirect\.run/);
  assert.match(serverSource, /child\._orbitTypedCommandHandle = aiderRun/);
  assert.match(adapterSource, /resolvedExecutable = await resolveNativeExecutable\('aider'/);
  assert.match(adapterSource, /resolvedExecutable,/);
  assert.doesNotMatch(adapterSource, /shell\s*:/);
  const aiderRegion = serverSource.slice(
    serverSource.indexOf('async function executeOllamaLocal'),
    serverSource.indexOf('async function executeQubicThemedBuild'),
  );
  assert.doesNotMatch(aiderRegion, /spawnSync\('aider'/);
  assert.doesNotMatch(aiderRegion, /spawn\('aider'/);
  assert.doesNotMatch(aiderRegion, /shell\s*:\s*true/);
  assert.match(aiderRegion, /unlinkSync\(tmpFile\)/);
  assert.match(aiderRegion, /git.*status.*--porcelain/s);
  await assert.rejects(
    adapter.prepareAiderDirectExecution({
      projectRoot: fixtureRoot,
      host: 'http://127.0.0.1:11434',
      nodeId: authority.nodeId,
      nodeKind: authority.nodeKind,
      platform: authority.platform,
      pathValue: join(fixtureRoot, 'missing-aider-bin'),
    }),
    error => error.code === 'executable_missing',
  );
});

test('Phase 6B3 integrates release/build commands with the shared engine', async () => {
  const fs = await import('node:fs');
  const servers = fs.readFileSync(join(projectRoot, '..', 'src', 'servers.js'), 'utf8');
  const builds = fs.readFileSync(join(projectRoot, '..', 'src', 'modules', 'build-runner.js'), 'utf8');
  assert.match(servers, /direct-command-engine/);
  assert.doesNotMatch(servers, /shell\s*:\s*true/);
  assert.match(builds, /direct-command-engine/);
  assert.match(builds, /startDirectCommand/);
  assert.doesNotMatch(builds, /shell\s*:\s*true/);
});
