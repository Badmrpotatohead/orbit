import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);
const dashboardHtml = readFileSync(dashboardPath, 'utf8');

function extractFunctionSource(name) {
  const marker = `function ${name}`;
  const start = dashboardHtml.indexOf(marker);
  assert.notEqual(start, -1, `${name} should exist in dashboard.html`);
  let depth = 0;
  let bodyStarted = false;
  for (let i = start; i < dashboardHtml.length; i++) {
    const ch = dashboardHtml[i];
    if (ch === '{') {
      depth++;
      bodyStarted = true;
    } else if (ch === '}') {
      depth--;
      if (bodyStarted && depth === 0) return dashboardHtml.slice(start, i + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

const context = {};
vm.createContext(context);
vm.runInContext(
  [
    extractFunctionSource('_compCardIdPart'),
    extractFunctionSource('_compCardIdForEntry'),
  ].join('\n'),
  context,
);

test('completion card ids include project and row identity', () => {
  const sweepTop = { number: '39', queueRowId: 7864, commit: 'e966034bd243b8f9462e9b3d610366c743f9c702' };
  const orbitSamePrompt = { number: '39', queueRowId: 4358, commit: '1234567890abcdef' };
  const sweepManual = { number: null, queueRowId: null, commit: '8e691b87b7bb80e48c27fa91b05ad4192114bd2d', source: 'manual' };

  assert.equal(context._compCardIdForEntry(sweepTop, 0, 'sweep'), 'comp-sweep-q7864');
  assert.equal(context._compCardIdForEntry(orbitSamePrompt, 0, 'orbit'), 'comp-orbit-q4358');
  assert.equal(context._compCardIdForEntry(sweepManual, 5, 'sweep'), 'comp-sweep-c8e691b87b7bb');
  assert.notEqual(context._compCardIdForEntry(sweepTop, 0, 'sweep'), context._compCardIdForEntry(orbitSamePrompt, 0, 'orbit'));
  assert.notEqual(context._compCardIdForEntry(sweepTop, 0, 'sweep'), context._compCardIdForEntry(sweepManual, 5, 'sweep'));
});

test('stale legacy focus id falls back to current top visible card', () => {
  const visible = [
    { number: '39', queueRowId: 7864, commit: 'e966034bd243b8f9462e9b3d610366c743f9c702' },
    { number: '38', queueRowId: 7852, commit: 'dc399f990f48da8a4888ec4ddc700ea9738de72b' },
    { number: '37', queueRowId: 7822, commit: '7b215a49a9211d22a1cf8e3c71ff2df53494c082' },
  ];
  const visibleIds = visible.map((entry, index) => context._compCardIdForEntry(entry, index, 'sweep'));
  let focusId = 'comp-39';
  if (!focusId || !visibleIds.includes(focusId)) focusId = visibleIds[0];

  assert.deepEqual(visibleIds, ['comp-sweep-q7864', 'comp-sweep-q7852', 'comp-sweep-q7822']);
  assert.equal(focusId, 'comp-sweep-q7864');
});
