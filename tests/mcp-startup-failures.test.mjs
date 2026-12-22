import assert from 'node:assert/strict';
import test from 'node:test';
import { createMcpStartupFailureScanner, findMcpStartupFailures } from '../src/mcp-startup-failures.js';

test('detects metadata and handshake MCP startup failures without server-name allowlists', () => {
  const failures = findMcpStartupFailures([
    '\u001b[33m⚠ MCP client for `orbit` failed to start: metadata URL mismatch\u001b[0m',
    '⚠️ MCP client for `memtrace` failed to start: connection closed: initialize response',
  ].join('\n'));
  assert.deepEqual(failures, [
    { server: 'orbit', reason: 'metadata URL mismatch' },
    { server: 'memtrace', reason: 'connection closed: initialize response' },
  ]);
});

test('preserves partial raw-stream lines and ignores clean output', () => {
  const scanner = createMcpStartupFailureScanner();
  assert.deepEqual(scanner.push('⚠ MCP client for `custom-server` failed to'), []);
  assert.deepEqual(scanner.push(' start: handshake closed\nnormal output\n'), [
    { server: 'custom-server', reason: 'handshake closed' },
  ]);
  assert.deepEqual(scanner.flush(), []);
});
