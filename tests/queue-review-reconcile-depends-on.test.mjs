import test from 'node:test';
import assert from 'node:assert/strict';

import { applyReviewPatchesWithPromptInvariants, preserveReconcileDependsOnInvariant } from '../src/routes/queue.js';

const basePrompt = [
  '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
  'complexity: medium',
  '',
  '## Context',
  'Review reconcile should not invent dependency metadata.',
  '',
  '## Task',
  'Keep prompt content stable.',
].join('\n');

test('reconcile strips injected depends_on metadata at line 3 when original has none', () => {
  const reconciled = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    'depends_on: 2529a',
    '',
    '## Context',
    'Review reconcile should not invent dependency metadata.',
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(basePrompt, reconciled);

  assert.equal(result.includes('\ndepends_on:'), false);
});

test('reconcile strips injected depends_on metadata after line 10 when original has none', () => {
  const reconciled = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    '',
    '## Context',
    'Line 5',
    'Line 6',
    'Line 7',
    'Line 8',
    'Line 9',
    'Line 10',
    'Line 11',
    'depends_on: 2529a',
    'Line 13',
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(basePrompt, reconciled);

  assert.equal(result.includes('\ndepends_on:'), false);
  assert.match(result, /Line 11\nLine 13/);
});

test('reconcile restores original depends_on metadata when reconciled content removes it', () => {
  const original = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    'depends_on: 2529a',
    '',
    '## Context',
    'Review reconcile should preserve dependency metadata.',
  ].join('\n');
  const reconciled = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    '',
    '## Context',
    'Review reconcile should preserve dependency metadata.',
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(original, reconciled);

  assert.equal(result.split('\n')[2], 'depends_on: 2529a');
  assert.equal((result.match(/^\s*depends_on\s*:/gmi) || []).length, 1);
});

test('reconcile restores original depends_on metadata when reconciled content changes it', () => {
  const original = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    'depends_on: 2529a',
    '',
    '## Context',
    'Review reconcile should preserve dependency metadata.',
  ].join('\n');
  const reconciled = [
    '[Orbit] Prompt #2530 - Fix reconcile dependency metadata',
    'complexity: medium',
    'depends_on: 9999',
    '',
    '## Context',
    'Review reconcile should preserve dependency metadata.',
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(original, reconciled);

  assert.equal(result.split('\n')[2], 'depends_on: 2529a');
  assert.equal(result.includes('depends_on: 9999'), false);
});

test('reconcile preserves inline body prose mentioning depends_on', () => {
  const reconciled = [
    basePrompt,
    '',
    '## Notes',
    'Do not remove inline prose that merely mentions depends_on in a sentence.',
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(basePrompt, reconciled);

  assert.match(result, /merely mentions depends_on in a sentence/);
});

test('high prompt with dependency/chain metadata is reconciled by Apollo and complexity/depends_on metadata survives', () => {
  const original = [
    '[Project] Prompt #123 — High complexity test',
    'complexity: high',
    'depends_on: 122',
    '',
    '## Context',
    'Original high complexity context.'
  ].join('\n');

  const reconciled = [
    '[Project] Prompt #123 — High complexity test',
    '## Context',
    'Reconciled body content that addresses the gaps.'
  ].join('\n');

  const result = preserveReconcileDependsOnInvariant(original, reconciled);

  const lines = result.split(/\r?\n/);
  assert.equal(lines[0], '[Project] Prompt #123 — High complexity test');
  assert.equal(lines[1], 'complexity: high');
  assert.equal(lines[2], 'depends_on: 122');
  assert.equal(result.includes('Reconciled body content that addresses the gaps.'), true);
  assert.equal(result.includes('Original high complexity context.'), false);
});

test('low/medium reconciled prompts are not incorrectly marked high', () => {
  const originalMedium = [
    '[Project] Prompt #123 — Medium complexity test',
    'complexity: medium',
    '',
    '## Context',
    'Original medium complexity context.'
  ].join('\n');

  const reconciledMedium = [
    '[Project] Prompt #123 — Medium complexity test',
    '## Context',
    'Reconciled medium body.'
  ].join('\n');

  const resultMedium = preserveReconcileDependsOnInvariant(originalMedium, reconciledMedium);
  const linesMedium = resultMedium.split(/\r?\n/);
  assert.equal(linesMedium[1], 'complexity: medium');
  assert.equal(resultMedium.includes('complexity: high'), false);

  const originalLow = [
    '[Project] Prompt #123 — Low complexity test',
    'complexity: low',
    '',
    '## Context',
    'Original low complexity context.'
  ].join('\n');

  const reconciledLow = [
    '[Project] Prompt #123 — Low complexity test',
    '## Context',
    'Reconciled low body.'
  ].join('\n');

  const resultLow = preserveReconcileDependsOnInvariant(originalLow, reconciledLow);
  const linesLow = resultLow.split(/\r?\n/);
  assert.equal(linesLow[1], 'complexity: low');
  assert.equal(resultLow.includes('complexity: high'), false);
});

test('review patch helper applies multiple validated patches atomically', () => {
  const original = [
    '[Project] Prompt #123 — Patch test',
    'complexity: medium',
    '',
    '## Context',
    'Old context.',
    '',
    '## Verification',
    'Run tests.',
  ].join('\n');

  const result = applyReviewPatchesWithPromptInvariants(original, [
    { operation: 'replace_text', anchor: 'Old context.', replacement: 'Updated context.' },
    { operation: 'replace_text', anchor: 'Run tests.', replacement: 'Run `npm test`.' },
  ]);

  assert.equal(result.ok, true);
  assert.match(result.content, /Updated context/);
  assert.match(result.content, /Run `npm test`/);
  assert.equal(result.content.split('\n')[0], '[Project] Prompt #123 — Patch test');
  assert.equal(result.content.split('\n')[1], 'complexity: medium');
});

test('review patch helper leaves prompt unchanged when an anchor is missing', () => {
  const original = '[Project] Prompt #123 — Patch test\ncomplexity: medium\n\n## Task\nKeep this.';
  const result = applyReviewPatchesWithPromptInvariants(original, [
    { operation: 'replace_text', anchor: 'Not here.', replacement: 'Changed.' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.content, original);
  assert.match(result.failures[0].message, /Searched for: "Not here\."/);
});

test('review patch helper leaves prompt unchanged when an anchor is duplicated', () => {
  const original = '[Project] Prompt #123 — Patch test\ncomplexity: medium\n\nSame\nSame';
  const result = applyReviewPatchesWithPromptInvariants(original, [
    { operation: 'replace_text', anchor: 'Same', replacement: 'Changed' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.content, original);
  assert.match(result.failures[0].message, /matched 2 places/);
});
