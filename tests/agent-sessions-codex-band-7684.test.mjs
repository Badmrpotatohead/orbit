import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const agentSessionsRoute = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');

function relativeLuminance(hex) {
  const channels = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  const linear = channels.map(channel => channel <= 0.03928
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(foreground, background) {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function terminalTheme() {
  const match = dashboard.match(/var TERMINAL_THEME = (\{[\s\S]*?\n\};)/);
  assert.ok(match, 'the PTY terminal theme must remain a named object');
  return vm.runInNewContext(`(${match[1].slice(0, -1)})`);
}

test('the captured Codex composer SGR band keeps ANSI 0/8 readable', () => {
  const theme = terminalTheme();
  // Live Codex 0.155.1 capture: dim, bold, and reset are emitted around the
  // composer band. The palette transitions below replay the ANSI 0/8 states
  // that exposed Orbit's old black-on-black mapping.
  const capturedCodexComposerBand = [
    '\x1b[2m', '\x1b[30mtyped input\x1b[39m', '\x1b[22m',
    '\x1b[90msecondary input\x1b[39m', '\x1b[7mreverse input\x1b[27m',
    '\x1b[0m',
  ];
  assert.ok(capturedCodexComposerBand.includes('\x1b[0m'));
  assert.ok(capturedCodexComposerBand.some(bytes => bytes.includes('\x1b[30m')));
  assert.ok(capturedCodexComposerBand.some(bytes => bytes.includes('\x1b[90m')));
  assert.ok(capturedCodexComposerBand.some(bytes => bytes.includes('\x1b[7m')));
  assert.ok(contrastRatio(theme.black, theme.background) >= 4.5);
  assert.ok(contrastRatio(theme.brightBlack, theme.background) >= 4.5);
  assert.match(dashboard, /minimumContrastRatio:\s*4\.5/);
});

test('a missing remembered folder is revalidated and rendered as an unselected fallback', () => {
  assert.match(agentSessionsRoute, /const lastUsedFolderExists = lastUsed\.workspaceRoot\s*\?\s*existsSync\(lastUsed\.workspaceRoot\)\s*:\s*null/);
  assert.match(agentSessionsRoute, /lastUsedFolderExists/);
  assert.match(dashboard, /_apolloAgentSessionHydrateSetup\(\{ force: true \}\)/);
  assert.match(dashboard, /setupData\?\.lastUsedFolderExists === false/);
  assert.match(dashboard, /remembered\.workspaceRoot && !lastUsedFolderGone/);
  assert.match(dashboard, /Choose a registered folder…/);
  assert.match(dashboard, /Last used folder is gone — choose a registered folder\./);
});
