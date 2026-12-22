import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const start = dashboard.indexOf('function _sidebarGroupsForSection(');
const end = dashboard.indexOf('\nfunction renderSidebar()', start);
assert.ok(start >= 0 && end > start, 'sidebar group selector must exist');
const selectGroups = vm.runInNewContext(
  `${dashboard.slice(start, end)}\n_sidebarGroupsForSection`,
);

test('assigned projects stay visible when the group registry request fails', () => {
  const active = [
    ...Array.from({ length: 16 }, () => ({ group: null })),
    ...Array.from({ length: 7 }, () => ({ group: 'StudioAnchor' })),
    ...Array.from({ length: 3 }, () => ({ group: 'SOLAR' })),
  ];
  assert.deepEqual(Array.from(selectGroups(active, 'ACTIVE', active, [])), ['StudioAnchor', 'SOLAR']);
  assert.equal(active.filter(project => !project.group).length
    + active.filter(project => selectGroups(active, 'ACTIVE', active, []).includes(project.group)).length,
  26);
});

test('registered group order and empty active groups remain intact', () => {
  const active = [{ group: 'StudioAnchor' }, { group: 'SOLAR' }];
  const registered = ['SOLAR', 'Empty', 'StudioAnchor'];
  assert.deepEqual(Array.from(selectGroups(active, 'ACTIVE', active, registered)), registered);
  assert.deepEqual(Array.from(selectGroups(active, 'PAUSED', active, registered)), ['SOLAR', 'StudioAnchor']);
});
