import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve('.');
const scratchRoot = join(repoRoot, '.orbit', 'tmp');

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  return { status: result.status, output: `${result.stdout || ''}\n${result.stderr || ''}` };
}

test('a missing Electron and dependency tree does not prevent a valid source commit', () => {
  mkdirSync(scratchRoot, { recursive: true });
  const fixture = mkdtempSync(join(scratchRoot, 'precommit-no-deps-'));
  try {
    assert.equal(git(fixture, ['init', '-b', 'master']).status, 0);
    assert.equal(git(fixture, ['config', 'user.email', 'orbit-test@example.invalid']).status, 0);
    assert.equal(git(fixture, ['config', 'user.name', 'Orbit Test']).status, 0);
    assert.equal(git(fixture, ['config', 'core.hooksPath', '.githooks']).status, 0);
    mkdirSync(join(fixture, '.githooks'));
    mkdirSync(join(fixture, 'scripts'));
    mkdirSync(join(fixture, 'src'));
    copyFileSync(join(repoRoot, '.githooks', 'pre-commit'), join(fixture, '.githooks', 'pre-commit'));
    copyFileSync(join(repoRoot, 'scripts', 'precommit-parse-guard.mjs'), join(fixture, 'scripts', 'precommit-parse-guard.mjs'));
    for (const name of [
      'precommit-scope-guard.mjs',
      'check-duplicate-top-level-functions.mjs',
      'performance-hotpath-gate.mjs',
    ]) {
      writeFileSync(join(fixture, 'scripts', name), 'process.exit(0);\n');
    }
    mkdirSync(join(fixture, 'tests'));
    writeFileSync(join(fixture, 'tests', 'prompt-status-writer-inventory-6163.test.mjs'), 'process.exit(0);\n');

    writeFileSync(join(fixture, 'src', 'server.js'), 'export const valid = true;\n');
    assert.equal(git(fixture, ['add', '-A']).status, 0);
    const valid = git(fixture, ['commit', '-m', 'valid without dependencies']);
    assert.equal(valid.status, 0, valid.output);
    assert.match(valid.output, /Electron runtime is missing/);
    assert.match(valid.output, /SKIPPED: node_modules is missing/);

    writeFileSync(join(fixture, 'src', 'server.js'), 'export const = ;\n');
    assert.equal(git(fixture, ['add', 'src/server.js']).status, 0);
    const invalid = git(fixture, ['commit', '-m', 'invalid syntax']);
    assert.notEqual(invalid.status, 0, invalid.output);
    assert.match(invalid.output, /parse error/);
  } finally {
    const relativeFixture = relative(scratchRoot, fixture);
    assert.ok(relativeFixture && !relativeFixture.startsWith('..') && !isAbsolute(relativeFixture));
    rmSync(fixture, { recursive: true, force: true });
  }
});
