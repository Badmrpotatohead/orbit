// Prompt #7357 — regression contract for the actual React mobile PWA source.
//
// This intentionally targets orbit-mobile/src/components/Pipeline.tsx and
// orbit-mobile/src/services/api.ts, not the retired dashboard mobile modules.
// The PWA's production build is verified separately by `npm run build` in
// orbit-mobile, which type-checks and bundles this exact source.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const read = (path) => readFileSync(resolve(path), 'utf8');
const pipeline = read('orbit-mobile/src/components/Pipeline.tsx');
const api = read('orbit-mobile/src/services/api.ts');
const offlineQueue = read('orbit-mobile/src/services/offlineQueue.ts');

test('content-omitted /queue/all rows use a row-scoped detail endpoint instead of restoring hot-feed bodies', () => {
  assert.match(api, /contentOmitted: item\.contentOmitted === true/);
  assert.match(api, /getQueueEntryContent/);
  assert.match(api, /\/queue\/\$\{encodeURIComponent\(project\)\}\/\$\{encodeURIComponent\(rowId\)\}\/content/);
  assert.match(api, /Prompt detail response did not match the requested queue row/);
  assert.match(api, /getQueueAllSnapshot[\s\S]*\/queue\/all\?days=1/);
  assert.doesNotMatch(api, /getQueueAllSnapshot[\s\S]{0,500}omitContent=false/);
});

test('View Prompt has loading, retry, hide, refresh, and full-text rendering states in the React PWA', () => {
  assert.match(pipeline, /const \[promptDetails, setPromptDetails\] = useState<Map<string, PromptDetail>>/);
  assert.match(pipeline, /Loading full prompt/);
  assert.match(pipeline, /Retry prompt load/);
  assert.match(pipeline, /Refresh prompt/);
  assert.match(pipeline, /Hide prompt/);
  assert.match(pipeline, /data-prompt-detail=\{entry\.id\}/);
  assert.match(pipeline, /\{detail\.content\}/);
  assert.doesNotMatch(pipeline, /data-prompt-detail[\s\S]{0,1800}\{entry\.prompt\}/);
});

test('concurrent detail responses are fenced to their queue row and cached until an explicit refresh', () => {
  assert.match(pipeline, /promptDetailRequestRef/);
  assert.match(pipeline, /promptDetailRequestSequenceRef/);
  assert.match(pipeline, /promptDetailRequestRef\.current\.get\(entry\.id\) !== requestId/);
  assert.match(pipeline, /if \(!options\.refresh && existing\?\.status === 'loaded'\)/);
  assert.match(pipeline, /loadPromptContent\(entry, \{ refresh: true \}\)/);
});

test('only a successfully loaded prompt can activate fixed approval controls, and its full text remains scrollable above them', () => {
  assert.match(pipeline, /activePromptDetail\?\.status === 'loaded'/);
  assert.match(pipeline, /pb-40/);
  assert.match(pipeline, /maxHeight: 'calc\(var\(--orbit-viewport-height, 100dvh\) - 17rem\)'/);
});

test('the reachable editor uses authoritative detail content and saves against the exact queue row with a CAS hash', () => {
  assert.match(pipeline, /Edit Prompt/);
  assert.match(pipeline, /const content = detail\?\.status === 'loaded'/);
  assert.match(pipeline, /setEditModalBaseContent\(content\)/);
  assert.match(pipeline, /api\.editPromptContent\(entry\.project, entry, content, editModalBaseContent\)/);
  assert.match(api, /const rowId = String\(entry\.queueRowId \?\? entry\.id\)/);
  assert.match(api, /expected_content_hash: expectedContentHash/);
  assert.match(offlineQueue, /baseContent\?: string/);
  assert.match(offlineQueue, /action\.baseContent \?\? action\.content/);
});
