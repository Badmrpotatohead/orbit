import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { timestampMs } from '../src/canonical-completion-resolver.js';
import { queueTimestampMs } from '../src/queue-activity.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverSource = readFileSync(resolve(projectRoot, 'src/server.js'), 'utf8');
const queueRouteSource = readFileSync(resolve(projectRoot, 'src/routes/queue.js'), 'utf8');
const sqliteTimestampFields = '(?:created_at|updated_at|started_at|completed_at)';
const rawSqliteTimestampDateParse = new RegExp(
  String.raw`(?:new\s+Date|Date\.parse)\(\s*(?:[A-Za-z_$][\w$]*(?:\?\.|\.))?${sqliteTimestampFields}\s*\)`,
  'g',
);

function rawSqliteTimestampBypasses(source) {
  return source.match(rawSqliteTimestampDateParse) || [];
}

test('bare SQLite UTC timestamps stay UTC for every fixed queue reader', () => {
  // Midnight UTC straddles the previous local calendar day in negative-offset zones.
  const bareSqliteUtc = '2026-07-20 00:30:00';
  const expectedUtcMs = Date.UTC(2026, 6, 20, 0, 30, 0);

  assert.equal(timestampMs(bareSqliteUtc), expectedUtcMs, 'server stale-pending reader uses canonical UTC parsing');
  assert.equal(queueTimestampMs(bareSqliteUtc), expectedUtcMs, 'supersede reader uses canonical UTC parsing');
  assert.equal(queueTimestampMs(bareSqliteUtc), expectedUtcMs, 'queue/all overlay and filtering use canonical UTC parsing');

  assert.match(serverSource, /const createdMs = e\.created_at \? dbTimestampMs\(e\.created_at\) : 0;/);
  assert.match(queueRouteSource, /const spawnTime = entry\?\.started_at \? queueTimestampMs\(entry\.started_at\) : null;/);
  assert.match(queueRouteSource, /const needsInputMs = needsInputTime \? queueTimestampMs\(needsInputTime\) : 0;/);
  assert.match(queueRouteSource, /const rowMs = queueTimestampMs\(rowTime\);/);
  assert.match(queueRouteSource, /Number\.isFinite\(queueTimestampMs\(value\)\)/);
});

test('queue timestamp readers reject direct Date parsing of SQLite timestamp fields', () => {
  assert.deepEqual(rawSqliteTimestampBypasses(serverSource), []);
  assert.deepEqual(rawSqliteTimestampBypasses(queueRouteSource), []);

  const plantedBypass = 'const createdMs = new Date(created_at).getTime();';
  assert.deepEqual(rawSqliteTimestampBypasses(plantedBypass), ['new Date(created_at)']);
  assert.deepEqual(rawSqliteTimestampBypasses('new Date(row.created_at)'), ['new Date(row.created_at)']);
  assert.deepEqual(rawSqliteTimestampBypasses('Date.parse(entry?.started_at)'), ['Date.parse(entry?.started_at)']);
});
