#!/usr/bin/env node
// ============================================================================
// Orbit — prepare a plain-Node copy of better-sqlite3's native addon (#8516)
// ----------------------------------------------------------------------------
// Opt-in. Run with plain `node` (never Electron):
//   npm run sqlite:plain-node -- [--dry-run] [--force] [--json] [--no-cache]
//                                [--tarball <file.tar.gz>] [--package-dir <dir>]
//
// The installed better-sqlite3 has one addon, build/Release/better_sqlite3.node,
// built for Electron's ABI and loaded by the desktop app. This script NEVER
// touches it. It places a second addon for the running Node's ABI at
//   <better-sqlite3 dir>/build-node-abi<ABI>/better_sqlite3.node
// which is exactly where src/db-driver.js resolveBetterSqlite3NativeBinding()
// looks under plain Node (the path helper is imported from there, so the two
// cannot drift).
//
// Mechanism: the official prebuilt that `prebuild-install` uses,
//   better-sqlite3-v<version>-node-v<ABI>-<platform><libc>-<arch>.tar.gz
// from the package's GitHub release. Offline first: an exact copy already in
// prebuild-install's npm cache (`_prebuilds`) or a --tarball you downloaded
// yourself is used before any network request. Everything is unpacked in a
// fresh temp directory; only the single .node file is copied out, written to a
// temp name beside the target and renamed into place. No npm install, no
// rebuild, no node-gyp, and no compile fallback: when no prebuilt exists for
// this Node, the script stops and says what to do.
// ============================================================================

import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { betterSqlite3PerAbiBindingPath } from '../src/db-driver.js';
import { spawnSync as managedSpawnSync } from '../src/managed-child-process.js';

export const PLAIN_NODE_SQLITE_COMMAND = 'npm run sqlite:plain-node';
export const TARBALL_ENTRY = 'build/Release/better_sqlite3.node';
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const MAX_ADDON_BYTES = 64 * 1024 * 1024;
const VERIFY_TIMEOUT_MS = 30_000;
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// ── pure helpers ────────────────────────────────────────────────────────────

/** '' on glibc Linux and every other OS, 'musl' on musl Linux (prebuild-install's {libc}). */
export function detectLibc(platform = process.platform, report = () => process.report?.getReport?.()) {
  if (platform !== 'linux') return '';
  try {
    const header = report()?.header;
    return header && !header.glibcVersionRuntime ? 'musl' : '';
  } catch {
    return '';
  }
}

export function prebuiltAssetName({ version, abi, platform, arch, libc = '' }) {
  return `better-sqlite3-v${version}-node-v${abi}-${platform}${libc}-${arch}.tar.gz`;
}

export function prebuiltAssetUrl({ name, version }) {
  return `https://github.com/WiseLibs/better-sqlite3/releases/download/v${version}/${name}`;
}

/** Same file name prebuild-install writes into <npm cache>/_prebuilds for a URL. */
export function prebuildCacheFileName(url) {
  const digest = createHash('sha512').update(url).digest('hex').slice(0, 6);
  return `${digest}-${basename(url).replace(/[^a-zA-Z0-9.]+/g, '-')}`;
}

export function prebuildCacheDirs(env = process.env, home = homedir()) {
  const roots = [
    env.npm_config_cache,
    env.APPDATA && join(env.APPDATA, 'npm-cache'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'npm-cache'),
    join(home, '.npm'),
  ].filter(Boolean);
  return [...new Set(roots.map((root) => join(resolve(root), '_prebuilds')))];
}

/** Find an exact cached copy of this asset (read-only). */
export function findCachedTarball(url, dirs, { exists = existsSync, list = readdirSync } = {}) {
  const exact = prebuildCacheFileName(url);
  const suffix = `-${basename(url).replace(/[^a-zA-Z0-9.]+/g, '-')}`;
  for (const dir of dirs) {
    if (exists(join(dir, exact))) return join(dir, exact);
    let names = [];
    try { names = list(dir); } catch { continue; }
    const hit = names.find((name) => /^[0-9a-f]{6}-/.test(name) && name.endsWith(suffix) && name.length === exact.length);
    if (hit) return join(dir, hit);
  }
  return null;
}

function cString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end < 0 ? slice.length : end).toString('utf8');
}

function tarSize(buf, offset) {
  const raw = cString(buf, offset + 124, 12).trim();
  if (!/^[0-7]*$/.test(raw)) throw new Error(`Unsupported tar size field "${raw}".`);
  return raw ? parseInt(raw, 8) : 0;
}

function normalizeTarName(name) {
  return name.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/**
 * Minimal ustar/GNU/pax reader: returns the contents of one regular file, or
 * null when the archive does not contain it. Nothing is written to disk.
 */
export function extractFileFromTar(tar, wantedName) {
  const wanted = normalizeTarName(wantedName);
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = tarSize(tar, offset);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('Truncated tar archive.');
    const data = tar.subarray(dataStart, dataEnd);
    let name = cString(tar, offset, 100);
    if (cString(tar, offset + 257, 5) === 'ustar') {
      const prefix = cString(tar, offset + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    if (longName) { name = longName; longName = null; }
    if (type === 'L') {
      longName = cString(data, 0, data.length);
    } else if (type === 'x') {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (match) longName = match[1];
    } else if ((type === '0' || type === '\0' || type === '7') && normalizeTarName(name) === wanted) {
      return Buffer.from(data);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** Throws unless `target` is the per-ABI file and lies outside build/ entirely. */
export function assertSafeTarget(packageDir, target) {
  const pkg = resolve(packageDir);
  const resolvedTarget = resolve(target);
  const buildDir = join(pkg, 'build') + sep;
  if (!resolvedTarget.startsWith(pkg + sep)) throw new Error(`Refusing to write outside the better-sqlite3 package: ${resolvedTarget}`);
  if ((resolvedTarget + sep).startsWith(buildDir)) {
    throw new Error(`Refusing to write inside better-sqlite3's build/ directory: ${resolvedTarget}`);
  }
  if (!/^build-node-abi\d+$/.test(basename(dirname(resolvedTarget))) || basename(resolvedTarget) !== 'better_sqlite3.node') {
    throw new Error(`Unexpected target path for the plain-Node addon: ${resolvedTarget}`);
  }
}

// ── default effects (all injectable) ────────────────────────────────────────

/** Download the prebuilt with Node's built-in fetch. No custom headers. */
export async function defaultDownload(url, { fetchImpl = globalThis.fetch, maxBytes = MAX_TARBALL_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('This Node has no built-in fetch; use Node 18 or newer, or pass --tarball.');
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow' });
  } catch (error) {
    throw new Error(`Could not reach ${url}: ${error?.cause?.message || error?.message || error}`);
  }
  if (response.status === 404) {
    const err = new Error(`No prebuilt exists at ${url} (HTTP 404).`);
    err.code = 'ASSET_NOT_FOUND';
    throw err;
  }
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status} for ${url}.`);
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > maxBytes) throw new Error(`Refusing a ${declared}-byte download (limit ${maxBytes}).`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxBytes) throw new Error(`Refusing a ${body.length}-byte download (limit ${maxBytes}).`);
  return body;
}

const VERIFY_SOURCE = `
const [lib, binding] = process.argv.slice(1);
const Database = require(lib);
const db = new Database(':memory:', { nativeBinding: binding });
try {
  db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (41);');
  const row = db.prepare('SELECT x + 1 AS y, sqlite_version() AS v FROM t').get();
  if (!row || row.y !== 42) throw new Error('unexpected query result ' + JSON.stringify(row));
  process.stdout.write(JSON.stringify({ ok: true, abi: process.versions.modules, node: process.versions.node, sqlite: row.v }));
} finally { db.close(); }
`;

/**
 * Load the addon in a separate plain-Node process (never this one, so a bad
 * file cannot crash the script and no file handle stays open here) and run a
 * trivial in-memory query through better-sqlite3's own JavaScript.
 */
export function defaultVerify({ bindingPath, libEntry, expectedAbi, nodeExecPath = process.execPath, spawnSync = managedSpawnSync }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ORBIT_BETTER_SQLITE3_BINDING;
  delete env.NODE_OPTIONS;
  const result = spawnSync(nodeExecPath, ['-e', VERIFY_SOURCE, libEntry, bindingPath], {
    encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS, windowsHide: true, env, cwd: tmpdir(),
  });
  if (result.error) return { ok: false, error: `could not start ${nodeExecPath}: ${result.error.message}` };
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim().split(/\r?\n/).filter(Boolean);
    const message = stderr.find((line) => /Error/.test(line)) || stderr.at(-1) || `exit ${result.status ?? result.signal}`;
    return { ok: false, error: message };
  }
  try {
    const parsed = JSON.parse(String(result.stdout || '').trim());
    if (!parsed.ok) return { ok: false, error: 'verification did not report success' };
    if (expectedAbi && String(parsed.abi) !== String(expectedAbi)) {
      return { ok: false, error: `verifier ran on ABI ${parsed.abi}, expected ${expectedAbi}` };
    }
    return { ok: true, sqliteVersion: parsed.sqlite, node: parsed.node };
  } catch {
    return { ok: false, error: `unreadable verifier output: ${String(result.stdout || '').slice(0, 200)}` };
  }
}

function defaultPackageDir() {
  return dirname(createRequire(join(repoRoot, 'package.json')).resolve('better-sqlite3/package.json'));
}

/** better-sqlite3's JavaScript entry used to drive the verification query. */
export function resolveVerifierLibEntry(packageDir, version, { exists = existsSync, projectPackageDir = defaultPackageDir, readJson = (p) => JSON.parse(readFileSync(p, 'utf8')) } = {}) {
  const own = join(packageDir, 'lib', 'index.js');
  if (exists(own)) return own;
  const projectDir = typeof projectPackageDir === 'function' ? projectPackageDir() : projectPackageDir;
  const projectVersion = readJson(join(projectDir, 'package.json')).version;
  if (projectVersion !== version) {
    throw new Error(`${packageDir} has no lib/index.js and the project's better-sqlite3 is v${projectVersion}, not v${version}; cannot verify.`);
  }
  return join(projectDir, 'lib', 'index.js');
}

// ── the operation ───────────────────────────────────────────────────────────

/**
 * @returns {Promise<{ ok: boolean, status: string, exitCode: number, message: string, plan?: object, source?: string, verification?: object, steps: string[] }>}
 */
export async function preparePlainNodeSqlite({
  versions = process.versions,
  platform = process.platform,
  arch = process.arch,
  libc = detectLibc(platform),
  packageDir = defaultPackageDir,
  force = false,
  dryRun = false,
  useCache = true,
  tarball = null,
  cacheDirs = prebuildCacheDirs(),
  download = defaultDownload,
  verify = defaultVerify,
  verifierLibEntry = null,
  stagingParent = tmpdir(),
  log = () => {},
} = {}) {
  const steps = [];
  const say = (line) => { steps.push(line); log(line); };
  const done = (fields) => ({ steps, ...fields, ok: fields.exitCode === 0 });

  if (versions?.electron) {
    return done({
      status: 'refused-electron', exitCode: 2,
      message: `This is Electron ${versions.electron}, not plain Node. Run the script with plain \`node\` (for example \`${PLAIN_NODE_SQLITE_COMMAND}\` from a normal terminal); Electron already uses build/Release, which this script never touches.`,
    });
  }
  const abi = String(versions?.modules || '').trim();
  if (!/^\d+$/.test(abi)) return done({ status: 'error', exitCode: 1, message: `Cannot read this Node's module ABI (process.versions.modules = ${JSON.stringify(versions?.modules)}).` });

  let pkgDir;
  let version;
  try {
    pkgDir = resolve(typeof packageDir === 'function' ? packageDir() : packageDir);
    version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
    if (!version) throw new Error('package.json has no version');
  } catch (error) {
    return done({ status: 'error', exitCode: 1, message: `Cannot read the installed better-sqlite3 package: ${error.message}` });
  }

  const target = betterSqlite3PerAbiBindingPath(pkgDir, abi);
  assertSafeTarget(pkgDir, target);
  const asset = { name: prebuiltAssetName({ version, abi, platform, arch, libc }), version };
  const url = prebuiltAssetUrl(asset);
  const plan = { node: versions.node || null, abi, platform, arch, libc: libc || null, version, packageDir: pkgDir, target, asset: asset.name, url };
  say(`Node ${versions.node ? `v${versions.node} ` : ''}(module ABI ${abi}), ${platform}${libc ? `-${libc}` : ''}-${arch}; better-sqlite3 v${version} at ${pkgDir}`);
  say(`Target: ${target}`);

  const libEntryFor = () => verifierLibEntry || resolveVerifierLibEntry(pkgDir, version);
  const runVerify = (bindingPath) => {
    try { return verify({ bindingPath, libEntry: libEntryFor(), expectedAbi: abi }); }
    catch (error) { return { ok: false, error: error.message }; }
  };

  const targetExists = existsSync(target);
  if (targetExists && !force) {
    if (dryRun) {
      say('A plain-Node addon is already in place (not re-verified during a dry run).');
      return done({ status: 'dry-run', exitCode: 0, plan, message: `Dry run: ${target} already exists; nothing would change without --force.` });
    }
    const existing = runVerify(target);
    if (existing.ok) {
      return done({ status: 'already-present', exitCode: 0, plan, verification: existing, message: `Already prepared: ${target} loads under this Node (SQLite ${existing.sqliteVersion}). Use --force to replace it.` });
    }
    say(`The existing file does not load under this Node (${existing.error}); replacing it.`);
  }

  let cached = null;
  if (tarball) cached = resolve(tarball);
  else if (useCache) cached = findCachedTarball(url, cacheDirs);
  const sourceLabel = tarball ? `local tarball ${cached}` : cached ? `prebuild cache ${cached}` : `download ${url}`;

  if (dryRun) {
    say(`Would get ${asset.name} from ${sourceLabel}.`);
    say(`Would unpack ${TARBALL_ENTRY} in a temp folder, verify it with ${process.execPath}, then place it at ${target}.`);
    return done({ status: 'dry-run', exitCode: 0, plan, source: sourceLabel, message: 'Dry run: nothing was downloaded or written.' });
  }

  const staging = mkdtempSync(join(stagingParent, 'orbit-plain-node-sqlite-'));
  let tempTarget = null;
  try {
    let gz;
    if (cached) {
      if (!existsSync(cached)) return done({ status: 'error', exitCode: 1, plan, message: `Tarball not found: ${cached}` });
      if (statSync(cached).size > MAX_TARBALL_BYTES) return done({ status: 'error', exitCode: 1, plan, message: `Tarball is larger than ${MAX_TARBALL_BYTES} bytes: ${cached}` });
      say(`Using ${sourceLabel}.`);
      gz = readFileSync(cached);
    } else {
      say(`Downloading ${url}`);
      try {
        gz = await download(url);
      } catch (error) {
        const missing = error?.code === 'ASSET_NOT_FOUND';
        return done({
          status: missing ? 'no-prebuilt' : 'download-failed', exitCode: 1, plan,
          message: missing
            ? `better-sqlite3 v${version} publishes no prebuilt for Node ABI ${abi} on ${platform}${libc}-${arch}. Use a Node version that better-sqlite3 v${version} supports (its release page lists node-v<ABI> assets), or run Orbit under Electron with the desktop app. This script does not compile from source.`
            : `${error.message} If this computer is offline or GitHub is blocked, download ${asset.name} by hand and rerun with --tarball <file>.`,
        });
      }
    }
    let tar;
    try {
      tar = gunzipSync(gz, { maxOutputLength: MAX_TARBALL_BYTES * 4 });
    } catch (error) {
      return done({ status: 'error', exitCode: 1, plan, message: `The tarball is not valid gzip: ${error.message}` });
    }
    let addon;
    try {
      addon = extractFileFromTar(tar, TARBALL_ENTRY);
    } catch (error) {
      return done({ status: 'error', exitCode: 1, plan, message: `The tarball could not be read: ${error.message}` });
    }
    if (!addon || addon.length === 0) return done({ status: 'error', exitCode: 1, plan, message: `The tarball has no ${TARBALL_ENTRY}.` });
    if (addon.length > MAX_ADDON_BYTES) return done({ status: 'error', exitCode: 1, plan, message: 'The addon in the tarball is unexpectedly large.' });

    const stagedDir = join(staging, `build-node-abi${abi}`);
    mkdirSync(stagedDir);
    const staged = join(stagedDir, 'better_sqlite3.node');
    writeFileSync(staged, addon);
    say(`Unpacked ${addon.length} bytes into ${staging}; verifying with plain Node...`);
    const stagedCheck = runVerify(staged);
    if (!stagedCheck.ok) {
      return done({ status: 'verify-failed', exitCode: 1, plan, verification: stagedCheck, message: `The prebuilt did not load under this Node: ${stagedCheck.error}. Nothing was placed.` });
    }

    mkdirSync(dirname(target), { recursive: true });
    tempTarget = `${target}.${process.pid}-${Date.now().toString(36)}.tmp`;
    writeFileSync(tempTarget, addon);
    try {
      renameSync(tempTarget, target);
    } catch (error) {
      return done({ status: 'error', exitCode: 1, plan, message: `Could not move the addon into place (${error.code || error.message}). If a plain-Node Orbit server is running and using ${target}, stop it and rerun.` });
    }
    tempTarget = null;
    const placedCheck = runVerify(target);
    if (!placedCheck.ok) {
      rmSync(target, { force: true });
      return done({ status: 'verify-failed', exitCode: 1, plan, verification: placedCheck, message: `The placed addon did not load (${placedCheck.error}); it was removed again.` });
    }
    return done({
      status: 'prepared', exitCode: 0, plan, source: sourceLabel, verification: placedCheck,
      message: `Prepared ${target}. It loads under this Node (SQLite ${placedCheck.sqliteVersion}). Orbit's server picks it up automatically under plain Node; Electron keeps using build/Release.`,
    });
  } finally {
    if (tempTarget) rmSync(tempTarget, { force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const options = { force: false, dryRun: false, json: false, useCache: true, tarball: null, packageDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${arg} needs a value.`);
      i += 1;
      return next;
    };
    if (arg === '--force') options.force = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--no-cache') options.useCache = false;
    else if (arg === '--tarball') options.tarball = value();
    else if (arg === '--package-dir') options.packageDir = value();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option ${arg}.`);
  }
  return options;
}

const HELP = `Prepare better-sqlite3 for running Orbit's server under plain Node.

Usage: ${PLAIN_NODE_SQLITE_COMMAND} -- [options]

  --dry-run            Show what would happen; no network, no writes.
  --force              Replace an addon that is already in place.
  --json               Print one JSON result instead of text.
  --no-cache           Skip the npm prebuild cache and download.
  --tarball <file>     Use a prebuilt .tar.gz you downloaded yourself.
  --package-dir <dir>  better-sqlite3 package folder (default: the project's).

Never touches build/Release (the Electron addon the desktop app uses).`;

export async function main(argv = process.argv.slice(2), { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), run = preparePlainNodeSqlite } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err(`${error.message}\n\n${HELP}`);
    return 2;
  }
  if (options.help) { out(HELP); return 0; }
  const { json, packageDir, ...rest } = options;
  const result = await run({ ...rest, ...(packageDir ? { packageDir } : {}), log: json ? () => {} : out });
  if (json) out(JSON.stringify(result, null, 2));
  else (result.ok ? out : err)(result.ok ? result.message : `FAILED: ${result.message}`);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`FAILED: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
