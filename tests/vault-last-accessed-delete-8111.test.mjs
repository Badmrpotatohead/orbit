import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'orbit-vault-last-accessed-delete-8111-'));
process.env.ORBIT_CONFIG_DIR = root;

const vault = await import('../src/vault.js');
const { vaultKeyPath } = await import('../src/paths.js');

test.after(() => {
  vault.clearVaultRuntimeCache();
  rmSync(root, { recursive: true, force: true });
});

test('deleting a vault key survives a pending lastAccessed flush from an older vault snapshot', async () => {
  mkdirSync(root, { recursive: true });
  writeFileSync(vaultKeyPath, 'test-password-for-last-accessed-delete');
  await vault.setSecret('bridge_token_legacy', 'old-owner-token', 'Legacy owner token');

  // This read schedules a deferred write using the pre-delete vault snapshot.
  assert.equal(vault.getSecret('bridge_token_legacy'), 'old-owner-token');
  assert.equal((await vault.deleteSecret('bridge_token_legacy')).ok, true);

  // Wait for the production debounce to prove the concurrent write cannot
  // resurrect the deleted bridge token.
  await delay(5_100);
  assert.equal(vault.getSecret('bridge_token_legacy'), null);
});
