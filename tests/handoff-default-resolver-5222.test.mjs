import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { syncProjectCoreContextToDefaults } from '../src/context.js';
import {
  readHandoffDefault,
  resolveCanonicalHandoffDefaultPath,
} from '../src/handoff.js';

function makeRoot(prefix = 'orbit-handoff-resolver-') {
  return mkdtempSync(join(process.cwd(), `.tmp-${prefix}`));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

function writeDefault(base, ...segments) {
  const path = join(base, ...segments, 'handoff-default.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# ${segments.join('-')}\n`, 'utf8');
  return path;
}

test('override ownership reads only the project default and returns source plus path', () => {
  const root = makeRoot();
  try {
    const projectPath = writeDefault(root, 'context');
    const result = readHandoffDefault({
      path: root,
      context_dir: 'context',
      handoffDefaultMode: 'override',
    });

    assert.deepEqual(result, {
      content: '# context',
      source: 'project',
      path: projectPath,
    });
  } finally {
    cleanup(root);
  }
});

test('override ownership reports missing and empty project defaults without falling back', () => {
  const root = makeRoot();
  const previousDefaultsDir = process.env.ORBIT_DEFAULTS_DIR;
  try {
    const sharedRoot = join(root, 'shared');
    writeDefault(sharedRoot, 'core');
    process.env.ORBIT_DEFAULTS_DIR = sharedRoot;

    const project = { path: root, context_dir: 'context', handoffDefaultMode: 'override' };
    const projectPath = join(root, 'context', 'handoff-default.md');
    const missing = readHandoffDefault(project);
    assert.match(missing.error, new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(missing.error, /shared/);

    mkdirSync(join(root, 'context'), { recursive: true });
    writeFileSync(projectPath, ' \n', 'utf8');
    const empty = readHandoffDefault(project);
    assert.match(empty.error, new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(empty.error, /empty/);
  } finally {
    if (previousDefaultsDir === undefined) delete process.env.ORBIT_DEFAULTS_DIR;
    else process.env.ORBIT_DEFAULTS_DIR = previousDefaultsDir;
    cleanup(root);
  }
});

test('inherit and absent ownership resolve the canonical default', () => {
  const root = makeRoot();
  const previousDefaultsDir = process.env.ORBIT_DEFAULTS_DIR;
  try {
    const defaultsRoot = join(root, 'defaults-root');
    const canonicalPath = writeDefault(defaultsRoot, 'core');
    process.env.ORBIT_DEFAULTS_DIR = defaultsRoot;

    for (const handoffDefaultMode of ['inherit', undefined]) {
      const project = { path: join(root, 'project'), context_dir: 'context' };
      if (handoffDefaultMode !== undefined) project.handoffDefaultMode = handoffDefaultMode;
      assert.deepEqual(readHandoffDefault(project), {
        content: '# core',
        source: 'defaults',
        path: canonicalPath,
      });
    }
  } finally {
    if (previousDefaultsDir === undefined) delete process.env.ORBIT_DEFAULTS_DIR;
    else process.env.ORBIT_DEFAULTS_DIR = previousDefaultsDir;
    cleanup(root);
  }
});

test('canonical resolver honors all four paths in order and in isolation', () => {
  const root = makeRoot();
  try {
    const envRoot = join(root, 'env');
    const repoRoot = join(root, 'repo');
    const resourcesRoot = join(root, 'resources');
    const envPath = writeDefault(envRoot, 'core');
    const repoPath = writeDefault(repoRoot, 'defaults', 'core');
    const packagedDefaultsPath = writeDefault(resourcesRoot, 'defaults', 'core');
    const legacyPackagedPath = writeDefault(resourcesRoot, 'core-context');

    assert.equal(resolveCanonicalHandoffDefaultPath({
      defaultsDir: envRoot,
      repoRoot,
      resourcesPath: resourcesRoot,
    }), envPath);

    assert.equal(resolveCanonicalHandoffDefaultPath({
      defaultsDir: undefined,
      repoRoot,
      resourcesPath: resourcesRoot,
    }), repoPath);

    assert.equal(resolveCanonicalHandoffDefaultPath({
      defaultsDir: undefined,
      repoRoot: join(root, 'empty-repo'),
      resourcesPath: resourcesRoot,
    }), packagedDefaultsPath);

    rmSync(packagedDefaultsPath);
    assert.equal(resolveCanonicalHandoffDefaultPath({
      defaultsDir: undefined,
      repoRoot: join(root, 'empty-repo'),
      resourcesPath: resourcesRoot,
    }), legacyPackagedPath);
  } finally {
    cleanup(root);
  }
});

test('packaged resourcesPath resolves with ORBIT_DEFAULTS_DIR unset', () => {
  const root = makeRoot();
  const previousDefaultsDir = process.env.ORBIT_DEFAULTS_DIR;
  try {
    delete process.env.ORBIT_DEFAULTS_DIR;
    const resourcesPath = join(root, 'packaged-resources');
    const packagedPath = writeDefault(resourcesPath, 'defaults', 'core');

    assert.equal(resolveCanonicalHandoffDefaultPath({
      repoRoot: join(root, 'packaged-app'),
      resourcesPath,
    }), packagedPath);
  } finally {
    if (previousDefaultsDir === undefined) delete process.env.ORBIT_DEFAULTS_DIR;
    else process.env.ORBIT_DEFAULTS_DIR = previousDefaultsDir;
    cleanup(root);
  }
});

test('successful default reads do not log unless a stale embedded block is refreshed', () => {
  const root = makeRoot();
  const messages = [];
  const originalLog = console.log;
  try {
    const projectPath = writeDefault(root, 'context');
    console.log = message => messages.push(message);

    const result = readHandoffDefault({
      path: root,
      context_dir: 'context',
      handoffDefaultMode: 'override',
    });

    assert.equal(result.error, undefined);
    assert.equal(result.path, projectPath);
    assert.deepEqual(messages, []);
  } finally {
    console.log = originalLog;
    cleanup(root);
  }
});

test('core sync excludes the canonical handoff default but still syncs other core files', () => {
  const root = makeRoot();
  try {
    const project = { path: join(root, 'project'), context_dir: 'context' };
    const projectCore = join(project.path, 'context', 'core');
    const defaultsCore = join(root, 'defaults', 'core');
    mkdirSync(projectCore, { recursive: true });
    mkdirSync(defaultsCore, { recursive: true });

    const projectHandoff = join(projectCore, 'handoff-default.md');
    const defaultsHandoff = join(defaultsCore, 'handoff-default.md');
    writeFileSync(projectHandoff, '# project handoff\n', 'utf8');
    writeFileSync(defaultsHandoff, '# canonical handoff\n', 'utf8');
    assert.deepEqual(
      syncProjectCoreContextToDefaults(project, projectHandoff, '# replacement\n', { defaultsCoreDir: defaultsCore }),
      { synced: false, reason: 'canonical_handoff_default_excluded' },
    );
    assert.equal(readFileSync(defaultsHandoff, 'utf8'), '# canonical handoff\n');

    const projectOther = join(projectCore, 'workflow.md');
    const defaultsOther = join(defaultsCore, 'workflow.md');
    writeFileSync(projectOther, '# project workflow\n', 'utf8');
    writeFileSync(defaultsOther, '# old workflow\n', 'utf8');
    assert.deepEqual(
      syncProjectCoreContextToDefaults(project, projectOther, '# synced workflow\n', { defaultsCoreDir: defaultsCore }),
      { synced: true, path: defaultsOther },
    );
    assert.equal(readFileSync(defaultsOther, 'utf8'), '# synced workflow\n');
  } finally {
    cleanup(root);
  }
});
