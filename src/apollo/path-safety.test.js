// ============================================================
// Orbit - Apollo path safety primitive tests (Phase 1c-a-1)
// ============================================================
// Run via: node --test src/apollo/path-safety.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathSafeStrict } from './path-safety.js';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apollo-test-'));
  const projectPath = path.join(root, 'project');
  const outsidePath = path.join(root, 'outside');
  fs.mkdirSync(projectPath);
  fs.mkdirSync(outsidePath);
  return { root, projectPath, outsidePath };
}

function cleanupFixture(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return null;
  } catch (err) {
    return err;
  }
}

test('path inside project that exists is safe and resolves to realpath', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const filePath = path.join(projectPath, 'real.txt');
  fs.writeFileSync(filePath, 'hello');

  const result = isPathSafeStrict(projectPath, 'real.txt');
  assert.deepEqual(result, { safe: true, resolvedAbsolutePath: fs.realpathSync(filePath) });
});

test('path inside project that does not exist is safe with string-resolved path', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const result = isPathSafeStrict(projectPath, 'typo.txt');
  assert.deepEqual(result, {
    safe: true,
    resolvedAbsolutePath: path.resolve(projectPath, 'typo.txt'),
  });
});

test('path with dot-dot escaping project root is unsafe', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const result = isPathSafeStrict(projectPath, '..');
  assert.equal(result.safe, false);
  assert.match(result.reason, /scope|project root/);
});

test('absolute path outside project is unsafe', (t) => {
  const { root, projectPath, outsidePath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const outsideFile = path.join(outsidePath, 'external.txt');
  fs.writeFileSync(outsideFile, 'outside');

  const result = isPathSafeStrict(projectPath, outsideFile);
  assert.equal(result.safe, false);
  assert.match(result.reason, /project root/);
});

test('symlink inside project pointing inside project is safe', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const targetPath = path.join(projectPath, 'real.txt');
  const linkPath = path.join(projectPath, 'mylink');
  fs.writeFileSync(targetPath, 'inside');

  const err = trySymlink(targetPath, linkPath);
  if (err) {
    t.skip(`OS denied symlink creation for inside-project fixture: ${err.message}`);
    return;
  }

  const result = isPathSafeStrict(projectPath, 'mylink');
  assert.deepEqual(result, { safe: true, resolvedAbsolutePath: fs.realpathSync(targetPath) });
});

test('symlink inside project pointing outside project is unsafe', (t) => {
  const { root, projectPath, outsidePath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const targetPath = path.join(outsidePath, 'external.txt');
  const linkPath = path.join(projectPath, 'outside-link');
  fs.writeFileSync(targetPath, 'outside');

  const err = trySymlink(targetPath, linkPath);
  if (err) {
    t.skip(`OS denied symlink creation for outside-project fixture: ${err.message}`);
    return;
  }

  const result = isPathSafeStrict(projectPath, 'outside-link');
  assert.equal(result.safe, false);
  assert.match(result.reason, /symlink/);
});

test('non-existent path that string-resolves outside project is unsafe', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const result = isPathSafeStrict(projectPath, path.join('..', 'missing-outside.txt'));
  assert.equal(result.safe, false);
  assert.match(result.reason, /project root/);
});

test('project path with and without trailing separator both work', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const filePath = path.join(projectPath, 'real.txt');
  fs.writeFileSync(filePath, 'hello');

  const withoutTrailing = isPathSafeStrict(projectPath, 'real.txt');
  const withTrailing = isPathSafeStrict(`${projectPath}${path.sep}`, 'real.txt');

  assert.deepEqual(withoutTrailing, { safe: true, resolvedAbsolutePath: fs.realpathSync(filePath) });
  assert.deepEqual(withTrailing, { safe: true, resolvedAbsolutePath: fs.realpathSync(filePath) });
});

test('project path may itself be a symlink and still compare realpaths correctly', (t) => {
  const { root, projectPath } = makeFixture();
  t.after(() => cleanupFixture(root));

  const aliasedProject = path.join(root, 'aliased-project');
  const filePath = path.join(projectPath, 'real.txt');
  fs.writeFileSync(filePath, 'hello');

  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const err = trySymlink(projectPath, aliasedProject, type);
  if (err) {
    t.skip(`OS denied symlink creation for aliased project fixture: ${err.message}`);
    return;
  }

  const result = isPathSafeStrict(aliasedProject, 'real.txt');
  assert.deepEqual(result, { safe: true, resolvedAbsolutePath: fs.realpathSync(filePath) });
});

