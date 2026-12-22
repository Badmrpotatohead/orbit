#!/usr/bin/env node
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../../src/managed-child-process.js';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const STATE_ROOT = '/var/lib/orbit-node/.orbit';
const APP_ROOT = '/opt/orbit-node';
const VERSIONS_ROOT = `${APP_ROOT}/versions`;
const ACTIVE_POINTER = `${APP_ROOT}/current`;
const JOURNAL_PATH = `${STATE_ROOT}/update-journal-v1.json`;
const RESULTS_PATH = `${STATE_ROOT}/update-results-v1.json`;
const INBOX_ROOT = `${STATE_ROOT}/update-inbox`;
const TRUST_PATH = '/etc/orbit-node/trusted-release-signers.json';
const RELEASE_TOKEN_PATH = '/etc/orbit-node/release-source-token';
const JOURNAL_KEY_PATH = '/etc/orbit-node/update-journal.key';
const SERVICE = 'orbit-node.service';
const APP_SOURCE_ROOT = process.env.ORBIT_NODE_APP_ROOT || resolve(new URL('../../', import.meta.url).pathname);
const updaterModule = await import(pathToFileURL(join(APP_SOURCE_ROOT, 'src/linux-node-updater.js')).href);

function atomicJson(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(temporary, path);
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function journalIntegrity() {
  const key = readFileSync(JOURNAL_KEY_PATH);
  const keyId = createHash('sha256').update(key).digest('hex').slice(0, 24);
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

function osRelease() {
  return Object.fromEntries(readFileSync('/etc/os-release', 'utf8')
    .split(/\r?\n/)
    .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
    .filter(Boolean)
    .map((match) => [match[1], match[2].replace(/^"|"$/g, '')]));
}

function currentVersion() {
  return readJson(`${ACTIVE_POINTER}/manifest.json`, {})?.applicationVersion
    || readJson(`${ACTIVE_POINTER}/app/package.json`, {})?.version
    || null;
}

function updateGeneration() {
  return Math.max(0, Number(readJson(JOURNAL_PATH, {})?.updateGeneration) || 0);
}

function serviceOwned() {
  try {
    const unit = lstatSync(`/etc/systemd/system/${SERVICE}`);
    const pointer = lstatSync(ACTIVE_POINTER);
    const launcher = lstatSync('/usr/bin/orbit-node');
    const unitSource = readFileSync(`/etc/systemd/system/${SERVICE}`, 'utf8');
    return unit.uid === 0
      && launcher.uid === 0
      && (launcher.mode & 0o111) !== 0
      && pointer.isSymbolicLink()
      && unitSource.includes('ExecStart=/usr/bin/orbit-node');
  } catch {
    return false;
  }
}

function credentialStoreHealthy() {
  try {
    const master = lstatSync('/etc/orbit-node/credential-master.key');
    const socket = lstatSync('/run/orbit/credential-broker.sock');
    return master.uid === 0 && (master.mode & 0o777) === 0o400 && socket.isSocket();
  } catch {
    return false;
  }
}

function diskSpaceSufficient() {
  try {
    const output = execFileSync('/usr/bin/stat', ['-f', '-c', '%a %S', VERSIONS_ROOT], {
      encoding: 'utf8',
    }).trim().split(/\s+/).map(Number);
    return output.length === 2 && output[0] * output[1] >= 2 * 1024 * 1024 * 1024;
  } catch {
    return false;
  }
}

function packageVerifier(root) {
  execFileSync('/usr/bin/python3', ['/usr/lib/orbit-node/verify-package.py', root], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

function installOwned(source, target, mode) {
  const temporary = `${target}.next-${process.pid}`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, readFileSync(source), { mode });
  chownSync(temporary, 0, 0);
  renameSync(temporary, target);
}

function writeHealthChallenge() {
  const token = randomBytes(48).toString('base64url');
  const path = `${STATE_ROOT}/update-health-challenge.json`;
  atomicJson(path, { token });
  chownSync(path, lstatSync(STATE_ROOT).uid, lstatSync(STATE_ROOT).gid);
  chmodSync(path, 0o600);
  return token;
}

async function health(expected) {
  const token = writeHealthChallenge();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:4853/api/node/update-health', {
        headers: { 'x-orbit-update-health-token': token },
        signal: AbortSignal.timeout(2_000),
      });
      const value = await response.json();
      const capabilityVersions = value.capabilityVersions || {};
      const requiredCapabilities = expected.expectedCapabilities || {};
      const capabilitiesMatch = Object.entries(requiredCapabilities)
        .every(([name, version]) => Number(capabilityVersions[name]) >= Number(version));
      if (response.ok
        && value.authenticated === true
        && value.nodeId === expected.expectedNodeId
        && value.applicationVersion === expected.expectedVersion
        && (!expected.expectedProtocol
          || (Number(value.protocolMin) <= Number(expected.expectedProtocol.max)
            && Number(value.protocolMax) >= Number(expected.expectedProtocol.min)))
        && capabilitiesMatch) {
        return {
          ok: true,
          evidence: {
            authenticated: true,
            nodeId: value.nodeId,
            applicationVersion: value.applicationVersion,
            protocolMin: value.protocolMin,
            protocolMax: value.protocolMax,
            capabilityVersions: value.capabilityVersions,
          },
        };
      }
    } catch {
      // The exact service has a bounded startup window.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  return { ok: false };
}

async function download(request) {
  const token = readFileSync(RELEASE_TOKEN_PATH, 'utf8').trim();
  if (!token) throw Object.assign(new Error('The authenticated release credential is unavailable.'), {
    code: 'credentials_locked',
  });
  const base = new URL(request.releaseSource);
  const manifestUrl = new URL(request.manifestPath, `${base.toString().replace(/\/?$/, '/')}`);
  const headers = { Authorization: `Bearer ${token}` };
  let manifestResponse;
  try {
    manifestResponse = await fetch(manifestUrl, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw Object.assign(new Error('The approved update source is unavailable.'), {
      code: 'update_source_unavailable',
      retryable: true,
    });
  }
  if (!manifestResponse.ok) throw Object.assign(new Error('The update manifest is unavailable.'), {
    code: 'update_source_unavailable',
    retryable: true,
  });
  const manifest = await manifestResponse.json();
  const artifactUrl = new URL(`orbit-node-${encodeURIComponent(request.targetVersion)}.tar`, base);
  let artifactResponse;
  try {
    artifactResponse = await fetch(artifactUrl, {
      headers,
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw Object.assign(new Error('The approved update source is unavailable.'), {
      code: 'update_source_unavailable',
      retryable: true,
    });
  }
  if (!artifactResponse.ok) throw Object.assign(new Error('The update package is unavailable.'), {
    code: 'update_source_unavailable',
    retryable: true,
  });
  const downloadRoot = `${STATE_ROOT}/update-downloads/${encodeURIComponent(request.idempotencyKey)}`;
  const archive = `${downloadRoot}/artifact.tar`;
  const artifactRoot = `${downloadRoot}/artifact`;
  rmSync(downloadRoot, { recursive: true, force: true });
  mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
  writeFileSync(archive, Buffer.from(await artifactResponse.arrayBuffer()), { mode: 0o600 });
  const entries = execFileSync('/usr/bin/tar', ['-tf', archive], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  if (!entries.length || entries.some((entry) => (
    entry.startsWith('/')
    || entry.includes('\\')
    || entry.split('/').includes('..')
  ))) {
    throw Object.assign(new Error('The update archive contains an unsafe path.'), {
      code: 'update_artifact_invalid',
    });
  }
  execFileSync('/usr/bin/tar', [
    '--extract',
    '--file', archive,
    '--directory', artifactRoot,
    '--no-same-owner',
    '--no-same-permissions',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return { manifest, artifactRoot, downloadRoot };
}

function createUpdater(releaseClient) {
  const trusted = readJson(TRUST_PATH, {})?.signers || {};
  const distro = osRelease();
  return new updaterModule.LinuxNodeUpdaterV1({
    stateRoot: STATE_ROOT,
    versionsRoot: VERSIONS_ROOT,
    activePointer: ACTIVE_POINTER,
    journalPath: JOURNAL_PATH,
    resultPath: RESULTS_PATH,
    trustedSigners: trusted,
    platform: {
      platform: 'linux',
      environment: 'wsl2',
      ubuntuVersion: distro.VERSION_ID,
      architecture: process.arch,
      systemdAvailable: existsSync('/run/systemd/system'),
    },
    releaseClient,
    packageVerifier,
    journalIntegrity: journalIntegrity(),
    preflight: async () => ({
      localNodeId: readFileSync(`${STATE_ROOT}/node_id`, 'utf8').trim(),
      currentVersion: currentVersion(),
      updateGeneration: updateGeneration(),
      conflictingUpdate: [
        'downloading', 'verified', 'staged', 'activating', 'health_check', 'rolling_back',
      ].includes(readJson(JOURNAL_PATH, {})?.state),
      diskSpaceSufficient: diskSpaceSufficient(),
      credentialStoreHealthy: credentialStoreHealthy(),
      serviceOwnershipValid: serviceOwned(),
    }),
    serviceManager: {
      async verifyInstalled(root) {
        packageVerifier(root);
        return {
          verified: true,
          manifestDigest: createHash('sha256')
            .update(readFileSync(`${root}/manifest.json`))
            .digest('hex'),
        };
      },
      async verifyStaged(root) {
        packageVerifier(root);
        const unit = lstatSync(`${root}/service/orbit-node.service`);
        const launcher = lstatSync(`${root}/service/orbit-node`);
        if (!unit.isFile() || !launcher.isFile() || (launcher.mode & 0o111) === 0) {
          throw Object.assign(new Error('The staged service unit is invalid.'), {
            code: 'update_artifact_invalid',
          });
        }
        const packaged = readJson(`${root}/manifest.json`, {});
        const distroName = `Ubuntu ${distro.VERSION_ID}`;
        const dependencies = packaged.runtimePackagesByDistro?.[distroName];
        if (!Array.isArray(dependencies) || !dependencies.length) {
          throw Object.assign(new Error('The staged native dependency contract is invalid.'), {
            code: 'update_artifact_invalid',
          });
        }
        for (const dependency of dependencies) {
          execFileSync('/usr/bin/dpkg-query', ['-W', '-f=${Status}', dependency], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        }
        const ownership = execFileSync('/usr/bin/find', [
          root, '-xdev', '!', '-user', 'root', '-print', '-quit',
        ], { encoding: 'utf8' }).trim();
        if (ownership) {
          throw Object.assign(new Error('The staged package ownership is invalid.'), {
            code: 'update_artifact_invalid',
          });
        }
      },
      async activateStaged(root) {
        installOwned(`${root}/service/orbit-node`, '/usr/bin/orbit-node', 0o755);
        installOwned(`${root}/service/orbit-node.service`, `/etc/systemd/system/${SERVICE}`, 0o644);
        execFileSync('/usr/bin/systemctl', ['daemon-reload'], { stdio: 'ignore' });
      },
      async stopExact() {
        execFileSync('/usr/bin/systemctl', ['stop', SERVICE], { stdio: 'ignore' });
      },
      async startExact() {
        execFileSync('/usr/bin/systemctl', ['start', SERVICE], { stdio: 'ignore' });
      },
      authenticatedHealth: health,
    },
  });
}

async function processEnvelope(envelope) {
  const releaseHolder = { root: null };
  const updater = createUpdater({
    async download(request) {
      const value = await download(request);
      releaseHolder.root = value.downloadRoot;
      return value;
    },
  });
  try {
    const journal = readJson(JOURNAL_PATH, null);
    if (journal && !['committed', 'rolled_back', 'recovery_required'].includes(journal.state)) {
      await updater.recover();
    }
    const updateResult = await updater.handle(envelope.request, envelope.authentication);
    const state = lstatSync(STATE_ROOT);
    for (const path of [JOURNAL_PATH, RESULTS_PATH]) {
      if (!existsSync(path)) continue;
      chownSync(path, state.uid, state.gid);
      chmodSync(path, 0o600);
    }
    return updateResult;
  } finally {
    if (releaseHolder.root) rmSync(releaseHolder.root, { recursive: true, force: true });
  }
}

if (process.platform !== 'linux' || process.getuid?.() !== 0) {
  throw new Error('The Linux helper update worker must run as root on Linux.');
}

mkdirSync(INBOX_ROOT, { recursive: true, mode: 0o700 });
if (process.argv[2] === '--manual-recover') {
  const updater = createUpdater({
    async download() {
      throw Object.assign(new Error('Manual recovery never downloads a package.'), {
        code: 'update_recovery_required',
      });
    },
  });
  const recoveryResult = await updater.recover({ manual: true });
  if (!recoveryResult || recoveryResult.status !== 'completed') process.exitCode = 1;
} else {
  const journal = readJson(JOURNAL_PATH, null);
  if (journal && !['committed', 'rolled_back', 'recovery_required'].includes(journal.state)) {
    const updater = createUpdater({
      async download() {
        throw Object.assign(new Error('Restart recovery never redownloads a package.'), {
          code: 'update_source_unavailable',
        });
      },
    });
    await updater.recover();
  }
for (const name of readdirSync(INBOX_ROOT).filter((item) => item.endsWith('.json')).sort()) {
  const path = join(INBOX_ROOT, name);
  try {
    const envelope = readJson(path, null);
    if (envelope?.request?.idempotencyKey) await processEnvelope(envelope);
  } finally {
    rmSync(path, { force: true });
  }
}
}
