// On a WSL helper node the Agent Sessions content key comes from the credential
// broker, not keytar.
//
// The helper artifact ships without keytar (headless distro, no keyring daemon), so
// content-crypto's `require('keytar')` failed on the node and every launch forwarded
// from the desktop was refused with os-credential-facility-unavailable — after the
// bridge, the roster and the readiness all worked. The node's OS facility is the
// broker, which holds one secret; the content key is HKDF-derived from it under this
// module's own labels, read-only, never minted or written.

import assert from 'node:assert/strict';
import { hkdfSync } from 'node:crypto';
import { test, afterEach } from 'node:test';

import { __setSecureStoreForTests } from '../src/secure-store.js';
import {
  CONTENT_KEY_ACCOUNT,
  CONTENT_KEY_SERVICE,
  getContentKey,
  _resetContentCryptoForTests,
} from '../src/agent-sessions/content-crypto.js';

afterEach(() => {
  __setSecureStoreForTests(null);
  _resetContentCryptoForTests();
});

test('with a broker store the content key is derived from the vault credential, never written', async () => {
  const writes = [];
  __setSecureStoreForTests({
    async get() { return 'vault-credential-abc'; },
    async set(value) { writes.push(value); },
  });
  const result = await getContentKey();
  assert.equal(result.ok, true, JSON.stringify(result));
  const expected = Buffer.from(hkdfSync('sha256', 'vault-credential-abc', CONTENT_KEY_SERVICE, CONTENT_KEY_ACCOUNT, 32));
  assert.ok(result.key.equals(expected), 'key is the HKDF of the broker secret under the content labels');
  assert.equal(writes.length, 0, 'nothing is written to the broker');
});

test('the derived key is stable across processes and distinct from the vault credential', async () => {
  __setSecureStoreForTests({ async get() { return 'vault-credential-abc'; } });
  const first = await getContentKey();
  _resetContentCryptoForTests();
  __setSecureStoreForTests({ async get() { return 'vault-credential-abc'; } });
  const second = await getContentKey();
  assert.ok(first.key.equals(second.key));
  assert.notEqual(first.key.toString('utf8'), 'vault-credential-abc');
  assert.equal(first.key.length, 32);
});

test('a broker with no credential yet refuses honestly instead of minting a key', async () => {
  __setSecureStoreForTests({ async get() { return null; } });
  const result = await getContentKey();
  assert.equal(result.ok, false);
  assert.match(result.reason, /os-credential-read-failed/);
  assert.match(result.reason, /no vault credential yet/);
});
