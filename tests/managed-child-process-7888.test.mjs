import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { execFile, headlessWindowsOptions, visibleWindowOptions, VISIBLE_WINDOW_CONTRACTS } from '../src/managed-child-process.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { scanTree, unmanagedImports, DIRECT_IMPORT_EXCEPTIONS } from '../scripts/lint-managed-child-process.mjs';

const require = createRequire(import.meta.url);

test('Windows launch options flow through one authority and visible UI has a named owner', () => {
  const options = { stdio: 'pipe', shell: false, encoding: 'utf8', timeout: 123, windowsHide: false };
  const normalized = headlessWindowsOptions(options, 'win32');
  assert.equal(normalized.windowsHide, true);
  assert.deepEqual({ ...normalized, windowsHide: false }, options);
  assert.equal(options.windowsHide, false, 'caller options are not mutated');
  const visible = headlessWindowsOptions(visibleWindowOptions(options, VISIBLE_WINDOW_CONTRACTS.browserController), 'win32');
  assert.equal(visible.windowsHide, false);
  assert.equal(headlessWindowsOptions(visibleWindowOptions({ windowsHide: true }, VISIBLE_WINDOW_CONTRACTS.projectTerminal), 'win32').windowsHide, true);
  assert.equal(Object.getOwnPropertySymbols(visible).length, 0, 'UI marker never reaches Node');
  assert.throws(() => visibleWindowOptions({}, 'anonymous'));
  assert.equal(headlessWindowsOptions(options, 'linux'), options);
  assert.equal(headlessWindowsOptions(options, 'darwin'), options);
});

test('promisified execFile preserves both streams through the authority', async () => {
  const result = await promisify(execFile)(process.execPath, ['-e',
    'process.stdout.write("stdout"); process.stderr.write("stderr")'], { encoding: 'utf8' });
  assert.deepEqual(result, { stdout: 'stdout', stderr: 'stderr' });
});

test('structural guard rejects unmanaged imports and permits only reviewed boundaries', () => {
  assert.deepEqual(scanTree(), []);
  assert.deepEqual(unmanagedImports("import { spawn } from 'node:child_process'; spawn('git');", 'src/new-worker.js'), [1]);
  assert.deepEqual(unmanagedImports("const cp = require('child_process'); cp.spawn('git');", 'src/new-worker.cjs'), [1]);
  assert.ok(DIRECT_IMPORT_EXCEPTIONS['src/agent-browser-preload.cjs'].includes('browser helper'));
});

test('Windows provider PTY keeps input, resize, and interruption through its native broker',
  { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
    const broker = createAgentPtyBroker();
    const options = (command, args) => ({
      nodePtyEntry: require.resolve('node-pty'), command, args,
      cwd: process.cwd(), env: { ...process.env, TERM: 'xterm-256color' },
      cols: 80, rows: 24, useConpty: true,
    });
    try {
      const input = await broker.spawn(options('powershell.exe', ['-NoProfile', '-Command',
        '$value = [Console]::ReadLine(); Write-Output ("INPUT_OK:" + $value)']));
      let output = '';
      input.onData(data => { output += data; });
      const inputExit = new Promise(resolve => input.onExit(resolve));
      input.resize(100, 30);
      input.write('hello\r');
      await inputExit;
      assert.match(output, /INPUT_OK:hello/);

      const interrupt = await broker.spawn(options('cmd.exe', ['/d', '/q', '/c', 'ping -t 127.0.0.1']));
      let pingOutput = '';
      let firstReply;
      const reply = new Promise(resolve => { firstReply = resolve; });
      interrupt.onData(data => {
        pingOutput += data;
        if (/Reply from|Request timed out/.test(pingOutput)) firstReply();
      });
      const interruptedExit = new Promise(resolve => interrupt.onExit(resolve));
      await reply;
      interrupt.write('\x03');
      await interruptedExit;
      assert.match(pingOutput, /Reply from|Request timed out/);
    } finally {
      broker.shutdown();
    }
  });
