// #8516 — opt-in plain-Node better-sqlite3 addon preparation.
// Every test points the script at a FAKE better-sqlite3 package under
// .orbit/tmp; the real node_modules is never a target. No network: the
// downloader and the child-process verifier are injected.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  PLAIN_NODE_SQLITE_COMMAND,
  TARBALL_ENTRY,
  assertSafeTarget,
  defaultVerify,
  detectLibc,
  extractFileFromTar,
  findCachedTarball,
  main,
  parseArgs,
  prebuildCacheFileName,
  prebuiltAssetName,
  prebuiltAssetUrl,
  preparePlainNodeSqlite,
} from '../scripts/prepare-plain-node-sqlite.mjs';
import { betterSqlite3PerAbiBindingPath, resolveBetterSqlite3NativeBinding } from '../src/db-driver.js';
import { checkPlainNodeSqlite } from '../src/setup-status.js';
import { plainNodeNativeLoadError } from '../src/server-runtime-check.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const scratchRoot = join(repoRoot, '.orbit', 'tmp', `plain-node-sqlite-8516-${process.pid}-${randomBytes(4).toString('hex')}`);
mkdirSync(scratchRoot, { recursive: true });
after(() => rmSync(scratchRoot, { recursive: true, force: true }));

const PLAIN_NODE = Object.freeze({ node: '24.22.1', modules: '137' });
const ELECTRON = Object.freeze({ node: '22.20.0', modules: '130', electron: '39.2.0' });
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

// ── fixtures ────────────────────────────────────────────────────────────────

function tarHeader(name, size, type = '0', { prefix = '' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  h.fill(' ', 148, 156);
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

function tarEntry(name, data, type = '0', opts) {
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([tarHeader(name, data.length, type, opts), data, pad]);
}

function makeTar(entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function makeTarball(addon) {
  return gzipSync(makeTar([
    tarEntry('build/', Buffer.alloc(0), '5'),
    tarEntry('build/Release/', Buffer.alloc(0), '5'),
    tarEntry(TARBALL_ENTRY, addon),
  ]));
}

let fixtureCount = 0;
function fakePackage() {
  fixtureCount += 1;
  const root = join(scratchRoot, `case-${fixtureCount}`);
  const packageDir = join(root, 'better-sqlite3');
  mkdirSync(join(packageDir, 'build', 'Release'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'better-sqlite3', version: '12.8.0' }));
  const electronAddon = randomBytes(4096);
  writeFileSync(join(packageDir, 'build', 'Release', 'better_sqlite3.node'), electronAddon);
  const staging = join(root, 'staging');
  mkdirSync(staging);
  const cache = join(root, 'cache');
  mkdirSync(cache);
  const releaseSnapshot = () => {
    const dir = join(packageDir, 'build', 'Release');
    return readdirSync(dir).map((name) => `${name}:${sha(readFileSync(join(dir, name)))}`).sort();
  };
  const before = releaseSnapshot();
  return {
    root, packageDir, staging, cache, electronAddon,
    target: betterSqlite3PerAbiBindingPath(packageDir, PLAIN_NODE.modules),
    assertReleaseUntouched() {
      assert.deepEqual(releaseSnapshot(), before, 'build/Release is byte-for-byte unchanged');
      assert.deepEqual(readdirSync(join(packageDir, 'build')), ['Release'], 'nothing new appeared under build/');
    },
  };
}

function harness(fx, { addon = randomBytes(2048), verifyResults = null, downloadError = null } = {}) {
  const calls = { download: [], verify: [] };
  const tgz = makeTarball(addon);
  const options = {
    versions: PLAIN_NODE, platform: 'win32', arch: 'x64', libc: '',
    packageDir: fx.packageDir, stagingParent: fx.staging, cacheDirs: [fx.cache],
    verifierLibEntry: join(fx.packageDir, 'lib', 'index.js'),
    async download(url) {
      calls.download.push(url);
      if (downloadError) throw downloadError;
      return tgz;
    },
    verify(args) {
      calls.verify.push({ ...args, bytes: existsSync(args.bindingPath) ? readFileSync(args.bindingPath) : null });
      const next = verifyResults ? verifyResults.shift() : undefined;
      return next || { ok: true, sqliteVersion: '3.50.0' };
    },
  };
  return { calls, options, addon, tgz };
}

const EXPECTED_ASSET = 'better-sqlite3-v12.8.0-node-v137-win32-x64.tar.gz';
const EXPECTED_URL = `https://github.com/WiseLibs/better-sqlite3/releases/download/v12.8.0/${EXPECTED_ASSET}`;

// ── pure computation ───────────────────────────────────────────────────────

test('#8516 asset name and URL match prebuild-install\'s template', () => {
  assert.equal(prebuiltAssetName({ version: '12.8.0', abi: '137', platform: 'win32', arch: 'x64' }), EXPECTED_ASSET);
  assert.equal(prebuiltAssetName({ version: '12.8.0', abi: '137', platform: 'linux', arch: 'arm64', libc: 'musl' }),
    'better-sqlite3-v12.8.0-node-v137-linuxmusl-arm64.tar.gz');
  assert.equal(prebuiltAssetUrl({ name: EXPECTED_ASSET, version: '12.8.0' }), EXPECTED_URL);
});

test('#8516 libc detection: musl only on Linux without a glibc runtime', () => {
  assert.equal(detectLibc('win32', () => ({ header: {} })), '');
  assert.equal(detectLibc('linux', () => ({ header: { glibcVersionRuntime: '2.39' } })), '');
  assert.equal(detectLibc('linux', () => ({ header: {} })), 'musl');
  assert.equal(detectLibc('linux', () => { throw new Error('no report'); }), '');
});

test('#8516 prebuild cache file name equals prebuild-install\'s own cachedPrebuild()', () => {
  const require = createRequire(join(repoRoot, 'package.json'));
  const util = require('prebuild-install/util.js');
  assert.equal(prebuildCacheFileName(EXPECTED_URL), util.cachedPrebuild(EXPECTED_URL).split(/[\\/]/).pop());
});

test('#8516 the target is exactly the path resolveBetterSqlite3NativeBinding looks for', () => {
  const fx = fakePackage();
  mkdirSync(dirname(fx.target), { recursive: true });
  writeFileSync(fx.target, 'x');
  const resolution = resolveBetterSqlite3NativeBinding({ versions: PLAIN_NODE, env: {}, packageDir: fx.packageDir });
  assert.deepEqual(resolution, { nativeBinding: fx.target, source: 'node-per-abi' });
});

test('#8516 assertSafeTarget refuses build/Release and anything but the per-ABI file', () => {
  const pkg = join(scratchRoot, 'safe', 'better-sqlite3');
  assert.doesNotThrow(() => assertSafeTarget(pkg, betterSqlite3PerAbiBindingPath(pkg, '137')));
  assert.throws(() => assertSafeTarget(pkg, join(pkg, 'build', 'Release', 'better_sqlite3.node')), /build\/ directory|build\\ directory|inside better-sqlite3's build/);
  assert.throws(() => assertSafeTarget(pkg, join(pkg, 'lib', 'better_sqlite3.node')), /Unexpected target/);
  assert.throws(() => assertSafeTarget(pkg, join(pkg, '..', 'build-node-abi137', 'better_sqlite3.node')), /outside/);
});

// ── tar reader ──────────────────────────────────────────────────────────────

test('#8516 tar reader finds plain, ustar-prefixed, GNU long-name and pax-named entries', () => {
  const data = randomBytes(700);
  assert.deepEqual(extractFileFromTar(makeTar([tarEntry('README', Buffer.from('hi')), tarEntry(`./${TARBALL_ENTRY}`, data)]), TARBALL_ENTRY), data);
  assert.deepEqual(extractFileFromTar(makeTar([tarEntry('better_sqlite3.node', data, '0', { prefix: 'build/Release' })]), TARBALL_ENTRY), data);
  const longName = Buffer.from(`${TARBALL_ENTRY}\0`);
  assert.deepEqual(extractFileFromTar(makeTar([tarEntry('././@LongLink', longName, 'L'), tarEntry('truncated', data)]), TARBALL_ENTRY), data);
  const record = `path=${TARBALL_ENTRY}\n`;
  let line = `${record.length + 3} ${record}`;
  line = `${record.length + String(line.length).length + 1} ${record}`;
  assert.deepEqual(extractFileFromTar(makeTar([tarEntry('PaxHeader', Buffer.from(line), 'x'), tarEntry('short', data)]), TARBALL_ENTRY), data);
  assert.equal(extractFileFromTar(makeTar([tarEntry('build/Release/other.node', data)]), TARBALL_ENTRY), null);
  assert.throws(() => extractFileFromTar(tarEntry(TARBALL_ENTRY, data).subarray(0, 600), TARBALL_ENTRY), /Truncated/);
});

// ── the operation ───────────────────────────────────────────────────────────

test('#8516 refuses to run under Electron and touches nothing', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  const result = await preparePlainNodeSqlite({ ...h.options, versions: ELECTRON });
  assert.equal(result.status, 'refused-electron');
  assert.equal(result.exitCode, 2);
  assert.equal(result.ok, false);
  assert.match(result.message, /plain `node`/);
  assert.equal(h.calls.download.length, 0);
  assert.equal(h.calls.verify.length, 0);
  assert.equal(existsSync(dirname(fx.target)), false);
  fx.assertReleaseUntouched();
});

test('#8516 downloads, stages, verifies and atomically places only the addon', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  const result = await preparePlainNodeSqlite(h.options);
  assert.equal(result.status, 'prepared', result.message);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(h.calls.download, [EXPECTED_URL]);
  assert.equal(result.plan.asset, EXPECTED_ASSET);
  assert.equal(result.plan.target, fx.target);
  assert.deepEqual(readFileSync(fx.target), h.addon);
  // Verified in staging first (outside the package), then at the target.
  assert.equal(h.calls.verify.length, 2);
  assert.ok(h.calls.verify[0].bindingPath.startsWith(fx.staging), 'first verification is of the staged copy');
  assert.deepEqual(h.calls.verify[0].bytes, h.addon);
  assert.equal(h.calls.verify[1].bindingPath, fx.target);
  assert.equal(h.calls.verify[0].expectedAbi, '137');
  assert.deepEqual(readdirSync(dirname(fx.target)), ['better_sqlite3.node'], 'no temp file left beside the target');
  assert.deepEqual(readdirSync(fx.staging), [], 'staging directory removed');
  assert.deepEqual(readdirSync(fx.packageDir).sort(), ['build', 'build-node-abi137', 'package.json']);
  fx.assertReleaseUntouched();
});

test('#8516 is idempotent: a verified addon is left alone; --force redoes it', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  assert.equal((await preparePlainNodeSqlite(h.options)).status, 'prepared');
  h.calls.download.length = 0;
  h.calls.verify.length = 0;
  const again = await preparePlainNodeSqlite(h.options);
  assert.equal(again.status, 'already-present');
  assert.equal(again.exitCode, 0);
  assert.match(again.message, /Already prepared/);
  assert.equal(h.calls.download.length, 0);
  assert.deepEqual(h.calls.verify.map((c) => c.bindingPath), [fx.target]);
  const forced = await preparePlainNodeSqlite({ ...h.options, force: true });
  assert.equal(forced.status, 'prepared');
  assert.equal(h.calls.download.length, 1);
  fx.assertReleaseUntouched();
});

test('#8516 an existing addon that fails to load is replaced', async () => {
  const fx = fakePackage();
  mkdirSync(dirname(fx.target), { recursive: true });
  writeFileSync(fx.target, 'stale');
  const h = harness(fx, { verifyResults: [{ ok: false, error: 'NODE_MODULE_VERSION 130' }] });
  const result = await preparePlainNodeSqlite(h.options);
  assert.equal(result.status, 'prepared');
  assert.deepEqual(readFileSync(fx.target), h.addon);
  assert.ok(result.steps.some((line) => /does not load under this Node/.test(line)));
  fx.assertReleaseUntouched();
});

test('#8516 --dry-run makes no network request and writes nothing', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  const result = await preparePlainNodeSqlite({ ...h.options, dryRun: true });
  assert.equal(result.status, 'dry-run');
  assert.equal(result.exitCode, 0);
  assert.equal(result.source, `download ${EXPECTED_URL}`);
  assert.equal(h.calls.download.length, 0);
  assert.equal(h.calls.verify.length, 0);
  assert.equal(existsSync(dirname(fx.target)), false);
  assert.deepEqual(readdirSync(fx.staging), []);
  fx.assertReleaseUntouched();
});

test('#8516 a staged addon that fails verification is never placed', async () => {
  const fx = fakePackage();
  const h = harness(fx, { verifyResults: [{ ok: false, error: 'Error: The specified module could not be found.' }] });
  const result = await preparePlainNodeSqlite(h.options);
  assert.equal(result.status, 'verify-failed');
  assert.equal(result.exitCode, 1);
  assert.match(result.message, /Nothing was placed/);
  assert.equal(existsSync(fx.target), false);
  assert.deepEqual(readdirSync(fx.staging), []);
  fx.assertReleaseUntouched();
});

test('#8516 a placed addon that fails verification is removed again', async () => {
  const fx = fakePackage();
  const h = harness(fx, { verifyResults: [{ ok: true, sqliteVersion: '3' }, { ok: false, error: 'boom' }] });
  const result = await preparePlainNodeSqlite(h.options);
  assert.equal(result.status, 'verify-failed');
  assert.match(result.message, /removed again/);
  assert.equal(existsSync(fx.target), false);
  assert.deepEqual(readdirSync(dirname(fx.target)), []);
  fx.assertReleaseUntouched();
});

test('#8516 a missing prebuilt fails with a clear next step and no compile fallback', async () => {
  const fx = fakePackage();
  const notFound = Object.assign(new Error('404'), { code: 'ASSET_NOT_FOUND' });
  const result = await preparePlainNodeSqlite(harness(fx, { downloadError: notFound }).options);
  assert.equal(result.status, 'no-prebuilt');
  assert.equal(result.exitCode, 1);
  assert.match(result.message, /no prebuilt for Node ABI 137/);
  assert.match(result.message, /does not compile from source/);
  const offline = await preparePlainNodeSqlite(harness(fx, { downloadError: new Error('Could not reach github') }).options);
  assert.equal(offline.status, 'download-failed');
  assert.match(offline.message, /--tarball/);
  assert.equal(existsSync(fx.target), false);
  fx.assertReleaseUntouched();
});

test('#8516 offline first: an exact prebuild-install cache entry or --tarball avoids the network', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  writeFileSync(join(fx.cache, prebuildCacheFileName(EXPECTED_URL)), h.tgz);
  assert.equal(findCachedTarball(EXPECTED_URL, [fx.cache]), join(fx.cache, prebuildCacheFileName(EXPECTED_URL)));
  const cached = await preparePlainNodeSqlite(h.options);
  assert.equal(cached.status, 'prepared');
  assert.match(cached.source, /^prebuild cache /);
  assert.equal(h.calls.download.length, 0);

  const noCache = await preparePlainNodeSqlite({ ...h.options, force: true, useCache: false });
  assert.equal(noCache.status, 'prepared');
  assert.equal(h.calls.download.length, 1);

  const fx2 = fakePackage();
  const h2 = harness(fx2);
  const file = join(fx2.root, 'manual.tar.gz');
  writeFileSync(file, h2.tgz);
  const manual = await preparePlainNodeSqlite({ ...h2.options, tarball: file });
  assert.equal(manual.status, 'prepared');
  assert.equal(h2.calls.download.length, 0);
  assert.deepEqual(readFileSync(fx2.target), h2.addon);
  fx.assertReleaseUntouched();
  fx2.assertReleaseUntouched();
});

test('#8516 corrupt or incomplete tarballs fail without placing anything', async () => {
  const fx = fakePackage();
  const h = harness(fx);
  const notGzip = await preparePlainNodeSqlite({ ...h.options, download: async () => Buffer.from('not gzip') });
  assert.equal(notGzip.status, 'error');
  assert.match(notGzip.message, /not valid gzip/);
  const noEntry = await preparePlainNodeSqlite({ ...h.options, download: async () => gzipSync(makeTar([tarEntry('README', Buffer.from('x'))])) });
  assert.match(noEntry.message, /has no build\/Release\/better_sqlite3\.node/);
  assert.equal(existsSync(fx.target), false);
  assert.deepEqual(readdirSync(fx.staging), []);
  fx.assertReleaseUntouched();
});

// ── verifier, CLI, wiring ───────────────────────────────────────────────────

test('#8516 default verifier runs plain node, strips Electron env, and checks the ABI', () => {
  const seen = [];
  const fakeSpawn = (stdout, status = 0, stderr = '') => (cmd, args, opts) => {
    seen.push({ cmd, args, env: opts.env });
    return { status, stdout, stderr };
  };
  const prev = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const ok = defaultVerify({ bindingPath: 'B.node', libEntry: 'L.js', expectedAbi: '137', nodeExecPath: 'node-bin', spawnSync: fakeSpawn('{"ok":true,"abi":"137","node":"24.22.1","sqlite":"3.51.0"}') });
    assert.deepEqual(ok, { ok: true, sqliteVersion: '3.51.0', node: '24.22.1' });
    assert.equal(seen[0].cmd, 'node-bin');
    assert.deepEqual(seen[0].args.slice(-2), ['L.js', 'B.node']);
    assert.equal(seen[0].env.ELECTRON_RUN_AS_NODE, undefined);
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = prev;
  }
  const wrongAbi = defaultVerify({ bindingPath: 'B', libEntry: 'L', expectedAbi: '137', spawnSync: fakeSpawn('{"ok":true,"abi":"130"}') });
  assert.equal(wrongAbi.ok, false);
  assert.match(wrongAbi.error, /ABI 130/);
  const crashed = defaultVerify({ bindingPath: 'B', libEntry: 'L', spawnSync: fakeSpawn('', 1, 'at x\nError: was compiled against NODE_MODULE_VERSION 130\n') });
  assert.equal(crashed.ok, false);
  assert.match(crashed.error, /NODE_MODULE_VERSION 130/);
});

test('#8516 CLI flags parse; --json prints one result object', async () => {
  assert.deepEqual(parseArgs(['--dry-run', '--force', '--json', '--no-cache', '--package-dir', 'X', '--tarball', 'T']), {
    force: true, dryRun: true, json: true, useCache: false, tarball: 'T', packageDir: 'X', help: false,
  });
  assert.throws(() => parseArgs(['--package-dir']), /needs a value/);
  assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
  const out = [];
  let received = null;
  const code = await main(['--dry-run', '--json', '--package-dir', 'P'], {
    out: (s) => out.push(s), err: (s) => out.push(s),
    run: async (opts) => { received = opts; return { ok: true, exitCode: 0, status: 'dry-run', message: 'm', steps: [] }; },
  });
  assert.equal(code, 0);
  assert.equal(received.dryRun, true);
  assert.equal(received.packageDir, 'P');
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0]).status, 'dry-run');
  assert.equal(await main(['--nope'], { out: () => {}, err: () => {} }), 2);
});

test('#8516 npm script, refusal message and doctor check all name the same command', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['sqlite:plain-node'], 'node scripts/prepare-plain-node-sqlite.mjs');
  assert.equal(PLAIN_NODE_SQLITE_COMMAND, 'npm run sqlite:plain-node');
  const err = plainNodeNativeLoadError(PLAIN_NODE, new Error('NODE_MODULE_VERSION 130'));
  assert.ok(err.message.includes(PLAIN_NODE_SQLITE_COMMAND));
  assert.doesNotMatch(err.message, /npm rebuild/);
  const missing = checkPlainNodeSqlite({ versions: PLAIN_NODE, resolveBinding: () => ({ nativeBinding: null, source: 'node-default' }) });
  assert.ok(missing.fix.includes(PLAIN_NODE_SQLITE_COMMAND));
});

test('#8516 doctor check: absent under Electron, optional info when missing, ok when present', () => {
  let called = 0;
  assert.equal(checkPlainNodeSqlite({ versions: ELECTRON, resolveBinding: () => { called += 1; return {}; } }), null);
  assert.equal(called, 0);
  const missing = checkPlainNodeSqlite({ versions: PLAIN_NODE, resolveBinding: () => ({ nativeBinding: null, source: 'node-default' }) });
  assert.equal(missing.id, 'plain-node-sqlite');
  assert.equal(missing.status, 'info');
  assert.equal(missing.required, undefined);
  const present = checkPlainNodeSqlite({ versions: PLAIN_NODE, resolveBinding: () => ({ nativeBinding: '/p/build-node-abi137/better_sqlite3.node', source: 'node-per-abi' }) });
  assert.equal(present.status, 'ok');
  assert.match(present.detail, /build-node-abi137/);
  const broken = checkPlainNodeSqlite({ versions: PLAIN_NODE, resolveBinding: () => { throw new Error('override missing'); } });
  assert.equal(broken.status, 'warn');
});
