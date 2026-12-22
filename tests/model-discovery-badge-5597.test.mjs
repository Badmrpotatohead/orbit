import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { refreshProviderModelState } from '../src/config.js';

test('model discovery distinguishes a failed fetch from a successful API omission', () => {
  const config = {
    settings: {
      modelState: {
        deepseek: [{
          id: 'deepseek-v4-pro', provider: 'deepseek', category: 'chat',
          enabled: true, curated: true, deprecated: false,
          discoveryStatus: 'unconfirmed', selectionChanged: false,
          lastSeenAt: 'cached', notifiedAt: null, dismissedAt: null,
        }],
      },
    },
  };

  refreshProviderModelState(config, 'deepseek', [], { fetchSucceeded: false });
  assert.deepEqual(config.settings.modelState.deepseek[0].discoveryStatus, 'unconfirmed');
  assert.equal(config.settings.modelState.deepseek[0].deprecated, false);

  refreshProviderModelState(config, 'deepseek', [], {
    curatedModels: { deepseek: [] }, fetchSucceeded: true,
  });
  assert.equal(config.settings.modelState.deepseek[0].discoveryStatus, 'unconfirmed');
  assert.equal(config.settings.modelState.deepseek[0].deprecated, false);

  config.settings.modelState.deepseek[0].discoveryStatus = 'confirmed';
  refreshProviderModelState(config, 'deepseek', [], {
    curatedModels: { deepseek: [] }, fetchSucceeded: true,
  });
  assert.equal(config.settings.modelState.deepseek[0].discoveryStatus, 'retired');
  assert.equal(config.settings.modelState.deepseek[0].deprecated, true);
});

test('model selection renders distinct badges and handles persistence failures visibly', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /Not confirmed by provider — check API key/);
  assert.match(source, /No longer in provider API/);
  assert.match(source, /Could not save model selection:/);
  assert.match(source, /response\.ok/);
});
