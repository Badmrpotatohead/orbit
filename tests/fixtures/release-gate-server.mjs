import { readFile, realpath } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { isFileWatcherException } from '../../src/process-error-policy.js';

// The production entry point installs this same policy before starting Orbit.
// This direct-import fixture must mirror it or transient Windows watcher churn
// can terminate the release gate even though the production process continues.
const handleUncaughtException = err => {
  if (isFileWatcherException(err)) {
    process.stderr.write('[release-gate] transient file-watcher error ignored\n');
    return;
  }
  process.removeListener('uncaughtException', handleUncaughtException);
  throw err;
};
process.on('uncaughtException', handleUncaughtException);

const config = JSON.parse(await readFile(process.env.ORBIT_RELEASE_GATE_CONFIG, 'utf8'));
const { initQueue } = await import('../../src/queue.js');
const {
  attachTerminalWebSocketServer,
  createApp,
  startServer,
} = await import('../../src/server.js');

await initQueue();
const app = await createApp(config);
const runnerAccessor = app?._getReleaseGateRunnerDecision;
if (typeof runnerAccessor !== 'function' || !Object.isFrozen(runnerAccessor)) {
  throw new Error('release-gate fixture refused readiness: frozen app runner accessor is missing');
}
const runnerDecision = runnerAccessor();
const configuredArgs = config?.settings?.smokeRunner?.args;
const expectedCommand = await realpath(process.execPath);
const expectedScript = Array.isArray(configuredArgs) && configuredArgs.length === 1
  ? await realpath(configuredArgs[0])
  : null;
const expectedConfigDir = await realpath(process.env.ORBIT_CONFIG_DIR);
const exactRunner = runnerDecision?.enabled === true
  && Object.isFrozen(runnerDecision)
  && Object.isFrozen(runnerDecision.args)
  && Object.isFrozen(runnerDecision.identity)
  && runnerDecision.command === expectedCommand
  && runnerDecision.scriptPath === expectedScript
  && runnerDecision.configDir === expectedConfigDir
  && runnerDecision.args.length === 1
  && runnerDecision.args[0] === expectedScript
  && runnerDecision.identity.command === expectedCommand
  && runnerDecision.identity.scriptPath === expectedScript
  && runnerDecision.identity.args === runnerDecision.args;
if (!exactRunner) {
  throw new Error('release-gate fixture refused readiness: runner identity mismatch');
}
const server = await startServer(app, Number(process.env.ORBIT_RELEASE_GATE_PORT));
const terminalServers = attachTerminalWebSocketServer({
  httpServer: server,
  httpServer6: server._orbitIpv6Server || null,
  validateIncomingToken: app._validateIncomingToken,
  nodePtyImpl: {},
  resolveShellFn: () => ({ command: 'unused', args: [] }),
  claudePath: 'unused',
  killPtyTreeFn: app._killExpectedPtyProcessTree,
  getAgentSession: app._getAgentSession,
});
process.stdout.write(`RELEASE_GATE_READY ${server.address().port}\n`);

const crashFinalizingMarker = String(
  process.env.ORBIT_RELEASE_GATE_CRASH_FINALIZING_MARKER || '',
).trim();
let crashObserverDb = null;
if (crashFinalizingMarker) {
  crashObserverDb = new Database(
    path.join(process.env.ORBIT_CONFIG_DIR, 'queue.db'),
    { readonly: true, fileMustExist: true },
  );
  const selectCrashTarget = crashObserverDb.prepare(`
    SELECT *
      FROM prompts
     WHERE instr(content, ?) > 0
     ORDER BY id DESC
     LIMIT 1
  `);
  let capturedOwner = null;
  const observer = setInterval(() => {
    const row = selectCrashTarget.get(crashFinalizingMarker);
    if (!row) return;
    const currentOwnerPid = Number(row.owner_pid);
    const currentOwnerSessionId = String(row.owner_session_id || '').trim();
    if (Number.isSafeInteger(currentOwnerPid)
      && currentOwnerPid > 0
      && currentOwnerSessionId
      && (!capturedOwner
        || capturedOwner.pid !== currentOwnerPid
        || capturedOwner.sessionId !== currentOwnerSessionId)) {
      capturedOwner = {
        pid: currentOwnerPid,
        sessionId: currentOwnerSessionId,
        queueRowId: Number(row.id),
      };
      return;
    }
    if (!capturedOwner || capturedOwner.queueRowId !== Number(row.id)) return;
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { metadata = {}; }
    const expectedOutcomeSource = String(
      metadata?.expectedOutcomeSource ?? metadata?.expected_outcome_source ?? '',
    ).trim().toLowerCase();
    let processAlive = false;
    try { process.kill(capturedOwner.pid, 0); processAlive = true; } catch { processAlive = false; }
    const registered = app._getAgentSession?.(capturedOwner.sessionId);
    const registeredLive = !!registered
      && registered.exitCode == null
      && registered._tombstoned !== true
      && Number(registered.queueRowId) === Number(row.id);
    const exactFinalizingWindow = String(row.status || '').toLowerCase() === 'finalizing'
      && String(row.launch_state || '').toLowerCase() === 'finalizing'
      && row.verdict == null
      && Number(row.verdict_write_seq || 0) === 0
      && row.owner_pid == null
      && row.owner_session_id == null
      && !!row.report_seen_at
      && String(row.report_status || '').trim().toLowerCase() === 'unchanged'
      && row.reported_commit_hash == null
      && row.commit_verified_hash == null
      && !!row.finalizing_started_at
      && !!row.finalizing_deadline_at
      && String(row.expected_outcome || '').trim().toLowerCase() === 'none'
      && expectedOutcomeSource === 'explicit'
      && !processAlive
      && !registeredLive;
    if (!exactFinalizingWindow) return;
    clearInterval(observer);
    const snapshot = {
      sentinel: 'ORBIT_RELEASE_GATE_CRASH_FINALIZING_V1',
      marker: crashFinalizingMarker,
      capturedOwner,
      liveness: { processAlive, registeredLive, registeredPresent: !!registered },
      row,
      expectedOutcomeSource,
    };
    const payload = Buffer.from(
      `RELEASE_GATE_CRASH_FINALIZING ${JSON.stringify(snapshot)}\n`,
      'utf8',
    );
    writeSync(process.stdout.fd, payload, 0, payload.length);
    process.exit(86);
  }, 5);
  observer.unref?.();
}

const stop = () => {
  try { crashObserverDb?.close(); } catch { /* best effort */ }
  try { app._verifiedRunnerCleanup?.('release-gate-stop'); } catch { /* best effort */ }
  for (const wsServer of Object.values(terminalServers)) {
    try { wsServer.close(); } catch { /* best effort */ }
  }
  server.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
