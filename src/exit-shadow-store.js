import { existsSync } from 'node:fs';
import { openNativeDatabase } from './db-driver.js';
import { isQueueTerminalStatus } from './queue-terminal-status.js';

export const shadowPath = path => path + '.exit-shadow.db';

// Arrival order can differ across broker and server. Receipt and ack are a set
// of facts. Preserve the first settlement and expose every conflicting outcome.
export function reduceExitEvents(events) {
  const kinds = new Set(events.map(event => event.kind));
  const statuses = [...new Set(events.filter(event => event.kind === 'settle').map(event => event.status))];
  const received = kinds.has('receipt') || kinds.has('synthetic');
  const acknowledged = kinds.has('ack');
  const issues = [];
  if (kinds.has('ack-refused')) issues.push('ack-refused-without-receipt');
  if (acknowledged && !received) issues.push('ack-without-receipt');
  if (statuses.length && !received) issues.push('settle-without-receipt');
  if (kinds.has('released') && received && !kinds.has('synthetic') && !acknowledged) issues.push('release-without-ack');
  if (statuses.length > 1) issues.push('conflicting-settlements');
  if (kinds.has('released') && !statuses.length) issues.push('release-without-settlement');
  return { received, acknowledged, released: kinds.has('released'), terminal: statuses[0] ?? null, statuses, issues };
}

function compare(log, queue, rowId, attempt) {
  const events = log.prepare('SELECT event_id, kind, status, observed_ms, exit_code, signal FROM exit_events WHERE row_id=? AND attempt=? ORDER BY id').all(rowId, attempt);
  const state = reduceExitEvents(events);
  const row = queue.prepare('SELECT launch_attempt_id, status FROM prompts WHERE id=?').get(rowId);
  const current = row?.launch_attempt_id === attempt;
  if (current && (state.terminal || isQueueTerminalStatus(row.status)) && state.terminal !== row.status) {
    state.issues.push('terminal-status-mismatch');
  }
  return { rowId, attempt, events, state, current, actual: current ? row.status : null };
}

export function appendExitObservation(queuePath, { rowId, attempt, eventId, kind, status, observedMs = Date.now(), exitCode = null, signal = null }) {
  const db = openNativeDatabase(shadowPath(queuePath));
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS exit_events (
      id INTEGER PRIMARY KEY, row_id INTEGER NOT NULL, attempt TEXT NOT NULL, event_id TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, observed_ms INTEGER NOT NULL, exit_code INTEGER, signal TEXT,
      UNIQUE(row_id, attempt, event_id, kind, status))`);
    db.transaction(() => {
      db.prepare('INSERT INTO exit_events(row_id, attempt, event_id, kind, status, observed_ms, exit_code, signal) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .run(rowId, attempt, eventId, kind, status, observedMs, exitCode, signal);
      // Retained tail, including sparse/idle installations. No pruning timer.
      db.exec('DELETE FROM exit_events WHERE id <= (SELECT max(id) - 5000 FROM exit_events)');
    })();
    const queue = openNativeDatabase(queuePath, { readonly: true });
    try {
      const comparison = compare(db, queue, rowId, attempt);
      if (comparison.state.issues.length) console.warn('[exit-shadow] disagreement', JSON.stringify(comparison));
    } finally { queue.close(); }
  } finally { db.close(); }
}

export function readExitComparisons(queue, rowId = null, options = {}) {
  const path = shadowPath(queue.name);
  if (!existsSync(path)) return [];
  const db = openNativeDatabase(path, { readonly: true, ...options });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='exit_events'").get()) return [];
    return db.transaction(() => {
      const groups = rowId == null
        ? db.prepare('SELECT row_id, attempt FROM exit_events GROUP BY row_id, attempt ORDER BY max(id) DESC LIMIT 100').all()
        : db.prepare('SELECT row_id, attempt FROM exit_events WHERE row_id=? GROUP BY row_id, attempt ORDER BY max(id) DESC').all(rowId);
      return groups.map(group => compare(db, queue, group.row_id, group.attempt));
    })();
  } finally { db.close(); }
}

export function mountExitShadowDiagnostic(app, authorize, getDb) {
  app.get('/api/diagnostics/exit-shadow', authorize, (req, res) => {
    const rowId = req.query.rowId === undefined ? null : Number(req.query.rowId);
    if (rowId !== null && (!Number.isSafeInteger(rowId) || rowId <= 0)) {
      return res.status(400).json({ error: 'Invalid rowId' });
    }
    try {
      res.json({ comparisons: readExitComparisons(getDb(), rowId, { timeout: 0 }) });
    } catch (error) {
      res.status(503).json({ error: 'Exit shadow comparison unavailable', code: error.code || 'read-error' });
    }
  });
}
