import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILD_PROMPT_APPROVAL_SOURCE,
  buildQubicApprovalPayload,
  buildQubicOnboardingPrompt,
  extractNextPromptNumber,
  normalizeGuidedBuildAnswers,
} from '../src/apollo/onboarding-build-prompt.js';

test('build prompt uses stored answers and registered project path without asking for a directory', () => {
  const answers = normalizeGuidedBuildAnswers({
    answers: {
      vibe: 'cosmic marble',
      marks: 'stars and moons',
      theme: 'dark',
      icon: 'stacked cube',
    },
  });

  const prompt = buildQubicOnboardingPrompt({
    answers,
    theme: {
      p1_color: '#ff99cc',
      p2_color: '#77ddff',
      mark_p1: 'stars',
      mark_p2: 'moons',
      theme_default: 'dark',
    },
    appliedKeys: ['p1_color', 'p2_color', 'mark_p1', 'mark_p2', 'theme_default'],
    projectPath: 'C:/Users/example/Orbit Projects/Qubic',
  });

  assert.match(prompt, /^Theme Preview/);
  assert.match(prompt, /cosmic marble palette/);
  assert.match(prompt, /stars\/moons marks/);
  assert.match(prompt, /dark mode/);
  assert.match(prompt, /Target: C:\/Users\/example\/Orbit Projects\/Qubic/);
  assert.doesNotMatch(prompt, /Sidebar app icon direction/);
  assert.doesNotMatch(prompt, /complexity:/);
  assert.doesNotMatch(prompt, /ask the user for a directory/i);
});

test('approval payload owns local theme build action labels and sanitized theme', () => {
  const theme = { mark_p1: 'gumdrop', mark_p2: 'lollipop', theme_default: 'light' };
  const payload = buildQubicApprovalPayload({
    approvalId: 'approval-1',
    promptContent: 'Theme Preview\nCandyland palette, gumdrop/lollipop marks, light mode',
    projectPath: 'C:/Qubic',
    projectExistedBeforeCreate: false,
    createProjectAttempted: true,
    theme,
    fontImport: null,
    themeSummary: 'Candyland palette, gumdrop/lollipop marks, light mode',
  });

  assert.equal(payload.kind, 'local-theme-build');
  assert.equal(payload.title, 'Theme Preview');
  assert.equal(payload.summary, 'Candyland palette, gumdrop/lollipop marks, light mode');
  assert.equal(payload.secondaryLine, 'Orbit will apply this theme locally. No coding agent is needed for this step.');
  assert.deepEqual(payload.theme, theme);
  assert.equal(payload.actions.review.label, 'Review Theme');
  assert.equal(payload.actions.approve.label, 'Approve and Build Qubic');
  assert.equal(payload.actions.approve.source, BUILD_PROMPT_APPROVAL_SOURCE);
  assert.equal(payload.metadata.projectPath, 'C:/Qubic');
});

test('next prompt number is derived from completion entries', () => {
  assert.equal(extractNextPromptNumber({ entries: [{ number: 2 }, { promptNumber: 8 }] }), 9);
  assert.equal(extractNextPromptNumber({ nextNumber: 11, entries: [{ number: 8 }] }), 11);
  assert.equal(extractNextPromptNumber({ entries: [] }), 1);
});
