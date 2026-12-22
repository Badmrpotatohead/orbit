import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  applyRecordedProvenance,
  beginReleaseVersion,
  finishReleaseVersionPreparation,
  recordRequestedReleaseVersion,
  recordSuccessfulReleaseVersion,
  restoreFailedReleaseVersion,
  publishRequestedReleaseTag,
  refreshProtectedReleaseBranch,
} from '../src/modules/release-provenance.js';

const roots = [];
let inheritedGitConfig = [];
test.beforeEach(() => {
  inheritedGitConfig = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key));
  for (const [key] of inheritedGitConfig) delete process.env[key];
});

function git(root, args) {
  return String(execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }) || '').trim();
}

function fixture(version = '1.0.0') {
  const root = mkdtempSync(join(tmpdir(), 'orbit-6414-'));
  roots.push(root);
  mkdirSync(join(root, '.orbit', 'tmp'), { recursive: true });
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version, lockfileVersion: 3, packages: { '': { name: 'fixture', version } } }, null, 2)}\n`);
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
  writeFileSync(join(root, 'unrelated.txt'), 'base\n');
  git(root, ['init']);
  const hooks = join(root, '.orbit', 'tmp', 'fixture-hooks');
  mkdirSync(hooks, { recursive: true });
  git(root, ['config', 'core.hooksPath', hooks]);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['add', 'package.json', 'package-lock.json', 'COMPLETION_LOG.md', 'unrelated.txt']);
  git(root, ['commit', '-m', 'initial']);
  return root;
}

function hasRef(root, ref) {
  try {
    git(root, ['show-ref', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

function publishedFixture() {
  const root = fixture();
  git(root, ['branch', '-M', 'master']);
  const remote = join(root, '.orbit', 'tmp', 'remote.git');
  git(root, ['init', '--bare', remote]);
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', 'origin', 'master']);
  const writer = join(root, '.orbit', 'tmp', 'writer');
  git(root, ['clone', remote, writer]);
  git(writer, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(writer, ['config', 'user.name', 'Orbit Test']);
  return { root, remote, writer };
}

function advanceRemote(writer, filename = 'remote.txt') {
  writeFileSync(join(writer, filename), 'remote advance\n');
  git(writer, ['add', filename]);
  git(writer, ['commit', '-m', 'remote advance']);
  git(writer, ['push', 'origin', 'master']);
}

function advanceLocal(root, filename = 'local.txt') {
  writeFileSync(join(root, filename), 'local advance\n');
  git(root, ['add', filename]);
  git(root, ['commit', '-m', 'local advance']);
}

const setFixtureVersion = async (worktree, _config, version) => {
  writeFileSync(join(worktree, 'package.json'), `${JSON.stringify({ name: 'fixture', version })}\n`);
};

test.afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  for (const [key, value] of inheritedGitConfig) process.env[key] = value;
});

test('detached version recording attaches the protected branch and preserves a clean checkout', async () => {
  const root = fixture();
  git(root, ['branch', '-M', 'master']);
  const worktree = join(root, '.orbit', 'tmp', 'detached');
  git(root, ['worktree', 'add', '--detach', worktree, 'HEAD']);
  const preparation = await beginReleaseVersion(worktree);
  writeFileSync(join(worktree, 'package.json'), '{"name":"fixture","version":"1.0.1"}\n');
  finishReleaseVersionPreparation(preparation, '1.0.1');
  const refused = await recordSuccessfulReleaseVersion(worktree, '1.0.1', preparation);
  assert.equal(refused.state, 'unrecorded');
  assert.match(refused.message, /explicit target branch/);
  const recorded = await recordSuccessfulReleaseVersion(worktree, '1.0.1', preparation, { targetBranch: 'master' });
  assert.equal(recorded.state, 'recorded', recorded.message);
  git(root, ['merge-base', '--is-ancestor', recorded.commit, 'refs/heads/master']);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'))).version, '1.0.1');
  assert.equal(git(root, ['status', '--porcelain', '--untracked-files=no']), '');
  assert.equal(git(root, ['rev-parse', `refs/orbit/release-archive/1.0.1/${recorded.commit}`]), recorded.commit);
});

test('published release reaches upstream and a stale build-node protected branch', async () => {
  const root = fixture();
  git(root, ['branch', '-M', 'master']);
  const remote = join(root, '.orbit', 'tmp', 'remote.git');
  git(root, ['init', '--bare', remote]);
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', 'origin', 'master']);
  const node = join(root, '.orbit', 'tmp', 'node');
  git(root, ['clone', remote, node]);
  const result = await publishRequestedReleaseTag(root, { git: { branch: 'master' } }, {}, '1.0.2', {
    setVersion: async (worktree, _config, version) => writeFileSync(join(worktree, 'package.json'), JSON.stringify({ name: 'fixture', version }) + '\n'),
  });
  git(remote, ['merge-base', '--is-ancestor', result.commit, 'refs/heads/master']);
  git(node, ['fetch', 'origin', `refs/tags/${result.tag}:refs/tags/${result.tag}`]);
  git(node, ['checkout', '--detach', result.commit]);
  await refreshProtectedReleaseBranch(node, { branch: 'master', sourceCommit: result.commit });
  git(node, ['merge-base', '--is-ancestor', result.commit, 'refs/heads/master']);
});

for (const scenario of [
  { name: 'ahead', prepare: ({ root }) => advanceLocal(root), ahead: 1, behind: 0 },
  { name: 'diverged', prepare: ({ root, writer }) => { advanceLocal(root); advanceRemote(writer); }, ahead: 1, behind: 1 },
]) {
  test(`requested version refuses a ${scenario.name} checkout before creating provenance`, async () => {
    const setup = publishedFixture();
    scenario.prepare(setup);
    const expectedHead = git(setup.root, ['rev-parse', 'HEAD']);
    await assert.rejects(
      publishRequestedReleaseTag(setup.root, { git: { branch: 'master' } }, {}, '1.0.3', { setVersion: setFixtureVersion }),
      error => error?.code === 'source_not_current' && error.ahead === scenario.ahead && error.behind === scenario.behind,
    );
    assert.equal(git(setup.root, ['rev-parse', 'HEAD']), expectedHead);
    assert.equal(hasRef(setup.root, 'refs/tags/v1.0.3'), false);
    assert.equal(hasRef(setup.root, 'refs/orbit/release-versions/v1.0.3'), false);
    assert.equal(git(setup.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/release-archive/1.0.3/']), '');
  });
}

test('a push race rolls back local version provenance and leaves the version retryable', async () => {
  const { root, remote, writer } = publishedFixture();
  const before = git(root, ['rev-parse', 'HEAD']);
  const localLog = '# Completion Log\n\n## projection survives rollback\n';
  writeFileSync(join(root, 'COMPLETION_LOG.md'), localLog, 'utf8');
  let raced = false;
  await assert.rejects(
    publishRequestedReleaseTag(root, { git: { branch: 'master' } }, {}, '1.0.4', {
      setVersion: async (worktree, config, version) => {
        if (!raced) {
          raced = true;
          advanceRemote(writer, 'race.txt');
        }
        await setFixtureVersion(worktree, config, version);
      },
    }),
    error => error?.code === 'release_push_rejected' && /rejected|failed|non-fast-forward/i.test(error.reason),
  );
  assert.equal(git(root, ['rev-parse', 'HEAD']), before);
  assert.equal(hasRef(root, 'refs/tags/v1.0.4'), false);
  assert.equal(hasRef(root, 'refs/orbit/release-versions/v1.0.4'), false);
  assert.equal(git(root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/release-archive/1.0.4/']), '');
  assert.equal(hasRef(remote, 'refs/tags/v1.0.4'), false);
  assert.equal(hasRef(remote, 'refs/orbit/release-versions/v1.0.4'), false);
  assert.equal(readFileSync(join(root, 'COMPLETION_LOG.md'), 'utf8'), localLog);

  git(root, ['fetch', 'origin', 'master']);
  git(root, ['merge', '--ff-only', 'origin/master']);
  const retried = await publishRequestedReleaseTag(root, { git: { branch: 'master' } }, {}, '1.0.4', { setVersion: setFixtureVersion });
  assert.equal(retried.version, '1.0.4');
});

test('dirty protected checkout refuses only edits to files the version commit writes', async () => {
  const setVersion = async worktree => writeFileSync(join(worktree, 'package.json'), '{"version":"1.0.1"}\n');
  const unrelated = fixture();
  git(unrelated, ['branch', '-M', 'master']);
  writeFileSync(join(unrelated, 'unrelated.txt'), 'operator edits\n');
  const recorded = await recordRequestedReleaseVersion(unrelated, {}, '1.0.1', { setVersion });
  git(unrelated, ['merge-base', '--is-ancestor', recorded.commit, 'master']);
  assert.equal(readFileSync(join(unrelated, 'unrelated.txt'), 'utf8'), 'operator edits\n');

  const root = fixture();
  git(root, ['branch', '-M', 'master']);
  const parent = git(root, ['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'package.json'), '{"version":"9.9.9"}\n');
  await assert.rejects(recordRequestedReleaseVersion(root, {}, '1.0.1', { setVersion }),
    error => error?.code === 'release_checkout_dirty' && error.paths.includes('package.json'));
  assert.equal(git(root, ['rev-parse', 'master']), parent);
  assert.match(git(root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/release-archive/']), /release-archive\/1\.0\.1\//);
});


test('a bare-remote checkout carries an uncommitted completion log through detached version attachment', async () => {
  const { root } = publishedFixture();
  const localLog = '# Completion Log\n\n## projection still pending\n';
  writeFileSync(join(root, 'COMPLETION_LOG.md'), localLog, 'utf8');

  const recorded = await recordRequestedReleaseVersion(root, {}, '1.0.1', {
    setVersion: async worktree => writeFileSync(join(worktree, 'package.json'), '{"version":"1.0.1"}\n'),
  });

  assert.equal(recorded.state, 'recorded');
  assert.equal(git(root, ['rev-parse', 'HEAD']), recorded.commit);
  assert.equal(readFileSync(join(root, 'COMPLETION_LOG.md'), 'utf8'), localLog);
  assert.match(git(root, ['status', '--porcelain=v1']), /COMPLETION_LOG\.md/);
});

// Handoffs are notes sessions leave each other; they are never packaged. On
// 2026-09-23 an in-progress context/handoffs/memtrace.md refused a Windows
// release version commit ("release attachment was not performed") while two
// sessions were mid-write, which is not a release risk — only a blocked build.
test('an uncommitted session handoff does not refuse the version commit', async () => {
  const { root } = publishedFixture();
  const handoffDir = join(root, 'context', 'handoffs');
  mkdirSync(handoffDir, { recursive: true });
  const note = '# Handoff\n\nmid-write by another session\n';
  writeFileSync(join(handoffDir, 'memtrace.md'), note, 'utf8');

  const recorded = await recordRequestedReleaseVersion(root, {}, '1.0.1', {
    setVersion: async worktree => writeFileSync(join(worktree, 'package.json'), '{"version":"1.0.1"}\n'),
  });

  assert.equal(recorded.state, 'recorded');
  assert.equal(readFileSync(join(handoffDir, 'memtrace.md'), 'utf8'), note, 'the handoff is left exactly as the other session had it');
  // -uall: git collapses an untracked directory to "?? context/" without it.
  assert.match(git(root, ['status', '--porcelain=v1', '-uall']), /context\/handoffs\/memtrace\.md/, 'and it stays uncommitted');
});

test('successful release records only the built version and survives a hard reset', async () => {
  const root = fixture();
  writeFileSync(join(root, 'unrelated.txt'), 'operator work\n');
  const preparation = await beginReleaseVersion(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1' }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.1' } } }, null, 2)}\n`);
  finishReleaseVersionPreparation(preparation, '1.0.1');

  const result = await recordSuccessfulReleaseVersion(root, '1.0.1', preparation, { displayName: 'Fixture' });
  assert.equal(result.state, 'recorded');
  assert.equal(JSON.parse(git(root, ['show', 'HEAD:package.json'])).version, '1.0.1');
  assert.deepEqual(git(root, ['show', '--format=', '--name-only', 'HEAD']).split('\n').sort(), ['package-lock.json', 'package.json']);
  assert.equal(readFileSync(join(root, 'unrelated.txt'), 'utf8'), 'operator work\n');

  git(root, ['reset', '--hard', 'HEAD']);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.1');
  assert.equal(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version, '1.0.1');
});

test('failed release restores the old version and creates no commit', async () => {
  const root = fixture();
  const before = git(root, ['rev-parse', 'HEAD']);
  const preparation = await beginReleaseVersion(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1' }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.1' } } }, null, 2)}\n`);
  finishReleaseVersionPreparation(preparation, '1.0.1');

  assert.deepEqual(restoreFailedReleaseVersion(preparation), { restored: true });
  assert.equal(git(root, ['rev-parse', 'HEAD']), before);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version, '1.0.0');
  assert.equal(git(root, ['status', '--porcelain']), '');
});

test('requested immutable-build version is recorded on the source commit before fan-out', async () => {
  const root = fixture();
  const sourceHead = git(root, ['rev-parse', 'HEAD']);
  const setVersion = async (projectRoot, _config, version) => {
    writeFileSync(join(projectRoot, 'package.json'), `${JSON.stringify({ name: 'fixture', version }, null, 2)}\n`);
    writeFileSync(join(projectRoot, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version, lockfileVersion: 3, packages: { '': { name: 'fixture', version } } }, null, 2)}\n`);
  };

  const first = await recordRequestedReleaseVersion(root, {}, '1.0.2', { displayName: 'Fixture', setVersion });
  assert.equal(first.state, 'recorded');
  assert.match(first.commit, /^[0-9a-f]{40}$/);
  assert.equal(JSON.parse(git(root, ['show', `${first.commit}:package.json`])).version, '1.0.2');
  assert.equal(git(root, ['rev-parse', 'HEAD']), first.commit);
  assert.equal(git(root, ['rev-parse', first.commit + '^']), sourceHead);
  assert.equal(git(root, ['status', '--porcelain']), '');

  const replay = await recordRequestedReleaseVersion(root, {}, '1.0.2', { displayName: 'Fixture', setVersion });
  assert.equal(replay.state, 'recorded');
  assert.equal(replay.commit, first.commit);
});

test('a recorded version survives completion-log-only commits but not a code commit', async () => {
  const root = fixture();
  const setVersion = async (projectRoot, _config, version) => {
    writeFileSync(join(projectRoot, 'package.json'), `${JSON.stringify({ name: 'fixture', version }, null, 2)}\n`);
    writeFileSync(join(projectRoot, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version, lockfileVersion: 3, packages: { '': { name: 'fixture', version } } }, null, 2)}\n`);
  };
  const first = await recordRequestedReleaseVersion(root, {}, '1.0.3', { displayName: 'Fixture', setVersion });
  assert.equal(first.state, 'recorded');

  // Two Orbit log-sync commits, the way "[orbit skip] external completions" lands.
  for (const [file, line] of [['COMPLETION_LOG.archive.md', 'entry one\n'], ['COMPLETION_LOG.md', 'entry two\n']]) {
    writeFileSync(join(root, file), line, { flag: 'a' });
    git(root, ['add', file]);
    git(root, ['commit', '-m', '[orbit skip] external completions: 1 entry']);
  }
  const tipAfterLogs = git(root, ['rev-parse', 'HEAD']);
  const replay = await recordRequestedReleaseVersion(root, {}, '1.0.3', { displayName: 'Fixture', setVersion });
  assert.equal(replay.state, 'recorded');
  assert.equal(replay.commit, first.commit, 'the rebuild reuses the original version commit');
  assert.equal(git(root, ['rev-parse', 'HEAD']), tipAfterLogs, 'the branch is not rewound or re-attached');

  advanceLocal(root, 'code.txt');
  await assert.rejects(
    recordRequestedReleaseVersion(root, {}, '1.0.3', { displayName: 'Fixture', setVersion }),
    error => error.code === 'release_version_reserved',
  );
});

test('commit disagreement records without blocking or consuming staged work', async () => {
  const root = fixture();
  writeFileSync(join(root, 'unrelated.txt'), 'staged operator work\n');
  git(root, ['add', 'unrelated.txt']);
  const preparation = await beginReleaseVersion(root);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1' }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.1' } } }, null, 2)}\n`);
  finishReleaseVersionPreparation(preparation, '1.0.1');
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.1', private: true }, null, 2)}\n`);
  git(root, ['add', 'package.json']);

  const result = await recordSuccessfulReleaseVersion(root, '1.0.1', preparation, { displayName: 'Fixture' });
  assert.equal(result.state, 'unrecorded');
  assert.match(result.message, /staged changes/);
  assert.match(git(root, ['diff', '--cached', '--name-only']), /package\.json/);
  assert.match(git(root, ['diff', '--cached', '--name-only']), /unrelated\.txt/);
});

test('historical reconciliation marks known orphan versions and leaves recorded rows clear', async () => {
  const root = fixture();
  writeFileSync(join(root, 'release-provenance.json'), JSON.stringify({
    schemaVersion: 1,
    versions: {
      '2.163.21': {
        status: 'unpublishable',
        sourceCommit: null,
        versionCommit: null,
        operatorMessage: 'Version 2.163.21 was built, but its exact source and build inputs could not be identified. The artifact is unpublishable.',
      },
    },
  }));
  const orphan = await applyRecordedProvenance({ version: '2.163.21' }, root);
  assert.equal(orphan.version_record_state, 'unpublishable');
  assert.match(orphan.version_record_message, /artifact is unpublishable/);
  const recorded = await applyRecordedProvenance({ version: '2.163.22', version_record_state: 'recorded' }, root);
  assert.equal(recorded.version_record_state, 'recorded');
  assert.equal(recorded.version_record_message, undefined);
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /function _pbVersionRecordWarning\(build\)/);
  assert.match(dashboard, /The build was not blocked; record the release or mark the artifact unpublishable\./);
  assert.match(dashboard, /if \(!\['unrecorded', 'unpublishable'\]\.includes\(state\)\) return ''/);
});
