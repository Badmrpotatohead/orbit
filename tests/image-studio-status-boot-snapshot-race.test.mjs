// Image Studio status must never be answered from the boot snapshot.
//
// GET /image-studio/status used to read `config.imageStudio`, which the server
// resolves exactly once at boot. Electron spawns Image Studio and only then
// writes `image_studio` into the Orbit config; when the server is already
// online ("[startup] server is already online or starting - skipping redundant
// adopt/spawn") that write lands after the snapshot was taken. The snapshot
// never refreshes, so the endpoint returned `{configured:false}` for the whole
// process lifetime - without probing the port - while Image Studio was alive
// and healthy on 4854.
//
// src/server.js is ~75k lines and boots a server on import, so these tests
// extract the anchored, dependency-injected resolution pair verbatim from the
// file and exercise it in isolation. Against the old code the anchor does not
// exist and extraction fails, which is itself the regression signal.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const BEGIN = '// [orbit-test-anchor: image-studio-status]';
const END = '// [/orbit-test-anchor: image-studio-status]';

const serverSource = readFileSync(SERVER_PATH, 'utf8');

function extractAnchoredModule() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(
    start !== -1 && end > start,
    'src/server.js must expose the image-studio-status anchored region (resolveImageStudioConfig + computeImageStudioStatus)',
  );
  const body = serverSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-is-status-'));
  const file = join(dir, 'image-studio-status.mjs');
  writeFileSync(file, `${body}\nexport { resolveImageStudioConfig, computeImageStudioStatus };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

const { resolveImageStudioConfig, computeImageStudioStatus } = await extractAnchoredModule();

// ── Test doubles ────────────────────────────────────────────────────────────
const REG_PATH = '/home/u/.sivants/image-studio.json';

function makeResolver({ registration = null, registrationPathExists = true, orbitConfig = {}, existingPaths = [] } = {}) {
  const exists = new Set(existingPaths);
  return () => resolveImageStudioConfig({
    registrationPath: REG_PATH,
    fileExists: (p) => (p === REG_PATH ? Boolean(registration) && registrationPathExists : exists.has(p)),
    readFile: () => JSON.stringify(registration),
    readOrbitConfig: () => orbitConfig,
  });
}

function healthOn(...healthyPorts) {
  const seen = [];
  const check = async (port) => {
    seen.push(port);
    return healthyPorts.includes(port)
      ? { healthy: true, port, path: '/health', status: 200 }
      : { healthy: false, port };
  };
  check.probed = seen;
  return check;
}

const noBundle = { bundledPath: null, fileExists: () => false };

// ── Resolution precedence ───────────────────────────────────────────────────

test('a standalone registration whose path exists wins over the orbit config', () => {
  const resolved = makeResolver({
    registration: { path: '/opt/sivants-image-studio', port: 4900 },
    orbitConfig: { image_studio: { path: '/repo/Image Studio', port: 4854 } },
    existingPaths: ['/opt/sivants-image-studio', '/repo/Image Studio'],
  })();
  assert.equal(resolved.source, 'standalone');
  assert.equal(resolved.standalone, true);
  assert.equal(resolved.path, '/opt/sivants-image-studio');
  assert.equal(resolved.port, 4900);
});

test('a standalone registration pointing at a missing path falls through to the orbit config', () => {
  // This is the live state on the affected machine: ~/.sivants/image-studio.json
  // registers a path that does not exist, so everything rests on the config.
  const resolved = makeResolver({
    registration: { path: '/Users/sivants/sivants-image-studio', port: 4854 },
    orbitConfig: { image_studio: { path: '/repo/Image Studio', port: 4854 } },
    existingPaths: ['/repo/Image Studio'],
  })();
  assert.equal(resolved.source, 'config');
  assert.equal(resolved.standalone, false);
  assert.equal(resolved.path, '/repo/Image Studio');
});

test('no registration and no config resolves to null', () => {
  assert.equal(makeResolver({ orbitConfig: {} })(), null);
});

// ── (a) the boot snapshot must not decide the answer ────────────────────────

test('config written AFTER the boot snapshot is reported configured and running', async () => {
  const checkHealth = healthOn(4854);
  const status = await computeImageStudioStatus({
    ...noBundle,
    // The snapshot the server took at boot: empty, because Electron had not
    // written image_studio yet.
    liveConfig: null,
    // The config as it exists on disk NOW.
    resolveConfig: makeResolver({
      orbitConfig: { image_studio: { path: '/repo/Image Studio', port: 4854 } },
      existingPaths: ['/repo/Image Studio'],
    }),
    checkHealth,
  });

  assert.equal(status.configured, true, 'a post-boot config write must be visible to the status route');
  assert.equal(status.running, true);
  assert.equal(status.port, 4854);
  assert.equal(status.configSource, 'config');
  assert.deepEqual(checkHealth.probed, [4854], 'the configured port must actually be probed');
});

test('config present but nothing listening reports configured + not running on the preferred port', async () => {
  const status = await computeImageStudioStatus({
    ...noBundle,
    liveConfig: null,
    resolveConfig: makeResolver({
      orbitConfig: { image_studio: { path: '/repo/Image Studio', port: 4877 } },
      existingPaths: ['/repo/Image Studio'],
    }),
    checkHealth: healthOn(),
  });
  assert.deepEqual(status, { configured: true, running: false, port: 4877 });
});

test('the port the launcher moved to on the live object is probed alongside the on-disk port', async () => {
  // The launcher mutates the live imageStudio object when Image Studio binds a
  // different port than the config records; that knowledge must not be lost.
  const checkHealth = healthOn(4856);
  const status = await computeImageStudioStatus({
    ...noBundle,
    liveConfig: { path: '/repo/Image Studio', port: 4856 },
    resolveConfig: makeResolver({
      orbitConfig: { image_studio: { path: '/repo/Image Studio', port: 4854 } },
      existingPaths: ['/repo/Image Studio'],
    }),
    checkHealth,
  });
  assert.equal(status.running, true);
  assert.equal(status.port, 4856);
  assert.deepEqual(checkHealth.probed, [4854, 4856]);
});

// ── (b) a healthy responder is authoritative ────────────────────────────────

test('a healthy port is reported running even with no configuration anywhere', async () => {
  const logged = [];
  const checkHealth = healthOn(4854);
  const status = await computeImageStudioStatus({
    ...noBundle,
    liveConfig: null,
    resolveConfig: makeResolver({ orbitConfig: {} }),
    checkHealth,
    log: (msg) => logged.push(msg),
  });

  assert.equal(status.configured, true, 'a live Studio must never be reported as unconfigured');
  assert.equal(status.running, true);
  assert.equal(status.port, 4854);
  assert.equal(status.configSource, 'health-probe');
  assert.ok(checkHealth.probed.includes(4854), 'the default port must be probed before declaring configured:false');
  assert.equal(logged.length, 1, 'the config/reality mismatch must be logged for the operator');
  assert.match(logged[0], /image-studio/);
});

test('the no-config health-probe log is emitted at most once per process', async () => {
  const logged = [];
  const args = {
    ...noBundle,
    liveConfig: null,
    resolveConfig: makeResolver({ orbitConfig: {} }),
    checkHealth: healthOn(4854),
    log: (msg) => logged.push(msg),
  };
  await computeImageStudioStatus(args);
  await computeImageStudioStatus(args);
  assert.equal(logged.length, 0, 'the mismatch was already logged by the previous test in this process');
});

test('no config and nothing listening still reports configured:false', async () => {
  const status = await computeImageStudioStatus({
    ...noBundle,
    liveConfig: null,
    resolveConfig: makeResolver({ orbitConfig: {} }),
    checkHealth: healthOn(),
  });
  assert.deepEqual(status, { configured: false });
});

test('a resolver that throws does not break the status answer', async () => {
  const status = await computeImageStudioStatus({
    ...noBundle,
    liveConfig: null,
    resolveConfig: () => { throw new Error('config file is mid-write'); },
    checkHealth: healthOn(4854),
    log: () => {},
  });
  assert.equal(status.configured, true);
  assert.equal(status.running, true);
});

// ── bundled fallback ladder is preserved ────────────────────────────────────

test('a bundled install without config still probes the 4854/4855/4856 ladder', async () => {
  const checkHealth = healthOn(4855);
  const status = await computeImageStudioStatus({
    bundledPath: '/Applications/Orbit.app/Contents/Resources/image-studio',
    fileExists: () => true,
    liveConfig: null,
    resolveConfig: makeResolver({ orbitConfig: {} }),
    checkHealth,
  });
  assert.equal(status.configured, true);
  assert.equal(status.running, true);
  assert.equal(status.port, 4855);
  assert.deepEqual(checkHealth.probed, [4854, 4855]);
});

// ── the route must consume the fresh resolution ─────────────────────────────

test('GET /image-studio/status is wired to computeImageStudioStatus, not to a boot snapshot read', () => {
  const route = serverSource.slice(
    serverSource.indexOf("app.get('/image-studio/status'"),
    serverSource.indexOf("app.get('/image-studio/status'") + 1200,
  );
  assert.ok(route.includes('computeImageStudioStatus('), 'the route must call the fresh resolver');
  assert.ok(
    !/const isConfig = config\.imageStudio;/.test(route),
    'the route must not decide "configured" from the boot snapshot alone',
  );
});
