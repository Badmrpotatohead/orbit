// #6792 — settle-time parse storms stay bounded.
// Profiler captures (2026-08-28) showed two storms around session settle:
//   • extractCompletionReportBlock JSON.parsing every line of multi-MB
//     transcripts that contain no report at all (~900ms per settle);
//   • the ~15s coordinator poll re-running the FULL Codex clean-report
//     recovery for every live Codex row, because a recovery-blocked result is
//     (deliberately) not cached by the terminal gate.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('#6792 transcripts without a completion_report tag are never JSON-parsed line by line', () => {
  const source = readFileSync(new URL('../src/completion-log.js', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('function extractCompletionReportBlock'),
    source.indexOf('function completionParseLogSignature'),
  );
  assert.match(block, /const mayContainReport = \/completion_report\/i;/);
  assert.match(block, /if \(!mayContainReport\.test\(text\)\) return \{ found: false/);
  assert.match(block, /if \(!mayContainReport\.test\(line\)\) continue;/);
});

test('#6792 clean-report recovery is memoized across coordinator polls by matched-file identity', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const wrapper = source.slice(
    source.indexOf('const _codexCleanReportMemo = new Map()'),
    source.indexOf('async function _recordDeferredPublicationOutcome'),
  );
  assert.ok(wrapper.length > 0, 'memoized wrapper must exist');
  assert.match(wrapper, /st\.size === memo\.size && st\.mtimeMs === memo\.mtimeMs/);
  assert.match(wrapper, /_codexCleanReportMemo\.set\(memoKey, \{ result, size: st\.size, mtimeMs: st\.mtimeMs \}\)/);
  // Bounded: the memo cannot grow without limit.
  assert.match(wrapper, /_codexCleanReportMemo\.size > 200/);
});
