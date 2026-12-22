import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from '../src/managed-child-process.js';
import { join } from 'node:path';
import { spawnProbePtyOffThread } from '../src/probe-pty-worker-client.js';
import { buildAgentCliChildEnv } from '../src/agent-cli-spawn.js';
import { stripTerminalText } from '../src/interactive-cli-turn.js';

test('benchmark terminal runs a piped cmd.exe grandchild and returns the Node version', { skip: process.platform !== 'win32' }, async t => {
  const env = buildAgentCliChildEnv({ mode: 'benchmark' });
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const embeddingPids = () => execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop';",
    `Get-CimInstance Win32_Process -Filter "Name='WindowsTerminal.exe' OR Name='OpenConsole.exe'"`,
    "| Where-Object CommandLine -Match '-Embedding' | Select-Object -ExpandProperty ProcessId",
  ].join(' ')], { windowsHide: true, encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
  const before = new Set(embeddingPids());
  assert.equal(env.ComSpec, join(process.env.SystemRoot, 'System32', 'cmd.exe'));
  // Match the observed tool boundary: the CLI captures PowerShell's pipes and
  // PowerShell launches the executable. A direct cmd child passes even before the fix.
  const script = `
    const args = ['-NoProfile', '-NonInteractive', '-Command', '& $env:ComSpec /d /c node -v; exit $LASTEXITCODE'];
    const result = require('node:child_process').spawnSync(process.argv[1], args, { encoding: 'utf8' });
    console.log('grandchild=' + result.status + ':' + result.stdout.trim());
    process.exitCode = result.status ?? 1;
  `;
  const child = await spawnProbePtyOffThread({ command: 'node', args: ['-e', script, shell], cwd: process.cwd(), env, useConpty: true, agentLabel: 'benchmark-grandchild' });
  let output = '';
  child.onData(data => { output += data; });
  t.after(() => child.kill());
  const exit = await new Promise(resolve => child.onExit(resolve));
  assert.equal(exit.exitCode, 0, stripTerminalText(output));
  assert.match(stripTerminalText(output), /grandchild=0:v\d+\.\d+\.\d+/);
  assert.deepEqual(embeddingPids().filter(pid => !before.has(pid)), []);
  t.diagnostic(stripTerminalText(output).trim());
});
