import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('Qubic creation consumes the stateless single-ingress classifier', () => {
  assert.match(server, /classifyGuidedTurnIntentPrimary\(latestUserText/);
  assert.match(server, /_advanceGuidedQubicBuildPhase\(buildDisk, \{ turnIntent: guidedTurnIntent/);
  assert.match(server, /mapGuidedTurnIntentToStepAction\(turnIntent, \{ currentStep: step \}\)/);
  assert.doesNotMatch(server, /_resolveGuidedConfirmationIntent|const affirmative = userConfirmed/);
});

test('unconfirmed Qubic creation gets server-owned honest narration and skips model reply', () => {
  assert.match(server, /driveApolloOnboardingEvent\('qubic_create_waiting'/);
  assert.match(server, /_adv\.step === 'qubic_create_waiting'/);
  assert.match(server, /I haven't created Qubic yet/);
});

test('Qubic confirmation turns bypass the Q1/Q2 answer recorder', () => {
  assert.match(server, /if \(!currentGuidedAnswerStep\(guidedState\)\)/);
  assert.match(server, /attempted: false/);
});
