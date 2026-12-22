#!/usr/bin/env node
/**
 * package.json postinstall.
 *
 * Rebuilds exactly the native modules the worktree contract declares in
 * src/native-module-profiles.js, against the bundled Electron ABI. The module
 * list is DERIVED, never typed here: a hardcoded `electron-rebuild -o a,b` in
 * package.json is what silently drifted from the declaration and left node-pty
 * required-but-never-built, so every freshly provisioned orbit pool slot was
 * missing node_modules/node-pty/build/Release/spawn-helper and no slot could
 * ever pass native verification.
 *
 * The two guards around the rebuild exist because a declaration the build
 * cannot satisfy must fail loudly at install time — in front of whoever edited
 * the profile — instead of surfacing minutes into a dispatch as an unprovisioned
 * slot on someone else's machine:
 *
 *   - before: every declared module must be a real dependency and be installed,
 *     so a typo or a module nobody depends on is caught by name.
 *   - after: every declared module must actually have build output, so a module
 *     electron-rebuild quietly skipped cannot be mistaken for one it built.
 *
 * Usage:
 *     node scripts/rebuild-declared-native-modules.mjs
 *     node scripts/rebuild-declared-native-modules.mjs --print   # derived list, build nothing
 */

import { spawnSync } from '../src/managed-child-process.js';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ORBIT_PROJECT_SLUG, declaredNativeModuleNames } from '../src/native-module-profiles.js';
import { decideElectronInstallSkip } from '../src/plain-node-install-skip.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const declared = declaredNativeModuleNames(ORBIT_PROJECT_SLUG);

function fail(message) {
  console.error(`[rebuild-native] ${message}`);
  process.exit(1);
}

/** Package root of a module inside THIS tree — never a hoisted parent's copy. */
function moduleRoot(name) {
  return join(projectRoot, 'node_modules', ...name.split('/'));
}

function assertDeclarationsAreBuildable() {
  const manifest = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
  const declaredDependencies = new Set([
    ...Object.keys(manifest.dependencies || {}),
    ...Object.keys(manifest.devDependencies || {}),
    ...Object.keys(manifest.optionalDependencies || {}),
  ]);
  const problems = [];
  for (const name of declared) {
    if (!declaredDependencies.has(name)) {
      problems.push(`'${name}' is declared in the native profile but nothing in package.json depends on it`);
      continue;
    }
    if (!existsSync(join(moduleRoot(name), 'package.json'))) {
      problems.push(`'${name}' is declared in the native profile but is not installed at ${moduleRoot(name)}`);
    }
  }
  if (problems.length) {
    fail(`the native profile declares modules this build cannot produce:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * A declared module is satisfied when this tree can actually LOAD it, which is
 * true two ways: electron-rebuild compiled it, or the package ships a prebuilt
 * binary for this platform+arch. Requiring compilation specifically is what
 * blocked this whole queue on 2026-08-15: node-pty ships working win32-x64
 * prebuilds and canonical Orbit has been running from them for weeks with an
 * EMPTY build/Release, yet every worktree `npm ci` hard-failed here because the
 * toolchain could not compile it (MSB8040 — the VS Build Tools install is
 * missing the optional Spectre-mitigated libraries). Provisioning failed, the
 * run was abandoned and re-dispatched, and one prompt burned 26 launch attempts
 * in 64 minutes while the queue looked merely "launching". The guard's real
 * purpose — never mistake an unusable module for a built one — is preserved:
 * a module with neither compiled output nor a usable prebuild still fails.
 */
function moduleArtifactStatus(name) {
  const releaseDir = join(moduleRoot(name), 'build', 'Release');
  // "Non-empty" is not "built". A failed MSBuild run still leaves an `obj`
  // intermediates directory behind, and counting that as build output is how a
  // module that produced nothing loadable could pass for one that compiled.
  // Observed 2026-08-15 in run-q10582: build/Release contained `obj` and
  // nothing else after node-gyp died on MSB8040. Require a real binary.
  let built = false;
  try { built = readdirSync(releaseDir).some(entry => entry.endsWith('.node')); } catch { built = false; }
  const prebuildDir = join(moduleRoot(name), 'prebuilds', `${process.platform}-${process.arch}`);
  let prebuilt = false;
  try { prebuilt = readdirSync(prebuildDir).some(entry => entry.endsWith('.node')); } catch { prebuilt = false; }
  return { name, built, prebuilt, releaseDir, prebuildDir, satisfied: built || prebuilt };
}

function assertEveryDeclaredModuleIsLoadable({ rebuildFailure = null } = {}) {
  const statuses = declared.map(moduleArtifactStatus);
  const problems = statuses.filter(status => !status.satisfied).map(status =>
    `'${status.name}' has neither build output at ${status.releaseDir} nor a ${process.platform}-${process.arch} prebuild at ${status.prebuildDir}`);
  if (problems.length) {
    const preface = rebuildFailure
      ? `electron-rebuild failed (${rebuildFailure}) and left declared native modules unusable`
      : 'declared native modules were not produced by the rebuild';
    fail(`${preface}:\n  - ${problems.join('\n  - ')}`);
  }
  for (const status of statuses.filter(status => !status.built && status.prebuilt)) {
    console.log(`[rebuild-native] '${status.name}' is not compiled here; using its ${process.platform}-${process.arch} prebuild.`);
  }
  if (rebuildFailure) {
    console.warn(`[rebuild-native] WARNING: electron-rebuild failed (${rebuildFailure}), but every declared native module is loadable from a prebuild, so the install continues. Compile support is degraded on this machine — a module that stops shipping prebuilds will fail here.`);
  }
}

function rebuild() {
  // Run @electron/rebuild's CLI entry through this Node directly rather than the
  // node_modules/.bin shim: on Windows the shim is a .cmd that Node's
  // shell:false spawn refuses to execute (EINVAL since the CVE-2024-27980 fix).
  const cli = join(projectRoot, 'node_modules', '@electron', 'rebuild', 'lib', 'cli.js');
  if (!existsSync(cli)) fail(`@electron/rebuild is not installed (expected ${cli})`);
  const args = ['-f', '-o', declared.join(',')];
  console.log(`[rebuild-native] electron-rebuild ${args.join(' ')} (derived from the ${ORBIT_PROJECT_SLUG} native profile)`);
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: process.platform === 'win32',
    shell: false,
  });
  // A non-zero rebuild is NOT decided here. Whether it is fatal depends on
  // whether the declared modules ended up loadable, which only the artifact
  // check can answer — a compile failure for a module that ships a usable
  // prebuild must not take down every worktree provision on this machine.
  if (result.error) return `could not be spawned: ${result.error.message}`;
  if (result.status !== 0) return `exited ${result.status}`;
  return null;
}

// Diagnostic: answer "is this tree's native state usable?" without invoking
// electron-rebuild. Deliberately side-effect free — running the real rebuild in
// the canonical checkout would relink better-sqlite3 and keytar, and on a
// machine that cannot compile that would destroy the binaries the running app
// is loading right now.
if (process.argv.includes('--check-artifacts')) {
  for (const status of declared.map(moduleArtifactStatus)) {
    const how = status.built ? 'compiled' : status.prebuilt ? `prebuild (${process.platform}-${process.arch})` : 'MISSING';
    console.log(`[rebuild-native] ${status.name.padEnd(16)} ${status.satisfied ? 'ok' : 'UNUSABLE'}  <- ${how}`);
  }
  assertEveryDeclaredModuleIsLoadable();
  console.log('[rebuild-native] every declared native module is loadable.');
  process.exit(0);
}

if (process.argv.includes('--print')) {
  console.log(JSON.stringify({ slug: ORBIT_PROJECT_SLUG, modules: declared }));
  process.exit(0);
}

// #8519: opt-in plain-Node install. Unset, this prints nothing and changes nothing.
const installSkip = decideElectronInstallSkip({ modules: declared });
if (installSkip.message) console.log(`[rebuild-native] ${installSkip.message}`);
if (installSkip.skip) process.exit(0);

if (declared.length === 0) {
  console.log('[rebuild-native] the native profile declares no modules — nothing to rebuild.');
  process.exit(0);
}

assertDeclarationsAreBuildable();
const rebuildFailure = rebuild();
assertEveryDeclaredModuleIsLoadable({ rebuildFailure });
console.log(`[rebuild-native] every declared native module is loadable: ${declared.join(', ')}`);
