import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ORBIT_PROJECT_SLUG,
  PROJECT_NATIVE_PROFILES,
  declaredNativeModuleNames,
} from '../src/native-module-profiles.js';
import { buildProjectWorktreeScaffold } from '../src/project-worktree-scaffolding.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const rebuildScript = join(projectRoot, 'scripts', 'rebuild-declared-native-modules.mjs');
const packageJson = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));

function derivedRebuildList() {
  const stdout = execFileSync(process.execPath, [rebuildScript, '--print'], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).pop());
}

// The defect this file exists to prevent: PROJECT_NATIVE_PROFILES declared
// better-sqlite3, node-pty and keytar while package.json rebuilt only
// better-sqlite3 and keytar. Nothing compared the two, so node-pty stayed
// required-but-never-built and orbit could not provision a pool slot under
// isolation:'required' at all.
test('postinstall rebuilds exactly what the native profile declares', () => {
  const declared = declaredNativeModuleNames(ORBIT_PROJECT_SLUG);

  assert.ok(declared.length > 0, 'the orbit profile must declare native modules');
  assert.deepEqual(derivedRebuildList(), { slug: ORBIT_PROJECT_SLUG, modules: declared });
});

test('the rebuild script derives its list rather than restating any module name', () => {
  const source = readFileSync(rebuildScript, 'utf8');
  // Names may appear in the header comment explaining the original drift, so
  // only the executable half of the file is checked.
  const code = source.split(/^import /m).slice(1).join('import ');

  for (const name of declaredNativeModuleNames(ORBIT_PROJECT_SLUG)) {
    assert.doesNotMatch(
      code,
      new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`),
      `${name} must reach the rebuild through the profile, not a literal in the script`,
    );
  }
});

test('the worktree contract and the rebuild list cannot disagree', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-derivation-'));
  try {
    const projectPath = join(root, 'orbit');
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'orbit' }), 'utf8');
    writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

    const worktree = buildProjectWorktreeScaffold(projectPath, null, { slug: ORBIT_PROJECT_SLUG });
    const verifiedByTheContract = worktree.nativeModules.map(declaration => declaration.name);

    assert.deepEqual(verifiedByTheContract, derivedRebuildList().modules);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The definition-time half of the contract: refuse to declare a module the
// build has no way to produce, instead of discovering it during provisioning.
test('every declared native module is a real dependency of this package', () => {
  const dependencies = new Set([
    ...Object.keys(packageJson.dependencies || {}),
    ...Object.keys(packageJson.devDependencies || {}),
    ...Object.keys(packageJson.optionalDependencies || {}),
  ]);

  for (const name of declaredNativeModuleNames(ORBIT_PROJECT_SLUG)) {
    assert.ok(dependencies.has(name), `native profile declares '${name}' but package.json does not depend on it`);
  }
});

test('malformed native declarations are rejected where they are written', () => {
  const profile = PROJECT_NATIVE_PROFILES[ORBIT_PROJECT_SLUG];

  assert.ok(Object.isFrozen(profile));
  assert.ok(Object.isFrozen(profile.nativeModules));
  for (const declaration of profile.nativeModules) {
    assert.equal(typeof declaration.name, 'string');
    assert.ok(['better-sqlite3', 'node-pty', 'keytar', 'require'].includes(declaration.verifier));
  }
});
