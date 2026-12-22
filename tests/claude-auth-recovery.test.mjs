// #8429: status probes ask the default Claude login; credential files are never opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { makeClaudeAuthRecovery } from '../src/claude-auth-recovery.js';

function fixture(t, label) {
  const root = mkdtempSync(join(tmpdir(), `orbit-claude-auth-recovery-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { orbitDir: join(root, '.orbit'), homeDir: join(root, 'home') };
}

function writeCredential(path, oauth) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ claudeAiOauth: oauth }), 'utf8');
  return path;
}

const operatorFile = (homeDir) => join(homeDir, '.claude', '.credentials.json');
const orbitFile = (orbitDir) => join(orbitDir, 'claude-spawn-config', '.credentials.json');

test('shared default config (keychain): the CLI status check decides, healthy', async (t) => {
  const { orbitDir, homeDir } = fixture(t, 'default-ok');
  let probes = 0;
  const recovery = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, isolationEnv: {}, authStatusProbe: () => { probes += 1; return true; } });
  assert.deepEqual((await recovery.checkLogin()), { healthy: true, confirmedBad: false, reason: 'default-auth-healthy' });
  assert.equal((await recovery.probeHealthy()), true);
  assert.deepEqual((await recovery.confirmAuthFailure()), { confirmed: false, reason: 'default-auth-healthy' });
  assert.equal(probes, 3);
});

test('shared default config: a logged-out answer confirms, a probe error does not', async (t) => {
  const { orbitDir, homeDir } = fixture(t, 'default-down');
  const down = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, isolationEnv: {}, authStatusProbe: () => false });
  assert.equal((await down.checkLogin()).healthy, false);
  assert.equal((await down.probeHealthy()), false);
  assert.deepEqual((await down.confirmAuthFailure()), { confirmed: true, reason: 'default-auth-logged-out' });
  const erroring = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, isolationEnv: {}, authStatusProbe: () => { throw new Error('probe timed out'); } });
  assert.deepEqual((await erroring.confirmAuthFailure()), { confirmed: false, reason: 'default-auth-probe-error' });
});

test('a default credential uses CLI status even when the old Orbit login is blank or malformed', async (t) => {
  const { orbitDir, homeDir } = fixture(t, 'shared-file');
  writeCredential(operatorFile(homeDir), { accessToken: 'fixture', refreshToken: 'fixture-chain', expiresAt: 0 });
  const old = orbitFile(orbitDir);
  writeCredential(old, { accessToken: '', refreshToken: '', expiresAt: 0 });
  const asked = [];
  let answer = true;
  const recovery = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir,
    authStatusProbe: ({ configDir }) => { asked.push(configDir); return answer; } });
  assert.deepEqual(await recovery.checkLogin(), { healthy: true, confirmedBad: false, reason: 'default-auth-healthy' });
  writeFileSync(old, '{invalid');
  assert.equal(await recovery.probeHealthy(), true);
  answer = false;
  assert.deepEqual(await recovery.confirmAuthFailure(), { confirmed: true, reason: 'default-auth-logged-out' });
  answer = undefined;
  assert.deepEqual(await recovery.confirmAuthFailure(), { confirmed: false, reason: 'default-auth-probe-unanswered' });
  assert.deepEqual(asked, [null, null, null, null]);
  assert.equal(readFileSync(old, 'utf8'), '{invalid');
});

test("recovery never writes, copies or renews the operator's credentials file", async (t) => {
  const { orbitDir, homeDir } = fixture(t, 'read-only');
  const path = writeCredential(operatorFile(homeDir), { accessToken: 'fixture-a', refreshToken: 'fixture-operator-chain', expiresAt: Date.now() - 1000 });
  const before = { bytes: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs };
  const recovery = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, authStatusProbe: () => true });
  for (let i = 0; i < 3; i += 1) { (await recovery.checkLogin()); (await recovery.probeHealthy()); (await recovery.confirmAuthFailure()); }
  assert.deepEqual({ bytes: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs }, before);
  assert.equal(typeof recovery.rereadAndRemirror, 'undefined', 'the re-mirror is gone');
  assert.equal(typeof recovery.withLock, 'undefined', 'and so is the lock that serialized it');
});

test('authDown paused state survives a restart', async (t) => {
  const { orbitDir, homeDir } = fixture(t, 'paused');
  mkdirSync(orbitDir, { recursive: true });
  const first = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, isolationEnv: {} });
  first.recordPaused(42, { slug: 'orbit', promptNumber: 7936, reason: 'absent' });
  const second = makeClaudeAuthRecovery({ orbitDir, homedir: homeDir, isolationEnv: {} });
  assert.deepEqual(second.listPaused().map(entry => [entry.rowId, entry.reason]), [[42, 'absent']]);
  second.clearPaused(42);
  assert.deepEqual(first.listPaused(), []);
});
