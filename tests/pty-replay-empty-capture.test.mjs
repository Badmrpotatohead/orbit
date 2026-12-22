// Opening "Log #1" for the guided Qubic build showed an empty black terminal reading
// "Terminal replay — full recording (0 KB). Recording still in progress." for a run that
// had already completed. Nothing was recording: the Qubic themed build is a server-side
// merge with no PTY. Its real output (target path, the theme summary table, bytes
// written) was sitting unread in the sibling text log the whole time.
//
// Cause: createPromptLogWriter creates a `<log>.pty.raw` sidecar for EVERY run, so the
// file exists at 0 bytes even when no terminal was ever attached. The replay endpoint
// reported available:true for mere existence, and the client treated that as "there is a
// recording" -- defeating the fallback its own comment promises ("falls through to the
// text log rather than leaving the user with nothing"). The "still in progress" line is
// the .complete marker's absence, which for a non-PTY run never arrives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html');
const src = readFileSync(DASHBOARD, 'utf8');
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

test('the replay branch requires real bytes, not just an existing sidecar', () => {
  const line = stripComments(src).split('\n').find((l) => l.includes('replayData?.available'));
  assert.ok(line, 'replay availability guard not found');
  assert.match(line, /_replayBytes > 0/, 'a 0-byte capture must not count as a recording');
});

test('the byte count is read from the payload the endpoint returns', () => {
  assert.match(src, /const _replayBytes = Number\(replayData\?\.byteLength \|\| 0\)/);
});

test('the text-log fallback below the guard is still reachable', () => {
  // The whole point is that an empty capture now falls through to it.
  assert.match(src, /fall through to the text view/);
  assert.match(src, /forceText: true/);
});

test('the guard sits before the modal is opened, not after', () => {
  const guard = src.indexOf('_replayBytes > 0');
  const open = src.indexOf('_openPtyReplayModal(\n');
  assert.ok(guard !== -1 && open !== -1, 'guard and modal call must both exist');
  assert.ok(guard < open, 'an empty capture must be rejected before the modal renders');
});
