import test from 'node:test';
import assert from 'node:assert/strict';

import { createPtyCompletionReportStreamLatch } from '../src/pty-completion-report-scanner.js';

const ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

function completionReport({ status = 'Shipped', summary = 'real report', commit = '1234567' } = {}) {
  return [
    '<completion_report>',
    `STATUS: ${status}`,
    `SUMMARY: ${summary}`,
    'FILES: src/server.js',
    `COMMIT: ${commit}`,
    'NOTES: none',
    'TOKENS: unknown',
    '</completion_report>',
  ].join('\n');
}

test('Codex stream latch discards echoed template and captures a later report across chunks', () => {
  const latch = createPtyCompletionReportStreamLatch({ ansiRegex: ANSI_RE });
  const template = completionReport({
    status: '[Shipped | Partial | Failed]',
    summary: 'Implement feature X and fix bug Y.',
    commit: '8a4b2c1d',
  });
  const real = completionReport({ summary: 'Latched the real Codex report.', commit: 'abcdef1234567' });

  const first = latch.push(`prompt echo\n${template}\nidle redraw\n${real.slice(0, 47)}`);
  assert.equal(first.latched, null);
  assert.equal(first.rejectedCount, 1);

  const second = latch.push(real.slice(47));
  assert.equal(second.newlyLatched, true);
  assert.equal(second.latched.parsedReport.status, 'Shipped');
  assert.equal(second.latched.parsedReport.commit, 'abcdef1234567');
  assert.match(second.latched.rawReport, /Latched the real Codex report/);
});

test('latched report survives idle redraws, candidate resets, and later report blocks without overwrite', () => {
  const latch = createPtyCompletionReportStreamLatch();
  const shipped = completionReport({ summary: 'first terminal report', commit: '7654321' });
  const failed = completionReport({ status: 'Failed', summary: 'later redraw report', commit: 'none' });

  const captured = latch.push(shipped).latched;
  assert.ok(captured);
  assert.strictEqual(latch.resetPending(), captured);
  const afterRedraw = latch.push(`${'Run /review on my current changes\r'.repeat(5000)}${failed}`);

  assert.equal(afterRedraw.newlyLatched, false);
  assert.strictEqual(afterRedraw.latched, captured);
  assert.equal(latch.getLatched().parsedReport.status, 'Shipped');
  assert.match(latch.getLatched().rawReport, /first terminal report/);
  assert.doesNotMatch(latch.getLatched().rawReport, /later redraw report/);
});

test('stream latch preserves Partial and Failed as non-success terminal statuses', () => {
  for (const status of ['Partial', 'Failed']) {
    const latch = createPtyCompletionReportStreamLatch();
    const update = latch.push(completionReport({ status, commit: 'abcdef1' }));
    assert.equal(update.newlyLatched, true);
    assert.equal(update.latched.status, status);
    assert.equal(update.latched.parsedReport.status, status);
  }
});

test('stream latch accepts Unchanged as an explicit commitless success status', () => {
  const latch = createPtyCompletionReportStreamLatch();
  const result = latch.push(
    '<completion_report>\n'
      + 'STATUS: Unchanged\n'
      + 'COMMIT: none\n'
      + 'SUMMARY: No repository changes were expected or produced.\n'
      + 'FILES: none\n'
      + 'NOTES: none\n'
      + '</completion_report>\n',
  );
  assert.equal(result.newlyLatched, true);
  assert.equal(result.latched?.status, 'Unchanged');
});

test('PROMPT #5865d stream latch captures one flushed multibyte report before an immediate close banner', () => {
  const latch = createPtyCompletionReportStreamLatch();
  const report = completionReport({
    summary: 'PTY résumé α — immediate close',
    commit: 'abcdef1234567890',
  });
  const payload = Buffer.from(`${report}\nAGENT TASK COMPLETED\n`, 'utf8');
  const alphaStart = payload.indexOf(Buffer.from('α', 'utf8'));
  const closeStart = payload.indexOf(Buffer.from('</completion_report>', 'utf8'));
  const boundaries = [
    7,
    Buffer.byteLength('<completion_report>\nSTATUS: Shi', 'utf8'),
    alphaStart + 1,
    closeStart + 5,
    closeStart + Buffer.byteLength('</completion_report>', 'utf8'),
    payload.length,
  ];
  const decoder = new TextDecoder();
  let offset = 0;
  let newlyLatched = 0;
  for (const boundary of boundaries) {
    const chunk = decoder.decode(payload.subarray(offset, boundary), {
      stream: boundary < payload.length,
    });
    const update = latch.push(chunk);
    if (update.newlyLatched) newlyLatched += 1;
    offset = boundary;
  }

  const captured = latch.getLatched();
  assert.equal(newlyLatched, 1);
  assert.equal(captured?.parsedReport?.status, 'Shipped');
  assert.equal(captured?.parsedReport?.summary, 'PTY résumé α — immediate close');
  assert.equal(captured?.parsedReport?.commit, 'abcdef1234567890');
  assert.equal(captured?.rawReport, report);
  assert.doesNotMatch(captured?.rawReport || '', /AGENT TASK COMPLETED/);
});

test('stream latch never accepts a non-terminal template by itself', () => {
  const latch = createPtyCompletionReportStreamLatch();
  const update = latch.push(completionReport({ status: '[Shipped | Partial | Failed]' }));

  assert.equal(update.latched, null);
  assert.equal(latch.getLatched(), null);
  assert.equal(latch.getRejectedCount(), 1);
});

test('stream latch cleans only newly received PTY bytes while a report is incomplete', () => {
  let cleanedBytes = 0;
  const countingCleaner = {
    [Symbol.replace](value) {
      cleanedBytes += value.length;
      return value;
    },
  };
  const latch = createPtyCompletionReportStreamLatch({
    ansiRegex: countingCleaner,
    maxPendingBytes: 4_000_000,
  });
  const chunks = ['<COMPLETION_REPORT>\n', ...Array.from({ length: 500 }, () => 'x'.repeat(1_000))];

  for (const chunk of chunks) latch.push(chunk);

  assert.equal(cleanedBytes, chunks.reduce((total, chunk) => total + chunk.length, 0));
  assert.equal(latch.getLatched(), null);
});

test('PROMPT #6314 incomplete report tag search stays linear across noisy PTY chunks', () => {
  const latch = createPtyCompletionReportStreamLatch({ maxPendingBytes: 4_000_000 });
  const chunks = ['<completion_report>\n', ...Array.from({ length: 4_000 }, (_, index) => `repaint-${index}-${'x'.repeat(240)}`)];
  const inputCharacters = chunks.reduce((total, chunk) => total + chunk.length, 0);

  for (const chunk of chunks) latch.push(chunk);

  const stats = latch.getScanStats();
  assert.equal(latch.getLatched(), null);
  assert.ok(stats.pendingCharacters > 1_000_000, 'fixture must retain a large incomplete candidate');
  assert.ok(
    stats.tagSearchCharacters < inputCharacters * 3,
    `tag search must be linear, scanned ${stats.tagSearchCharacters} chars for ${inputCharacters} input chars`,
  );
});

test('PROMPT #6314 overlong incomplete template resets without hiding a later real report', () => {
  const maxPendingBytes = 32 * 1024;
  const latch = createPtyCompletionReportStreamLatch({ maxPendingBytes });
  latch.push('<completion_report>\nSTATUS: <Shipped|Partial|Failed>\n');
  for (let index = 0; index < 400; index += 1) latch.push(`repaint-${index}-${'x'.repeat(200)}`);

  assert.ok(latch.getPendingLength() <= maxPendingBytes);
  assert.equal(latch.getLatched(), null);

  const update = latch.push(completionReport({ summary: 'real report after bounded reset', commit: '6314abc' }));
  assert.equal(update.newlyLatched, true);
  assert.equal(update.latched?.parsedReport?.status, 'Shipped');
  assert.match(update.latched?.rawReport || '', /real report after bounded reset/);
});

const verification7267 = Array.from({ length: 6 }, (_, i) => `PASS | Check ${i + 1} | command: node check-${i}; result: passed`).join('\n');
function evidenceReport7267(commit, verification = '') {
  return completionReport({ commit }).replace('TOKENS: unknown', `VERIFICATION: ${verification}\nTOKENS: unknown`);
}

test('damaged-first complete-second short commit preserves all six verification results across split ANSI chunks', () => {
  const latch = createPtyCompletionReportStreamLatch({ ansiRegex: ANSI_RE });
  latch.push(evidenceReport7267('[missing]'));
  const complete = evidenceReport7267('034c585', verification7267);
  const stream = complete.replace('STATUS:', '\x1b[32mSTATUS:');
  let upgraded = false;
  for (const byte of stream) upgraded = latch.push(byte).superseded || upgraded;
  assert.equal(upgraded, true);
  assert.equal(latch.getLatched().parsedReport.commit, '034c585');
  assert.equal(latch.getLatched().parsedReport.verification, verification7267);
  assert.equal(latch.getLatched().parsedReport.notes, 'none');
  assert.deepEqual(latch.getLatched().parsedReport.filesChanged, ['src/server.js']);
});

test('same full commit gains verification, contradictory captures become explicit evidence', () => {
  const latch = createPtyCompletionReportStreamLatch();
  const hash = 'a'.repeat(40);
  latch.push(evidenceReport7267(hash));
  assert.equal(latch.push(evidenceReport7267(hash, verification7267)).superseded, true);
  const held = latch.getLatched();
  assert.equal(latch.push(evidenceReport7267('b'.repeat(40), verification7267)).conflicts[0].reason, 'commit-disagreement');
  assert.strictEqual(latch.getLatched(), held);
  assert.equal(latch.push(evidenceReport7267(hash, verification7267).replace('STATUS: Shipped', 'STATUS: Failed')).conflicts.at(-1).reason, 'status-disagreement');
});

test('verification evidence longer than summary limits remains complete', () => {
  const ledger = Array.from({ length: 6 }, (_, i) => `PASS | Check ${i} ${'evidence '.repeat(70)}| command: node check; result: passed`).join('\n');
  const latch = createPtyCompletionReportStreamLatch();
  latch.push(evidenceReport7267('034c585', ledger));
  assert.ok(ledger.length > 2000);
  assert.equal(latch.getLatched().parsedReport.verification, ledger);
});
