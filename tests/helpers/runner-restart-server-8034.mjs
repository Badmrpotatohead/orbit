import http from 'node:http';
import { createRequire } from 'node:module';
import { createAgentPtyBroker } from '../../src/agent-pty-broker-client.js';
import { openBrokerControlDatabase } from '../../src/broker-control-ledger.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, completeBrokerExit } from '../../src/broker-exit-delivery.js';

const require = createRequire(import.meta.url);
const db = openBrokerControlDatabase(`${process.env.ORBIT_CONFIG_DIR}/queue.db`);
db.exec(`CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
  CREATE TABLE IF NOT EXISTS prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
ensureBrokerExitSchema(db);
const broker = createAgentPtyBroker({ registryRoot: process.env.ORBIT_CONFIG_DIR,
  controlDb: db, controlDbPath: `${process.env.ORBIT_CONFIG_DIR}/queue.db`, resolveHelperIdentity: async () => null,
  log: message => process.send?.({ type: 'diagnostic', message }) });
let sessions;
if (process.argv.includes('--adopt')) {
  const adoption = await broker.adopt();
  if (adoption.failures.length) throw new Error(JSON.stringify(adoption.failures));
  sessions = adoption.sessions.map(session => ({ ...session, proxy: session.proxy }));
} else {
  sessions = await Promise.all([1, 2, 3].map(async queueRowId => {
    const runKey = `orbit:${queueRowId}:session-${queueRowId}`;
    const acquisition = await broker.acquireProcessTreeJob({ runKey, queueRowId, sessionId: `session-${queueRowId}` });
    if (!acquisition.ok) throw new Error(`tree acquisition failed: ${acquisition.code}`);
    const proxy = await broker.spawn({ queueRowId, serverSessionId: `session-${queueRowId}`,
      processTreeRunKey: runKey,
      rawTranscriptPath: `${process.env.ORBIT_CONFIG_DIR}/session-${queueRowId}.raw`,
      command: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      args: process.platform === 'win32' ? ['/q', '/k'] : [],
      nodePtyEntry: require.resolve('node-pty'), cwd: process.cwd(),
      env: { ...process.env, TERM: 'xterm-256color' }, cols: 80, rows: 24,
      useConpty: process.platform === 'win32' });
    const assignment = await acquisition.job.assign(proxy.pid);
    if (!assignment.ok) throw new Error(`tree assignment failed: ${assignment.code}`);
    const grant = { queueRowId, project: 'orbit', runToken: `run-${queueRowId}`, intentToken: `intent-${queueRowId}`,
      launchAttemptId: `attempt-${queueRowId}`, sessionId: `session-${queueRowId}`, runnerType: 'codex',
      pid: proxy.pid, processStartIdentity: '', serverInstanceId: 'registration-front-desk',
      leaseDeadline: new Date(Date.now() + 3600_000).toISOString(),
      maxAttemptDeadline: new Date(Date.now() + 7200_000).toISOString() };
    return { queueRowId, proxy, grant, processTree: { runKey } };
  }));
}
if (!process.argv.includes('--adopt')) {
  for (const session of sessions) {
    const installed = await session.proxy.installTerminationGrant(session.grant);
    if (!installed.accepted) throw new Error(`grant not installed: ${installed.reason}`);
    const grant = session.grant;
    db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?)').run(grant.queueRowId, grant.project, 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}');
    db.prepare('INSERT INTO prompt_launch_attempts (queue_row_id, launch_attempt_id, broker_session_id, broker_generation, runner_pid) VALUES (?, ?, ?, ?, ?)')
      .run(grant.queueRowId, grant.launchAttemptId, session.proxy._brokerSessionId, session.proxy._brokerGeneration, grant.pid);
    recordBrokerProcessOwner(db, { grant, brokerSessionId: session.proxy._brokerSessionId, brokerGeneration: session.proxy._brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  }
}
for (const session of sessions) {
  session.proxy.onData(data => process.send?.({ type: 'data', queueRowId: session.queueRowId, data }));
  session.proxy.onExit(result => {
    process.send?.({ type: 'exit', queueRowId: session.queueRowId, result });
    db.prepare("UPDATE prompts SET status = 'evidence_incomplete' WHERE id = ?").run(session.queueRowId);
    void broker.getProcessTreeJob(session.processTree.runKey)?.close('fixture-exit').then(closed => {
      if (closed.closed || closed.missing) completeBrokerExit(db, session.proxy._brokerExitEvent());
    });
  });
  session.attach?.(0);
}
const server = http.createServer((req, res) => { res.end(JSON.stringify({ ok: true })); });
server.listen(0, '127.0.0.1', () => process.send?.({ type: 'ready', port: server.address().port,
  sessions: sessions.map(session => ({ queueRowId: session.queueRowId, pid: session.proxy.pid,
    outputOffset: session.outputOffset, transcriptPath: session.transcriptPath,
    brokerPid: session.proxy._workerPid, generation: session.proxy._brokerGeneration })) }));
process.on('message', message => {
  const session = sessions.find(session => session.queueRowId === message.queueRowId);
  if (message.type === 'write') session?.proxy.write(message.data);
  if (message.type === 'resize') session?.proxy.resize(message.cols, message.rows);
  if (message.type === 'deny-kill') void session?.proxy.terminateVerified({ ...session.grant, runToken: 'wrong-run' }, 'SIGKILL', 'test-denied-control')
    .then(result => process.send?.({ type: 'control', queueRowId: message.queueRowId, result }));
  if (message.type === 'close') { broker.shutdown(); server.close(); process.disconnect(); }
});
