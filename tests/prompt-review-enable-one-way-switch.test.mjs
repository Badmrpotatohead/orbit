// Run: node --test --test-force-exit tests/prompt-review-enable-one-way-switch.test.mjs
//
// Prompt review could be turned OFF and never back ON.
//
// Both /config/settings save paths normalised the flag as:
//
//   enabled: updates.promptReview.enabled === false ? false : currentReview.enabled !== false
//
// Only an incoming `false` was honoured. Anything else — including an explicit
// `true` — fell through to the STORED value, so once the flag was off,
// `currentReview.enabled !== false` evaluated to false and the save returned 200
// having changed nothing. The dashboard sent the correct payload the whole time;
// the server discarded it. Measured on the live install: 78 prompts queued with
// review skipped, unrecoverable through the UI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { assertSourceContains, assertSourceLacks } from './helpers/assert-source-contains.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const settingsRoute = join(__dirname, '..', 'src', 'routes', 'settings.js');

// The exact normalisation both save paths apply, extracted so the truth table is
// executable rather than asserted about.
const normalizeEnabled = (incoming, stored) => (
  Object.prototype.hasOwnProperty.call(incoming, 'enabled')
    ? incoming.enabled !== false
    : stored.enabled !== false
);

test('an explicit enable is honoured from a disabled state — the regression', () => {
  assert.equal(normalizeEnabled({ enabled: true }, { enabled: false }), true);
});

test('explicit wins in both directions', () => {
  assert.equal(normalizeEnabled({ enabled: false }, { enabled: true }), false);
  assert.equal(normalizeEnabled({ enabled: true }, { enabled: true }), true);
  assert.equal(normalizeEnabled({ enabled: false }, { enabled: false }), false);
});

test('an omitted flag still means "keep current", in both states', () => {
  assert.equal(normalizeEnabled({ modes: { low: 'skip' } }, { enabled: false }), false);
  assert.equal(normalizeEnabled({ modes: { low: 'skip' } }, { enabled: true }), true);
});

test('a non-boolean is treated as enabled, never as a silent disable', () => {
  assert.equal(normalizeEnabled({ enabled: undefined }, { enabled: false }), true);
  assert.equal(normalizeEnabled({ enabled: null }, { enabled: false }), true);
});

test('BOTH save paths use the explicit-wins form and the one-way form is gone', async () => {
  const source = await readFile(settingsRoute, 'utf8');
  const fixed = source.match(/hasOwnProperty\.call\(updates\.promptReview, 'enabled'\)/g) || [];
  assert.equal(fixed.length, 2, 'both /config/settings save paths must normalise the flag the same way');
  assertSourceLacks(
    source,
    /enabled: updates\.promptReview\.enabled === false \? false : currentReview\.enabled !== false/,
    'the one-way enabled normalisation',
  );
  assertSourceContains(source, /updates\.promptReview\.enabled !== false/, 'explicit-enable branch');
});
