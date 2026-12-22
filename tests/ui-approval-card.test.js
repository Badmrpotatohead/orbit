import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const approvalCardSrc = readFileSync(resolve(root, 'src/ui/onboarding/ApprovalCard.tsx'), 'utf8');

test('approval card is driven by guided onboarding state machine fields', () => {
  assert.match(approvalCardSrc, /state\.currentStep === 'build_prompt_approval'/);
  assert.match(approvalCardSrc, /allowedNextSteps\.includes\('build_prompt_queued'\)/);
  assert.match(approvalCardSrc, /state\.buildPromptPrepared === true/);
  assert.match(approvalCardSrc, /state\.buildPromptQueued !== true/);
});

test('approval button requests the build queue transition', () => {
  assert.match(approvalCardSrc, /onBuildSequenceRequested/);
  assert.match(approvalCardSrc, /nextStep: 'build_prompt_queued'/);
  assert.match(approvalCardSrc, /source: 'approval-card'/);
});

test('guided Qubic rendering only follows explicit state visibility', () => {
  assert.match(approvalCardSrc, /return state\.qubicVisible === true/);
  assert.match(approvalCardSrc, /showQubic: shouldRenderQubicDuringGuidedFlow\(state\),/);
});
