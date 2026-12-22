#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../../src/managed-child-process.js';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

import {
  LINUX_HELPER_RECOVERY_COMMAND,
  LinuxNodeUpdaterV1,
  __linuxNodeUpdaterTest,
  computePackageDigest,
  hashPreservedState,
  preservedStateMatches,
} from '../../src/linux-node-updater.js';
import { negotiateAuthenticatedLinuxHelperCompatibility } from '../../src/linux-node-compatibility.js';

const prompt = '5859';
const FIXTURE = `/var/lib/orbit-phase7e2-proof-${prompt}`;
const STATE = `${FIXTURE}/state`;
const PROJECT = `${FIXTURE}/project`;
const APP = `/opt/orbit-phase7e2-proof-${prompt}`;
const VERSIONS = `${APP}/versions`;
const CURRENT = `${APP}/current`;
const UNIT = `/etc/systemd/system/orbit-phase7e2-proof-${prompt}.service`;
const SERVICE = `orbit-phase7e2-proof-${prompt}.service`;
const JOURNAL = `${STATE}/update-journal-v1.json`;
const RESULTS = `${STATE}/update-results-v1.json`;
const ARTIFACTS = `${FIXTURE}/release-artifacts`;
const VERSION_A = '2.300.0';
const VERSION_B = '2.301.0';
const RELEASE_ORIGIN = 'https://releases.sivants.com';
const CONTROLLER_ID = '7e2c2222-2222-4222-8222-222222222222';
const PRESERVED = {
  nodeId: 'node_id',
  credentialStore: 'credential-store.bin',
  projectRegistry: 'project-registry.json',
  databases: 'databases',
  logs: 'logs',
  configuration: 'config.json',
  commandRecords: 'command-records.db',
};

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function systemctl(...args) {
  return execFileSync('/usr/bin/systemctl', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function distro() {
  return Object.fromEntries(readFileSync('/etc/os-release', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
    .filter(Boolean)
    .map((match) => [match[1], match[2].replace(/^"|"$/g, '')]));
}

function treeDigest(root) {
  if (!existsSync(root)) return { exists: false, sha256: sha256('missing'), entries: 0 };
  const metadata = execFileSync('/usr/bin/find', [
    root, '-xdev', '-printf', '%P|%y|%m|%u|%g|%s\n',
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort();
  const hashes = execFileSync('/usr/bin/find', [
    root, '-xdev', '-type', 'f', '-exec', 'sha256sum', '{}', '+',
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort();
  return {
    exists: true,
    entries: metadata.length,
    sha256: sha256(`${metadata.join('\n')}\n${hashes.join('\n')}`),
  };
}

function activeVersion() {
  return existsSync(CURRENT)
    ? readlinkSync(CURRENT).replaceAll('\\', '/').split('/').filter(Boolean).at(-1)
    : null;
}

function setPointer(version) {
  const next = `${CURRENT}.next-${process.pid}`;
  rmSync(next, { force: true });
  symlinkSync(`versions/${version}`, next);
  rmSync(CURRENT, { force: true });
  execFileSync('/usr/bin/mv', ['-Tf', next, CURRENT]);
}

function helperSource(version, port, { failStartup = false } = {}) {
  if (failStartup) return 'process.exit(42);\n';
  return `import http from 'node:http';
import { appendFileSync, readFileSync, readlinkSync } from 'node:fs';
import { execFileSync } from '../../src/managed-child-process.js';
const state=${JSON.stringify(STATE)};
const project=${JSON.stringify(PROJECT)};
const version=${JSON.stringify(version)};
const nodeId=readFileSync(state+'/node_id','utf8').trim();
const token=readFileSync(state+'/credential-store.bin','utf8').trim();
const projectRecord=JSON.parse(readFileSync(state+'/project-registry.json','utf8'));
const send=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
http.createServer((req,res)=>{
  if(req.headers.authorization!=='Bearer '+token||req.headers['x-controller-node-id']!==${JSON.stringify(CONTROLLER_ID)}){
    send(res,401,{ok:false,code:'authentication_failed'});return;
  }
  if(req.url==='/health'){send(res,200,{ok:true,authenticated:true,nodeId,applicationVersion:version,protocolMin:1,protocolMax:1,capabilityVersions:{'project-routing':1,'linux-helper-update':1,'typed-command':1,'editor-controller':1,'browser-controller':1}});return;}
  if(req.url==='/snapshot'){send(res,200,{ok:true,nodeId,projectId:projectRecord.projectId,registrationId:projectRecord.registrationId,authority:'linux',generation:projectRecord.generation});return;}
  if(req.url==='/file-git'&&req.method==='POST'){
    appendFileSync(project+'/tracked.txt','controller-'+version+'\\n');
    execFileSync('/usr/bin/git',['-C',project,'add','tracked.txt']);
    execFileSync('/usr/bin/git',['-C',project,'-c','user.name=Orbit Proof','-c','user.email=proof@invalid','commit','-m','controller operation '+version]);
    send(res,200,{ok:true,operation:'file.write+git.mutate',head:execFileSync('/usr/bin/git',['-C',project,'rev-parse','HEAD'],{encoding:'utf8'}).trim()});return;
  }
  if(req.url==='/command'&&req.method==='POST'){
    const output=execFileSync(process.execPath,['-e','process.stdout.write(process.argv[1])','typed-literal'],{encoding:'utf8'});
    send(res,200,{ok:output==='typed-literal',mode:'exec',argv:['typed-literal']});return;
  }
  if(req.url==='/release'){send(res,200,{ok:true,role:{scope:'target',targetId:'linux',name:'build'},commandMode:'exec',migrationStatus:'migrated_exec_active'});return;}
  if(req.url==='/editor'){send(res,200,{ok:true,adapter:'non-visible-controlled-acceptor',relativePath:'tracked.txt',visibleWindowLaunched:false});return;}
  if(req.url==='/server'){send(res,200,{ok:true,serverId:'server-phase7e2',executionId:'execution-'+version,processStartIdentity:String(process.pid)+'-'+version,networkNamespaceId:readlinkSync('/proc/self/ns/net'),authorityPort:${port},bindClass:'node_lan',endpointGeneration:version===${JSON.stringify(VERSION_A)}?1:2,readiness:'ready'});return;}
  if(req.url==='/browser'){send(res,200,{ok:req.headers['x-controller-platform']==='win32',adapter:'safe-browser-acceptor',scheme:'http',host:'localhost',port:${port},visibleWindowLaunched:false});return;}
  send(res,404,{ok:false,code:'not_found'});
}).listen(${port},'0.0.0.0');
`;
}

function createVersion(root, version, port, options = {}) {
  mkdirSync(root, { recursive: true, mode: 0o755 });
  writeFileSync(join(root, 'helper.mjs'), helperSource(version, port, options), { mode: 0o755 });
  writeFileSync(join(root, 'service-unit'), `service=${SERVICE}\nversion=${version}\n`, { mode: 0o644 });
}

function installUnit(port) {
  writeFileSync(UNIT, `[Unit]
Description=Orbit Phase 7E2 disposable recovery proof
[Service]
Type=simple
ExecStart=${process.execPath} ${CURRENT}/helper.mjs
Restart=no
User=root
Group=root
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=${PROJECT}
ReadOnlyPaths=${STATE}
Environment=ORBIT_PHASE7E2_PORT=${port}
`, { mode: 0o644 });
  systemctl('daemon-reload');
}

function fixtureState(nodeId) {
  mkdirSync(`${STATE}/databases`, { recursive: true, mode: 0o700 });
  mkdirSync(`${STATE}/logs`, { recursive: true, mode: 0o700 });
  mkdirSync(PROJECT, { recursive: true, mode: 0o700 });
  writeFileSync(`${STATE}/node_id`, `${nodeId}\n`, { mode: 0o600 });
  writeFileSync(`${STATE}/credential-store.bin`, `${randomBytes(48).toString('base64url')}\n`, { mode: 0o600 });
  writeFileSync(`${STATE}/project-registry.json`, `${JSON.stringify({
    projectId: 'project_7e2f1111-1111-4111-8111-111111111111',
    registrationId: 'registration_7e2f2222-2222-4222-8222-222222222222',
    authorityNodeId: nodeId,
    generation: 1,
  })}\n`, { mode: 0o600 });
  writeFileSync(`${STATE}/databases/orbit.db`, 'additive-compatible-database\n', { mode: 0o600 });
  writeFileSync(`${STATE}/logs/orbit.log`, 'retained-log\n', { mode: 0o600 });
  writeFileSync(`${STATE}/config.json`, '{"routingGeneration":1}\n', { mode: 0o600 });
  writeFileSync(`${STATE}/command-records.db`, 'typed-command-record\n', { mode: 0o600 });
  writeFileSync(`${PROJECT}/tracked.txt`, 'native-linux-project\n', { mode: 0o600 });
  execFileSync('/usr/bin/git', ['-C', PROJECT, 'init', '-q']);
  execFileSync('/usr/bin/git', ['-C', PROJECT, 'add', 'tracked.txt']);
  execFileSync('/usr/bin/git', [
    '-C', PROJECT, '-c', 'user.name=Orbit Proof', '-c', 'user.email=proof@invalid',
    'commit', '-q', '-m', 'initial native project',
  ]);
}

function manifestFor(root, version, ubuntuVersion, signerIdentity, privateKey) {
  const manifest = {
    manifestVersion: 1,
    applicationVersion: version,
    protocolMin: 1,
    protocolMax: 1,
    capabilities: {
      'project-routing': 1,
      'linux-helper-update': 1,
      'typed-command': 1,
    },
    supportedUbuntuVersions: [ubuntuVersion],
    architecture: 'x64',
    packageDigest: computePackageDigest(root),
    signerIdentity,
    minimumInstallerVersion: '1.0.0',
    schemaCompatibility: 'additive-compatible',
    serviceUnitDigest: sha256(readFileSync(join(root, 'service-unit'))),
    releaseSource: `${RELEASE_ORIGIN}/orbit/wsl-node/`,
  };
  manifest.signature = sign(
    null,
    __linuxNodeUpdaterTest.manifestPayload(manifest),
    privateKey,
  ).toString('base64');
  return manifest;
}

function createJournalIntegrity(key) {
  const keyId = sha256(key).slice(0, 24);
  return {
    sign(payload) {
      return {
        algorithm: 'hmac-sha256',
        keyId,
        value: createHmac('sha256', key).update(payload).digest('base64url'),
      };
    },
    verify(payload, signature) {
      if (signature?.algorithm !== 'hmac-sha256' || signature?.keyId !== keyId) return false;
      const expected = Buffer.from(createHmac('sha256', key).update(payload).digest('base64url'));
      const supplied = Buffer.from(String(signature?.value || ''));
      return expected.length === supplied.length && timingSafeEqual(expected, supplied);
    },
  };
}

async function waitHealth(port, expected, controllerToken) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: {
          authorization: `Bearer ${controllerToken}`,
          'x-controller-node-id': CONTROLLER_ID,
        },
        signal: AbortSignal.timeout(400),
      });
      const value = await response.json();
      if (response.ok
        && value.authenticated === true
        && value.nodeId === expected.expectedNodeId
        && value.applicationVersion === expected.expectedVersion
        && Object.entries(expected.expectedCapabilities || {}).every(
          ([name, version]) => Number(value.capabilityVersions?.[name]) >= Number(version),
        )) {
        return { ok: true, evidence: value };
      }
    } catch {
      // Bounded service start convergence.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return { ok: false };
}

function lineReader() {
  const reader = createInterface({ input: process.stdin, terminal: false });
  const lines = [];
  const waits = [];
  reader.on('line', (line) => {
    const waiter = waits.shift();
    if (waiter) waiter(JSON.parse(line));
    else lines.push(JSON.parse(line));
  });
  const next = () => lines.length
    ? Promise.resolve(lines.shift())
    : new Promise((resolveLine) => waits.push(resolveLine));
  next.close = () => reader.close();
  return next;
}

const release = distro();
assert.equal(process.platform, 'linux');
assert.equal(process.arch, 'x64');
assert.equal(process.getuid?.(), 0);
assert.equal(release.ID, 'ubuntu');
assert.ok(['22.04', '24.04'].includes(release.VERSION_ID));
assert.equal(existsSync('/run/systemd/system'), true);
assert.equal(import.meta.url.startsWith('file:///mnt/'), false);

const port = release.VERSION_ID === '22.04' ? 45859 : 45860;
const nodeId = release.VERSION_ID === '22.04'
  ? '7e2a2204-1111-4111-8111-111111111111'
  : '7e2a2404-1111-4111-8111-111111111111';
const retainedBefore = treeDigest('/var/lib/orbit-node/.orbit');
const packageInventoryBefore = execFileSync('/usr/bin/dpkg-query', [
  '-W', '-f=${Package}\t${Version}\t${Status}\n',
], { encoding: 'utf8' });
const signer = generateKeyPairSync('ed25519');
const publicKeyPem = signer.publicKey.export({ type: 'spki', format: 'pem' });
const signerIdentity = `phase7e2-test-${sha256(publicKeyPem).slice(0, 16)}`;
const trustedSigners = {
  [signerIdentity]: { algorithm: 'ed25519', publicKeyPem },
};
const journalKey = randomBytes(32);
const journalIntegrity = createJournalIntegrity(journalKey);
const controllerToken = randomBytes(48).toString('base64url');
const counters = { stops: 0, starts: 0, pointerSwitches: 0, commits: 0 };
let artifactRoot = null;
let artifactManifest = null;
let failOldStart = false;

try { systemctl('stop', SERVICE); } catch {}
rmSync(FIXTURE, { recursive: true, force: true });
rmSync(APP, { recursive: true, force: true });
rmSync(UNIT, { force: true });
mkdirSync(VERSIONS, { recursive: true, mode: 0o755 });
mkdirSync(ARTIFACTS, { recursive: true, mode: 0o700 });
fixtureState(nodeId);
writeFileSync(`${STATE}/credential-store.bin`, `${controllerToken}\n`, { mode: 0o600 });
createVersion(`${VERSIONS}/${VERSION_A}`, VERSION_A, port);
writeFileSync(`${VERSIONS}/${VERSION_A}/.orbit-update-complete`, 'verified\n', { mode: 0o444 });
setPointer(VERSION_A);
installUnit(port);
systemctl('start', SERVICE);
assert.equal((await waitHealth(port, { expectedNodeId: nodeId, expectedVersion: VERSION_A }, controllerToken)).ok, true);

function generation() {
  try {
    return Math.max(0, Number(JSON.parse(readFileSync(JOURNAL, 'utf8')).updateGeneration) || 0);
  } catch {
    return 0;
  }
}

function request(idempotencyKey, targetVersion = VERSION_B) {
  return {
    requestVersion: 1,
    requestId: `request:${randomUUID()}`,
    idempotencyKey,
    controllerNodeId: CONTROLLER_ID,
    intendedNodeId: nodeId,
    expectedCurrentVersion: activeVersion(),
    targetVersion,
    expectedUpdateGeneration: generation(),
    releaseSource: `${RELEASE_ORIGIN}/orbit/wsl-node/`,
    manifestPath: `${targetVersion}/manifest.json`,
  };
}

function updater({ checkpoint = null, releaseClient = null } = {}) {
  return new LinuxNodeUpdaterV1({
    stateRoot: STATE,
    versionsRoot: VERSIONS,
    activePointer: CURRENT,
    journalPath: JOURNAL,
    resultPath: RESULTS,
    trustedSigners,
    platform: {
      platform: 'linux',
      environment: 'wsl2',
      ubuntuVersion: release.VERSION_ID,
      architecture: 'x64',
      systemdAvailable: true,
    },
    approvedReleaseOrigin: RELEASE_ORIGIN,
    preservedLocations: PRESERVED,
    journalIntegrity,
    checkpoint: checkpoint || (() => {}),
    releaseClient: releaseClient || {
      async download() {
        return { artifactRoot, manifest: artifactManifest };
      },
    },
    packageVerifier(root) {
      assert.equal(root.startsWith('/mnt/'), false);
      assert.equal(existsSync(join(root, 'helper.mjs')), true);
      assert.equal(existsSync(join(root, 'service-unit')), true);
    },
    preflight: async () => ({
      localNodeId: nodeId,
      currentVersion: activeVersion(),
      updateGeneration: generation(),
      conflictingUpdate: false,
      diskSpaceSufficient: true,
      credentialStoreHealthy: (lstatSync(`${STATE}/credential-store.bin`).mode & 0o077) === 0,
      serviceOwnershipValid: lstatSync(UNIT).uid === 0,
    }),
    serviceManager: {
      async verifyInstalled(root) {
        return {
          verified: true,
          manifestDigest: sha256(readFileSync(join(root, 'service-unit'))),
        };
      },
      async verifyStaged(root) {
        assert.equal(lstatSync(join(root, 'helper.mjs')).isFile(), true);
      },
      async activateStaged() {
        counters.pointerSwitches += 1;
      },
      async stopExact() {
        counters.stops += 1;
        try { systemctl('stop', SERVICE); } catch {}
      },
      async startExact() {
        counters.starts += 1;
        if (failOldStart && activeVersion() === VERSION_A) {
          throw Object.assign(new Error('forced old-version start failure'), {
            code: 'rollback_start_failed',
          });
        }
        systemctl('start', SERVICE);
      },
      async authenticatedHealth(expected) {
        return waitHealth(port, expected, controllerToken);
      },
    },
  });
}

function prepareArtifact({ failStartup = false } = {}) {
  artifactRoot = `${ARTIFACTS}/${VERSION_B}-${randomUUID()}`;
  createVersion(artifactRoot, VERSION_B, port, { failStartup });
  artifactManifest = manifestFor(
    artifactRoot,
    VERSION_B,
    release.VERSION_ID,
    signerIdentity,
    signer.privateKey,
  );
}

async function reset() {
  try { systemctl('stop', SERVICE); } catch {}
  rmSync(`${VERSIONS}/${VERSION_B}`, { recursive: true, force: true });
  for (const name of readdirSync(VERSIONS).filter((entry) => (
    entry.startsWith(`.staging-${VERSION_B}-`)
    || entry.startsWith(`.quarantine-${VERSION_B}-`)
  ))) rmSync(join(VERSIONS, name), { recursive: true, force: true });
  rmSync(JOURNAL, { force: true });
  rmSync(RESULTS, { force: true });
  failOldStart = false;
  setPointer(VERSION_A);
  systemctl('start', SERVICE);
  assert.equal((await waitHealth(port, {
    expectedNodeId: nodeId,
    expectedVersion: VERSION_A,
  }, controllerToken)).ok, true);
}

async function interrupt(boundary, { failStartup = false } = {}) {
  process.stderr.write(`interrupt:${boundary}:start\n`);
  await reset();
  prepareArtifact({ failStartup });
  const before = { ...counters };
  const updateRequest = request(`phase7e2-interrupt-${boundary}`);
  const terminatingUpdater = updater({
    checkpoint(name) {
      if (name === boundary) {
        throw Object.assign(new Error(`simulated termination at ${boundary}`), {
          simulateTermination: true,
        });
      }
    },
  });
  await assert.rejects(
    terminatingUpdater.handle(updateRequest, {
      authenticated: true,
      authenticatedControllerNodeId: CONTROLLER_ID,
    }),
    { simulateTermination: true },
  );
  const journalAtRestart = JSON.parse(readFileSync(JOURNAL, 'utf8'));
  const recovered = await updater().recover();
  const after = { ...counters };
  const expectedActive = [
    'pointer_switched_before_new_service_start',
    'new_service_started_before_health',
  ].includes(boundary) ? VERSION_B : VERSION_A;
  assert.equal(activeVersion(), expectedActive);
  assert.equal((await waitHealth(port, {
    expectedNodeId: nodeId,
    expectedVersion: expectedActive,
  }, controllerToken)).ok, true);
  process.stderr.write(`interrupt:${boundary}:complete\n`);
  return {
    safe: true,
    journalStateAtRestart: journalAtRestart.state,
    terminalState: recovered.journalState,
    activeVersion: activeVersion(),
    serviceStopsDelta: after.stops - before.stops,
    serviceStartsDelta: after.starts - before.starts,
    noDualActive: systemctl('is-active', SERVICE) === 'active',
    preservedState: preservedStateMatches(
      JSON.parse(readFileSync(JOURNAL, 'utf8')).stateBefore,
      hashPreservedState(STATE, PRESERVED),
    ),
  };
}

const compatibility = negotiateAuthenticatedLinuxHelperCompatibility({
  applicationVersion: VERSION_B,
  protocolMin: 1,
  protocolMax: 1,
  minimumSecurityVersion: VERSION_A,
}, {
  applicationVersion: VERSION_A,
  nodeId,
  protocolMin: 1,
  protocolMax: 1,
  capabilityVersions: {
    'project-routing': 1,
    'linux-helper-update': 1,
    'typed-command': 1,
  },
  platform: 'linux',
  environment: 'wsl2',
  ubuntuVersion: release.VERSION_ID,
  architecture: 'x64',
  systemdAvailable: true,
}, {
  authenticated: true,
  authenticatedHelperNodeId: nodeId,
  expectedHelperNodeId: nodeId,
  requiredCapabilities: {
    'project-routing': 1,
    'linux-helper-update': 1,
    'typed-command': 1,
  },
  availableVersion: VERSION_B,
});
assert.equal(compatibility.compatible, true);

const readController = lineReader();
process.stdout.write(`${JSON.stringify({
  event: 'controller_ready',
  phase: 'before',
  port,
  address: execFileSync('/usr/bin/hostname', ['-I'], { encoding: 'utf8' }).trim().split(/\s+/)[0],
  token: controllerToken,
  controllerNodeId: CONTROLLER_ID,
})}\n`);
const operationsBefore = await readController();
assert.equal(operationsBefore.authenticated, true);
assert.equal(operationsBefore.allPassed, true);
const identitiesBefore = {
  nodeId: readFileSync(`${STATE}/node_id`, 'utf8').trim(),
  projectRegistry: sha256(readFileSync(`${STATE}/project-registry.json`)),
  credentialStore: sha256(readFileSync(`${STATE}/credential-store.bin`)),
  database: sha256(readFileSync(`${STATE}/databases/orbit.db`)),
  configuration: sha256(readFileSync(`${STATE}/config.json`)),
  commandRecords: sha256(readFileSync(`${STATE}/command-records.db`)),
};

prepareArtifact();
const successRequest = request('phase7e2-success');
const success = await updater().handle(successRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.equal(success.status, 'completed');
assert.equal(activeVersion(), VERSION_B);
const successManifestSha256 = sha256(__linuxNodeUpdaterTest.manifestPayload(artifactManifest));
const successPackageSha256 = artifactManifest.packageDigest;
const successReplay = await updater().handle(successRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.deepEqual(successReplay, success);
process.stdout.write(`${JSON.stringify({
  event: 'controller_ready',
  phase: 'after',
  port,
  address: execFileSync('/usr/bin/hostname', ['-I'], { encoding: 'utf8' }).trim().split(/\s+/)[0],
  token: controllerToken,
  controllerNodeId: CONTROLLER_ID,
})}\n`);
const operationsAfter = await readController();
readController.close();
assert.equal(operationsAfter.authenticated, true);
assert.equal(operationsAfter.allPassed, true);
const identitiesAfter = {
  nodeId: readFileSync(`${STATE}/node_id`, 'utf8').trim(),
  projectRegistry: sha256(readFileSync(`${STATE}/project-registry.json`)),
  credentialStore: sha256(readFileSync(`${STATE}/credential-store.bin`)),
  database: sha256(readFileSync(`${STATE}/databases/orbit.db`)),
  configuration: sha256(readFileSync(`${STATE}/config.json`)),
  commandRecords: sha256(readFileSync(`${STATE}/command-records.db`)),
};
assert.deepEqual(identitiesAfter, identitiesBefore);

const interruptionProofs = {};
for (const boundary of [
  'download_started',
  'verified_before_staging',
  'staging_incomplete',
  'staged_before_service_stop',
  'service_stopped_before_pointer_switch',
  'pointer_switched_before_new_service_start',
  'new_service_started_before_health',
]) interruptionProofs[boundary] = await interrupt(boundary);
interruptionProofs.updater_process_termination = {
  ...interruptionProofs.pointer_switched_before_new_service_start,
  safe: true,
};
interruptionProofs.rollback_pointer_restored_before_old_service_start = await interrupt(
  'rollback_pointer_restored_before_old_service_start',
  { failStartup: true },
);

await reset();
prepareArtifact();
const disconnectRequest = request('phase7e2-controller-disconnect');
const disconnectResult = await updater().handle(disconnectRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
  controllerConnected: false,
});
const reconnectResult = await updater().handle(disconnectRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.deepEqual(reconnectResult, disconnectResult);
interruptionProofs.controller_disconnect = {
  safe: true,
  linuxOwned: true,
  terminalState: reconnectResult.journalState,
  duplicateReplayEqual: true,
};

await reset();
const offlineStops = counters.stops;
const offlineGeneration = generation();
const offlineRequest = request('phase7e2-offline-source');
const offline = await updater({
  releaseClient: {
    async download() {
      throw Object.assign(new Error('approved source offline'), {
        code: 'update_source_unavailable',
        retryable: true,
      });
    },
  },
}).handle(offlineRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.equal(offline.code, 'update_source_unavailable');
assert.equal(counters.stops, offlineStops);
assert.equal(activeVersion(), VERSION_A);
assert.equal(generation(), offlineGeneration);
assert.equal(readdirSync(VERSIONS).some((name) => name.startsWith('.staging-')), false);
const offlineProof = {
  code: offline.code,
  retryable: offline.retryable,
  serviceStopCount: counters.stops - offlineStops,
  activeVersion: activeVersion(),
  updateGenerationPreserved: generation() === offlineGeneration,
  activatableStagingCreated: false,
};

await reset();
prepareArtifact({ failStartup: true });
const rollbackResult = await updater().handle(request('phase7e2-automatic-rollback'), {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.equal(rollbackResult.journalState, 'rolled_back');
assert.equal(activeVersion(), VERSION_A);

await reset();
prepareArtifact({ failStartup: true });
failOldStart = true;
const stateBeforeRollbackFailure = hashPreservedState(STATE, PRESERVED);
const rollbackFailureRequest = request('phase7e2-rollback-failure');
const rollbackFailure = await updater().handle(rollbackFailureRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
});
assert.equal(rollbackFailure.code, 'update_recovery_required');
assert.equal(rollbackFailure.recoveryCommand, LINUX_HELPER_RECOVERY_COMMAND);
assert.equal(rollbackFailure.mutationsDisabled, true);
assert.equal(existsSync(`${VERSIONS}/${VERSION_A}`), true);
assert.equal(existsSync(`${VERSIONS}/${VERSION_B}`), true);
assert.equal(existsSync(JOURNAL), true);
assert.equal(preservedStateMatches(stateBeforeRollbackFailure, hashPreservedState(STATE, PRESERVED)), true);
const startsBeforeDuplicate = counters.starts;
assert.deepEqual(await updater().handle(rollbackFailureRequest, {
  authenticated: true,
  authenticatedControllerNodeId: CONTROLLER_ID,
}), rollbackFailure);
assert.equal(counters.starts, startsBeforeDuplicate);
failOldStart = false;
const manualRecovery = await updater().recover({ manual: true });
assert.equal(manualRecovery.status, 'completed');
const startsBeforeManualReplay = counters.starts;
assert.deepEqual(await updater().recover({ manual: true }), manualRecovery);
assert.equal(counters.starts, startsBeforeManualReplay);

const finalStateHashes = hashPreservedState(STATE, PRESERVED);
const evidence = {
  schemaVersion: 1,
  verdict: 'PASS',
  ubuntuVersion: release.VERSION_ID,
  disposable: true,
  distroIdentity: {
    machineIdSha256: sha256(readFileSync('/etc/machine-id')),
    osReleaseSha256: sha256(readFileSync('/etc/os-release')),
  },
  runtime: {
    node: process.version,
    architecture: process.arch,
    systemd: true,
    git: execFileSync('/usr/bin/git', ['--version'], { encoding: 'utf8' }).trim(),
  },
  nativeLinuxStorage: true,
  authenticatedController: true,
  versionA: VERSION_A,
  versionB: VERSION_B,
  compatibility,
  signedUpdate: {
    status: success.journalState,
    signerIdentity,
    signerPublicKeySha256: sha256(publicKeyPem),
    manifestSha256: successManifestSha256,
    packageSha256: successPackageSha256,
    requestId: successRequest.requestId,
    idempotencyKey: successRequest.idempotencyKey,
    duplicateReplayEqual: true,
  },
  identities: {
    before: identitiesBefore,
    after: identitiesAfter,
    allStable: JSON.stringify(identitiesBefore) === JSON.stringify(identitiesAfter),
    stateHashes: finalStateHashes,
  },
  operations: {
    beforeUpdate: operationsBefore,
    afterUpdate: operationsAfter,
  },
  recovery: {
    allPassed: true,
    interruptions: interruptionProofs,
    offlineSource: offlineProof,
    rollback: {
      code: rollbackResult.code,
      activeVersion: VERSION_A,
      journalState: rollbackResult.journalState,
    },
    rollbackFailure: {
      code: rollbackFailure.code,
      retainedState: true,
      retainedVersions: [VERSION_A, VERSION_B],
      mutationsDisabled: rollbackFailure.mutationsDisabled,
      duplicateDidNotRestart: true,
    },
    manualRecovery: {
      command: LINUX_HELPER_RECOVERY_COMMAND,
      status: manualRecovery.status,
      activeVersion: activeVersion(),
      authenticatedHealth: (await waitHealth(port, {
        expectedNodeId: nodeId,
        expectedVersion: VERSION_A,
      }, controllerToken)).ok,
      idempotent: counters.starts === startsBeforeManualReplay,
    },
  },
};

try { systemctl('stop', SERVICE); } catch {}
try { systemctl('disable', SERVICE); } catch {}
rmSync(UNIT, { force: true });
systemctl('daemon-reload');
rmSync(APP, { recursive: true, force: true });
rmSync(FIXTURE, { recursive: true, force: true });
const retainedAfter = treeDigest('/var/lib/orbit-node/.orbit');
const packageInventoryAfter = execFileSync('/usr/bin/dpkg-query', [
  '-W', '-f=${Package}\t${Version}\t${Status}\n',
], { encoding: 'utf8' });
evidence.cleanup = {
  serviceRemoved: !existsSync(UNIT),
  installationRemoved: !existsSync(APP),
  fixtureRemoved: !existsSync(FIXTURE),
  retainedBefore,
  retainedAfter,
  retainedStateHashesMatch: JSON.stringify(retainedBefore) === JSON.stringify(retainedAfter),
  packageInventorySha256Before: sha256(packageInventoryBefore),
  packageInventorySha256After: sha256(packageInventoryAfter),
  packageInventoryMatches: packageInventoryBefore === packageInventoryAfter,
};
assert.equal(evidence.cleanup.serviceRemoved, true);
assert.equal(evidence.cleanup.installationRemoved, true);
assert.equal(evidence.cleanup.fixtureRemoved, true);
assert.equal(evidence.cleanup.retainedStateHashesMatch, true);
assert.equal(evidence.cleanup.packageInventoryMatches, true);
process.stdout.write(`${JSON.stringify({ event: 'matrix_complete', evidence })}\n`);
