import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const relay = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const updater = readFileSync(new URL('../src/linux-node-updater.js', import.meta.url), 'utf8');
const inbox = readFileSync(new URL('../src/linux-node-update-authority.js', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../scripts/wsl-node/orbit-node-admin.sh', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../scripts/wsl-node/orbit-node-update-worker.mjs', import.meta.url), 'utf8');
const service = readFileSync(new URL('../scripts/wsl-node/orbit-node-updater.service', import.meta.url), 'utf8');
const pathUnit = readFileSync(new URL('../scripts/wsl-node/orbit-node-updater.path', import.meta.url), 'utf8');
const build = readFileSync(new URL('../scripts/wsl-node/build-artifact.mjs', import.meta.url), 'utf8');

test('Windows sends an authenticated typed request while the Linux authority owns the inbox and update execution', () => {
  assert.match(relay, /node:update:request/);
  assert.match(relay, /node:update:response/);
  assert.match(relay, /requestNodeUpdate/);
  assert.match(server, /confirmImportantAction/);
  assert.match(server, /LinuxNodeUpdateInbox/);
  assert.match(inbox, /process\.platform !== 'linux'/);
  assert.match(worker, /process\.getuid\?\.\(\) !== 0/);
  assert.doesNotMatch(server, /cpSync\(|renameSync\([^)]*\/opt\/orbit-node|systemctl.*helper-update/);
});

test('worker is a separate service-owned updater and never imports the Electron desktop updater', () => {
  assert.match(service, /Orbit Linux Helper Update Manager/);
  assert.match(service, /orbit-node-update-worker\.mjs/);
  assert.match(pathUnit, /update-inbox\/\*\.json/);
  assert.match(admin, /orbit-node-updater\.service/);
  assert.match(admin, /orbit-node-updater\.path/);
  assert.match(build, /orbit-node-update-worker\.mjs/);
  assert.doesNotMatch(updater + worker + service, /electron-updater|autoUpdater/);
});

test('native staging, complete marker, atomic pointer, pre-stop verification, and rollback are explicit', () => {
  const handle = updater.slice(updater.indexOf('async handle(request, authentication = {})'));
  assert.match(updater, /update_artifact_invalid/);
  assert.match(updater, /\.orbit-update-complete/);
  assert.match(updater, /this\.packageVerifier\(stagedRoot/);
  assert.ok(handle.indexOf("this.journal(validated, 'staged'") < handle.indexOf('serviceManager.stopExact'));
  assert.ok(handle.indexOf('serviceManager.stopExact') < handle.indexOf('this.activateVersion(validated.targetVersion)'));
  assert.match(updater, /rolling_back/);
  assert.match(updater, /this\.activateVersion\((?:oldVersion|journal\.oldVersion)\)/);
  assert.match(updater, /preservedStateMatches/);
});

test('UNC, drvfs, /mnt, partial versions, unsigned artifacts, wrong source, and destructive schema are fail-closed', () => {
  assert.match(updater, /\^\\\/mnt/);
  assert.match(updater, /native Linux storage/);
  assert.match(updater, /signature is invalid/);
  assert.match(updater, /signer is not trusted/);
  assert.match(updater, /package digest/);
  assert.match(updater, /schemaCompatibility !== 'additive-compatible'/);
  assert.match(worker, /entry\.split\('\/'\)\.includes\('\.\.'\)/);
  assert.doesNotMatch(updater + worker + inbox, /\\\\wsl|\\\\localhost|drvfs|\/mnt\/c/);
});

test('Windows and Mac local-project update behavior is not routed through Linux helper updater', () => {
  assert.match(inbox, /process\.platform !== 'linux'/);
  assert.match(server, /requestNodeUpdate\(targetNodeId/);
  assert.doesNotMatch(worker, /darwin|win32|electron\/main|desktop updater/i);
});
