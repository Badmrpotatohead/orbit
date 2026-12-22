// PTY replay slices (2026-07-20).
//
// Agents drive a full-screen TUI and paint with absolute cursor addressing, so a
// single word is rewritten cell-by-cell as an animation. Decoded, the tail of a
// real capture reads: ESC[45;4H "o" "r" / ESC[45;5H "r" "k" / ESC[45;6H "k" "i".
// Every text log view strips those cursor moves, which strands the surviving
// characters on their own lines — "or", "rk", "ki", "in", "ng" — and that is
// unrecoverable after the fact. Only a terminal emulator can render it.
//
// createPromptLogWriter already keeps a byte-exact .pty.raw sidecar for exactly
// this reason. These slices feed it back to the client for xterm replay, so the
// one property that matters above all is that the bytes are returned UNTOUCHED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { readPtyReplaySlices, resolvePtyReplayPath } from '../src/prompt-log.js';

function makeRaw(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'pty-replay-'));
  const p = join(dir, 'sample.log.pty.raw');
  writeFileSync(p, bytes);
  return p;
}

test('the sidecar hangs off the base .log path, not the .clean.log variant', () => {
  // Resolving from .clean.log would look for <name>.clean.log.pty.raw, which
  // never exists — the run would silently look like it had no recording.
  assert.equal(resolvePtyReplayPath('/logs/5559-orbit--q9747.clean.log'),
    '/logs/5559-orbit--q9747.log.pty.raw');
  assert.equal(resolvePtyReplayPath('/logs/5559-orbit--q9747.log'),
    '/logs/5559-orbit--q9747.log.pty.raw');
});

test('a recording smaller than head+tail is returned whole, with no overlap', () => {
  const body = Buffer.from('ABCDEFGHIJ');
  const p = makeRaw(body);
  const { head, tail, byteLength, omittedBytes } = readPtyReplaySlices(p, { headBytes: 4, tailBytes: 100 });
  assert.equal(byteLength, 10);
  assert.equal(omittedBytes, 0, 'nothing may be reported as omitted');
  // The dangerous failure is a tail that starts before the head ends, which
  // would replay a region twice and corrupt an absolutely-positioned repaint.
  assert.equal(Buffer.concat([head, tail]).toString(), 'ABCDEFGHIJ');
});

test('a large recording splits into exact head and tail regions', () => {
  const body = Buffer.alloc(1000);
  for (let i = 0; i < body.length; i++) body[i] = i % 256;
  const p = makeRaw(body);
  const { head, tail, byteLength, omittedBytes } = readPtyReplaySlices(p, { headBytes: 100, tailBytes: 200 });
  assert.equal(byteLength, 1000);
  assert.equal(head.length, 100);
  assert.equal(tail.length, 200);
  assert.equal(omittedBytes, 700);
  assert.ok(head.equals(body.subarray(0, 100)), 'head must be the first bytes verbatim');
  assert.ok(tail.equals(body.subarray(800)), 'tail must be the final bytes verbatim');
});

test('escape bytes survive the slice untouched', () => {
  // The whole point: ESC (0x1b) and cursor-addressing sequences must come back
  // byte-identical. Any decoding or ANSI stripping here reproduces the bug.
  const body = Buffer.from('\x1b[45;4Ho\x1b[22mr\x1b[K\x00\xff', 'binary');
  const p = makeRaw(body);
  const { head, tail } = readPtyReplaySlices(p, { headBytes: 4, tailBytes: 1024 });
  assert.ok(Buffer.concat([head, tail]).equals(body), 'bytes must round-trip exactly');
});

test('an empty recording yields empty slices rather than throwing', () => {
  const p = makeRaw(Buffer.alloc(0));
  const { head, tail, byteLength, omittedBytes } = readPtyReplaySlices(p);
  assert.equal(byteLength, 0);
  assert.equal(head.length, 0);
  assert.equal(tail.length, 0);
  assert.equal(omittedBytes, 0);
});

// Against a real capture when one is present on this machine. Skipped rather
// than failed elsewhere, since it depends on local run history.
test('a real agent capture slices into renderable terminal bytes', (t) => {
  const real = join(homedir(), '.orbit', 'logs', 'prompts', 'prompts', '5559-orbit--q9747.log.pty.raw');
  if (!existsSync(real)) return t.skip('no local capture for #5559');
  const { head, tail, byteLength, omittedBytes } = readPtyReplaySlices(real);
  assert.ok(byteLength > 0);
  assert.equal(head.length + tail.length + omittedBytes, byteLength,
    'slices plus the omitted middle must account for every byte');
  // A TUI capture must still contain cursor addressing — if it does not, some
  // layer has stripped it and the replay would be as useless as the text log.
  assert.ok(tail.includes(0x1b), 'the tail must retain ESC bytes');
  assert.match(tail.toString('binary'), /\x1b\[\d+;\d+H/, 'the tail must retain absolute cursor addressing');
  // The exact shape from the bug report: a cell-addressed single-character write.
  const original = readFileSync(real);
  assert.ok(tail.equals(original.subarray(byteLength - tail.length)),
    'the tail must be the true end of the recording');
});
