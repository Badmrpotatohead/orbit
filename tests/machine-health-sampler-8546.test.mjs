// Prompt #8546 — Orbit-managed PerfWidget sampler and the shared Machine health view.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import {
  SAMPLER_PINS, SAMPLER_VERSION, SAMPLER_TIMING, SAMPLER_HASH_FILE, SAMPLER_REPO, SAMPLER_RELEASE_TAG,
  createMachineHealthSampler, extractTarGzEntry, resolveSamplerPin, samplerBackoffMs,
} from '../src/machine-health-sampler.js';
import { SAMPLER_DOWNLOAD_TIMEOUT_MS, fetchVerifiedSampler, samplerDownloadUrl } from '../src/perfwidget-sampler-fetch.js';
import { createMachineHealthReader, describeSamplerStatus } from '../src/machine-health.js';
import { formatMachineHealth } from '../src/mcp-tools/machine-health.js';
import { listOrbitServiceProcesses, orbitServiceProcessPids, registerOrbitServiceProcess } from '../src/process-tree-authority.js';
import { selectWorktreeProcessSuspects } from '../src/worktree-process-suspects.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-v1.json', import.meta.url), 'utf8'));
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const viewSource = readFileSync(new URL('../src/modules/machine-health-view.js', import.meta.url), 'utf8');
const sha = data => createHash('sha256').update(data).digest('hex');
const tmpRoot = path.resolve('.orbit/tmp');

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
    timers,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimer: t => { if (t) t.cleared = true; },
    pending: () => timers.filter(t => !t.cleared && !t.fired),
    async fire(t) { t.fired = true; t.fn(); await new Promise(resolve => setImmediate(resolve)); },
  };
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = 0;
  child.kill = () => { child.killed += 1; return true; };
  return child;
}

async function installedFixture() {
  const root = await scratch('sampler-installed-');
  const binary = Buffer.from('#!/bin/sh\necho fixture sampler\n');
  const pin = { asset: 'fixture.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler', sha256: 'unused', binarySha256: sha(binary) };
  const versionDir = path.join(root, SAMPLER_VERSION);
  await mkdir(versionDir, { recursive: true });
  await writeFile(path.join(versionDir, pin.binary), binary);
  await writeFile(path.join(versionDir, SAMPLER_HASH_FILE), `${pin.binarySha256}  ${pin.binary}\n`);
  return { root, pin, binaryPath: path.join(versionDir, pin.binary) };
}

test('pin table maps each supported platform to its exact asset and hash; others are unsupported with no download', async () => {
  const expected = {
    'win32-x64': ['perfwidget-sampler-win-x64.zip', 'perfwidget-sampler.exe', '567d78da41ee5841302a114b1daf3159a786194bd97843c798ff382d7b8614bb'],
    'darwin-arm64': ['perfwidget-sampler-osx-arm64.tar.gz', 'perfwidget-sampler', '2514db977c931d76e78ceb0af298187f1954f5425c2b0db3791e109fbcd9e7e2'],
    'darwin-x64': ['perfwidget-sampler-osx-x64.tar.gz', 'perfwidget-sampler', 'a369a8f0fd303f3fa31a4bd8f7ce346fa6e089d8cf842c3c0382e328a91d4a56'],
    'linux-x64': ['perfwidget-sampler-linux-x64.tar.gz', 'perfwidget-sampler', '17988ef3b21c531838f125fbdbc82993ba113471e5c6c9f8ddc099431a6f3906'],
  };
  assert.deepEqual(Object.keys(SAMPLER_PINS).sort(), Object.keys(expected).sort());
  for (const [key, [asset, binary, hash]] of Object.entries(expected)) {
    const [platform, arch] = key.split('-');
    const pin = resolveSamplerPin(platform, arch);
    assert.equal(pin.asset, asset);
    assert.equal(pin.binary, binary);
    assert.equal(pin.sha256, hash);
    assert.match(pin.binarySha256, /^[0-9a-f]{64}$/);
    assert.equal(pin.format, platform === 'win32' ? 'zip' : 'tar.gz');
  }
  assert.equal(SAMPLER_VERSION, '1.3.0');
  assert.equal(SAMPLER_RELEASE_TAG, 'sampler-v1.3.0');
  assert.equal(SAMPLER_REPO, 'Badmrpotatohead/PerfWidget');
  for (const [platform, arch] of [['linux', 'arm64'], ['win32', 'arm64'], ['freebsd', 'x64'], ['win32', 'ia32'], ['toString', '']]) {
    assert.equal(resolveSamplerPin(platform, arch), null);
    const sampler = createMachineHealthSampler({
      platform, arch, installRoot: '/never', download: () => assert.fail('unsupported platform downloaded'),
      launch: () => assert.fail('unsupported platform spawned'),
    });
    assert.equal(sampler.start({ enabled: true }).status, 'unsupported');
    await sampler.ensureRunning();
    assert.equal(sampler.getState().status, 'unsupported');
    assert.match(sampler.getState().reason, /no build for/);
    assert.equal(await sampler.trustedHistoryExecutable(), null);
  }
});

test('download: an archive hash mismatch deletes the archive and never extracts or runs it', async () => {
  const root = await scratch('sampler-mismatch-');
  try {
    const timers = fakeTimers();
    let archivePath = null;
    const urls = [];
    const sampler = createMachineHealthSampler({
      platform: 'linux', arch: 'x64', installRoot: path.join(root, 'install'), tmpDir: path.join(root, 'tmp'), ...timers,
      download: async (url, dest, options) => {
        urls.push(url);
        assert.ok(options.signal instanceof AbortSignal, 'a bounded signal is passed');
        archivePath = path.join(path.dirname(dest), 'perfwidget-sampler-linux-x64.tar.gz');
        await writeFile(dest, tarGz('perfwidget-sampler', Buffer.from('tampered')));
      },
      extractTarGz: () => assert.fail('mismatched archive extracted'),
      launch: () => assert.fail('mismatched archive executed'),
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    const state = sampler.getState();
    assert.deepEqual(urls, ['https://github.com/Badmrpotatohead/PerfWidget/releases/download/sampler-v1.3.0/perfwidget-sampler-linux-x64.tar.gz']);
    assert.equal(state.status, 'failed');
    assert.match(state.reason, /not the pinned 17988ef3/);
    assert.equal(existsSync(archivePath), false, 'archive deleted');
    assert.equal(existsSync(path.join(root, 'install', SAMPLER_VERSION)), false);
    assert.deepEqual(await readdir(path.join(root, 'tmp')), [], 'download directory removed');
    assert.equal(timers.pending().at(-1).ms, SAMPLER_TIMING.retryUnavailableMs);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('download: HTTP errors and network failures are unavailable with a plain reason and retry no more than every 30 minutes', async () => {
  const httpError = status => Object.assign(new Error(`HTTP ${status}`), { httpStatus: status });
  for (const [behavior, pattern] of [
    [async () => { throw httpError(404); }, /^Could not download perfwidget-sampler-win-x64\.zip from GitHub \(HTTP 404\)\.$/],
    [async () => { throw httpError(503); }, /\(HTTP 503\)/],
    [async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }, /^Could not download perfwidget-sampler-win-x64\.zip from GitHub \(ENOTFOUND\)\.$/],
  ]) {
    const root = await scratch('sampler-http-');
    try {
      const timers = fakeTimers();
      let clock = 1_000_000;
      let calls = 0;
      const sampler = createMachineHealthSampler({
        platform: 'win32', arch: 'x64', installRoot: path.join(root, 'install'), tmpDir: path.join(root, 'tmp'), ...timers,
        now: () => clock, download: async (...args) => { calls++; return behavior(...args); },
        launch: () => assert.fail('no binary, no launch'),
      });
      sampler.start({ enabled: true });
      await sampler.ensureRunning();
      assert.equal(sampler.getState().status, 'unavailable');
      assert.match(sampler.getState().reason, pattern);
      assert.equal(calls, 1);
      clock += 29 * 60_000;
      await sampler.ensureRunning();
      await sampler.ensureRunning();
      assert.equal(calls, 1, 'gated for 30 minutes');
      const retryTimer = timers.pending().at(-1);
      assert.equal(retryTimer.ms, 30 * 60_000);
      clock += 60_000;
      await timers.fire(retryTimer);
      await sampler.ensureRunning();
      assert.equal(calls, 2, 'one retry after the gate');
      await sampler.retry();
      assert.equal(calls, 3, 'manual Retry bypasses the gate once');
      assert.deepEqual(await readdir(path.join(root, 'tmp')), [], 'download directory removed');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('fetchVerifiedSampler: a timeout aborts the download and reports unavailable (timed out); the bound is the old 5 minutes', async () => {
  assert.equal(SAMPLER_DOWNLOAD_TIMEOUT_MS, 5 * 60_000);
  assert.equal(SAMPLER_TIMING.downloadTimeoutMs, SAMPLER_DOWNLOAD_TIMEOUT_MS);
  const root = await scratch('sampler-timeout-');
  try {
    const pin = SAMPLER_PINS['win32-x64'];
    let seen = null;
    await assert.rejects(
      fetchVerifiedSampler({
        pin, destinationDir: path.join(root, 'out'), downloadDir: root, timeoutMs: 20,
        download: (url, dest, { signal }) => new Promise((resolve, reject) => {
          seen = signal;
          const keepAlive = setTimeout(() => reject(new Error('timeout signal never fired')), 5_000); // AbortSignal.timeout is unref'd
          signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
        }),
      }),
      error => {
        assert.equal(error.samplerStatus, 'unavailable');
        assert.equal(error.samplerReason, 'Could not download perfwidget-sampler-win-x64.zip from GitHub (timed out).');
        assert.equal(error.samplerUrl, samplerDownloadUrl(pin));
        return true;
      },
    );
    assert.equal(seen.aborted, true);
    assert.deepEqual(await readdir(root), [], 'no partial file left');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fetchVerifiedSampler: success streams to a temp file then renames; binary hash mismatch deletes the binary; a verified cached archive is reused', async () => {
  const root = await scratch('sampler-fetch-');
  try {
    const binary = Buffer.from('fixture sampler binary');
    const archive = tarGz('perfwidget-sampler', binary);
    const pin = { asset: 'fixture.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler', sha256: sha(archive), binarySha256: sha(binary) };
    const dl = path.join(root, 'dl');
    await mkdir(dl, { recursive: true });
    const dests = [];
    const download = async (url, dest) => { dests.push(dest); assert.notEqual(path.basename(dest), pin.asset, 'writes a temp name first'); await writeFile(dest, archive); };
    const ok = await fetchVerifiedSampler({ pin, destinationDir: path.join(root, 'out1'), downloadDir: dl, download });
    assert.equal(ok.binarySha256, pin.binarySha256);
    assert.equal(ok.reusedArchive, false);
    assert.equal(ok.archivePath, path.join(dl, pin.asset));
    assert.deepEqual((await readdir(dl)).sort(), [pin.asset], 'temp file renamed away');
    assert.equal(existsSync(dests[0]), false);

    // Cache reuse: the verified archive is not downloaded again.
    const reused = await fetchVerifiedSampler({
      pin, destinationDir: path.join(root, 'out2'), downloadDir: dl, cachedArchive: ok.archivePath,
      download: () => assert.fail('verified cache downloaded again'),
    });
    assert.equal(reused.reusedArchive, true);

    // Binary hash mismatch: the archive matched its pin, the extracted binary does not.
    await assert.rejects(
      fetchVerifiedSampler({ pin: { ...pin, binarySha256: sha('other') }, destinationDir: path.join(root, 'out3'), downloadDir: dl, download }),
      error => {
        assert.equal(error.samplerStatus, 'failed');
        assert.match(error.samplerReason, /Extracted perfwidget-sampler has SHA-256 .* not the pinned/);
        return true;
      },
    );
    assert.equal(existsSync(path.join(root, 'out3', pin.binary)), false, 'unverified binary deleted');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('no sampler code path spawns gh', () => {
  for (const file of ['src/perfwidget-sampler-fetch.js', 'src/machine-health-sampler.js', 'scripts/perfwidget-sampler-build.mjs', 'scripts/consume-perfwidget-sampler.mjs', 'scripts/electron-builder-linux-smoke-before-pack.cjs']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(text, /release download|ORBIT_GH_BIN|classifyGhFailure|runGhSync|runGh\b|GH_TOKEN|GITHUB_TOKEN|cmd:\s*['"]gh['"]|spawn(Sync|Agent)?\(\s*['"]gh['"]/, `${file} must not use gh`);
  }
  // The runtime's only tool spawn is the macOS quarantine clear.
  const runtime = readFileSync(new URL('../src/machine-health-sampler.js', import.meta.url), 'utf8');
  assert.deepEqual([...runtime.matchAll(/runTool\(\{\s*cmd:\s*'([^']+)'/g)].map(match => match[1]), ['xattr']);
  assert.equal(/\bghBin\b/.test(runtime), false);
});

test('download success: verified archive is extracted atomically, mode set, quarantine cleared on macOS and the hash recorded', async () => {
  const root = await scratch('sampler-install-');
  try {
    const binary = Buffer.from('fixture sampler binary');
    const archive = tarGz('./perfwidget-sampler', binary);
    const pin = { asset: 'perfwidget-sampler-osx-arm64.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler', sha256: sha(archive), binarySha256: sha(binary) };
    const tools = [];
    const launches = [];
    const sampler = createMachineHealthSampler({
      platform: 'darwin', arch: 'arm64', pin, installRoot: path.join(root, 'install'), tmpDir: path.join(root, 'tmp'),
      ...fakeTimers(), parentPid: 4242,
      download: async (url, dest) => { await writeFile(dest, archive); },
      runTool: async options => { tools.push(options); return { code: options.cmd === 'xattr' ? 1 : 0, stdout: '', stderr: '' }; },
      launch: (command, args, options) => { launches.push({ command, args, options }); return fakeChild(777); },
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    const versionDir = path.join(root, 'install', SAMPLER_VERSION);
    const installed = path.join(versionDir, 'perfwidget-sampler');
    assert.deepEqual(await readFile(installed), binary);
    assert.equal((await readFile(path.join(versionDir, SAMPLER_HASH_FILE), 'utf8')).split(/\s+/)[0], pin.binarySha256);
    if (process.platform !== 'win32') assert.equal((await stat(installed)).mode & 0o777, 0o755);
    const xattr = tools.find(tool => tool.cmd === 'xattr');
    assert.deepEqual(xattr.args, ['-d', 'com.apple.quarantine', xattr.args[2]]);
    assert.equal(path.basename(xattr.args[2]), 'perfwidget-sampler');
    assert.deepEqual((await readdir(path.join(root, 'install'))).sort(), [SAMPLER_VERSION], 'no staging left behind');
    assert.equal(launches.length, 1);
    assert.equal(launches[0].command, installed);
    assert.equal(await sampler.trustedHistoryExecutable(), installed);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('tar reader writes only the named entry and rejects an archive without it', async () => {
  const root = await scratch('sampler-tar-');
  try {
    const archive = path.join(root, 'a.tar.gz');
    await writeFile(archive, tarGz('other-file', Buffer.from('x')));
    await assert.rejects(extractTarGzEntry(archive, 'perfwidget-sampler', path.join(root, 'out')), /does not contain/);
    assert.equal(existsSync(path.join(root, 'out')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('launch uses the exact argument array, no shell, hidden, ignored stdio, not detached, and registers Orbit ownership', async () => {
  const { root, pin, binaryPath } = await installedFixture();
  try {
    const launches = [];
    const registered = [];
    const child = fakeChild(9001);
    const sampler = createMachineHealthSampler({
      platform: 'linux', arch: 'x64', pin, installRoot: root, parentPid: 31337, ...fakeTimers(),
      download: () => assert.fail('installed binary re-downloaded'),
      launch: (command, args, options) => { launches.push({ command, args, options }); return child; },
      registerProcess: entry => { registered.push(entry); return () => registered.push({ released: entry.pid }); },
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    assert.equal(launches.length, 1);
    assert.equal(launches[0].command, binaryPath);
    assert.deepEqual(launches[0].args, ['--feed', '--parent-pid', '31337']);
    assert.equal(launches[0].options.shell, false);
    assert.equal(launches[0].options.windowsHide, true);
    assert.equal(launches[0].options.stdio, 'ignore');
    assert.equal(launches[0].options.detached, false);
    assert.equal(launches[0].options.cwd, path.dirname(binaryPath));
    assert.equal(Object.keys(launches[0].options.env).some(key => /TOKEN|SECRET|KEY/i.test(key)), false);
    assert.deepEqual(registered, [{ pid: 9001, label: 'perfwidget-sampler' }]);
    child.emit('spawn');
    assert.equal(sampler.getState().status, 'running');
    assert.equal(sampler.getState().pid, 9001);
    sampler.shutdown();
    assert.equal(child.killed, 1, 'stopped on shutdown');
    assert.deepEqual(registered.at(-1), { released: 9001 });
    child.emit('exit', null, 'SIGTERM');
    assert.equal(sampler.getState().status, 'running', 'an intentional stop is not a failure');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a binary whose hash no longer matches is never launched; the install is replaced', async () => {
  const { root, pin, binaryPath } = await installedFixture();
  try {
    await writeFile(binaryPath, 'tampered');
    let downloads = 0;
    const sampler = createMachineHealthSampler({
      platform: 'linux', arch: 'x64', pin, installRoot: root, tmpDir: path.join(root, 'tmp'), ...fakeTimers(),
      download: async () => { downloads++; throw Object.assign(new Error('HTTP 404'), { httpStatus: 404 }); },
      launch: () => assert.fail('tampered binary executed'),
    });
    assert.equal(await sampler.trustedHistoryExecutable(), null);
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    assert.equal(downloads, 1);
    assert.equal(existsSync(binaryPath), false, 'tampered install removed');
    assert.equal(sampler.getState().status, 'unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('restart backoff doubles from 5 s, gives up after 5 failures in 10 minutes, and exit code 2 does not hot-loop', async () => {
  const { root, pin } = await installedFixture();
  try {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(samplerBackoffMs), [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    const timers = fakeTimers();
    let clock = 0;
    const children = [];
    const sampler = createMachineHealthSampler({
      platform: 'linux', arch: 'x64', pin, installRoot: root, ...timers, now: () => clock,
      launch: () => { const child = fakeChild(100 + children.length); children.push(child); return child; },
    });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    const delays = [];
    for (let i = 0; i < 4; i++) {
      clock += 1_000;
      children.at(-1).emit('exit', 1, null);
      const timer = timers.pending().at(-1);
      delays.push(timer.ms);
      assert.equal(sampler.getState().status, 'starting');
      assert.match(sampler.getState().reason, /exited \(code 1\); restarting in/);
      clock += timer.ms;
      await timers.fire(timer);
      await sampler.ensureRunning();
    }
    assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000]);
    assert.equal(children.length, 5);
    clock += 1_000;
    children.at(-1).emit('exit', 1, null);
    assert.equal(sampler.getState().status, 'failed');
    assert.match(sampler.getState().reason, /failed 5 times in 10 minutes/);
    assert.equal(timers.pending().length, 0, 'no restart is scheduled after giving up');
    await sampler.ensureRunning();
    assert.equal(children.length, 5);
    await sampler.retry();
    assert.equal(children.length, 6, 'Retry starts it again');

    children.at(-1).emit('exit', 2, null);
    assert.equal(sampler.getState().status, 'failed');
    assert.match(sampler.getState().reason, /Collector failed to start/);
    assert.equal(timers.pending().at(-1).ms, 30 * 60_000);
    await sampler.ensureRunning();
    assert.equal(children.length, 6, 'exit code 2 is not restarted immediately');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setting off: no download and no spawn; turning it off stops a running sampler', async () => {
  const off = createMachineHealthSampler({
    platform: 'win32', arch: 'x64', installRoot: '/unused', ...fakeTimers(),
    download: () => assert.fail('disabled sampler downloaded'), launch: () => assert.fail('disabled sampler spawned'),
  });
  assert.equal(off.start({ enabled: false }).status, 'disabled');
  await off.ensureRunning();
  await off.retry();
  assert.equal(off.getState().status, 'disabled');

  const { root, pin } = await installedFixture();
  try {
    const child = fakeChild(55);
    let launches = 0;
    const sampler = createMachineHealthSampler({ platform: 'linux', arch: 'x64', pin, installRoot: root, ...fakeTimers(), launch: () => { launches++; return child; } });
    sampler.start({ enabled: true });
    await sampler.ensureRunning();
    assert.equal(launches, 1);
    assert.equal(sampler.setEnabled(false).status, 'disabled');
    assert.equal(child.killed, 1);
    child.emit('exit', null, 'SIGTERM');
    await sampler.ensureRunning();
    assert.equal(launches, 1);
    assert.equal(sampler.getState().status, 'disabled');
    sampler.setEnabled(true);
    await sampler.ensureRunning();
    assert.equal(launches, 2, 'turning it back on starts it');
    sampler.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('history trust accepts only the hash-verified managed binary and prefers it over the configured widget path', async () => {
  const { root, pin, binaryPath } = await installedFixture();
  const tmpDir = await scratch('sampler-history-');
  try {
    const sampler = createMachineHealthSampler({ platform: 'linux', arch: 'x64', pin, installRoot: root });
    const spawned = [];
    const untrustedFeed = { ...fixture, exe: '/feed/supplied/perfwidget-sampler' };
    const reader = createMachineHealthReader({
      platform: 'linux', feedPath: '/fixture/live.json', now: () => Date.parse(fixture.t) + 1000, tmpDir,
      trustedExe: '/opt/PerfWidget/PerfWidget',
      read: async (file, encoding) => file === '/fixture/live.json' ? JSON.stringify(untrustedFeed) : readFile(file, encoding),
      govern: async (_label, job) => job(),
      managedExecutable: () => sampler.trustedHistoryExecutable(),
      spawn: async options => { spawned.push(options.cmd); await writeFile(options.args[2], 'managed digest'); return { code: 0 }; },
    });
    assert.equal(await reader.getHistoryDigest(60), 'managed digest');
    assert.deepEqual(spawned, [binaryPath]);
    await writeFile(binaryPath, 'swapped binary');
    assert.match(await reader.getHistoryDigest(60), /untrusted/);
    assert.deepEqual(spawned, [binaryPath], 'a modified managed binary is never run');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('API sampler status distinguishes running, idle-widget-open and starting from the feed writer', async () => {
  const live = snapshot => ({ status: 'live', ageSec: 1, snapshot });
  const state = { status: 'running', version: '1.2.0', reason: null, pid: 77 };
  assert.deepEqual(describeSamplerStatus(state, live({ ...fixture, writer: 'sampler', pid: 77 })), { status: 'running', version: '1.2.0', source: null, reason: null });
  assert.equal(describeSamplerStatus(state, live({ ...fixture, writer: 'widget', pid: 12 })).status, 'idle-widget-open');
  assert.equal(describeSamplerStatus(state, live({ ...fixture, pid: 12 })).status, 'idle-widget-open', 'pre-writer widget feed');
  assert.equal(describeSamplerStatus(state, { status: 'absent', snapshot: null }).status, 'starting');
  assert.equal(describeSamplerStatus(state, { status: 'stale', snapshot: { ...fixture, writer: 'widget' } }).status, 'starting');
  assert.deepEqual(describeSamplerStatus({ status: 'unavailable', version: '1.2.0', reason: 'download failed', pid: null }, null), { status: 'unavailable', version: '1.2.0', source: null, reason: 'download failed' });

  const reader = createMachineHealthReader({
    platform: 'win32', feedPath: '/fixture/live.json', now: () => Date.parse(fixture.t) + 1000,
    read: async () => JSON.stringify({ ...fixture, writer: 'sampler', pid: 77 }),
    sampler: { getState: () => state },
  });
  const health = await reader.getHealth();
  assert.deepEqual(health.sampler, { status: 'running', version: '1.2.0', source: null, reason: null });
});

test('MCP reports the sampler status and reason instead of asking to start PerfWidget when no feed is live', () => {
  const text = formatMachineHealth({ status: 'absent', snapshot: null, sampler: { status: 'unavailable', version: '1.2.0', reason: 'Could not download perfwidget-sampler-win-x64.zip from GitHub (HTTP 404).' } }, { platform: 'win32' });
  assert.match(text, /sampler is unavailable/);
  assert.match(text, /Reason: Could not download perfwidget-sampler-win-x64\.zip from GitHub \(HTTP 404\)/);
  assert.match(text, /status unavailable/);
  assert.doesNotMatch(text, /Start PerfWidget/);
  assert.match(formatMachineHealth({ status: 'absent', snapshot: null, sampler: { status: 'starting', version: '1.2.0', reason: null } }), /sampler is starting/);
  assert.match(formatMachineHealth({ status: 'live', ageSec: 1, snapshot: fixture, sampler: { status: 'running' } }), /CPU pressure/, 'live output unchanged');
});

test('process-tree authority records the sampler as Orbit-owned for cleanup sweeps', () => {
  const release = registerOrbitServiceProcess({ pid: 4321, label: 'perfwidget-sampler' });
  try {
    assert.ok(orbitServiceProcessPids().includes(4321));
    assert.deepEqual(listOrbitServiceProcesses().find(entry => entry.pid === 4321), { pid: 4321, label: 'perfwidget-sampler' });
    const slot = { state: 'available', worktreePath: 'C:\\Orbit\\.worktrees\\pool\\slot-1' };
    const processes = [{ pid: 4321, name: 'perfwidget-sampler.exe', commandLine: 'C:\\Orbit\\.worktrees\\pool\\slot-1\\perfwidget-sampler.exe --feed', executablePath: '' }];
    assert.deepEqual(selectWorktreeProcessSuspects({ processes, slots: [slot], ownedPids: new Set(orbitServiceProcessPids()) }), []);
  } finally { release(); }
  assert.equal(orbitServiceProcessPids().includes(4321), false);
  assert.equal(typeof registerOrbitServiceProcess({ pid: 0 }), 'function');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /scanWorktreeProcessSuspects\(\{[^}]*ownedPids: new Set\(orbitServiceProcessPids\(\)\)/);
  assert.match(server, /registerProcess: registerOrbitServiceProcess/);
  assert.match(server, /enabled: config\.settings\?\.machineHealthSampler !== false/);
  assert.equal((server.match(/shutdownMachineHealthSampler\(\)/g) || []).length, 2, 'graceful and emergency shutdown');
  const routes = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  assert.match(routes, /onMachineHealthSamplerSettingChanged\(savedConfig\.settings\?\.machineHealthSampler !== false\)/);
});

function viewEnv(hostVisible = true) {
  const listeners = {};
  const counter = { renders: 0 };
  const node = () => ({ children: [], style: {}, appendChild(child) { this.children.push(child); return child; }, addEventListener() {} });
  const doc = { hidden: false, addEventListener: (name, fn) => { listeners[name] = fn; }, createElement: node, createDocumentFragment: node };
  const host = { ...node(), ownerDocument: doc, visible: hostVisible, getClientRects() { return this.visible ? [{}] : []; }, replaceChildren(child) { counter.renders++; this.children = [child]; } };
  doc.getElementById = () => host;
  const timers = [];
  const context = vm.createContext({
    AbortController, JSON, document: doc,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
  });
  vm.runInContext(readFileSync(new URL('../src/modules/renderer-lifecycle-registry.js', import.meta.url), 'utf8'), context);
  context.window = context;
  vm.runInContext(viewSource, context);
  return { context, host, timers, listeners, counter };
}

test('Settings panel uses the shared model/render/poller, refreshes at most every 3 s and only while visible', async () => {
  const { context, host, timers, counter } = viewEnv();
  let fetches = 0;
  context.fetch = async url => { fetches++; assert.equal(url, '/api/machine-health'); return { ok: true, json: async () => ({ status: 'live', ageSec: 1, snapshot: fixture, sampler: { status: 'unavailable', version: '1.2.0', reason: 'download failed' } }) }; };
  vm.runInContext(settingsSource.slice(settingsSource.indexOf('let _machineHealthSettingsPoller'), settingsSource.indexOf('function _settingsRemoteDebuggingView')), context);
  vm.runInContext('machineHealthSettingsStart()', context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 1);
  assert.equal(counter.renders, 1);
  const loop = timers.filter(t => !t.cleared && t.ms === 3000);
  assert.equal(loop.length, 1, 'one refresh timeout at a time');
  vm.runInContext('machineHealthSettingsStart()', context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 1, 'a re-render within 3 s does not refetch');
  assert.equal(timers.filter(t => !t.cleared && t.ms === 3000).length, 1);
  const status = host.children[0].children.at(-1);
  assert.equal(status.className, 'mh-status mh-status-ok');
  host.visible = false;
  timers.filter(t => !t.cleared && t.ms === 3000)[0].fn();
  assert.equal(timers.filter(t => !t.cleared && t.ms === 3000).length, 0, 'hidden panel stops refreshing');
  assert.equal(fetches, 1);
  assert.equal(context.OrbitRendererLifecycleRegistry.assertOwnerZero('settings:machine-health'), true);

  // Shared model: unavailable sampler without a feed offers Retry through the shared renderer.
  context.result = { status: 'absent', snapshot: null, sampler: { status: 'unavailable', version: '1.2.0', reason: 'download failed' } };
  const model = vm.runInContext('OrbitMachineHealthView.model(result)', context);
  assert.deepEqual({ ...model.status }, { tone: 'error', text: 'Sampler unavailable: download failed', retry: true });
  host.visible = true;
  vm.runInContext('OrbitMachineHealthView.render(document.getElementById("x"), OrbitMachineHealthView.model(result), { onRetry() {}, retryClassName: "sr-btn" })', context);
  const retry = host.children[0].children.at(-1).children[1];
  assert.equal(retry.textContent, 'Retry');
  assert.equal(retry.className, 'mh-retry sr-btn');
});

test('one shared Machine model: Diagnostics and Settings both delegate to OrbitMachineHealthView; no second copy', () => {
  assert.doesNotMatch(dashboard, /function _diagMachineModel\b/);
  assert.match(dashboard, /OrbitMachineHealthView\.createPoller\(\{\s*owner: 'diagnostics:machine', hostId: 'diag-machine-content'/);
  assert.match(settingsSource, /window\.OrbitMachineHealthView;[\s\S]{0,80}view\.createPoller\(\{\s*owner: 'settings:machine-health', hostId: 'machine-health-settings-content', autoRefresh: true/);
  assert.doesNotMatch(settingsSource, /bottleneck|ranked\(/, 'Settings has no model logic of its own');
  const scriptAt = dashboard.indexOf('<script src="modules/machine-health-view.js"></script>');
  assert.ok(scriptAt > 0 && scriptAt < dashboard.indexOf('<script src="modules/settings.js"></script>'));
  assert.ok(scriptAt < dashboard.indexOf('// Machine health uses the existing Diagnostics tick'));
  assert.match(dashboard, /machinePressureIndicator: false, machineHealthSampler: true,/);
  assert.match(settingsSource, /_st2ToggleRow\('machineHealthSampler', 'Machine health', 'App-level view of what’s using this machine \(CPU, RAM, swap, GPU, disk by app\)\. Runs PerfWidget’s hidden sampler\.'/);
  assert.match(settingsSource, /checked: s\.machineHealthSampler !== false/);
  // Machine pressure probe and Host gauge are untouched.
  assert.match(settingsSource, /_st2ToggleRow\('machinePressureIndicator', 'Machine pressure indicator'/);
  const developer = settingsSource.slice(settingsSource.indexOf('function renderDeveloperSettings'), settingsSource.indexOf('function _settingsRemoteDebuggingView'));
  assert.ok(developer.indexOf('${pressureGaugePanelsHtml}') < developer.indexOf("_st2SectionLabel('Machine health')"), 'Machine health sits below the Orbit and Host gauges');
  const styles = settingsSource.split('\n').filter(line => /^\s*\.st2-machine-health-content\b/.test(line)).join('\n');
  assert.ok(styles.includes('.mh-bar'));
  assert.doesNotMatch(styles, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
  for (const [, token] of styles.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(css.includes(`${token}:`), token);
});
