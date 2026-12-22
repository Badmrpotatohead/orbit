import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dashboardSource = readFileSync(resolve('src/dashboard.html'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(dashboardSource);
  if (!match) throw new Error(`Function ${name} not found`);
  const open = dashboardSource.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < dashboardSource.length && depth > 0) {
    const ch = dashboardSource[cursor++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return dashboardSource.slice(match.index, cursor);
}

function buildModeHarness(pipelineMode = 'basic') {
  const events = [];
  const state = { settings: { uiMode: 'basic' } };
  const window = {
    _rpDensityMode: pipelineMode,
    rpSetDensityMode(mode) {
      events.push(`pipeline:${mode}`);
      this._rpDensityMode = mode;
    },
  };
  const factory = new Function(
    'state',
    'window',
    'saveSettingsDebounced',
    'applyUiMode',
    'renderAllWindows',
    `${extractFunction('_syncPipelineDensityWithUiMode')}
     ${extractFunction('setUiMode')}
     return setUiMode;`,
  );
  const setUiMode = factory(
    state,
    window,
    () => events.push('save'),
    mode => events.push(`ui:${mode}`),
    () => events.push('windows'),
  );
  return { events, state, window, setUiMode };
}

test('footer Advanced mode immediately updates pipeline density', () => {
  const harness = buildModeHarness('basic');

  harness.setUiMode('advanced');

  assert.equal(harness.state.settings.uiMode, 'advanced');
  assert.equal(harness.window._rpDensityMode, 'advanced');
  assert.deepEqual(harness.events, ['save', 'ui:advanced', 'pipeline:advanced', 'windows']);
});

test('footer mode avoids a redundant pipeline force-render when density already matches', () => {
  const harness = buildModeHarness('advanced');

  harness.setUiMode('advanced');

  assert.equal(harness.events.includes('pipeline:advanced'), false);
  assert.deepEqual(harness.events, ['save', 'ui:advanced', 'windows']);
});

test('startup reconciles saved UI mode into pipeline density after settings load', () => {
  assert.match(
    dashboardSource,
    /applyUiMode\(_getUiMode\(\)\);\s*_syncPipelineDensityWithUiMode\(_getUiMode\(\)\);/,
  );
});
