import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function terminalObject(name) {
  const match = dashboard.match(new RegExp(`var ${name} = (\\{[\\s\\S]*?\\n\\};)`));
  assert.ok(match, `${name} must remain a named terminal palette`);
  return vm.runInNewContext(`(${match[1].slice(0, -1)})`);
}

function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16) / 255);
  const linear = channels.map(channel => channel <= 0.03928
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(first, second) {
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeRgba(background, rgba) {
  const match = rgba.match(/^rgba?\((\d+),(\d+),(\d+),([\d.]+)\)$/);
  assert.ok(match, `expected a compact rgba selection color, got ${rgba}`);
  const base = background.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16));
  const alpha = Number(match[4]);
  const channels = [1, 2, 3].map((offset, index) => Math.round(
    Number(match[offset]) * alpha + base[index] * (1 - alpha),
  ));
  return `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}`;
}

function themeHelpers() {
  const start = dashboard.indexOf('function _pdCliTerminalIdentity');
  const end = dashboard.indexOf('var cliTabs', start);
  assert.ok(start >= 0 && end > start, 'terminal palette helpers must remain together');
  const context = {
    TERMINAL_THEME: terminalObject('TERMINAL_THEME'),
    GROK_TERMINAL_THEME: terminalObject('GROK_TERMINAL_THEME'),
  };
  return vm.runInNewContext(`(() => {
    ${dashboard.slice(start, end)}
    return { _pdCliTerminalIdentity, _pdCliTerminalTheme, _pdCliApplyTerminalTheme };
  })()`, context);
}

test('Grok alternate-screen ANSI 0 is a dark canvas with a distinct text selection', () => {
  const theme = terminalObject('GROK_TERMINAL_THEME');
  const grokAlternateScreenFixture = '\x1b[?1049h\x1b[48;5;0mGrok build\x1b[0m';

  assert.match(grokAlternateScreenFixture, /\x1b\[48;5;0m/);
  assert.equal(theme.background, '#11161d');
  assert.equal(theme.black, theme.background, 'ANSI background/index 0 should be the dark terminal surface');
  assert.equal(theme.selectionBackground, 'rgba(64,150,255,0.68)');
  assert.notEqual(theme.background, theme.selectionBackground);
  const selectedSurface = compositeRgba(theme.background, theme.selectionBackground);
  assert.ok(contrast(selectedSurface, theme.background) >= 2.5,
    `selection surface is too close to the canvas: ${contrast(selectedSurface, theme.background).toFixed(2)}:1`);
  assert.ok(contrast(theme.selectionForeground, selectedSurface) >= 4.5,
    'selected text must remain readable against the selection highlight');
});

test('Codex composer palette remains unchanged and readable', () => {
  const theme = terminalObject('TERMINAL_THEME');
  assert.equal(theme.background, '#2a2520');
  assert.equal(theme.black, '#9f8f7c');
  assert.equal(theme.brightBlack, '#c0b2a1');
  assert.equal(theme.selectionBackground, 'rgba(196,168,130,0.3)');
  assert.ok(contrast(theme.black, theme.background) >= 4.5);
  assert.ok(contrast(theme.brightBlack, theme.background) >= 4.5);
});

test('resolved harness/runner identity selects the same palette across terminal lifecycles', () => {
  const { _pdCliTerminalIdentity, _pdCliTerminalTheme, _pdCliApplyTerminalTheme } = themeHelpers();
  const grok = terminalObject('GROK_TERMINAL_THEME');
  const codex = terminalObject('TERMINAL_THEME');

  assert.equal(_pdCliTerminalIdentity({ resolvedHarness: { id: 'grok' } }), 'grok');
  assert.equal(_pdCliTerminalTheme({ runner: 'grok' }).background, grok.background);
  assert.equal(_pdCliTerminalTheme({ runner: 'codex' }).background, codex.background);

  const entry = { term: { options: {} }, _termDisposed: false };
  assert.equal(_pdCliApplyTerminalTheme(entry, { runner: 'grok' }), true);
  assert.equal(entry.term.options.theme.background, grok.background);
  assert.equal(entry._terminalIdentity, 'grok');
  assert.equal(_pdCliApplyTerminalTheme(entry, { resolvedHarness: { id: 'codex' } }), true);
  assert.equal(entry.term.options.theme.background, codex.background);

  for (const path of [
    ['replay', /entry\._recordingAvailable = \{[\s\S]*?_pdCliApplyTerminalTheme\(entry, replaySession\)/],
    ['known-session tail', /entry\._sessionEnded = false;[\s\S]*?_pdCliApplyTerminalTheme\(entry, session\)/],
    ['inventory/live', /entry\.resolvedHarness = proc\.resolvedHarness[\s\S]*?_pdCliApplyTerminalTheme\(entry, proc\)/],
    ['rebuilt terminal', /theme: _pdCliTerminalTheme\(existing\)[\s\S]*?_pdCliApplyTerminalTheme\(existing\)/],
    ['completed init snapshot', /if \(evt\.type === 'init'\) \{[\s\S]*?_pdCliApplyTerminalTheme\(entry, evt\)/],
    ['tab reattachment', /entry\.resolvedHarness = selectedSession\?\.resolvedHarness[\s\S]*?_pdCliApplyTerminalTheme\(entry, selectedSession\)/],
  ]) {
    assert.match(dashboard, path[1], `${path[0]} must resolve its palette from authoritative metadata`);
  }
  assert.doesNotMatch(dashboard.slice(dashboard.indexOf('function _pdCliTerminalIdentity'), dashboard.indexOf('var cliTabs')),
    /getSelection|getBuffer|terminal.*text/i,
    'palette selection must not inspect terminal text');
});

test('raw PTY bytes remain the xterm paint source', () => {
  assert.match(dashboard, /function _pdCliWriteRawTerminal\(entry, data/);
  assert.match(dashboard, /const clean = _pdCliSanitizeTerminalRaw\(data, entry\);/);
  assert.match(dashboard, /if \(\/\^\(\?:grok\|grok-cli\|xai-grok\)\$\/.test\(_pdCliTerminalIdentity\(null, entry\)\)\) return raw;/);
  assert.doesNotMatch(dashboard.slice(dashboard.indexOf('function _pdCliWriteRawTerminal'), dashboard.indexOf('function _pdCliSchedulePtyResize')),
    /stripAnsi|replace\([\s\S]*?\\x1b/,
    'Grok palette selection must not rewrite terminal bytes');
});
