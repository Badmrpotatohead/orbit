// Public Discord build-notes digest (#5383). Canonical verdicts, never raw status.
import { getDb as getQueueDb } from './queue.js';
import { SURFACE_DISCORD_DIGEST, dailyScorecard } from './agent-scorecard/surfaces.js';
import { recordSurfaceEvent } from './agent-scorecard/usage-sender.js';

const SETTINGS_KEY = 'build_notes_digest';

export function ensureDigestState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS orbit_digest_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
}

export function getDigestSettings(db) {
  ensureDigestState(db);
  const row = db.prepare('SELECT value FROM orbit_digest_state WHERE key = ?').get(SETTINGS_KEY);
  try { return { cadence: 'off', localTime: '09:00', ...(row ? JSON.parse(row.value) : {}) }; }
  catch { return { cadence: 'off', localTime: '09:00' }; }
}

export function saveDigestSettings(db, settings) {
  const next = { cadence: ['daily', 'weekly', 'off'].includes(settings?.cadence) ? settings.cadence : 'off', localTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(settings?.localTime || '') ? settings.localTime : '09:00' };
  db.prepare('INSERT OR REPLACE INTO orbit_digest_state (key, value) VALUES (?, ?)').run(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function watermark(db) { return db.prepare("SELECT value FROM orbit_digest_state WHERE key = 'build_notes_watermark'").get()?.value || '1970-01-01T00:00:00.000Z'; }
function description(row) {
  const first = String(row.content || '').split(/\r?\n/).find((line) => /prompt\s*#\d+/i.test(line)) || '';
  return (first.replace(/^.*?—\s*/, '').replace(/^.*?-\s*/, '').trim() || 'Product improvements').slice(0, 180);
}
export function collectShippedBuildNotes(pluginDb, queueDb = getQueueDb()) {
  ensureDigestState(pluginDb);
  const since = watermark(pluginDb);
  // verdict_written_at catches a row resolved shipped after an earlier raw failure.
  const rows = queueDb.prepare(`SELECT id, project, prompt_number, content, verdict_written_at, completed_at
    FROM prompts WHERE lower(verdict) = 'shipped' AND COALESCE(verdict_written_at, completed_at, updated_at) > ?
    ORDER BY COALESCE(verdict_written_at, completed_at, updated_at), id`).all(since);
  return { watermark: since, rows: rows.map((r) => ({ ...r, description: description(r) })) };
}
export function advanceDigestWatermark(pluginDb, rows) {
  if (!rows?.length) return null;
  const value = rows.reduce((latest, row) => (String(row.verdict_written_at || row.completed_at || '') > latest ? String(row.verdict_written_at || row.completed_at) : latest), '');
  if (value) pluginDb.prepare("INSERT OR REPLACE INTO orbit_digest_state (key, value) VALUES ('build_notes_watermark', ?)").run(value);
  return value;
}
// #8590 — the scorecard line and the week's worst tool. Each is absent unless
// its numbers clear the 5-run floor (agent-scorecard/surfaces.js); no model call.
export function digestScorecardLines(queueDb = getQueueDb()) {
  try { return dailyScorecard(queueDb).lines; } catch { return []; }
}
export function recordDigestScorecardShown(lines) {
  if (lines?.length) recordSurfaceEvent(SURFACE_DISCORD_DIGEST, 'shown');
}
// A plain list of shipped prompt subjects. No model call writes or rewrites it (#8579).
// `extraLines` are the scorecard lines (#8590); they ride on a digest that already
// has notes and never make an empty digest worth posting.
export function formatBuildNotes(rows, extraLines = []) {
  if (!rows?.length) return null;
  return ['🛠️ **Build notes**', ...rows.map((row) => `• ${row.description}${row.prompt_number ? ` (#${row.prompt_number})` : ''}`), ...(extraLines || [])].join('\n').slice(0, 1900);
}
