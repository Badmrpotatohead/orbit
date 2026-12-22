import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync('src/dashboard.html', 'utf8');
const agentRoute = readFileSync('src/routes/agent.js', 'utf8');

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('live PTY tabs use the socket as the exclusive painter and retain a durable resume cursor', () => {
  const connectSource = sourceBetween(
    dashboard,
    'function connectPdCliStream(winId, slug, entry)',
    '// ── CLI Session Sub-Tab Bar',
  );
  const openPtyAt = connectSource.indexOf('_pdCliConnectPtyWs(winId, slug, entry)');

  assert.ok(openPtyAt >= 0, 'live sessions must attach the resumable PTY transport');
  assert.match(connectSource, /_pdCliOpenLogStream\(winId, slug, entry/);
  assert.match(connectSource, /logQuery\.set\('offset', String\(entry\._logTailOffset\)\)/);
});

test('PTY socket data is not double-rendered alongside the durable log tail', () => {
  const ptySource = sourceBetween(
    dashboard,
    'function _pdCliConnectPtyWs(winId, slug, entry)',
    'function _pdCliRecoverActiveEntries()',
  );

  assert.match(ptySource, /_pdCliCloseLogStream\(entry\)/);
  assert.ok(
    ptySource.indexOf('_pdCliCloseLogStream(entry)') < ptySource.indexOf('new WebSocket'),
    'the durable paint source must release before constructing the PTY socket',
  );
  assert.match(ptySource, /_pdCliWriteRawTerminal\(entry, msg\.data/);
  assert.match(ptySource, /entry\._logTailOffset\s*=\s*Math\.max/);
  assert.match(ptySource, /entry\._ptyWsInputDisposable\s*=\s*entry\.term\.onData/);
});

test('process inventory failure resumes the last known durable session', () => {
  const connectSource = sourceBetween(
    dashboard,
    'function connectPdCliStream(winId, slug, entry)',
    '// ── CLI Session Sub-Tab Bar',
  );
  assert.match(connectSource, /_pdCliTryTailKnownSessionLog\(winId, slug, entry, tabState\)/);
  assert.match(dashboard, /_pdCliReadLastSessionId\(winId\)/);
});

test('agent log stream uses asynchronous offset reads and emits durable checkpoints', () => {
  assert.match(agentRoute, /from 'node:fs\/promises'/);
  assert.match(agentRoute, /await openFile\(logPath, 'r'\)/);
  assert.match(agentRoute, /await handle\.read\(readBuf, 0, readBuf\.length, fileOffset\)/);
  assert.match(agentRoute, /req\.query\.offset/);
  assert.match(agentRoute, /type: 'log-offset'/);
});
