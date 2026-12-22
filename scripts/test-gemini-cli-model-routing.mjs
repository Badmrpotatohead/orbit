import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const serverPath = join(root, 'src', 'server.js');
const source = readFileSync(serverPath, 'utf8');

const geminiArgsMatch = source.match(/const _geminiArgs = \[([\s\S]*?)\];/);
assert.ok(geminiArgsMatch, 'Gemini CLI args array must exist');
const geminiArgsBlock = geminiArgsMatch[1];

assert.match(
  geminiArgsBlock,
  /['"]--model['"]\s*,\s*String\(effectiveModel\)\.trim\(\)/,
  'Gemini CLI args must pass --model with the resolved effectiveModel'
);
assert.match(
  geminiArgsBlock,
  /['"]--output-format['"]\s*,\s*['"]stream-json['"]/,
  'Gemini CLI queue execution must remain on stream-json output'
);
assert.match(
  source,
  /Gemini routing error: no resolved tier model/,
  'Gemini subscription execution must fail clearly when no resolved model exists'
);
assert.match(
  source,
  /queueUpdateStatus\(row\.id, 'failed', errMsg, errMsg\);/,
  'Missing Gemini routing model must reach the existing hard-fail queue path'
);
assert.match(
  source,
  /Gemini spawned — passing resolved tier model to CLI:/,
  'Gemini spawn log must name the model passed to the CLI'
);
assert.doesNotMatch(
  source,
  /model routing handled by CLI auto-select/i,
  'Gemini CLI queue logs must not imply CLI auto-select is intentional'
);
assert.doesNotMatch(
  source,
  /gemini-3-flash-preview/,
  'Server source must not hardcode or encourage the unavailable auto-selected Gemini model'
);

const reviewStart = source.indexOf('async function callGeminiReview');
const reviewEnd = source.indexOf('function applyAgentPreamble', reviewStart);
assert.ok(reviewStart >= 0 && reviewEnd > reviewStart, 'Gemini review function bounds must be discoverable');
const reviewBlock = source.slice(reviewStart, reviewEnd);
assert.match(reviewBlock, /const model = resolvePromptReviewModel\(reviewCfg\);/);
assert.match(reviewBlock, /callGeminiApi\(model,/);
assert.doesNotMatch(reviewBlock, /--model/);

const failFastIndex = source.indexOf('Gemini routing error: no resolved tier model');
const argsIndex = source.indexOf('const _geminiArgs = [');
assert.ok(failFastIndex >= 0 && argsIndex > failFastIndex, 'Missing-model fail-fast guard must run before CLI args are built');

console.log('gemini CLI model routing guard passed');
