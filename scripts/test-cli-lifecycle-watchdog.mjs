import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const dashboard = fs.readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
const agentRoutes = fs.readFileSync(path.join(root, 'src', 'routes', 'agent.js'), 'utf8');

function extractFunction(source, name) {
  const marker = `function ${name}`;
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) throw new Error(`Missing function ${name}`);
  const bodyMatch = /\)\s*\{/.exec(source.slice(markerIndex));
  const openIndex = bodyMatch ? markerIndex + bodyMatch.index + bodyMatch[0].lastIndexOf('{') : -1;
  if (openIndex < 0) throw new Error(`Missing function body ${name}`);
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(markerIndex, i + 1);
    }
  }
  throw new Error(`Unterminated function ${name}`);
}

function assertIncludes(haystack, needle, message) {
  if (!haystack.includes(needle)) throw new Error(message || `Expected ${needle}`);
}

function assertNotIncludes(haystack, needle, message) {
  if (haystack.includes(needle)) throw new Error(message || `Unexpected ${needle}`);
}

const connectBody = extractFunction(dashboard, '_pdCliConnectPtyWs');
const reconcileBody = extractFunction(dashboard, '_pdCliReconcileCompletion');
const heartbeatBody = extractFunction(dashboard, '_pdCliCheckHeartbeatFreshness');
const markCompletedBody = extractFunction(dashboard, '_pdCliMarkCompleted');
const recoverBody = extractFunction(dashboard, '_pdCliRecoverActiveEntries');
const stateProbeBody = extractFunction(dashboard, '_pdCliProbeSessionState');
const processEndedBody = extractFunction(dashboard, '_pdCliIsProcessEnded');
const ptySessionBody = server;

// F1a: dead WS on a still-running session reconnects only after missed heartbeat + server running confirmation.
assertIncludes(ptySessionBody, "type: 'heartbeat'", 'PTY WebSocket must emit application heartbeat frames.');
assertIncludes(ptySessionBody, '}, 15000)', 'Heartbeat cadence must be near 15 seconds.');
assertIncludes(connectBody, "msg.type === 'heartbeat'", 'Client must consume heartbeat frames.');
assertIncludes(heartbeatBody, 'PD_CLI_HEARTBEAT_DEAD_MS', 'Reconnect path must be heartbeat-dead gated.');
assertIncludes(heartbeatBody, 'state.running', 'Reconnect must require server-confirmed running state.');
assertIncludes(heartbeatBody, 'connectPdCliStream(winId, entry._slug, entry)', 'Dead heartbeat path must reattach.');

// F1b/F3/F4: missed completion signal reconciles to completed from server-ended/logical-ended state.
assertIncludes(reconcileBody, 'state.ended', 'Reconcile watchdog must act only on server-ended state.');
assertIncludes(reconcileBody, '_pdCliApplyEndedProcess', 'Reconcile watchdog must mark ended sessions complete.');
assertIncludes(processEndedBody, 'proc.logicalEnded', 'Client must honor explicit logical-ended hints.');
assertIncludes(processEndedBody, 'proc.parkedComplete', 'Client must honor parked-complete hints.');
assertIncludes(agentRoutes, 'parkedComplete', '/agent/processes must expose parked-complete hint.');
assertIncludes(agentRoutes, 'logicalEnded', '/agent/processes must expose logical-ended hint.');

// F2: data quiet alone must not reconnect or mark completed.
assertNotIncludes(heartbeatBody, '_lastLiveDataAt', 'Heartbeat reconnect must not use data-quiet timestamps.');
assertNotIncludes(heartbeatBody, 'PD_CLI_RECONCILE_QUIET_MS', 'Heartbeat reconnect must not be quiet-data gated.');
assertNotIncludes(reconcileBody, 'connectPdCliStream', 'Completion reconciliation must never reconnect.');

// F5: idempotent completion and visible transition.
assertIncludes(markCompletedBody, 'entry._completionMarked', 'Completion marking must be idempotent.');
assertIncludes(markCompletedBody, '_pdCliShowCompletionBanner(entry)', 'PTY completion must show the visible completion banner.');
assertIncludes(markCompletedBody, 'entry._sessionEnded = true', 'Completed sessions must leave the running state.');

// Wake/online recovery.
assertIncludes(recoverBody, "_pdCliReconcileCompletion(entry, { force: true, reason: 'wake-reconcile' })", 'Visible/online recovery must force reconciliation.');
assertIncludes(recoverBody, '_pdCliCheckHeartbeatFreshness(entry, { force: true })', 'Visible/online recovery must check heartbeat freshness.');
assertIncludes(dashboard, "document.addEventListener('visibilitychange'", 'Dashboard must recover on visibilitychange.');
assertIncludes(dashboard, "window.addEventListener('online'", 'Dashboard must recover on browser online.');

// Liveness timestamps.
assertIncludes(connectBody, 'entry._lastHeartbeatAt = Date.now();', 'Client must track last heartbeat/frame time.');
assertIncludes(connectBody, 'entry._lastLiveDataAt = Date.now();', 'Client must track live data time.');
assertIncludes(stateProbeBody, '/lifecycle', 'Lifecycle probes must reconcile against durable server lifecycle authority.');
assertIncludes(dashboard, '_pdCliValidateTerminalTransition', 'Every terminal frame must pass authoritative validation.');
assertIncludes(dashboard, '_pdCliReviveFromAuthority', 'A later nonterminal authority observation must revive stale completion flags.');
assertNotIncludes(markCompletedBody, 'clearInterval(entry._lifecycleWatchdog)', 'Completion must retain lifecycle monitoring for contradictory live rediscovery.');

console.log('CLI lifecycle watchdog checks passed.');
