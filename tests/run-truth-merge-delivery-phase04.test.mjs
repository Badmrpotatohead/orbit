import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { observeGitRunTruth } from '../src/run-truth.js';
import { gitAsync, gitAsyncWithInput } from './helpers/git.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = resolve(repoRoot, '.orbit/tmp');

async function runGit(cwd, args, options = {}) {
  try {
    const result = options.input == null
      ? await gitAsync(cwd, args)
      : await gitAsyncWithInput(cwd, args, { input: options.input });
    return { status: 0, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return {
      status: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
    };
  }
}

async function gitText(cwd, args) {
  const result = await runGit(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

test('run truth derives a no-ff merge delivery identity without rewrite reanchoring', async t => {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, 'run-truth-merge-phase04-'));
  const repo = join(root, 'repo');
  await mkdir(repo);
  t.after(() => rm(root, { recursive: true, force: true }));

  await gitText(repo, ['init', '-b', 'master']);
  await gitText(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await gitText(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await gitText(repo, ['add', 'base.txt']);
  await gitText(repo, ['commit', '-m', 'base']);
  await gitText(repo, ['switch', '-c', 'run/q1']);
  await writeFile(join(repo, 'delivered.txt'), 'run work\n');
  await gitText(repo, ['add', 'delivered.txt']);
  await gitText(repo, ['commit', '-m', 'run work']);
  const verifiedHash = await gitText(repo, ['rev-parse', 'HEAD']);
  await gitText(repo, ['switch', 'master']);
  await gitText(repo, ['merge', '--no-ff', '--no-edit', 'run/q1']);
  const integratedHash = await gitText(repo, ['rev-parse', 'HEAD']);
  assert.notEqual(verifiedHash, integratedHash, 'the no-ff delivery identity must differ from the verified run commit');

  const { observations } = await observeGitRunTruth({
    rows: [{
      id: 1,
      project: 'fixture',
      canonical_ref: 'refs/heads/master',
      run_branch: 'run/q1',
      run_commit_hash: verifiedHash,
      commit_verified_hash: verifiedHash,
      integrated_commit_hash: integratedHash,
    }],
    projectRoots: { fixture: repo },
    policies: { fixture: { mode: 'commit-only' } },
    runGit,
    fetch: false,
  });

  assert.equal(observations.length, 1);
  assert.equal(observations[0].deliveryCommit, integratedHash);
  assert.equal(observations[0].attributedCommit, verifiedHash);
  assert.equal(observations[0].onCanonical, true);
  assert.equal(observations[0].published, true);
});

test('production no longer enables the rewrite reanchor repair', async () => {
  const server = await readFile(resolve(repoRoot, 'src/server.js'), 'utf8');
  assert.doesNotMatch(server, /rewriteRepair|_identityAnchor/);
});
