// loadConfig must not rewrite config.json on every read (2026-07-30).
//
// loadConfig runs a batch of migrations and calls saveConfig if ANY of them
// reports a change. A migration that reports a change it did not make therefore
// turns every READ into a WRITE.
//
// applyApiPricingDefaults did exactly that. Its legacy-refresh test asks "are
// this model's rates still at the LEGACY defaults?" by iterating the LEGACY
// keys only. For gemini-3.5-flash-lite the legacy rates (input 0.30,
// output 2.50) are identical to the current defaults — the newer table only
// ADDED cachedInput. The test stayed true after every refresh, so the entry was
// rewritten with the value it already held and `changed` came back true forever.
//
// Measured against the live config: ~125KB of byte-identical JSON rewritten on
// every loadConfig, taking the config write lock each time. Under load that
// starved the lock, stalled the Electron main process ~19s, and crashed with
// "Timed out waiting for config write lock".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(root, 'src/config.js'), 'utf8');

function extractFunction(name) {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  assert.ok(m, `${name} must exist`);
  const open = src.indexOf('{', m.index);
  let depth = 1, i = open + 1, q = null, esc = false;
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (esc) { esc = false; continue; }
    if (q) { if (c === '\\') { esc = true; } else if (c === q) { q = null; } continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') depth++; else if (c === '}') depth--;
  }
  return src.slice(m.index, i);
}

function extractObjectLiteral(name) {
  const m = new RegExp(`\\b(?:export\\s+)?const\\s+${name}\\s*=\\s*\\{`).exec(src);
  assert.ok(m, `${name} must exist`);
  const open = src.indexOf('{', m.index);
  let depth = 1, i = open + 1;
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (c === '{') depth++; else if (c === '}') depth--;
  }
  return src.slice(open, i);
}

// Run the REAL migration against a caller-supplied config object.
function harness() {
  const body = `
    const DEFAULT_API_PRICING = ${extractObjectLiteral('DEFAULT_API_PRICING')};
    const LEGACY_DEFAULT_API_PRICING = ${extractObjectLiteral('LEGACY_DEFAULT_API_PRICING')};
    ${extractFunction('_samePricingEntry')}
    ${extractFunction('applyApiPricingDefaults')}
    return { applyApiPricingDefaults, DEFAULT_API_PRICING };
  `;
  // eslint-disable-next-line no-new-func
  return new Function(body)();
}

test('a fresh config is migrated once and reports the change', () => {
  const { applyApiPricingDefaults } = harness();
  const cfg = {};
  assert.equal(applyApiPricingDefaults(cfg), true, 'first run must populate defaults');
  assert.ok(cfg.apiPricing && typeof cfg.apiPricing === 'object');
});

// The regression: settling must be idempotent, or every read becomes a write.
test('a settled config reports NO change, on every subsequent call', () => {
  const { applyApiPricingDefaults } = harness();
  const cfg = {};
  applyApiPricingDefaults(cfg);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      applyApiPricingDefaults(cfg), false,
      `call ${i + 2} reported a change on an already-settled config — loadConfig would saveConfig here`,
    );
  }
});

// The specific entry that looped: its legacy rates equal its current rates, so
// the "still at legacy defaults?" test is permanently true.
test('a model whose legacy rates equal its current rates does not loop', () => {
  const { applyApiPricingDefaults, DEFAULT_API_PRICING } = harness();
  const key = 'gemini-3.5-flash-lite';
  assert.ok(DEFAULT_API_PRICING[key], `${key} must still be in the pricing table`);
  const cfg = { apiPricing: { ...DEFAULT_API_PRICING, [key]: { ...DEFAULT_API_PRICING[key] } } };
  assert.equal(applyApiPricingDefaults(cfg), false, `${key} must not be refreshed with the value it already holds`);
  assert.deepEqual(cfg.apiPricing[key], DEFAULT_API_PRICING[key]);
});

// Real upgrades must still apply — the fix must not freeze pricing in place.
test('a model genuinely still on legacy rates IS upgraded', () => {
  const { applyApiPricingDefaults, DEFAULT_API_PRICING } = harness();
  const key = 'gemini-2.5-flash'; // legacy 0.15/0.60 vs default 0.30/2.50
  const cfg = { apiPricing: { ...DEFAULT_API_PRICING, [key]: { input: 0.15, output: 0.60 } } };
  assert.equal(applyApiPricingDefaults(cfg), true, 'a real legacy entry must still be refreshed');
  assert.deepEqual(cfg.apiPricing[key], DEFAULT_API_PRICING[key]);
  // ...and then settle.
  assert.equal(applyApiPricingDefaults(cfg), false, 'the upgrade must settle on the next call');
});

test('a user-customised rate is left alone and does not loop', () => {
  const { applyApiPricingDefaults, DEFAULT_API_PRICING } = harness();
  const key = 'gemini-2.5-pro';
  const custom = { input: 99, output: 123 };
  const cfg = { apiPricing: { ...DEFAULT_API_PRICING, [key]: { ...custom } } };
  applyApiPricingDefaults(cfg);
  assert.deepEqual(cfg.apiPricing[key], custom, 'a custom rate must not be overwritten');
  assert.equal(applyApiPricingDefaults(cfg), false, 'and must not report a change forever');
});
