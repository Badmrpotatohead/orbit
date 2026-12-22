import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

const repoRoot = resolve('.');
const testRoot = join(repoRoot, '.orbit', 'tmp', `dispatch-${process.pid}`);
const orbitConfigDir = join(testRoot, 'orbit-config');
const fakeBin = join(testRoot, 'fake-bin');
const fakeGhState = join(testRoot, 'fake-gh-state.json');
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
process.env.FAKE_GH_STATE = fakeGhState;
process.env.ORBIT_GH_BIN = process.execPath;
process.env.ORBIT_GH_ARGS_JSON = JSON.stringify([join(fakeBin, 'fake-gh.mjs')]);
process.env.ORBIT_HELPER_WORKFLOW_REPO = 'example/example';

mkdirSync(orbitConfigDir, { recursive: true });
mkdirSync(fakeBin, { recursive: true });
process.env.PATH = `${fakeBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`;

writeFileSync(join(fakeBin, process.platform === 'win32' ? 'gh.cmd' : 'gh'), process.platform === 'win32'
  ? `@echo off\r\n"${process.execPath}" "${join(fakeBin, 'fake-gh.mjs')}" %*\r\n`
  : `#!/bin/sh\n"${process.execPath}" "${join(fakeBin, 'fake-gh.mjs')}" "$@"\n`, 'utf8');
writeFileSync(join(fakeBin, 'fake-gh.mjs'), `
  import { createHash } from 'node:crypto';
  import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
  import { basename } from 'node:path';
  const statePath = process.env.FAKE_GH_STATE;
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
  const args = process.argv.slice(2);
  state.calls = state.calls || [];
  const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  if (args[0] === '--version') { console.log('gh fake'); process.exit(0); }
  if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in'); process.exit(0); }
  if (args[0] === 'release' && args[1] === 'view') {
    const tag = args[2];
    const rel = state.releases?.[tag];
    if (!rel) { console.error('release not found'); process.exit(1); }
    if (args.includes('--jq')) { console.log(rel.url || 'https://example.test/release'); process.exit(0); }
    console.log(JSON.stringify({ databaseId: rel.databaseId || 1, tagName: tag, isDraft: !!rel.isDraft, url: rel.url || 'https://example.test/release', assets: rel.assets || [] }));
    process.exit(0);
  }
  if (args[0] === 'run' && args[1] === 'list') {
    console.log(JSON.stringify(state.workflowRuns || []));
    process.exit(0);
  }
  if (args[0] === 'workflow' && args[1] === 'run') {
    state.calls.push(args);
    save();
    console.log('mutated workflow dispatch');
    process.exit(0);
  }
  if (args[0] === 'api') {
    const endpoint = String(args[1] || '');
    if (endpoint.includes('/releases/tags/')) { console.error('draft release tag API endpoint is unsupported'); process.exit(1); }
    const entry = Object.entries(state.releases || {}).find(([, candidate]) => String(candidate.databaseId || 1) === endpoint.split('/').pop());
    const tag = entry?.[0];
    const rel = entry?.[1];
    if (!rel) { console.error('release not found'); process.exit(1); }
    console.log(JSON.stringify({ tag_name: tag, draft: !!rel.isDraft, assets: rel.assets || [] }));
    process.exit(0);
  }
  if (args[0] === 'release' && args[1] === 'upload') {
    state.calls.push(args);
    const tag = args[2];
    const file = args[3];
    const rel = state.releases?.[tag];
    if (!rel) { console.error('release not found'); process.exit(1); }
    rel.assets = rel.assets || [];
    const name = basename(file);
    if (rel.assets.some(asset => asset.name === name)) { console.error('asset already exists'); process.exit(1); }
    const body = readFileSync(file);
    rel.assets.push({ name, size: statSync(file).size, digest: 'sha256:' + createHash('sha256').update(body).digest('hex') });
    save();
    console.log('mutated upload');
    process.exit(0);
  }
  if (args[0] === 'release' && args[1] === 'create') {
    state.calls.push(args);
    const tag = args[2];
    state.releases = state.releases || {};
    if (state.releases[tag]) { console.error('release already exists'); process.exit(1); }
    state.releases[tag] = { databaseId: 1, isDraft: true, url: 'https://example.test/release', assets: [] };
    const notesIndex = args.indexOf('--notes-file');
    if (notesIndex >= 0 && args[notesIndex + 1]) state.notesBody = readFileSync(args[notesIndex + 1], 'utf8');
    save();
    console.log('mutated create');
    process.exit(0);
  }
  if (args[0] === 'release' && args[1] === 'edit') {
    const tag = args[2];
    if (!state.releases?.[tag]) { console.error('release not found'); process.exit(1); }
    state.calls.push(args);
    state.releases[tag].isDraft = false;
    save();
    console.log('mutated edit');
    process.exit(0);
  }
  console.error('unsupported gh args ' + args.join(' '));
  process.exit(1);
`, 'utf8');

const queue = await import('../src/queue.js');
const fileLocks = await import('../src/file-locks.js');
const releaseConfig = await import('../src/modules/release-config.js');
const buildRunner = await import('../src/modules/build-runner.js');
const publishRunner = await import('../src/modules/publish-runner.js');
const { helperAssetNames } = await import('../src/linux-helper-release-asset.js');
const releaseRoutes = await import('../src/routes/release.js');
const { approveLegacyReleaseCommandsForTest } = await import('./helpers/release-typed-fixture.mjs');

await queue.initQueue();

function writeProject(slug, { buildScript = '', verifyScript = '', notesScript = '', versionScript = '' } = {}) {
  const root = join(testRoot, slug);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'build.mjs'), buildScript || `
    import { mkdirSync, writeFileSync } from 'node:fs';
    mkdirSync('dist', { recursive: true });
    writeFileSync('dist/app.txt', 'artifact');
  `, 'utf8');
  writeFileSync(join(root, 'scripts', 'verify.mjs'), verifyScript || `console.log('verify ok');`, 'utf8');
  writeFileSync(join(root, 'scripts', 'notes.mjs'), notesScript || `
    import { writeFileSync } from 'node:fs';
    writeFileSync('NOTES.md', 'release notes');
    console.log('NOTES.md');
  `, 'utf8');
  writeFileSync(join(root, 'scripts', 'version.mjs'), versionScript || `console.log('1.2.3');`, 'utf8');
  writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({
    displayName: slug,
    platforms: {
      win: { buildCommand: 'node scripts/build.mjs', artifacts: ['dist/*.txt'] },
    },
    verifyCommand: 'node scripts/verify.mjs',
    releaseNotesCommand: 'node scripts/notes.mjs',
    versionCommand: 'node scripts/version.mjs',
    publish: { provider: 'github', repo: 'example/example', draft: true },
  }, null, 2), 'utf8');
  return root;
}

function git(root, args) {
  return String(execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }) || '').trim();
}

async function withFixtureGitConfig(action) {
  const inherited = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key));
  for (const [key] of inherited) delete process.env[key];
  try {
    return await action();
  } finally {
    for (const [key, value] of inherited) process.env[key] = value;
  }
}

function writeVersionFiles(root, version) {
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'dispatch-fixture', version }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({ name: 'dispatch-fixture', version, lockfileVersion: 3, packages: { '': { name: 'dispatch-fixture', version } } }, null, 2)}\n`);
}

function initializeReleaseGit(root, version) {
  writeVersionFiles(root, version);
  writeFileSync(join(root, '.gitignore'), 'dist/\nNOTES.md\n');
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial release source']);
  const remote = `${root}-origin.git`;
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' });
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', '--no-verify', '-u', 'origin', 'HEAD:master']);
}

function waitForBuild(buildId, timeoutMs = 15_000) {
  const start = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      const row = buildRunner.getBuild(buildId);
      if (row && row.status !== 'running') return resolveWait(row);
      if (Date.now() - start > timeoutMs) return rejectWait(new Error(`build ${buildId} did not finish`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function fakeGh(releases = {}) {
  writeFileSync(fakeGhState, JSON.stringify({ releases, calls: [] }, null, 2), 'utf8');
}

function fakeGhCalls() {
  return JSON.parse(readFileSync(fakeGhState, 'utf8')).calls || [];
}

function setBuildPublishState(id, state, url = null) {
  queue.getDb().prepare('UPDATE builds SET publish_state = ?, publish_url = ? WHERE id = ?').run(state, url, id);
}

function insertBuild({ project, root, id, version = '1.2.3', verify = 'passed', node = 'test-node', artifacts = ['dist/app.txt'] }) {
  writeFileSync(join(root, 'NOTES.md'), 'release notes', 'utf8');
  for (const rel of artifacts) {
    const path = join(root, rel);
    if (!rel.includes('missing')) writeFileSync(path, 'artifact', 'utf8');
  }
  const manifest = artifacts.map(rel => ({ path: join(root, rel), relativePath: rel, size: existsSync(join(root, rel)) ? 1 : 0, sha512: 'fake' }));
  queue.getDb().prepare(`
    INSERT INTO builds
      (id, project, version, platform, target, node, started_at, finished_at, status,
      artifact_manifest, verify_result, verify_output, release_notes_path, publish_state, publish_url, log_path)
    VALUES
      (@id, @project, @version, 'win', 'win', @node, @started_at, @finished_at, @status,
       @artifact_manifest, @verify_result, NULL, @release_notes_path, 'none', NULL, NULL)
  `).run({
    id,
    project,
    version,
    node,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: verify === 'passed' ? 'succeeded' : (verify === 'failed' ? 'failed-verify' : 'failed'),
    artifact_manifest: JSON.stringify(manifest),
    verify_result: verify,
    release_notes_path: join(root, 'NOTES.md'),
  });
  queue.getDb().prepare(`UPDATE builds
    SET version_record_state = 'recorded', version_commit = 'fixture-version-commit'
    WHERE id = ?`).run(id);
}

test.after(() => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch {}
});

test('release config read validates enabled project config', () => {
  const root = writeProject('config-ok');
  const result = releaseConfig.readReleaseConfig(root);
  assert.equal(result.enabled, true);
  assert.equal(result.config.targets.win.buildCommand, 'node scripts/build.mjs');
  assert.equal(result.config.targets.win.commandStates.build.migrationStatus, 'migrated_exec_active');
  assert.equal(result.config.publish.provider, 'github');
});

test('release config route resolves minimal targets-only config with project registry display name', async () => {
  const root = writeProject('config-minimal');
  writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({
    targets: {
      win: {
        label: 'Windows installer',
        platform: 'win',
        buildCommand: 'node scripts/build.mjs',
        artifacts: ['dist/*.txt'],
        kind: 'installer',
      },
    },
  }, null, 2), 'utf8');

  const app = express();
  releaseRoutes.mountReleaseRoutes({
    app,
    config: { projects: { 'config-minimal': { path: root, display_name: 'Here For It' } } },
    requireLocalhost: (_req, _res, next) => next(),
  });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const cfg = await fetch(`${base}/release/config/config-minimal`).then(r => r.json());
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.config.displayName, 'Here For It');
    assert.equal(Object.hasOwn(cfg.config, 'releaseNotesCommand'), false);
    assert.equal(Object.hasOwn(cfg.config, 'versionCommand'), false);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('Build Targets refresh and Dispatch version recording are read-only toward the source checkout', async () => {
  const root = writeProject('planning-read-only', {
    versionScript: `
      import { readFileSync, writeFileSync } from 'node:fs';
      const next = process.argv[3];
      const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
      const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
      pkg.version = next;
      lock.version = next;
      lock.packages[''].version = next;
      writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\\n');
      writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\\n');
      writeFileSync('isolated-version-record.txt', next);
    `,
  });
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
  initializeReleaseGit(root, '1.2.3');
  const beforePackage = readFileSync(join(root, 'package.json'));
  const beforeCompletion = readFileSync(join(root, 'COMPLETION_LOG.md'));
  const beforeStatus = git(root, ['status', '--porcelain=v1']);

  const app = express();
  releaseRoutes.mountReleaseRoutes({
    app,
    config: { projects: { 'planning-read-only': { path: root } } },
    requireLocalhost: (_req, _res, next) => next(),
  });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const refreshed = await fetch(`${base}/release/version/planning-read-only`).then(response => response.json());
    assert.deepEqual(refreshed, { ok: true, version: '1.2.3' });
    const recorded = await withFixtureGitConfig(() => fetch(`${base}/release/version/planning-read-only`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.2.4' }),
    }).then(response => response.json()));
    assert.equal(recorded.ok, true);
    assert.equal(recorded.version, '1.2.4');
    assert.equal(recorded.recorded, true);
    assert.match(recorded.versionCommit, /^[0-9a-f]{40}$/);
    assert.equal(JSON.parse(git(root, ['show', `${recorded.versionCommit}:package.json`])).version, '1.2.4');
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }

  assert.equal(existsSync(join(root, 'isolated-version-record.txt')), false);
  assert.deepEqual(readFileSync(join(root, 'package.json')), beforePackage);
  assert.deepEqual(readFileSync(join(root, 'COMPLETION_LOG.md')), beforeCompletion);
  assert.equal(git(root, ['status', '--porcelain=v1']), beforeStatus);
});

test('fake project build records verify, artifacts, notes, history, routes, and concurrent 409', async () => {
  const root = writeProject('fake-build', {
    buildScript: `
      import { mkdirSync, writeFileSync } from 'node:fs';
      mkdirSync('dist', { recursive: true });
      writeFileSync('dist/app.txt', 'artifact');
      await new Promise(resolve => setTimeout(resolve, 350));
    `,
  });
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  const first = buildRunner.startReleaseBuild({ project: 'fake-build', projectRoot: root, platform: 'win', config, timeoutMs: 5000 });
  assert.equal(first.ok, true);
  const second = buildRunner.startReleaseBuild({ project: 'fake-build', projectRoot: root, platform: 'win', config, timeoutMs: 5000 });
  assert.equal(second.ok, false);
  assert.equal(second.statusCode, 409);
  assert.equal(second.error, 'Build already running for this target.');

  const row = await waitForBuild(first.buildId);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.version, '1.2.3');
  assert.equal(row.verify_result, 'passed');
  const manifest = JSON.parse(row.artifact_manifest);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].relativePath, 'dist/app.txt');
  assert.equal(existsSync(row.release_notes_path), true);

  const app = express();
  releaseRoutes.mountReleaseRoutes({
    app,
    config: { projects: { 'fake-build': { path: root } } },
    requireLocalhost: (_req, _res, next) => next(),
  });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const cfg = await fetch(`${base}/release/config/fake-build`).then(r => r.json());
    assert.equal(cfg.enabled, true);
    const builds = await fetch(`${base}/release/builds/fake-build?limit=5`).then(r => r.json());
    assert.equal(builds.ok, true);
    assert.ok(builds.builds.length >= 1);
    const read = await fetch(`${base}/release/build/${first.buildId}`).then(r => r.json());
    assert.equal(read.build.status, 'succeeded');
    assert.equal(read.build.release_notes, 'release notes');
    const logText = await fetch(`${base}/release/build/${first.buildId}/log?lines=20`).then(r => r.text());
    assert.match(logText, /finished status=succeeded/);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('Dispatch release build refuses primary-checkout version stamping', () => {
  const root = writeProject('version-record-success', { versionScript: `console.log('1.2.3');` });
  initializeReleaseGit(root, '1.2.2');
  const statusBefore = git(root, ['status', '--porcelain']);
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  let prepareCalled = false;
  const started = buildRunner.startReleaseBuild({
    project: 'version-record-success', projectRoot: root, platform: 'win', config, timeoutMs: 5000,
    requestedVersion: '1.2.3',
    prepareVersion: async () => { prepareCalled = true; },
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, 'isolated_version_workspace_required');
  assert.equal(prepareCalled, false);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.2.2');
  assert.equal(git(root, ['status', '--porcelain']), statusBefore);
});

test('rejected Dispatch version preparation leaves primary metadata and commit unchanged', () => {
  const root = writeProject('version-record-failure', {
    buildScript: `process.exitCode = 7;`,
    versionScript: `console.log('1.2.4');`,
  });
  initializeReleaseGit(root, '1.2.3');
  const before = git(root, ['rev-parse', 'HEAD']);
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  const started = buildRunner.startReleaseBuild({
    project: 'version-record-failure', projectRoot: root, platform: 'win', config, timeoutMs: 5000,
    requestedVersion: '1.2.4',
    prepareVersion: async () => writeVersionFiles(root, '1.2.4'),
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, 'isolated_version_workspace_required');
  assert.equal(git(root, ['rev-parse', 'HEAD']), before);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.2.3');
  assert.equal(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version, '1.2.3');
  assert.equal(git(root, ['status', '--porcelain']), '');
});

test('non-isolated Dispatch rejects requested version preparation before touching source', () => {
  const root = writeProject('version-record-unrecorded', { versionScript: `console.log('1.2.5');` });
  initializeReleaseGit(root, '1.2.4');
  const statusBefore = git(root, ['status', '--porcelain']);
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  let prepareCalled = false;
  const started = buildRunner.startReleaseBuild({
    project: 'version-record-unrecorded', projectRoot: root, platform: 'win', config, timeoutMs: 5000,
    requestedVersion: '1.2.5',
    prepareVersion: async () => {
      prepareCalled = true;
    },
  });
  assert.equal(started.ok, false);
  assert.equal(started.code, 'isolated_version_workspace_required');
  assert.equal(prepareCalled, false);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.2.4');
  assert.equal(git(root, ['status', '--porcelain']), statusBefore);
});

test('timeout path terminates child and marks timeout', async () => {
  const root = writeProject('fake-timeout', {
    buildScript: `setInterval(() => {}, 1000);`,
  });
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  const started = buildRunner.startReleaseBuild({ project: 'fake-timeout', projectRoot: root, platform: 'win', config, timeoutMs: 300 });
  assert.equal(started.ok, true);
  const row = await waitForBuild(started.buildId);
  assert.equal(row.status, 'timeout');
});

test('Orbit self-build lock preserves the idle gate and permits a paused queue only after running work finishes', () => {
  const db = queue.getDb();
  const buildId = 4840001;
  const marker = `self-build-lock-gate-${buildId}`;
  const failureMessage = 'Orbit cannot build itself while queue work is active. Pause the queue and wait for running work to finish, then retry.';
  try {
    queue.setManualQueuePauseStateWithDb(db, false, { source: 'test' });
    const acquired = buildRunner.acquireOrbitSelfBuildLock({ buildId, db });
    assert.equal(acquired.ok, true);
    assert.equal(fileLocks.loadFileLocks('orbit').some(lock => lock.ownerId === `dispatch-build:${buildId}`), true);
    assert.equal(buildRunner.releaseOrbitSelfBuildLock(`dispatch-build:${buildId}`).released, 1);

    db.prepare("INSERT INTO prompts (project, content, status) VALUES ('orbit', ?, 'pending')").run(`${marker}-pending`);
    const unpausedBlocked = buildRunner.acquireOrbitSelfBuildLock({ buildId: buildId + 1, db });
    assert.equal(unpausedBlocked.ok, false);
    assert.equal(unpausedBlocked.error, failureMessage);

    queue.setManualQueuePauseStateWithDb(db, true, { source: 'test' });
    db.prepare("INSERT INTO prompts (project, content, status) VALUES ('orbit', ?, 'waiting')").run(`${marker}-waiting`);
    const pausedAllowed = buildRunner.acquireOrbitSelfBuildLock({ buildId: buildId + 2, db });
    assert.equal(pausedAllowed.ok, true);
    assert.equal(buildRunner.releaseOrbitSelfBuildLock(`dispatch-build:${buildId + 2}`).released, 1);

    db.prepare("INSERT INTO prompts (project, content, status) VALUES ('orbit', ?, 'running')").run(`${marker}-running`);
    const pausedRunningBlocked = buildRunner.acquireOrbitSelfBuildLock({ buildId: buildId + 3, db });
    assert.equal(pausedRunningBlocked.ok, false);
    assert.equal(pausedRunningBlocked.error, failureMessage);
    db.prepare("DELETE FROM prompts WHERE content = ?").run(`${marker}-running`);

    const afterRunningFinishes = buildRunner.acquireOrbitSelfBuildLock({ buildId: buildId + 4, db });
    assert.equal(afterRunningFinishes.ok, true);
    assert.equal(buildRunner.releaseOrbitSelfBuildLock(`dispatch-build:${buildId + 4}`).released, 1);

    const crash = buildRunner.acquireOrbitSelfBuildLock({ buildId: buildId + 5, db });
    assert.equal(crash.ok, true);
    const stale = fileLocks.releaseStaleFileLocks({ isBuildOwnerActive: () => false });
    assert.equal(stale.released >= 1, true);
    assert.equal(fileLocks.loadFileLocks('orbit').some(lock => lock.ownerId === `dispatch-build:${buildId + 5}`), false);
  } finally {
    queue.setManualQueuePauseStateWithDb(db, false, { source: 'test-cleanup' });
    db.prepare("DELETE FROM prompts WHERE project = 'orbit' AND content LIKE ?").run(`${marker}%`);
    for (let id = buildId; id <= buildId + 5; id++) buildRunner.releaseOrbitSelfBuildLock(`dispatch-build:${id}`);
  }
});

test('artifact path escape attempt is rejected', async () => {
  const root = writeProject('fake-escape');
  await assert.rejects(
    () => buildRunner.resolveArtifacts(root, ['../outside/*.zip']),
    /escapes project root/,
  );
});

test('Orbit Windows publish asset selection keeps only the exact version trio', () => {
  const root = writeProject('orbit-assets');
  const target = [
    'dist/Orbit-by-Sivants-Setup-2.163.9.exe',
    'dist/Orbit-by-Sivants-Setup-2.163.9.exe.blockmap',
    'dist/latest.yml',
  ];
  const stale = [
    'dist/Orbit-by-Sivants-Setup-2.163.2.exe',
    'dist/Orbit-by-Sivants-Setup-2.163.5.exe.blockmap',
    'dist/Orbit-by-Sivants-Setup-2.163.8.exe',
  ];
  const manifest = [...stale, ...target].map(relativePath => ({
    path: join(root, relativePath),
    relativePath,
  }));

  assert.deepEqual(
    publishRunner.selectPublishArtifacts({ version: 'v2.163.9', artifacts: manifest, projectRoot: root })
      .map(file => file.slice(root.length + 1).replaceAll('\\', '/')),
    target,
  );
  assert.throws(
    () => publishRunner.selectPublishArtifacts({
      version: '2.163.9',
      artifacts: manifest.filter(entry => !entry.relativePath.endsWith('.blockmap')),
      projectRoot: root,
    }),
    /Missing expected Windows release artifact.*Orbit-by-Sivants-Setup-2\.163\.9\.exe\.blockmap/,
  );
});

test('release notes body excludes release runner lines', async () => {
  const root = writeProject('notes-clean', {
    notesScript: `process.stdout.write('## Release notes\\n\\nA user-facing change.\\n[release-notes] wrote dist/RELEASE-NOTES-1.2.3.md\\n[exit] code=0\\n[dispatch] finished status=succeeded\\n');`,
  });
  const config = approveLegacyReleaseCommandsForTest(releaseConfig.readReleaseConfig(root).config, root);
  const started = buildRunner.startReleaseBuild({ project: 'notes-clean', projectRoot: root, platform: 'win', config, timeoutMs: 5000 });
  const row = await waitForBuild(started.buildId);
  assert.equal(row.status, 'succeeded');
  const body = readFileSync(row.release_notes_path, 'utf8');
  assert.equal(body, '## Release notes\n\nA user-facing change.');
  assert.doesNotMatch(body, /^\s*\[(?:release-notes|exit|dispatch)\]/im);
});

test('publish preflight reports verification and artifact preconditions', async () => {
  fakeGh({});
  const root = writeProject('fake-publish-preflight');
  const config = releaseConfig.readReleaseConfig(root).config;
  insertBuild({ project: 'fake-publish-preflight', root, id: 4842101 });
  insertBuild({ project: 'fake-publish-preflight', root, id: 4842102, verify: 'failed' });
  insertBuild({ project: 'fake-publish-preflight', root, id: 4842103, verify: null });
  insertBuild({ project: 'fake-publish-preflight', root, id: 4842104, artifacts: ['dist/missing.txt'] });

  const passed = await publishRunner.buildPublishPreflight({ buildId: 4842101, config, localNode: 'test-node' });
  assert.equal(passed.ok, true);
  assert.equal(passed.checks.length, 5);

  const failed = await publishRunner.buildPublishPreflight({ buildId: 4842102, config, localNode: 'test-node' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'This build failed verification and cannot be published.');

  const never = await publishRunner.buildPublishPreflight({ buildId: 4842103, config, localNode: 'test-node' });
  assert.equal(never.ok, false);
  assert.equal(never.error, 'This build was never verified and cannot be published.');

  const missing = await publishRunner.buildPublishPreflight({ buildId: 4842104, config, localNode: 'test-node' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Missing artifacts:/);
  assert.match(missing.error, /missing.txt/);
});

test('publish refuses published tags before mutation and updates existing drafts', async () => {
  const root = writeProject('fake-publish-route');
  const config = { projects: { 'fake-publish-route': { path: root } } };
  insertBuild({ project: 'fake-publish-route', root, id: 4842201 });
  insertBuild({ project: 'fake-publish-route', root, id: 4842202, version: '1.2.4' });

  const app = express();
  releaseRoutes.mountReleaseRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    getLocalNodeName: () => 'test-node',
  });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    fakeGh({ 'v1.2.3': { isDraft: false, url: 'https://example.test/published' } });
    const preflight = await fetch(`${base}/release/publish/4842201/preflight`).then(r => r.json());
    assert.equal(preflight.ok, false);
    assert.equal(preflight.checks.length, 5);
    const published = await fetch(`${base}/release/publish/4842201`, { method: 'POST' });
    const publishedBody = await published.json();
    assert.equal(published.status, 409);
    assert.equal(publishedBody.error, 'This version is already published — publishing again would overwrite a live release.');
    assert.deepEqual(fakeGhCalls(), []);

    fakeGh({ 'v1.2.4': { isDraft: true, url: 'https://example.test/draft' } });
    const draft = await fetch(`${base}/release/publish/4842202`, { method: 'POST' });
    const draftBody = await draft.json();
    assert.equal(draft.status, 200);
    assert.equal(draftBody.publish_state, 'draft');
    assert.equal(draftBody.publish_url, 'https://example.test/draft');
    assert.equal(fakeGhCalls().some(call => call[1] === 'upload'), true);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('draft creation passes a notes body without runner lines', async () => {
  const root = writeProject('fake-publish-notes');
  insertBuild({ project: 'fake-publish-notes', root, id: 4842205 });
  fakeGh({});
  const config = releaseConfig.readReleaseConfig(root).config;
  const started = await publishRunner.startPublishDraft({ buildId: 4842205, config, projectRoot: root, localNode: 'test-node' });
  assert.equal(started.ok, true);
  const result = await started.promise;
  assert.equal(result.ok, true);
  const notesBody = JSON.parse(readFileSync(fakeGhState, 'utf8')).notesBody;
  assert.equal(notesBody, 'release notes');
  assert.doesNotMatch(notesBody, /^\s*\[(?:release-notes|exit|dispatch)\]/im);
});

test('go-live helper fallback dispatches master with the release tag input', () => {
  fakeGh({ 'v2.163.50': { isDraft: false, assets: [] } });
  const logs = [];
  const result = publishRunner.dispatchLinuxHelperBuild({ tag: 'v2.163.50', repo: 'example/example', log: message => logs.push(message) });
  assert.equal(result.ok, true);
  assert.deepEqual(fakeGhCalls(), [
    ['workflow', 'run', 'linux-helper.yml', '--repo', 'example/example', '--ref', 'master', '-f', 'tag=v2.163.50', '-f', 'version=2.163.50'],
  ]);
  assert.match(logs.join('\n'), /ref master, tag v2\.163\.50/);
});

test('go-live helper fallback skips when both helper assets are already attached', () => {
  const names = helperAssetNames('2.163.51');
  fakeGh({
    'v2.163.51': { isDraft: false, assets: [{ name: names.archive }, { name: names.manifest }] },
  });
  const logs = [];
  const result = publishRunner.dispatchLinuxHelperBuild({ tag: 'v2.163.51', repo: 'example/example', log: message => logs.push(message) });
  assert.equal(result.skipped, 'assets');
  assert.deepEqual(fakeGhCalls(), []);
  assert.match(logs.join('\n'), /skipped.*both helper assets are already attached/);
});

test('go-live helper fallback skips queued, in-progress, and succeeded runs', () => {
  for (const [version, run, expected, logExpected] of [
    ['2.163.52', { status: 'queued', conclusion: null }, 'queued', 'queued'],
    ['2.163.53', { status: 'in_progress', conclusion: null }, 'building', 'building'],
    ['2.163.54', { status: 'completed', conclusion: 'success' }, 'published', 'succeeded'],
  ]) {
    fakeGh({ [`v${version}`]: { isDraft: false, assets: [] } });
    const state = JSON.parse(readFileSync(fakeGhState, 'utf8'));
    state.workflowRuns = [{
      databaseId: version,
      displayTitle: `Linux helper v${version}`,
      headBranch: 'master',
      url: `https://example.test/runs/${version}`,
      createdAt: '2026-09-15T00:00:00Z',
      ...run,
    }];
    writeFileSync(fakeGhState, JSON.stringify(state, null, 2), 'utf8');
    const logs = [];
    const result = publishRunner.dispatchLinuxHelperBuild({
      tag: `v${version}`,
      repo: 'example/example',
      log: message => logs.push(message),
    });
    assert.equal(result.skipped, expected);
    assert.deepEqual(fakeGhCalls(), []);
    assert.match(logs.at(-1), new RegExp(`skipped.*${logExpected} run`));
  }
});

test('go live publishes a local draft, rejects non-drafts, and syncs GitHub drift', async () => {
  const root = writeProject('fake-go-live');
  const config = { projects: { 'fake-go-live': { path: root } } };
  insertBuild({ project: 'fake-go-live', root, id: 4842301, version: '1.3.1' });
  insertBuild({ project: 'fake-go-live', root, id: 4842302, version: '1.3.2' });
  insertBuild({ project: 'fake-go-live', root, id: 4842303, version: '1.3.3' });
  insertBuild({ project: 'fake-go-live', root, id: 4842304, version: '1.3.4' });
  setBuildPublishState(4842301, 'draft', 'https://example.test/draft');
  setBuildPublishState(4842302, 'published', 'https://example.test/live');
  setBuildPublishState(4842303, 'draft', 'https://example.test/drift');

  const app = express();
  releaseRoutes.mountReleaseRoutes({
    app,
    config,
    requireLocalhost: (_req, _res, next) => next(),
    getLocalNodeName: () => 'test-node',
  });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    fakeGh({ 'v1.3.1': { isDraft: true, url: 'https://example.test/draft' } });
    const live = await fetch(`${base}/release/golive/4842301`, { method: 'POST' });
    const liveBody = await live.json();
    assert.equal(live.status, 200);
    assert.equal(liveBody.publish_state, 'published');
    assert.equal(fakeGhCalls().some(call => call[1] === 'edit' && call.includes('--draft=false')), true);
    assert.equal(buildRunner.getBuild(4842301).publish_state, 'published');

    fakeGh({ 'v1.3.2': { isDraft: false, url: 'https://example.test/live' } });
    const alreadyLive = await fetch(`${base}/release/golive/4842302`, { method: 'POST' });
    const alreadyLiveBody = await alreadyLive.json();
    assert.equal(alreadyLive.status, 409);
    assert.equal(alreadyLiveBody.error, 'This release is already live.');
    assert.deepEqual(fakeGhCalls(), []);

    const neverDrafted = await fetch(`${base}/release/golive/4842304`, { method: 'POST' });
    const neverDraftedBody = await neverDrafted.json();
    assert.equal(neverDrafted.status, 409);
    assert.equal(neverDraftedBody.error, "This build isn't published as a draft yet.");
    assert.deepEqual(fakeGhCalls(), []);

    fakeGh({ 'v1.3.3': { isDraft: false, url: 'https://example.test/drift' } });
    const drift = await fetch(`${base}/release/golive/4842303`, { method: 'POST' });
    const driftBody = await drift.json();
    assert.equal(drift.status, 200);
    assert.equal(driftBody.alreadyLive, true);
    assert.equal(buildRunner.getBuild(4842303).publish_state, 'published');
    assert.deepEqual(fakeGhCalls(), []);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});
