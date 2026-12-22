import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import Database from './helpers/sqlite.mjs';
import { ensurePromptNumberAssignmentSchema } from '../src/prompt-number-block-leases.js';
import { registeredProjectPath, runPromptNumberClaim } from '../scripts/prompt-number-claim.mjs';

// #8232: npm run git:claim always runs from the Orbit repo root, so binding a
// commit for another project (sivants-api #285, 2026-10-15) failed with
// "does not identify a local commit". Binding now verifies the commit in the
// claimed project's registered checkout first, then in cwd.

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-bind-project-${randomUUID()}`);
const orbitRepo = join(root, 'orbit');
const apiRepo = join(root, 'sivants-api');
const dbPath = join(root, 'queue.db');

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout || '').trim();
}

function commit(repo, file, subject) {
  writeFileSync(join(repo, file), `${subject}\n`);
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', subject]);
  return git(repo, ['rev-parse', 'HEAD']);
}

for (const repo of [orbitRepo, apiRepo]) {
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
}
const orbitHash = commit(orbitRepo, 'orbit.txt', '[Orbit] Prompt #9001 — orbit work');
const apiHash = commit(apiRepo, 'api.txt', '[Sivants API] Prompt #285 — No 14-day trial during alpha');
const apiOtherHash = commit(apiRepo, 'other.txt', '[Sivants API] Prompt #286 — other work');

const setup = new Database(dbPath);
ensurePromptNumberAssignmentSchema(setup);
setup.close();

test.after(() => rmSync(root, { recursive: true, force: true }));

const projects = { orbit: orbitRepo, 'sivants-api': apiRepo };
const claim = (project, number, sha, extra = {}) => runPromptNumberClaim({
  argv: ['--project', project, '--number', String(number), '--bind-commit', sha, '--db', dbPath],
  cwd: orbitRepo,
  DatabaseImpl: Database,
  resolveProjectPath: name => projects[name] || null,
  writeOutput: () => {},
  ...extra,
});

test('a commit in another project\'s registered repo binds even when run from the Orbit repo', () => {
  const bound = claim('sivants-api', 285, apiHash.slice(0, 7));
  assert.equal(bound.boundCommitHash, apiHash);
  assert.equal(bound.project, 'sivants-api');
});

test('Orbit commits still bind from cwd when the project has no registered path', () => {
  const bound = claim('orbit', 9001, orbitHash, { resolveProjectPath: () => null });
  assert.equal(bound.boundCommitHash, orbitHash);
});

test('the project repo is authoritative for the subject check', () => {
  assert.throws(() => claim('sivants-api', 287, apiOtherHash), /does not cite Prompt #287/);
});

test('a commit found nowhere names every repository it looked in', () => {
  assert.throws(
    () => claim('sivants-api', 288, 'c'.repeat(40)),
    (error) => {
      assert.match(error.message, /does not identify a local commit in /);
      assert.ok(error.message.includes(apiRepo) && error.message.includes(orbitRepo), error.message);
      return true;
    },
  );
});

test('the registered path comes from the config projects entry, and a bad config yields none', () => {
  const config = JSON.stringify({ projects: { 'sivants-api': { path: 'C:\\Sivants Projects\\sivants-api' } } });
  assert.equal(registeredProjectPath('sivants-api', () => config), 'C:\\Sivants Projects\\sivants-api');
  assert.equal(registeredProjectPath('missing', () => config), null);
  assert.equal(registeredProjectPath('sivants-api', () => '{not json'), null);
  assert.equal(registeredProjectPath('sivants-api', () => { throw new Error('ENOENT'); }), null);
});
