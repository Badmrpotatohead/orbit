import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { runnerAuthStateSignal } from '../src/agent-sessions/auth-boundary.js';
import { agentPermissionConfigFor } from '../src/agent-sessions/agent-permission-config.js';
import {
  RECORDED_SETS,
  recordedSetFor,
  runnerReadiness,
  structuredModeSupportFor,
} from '../src/agent-sessions/recorded-outcomes.js';
import { vendorResumeSupportFor } from '../src/agent-sessions/session-manager.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routesSource = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
const registrySource = readFileSync(new URL('../src/coding-runner-registry.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const modelPricesSource = [
  readFileSync(new URL('../src/model-prices.js', import.meta.url), 'utf8'),
  readFileSync(new URL('../src/data/model-prices.json', import.meta.url), 'utf8'),
].join('\n');

test('CodeWhale is absent from every Agent Sessions listing and adapter', () => {
  const expected = ['claude', 'codex', 'antigravity', 'grok', 'opencode'];
  assert.deepEqual(Object.keys(RECORDED_SETS), expected);
  assert.deepEqual(runnerReadiness().map(entry => entry.runnerId), expected);
  assert.equal(recordedSetFor('codewhale'), null);
  assert.equal(agentPermissionConfigFor('codewhale'), null);
  assert.equal(runnerAuthStateSignal('codewhale'), null);
  assert.equal(vendorResumeSupportFor('codewhale').supported, false);

  const agentUiStart = dashboardSource.indexOf('// ── Agent Sessions inline panel');
  const preferencesStart = dashboardSource.indexOf('// ── Agent Sessions preferences', agentUiStart);
  const nextSection = dashboardSource.indexOf('// ── ', preferencesStart + 10);
  assert.ok(agentUiStart >= 0 && preferencesStart > agentUiStart);
  assert.doesNotMatch(dashboardSource.slice(agentUiStart, preferencesStart), /codewhale/i);
  assert.doesNotMatch(dashboardSource.slice(preferencesStart, nextSection > preferencesStart ? nextSection : undefined), /codewhale/i);
  assert.match(routesSource, /This agent is no longer supported in Orbit\./);
});

test('queue-side DeepSeek configuration still points at CodeWhale, with no price-table entry', () => {
  const queueConfigFixture = {
    settings: {
      deepseekCliRunner: 'codewhale',
      providerHarnesses: { deepseek: 'codewhale' },
    },
    projects: {
      fixture: {
        settings: {
          deepseekCliRunner: 'codewhale',
          providerHarnesses: { deepseek: 'codewhale' },
        },
      },
    },
  };

  assert.equal(queueConfigFixture.settings.deepseekCliRunner, 'codewhale');
  assert.equal(queueConfigFixture.settings.providerHarnesses.deepseek, 'codewhale');
  assert.equal(queueConfigFixture.projects.fixture.settings.deepseekCliRunner, 'codewhale');
  assert.equal(queueConfigFixture.projects.fixture.settings.providerHarnesses.deepseek, 'codewhale');
  assert.match(registrySource, /deepseek:\s*'codewhale'/);
  assert.match(serverSource, /settings\?\.deepseekCliRunner/);
  assert.match(serverSource, /providerHarnesses\?\.\[provider\]/);
  assert.doesNotMatch(modelPricesSource, /codewhale/i);
});
