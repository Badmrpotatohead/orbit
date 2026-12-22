// Tests for the Apollo Setup Arc checklist backend (Phase S.1).
// Exercises the pure logic — detection, schema merge, response shaping,
// and override validation. Does NOT touch ~/.orbit/config.json: it only
// calls functions that operate on passed-in objects, plus markComplete()
// with an unknown id (which rejects before any disk access).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChecklist,
  mergeSetupChecklistDefaults,
  buildChecklistResponse,
  markComplete,
  VALID_AUTH_MODES,
  FOUNDATION_IDS,
  POWER_IDS,
  ALL_IDS,
} from './setup-checklist.js';

const emptyVault = { getSecret: () => null, listSecrets: () => [] };

test('VALID_AUTH_MODES is the exact pinned set', () => {
  assert.deepEqual(VALID_AUTH_MODES, ['subscription', 'api_key', 'sivants_managed']);
});

test('detectChecklist returns every checklist item', async () => {
  const det = await detectChecklist({}, emptyVault);
  for (const id of ALL_IDS) assert.ok(det[id], `missing detection for ${id}`);
});

test('auth_mode_set complete only for a value in VALID_AUTH_MODES', async () => {
  const sub = await detectChecklist({ claudeAuthMode: 'subscription' }, emptyVault);
  assert.equal(sub.auth_mode_set.complete, true);

  const api = await detectChecklist({ claudeAuthMode: 'api_key' }, emptyVault);
  assert.equal(api.auth_mode_set.complete, true);

  const managed = await detectChecklist({ claudeAuthMode: 'sivants_managed' }, emptyVault);
  assert.equal(managed.auth_mode_set.complete, true);

  // FAIL-condition guard: empty string and junk must NOT mark complete.
  const empty = await detectChecklist({ claudeAuthMode: '' }, emptyVault);
  assert.equal(empty.auth_mode_set.complete, false);

  const junk = await detectChecklist({ claudeAuthMode: 'oauth' }, emptyVault);
  assert.equal(junk.auth_mode_set.complete, false);

  const absent = await detectChecklist({}, emptyVault);
  assert.equal(absent.auth_mode_set.complete, false);
});

test('agent_configured falls back to valid claudeAuthMode', async () => {
  const det = await detectChecklist({
    settings: { claudePath: 'Z:\\definitely-missing\\claude.exe' },
    claudeAuthMode: 'subscription',
  }, emptyVault);

  assert.equal(det.agent_configured.complete, true);
});

test('sivants_connected reflects the sivants-node-id vault key', async () => {
  const connected = await detectChecklist({}, {
    getSecret: (k) => (k === 'sivants-node-id' ? 'node-uuid-123' : null),
    listSecrets: () => [],
  });
  assert.equal(connected.sivants_connected.complete, true);
  assert.equal(connected.sivants_connected.method, 'auto');

  const none = await detectChecklist({}, emptyVault);
  assert.equal(none.sivants_connected.complete, false);
});

test('tunnel_active reads config.tunnel.url', async () => {
  const active = await detectChecklist({ tunnel: { url: 'https://x.orbit.sivants.com' } }, emptyVault);
  assert.equal(active.tunnel_active.complete, true);

  const inactive = await detectChecklist({ tunnel: {} }, emptyVault);
  assert.equal(inactive.tunnel_active.complete, false);
});

test('individual_mcp_added reflects mcp_first_call_at', async () => {
  const done = await detectChecklist({ mcp_first_call_at: '2026-05-21T00:00:00.000Z' }, emptyVault);
  assert.equal(done.individual_mcp_added.complete, true);

  const pending = await detectChecklist({}, emptyVault);
  assert.equal(pending.individual_mcp_added.complete, false);
});

test('node_mcp_added and mobile_pwa_installed report unavailable signals', async () => {
  const det = await detectChecklist({}, emptyVault);
  assert.equal(det.node_mcp_added.method, 'unavailable');
  assert.equal(det.mobile_pwa_installed.method, 'unavailable');
});

test('vault_keys_added ignores auto-provisioned Sivants/system keys', async () => {
  const onlySystem = await detectChecklist({}, {
    getSecret: () => null,
    listSecrets: () => [
      { service: 'sivants-node-id', system: false },
      { service: 'sivants-api-key', system: false },
      { service: 'oauth-jwt-secret', system: true },
    ],
  });
  assert.equal(onlySystem.vault_keys_added.complete, false);

  const withUserKey = await detectChecklist({}, {
    getSecret: () => null,
    listSecrets: () => [
      { service: 'sivants-node-id', system: false },
      { service: 'fal-ai', system: false },
    ],
  });
  assert.equal(withUserKey.vault_keys_added.complete, true);
});

test('mergeSetupChecklistDefaults is non-destructive', () => {
  const cfg = {
    setupChecklist: {
      agent_configured: { complete: true, completedAt: '2026-05-01T00:00:00.000Z', override: false },
    },
    setupArcDismissCount: 2,
  };
  const { changed } = mergeSetupChecklistDefaults(cfg);
  assert.equal(changed, true);
  // Existing complete item preserved verbatim.
  assert.equal(cfg.setupChecklist.agent_configured.complete, true);
  assert.equal(cfg.setupChecklist.agent_configured.completedAt, '2026-05-01T00:00:00.000Z');
  // All 10 items now present.
  for (const id of ALL_IDS) assert.ok(cfg.setupChecklist[id], `missing ${id}`);
  // Existing flag preserved; missing flags added.
  assert.equal(cfg.setupArcDismissCount, 2);
  assert.equal(cfg.apolloMinimizeTooltipShown, false);
  assert.equal(cfg.completedFirstLaunch, false);

  // Second merge is a no-op.
  assert.equal(mergeSetupChecklistDefaults(cfg).changed, false);
});

test('buildChecklistResponse computes nextIncomplete and completion flags after onboarding', () => {
  const fresh = { onboardingComplete: true, setupChecklist: {} };
  mergeSetupChecklistDefaults(fresh);
  const r1 = buildChecklistResponse(fresh);
  assert.equal(r1.foundation.length, FOUNDATION_IDS.length);
  assert.equal(r1.power.length, POWER_IDS.length);
  assert.equal(r1.foundationComplete, false);
  assert.equal(r1.allComplete, false);
  assert.equal(r1.nextIncomplete, 'agent_configured');

  // All Foundation complete → nextIncomplete rolls to the first Power item.
  const fdone = { onboardingComplete: true, setupChecklist: {} };
  mergeSetupChecklistDefaults(fdone);
  for (const id of FOUNDATION_IDS) {
    fdone.setupChecklist[id] = { complete: true, completedAt: 'x', override: false };
  }
  const r2 = buildChecklistResponse(fdone);
  assert.equal(r2.foundationComplete, true);
  assert.equal(r2.allComplete, false);
  assert.equal(r2.nextIncomplete, 'node_mcp_added');
});

test('markComplete rejects an unknown id without disk access', () => {
  const result = markComplete('not_a_real_item', true);
  assert.equal(result.error, "Unknown checklist item: 'not_a_real_item'");
  assert.equal(result.ok, undefined);
});
