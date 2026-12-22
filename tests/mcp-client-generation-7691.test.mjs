import assert from 'node:assert/strict';
import test from 'node:test';

import { MCPConnectionManager } from '../src/mcp-client.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function transport(name) {
  return {
    name,
    closeCount: 0,
    close() { this.closeCount += 1; },
    onclose: null,
  };
}

function client({ connectResult = Promise.resolve(), tools = [] } = {}) {
  return {
    closeCount: 0,
    connectedTransport: null,
    connect(nextTransport) {
      this.connectedTransport = nextTransport;
      return connectResult;
    },
    listTools() { return Promise.resolve({ tools }); },
    close() { this.closeCount += 1; },
  };
}

function createScheduler() {
  const timers = [];
  return {
    timers,
    set(callback, delay) {
      const timer = { callback, delay, active: true };
      timers.push(timer);
      return timer;
    },
    clear(timer) { timer.active = false; },
    async fire(timer) {
      timer.active = false;
      return timer.callback();
    },
  };
}

function createManager({ clients, factories, scheduler = createScheduler() }) {
  let clientIndex = 0;
  let factoryIndex = 0;
  const manager = new MCPConnectionManager({
    createClient: () => {
      const nextClient = clients[clientIndex++];
      assert.ok(nextClient, `missing client ${clientIndex}`);
      return nextClient;
    },
    createTransportFactory: () => {
      const nextFactory = factories[factoryIndex++];
      assert.ok(nextFactory, `missing transport factory ${factoryIndex}`);
      return nextFactory;
    },
    scheduleTimeout: (callback, delay) => scheduler.set(callback, delay),
    cancelTimeout: (timer) => scheduler.clear(timer),
  });
  return { manager, scheduler, clientCount: () => clientIndex };
}

const connection = {
  id: 'conn-1',
  name: 'server',
  url: 'https://example.test/mcp',
  auth_method: 'none',
};

test('intentional disconnect invalidates an unresolved connect and creates no reconnect timer', async () => {
  const pending = deferred();
  const pendingClient = client({ connectResult: pending.promise });
  const pendingTransport = transport('pending');
  const { manager, scheduler } = createManager({
    clients: [pendingClient],
    factories: [{ primary: () => pendingTransport, fallback: null }],
  });

  const connecting = manager.connect(connection);
  await nextTurn();
  await manager.disconnect(connection.id);
  pending.resolve();

  await assert.rejects(connecting, (error) => error.category === 'cancelled');
  assert.deepEqual(manager.getStatus(connection.id), { status: 'disconnected', error: null });
  assert.equal(pendingClient.closeCount > 0, true);
  assert.equal(pendingTransport.closeCount > 0, true);
  assert.equal(scheduler.timers.filter((timer) => timer.active).length, 0);
});

test('manual refresh supersedes an in-flight reconnect without stale storage or another timer', async () => {
  const reconnectPending = deferred();
  const initialTransport = transport('initial');
  const reconnectTransport = transport('reconnect');
  const refreshTransport = transport('refresh');
  const initialClient = client({ tools: [{ name: 'initial' }] });
  const reconnectClient = client({ connectResult: reconnectPending.promise, tools: [{ name: 'stale' }] });
  const refreshClient = client({ tools: [{ name: 'fresh' }] });
  const { manager, scheduler } = createManager({
    clients: [initialClient, reconnectClient, refreshClient],
    factories: [
      { primary: () => initialTransport, fallback: null },
      { primary: () => reconnectTransport, fallback: null },
      { primary: () => refreshTransport, fallback: null },
    ],
  });

  const initialEntry = await manager.connect(connection);
  initialEntry.transport.onclose();
  assert.equal(scheduler.timers.filter((timer) => timer.active).length, 1);

  const reconnecting = scheduler.fire(scheduler.timers[0]);
  await nextTurn();
  const refreshedEntry = await manager.connect(connection);
  reconnectPending.resolve();
  await reconnecting;

  const tools = await manager.discoverTools(connection.id, refreshedEntry);
  assert.deepEqual(tools.map((tool) => tool.name), ['fresh']);
  assert.equal(reconnectClient.closeCount > 0, true);
  assert.equal(reconnectTransport.closeCount > 0, true);
  assert.equal(scheduler.timers.filter((timer) => timer.active).length, 0);
});

test('disconnect clears a scheduled reconnect and its callback cannot reconnect later', async () => {
  const initialTransport = transport('initial');
  const initialClient = client();
  const { manager, scheduler, clientCount } = createManager({
    clients: [initialClient],
    factories: [{ primary: () => initialTransport, fallback: null }],
  });

  const entry = await manager.connect(connection);
  entry.reconnectAttempt = 10;
  entry.transport.onclose();
  const timer = scheduler.timers[0];
  assert.equal(timer.delay, 30_000);
  assert.equal(timer.active, true);

  await manager.disconnect(connection.id);
  assert.equal(timer.active, false);
  await scheduler.fire(timer);
  assert.equal(clientCount(), 1);
  assert.equal(scheduler.timers.filter((candidate) => candidate.active).length, 0);
});

test('failed reconnect keeps one serialized retry timer with bounded backoff', async () => {
  const initialTransport = transport('initial');
  const failedTransport = transport('failed-reconnect');
  const initialClient = client();
  const failedClient = client({ connectResult: Promise.reject(new Error('offline')) });
  const { manager, scheduler } = createManager({
    clients: [initialClient, failedClient],
    factories: [
      { primary: () => initialTransport, fallback: null },
      { primary: () => failedTransport, fallback: null },
    ],
  });

  const entry = await manager.connect(connection);
  entry.transport.onclose();
  await scheduler.fire(scheduler.timers[0]);

  const active = scheduler.timers.filter((timer) => timer.active);
  assert.equal(active.length, 1);
  assert.equal(active[0].delay, 2_000);
  await manager.disconnect(connection.id);
  assert.equal(scheduler.timers.filter((timer) => timer.active).length, 0);
});

test('HTTP primary failure still falls back to SSE', async () => {
  const primaryTransport = transport('primary');
  const fallbackTransport = transport('fallback');
  const primaryClient = client({ connectResult: Promise.reject(new Error('primary handshake failed')) });
  const fallbackClient = client({ tools: [{ name: 'fallback-tool', inputSchema: { type: 'object' } }] });
  const { manager } = createManager({
    clients: [primaryClient, fallbackClient],
    factories: [{
      primary: () => primaryTransport,
      fallback: () => fallbackTransport,
    }],
  });

  const entry = await manager.connect(connection);
  const tools = await manager.discoverTools(connection.id, entry);
  assert.deepEqual(tools, [{
    name: 'fallback-tool',
    description: '',
    inputSchema: { type: 'object' },
  }]);
  assert.equal(primaryClient.closeCount > 0, true);
  assert.equal(primaryTransport.closeCount > 0, true);
  assert.equal(entry.transport, fallbackTransport);
});
