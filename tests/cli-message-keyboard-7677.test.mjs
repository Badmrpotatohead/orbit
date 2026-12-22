// Prompt #7677 — Shift+Enter submits Message Agent text through the existing
// button path while plain Enter and IME composition retain their native behavior.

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

function loadHandler(sendMessage) {
  const source = slice('function _pdCliHandleMessageKeydown(event, domId) {', '\nasync function _pdCliRemoveAttachment');
  return new Function('_pdCliSendMessage', `${source}\nreturn _pdCliHandleMessageKeydown;`)(sendMessage);
}

function keyEvent(overrides = {}) {
  let prevented = false;
  return {
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    preventDefault() { prevented = true; },
    wasPrevented() { return prevented; },
    ...overrides,
  };
}

test('#7677 — Shift+Enter sends once, plain Enter inserts a newline, and IME composition does not send', async () => {
  const sent = [];
  const handler = loadHandler((domId) => { sent.push(domId); return Promise.resolve(); });

  const shiftEnter = keyEvent({ shiftKey: true });
  handler(shiftEnter, 'live-1');
  assert.deepEqual(sent, ['live-1']);
  assert.equal(shiftEnter.wasPrevented(), true);

  const plainEnter = keyEvent();
  handler(plainEnter, 'live-1');
  assert.deepEqual(sent, ['live-1']);
  assert.equal(plainEnter.wasPrevented(), false);

  const composing = keyEvent({ shiftKey: true, isComposing: true });
  handler(composing, 'live-1');
  handler(keyEvent({ key: 'Process', shiftKey: true }), 'live-1');
  assert.deepEqual(sent, ['live-1']);
  assert.equal(composing.wasPrevented(), false);
  await Promise.resolve();
});

test('#7677 — the Message Agent textarea and button remain wired to the shared send path', () => {
  const dock = slice('function _pdCliRenderMessageDock(entry) {', '\n// #7190:');
  assert.match(dock, /id="pd-cli-message-input-\$\{esc\(entry\._domId\)\}"/);
  assert.match(dock, /onkeydown="_pdCliHandleMessageKeydown\(event,'\$\{esc\(entry\._domId\)\}'\)"/);
  assert.match(dock, /<button class="pw-cli-send-btn" onclick="_pdCliSendMessage\('\$\{esc\(entry\._domId\)\}'\)"/);
});
