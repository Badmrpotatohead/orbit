// The structural-lint banner must not judge a truncated preview (2026-07-30).
//
// The queue-all row projection ships
// `substr(content, 1, QUEUE_ALL_CONTENT_PARSE_CHARS)` — the first 1000
// characters of the prompt. The pipeline card linted THAT for `## Verification`
// and `## FAILURE CONDITIONS` whenever no server-side lint was attached, so any
// well-formed prompt longer than ~1000 chars was reported as missing BOTH
// sections and escalated to HIGH RISK.
//
// Measured on the live queue at the time of the fix:
//   row 157  3617 chars   ## Verification @2339   ## FAILURE CONDITIONS @2786
//   row 164  6932 chars   ## Verification @4686   ## FAILURE CONDITIONS @5944
// Both prompts carry all four headings. Neither heading is inside the first
// 1000 characters, so the client could not see either one.
//
// The authoritative lint runs server-side against the FULL prompt
// (lintPromptReviewStructure) and rides in the review payload. Absent that, the
// honest answer is "not known yet" — render nothing rather than accuse a prompt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipeline = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const rowSchema = readFileSync(path.join(root, 'src/queue-all-row-schema.js'), 'utf8');

test('the row projection really does truncate content (the premise)', () => {
  const m = /QUEUE_ALL_CONTENT_PARSE_CHARS\s*=\s*(\d+)/.exec(rowSchema);
  assert.ok(m, 'QUEUE_ALL_CONTENT_PARSE_CHARS must exist');
  const limit = Number(m[1]);
  assert.ok(limit > 0 && limit < 100000, `unexpected limit ${limit}`);
  assert.match(
    rowSchema,
    /substr\(COALESCE\(content, ''\), 1, \$\{QUEUE_ALL_CONTENT_PARSE_CHARS\}\) AS content/,
    'item.content is a truncated preview, which is why the card must not lint it',
  );
});

test('the card no longer runs heading regexes against item.content', () => {
  assert.ok(
    !/hasVerificationSection === true : \/\^/.test(pipeline),
    'the truncated-content fallback for Verification must be gone',
  );
  assert.ok(
    !/hasFailureConditionsSection === true : \/\^/.test(pipeline),
    'the truncated-content fallback for FAILURE CONDITIONS must be gone',
  );
});

test('the banner renders only when the server-side lint is present', () => {
  assert.match(
    pipeline,
    /if \(_structuralLintKnown\) reviewHtml \+= `<div class="prompt-review prompt-review--structural"/,
    'an unreviewed prompt must produce no structural verdict at all',
  );
  assert.match(
    pipeline,
    /const _structuralLintKnown = !!_structuralLint;/,
    'authority is "the server lint attached", nothing else',
  );
});

// Guard the inverse mistake: defaulting to "present" would be just as
// unsubstantiated as defaulting to "missing". The banner must be absent, not green.
test('the escalation note is suppressed when the lint is unknown', () => {
  const i = pipeline.indexOf('Escalated by structural lint');
  assert.ok(i > 0, 'the escalation note must still exist for real lint failures');
  const line = pipeline.slice(pipeline.lastIndexOf('\n', i) + 1, pipeline.indexOf('\n', i));
  assert.match(
    line,
    /!_hasFailureConditionsSection/,
    'the note keys off the lint result, which defaults to not-missing when unknown',
  );
});
