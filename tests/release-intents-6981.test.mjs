import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { getDatabase } from '../src/db-driver.js';
import {
  claimReleaseIntent,
  createReleaseIntent,
  ensureReleaseIntentSchema,
  getReleaseIntent,
  redactReleaseIntentText,
  recoverOwnedReleaseIntentsOnStartup,
  updateReleaseIntent,
} from '../src/release-intents.js';
import { publishRequestedReleaseTag, recordRequestedReleaseVersion } from '../src/modules/release-provenance.js';
import { releaseDispatchHealthFailure, versionRecordIsUnreferenced } from '../src/routes/release.js';

function memoryDb() {
  const db = getDatabase(':memory:');
  ensureReleaseIntentSchema(db);
  return db;
}

function sampleIntent(db, overrides = {}) {
  return createReleaseIntent(db, {
    id: 'intent-6981',
    project: 'orbit',
    tag: 'v9.8.7',
    target: 'mac',
    platform: 'mac',
    assignedNodeId: 'mac-node',
    sourceNodeId: 'pc-node',
    ...overrides,
  });
}

test('release_intents migration is additive and preserves existing tables', () => {
  const db = getDatabase(':memory:');
  db.exec('CREATE TABLE existing_data (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO existing_data(value) VALUES (\'kept\');');
  ensureReleaseIntentSchema(db);
  assert.equal(db.prepare('SELECT value FROM existing_data').get().value, 'kept');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_intents'").get());
  assert.deepEqual(
    db.prepare('PRAGMA index_info(idx_release_intents_target)').all().map(column => column.name),
    ['project', 'tag', 'target'],
  );
  db.close();
});

test('one durable intent row represents a target even when a terminal retry changes nodes', () => {
  const db = memoryDb();
  const original = sampleIntent(db);
  updateReleaseIntent(db, original.id, { state: 'offline', errorText: 'Mac unavailable.' });
  const retried = sampleIntent(db, { id: 'replacement-id', assignedNodeId: 'backup-mac-node' });
  assert.equal(retried.id, original.id);
  assert.equal(retried.assigned_node_id, 'backup-mac-node');
  assert.equal(retried.state, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM release_intents').get().count, 1);
  db.close();
});

test('private source identities retain durable intent ownership without a release tag', () => {
  const db = memoryDb();
  try {
    const intent = sampleIntent(db, { tag: `snapshot:${'a'.repeat(64)}` });
    assert.equal(intent.tag, `snapshot:${'a'.repeat(64)}`);
    assert.throws(() => sampleIntent(db, { tag: 'snapshot:invalid' }), /tag|snapshot/i);
  } finally { db.close(); }
});

test('claiming is atomic and exactly one worker owns an intent with lease recovery', () => {
  const db = memoryDb();
  const intent = sampleIntent(db);
  const first = claimReleaseIntent(db, { id: intent.id, nodeId: 'mac-node', now: 1_000, leaseMs: 20_000, leaseToken: 'lease-one' });
  const competingNode = claimReleaseIntent(db, { id: intent.id, nodeId: 'pc-node', now: 1_001, leaseToken: 'lease-two' });
  const competingWorker = claimReleaseIntent(db, { id: intent.id, nodeId: 'mac-node', now: 1_002, leaseToken: 'lease-three' });
  assert.equal(first.ok, true);
  assert.equal(competingNode.ok, false);
  assert.equal(competingWorker.ok, false);
  assert.equal(getReleaseIntent(db, intent.id).lease_token, 'lease-one');
  const recovered = claimReleaseIntent(db, { id: intent.id, nodeId: 'mac-node', now: 25_000, leaseToken: 'lease-recovered' });
  assert.equal(recovered.ok, true);
  assert.equal(getReleaseIntent(db, intent.id).lease_token, 'lease-recovered');
  db.close();
});

test('startup recovery makes an interrupted locally-owned intent claimable again', () => {
  const db = memoryDb();
  const intent = sampleIntent(db, { assignedNodeId: 'pc-node' });
  const claim = claimReleaseIntent(db, { id: intent.id, nodeId: 'pc-node' });
  updateReleaseIntent(db, intent.id, { state: 'running', buildId: 'lost-build' }, { leaseToken: claim.leaseToken });
  assert.equal(recoverOwnedReleaseIntentsOnStartup(db).recovered, 1);
  assert.equal(claimReleaseIntent(db, { id: intent.id, nodeId: 'pc-node' }).ok, true);
  db.close();
});

test('offline target remains a durable actionable intent instead of a silent drop', () => {
  const db = memoryDb();
  const intent = sampleIntent(db);
  updateReleaseIntent(db, intent.id, { state: 'offline', errorText: 'The selected build machine is offline.' });
  assert.deepEqual(
    (({ state, error_text, assigned_node_id }) => ({ state, error_text, assigned_node_id }))(getReleaseIntent(db, intent.id)),
    { state: 'offline', error_text: 'The selected build machine is offline.', assigned_node_id: 'mac-node' },
  );
  db.close();
});

test('target failure text and log tail reach the intent read model with secrets redacted', () => {
  const db = memoryDb();
  const intent = sampleIntent(db);
  updateReleaseIntent(db, intent.id, {
    state: 'failed',
    errorText: 'codesign failed: missing Developer ID; token=super-secret-token',
    logTail: 'notarytool: profile Orbit Release was not found; password=hunter2',
  });
  const row = getReleaseIntent(db, intent.id);
  assert.match(row.error_text, /codesign failed: missing Developer ID/);
  assert.match(row.error_text, /token=\[redacted\]/);
  assert.match(row.log_tail, /notarytool: profile Orbit Release was not found/);
  assert.match(row.log_tail, /password=\[redacted\]/);
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /release_intent: intent/);
  assert.match(dashboard, /verify_output: intent\.error_text/);
  assert.doesNotMatch(dashboard, /requested_revision|requestedRevision/);
  assert.match(dashboard, /intent_log_tail: intent\.log_tail/);
  db.close();
});

test('dispatch is refused only for critical or startup-stalled health and includes the health reason', () => {
  const message = releaseDispatchHealthFailure({ status: 'critical', pressureStatus: 'critical', degradedReasons: ['stall-burst-6s', 'health-probe-missed'] });
  assert.equal(message, 'Orbit is critically unresponsive on this node; restart before dispatching. stall-burst-6s, health-probe-missed');
  assert.match(
    releaseDispatchHealthFailure({ status: 'booting', pressureStatus: 'critical', degradedReasons: ['queue-runner-hung-120s'] }),
    /critically unresponsive.*queue-runner-hung-120s/,
  );
  assert.match(
    releaseDispatchHealthFailure({ status: 'startup-stalled', pressureStatus: 'ok', degradedReasons: [] }),
    /stalled during startup/,
  );
  // A single sub-5s block (the 2026-10-06 stall-2691ms refusal) and memory
  // warnings are 'degraded', which no longer cancels a release.
  assert.equal(releaseDispatchHealthFailure({ status: 'degraded', pressureStatus: 'degraded', degradedReasons: ['stall-2691ms'] }), null);
  assert.equal(releaseDispatchHealthFailure({ status: 'degraded', pressureStatus: 'degraded', degradedReasons: ['memory-elevated'] }), null);
  assert.equal(releaseDispatchHealthFailure({ status: 'working', pressureStatus: 'working' }), null);
  assert.equal(releaseDispatchHealthFailure({ status: 'ok' }), null);
});

test('only an unreferenced version record can be reclaimed after an unpublished retry', () => {
  const db = getDatabase(':memory:');
  db.exec('CREATE TABLE builds (project TEXT, version TEXT, version_commit TEXT)');
  ensureReleaseIntentSchema(db);
  const record = { project: 'orbit', version: '2.0.0', tag: 'v2.0.0', commit: 'a'.repeat(40) };
  assert.equal(versionRecordIsUnreferenced(db, record), true);
  db.prepare('INSERT INTO builds (project, version, version_commit) VALUES (?, ?, ?)').run(record.project, record.version, record.commit);
  assert.equal(versionRecordIsUnreferenced(db, record), false);
  db.exec('DELETE FROM builds');
  createReleaseIntent(db, {
    id: 'intent-version-reference', project: record.project, tag: record.tag,
    target: 'desktop', platform: 'win', assignedNodeId: 'pc-node', sourceNodeId: 'pc-node',
  });
  assert.equal(versionRecordIsUnreferenced(db, record), false);
  db.close();
});

test('target protocol fetches the annotated tag and builds from its detached worktree', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const releaseRoutes = readFileSync(resolve('src/routes/release.js'), 'utf8');
  const remoteClient = readFileSync(resolve('src/modules/remote-build-client.js'), 'utf8');
  assert.match(server, /\['fetch', 'origin', 'tag', releaseTag\]/);
  assert.match(server, /\['cat-file', '-t', `refs\/tags\/\$\{releaseTag\}`\]/);
  assert.match(server, /sourceRef: `refs\/tags\/\$\{releaseTag\}`/);
  assert.match(server, /isolatedSelfBuild: !privateSnapshot && !requestedAction/);
  assert.doesNotMatch(releaseRoutes, /prepareCrossNodeBuild|publishCrossNodeBuildSource/);
  assert.doesNotMatch(remoteClient, /requestedRevision|sourceUpstreamRef|source_sync_failed|target_sync_failed/);
  const operationAdapters = readFileSync(resolve('src/project-operation-adapters.js'), 'utf8');
  assert.doesNotMatch(operationAdapters, /requestedRevision/);
});

test('retrying the same version after HEAD advances preserves its reserved provenance', async () => {
  const scratchRoot = resolve('.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'release-version-retry-'));
  try {
    execFileSync('git', ['init'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Orbit Test'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'orbit-test@example.invalid'], { cwd: root });
    writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    execFileSync('git', ['add', 'package.json'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: root });
    const setVersion = async (worktreePath, _config, version) => {
      const packagePath = join(worktreePath, 'package.json');
      const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
      pkg.version = version;
      writeFileSync(packagePath, `${JSON.stringify(pkg)}\n`);
    };
    const first = await recordRequestedReleaseVersion(root, {}, '2.0.0', { displayName: 'Orbit Test', setVersion });
    writeFileSync(join(root, 'README.md'), 'advanced source\n');
    execFileSync('git', ['add', 'README.md'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'advance source'], { cwd: root });
    const advancedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    await assert.rejects(recordRequestedReleaseVersion(root, {}, '2.0.0', { displayName: 'Orbit Test', setVersion }), { code: 'release_version_reserved' });
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), advancedHead);
    assert.equal(execFileSync('git', ['rev-parse', 'refs/orbit/release-versions/v2.0.0'], { cwd: root, encoding: 'utf8' }).trim(), first.commit);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an existing remote tag at another commit refuses with the exact bump-version message', async () => {
  const scratchRoot = resolve('.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'release-tag-test-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  try {
    execFileSync('git', ['init', '--bare', '--initial-branch=master', remote], { encoding: 'utf8' });
    execFileSync('git', ['init', '--initial-branch=master'], { cwd: repo, encoding: 'utf8' });
    const hooksDir = join(root, 'empty-hooks');
    mkdirSync(hooksDir, { recursive: true });
    execFileSync('git', ['config', 'core.hooksPath', hooksDir], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Orbit Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'orbit-test@example.invalid'], { cwd: repo });
    writeFileSync(join(repo, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    execFileSync('git', ['add', 'package.json'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo });
    execFileSync('git', ['-c', `core.hooksPath=${hooksDir}`, 'push', '-u', 'origin', 'HEAD:master'], { cwd: repo });
    const oldCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['tag', '-a', 'v2.0.0', '-m', 'existing release'], { cwd: repo });
    execFileSync('git', ['-c', `core.hooksPath=${hooksDir}`, 'push', 'origin', 'refs/tags/v2.0.0'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'new source revision\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'new source'], { cwd: repo });
    // Keep the fixture branch synchronized so the test reaches the tag-conflict
    // guard instead of failing the independent unpublished-branch guard first.
    execFileSync('git', ['-c', `core.hooksPath=${hooksDir}`, 'push', 'origin', 'HEAD:master'], { cwd: repo });

    await assert.rejects(
      publishRequestedReleaseTag(repo, { gitPublish: { remote: 'origin' } }, {}, '2.0.0', {
        displayName: 'Orbit Test',
        setVersion: async (worktreePath, _config, version) => {
          const packagePath = join(worktreePath, 'package.json');
          const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
          pkg.version = version;
          writeFileSync(packagePath, `${JSON.stringify(pkg)}\n`);
        },
      }),
      error => error?.message === `v2.0.0 already points at ${oldCommit}; bump the version`,
    );

    const inheritedGitConfig = Object.entries(process.env)
      .filter(([key]) => /^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key));
    for (const [key] of inheritedGitConfig) delete process.env[key];
    let published;
    try {
      // This tiny fixture has no Orbit scripts, so use its explicit empty
      // hooksPath. Production publication remains subject to the real hook.
      published = await publishRequestedReleaseTag(repo, { gitPublish: { remote: 'origin' } }, {}, '2.0.1', {
        displayName: 'Orbit Test',
        setVersion: async (worktreePath, _config, version) => {
          const packagePath = join(worktreePath, 'package.json');
          const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
          pkg.version = version;
          writeFileSync(packagePath, `${JSON.stringify(pkg)}\n`);
        },
      });
    } finally {
      for (const [key, value] of inheritedGitConfig) process.env[key] = value;
    }
    assert.equal(execFileSync('git', ['cat-file', '-t', 'refs/tags/v2.0.1'], { cwd: repo, encoding: 'utf8' }).trim(), 'tag');
    assert.equal(execFileSync('git', ['ls-remote', remote, 'refs/tags/v2.0.1^{}'], { cwd: repo, encoding: 'utf8' }).trim().split(/\s+/)[0], published.commit);
  } finally {
    const resolvedRoot = resolve(root);
    assert.ok(resolvedRoot.startsWith(scratchRoot + '\\') || resolvedRoot.startsWith(scratchRoot + '/'));
    rmSync(resolvedRoot, { recursive: true, force: true });
  }
});
