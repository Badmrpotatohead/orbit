import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
const buildRunner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
const gridCssStart = dashboard.indexOf('const _PB_HISTORY_GRID_CSS =');
const rowStart = dashboard.indexOf('function _pbRenderHistoryRow(');
const drawerStart = dashboard.indexOf('function _pbRenderDrawer(');
const buildsStart = dashboard.indexOf('function _pbRenderBuilds(');
const logStyleStart = dashboard.indexOf('const _PB_LOG_STYLE =', buildsStart);

assert.notEqual(gridCssStart, -1);
assert.notEqual(rowStart, -1);
assert.notEqual(drawerStart, -1);
assert.notEqual(buildsStart, -1);

const gridCss = dashboard.slice(gridCssStart, rowStart);
const rowRenderer = dashboard.slice(rowStart, drawerStart);
const drawerRenderer = dashboard.slice(drawerStart, buildsStart);
const buildsRenderer = dashboard.slice(buildsStart, logStyleStart);

test('Dispatch history header and rows participate in one responsive parent grid', () => {
  assert.match(gridCss, /\[data-pb-history-grid\]\{display:grid;grid-template-columns:/);
  assert.match(gridCss, /\[data-pb-history-header\],\[data-pb-history-body\],\[data-pb-history-row\]\{display:contents\}/);
  assert.doesNotMatch(rowRenderer, /grid-template-columns/);
  assert.match(buildsRenderer, /<div data-pb-history-grid><div data-pb-history-header>/);
  assert.match(buildsRenderer, /<div data-pb-history-body>/);
});

test('history tracks cannot be expanded by row content', () => {
  assert.match(gridCss, /\[data-pb-history-row\]>\[data-pb-col\]\{min-width:0;overflow:hidden/);
  assert.match(rowRenderer, /data-pb-col="target"/);
  assert.match(rowRenderer, /title="\$\{esc\(artifactText\)\}"/);
  assert.match(rowRenderer, /text-overflow:ellipsis;white-space:nowrap/);
  assert.doesNotMatch(buildsRenderer, /min-width:900px/);
  assert.doesNotMatch(buildsRenderer, /data-pb-history-shell[^>]+overflow:auto/);
});

test('the bounded action track adapts at desktop and narrow container widths', () => {
  assert.match(gridCss, /minmax\(160px,188px\)/, 'desktop action track is bounded');
  assert.match(gridCss, /@container \(max-width:900px\)/, 'covers an 800px history panel');
  assert.match(gridCss, /@container \(max-width:720px\)/, 'covers a 640px history panel');
  assert.match(gridCss, /@container \(max-width:520px\)/, 'covers a 480px history panel');
  assert.match(gridCss, /data-pb-col="node".*data-pb-col="publish".*display:none/s);
  assert.match(gridCss, /data-pb-col="verify".*data-pb-col="when".*data-pb-col="publish".*display:none/s);
});

test('combined history displays the legacy duration format for native and retained rows', () => {
  assert.match(dashboard, /\['duration', 'Duration'\]/);
  assert.match(rowRenderer, /data-pb-col="duration"/);
  assert.match(rowRenderer, /_mbFormatDuration\(build\.duration_ms\)/);
});

test('Dispatch persists and backfills native build durations from recorded endpoints', () => {
  assert.match(queue, /duration_ms\s+INTEGER/);
  assert.match(queue, /ALTER TABLE builds ADD COLUMN duration_ms INTEGER/);
  assert.match(queue, /UPDATE builds\s+SET duration_ms = MAX\(0, ROUND\(\(julianday\(finished_at\) - julianday\(started_at\)\) \* 86400000\)\)/s);
  assert.match(buildRunner, /duration_ms = MAX\(0, ROUND\(\(julianday\(@finished_at\) - julianday\(started_at\)\) \* 86400000\)\)/);
});

test('native duration backfill preserves a completed build elapsed time in milliseconds', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE builds (id INTEGER PRIMARY KEY, started_at TEXT, finished_at TEXT, duration_ms INTEGER)');
    db.prepare('INSERT INTO builds (id, started_at, finished_at) VALUES (?, ?, ?)').run(
      1,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:05:12.345Z',
    );
    db.exec(`
      UPDATE builds
         SET duration_ms = MAX(0, ROUND((julianday(finished_at) - julianday(started_at)) * 86400000))
       WHERE duration_ms IS NULL
         AND started_at IS NOT NULL
         AND finished_at IS NOT NULL
    `);
    assert.equal(db.prepare('SELECT duration_ms FROM builds WHERE id = ?').get(1).duration_ms, 312345);
  } finally {
    db.close();
  }
});

test('artifact deletion remains reachable from the detail drawer but is not inline', () => {
  assert.doesNotMatch(rowRenderer, /Remove local artifacts/);
  assert.match(drawerRenderer, /Remove local artifacts/);
  assert.match(drawerRenderer, /pdBuildsPruneBuild/);
  assert.match(rowRenderer, /_pbBtn\('Release'/);
  assert.match(rowRenderer, /_pbBtn\('Go Live'/);
  assert.match(rowRenderer, /_pbBtn\('Publish'/);
});

test('the edited dashboard renderer remains syntactically valid', () => {
  assert.doesNotThrow(() => new Function(dashboard.slice(gridCssStart, logStyleStart)));
});
