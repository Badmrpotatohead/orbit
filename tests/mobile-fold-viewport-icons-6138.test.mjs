// Prompt #6138 — Fold cover compensation and SVG icon rendering contracts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (path) => readFileSync(resolve(path), 'utf8');
const app = read('orbit-mobile/src/App.tsx');
const css = read('orbit-mobile/src/index.css');
const chat = read('orbit-mobile/src/components/Chat.tsx');
const settings = read('orbit-mobile/src/components/Settings.tsx');
const captures = read('orbit-mobile/src/components/Captures.tsx');
const pipeline = read('orbit-mobile/src/components/Pipeline.tsx');
const cli = read('orbit-mobile/src/components/CLI.tsx');
const icons = read('orbit-mobile/src/components/mobile/Icon.tsx');

test('cover compensation uses live measurements and all required lifecycle events', () => {
  assert.match(app, /function useCoverScreenCompensation\(\)/);
  assert.match(app, /window\.screen\.width/);
  assert.match(app, /window\.screen\.height/);
  assert.match(app, /viewport\.width \* viewportScale/);
  assert.match(app, /viewport\.height \* viewportScale/);
  for (const eventName of ['resize', 'orientationchange', 'pageshow', 'visibilitychange', 'change']) {
    assert.match(app, new RegExp(`addEventListener\\('${eventName}'`), eventName);
  }
  assert.match(app, /root\.style\.transform = `scale\(\$\{scale\}\)`/);
  assert.match(app, /clearCompensation\(\)/);
  assert.doesNotMatch(app, /369|821/);
});

test('the old reload recovery and reload-only draft state are gone', () => {
  assert.doesNotMatch(app, /location\.reload|viewport-reload|saveViewportReloadState|useRestoreScrollAfterViewportReload/);
  assert.doesNotMatch(chat, /viewport-reload|data-orbit-apollo-draft|readViewportReloadDraft/);
});

test('affected overlays use the corrected logical viewport height', () => {
  for (const source of [settings, chat, captures, pipeline, cli]) {
    assert.match(source, /--orbit-viewport-height/);
    assert.doesNotMatch(source, /(?:92|88|85|72|52)vh/);
  }
  assert.match(css, /data-orbit-narrow-layout/);
  assert.match(css, /orbit-responsive-dialog-scrim/);
  assert.match(css, /--orbit-safe-area-bottom/);
});

test('named PWA screens have no Material Icons ligature renderer', () => {
  for (const source of [settings, chat, captures, css]) {
    assert.doesNotMatch(source, /material-icons|MaterialIcon|MaterialSymbol/);
  }
  for (const icon of ['menu', 'volume_up', 'graphic_equalizer', 'settings', 'close', 'check', 'photo_library', 'chevron_right', 'restart_alt', 'logout']) {
    assert.match(icons, new RegExp(`'${icon}'`), icon);
  }
});

test('Apollo manual voice remains last-response speak or stop with an accessible disabled reason', () => {
  const start = chat.indexOf('const handleVoiceToggle = async () => {');
  const end = chat.indexOf('const sendMessage = async (', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = chat.slice(start, end);
  assert.match(handler, /if \(ttsPlaying\)/);
  assert.match(handler, /stopApolloTts\(true\)/);
  assert.match(handler, /playApolloTts\(lastAssistantText,/);
  assert.match(chat, /disabled=\{!canSpeak\}/);
  assert.match(chat, /apollo-speak-disabled-reason/);
  assert.match(chat, /no Apollo response to speak/);
});
