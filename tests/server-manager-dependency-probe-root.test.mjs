// The restart supervisor refused every respawn with
//   "unusable dependency tree; evidence=node_modules is missing at
//    <repo>/node_modules/electron/dist/resources/app.asar.unpacked/node_modules"
// because the probe anchored itself on process.resourcesPath, which under a dev
// checkout points at electron's own dist resources. Every server crash became a
// manual outage. These tests pin the resolved root in both layouts and prove a
// genuinely gutted tree is still refused.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  inspectSidecarDependencyTree,
  resolveSidecarDependencyRoot,
  unexpectedRestartPreflight,
} from '../src/server-manager.js';

const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SURVIVING_CRITICAL = ['express', 'ws', 'better-sqlite3'];

function scratchDir(prefix) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, prefix));
}

function writeManifest(root, dependencies) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'orbit', dependencies }));
}

function installPackage(nodeModulesPath, name) {
  mkdirSync(join(nodeModulesPath, name), { recursive: true });
  writeFileSync(join(nodeModulesPath, name, 'package.json'), JSON.stringify({ name }));
}

/** A dev checkout: src/ beside node_modules, with electron's dist inside it. */
function devCheckout({ install = ['express', 'ws'] } = {}) {
  const root = scratchDir('sidecar-dev-');
  writeManifest(root, { express: '1.0.0', ws: '1.0.0' });
  const nodeModulesPath = join(root, 'node_modules');
  mkdirSync(nodeModulesPath, { recursive: true });
  for (const name of install) installPackage(nodeModulesPath, name);
  // The decoy that broke the probe: electron ships a resources dir of its own.
  const resourcesPath = join(nodeModulesPath, 'electron', 'dist', 'resources');
  mkdirSync(resourcesPath, { recursive: true });
  return { root, nodeModulesPath, resourcesPath, moduleDir: join(root, 'src') };
}

test('the probe resolves a dev checkout to the repo root, not electron dist resources', () => {
  const checkout = devCheckout();
  try {
    const resolved = resolveSidecarDependencyRoot({
      resourcesPath: checkout.resourcesPath,
      moduleDir: checkout.moduleDir,
    });
    assert.equal(resolved.resolved, true);
    assert.equal(resolved.root, checkout.root);

    const inspection = inspectSidecarDependencyTree({
      resourcesPath: checkout.resourcesPath,
      moduleDir: checkout.moduleDir,
    });
    assert.deepEqual(inspection, {
      usable: true,
      reason: 'direct runtime dependency manifests are present',
    });
  } finally {
    rmSync(checkout.root, { recursive: true, force: true });
  }
});

test('a healthy dev checkout lets the supervisor respawn after a crash', () => {
  const checkout = devCheckout();
  try {
    const preflight = unexpectedRestartPreflight({
      disarmPath: join(checkout.root, 'absent-disarm.json'),
      resourcesPath: checkout.resourcesPath,
      moduleDir: checkout.moduleDir,
    });
    assert.equal(preflight.allowed, true);
    assert.equal(preflight.dependencyTree.usable, true);
  } finally {
    rmSync(checkout.root, { recursive: true, force: true });
  }
});

test('this real checkout passes its own probe (the crash that stayed down)', () => {
  const disarmPath = join(scratchDir('sidecar-live-'), 'absent-disarm.json');
  try {
    const inspection = inspectSidecarDependencyTree();
    assert.equal(inspection.usable, true, `probe refused this checkout: ${inspection.reason}`);

    const preflight = unexpectedRestartPreflight({ disarmPath });
    assert.equal(preflight.allowed, true);
    assert.equal(
      /app\.asar\.unpacked/.test(preflight.dependencyTree.reason || ''),
      false,
      'dev-from-source must never be judged against a packaged resources path',
    );
  } finally {
    rmSync(join(disarmPath, '..'), { recursive: true, force: true });
  }
});

test('a gutted node_modules is still refused', () => {
  const root = scratchDir('sidecar-gutted-');
  try {
    writeManifest(root, { express: '1.0.0' });
    const resourcesPath = join(root, 'node_modules', 'electron', 'dist', 'resources');
    const inspection = inspectSidecarDependencyTree({
      resourcesPath,
      moduleDir: join(root, 'src'),
    });
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /node_modules is missing at/);
    assert.match(inspection.reason, new RegExp('node_modules$'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a half-deleted node_modules is still refused and names the missing package', () => {
  const checkout = devCheckout({ install: ['express'] });
  try {
    const inspection = inspectSidecarDependencyTree({
      resourcesPath: checkout.resourcesPath,
      moduleDir: checkout.moduleDir,
    });
    assert.deepEqual(inspection, {
      usable: false,
      reason: 'direct runtime dependencies are missing: ws',
    });
  } finally {
    rmSync(checkout.root, { recursive: true, force: true });
  }
});

test('a build-only dependency that was never installed does not block recovery', () => {
  const root = scratchDir('sidecar-buildtool-');
  try {
    // @electron/rebuild is mis-filed under "dependencies" (audit-1786a): a
    // build-time tool, absent from a pruned checkout that runs fine.
    writeManifest(root, {
      express: '1.0.0',
      ws: '1.0.0',
      'better-sqlite3': '1.0.0',
      '@electron/rebuild': '^3.7.2',
    });
    const nodeModulesPath = join(root, 'node_modules');
    for (const name of ['express', 'ws', 'better-sqlite3']) installPackage(nodeModulesPath, name);

    const inspection = inspectSidecarDependencyTree({
      resourcesPath: join(nodeModulesPath, 'electron', 'dist', 'resources'),
      moduleDir: join(root, 'src'),
    });
    assert.equal(inspection.usable, true, inspection.reason);
    assert.match(inspection.reason, /declared but not installed: @electron\/rebuild/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a mass deletion is refused even when the critical packages happen to survive', () => {
  const root = scratchDir('sidecar-wiped-');
  try {
    const declared = {};
    for (const name of SURVIVING_CRITICAL) declared[name] = '1.0.0';
    for (let i = 0; i < 12; i += 1) declared[`vendor-${i}`] = '1.0.0';
    writeManifest(root, declared);
    const nodeModulesPath = join(root, 'node_modules');
    for (const name of SURVIVING_CRITICAL) installPackage(nodeModulesPath, name);

    const inspection = inspectSidecarDependencyTree({
      resourcesPath: join(nodeModulesPath, 'electron', 'dist', 'resources'),
      moduleDir: join(root, 'src'),
    });
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /dependency tree looks partially deleted: 12 of 15/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an install in flight is still refused', () => {
  const checkout = devCheckout();
  try {
    mkdirSync(join(checkout.nodeModulesPath, '.staging'), { recursive: true });
    const inspection = inspectSidecarDependencyTree({
      resourcesPath: checkout.resourcesPath,
      moduleDir: checkout.moduleDir,
    });
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /dependency install appears in progress/);
  } finally {
    rmSync(checkout.root, { recursive: true, force: true });
  }
});

test('a packaged layout resolves to app.asar and accepts asarUnpack-ed natives', () => {
  const installRoot = scratchDir('sidecar-packaged-');
  try {
    const resourcesPath = join(installRoot, 'resources');
    const asarRoot = join(resourcesPath, 'app.asar');
    const unpackedRoot = join(resourcesPath, 'app.asar.unpacked');
    writeManifest(asarRoot, { express: '1.0.0', 'node-pty': '1.0.0' });
    installPackage(join(asarRoot, 'node_modules'), 'express');
    // electron-builder stores unpacked natives beside the archive, not inside it.
    installPackage(join(unpackedRoot, 'node_modules'), 'node-pty');

    const resolved = resolveSidecarDependencyRoot({
      resourcesPath,
      moduleDir: join(asarRoot, 'src'),
    });
    assert.equal(resolved.root, asarRoot);

    const inspection = inspectSidecarDependencyTree({
      resourcesPath,
      moduleDir: join(asarRoot, 'src'),
    });
    assert.equal(inspection.usable, true, inspection.reason);
  } finally {
    rmSync(installRoot, { recursive: true, force: true });
  }
});

test('no manifest anywhere is refused with the roots it tried', () => {
  const root = scratchDir('sidecar-empty-');
  try {
    const inspection = inspectSidecarDependencyTree({
      resourcesPath: join(root, 'resources'),
      moduleDir: join(root, 'nowhere', 'src'),
    });
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /no readable package\.json at any sidecar root/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('explicit path overrides still win, so existing callers are unaffected', () => {
  const checkout = devCheckout();
  try {
    const inspection = inspectSidecarDependencyTree({
      packageJsonPath: join(checkout.root, 'package.json'),
      nodeModulesPath: join(checkout.root, 'does-not-exist'),
    });
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /does-not-exist/);
  } finally {
    rmSync(checkout.root, { recursive: true, force: true });
  }
});

test('REPO_ROOT sanity: the live probe is anchored on this file, not resourcesPath', () => {
  const resolved = resolveSidecarDependencyRoot();
  assert.equal(resolved.resolved, true);
  assert.match(resolved.root.replace(/\\/g, '/').toLowerCase(), /orbit\/?$/);
  assert.equal(/app\.asar/.test(resolved.root), false);
  assert.ok(REPO_ROOT);
});
