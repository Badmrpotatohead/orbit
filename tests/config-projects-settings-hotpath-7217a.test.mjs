// #7217a — Routine status/capacity reads must not repeatedly parse the whole
// on-disk config merely to read one project or the settings section.
//
// Uses a large synthetic fixture (no real credentials) sized to approximate
// the ~8 MB configuration cited as the original evidence: a heavy `settings`
// blob a caller never needs on these paths, plus many project entries.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(scratch, 'config-hotpath-7217a-'));
const configPath = join(process.env.ORBIT_CONFIG_DIR, 'config.json');

const PROJECT_COUNT = 500;
const FILLER = 'lorem-ipsum-synthetic-fixture-filler-'.repeat(150); // ~5.6KB, no secrets

function buildFixture({ projectCount = PROJECT_COUNT } = {}) {
  return {
    port: 4853,
    projectsRoot: process.env.ORBIT_CONFIG_DIR,
    // Deliberately heavy settings section a project/status read never needs.
    settings: {
      nodeName: 'fixture-node',
      // Several MB of synthetic, clearly-fake "model catalog" filler.
      modelState: {
        anthropic: Array.from({ length: 400 }, (_, i) => ({ id: `synthetic-model-${i}`, notes: FILLER })),
      },
    },
    projects: Object.fromEntries(Array.from({ length: projectCount }, (_, i) => [`fixture-${i}`, {
      path: join(process.env.ORBIT_CONFIG_DIR, `fixture-${i}`),
      display_name: `Fixture ${i}`,
      nested: { history: FILLER, tags: ['a', 'b', 'c'] },
    }])),
  };
}

writeFileSync(configPath, JSON.stringify(buildFixture()));
const fixtureBytes = readFileSync(configPath, 'utf8').length;

const config = await import('../src/config.js');

test('fixture approximates the cited ~8 MB configuration', () => {
  assert.ok(fixtureBytes > 3 * 1024 * 1024, `fixture is only ${fixtureBytes} bytes`);
});

test('baseline: loadConfig() re-parses the full config on every cache hit', () => {
  config.resetConfigCacheForTests();
  config.loadConfig();
  const before = config.getConfigCacheDiagnostics();
  const startedAt = performance.now();
  for (let i = 0; i < 25; i++) config.loadConfig();
  const elapsedMs = performance.now() - startedAt;
  const after = config.getConfigCacheDiagnostics();
  assert.equal(after.diskReads, before.diskReads, 'cache hits must not reread the file');
  assert.equal(after.cacheHits - before.cacheHits, 25, 'each loadConfig() cache hit fully re-parses the config');
  // Recorded for comparison against the narrow-accessor timing below; not
  // itself asserted tightly since CI hosts vary, but it must be measurable.
  assert.ok(elapsedMs >= 0);
  global.__baselineLoadConfigMs = elapsedMs;
});

test('loadProjectEntry() never triggers a full-config clone', () => {
  config.resetConfigCacheForTests();
  config.loadConfig();
  const before = config.getConfigCacheDiagnostics();
  const startedAt = performance.now();
  for (let i = 0; i < 200; i++) {
    const entry = config.loadProjectEntry(`fixture-${i % PROJECT_COUNT}`);
    assert.equal(entry.display_name, `Fixture ${i % PROJECT_COUNT}`);
  }
  const elapsedMs = performance.now() - startedAt;
  const after = config.getConfigCacheDiagnostics();
  assert.equal(after.diskReads, before.diskReads, 'point reads must not reread the file');
  assert.equal(after.cacheHits, before.cacheHits, 'a single-project read must never pay for a full-config clone');
  assert.ok(elapsedMs < global.__baselineLoadConfigMs, `200 point reads (${elapsedMs}ms) should be faster than 25 full clones (${global.__baselineLoadConfigMs}ms)`);
  assert.equal(config.loadProjectEntry('does-not-exist'), null);
});

test('loadProjects() and loadSettings() skip the section they do not need', () => {
  config.resetConfigCacheForTests();
  config.loadConfig();
  const before = config.getConfigCacheDiagnostics();
  for (let i = 0; i < 50; i++) {
    const projects = config.loadProjects();
    assert.equal(Object.keys(projects).length, PROJECT_COUNT);
    const settings = config.loadSettings();
    assert.equal(settings.nodeName, 'fixture-node');
  }
  const after = config.getConfigCacheDiagnostics();
  assert.equal(after.diskReads, before.diskReads);
  assert.equal(after.cacheHits, before.cacheHits, 'projects-only and settings-only reads must never pay for a full-config clone');
});

test('caller mutation of narrow accessors never reaches the shared cache (nested objects included)', () => {
  config.resetConfigCacheForTests();
  config.loadConfig();

  const projects = config.loadProjects();
  projects['fixture-0'].display_name = 'MUTATED';
  projects['fixture-0'].nested.tags.push('mutated');
  assert.equal(config.loadProjects()['fixture-0'].display_name, 'Fixture 0');
  assert.deepEqual(config.loadProjects()['fixture-0'].nested.tags, ['a', 'b', 'c']);

  const entry = config.loadProjectEntry('fixture-1');
  entry.nested.tags.push('mutated');
  assert.deepEqual(config.loadProjectEntry('fixture-1').nested.tags, ['a', 'b', 'c']);

  const settings = config.loadSettings();
  settings.nodeName = 'MUTATED';
  assert.equal(config.loadSettings().nodeName, 'fixture-node');

  // A caller must not be able to mutate shared configuration through any of
  // these returned objects, mirroring loadConfig()'s existing contract.
  const full = config.loadConfig();
  full.projects['fixture-2'].display_name = 'MUTATED';
  assert.equal(config.loadProjectEntry('fixture-2').display_name, 'Fixture 2');
});

test('an internal save is immediately visible to every narrow accessor', () => {
  config.resetConfigCacheForTests();
  const cfg = config.loadConfig();
  cfg.projects['fixture-3'].display_name = 'Renamed By Save';
  cfg.settings.nodeName = 'renamed-node';
  config.saveConfig(cfg);

  assert.equal(config.loadProjectEntry('fixture-3').display_name, 'Renamed By Save');
  assert.equal(config.loadProjects()['fixture-3'].display_name, 'Renamed By Save');
  assert.equal(config.loadSettings().nodeName, 'renamed-node');
});

test('an external edit is observed by every narrow accessor, including a deleted project', async () => {
  config.resetConfigCacheForTests();
  config.loadConfig();

  const external = JSON.parse(readFileSync(configPath, 'utf8'));
  delete external.projects['fixture-4'];
  external.projects['fixture-new'] = { path: process.env.ORBIT_CONFIG_DIR, display_name: 'New Project' };
  external.settings.nodeName = 'externally-edited-node';
  writeFileSync(configPath, JSON.stringify(external));
  config.invalidateConfigCache({ source: 'test-external-writer' });

  assert.equal(config.loadProjectEntry('fixture-4'), null, 'a deleted project must not resurrect from a stale cache');
  assert.equal(config.loadProjectEntry('fixture-new').display_name, 'New Project');
  assert.ok(!('fixture-4' in config.loadProjects()));
  assert.equal(config.loadSettings().nodeName, 'externally-edited-node');
});

test('a malformed external config surfaces a clear, safe error instead of hanging or silently discarding projects', () => {
  config.resetConfigCacheForTests();
  config.loadConfig();
  const goodConfig = readFileSync(configPath, 'utf8');
  writeFileSync(configPath, '{ this is not valid json');
  config.invalidateConfigCache({ source: 'test-malformed' });
  try {
    // Unparseable JSON falls through to a fresh-install default that has no
    // projectsRoot; the sandbox guard refuses to silently default the
    // projects root rather than risk writing into real project directories.
    // A narrow accessor must fail the same safe way loadConfig() already
    // does, not hang or return a stale/half-built snapshot.
    assert.throws(() => config.loadProjects(), /Refusing to default the projects root/);
    assert.throws(() => config.loadProjectEntry('fixture-0'), /Refusing to default the projects root/);
    assert.throws(() => config.loadSettings(), /Refusing to default the projects root/);
  } finally {
    // Restore a valid fixture so later tests in this file are unaffected.
    writeFileSync(configPath, goodConfig);
    config.invalidateConfigCache({ source: 'test-malformed-restore' });
  }
});

test('concurrent narrow reads interleaved with an explicit invalidation stay consistent', async () => {
  config.resetConfigCacheForTests();
  config.loadConfig();
  const entryReads = [];
  const projectsReads = [];
  for (let i = 0; i < 40; i++) {
    // fixture-4 was deleted by an earlier test in this file; every other
    // index must resolve to a real (still-mutation-isolated) entry.
    entryReads.push(Promise.resolve().then(() => config.loadProjectEntry(`fixture-${10 + (i % (PROJECT_COUNT - 10))}`)));
    projectsReads.push(Promise.resolve().then(() => config.loadProjects()));
    if (i === 20) config.invalidateConfigCache({ source: 'test-concurrent' });
  }
  const [entries, projectMaps] = await Promise.all([Promise.all(entryReads), Promise.all(projectsReads)]);
  for (const entry of entries) assert.ok(entry && typeof entry === 'object', 'every non-deleted project must still resolve during interleaved invalidation');
  for (const projects of projectMaps) assert.ok(projects && typeof projects === 'object' && Object.keys(projects).length > 0);
});
