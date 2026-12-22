// Run: node --test src/bundle-freshness.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectStaleBuiltBundle,
  resolveBuiltBundlePairs,
  describeStaleBundles,
  DEFAULT_BUILT_BUNDLE_PAIRS,
  NEEDS_REBUILD_FLAG,
} from './bundle-freshness.js';

test('flags orbit-mobile src changed without dist as stale', () => {
  const result = detectStaleBuiltBundle({
    changedFiles: ['orbit-mobile/src/components/Pipeline.tsx', 'src/server.js'],
  });
  assert.equal(result.stale, true);
  assert.equal(result.bundles.length, 1);
  assert.equal(result.bundles[0].distDir, 'orbit-mobile/dist');
  assert.equal(result.bundles[0].buildCommand, 'npm run build');
  assert.deepEqual(result.bundles[0].srcFiles, ['orbit-mobile/src/components/Pipeline.tsx']);
});

test('does NOT flag when the dist bundle was rebuilt alongside the source', () => {
  const result = detectStaleBuiltBundle({
    changedFiles: [
      'orbit-mobile/src/components/Pipeline.tsx',
      'orbit-mobile/dist/assets/index-abc123.js',
    ],
  });
  assert.equal(result.stale, false);
  assert.deepEqual(result.bundles, []);
});

test('does NOT flag backend-only or desktop-dashboard changes', () => {
  for (const files of [
    ['src/server.js'],
    ['src/dashboard.html', 'src/queue-finalization.js'],
    ['src/modules/mobile-pipeline.js'],
    [],
  ]) {
    const result = detectStaleBuiltBundle({ changedFiles: files });
    assert.equal(result.stale, false, `expected not stale for ${JSON.stringify(files)}`);
  }
});

test('normalizes backslash paths and leading ./ before matching', () => {
  const result = detectStaleBuiltBundle({
    changedFiles: ['./orbit-mobile\\src\\main.tsx'],
  });
  assert.equal(result.stale, true);
  assert.equal(result.bundles[0].srcDir, 'orbit-mobile/src');
});

test('a dist-only change is never stale (no source touched)', () => {
  const result = detectStaleBuiltBundle({
    changedFiles: ['orbit-mobile/dist/assets/index-abc123.js'],
  });
  assert.equal(result.stale, false);
});

test('resolveBuiltBundlePairs merges config servers/buildBundles with defaults (generalization)', () => {
  const projectMeta = {
    servers: [
      { name: 'web', build: { srcDir: 'web/src', distDir: 'web/build', buildCommand: 'pnpm build' } },
      { name: 'api' }, // no build block → ignored
    ],
    buildBundles: [
      { label: 'admin', srcDir: 'admin/src', distDir: 'admin/dist' },
    ],
  };
  const pairs = resolveBuiltBundlePairs(projectMeta);
  const keys = pairs.map(p => `${p.srcDir}->${p.distDir}`);
  assert.ok(keys.includes('web/src->web/build'), 'server build pair present');
  assert.ok(keys.includes('admin/src->admin/dist'), 'buildBundles pair present');
  // Defaults always included so the known orbit-mobile pair is never dropped.
  assert.ok(keys.includes('orbit-mobile/src->orbit-mobile/dist'), 'default orbit-mobile pair present');

  // A configured project's own src→dist split is enforced end to end.
  const staleWeb = detectStaleBuiltBundle({ changedFiles: ['web/src/App.tsx'], projectMeta });
  assert.equal(staleWeb.stale, true);
  const freshWeb = detectStaleBuiltBundle({ changedFiles: ['web/src/App.tsx', 'web/build/app.js'], projectMeta });
  assert.equal(freshWeb.stale, false);
});

test('default pairs are frozen and the flag is stable', () => {
  assert.equal(NEEDS_REBUILD_FLAG, 'needs_rebuild');
  assert.equal(DEFAULT_BUILT_BUNDLE_PAIRS[0].srcDir, 'orbit-mobile/src');
  assert.throws(() => { DEFAULT_BUILT_BUNDLE_PAIRS.push({}); });
});

test('describeStaleBundles names the build command and target dir', () => {
  const { bundles } = detectStaleBuiltBundle({ changedFiles: ['orbit-mobile/src/x.tsx'] });
  const text = describeStaleBundles(bundles);
  assert.match(text, /npm run build/);
  assert.match(text, /orbit-mobile/);
});
