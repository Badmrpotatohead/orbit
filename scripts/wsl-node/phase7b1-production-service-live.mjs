#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = '/var/tmp/orbit-phase7b1-5813b';
const VERSION_ROOT = '/opt/orbit-node/current';
const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const FIXTURE_ROOT = '/var/lib/orbit-node/phase7b1-5813b-fixture';
const CONTROLLER_NODE_ID = '72222222-2222-4222-8222-222222222222';
const WRONG_NODE_ID = '73333333-3333-4333-8333-333333333333';
const RELAY_PORT = 4871;
const FORBIDDEN_PROJECTION_KEYS = [
  'args',
  'command',
  'database',
  'env',
  'executable',
  'pid',
  'processIdentity',
  'queue',
  'secret',
  'server',
];

if (process.platform !== 'linux') throw new Error('native Linux is required');
if (!existsSync(`${VERSION_ROOT}/app/src/project-snapshot.js`)) {
  throw new Error('installed production package is required');
}
if (process.execPath.startsWith('/mnt/') || process.execPath.includes('\\')) {
  throw new Error('Windows runtime is forbidden');
}

const installedUrl = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
const configModule = await import(installedUrl('src/config.js'));
const snapshotModule = await import(installedUrl('src/project-snapshot.js'));
const vaultModule = await import(installedUrl('src/vault.js'));
const vaultKeyModule = await import(installedUrl('src/vault-key.js'));
const require = createRequire(`${VERSION_ROOT}/app/package.json`);
const { WebSocketServer } = require('ws');

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function writeEvidence(name, value) {
  mkdirSync(`${ROOT}/live`, { recursive: true });
  writeFileSync(`${ROOT}/live/${name}`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function projectConfig() {
  return JSON.parse(readFileSync(`${STATE_ROOT}/config.json`, 'utf8'));
}

function assertProjectionSafe(serialized) {
  const lower = serialized.toLowerCase();
  for (const fragment of ['\\\\wsl$', '/mnt/c', '"canonicalpath"', '"windowsPath"'.toLowerCase()]) {
    assert.equal(lower.includes(fragment.toLowerCase()), false, `forbidden path projection: ${fragment}`);
  }
  const parsed = JSON.parse(serialized);
  const visit = (value, key = '') => {
    if (FORBIDDEN_PROJECTION_KEYS.includes(key)) {
      throw new Error(`forbidden projection key: ${key}`);
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    } else if (value && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
    }
  };
  visit(parsed);
}

async function prepare() {
  assert.equal(process.getuid(), 998, 'prepare must run as orbit-node');
  await vaultKeyModule.primeMasterPasswordCache();
  let master;
  if (vaultModule.isVaultInitialized()) {
    master = await vaultKeyModule.getVaultMasterPassword();
  } else {
    master = randomBytes(48).toString('base64url');
    await vaultModule.initVault(master);
  }
  const relayKey = randomBytes(48).toString('base64url');
  const credential = randomBytes(48).toString('base64url');
  await vaultModule.setSecret('sivants-api-key', relayKey, 'Phase 7B1 local relay credential');
  await vaultModule.setSecret('phase7b1-5813b-credential', credential, 'Phase 7B1 restart credential');
  configModule.mutateConfig((config) => {
    config.sivants = {
      ...(config.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      relayUrl: `ws://127.0.0.1:${RELAY_PORT}`,
    };
    config.settings = {
      ...(config.settings || {}),
      nodeName: 'Linux production fixture',
    };
    config.projects = config.projects || {};
    config.projects['phase7b1-fixture-a'] = {
      path: `${FIXTURE_ROOT}/a`,
      display_name: 'Duplicate production fixture',
      status: 'active',
      source: 'phase7b1-5813b',
    };
    config.projects['phase7b1-fixture-b'] = {
      path: `${FIXTURE_ROOT}/b`,
      display_name: 'Duplicate production fixture',
      status: 'active',
      source: 'phase7b1-5813b',
    };
  });
  writeEvidence('credential.json', {
    status: 'pass',
    masterFingerprint: sha256(master),
    relayCredentialFingerprint: sha256(relayKey),
    restartCredentialFingerprint: sha256(credential),
    plaintextPersisted: false,
  });
  process.stdout.write(`${JSON.stringify({ status: 'prepared' })}\n`);
}

async function controller({ reconnectOnly = false } = {}) {
  assert.equal(process.getuid(), 998, 'controller must run as orbit-node');
  await vaultKeyModule.primeMasterPasswordCache();
  const relayKey = vaultModule.getSecret('sivants-api-key');
  const restartCredential = vaultModule.getSecret('phase7b1-5813b-credential');
  assert.equal(typeof relayKey, 'string');
  assert.equal(typeof restartCredential, 'string');

  const cachePath = `${ROOT}/live/controller-project-projections-v1.json`;
  const store = new snapshotModule.ProjectProjectionStore({ filePath: cachePath });
  let connectionIndex = 0;
  let activeAuthorityId = null;
  let stageOneComplete = false;
  const pending = new Map();

  const requestSnapshot = (socket, authorityId, {
    mutateRequest = null,
    relayAuthenticated = true,
    requestId = `phase7b1-5813b-${randomBytes(8).toString('hex')}`,
  } = {}) => new Promise((resolve, reject) => {
    let request = snapshotModule.createProjectSnapshotRequest(authorityId, {
      requesterNodeId: CONTROLLER_NODE_ID,
      requestId,
    });
    if (mutateRequest) request = mutateRequest(structuredClone(request));
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`snapshot request timed out: ${requestId}`));
    }, 20_000);
    pending.set(requestId, {
      resolve: (response) => {
        clearTimeout(timer);
        resolve(response);
      },
    });
    socket.send(JSON.stringify({
      type: 'project:snapshot:request',
      sourceNode: CONTROLLER_NODE_ID,
      sourceNodeId: CONTROLLER_NODE_ID,
      target: authorityId,
      relayAuthenticated,
      request,
    }));
  });

  const apply = (response) => store.applySnapshot(response, {
    authenticated: true,
    authenticatedAuthorityNodeId: response.authorityNodeId,
    authorityDisplayLabel: 'Authenticated Linux authority',
  });

  const runFirstConnection = async (socket, identify) => {
    const authorityId = identify.nodeId;
    activeAuthorityId = authorityId;
    assert.match(authorityId, /^[0-9a-f-]{36}$/);
    assert.ok(identify.capabilities?.some(
      (entry) => entry === 'project-snapshot-v1' || entry?.id === 'project-snapshot-v1',
    ));

    const first = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-first' });
    assert.equal(first.result.status, 'completed');
    assert.equal(first.complete, true);
    assert.equal(first.authorityNodeId, authorityId);
    assert.equal(first.nodeMetadata.environment, 'wsl2');
    assert.equal(first.nodeMetadata.platform, 'linux');
    assert.equal(apply(first).status, 'completed');
    const fixtures = first.projects.filter((project) => project.slug.startsWith('phase7b1-fixture-'));
    assert.equal(fixtures.length, 2);
    assert.equal(new Set(fixtures.map((project) => project.projectId)).size, 2);
    assert.equal(new Set(fixtures.map((project) => project.registrationId)).size, 2);
    assert.equal(new Set(fixtures.map((project) => project.displayName)).size, 1);
    for (const fixture of fixtures) {
      assert.ok(fixture.canonicalPath.startsWith(`${FIXTURE_ROOT}/`));
      assert.equal(fixture.canonicalPath.includes('/mnt/'), false);
    }

    configModule.mutateConfig((config) => {
      config.projects['phase7b1-fixture-a'].display_name = 'Renamed production fixture';
    });
    const newer = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-newer' });
    assert.ok(newer.projectionGeneration > first.projectionGeneration);
    assert.equal(apply(newer).status, 'completed');

    const staleApply = apply(first);
    assert.equal(staleApply.code, 'stale_projection');

    const partial = {
      ...newer,
      requestId: 'phase7b1-5813b-partial',
      complete: false,
      projectCount: 0,
      projects: [],
      result: {
        ...newer.result,
        status: 'failed',
        outcome: 'snapshot_incomplete',
        code: 'snapshot_incomplete',
      },
    };
    const beforePartial = store.publicState();
    assert.equal(apply(partial).code, 'snapshot_incomplete');
    const afterPartial = store.publicState();
    assert.equal(afterPartial.projects.length, beforePartial.projects.length);
    assert.equal(afterPartial.authorities[0].freshness, 'stale');

    const oldRegistration = newer.projects.find((project) => project.slug === 'phase7b1-fixture-a').registrationId;
    configModule.mutateConfig((config) => {
      delete config.projects['phase7b1-fixture-a'];
    });
    const removed = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-removed' });
    assert.equal(apply(removed).status, 'completed');
    assert.ok(store.publicState().tombstones.some((entry) => entry.slug === 'phase7b1-fixture-a'));

    configModule.mutateConfig((config) => {
      config.projects['phase7b1-fixture-a'] = {
        path: `${FIXTURE_ROOT}/a`,
        display_name: 'Duplicate production fixture',
        status: 'active',
        source: 'phase7b1-5813b-recreated',
      };
    });
    const recreated = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-recreated' });
    assert.equal(apply(recreated).status, 'completed');
    const recreatedRecord = recreated.projects.find((project) => project.slug === 'phase7b1-fixture-a');
    assert.notEqual(recreatedRecord.registrationId, oldRegistration);

    const wrongAuthority = await requestSnapshot(socket, authorityId, {
      requestId: 'phase7b1-5813b-wrong-authority',
      mutateRequest: (request) => ({ ...request, intendedAuthorityNodeId: WRONG_NODE_ID }),
    });
    assert.equal(wrongAuthority.result.code, 'project_routed_elsewhere');

    const missingCapability = await requestSnapshot(socket, authorityId, {
      requestId: 'phase7b1-5813b-missing-capability',
      mutateRequest: (request) => ({ ...request, requiredCapability: 'missing-capability-v1' }),
    });
    assert.equal(missingCapability.result.code, 'capability_unsupported');

    const incompatible = await requestSnapshot(socket, authorityId, {
      requestId: 'phase7b1-5813b-incompatible-protocol',
      mutateRequest: (request) => ({ ...request, supportedProtocol: { min: 99, max: 99 } }),
    });
    assert.equal(incompatible.result.code, 'protocol_incompatible');

    const unauthorized = await requestSnapshot(socket, authorityId, {
      requestId: 'phase7b1-5813b-unauthorized',
      relayAuthenticated: false,
    });
    assert.equal(unauthorized.result.code, 'authentication_failed');

    configModule.mutateConfig((config) => {
      for (let index = 0; index < 501; index += 1) {
        config.projects[`phase7b1-oversized-${String(index).padStart(3, '0')}`] = {
          path: `${FIXTURE_ROOT}/oversized`,
          display_name: `Oversized ${index}`,
          status: 'active',
          source: 'phase7b1-5813b-oversized',
        };
      }
    });
    const oversized = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-oversized' });
    assert.equal(oversized.result.code, 'snapshot_incomplete');
    configModule.mutateConfig((config) => {
      for (const slug of Object.keys(config.projects || {})) {
        if (slug.startsWith('phase7b1-oversized-')) delete config.projects[slug];
      }
    });

    const recovered = await requestSnapshot(socket, authorityId, { requestId: 'phase7b1-5813b-recovered' });
    assert.equal(apply(recovered).status, 'completed');
    const publicState = store.publicState();
    const serialized = readFileSync(cachePath, 'utf8');
    assertProjectionSafe(serialized);
    assert.equal(publicState.authoritative, false);
    assert.equal(publicState.projects.some((project) => project.slug === 'phase7b1-fixture-a'), true);

    writeEvidence('authenticated-round-trip.json', {
      status: 'pass',
      productionServiceIdentity: {
        authorityNodeId: authorityId,
        connectionGeneration: first.connectionGeneration,
        capability: first.capability,
        protocol: first.protocol,
      },
      firstSnapshot: {
        projectCount: first.projectCount,
        projectionGeneration: first.projectionGeneration,
        fixtures: fixtures.map((project) => ({
          projectId: project.projectId,
          registrationId: project.registrationId,
          registrationRevision: project.registrationRevision,
          commandBindingRevision: project.commandBindingRevision,
          slug: project.slug,
          canonicalPath: project.canonicalPath,
        })),
      },
      newerProjectionGeneration: newer.projectionGeneration,
      recoveredProjectionGeneration: recovered.projectionGeneration,
      controllerProjectionDigest: sha256(serialized),
      authoritative: publicState.authoritative,
      partialPreserved: afterPartial.projects.length === beforePartial.projects.length,
      staleRejected: staleApply.code,
      tombstoneProduced: true,
      recreationRotatedRegistration: true,
      duplicateDisplayNamesUseOpaqueIds: true,
      closedFailures: {
        wrongAuthority: wrongAuthority.result.code,
        missingCapability: missingCapability.result.code,
        incompatibleProtocol: incompatible.result.code,
        unauthorized: unauthorized.result.code,
        oversized: oversized.result.code,
      },
      forbiddenProjectionAuthorityAbsent: true,
      authenticatedRelayHeader: true,
    });
    stageOneComplete = true;
    writeEvidence('stage-one-ready.json', { status: 'pass', authorityNodeId: authorityId });
  };

  const runReconnect = async (socket, identify) => {
    if (!activeAuthorityId) activeAuthorityId = identify.nodeId;
    assert.equal(identify.nodeId, activeAuthorityId);
    const response = await requestSnapshot(socket, activeAuthorityId, {
      requestId: 'phase7b1-5813b-after-restart',
    });
    const applied = apply(response);
    assert.equal(applied.status, 'completed');
    const serialized = readFileSync(cachePath, 'utf8');
    assertProjectionSafe(serialized);
    writeEvidence('restart-round-trip.json', {
      status: 'pass',
      authorityNodeId: response.authorityNodeId,
      projectionGeneration: response.projectionGeneration,
      connectionGeneration: response.connectionGeneration,
      controllerProjectionDigest: sha256(serialized),
      restartCredentialFingerprint: sha256(restartCredential),
      authenticated: response.result.status === 'completed',
      duplicateProjectionCount: store.publicState().projects.filter(
        (project) => project.slug === 'phase7b1-fixture-a',
      ).length,
    });
  };

  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: RELAY_PORT,
    verifyClient: ({ req }, done) => {
      done(req.headers.authorization === `Bearer ${relayKey}`, 401, 'Unauthorized');
    },
  });

  server.on('connection', (socket) => {
    connectionIndex += 1;
    let identified = false;
    socket.on('message', async (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'project:snapshot:response') {
        const requestId = message.response?.requestId || message.requestId;
        const waiter = pending.get(requestId);
        if (waiter) {
          pending.delete(requestId);
          waiter.resolve(message.response);
        }
        return;
      }
      if (message.type !== 'identify' || identified) return;
      identified = true;
      try {
        if (reconnectOnly) await runReconnect(socket, message);
        else if (connectionIndex === 1) await runFirstConnection(socket, message);
        else await runReconnect(socket, message);
      } catch (error) {
        writeEvidence('controller-error.json', {
          status: 'fail',
          message: error.message,
          stack: error.stack,
        });
        process.exitCode = 1;
      }
    });
    socket.on('close', () => {
      if (!stageOneComplete || !activeAuthorityId) return;
      store.markUnavailable(activeAuthorityId, 'node_offline', { retryable: true });
      const state = store.publicState();
      writeEvidence('offline.json', {
        status: 'pass',
        authorityNodeId: activeAuthorityId,
        code: state.authorities[0].lastResult.code,
        freshness: state.authorities[0].freshness,
        projectsPreserved: state.projects.length > 0,
        fallbackAttempted: false,
        fallbackNodeId: null,
      });
    });
  });
  writeEvidence('controller-ready.json', {
    status: 'pass',
    port: RELAY_PORT,
    runtime: process.execPath,
    installedVersionRoot: VERSION_ROOT,
    reconnectOnly,
  });
}

function markOffline() {
  const authorityNodeId = readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim();
  const cachePath = `${ROOT}/live/controller-project-projections-v1.json`;
  const store = new snapshotModule.ProjectProjectionStore({ filePath: cachePath });
  assert.equal(store.markUnavailable(authorityNodeId, 'node_offline', { retryable: true }), true);
  const state = store.publicState();
  writeEvidence('offline.json', {
    status: 'pass',
    authorityNodeId,
    code: state.authorities[0].lastResult.code,
    freshness: state.authorities[0].freshness,
    projectsPreserved: state.projects.length > 0,
    fallbackAttempted: false,
    fallbackNodeId: null,
  });
  process.stdout.write(`${JSON.stringify({ status: 'offline-marked' })}\n`);
}

async function auditSecrets() {
  await vaultKeyModule.primeMasterPasswordCache();
  const secrets = [
    vaultModule.getSecret('sivants-api-key'),
    vaultModule.getSecret('phase7b1-5813b-credential'),
  ].filter((value) => typeof value === 'string' && value);
  assert.equal(secrets.length, 2);
  const hits = [];
  const check = (label, content) => {
    const value = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    if (secrets.some((secret) => value.includes(Buffer.from(secret)))) hits.push(label);
  };
  const walk = (root) => {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = `${root}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        try {
          if (statSync(path).size <= 10 * 1024 * 1024) check(path, readFileSync(path));
        } catch {
          // Root-owned files are covered by the root-provided journal stream.
        }
      }
    }
  };
  for (const path of ['/var/lib/orbit-node/.orbit', `${ROOT}/live`, '/var/log/orbit']) walk(path);
  for (const entry of readdirSync('/proc', { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    for (const name of ['cmdline', 'environ']) {
      try { check(`/proc/${entry.name}/${name}`, readFileSync(`/proc/${entry.name}/${name}`)); } catch {}
    }
  }
  let journal = '';
  for await (const chunk of process.stdin) journal += chunk;
  check('service-journal', journal);
  const evidence = {
    status: hits.length ? 'fail' : 'pass',
    plaintextFound: hits.length > 0,
    hits,
    secretFingerprints: secrets.map(sha256),
    plaintextVaultKeyAbsent: !existsSync(`${STATE_ROOT}/vault-key`),
    scopes: ['arguments', 'environment', 'journal', 'node-state', 'controller-cache', 'logs'],
  };
  writeEvidence('secret-audit.json', evidence);
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
  if (hits.length) process.exitCode = 2;
}

const mode = process.argv[2];
if (mode === 'prepare') await prepare();
else if (mode === 'controller') await controller();
else if (mode === 'controller-reconnect') await controller({ reconnectOnly: true });
else if (mode === 'mark-offline') markOffline();
else if (mode === 'audit') await auditSecrets();
else throw new Error('prepare, controller, controller-reconnect, mark-offline, or audit mode required');
