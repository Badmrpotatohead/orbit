import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  RELAY_AUTH_FAILED_STATE,
  RELAY_SIGN_IN_NEEDED,
  RelayReconnectBackoff,
  checkRelayApiKey,
  isRelayAuthFailedClose,
  revalidateRelayCredentials,
  selectOwnApiKeysForCleanup,
} from '../src/relay-auth-recovery.js';

class FakeClock {
  constructor() { this.time = 0; this.nextId = 0; this.timers = new Map(); }
  setTimeout = (callback, delay) => {
    const timer = { id: ++this.nextId, at: this.time + delay, callback, unref() {} };
    this.timers.set(timer.id, timer);
    return timer;
  };
  clearTimeout = (timer) => { if (timer?.id) this.timers.delete(timer.id); };
  advance(ms) {
    const target = this.time + ms;
    for (;;) {
      const next = [...this.timers.values()].filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.time = next.at;
      this.timers.delete(next.id);
      next.callback();
    }
    this.time = target;
  }
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const noSleep = async () => {};

test('AUTH_FAILED is recognised by close code or by reason string', () => {
  assert.equal(isRelayAuthFailedClose(4001, ''), true);
  assert.equal(isRelayAuthFailedClose(4001, Buffer.from('AUTH_FAILED')), true);
  assert.equal(isRelayAuthFailedClose(1008, 'AUTH_FAILED'), true);
  assert.equal(isRelayAuthFailedClose(4003, 'SUBDOMAIN_TAKEN'), false);
  assert.equal(isRelayAuthFailedClose(1006, ''), false);
});

test('AUTH_FAILED re-reads the vault and reconnects with the fresh key, not the captured one', async () => {
  const calls = [];
  const outcome = await revalidateRelayCredentials({
    readJwt: () => 'jwt-1',
    readApiKey: () => 'fake-rotated_key',
    checkKey: async (jwt, key) => { calls.push(['check', jwt, key]); return { status: 'valid' }; },
    regenerateKey: async () => { calls.push(['regenerate']); return { key: 'fake-should_not_happen' }; },
  }, { previousApiKey: 'fake-stale_captured' });

  assert.equal(outcome.action, 'reconnect');
  assert.equal(outcome.apiKey, 'fake-rotated_key');
  assert.equal(outcome.keyChanged, true);
  assert.equal(outcome.regenerated, false);
  assert.deepEqual(calls, [['check', 'jwt-1', 'fake-rotated_key']]);
});

test('AUTH_FAILED regenerates only when the account key list positively lacks the key', async () => {
  let regenerated = 0;
  const missing = await revalidateRelayCredentials({
    readJwt: () => 'jwt-1',
    readApiKey: () => 'fake-gone_key',
    checkKey: async () => ({ status: 'missing' }),
    regenerateKey: async () => { regenerated += 1; return { key: 'fake-new_key' }; },
  }, { previousApiKey: 'fake-gone_key' });
  assert.equal(missing.action, 'reconnect');
  assert.equal(missing.apiKey, 'fake-new_key');
  assert.equal(missing.regenerated, true);
  assert.equal(regenerated, 1);

  // The server maps ANY handshake exception to AUTH_FAILED, so an
  // unverifiable check must not mint (and thereby rotate) a key.
  const unknown = await revalidateRelayCredentials({
    readJwt: () => 'jwt-1',
    readApiKey: () => 'fake-same_key',
    checkKey: async () => ({ status: 'unknown' }),
    regenerateKey: async () => { regenerated += 1; return { key: 'fake-bad' }; },
  }, { previousApiKey: 'fake-same_key' });
  assert.equal(unknown.action, 'reconnect');
  assert.equal(unknown.apiKey, 'fake-same_key');
  assert.equal(unknown.regenerated, false);
  assert.equal(regenerated, 1);
});

test('a missing sign-in token ends in the terminal auth_failed state', async () => {
  const outcome = await revalidateRelayCredentials({
    readJwt: () => null,
    readApiKey: () => 'fake-x',
    checkKey: async () => { throw new Error('must not check without a JWT'); },
    regenerateKey: async () => { throw new Error('must not regenerate without a JWT'); },
  });
  assert.deepEqual(
    { action: outcome.action, lastError: outcome.lastError, relayState: outcome.relayState, reason: outcome.reason },
    { action: 'terminal', lastError: 'Sign-in needed', relayState: 'auth_failed', reason: 'jwt_missing' },
  );
  assert.equal(RELAY_SIGN_IN_NEEDED, 'Sign-in needed');
  assert.equal(RELAY_AUTH_FAILED_STATE, 'auth_failed');
});

test('a sign-in token the account API rejects ends in the terminal auth_failed state', async () => {
  const rejectingFetch = async () => jsonResponse(401, { error: 'invalid token' });
  const outcome = await revalidateRelayCredentials({
    readJwt: () => 'jwt-expired',
    readApiKey: () => 'fake-x',
    checkKey: (jwt, key) => checkRelayApiKey({ fetchImpl: rejectingFetch, apiBase: 'https://api.test', jwt, apiKey: key, sleep: noSleep }),
    regenerateKey: async () => { throw new Error('must not regenerate on a rejected JWT'); },
  });
  assert.equal(outcome.action, 'terminal');
  assert.equal(outcome.relayState, 'auth_failed');
  assert.equal(outcome.lastError, 'Sign-in needed');
  assert.equal(outcome.reason, 'jwt_rejected');

  const regenRejected = await revalidateRelayCredentials({
    readJwt: () => 'jwt-expired',
    readApiKey: () => null,
    checkKey: async () => ({ status: 'valid' }),
    regenerateKey: async () => ({ key: null, jwtRejected: true }),
  });
  assert.equal(regenRejected.action, 'terminal');
  assert.equal(regenRejected.relayState, 'auth_failed');
});

test('checkRelayApiKey classifies the account key list', async () => {
  const list = [{ key_prefix: 'fake-abc' }];
  const ok = await checkRelayApiKey({ fetchImpl: async () => jsonResponse(200, list), apiBase: 'x', jwt: 'j', apiKey: 'fake-abcdef123', sleep: noSleep });
  assert.equal(ok.status, 'valid');
  let calls = 0;
  const missing = await checkRelayApiKey({ fetchImpl: async () => { calls += 1; return jsonResponse(200, list); }, apiBase: 'x', jwt: 'j', apiKey: 'fake-zzzzz999', sleep: noSleep });
  assert.equal(missing.status, 'missing');
  assert.equal(calls, 2, 'a missing key is re-checked once for reflection lag');
  const down = await checkRelayApiKey({ fetchImpl: async () => jsonResponse(503, {}), apiBase: 'x', jwt: 'j', apiKey: 'fake-abcdef', sleep: noSleep });
  assert.equal(down.status, 'unknown');
  const offline = await checkRelayApiKey({ fetchImpl: async () => { throw new Error('ENOTFOUND'); }, apiBase: 'x', jwt: 'j', apiKey: 'fake-abcdef', sleep: noSleep });
  assert.equal(offline.status, 'unknown');
});

test('backoff grows across connect-then-reject cycles instead of staying at attempt #1', () => {
  const clock = new FakeClock();
  const backoff = new RelayReconnectBackoff({
    baseDelayMs: 1_000, maxDelayMs: 60_000, stableMs: 30_000, jitterMs: 0,
    setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout,
  });
  const delays = [];
  for (let i = 0; i < 8; i += 1) {
    backoff.opened();        // relay accepts the transport...
    clock.advance(100);      // ...and rejects it ~100ms later
    backoff.closed();
    delays.push(backoff.next());
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  assert.equal(backoff.attempt, 8);

  // AUTH_FAILED floor applies even to the first attempt.
  const fresh = new RelayReconnectBackoff({ jitterMs: 0, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout });
  assert.equal(fresh.plan({ minDelayMs: 5_000 }).delayMs, 5_000);
  assert.equal(fresh.attempt, 0, 'plan() does not commit an attempt');

  // Only a connection that stays up resets the counter.
  let stable = 0;
  backoff.opened(() => { stable += 1; });
  clock.advance(29_999);
  assert.equal(backoff.attempt, 8);
  clock.advance(1);
  assert.equal(backoff.attempt, 0);
  assert.equal(stable, 1);
  assert.equal(backoff.next(), 1_000);
});

test('409 cleanup only selects this machine\'s own key rows', () => {
  const keys = [
    { id: 'a', label: 'Orbit-DESKTOP-HDP3E97' },
    { id: 'b', label: 'Orbit-Chriss-Mac-mini.local' },
    { id: 'c', label: 'Orbit-DESKTOP-GS8TD8A' },
    { id: 'd', label: 'Ubuntu helper (Ubuntu-24.04)' },
  ];
  assert.deepEqual(selectOwnApiKeysForCleanup(keys, 'Orbit-DESKTOP-HDP3E97').map(k => k.id), ['a']);
  assert.deepEqual(selectOwnApiKeysForCleanup(keys, ''), []);
  assert.deepEqual(selectOwnApiKeysForCleanup(null, 'Orbit-x'), []);
});

test('relay-client routes AUTH_FAILED to credential recovery, not the same-key reconnect', () => {
  const source = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
  const closeStart = source.indexOf("ws.on('close', (code, reason) => {");
  assert.ok(closeStart > 0);
  const closeBody = source.slice(closeStart, source.indexOf("ws.on('error'", closeStart));
  const authIdx = closeBody.indexOf('isRelayAuthFailedClose(code, reasonStr)');
  const takenIdx = closeBody.indexOf('if (code === 4003)');
  assert.ok(authIdx > 0 && authIdx < takenIdx, 'AUTH_FAILED is handled before the generic paths');
  const authBranch = closeBody.slice(authIdx, takenIdx);
  assert.match(authBranch, /_recoverFromAuthFailed\(/);
  assert.doesNotMatch(authBranch, /_scheduleReconnect\(/);

  const openStart = source.indexOf("ws.on('open', () => {");
  const openBody = source.slice(openStart, source.indexOf("ws.on('message'", openStart));
  assert.doesNotMatch(openBody, /_reconnectAttempt = 0;\n\s*_displaced/, 'open no longer resets the retry counter');
  assert.match(openBody, /_reconnectBackoff\.opened\(/);

  const recovery = source.slice(source.indexOf('async function _recoverFromAuthFailed('));
  assert.match(recovery.slice(0, 4000), /getSecret\('sivants-jwt'\)/);
  assert.match(recovery.slice(0, 4000), /getSecret\('sivants-api-key'\)/);
  assert.match(recovery.slice(0, 4000), /relayState: outcome\.relayState/);
});

test('no API-key provisioning path deletes every key on the account', () => {
  for (const rel of ['../src/relay-client.js', '../electron/main.js']) {
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /for \(const k of \(Array\.isArray\(keys\) \? keys : \[\]\)\)/, `${rel} still loops DELETE over all keys`);
    assert.doesNotMatch(source, /async function _ensureSivantsApiKey\(/, `${rel} keeps the delete-all fresh-install path`);
  }
});
