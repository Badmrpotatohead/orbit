import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  let depth = 0;
  let bodyStarted = false;
  for (let index = start; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') {
      depth += 1;
      bodyStarted = true;
    } else if (dashboard[index] === '}') {
      depth -= 1;
      if (bodyStarted && depth === 0) return dashboard.slice(start, index + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

test('project-detail rerender directly reloads every open Builds panel after generic rendering', () => {
  const events = [];
  const elements = new Map();
  const buildsTab = project => ({
    type: 'project-detail',
    project,
    pdTab: 'builds_1',
    pdTabs: [{ instanceId: 'builds_1', type: 'builds' }],
  });
  const context = {
    state: {
      windows: [
        { id: 'one', activeTab: 0, tabs: [buildsTab('image-studio')] },
        { id: 'two', activeTab: 0, tabs: [buildsTab('image-studio')] },
        { id: 'other', activeTab: 0, tabs: [buildsTab('other-project')] },
      ],
    },
    ensurePdTabs() {},
    renderAllWindows() {
      events.push('generic-render');
      elements.set('pd-content-one', { id: 'pd-content-one' });
      elements.set('pd-content-two', { id: 'pd-content-two' });
    },
    document: { getElementById: id => elements.get(id) || null },
    pdKey: (winId, instanceId) => `${winId}::${instanceId}`,
    loadPdBuildsContent(cKey, slug, el) {
      events.push(`builds:${cKey}:${slug}:${el.id}`);
    },
  };
  vm.runInNewContext(`${extractFunction('_pdRerenderProjectDetailWindowsForSlug')}; _pdRerenderProjectDetailWindowsForSlug('image-studio');`, context);

  assert.deepEqual(events, [
    'generic-render',
    'builds:one::builds_1:image-studio:pd-content-one',
    'builds:two::builds_1:image-studio:pd-content-two',
  ]);
});
