import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testRoot = join(tmpdir(), `orbit-project-setting-types-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testRoot;

const configModule = await import('../src/config.js');
const queueModule = await import(`../src/queue.js?project-setting-types=${randomUUID()}`);

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('project setting normalization preserves native JSON types and parses legacy typed strings', () => {
  const ranges = [[5014, 5020], [9000, 9999]];
  assert.deepEqual(configModule.normalizeProjectSettingValue(ranges), ranges);
  assert.equal(configModule.normalizeProjectSettingValue(5437), 5437);
  assert.equal(configModule.normalizeProjectSettingValue(true), true);
  assert.deepEqual(configModule.normalizeProjectSettingValue('[[5014,5020],[9000,9999]]'), ranges);
  assert.equal(configModule.normalizeProjectSettingValue('5437'), 5437);
  assert.equal(configModule.normalizeProjectSettingValue('banana'), 'banana');
});

test('typed project settings reject invalid shapes with clear errors', () => {
  assert.match(configModule.validateProjectSettingValue('suppressedNumberRanges', 'banana'), /must be an array/);
  assert.match(configModule.validateProjectSettingValue('suppressedNumberRanges', [[1]]), /integer pairs/);
  assert.match(configModule.validateProjectSettingValue('suppressedNumberRanges', [1, 2]), /integer pairs/);
  assert.match(configModule.validateProjectSettingValue('nextPromptNumber', '5437'), /positive integer/);
  assert.equal(configModule.validateProjectSettingValue('nextPromptNumber', 5437), null);
});

test('startup migration rewrites stringified typed settings and logs once', () => {
  const logs = [];
  const config = {
    projects: {
      orbit: {
        suppressedNumberRanges: '[[5014,5020]]',
        nextPromptNumber: '5437',
      },
    },
  };
  assert.equal(configModule.migrateProjectSettingTypes(config, { log: (message) => logs.push(message) }), true);
  assert.deepEqual(config.projects.orbit.suppressedNumberRanges, [[5014, 5020]]);
  assert.equal(config.projects.orbit.nextPromptNumber, 5437);
  assert.equal(logs.length, 2);
  assert.equal(configModule.migrateProjectSettingTypes(config, { log: () => { throw new Error('should not log twice'); } }), false);
});

test('suppression reader accepts the persisted native array', () => {
  writeFileSync(join(testRoot, 'config.json'), JSON.stringify({
    projects: { orbit: { suppressedNumberRanges: [[5014, 5020]] } },
  }), 'utf8');
  assert.deepEqual(queueModule._suppressedRangesForProject('orbit'), [[5014, 5020]]);
});

test('loadConfig self-heals a legacy stringified suppression range on startup', () => {
  writeFileSync(join(testRoot, 'config.json'), JSON.stringify({
    port: 4853,
    projects: {
      orbit: {
        path: testRoot,
        suppressedNumberRanges: '[[5014,5020]]',
      },
    },
  }), 'utf8');
  const loaded = configModule.loadConfig();
  const persisted = JSON.parse(readFileSync(join(testRoot, 'config.json'), 'utf8'));
  assert.deepEqual(loaded.projects.orbit.suppressedNumberRanges, [[5014, 5020]]);
  assert.deepEqual(persisted.projects.orbit.suppressedNumberRanges, [[5014, 5020]]);
  assert.match(readFileSync(join(testRoot, 'orbit.log'), 'utf8'), /Migrated project "orbit" suppressedNumberRanges/);
});
