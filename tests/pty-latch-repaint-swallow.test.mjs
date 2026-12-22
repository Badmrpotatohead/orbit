import assert from 'node:assert/strict';
import test from 'node:test';
import { createPtyCompletionReportStreamLatch } from '../src/pty-completion-report-scanner.js';

const ANSI = /\x1B[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

// Verbatim shape of the report that hung q9896 (#5654) for 20+ minutes.
const REAL_REPORT = [
  '<completion_report>',
  '  STATUS: Partial',
  '  SUMMARY: Updated section dividers to use stable per-section hues.',
  '  FILES: src/modules/pipeline.js',
  '  COMMIT: none',
  '  NOTES: Changes remain staged; no commit succeeded.',
  '  TOKENS: unknown',
  '  </completion_report>',
].join('\n');

// A TUI agent repaints its screen, so the stream carries the prompt's own echoed
// report TEMPLATE (unusable status) before the real report. The template's open
// tag pairs with the REAL report's close tag; advancing the cursor past that
// close used to swallow the real report entirely, so the latch never fired and
// the session sat at its prompt forever.
test('a rejected report candidate does not swallow a later valid report', () => {
  const stream = [
    '<completion_report>',
    '  STATUS: <Shipped|Partial|Failed>',
    '  COMMIT: <hash or none>',
    'agent chatter and repaints, template never closes...',
    REAL_REPORT,
  ].join('\n');

  const latch = createPtyCompletionReportStreamLatch({ ansiRegex: ANSI });
  for (let i = 0; i < stream.length; i += 32) latch.push(stream.slice(i, i + 32));

  const latched = latch.getLatched();
  assert.ok(latched, 'real report must latch despite a preceding rejected candidate');
  assert.equal(latched.status, 'Partial');
});

test('a valid report still latches when it is the only block', () => {
  const latch = createPtyCompletionReportStreamLatch({ ansiRegex: ANSI });
  latch.push(REAL_REPORT);
  assert.equal(latch.getLatched()?.status, 'Partial');
});
