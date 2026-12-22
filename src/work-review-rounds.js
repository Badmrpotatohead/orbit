// Work board review helpers.
//
// #8466 built review as linked "Review round" and "Fix review findings" queue
// prompts. #8479 replaced that design: a per-prompt toggle starts one read-only
// agent review when the prompt finishes (src/agent-review.js), with no queue
// row, prompt number or approval. Nothing here creates queue rows. The #8466
// tables stay (additive-only rule: never drop them) and are no longer written;
// the verdict parser and the history quoting are kept for the new reviewer.

export const DEFAULT_REVIEW_ROUND_CAP = 2;
export const MAX_REVIEW_ROUND_CAP = 5;
const FINDINGS_MAX_BYTES = 8192;
const HISTORY_MAX_BYTES = 24000;
const migrated = new WeakSet();

export function ensureWorkReviewSchema(db) {
  if (migrated.has(db)) return;
  // Additive only: the #8466 tables are kept exactly as they were created so
  // existing installs keep their rows. No code path inserts into them any more.
  db.exec(`CREATE TABLE IF NOT EXISTS work_review_settings (
    project TEXT PRIMARY KEY, template TEXT NOT NULL DEFAULT '',
    round_cap INTEGER NOT NULL DEFAULT ${DEFAULT_REVIEW_ROUND_CAP} CHECK(round_cap BETWEEN 1 AND ${MAX_REVIEW_ROUND_CAP}),
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS work_review_rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, card_key TEXT NOT NULL,
    round INTEGER NOT NULL CHECK(round >= 1), kind TEXT NOT NULL CHECK(kind IN ('review','fix')),
    base_queue_id INTEGER NOT NULL, source_queue_id INTEGER NOT NULL, queue_row_id INTEGER,
    claim_owner TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(card_key, round, kind)
  );
  CREATE INDEX IF NOT EXISTS work_review_rounds_project ON work_review_rounds(project, card_key);`);
  migrated.add(db);
}

function json(value) { try { return typeof value === 'string' ? JSON.parse(value) || {} : value || {}; } catch { return {}; } }

export function rowComplexity(row) {
  const metadata = json(row?.metadata);
  const value = row?.complexity || row?.complexity_level || metadata.complexity
    || /^complexity:\s*(\w+)/mi.exec(String(row?.content || '').split('\n').slice(0, 10).join('\n'))?.[1];
  return value ? String(value).toLowerCase() : null;
}

export function cardKeyForRow(db, row) {
  const root = Number(row.root_queue_row_id || row.id);
  const saved = db.prepare('SELECT id FROM work_cards WHERE project = ? AND prompt_id IN (?, ?)').get(row.project, root, row.id);
  return saved ? `card:${saved.id}` : `prompt:${root}`;
}

/** A #8466 per-project template, read only as a fallback project override. */
export function readLegacyReviewTemplate(db, project) {
  try {
    ensureWorkReviewSchema(db);
    return String(db.prepare('SELECT template FROM work_review_settings WHERE project = ?').get(project)?.template || '').trim();
  } catch { return ''; }
}

/** The full delivered report of a row; summaries are too lossy to review from. */
export function reviewReportText(row) {
  return String(json(row?.metadata).deliveredRunReport?.text || row?.completion_original_report || '');
}

/** Parse only the REVIEW_VERDICT line. Missing, repeated or unknown lines are malformed. */
export function parseReviewVerdict(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const at = lines.map((line, index) => /^\s*REVIEW_VERDICT\s*:/.test(line) ? index : -1).filter(index => index >= 0);
  if (at.length !== 1) return { verdict: null, findings: '', reason: at.length ? 'repeated_verdict_line' : 'missing_verdict_line' };
  const value = /^\s*REVIEW_VERDICT\s*:\s*(\S+)\s*$/.exec(lines[at[0]])?.[1]?.toLowerCase();
  if (!['green', 'findings'].includes(value)) return { verdict: null, findings: '', reason: 'unknown_verdict' };
  const findings = Buffer.from(lines.slice(at[0] + 1).join('\n').trim(), 'utf8').subarray(0, FINDINGS_MAX_BYTES).toString('utf8');
  if (value === 'findings' && !findings) return { verdict: null, findings: '', reason: 'findings_missing' };
  return { verdict: value, findings: value === 'findings' ? findings : '', reason: null };
}

/**
 * Quote earlier-run text for a reviewer. Every line is quoted, so nothing in it
 * can act as a routing tag, a verdict line or an instruction.
 */
export function quoteHistory(text, maxBytes = HISTORY_MAX_BYTES) {
  let value = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!value) return '> (none recorded)';
  if (Buffer.byteLength(value, 'utf8') > maxBytes) value = `${Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8')}\n[truncated by Orbit]`;
  return value.split('\n').map(line => `> ${line}`).join('\n');
}

export function readRow(db, id) {
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id));
  if (row) return row;
  const archive = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompts_archive'").get();
  return archive ? db.prepare('SELECT * FROM prompts_archive WHERE id = ?').get(Number(id)) || null : null;
}
