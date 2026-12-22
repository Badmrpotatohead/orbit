// Prompt #7190 — the CLI pane's Message Agent box must not lock permanently on a
// one-shot live-message-status snapshot. Source-fixture assertions against the
// dashboard module, matching this repo's convention for testing dashboard.html
// functions without a DOM (see tests/agent-sessions-session-controls-7076.test.mjs).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function slice(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  assert.ok(start !== -1, `expected to find "${startMarker}" in dashboard.html`);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.ok(end !== -1, `expected to find "${endMarker}" after "${startMarker}" in dashboard.html`);
  return dashboard.slice(start, end);
}

test('#7190 — a terminal WS attach/reconnect re-fetches live-message-status instead of trusting a stale snapshot', () => {
  const connect = slice('function _pdCliConnectPtyWs(winId, slug, entry) {', 'ws.onmessage = (e) => {');
  const onopen = connect.slice(connect.indexOf('ws.onopen = () => {'));
  assert.match(
    onopen,
    /_pdCliRefreshMessageStatus\(entry\)/,
    'ws.onopen must re-fetch live-message-status on every attach/reconnect (#7190 root cause 1)',
  );
});

test('#7190 — the pane keeps polling on a bounded interval while locked for a reason that can resolve itself, and stops once it can\'t', () => {
  const refresh = slice('async function _pdCliRefreshMessageStatus(entry) {', '\nasync function _pdCliUploadAttachment');
  assert.match(refresh, /setTimeout\(\(\) => _pdCliRefreshMessageStatus\(entry\), 5000\)/, 'a bounded 5s retry while locked');
  assert.match(refresh, /_pdCliShouldKeepPollingMessageStatus\(entry\)/);
  const helper = slice('function _pdCliShouldKeepPollingMessageStatus(entry) {', '\nasync function _pdCliRefreshMessageStatus');
  assert.match(helper, /'approval-required'/);
  assert.match(helper, /'input-connection-unavailable'/);
  assert.doesNotMatch(helper, /session-ended/, 'a genuinely ended session must not keep the box polling forever');
});

test('#7190 — the pane distinguishes every locked reason instead of a bare "not accepting input" for a transient', () => {
  const dock = slice('function _pdCliRenderMessageDock(entry) {', '\nasync function _pdCliRefreshMessageStatus');
  assert.match(dock, /session ended/);
  assert.match(dock, /approval required/);
  assert.match(dock, /input connection unavailable/);
  assert.match(dock, /Status unavailable, retrying/i);
  assert.match(dock, /pw-cli-retry-indicator/, 'a transient reason surfaces a visible retry indicator');
});

test('#7190 — a duplicate live-attach socket is skipped instead of tearing down and reopening a healthy connection (attach/detach thrash)', () => {
  const connect = slice('function _pdCliConnectPtyWs(winId, slug, entry) {', 'ws.onopen = () => {');
  assert.match(
    connect,
    /if \(entry\._ptyWs && entry\._ptyWs\.readyState === 1 && entry\._ptyWsSessionId === sessionId\) return;/,
    'an already-open socket for the same session must not be torn down and reattached',
  );
});

test('#7190 — a reconnect that closes without ever painting data backs off instead of retrying on a fixed cadence', () => {
  const onclose = slice('ws.onclose = (closeEvent) => {', '\n  // xterm');
  assert.match(onclose, /_ptyReconnectFailures/);
  assert.match(onclose, /Math\.min\(1000 \* \(2 \*\* \(entry\._ptyReconnectFailures - 1\)\), 8000\)/, 'exponential backoff capped at 8s');
});
