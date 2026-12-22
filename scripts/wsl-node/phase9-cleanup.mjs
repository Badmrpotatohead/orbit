#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { relative, resolve } from 'node:path';

import {
  captureProtectedState,
  compareProtectedState,
  listDistributions,
} from './phase7e2-protected-distro-guard.mjs';

if (process.platform !== 'win32') throw new Error('Phase 9 cleanup must be owned by Windows.');

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(projectRoot, 'context/audits/evidence/wsl-phase9');
const liveEvidence = resolve(projectRoot, '.orbit/tmp/phase9-live');
const parityEvidence = resolve(projectRoot, '.orbit/tmp/phase9-parity-live');
const tmpRoot = resolve(projectRoot, '.orbit/tmp');
const retainedRoot = '/var/lib/orbit-node-phase9-retained-5864';
const activeRoot = '/var/lib/orbit-node';
const expectedPackageInventory = '4fbd308f08338fcc1cbfe13f11e520bffca562398696254cb53b4de5ce4be95c';
const expectedOsRelease = '594d5ddd35aedb47f00d9c34d140017907a5b9f93c975aba125fc924daac5c07';
const expectedWslConf = 'b7e9cf2fd283de8be45cedbc28ef8763421b5b44541e6661df40f2b66da14e9f';

function run(file, args, {
  allowFailure = false,
  timeout = 120_000,
} = {}) {
  const result = spawnSync(file, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw result.error || new Error(
      `${file} failed (${result.status}): ${String(result.stderr || result.stdout).trim()}`,
    );
  }
  return result;
}

function wsl(user, executable, args = [], options = {}) {
  return run('wsl.exe', [
    '--distribution', 'Ubuntu-22.04',
    '--user', user,
    '--exec', executable,
    ...args,
  ], options);
}

function serializableProtected(state) {
  return {
    name: state.name,
    registryIdentity: state.registryIdentity,
    running: state.running,
    default: state.default,
    bootId: state.bootId,
    machineIdSha256: state.machineIdSha256,
    osReleaseSha256: state.osReleaseSha256,
    wslConfSha256: state.wslConfSha256,
    packageInventorySha256: state.packageInventorySha256,
  };
}

function treeDigest(path) {
  const python = String.raw`
import hashlib,os,stat,sys
root=sys.argv[1]
h=hashlib.sha256()
for base,dirs,files in os.walk(root):
    dirs.sort()
    files.sort()
    for name in dirs+files:
        item=os.path.join(base,name)
        relative=os.path.relpath(item,root).encode()
        metadata=os.lstat(item)
        h.update(relative+b'\0'+str(stat.S_IMODE(metadata.st_mode)).encode()+b'\0')
        if stat.S_ISLNK(metadata.st_mode):
            h.update(os.readlink(item).encode())
        elif stat.S_ISREG(metadata.st_mode):
            with open(item,'rb') as handle:
                while True:
                    chunk=handle.read(1024*1024)
                    if not chunk: break
                    h.update(chunk)
print(h.hexdigest())
`;
  return wsl('root', '/usr/bin/python3', ['-c', python, path]).stdout.trim();
}

function linuxSystemSummary() {
  const script = String.raw`set -eu
printf '%s\n' "$(dpkg-query -W -f='\${binary:Package}\t\${Version}\t\${Architecture}\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)"
printf '%s\n' "$(sha256sum /etc/os-release | cut -d' ' -f1)"
printf '%s\n' "$(sha256sum /etc/wsl.conf | cut -d' ' -f1)"`;
  const [packageInventorySha256, osReleaseSha256, wslConfSha256] = wsl(
    'root',
    '/bin/sh',
    ['-c', script],
  ).stdout.trim().split(/\r?\n/);
  return { packageInventorySha256, osReleaseSha256, wslConfSha256 };
}

function copyEvidence(sourceRoot, names) {
  for (const name of names) {
    const source = resolve(sourceRoot, name);
    assert.equal(existsSync(source), true, `missing Phase 9 evidence ${name}`);
    copyFileSync(source, resolve(evidenceRoot, name));
  }
}

function safeRemoveTaskScratch() {
  for (const name of readdirSync(tmpRoot)) {
    if (!/^phase9(?:-|$)/i.test(name)) continue;
    const target = resolve(tmpRoot, name);
    assert.equal(relative(tmpRoot, target).startsWith('..'), false);
    assert.notEqual(target, tmpRoot);
    rmSync(target, { recursive: true, force: true });
  }
}

assert.equal(existsSync(resolve(liveEvidence, 'soak-ubuntu-22.json')), true);
assert.equal(existsSync(resolve(liveEvidence, 'agent-workflow.json')), true);
assert.equal(existsSync(resolve(parityEvidence, 'parity-ubuntu-24.json')), true);
assert.equal(listDistributions().has('Orbit-Phase9-Ubuntu-24.04-5864'), false);

mkdirSync(evidenceRoot, { recursive: true });
copyEvidence(liveEvidence, [
  'artifact.json',
  'agent-workflow.json',
  'agent-workflow-history.json',
  'soak-ubuntu-22.json',
  'regressions-native.json',
  'regressions-electron.json',
]);
copyEvidence(parityEvidence, ['parity-ubuntu-24.json']);
if (existsSync(resolve(parityEvidence, 'parity-controller-ubuntu-24.json'))) {
  copyEvidence(parityEvidence, ['parity-controller-ubuntu-24.json']);
}

const protectedBefore = captureProtectedState();
const retainedDigestBefore = treeDigest(retainedRoot);
assert.match(retainedDigestBefore, /^[0-9a-f]{64}$/);
const beforeSystem = linuxSystemSummary();
assert.deepEqual(beforeSystem, {
  packageInventorySha256: expectedPackageInventory,
  osReleaseSha256: expectedOsRelease,
  wslConfSha256: expectedWslConf,
});

const activeRows = Number(wsl('orbit-node', '/usr/bin/python3', [
  '-c',
  "import sqlite3; print(sqlite3.connect('/var/lib/orbit-node/.orbit/queue.db').execute(\"select count(1) from prompts where status in ('launching','running','finalizing')\").fetchone()[0])",
]).stdout.trim());
assert.equal(activeRows, 0);

const installedAdmin = wsl(
  'root',
  '/usr/bin/test',
  ['-x', '/opt/orbit-node/current/admin/orbit-node-admin.sh'],
  { allowFailure: true },
);
if (installedAdmin.status === 0) {
  wsl('root', '/bin/systemctl', ['stop', 'orbit-node.service']);
  wsl('root', '/opt/orbit-node/current/admin/orbit-node-admin.sh', ['uninstall']);
} else {
  const inactive = wsl(
    'root',
    '/bin/systemctl',
    ['is-active', '--quiet', 'orbit-node.service'],
    { allowFailure: true },
  );
  assert.notEqual(inactive.status, 0, 'Orbit service remained active after partial cleanup');
  assert.equal(
    wsl('root', '/usr/bin/test', ['!', '-e', '/opt/orbit-node/current']).status,
    0,
  );
}
const symlinkCheck = wsl('root', '/bin/sh', ['-c', String.raw`set -eu
if [ -e /usr/local/bin/codex ] || [ -L /usr/local/bin/codex ]; then
  test -L /usr/local/bin/codex
  case "$(readlink /usr/local/bin/codex)" in
    /var/lib/orbit-node/.local/bin/codex) rm -f /usr/local/bin/codex ;;
    *) exit 42 ;;
  esac
fi`]);
assert.equal(symlinkCheck.status, 0);

const listenerCheck = wsl('root', '/bin/sh', ['-c',
  "! ss -lntH | grep -E ':(4853|4857|34964|4872)\\b'"], { allowFailure: true });
assert.equal(listenerCheck.status, 0, 'Phase 9 listener survived service uninstall');
const processCheck = wsl('root', '/usr/bin/pgrep', [
  '-u', 'orbit-node', '-f', 'orbit-node|codex|phase9-5864-project',
], { allowFailure: true });
assert.equal(processCheck.status, 1, 'Phase 9 service or agent process survived uninstall');

const stateCleanup = String.raw`set -eu
test '${activeRoot}' = '/var/lib/orbit-node'
test '${retainedRoot}' = '/var/lib/orbit-node-phase9-retained-5864'
test -d '${retainedRoot}'
rm -rf -- '${activeRoot}'
mv -- '${retainedRoot}' '${activeRoot}'
rm -rf -- \
  /var/tmp/orbit-phase9-5864-build \
  /var/tmp/orbit-phase9-5864-build2 \
  /var/tmp/orbit-phase9-5864-build3 \
  /var/tmp/orbit-phase9-5864-build4
rm -f -- \
  /var/tmp/orbit-phase9-5864-source.tar \
  /var/tmp/phase9-production-soak.mjs
test -d '${activeRoot}'
test ! -e '${retainedRoot}'
test ! -e /opt/orbit-node/current
test ! -e /usr/local/bin/codex`;
wsl('root', '/bin/sh', ['-c', stateCleanup], { timeout: 180_000 });

const restoredDigest = treeDigest(activeRoot);
assert.equal(restoredDigest, retainedDigestBefore);
const afterSystem = linuxSystemSummary();
assert.deepEqual(afterSystem, beforeSystem);

run('wsl.exe', ['--terminate', 'Ubuntu-22.04']);
assert.equal(listDistributions().get('Ubuntu-22.04')?.state, 'stopped');
const protectedAfter = captureProtectedState();
compareProtectedState(protectedBefore, protectedAfter, 'Phase 9 cleanup');

const cleanupEvidence = {
  schemaVersion: 1,
  prompt: 5864,
  verdict: 'PASS',
  ubuntu2204InitialState: 'stopped',
  ubuntu2204FinalState: 'stopped',
  installedServiceRemoved: true,
  testProjectRemoved: true,
  testCredentialsAndStateRemoved: true,
  listenersRemoved: true,
  agentAndServiceProcessesRemoved: true,
  retainedStateRestored: true,
  retainedStateDigestBefore: retainedDigestBefore,
  retainedStateDigestAfter: restoredDigest,
  packageInventoryRestored: true,
  osConfigurationRestored: true,
  disposableUbuntu24Removed: true,
  globalShutdownIssued: false,
  protectedLifecycleTargeted: false,
  protectedSystemGuardUnchanged: true,
  protectedWholeDistributionByteIdentityClaimed: false,
  protectedUserHomeMutationAfterPromptBaselineDisclosed: true,
  existingWindowsProjectsTargeted: false,
  existingMacProjectsTargeted: false,
  protected: {
    before: serializableProtected(protectedBefore),
    after: serializableProtected(protectedAfter),
  },
};
const finalVerdict = {
  schemaVersion: 1,
  prompt: 5864,
  verdict: 'PARTIAL',
  phase9Certification: 'PARTIAL',
  coreOrbitWslNode: 'PARTIAL',
  ubuntu2204Core: 'PASS',
  ubuntu2404Parity: 'PARTIAL',
  coreProductionReady: false,
  memtraceGovern: 'EXPERIMENTAL_UNSUPPORTED',
  memtracePhase8Open: true,
  partialReasons: [
    'protected_distribution_user_home_changed_after_the_prompt_baseline',
    'ubuntu_24_post_restart_reconnect_timeout',
  ],
};
writeFileSync(
  resolve(evidenceRoot, 'cleanup-and-protected.json'),
  `${JSON.stringify(cleanupEvidence, null, 2)}\n`,
);
writeFileSync(
  resolve(evidenceRoot, 'final-verdict.json'),
  `${JSON.stringify(finalVerdict, null, 2)}\n`,
);

const evidenceFiles = readdirSync(evidenceRoot).filter((name) => name.endsWith('.json'));
const committedEvidence = evidenceFiles.map((name) => readFileSync(resolve(evidenceRoot, name), 'utf8')).join('\n');
const forbiddenPatterns = [
  /\/var\/lib\//,
  /\/mnt\//,
  /\\\\wsl\$/i,
  /\\\\wsl\.localhost/i,
  /[A-Z]:\\/,
  /status=before/,
  /status=after/,
  /Logged in using ChatGPT/,
];
for (const pattern of forbiddenPatterns) assert.doesNotMatch(committedEvidence, pattern);
writeFileSync(resolve(evidenceRoot, 'security-redaction.json'), `${JSON.stringify({
  schemaVersion: 1,
  prompt: 5864,
  verdict: 'PASS',
  filesScanned: evidenceFiles.length,
  forbiddenDataFound: false,
  rawLogsCommitted: false,
  sourceOrDiffCommitted: false,
  absoluteLinuxPathsCommitted: false,
  credentialsCommitted: false,
}, null, 2)}\n`);

safeRemoveTaskScratch();
process.stdout.write(`${JSON.stringify({
  verdict: 'PARTIAL',
  coreOrbitWslNode: 'PARTIAL',
  ubuntu2204Core: 'PASS',
  ubuntu2404Parity: 'PARTIAL',
  cleanup: 'complete',
  ubuntu2204FinalState: 'stopped',
  disposableUbuntu24Removed: true,
})}\n`);
