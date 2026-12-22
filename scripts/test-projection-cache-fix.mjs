/**
 * Verification test for the stale projection cache fix.
 * Run: node scripts/test-projection-cache-fix.mjs
 */
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Use a temp dir as the baseDir so we don't touch the real cache.
const testBaseDir = join(tmpdir(), `orbit-cache-test-${randomUUID().slice(0, 8)}`);
mkdirSync(join(testBaseDir, 'completion-projection'), { recursive: true });

// Import after setting up temp dir.
const { getOrBuildProjection, projectionCachePath } = await import('../src/completion-projection-cache.js');

const SM_PATH = 'C:\\Sivants Projects\\SolarMonitor';
const SM_SLUG = 'solarmonitor';
const STALE_CACHE = {
  schema: 1,
  slug: SM_SLUG,
  head: null,
  builtAt: '2026-06-10T18:54:11.000Z',
  count: 0,
  commits: [],
  entries: [],
};

// ── Test 1: stale null-head cache is ignored and projection is rebuilt ──────
console.log('\n[TEST 1] stale head:null cache → must rebuild');
const cachePath = projectionCachePath(SM_SLUG, testBaseDir);
writeFileSync(cachePath, JSON.stringify(STALE_CACHE));

const result1 = getOrBuildProjection(SM_SLUG, {
  projectPath: SM_PATH,
  getPromptRows: () => [],   // no DB rows — git commits alone should produce entries
  baseDir: testBaseDir,
});

if (!result1 || result1.entries.length === 0) {
  console.error(`  FAIL — got ${result1?.entries?.length ?? 'null'} entries, expected > 0`);
  process.exit(1);
}
if (!result1.head) {
  console.error(`  FAIL — rebuilt cache still has null head`);
  process.exit(1);
}
console.log(`  PASS — rebuilt ${result1.entries.length} entries, head=${result1.head.slice(0,8)}`);
const nums = result1.entries.map(e => String(e.number)).filter(Boolean);
console.log(`  Prompt numbers: ${nums.join(', ')}`);
const has16 = nums.includes('16'), has19 = nums.includes('19'), has23 = nums.includes('23');
if (!has16 || !has19 || !has23) {
  console.error(`  FAIL — expected #16, #19, #23 in entries. Got: ${nums}`);
  process.exit(1);
}
console.log('  PASS — #16, #19, #23 all present');

// ── Test 2: fresh cache with matching head is served from disk (no rebuild) ──
console.log('\n[TEST 2] matching head → cache served as-is (no rebuild)');
const freshResult = JSON.parse(readFileSync(cachePath, 'utf8'));
// Tamper with entries to verify it's served from cache and NOT rebuilt.
freshResult.entries[0]._testMarker = 'from-cache';
writeFileSync(cachePath, JSON.stringify(freshResult));

const result2 = getOrBuildProjection(SM_SLUG, {
  projectPath: SM_PATH,
  getPromptRows: () => [],
  baseDir: testBaseDir,
});
if (!result2.entries[0]?._testMarker) {
  console.error('  FAIL — cache was rebuilt instead of served from disk');
  process.exit(1);
}
console.log('  PASS — matching-head cache served from disk without rebuild');

console.log('\nAll tests passed.');
