import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePromptPrecheckWarnings, withPromptPrecheckMetadata } from './prompt-precheck.js';

test('detects package install commands', () => {
  const warnings = analyzePromptPrecheckWarnings('Run npm install before editing.');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'install_command');
});

test('detects listed NEEDS_INPUT phrases without broad false positives', () => {
  assert.equal(
    analyzePromptPrecheckWarnings('Please list all major steps you will implement.')[0].type,
    'needs_input_trigger',
  );
  assert.deepEqual(analyzePromptPrecheckWarnings('Ask good questions in comments but keep going.'), []);
});

test('clean short prompt has no warnings', () => {
  const warnings = analyzePromptPrecheckWarnings('[Orbit] Prompt #1 - Fix\ncomplexity: low\n\nChange one button label.');
  assert.deepEqual(warnings, []);
});

test('detects wide file scope with file count', () => {
  const body = [
    'src/a.ts',
    'src/b.tsx',
    'src/c.js',
    'src/d.jsx',
    'src/e.astro',
    'src/f.css',
    'src/g.ts',
    'src/h.ts',
    'src/i.ts',
  ].join('\n');
  const warning = analyzePromptPrecheckWarnings(body).find(w => w.type === 'wide_file_scope');
  assert.equal(warning.fileCount, 9);
});

test('metadata helper preserves existing metadata', () => {
  const metadata = withPromptPrecheckMetadata('npx create-next-app demo', { sourceNode: 'local' });
  assert.equal(metadata.sourceNode, 'local');
  assert.equal(metadata.promptPrecheckWarnings[0].type, 'install_command');
});

test('metadata helper sets requiresReviewAck for wide_file_scope and multi_part depending on complexity', () => {
  const wideBody = [
    'complexity: medium',
    'src/a.ts', 'src/b.tsx', 'src/c.js', 'src/d.jsx', 'src/e.astro',
    'src/f.css', 'src/g.ts', 'src/h.ts', 'src/i.ts'
  ].join('\n');
  const metadataWide = withPromptPrecheckMetadata(wideBody);
  assert.equal(metadataWide.requiresReviewAck, true);

  const multiPartBody = 'complexity: high\nPART 1: setup. PART 2: verify.';
  const metadataMultiPart = withPromptPrecheckMetadata(multiPartBody);
  assert.equal(metadataMultiPart.requiresReviewAck, true);

  // Low complexity should never set requiresReviewAck
  const lowWideBody = [
    'complexity: low',
    'src/a.ts', 'src/b.tsx', 'src/c.js', 'src/d.jsx', 'src/e.astro',
    'src/f.css', 'src/g.ts', 'src/h.ts', 'src/i.ts'
  ].join('\n');
  const metadataLowWide = withPromptPrecheckMetadata(lowWideBody);
  assert.equal(metadataLowWide.requiresReviewAck, undefined);

  // Unset complexity but short/simple should not set requiresReviewAck
  const unsetShortWideBody = [
    'src/a.ts', 'src/b.tsx', 'src/c.js', 'src/d.jsx', 'src/e.astro',
    'src/f.css', 'src/g.ts', 'src/h.ts', 'src/i.ts'
  ].join('\n');
  const metadataUnsetShortWide = withPromptPrecheckMetadata(unsetShortWideBody);
  assert.equal(metadataUnsetShortWide.requiresReviewAck, undefined);

  // Unset complexity but long/not simple should set requiresReviewAck
  const unsetLongWideBody = [
    'src/a.ts', 'src/b.tsx', 'src/c.js', 'src/d.jsx', 'src/e.astro',
    'src/f.css', 'src/g.ts', 'src/h.ts', 'src/i.ts',
    'A'.repeat(2000)
  ].join('\n');
  const metadataUnsetLongWide = withPromptPrecheckMetadata(unsetLongWideBody);
  assert.equal(metadataUnsetLongWide.requiresReviewAck, true);

  const cleanBody = 'Run npm install before editing.';
  const metadataClean = withPromptPrecheckMetadata(cleanBody);
  assert.equal(metadataClean.requiresReviewAck, undefined);
});

