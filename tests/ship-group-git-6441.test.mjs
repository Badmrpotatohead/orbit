import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  coordinateShipGroupGit,
  formatShipGitOperatorFailure,
} from '../src/ship-group-git.js';

const SCRATCH_ROOT = resolve('.orbit/tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args, { allowFailure = false } = {}) {
  const isolatedArgs = args[0] === 'push'
    ? ['-c', 'core.hooksPath=/dev/null', ...args]
    : args;
  const result = spawnSync('git', isolatedArgs, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Orbit Ship Test',
      GIT_AUTHOR_EMAIL: 'orbit-ship@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit Ship Test',
      GIT_COMMITTER_EMAIL: 'orbit-ship@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return {
    code: result.status ?? -1,
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
  };
}

function makeFixture(t) {
  const base = mkdtempSync(join(SCRATCH_ROOT, 'ship-git-6441-'));
  const remote = join(base, 'remote.git');
  const work = join(base, 'work');
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(work);
  git(base, ['init', '--bare', remote]);
  git(work, ['init', '-b', 'release-line']);
  writeFileSync(join(work, 'release.txt'), 'baseline\n');
  git(work, ['add', 'release.txt']);
  git(work, ['commit', '-m', 'baseline']);
  git(work, ['remote', 'add', 'origin', remote]);
  git(work, ['push', 'origin', 'release-line']);
  const baseline = git(work, ['rev-parse', 'refs/heads/release-line']).stdout.trim();

  git(work, ['switch', '-c', 'orbit/ship-7.4.0']);
  writeFileSync(join(work, 'release.txt'), 'baseline\nship\n');
  git(work, ['add', 'release.txt']);
  git(work, ['commit', '-m', 'ship release']);
  const shipTip = git(work, ['rev-parse', 'HEAD']).stdout.trim();
  const calls = [];
  const runGit = (args, stage) => {
    calls.push({ args: [...args], stage });
    return git(work, args, { allowFailure: true });
  };

  return { base, remote, work, baseline, shipTip, calls, runGit };
}

function project(branch = 'release-line') {
  return { gitPublish: { mode: 'push-upstream', remote: 'origin', branch } };
}

test('configured gitPublish.branch is the only canonical trunk and an attached ship branch stays attached', async (t) => {
  const fixture = makeFixture(t);
  const branchBefore = git(fixture.work, ['branch', '--show-current']).stdout.trim();

  const result = await coordinateShipGroupGit({
    projectRoot: fixture.work,
    project: project(),
    shipBranch: 'orbit/ship-7.4.0',
    version: '7.4.0',
    allSucceeded: true,
    runGit: fixture.runGit,
  });

  assert.equal(result.canonicalRef, 'refs/heads/release-line');
  assert.equal(result.commit, fixture.shipTip);
  assert.equal(result.branchDeleted, false);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/release-line']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.remote, ['rev-parse', 'refs/heads/release-line']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.remote, ['rev-parse', 'refs/tags/v7.4.0']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), branchBefore);
  assert.equal(fixture.calls.some(call => call.args[0] === 'checkout' || call.args[0] === 'switch'), false);
  assert.equal(fixture.calls.some(call => call.args.join(' ').includes('origin/HEAD')), false);
});

test('an unset configured canonical ref fails loudly without guessing or running Git', async () => {
  let gitCalls = 0;
  await assert.rejects(
    coordinateShipGroupGit({
      projectRoot: '/unused',
      project: { gitPublish: { mode: 'push-upstream' } },
      shipBranch: 'orbit/ship-7.4.0',
      version: '7.4.0',
      allSucceeded: true,
      runGit: () => { gitCalls += 1; },
    }),
    error => error.code === 'SHIP_CANONICAL_REF_UNSET'
      && /will not guess the canonical branch/.test(error.message)
      && error.operatorVisible === true,
  );
  assert.equal(gitCalls, 0);
});

test('a dirty canonical checkout fails visibly before merge and leaves branch and refs unchanged', async (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.work, 'operator-notes.txt'), 'do not overwrite\n');
  const branchBefore = git(fixture.work, ['branch', '--show-current']).stdout.trim();

  let failure;
  try {
    await coordinateShipGroupGit({
      projectRoot: fixture.work,
      project: project(),
      shipBranch: 'orbit/ship-7.4.0',
      version: '7.4.0',
      allSucceeded: true,
      runGit: fixture.runGit,
    });
  } catch (error) {
    failure = error;
  }

  assert.equal(failure?.code, 'SHIP_CANONICAL_DIRTY');
  assert.match(formatShipGitOperatorFailure(failure), /Ship publication failed.*canonical checkout is dirty.*operator-notes\.txt/s);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/release-line']).stdout.trim(), fixture.baseline);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/orbit/ship-7.4.0']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), branchBefore);
});

test('an attached canonical ref is never updated underneath its checkout', async (t) => {
  const fixture = makeFixture(t);
  git(fixture.work, ['switch', 'release-line']);

  await assert.rejects(
    coordinateShipGroupGit({
      projectRoot: fixture.work,
      project: project(),
      shipBranch: 'orbit/ship-7.4.0',
      version: '7.4.0',
      allSucceeded: true,
      runGit: fixture.runGit,
    }),
    error => error.code === 'SHIP_CANONICAL_REF_ATTACHED'
      && /ref-only update/.test(formatShipGitOperatorFailure(error)),
  );

  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), 'release-line');
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/release-line']).stdout.trim(), fixture.baseline);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/orbit/ship-7.4.0']).stdout.trim(), fixture.shipTip);
});

test('a push failure carries the real Git error, preserves the ship ref, and never changes the checked-out branch', async (t) => {
  const fixture = makeFixture(t);
  const branchBefore = git(fixture.work, ['branch', '--show-current']).stdout.trim();
  const runGit = (args, stage) => {
    fixture.calls.push({ args: [...args], stage });
    if (args[0] === 'push') return { code: 1, stdout: '', stderr: 'remote: exact-ref update rejected by policy' };
    return git(fixture.work, args, { allowFailure: true });
  };

  await assert.rejects(
    coordinateShipGroupGit({
      projectRoot: fixture.work,
      project: project(),
      shipBranch: 'orbit/ship-7.4.0',
      version: '7.4.0',
      allSucceeded: true,
      runGit,
    }),
    error => error.stage === 'push'
      && /exact-ref update rejected by policy/.test(formatShipGitOperatorFailure(error)),
  );

  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/orbit/ship-7.4.0']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), branchBefore);
  assert.equal(fixture.calls.some(call => call.stage === 'delete-ship-ref'), false);
});

for (const injected of [
  { stage: 'merge-canonical-ref', command: 'update-ref', detail: 'compare-and-swap rejected the canonical update' },
  { stage: 'create-tag', command: 'tag', detail: 'tag object could not be written' },
]) {
  test(`${injected.stage} failure is operator-visible and retains the ship branch`, async (t) => {
    const fixture = makeFixture(t);
    const branchBefore = git(fixture.work, ['branch', '--show-current']).stdout.trim();
    const runGit = (args, stage) => {
      fixture.calls.push({ args: [...args], stage });
      if (stage === injected.stage && args[0] === injected.command) {
        return { code: 1, stdout: '', stderr: injected.detail };
      }
      return git(fixture.work, args, { allowFailure: true });
    };

    await assert.rejects(
      coordinateShipGroupGit({
        projectRoot: fixture.work,
        project: project(),
        shipBranch: 'orbit/ship-7.4.0',
        version: '7.4.0',
        allSucceeded: true,
        runGit,
      }),
      error => error.stage === injected.stage
        && formatShipGitOperatorFailure(error).includes(injected.detail),
    );

    assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/orbit/ship-7.4.0']).stdout.trim(), fixture.shipTip);
    assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), branchBefore);
    assert.equal(fixture.calls.some(call => call.stage === 'delete-ship-ref'), false);
  });
}

test('a detached checkout stays detached and the ship branch is deleted only after confirmed merge and push', async (t) => {
  const fixture = makeFixture(t);
  git(fixture.work, ['checkout', '--detach', fixture.shipTip]);
  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), '');

  const result = await coordinateShipGroupGit({
    projectRoot: fixture.work,
    project: project('refs/heads/release-line'),
    shipBranch: 'orbit/ship-7.4.0',
    version: '7.4.0',
    allSucceeded: true,
    runGit: fixture.runGit,
  });

  assert.equal(result.branchDeleted, true);
  assert.equal(git(fixture.work, ['branch', '--show-current']).stdout.trim(), '');
  assert.notEqual(git(fixture.work, ['show-ref', '--verify', 'refs/heads/orbit/ship-7.4.0'], { allowFailure: true }).code, 0);
  const confirmIndex = fixture.calls.findIndex(call => call.stage === 'confirm-merge-before-delete');
  const pushIndex = fixture.calls.findIndex(call => call.stage === 'push');
  const deleteIndex = fixture.calls.findIndex(call => call.stage === 'delete-ship-ref');
  assert.ok(confirmIndex >= 0 && pushIndex >= 0 && deleteIndex > confirmIndex && deleteIndex > pushIndex);
});

test('a partial or failed ship group performs no Git operations and preserves the source branch', async (t) => {
  const fixture = makeFixture(t);
  let gitCalls = 0;
  const result = await coordinateShipGroupGit({
    projectRoot: fixture.work,
    project: { gitPublish: { mode: 'commit-only' } },
    shipBranch: 'orbit/ship-7.4.0',
    version: '7.4.0',
    allSucceeded: false,
    runGit: () => { gitCalls += 1; },
  });

  assert.equal(result.reason, 'ship-group-partial');
  assert.equal(result.branchDeleted, false);
  assert.equal(gitCalls, 0);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/orbit/ship-7.4.0']).stdout.trim(), fixture.shipTip);
  assert.equal(git(fixture.work, ['rev-parse', 'refs/heads/release-line']).stdout.trim(), fixture.baseline);
});

test('the build runner promotes ship Git exceptions to a failed card with the real error', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const start = server.indexOf('// Parse ship-group metadata');
  const end = server.indexOf('function interpretBuildError', start);
  assert.ok(start >= 0 && end > start);
  const coordination = server.slice(start, end);

  assert.match(coordination, /coordinateShipGroupGit\(\{/);
  assert.match(coordination, /queueUpdateStatus\(row\.id, 'failed', shipCoordinationError, coordErr\?\.message/);
  assert.match(coordination, /phase: 'ship-git', error: shipCoordinationError/);
  assert.doesNotMatch(coordination, /origin\/HEAD|git-checkout|coordination warning|merge\/tag warning/);
});
