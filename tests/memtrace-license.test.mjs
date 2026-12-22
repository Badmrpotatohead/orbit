import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  MEMTRACE_SERVER_LICENSE_REFRESH_MS,
  MEMTRACE_SERVER_LICENSE_SERVICE,
  MemtraceLicenseRefresher,
  isMemtraceServerLicenseExpired,
  readMemtraceServerLicenseFromVault,
  serializeMemtraceServerLicensePayload,
} from '../src/modules/memtrace-license.js';
import { createMemtraceLicenseCache } from '../src/modules/memtrace-license-cache.js';

const issued = '2026-07-08T12:00:00.000Z';
const nowMs = Date.parse('2026-07-08T13:00:00.000Z');
const expiredNowMs = Date.parse('2026-07-12T13:00:00.000Z');

function payload(license = 'license-value') {
  return { license, issued_at: issued, ttl_hours: 72 };
}

function makeTimers() {
  const calls = [];
  return {
    calls,
    setTimeoutImpl(fn, delay) {
      calls.push({ fn, delay });
      return { unref() {} };
    },
    clearTimeoutImpl() {},
  };
}

test('memoized license source reuses its value within the TTL and refreshes after invalidation', () => {
  let nowMs = 1_000;
  let resolveCalls = 0;
  const readLicenseSource = createMemtraceLicenseCache({
    ttlMs: 20_000,
    now: () => nowMs,
    resolve: () => `source-${++resolveCalls}`,
  });

  assert.equal(readLicenseSource(), 'source-1');
  nowMs += 19_999;
  assert.equal(readLicenseSource(), 'source-1');
  assert.equal(resolveCalls, 1);

  readLicenseSource.invalidate();
  assert.equal(readLicenseSource(), 'source-2');
  assert.equal(resolveCalls, 2);
});

test('reads only an unexpired server license from vault for daemon startup', () => {
  const raw = serializeMemtraceServerLicensePayload(payload(), nowMs);
  const valid = readMemtraceServerLicenseFromVault((key) => {
    assert.equal(key, MEMTRACE_SERVER_LICENSE_SERVICE);
    return raw;
  }, nowMs);
  assert.equal(valid.license, 'license-value');

  const expired = readMemtraceServerLicenseFromVault(() => raw, expiredNowMs);
  assert.equal(expired, null);
  assert.equal(readMemtraceServerLicenseFromVault(() => raw, expiredNowMs, { allowExpired: true }).license, 'license-value');
});

test('detects Memtrace server license expiry from issued_at plus ttl_hours', () => {
  assert.equal(isMemtraceServerLicenseExpired(payload(), nowMs), false);
  assert.equal(isMemtraceServerLicenseExpired(payload(), expiredNowMs), true);
});

test('daemon start env construction does not perform a network fetch', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _buildMemtraceSpawnEnv()');
  const end = source.indexOf('function _memtraceVersionCheck', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = source.slice(start, end);
  assert.equal(block.includes('fetch('), false);
  assert.match(block, /_buildMemtraceSpawnEnvSync\(\)/);
});

test('license rejection is classified without including a license value in diagnostics', async () => {
  const { classifyMemtraceImmediateExitFailure } = await import('../src/memtrace-startup-helpers.js');
  const failure = classifyMemtraceImmediateExitFailure({ code: 1, output: 'license expired: secret-license-value' });
  assert.equal(failure.kind, 'license-invalid');
  assert.doesNotMatch(failure.message, /secret-license-value/);
});

test('stress (a): cold start with no cache and no network keeps daemon unlicensed and retains empty cache', async () => {
  const timers = makeTimers();
  let stored = null;
  let restarted = false;
  const refresher = new MemtraceLicenseRefresher({
    apiBaseUrl: 'https://api.test',
    getJwt: async () => 'jwt',
    getCached: async () => stored,
    setCached: async (value) => { stored = value; },
    clearCached: async () => { stored = null; },
    fetchImpl: async () => { throw new Error('timeout'); },
    onLicenseStored: async () => { restarted = true; },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    now: () => nowMs,
  });

  const result = await refresher.refresh();
  assert.equal(result.transient, true);
  assert.equal(stored, null);
  assert.equal(restarted, false);
  assert.equal(timers.calls.at(-1).delay, 30_000);
});

test('stress (b): cold start with valid cache skips network and remains licensed from vault', async () => {
  const timers = makeTimers();
  const stored = payload();
  let fetched = false;
  const refresher = new MemtraceLicenseRefresher({
    apiBaseUrl: 'https://api.test',
    getJwt: async () => 'jwt',
    getCached: async () => stored,
    fetchImpl: async () => { fetched = true; throw new Error('should not fetch'); },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    now: () => nowMs,
  });

  const result = await refresher.refresh();
  assert.equal(result.skipped, 'cache-valid');
  assert.equal(fetched, false);
  assert.equal(timers.calls.at(-1).delay, MEMTRACE_SERVER_LICENSE_REFRESH_MS);
});

test('stress (c): 200 while daemon is unlicensed stores encrypted-vault payload and requests lifecycle restart', async () => {
  let stored = null;
  let restarted = false;
  const refresher = new MemtraceLicenseRefresher({
    apiBaseUrl: 'https://api.test',
    getJwt: async () => 'jwt',
    getCached: async () => null,
    setCached: async (value) => { stored = value; },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.test/memtrace/license');
      assert.equal(options.headers.Authorization, 'Bearer jwt');
      return { ok: true, status: 200, json: async () => payload('server-license') };
    },
    onLicenseStored: async () => { restarted = true; },
    setTimeoutImpl: makeTimers().setTimeoutImpl,
    clearTimeoutImpl: () => {},
    now: () => nowMs,
  });

  const result = await refresher.refresh();
  assert.equal(result.stored, true);
  assert.equal(JSON.parse(stored).license, 'server-license');
  assert.equal(restarted, true);
});

test('stress (d): 403 with cache clears cached license and requests unlicensed lifecycle restart', async () => {
  let stored = payload();
  let restarted = false;
  const refresher = new MemtraceLicenseRefresher({
    apiBaseUrl: 'https://api.test',
    getJwt: async () => 'jwt',
    getCached: async () => stored,
    clearCached: async () => { stored = null; },
    fetchImpl: async () => ({ ok: false, status: 403 }),
    onLicenseRevoked: async () => { restarted = true; },
    setTimeoutImpl: makeTimers().setTimeoutImpl,
    clearTimeoutImpl: () => {},
    now: () => expiredNowMs,
  });

  const result = await refresher.refresh();
  assert.equal(result.revoked, true);
  assert.equal(stored, null);
  assert.equal(restarted, true);
});

test('stress (e): network timeout with expired cache keeps last known payload and backs off', async () => {
  const timers = makeTimers();
  const stored = payload();
  let cleared = false;
  const refresher = new MemtraceLicenseRefresher({
    apiBaseUrl: 'https://api.test',
    getJwt: async () => 'jwt',
    getCached: async () => stored,
    clearCached: async () => { cleared = true; },
    fetchImpl: async () => { throw new Error('timeout'); },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    now: () => expiredNowMs,
  });

  const result = await refresher.refresh();
  assert.equal(result.transient, true);
  assert.equal(cleared, false);
  assert.equal(stored.license, 'license-value');
  assert.equal(timers.calls.at(-1).delay, 30_000);
});
