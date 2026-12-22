import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeApolloGuidedOnboardingState, recordGuidedOnboardingAnswer } from '../src/apollo/onboarding-state.js';
import { persistGuidedOnboardingState } from '../src/apollo/onboarding-persistence.js';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function moveToQ1(config) {
  normalizeApolloGuidedOnboardingState(config);
  config.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  config.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
}

test('guided onboarding persistence reloads fresh disk config before saving turn state', () => {
  const staleConfig = {
    port: 4853,
    global_context_dir: 'global',
    projects: {},
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
  };
  let diskConfig = clone(staleConfig);

  for (let i = 0; i < 18; i += 1) {
    diskConfig[`provisioned_${i}`] = { value: i };
  }

  const savedConfigs = [];
  const persisted = persistGuidedOnboardingState({
    loadConfig: () => clone(diskConfig),
    saveConfig: (nextConfig) => {
      savedConfigs.push(clone(nextConfig));
      diskConfig = clone(nextConfig);
    },
    mutator: (freshConfig) => {
      moveToQ1(freshConfig);
      const result = recordGuidedOnboardingAnswer(freshConfig, { value: 'cosmic marble' });
      freshConfig.settings.onboardingMilestones[result.step.milestone] = true;
      return { guidedState: freshConfig.settings.apolloGuidedOnboarding, result };
    },
  });

  assert.equal(savedConfigs.length, 1);
  assert.equal(persisted.result.ok, true);
  // #4968 — record-time normalization title-cases the persisted answer.
  assert.equal(diskConfig.settings.apolloGuidedOnboarding.answers.vibe, 'Cosmic Marble');
  for (let i = 0; i < 18; i += 1) {
    assert.deepEqual(diskConfig[`provisioned_${i}`], { value: i });
  }
});

test('guided rail save path uses the latest config loaded at save time', () => {
  const loadSnapshots = [
    {
      port: 4853,
      projects: {},
      settings: { onboardingPath: 'guided', onboardingMilestones: {} },
    },
    {
      port: 4853,
      projects: {},
      settings: { onboardingPath: 'guided', onboardingMilestones: {} },
      oauth: { provisioned: true },
      tunnel: { provisioned: true },
      sivants: { provisioned: true },
    },
  ];
  let loadCount = 0;
  let savedConfig = null;

  const initialConfig = clone(loadSnapshots[loadCount++]);
  normalizeApolloGuidedOnboardingState(initialConfig);

  persistGuidedOnboardingState({
    loadConfig: () => clone(loadSnapshots[loadCount++]),
    saveConfig: (nextConfig) => {
      savedConfig = clone(nextConfig);
    },
    mutator: (freshConfig) => {
      const { state } = normalizeApolloGuidedOnboardingState(freshConfig);
      return { guidedState: state };
    },
  });

  assert.equal(savedConfig.oauth.provisioned, true);
  assert.equal(savedConfig.tunnel.provisioned, true);
  assert.equal(savedConfig.sivants.provisioned, true);
  assert.equal(savedConfig.settings.apolloGuidedOnboarding.currentStep, 'opening');
});

test('guided persistence preserves a Sivants sign-in that happened after the turn captured config', () => {
  const staleTurnConfig = {
    port: 4853,
    projects: {},
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
  };
  let diskConfig = clone(staleTurnConfig);

  // OAuth writes the vault token and its cached profile while an already-open
  // guided turn still holds staleTurnConfig in memory.
  diskConfig.sivants = { loggedIn: true, email: 'fresh@example.test', accountId: 'account-fresh' };

  persistGuidedOnboardingState({
    loadConfig: () => clone(diskConfig),
    saveConfig: (nextConfig) => { diskConfig = clone(nextConfig); },
    mutator: (freshConfig) => {
      normalizeApolloGuidedOnboardingState(freshConfig);
      freshConfig.settings.apolloGuidedOnboarding.qubicCreationInProgress = true;
      return { guidedState: freshConfig.settings.apolloGuidedOnboarding };
    },
  });

  assert.deepEqual(diskConfig.sivants, {
    loggedIn: true,
    email: 'fresh@example.test',
    accountId: 'account-fresh',
  });
  assert.equal(diskConfig.settings.apolloGuidedOnboarding.qubicCreationInProgress, true);
});

test('config key-loss guard still aborts writes that remove more than half of top-level keys', () => {
  const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-config-guard-'));
  mkdirSync(tempOrbitDir, { recursive: true });
  const configPath = join(tempOrbitDir, 'config.json');
  const existing = {
    port: 4853,
    global_context_dir: join(tempOrbitDir, 'global'),
    projects: {},
    settings: {},
    oauth: {},
    tunnel: {},
    sivants: {},
    node: {},
    // Normalization injects these three on every write, so a caller that saves only
    // { port } still lands five top-level keys. The guard compares key COUNTS, so the
    // fixture has to carry enough keys for a minimal save to cross the 50% line —
    // otherwise the test passes without ever exercising the abort it names.
    retiredProjectIds: [],
    updates: {},
    sivants_models: {},
  };
  writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf8');

  const script = `
    import { saveConfig } from './src/config.js';
    try {
      saveConfig({ port: 4853 });
      process.exit(2);
    } catch (err) {
      if (!String(err?.message || '').includes('Config write aborted')) process.exit(3);
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, ORBIT_CONFIG_DIR: tempOrbitDir },
    stdio: 'pipe',
  });

  const after = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(after, existing);
});
