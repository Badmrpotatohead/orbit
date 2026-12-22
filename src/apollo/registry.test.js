// ============================================================
// Orbit — Apollo registry tests (Phase 0)
// ============================================================
// Run via: node --test src/apollo/registry.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { BINDINGS, getBindingMetadata, assertAllBindingsDeclared, validateBindingMetadata } from './registry.js';

const ALL_EXPECTED = [
  // Read (10 - gitStatus + openFile)
  'orbit.status', 'orbit.completions', 'orbit.queueList', 'orbit.serverStatus',
  'orbit.sandboxStatus', 'orbit.readFile', 'orbit.listFiles', 'orbit.getContextFiles',
  'orbit.gitStatus', 'orbit.openFile',
  // Native SQL query tools (static fallback is Operate; classifyPlan computes Read per SELECT)
  'orbit_neon_query', 'orbit_supabase_query',
  // Queue (3)
  'orbit.queuePrompt', 'orbit.cancelPrompt', 'orbit.approvePrompt',
  'orbit.saveOnboardingChoices', 'orbit.setOnboardingPath',
  // Operate (6 + embedImage reclassification — gitAddCommitPush added Phase 3)
  'orbit.startServer', 'orbit.stopServer', 'orbit.createSandboxSession',
  'orbit.promoteSandbox', 'orbit.discardSandbox', 'orbit.gitAddCommitPush',
  'orbit.generateMcpSetupDoc',
  // Build (2)
  'orbit.triggerBuild', 'orbit.triggerDeploy',
  // Generate (1) + Operate reclassification (1)
  'orbit.generateImage', 'orbit.embedImage',
  // ── Image Studio HTTP surface (IS Prompt #195) ─────────────────────────
  // Read (14)
  'is.getProjects', 'is.getSettings', 'is.getCredits', 'is.getTransactions',
  'is.getCostTable', 'is.getImgPricing', 'is.getVideoPricing',
  'is.listPasses', 'is.listVideos', 'is.listWorlds',
  'is.listIconSessions', 'is.listCharacters',
  'is.health', 'is.getProviderStatus',
  // Queue (7)
  'is.saveProjects', 'is.saveIconSession', 'is.setActiveIconSession',
  'is.createCharacter', 'is.updateCharacter',
  'is.savePassMetadata', 'is.saveWinners',
  // Operate - generation (8)
  'is.generateImages', 'is.generateVideo', 'is.generateIconBatch',
  'is.refineImage', 'is.upscaleImage',
  'is.worldGenStart', 'is.worldGenExpand', 'is.skyboxGenerate',
  'is.editorKontextEdit', 'is.editorInpaint', 'is.editorOutpaint', 'is.editorRestorePhoto',
  // Operate - destructive / billing (7)
  'is.cancelGeneration', 'is.cancelIconGeneration',
  'is.deletePass', 'is.deleteWorld', 'is.deleteCharacter',
  'is.deleteIconGeneration', 'is.topupCredits',
];

// ── Completeness ───────────────────────────────────────────────────────────

test('all expected bindings exist in BINDINGS', () => {
  for (const name of ALL_EXPECTED) {
    assert.ok(BINDINGS[name], `Missing binding: ${name}`);
  }
  assert.equal(Object.keys(BINDINGS).length, ALL_EXPECTED.length, `Expected exactly ${ALL_EXPECTED.length} bindings`);
});

// ── Explicit reclassification (spec line 210) ──────────────────────────────

test('embedImage.tier is "Operate" (not "Generate")', () => {
  assert.equal(BINDINGS['orbit.embedImage'].tier, 'Operate');
});

// ── affectsProduction ─────────────────────────────────────────────────────

test('production-affecting bindings are explicit', () => {
  const productionAffecting = Object.values(BINDINGS)
    .filter(b => b.affectsProduction)
    .map(b => b.name)
    .sort();
  assert.deepEqual(productionAffecting, [
    'orbit.gitAddCommitPush', 'orbit.promoteSandbox', 'orbit.triggerBuild', 'orbit.triggerDeploy',
    'orbit_neon_query', 'orbit_supabase_query',
  ]);
});

// ── Cross-checked invariant: destructive+batchable ─────────────────────────

test('every destructive:true entry has batchable:false', () => {
  for (const meta of Object.values(BINDINGS)) {
    if (meta.destructive) {
      assert.equal(
        meta.batchable, false,
        `${meta.name}: destructive:true but batchable:${meta.batchable}`
      );
    }
  }
});

// ── validateBindingMetadata rejections ────────────────────────────────────

test('validateBindingMetadata rejects affectsProduction:true with tier:Read', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'test.bad', tier: 'Read', affectsProduction: true,
      destructive: false, batchable: true, watchTimeout: null, surfaceableEvents: [], parameters: [],
    }),
    /affectsProduction/
  );
});

test('validateBindingMetadata rejects batchable:true with destructive:true', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'test.bad', tier: 'Operate', affectsProduction: false,
      destructive: true, batchable: true, watchTimeout: null, surfaceableEvents: [], parameters: [],
    }),
    /batchable/
  );
});

test('validateBindingMetadata rejects watchTimeout set on Read tier', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'test.bad', tier: 'Read', affectsProduction: false,
      destructive: false, batchable: true, watchTimeout: 60_000, surfaceableEvents: [], parameters: [],
    }),
    /watchTimeout/
  );
});

test('validateBindingMetadata rejects watchTimeout set on Queue tier', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'test.bad', tier: 'Queue', affectsProduction: false,
      destructive: false, batchable: false, watchTimeout: 60_000, surfaceableEvents: [], parameters: [],
    }),
    /watchTimeout/
  );
});

test('validateBindingMetadata rejects unknown tier', () => {
  assert.throws(
    () => validateBindingMetadata({
      name: 'test.bad', tier: 'Unknown', affectsProduction: false,
      destructive: false, batchable: true, watchTimeout: null, surfaceableEvents: [], parameters: [],
    }),
    /unknown tier/
  );
});

// ── assertAllBindingsDeclared ──────────────────────────────────────────────

test('assertAllBindingsDeclared throws for unknown name', () => {
  assert.throws(() => assertAllBindingsDeclared(['orbit.bogus']), /orbit\.bogus/);
});

test('assertAllBindingsDeclared does not throw for valid names', () => {
  assert.doesNotThrow(() => assertAllBindingsDeclared(['orbit.status', 'orbit.queuePrompt']));
});

// ── getBindingMetadata ────────────────────────────────────────────────────

test('getBindingMetadata returns metadata for known binding', () => {
  const meta = getBindingMetadata('orbit.status');
  assert.ok(meta);
  assert.equal(meta.name, 'orbit.status');
  assert.equal(meta.tier, 'Read');
});

test('getBindingMetadata returns safe static SQL query bindings', () => {
  for (const binding of ['orbit_neon_query', 'orbit_supabase_query']) {
    const meta = getBindingMetadata(binding);
    assert.ok(meta);
    assert.equal(meta.tier, 'Operate');
    assert.equal(meta.affectsProduction, true);
    assert.equal(meta.batchable, false);
  }
});

test('getBindingMetadata returns null for unknown binding', () => {
  assert.equal(getBindingMetadata('orbit.bogus'), null);
});

// ── Module load health ────────────────────────────────────────────────────

test('module load does not throw (registry passes its own load-time validator)', () => {
  // The fact that this file imported without error proves BINDINGS is valid.
  assert.ok(true);
});
