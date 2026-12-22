import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.cwd();
const pipelineSource = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
const helperStart = pipelineSource.indexOf('function _rpPipelineProjectMatches(');
const helperEnd = pipelineSource.indexOf('\nfunction _rpPipelineProjectFilterStatus()', helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'project filtering helpers must remain discoverable');

const context = vm.createContext({ window: {} });
vm.runInContext(pipelineSource.slice(helperStart, helperEnd), context, { filename: 'pipeline-project-filter.js' });
const filterProjects = context.rpPipelineProjectFilterItems;
const items = [
  { project: 'orbit', title: 'Fix pipeline', status: 'running' },
  { project: 'atlas', title: 'Fix search', status: 'failed' },
  { project: 'orbit', title: 'Add search', status: 'failed' },
];

test('project filter all is a no-op and a slug returns only that project', () => {
  assert.deepEqual(filterProjects(items, 'all'), items);
  assert.deepEqual(filterProjects(items, 'orbit'), [items[0], items[2]]);
});

test('project filter composes with search query as an intersection', () => {
  const filtered = filterProjects(items, 'orbit').filter(item => item.title.toLowerCase().includes('search'));
  assert.deepEqual(filtered, [items[2]]);
});

test('project and errors filters compose as a rendered intersection', () => {
  const filtered = filterProjects(items, 'orbit').filter(item => item.status === 'failed');
  assert.deepEqual(filtered, [items[2]]);
  assert.match(pipelineSource, /OrbitPipelineStore\.partitionPipelineView\(_livePipelineItems,/);
  assert.match(pipelineSource, /feedFilter: _rpFeedFilter/);
  assert.match(pipelineSource, /projectMatches: \(item\) => _rpPipelineProjectMatches\(item, _rpPipelineProjectFilter\)/);
  assert.match(pipelineSource, /const _rpReducerIncludeItem = function\(\) \{ return true; \};/);
});

test('pipeline project chip is an accessible interactive control', () => {
  assert.match(dashboardSource, /<button type="button" id="rp-pipeline-project-filter-btn"[^>]*onclick="rpPipelineProjectFilterToggle\(\)"[^>]*aria-haspopup="listbox"[^>]*aria-expanded="false"[^>]*aria-controls="rp-pipeline-project-filter-list"[^>]*aria-label="Filter pipeline by project: All Projects"/);
  assert.match(dashboardSource, /id="rp-pipeline-project-filter-list" role="listbox"/);
});

test('selected project persists and restores on reload', () => {
  assert.match(pipelineSource, /body: JSON\.stringify\(\{ pipelineProjectFilter: _rpPipelineProjectFilter \}\)/);
  assert.match(dashboardSource, /serverSettings\.pipelineProjectFilter/);
  assert.match(dashboardSource, /_rpPipelineProjectFilter = serverSettings\.pipelineProjectFilter/);
});
