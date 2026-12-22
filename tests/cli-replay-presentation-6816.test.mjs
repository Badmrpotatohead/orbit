import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

function mountPaneFunctions() {
  const renderShell = sourceBetween('function _pdCliRenderShell(domId)', 'function _pdCliFindEntry(domId)');
  const replayPresentation = sourceBetween('function _pdCliReplayPresentation(entry', 'function _pdCliRenderReplayNotice(entry)');
  const renderReplay = sourceBetween('function _pdCliRenderReplayNotice(entry)', 'function _pdCliRenderMessageDock(entry)');
  const renderMessageDock = sourceBetween('function _pdCliRenderMessageDock(entry)', 'async function _pdCliRefreshMessageStatus(entry)');
  const elements = new Map();
  const document = { getElementById: (id) => elements.get(id) || null };
  const esc = (value) => String(value ?? '');
  const functions = new Function(
    'document', 'esc', '_pdCliActiveSession', '_pdCliIsProcessEnded', '_pdCliSessionEndedAt',
    '_pdCliFormatElapsed', '_projectDisplayName', '_pdCliDraftKey', '_pdCliDeliveryLabel',
    `${replayPresentation}\n${renderReplay}\n${renderMessageDock}\nreturn { _pdCliRenderReplayNotice, _pdCliRenderMessageDock };`,
  )(
    document,
    esc,
    (entry) => entry._activeSession || null,
    (session) => session?.running === false || session?.lifecycle?.terminal === true,
    (session) => session?.endedAt || null,
    (ms) => `${Math.floor(ms / 1000)}s`,
    (slug) => slug,
    () => 'draft',
    () => 'No message sent',
  );
  return { ...functions, elements, renderShell: new Function('esc', `${renderShell}\nreturn _pdCliRenderShell;`)(esc) };
}

test('mounting a completed replay labels its recording and removes live message affordances', () => {
  const { elements, renderShell, _pdCliRenderReplayNotice, _pdCliRenderMessageDock } = mountPaneFunctions();
  const shell = renderShell('replayed');
  const replayHost = { hidden: true, innerHTML: '' };
  const messageHost = { hidden: false, innerHTML: '' };
  elements.set('pd-cli-replay-notice-replayed', replayHost);
  elements.set('pd-cli-message-replayed', messageHost);
  const entry = {
    _replayAreaId: 'pd-cli-replay-notice-replayed',
    _messageAreaId: 'pd-cli-message-replayed',
    _domId: 'replayed',
    _slug: 'orbit',
    _logReplaySucceeded: true,
    _sessionComplete: true,
    _completedAt: Date.now() - 120_000,
    _liveMessageStatus: { acceptingInput: false },
    _activeSession: { promptNumber: 6816, queueRowId: 11218, running: false },
  };

  assert.match(shell, /pd-cli-replay-notice-/,
    'the terminal pane itself must mount a replay notice host');

  _pdCliRenderReplayNotice(entry);
  _pdCliRenderMessageDock(entry);

  assert.equal(replayHost.hidden, false);
  assert.match(replayHost.innerHTML, /Recording — not a live session/);
  assert.match(replayHost.innerHTML, /Recording of orbit · Prompt #6816 · Queue row q11218/);
  assert.match(replayHost.innerHTML, /ended \d+s ago/);
  assert.match(replayHost.innerHTML, /no input accepted/);
  assert.match(messageHost.innerHTML, /No input accepted/);
  assert.doesNotMatch(messageHost.innerHTML, /Send a message to the working agent/,
    'a replay mounts the unavailable state instead of the Message Agent textarea and send button');
  assert.match(css, /\.pw-cli-replay-notice/,
    'the recording marker has in-pane styling rather than relying on diagnostics');
});

test('a completed session rests quietly until its named recording is explicitly played', () => {
  const { elements, _pdCliRenderReplayNotice } = mountPaneFunctions();
  const replayHost = { hidden: true, innerHTML: '' };
  elements.set('pd-cli-replay-notice-available', replayHost);
  const entry = {
    _replayAreaId: 'pd-cli-replay-notice-available',
    _domId: 'available',
    _slug: 'orbit',
    _logReplaySucceeded: false,
    _recordingAvailable: {
      sessionId: 'finished-session',
      promptNumber: 6959,
      queueRowId: 11395,
      lifecycle: { terminal: true },
      endedAt: Date.now() - 30_000,
    },
  };

  _pdCliRenderReplayNotice(entry);

  assert.equal(replayHost.hidden, false);
  assert.match(replayHost.innerHTML, /Recording available/);
  assert.match(replayHost.innerHTML, /orbit · Prompt #6959 · Queue row q11395/);
  assert.match(replayHost.innerHTML, /_pdCliPlaySessionRecording\('available'\)/);
  assert.doesNotMatch(replayHost.innerHTML, /Recording — not a live session/,
    'the input-lockout banner belongs only to a recording after play starts');
  assert.match(css, /\.pw-cli-replay-play/,
    'the quiet-state control has dedicated in-pane styling');
});

test('a live session keeps the unchanged Message Agent affordances', () => {
  const { elements, _pdCliRenderReplayNotice, _pdCliRenderMessageDock } = mountPaneFunctions();
  const replayHost = { hidden: true, innerHTML: '' };
  const messageHost = { hidden: false, innerHTML: '' };
  elements.set('pd-cli-replay-notice-live', replayHost);
  elements.set('pd-cli-message-live', messageHost);
  const entry = {
    _replayAreaId: 'pd-cli-replay-notice-live',
    _messageAreaId: 'pd-cli-message-live',
    _domId: 'live',
    _slug: 'orbit',
    _logReplaySucceeded: false,
    _sessionComplete: false,
    _liveMessageStatus: { acceptingInput: true },
    _activeSession: { promptNumber: 6816, queueRowId: 11240, running: true },
  };

  _pdCliRenderReplayNotice(entry);
  _pdCliRenderMessageDock(entry);

  assert.equal(replayHost.hidden, true);
  assert.match(messageHost.innerHTML, /<details class="pw-cli-message-dock"/);
  assert.match(messageHost.innerHTML, /placeholder="Send a message to the working agent…"/);
  assert.match(messageHost.innerHTML, />Send message<\/button>/);
  assert.doesNotMatch(messageHost.innerHTML, /No input accepted/);
});

test('starting a recording locks input before its staged transcript becomes visible', () => {
  const { elements, _pdCliRenderReplayNotice, _pdCliRenderMessageDock } = mountPaneFunctions();
  const replayHost = { hidden: true, innerHTML: '' };
  const messageHost = { hidden: false, innerHTML: '' };
  elements.set('pd-cli-replay-notice-playing', replayHost);
  elements.set('pd-cli-message-playing', messageHost);
  const entry = {
    _replayAreaId: 'pd-cli-replay-notice-playing',
    _messageAreaId: 'pd-cli-message-playing',
    _domId: 'playing',
    _slug: 'orbit',
    _recordingPlaybackActive: true,
    _replaySession: { promptNumber: 6959, queueRowId: 11395, lifecycle: { terminal: true }, endedAt: Date.now() - 30_000 },
    _liveMessageStatus: { acceptingInput: true },
  };

  _pdCliRenderReplayNotice(entry);
  _pdCliRenderMessageDock(entry);

  assert.match(replayHost.innerHTML, /Recording — not a live session/);
  assert.match(replayHost.innerHTML, /Prompt #6959 · Queue row q11395/);
  assert.match(messageHost.innerHTML, /No input accepted/);
  assert.doesNotMatch(messageHost.innerHTML, /Send message/);
});
