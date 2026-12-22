import { readFile } from 'node:fs/promises';
import { isFileWatcherException } from '../../src/process-error-policy.js';

const handleUncaughtException = err => {
  if (isFileWatcherException(err)) return;
  process.removeListener('uncaughtException', handleUncaughtException);
  throw err;
};
process.on('uncaughtException', handleUncaughtException);

const config = JSON.parse(await readFile(process.env.ORBIT_APPROVE_AUDIT_CONFIG, 'utf8'));
const queue = await import('../../src/queue.js');
const { createFileLock, releaseFileLockById } = await import('../../src/file-locks.js');
const { createApp, startServer } = await import('../../src/server.js');

await queue.initQueue();
const app = await createApp(config);

app.post('/api/approve-audit/preflight/:id', (req, res) => {
  queue.setPreflight(Number(req.params.id), req.body || {});
  res.json({ ok: true });
});
app.post('/api/approve-audit/lock', (req, res) => {
  try {
    res.json({ ok: true, lock: createFileLock(req.body || {}) });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});
app.delete('/api/approve-audit/lock/:id', (req, res) => {
  res.json({ ok: true, released: releaseFileLockById(req.params.id) });
});
app.get('/api/approve-audit/process/:id', (req, res) => {
  const row = queue.getById(Number(req.params.id));
  let metadata = {};
  try { metadata = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : (row?.metadata || {}); } catch {}
  const sessionId = row?.owner_session_id || metadata.launchSessionId || null;
  const live = sessionId ? app._getAgentSession?.(sessionId) : null;
  res.json({
    ok: true,
    row,
    registration: live ? {
      sessionId,
      queueRowId: live.queueRowId,
      pid: live.pid,
      exitCode: live.exitCode,
      source: live.source,
    } : null,
  });
});
app.post('/api/approve-audit/block-event-loop', (req, res) => {
  const durationMs = Math.max(1, Math.min(750, Number(req.body?.durationMs || 100)));
  const end = performance.now() + durationMs;
  while (performance.now() < end) { /* deterministic isolated fault */ }
  res.json({ ok: true, durationMs });
});

const server = await startServer(app, 0);
process.stdout.write(`APPROVE_AUDIT_READY ${server.address().port}\n`);

const stop = () => {
  try { app._verifiedRunnerCleanup?.('approve-audit-stop'); } catch {}
  server.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

