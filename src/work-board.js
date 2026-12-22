import { UNQUEUEABLE_PROMPT_STATUSES } from './queue-unqueue-policy.js';
import pipelineActionPolicy from './modules/pipeline-action-policy.cjs';
import { randomUUID } from 'node:crypto';
import workLifecycle from './work-lifecycle.cjs';
import { PLUGIN_QUEUE_PHASES } from './plugins/plugin-queue-phase.js';
import { scanForSecrets } from './apollo/secret-scan.js';
import { ensureWorkReviewSchema, rowComplexity, cardKeyForRow } from './work-review-rounds.js';
import { ensureAgentReviewSchema, publicReview } from './agent-review.js';

export const WORK_COLUMNS = workLifecycle.COLUMNS;
const migrated = new WeakSet();
const loggedUnknownStatuses = new Set();
export function ensureWorkBoardSchema(db) {
  if (migrated.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS work_cards (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('issue','tech_debt','deferred','idea')),
    source_run_id INTEGER, source TEXT NOT NULL, prompt_id INTEGER UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS work_cards_project ON work_cards(project, created_at);
  CREATE TABLE IF NOT EXISTS work_card_comments (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, card_key TEXT NOT NULL, body TEXT NOT NULL,
    author TEXT NOT NULL, source_run_id INTEGER, queue_row_id INTEGER,
    decision TEXT CHECK(decision IS NULL OR decision = 'accepted'), event_key TEXT UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS work_comments_card ON work_card_comments(project, card_key, created_at);`);
  db.exec(`CREATE TABLE IF NOT EXISTS work_board_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL
  );`);
  // #8483 — the brainstorm a card came from. Additive and nullable: every
  // existing card keeps its row unchanged with NULL here.
  if (!db.prepare('PRAGMA table_info(work_cards)').all().some(column => column.name === 'source_brainstorm_id')) {
    db.exec('ALTER TABLE work_cards ADD COLUMN source_brainstorm_id TEXT');
  }
  db.prepare('INSERT OR IGNORE INTO work_board_settings(key, value, set_at) VALUES(?, ?, ?)')
    .run('acceptance_since', new Date().toISOString(), new Date().toISOString());
  ensureWorkReviewSchema(db);
  ensureAgentReviewSchema(db);
  migrated.add(db);
}

function utcTimestamp(value) {
  if (value == null || String(value).trim() === '') return null;
  let text = String(value).trim();
  // Queue timestamps without an explicit zone are persisted SQLite UTC values.
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(text)) text = text.replace(' ', 'T');
  if (!/(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(text)) text += 'Z';
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function json(value) { try { return typeof value === 'string' ? JSON.parse(value) || {} : value || {}; } catch { return {}; } }
export function workCardProjection(row, resolveVerdict = row => row.verdict, accepted = false) {
  const phase = Object.hasOwn(PLUGIN_QUEUE_PHASES, row.status) ? PLUGIN_QUEUE_PHASES[row.status] : null;
  if (!phase) {
    const status = String(row.status ?? '');
    if (!loggedUnknownStatuses.has(status)) {
      loggedUnknownStatuses.add(status);
      console.warn(`[work-board] Unknown queue status: ${status}`);
    }
    return { column: 'In development', lifecycle: 'failed', event: 'finished', badge: 'Problem', hidden: false,
      unknownStatusMessage: `Unknown status: ${status}` };
  }
  return workLifecycle.mapWorkLifecycle({ ...row, phase, verdict: resolveVerdict(row) }, { complexity: rowComplexity(row), accepted });
}

function checkedText(value, maxBytes, name, scan) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${name} is required and must be at most ${maxBytes} bytes.`);
  const result = scan(value);
  if (result.found || result.scanned === false) throw new Error('Secret-shaped text cannot be saved on a work card.');
  return value.trim();
}

export class WorkBoardStore {
  constructor(db, { resolveVerdict, scan = scanForSecrets } = {}) {
    this.db = db;
    this.resolveVerdict = resolveVerdict;
    this.scan = scan;
    ensureWorkBoardSchema(db);
  }
  // #8483 — `brainstormId` marks cards a brainstorm commit adds: their source is
  // 'brainstorm' and source_brainstorm_id names the draft. They land in Backlog,
  // linked to no prompt, like every other added card.
  add(project, items, { runId = null, author = 'user', brainstormId = null } = {}) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 5) throw new Error('Add one to five cards.');
    const cards = items.map(item => {
      if (typeof item.title !== 'string' || item.title.length > 160) throw new Error('Title must be at most 160 characters.');
      const title = checkedText(item.title, 640, 'Title', this.scan);
      const body = checkedText(item.body, 8192, 'Body', this.scan);
      if (!['issue', 'tech_debt', 'deferred', 'idea'].includes(item.kind)) throw new Error('Invalid card kind.');
      return { id: randomUUID(), project, title, body, kind: item.kind };
    });
    const source = brainstormId ? 'brainstorm' : author;
    const insert = this.db.prepare('INSERT INTO work_cards(id,project,title,body,kind,source_run_id,source,source_brainstorm_id) VALUES(?,?,?,?,?,?,?,?)');
    this.db.transaction(() => { for (const card of cards) insert.run(card.id, project, card.title, card.body, card.kind, runId, source, brainstormId ? String(brainstormId) : null); })();
    return cards;
  }
  /** Working titles of the brainstorms these cards came from (#8483). */
  brainstormTitles(cards) {
    const ids = [...new Set(cards.map(card => card.source_brainstorm_id).filter(Boolean))];
    if (!ids.length || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='brainstorms'").get()) return new Map();
    const lookup = this.db.prepare('SELECT working_title FROM brainstorms WHERE id = ?');
    return new Map(ids.map(id => [id, lookup.get(id)?.working_title || null]));
  }
  rows(project) {
    const live = this.db.prepare("SELECT * FROM prompts WHERE project = ? AND COALESCE(entry_type,'prompt') = 'prompt' ORDER BY id DESC").all(project);
    const archiveExists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompts_archive'").get();
    const archive = archiveExists ? this.db.prepare("SELECT * FROM prompts_archive WHERE project = ? AND COALESCE(entry_type,'prompt') = 'prompt' ORDER BY id DESC").all(project) : [];
    return [...new Map([...live, ...archive].map(row => [row.id, row])).values()];
  }
  list(project, { showHidden = false, limit = 100, key = null, openOnly = false } = {}) {
    const rows = this.rows(project);
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    const saved = this.db.prepare('SELECT * FROM work_cards WHERE project = ? ORDER BY created_at DESC, id DESC').all(project);
    const comments = this.db.prepare('SELECT * FROM work_card_comments WHERE project = ? ORDER BY created_at, rowid').all(project);
    const linked = new Map(saved.filter(card => card.prompt_id).map(card => [Number(card.prompt_id), card]));
    // #8479 — one agent review record per finished attempt; never a queue row.
    const reviews = new Map(this.db.prepare('SELECT * FROM agent_reviews WHERE project = ? ORDER BY id').all(project).map(r => [Number(r.queue_row_id), r]));
    const acceptanceSince = this.db.prepare("SELECT value FROM work_board_settings WHERE key = 'acceptance_since'").get()?.value;
    const acceptanceSinceMs = utcTimestamp(acceptanceSince);
    const seen = new Set();
    const brainstormTitles = this.brainstormTitles(saved);
    const cards = saved.filter(card => !card.prompt_id).map(card => ({ ...card, key: `card:${card.id}`, ...(card.source_brainstorm_id ? { brainstormTitle: brainstormTitles.get(card.source_brainstorm_id) || 'Untitled brainstorm' } : {}), ...workLifecycle.mapWorkLifecycle(null), comments: comments.filter(c => c.card_key === `card:${card.id}`), history: [], artifacts: [] }));
    for (const start of rows) {
      let head = start;
      const chainSeen = new Set();
      while (head.replaced_by_queue_id) {
        if (chainSeen.has(Number(head.id))) throw new Error('Retry lineage contains a cycle.');
        chainSeen.add(Number(head.id));
        const next = byId.get(Number(head.replaced_by_queue_id));
        if (!next) break;
        head = next;
      }
      if (seen.has(Number(head.id))) continue;
      seen.add(Number(head.id));
      const history = [head];
      let prior = head;
      const walked = new Set([Number(head.id)]);
      while (prior.retry_of_queue_id) {
        prior = byId.get(Number(prior.retry_of_queue_id));
        if (!prior || walked.has(Number(prior.id))) break;
        walked.add(Number(prior.id)); history.unshift(prior);
      }
      const original = history[0];
      const backing = history.map(row => linked.get(Number(row.id))).find(Boolean);
      const key = backing ? `card:${backing.id}` : `prompt:${original.root_queue_row_id || original.id}`;
      const cardComments = comments.filter(c => c.card_key === key);
      const commentAccepted = cardComments.some(c => c.decision === 'accepted' && Number(c.queue_row_id) === Number(head.id));
      const phase = PLUGIN_QUEUE_PHASES[head.status];
      const finishTime = head.completed_at || head.cleared_at || head.updated_at;
      const finishTimeMs = utcTimestamp(finishTime);
      const beforeBoard = phase === 'terminal' && acceptanceSinceMs !== null && finishTimeMs !== null && finishTimeMs < acceptanceSinceMs;
      const unqueueReturn = Boolean(json(head.metadata).unqueueReturn);
      const baseProjection = unqueueReturn ? workLifecycle.mapWorkLifecycle(null) : workCardProjection(head, this.resolveVerdict, commentAccepted);
      const acceptedBeforeBoard = beforeBoard && ['completed', 'partial'].includes(baseProjection.lifecycle);
      const accepted = commentAccepted || acceptedBeforeBoard;
      let projection = unqueueReturn ? baseProjection : accepted === commentAccepted
        ? baseProjection : workCardProjection(head, this.resolveVerdict, accepted);
      if (beforeBoard && (head.status === 'cleared_error' || baseProjection.lifecycle === 'failed')) {
        projection = { ...projection, hidden: true };
      }
      // The latest attempt's review steers the column; earlier attempts'
      // reviews stay in the history.
      const headReview = unqueueReturn ? null : reviews.get(Number(head.id)) || null;
      if (headReview) projection = workLifecycle.mapAgentReview(projection, headReview, { accepted, complexity: rowComplexity(head) });
      const cardReviews = history.map(row => reviews.get(Number(row.id))).filter(Boolean);
      // Historical events come from append-only queue evidence. Deterministic
      // IDs materialize each once, without a timer or a second lifecycle state.
      const systemComments = history.flatMap(row => this.lifecycleComments(project, key, row));
      cards.push({ key, id: backing?.id || null, project, title: projection.unknownStatusMessage || backing?.title || String(head.content || '').split('\n')[0], body: head.content,
        kind: backing?.kind || 'issue', headQueueId: head.id, promptNumber: head.prompt_number, status: head.status,
        acceptedBeforeBoard,
        created_at: head.created_at, ...projection, canUnqueue: UNQUEUEABLE_PROMPT_STATUSES.has(head.status), canApprove: pipelineActionPolicy.evaluatePipelineAction('approve', head).allowed, comments: [...cardComments, ...systemComments].filter((c, i, all) => all.findIndex(v => v.id === c.id) === i).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
        agentReviews: cardReviews.map(review => ({ ...publicReview(review), reportUrl: `/boards/work/${encodeURIComponent(project)}/reviews/${review.id}/report` })),
        history: history.map(row => Object.fromEntries(['id','prompt_number','status','verdict','content','report_summary','review_text','created_at','started_at','completed_at','retry_of_queue_id','replaced_by_queue_id'].map(field => [field, row[field] ?? null]))), artifacts: history.flatMap(row => [
          json(row.metadata).reportDelivery?.path ? { label: 'Completion report', path: json(row.metadata).reportDelivery.path } : null,
          json(row.metadata).deliveredRunReport?.text ? { label: 'Full completion report', text: json(row.metadata).deliveredRunReport.text } : null,
          row.commit_verified_hash ? { label: 'Commit', value: row.commit_verified_hash } : null,
          row.review_text ? { label: 'Review', text: row.review_text } : null,
          row.report_summary ? { label: 'Completion report', text: row.report_summary } : null,
        ].filter(Boolean)) });
    }
    // Launchpad drafts reuse their original prompt identity and queue route.
    const hasDrafts = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='unqueued_prompt_drafts'").get();
    if (hasDrafts) {
      const drafts = this.db.prepare('SELECT * FROM unqueued_prompt_drafts WHERE project = ?').all(project);
      for (const draft of drafts) {
        if (draft.deleted_at || draft.sent_at || draft.status && draft.status !== 'active') continue;
        const existing = cards.find(card => Number(card.headQueueId) === Number(draft.unqueued_from_row_id));
        if (existing) { Object.assign(existing, workLifecycle.mapWorkLifecycle(null), { draft }); continue; }
        cards.push({ key: `draft:${draft.id}`, project, title: String(draft.content || '').split('\n')[0], body: draft.content, draft,
          created_at: draft.created_at, ...workLifecycle.mapWorkLifecycle(null), comments: [], history: [], artifacts: [] });
      }
    }
    const matching = cards.filter(card => (showHidden || !card.hidden) && (!key || card.key === key) && (!openOnly || card.column !== 'Done')).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return matching.slice(0, key ? 1 : limit === null ? matching.length : Math.min(200, Math.max(1, Number(limit) || 100)));
  }
  lifecycleComments(project, key, row) {
    const mapped = workCardProjection(row, this.resolveVerdict);
    const events = [['queued', row.created_at], ['started', row.started_at], [mapped.event, row.completed_at || row.updated_at], ...(mapped.reviewEvent ? [[mapped.reviewEvent, row.updated_at]] : [])];
    return events.filter(([, at]) => at).map(([event, at]) => {
      const eventKey = `${project}:${key}:${row.id}:${event}`;
      return { id: eventKey, project, card_key: key, body: `${event} · #${row.prompt_number || row.id}${event === 'finished' ? ` · ${mapped.lifecycle}` : ''}`, author: 'Orbit', queue_row_id: row.id, event_key: eventKey, created_at: at };
    });
  }
  recordLifecycle(row) {
    const key = cardKeyForRow(this.db, row);
    const comments = this.lifecycleComments(row.project, key, row);
    for (const comment of comments) {
      this.db.prepare(`INSERT OR IGNORE INTO work_card_comments(id,project,card_key,body,author,queue_row_id,event_key,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(comment.id, row.project, key, comment.body, 'Orbit', row.id, comment.event_key, comment.created_at);
    }
  }
  get(project, key) {
    const card = this.list(project, { showHidden: true, key }).find(card => card.key === key);
    if (!card) throw new Error('Card not found in this project.');
    return card;
  }
  comment(project, key, body, { runId = null, author = 'user', queueRowId = null, decision = null, eventKey = null } = {}) {
    this.get(project, key);
    const text = checkedText(body, 8192, 'Comment', this.scan);
    const id = randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO work_card_comments(id,project,card_key,body,author,source_run_id,queue_row_id,decision,event_key) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, project, key, text, author, runId, queueRowId, decision, eventKey);
    return { id };
  }
  accept(project, key) {
    const card = this.get(project, key);
    if (card.column !== WORK_COLUMNS[5]) throw new Error('Only work ready for human review can be accepted.');
    return this.comment(project, key, 'Accepted by the user.', { queueRowId: card.headQueueId, decision: 'accepted' });
  }
  link(project, id, promptId) {
    const result = this.db.prepare('UPDATE work_cards SET prompt_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND project = ? AND prompt_id IS NULL').run(promptId, id, project);
    if (result.changes !== 1) throw new Error('Backlog card has already been queued.');
  }
}
