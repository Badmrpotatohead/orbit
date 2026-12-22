import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendReviewWarnings,
  detectPromptReviewWarnings,
  extractConcretePromptPaths,
  mergeDependencyPrelaunchNotes,
  parseSupersedes,
  PRELAUNCH_DEPENDENCY_NOTE,
  sanitizeQueueOverlapStopLanguage,
} from '../src/queue-prelaunch-deferral.js';

test('supersedes references are parsed without mutating dependency text', () => {
  const content = [
    '[Orbit] #4637 - Follow-up',
    'depends_on: 4635',
    'supersedes #4635',
    '',
    'Original prompt body stays intact.',
  ].join('\n');

  assert.deepEqual(parseSupersedes(content), ['4635']);
  assert.equal(content.includes('depends_on: 4635'), true);
});

test('dependency shipped note is stored separately and idempotently mergeable', () => {
  const notes = mergeDependencyPrelaunchNotes(['keep me'], ['4635', '4635']);

  assert.deepEqual(notes, [
    'keep me',
    PRELAUNCH_DEPENDENCY_NOTE('4635'),
  ]);
});

test('prompt review flags hard pending approval stop language', () => {
  const warnings = detectPromptReviewWarnings('STOP if any pending_approval prompt touches src/queue.js');

  assert.deepEqual(warnings, [
    'Pending approval overlap should be handled by Orbit queue deferral, not agent failure.',
  ]);
});

test('keyword-only subsystem mentions warn but do not create concrete paths', () => {
  const prompt = 'Investigate completion logs and projection behavior before editing.';

  assert.deepEqual(extractConcretePromptPaths(prompt), []);
  assert.deepEqual(detectPromptReviewWarnings(prompt), [
    'Subsystem wording was detected without concrete file paths; Orbit will warn but not automatically block launch from keywords alone.',
  ]);
});

test('review warnings are appended to structured review text without rewriting prompt content', () => {
  const review = JSON.stringify({
    verdict: 'READY',
    findings: [],
    rewrittenPrompt: 'Original prompt body',
  });

  const next = appendReviewWarnings(review, [
    'Pending approval overlap should be handled by Orbit queue deferral, not agent failure.',
  ]);
  const parsed = JSON.parse(next);

  assert.equal(parsed.rewrittenPrompt, 'Original prompt body');
  assert.deepEqual(parsed.findings, [
    'Pending approval overlap should be handled by Orbit queue deferral, not agent failure.',
  ]);
});

test('normalization removes queue-overlap STOP language from rewritten implementation prompts', () => {
  const review = JSON.stringify({
    verdict: 'READY',
    findings: [],
    rewrittenPrompt: [
      '[Orbit] Prompt #4652 - Demo',
      'STOP if any pending_approval prompt touches src/queue.js',
      'Fail on broad adjacent work before editing.',
      'Implement src/queue.js safely.',
    ].join('\n'),
  });

  const next = appendReviewWarnings(review, detectPromptReviewWarnings(JSON.parse(review).rewrittenPrompt));
  const parsed = JSON.parse(next);

  assert.doesNotMatch(parsed.rewrittenPrompt, /STOP.*pending_approval/i);
  assert.doesNotMatch(parsed.rewrittenPrompt, /Fail on broad adjacent work/i);
  assert.match(parsed.rewrittenPrompt, /Implement src\/queue\.js safely/);
});

test('sanitizer preserves truthful local stop checks', () => {
  const prompt = [
    'Stop if required input file context/design.md is missing.',
    'Do not use destructive git operations.',
  ].join('\n');

  assert.equal(sanitizeQueueOverlapStopLanguage(prompt), prompt);
});
