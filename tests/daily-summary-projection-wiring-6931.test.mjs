import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dailySource = readFileSync(new URL('../src/routes/daily-summary.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const runtimeSource = readFileSync(new URL('../src/completion-projection-delta-runtime.js', import.meta.url), 'utf8');

test('Daily Summary is wired only to raw completion projection entries', () => {
  const mountStart = serverSource.indexOf('// Daily Summary modal');
  const mountEnd = serverSource.indexOf('// Guide', mountStart);
  const mountSection = serverSource.slice(mountStart, mountEnd);

  assert.match(mountSection, /_projectionStatusEntriesCacheOnly\(slug, \{ rawEntries: true \}\)/);
  assert.match(mountSection, /_filterSuppressedCompletionEntries\([\s\S]*?_filterDismissedCompletionEntries/);
  assert.match(mountSection, /getCompletionProjectionEntries: getDailySummaryProjectionEntries/);
  assert.doesNotMatch(mountSection, /_getCompletionEntries/);
  assert.doesNotMatch(dailySource, /COMPLETION_LOG|completionLogIdentity|getCompletionEntries/);
});

test('projection publication refreshes the snapshot before clearing the route cache again', () => {
  assert.match(runtimeSource, /await onSnapshotPublished\(\{ project: batch\.project, snapshot \}\)/);
  assert.match(serverSource, /onSnapshotPublished: \(\{ project \}\) => _dailySummaryProjectionPublished\?\.\(project\)/);
  assert.match(dailySource, /await snapshot\?\.refreshProject\?\.\(slug\)/);
  assert.match(dailySource, /finally \{\s*_dailySummaryCache\.clear\(\)/);
});
