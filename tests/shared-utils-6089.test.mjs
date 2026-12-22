import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtml } from '../src/utils/html.js';
import { isProcessAlive } from '../src/utils/process-alive.js';

test('escapeHtml escapes the five HTML-significant characters', () => {
  assert.equal(escapeHtml(`<tag data-value="it's">&`), '&lt;tag data-value=&quot;it&#39;s&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
});

test('escapeHtml strips terminal controls only when requested', () => {
  const value = '\u001b[31mred\u001b[0m\r<';
  assert.equal(escapeHtml(value), '\u001b[31mred\u001b[0m\r&lt;');
  assert.equal(escapeHtml(value, { stripControls: true }), 'red&lt;');
});

test('isProcessAlive never probes the -1 sentinel PID', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
});
