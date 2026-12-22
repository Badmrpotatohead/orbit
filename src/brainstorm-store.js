// Brainstorm drafts (#8480 B1, #8483 B2; spec context/specs/spec-brainstorm-mode.md).
//
// A brainstorm is a planning conversation in an ordinary agent session. Its
// durable output is this draft: a brief, up to twelve starter cards and the
// proposed project identity. Nothing here creates a project, writes a project
// folder or adds Work board cards — the approved commit in
// src/brainstorm-commit.js does, and it records each step here.
//
// The table is additive and created in the work-board schema-ensure style. The
// CHECK has allowed every status since B1, so B2 never rebuilds the table.
// Discard never deletes, and a committed draft's row is kept.
//
// steps_json holds the commit's state (B1 stored `[]`, read as empty):
//   approval  the card that is up or was approved: its attempt id, the draft
//             hash it was raised for, its kind (commit | finish), the step keys
//             it lists, the plan it showed, its request id and approvedAt.
//   steps     one entry per finished step (project, brief, cards-1…), with what
//             it produced: the slug and folder, the brief's path and commit,
//             the IDs of the cards added.
//   failure   the step that failed and its reason, while the draft waits for Finish.
//   outcome   the last result the session has not been told yet (denied, refused,
//             committed, …), handed back once by orbit_brainstorm_commit.
import { createHash, randomUUID } from 'node:crypto';
import { scanForSecrets } from './apollo/secret-scan.js';
import { assertSafeProjectIdentity } from './project-identity-check.js';

export const BRAINSTORM_CARD_KINDS = Object.freeze(['issue', 'tech_debt', 'deferred', 'idea']);
export const BRAINSTORM_LIMITS = Object.freeze({ briefBytes: 16384, maxCards: 12, titleChars: 160, bodyBytes: 8192, workingTitleChars: 120, projectNameChars: 80, projectSlugChars: 40 });
export const BRAINSTORM_FRONT_DOORS = Object.freeze(['agent_session']);
// The draft is locked while its approval card is up and while the commit runs.
export const BRAINSTORM_LOCKED_REASON = 'This draft is waiting for your approval on the Orbit dashboard, so it cannot be changed, resumed or discarded until the card is approved or denied.';
export const BRAINSTORM_COMMITTED_REASON = 'This draft has already been turned into a project, so it cannot be changed, resumed or discarded.';

const migrated = new WeakSet();
export function ensureBrainstormSchema(db) {
  if (migrated.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS brainstorms (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','awaiting_approval','committed','abandoned','discarded')),
    working_title TEXT,
    draft_json TEXT NOT NULL DEFAULT '{"brief":"","cards":[]}',
    steps_json TEXT NOT NULL DEFAULT '[]',
    project_slug TEXT,
    front_door TEXT NOT NULL DEFAULT 'agent_session',
    model TEXT,
    agent_session_id TEXT,
    workspace_root TEXT,
    agent_id TEXT,
    session_token_hash TEXT,
    saved_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS brainstorms_status ON brainstorms(status, updated_at);
  CREATE UNIQUE INDEX IF NOT EXISTS brainstorms_session_token ON brainstorms(session_token_hash) WHERE session_token_hash IS NOT NULL;`);
  migrated.add(db);
}

export function hashBrainstormToken(token) {
  return createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

function parse(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** The draft's contents as the approval card shows them: brief, cards and project. */
export function brainstormDraftContents(draftJson) {
  const draft = typeof draftJson === 'string' ? parse(draftJson, {}) : (draftJson || {});
  return {
    brief: typeof draft.brief === 'string' ? draft.brief : '',
    cards: Array.isArray(draft.cards) ? draft.cards : [],
    project: draft.project && typeof draft.project === 'object' ? { name: draft.project.name, slug: draft.project.slug } : null,
  };
}

/** The hash recorded on the draft when its card is raised and re-checked on approval. */
export function brainstormDraftHash(draftJson) {
  return createHash('sha256').update(stableJson(brainstormDraftContents(draftJson)), 'utf8').digest('hex');
}

/** The commit state in steps_json. B1 rows hold `[]`, which reads as an empty state. */
export function brainstormCommitState(stepsJson) {
  const raw = parse(stepsJson, null);
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    approval: state.approval && typeof state.approval === 'object' ? state.approval : null,
    steps: state.steps && typeof state.steps === 'object' && !Array.isArray(state.steps) ? state.steps : {},
    failure: state.failure && typeof state.failure === 'object' ? state.failure : null,
    outcome: state.outcome && typeof state.outcome === 'object' ? state.outcome : null,
  };
}

function scanned(value, label, scan) {
  const result = scan(value);
  if (result.found || result.scanned === false) throw new Error(`${label} looks like it contains a secret (a password, key or token), so it was not saved.`);
}

/** Validate the optional proposed project identity. Throws a plain-language Error. */
export function validateBrainstormProject(project, { scan = scanForSecrets } = {}) {
  if (project == null) return null;
  if (typeof project !== 'object' || Array.isArray(project)) throw new Error('project must be an object with name and slug.');
  const name = typeof project.name === 'string' ? project.name.trim() : '';
  if (!name) throw new Error('project.name is required: the project\'s display name.');
  if (name.length > BRAINSTORM_LIMITS.projectNameChars) throw new Error(`project.name must be at most ${BRAINSTORM_LIMITS.projectNameChars} characters.`);
  const slug = typeof project.slug === 'string' ? project.slug.trim() : '';
  if (!slug) throw new Error('project.slug is required: the project ID, in lower-case letters, digits and hyphens.');
  if (slug.length > BRAINSTORM_LIMITS.projectSlugChars) throw new Error(`project.slug must be at most ${BRAINSTORM_LIMITS.projectSlugChars} characters.`);
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error('project.slug may use only lower-case letters, digits and hyphens.');
  try { assertSafeProjectIdentity(slug, name); }
  catch (error) { throw new Error(`The project name or ID is not allowed: ${error.message}`); }
  scanned(name, 'The project name', scan);
  return { name, slug };
}

/** Validate one save. Throws a plain-language Error; returns the normalised draft. */
export function validateBrainstormDraft({ brief, cards, project } = {}, { scan = scanForSecrets } = {}) {
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('brief is required: the brief as markdown text.');
  if (Buffer.byteLength(brief, 'utf8') > BRAINSTORM_LIMITS.briefBytes) throw new Error(`The brief must be at most ${BRAINSTORM_LIMITS.briefBytes} bytes (16 KB).`);
  scanned(brief, 'The brief', scan);
  if (!Array.isArray(cards)) throw new Error('cards is required: an array of 0 to 12 cards (send [] before you have any).');
  if (cards.length > BRAINSTORM_LIMITS.maxCards) throw new Error(`A draft holds at most ${BRAINSTORM_LIMITS.maxCards} cards.`);
  const normalized = cards.map((card, index) => {
    const n = index + 1;
    if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error(`Card ${n} must be an object with title, body and kind.`);
    const title = typeof card.title === 'string' ? card.title.trim() : '';
    if (!title) throw new Error(`Card ${n} needs a title.`);
    if (title.length > BRAINSTORM_LIMITS.titleChars) throw new Error(`Card ${n}'s title must be at most ${BRAINSTORM_LIMITS.titleChars} characters.`);
    const body = typeof card.body === 'string' ? card.body.trim() : '';
    if (!body) throw new Error(`Card ${n} needs a body.`);
    if (Buffer.byteLength(body, 'utf8') > BRAINSTORM_LIMITS.bodyBytes) throw new Error(`Card ${n}'s body must be at most ${BRAINSTORM_LIMITS.bodyBytes} bytes (8 KB).`);
    if (!BRAINSTORM_CARD_KINDS.includes(card.kind)) throw new Error(`Card ${n}'s kind must be one of ${BRAINSTORM_CARD_KINDS.join(', ')}.`);
    scanned(title, `Card ${n}'s title`, scan);
    scanned(body, `Card ${n}'s body`, scan);
    return { title, body, kind: card.kind };
  });
  const identity = validateBrainstormProject(project, { scan });
  return identity ? { brief, cards: normalized, project: identity } : { brief, cards: normalized };
}

/** The name the drafts list shows: the brief's "Working name" line, else its first heading. */
export function workingTitleFromBrief(brief) {
  const lines = String(brief || '').split(/\r?\n/);
  const clean = text => text.replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, BRAINSTORM_LIMITS.workingTitleChars);
  for (const line of lines) {
    const match = /working\s+name\W*?[:\-–—]\s*(.+)$/i.exec(line);
    if (match && clean(match[1])) return clean(match[1]);
  }
  const heading = lines.find(line => /^#{1,3}\s+\S/.test(line));
  return heading ? clean(heading) || null : null;
}

export function publicBrainstorm(row) {
  if (!row) return null;
  const draft = brainstormDraftContents(row.draft_json);
  const commit = brainstormCommitState(row.steps_json);
  return {
    id: row.id,
    status: row.status,
    workingTitle: row.working_title || null,
    brief: draft.brief,
    cards: draft.cards,
    project: draft.project,
    frontDoor: row.front_door,
    model: row.model || null,
    agentId: row.agent_id || null,
    agentSessionId: row.agent_session_id || null,
    workspaceRoot: row.workspace_root || null,
    projectSlug: row.project_slug || null,
    commit: {
      kind: commit.approval?.kind || null,
      approved: Boolean(commit.approval?.approvedAt),
      steps: commit.steps,
      failure: commit.failure,
    },
    savedAt: row.saved_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BrainstormStore {
  constructor(db, { scan = scanForSecrets, now = () => new Date().toISOString() } = {}) {
    this.db = db;
    this.scan = scan;
    this.now = now;
    ensureBrainstormSchema(db);
  }

  row(id) {
    return this.db.prepare('SELECT * FROM brainstorms WHERE id = ?').get(String(id || '')) || null;
  }

  get(id) { return publicBrainstorm(this.row(id)); }

  create({ workingTitle = null, frontDoor = 'agent_session', workspaceRootFor } = {}) {
    if (!BRAINSTORM_FRONT_DOORS.includes(frontDoor)) throw new Error('Unknown brainstorm front door.');
    const id = randomUUID();
    const at = this.now();
    const title = typeof workingTitle === 'string' && workingTitle.trim() ? workingTitle.trim().slice(0, BRAINSTORM_LIMITS.workingTitleChars) : null;
    const workspaceRoot = typeof workspaceRootFor === 'function' ? workspaceRootFor(id) : null;
    this.db.prepare(`INSERT INTO brainstorms(id, status, working_title, front_door, workspace_root, created_at, updated_at)
      VALUES(?, 'active', ?, ?, ?, ?, ?)`).run(id, title, frontDoor, workspaceRoot, at, at);
    return this.get(id);
  }

  /** The drafts list: active drafts and drafts waiting for (or finishing) their approval. */
  listActive() {
    return this.db.prepare("SELECT * FROM brainstorms WHERE status IN ('active','awaiting_approval') ORDER BY COALESCE(saved_at, updated_at) DESC, id").all().map(publicBrainstorm);
  }

  /** The "Created projects" list. A committed draft's row is kept for good. */
  listCommitted() {
    return this.db.prepare("SELECT * FROM brainstorms WHERE status = 'committed' ORDER BY updated_at DESC, id").all().map(publicBrainstorm);
  }

  /**
   * Bind the draft to the session it was just launched with. The new session's
   * credential replaces the previous one, so an older session can no longer save.
   */
  bindSession(id, { sessionId, token, model = null, agentId = null }) {
    if (!sessionId || !token) throw new Error('A brainstorm session needs a session id and a credential.');
    const changed = this.db.prepare(`UPDATE brainstorms SET agent_session_id = ?, session_token_hash = ?, model = ?, agent_id = ?, updated_at = ?
      WHERE id = ? AND status = 'active'`).run(String(sessionId), hashBrainstormToken(token), model || null, agentId || null, this.now(), String(id)).changes;
    if (changed !== 1) throw new Error(this.lockedReason(id) || 'This draft is no longer active.');
    return this.get(id);
  }

  /** The draft a session credential belongs to, or null. Never matches a draft that was resumed elsewhere. */
  byCredential(token) {
    if (!token) return null;
    return this.db.prepare('SELECT * FROM brainstorms WHERE session_token_hash = ?').get(hashBrainstormToken(token)) || null;
  }

  /** The plain reason a locked or committed draft refuses a change, or null. */
  lockedReason(id) {
    const status = this.row(id)?.status;
    if (status === 'awaiting_approval') return BRAINSTORM_LOCKED_REASON;
    if (status === 'committed') return BRAINSTORM_COMMITTED_REASON;
    return null;
  }

  save(id, input) {
    const draft = validateBrainstormDraft(input, { scan: this.scan });
    const at = this.now();
    const workingTitle = workingTitleFromBrief(draft.brief);
    const changed = this.db.prepare(`UPDATE brainstorms SET draft_json = ?, working_title = COALESCE(?, working_title),
      project_slug = ?, saved_at = ?, updated_at = ?
      WHERE id = ? AND status = 'active'`).run(JSON.stringify(draft), workingTitle, draft.project?.slug || null, at, at, String(id)).changes;
    if (changed !== 1) throw new Error(this.lockedReason(id) || 'This draft is no longer active, so it cannot be saved.');
    return this.get(id);
  }

  /** The model the session itself reported. The launch value is replaced only by a report. */
  recordReportedModel(id, model) {
    const value = typeof model === 'string' ? model.trim() : '';
    if (!value) return;
    this.db.prepare('UPDATE brainstorms SET model = ? WHERE id = ? AND (model IS NULL OR model <> ?)').run(value, String(id), value);
  }

  /** A launch that never started a session leaves no live draft behind. The row stays. */
  abandon(id) {
    this.db.prepare("UPDATE brainstorms SET status = 'abandoned', session_token_hash = NULL, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(this.now(), String(id));
    return this.get(id);
  }

  /** Discard marks the row; it never deletes it. Returns the draft as it was bound. */
  discard(id) {
    const before = this.row(id);
    if (!before) throw new Error('Draft not found.');
    if (before.status !== 'active') throw new Error(this.lockedReason(id) || 'Only an active draft can be discarded.');
    this.db.prepare("UPDATE brainstorms SET status = 'discarded', session_token_hash = NULL, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(this.now(), String(id));
    return { ...this.get(id), agentSessionId: before.agent_session_id || null };
  }

  /**
   * The commit's one write primitive. `change(row, state)` runs inside a
   * transaction on the current row and returns null (no change) or
   * { status?, state?, projectSlug? }. Every commit transition — raising a card,
   * consuming an approval, recording a step, a denial — goes through here, so
   * two of them can never interleave on one draft. A change may write other
   * tables in the same database (the Work board cards), inside the same
   * transaction, so the cards and the step that records them commit together.
   */
  transition(id, change) {
    let result = null;
    this.db.transaction(() => {
      const row = this.row(id);
      if (!row) return;
      const state = brainstormCommitState(row.steps_json);
      const next = change(row, state);
      if (!next) return;
      const status = next.status || row.status;
      const nextState = next.state || state;
      this.db.prepare('UPDATE brainstorms SET status = ?, steps_json = ?, project_slug = COALESCE(?, project_slug), updated_at = ? WHERE id = ?')
        .run(status, JSON.stringify(nextState), next.projectSlug || null, this.now(), String(id));
      result = { row: this.row(id), state: nextState };
    })();
    return result;
  }
}
