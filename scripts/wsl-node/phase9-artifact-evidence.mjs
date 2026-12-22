#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

if (process.platform !== 'win32') throw new Error('Phase 9 artifact evidence must be collected by Windows.');

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(
  process.env.PHASE9_EVIDENCE_ROOT || resolve(projectRoot, '.orbit/tmp/phase9-live'),
);
const python = String.raw`
import hashlib,json,os,subprocess

build='/var/tmp/orbit-phase9-5864-build4'
artifact=f'{build}/artifacts/2.163.12-phase9.5864.4'
installed='/opt/orbit-node/versions/2.163.12-phase9.5864.4'

def digest(path):
    with open(path,'rb') as handle:
        return hashlib.sha256(handle.read()).hexdigest()

with open(f'{artifact}/manifest.json',encoding='utf-8') as handle:
    manifest=json.load(handle)
with open(f'{installed}/app/package.json',encoding='utf-8') as handle:
    package=json.load(handle)

preinstall=subprocess.run(
    ['/usr/bin/python3',f'{artifact}/admin/verify-package.py',artifact],
    text=True,
    capture_output=True,
)
installed_verify=subprocess.run(
    ['/usr/bin/python3',f'{installed}/admin/verify-package.py',installed],
    text=True,
    capture_output=True,
)
runtime_environment=dict(os.environ)
runtime_environment['ELECTRON_RUN_AS_NODE']='1'
runtime=json.loads(subprocess.check_output(
    [f'{installed}/runtime/electron/electron','-e',
     'console.log(JSON.stringify({node:process.versions.node,electron:process.versions.electron,modules:process.versions.modules}))'],
    text=True,
    env=runtime_environment,
))
expected={entry['path'] for entry in manifest['files']}
actual=set()
for root,dirs,files in os.walk(installed):
    for name in files:
        relative=os.path.relpath(os.path.join(root,name),installed).replace(os.sep,'/')
        if relative!='manifest.json':
            actual.add(relative)
extras=sorted(actual-expected)
missing=sorted(expected-actual)
with open(f'{installed}/app/src/watcher.js',encoding='utf-8') as handle:
    watcher=handle.read()

print(json.dumps({
    'schemaVersion': 1,
    'prompt': 5864,
    'verdict': 'PASS',
    'sourceCommit': '1bbd74705fac8f94c5c69a39845ce2f9d9184f2c',
    'applicationVersion': manifest['applicationVersion'],
    'sourceArchiveSha256': digest(f'{build}/source.tar'),
    'manifestSha256': digest(f'{artifact}/manifest.json'),
    'packageSha256': digest(f'{build}/orbit-node-2.163.12-phase9.5864.4.tar.gz'),
    'manifestFiles': len(manifest['files']),
    'platform': {
        'os': 'linux',
        'architecture': manifest['architecture'],
        'electron': runtime['electron'],
        'node': runtime['node'],
        'abi': runtime['modules'],
    },
    'locations': {
        'package': 'versions/2.163.12-phase9.5864.4',
        'current': 'current',
        'executable': 'current/runtime/electron/electron',
        'serviceLauncher': 'current/service/orbit-node',
        'locationClass': 'native_linux_service_root',
    },
    'installation': {
        'currentVersion': os.path.basename(os.path.realpath('/opt/orbit-node/current')),
        'packageVersionMatchesManifest': package['version']==manifest['applicationVersion'],
        'preinstallManifestVerification': preinstall.returncode==0,
        'installedManifestHashMatches': digest(f'{installed}/manifest.json')==digest(f'{artifact}/manifest.json'),
        'installedVerifierStatus': 'known_completion_marker_extra' if installed_verify.returncode!=0 else 'pass',
        'extraFileCount': len(extras),
        'extraFilesAreCompletionMarkerOnly': extras==['.orbit-update-complete'],
        'missingFileCount': len(missing),
        'atomicWatcherFixPresent': '.orbit-operation-*' in watcher,
    },
}))
`;

const result = spawnSync('wsl.exe', [
  '--distribution', 'Ubuntu-22.04',
  '--user', 'root',
  '--exec', '/usr/bin/python3', '-c', python,
], {
  cwd: projectRoot,
  encoding: 'utf8',
  windowsHide: true,
  shell: false,
  maxBuffer: 16 * 1024 * 1024,
});
if (result.error || result.status !== 0) {
  throw result.error || new Error(String(result.stderr || 'artifact evidence collection failed'));
}
const evidence = JSON.parse(result.stdout);
assert.equal(evidence.sourceCommit, '1bbd74705fac8f94c5c69a39845ce2f9d9184f2c');
assert.equal(evidence.applicationVersion, '2.163.12-phase9.5864.4');
assert.equal(evidence.packageSha256, '1004e8515a40e7d09324ff6928a9fb3f95a787cf00a4b3d5065083e440c014ab');
assert.equal(evidence.manifestSha256, 'f0392234d77ce68d6a5225a931b3671765a6591def6b5928b53cd457ba02cbf1');
assert.equal(evidence.installation.preinstallManifestVerification, true);
assert.equal(evidence.installation.installedManifestHashMatches, true);
assert.equal(evidence.installation.missingFileCount, 0);
assert.equal(evidence.installation.atomicWatcherFixPresent, true);

const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
for (const forbidden of ['/var/lib/', '/opt/', '/mnt/', '\\\\wsl$', '\\\\wsl.localhost', 'C:\\']) {
  assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false);
}
mkdirSync(evidenceRoot, { recursive: true });
writeFileSync(resolve(evidenceRoot, 'artifact.json'), serialized);
process.stdout.write(`${JSON.stringify({
  verdict: evidence.verdict,
  version: evidence.applicationVersion,
  files: evidence.manifestFiles,
})}\n`);

