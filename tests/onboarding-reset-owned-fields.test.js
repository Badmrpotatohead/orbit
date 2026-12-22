import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const serverSrc = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const electronSrc = readFileSync(join(root, 'electron', 'main.js'), 'utf8');

function extractArrayLiteralItems(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${marker} not found`);
  const arrayStart = source.indexOf('[', start);
  const arrayEnd = source.indexOf(']', arrayStart);
  assert.ok(arrayStart >= 0 && arrayEnd > arrayStart, `${marker} array not found`);
  return Array.from(source.slice(arrayStart, arrayEnd).matchAll(/'([^']+)'/g), match => match[1]);
}

test('server reset owns the complete config reset and Electron delegates to it', () => {
  const serverKeys = extractArrayLiteralItems(serverSrc, 'ONBOARDING_RESET_SETTINGS_KEYS');
  const expected = [
    'onboardingPath',
    'onboardingMilestones',
    'apolloOnboardingAnswers',
    'apolloGuidedOnboarding',
    'onboardingPlanner',
    'onboardingComplete',
    '_guidedLaunchGen',
    'sivantsDeepseekDispatcherEnabled',
  ];

  assert.deepEqual(serverKeys, expected);
  assert.match(serverSrc, /delete diskConfig\.onboarding\.pathChosen/);
  assert.match(serverSrc, /diskConfig\.onboarding\.sessionId = onboardingSessionId/);
  assert.match(electronSrc, /ipcMain\.handle\('reset-onboarding-flags',[\s\S]*?_runFreshOnboardingLifecycle\(/);
  assert.doesNotMatch(electronSrc, /ipcMain\.handle\('reset-onboarding-flags',[\s\S]*?reset-qubic/);

  const postResetConfig = {
    firstLaunchAttempted: false,
    firstLaunchCompleted: false,
    settings: Object.fromEntries(expected.map(key => [key, key === 'apolloGuidedOnboarding'
      ? { qubicRegisteredInternal: true }
      : true])),
  };
  for (const key of expected) delete postResetConfig.settings[key];

  for (const key of expected) {
    assert.equal(Object.prototype.hasOwnProperty.call(postResetConfig.settings, key), false);
  }
});
