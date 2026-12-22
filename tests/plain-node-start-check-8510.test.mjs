import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  assertServerRuntimeNativeCompatible,
  isPlainNodeRuntime,
  mayAutoHealBetterSqlite3,
} from '../src/server-runtime-check.js';

const ELECTRON = { electron: '33.4.11', modules: '130', node: '20.18.3' };
const PLAIN_NODE = { modules: '127', node: '22.12.0' };

function counters() {
  const calls = { abi: 0, probe: 0 };
  return {
    calls,
    abi: (abi = 130) => () => { calls.abi += 1; return { abi, source: 'fake' }; },
    probeOk: () => { calls.probe += 1; },
    probeFail: () => {
      calls.probe += 1;
      throw new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 130.');
    },
  };
}

test('#8510 Electron with the matching ABI passes without probing', () => {
  const c = counters();
  const result = assertServerRuntimeNativeCompatible({
    versions: ELECTRON, getExpectedElectronAbi: c.abi(130), probeNativeLoad: c.probeOk,
  });
  assert.deepEqual(result, { runtime: 'electron' });
  assert.equal(c.calls.abi, 1);
  assert.equal(c.calls.probe, 0);
});

test('#8510 Electron with a mismatched ABI throws the pre-existing error text', () => {
  const c = counters();
  const expected =
    "Orbit's server must run under Electron's Node (module ABI 131, fake) " +
    'but is running under ABI 130 \u00e2\u20ac\u201d launch Orbit with `npm start`, not `node src/index.js` / `npm run orbit`.';
  assert.throws(
    () => assertServerRuntimeNativeCompatible({
      versions: ELECTRON, getExpectedElectronAbi: c.abi(131), probeNativeLoad: c.probeOk,
    }),
    (err) => err.message === expected,
  );
  assert.equal(c.calls.probe, 0);
});

test('#8510 ELECTRON_RUN_AS_NODE-style versions still count as Electron', () => {
  // Electron-as-Node keeps process.versions.electron, so it stays on the ABI rule.
  assert.equal(isPlainNodeRuntime(ELECTRON), false);
  assert.equal(mayAutoHealBetterSqlite3(ELECTRON), true);
  assert.equal(isPlainNodeRuntime(PLAIN_NODE), true);
  assert.equal(mayAutoHealBetterSqlite3(PLAIN_NODE), false);
});

test('#8510 plain Node with a working probe passes and never consults the Electron ABI', () => {
  const c = counters();
  const result = assertServerRuntimeNativeCompatible({
    versions: PLAIN_NODE, getExpectedElectronAbi: c.abi(130), probeNativeLoad: c.probeOk,
  });
  assert.deepEqual(result, { runtime: 'node' });
  assert.equal(c.calls.abi, 0);
  assert.equal(c.calls.probe, 1);
});

test('#8510 plain Node with a failing probe throws a clear error and never auto-heals', () => {
  const c = counters();
  assert.throws(
    () => assertServerRuntimeNativeCompatible({
      versions: PLAIN_NODE, getExpectedElectronAbi: c.abi(130), probeNativeLoad: c.probeFail,
    }),
    (err) => /plain Node\.js v22\.12\.0 \(module ABI 127\)/.test(err.message)
      && /built for a different runtime/.test(err.message)
      && /npm run sqlite:plain-node/.test(err.message)
      && !/npm rebuild better-sqlite3/.test(err.message)
      && /NODE_MODULE_VERSION 130/.test(err.message),
  );
  assert.equal(c.calls.abi, 0);
  assert.equal(mayAutoHealBetterSqlite3(PLAIN_NODE), false);
});

test('#8510 startOrbit wires the guard and blocks auto-heal under plain Node', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('export async function startOrbit(');
  const body = server.slice(start, server.indexOf('_bootMarks.sqlite =', start));
  assert.match(body, /assertServerRuntimeNativeCompatible\(\{\s*versions: process\.versions,\s*getExpectedElectronAbi: _getExpectedElectronAbi,/);
  const block = body.indexOf('if (!mayAutoHealBetterSqlite3(process.versions))');
  const heal = body.indexOf('await _autoHealBetterSqlite3()');
  const wsl = body.indexOf("if (_runtimeMode.kind === 'wsl-node') {\n          throw");
  assert.ok(block > 0 && heal > 0 && wsl > 0);
  assert.ok(wsl < block && block < heal, 'plain-Node block sits after the wsl-node throw and before the Electron auto-heal');
});

test('#8510 daemon still prefers a bundled Electron binary when one is installed', () => {
  // A plain-Node CLI on a desktop checkout keeps launching the daemon under the
  // bundled Electron (unchanged). Only an install with no Electron binary falls
  // through to process.execPath and reaches the plain-Node guard.
  const daemon = readFileSync(new URL('../src/daemon.js', import.meta.url), 'utf8');
  assert.match(daemon, /'electron', 'dist'/);
  assert.match(daemon, /return process\.execPath;/);
});
