import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  inspectRepoSharedPromptNumberSources,
  refreshRepoRemoteRefsForPromptNumberBootstrap,
} from '../src/prompt-number-repo-floor.js';

const scratchParent = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'prompt-number-root-alias-'));
const repository = join(scratch, 'repository');
const alias = join(scratch, 'alias');
const foreign = join(scratch, 'foreign');
const noHooks = join(scratch, 'no-hooks');
mkdirSync(repository);
mkdirSync(foreign);
mkdirSync(noHooks);
symlinkSync(repository, alias, process.platform === 'win32' ? 'junction' : 'dir');
writeFileSync(join(repository, 'COMPLETION_LOG.md'), '## PROMPT #42 — existing claim\n');

function git(args) {
  const result = spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

git(['init']);
git(['config', 'user.email', 'orbit-test@example.invalid']);
git(['config', 'user.name', 'Orbit Test']);
git(['add', 'COMPLETION_LOG.md']);
git(['-c', `core.hooksPath=${noHooks}`, 'commit', '-m', 'Initialize root alias fixture']);

test.after(() => {
  const parent = realpathSync.native(scratchParent);
  const target = realpathSync.native(scratch);
  assert.ok(target.startsWith(parent + sep), 'fixture cleanup stays inside the Orbit scratch directory');
  rmSync(scratch, { recursive: true, force: true });
});

test('numbering authority accepts a registered junction for the same Git checkout', () => {
  const reported = git(['rev-parse', '--show-toplevel']);
  assert.equal(realpathSync.native(reported), realpathSync.native(alias));
  if (process.platform === 'win32') {
    assert.notEqual(resolve(reported).toLowerCase(), resolve(alias).toLowerCase(),
      'Git must report the physical path so this reproduces the drive alias mismatch');
  }

  const project = { slug: 'root-alias', path: alias, completion_log: 'COMPLETION_LOG.md' };
  const evidence = inspectRepoSharedPromptNumberSources(project);
  assert.deepEqual(evidence.logNums, ['42']);
  const refresh = refreshRepoRemoteRefsForPromptNumberBootstrap(project);
  assert.equal(refresh.reason, 'no-remotes');
});

test('a different Git root remains ineligible for bootstrap', () => {
  const calls = [];
  const result = refreshRepoRemoteRefsForPromptNumberBootstrap({ path: alias }, {
    runGit: (_root, args) => {
      calls.push(args);
      return { status: 0, stdout: `${foreign}\n` };
    },
  });
  assert.equal(result.reason, 'not-a-git-root');
  assert.deepEqual(calls, [['rev-parse', '--show-toplevel']]);
});
