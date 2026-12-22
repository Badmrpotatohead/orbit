import assert from 'node:assert/strict';
import test from 'node:test';

import { runMemtraceExactVersionInstall } from '../src/memtrace-install.js';

const target = { prefix: 'C:\\temp\\memtrace-tools' };

test('Memtrace update invokes npm with the exact requested package spec', async () => {
  const calls = [];
  const result = await runMemtraceExactVersionInstall({
    version: '1.1.8',
    target,
    platform: 'win32',
    runNpm: async options => {
      calls.push(options);
      return { code: 0, stdout: '', stderr: '' };
    },
    resolveInstalled: () => ({ packageRoot: `${target.prefix}\\node_modules\\memtrace`, source: 'test' }),
    readInstalledVersion: () => '1.1.8',
  });

  assert.equal(result.version, '1.1.8');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'npm.cmd');
  assert.ok(calls[0].args.includes('memtrace@1.1.8'));
  assert.ok(calls[0].args.includes('--package-lock=false'));
  assert.equal(calls[0].args[calls[0].args.indexOf('memtrace@1.1.8')], 'memtrace@1.1.8');
});

test('Memtrace update reports the resolved version and exact command on mismatch', async () => {
  await assert.rejects(
    runMemtraceExactVersionInstall({
      version: '1.1.8',
      target,
      platform: 'win32',
      runNpm: async () => ({ code: 0, stdout: '', stderr: '' }),
      resolveInstalled: () => ({ packageRoot: `${target.prefix}\\node_modules\\memtrace`, source: 'test' }),
      readInstalledVersion: () => '1.1.6',
    }),
    error => {
      assert.match(error.message, /v1\.1\.6/);
      assert.match(error.message, /v1\.1\.8/);
      assert.match(error.message, /npm\.cmd install memtrace@1\.1\.8/);
      return true;
    },
  );
});
