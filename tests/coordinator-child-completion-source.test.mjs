import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const serverSource = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');

test('coordinator child completions use explicit child headings, not PROMPT queue ids', () => {
  assert.match(serverSource, /## COORDINATOR CHILD \$\{childLabel\}/);
  assert.match(serverSource, /refusing coordinator child q\$\{queueRowId\} durable prompt identity/);
  assert.doesNotMatch(serverSource, /promptNumberFromRow\(row\)\s*\|\|\s*row\.id/);
});

test('completion log auto-commit does not receive coordinator child queue ids as prompt numbers', () => {
  assert.match(serverSource, /function completionPromptNumberFromRow/);
  assert.match(serverSource, /autoCommitCompletionLogFiles\(slug,\s*projectConfig\.path,\s*completionPromptNumberFromRow\(row\)/);
});
