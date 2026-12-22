import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAgentPtyBroker } from '../../src/agent-pty-broker-client.js';
import { openBrokerControlDatabase } from '../../src/broker-control-ledger.js';
import { ensureBrokerExitSchema } from '../../src/broker-exit-delivery.js';

const parentPid = process.ppid;
const parentCheck = setInterval(() => {
  try { process.kill(parentPid, 0); }
  catch { clearInterval(parentCheck); process.exit(0); }
}, 50);
parentCheck.unref();

mkdirSync('.orbit/tmp', { recursive: true });
const root = resolve(mkdtempSync('.orbit/tmp/adopted-8112-'));
process.stdout.write(`${JSON.stringify({ root })}\n`);
const dbPath = join(root, 'queue.db');
const db = openBrokerControlDatabase(dbPath);
db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT, log_path TEXT);
  CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
ensureBrokerExitSchema(db);
const broker = createAgentPtyBroker({
  registryRoot: root,
  controlDb: db,
  controlDbPath: dbPath,
  workerPath: resolve('tests/helpers/adopted-broker-test-worker-8180.mjs'),
  workerEnv: {
    ORBIT_TEST_BROKER_OWNER_PID: String(process.pid),
    ORBIT_TEST_BROKER_PID_FILE: join(root, 'broker-pids.txt'),
  },
  resolveHelperIdentity: async () => null,
  log: () => {},
});

const acquired = await broker.acquireProcessTreeJob({
  runKey: `fixture:${process.pid}`,
  queueRowId: 1,
  sessionId: `fixture-${process.pid}`,
});
if (!acquired.ok) throw new Error(`test broker failed to start: ${JSON.stringify(acquired)}`);
const closed = await acquired.job.close('test-fixture-ready');
if (!closed.closed) throw new Error(`test broker fixture job failed to close: ${JSON.stringify(closed)}`);
const brokerPid = broker.snapshot().workerPid;
if (!brokerPid) throw new Error('test broker worker PID was not recorded');
process.stdout.write(`${JSON.stringify({ root, brokerPid })}\n`);

// Keep the fixture owner alive until its parent test kills it. The detached
// broker then observes this exact owner PID disappear and exits on its own.
setInterval(() => {}, 1_000);

