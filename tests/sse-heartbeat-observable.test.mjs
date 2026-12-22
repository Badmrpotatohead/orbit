// The SSE heartbeat must be observable from JavaScript (2026-07-30).
//
// "I really hate how slow the ui is and how much it lies right now."
//
// The dashboard advances its liveness clock (_lastSseEventAt) only inside the
// EventSource `message` handler, and its staleness detector fires at age > 90s.
// The server heartbeat was written as an SSE COMMENT (`: heartbeat`), and comment
// lines are never surfaced to JavaScript by EventSource — they keep the socket
// warm and nothing else. So an idle Orbit that broadcast no events for 90 seconds
// declared its own connection stale while that connection was healthy and
// heartbeats were arriving exactly on schedule.
//
// Verified against the live server before the fix: a client held open for 95s
// received three heartbeats and was never disconnected. The transport was fine;
// only the client's ability to SEE the heartbeat was missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(root, 'src/routes/events.js'), 'utf8');

// Capture what the heartbeat interval actually writes.
function heartbeatWrite() {
  const m = /const ping = setInterval\(\(\) => \{([\s\S]*?)\}, 30_000\);/.exec(src);
  assert.ok(m, 'heartbeat interval must exist');
  const body = m[1];
  const write = /res\.write\(([\s\S]*?)\);/.exec(body);
  assert.ok(write, 'heartbeat must write to the response');
  return write[1].trim();
}

test('the heartbeat is a real event, not an SSE comment', () => {
  const write = heartbeatWrite();
  assert.ok(
    !/^['"`]\s*:/.test(write),
    `heartbeat must not be a comment line — EventSource never delivers those to JS. Got: ${write}`,
  );
  assert.match(write, /^`data: /, 'heartbeat must be written as an SSE data frame');
});

test('the heartbeat payload is JSON the router can parse and identify', () => {
  const write = heartbeatWrite();
  assert.match(write, /JSON\.stringify/, 'payload must be JSON — the router calls JSON.parse on it');
  assert.match(write, /type: 'heartbeat'/, 'payload must be identifiable by type');
});

// The router drops any event whose seq is <= the last one it saw
// (`if (data.seq != null && data.seq <= this._lastSeq) return;`). A heartbeat
// carrying a seq would be silently discarded as a replay and would never reach
// the liveness clock — the exact failure this change exists to remove.
test('the heartbeat carries no seq, so replay-dedup cannot swallow it', () => {
  const write = heartbeatWrite();
  assert.ok(!/\bseq\b/.test(write), `heartbeat must not carry a seq. Got: ${write}`);
});

test('the heartbeat still stops writing once the response has ended', () => {
  const m = /const ping = setInterval\(\(\) => \{([\s\S]*?)\}, 30_000\);/.exec(src);
  const body = m[1];
  const guardIdx = body.indexOf('res.writableEnded');
  const writeIdx = body.indexOf('res.write');
  assert.ok(guardIdx >= 0, 'writableEnded guard must remain');
  assert.ok(guardIdx < writeIdx, 'the guard must precede the write, or a closed client is written to');
  assert.match(body, /clearInterval\(ping\)/, 'the interval must be cleared when the client is gone');
});

test('the SSE response still declares no-cache and disables proxy buffering', () => {
  assert.match(src, /'Content-Type': 'text\/event-stream'/);
  assert.match(src, /'Cache-Control': 'no-cache'/);
  assert.match(src, /'X-Accel-Buffering': 'no'/);
});
