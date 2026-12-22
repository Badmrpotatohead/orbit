import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isNativeLinuxPath,
  reducePhase4Verdict,
} from '../scripts/wsl-phase4/contract.mjs';

const ROOT = new URL('..', import.meta.url);
const source = path => readFileSync(new URL(path, ROOT), 'utf8');

function passingEvidence() {
  return {
    schema: 'orbit-wsl-phase4-live-evidence-v1',
    live: true,
    stub: false,
    artifact: {
      electron: '33.4.11',
      entry: '/opt/orbit-node/current/app/src/index.js',
      executable: '/opt/orbit-node/versions/2.163.15/runtime/electron/electron',
      service: 'orbit-node.service',
    },
    startup: {
      server: 'src/server.js',
      subsystems: {
        vault: true,
        configuration: true,
        projectRegistration: true,
        queue: true,
        watcher: true,
        git: true,
        rest: true,
        mcp: true,
      },
    },
    auth: { restMissing: 401, restWrong: 401, mcpMissing: 401, mcpWrong: 401 },
    identity: { projectPath: '/var/lib/orbit-node/orbit-phase4-project-5777' },
    registration: {
      method: 'POST',
      route: '/api/projects',
      canonicalStoredPath: '/var/lib/orbit-node/orbit-phase4-project-5777',
    },
    authority: {
      projectFilesystem: 'ext2/ext3',
      gitExecutable: '/usr/bin/git',
      queueDatabase: '/var/lib/orbit-node/.orbit/queue.db',
      queueDatabaseFilesystem: 'ext2/ext3',
      forbiddenPathHits: [],
    },
    health: { status: 'ok', queueRunner: { alive: true, hungPolls: 0 } },
    rest: { projects: true, status: true, gitStatus: true, gitLog: true, contextReadWrite: true },
    mcp: { ok: true, tool: 'orbit_list_context' },
    watcher: { active: true, observed: true },
    vault: { brokerActive: true, recordCount: 1, plaintextConfigTokenAbsent: true },
    queue: {
      heldBeforeRestart: true,
      agentLaunched: false,
      databaseRowObserved: true,
      initialState: 'pending_approval',
      removedThroughProductionCancelPath: true,
    },
    restart: { pidChanged: true, nodeIdStable: true, credentialStable: true, queuePersisted: true },
    offline: { unavailable: true, noWindowsFallback: true, authenticatedRecovery: true, rediscovered: true },
    protected: { ubuntu2404Unchanged: true, stillRunningDefault: true, mutationCommands: [] },
    cleanup: {
      queueRemoved: true,
      projectUnregistered: true,
      productionUninstalled: true,
      projectDirectoryAbsent: true,
      phase4StateAbsent: true,
      servicesAbsent: true,
      idempotent: true,
      ubuntu2204Stopped: true,
    },
  };
}

test('production artifact, service, and real entry are mandatory; prose cannot pass', () => {
  assert.deepEqual(reducePhase4Verdict(passingEvidence()), { phase4: 'PASS', failures: [] });
  for (const mutate of [
    value => { value.stub = true; },
    value => { value.live = false; },
    value => { value.artifact.entry = '/tmp/health-only.js'; },
    value => { value.artifact.executable = '/usr/bin/node'; },
    value => { value.artifact.service = 'phase4-fixture.service'; },
    value => { value.startup.subsystems.queue = false; },
  ]) {
    const value = structuredClone(passingEvidence());
    mutate(value);
    assert.equal(reducePhase4Verdict(value).phase4, 'FAIL');
  }
  assert.equal(reducePhase4Verdict({ reportText: 'Phase 4 PASS' }).phase4, 'FAIL');
});

test('native Linux ext storage is required and Windows aliases are rejected', () => {
  assert.equal(isNativeLinuxPath('/home/orbit/project'), true);
  for (const path of ['/mnt/c/project', '\\\\wsl$\\Ubuntu\\project', '//wsl.localhost/project', 'C:\\project']) {
    assert.equal(isNativeLinuxPath(path), false, path);
  }
  for (const mutate of [
    value => { value.identity.projectPath = '/mnt/c/project'; },
    value => { value.registration.route = '/test/register'; },
    value => { value.registration.canonicalStoredPath = '\\\\wsl$\\Ubuntu\\project'; },
    value => { value.authority.projectFilesystem = '9p'; },
    value => { value.authority.gitExecutable = 'C:\\Program Files\\Git\\git.exe'; },
    value => { value.authority.forbiddenPathHits = ['/mnt/c']; },
  ]) {
    const value = structuredClone(passingEvidence());
    mutate(value);
    assert.equal(reducePhase4Verdict(value).phase4, 'FAIL');
  }
});

test('REST, MCP, Git, watcher, queue, vault, restart, offline, protection, and cleanup cells all gate PASS', () => {
  const mutations = [
    value => { value.auth.restMissing = 200; },
    value => { value.rest.gitLog = false; },
    value => { value.mcp.ok = false; },
    value => { value.watcher.observed = false; },
    value => { value.queue.agentLaunched = true; },
    value => { value.queue.databaseRowObserved = false; },
    value => { value.health.queueRunner.hungPolls = 1; },
    value => { value.vault.brokerActive = false; },
    value => { value.restart.queuePersisted = false; },
    value => { value.offline.noWindowsFallback = false; },
    value => { value.protected.ubuntu2404Unchanged = false; },
    value => { value.protected.mutationCommands = ['wsl --terminate Ubuntu-24.04']; },
    value => { value.cleanup.idempotent = false; },
  ];
  for (const mutate of mutations) {
    const value = structuredClone(passingEvidence());
    mutate(value);
    assert.equal(reducePhase4Verdict(value).phase4, 'FAIL');
  }
});

test('WSL networking is production-only, authenticated, and desktop behavior remains isolated', () => {
  const server = source('src/server.js');
  const auth = source('src/middleware/auth.js');
  const pipeline = source('src/middleware/request-pipeline.js');
  const launcher = source('scripts/wsl-node/orbit-node-launcher');
  const unit = source('scripts/wsl-node/orbit-node.service');
  assert.match(server, /isWslNodeMode\(\)[\s\S]{0,160}app\.listen\(port, '0\.0\.0\.0'/);
  assert.match(server, /app\.listen\(port, '127\.0\.0\.1'/);
  assert.match(auth, /isLocalhost\(req\) && !isWslNodeMode\(\)/);
  assert.match(pipeline, /trustedDesktopLoopback/);
  assert.match(pipeline, /p === '\/mcp-v2'/);
  assert.match(launcher, /ELECTRON_RUN_AS_NODE=1/);
  assert.match(launcher, /app\/src\/index\.js/);
  assert.match(unit, /Requires=orbit-credential-broker\.service/);
  assert.doesNotMatch([server, auth, pipeline].join('\n'), /health-only|phase4-stub|mock database/i);
});
