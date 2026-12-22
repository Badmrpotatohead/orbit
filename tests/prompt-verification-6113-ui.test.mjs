import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

test('pipeline card renders failed and unreported verification as distinct states', () => {
  assert.match(pipelineSource, /data-rp-verification-failed/);
  assert.match(pipelineSource, /verification failed/);
  assert.match(pipelineSource, /data-rp-verification-unreported/);
  assert.match(pipelineSource, /verification unanswered — not shipped/);
  assert.match(pipelineSource, /Every declared item needs PASS, FAIL, or NOT-RUN/);
  assert.match(pipelineSource, /#991B1B/);
  assert.match(pipelineSource, /#B58A2E/);
});
