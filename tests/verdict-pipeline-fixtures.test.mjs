// Fixture-backed characterization tests for the terminal verdict / finalization audit.
// See context/audits/terminal-verdict-finalization.md
//
// These replay REAL transcripts from runs that genuinely succeeded and were marked
// FAILED. Two kinds of assertion live here, deliberately:
//
//   * Passing tests PIN CURRENT BEHAVIOUR — including the defective behaviour. They are
//     the regression baseline. If a Tier 2 fix changes them, that is the fix working, and
//     the test should be moved to the target assertion rather than deleted.
//   * `todo` tests encode the TARGET behaviour. They flip to passing as fixes land, so
//     the suite doubles as the remediation checklist.
//
// Fixtures live outside the repo (~11 MB) at ~/.orbit/audit-fixtures/terminal-verdict/.
// The whole suite skips cleanly when they are absent, so it never breaks another node.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, openSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  parseCompletionReportText,
  recoverStructuredReport,
  stripTerminalChrome,
  boundReportWindow,
} from '../src/completion-report-ingestion.js';
import { renderTerminalScreen } from '../src/terminal-screen-render.js';
import { createReportCaptureWindow } from '../src/report-capture-window.js';

const FX = join(homedir(), '.orbit', 'audit-fixtures', 'terminal-verdict');
const HAVE_FIXTURES = existsSync(FX);
const skip = HAVE_FIXTURES ? false : 'audit fixtures not present on this node';

// Verbatim copy of readBoundedLogTail (src/server.js) so the replay matches production.
function readBoundedLogTail(path, maxBytes = 256 * 1024) {
  const size = statSync(path).size;
  const bytesToRead = Math.min(size, maxBytes);
  const buffer = Buffer.allocUnsafe(bytesToRead);
  const fd = openSync(path, 'r');
  let bytesRead;
  try { bytesRead = readSync(fd, buffer, 0, bytesToRead, size - bytesToRead); }
  finally { closeSync(fd); }
  return buffer.subarray(0, bytesRead).toString('utf8');
}

// src/server.js:33608 et al — the rolling window the LIVE path actually used.
const STDOUT_TAIL_CAP = 8192;

const RUNS = {
  q14: { base: '1003-blc--q14', prompt: '#1003', commit: '6e127b2' },
  q16: { base: '1004-blc--q16', prompt: '#1004', commit: null },
  q17: { base: '1005-blc--q17', prompt: '#1005', commit: 'af9e262' },
  q20: { base: '1008-blc--q20', prompt: '#1008', commit: null },
  q23: { base: '1011-blc--q23', prompt: '#1011', commit: '10b2ee0' },
};

const raw = (k) => join(FX, `${RUNS[k].base}.log.pty.raw`);
const annotated = (k) => join(FX, `${RUNS[k].base}.log`);
const clean = (k) => join(FX, `${RUNS[k].base}.clean.log`);

const tagCounts = (text) => {
  const s = stripTerminalChrome(text);
  return {
    open: (s.match(/<completion_report>/g) || []).length,
    close: (s.match(/<\/completion_report>/g) || []).length,
  };
};

const liveWindow = (k) => readBoundedLogTail(raw(k), 4 * 1024 * 1024).slice(-STDOUT_TAIL_CAP);

describe('category 1 — report clipped by the 8192-char rolling window', { skip }, () => {
  // Still true, and still the defect: the live window is a byte count, so the opening tag
  // falls outside it on both runs.
  for (const k of ['q14', 'q17']) {
    test(`${RUNS[k].prompt}: the live 8192 window clips the opening tag out`, () => {
      assert.equal(tagCounts(liveWindow(k)).open, 0);
    });
  }

  // What the category 2 renderer changed about this. Rendering reconstructs a report the
  // stripped window could not see AT ALL — but only as far back as the window reaches,
  // which is why category 1 is still required rather than subsumed.
  test('#1005: rendering recovers the report even from the clipped 8KB window', async () => {
    const report = await recoverStructuredReport({ ptyReport: null, logTailText: liveWindow('q17') });
    assert.equal(String(report?.status || '').toLowerCase(), 'shipped');
    assert.ok(String(report?.commit || '').startsWith(RUNS.q17.commit));
  });

  test('#1003: 8KB is still too small — its report is taller than the viewport', async () => {
    // #1003's report runs ~37 rendered rows and the TUI repaints a 50-row frame in place,
    // so reconstructing its top requires replaying well before the final frame. The 8 KB
    // window does not reach back that far; the 256KB fallback does. This is precisely the
    // gap a semantic (tag-bounded) window closes.
    assert.equal(await recoverStructuredReport({ ptyReport: null, logTailText: liveWindow('q14') }), null);
    const wider = await recoverStructuredReport({ ptyReport: null, logTailText: readBoundedLogTail(raw('q14')) });
    assert.equal(String(wider?.status || '').toLowerCase(), 'shipped');
  });

  test('#1003: the report opens well inside the 256KB fallback but far outside the 8KB window', () => {
    const buf = readFileSync(raw('q14'));
    const open = buf.lastIndexOf('<completion_report>');
    const fromEnd = buf.length - open;
    assert.ok(fromEnd > STDOUT_TAIL_CAP, 'must exceed the live window to reproduce the defect');
    assert.ok(fromEnd < 256 * 1024, 'but sit inside the bounded fallback');
  });

  test('#1004: the report opens OUTSIDE even the 256KB fallback, and never closes', async () => {
    const buf = readFileSync(raw('q16'));
    const open = buf.lastIndexOf('<completion_report>');
    assert.ok(open >= 0, 'an opening tag is present');
    assert.ok(buf.length - open > 256 * 1024, 'beyond the bounded fallback');
    assert.equal(buf.lastIndexOf('</completion_report>'), -1, 'no closing tag anywhere in the transcript');
    assert.equal(await recoverStructuredReport({
      ptyReport: null, logTailText: readBoundedLogTail(annotated('q16')),
    }), null);
  });

  // Replays a fixture through the LIVE capture path, chunk by chunk, the way the PTY
  // stream actually arrives. This is the only way to test category 1 honestly: the defect
  // is in what gets KEPT during the run, so a test that starts from an already-captured
  // window is testing the wrong end of the pipe.
  const captureLive = (k, opts) => {
    const win = createReportCaptureWindow(opts);
    const text = readFileSync(raw(k), 'utf8');
    for (let i = 0; i < text.length; i += 4096) win.append(text.slice(i, i + 4096));
    return win;
  };

  // FIXED — the window is now bounded by the report, not by a byte count.
  test('a tag-bounded window recovers the report regardless of trailing output', async () => {
    for (const k of ['q14', 'q17']) {
      const win = captureLive(k);
      assert.ok(win.latched, `${RUNS[k].prompt}: the window must arm on the opening tag`);
      assert.ok(win.closed, `${RUNS[k].prompt}: and see the report close`);
      const report = await recoverStructuredReport({ ptyReport: null, logTailText: win.value() });
      assert.equal(String(report?.status || '').toLowerCase(), 'shipped');
      assert.ok(String(report?.commit || '').startsWith(RUNS[k].commit));
    }
  });

  test('#1003: the trailing output that used to evict the report no longer does', () => {
    // The exact defect. ~6 KB of TUI chrome follows the report, which is more than the old
    // 8 KB rolling tail could absorb alongside the report itself.
    const win = captureLive('q14');
    assert.ok(win.value().length > STDOUT_TAIL_CAP, 'the window grew past the old fixed cap');
    assert.match(stripTerminalChrome(win.value()), /<completion_report>/);
  });

  test('#1004: a report that never closes is bounded by the ceiling, not by the run', () => {
    const win = captureLive('q16', { maxBytes: 256 * 1024 });
    assert.ok(win.latched, 'it did open a report');
    assert.equal(win.closed, false, 'and never closed it — this is what must not run away');
    assert.ok(win.frozen, 'so the ceiling must have stopped it');
    assert.equal(win.value().length, 256 * 1024, 'frozen exactly at the ceiling');
  });

  test('a run that emits no report never latches, and stays at the cheap rolling size', () => {
    const win = createReportCaptureWindow();
    for (let i = 0; i < 200; i++) win.append('ordinary build output line without any report\n');
    assert.equal(win.latched, false);
    assert.ok(win.value().length <= STDOUT_TAIL_CAP);
  });

  // Both of these cost real debugging to find. They are the reason the window is shaped
  // the way it is, and neither is visible from reading the code alone.

  test('the prompt template echoed at startup does not become the window', async () => {
    // Orbit's own prompt CONTAINS the report format, so every run emits an opening tag in
    // its first few KB. A first-match latch would arm there and keep the START of the run
    // — the opposite of where the report is.
    const win = createReportCaptureWindow({ maxBytes: 64 * 1024 });
    win.append('Emit a <completion_report> block when you are done.\n');
    win.append('x'.repeat(200 * 1024));
    win.append('<completion_report>\nSTATUS: Shipped\nCOMMIT: abc1234\n</completion_report>\n');
    const report = await recoverStructuredReport({ logTailText: win.value() });
    assert.equal(report?.status, 'Shipped', 'the REAL report must win over the template echo');
    assert.equal(report?.commit, 'abc1234');
  });

  test('recovery does not depend on how the PTY happens to chunk its output', async () => {
    // The TUI repaints the report region, so the window re-anchors mid-report and the
    // lead-in is what restores its beginning. When that lead was too small the result
    // varied with chunk size — #1003 read `Shipptd` at 4 KB and #1011 vanished at 1 KB.
    // Load-dependent verdicts are the worst kind to reproduce.
    const text = readFileSync(raw('q23'), 'utf8');
    for (const size of [512, 4096, 65536]) {
      const win = createReportCaptureWindow();
      for (let i = 0; i < text.length; i += size) win.append(text.slice(i, i + size));
      const report = await recoverStructuredReport({ logTailText: win.value() });
      assert.equal(String(report?.status || '').toLowerCase(), 'shipped', `chunk=${size}`);
      assert.ok(String(report?.commit || '').startsWith(RUNS.q23.commit), `chunk=${size}`);
    }
  });

  test('a closed window stops growing, so trailing repaints cannot overwrite the report', async () => {
    // This is what protects the render. The verdict path replays this text through a
    // terminal, and the TUI repaints in place — so every extra kilobyte kept after the
    // report closed is a kilobyte that can paint over it. Letting the window keep growing
    // is what produced `Shipptd` from a perfectly good #1003 capture.
    const win = captureLive('q14');
    assert.ok(win.closed);
    const atClose = win.value();

    for (let i = 0; i < 20; i++) win.append('\x1b[2J\x1b[Htrailing TUI repaint that would clobber the report\n');
    assert.equal(win.value(), atClose, 'nothing appended after the report closed');

    const report = await recoverStructuredReport({ logTailText: win.value() });
    assert.equal(String(report?.status || '').toLowerCase(), 'shipped');
    assert.ok(String(report?.commit || '').startsWith(RUNS.q14.commit));
  });
});
describe('category 2 — cursor-positioning escapes deleted rather than applied', { skip }, () => {
  // Was: "raw/annotated tails parse, but the STATUS field is corrupted". The corruption is
  // still there in the stripped reading — pinned below, because it is the whole reason the
  // fix exists — but the recovery path no longer reads it that way.
  for (const k of ['q14', 'q17']) {
    test(`${RUNS[k].prompt}: stripping the annotated tail corrupts STATUS; rendering it does not`, async () => {
      const tail = readBoundedLogTail(annotated(k));

      const stripped = parseCompletionReportText(tail);
      assert.ok(stripped, 'a block IS found at 256KB — this was never a windowing failure');
      assert.notEqual(
        String(stripped.status || '').trim().toLowerCase(), 'shipped',
        'escape deletion mangles STATUS, so it can never match /^shipped$/',
      );

      const rendered = await recoverStructuredReport({ ptyReport: null, logTailText: tail });
      assert.equal(String(rendered?.status || '').trim().toLowerCase(), 'shipped');
      assert.ok(String(rendered?.commit || '').startsWith(RUNS[k].commit));
    });

    // The .clean.log is the best available artifact but NOT a clean one. Its
    // line-oriented reconstruction in coalescePromptLogLines repairs enough of the
    // cursor-positioning damage to recover the COMMIT reliably; the STATUS field still
    // corrupts on #1003 ("shipped6#") while surviving on #1005. Recorded precisely,
    // because "the clean log parses correctly" is the over-generalisation this harness
    // was built to catch — no existing artifact is trustworthy end to end.
    test(`${RUNS[k].prompt}: the .clean.log — never consulted by the verdict — recovers the true commit`, async () => {
      const report = await recoverStructuredReport({ ptyReport: null, logTailText: readBoundedLogTail(clean(k)) });
      assert.ok(report, 'clean log yields a report');
      assert.ok(
        String(report.commit || '').startsWith(RUNS[k].commit),
        `clean log recovers the true commit ${RUNS[k].commit}, got ${report.commit}`,
      );
    });
  }

  test('#1005 only: the clean log also preserves an uncorrupted STATUS', async () => {
    const report = await recoverStructuredReport({ ptyReport: null, logTailText: readBoundedLogTail(clean('q17')) });
    assert.equal(String(report?.status || '').trim().toLowerCase(), 'shipped');
  });

  test('#1003: the same artifact still corrupts STATUS — no source is reliable end to end', async () => {
    const report = await recoverStructuredReport({ ptyReport: null, logTailText: readBoundedLogTail(clean('q14')) });
    assert.ok(report?.commit, 'commit survives');
    assert.notEqual(String(report.status || '').trim().toLowerCase(), 'shipped', 'status does not');
  });

  {
  }

  test('#1004: corruption reaches the OPENING tag too, in several distinct forms', () => {
    const text = readFileSync(clean('q16'), 'utf8');
    const variants = new Set((text.match(/<\/?completio[a-z_]*>/g) || []));
    assert.ok(variants.size > 1, `expected multiple mangled tag forms, saw ${[...variants].join(' ')}`);
  });

  // FIXED — the verdict path now renders the transcript instead of stripping it.
  test('the verdict path recovers status+commit from the RAW transcript', async () => {
    for (const k of ['q14', 'q17']) {
      const report = await recoverStructuredReport({ ptyReport: null, logTailText: readBoundedLogTail(raw(k)) });
      assert.equal(String(report?.status || '').toLowerCase(), 'shipped');
      assert.ok(String(report?.commit || '').startsWith(RUNS[k].commit));
    }
  });

  // The single most load-bearing assertion in the suite. #1003 reported Shipped and
  // committed 6e127b2; every stripped reading of its transcript mangles STATUS, so the
  // run could only ever resolve to FAILED. Rendering is what makes the true value
  // readable — this pins WHY the fix is rendering and not a different log file.
  test('#1003: the rendered screen reads Shipped where every stripped reading reads garbage', async () => {
    const rawTail = readBoundedLogTail(raw('q14'));
    const screen = await renderTerminalScreen(boundReportWindow(rawTail));
    assert.match(screen, /STATUS:\s*Shipped\b/);
    assert.match(screen, /COMMIT:\s*6e127b2\b/);

    // The three artifacts the old path could have consulted, none of which work.
    for (const [label, text] of [
      ['raw', rawTail],
      ['annotated', readBoundedLogTail(annotated('q14'))],
      ['clean', readBoundedLogTail(clean('q14'))],
    ]) {
      const stripped = parseCompletionReportText(text);
      assert.notEqual(
        String(stripped?.status || '').trim().toLowerCase(), 'shipped',
        `${label} log must NOT yield a clean status — that is the defect being fixed`,
      );
    }
  });

  test('text with no cursor moves never reaches the renderer', async () => {
    const plain = '<completion_report>\nSTATUS: Shipped\nCOMMIT: abc1234\n</completion_report>';
    let called = false;
    const report = await recoverStructuredReport({
      logTailText: plain,
      render: () => { called = true; return null; },
    });
    assert.equal(called, false, 'clean stdout must not pay the replay cost');
    assert.equal(report.status, 'Shipped');
  });

  test('a renderer that fails falls back to the stripped reading rather than losing the report', async () => {
    const report = await recoverStructuredReport({
      logTailText: readBoundedLogTail(clean('q17')),
      render: async () => { throw new Error('emulator unavailable'); },
    });
    assert.ok(String(report?.commit || '').startsWith('af9e262'), 'fallback still recovers the commit');
  });
});
