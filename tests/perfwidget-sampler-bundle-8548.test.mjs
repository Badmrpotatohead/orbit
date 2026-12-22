// Prompt #8548 — PerfWidget's sampler is bundled in Orbit's installers; source
// runs and the build step download over plain HTTPS (#8551) and verify the pins.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { SAMPLER_PINS, fetchVerifiedSampler } from '../src/perfwidget-sampler-fetch.js';
import { SAMPLER_HASH_FILE, SAMPLER_VERSION, createMachineHealthSampler } from '../src/machine-health-sampler.js';
import { describeSamplerStatus } from '../src/machine-health.js';
import stagePerfwidgetSamplerForPack, {
  ensureCachedSampler, samplerBuildTargets, stageSamplerForTarget,
} from '../scripts/perfwidget-sampler-build.mjs';

const root = path.resolve('.');
const sha = data => createHash('sha256').update(data).digest('hex');
const tmpRoot = path.resolve('.orbit/tmp');
const read = rel => readFileSync(path.join(root, rel), 'utf8');

async function scratch(prefix) {
  await mkdir(tmpRoot, { recursive: true });
  return mkdtemp(path.join(tmpRoot, prefix));
}

function tarGz(name, content) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000755\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.fill(' ', 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(body);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
}

function fakeTimers() {
  const timers = [];
  return {
    setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearTimer: () => {},
  };
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.kill = () => true;
  return child;
}

function fixturePin(binaryName = 'perfwidget-sampler') {
  const binary = Buffer.from(`fixture ${binaryName} binary`);
  const archive = tarGz(binaryName, binary);
  return { binary, archive, pin: { asset: 'fixture-sampler.tar.gz', format: 'tar.gz', binary: binaryName, sha256: sha(archive), binarySha256: sha(binary) } };
}

const ghMustNotRun = () => assert.fail('a packaged Orbit ran a tool');
const downloadMustNotRun = () => assert.fail('a packaged Orbit downloaded');
// Offline downloader: writes `content` where the routine asks and records the URL.
const serve = (content, urls = []) => async (url, dest) => { urls.push(url); await writeFile(dest, content); };

test('packaged layout runs the resources binary in place: no download, no hash compare against the pre-signing pin', async () => {
  const dir = await scratch('sampler-bundled-');
  try {
    const resourcesPath = path.join(dir, 'resources');
    const pin = SAMPLER_PINS['win32-x64'];
    const bundled = path.join(resourcesPath, 'perfwidget-sampler', pin.binary);
    await mkdir(path.dirname(bundled), { recursive: true });
    // Signing rewrote the file: its hash no longer equals binarySha256.
    await writeFile(bundled, 'signed sampler bytes');
    const launches = [];
    const sampler = createMachineHealthSampler({
      platform: 'win32', arch: 'x64', packaged: true, resourcesPath,
      installRoot: path.join(dir, 'never-install'), tmpDir: path.join(dir, 'never-tmp'), ...fakeTimers(),
      runTool: ghMustNotRun, download: downloadMustNotRun, hashFile: () => assert.fail('bundled copy hashed at runtime'),
      launch: (command, args) => { launches.push({ command, args }); return fakeChild(5150); },
    });
    assert.equal(sampler.start({ enabled: true }).source, 'bundled');
    await sampler.ensureRunning();
    assert.deepEqual(launches.map(l => l.command), [bundled]);
    assert.deepEqual(launches[0].args.slice(0, 2), ['--feed', '--parent-pid']);
    assert.equal(sampler.getState().status, 'starting');
    assert.equal(sampler.getState().source, 'bundled');
    assert.equal(await sampler.trustedHistoryExecutable(), bundled, 'history uses the bundled copy');
    assert.equal(existsSync(path.join(dir, 'never-install')), false, 'nothing installed under ~/.orbit');
    assert.equal(existsSync(path.join(dir, 'never-tmp')), false, 'nothing downloaded');
    sampler.shutdown();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('packaged layout with the bundled binary missing reports failed (installer incomplete) and never falls back to a download, even on Retry', async () => {
  const dir = await scratch('sampler-bundle-missing-');
  try {
    const sampler = createMachineHealthSampler({
      platform: 'darwin', arch: 'arm64', packaged: true, resourcesPath: path.join(dir, 'resources'),
      installRoot: path.join(dir, 'install'), tmpDir: path.join(dir, 'tmp'), ...fakeTimers(),
      runTool: ghMustNotRun, download: downloadMustNotRun, launch: () => assert.fail('nothing to launch'),
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    const state = sampler.getState();
    assert.equal(state.status, 'failed');
    assert.equal(state.source, 'bundled');
    assert.match(state.reason, /install is incomplete/);
    assert.match(state.reason, /perfwidget-sampler/);
    await sampler.retry();
    assert.equal(sampler.getState().status, 'failed');
    assert.equal(await sampler.trustedHistoryExecutable(), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('source layout downloads over HTTPS, verifies both hashes, records the hash and reports source "downloaded"', async () => {
  const dir = await scratch('sampler-source-');
  try {
    const { pin, archive, binary } = fixturePin();
    const urls = [];
    const sampler = createMachineHealthSampler({
      platform: 'linux', arch: 'x64', packaged: false, resourcesPath: path.join(dir, 'electron-dist-resources'), pin,
      installRoot: path.join(dir, 'install'), tmpDir: path.join(dir, 'tmp'), ...fakeTimers(),
      download: serve(archive, urls),
      launch: () => fakeChild(42),
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    assert.deepEqual(urls, [`https://github.com/Badmrpotatohead/PerfWidget/releases/download/sampler-v1.3.0/${pin.asset}`]);
    const installed = path.join(dir, 'install', SAMPLER_VERSION, pin.binary);
    assert.deepEqual(await readFile(installed), binary);
    assert.equal((await readFile(path.join(dir, 'install', SAMPLER_VERSION, SAMPLER_HASH_FILE), 'utf8')).split(/\s+/)[0], pin.binarySha256);
    assert.equal(sampler.getState().source, 'downloaded');
    assert.equal(await sampler.trustedHistoryExecutable(), installed);
    // The recorded-hash re-check still applies to source installs.
    await writeFile(installed, 'tampered');
    assert.equal(await sampler.trustedHistoryExecutable(), null);
    sampler.shutdown();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('source path refuses a wrong archive hash and a wrong binary hash', async () => {
  for (const kind of ['archive', 'binary']) {
    const dir = await scratch(`sampler-source-bad-${kind}-`);
    try {
      const { pin, archive } = fixturePin();
      const bad = kind === 'archive' ? tarGz(pin.binary, Buffer.from('tampered')) : archive;
      const badPin = kind === 'binary' ? { ...pin, binarySha256: sha('something else') } : pin;
      const sampler = createMachineHealthSampler({
        platform: 'linux', arch: 'x64', pin: badPin, installRoot: path.join(dir, 'install'), tmpDir: path.join(dir, 'tmp'), ...fakeTimers(),
        download: serve(bad),
        launch: () => assert.fail(`a sampler with a wrong ${kind} hash was launched`),
      });
      sampler.start({ enabled: true });
      await sampler.ensureRunning();
      assert.equal(sampler.getState().status, 'failed');
      assert.match(sampler.getState().reason, kind === 'archive' ? /Downloaded fixture-sampler\.tar\.gz has SHA-256 .* not the pinned/ : /Extracted perfwidget-sampler has SHA-256 .* not the pinned/);
      assert.equal(existsSync(path.join(dir, 'install', SAMPLER_VERSION)), false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('build step refuses a wrong archive hash and a wrong binary hash, naming the asset and the URL', async () => {
  for (const kind of ['archive', 'binary']) {
    const dir = await scratch(`sampler-build-bad-${kind}-`);
    try {
      const { pin, archive } = fixturePin();
      const bad = kind === 'archive' ? tarGz(pin.binary, Buffer.from('tampered')) : archive;
      const badPin = kind === 'binary' ? { ...pin, binarySha256: sha('something else') } : pin;
      const cacheDir = path.join(dir, 'cache');
      await assert.rejects(
        ensureCachedSampler('linux-x64', {
          cacheDir, pin: badPin, log() {},
          download: serve(bad),
        }),
        error => {
          assert.match(error.message, kind === 'archive' ? /not the pinned/ : /Extracted perfwidget-sampler has SHA-256/);
          assert.match(error.message, /fixture-sampler\.tar\.gz/);
          return true;
        },
      );
      assert.equal(existsSync(path.join(cacheDir, 'linux-x64')), false, 'nothing unverified is cached');
      if (kind === 'archive') assert.equal(existsSync(path.join(cacheDir, pin.asset)), false, 'bad archive deleted');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('build step: a download failure fails the build naming the URL; the verified cache is reused without downloading', async () => {
  const dir = await scratch('sampler-build-cache-');
  try {
    const { pin, archive, binary } = fixturePin('perfwidget-sampler.exe');
    const cacheDir = path.join(dir, 'cache');
    await assert.rejects(
      ensureCachedSampler('win32-x64', { cacheDir, pin, log() {}, download: async () => { throw Object.assign(new Error('HTTP 404'), { httpStatus: 404 }); } }),
      /fixture-sampler\.tar\.gz.*\(HTTP 404\).*URL: https:\/\/github\.com\/Badmrpotatohead\/PerfWidget\/releases\/download\/sampler-v1\.3\.0\/fixture-sampler\.tar\.gz/s,
    );
    let downloads = 0;
    const download = async (url, dest) => { downloads++; await writeFile(dest, archive); };
    const first = await ensureCachedSampler('win32-x64', { cacheDir, pin, download, log() {} });
    assert.deepEqual(await readFile(first), binary);
    assert.equal(downloads, 1);
    await ensureCachedSampler('win32-x64', { cacheDir, pin, download, log() {} });
    assert.equal(downloads, 1, 'verified binary reused');
    await rm(path.join(cacheDir, 'win32-x64'), { recursive: true });
    await ensureCachedSampler('win32-x64', { cacheDir, pin, download, log() {} });
    assert.equal(downloads, 1, 'verified archive reused');
    await writeFile(path.join(cacheDir, 'win32-x64', pin.binary), 'corrupted cache');
    await writeFile(path.join(cacheDir, pin.asset), 'corrupted archive');
    await ensureCachedSampler('win32-x64', { cacheDir, pin, download, log() {} });
    assert.equal(downloads, 2, 'a cache that fails its hash is downloaded again');
    assert.deepEqual(readdirSync(cacheDir).sort(), [pin.asset, 'win32-x64'].sort(), 'no download or staging folders left');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('beforePack staging leaves only the target binary, wiping another platform\'s sampler', async () => {
  const dir = await scratch('sampler-pack-');
  try {
    const win = fixturePin('perfwidget-sampler.exe');
    const mac = fixturePin('perfwidget-sampler');
    const cacheDir = path.join(dir, 'cache');
    const packDir = path.join(dir, 'pack');
    for (const [target, fx] of [['win32-x64', win], ['darwin-arm64', mac]]) {
      await mkdir(path.join(cacheDir, target), { recursive: true });
      await writeFile(path.join(cacheDir, target, fx.pin.binary), fx.binary);
    }
    const noDownload = async () => assert.fail('verified cache present; no download needed');
    await stageSamplerForTarget('darwin-arm64', { cacheDir, packDir, pin: mac.pin, download: noDownload, log() {} });
    assert.deepEqual(await readdir(packDir), ['perfwidget-sampler']);
    await writeFile(path.join(packDir, 'stray.txt'), 'x');
    const staged = await stageSamplerForTarget('win32-x64', { cacheDir, packDir, pin: win.pin, download: noDownload, log() {} });
    assert.deepEqual(await readdir(packDir), ['perfwidget-sampler.exe'], 'only the Windows binary, nothing from the mac build');
    assert.equal(staged.sha256, win.pin.binarySha256);
    assert.equal(sha(await readFile(path.join(packDir, 'perfwidget-sampler.exe'))), win.pin.binarySha256);

    // A target with no pin (or no verified sampler) stops the build.
    await assert.rejects(stageSamplerForTarget('win32-arm64', { cacheDir, packDir, download: noDownload, log() {} }), /no pinned build for win32-arm64/);
    await assert.rejects(
      stageSamplerForTarget('linux-x64', { cacheDir, packDir, download: async () => { throw Object.assign(new Error('HTTP 404'), { httpStatus: 404 }); }, log() {} }),
      /perfwidget-sampler-linux-x64\.tar\.gz.*\(HTTP 404\).*URL: https:\/\/github\.com\/Badmrpotatohead\/PerfWidget\/releases\/download\/sampler-v1\.3\.0\/perfwidget-sampler-linux-x64\.tar\.gz/s,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('beforePack hook reads the target from electron-builder and refuses fixture pins inside a real build', async () => {
  const dir = await scratch('sampler-hook-');
  const saved = { ...process.env };
  try {
    const fx = fixturePin('perfwidget-sampler.exe');
    process.env.ORBIT_PERFWIDGET_SAMPLER_CACHE = path.join(dir, 'cache');
    process.env.ORBIT_PERFWIDGET_SAMPLER_PACK_DESTINATION = path.join(dir, 'pack');
    process.env.ORBIT_PERFWIDGET_SAMPLER_TEST_MODE = '1';
    process.env.ORBIT_PERFWIDGET_SAMPLER_TEST_PIN = JSON.stringify(fx.pin);
    await mkdir(path.join(dir, 'cache', 'win32-x64'), { recursive: true });
    await writeFile(path.join(dir, 'cache', 'win32-x64', fx.pin.binary), fx.binary);
    const result = await stagePerfwidgetSamplerForPack({ electronPlatformName: 'win32', arch: 1 });
    assert.equal(result.target, 'win32-x64');
    assert.deepEqual(await readdir(path.join(dir, 'pack')), ['perfwidget-sampler.exe']);
    await assert.rejects(stagePerfwidgetSamplerForPack({ electronPlatformName: 'win32', arch: 1, packager: {} }), /refused inside a real electron-builder run/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  }
});

test('the shared routine extracts only the pinned entry from a zip', async () => {
  const dir = await scratch('sampler-zip-');
  try {
    const binary = Buffer.from('zip fixture');
    const pin = { asset: 'a.zip', format: 'zip', binary: 'perfwidget-sampler.exe', sha256: sha('zip archive'), binarySha256: sha(binary) };
    const out = path.join(dir, 'out');
    await fetchVerifiedSampler({
      pin, destinationDir: out, downloadDir: path.join(dir, 'dl'), download: serve('zip archive'),
      extractZipArchive: async (_archive, target) => {
        await writeFile(path.join(target, 'perfwidget-sampler.exe'), binary);
        await writeFile(path.join(target, 'README.txt'), 'not the binary');
      },
    });
    assert.deepEqual(await readdir(out), ['perfwidget-sampler.exe']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('one pin table: the hashes live only in src/perfwidget-sampler-fetch.js among code', () => {
  const owner = 'src/perfwidget-sampler-fetch.js';
  const files = [
    'src/machine-health-sampler.js', 'src/machine-health.js', 'scripts/perfwidget-sampler-build.mjs',
    'scripts/consume-perfwidget-sampler.mjs', 'scripts/before-pack.cjs', 'scripts/electron-builder-linux-smoke.cjs', 'package.json',
  ];
  for (const pin of Object.values(SAMPLER_PINS)) {
    assert.ok(read(owner).includes(pin.sha256) && read(owner).includes(pin.binarySha256));
    for (const file of files) {
      assert.equal(read(file).includes(pin.sha256) || read(file).includes(pin.binarySha256), false, `${file} duplicates a pin`);
    }
  }
});

test('build wiring: consume step in stage-dist-assets, extraResources entry, gitignored pack, targets per npm script, no sampler skip', () => {
  assert.match(read('scripts/stage-dist-assets.mjs'), /'node scripts\/consume-image-studio-artifact\.mjs',\s*'node scripts\/consume-perfwidget-sampler\.mjs',/);
  const pkg = JSON.parse(read('package.json'));
  assert.deepEqual(pkg.build.extraResources.filter(entry => entry.from === 'resources/perfwidget-sampler-pack'), [{ from: 'resources/perfwidget-sampler-pack', to: 'perfwidget-sampler' }]);
  assert.equal(pkg.build.beforePack, 'scripts/before-pack.cjs');
  assert.match(read('scripts/before-pack.cjs'), /import\("\.\/perfwidget-sampler-build\.mjs"\)/);
  assert.match(read('.gitignore'), /^resources\/perfwidget-sampler-pack\/$/m);
  for (const script of ['predist', 'predist:win', 'predist:mac', 'predist:linux', 'predist:all']) {
    assert.match(pkg.scripts[script], /stage-dist-assets\.mjs/, `${script} stages the sampler`);
  }
  assert.deepEqual(samplerBuildTargets({ npm_lifecycle_event: 'predist:win' }), ['win32-x64']);
  assert.deepEqual(samplerBuildTargets({ npm_lifecycle_event: 'predist:mac' }), ['darwin-arm64']);
  assert.deepEqual(samplerBuildTargets({ npm_lifecycle_event: 'predist:linux' }), ['linux-x64']);
  assert.deepEqual(samplerBuildTargets({ npm_lifecycle_event: 'predist:all' }), ['darwin-arm64', 'win32-x64']);
  assert.deepEqual(samplerBuildTargets({ npm_lifecycle_event: 'prebuild' }, 'darwin-arm64'), ['darwin-arm64']);
  assert.deepEqual(samplerBuildTargets({ ORBIT_PERFWIDGET_SAMPLER_TARGETS: 'linux-x64, win32-x64' }), ['linux-x64', 'win32-x64']);
  // The Linux smoke build no longer skips the sampler (#8551): it keeps the entry and stages it over HTTPS.
  const smoke = read('scripts/electron-builder-linux-smoke.cjs');
  assert.doesNotMatch(smoke, /perfwidget-sampler-pack/);
  assert.doesNotMatch(smoke, /SKIP/);
  assert.match(smoke, /config\.beforePack = path\.resolve\(__dirname, "electron-builder-linux-smoke-before-pack\.cjs"\)/);
  assert.match(read('scripts/electron-builder-linux-smoke-before-pack.cjs'), /import\("\.\/perfwidget-sampler-build\.mjs"\)/);
  assert.match(read('.github/workflows/linux-desktop.yml'), /--config scripts\/electron-builder-linux-smoke\.cjs/);
  assert.doesNotMatch(read('scripts/perfwidget-sampler-build.mjs'), /SKIP/);
});

test('API and panel report the sampler source in the existing status line', () => {
  const state = { status: 'running', version: '1.2.0', source: 'bundled', reason: null, pid: 7 };
  const feed = { status: 'live', ageSec: 1, snapshot: { writer: 'sampler', pid: 7 } };
  assert.deepEqual(describeSamplerStatus(state, feed), { status: 'running', version: '1.2.0', source: 'bundled', reason: null });
  const context = vm.createContext({});
  context.window = context;
  vm.runInContext(read('src/modules/machine-health-view.js'), context);
  const line = result => vm.runInContext(`OrbitMachineHealthView.model(${JSON.stringify(result)}).status.text`, context);
  assert.match(line({ status: 'live', ageSec: 2, snapshot: {}, sampler: { status: 'running', version: '1.2.0', source: 'bundled' } }), /Orbit sampler 1\.2\.0, bundled with Orbit$/);
  assert.match(line({ status: 'live', ageSec: 2, snapshot: {}, sampler: { status: 'running', version: '1.2.0', source: 'downloaded' } }), /Orbit sampler 1\.2\.0, downloaded from GitHub$/);
  assert.equal(line({ status: 'absent', snapshot: null, sampler: { status: 'failed', version: '1.2.0', source: 'bundled', reason: 'install incomplete' } }), 'Sampler failed (bundled with Orbit): install incomplete');
  assert.equal(line({ status: 'absent', snapshot: null, sampler: { status: 'disabled', version: '1.2.0', source: 'bundled' } }), 'Sampler off');
});
