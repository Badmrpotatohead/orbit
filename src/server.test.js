import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverPath = fileURLToPath(new URL('./server.js', import.meta.url));

test('completion routes have no synchronous completion parser fallback', async () => {
  const source = await readFile(serverPath, 'utf8');
  const retiredParser = new RegExp(['parseMergedCompletionEntries', 'Sync'].join(''));
  assert.doesNotMatch(source, retiredParser);
  const cacheReader = source.slice(source.indexOf('async function _getCompletionEntries'), source.indexOf('// Resolved absolute path to a real system node.exe'));
  assert.doesNotMatch(cacheReader, /readCompletionLog\(/);
  assert.match(cacheReader, /parseCompletionEntriesAsync:\s*parseInWorker/);
  assert.match(cacheReader, /parseInWorker\(logPath, 0\)/);
  const statusRoutes = source.slice(source.indexOf("app.get('/status'"), source.indexOf("app.get('/check/:nonce'"));
  assert.doesNotMatch(statusRoutes, /readCompletionLog\(|parseCompletionEntries\(/);
});

test('prompt-number pass helpers consume the captured correction state', async () => {
  const source = await readFile(serverPath, 'utf8');
  const helperStart = source.indexOf('function _correctionState(slug)');
  const helperEnd = source.indexOf('function hasCompletionLogEntry(slug', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'correction helper block is present');
  const helpers = source.slice(helperStart, helperEnd);
  const perEntryHelpers = source.slice(source.indexOf('function _suppressedRangesArg', helperStart), helperEnd);
  assert.doesNotMatch(perEntryHelpers, /projectPromptNumberCorrectionState\(|_correctionState\(/);
  assert.match(helpers, /function _getLogNums\(slug, correctionState, suppressionRanges\)/);
  assert.doesNotMatch(helpers.slice(helpers.indexOf('function _getLogNums'), helpers.length), /_correctionState\(/);
  const firstPaintFilter = source.slice(
    source.indexOf('const activeEntries = _filterSuppressedCompletionEntries'),
    source.indexOf('activeEntries.sort', source.indexOf('const activeEntries = _filterSuppressedCompletionEntries')),
  );
  assert.match(firstPaintFilter, /correction,\s*suppressionRanges,/);
  assert.match(source, /_getLogNums\(slug, correctionState, suppressionRanges\)/);
});
