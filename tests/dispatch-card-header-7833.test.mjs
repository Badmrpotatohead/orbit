import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = dashboard.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(start, index + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

test('Dispatch card headers reserve space for labels, metadata, and node pills', () => {
  const header = extractFunction('_pbDispatchCardHeader');
  const badge = extractFunction('_pbNodeBadge');
  const lane = extractFunction('_pbRenderLane');
  const legacyLane = extractFunction('_pbRenderLegacyAndroidLane');

  assert.match(header, /title="\$\{esc\(label\)\}"/);
  assert.match(header, /min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12\.5px/);
  assert.match(header, /grid-template-columns:30px minmax\(0,1fr\) minmax\(0,42%\)/);
  assert.match(header, /width:30px;height:30px;flex-shrink:0;grid-row:1 \/ span 2/);
  assert.match(header, /grid-column:2 \/ 4;min-width:0/);
  assert.match(badge, /max-width:min\(42%, 180px\)/);

  const headerCalls = lane.match(/_pbDispatchCardHeader\(/g) || [];
  assert.equal(headerCalls.length, 1, 'active and inactive actions share one header');
  assert.match(lane, /lane.state === 'active' \? 'online' : 'offline'/);
  assert.doesNotMatch(lane, /buildCommand|failure_reason/);
  assert.match(legacyLane, /_pbDispatchCardHeader\('android', target\.label, `\$\{artifact\} · compatibility lane`/);
});
