import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function loadInitialPipelineState(firstLaunchState, { unreadable = false } = {}) {
  const start = dashboard.indexOf('async function getInitialPipelineState(');
  const end = dashboard.indexOf('\n}\n\nasync function safeText', start) + 2;
  assert.ok(start !== -1 && end > start, 'the initial Pipeline state resolver must exist');
  const getState = unreadable
    ? async () => { throw new Error('first-launch state unavailable'); }
    : async () => firstLaunchState;
  const ctx = {
    window: { orbit: { firstLaunch: { getState } } },
  };
  vm.createContext(ctx);
  vm.runInContext(`${dashboard.slice(start, end)}\nthis.resolve = getInitialPipelineState;`, ctx);
  return { resolve: ctx.resolve, window: ctx.window };
}

test('a completed onboarding state restores the saved Pipeline without starting its tour', async () => {
  const cfg = {
    pipelineOpen: true,
    settings: { onboardingComplete: true },
  };
  const firstLaunchState = {
    firstLaunch: false,
    firstLaunchAttempted: false,
    firstLaunchCompleted: true,
    settings: cfg.settings,
  };
  const { resolve, window } = loadInitialPipelineState(firstLaunchState);

  assert.equal(await resolve(cfg), true, 'the saved Pipeline state should be restored');
  assert.equal(window._orbitOnboardingActive, false, 'completed onboarding must not be active');
});

test('a genuine fresh install remains active', async () => {
  const { resolve, window } = loadInitialPipelineState({
    firstLaunch: true,
    firstLaunchAttempted: false,
    firstLaunchCompleted: false,
  });

  assert.equal(await resolve({ pipelineOpen: true }), false);
  assert.equal(window._orbitOnboardingActive, true);
});

test('an incomplete first launch remains active', async () => {
  const { resolve, window } = loadInitialPipelineState({
    firstLaunch: true,
    firstLaunchAttempted: true,
    firstLaunchCompleted: false,
  });

  assert.equal(await resolve({ pipelineOpen: true }), false);
  assert.equal(window._orbitOnboardingActive, true);
});

// Failing to read the first-launch state is not proof that onboarding finished.
test('an unreadable first-launch state keeps the Pipeline closed', async () => {
  const fn = dashboard.slice(
    dashboard.indexOf('async function getInitialPipelineState('),
    dashboard.indexOf('\n}', dashboard.indexOf('async function getInitialPipelineState(')),
  );
  assert.match(fn, /firstLaunchKnown/, 'read success must be tracked separately from the value');
  assert.match(fn, /_configSaysMidOnboarding/, 'the config payload must supply the fallback evidence');
  assert.doesNotMatch(fn, /cfg\?\.onboardingComplete === true/,
    'that key is never sent by /config/settings, so the branch was dead');

  const { resolve, window } = loadInitialPipelineState(null, { unreadable: true });
  assert.equal(await resolve({ pipelineOpen: true, onboardingPath: 'guided' }), false);
  assert.equal(window._orbitOnboardingActive, true, 'config evidence must keep onboarding active');
});
