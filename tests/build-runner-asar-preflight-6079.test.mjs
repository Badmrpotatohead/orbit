import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import {
  findWindowsLockingProcesses,
  isOrbitLockHolder,
  preflightOrbitSelfBuildOutput,
} from '../src/modules/build-runner.js';

test('#6385: a space-containing path is embedded in the Restart Manager command', () => {
  const calls = [];
  const filePath = 'C:/Sivants Projects/Orbit/dist/win-unpacked/resources/app.asar';
  const holders = findWindowsLockingProcesses(filePath, {
    platform: 'win32',
    spawn: (...args) => {
      calls.push(args);
      return { status: 0, stdout: '[]', stderr: '' };
    },
  });
  assert.deepEqual(holders, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(calls[0][1][3], /C:\/Sivants Projects\/Orbit\/dist\/win-unpacked\/resources\/app\.asar/);
  assert.equal(calls[0][1].length, 4);
});

test('#6385: an Electron holder is classified from its executable path under the Orbit checkout', () => {
  assert.equal(isOrbitLockHolder({
    name: 'Electron',
    path: 'C:/Sivants Projects/Orbit/node_modules/electron/dist/electron.exe',
  }), true);
});

test('#6385: a non-Orbit holder is routed to Task Manager', () => {
  const asar = join('C:/orbit', 'dist', 'win-unpacked', 'resources', 'app.asar');
  assert.throws(() => preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => path === asar,
    rename: () => { throw new Error('sharing violation'); },
    remove: () => { throw new Error('must not remove a locked husk'); },
    lockingProcesses: () => [{ pid: 4242, name: 'Electron', path: 'C:/Program Files/Electron/electron.exe' }],
  }), error => {
    assert.match(error.message, /electron\.exe \(PID 4242\)/i);
    assert.match(error.message, /Task Manager/);
    assert.doesNotMatch(error.message, /Quit Orbit completely/);
    return true;
  });
});

test('#6385: detector failures are logged and remain distinct from an empty holder list', () => {
  const warnings = [];
  const result = findWindowsLockingProcesses('C:/Sivants Projects/Orbit/dist/app.asar', {
    platform: 'win32',
    log: { warn: message => warnings.push(message) },
    spawn: () => ({ status: 17, stdout: '', stderr: 'Restart Manager unavailable' }),
  });
  assert.equal(result, null);
  assert.deepEqual(warnings, ['[build-lock] Restart Manager detector failed exit=17: Restart Manager unavailable']);
});

test('#6385: detector failure is visible in the preflight error instead of becoming an unidentified holder', () => {
  const asar = join('C:/orbit', 'dist', 'win-unpacked', 'resources', 'app.asar');
  const warnings = [];
  assert.throws(() => preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => path === asar,
    rename: () => { throw new Error('sharing violation'); },
    lockingProcesses: () => null,
    log: { warn: message => warnings.push(message) },
  }), error => {
    assert.equal(error.detectorFailed, true);
    assert.match(error.message, /Restart Manager detector failed/);
    assert.doesNotMatch(error.message, /unidentified process/);
    return true;
  });
  assert.deepEqual(warnings, []);
});

test('#6385: a known non-Orbit reader is named without telling the operator to restart Orbit', () => {
  const asar = join('C:/orbit', 'dist', 'win-unpacked', 'resources', 'app.asar');
  assert.throws(() => preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => path === asar,
    rename: () => { const error = new Error('sharing violation'); error.code = 'EPERM'; throw error; },
    remove: () => { throw new Error('must not remove a locked husk'); },
    lockingProcesses: () => [{ pid: 4242, name: 'notepad.exe' }],
  }), error => {
    assert.match(error.message, /notepad\.exe \(PID 4242\)/);
    assert.doesNotMatch(error.message, /Restart Orbit/);
    return true;
  });
});

test('#6385: an unidentified lock holder is not attributed to Orbit', () => {
  const asar = join('C:/orbit', 'dist', 'win-unpacked', 'resources', 'app.asar');
  assert.throws(() => preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => path === asar,
    rename: () => { throw new Error('sharing violation'); },
    remove: () => { throw new Error('must not remove a locked husk'); },
    lockingProcesses: () => [],
  }), error => {
    assert.match(error.message, /unidentified process/);
    assert.doesNotMatch(error.message, /Restart Orbit/);
    return true;
  });
});

test('#6385: a known Orbit holder gets the quit-delete-relaunch remedy and names its PID', () => {
  const asar = join('C:/orbit', 'dist', 'win-unpacked', 'resources', 'app.asar');
  assert.throws(() => preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => path === asar,
    rename: () => { throw new Error('sharing violation'); },
    remove: () => { throw new Error('must not remove a locked husk'); },
    lockingProcesses: () => [{ pid: 4242, name: 'Electron', path: 'C:/Orbit/node_modules/electron/dist/electron.exe' }],
  }), /electron\.exe \(PID 4242\).*Quit Orbit completely, delete dist\\win-unpacked while Orbit is closed, relaunch Orbit/);
});

test('#6079: clean self-build output removes stale win-unpacked husk', () => {
  const unpacked = join('C:/orbit', 'dist', 'win-unpacked');
  const asar = join(unpacked, 'resources', 'app.asar');
  const existing = new Set([unpacked, asar]);
  const renamed = [];
  const result = preflightOrbitSelfBuildOutput('C:/orbit', {
    platform: 'win32',
    exists: path => existing.has(path),
    rename: (from, to) => { renamed.push([from, to]); existing.delete(from); existing.add(to); },
    remove: path => { assert.equal(path, unpacked); existing.delete(unpacked); existing.delete(asar); },
  });
  assert.equal(result.ok, true);
  assert.equal(renamed.length, 2);
  assert.equal(existing.has(unpacked), false);
});
