import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDeployErrorSnippet } from './deploy.js';

test('captures context around the first explicit error marker', () => {
  const log = [
    'Running build',
    'Transpiling modules',
    'Build error: src/app.tsx:14:7',
    '  12 | const value =',
    '  13 |   thing',
    '  14 |   missingCall()',
    '  15 |',
    '  16 | export default App',
    'Compiled successfully',
    'Build completed',
  ].join('\n');

  const snippet = extractDeployErrorSnippet(log);

  assert.ok(snippet.includes('Build error: src/app.tsx:14:7'), 'expected the explicit error line');
  assert.ok(snippet.startsWith('Running build'), 'expected the preview to start near the first error');
  assert.ok(!snippet.includes('Build completed'), 'expected the preview to avoid the tail of the log');
});

test('falls back to the tail when no error marker is present', () => {
  const log = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');
  const snippet = extractDeployErrorSnippet(log);

  assert.equal(snippet, ['line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10', 'line 11', 'line 12'].join('\n'));
});
