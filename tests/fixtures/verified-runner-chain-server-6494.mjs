import { createServer } from 'node:http';
import { createAgentPtyBroker } from '../../src/agent-pty-broker-client.js';
import { aggregateVerifiedRunnerCleanup } from '../../src/verified-process-runtime.js';
import { createVerifiedRunnerCleanupHandler } from '../../src/verified-runner-shutdown-protocol.js';
import express from 'express';

const [evidencePath, workerPath, nodePtyEntry, shutdownToken] = process.argv.slice(2);
const broker = createAgentPtyBroker({
  workerPath,
  evidencePath,
});

function grantFor(pid, suffix, deadlineMs) {
  const deadline = new Date(deadlineMs).toISOString();
  return {
    queueRowId: 649400 + suffix,
    project: 'orbit',
    runToken: `run-${suffix}`,
    intentToken: `intent-${suffix}`,
    launchAttemptId: `attempt-${suffix}`,
    sessionId: `orbit--q6494-${suffix}`,
    runnerType: 'codex',
    pid,
    processStartIdentity: `${pid}:production-chain-test`,
    serverInstanceId: 'server-production-chain-test',
    leaseDeadline: deadline,
    maxAttemptDeadline: deadline,
  };
}

const owned = await broker.spawn({
  nodePtyEntry,
  command: process.execPath,
  args: ['-e', 'setInterval(() => {}, 1000);'],
  cwd: process.cwd(),
  env: process.env,
});
const ownedGrant = grantFor(owned.pid, 1, Date.now() + 10_000);
const ownedGrantEvidence = await owned.installTerminationGrant(ownedGrant);
if (ownedGrantEvidence?.accepted !== true) throw new Error(`owned grant refused: ${ownedGrantEvidence?.reason || 'unknown'}`);

const preserved = await broker.spawn({
  nodePtyEntry,
  command: process.execPath,
  args: ['-e', 'setInterval(() => {}, 1000);'],
  cwd: process.cwd(),
  env: process.env,
});
const preservedGrant = grantFor(preserved.pid, 2, Date.now() + 1_800);
const preservedGrantEvidence = await preserved.installTerminationGrant(preservedGrant);
if (preservedGrantEvidence?.accepted !== true) throw new Error(`preserved grant refused: ${preservedGrantEvidence?.reason || 'unknown'}`);

const app = express();
app.post('/api/internal/verified-runner-cleanup', express.json(), createVerifiedRunnerCleanupHandler({
  shutdownToken,
  serverPid: process.pid,
  cleanup: async () => {
    const accepted = await owned.terminateVerified(ownedGrant, 'SIGTERM', 'production-chain-shutdown');
    return aggregateVerifiedRunnerCleanup([
      { sessionId: ownedGrant.sessionId, queueRowId: ownedGrant.queueRowId, pid: owned.pid, result: { ok: accepted.accepted, evidence: accepted } },
      { sessionId: preservedGrant.sessionId, queueRowId: preservedGrant.queueRowId, pid: preserved.pid, result: { ok: false, reason: 'process-identity-unknown' } },
    ]);
  },
}));

const httpServer = createServer(app);
await new Promise((resolve, reject) => {
  httpServer.once('error', reject);
  httpServer.listen(0, '127.0.0.1', resolve);
});

process.send?.({
  type: 'ready',
  serverPid: process.pid,
  brokerPid: broker.snapshot().workerPid,
  port: httpServer.address().port,
  ownedPid: owned.pid,
  preservedPid: preserved.pid,
});

process.on('message', message => {
  if (message?.type === 'disconnect-broker') {
    const result = broker.shutdown();
    process.send?.({ type: 'broker-disconnected', ...result });
    return;
  }
  if (message?.type === 'stop-exact-server') {
    httpServer.close(() => process.exit(0));
  }
});

setInterval(() => {}, 1_000);
