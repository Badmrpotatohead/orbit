#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = '/opt/orbit-node/current';
const PROJECT_ROOT = '/var/lib/orbit-node/phase9b-5867-project';
const PROJECT_SLUG = 'phase9b-5867-reconnect';

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw result.error || new Error(`${executable} failed with status ${result.status}`);
  }
  return String(result.stdout || '').trim();
}

assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid?.(), 0);
assert.equal(process.env.HOME, '/var/lib/orbit-node');
assert.equal(process.env.ORBIT_NODE_MODE, 'wsl-node');
assert.ok(existsSync(`${VERSION_ROOT}/app/src/config.js`));

const relayKey = String(process.env.PHASE9B_RELAY_KEY || '');
const relayUrl = String(process.env.PHASE9B_RELAY_URL || '');
assert.ok(relayKey.length >= 32);
assert.match(relayUrl, /^ws:\/\/[0-9.]+:[0-9]+$/);

mkdirSync(`${PROJECT_ROOT}/src`, { recursive: true });
mkdirSync(`${PROJECT_ROOT}/context`, { recursive: true });
writeFileSync(`${PROJECT_ROOT}/README.md`, '# Phase 9B native Linux fixture\n');
writeFileSync(`${PROJECT_ROOT}/src/reconnect-pulse.txt`, 'cycle=0\n');
writeFileSync(`${PROJECT_ROOT}/context/fixture.md`, '# Fixture\n');

if (!existsSync(`${PROJECT_ROOT}/.git`)) {
  run('/usr/bin/git', ['init', '-q', '-b', 'main'], { cwd: PROJECT_ROOT });
  run('/usr/bin/git', ['config', 'user.email', 'phase9b-5867@invalid'], { cwd: PROJECT_ROOT });
  run('/usr/bin/git', ['config', 'user.name', 'Phase 9B Fixture'], { cwd: PROJECT_ROOT });
  run('/usr/bin/git', ['add', '.'], { cwd: PROJECT_ROOT });
  run('/usr/bin/git', ['commit', '-qm', 'Phase 9B native fixture'], { cwd: PROJECT_ROOT });
}

const filesystemType = run('/usr/bin/stat', ['-f', '-c', '%T', PROJECT_ROOT]);
assert.notEqual(filesystemType, '9p');
assert.notEqual(filesystemType, 'drvfs');
assert.equal(PROJECT_ROOT.startsWith('/mnt/'), false);

const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
const config = await import(installed('src/config.js'));
const vault = await import(installed('src/vault.js'));
const vaultKey = await import(installed('src/vault-key.js'));
await vaultKey.primeMasterPasswordCache();
if (!vault.isVaultInitialized()) {
  await vault.initVault(randomBytes(48).toString('base64url'));
}
await vault.setSecret('sivants-api-key', relayKey, 'Phase 9B disposable authenticated relay');
config.mutateConfig((draft) => {
  draft.sivants = {
    ...(draft.sivants || {}),
    loggedIn: true,
    relayEnabled: true,
    relayUrl,
  };
  draft.projects ||= {};
  draft.projects[PROJECT_SLUG] = {
    path: PROJECT_ROOT,
    display_name: 'Phase 9B disposable native Linux fixture',
    status: 'active',
    source: 'prompt-5867',
    autoExecute: false,
    completion_log: 'context/fixture.md',
    servers: [],
    settings: { worktree: { isolation: 'disabled' } },
  };
});

process.stdout.write(`${JSON.stringify({
  prepared: true,
  projectStorage: 'native_linux',
  gitClean: run('/usr/bin/git', ['status', '--porcelain'], { cwd: PROJECT_ROOT }) === '',
})}\n`);
