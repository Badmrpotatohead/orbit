import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { __test__ } from '../src/codex-hook-pretrust.js';

const nodeExecutable = 'C:\\Program Files\\nodejs\\node.exe';
const helper = resolve('scripts/touch-run-heartbeat.mjs');
const shellCandidates = ['pwsh.exe', 'powershell.exe'];
const outerPowerShell = shellCandidates.find((name) => {
  const result = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true });
  return result.status === 0;
});
const canRunWindowsProcessTests = process.platform === 'win32'
  && statSync(nodeExecutable, { throwIfNoEntry: false })?.isFile()
  && outerPowerShell
  && spawnSync('where.exe', ['cmd.exe'], { encoding: 'utf8', windowsHide: true }).status === 0;

function temporaryHeartbeatRoot() {
  return mkdtempSync(join(tmpdir(), 'codex-hook-shell-8020-'));
}

function runThroughPowerShell(handlerCommand, env) {
  return spawnSync(outerPowerShell, ['-NoProfile', '-NonInteractive', '-Command', handlerCommand], {
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
  });
}

function runThroughCmd(handlerCommand, env) {
  return spawnSync('cmd.exe', ['/c', `"${handlerCommand}"`], {
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
    windowsVerbatimArguments: true,
  });
}

function cleanEnvironment(heartbeatPath) {
  const env = { ...process.env };
  if (heartbeatPath === undefined) delete env.ORBIT_TOOL_HEARTBEAT;
  else env.ORBIT_TOOL_HEARTBEAT = heartbeatPath;
  return env;
}

function assertSuccessfulHook(result, description) {
  assert.equal(result.error, undefined, `${description}: ${result.error?.message ?? ''}`);
  assert.equal(result.status, 0, `${description}: stderr=${result.stderr}`);
  assert.equal(result.stderr, '', `${description}: stderr`);
}

test('legacy quoted Node command fails under PowerShell when executable paths contain spaces', {
  skip: !canRunWindowsProcessTests && 'requires Windows, Node at the standard path, PowerShell, and cmd.exe',
}, () => {
  const root = temporaryHeartbeatRoot();
  try {
    const heartbeat = join(root, 'legacy', 'probe.heartbeat');
    const legacyCommand = `"${nodeExecutable}" "${helper}"`;
    const result = runThroughPowerShell(legacyCommand, cleanEnvironment(heartbeat));

    assert.notEqual(result.status, 0, `legacy command unexpectedly succeeded: ${result.stdout}`);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.stderr.length > 0, true, 'PowerShell should report the parse/invocation failure');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows hook command succeeds through PowerShell and cmd for heartbeat edge cases', {
  skip: !canRunWindowsProcessTests && 'requires Windows, Node at the standard path, PowerShell, and cmd.exe',
}, async (t) => {
  const root = temporaryHeartbeatRoot();
  const handler = __test__.heartbeatHandler(nodeExecutable, helper);
  assert.equal(handler.type, 'command');
  assert.equal(handler.command, `"${nodeExecutable}" "${helper}"`);
  assert.match(handler.commandWindows, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/]+=*$/);

  const cases = [
    { label: 'missing environment value', heartbeatPath: undefined, expectFile: false },
    { label: 'nested path with spaces and missing parent', heartbeatPath: join(root, 'nested folder', 'new run', 'probe.heartbeat'), expectFile: true },
    { label: 'non-heartbeat suffix', heartbeatPath: join(root, 'ignored.txt'), expectFile: false },
  ];
  const shells = [
    ['PowerShell', runThroughPowerShell],
    ['cmd.exe', runThroughCmd],
  ];

  try {
    for (const scenario of cases) {
      for (const [shellName, run] of shells) {
        await t.test(`${scenario.label} via ${shellName}`, () => {
          const result = run(handler.commandWindows, cleanEnvironment(scenario.heartbeatPath));
          assertSuccessfulHook(result, `${scenario.label} via ${shellName}`);
          if (scenario.expectFile) assert.equal(statSync(scenario.heartbeatPath).isFile(), true);
          else if (scenario.heartbeatPath !== undefined) {
            assert.equal(statSync(scenario.heartbeatPath, { throwIfNoEntry: false }), undefined);
          }
        });
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
