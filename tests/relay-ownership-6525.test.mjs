import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  RelayOwnershipConflictTracker,
  RelayOwnershipLock,
  relayOwnershipUnavailableError,
  subdomainTakenRetryDelay,
  verifyPersistedTunnelIdentity,
} from '../src/relay-ownership.js';

const scratchRoot = resolve(import.meta.dirname, '..', '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function lockDirectory(t) {
  const directory = mkdtempSync(join(scratchRoot, 'relay-owner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const identity = {
  accountId: 'account-a',
  nodeId: 'node-a',
  subdomain: 'orbit-node-a',
};

test('duplicate local Orbit processes cannot own the same account and node', (t) => {
  const directory = lockDirectory(t);
  const first = new RelayOwnershipLock({ directory, pid: 101, isPidAliveFn: () => true });
  const second = new RelayOwnershipLock({ directory, pid: 202, isPidAliveFn: () => true });

  assert.equal(first.acquire({ ...identity, bootId: 'boot-first' }).ok, true);
  const conflict = second.acquire({ ...identity, bootId: 'boot-second' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.ownershipState, 'external_conflict');
  assert.equal(conflict.holder.bootId, 'boot-first');
  assert.match(conflict.message, /another Orbit process/);
});

test('same-process replacement remains distinct from an external conflicting session', (t) => {
  const directory = lockDirectory(t);
  const owner = new RelayOwnershipLock({ directory, pid: 303, isPidAliveFn: () => true });
  const first = owner.acquire({ ...identity, bootId: 'same-boot' });
  const replacement = owner.acquire({ ...identity, bootId: 'same-boot' });

  assert.equal(first.sameProcess, false);
  assert.equal(replacement.ok, true);
  assert.equal(replacement.sameProcess, true);

  const external = new RelayOwnershipLock({ directory, pid: 404, isPidAliveFn: () => true })
    .acquire({ ...identity, bootId: 'external-boot' });
  assert.equal(external.ok, false);
  assert.equal(external.ownershipState, 'external_conflict');
});

test('clean shutdown releases ownership for the next Orbit process', (t) => {
  const directory = lockDirectory(t);
  const first = new RelayOwnershipLock({ directory, pid: 505, isPidAliveFn: () => true });
  assert.equal(first.acquire({ ...identity, bootId: 'boot-before-shutdown' }).ok, true);
  assert.equal(first.release(), true);

  const next = new RelayOwnershipLock({ directory, pid: 606, isPidAliveFn: () => true });
  assert.equal(next.acquire({ ...identity, bootId: 'boot-after-shutdown' }).ok, true);
});

test('simultaneous startup contenders have exactly one relay owner', async (t) => {
  const directory = lockDirectory(t);
  const contenders = [701, 702, 703, 704].map((pid) => new RelayOwnershipLock({
    directory,
    pid,
    isPidAliveFn: () => true,
  }));
  const results = await Promise.all(contenders.map((owner, index) => Promise.resolve().then(() => owner.acquire({
    ...identity,
    bootId: `race-boot-${index}`,
  }))));

  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => !result.ok && result.ownershipState === 'external_conflict').length, 3);
});

test('stale copied tunnel configuration is blocked before relay startup', () => {
  const mismatch = verifyPersistedTunnelIdentity({
    subdomain: 'copied-subdomain',
    nodeId: 'node-from-other-profile',
    accountId: 'account-a',
  }, {
    nodeId: 'node-a',
    accountId: 'account-a',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'relay_subdomain_node_mismatch');

  const verified = verifyPersistedTunnelIdentity({
    subdomain: 'owned-subdomain',
    nodeId: 'node-a',
    accountId: 'account-a',
  }, {
    nodeId: 'node-a',
    accountId: 'account-a',
  });
  assert.equal(verified.ok, true);
});

test('repeated SUBDOMAIN_TAKEN responses cap backoff without becoming terminal', () => {
  const tracker = new RelayOwnershipConflictTracker({ maxRetries: 3 });
  assert.deepEqual(tracker.recordSubdomainTaken(), { retryCount: 1, terminal: false, backoffCapped: false, stepsUntilCapped: 2 });
  assert.deepEqual(tracker.recordSubdomainTaken(), { retryCount: 2, terminal: false, backoffCapped: false, stepsUntilCapped: 1 });
  assert.deepEqual(tracker.recordSubdomainTaken(), { retryCount: 3, terminal: false, backoffCapped: true, stepsUntilCapped: 0 });
  assert.equal(tracker.recordSubdomainTaken().terminal, false);
  assert.equal(subdomainTakenRetryDelay(1), 5_000);
  assert.equal(subdomainTakenRetryDelay(2), 10_000);
  assert.equal(subdomainTakenRetryDelay(100), 60_000);
});

test('remote builds receive a clear ownership error while relay ownership is unstable', () => {
  const error = relayOwnershipUnavailableError({
    connected: false,
    ownershipState: 'unstable',
    ownershipError: { message: 'subdomain ownership is being retried' },
  });
  assert.equal(error.code, 'RELAY_OWNERSHIP_UNAVAILABLE');
  assert.equal(error.ownershipState, 'unstable');
  assert.match(error.message, /Remote build blocked: relay ownership is unstable/);
  assert.equal(relayOwnershipUnavailableError({ connected: true, ownershipState: 'active' }), null);

  const clientSource = readFileSync(resolve(import.meta.dirname, '..', 'src', 'modules', 'remote-build-client.js'), 'utf8');
  const requestStart = clientSource.indexOf('export function requestRemoteBuild');
  assert.ok(requestStart >= 0);
  assert.match(clientSource.slice(requestStart, requestStart + 1_500), /const ownershipError = getRemoteBuildOwnershipError\(\)/);
  assert.match(clientSource.slice(requestStart, requestStart + 1_500), /reject\(ownershipError\)/);
});

test('production relay startup exposes ownership diagnostics and refuses silent occupied-subdomain startup', () => {
  const relaySource = readFileSync(resolve(import.meta.dirname, '..', 'src', 'relay-client.js'), 'utf8');
  const statusStart = relaySource.indexOf('export function getRelayStatus');
  const statusBody = relaySource.slice(statusStart, statusStart + 1_500);
  for (const field of ['nodeId', 'bootId', 'subdomain', 'ownershipState', 'lastDisconnectReason', 'retryCount']) {
    assert.match(statusBody, new RegExp(`${field}:`), `relay diagnostics must expose ${field}`);
  }
  assert.match(relaySource, /headers\['X-Orbit-Boot-Id'\] = RELAY_BOOT_ID/);
  assert.match(relaySource, /bootId: RELAY_BOOT_ID/);
  assert.doesNotMatch(relaySource, /relayState: 'subdomain_taken_halt'/);
  assert.match(relaySource, /ownershipConflictType: 'stale_or_external_session'/);

  const electronSource = readFileSync(resolve(import.meta.dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.doesNotMatch(electronSource, /subdomain still responding; continuing startup without blocking/);
  assert.match(electronSource, /RELAY OWNERSHIP CONFLICT: persisted subdomain is still occupied/);
  assert.match(electronSource, /nodeId: resolvedNodeId/);
});
