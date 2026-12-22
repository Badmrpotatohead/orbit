import { parentPort, workerData } from 'node:worker_threads';

process.env.ORBIT_CONFIG_DIR = workerData.configRoot;

const queue = await import('../../src/queue.js');
const relay = await import('../../src/relay-client.js');
await queue.initQueue();

const { nodeId, authorityNodeId, role } = workerData;
const nodes = [{
  node_id: authorityNodeId,
  online: true,
  capabilities: ['prompt-number-block-leases-v1'],
}];

function configure() {
  queue.configurePromptNumberBlockLeases({
    localNodeId: nodeId,
    authorityNodeId,
    authorityReady: true,
  });
  relay.__setPromptNumberBlockRelayTestHooks({
    currentNodeId: nodeId,
    nodes,
    send: message => {
      parentPort.postMessage({ kind: 'outbound', role, message });
      return true;
    },
  });
}

configure();
parentPort.postMessage({ kind: 'ready', role });

parentPort.on('message', (command) => {
  if (command?.kind === 'request') {
    void relay.requestPromptNumberBlockLease(command.options).then((lease) => {
      parentPort.postMessage({
        kind: 'accepted',
        role,
        lease,
        status: queue.getPromptNumberBlockLeaseStatus(command.options.project, nodeId),
      });
    }).catch((error) => {
      parentPort.postMessage({ kind: 'error', role, code: error?.code || null, message: error?.message || String(error) });
    });
    return;
  }
  if (command?.kind === 'deliver') {
    configure();
    relay.__handlePromptNumberBlockMessageForTests(command.message);
  }
});
