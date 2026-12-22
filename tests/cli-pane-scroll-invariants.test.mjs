// CLI pane scroll invariants (2026-07-19).
//
// The "scroll fights me / strobes" bug: _pdCliQueueScrollRestore called
// term.scrollToLine after EVERY write batch while the user was scrolled up —
// at stream flush rate that stomped the viewport ~60x/second. Caught live via
// CDP tripwire (500 recorded calls from one site during a single scroll
// session); neutering the function in the running renderer cured the symptom
// immediately, user-confirmed. xterm natively preserves a scrolled-up viewport
// across writes (see the cliPinnedWrite comment), so ANY post-write scroll
// restore is both redundant and harmful. These tests keep it dead.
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

test('_pdCliQueueScrollRestore stays a no-op (no viewport movement)', () => {
  const body = extractFunction('_pdCliQueueScrollRestore');
  for (const banned of ['scrollToLine', 'scrollToBottom', 'scrollLines', 'requestAnimationFrame']) {
    assert.ok(!body.includes(banned), `_pdCliQueueScrollRestore must not call ${banned} — post-write scroll restore is banned (see its comment)`);
  }
});

test('the write-batch completion path never scrolls the viewport', () => {
  // Find every onWriteComplete-style region: scrollToLine may not appear within
  // 400 chars after a write-completion callback definition.
  const re = /onWriteComplete\s*=/g;
  let m, checked = 0;
  while ((m = re.exec(src)) !== null) {
    const window = src.slice(m.index, m.index + 400);
    assert.ok(!window.includes('scrollToLine'), 'write-completion path calls scrollToLine — the strobe bug is back');
    checked++;
  }
  assert.ok(checked > 0, 'no write-completion path found — test needs updating for refactor');
});

test('cliPinnedWrite keeps its no-restore contract', () => {
  const body = extractFunction('cliPinnedWrite');
  assert.ok(!body.includes('scrollToLine'), 'cliPinnedWrite must not restore viewport positions');
});
