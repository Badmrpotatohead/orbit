import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

test('compact pipeline cards use defined structural-lint state for failure-condition warnings', () => {
  assert.doesNotMatch(pipeline, /\b_missingFailureConditions\b/);
  assert.match(
    pipeline,
    /item\.noFailureConditions \|\| \(_structuralLintKnown && !_hasFailureConditionsSection\)/,
  );
});
