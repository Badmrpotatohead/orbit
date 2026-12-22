// 2026-08-18 — a completion report whose STATUS line was repainted over cannot
// be recovered by stripping escapes; the strip is what destroys it. The agent
// writes part of the status, the TUI jumps away to repaint something else, then
// jumps back to finish the word. On screen the status line is correct and the
// other content sits elsewhere. On the wire the two are interleaved, so deleting
// the escapes splices foreign text into the MIDDLE of the word, where no amount
// of edge trimming removes it. Only replaying the moves separates them.
//
// terminal-screen-render.js already documents this defect class for a different
// consumer — it is what turned #1003's `Shipped` into `Shipped6#`. The live PTY
// latch never adopted the renderer, so a repainted report was discarded as
// non-terminal and the run hung at its prompt instead of settling.
//
// These tests prove the ORDER of preference: strip when there is nothing to
// replay, render when there is, and never manufacture a status from a template.
import test from 'node:test';
import assert from 'node:assert/strict';

import { scanPtyCompletionReportTail } from '../src/pty-completion-report-scanner.js';
import { hasCursorPositioningEscapes, renderTerminalScreen } from '../src/terminal-screen-render.js';

// A real PTY terminates lines with CRLF. With a bare LF the emulator carries the
// cursor column across the line feed, every subsequent row drifts right, and
// absolute-position fixtures stop meaning anything.
const CRLF = '\r\n';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function reportLines(status) {
  return [
    '<completion_report>',
    `STATUS: ${status}`,
    'SUMMARY: Implement the thing.',
    'FILES: src/server.js',
    'COMMIT: abcdef1234567',
    'NOTES: none',
    'TOKENS: unknown',
    '</completion_report>',
  ];
}

// Row 2 is the STATUS line (row 1 is the opening tag). "STATUS: " is 8 columns,
// so "Ship" occupies 9-12 and the continuation resumes at column 13.
function repaintedReport() {
  const lines = reportLines('Shipped');
  lines[1] = 'STATUS: Ship\x1b[20;1Hxx\x1b[2;13Hped';
  return lines.join(CRLF);
}

test('the repainted block really does carry positioning escapes', () => {
  assert.equal(hasCursorPositioningEscapes(repaintedReport()), true);
});

test('stripping the escapes corrupts the status and is correctly rejected', () => {
  // This is what the live latch saw. Rejecting it is RIGHT — "Shipxxped" is not a
  // status, and the junk is inside the word where trimming cannot reach it. The
  // bug was stopping here instead of replaying the escapes.
  const stripped = scanPtyCompletionReportTail(repaintedReport(), { ansiRegex: ANSI_RE });
  assert.equal(stripped.shouldClose, false);
  assert.equal(stripped.status, 'Shipxxped');
});

test('rendering the escapes reconstructs the status and latches', async () => {
  const screen = await renderTerminalScreen(repaintedReport());
  const rescued = scanPtyCompletionReportTail(screen);
  assert.equal(rescued.shouldClose, true, `rendered screen yielded ${JSON.stringify(rescued.status)}`);
  assert.match(rescued.status, /^shipped$/i);
  // The rest of the report must survive the round trip, not just the status.
  assert.equal(rescued.parsedReport?.commit, 'abcdef1234567');
});

test('a clean report needs no rescue', async () => {
  const clean = reportLines('Shipped').join(CRLF);
  assert.equal(hasCursorPositioningEscapes(clean), false);
  const direct = scanPtyCompletionReportTail(clean);
  assert.equal(direct.shouldClose, true);
  assert.match(direct.status, /^shipped$/i);
});

test('rendering does not manufacture a status where the agent reported none', async () => {
  // The rescue must not turn an echoed template into a completion. The template
  // is what the prompt itself contains, and latching on it would settle a run
  // before it had done any work.
  const lines = reportLines('[Shipped | Partial | Failed]');
  lines[1] = 'STATUS: [Shipped | Partial | Failed]\x1b[20;1H..';
  const screen = await renderTerminalScreen(lines.join(CRLF));
  const rescued = scanPtyCompletionReportTail(screen);
  assert.equal(rescued.shouldClose, false, 'an echoed template must never latch, rendered or not');
});

// The wiring, end to end. This is the part that silently did not work first time:
// the latch cleans every chunk before matching, so the block it rejects has
// already lost its escapes. A rescue fed from the rejected block would look
// correct, log nothing, and never once fire. The RAW window is what must travel.
test('the rejection event carries a raw window the renderer can actually rescue', async () => {
  const { createIncrementalPtyScanner } = await import('../src/pty-stream-scan-core.js');
  const scanner = createIncrementalPtyScanner({ sessionId: 'rescue-probe' });

  const emitted = scanner.push(Buffer.from(repaintedReport()), 1) || [];
  const events = Array.isArray(emitted) ? emitted : (emitted.events || []);
  const rejection = events.map((e) => e.metadata || {}).find((md) => md.kind === 'latch_rejected');
  assert.ok(rejection, 'a repainted report must still be reported as rejected');

  const rawWindow = String(rejection.rejectedRawWindow || '');
  assert.ok(rawWindow.length > 0, 'the rejection must carry the raw window');
  assert.equal(
    hasCursorPositioningEscapes(rawWindow),
    true,
    'the window must still hold its escapes — if this fails the rescue can never fire',
  );

  const screen = await renderTerminalScreen(rawWindow);
  const rescued = scanPtyCompletionReportTail(screen);
  assert.equal(rescued.shouldClose, true, `rescue yielded ${JSON.stringify(rescued.status)}`);
  assert.match(rescued.status, /^shipped$/i);
});
