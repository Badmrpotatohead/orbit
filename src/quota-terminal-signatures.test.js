import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function loadDetector() {
  const source = await readFile(new URL('./server.js', import.meta.url), 'utf8');
  const start = source.indexOf('function _detectQuotaWall(text) {');
  const end = source.indexOf('// #2956 — Map a session entry', start);
  assert.notEqual(start, -1, 'QUOTA_TERMINAL_SIGNATURES block must exist');
  assert.notEqual(end, -1, 'detector block terminator must exist');
  const snippet = source.slice(start, end);
  return Function(`${snippet}\nreturn { detectTerminalQuotaSignature, shouldTriggerEarlyQuotaKill, _detectQuotaWall };`)();
}

test('detectTerminalQuotaSignature detects live Antigravity usage-limit output', async () => {
  const { detectTerminalQuotaSignature } = await loadDetector();

  assert.equal(
    detectTerminalQuotaSignature('usage limit reached — resets in 2h34m3s', 'antigravity'),
    true,
  );
});

test('detectTerminalQuotaSignature does not fire on conversational quota text', async () => {
  const { detectTerminalQuotaSignature } = await loadDetector();

  assert.equal(
    detectTerminalQuotaSignature('The phrase usage limit reached can appear in documentation.', 'antigravity'),
    false,
  );
  assert.equal(
    detectTerminalQuotaSignature('A helpful explanation might mention RESOURCE_EXHAUSTED without failing.', 'gemini'),
    false,
  );
});

test('detectTerminalQuotaSignature preserves standard Gemini terminal quota errors', async () => {
  const { detectTerminalQuotaSignature } = await loadDetector();

  assert.equal(detectTerminalQuotaSignature('RESOURCE_EXHAUSTED', 'gemini'), true);
  assert.equal(detectTerminalQuotaSignature('Error: quota exceeded for model gemini-3.1-pro', 'gemini'), true);
  assert.equal(detectTerminalQuotaSignature('usage limit reached for gemini-3.1-pro', 'gemini'), true);
});

test('Codex usage banners do not trigger an early PTY quota kill', async () => {
  const { _detectQuotaWall, shouldTriggerEarlyQuotaKill } = await loadDetector();
  const banner = 'Codex usage limit reached — resets in 2 hours';

  assert.ok(_detectQuotaWall(banner), 'fixture must exercise the broad humanizer');
  assert.equal(shouldTriggerEarlyQuotaKill(banner, 'codex'), false);
});

test('confirmed Gemini terminal quota output still triggers an early PTY quota kill', async () => {
  const { shouldTriggerEarlyQuotaKill } = await loadDetector();

  assert.equal(shouldTriggerEarlyQuotaKill('RESOURCE_EXHAUSTED', 'gemini'), true);
});

test('unknown providers fail safe and do not trigger an early PTY quota kill', async () => {
  const { shouldTriggerEarlyQuotaKill } = await loadDetector();

  assert.equal(shouldTriggerEarlyQuotaKill('usage limit reached', 'unresolvable-provider'), false);
  assert.equal(shouldTriggerEarlyQuotaKill('usage limit reached', null), false);
});
