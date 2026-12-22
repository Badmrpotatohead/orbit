import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('completion menu action set is derived from entry.source', () => {
  const helperSource = dashboard.match(/function _completionEntryMenuActions\(entry\) \{[\s\S]*?\n\}\n\nfunction showCompletionEntryMenu/)?.[0]
    ?.replace(/\n\nfunction showCompletionEntryMenu[\s\S]*$/, '') || '';
  assert.match(helperSource, /entry\?\.source/);
  const menuActions = vm.runInNewContext(`(${helperSource})`);
  assert.deepEqual(JSON.parse(JSON.stringify(menuActions({ source: 'queue-stub', queueRowId: 10392 }))), [
    { type: 'dismiss', label: 'Remove from Completions', icon: 'visibility_off' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(menuActions({ source: 'completion-log' }).map(action => action.type))), ['edit', 'delete']);
  assert.match(dashboard, /showCompletionEntryMenu\(event,'\$\{cardId\}'.*'\$\{esc\(String\(e\.source \|\| ''\)\)\}'\)/);
});
