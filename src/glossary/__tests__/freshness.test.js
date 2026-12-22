// ============================================================
// Orbit Glossary — artifact freshness regression suite (#1853d)
// ============================================================
// Run via: node --test src/glossary/__tests__/freshness.test.js
//
// Per the v1 hardening audit's Tier-1 finding "Bundle-stale risk":
//
//   build-data.js and build-bundle.js are run manually; nothing
//   enforces that glossary.json and glossary-runtime.js are in sync
//   with the corpus and ESM sources at commit time.
//
// This suite enforces that. If a maintainer edits autolink.js,
// matcher.js, walker.js, or any other ESM source — or edits the
// corpus markdown — without re-running the build scripts, these
// tests fail.
//
// In addition to running as part of the regular `node --test` suite,
// these checks are wired into a pre-commit hook by
// scripts/install-glossary-precommit.mjs (see that file's docs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGlossaryData } from '../build-data.js';
import { checkGlossaryBundleFreshness } from '../build-bundle.js';

test('freshness: glossary.json is in sync with the corpus markdown', async () => {
  // build-data.js --check throws on staleness.
  await assert.doesNotReject(
    buildGlossaryData({ check: true }),
    'glossary.json is stale — run `node src/glossary/build-data.js` and commit'
  );
});

test('freshness: glossary-runtime.js is in sync with ESM sources + glossary.json', async () => {
  await assert.doesNotReject(
    checkGlossaryBundleFreshness(),
    'glossary-runtime.js is stale — run `node src/glossary/build-bundle.js` and commit'
  );
});

test('freshness: corpus parses with zero errors after Run In stub fix', async () => {
  // Implicit invariant: build-data --check above runs the parser.
  // This test reads glossary.json directly to assert parseErrors == 0.
  const { default: data } = await import('../data/glossary.json', {
    with: { type: 'json' },
  });
  assert.equal(
    data.parseErrors.length,
    0,
    `expected 0 parse errors after #1853d, got: ${JSON.stringify(data.parseErrors)}`
  );
});
