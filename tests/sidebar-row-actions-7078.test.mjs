import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const bodyStart = dashboard.indexOf('{', dashboard.indexOf(')', start));
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(start, index + 1);
  }
  assert.fail(`could not bound ${name}`);
}




test('#7078 — organization metadata has durable homes and never derives ordering from DOM', () => {
  for (const field of ['sidebar_group', 'sidebar_order', 'sidebar_archived']) {
    assert.match(queue, new RegExp(field), `Apollo conversations persist ${field}`);
    assert.match(server, new RegExp(field), `Apollo API exposes persisted ${field}`);
  }
  const rows = functionSource('_apolloAgentSessionUnifiedRows');
  assert.match(rows, /row\.sidebar\?\.starred/);
  assert.match(rows, /row\.sidebar\?\.group/);
  assert.match(rows, /row\.sidebar\?\.order/);
  assert.match(rows, /row\.sidebar\?\.archived/);
  const move = functionSource('_apolloRowActionMove');
  assert.match(move, /_apolloRowActionPersist\(row, \{ order:/);
  assert.doesNotMatch(move, /querySelectorAll|children|previousElementSibling|nextElementSibling/,
    'reordering exchanges stored order values, never DOM positions');
});


test('#7078 — menu shortcuts do not run while a rename or group input owns focus', () => {
  const shortcuts = functionSource('_apolloRowActionShortcut');
  assert.match(shortcuts, /input, textarea, select, \[contenteditable/);
  assert.match(shortcuts, /event\.preventDefault\(\)/);
  assert.doesNotMatch(dashboard, /Fork/);
});
