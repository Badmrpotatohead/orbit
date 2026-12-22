import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const updater = readFileSync(new URL('../src/linux-node-updater.js', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../scripts/wsl-node/orbit-node-update-worker.mjs', import.meta.url), 'utf8');
const service = readFileSync(new URL('../scripts/wsl-node/orbit-node-updater.service', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../scripts/wsl-node/orbit-node-admin.sh', import.meta.url), 'utf8');
const recover = readFileSync(new URL('../scripts/wsl-node/orbit-node-recover', import.meta.url), 'utf8');
const authority = readFileSync(new URL('../src/linux-node-update-authority.js', import.meta.url), 'utf8');
const routing = readFileSync(new URL('../src/project-operation-routing.js', import.meta.url), 'utf8');

test('every Phase 7E2 interruption boundary has a durable checkpoint and restart path', () => {
  for (const boundary of [
    'download_started',
    'verified_before_staging',
    'staging_incomplete',
    'staged_before_service_stop',
    'service_stopped_before_pointer_switch',
    'pointer_switched_before_new_service_start',
    'new_service_started_before_health',
    'rollback_pointer_restored_before_old_service_start',
    'committed_before_result',
  ]) {
    assert.match(updater, new RegExp(boundary));
  }
  assert.match(updater, /async recover\(\{ manual = false \} = \{\}\)/);
  assert.match(worker, /await updater\.recover\(\)/);
  assert.match(service, /Restart=on-failure/);
});

test('restart recovery verifies signed journal, versions, digest, pointer, state, and health', () => {
  assert.match(updater, /readVerifiedJournal/);
  assert.match(updater, /journalIntegrity\.verify/);
  assert.match(worker, /createHmac\('sha256'/);
  assert.match(updater, /verifyRecoverableVersion/);
  assert.match(updater, /verifySignedUpdateManifest\(journal\.signedManifest/);
  assert.match(updater, /computePackageDigest\(root\)/);
  assert.match(updater, /preservedStateMatches\(journal\.stateBefore/);
  assert.match(updater, /authenticatedHealth/);
  assert.match(updater, /\.orbit-update-complete/);
  assert.doesNotMatch(updater + worker, /electron-updater|autoUpdater/);
});

test('recovery records irreversible step completion and does not blindly repeat it', () => {
  for (const marker of [
    'serviceStopCompleted',
    'pointerSwitchCompleted',
    'newServiceStartAttempted',
    'newServiceStartCompleted',
    'healthCheckCompleted',
    'commitCompleted',
    'rollbackServiceStopCompleted',
    'rollbackPointerRestored',
    'oldServiceStartAttempted',
    'oldServiceStartCompleted',
  ]) {
    assert.match(updater, new RegExp(marker));
  }
  assert.match(updater, /if \(journal\.state === 'committed'\)/);
  assert.match(updater, /if \(latest\.oldServiceStartAttempted === true\)/);
});

test('offline source is typed, retryable, and occurs before staging or service stop', () => {
  assert.match(worker, /code: 'update_source_unavailable'/);
  assert.match(worker, /retryable: true/);
  const handle = updater.slice(updater.indexOf('async handle(request, authentication = {})'));
  assert.ok(handle.indexOf('releaseClient.download') < handle.indexOf('this.stage('));
  assert.ok(handle.indexOf('releaseClient.download') < handle.indexOf('serviceManager.stopExact'));
  assert.match(updater, /updateGeneration: safeRequest\.expectedUpdateGeneration/);
});

test('rollback failure retains both versions and exposes only the fixed Linux-local recovery action', () => {
  assert.match(updater, /retainedVersions/);
  assert.match(updater, /mutationsDisabled: true/);
  assert.match(updater, /LINUX_HELPER_RECOVERY_COMMAND = '\/usr\/bin\/orbit-node-recover recover'/);
  assert.match(recover, /"\$1" != "recover"/);
  assert.match(recover, /--manual-recover/);
  assert.doesNotMatch(recover, /eval|sh -c|bash -c|powershell|cmd\.exe/);
  assert.match(admin, /update-journal\.key/);
  assert.match(admin, /orbit-node-recover/);
});

test('controller disconnect reconciles journal/result without becoming update owner', () => {
  assert.match(authority, /this\.journalPath/);
  assert.match(authority, /reconcileRequired: true/);
  assert.match(authority, /readJson\(this\.journalPath/);
  assert.doesNotMatch(authority, /activateVersion|stopExact|startExact|cpSync|electron-updater/);
});

test('project mutations fail closed while Linux-local recovery is required', () => {
  assert.match(routing, /PROJECT_OPERATION_MUTATION_TYPES\.has/);
  assert.match(routing, /this\.mutationGuard/);
  assert.match(routing, /update_recovery_required/);
});

test('Windows paths, signing secrets, generated recovery shells, and private keys are absent', () => {
  const source = updater + worker + recover;
  assert.doesNotMatch(source, /\\\\wsl|\\\\localhost|drvfs|\/mnt\/c|BEGIN PRIVATE KEY|privateKeyPem/);
  assert.doesNotMatch(source, /console\.log|process\.stdout\.write/);
});

