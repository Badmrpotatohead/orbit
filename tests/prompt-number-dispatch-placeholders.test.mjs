import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('dispatch preparation preserves queued row content byte-for-byte', () => {
  const spawnSource = readFileSync(
    fileURLToPath(new URL('../src/spawn/spawn-claude-code.js', import.meta.url)),
    'utf8',
  );
  const serverSource = readFileSync(
    fileURLToPath(new URL('../src/server.js', import.meta.url)),
    'utf8',
  );
  const numberingSource = readFileSync(
    fileURLToPath(new URL('../src/prompt-numbering.js', import.meta.url)),
    'utf8',
  );

  assert.doesNotMatch(spawnSource, /applyDispatchPromptNumberToContent/);
  assert.doesNotMatch(spawnSource, /queueForceUpdateContent\(row\.id, row\.content\)/);
  assert.doesNotMatch(serverSource, /substitutePromptNumberPlaceholders/);
  assert.doesNotMatch(numberingSource, /substitutePromptNumberPlaceholders/);
});
