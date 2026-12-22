import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createCompletionScanRejectionLimiter,
  createCompletionTailScanGate,
} from '../src/pty-completion-scan-gate.js';

test('#6237 scans a prompt-template completion report once across a ten-thousand-chunk PTY flood', () => {
  const gate = createCompletionTailScanGate();
  let tail = '';
  let scans = 0;
  const chunks = [
    '<completion_report><status>Partial</status>',
    '</completion_',
    'report>',
    ...Array.from({ length: 10_000 }, (_, index) => `\u001b[${index % 50};1Hspinner-${index}`),
  ];

  for (const chunk of chunks) {
    tail = (tail + chunk).slice(-65_536);
    if (gate.observe(tail, chunk)) scans += 1;
  }

  assert.equal(scans, 1, 'later TUI repaints must not rescan an old close tag');
});

test('each genuinely new completion report close tag gets one scan', () => {
  const gate = createCompletionTailScanGate();
  let tail = '';
  let scans = 0;
  for (const chunk of [
    '<completion_report>one</completion_report>',
    'noise',
    '<completion_report>two</completion_report>',
    'more noise',
  ]) {
    tail = (tail + chunk).slice(-65_536);
    if (gate.observe(tail, chunk)) scans += 1;
  }
  assert.equal(scans, 2);
});

test('repeated rejection diagnostics are summarized instead of synchronously logged per chunk', () => {
  const limiter = createCompletionScanRejectionLimiter({ intervalMs: 30_000 });
  let writes = 0;
  let last = null;
  for (let index = 0; index < 10_000; index += 1) {
    const result = limiter.record('tail|false|false|', index);
    if (result.shouldLog) {
      writes += 1;
      last = result;
    }
  }
  assert.equal(writes, 1);
  const summary = limiter.record('tail|false|false|', 30_000);
  assert.equal(summary.shouldLog, true);
  assert.equal(summary.suppressed, 9_999);
  assert.equal(last.suppressed, 0);
});
