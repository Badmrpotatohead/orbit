import test from 'node:test';
import assert from 'node:assert/strict';
import { MCPConnectionManager } from './mcp-client.js';

test('MCPConnectionManager.callTool tears down the transport when aborted', async () => {
  const manager = new MCPConnectionManager();
  const ac = new AbortController();
  let closeCalled = false;
  let transportCloseCalled = false;
  let callStarted = false;

  manager._connections.set('c1', {
    client: {
      callTool() {
        callStarted = true;
        return new Promise(() => {});
      },
      close() {
        closeCalled = true;
      },
    },
    transport: {
      close() {
        transportCloseCalled = true;
      },
    },
    connection: { id: 'c1', name: 'test' },
    status: 'connected',
    error: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    intentionalClose: false,
  });

  const pending = manager.callTool('c1', 'hang', {}, 30_000, { signal: ac.signal });
  ac.abort(new Error('tool stalled'));

  await assert.rejects(pending, /tool stalled/);
  assert.equal(callStarted, true);
  assert.equal(closeCalled, true);
  assert.equal(transportCloseCalled, true);
  assert.equal(manager.getStatus('c1').status, 'disconnected');
});
