import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './helpers/git.mjs';
import { publishRequestedReleaseTag, recordRequestedReleaseVersion, stageRequestedReleaseVersion } from '../src/modules/release-provenance.js';

const roots = [];
let inheritedGitConfig;
test.beforeEach(() => {
  inheritedGitConfig = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key));
  for (const [key] of inheritedGitConfig) delete process.env[key];
});
test.afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  for (const [key, value] of inheritedGitConfig) process.env[key] = value;
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-release-8071-'));
  roots.push(root);
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.name', 'Release Test']);
  git(root, ['config', 'user.email', 'release@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  const hooks = join(root, '.orbit', 'tmp', 'hooks');
  mkdirSync(hooks, { recursive: true });
  git(root, ['config', 'core.hooksPath', hooks]);
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  writeFileSync(join(root, 'package-lock.json'), '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}\n');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Log\n');
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), '# Archive\n');
  writeFileSync(join(root, 'code.txt'), 'source\n');
  git(root, ['add', 'package.json', 'package-lock.json', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md', 'code.txt']);
  git(root, ['commit', '-m', 'initial']);
  const origin = join(root, '.orbit', 'tmp', 'origin.git');
  git(root, ['init', '--bare', origin]);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  git(root, ['remote', 'add', 'origin', origin]);
  git(root, ['push', 'origin', 'master']);
  const writer = join(root, '.orbit', 'tmp', 'writer');
  git(root, ['clone', origin, writer]);
  git(writer, ['config', 'user.name', 'Projection Test']);
  git(writer, ['config', 'user.email', 'projection@example.invalid']);
  git(writer, ['config', 'core.autocrlf', 'false']);
  const writerHooks = join(root, '.orbit', 'tmp', 'writer-hooks');
  mkdirSync(writerHooks);
  git(writer, ['config', 'core.hooksPath', writerHooks]);
  return { root, origin, writer, hooks, initial: git(root, ['rev-parse', 'HEAD']) };
}

function advance(writer, path, contents = 'upstream projection\n') {
  writeFileSync(join(writer, path), contents);
  git(writer, ['add', path]);
  git(writer, ['commit', '-m', 'upstream advance']);
  git(writer, ['push', 'origin', 'master']);
  return git(writer, ['rev-parse', 'HEAD']);
}

const setVersion = async (worktree, _config, version) => {
  writeFileSync(join(worktree, 'package.json'), `{"name":"fixture","version":"${version}"}\n`);
  writeFileSync(join(worktree, 'package-lock.json'), `{"version":"${version}","lockfileVersion":3,"packages":{"":{"version":"${version}"}}}\n`);
};
const publish = (root, options = {}) => publishRequestedReleaseTag(root, { git: { branch: 'master' } }, {}, '1.0.1', { setVersion, ...options });

function dirtyLogs(root) {
  const staged = Buffer.from('# Log\r\nstaged projection ✓\r\n');
  const log = Buffer.from('# Log\r\nstaged plus unstaged projection ✓\r\n');
  const archive = Buffer.from('# Archive\r\noperator pending projection\r\n');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), staged);
  git(root, ['add', 'COMPLETION_LOG.md']);
  writeFileSync(join(root, 'COMPLETION_LOG.md'), log);
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), archive);
  const index = git(root, ['rev-parse', ':COMPLETION_LOG.md']);
  return () => {
    assert.deepEqual(readFileSync(join(root, 'COMPLETION_LOG.md')), log);
    assert.deepEqual(readFileSync(join(root, 'COMPLETION_LOG.archive.md')), archive);
    assert.equal(git(root, ['rev-parse', ':COMPLETION_LOG.md']), index);
    assert.equal(git(root, ['stash', 'list']), '');
  };
}

function assertPublished({ root, origin }, result, parent) {
  for (const repo of [root, origin]) {
    assert.equal(git(repo, ['rev-parse', 'refs/tags/v1.0.1^{commit}']), result.commit);
    assert.equal(git(repo, ['cat-file', '-t', 'refs/tags/v1.0.1']), 'tag');
    assert.equal(git(repo, ['rev-parse', 'refs/orbit/release-versions/v1.0.1']), result.commit);
    assert.equal(JSON.parse(git(repo, ['show', `${result.commit}:package.json`])).version, '1.0.1');
    assert.equal(JSON.parse(git(repo, ['show', `${result.commit}:package-lock.json`])).packages[''].version, '1.0.1');
  }
  assert.equal(git(origin, ['rev-parse', 'master']), result.commit);
  assert.equal(git(root, ['rev-parse', `${result.commit}^`]), parent);
  assert.equal(result.sourceCommit, parent);
  assert.equal(git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', parent, result.commit]), 'package-lock.json\npackage.json');
}

function assertRejectedRefs({ root, origin, initial }) {
  assert.equal(git(root, ['rev-parse', 'HEAD']), initial);
  for (const repo of [root, origin]) {
    assert.equal(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/tags/v1.0.1', 'refs/orbit/release-versions/v1.0.1', 'refs/orbit/release-archive/1.0.1']), '');
  }
}

// Git has already advertised origin's old tip when this hook runs. The other
// clone pushes during the hook itself, reproducing the measured Dispatch race.
function installRaceHook(fixture, plan) {
  const { root, writer, hooks } = fixture;
  const state = join(hooks, 'state.json');
  const script = join(hooks, 'race.mjs');
  writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
import { git } from ${JSON.stringify(new URL('./helpers/git.mjs', import.meta.url).href)};
const root = ${JSON.stringify(root)}, writer = ${JSON.stringify(writer)}, statePath = ${JSON.stringify(state)};
const plan = ${JSON.stringify(plan)};
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : {attempts:0, commits:[], upstream:[]};
state.commits.push(git(root, ['rev-parse', 'refs/orbit/release-versions/v1.0.1']));
const edits = plan[state.attempts++];
if (edits) {
  for (const edit of edits) {
    fs.writeFileSync(path.join(writer, edit.path), edit.contents);
    git(writer, ['add', edit.path]);
    git(writer, ['commit', '-m', 'projection during pre-push']);
  }
  git(writer, ['push', 'origin', 'master']);
  state.upstream.push(git(writer, ['rev-parse', 'HEAD']));
}
fs.writeFileSync(statePath, JSON.stringify(state));
`);
  const quote = value => `'${value.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 ${quote(process.execPath)} ${quote(script)}\n`, { mode: 0o755 });
  return () => JSON.parse(readFileSync(state, 'utf8'));
}

test('behind-only completion logs publish on the fetched tip without touching dirty checkout bytes or index', async () => {
  const fixture = setup();
  advance(fixture.writer, 'COMPLETION_LOG.md');
  const tip = advance(fixture.writer, 'COMPLETION_LOG.archive.md');
  const preserved = dirtyLogs(fixture.root);
  const result = await publish(fixture.root);
  assertPublished(fixture, result, tip);
  preserved();
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), fixture.initial);
  assert.match(result.notes.join(' '), /checkout was left in place/);
  assert.match(result.message, /checkout was left in place/);
});

test('clean checkout fast-forwards through upstream log-only commits after publication', async () => {
  const fixture = setup();
  const tip = advance(fixture.writer, 'COMPLETION_LOG.md');
  const result = await publish(fixture.root);
  assertPublished(fixture, result, tip);
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), result.commit);
  assert.equal(git(fixture.root, ['status', '--porcelain', '-uno']), '');
  assert.deepEqual(result.notes, []);
});

// #8454: behind-only is not a refusal for any content. The version is recorded
// on the fetched origin tip, which is what gets built.
for (const scenario of ['code', 'code-revert', 'rename']) {
  test(`behind-only ${scenario} drift publishes on the fetched tip`, async () => {
    const fixture = setup();
    let tip;
    if (scenario === 'rename') {
      git(fixture.writer, ['mv', 'COMPLETION_LOG.md', 'source.md']);
      git(fixture.writer, ['commit', '-m', 'rename out of logs']);
      git(fixture.writer, ['push', 'origin', 'master']);
      tip = git(fixture.writer, ['rev-parse', 'HEAD']);
    } else {
      tip = advance(fixture.writer, 'code.txt', 'changed code\n');
      if (scenario === 'code-revert') tip = advance(fixture.writer, 'code.txt', 'source\n');
    }
    assertPublished(fixture, await publish(fixture.root), tip);
  });
}

for (const scenario of ['ahead-log', 'diverged-log']) {
  test(`pre-build source check refuses ${scenario} drift`, async () => {
    const fixture = setup();
    writeFileSync(join(fixture.root, 'COMPLETION_LOG.md'), 'local committed projection\n');
    git(fixture.root, ['add', 'COMPLETION_LOG.md']);
    git(fixture.root, ['commit', '-m', 'local projection']);
    if (scenario === 'diverged-log') advance(fixture.writer, 'COMPLETION_LOG.archive.md');
    fixture.initial = git(fixture.root, ['rev-parse', 'HEAD']);
    let calls = 0;
    await assert.rejects(publish(fixture.root, { setVersion: async () => { calls++; } }), error => error.code === 'source_not_current');
    assert.equal(calls, 0);
    assertRejectedRefs(fixture);
  });
}

test('a merged non-log side commit publishes on the fetched tip', async () => {
  const fixture = setup();
  git(fixture.writer, ['checkout', '-b', 'side']);
  advance(fixture.writer, 'code.txt', 'side code\n');
  git(fixture.writer, ['checkout', 'master']);
  advance(fixture.writer, 'COMPLETION_LOG.md');
  git(fixture.writer, ['merge', '--no-ff', 'side', '-m', 'merge code']);
  const tip = advance(fixture.writer, 'code.txt', 'source\n');
  assertPublished(fixture, await publish(fixture.root), tip);
});

test('edits to the version files still refuse publication', async () => {
  const fixture = setup();
  writeFileSync(join(fixture.root, 'package-lock.json'), '{"version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"},"x":{}}}\n');
  await assert.rejects(publish(fixture.root), error => error.code === 'release_checkout_dirty');
  assertRejectedRefs(fixture);
});

test('edits to other files do not block publication and stay in place', async () => {
  const fixture = setup();
  writeFileSync(join(fixture.root, 'code.txt'), 'operator code\n');
  assertPublished(fixture, await publish(fixture.root), fixture.initial);
  assert.equal(readFileSync(join(fixture.root, 'code.txt'), 'utf8'), 'operator code\n');
});

test('completion-log commit inside pre-push rebuilds and publishes all three refs with identical version blobs', async () => {
  const fixture = setup();
  const preserved = dirtyLogs(fixture.root);
  const state = installRaceHook(fixture, [[{ path: 'COMPLETION_LOG.md', contents: 'race projection\n' }]]);
  let setters = 0;
  const result = await publish(fixture.root, { setVersion: async (...args) => { setters++; await setVersion(...args); } });
  const evidence = state();
  assert.equal(evidence.attempts, 2);
  assert.equal(result.logOnlyRetries, 1);
  assert.equal(setters, 1);
  assertPublished(fixture, result, evidence.upstream[0]);
  for (const path of ['package.json', 'package-lock.json']) {
    assert.equal(git(fixture.root, ['rev-parse', `${result.commit}:${path}`]), git(fixture.root, ['rev-parse', `${evidence.commits[0]}:${path}`]));
  }
  preserved();
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), fixture.initial);
});

test('three consecutive pre-push projections retry immediately and keep the clean branch aligned', async () => {
  const fixture = setup();
  const state = installRaceHook(fixture, [1, 2, 3].map(n => [{ path: n % 2 ? 'COMPLETION_LOG.md' : 'COMPLETION_LOG.archive.md', contents: `projection ${n}\n` }]));
  const result = await publish(fixture.root);
  assert.equal(state().attempts, 4);
  assert.equal(result.logOnlyRetries, 3);
  assertPublished(fixture, result, state().upstream.at(-1));
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), result.commit);
});

test('a checkout changed during version preparation stays in place and publication reports a note', async () => {
  const fixture = setup();
  const result = await publish(fixture.root, {
    setVersion: async (...args) => {
      await setVersion(...args);
      writeFileSync(join(fixture.root, 'code.txt'), 'new operator work\n');
    },
  });
  assertPublished(fixture, result, fixture.initial);
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), fixture.initial);
  assert.equal(readFileSync(join(fixture.root, 'code.txt'), 'utf8'), 'new operator work\n');
  assert.match(result.notes.join(' '), /checkout was left in place/);
});

for (const scenario of ['code', 'code-revert', 'log-then-code']) {
  test(`pre-push ${scenario} race retains release_push_rejected and rolls back private provenance`, async () => {
    const fixture = setup();
    const preserved = dirtyLogs(fixture.root);
    const code = [{ path: 'code.txt', contents: 'racing code\n' }];
    const plan = scenario === 'log-then-code'
      ? [[{ path: 'COMPLETION_LOG.md', contents: 'first projection\n' }], code]
      : [scenario === 'code-revert' ? [...code, { path: 'code.txt', contents: 'source\n' }] : code];
    const state = installRaceHook(fixture, plan);
    await assert.rejects(publish(fixture.root), error => error.code === 'release_push_rejected' && error.rollback.ok);
    assert.equal(state().attempts, scenario === 'log-then-code' ? 2 : 1);
    assertRejectedRefs(fixture);
    preserved();
  });
}

test('continuous log-only races stop at the measured five-retry bound and preserve checkout', async () => {
  const fixture = setup();
  const preserved = dirtyLogs(fixture.root);
  const state = installRaceHook(fixture, Array.from({ length: 6 }, (_, n) => [{ path: 'COMPLETION_LOG.md', contents: `projection ${n}\n` }]));
  await assert.rejects(publish(fixture.root), error => error.code === 'release_push_rejected' && error.rollback.ok);
  assert.equal(state().attempts, 6);
  assertRejectedRefs(fixture);
  preserved();
});

test('staged pre-build provenance also uses the fetched log-only tip', async () => {
  const fixture = setup();
  const tip = advance(fixture.writer, 'COMPLETION_LOG.md');
  const preserved = dirtyLogs(fixture.root);
  const result = await stageRequestedReleaseVersion(fixture.root, { git: { branch: 'master' } }, {}, '1.0.1', {
    releaseGroupId: 'group-8071', setVersion,
  });
  assert.equal(result.sourceCommit, tip);
  assert.equal(git(fixture.origin, ['rev-parse', 'refs/orbit/release-pending/group-8071^']), tip);
  preserved();
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), fixture.initial);
});

test('a failed retry restores pre-existing private provenance and the original annotated tag object', async () => {
  const fixture = setup();
  const original = await recordRequestedReleaseVersion(fixture.root, {}, '1.0.1', { setVersion, attachToBranch: false });
  git(fixture.root, ['tag', '--annotate', 'v1.0.1', original.commit, '--message', 'original annotation']);
  const tagObject = git(fixture.root, ['rev-parse', 'refs/tags/v1.0.1']);
  const state = installRaceHook(fixture, [
    [{ path: 'COMPLETION_LOG.md', contents: 'retry projection\n' }],
    [{ path: 'code.txt', contents: 'reject later code\n' }],
  ]);
  await assert.rejects(publish(fixture.root), error => error.code === 'release_push_rejected' && error.rollback.ok);
  assert.equal(state().attempts, 2);
  assert.equal(git(fixture.root, ['rev-parse', 'refs/tags/v1.0.1']), tagObject);
  assert.equal(git(fixture.root, ['rev-parse', 'refs/orbit/release-versions/v1.0.1']), original.commit);
  assert.equal(git(fixture.root, ['for-each-ref', '--format=%(objectname)', 'refs/orbit/release-archive/1.0.1']), original.commit);
  assert.equal(git(fixture.root, ['rev-parse', 'HEAD']), fixture.initial);
  assert.equal(git(fixture.origin, ['for-each-ref', '--format=%(refname)', 'refs/tags/v1.0.1', 'refs/orbit/release-versions/v1.0.1']), '');
});

test('a version record survives a cleanup timeout and reports the retained worktree', async () => {
  const fixture = setup();
  const events = [];
  const recorded = await recordRequestedReleaseVersion(fixture.root, {}, '1.0.1', {
    setVersion,
    attachToBranch: false,
    cleanupWorktree: async () => { throw new Error('git rev-parse timed out'); },
    onVersionEvent: event => events.push(event),
  });
  assert.equal(recorded.state, 'recorded');
  assert.equal(git(fixture.root, ['rev-parse', 'refs/orbit/release-versions/v1.0.1']), recorded.commit);
  assert.deepEqual(events.map(event => event.code), ['release_version_cleanup_failed']);
  assert.match(events[0].reason, /remains for normal cleanup/);
});

test('an unreferenced unpublished version ref is replaced on retry', async () => {
  const fixture = setup();
  const first = await recordRequestedReleaseVersion(fixture.root, {}, '1.0.1', { setVersion });
  writeFileSync(join(fixture.root, 'code.txt'), 'retry source\n');
  git(fixture.root, ['add', 'code.txt']);
  git(fixture.root, ['commit', '-m', 'advance source for retry']);
  const events = [];
  const retried = await recordRequestedReleaseVersion(fixture.root, {}, '1.0.1', {
    setVersion,
    remote: 'origin',
    canReclaimVersion: () => true,
    onVersionEvent: event => events.push(event),
  });
  assert.notEqual(retried.commit, first.commit);
  assert.equal(retried.reclaimedVersionCommit, first.commit);
  assert.equal(git(fixture.root, ['rev-parse', 'refs/orbit/release-versions/v1.0.1']), retried.commit);
  assert.equal(git(fixture.root, ['rev-parse', `refs/orbit/release-archive/1.0.1/${first.commit}`]), first.commit);
  assert.deepEqual(events.map(event => event.code), ['release_version_reclaimed']);
});

test('a version published to origin remains reserved', async () => {
  const fixture = setup();
  await publish(fixture.root);
  writeFileSync(join(fixture.root, 'code.txt'), 'new source\n');
  git(fixture.root, ['add', 'code.txt']);
  git(fixture.root, ['commit', '-m', 'advance published source']);
  await assert.rejects(recordRequestedReleaseVersion(fixture.root, {}, '1.0.1', {
    setVersion,
    remote: 'origin',
    canReclaimVersion: () => true,
  }), error => error?.code === 'release_version_reserved');
});
