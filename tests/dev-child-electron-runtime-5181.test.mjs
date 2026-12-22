import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServerChildLaunchSpec } from '../src/server-manager.js';

const serverManagerPath = new URL('../src/server-manager.js', import.meta.url);
const electronMainPath = new URL('../electron/main.js', import.meta.url);

test('dev server child uses Electron-as-Node instead of a system Node executable', async () => {
  // 48ae3ab (2026-08-17) made stopServer async for verified cleanup, which
  // invalidated the old string-slice boundary without changing this contract.
  const childEnv = { ORBIT_SERVER_MODE: '1' };
  const launch = createServerChildLaunchSpec({
    isPackaged: false,
    serverArgs: ['server-entry.js'],
    safeCwd: 'repo-root',
    reportDirectory: 'logs-dir',
    childEnv,
    platform: 'win32',
  });

  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args.slice(0, 3), [
    '--max-old-space-size=4096',
    '--report-on-fatalerror',
    '--report-uncaught-exception',
  ]);
  assert.equal(launch.args[3], '--report-directory=logs-dir');
  assert.equal(launch.args[4], 'server-entry.js');
  assert.equal(launch.options.cwd, 'repo-root');
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(launch.options.env.ORBIT_SERVER_MODE, '1');
  assert.equal(launch.options.windowsHide, true);
  assert.equal(Object.hasOwn(childEnv, 'ELECTRON_RUN_AS_NODE'), false, 'input env is not mutated');

  const packaged = createServerChildLaunchSpec({ isPackaged: true, childEnv: { ...childEnv, NODE_OPTIONS: '--trace-warnings' } });
  assert.equal(Object.hasOwn(packaged.options.env, 'ELECTRON_RUN_AS_NODE'), false);
  assert.equal(Object.hasOwn(packaged.options.env, 'NODE_OPTIONS'), false);
});

test('startup failure logs bounded child stdout, stderr, and exit details to orbit.log', async () => {
  const [serverManager, electronMain] = await Promise.all([
    readFile(serverManagerPath, 'utf8'),
    readFile(electronMainPath, 'utf8'),
  ]);

  assert.match(serverManager, /const STARTUP_CAPTURE_MAX_CHARS = 16_384;/);
  assert.match(serverManager, /captureStartupChildOutput\('stdout', d\)/);
  assert.match(serverManager, /captureStartupChildOutput\('stderr', d\)/);
  assert.match(serverManager, /appendFileSync\(orbitLog,[\s\S]*\[dev-server\]/);
  assert.match(serverManager, /exited before becoming online \(code=\$\{code \?\? 'null'\}, signal=\$\{signal \|\| 'null'\}\)/);
  assert.match(serverManager, /recordStartupFailure\(`Orbit server failed to start within/);
  assert.match(electronMain, /getDiagnostics: getStartupDiagnostics/);
  assert.match(electronMain, /isTerminal: \(\) => getServerState\(\) === 'error'/);
  assert.match(electronMain, /cleanupTerminalStartupFailure\(\)/);
});

test('ORBIT_DEV_CHILD_SERVER=0 keeps the in-process fallback available', async () => {
  const source = await readFile(electronMainPath, 'utf8');

  assert.match(source, /process\.env\.ORBIT_DEV_CHILD_SERVER !== '0'/);
  assert.match(source, /else if \(!app\.isPackaged\) \{\s*try \{\s*const \{ startOrbit \}/);
});
