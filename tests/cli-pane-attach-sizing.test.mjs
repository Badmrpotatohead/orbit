// CLI pane attach sizing invariants (2026-07-19).
//
// The "CLI mangled until I resize the window" bug: on PTY attach, ws.onopen
// fit()'d the terminal synchronously — but xterm hadn't measured its character
// cell yet, so proposeDimensions() returned null, the fit no-op'd, and a
// term.cols fallback then sent xterm's 80x24 construction default to the PTY.
// The TUI rendered at 80 cols inside a ~125-col pane until a manual window
// resize forced a re-fit. Diagnosed live via CDP: proposeDimensions was null at
// attach and valid a few frames later, but nothing ever re-fit.
//
// Fix: _pdCliFitAndResizeWhenReady retries the fit across bounded frames until
// proposeDimensions is valid, then resizes xterm + the PTY once — and never
// derives the PTY size from the stale grid. These tests keep the leak dead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html'), 'utf8');

function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  assert.fail(`unbalanced braces in ${name}`);
}

test('the ready-gated fit helper exists and retries until proposeDimensions is valid', () => {
  const body = extractFunction('_pdCliFitAndResizeWhenReady');
  assert.ok(body.includes('proposeDimensions'), 'must gate on proposeDimensions');
  assert.ok(body.includes('requestAnimationFrame'), 'must retry across frames');
  assert.ok(/attempt\s*<\s*\d+/.test(body), 'retry must be bounded');
});

test('the ready-gated fit only sends a resize when proposeDimensions returned real dims', () => {
  const body = extractFunction('_pdCliFitAndResizeWhenReady');
  // The sendResize call must sit inside the valid-dims branch, i.e. after a
  // Number.isInteger(cols)&&cols>0 guard — never in the retry/fallback path.
  const guardIdx = body.indexOf('Number.isInteger(cols)');
  const sendIdx = body.indexOf('sendResize(');
  assert.ok(guardIdx !== -1 && sendIdx !== -1 && sendIdx > guardIdx,
    'sendResize must be gated behind the valid-dimensions guard');
});

test('the PTY attach onopen no longer falls back to term.cols for the initial resize', () => {
  // Locate the onopen handler region and assert the removed leak pattern
  // (deriving cols/rows from entry.term.cols as an attach fallback) is gone.
  const openIdx = src.indexOf('_pdCliFitAndResizeWhenReady(entry, (cols, rows) =>');
  assert.notEqual(openIdx, -1, 'onopen must call the ready-gated fit helper');
  const region = src.slice(openIdx - 600, openIdx + 200);
  assert.ok(!/cols\s*=\s*Number\(entry\.term\?\.cols/.test(region),
    'attach must not fall back to entry.term.cols (the 80x24 leak)');
});

// --- Non-PTY paths (2026-07-19, same bug, second surface) ---------------------
//
// The first fix only rescued the LIVE PTY attach (ws.onopen). A COMPLETED session
// replayed from the durable log has no socket, so nothing re-fit and the
// transcript painted into the stale 80x24 grid inside a ~125-col pane. Confirmed
// live via CDP on a cold terminal recreate:
//   bare       proposed=NULL     cols 80->80    <- old synchronous fit, no-op
//   READY_GATED proposed=125x49  cols 80->125   <- the retry, one frame later
// Both first-layout and the ResizeObserver must therefore go through the
// ready-gated helper, not a bare fitTerminalWithPinning.

test('the ready-gated helper tolerates a non-PTY caller (no sendResize)', () => {
  const body = extractFunction('_pdCliFitAndResizeWhenReady');
  assert.ok(/typeof sendResize !== 'function'/.test(body),
    'must branch on a missing sendResize instead of throwing into the catch');
  // The non-PTY branch must still fit, and must hand any live PTY to the
  // debounced scheduler rather than sending a resize itself.
  const guardIdx = body.indexOf("typeof sendResize !== 'function'");
  const fitIdx = body.indexOf('fitTerminalWithPinning');
  assert.ok(fitIdx !== -1 && fitIdx < guardIdx,
    'the fit must happen before the non-PTY early return');
  assert.ok(body.indexOf('_pdCliSchedulePtyResize') > guardIdx,
    'the non-PTY branch must defer to the debounced resize scheduler');
});

test('first-layout and ResizeObserver fits are ready-gated, not bare', () => {
  // Both live inside the pd-cli terminal factory. A bare fit in either place is
  // the replayed-session regression: it runs in the same tick as term.open(),
  // when proposeDimensions() is still null.
  const roIdx = src.indexOf('const ro = new ResizeObserver(() => {');
  assert.notEqual(roIdx, -1, 'ResizeObserver block not found');
  const roBlock = src.slice(roIdx, src.indexOf('ro.observe(container);', roIdx));
  assert.ok(roBlock.includes('_pdCliFitAndResizeWhenReady(entry)'),
    'ResizeObserver must use the ready-gated fit');
  assert.ok(!/\bfitTerminalWithPinning\(term, fitAddon, entry\)/.test(roBlock),
    'ResizeObserver must not call a bare fit');

  const wflIdx = src.indexOf('waitForLayout(container, () => {', roIdx);
  assert.notEqual(wflIdx, -1, 'first-layout block not found');
  const wflBlock = src.slice(wflIdx, src.indexOf('connectPdCliStream(cKey, slug, entry);', wflIdx));
  assert.ok(wflBlock.includes('_pdCliFitAndResizeWhenReady(entry)'),
    'first layout must use the ready-gated fit');
  assert.ok(!/\bfitTerminalWithPinning\(term, fitAddon, entry\)/.test(wflBlock),
    'first layout must not call a bare fit (the replayed-session 80-col leak)');
});
