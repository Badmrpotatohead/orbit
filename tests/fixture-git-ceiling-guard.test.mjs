// A test fixture under <checkout>/.orbit/tmp must never write into the
// checkout's own repository. From 2026-11-26 to 2026-12-04 a fixture's
// `git config user.name Fixture`, `core.hooksPath .git/no-hooks` and
// `commit.gpgsign false` landed in the canonical .git/config: 342 real
// commits were authored "Fixture" and the repository's hooks were off.
// A fixture without its own .git lets Git walk up into the checkout; the
// test runner now sets a Git ceiling at .orbit/tmp so that walk stops.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnGit } from './helpers/git.mjs';
import { testFixtureEnvironment } from '../scripts/test-fixture-environment.mjs';

function parentRepository(t) {
  const parent = mkdtempSync(join(tmpdir(), 'fixture-git-ceiling-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  assert.equal(spawnGit(parent, ['init', '-q']).status, 0);
  const orphan = join(parent, '.orbit', 'tmp', `fixture-${randomUUID()}`, 'repo');
  mkdirSync(orphan, { recursive: true });
  return { parent, orphan };
}

const localName = (repo, env) => spawnGit(repo, ['config', '--local', '--get', 'user.name'], { baseEnv: env });

test('without a ceiling, a fixture with no .git writes into the enclosing repository', (t) => {
  const { parent, orphan } = parentRepository(t);
  const env = { ...process.env };
  delete env.GIT_CEILING_DIRECTORIES;
  assert.equal(spawnGit(orphan, ['config', 'user.name', 'Fixture'], { baseEnv: env }).status, 0);
  assert.equal(localName(parent, env).stdout.trim(), 'Fixture', 'the hazard this guard exists for');
});

test('the test fixture environment stops a fixture with no .git at .orbit/tmp', (t) => {
  const { parent, orphan } = parentRepository(t);
  const env = testFixtureEnvironment(process.env, { repoRoot: parent });
  for (const args of [['config', 'user.name', 'Fixture'], ['config', 'core.hooksPath', '.git/no-hooks']]) {
    const result = spawnGit(orphan, args, { baseEnv: env });
    assert.notEqual(result.status, 0, `git ${args.join(' ')} must fail, not reach ${parent}`);
  }
  assert.notEqual(localName(parent, env).status, 0, 'parent repository config must be untouched');
  assert.notEqual(spawnGit(parent, ['config', '--local', '--get', 'core.hooksPath'], { baseEnv: env }).status, 0);
});

test('tests launched by the runner inherit the ceiling for this checkout', (t) => {
  const orphan = join(process.cwd(), '.orbit', 'tmp', `fixture-git-ceiling-${randomUUID()}`, 'repo');
  mkdirSync(orphan, { recursive: true });
  t.after(() => rmSync(join(orphan, '..'), { recursive: true, force: true }));
  const result = spawnGit(orphan, ['rev-parse', '--show-toplevel']);
  assert.notEqual(result.status, 0,
    `a directory under .orbit/tmp resolved to repository ${String(result.stdout).trim()}; `
    + 'scripts/run-electron-node-test.mjs must pass testFixtureEnvironment() to every test process');
});
