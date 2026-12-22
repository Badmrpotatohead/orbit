import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { getDatabase } from '../src/db-driver.js';
import {
  acceptReleaseGroup,
  claimReleaseGroupPublication,
  completeReleaseGroupPublication,
  createOrResolveReleaseGroup,
  failReleaseGroup,
  getReleaseGroup,
  markReleaseGroupMemberStarted,
  recordReleaseGroupMemberOutcome,
  recordReleaseGroupProvenance,
  resetReleaseGroupForRetry,
} from '../src/release-groups.js';
import { createReleaseIntent, ensureReleaseIntentSchema } from '../src/release-intents.js';
import {
  discardStagedReleaseVersion,
  promoteStagedReleaseVersion,
  stageRequestedReleaseVersion,
} from '../src/modules/release-provenance.js';

const SCRATCH_ROOT = resolve('.orbit', 'tmp');
const VERSION_COMMIT = 'a'.repeat(40);
const SOURCE_COMMIT = 'b'.repeat(40);
const PARTICIPANTS = [
  { target: 'android-release-aab', platform: 'android', nodeId: 'pc-node', nodeLabel: 'PC' },
  { target: 'ios-release', platform: 'ios', nodeId: 'mac-node', nodeLabel: 'Mac' },
];

mkdirSync(SCRATCH_ROOT, { recursive: true });

const inheritedGitConfig = Object.entries(process.env)
  .filter(([key]) => /^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key));
for (const [key] of inheritedGitConfig) delete process.env[key];
test.after(() => {
  for (const [key, value] of inheritedGitConfig) process.env[key] = value;
});

function memoryDb() {
  const db = getDatabase(':memory:');
  ensureReleaseIntentSchema(db);
  return db;
}

function stagedGroup(db, version = '4.5.6') {
  const created = createOrResolveReleaseGroup(db, { project: 'mobile-app', version, participants: PARTICIPANTS });
  return recordReleaseGroupProvenance(db, created.group.id, {
    pendingRef: `refs/orbit/release-pending/${created.group.id}`,
    versionCommit: VERSION_COMMIT,
    sourceCommit: SOURCE_COMMIT,
    remote: 'origin',
    defaultBranch: 'master',
  });
}

function startMembers(db, group) {
  for (const [index, member] of group.members.entries()) {
    const intent = createReleaseIntent(db, {
      id: `intent-${index}-${group.id}`,
      project: group.project,
      tag: group.tag,
      target: member.target,
      platform: member.platform,
      assignedNodeId: member.assigned_node_id,
      sourceNodeId: 'pc-node',
      groupId: group.id,
    });
    markReleaseGroupMemberStarted(db, group.id, member.target, { intentId: intent.id, buildId: `build-${index}` });
  }
  return getReleaseGroup(db, group.id);
}

function verifiedArtifact(target) {
  return { buildStatus: 'succeeded', artifactManifest: [{ path: `dist/${target}.bin`, sha256: target }] };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function releaseRepo() {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'release-group-7083-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  git(root, ['init', '--bare', remote]);
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(repo, 'package.json'), '{"name":"release-group-fixture","version":"1.0.0"}\n');
  git(repo, ['add', 'package.json']);
  git(repo, ['commit', '-m', 'initial']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-u', 'origin', 'HEAD:master']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  return { root, repo, remote };
}

async function setFixtureVersion(worktreePath, _config, version) {
  const packagePath = join(worktreePath, 'package.json');
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  pkg.version = version;
  writeFileSync(packagePath, `${JSON.stringify(pkg)}\n`);
}

test('one failed target leaves every release-group member in an explicit non-success state', () => {
  const db = memoryDb();
  try {
    const group = startMembers(db, stagedGroup(db));
    assert.equal(acceptReleaseGroup(db, group.id).accepted, true);
    recordReleaseGroupMemberOutcome(db, group.id, 'android-release-aab', {
      succeeded: true,
      artifactEvidence: verifiedArtifact('android'),
    });
    const failed = recordReleaseGroupMemberOutcome(db, group.id, 'ios-release', {
      succeeded: false,
      reason: 'iOS artifact verification failed.',
    }).group;
    assert.equal(failed.state, 'failed_build');
    assert.equal(failed.failure_code, 'member_build_failed');
    assert.ok(failed.members.every(member => member.state === 'group_failed'));
    assert.ok(failed.members.every(member => member.state !== 'succeeded'));
    const intents = db.prepare('SELECT state FROM release_intents WHERE group_id = ?').all(group.id);
    assert.ok(intents.every(intent => intent.state === 'group_failed'));
  } finally {
    db.close();
  }
});

test('artifact success is non-terminal until publication completes', () => {
  const db = memoryDb();
  try {
    const group = startMembers(db, stagedGroup(db, '4.5.7'));
    acceptReleaseGroup(db, group.id);
    for (const member of group.members) {
      recordReleaseGroupMemberOutcome(db, group.id, member.target, {
        succeeded: true,
        artifactEvidence: verifiedArtifact(member.target),
      });
    }
    const beforePublication = getReleaseGroup(db, group.id);
    assert.ok(beforePublication.members.every(member => member.state === 'artifact_verified'));
    assert.ok(db.prepare('SELECT state FROM release_intents WHERE group_id = ?').all(group.id)
      .every(intent => intent.state === 'artifact_verified'));
    assert.equal(claimReleaseGroupPublication(db, group.id).claimed, true);
    const published = completeReleaseGroupPublication(db, group.id);
    assert.equal(published.state, 'published');
    assert.ok(published.members.every(member => member.state === 'succeeded'));
  } finally {
    db.close();
  }
});

test('acceptance failure removes staged provenance and never creates a public tag', async () => {
  const fixture = releaseRepo();
  const db = memoryDb();
  try {
    const group = createOrResolveReleaseGroup(db, { project: 'mobile-app', version: '2.0.0', participants: PARTICIPANTS }).group;
    const staged = await stageRequestedReleaseVersion(fixture.repo, { gitPublish: { remote: 'origin' } }, {}, '2.0.0', {
      releaseGroupId: group.id,
      setVersion: setFixtureVersion,
    });
    recordReleaseGroupProvenance(db, group.id, {
      pendingRef: staged.pendingRef,
      versionCommit: staged.commit,
      sourceCommit: staged.sourceCommit,
      remote: staged.remote,
      defaultBranch: staged.defaultBranch,
    });
    markReleaseGroupMemberStarted(db, group.id, PARTICIPANTS[0].target, { intentId: 'one-intent', buildId: 'one-build' });
    const acceptance = acceptReleaseGroup(db, group.id);
    assert.equal(acceptance.accepted, false);
    assert.equal(acceptance.group.state, 'failed_acceptance');
    await discardStagedReleaseVersion(fixture.repo, {
      pendingRef: staged.pendingRef,
      remote: staged.remote,
      versionCommit: staged.commit,
    });
    assert.equal(git(fixture.repo, ['ls-remote', 'origin', staged.pendingRef]), '');
    assert.equal(git(fixture.repo, ['ls-remote', 'origin', 'refs/tags/v2.0.0', 'refs/tags/v2.0.0^{}']), '');
  } finally {
    db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a push failure after verified builds gives the whole group a named publication failure', async () => {
  const fixture = releaseRepo();
  const db = memoryDb();
  try {
    let group = createOrResolveReleaseGroup(db, { project: 'mobile-app', version: '2.0.1', participants: PARTICIPANTS }).group;
    const staged = await stageRequestedReleaseVersion(fixture.repo, { gitPublish: { remote: 'origin' } }, {}, '2.0.1', {
      releaseGroupId: group.id,
      setVersion: setFixtureVersion,
    });
    group = recordReleaseGroupProvenance(db, group.id, {
      pendingRef: staged.pendingRef,
      versionCommit: staged.commit,
      sourceCommit: staged.sourceCommit,
      remote: staged.remote,
      defaultBranch: staged.defaultBranch,
    });
    group = startMembers(db, group);
    acceptReleaseGroup(db, group.id);
    for (const member of group.members) recordReleaseGroupMemberOutcome(db, group.id, member.target, { succeeded: true, artifactEvidence: verifiedArtifact(member.target) });
    assert.equal(claimReleaseGroupPublication(db, group.id).claimed, true);

    writeFileSync(join(fixture.repo, 'README.md'), 'remote branch advanced\n');
    git(fixture.repo, ['add', 'README.md']);
    git(fixture.repo, ['commit', '-m', 'advance remote']);
    git(fixture.repo, ['push', 'origin', 'HEAD:master']);

    let promotionError = null;
    try {
      await promoteStagedReleaseVersion(fixture.repo, {
        version: group.version,
        tag: group.tag,
        pendingRef: staged.pendingRef,
        versionCommit: staged.commit,
        sourceCommit: staged.sourceCommit,
        remote: staged.remote,
        defaultBranch: staged.defaultBranch,
      });
    } catch (error) {
      promotionError = error;
    }
    assert.equal(promotionError?.code, 'default_branch_moved');
    const failed = failReleaseGroup(db, group.id, {
      state: 'failed_publication',
      code: promotionError.code,
      reason: `Release publication failed: ${promotionError.message}`,
    });
    assert.equal(failed.state, 'failed_publication');
    assert.equal(failed.failure_code, 'default_branch_moved');
    assert.match(failed.failure_reason, /Release publication failed/);
    assert.ok(failed.members.every(member => member.state === 'group_failed'));
    assert.equal(git(fixture.repo, ['ls-remote', 'origin', 'refs/tags/v2.0.1', 'refs/tags/v2.0.1^{}']), '');
    await discardStagedReleaseVersion(fixture.repo, { pendingRef: staged.pendingRef, remote: staged.remote, versionCommit: staged.commit });
  } finally {
    db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('successful promotion atomically integrates the version commit, annotated tag, and group success', async () => {
  const fixture = releaseRepo();
  const db = memoryDb();
  try {
    let group = createOrResolveReleaseGroup(db, { project: 'mobile-app', version: '2.0.2', participants: PARTICIPANTS }).group;
    const staged = await stageRequestedReleaseVersion(fixture.repo, { gitPublish: { remote: 'origin' } }, {}, '2.0.2', {
      releaseGroupId: group.id,
      setVersion: setFixtureVersion,
    });
    group = recordReleaseGroupProvenance(db, group.id, {
      pendingRef: staged.pendingRef,
      versionCommit: staged.commit,
      sourceCommit: staged.sourceCommit,
      remote: staged.remote,
      defaultBranch: staged.defaultBranch,
    });
    group = startMembers(db, group);
    assert.equal(acceptReleaseGroup(db, group.id).accepted, true);
    for (const member of group.members) {
      recordReleaseGroupMemberOutcome(db, group.id, member.target, {
        succeeded: true,
        artifactEvidence: verifiedArtifact(member.target),
      });
    }
    assert.equal(claimReleaseGroupPublication(db, group.id).claimed, true);
    await promoteStagedReleaseVersion(fixture.repo, {
      version: group.version,
      tag: group.tag,
      pendingRef: staged.pendingRef,
      versionCommit: staged.commit,
      sourceCommit: staged.sourceCommit,
      remote: staged.remote,
      defaultBranch: staged.defaultBranch,
    });
    const published = completeReleaseGroupPublication(db, group.id);
    const remoteRefs = git(fixture.repo, ['ls-remote', 'origin', 'refs/heads/master', 'refs/tags/v2.0.2', 'refs/tags/v2.0.2^{}']);
    assert.match(remoteRefs, new RegExp(`^${staged.commit}\\s+refs/heads/master$`, 'm'));
    assert.match(remoteRefs, new RegExp(`^${staged.commit}\\s+refs/tags/v2.0.2\\^\\{\\}$`, 'm'));
    assert.equal(git(fixture.repo, ['ls-remote', 'origin', staged.pendingRef]), '');
    assert.equal(published.state, 'published');
    assert.ok(published.members.every(member => member.state === 'succeeded'));
  } finally {
    db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('retrying the same project version resolves and resets the existing group id', () => {
  const db = memoryDb();
  try {
    const first = stagedGroup(db, '4.5.8');
    failReleaseGroup(db, first.id, { state: 'failed_acceptance', code: 'start_failed', reason: 'Mac was offline.' });
    const resolved = createOrResolveReleaseGroup(db, { project: first.project, version: first.version, participants: PARTICIPANTS });
    assert.equal(resolved.created, false);
    assert.equal(resolved.group.id, first.id);
    const reset = resetReleaseGroupForRetry(db, first.id, { participants: PARTICIPANTS });
    assert.equal(reset.reset, true);
    assert.equal(reset.group.id, first.id);
    assert.equal(reset.group.state, 'intent');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM release_groups WHERE project = ? AND version = ?').get(first.project, first.version).count, 1);
  } finally {
    db.close();
  }
});

test('the grouped Dispatch UI stages, preflights, starts, then atomically accepts without touching legacy Ship', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const release = readFileSync(resolve('src/routes/release.js'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(dashboard, /\/release\/release-group\/.*encodeURIComponent\(slug\)/);
  assert.match(dashboard, /releaseGroup\?\.id/);
  assert.match(dashboard, /\/accept/);
  assert.match(dashboard, /artifact verified · release pending/);
  assert.match(dashboard, /data-pb-release-group-state/);
  assert.ok(dashboard.indexOf('release-group-preflight') < dashboard.indexOf('Promise.allSettled(dispatchable.map'));
  assert.match(release, /state: 'failed_publication'/);
  assert.match(release, /completeReleaseGroupPublication/);
  assert.match(server, /releasePendingRef/);
  assert.match(server, /state: releaseGroupId\s*\? \(artifact\.verified \? 'artifact_verified' : 'group_failed'\)/);
  assert.doesNotMatch(release, /coordinateShipGroupGit/);
});
