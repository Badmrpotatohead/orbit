import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  assert.ok(start >= 0 && end > start, `${startNeedle} must remain discoverable`);
  return source.slice(start, end);
}

test('Queue & Sessions toggle turns on approving high and ludicrous with Approve All', () => {
  const renderer = sliceBetween(
    dashboardSource,
    'function renderQueueSessionsSettings()',
    '\nfunction renderIntelligenceSettings()',
  );
  // On means Approve All also approves high and ludicrous; the switch must not read inverted.
  assert.match(renderer, /Approve All includes high and ludicrous/);
  assert.doesNotMatch(renderer, /Approve All bypasses high and ludicrous/);
  assert.match(renderer, /checked: s\.approveAllIncludesHigh === true/);
  // Clicking sets the opposite of the current value.
  assert.match(renderer, /toggleApproveAllIncludesHigh\(\$\{s\.approveAllIncludesHigh !== true\}\)/);
});

test('Approve All skips high and ludicrous unless include-high is on', () => {
  const approveAll = sliceBetween(
    dashboardSource,
    'async function pipelineApproveAllQueued()',
    '\nfunction _apolloHighSkippedCards',
  );
  assert.match(approveAll, /const skipHigh = !\(state\.settings && state\.settings\.approveAllIncludesHigh\)/);
  assert.match(approveAll, /i\.complexity === 'high' \|\| i\.complexity === 'ludicrous'/);
  assert.match(approveAll, /if \(skipHigh && isBypassedComplexity\(i\)\) return false/);
});

test('Approve All button title follows the bypass setting', () => {
  assert.match(pipelineSource, /id="rp-approve-all-btn"/);
  assert.match(pipelineSource, /state\.settings\.approveAllIncludesHigh/);
  assert.match(pipelineSource, /High and ludicrous prompts are left for you to approve individually/);
});

test('default settings leave Approve All bypass on', () => {
  assert.match(dashboardSource, /requireQueueApproval: true, approveAllIncludesHigh: false,/);
});
