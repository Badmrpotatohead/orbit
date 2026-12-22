import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PTY_SCAN_OVERLAP_BYTES,
  PTY_SCAN_TAIL_BYTES,
  createIncrementalPtyScanner,
  detectInteractivePrompt,
} from '../src/pty-stream-scan-core.js';
import {
  COMPLETED_PTY_STREAM_TAIL_BYTES,
  resolvePtyStreamStartOffset,
} from '../src/pty-replay-policy.js';

function reportBlock({ status = 'Shipped', summary = 'done', commit = 'abcdef1' } = {}) {
  return [
    '<completion_report>',
    `STATUS: ${status}`,
    `SUMMARY: ${summary}`,
    'FILES: src/pty-stream-scan-core.js',
    `COMMIT: ${commit}`,
    'NOTES: none',
    'TOKENS: unknown',
    '</completion_report>',
  ].join('\n');
}

test('the shared interactive prompt table exposes the workspace trust response', () => {
  assert.deepEqual(detectInteractivePrompt('Do you trust this folder?'), {
    response: 'y\r',
    label: 'workspace-trust-gate',
    action: null,
    trusted: true,
    once: false,
  });
});

test('split completion_report across chunk boundaries is detected via the overlap window', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 's1' });
  const block = reportBlock({ summary: 'split-marker report', commit: '1234567890ab' });
  const splitAt = block.indexOf('</completion_') + '</completion_'.length;
  const first = scanner.push(block.slice(0, splitAt), 1);
  assert.equal(first.some((event) => event.metadata?.kind === 'completion_report'), false);

  const second = scanner.push(block.slice(splitAt), 2);
  const marker = second.find((event) => event.metadata?.kind === 'completion_report');
  assert.ok(marker, 'close tag that spans chunks must still latch a report');
  assert.equal(marker.seq, 2);
  assert.match(marker.metadata.rawReport || marker.metadata.clean || '', /split-marker report/);
});

test('each incoming chunk regexes only new bytes plus the 4KB overlap, never the whole tail', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 's2' });
  const prefix = 'x'.repeat(50 * 1024);
  scanner.push(prefix, 1);
  const chunk = 'spinner-frame-0001';
  scanner.push(chunk, 2);
  const stats = scanner.stats();
  assert.ok(stats.tailBytes > PTY_SCAN_OVERLAP_BYTES);
  assert.ok(stats.tailBytes <= PTY_SCAN_TAIL_BYTES);
  assert.ok(
    stats.lastScanBytes <= chunk.length + PTY_SCAN_OVERLAP_BYTES,
    `scanned ${stats.lastScanBytes} bytes, which must stay within incoming+overlap`,
  );
  assert.equal(stats.fullTailRescans, 0);
});

test('rolling tail is capped at 64KB', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 's3' });
  scanner.push('a'.repeat(40 * 1024), 1);
  scanner.push('b'.repeat(40 * 1024), 2);
  assert.equal(scanner.tail.length, PTY_SCAN_TAIL_BYTES);
  assert.equal(scanner.tail.toString('utf8').startsWith('b') || scanner.tail.includes(Buffer.from('b')), true);
});

test('question JSON and turn-idle activity emit the contracted lifecycle shapes', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 's4', agentLabel: 'claude' });
  const working = scanner.push('esc to interrupt\nthinking with high effort\n', 1);
  assert.ok(working.some((event) => event.metadata?.kind === 'turn_activity' && event.metadata.working === true));

  const idle = scanner.push('ready for the next prompt\n', 2);
  const turnIdle = idle.find((event) => event.type === 'turn_idle');
  assert.ok(turnIdle, 'leaving a working indicator must emit type=turn_idle');
  assert.equal(turnIdle.sessionId, 's4');
  assert.equal(turnIdle.seq, 2);

  const question = scanner.push('{"orbit":"needs_input","question":"Delete the production row?"}\n', 3);
  const marker = question.find((event) => event.metadata?.kind === 'question');
  assert.equal(marker.metadata.question, 'Delete the production row?');
});

test('unanswered confirm-footer menus become delayed Needs You candidates', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'confirm-menu' });
  const events = scanner.push([
    'Choose how to continue\n',
    '> 1. Review details\n',
    '  2. Cancel\n',
    'Press enter to confirm or esc to go back\n',
  ].join(''), 1);
  const pending = events.find((event) => event.metadata?.kind === 'menu_pending');
  assert.ok(pending, 'the worker must turn this into a question after its 20-second responder grace period');
  assert.equal(pending.metadata.source, 'rendered-tui');
  assert.match(pending.metadata.question, /Choose how to continue/);
});

test('Prompt #6498 completed-run replay bound is unchanged by the live ingest path', () => {
  const fileSize = 300 * 1024 * 1024;
  assert.equal(COMPLETED_PTY_STREAM_TAIL_BYTES, 512 * 1024);
  assert.equal(resolvePtyStreamStartOffset({
    fileSize,
    isPty: true,
    isTerminal: true,
  }), fileSize - COMPLETED_PTY_STREAM_TAIL_BYTES);
  assert.equal(resolvePtyStreamStartOffset({
    fileSize,
    isPty: true,
    isTerminal: false,
  }), 0);
});
