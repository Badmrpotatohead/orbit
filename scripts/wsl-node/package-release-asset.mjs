#!/usr/bin/env node
// ============================================================
// Orbit — package the Linux helper as a release asset
// ============================================================
// Produces `dist/orbit-linux-helper-<version>-linux-x64.tar.gz` and its
// `.manifest.json` from the SAME source revision as the Windows release, so
// the desktop can hand a matching helper to any Ubuntu the operator installs.
//
// This is NOT a second artifact builder. The payload is produced by
// `build-artifact.mjs` and verified by `verify-package.py` — the same two
// programs the helper's own updater uses. This script only:
//
//   * chooses and drives a Linux build host,
//   * syncs the release's source revision into it,
//   * rebuilds the three native modules for Electron's pinned version,
//   * tars the verified artifact, and
//   * writes the release manifest (`src/linux-helper-release-asset.js`).
//
// WHERE IT RUNS, and why (recorded in context/audits/audit-041-linux-helper-release.md):
// normally GitHub Actions. `.github/workflows/linux-helper.yml` runs the
// `--in-distro` phase below on an ubuntu-22.04 runner against the release
// commit and attaches the pair to that version's draft release. Publishing a
// release starts that job, so cutting a release needs no extra step.
//
// The WSL path below is the MANUAL FALLBACK, for a release machine with no CI
// access: a WSL Ubuntu **22.04** distro on the Windows release machine, driven
// by `npm run package:linux-helper`. Not the Mac node — mac cannot produce
// linux-x64 native modules. Not 24.04 — glibc is forward- but not backward-
// compatible, so a 24.04 build would not run on Ubuntu 22.04, which the
// package contract still supports. If the 22.04 build distro is absent this
// script refuses and names it, rather than shipping a 24.04-only tarball.
//
// Usage (manual fallback, Windows release machine):
//   npm run package:linux-helper
//   node scripts/wsl-node/package-release-asset.mjs --distro Ubuntu-22.04
// Usage (any Linux build host — this is what CI runs):
//   node scripts/wsl-node/package-release-asset.mjs --in-distro \
//     --version 2.163.40 --out dist/orbit-linux-helper-2.163.40-linux-x64.tar.gz
//
// Environment:
//   ORBIT_WSL_BUILD_DISTRO   build distro name (default Ubuntu-22.04)
//   ORBIT_WSL_BUILD_ROOT     build root inside the distro (default ~/orbit-wsl-node-build)
//   ORBIT_WSL_ALLOW_ANY_UBUNTU=1  permit a non-22.04 build host (dev only)

import { execFileSync } from '../../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildHelperReleaseManifest,
  helperAssetNames,
  normalizeHelperVersion,
} from '../../src/linux-helper-release-asset.js';
import { ELECTRON_VERSION } from './package-contract.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const NATIVE_MODULES = ['better-sqlite3', 'node-pty', 'keytar'];

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function parseArgs(argv) {
  const out = { inDistro: false, distro: process.env.ORBIT_WSL_BUILD_DISTRO || 'Ubuntu-22.04' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--in-distro') out.inDistro = true;
    else if (argv[index] === '--distro') out.distro = String(argv[++index] || '').trim();
    else if (argv[index] === '--version') out.version = String(argv[++index] || '').trim();
    else if (argv[index] === '--out') out.out = String(argv[++index] || '').trim();
    else if (argv[index] === '--built-on') out.builtOn = String(argv[++index] || '').trim();
    else fail('bad_argument', `Unknown argument: ${argv[index]}`);
  }
  return out;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    cwd: options.cwd || root,
    env: options.env || process.env,
  });
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function releaseVersion(explicit) {
  return normalizeHelperVersion(
    explicit || process.env.ORBIT_WSL_ARTIFACT_APPLICATION_VERSION
    || JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
  );
}

function sourceCommit() {
  try {
    return run('git', ['rev-parse', 'HEAD'], { capture: true }).trim();
  } catch {
    return null;
  }
}

// ── Phase A: inside the Linux build host ─────────────────────
// Everything here already exists as a program; this only sequences it.
function buildInsideDistro({ version, out, builtOn }) {
  if (process.platform !== 'linux') fail('build_host_invalid', 'The --in-distro phase must run on Linux.');
  const osRelease = readFileSync('/etc/os-release', 'utf8');
  const versionId = (osRelease.match(/^VERSION_ID="?([^"\n]+)/m) || [])[1] || '';
  const hostLabel = builtOn || `Ubuntu ${versionId || 'unknown'}`;
  if (versionId !== '22.04' && process.env.ORBIT_WSL_ALLOW_ANY_UBUNTU !== '1') {
    fail(
      'build_host_glibc_floor',
      `The Linux helper must be built on Ubuntu 22.04 so it also runs on 22.04; this host is ${versionId || 'an unknown Ubuntu'}. `
      + 'Install the Ubuntu-22.04 build distro, or set ORBIT_WSL_ALLOW_ANY_UBUNTU=1 for a development-only build.',
    );
  }
  const buildRoot = process.env.ORBIT_WSL_BUILD_ROOT
    || join(process.env.HOME || '/root', 'orbit-wsl-node-build');
  const electronDist = join(buildRoot, 'electron-dist');
  if (!existsSync(electronDist)) {
    fail('electron_runtime_missing', `The Electron ${ELECTRON_VERSION} linux-x64 runtime is not staged at ${electronDist}.`);
  }
  const artifactDir = join(buildRoot, 'artifacts', `orbit-node-${version}`);
  const env = { ...process.env, ORBIT_WSL_ARTIFACT_APPLICATION_VERSION: version };

  for (const moduleName of NATIVE_MODULES) {
    run(join(root, 'node_modules/.bin/electron-rebuild'), [
      '--version', ELECTRON_VERSION, '--force', '--module-dir', '.', '--which-module', moduleName,
    ], { env });
  }
  run('npm', ['prune', '--omit=dev', '--ignore-scripts'], { env });
  run(process.execPath, [join(root, 'scripts/wsl-node/build-artifact.mjs'), root, root, electronDist, artifactDir], { env });
  run('python3', [join(root, 'scripts/wsl-node/verify-package.py'), artifactDir], { env });

  const names = helperAssetNames(version);
  const archive = out || join(buildRoot, 'artifacts', names.archive);
  mkdirSync(dirname(archive), { recursive: true });
  // Deterministic-ish tar: sorted names, fixed owner, no per-run mtime noise.
  run('tar', [
    '--sort=name', '--owner=0', '--group=0', '--numeric-owner',
    '--mtime=@0', '--format=gnu',
    '-czf', archive, '-C', dirname(artifactDir), `orbit-node-${version}`,
  ], { env });
  // The release manifest is written HERE, beside the tarball, by the one
  // function that knows the contract. That is what lets a Linux CI runner
  // finish the job alone: the Windows fallback below calls the same function
  // with the same inputs, so there is no second manifest writer.
  const releaseManifestPath = join(dirname(archive), names.manifest);
  const releaseManifest = buildHelperReleaseManifest({
    version,
    archiveBytes: statSync(archive).size,
    archiveSha256: sha256File(archive),
    packageManifest: JSON.parse(readFileSync(join(artifactDir, 'manifest.json'), 'utf8')),
    sourceCommit: sourceCommit(),
    builtOn: hostLabel,
  });
  writeFileSync(releaseManifestPath, `${JSON.stringify(releaseManifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    archive,
    releaseManifest: releaseManifestPath,
    artifactDir,
    version,
    builtOn: hostLabel,
    archiveSha256: releaseManifest.archiveSha256,
    archiveBytes: releaseManifest.archiveBytes,
  })}\n`);
}

// ── Phase B: from the Windows release machine ────────────────
function packageFromWindows({ distro, version }) {
  if (!distro) fail('build_distro_required', 'Name the Ubuntu 22.04 WSL build distro with --distro.');
  const listing = (() => {
    try {
      return execFileSync('wsl.exe', ['--list', '--quiet'], { windowsHide: true, timeout: 15_000 })
        .toString('utf16le').replace(/\0/g, '');
    } catch {
      return '';
    }
  })();
  if (!listing.split(/\r?\n/).map((line) => line.trim()).includes(distro)) {
    fail(
      'build_distro_missing',
      `The Linux helper build distro ${distro} is not installed on this machine. `
      + `Install it once with: wsl --install -d ${distro}`,
    );
  }
  const wslSource = execFileSync('wsl.exe', ['-d', distro, '--', 'wslpath', '-a', root.replaceAll('\\', '/')], {
    encoding: 'utf8', windowsHide: true,
  }).trim();
  const buildRoot = process.env.ORBIT_WSL_BUILD_ROOT || '$HOME/orbit-wsl-node-build';
  const stagedSource = `${buildRoot}/source`;
  const names = helperAssetNames(version);

  // One shell program: sync this exact revision in, install production deps,
  // then hand off to the --in-distro phase above.
  const script = [
    'set -euo pipefail',
    `BUILD_ROOT="${buildRoot}"`,
    `SOURCE="${stagedSource}"`,
    'mkdir -p "$SOURCE"',
    `rsync -a --delete --exclude node_modules --exclude .git --exclude .worktrees --exclude dist --exclude .orbit/tmp ${JSON.stringify(`${wslSource}/`)} "$SOURCE/"`,
    'cd "$SOURCE"',
    'export PATH="$BUILD_ROOT/node-v20.18.3-linux-x64/bin:$PATH"',
    'export npm_config_cache="$BUILD_ROOT/cache"',
    'npm ci --no-audit --no-fund',
    `ORBIT_WSL_ARTIFACT_APPLICATION_VERSION=${version} node scripts/wsl-node/package-release-asset.mjs --in-distro --version ${version} --out "$BUILD_ROOT/artifacts/${names.archive}"`,
    // wsl.exe splits its command argument on newlines, so this stays one line.
  ].join('; ');

  const output = execFileSync('wsl.exe', ['-d', distro, '--', 'bash', '-lc', script], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024,
  });
  const summary = JSON.parse(output.trim().split('\n').filter(Boolean).pop());

  const distDir = join(root, 'dist');
  mkdirSync(distDir, { recursive: true });
  const archive = join(distDir, names.archive);
  execFileSync('wsl.exe', ['-d', distro, '--', 'cp', '--', summary.archive,
    execFileSync('wsl.exe', ['-d', distro, '--', 'wslpath', '-a', archive.replaceAll('\\', '/')], { encoding: 'utf8', windowsHide: true }).trim(),
  ], { windowsHide: true });

  const packageManifest = JSON.parse(execFileSync('wsl.exe', [
    '-d', distro, '--', 'cat', `${summary.artifactDir}/manifest.json`,
  ], { encoding: 'utf8', windowsHide: true }));

  const manifest = buildHelperReleaseManifest({
    version,
    archiveBytes: statSync(archive).size,
    archiveSha256: sha256File(archive),
    packageManifest,
    sourceCommit: sourceCommit(),
    builtOn: distro,
  });
  writeFileSync(join(distDir, names.manifest), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ archive, manifest: join(distDir, names.manifest), version }, null, 2)}\n`);
}

try {
  const options = parseArgs(process.argv.slice(2));
  const version = releaseVersion(options.version);
  if (options.inDistro) buildInsideDistro({ version, out: options.out, builtOn: options.builtOn });
  else packageFromWindows({ distro: options.distro, version });
} catch (error) {
  console.error(`[package-release-asset] ${error?.code ? `${error.code}: ` : ''}${error?.message || error}`);
  process.exit(1);
}
