import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  ImageStudioLaunchError,
  attachQuietImageStudioChildLogging,
  buildImageStudioChildArgs,
  buildImageStudioChildEnv,
  ORBIT_HOSTED_BG_REMOVAL_URL,
  loadImageStudioWindowSafely,
  prepareImageStudioLaunch,
  runIsolatedImageStudioLaunch,
  selectFreeImageStudioPort,
} from '../src/image-studio-process.js';

test('healthy shared backend is reused without probing ownership or spawning', async () => {
  let ownerProbes = 0;
  const launch = await prepareImageStudioLaunch({
    preferredPort: 4854,
    healthCheck: async (port) => ({ healthy: true, port, path: '/api/health' }),
    getPortOwner: () => {
      ownerProbes += 1;
      throw new Error('healthy backend ownership must not be probed for a bind');
    },
    log: () => {},
  });

  assert.equal(launch.action, 'reuse');
  assert.equal(launch.port, 4854);
  assert.equal(ownerProbes, 0);
});

test('alternate configured ports cannot bypass the shared backend probe', async () => {
  const healthProbes = [];
  const launch = await prepareImageStudioLaunch({
    preferredPort: 4856,
    healthCheck: async (port) => {
      healthProbes.push(port);
      return { healthy: true, port, path: '/api/health' };
    },
    getPortOwner: () => {
      throw new Error('healthy shared backend ownership must not be probed');
    },
    log: () => {},
  });

  assert.equal(launch.action, 'reuse');
  assert.equal(launch.port, 4854);
  assert.deepEqual(healthProbes, [4854]);
});

test('held backend is reused when its health probe recovers during a brief restart', async () => {
  let healthProbes = 0;
  const launch = await prepareImageStudioLaunch({
    healthCheck: async (port) => {
      healthProbes += 1;
      return { healthy: healthProbes >= 3, port, path: '/api/health' };
    },
    getPortOwner: () => ({ pid: 18292 }),
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(launch.action, 'reuse');
  assert.equal(healthProbes, 3);
});

test('held unhealthy backend reports its PID only after health retries are exhausted', async () => {
  let ownerProbes = 0;
  let healthProbes = 0;
  const owner = {
    pid: 18292,
    owner: { Name: 'node.exe' },
    parent: { Name: 'node.exe', CommandLine: 'PM2 daemon' },
    managedByPm2: true,
  };
  const launch = await prepareImageStudioLaunch({
    preferredPort: 4854,
    healthCheck: async (port) => {
      healthProbes += 1;
      return { healthy: false, port };
    },
    getPortOwner: () => {
      ownerProbes += 1;
      return owner;
    },
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(launch.action, 'unavailable');
  assert.equal(launch.port, 4854);
  assert.equal(ownerProbes, 1);
  assert.equal(healthProbes, 4);
  assert.match(launch.error, /PID 18292/);
  assert.match(launch.error, /PM2/);
  assert.match(launch.error, /left that process untouched/);
  assert.doesNotMatch(prepareImageStudioLaunch.toString(), /taskkill|killImageStudioTree|process\.kill/);
});

test('free shared-backend port spawns immediately without health retries', async () => {
  let healthProbes = 0;
  let sleepCalls = 0;
  const launch = await prepareImageStudioLaunch({
    healthCheck: async (port) => {
      healthProbes += 1;
      return { healthy: false, port };
    },
    getPortOwner: () => ({ pid: null, reason: 'free' }),
    sleep: async () => { sleepCalls += 1; },
    log: () => {},
  });

  assert.equal(launch.action, 'spawn');
  assert.equal(healthProbes, 1);
  assert.equal(sleepCalls, 0);
});

test('all Orbit-owned children load the single-backend guard before server.js', () => {
  assert.deepEqual(
    buildImageStudioChildArgs('C:\\Image Studio\\server.js', 4856, {
      guardPath: 'C:\\Orbit\\electron\\image-studio-single-backend-guard.cjs',
    }),
    [
      '--require',
      'C:\\Orbit\\electron\\image-studio-single-backend-guard.cjs',
      'C:\\Image Studio\\server.js',
      '--port',
      '4854',
    ],
  );
  const env = buildImageStudioChildEnv('C:\\Image Studio', 4856);
  assert.equal(env.ORBIT_IMAGE_STUDIO_PORT, '4854');
  assert.equal(env.ORBIT_IMAGE_STUDIO_BACKEND_PORT, '4854');
});

test('Image Studio is pointed at the hosted background-removal service unless one is already named', () => {
  const saved = process.env.IMAGE_STUDIO_BG_REMOVAL_URL;
  try {
    delete process.env.IMAGE_STUDIO_BG_REMOVAL_URL;
    const hosted = buildImageStudioChildEnv('/Image Studio', 4854);
    assert.equal(hosted.IMAGE_STUDIO_BG_REMOVAL_URL, ORBIT_HOSTED_BG_REMOVAL_URL);
    assert.match(hosted.IMAGE_STUDIO_BG_REMOVAL_URL, /^https:\/\//, 'packaged builds must never default to a localhost service');

    process.env.IMAGE_STUDIO_BG_REMOVAL_URL = 'http://127.0.0.1:4858';
    const local = buildImageStudioChildEnv('/Image Studio', 4854);
    assert.equal(local.IMAGE_STUDIO_BG_REMOVAL_URL, 'http://127.0.0.1:4858', 'a developer override wins');
  } finally {
    if (saved === undefined) delete process.env.IMAGE_STUDIO_BG_REMOVAL_URL;
    else process.env.IMAGE_STUDIO_BG_REMOVAL_URL = saved;
  }
});

test('free-port selection skips held ports and returns an unused port without binding', async () => {
  const probes = [];
  const selected = await selectFreeImageStudioPort([4854, 4855, 4856], {
    getPortOwner: (port) => {
      probes.push(port);
      return port === 4855 ? { port, pid: null, reason: 'free' } : { port, pid: 9000 + port };
    },
  });

  assert.equal(selected.port, 4855);
  assert.deepEqual(probes, [4854, 4855]);
});

test('window/load failure is contained and reporting dismissal cannot quit main', async () => {
  const app = { quitCalls: 0, quit() { this.quitCalls += 1; } };
  let reportCalls = 0;
  let destroyed = false;
  const mockWindow = new EventEmitter();
  mockWindow.webContents = new EventEmitter();
  mockWindow.isDestroyed = () => destroyed;
  mockWindow.loadURL = async (url) => {
    mockWindow.webContents.emit('did-fail-load', {}, -102, 'CONNECTION_REFUSED', url, true);
    throw new Error('ERR_CONNECTION_REFUSED');
  };
  mockWindow.destroy = () => {
    destroyed = true;
    mockWindow.emit('closed');
  };

  const result = await runIsolatedImageStudioLaunch({
    launch: () => loadImageStudioWindowSafely({
      createWindow: () => mockWindow,
      url: 'http://127.0.0.1:4854',
      isLiveWindow: (target) => !target.isDestroyed(),
      log: () => {},
    }),
    reportError: async (error) => {
      reportCalls += 1;
      assert.match(error.message, /CONNECTION_REFUSED/);
      // A dismissable error surface resolves; it never calls app.quit().
      return { response: 0 };
    },
    log: () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'IMAGE_STUDIO_WINDOW_LOAD_FAILED');
  assert.equal(destroyed, true);
  assert.equal(reportCalls, 1);
  assert.equal(app.quitCalls, 0);
});

test('child port collision is converted to local failure state instead of thrown', () => {
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() };
  let failure = null;
  assert.doesNotThrow(() => {
    attachQuietImageStudioChildLogging(child, {
      log: () => {},
      onFailure: (message) => { failure = message; },
    });
    child.stderr.emit('data', Buffer.from('EADDRINUSE: address already in use 127.0.0.1:4854'));
  });
  assert.match(failure, /EADDRINUSE/);
});

test('Orbit child guard refuses an alternate heavy-backend port', () => {
  const guardPath = fileURLToPath(new URL('../electron/image-studio-single-backend-guard.cjs', import.meta.url));
  const probe = spawnSync(process.execPath, [
    '--require',
    guardPath,
    '--eval',
    "const net=require('node:net');const server=net.createServer();server.once('error',(error)=>{console.log(error.code+':'+error.message);process.exit(error.code==='EADDRINUSE'?0:2);});server.listen(4855,'127.0.0.1');setTimeout(()=>process.exit(3),500);",
  ], {
    encoding: 'utf8',
    env: { ...process.env, ORBIT_IMAGE_STUDIO_BACKEND_PORT: '4854' },
    timeout: 2000,
  });

  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /EADDRINUSE:Orbit refused Image Studio alternate backend port 4855/);
});
