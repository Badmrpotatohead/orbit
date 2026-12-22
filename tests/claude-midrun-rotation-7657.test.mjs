import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyOrbitClaudeConfig } from '../src/agent-config-isolation.js';
import { readClaudeCredentialObservation, logClaudeCredentialObservation } from '../src/claude-credential-observation.js';
import { classifyProviderRefusal } from '../src/provider-launch-failure.js';

test('the reported Login expired frame and rejected refresh are observable auth refusals', () => {
  for (const text of ['Login expired', 'Error: invalid_grant', '{"type":"error","error":{"message":"Login expired"}}']) {
    assert.equal(classifyProviderRefusal(text)?.failureClass, 'auth');
  }
  assert.equal(classifyProviderRefusal('{"type":"assistant","message":"Login expired"}'), null);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7657-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const orbitDir = join(root, '.orbit');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(orbitDir);
  return { home, orbitDir, real: join(home, '.claude', '.credentials.json') };
}

// #7657 reproduced the vulnerability: a run spawned on a MIRRORED copy of the operator's
// single-use refresh token got invalid_grant once the operator's terminal rotated it.
// #7936 closes it at the source: Orbit's run holds its own chain, so a rotation of the
// operator's token cannot reach it and nothing Orbit does can rotate the operator's.
// Synthetic logical authority below; the real behavior was measured 2026-10-02.
test("#7936: an operator rotation cannot strand an Orbit run, because the run never holds the operator's chain", t => {
  const { home, orbitDir, real } = fixture(t);
  const operator = JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-a', refreshToken: 'fixture-operator-chain', expiresAt: 0 } });
  writeFileSync(real, operator);
  const own = JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-b', refreshToken: 'fixture-orbit-chain', expiresAt: 0 } });
  mkdirSync(join(orbitDir, 'claude-spawn-config'));
  writeFileSync(join(orbitDir, 'claude-spawn-config', '.credentials.json'), own);
  const before = statSync(real).mtimeMs;

  const env = {};
  const spawn = applyOrbitClaudeConfig(env, { orbitDir, homeDir: home, isolationEnv: {} });
  assert.equal(spawn.login.reason, 'orbit-own-login');
  const runToken = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, '.credentials.json'), 'utf8')).claudeAiOauth.refreshToken;

  // The authority consumes exactly one refresh token per successful refresh, per chain.
  const accepted = new Map([['operator', 'fixture-operator-chain'], ['orbit', 'fixture-orbit-chain']]);
  const refresh = (token) => {
    const chain = [...accepted].find(([, value]) => value === token)?.[0];
    if (!chain) return { ok: false, error: 'invalid_grant' };
    accepted.set(chain, `${token}-rotated`);
    return { ok: true, chain };
  };
  assert.deepEqual(refresh('fixture-operator-chain'), { ok: true, chain: 'operator' }, 'operator-terminal rotates its own chain');
  assert.deepEqual(refresh(runToken), { ok: true, chain: 'orbit' }, 'the Orbit run still renews from its own chain');
  assert.equal(readFileSync(real, 'utf8'), operator, 'Orbit never writes the operator file');
  assert.equal(statSync(real).mtimeMs, before);
});

test('credential observations exclude token bytes and parser errors', () => {
  const document = JSON.stringify({ claudeAiOauth: {
    accessToken: 'fixture-never-log-a', refreshToken: 'fixture-never-log-r', expiresAt: 600_000,
  } });
  const snapshot = readClaudeCredentialObservation('fake', { read: () => document });
  assert.equal(snapshot.expiresAt, 600_000);
  assert.ok(snapshot.refreshIdentity);
  const lines = [];
  logClaudeCredentialObservation(line => lines.push(line), 'test', { snapshot });
  assert.doesNotMatch(lines.join(''), /never-log/);
  assert.deepEqual(readClaudeCredentialObservation('fake', { read: () => '{never-log-secret' }), {
    state: 'unavailable', expiresAt: null, refreshIdentity: null,
  });
  assert.doesNotThrow(() => logClaudeCredentialObservation(() => { throw Error('sink'); }, 'test', {}));
});

test('#7936: the run observation never reads the operator file, and the renewal diagnostics are gone with the renewal', () => {
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.doesNotMatch(spawnSource, /operator:\s*readClaudeCredentialObservation/);
  assert.match(spawnSource, /_claudeSpawnEnv\.CLAUDE_CONFIG_DIR \? join\(_claudeSpawnEnv\.CLAUDE_CONFIG_DIR, '\.credentials\.json'\) : null/);
  const recovery = readFileSync(new URL('../src/claude-auth-recovery.js', import.meta.url), 'utf8');
  assert.doesNotMatch(recovery, /refresh-request|orbit-recovery-cli-auth-status/);
});
