import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { settleBrokerControlRequest } from '../src/broker-control-ledger.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

// #7961 N — the broker settles the durable ledger row before it sends the IPC
// reply. When the reply loses the race with the client's control deadline (event
// loop pressure), the client used to report `accepted: null` for a signal the
// broker had already delivered, and the verified authority recorded it as
// `signalAccepted: false`. The deadline must read the same ledger the explicit
// queryControlResult reads, and stay a deadline only while it is unsettled.
class SilentBrokerWorker extends EventEmitter {
  constructor(db, { settle }) {
    super();
    this.connected = true;
    this.pid = 4321;
    this.stderr = new EventEmitter();
    this.db = db;
    this.settle = settle;
  }

  send(message, callback) {
    if (message.type === 'spawn') {
      setTimeout(() => this.emit('message', { type: 'spawned', sessionId: message.sessionId, pid: 9101 }), 1);
    } else if (message.type === 'terminate' && this.settle) {
      // Durable settle happens; the reply never arrives before the deadline.
      settleBrokerControlRequest(this.db, {
        requestId: message.requestId,
        canonicalPayloadHash: message.payloadHash,
        terminalState: 'COMPLETED',
        accepted: true,
        reasonCode: 'exact-runner-terminated',
        result: { accepted: true, signal: message.signal, source: 'verified-termination' },
      });
    }
    callback?.(null);
  }

  kill() { this.connected = false; this.emit('exit', 0, null); }
}

const grant = { queueRowId: 7961, project: 'orbit', runToken: 'run-7961', launchAttemptId: 'attempt-7961',
  sessionId: 'session-7961', pid: 9101, runnerType: 'codex', serverInstanceId: 'server-7961' };

async function terminateAgainst({ settle }) {
  const db = new DatabaseSync(':memory:');
  const broker = createAgentPtyBroker({ controlDb: db, controlTimeoutMs: 50,
    spawnWorker: () => new SilentBrokerWorker(db, { settle }), workerPath: 'fake-broker.js',
    resolveHelperIdentity: async () => null, helperRegistry: { register() {}, unregister() {} } });
  // The broker's deadline timer is unref'd (it must never hold Orbit open), so
  // keep this fixture's event loop alive while it is pending.
  const keepAlive = setInterval(() => {}, 10);
  try {
    const pty = await broker.spawn({ command: 'agent', args: [] });
    return await pty.terminateVerified(grant, 'SIGTERM', 'fixture');
  } finally { clearInterval(keepAlive); broker.shutdown(); db.close(); }
}

test('a control deadline reports the broker-settled durable outcome instead of unknown', async () => {
  const result = await terminateAgainst({ settle: true });
  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(result.terminalState, 'COMPLETED');
  assert.equal(result.settledAfterReplyDeadline, true);
  assert.equal(result.reconciliationRequired, undefined);
});

test('an unsettled control request at the deadline stays unknown and reconcilable', async () => {
  const result = await terminateAgainst({ settle: false });
  assert.equal(result.accepted, null, JSON.stringify(result));
  assert.equal(result.reason, 'broker-control-deadline');
  assert.equal(result.reconciliationRequired, true);
});
