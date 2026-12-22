// #6618 — Cross-table model pricing consistency.
//
// WHY THIS FILE EXISTS
// Orbit carries several model price tables in different units. For ten days
// gpt-5.6-luna was priced $0.20/$1.20 per 1M in config.js, in model-rates.js,
// and in the JSON catalog — and $0.75/$4.50 in PRICING_OVERRIDES, which
// resolveApiUsageRates consults FIRST. Every recorded OpenAI cost on Luna was
// therefore 3.75x high, and no test noticed because each table was only ever
// asserted against itself.
//
// This suite asserts the tables against EACH OTHER. A new disagreement on a
// shared model key fails here. A resolved one fails here too, so the ledger of
// known-unresolved divergences below cannot silently rot.

import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_API_PRICING } from '../src/config.js';
import {
  CATALOG_DERIVED_OVERRIDE_KEYS,
  DEFAULT_MODEL_PRICE_TABLE,
  hasModelPricing,
  loadModelPriceTable,
  PRICING_OVERRIDES,
} from '../src/model-prices.js';
import { MODEL_RATES } from '../src/model-rates.js';
import { calculateApiUsageCost } from '../src/api-usage-cost.js';

const RATE_FIELDS = ['input', 'output', 'cachedInput', 'cacheWriteInput', 'cacheWrite1hInput'];

// Every comparison happens in USD per 1M tokens. The per-token tables are
// scaled UP at this boundary and nowhere else — that direction is deliberate,
// because scaling the per-million tables down would round tiny cached rates
// into each other and hide exactly the drift this suite is meant to catch.
const PER_TOKEN = 'per-token';
const PER_MILLION = 'per-million';

const SOURCES = [
  { name: 'config.js DEFAULT_API_PRICING', unit: PER_MILLION, table: DEFAULT_API_PRICING },
  { name: 'model-prices.js PRICING_OVERRIDES', unit: PER_TOKEN, table: PRICING_OVERRIDES },
  { name: 'data/model-prices.json catalog', unit: PER_TOKEN, table: DEFAULT_MODEL_PRICE_TABLE },
  { name: 'model-rates.js MODEL_RATES', unit: PER_MILLION, table: MODEL_RATES },
];

// Round hard enough that 1e-7*1e6 and 0.1 compare equal, but not so hard that a
// real cached-rate difference (e.g. $0.03 vs $0.05 / 1M) disappears.
function perMillion(value, unit) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.round((unit === PER_TOKEN ? n * 1_000_000 : n) * 1e6) / 1e6;
}

function entryFor(source, model) {
  const table = source.table;
  const entry = table[model];
  if (!entry || typeof entry !== 'object') return null;
  const out = {};
  for (const field of RATE_FIELDS) {
    const value = perMillion(entry[field], source.unit);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

function allModelKeys() {
  const keys = new Set();
  for (const source of SOURCES) {
    for (const key of Object.keys(source.table)) {
      if (key === '_updatedAt') continue;
      if (!source.table[key] || typeof source.table[key] !== 'object') continue;
      keys.add(key);
    }
  }
  return [...keys].sort();
}

// Returns sorted "model.field" ids where two or more sources both DEFINE the
// field and disagree. A field simply absent from a table is not a conflict —
// MODEL_RATES omits cachedInput almost everywhere and that is by design.
function findConflicts() {
  const conflicts = [];
  const detail = new Map();
  for (const model of allModelKeys()) {
    for (const field of RATE_FIELDS) {
      const seen = [];
      for (const source of SOURCES) {
        const entry = entryFor(source, model);
        if (!entry || entry[field] === undefined) continue;
        seen.push({ source: source.name, value: entry[field] });
      }
      if (seen.length < 2) continue;
      const distinct = new Set(seen.map(s => s.value));
      if (distinct.size <= 1) continue;
      const id = `${model}.${field}`;
      conflicts.push(id);
      detail.set(id, seen);
    }
  }
  conflicts.sort();
  return { conflicts, detail };
}

// ─── The ledger of KNOWN, UNRESOLVED divergences ────────────────────────────
// Each entry needs a reason. Nothing goes in here because it is inconvenient.
// Resolving one means DELETING its line, which is the point — the second
// assertion below fails if a listed divergence has quietly gone away.
//
// EMPTY as of #6619 (2026-08-24). #6618 left thirteen entries open because no
// in-repo comment or commit cited published pricing for either side. #6619
// went to the providers' own pricing pages and resolved all thirteen. What the
// published rates showed, and which side was stale:
//
//   claude-fable-5.input/.output        BOTH sides were wrong.
//     Published $10/$50 (platform.claude.com/docs/en/about-claude/pricing).
//     config.js + PRICING_OVERRIDES said $5/$25 (the Opus tier); MODEL_RATES
//     said $15/$75 (the RETIRED Opus 4.1 tier). All three now say $10/$50.
//     This is the only one of the thirteen that touched billing: overrides win
//     in resolveApiUsageRates, so every imputed Fable 5 cost was half-price.
//   claude-opus-4-7.input/.output       MODEL_RATES was stale.
//   claude-opus-4-8.input/.output       MODEL_RATES was stale.
//     Published $5/$25; MODEL_RATES carried the retired Opus 4.1 $15/$75.
//   claude-haiku-4-5.input/.output      MODEL_RATES was stale.
//     Published $1.00/$5.00; MODEL_RATES carried the retired Haiku 3.5
//     $0.80/$4.00. The retired-tier pattern across all four rows is why they
//     read as one block that was never moved off the previous generation.
//   gemini-3.1-pro-preview.input/.output   MODEL_RATES was stale.
//     Published $2/$12 for prompts <= 200k (ai.google.dev/gemini-api/docs/
//     pricing). PRICING_OVERRIDES was already right; MODEL_RATES held the
//     Gemini 2.5 Pro $1.25/$5.00.
//   gemini-3.5-flash-lite.cachedInput      config.js was stale.
//     Published context-caching price $0.03; config.js held an unsourced $0.05.
//   o3.input/.output                    MODEL_RATES was stale.
//     Published $2/$8 (developers.openai.com/api/docs/pricing). The catalog was
//     already right; MODEL_RATES held the pre-cut $10/$40.
//
// Note that "MODEL_RATES was stale" is not "harmless". That table feeds chat
// cost DISPLAY and the coordinator advisor's calcMsgCost, so a 3x error there
// is a 3x error in what the user is shown and in what the advisor reasons over.
const KNOWN_DIVERGENCES = Object.freeze([]);

function describe(id, detail) {
  const rows = (detail.get(id) || []).map(s => `      ${s.source} = ${s.value}`).join('\n');
  return `  ${id}\n${rows}`;
}

test('no NEW pricing disagreement exists between the model price tables', () => {
  const { conflicts, detail } = findConflicts();
  const known = new Set(KNOWN_DIVERGENCES);

  const unexpected = conflicts.filter(id => !known.has(id));
  assert.deepEqual(
    unexpected,
    [],
    'A model price drifted between tables. Fix the stale side, or — only with a '
    + 'cited published rate — add it to KNOWN_DIVERGENCES with a reason:\n'
    + unexpected.map(id => describe(id, detail)).join('\n'),
  );

  const stale = KNOWN_DIVERGENCES.filter(id => !conflicts.includes(id));
  assert.deepEqual(
    stale,
    [],
    'These divergences are listed as known but the tables now agree. Delete '
    + `them from KNOWN_DIVERGENCES: ${stale.join(', ')}`,
  );
});

test('catalog-derived overrides are generated from the catalog, never retyped', () => {
  for (const key of CATALOG_DERIVED_OVERRIDE_KEYS) {
    const catalog = DEFAULT_MODEL_PRICE_TABLE[key];
    assert.ok(catalog, `${key} is listed as catalog-derived but the catalog does not carry it`);
    assert.deepEqual(
      PRICING_OVERRIDES[key],
      catalog,
      `${key} must be identical to its catalog entry — it is meant to be derived, not copied`,
    );
  }
});

test('no model is hand-written in BOTH the catalog and the override map', () => {
  const derived = new Set(CATALOG_DERIVED_OVERRIDE_KEYS);
  const doubled = Object.keys(PRICING_OVERRIDES)
    .filter(key => DEFAULT_MODEL_PRICE_TABLE[key] && !derived.has(key))
    .sort();
  assert.deepEqual(
    doubled,
    [],
    'These models exist in the catalog AND as a standalone override entry, which '
    + 'is the exact shape that let gpt-5.6-luna drift. Add them to '
    + `CATALOG_DERIVED_OVERRIDE_KEYS: ${doubled.join(', ')}`,
  );
});

test('per-token and per-million tables are not mixed up', () => {
  // A unit slip is a 1,000,000x error and would otherwise read as a plausible
  // number. No real model costs $1+ per single token, and none costs under
  // $0.0001 per 1M tokens (except deliberately free local models).
  for (const source of SOURCES) {
    for (const model of Object.keys(source.table)) {
      const entry = source.table[model];
      if (!entry || typeof entry !== 'object') continue;
      for (const field of ['input', 'output']) {
        const raw = Number(entry[field]);
        if (!Number.isFinite(raw) || raw === 0) continue;
        if (source.unit === PER_TOKEN) {
          assert.ok(raw < 0.001, `${source.name}/${model}.${field} = ${raw} looks like a per-1M rate in a per-token table`);
        } else {
          assert.ok(raw >= 0.001, `${source.name}/${model}.${field} = ${raw} looks like a per-token rate in a per-1M table`);
        }
      }
    }
  }
});

test('gpt-5.6-luna is $0.20 / $1.20 per 1M in every table that prices it', () => {
  for (const source of SOURCES) {
    const entry = entryFor(source, 'gpt-5.6-luna');
    if (!entry) continue;
    assert.equal(entry.input, 0.20, `${source.name} has the wrong Luna input rate`);
    assert.equal(entry.output, 1.20, `${source.name} has the wrong Luna output rate`);
  }
  // The specific shadowing that caused the bug: the override map is read first.
  assert.equal(perMillion(PRICING_OVERRIDES['gpt-5.6-luna'].input, PER_TOKEN), 0.20);
  assert.equal(perMillion(PRICING_OVERRIDES['gpt-5.6-luna'].output, PER_TOKEN), 1.20);
});

test('Muse Wonder API pricing is $4.00 / $0.20 cached / $20.00 per 1M across Orbit tables', () => {
  for (const source of SOURCES) {
    const entry = entryFor(source, 'muse-wonder-1.0');
    assert.ok(entry, `${source.name} must include Muse Wonder pricing`);
    assert.deepEqual(entry, { input: 4.00, output: 20.00, cachedInput: 0.20 }, source.name);
  }
});

test('Muse Spark and GLM-5.3-FlashX prices agree across Orbit tables', () => {
  const expected = {
    'muse-spark-1.3': { input: 1.25, output: 4.25, cachedInput: 0.15 },
    'muse-spark-1.3-contributor': { input: 0.10, output: 0.20, cachedInput: 0.002 },
    'glm-5.3-flashx': { input: 0.37, output: 1.25, cachedInput: 0.075 },
  };
  for (const [model, rates] of Object.entries(expected)) {
    for (const source of SOURCES) {
      assert.deepEqual(entryFor(source, model), rates, `${source.name}: ${model}`);
    }
  }
});

test('Claude Sonnet 5.5 cache reads use Anthropic’s $0.10 per 1M rate in every resolver table', () => {
  for (const source of SOURCES) {
    const entry = entryFor(source, 'claude-sonnet-5-5');
    assert.ok(entry, `${source.name} must include Claude Sonnet 5.5 pricing`);
    assert.deepEqual(entry, { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 }, source.name);
  }

  // Prove the actual usage resolver applies cached-input pricing from the
  // canonical catalog, not a stale per-million fallback or legacy override.
  const cost = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'claude-sonnet-5-5',
    promptTokens: 1_000_000,
    completionTokens: 0,
    cacheReadInputTokens: 1_000_000,
    at: Date.parse('2026-10-24T12:00:00Z'),
  });
  assert.ok(Math.abs(cost - 0.10) < 1e-12, `expected $0.10, got $${cost}`);
});

test('gpt-5.6-terra is $2.00 / $12.00 per 1M in every table that prices it', () => {
  for (const source of SOURCES) {
    const entry = entryFor(source, 'gpt-5.6-terra');
    if (!entry) continue;
    assert.equal(entry.input, 2.00, `${source.name} has the wrong Terra input rate`);
    assert.equal(entry.output, 12.00, `${source.name} has the wrong Terra output rate`);
  }
});

test('gpt-6.1-sol preserves every official short- and long-context rate across tables', () => {
  const expectedShort = { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50 };
  const expectedLong = { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00 };
  for (const source of SOURCES) {
    const entry = entryFor(source, 'gpt-6.1-sol');
    assert.deepEqual(entry, expectedShort, `${source.name} has incorrect standard short-context rates`);
  }
  assert.deepEqual(DEFAULT_API_PRICING['gpt-6.1-sol'].longContext, expectedLong);
  assert.deepEqual(MODEL_RATES['gpt-6.1-sol'].longContext, expectedLong);
  const catalogLong = DEFAULT_MODEL_PRICE_TABLE['gpt-6.1-sol'].pricingTiers.long_context;
  assert.deepEqual(Object.fromEntries(
    Object.entries(catalogLong).map(([field, value]) => [field, perMillion(value, PER_TOKEN)]),
  ), expectedLong);
});

test('Claude Haiku 5.5 preserves official context, cache-duration, and batch tiers', () => {
  const expectedShort = { input: 0.10, output: 0.50, cachedInput: 0.01, cacheWriteInput: 0.125, cacheWrite1hInput: 0.20 };
  const expectedLong = { input: 0.50, output: 2.50, cachedInput: 0.05, cacheWriteInput: 0.625, cacheWrite1hInput: 1.00 };
  for (const source of SOURCES) {
    const entry = entryFor(source, 'claude-haiku-5-5');
    assert.deepEqual(entry, expectedShort, `${source.name} has incorrect standard short-context rates`);
  }
  assert.deepEqual(DEFAULT_API_PRICING['claude-haiku-5-5'].longContext, expectedLong);
  assert.deepEqual(MODEL_RATES['claude-haiku-5-5'].longContext, expectedLong);
  const catalogLong = DEFAULT_MODEL_PRICE_TABLE['claude-haiku-5-5'].pricingTiers.long_context;
  assert.deepEqual(Object.fromEntries(
    Object.entries(catalogLong).map(([field, value]) => [field, perMillion(value, PER_TOKEN)]),
  ), expectedLong);
  assert.deepEqual(DEFAULT_API_PRICING['claude-haiku-5-5'].batch, {
    shortContext: { input: 0.05, output: 0.25, cachedInput: 0.005, cacheWriteInput: 0.0625, cacheWrite1hInput: 0.10 },
    longContext: { input: 0.25, output: 1.25, cachedInput: 0.025, cacheWriteInput: 0.3125, cacheWrite1hInput: 0.50 },
  });
  assert.deepEqual(MODEL_RATES['claude-haiku-5-5'].batch, DEFAULT_API_PRICING['claude-haiku-5-5'].batch);
});

test('a real inflated api_usage row now costs the corrected amount', () => {
  // Values back-solved from a live api_usage row. Before the fix this returned
  // $0.00129975 — exactly 3.75x — because PRICING_OVERRIDES shadowed the
  // correct rate that config.js was already carrying.
  const cost = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gpt-5.6-luna',
    promptTokens: 317,
    completionTokens: 236,
    at: Date.parse('2026-08-24T12:00:00Z'),
  });
  assert.ok(Math.abs(cost - 0.0003466) < 1e-12, `expected 0.0003466, got ${cost}`);
  assert.ok(cost < 0.00129975, 'the 3.75x inflation is back');
});

// MiniMax's current official pricing page lists permanently discounted rates:
// context <=512K, standard priority: $0.30 input / $1.20 output / $0.06
// cache-read per 1M tokens. Long-context and priority rates are retained as tiers.
test('MiniMax-M3 resolves through pricing at the official <=512K standard tier', () => {
  assert.ok(hasModelPricing(loadModelPriceTable(), 'MiniMax-M3'));
  const entry = PRICING_OVERRIDES['minimax-m3'];
  assert.ok(entry, 'minimax-m3 must be keyed in PRICING_OVERRIDES');
  assert.equal(perMillion(entry.input, PER_TOKEN), 0.30);
  assert.equal(perMillion(entry.output, PER_TOKEN), 1.20);
  assert.equal(perMillion(entry.cachedInput, PER_TOKEN), 0.06);
  assert.deepEqual(MODEL_RATES['MiniMax-M3'], { input: 0.30, output: 1.20, cachedInput: 0.06 });
  assert.deepEqual(DEFAULT_API_PRICING['minimax-m3'], { input: 0.30, output: 1.20, cachedInput: 0.06 });

  const cost = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'MiniMax-M3',
    promptTokens: 512_000,
    completionTokens: 0,
    cacheReadInputTokens: 512_000,
  });
  assert.ok(Math.abs(cost - 0.03072) < 1e-12, `expected $0.03072, got $${cost}`);
});

test('MiniMax M3.1 Flash has its published direct API rates in every cost source', () => {
  assert.ok(hasModelPricing(loadModelPriceTable(), 'MiniMax-M3.1-Flash'));
  assert.deepEqual(MODEL_RATES['MiniMax-M3.1-Flash'], { input: 0.15, output: 0.60, cachedInput: 0.015 });
  assert.deepEqual(DEFAULT_API_PRICING['minimax-m3.1-flash'], { input: 0.15, output: 0.60, cachedInput: 0.015 });
});

test('Gemini 4 Argon keeps introductory and dated service tiers in the catalog', () => {
  const expectedIntro = { input: 2.00, output: 10.00, cachedInput: 0.10 };
  for (const source of SOURCES) {
    assert.deepEqual(entryFor(source, 'gemini-4-argon'), expectedIntro, `${source.name} has incorrect introductory rates`);
  }
  const tiers = DEFAULT_MODEL_PRICE_TABLE['gemini-4-argon'].pricingTiers;
  assert.deepEqual(tiers.standard, { input: 0.000004, output: 0.00002, cachedInput: 0.0000002, effectiveFrom: '2026-12-01' });
  assert.deepEqual(tiers.standard_introductory, { input: 0.000002, output: 0.00001, cachedInput: 0.0000001, effectiveThrough: '2026-11-30' });
  assert.equal(tiers.priority.input, 0.0000072);
  assert.equal(tiers.batch.output, 0.00001);
  assert.equal(tiers.flex.input, 0.000002);
  assert.equal(tiers.contributor.output, 0.00001);
});

test('Gemini 4 Carbon, Hydrogen, and Neon keep matching base rates and published service tiers', () => {
  const carbonIntro = { input: 2.00, output: 10.00, cachedInput: 0.10 };
  const neonStandard = { input: 3.00, output: 15.00, cachedInput: 0.15 };
  const hydrogenStandard = { input: 1.50, output: 7.50, cachedInput: 0.075 };
  for (const source of SOURCES) {
    assert.deepEqual(entryFor(source, 'gemini-4-carbon'), carbonIntro, `${source.name} Carbon base rates`);
    assert.deepEqual(entryFor(source, 'gemini-4-hydrogen'), hydrogenStandard, `${source.name} Hydrogen base rates`);
    assert.deepEqual(entryFor(source, 'gemini-4-neon'), neonStandard, `${source.name} Neon base rates`);
  }
  const carbon = DEFAULT_MODEL_PRICE_TABLE['gemini-4-carbon'];
  assert.deepEqual(carbon.pricingSchedule, {
    effectiveAt: '2026-12-01T00:00:00.000Z',
    rates: { input: 0.000004, output: 0.00002, cachedInput: 0.0000002 },
  });
  assert.equal(carbon.pricingTiers.batch_introductory.input, 0.000001);
  assert.equal(carbon.pricingTiers.batch_standard.input, 0.000002);
  assert.equal(carbon.pricingTiers.flex_standard.output, 0.00001);
  assert.equal(carbon.pricingTiers.priority_introductory.output, 0.000018);
  assert.equal(carbon.pricingTiers.priority_standard.output, 0.000036);
  const hydrogen = DEFAULT_MODEL_PRICE_TABLE['gemini-4-hydrogen'].pricingTiers;
  assert.equal(hydrogen.batch.input, 0.00000075);
  assert.equal(hydrogen.flex.output, 0.00000375);
  assert.equal(hydrogen.priority.cachedInput, 0.000000135);
  const neon = DEFAULT_MODEL_PRICE_TABLE['gemini-4-neon'].pricingTiers;
  assert.equal(neon.batch.input, 0.0000015);
  assert.equal(neon.flex.input, 0.0000015);
  assert.equal(neon.priority.output, 0.000027);
});

test('the two resolvers agree on precedence — catalog first, overrides second', () => {
  // #6621 — was 'the two resolvers still disagree on precedence — documented,
  // not fixed'. They no longer disagree: resolveApiUsageRates now delegates its
  // first two steps to resolvePricingEntry, so catalog->overrides is stated once
  // and the caller's per-1M table follows both. See src/api-usage-cost.js.
  //
  // The assertion below is unchanged and still load-bearing. Shared precedence
  // means the two paths agree on ORDER; it does not stop someone re-hand-writing
  // a catalog-derived override, which would put a wrong number first in BOTH
  // resolvers instead of just one. That is a smaller blast radius than #6618 had,
  // not a solved problem, so this keeps checking the values.
  for (const key of CATALOG_DERIVED_OVERRIDE_KEYS) {
    const viaOverride = PRICING_OVERRIDES[key];
    const viaCatalog = DEFAULT_MODEL_PRICE_TABLE[key];
    assert.deepEqual(
      viaOverride,
      viaCatalog,
      `${key} resolves differently depending on which resolver you ask`,
    );
  }
});
