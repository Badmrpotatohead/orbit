import { join } from 'node:path';
import { createAgentPtyBroker } from '../../src/agent-pty-broker-client.js';
import { openBrokerControlDatabase } from '../../src/broker-control-ledger.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, completeBrokerExit } from '../../src/broker-exit-delivery.js';

const root = process.env.ORBIT_CONFIG_DIR;
const db = openBrokerControlDatabase(join(root, 'queue.db'));
db.exec(`CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
  CREATE TABLE IF NOT EXISTS prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
ensureBrokerExitSchema(db);
const broker = createAgentPtyBroker({ controlDb: db, controlDbPath: join(root, 'queue.db'), registryRoot: root, resolveHelperIdentity: async () => null, log: message => process.send?.({ type: 'diagnostic', message }) });
let sessions;
if (process.argv.includes('--adopt')) {
  const adoption = await broker.adopt();
  broker.replayAcceptedExits(db, adoption);
  sessions = adoption.sessions;
} else {
  const proxy = await broker.spawn({ command: 'fixture', nodePtyEntry: join(process.cwd(), 'tests/fixtures/fake-node-pty-exit-8093.cjs'),
    args: [], cwd: process.cwd(), env: { ...process.env }, queueRowId: 1, serverSessionId: 'orbit--q1' });
  const grant = { queueRowId: 1, project: 'orbit', launchAttemptId: 'attempt-1', sessionId: 'orbit--q1',
    runToken: 'run-1', intentToken: 'intent-1', runnerType: 'codex', pid: proxy.pid,
    processStartIdentity: '', serverInstanceId: 'fixture', leaseDeadline: new Date(Date.now() + 3600000).toISOString(), maxAttemptDeadline: new Date(Date.now() + 7200000).toISOString() };
  const installed = await proxy.installTerminationGrant(grant);
  if (!installed.accepted) throw new Error(installed.reason);
  db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?)').run('orbit', 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}');
  db.prepare('INSERT INTO prompt_launch_attempts (id, queue_row_id, launch_attempt_id, broker_session_id, broker_generation, runner_pid) VALUES (1, 1, ?, ?, ?, ?)')
    .run(grant.launchAttemptId, proxy._brokerSessionId, proxy._brokerGeneration, proxy.pid);
  recordBrokerProcessOwner(db, { grant, brokerSessionId: proxy._brokerSessionId, brokerGeneration: proxy._brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  sessions = [{ proxy, queueRowId: 1, sessionId: proxy._brokerSessionId }];
}
const crash = process.argv.find(arg => arg.startsWith('--crash='))?.slice(8);
if (crash) {
  const transaction = db.transaction.bind(db);
  db.transaction = fn => () => {
    process.send?.({ type: 'received' });
    if (crash === 'before') process.exit(91);
    const result = transaction(fn)();
    if (result.accepted) process.exit(92);
    return result;
  };
}
for (const session of sessions) {
  session.proxy.onExit(async result => {
    if (process.argv.includes('--pending')) { process.send?.({ type: 'exit', result }); return; }
    const event = session.proxy._brokerExitEvent?.();
    db.prepare("UPDATE prompts SET status = 'evidence_incomplete' WHERE id = 1").run();
    if (event) completeBrokerExit(db, event, await session.proxy.closeProcessTreeJob());
    process.send?.({ type: 'exit', result });
  });
  session.attach?.(0);
}
process.send?.({ type: 'ready', sessions: sessions.map(session => ({ sessionId: session.sessionId, generation: session.proxy._brokerGeneration })) });
process.on('message', message => {
  if (message.type === 'exit') sessions[0].proxy.write('EXIT:0');
  if (message.type === 'close') { broker.shutdown(); db.close(); process.disconnect(); }
});
