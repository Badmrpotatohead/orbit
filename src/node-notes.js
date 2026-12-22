import { randomUUID } from 'node:crypto';
import { swarmThreadPolicy } from './swarm-store.js';

import { getDb } from './queue.js';

export const NODE_NOTE_TYPES = Object.freeze(['note', 'question', 'finding', 'handoff']);
export const NODE_NOTE_BODY_MAX_CHARS = 16_384;
export const NODE_NOTE_EVIDENCE_MAX_ITEMS = 20;
export const NODE_NOTE_EVIDENCE_VALUE_MAX_CHARS = 8_192;
export const NODE_NOTE_EVIDENCE_MAX_BYTES = 128 * 1024;
export const NODE_NOTE_READ_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const NODE_NOTE_DELIVERY_LEASE_MS = 30_000;
export const NODE_NOTE_THREAD_BUDGET = 20;
export const NODE_NOTE_ALTERNATION_CAP = 4;
export const NODE_NOTE_RATE_LIMIT_PER_MINUTE = 10;
export const NODE_NOTE_NO_PROGRESS_LIMIT = 3;
export const NODE_NOTE_EVIDENCE_MEMORY_MAX = 2_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVIDENCE_KINDS = new Set(['log-line', 'query', 'file', 'commit', 'shell']);
const DELIVERY_STATES = new Set(['created', 'pending_delivery', 'delivered', 'read', 'failed', 'expired']);

function requiredText(value, name, maxLength = 512) {
  const result = String(value ?? '').trim();
  if (!result) throw Object.assign(new TypeError(`${name} is required`), { code: 'INVALID_ARGUMENT' });
  if (result.length > maxLength) {
    throw Object.assign(new RangeError(`${name} exceeds ${maxLength} characters`), { code: 'PAYLOAD_TOO_LARGE' });
  }
  return result;
}

function optionalText(value, maxLength = 512) {
  const result = String(value ?? '').trim();
  if (!result) return null;
  if (result.length > maxLength) {
    throw Object.assign(new RangeError(`value exceeds ${maxLength} characters`), { code: 'PAYLOAD_TOO_LARGE' });
  }
  return result;
}

function uuid(value, name) {
  const result = requiredText(value, name, 64).toLowerCase();
  if (!UUID_RE.test(result)) {
    throw Object.assign(new TypeError(`${name} must be a UUID`), { code: 'INVALID_ARGUMENT' });
  }
  return result;
}

// A short, human-sayable code for a thread ("Bridge 2786"). Derived from the
// thread UUID, so every machine computes the same code without syncing it.
export function nodeThreadCode(threadId) {
  const hex = String(threadId || '').replace(/-/g, '').slice(0, 8);
  const n = Number.parseInt(hex, 16);
  if (!Number.isFinite(n)) return null;
  return String(1000 + (n % 9000));
}

// Accepts "2786", "bridge 2786", "#2786" or a thread UUID.
export function parseNodeThreadRef(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  if (UUID_RE.test(text)) return { threadId: text };
  const match = text.match(/(?:^|\D)(\d{4})(?:\D|$)/);
  return match ? { code: match[1] } : null;
}

function iso(value, fallback = new Date().toISOString()) {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

export function normalizeNodeNoteEvidence(rawEvidence) {
  const input = rawEvidence == null ? [] : rawEvidence;
  if (!Array.isArray(input)) {
    throw Object.assign(new TypeError('evidence must be an array'), { code: 'INVALID_ARGUMENT' });
  }
  if (input.length > NODE_NOTE_EVIDENCE_MAX_ITEMS) {
    throw Object.assign(new RangeError(`evidence supports at most ${NODE_NOTE_EVIDENCE_MAX_ITEMS} items`), { code: 'PAYLOAD_TOO_LARGE' });
  }
  const evidence = input.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new TypeError(`evidence[${index}] must be an object`), { code: 'INVALID_ARGUMENT' });
    }
    const kind = requiredText(item.kind, `evidence[${index}].kind`, 32);
    if (!EVIDENCE_KINDS.has(kind)) {
      throw Object.assign(new TypeError(`evidence[${index}].kind is invalid`), { code: 'INVALID_ARGUMENT' });
    }
    const sourceRef = item.source_ref ?? item.sourceRef ?? null;
    if (sourceRef !== null && (!sourceRef || typeof sourceRef !== 'object' || Array.isArray(sourceRef))) {
      throw Object.assign(new TypeError(`evidence[${index}].source_ref must be an object`), { code: 'INVALID_ARGUMENT' });
    }
    return {
      kind,
      source_node_id: requiredText(item.source_node_id ?? item.sourceNodeId, `evidence[${index}].source_node_id`, 256).toLowerCase(),
      source_tool: requiredText(item.source_tool ?? item.sourceTool, `evidence[${index}].source_tool`, 128),
      source_ref: sourceRef,
      value: requiredText(item.value, `evidence[${index}].value`, NODE_NOTE_EVIDENCE_VALUE_MAX_CHARS),
      observed_at: iso(item.observed_at ?? item.observedAt),
    };
  });
  if (Buffer.byteLength(JSON.stringify(evidence), 'utf8') > NODE_NOTE_EVIDENCE_MAX_BYTES) {
    throw Object.assign(new RangeError(`evidence exceeds ${NODE_NOTE_EVIDENCE_MAX_BYTES} bytes`), { code: 'PAYLOAD_TOO_LARGE' });
  }
  return evidence;
}

export function normalizeNodeNoteInput(input = {}) {
  const noteType = requiredText(input.note_type ?? input.noteType, 'note_type', 32).toLowerCase();
  if (!NODE_NOTE_TYPES.includes(noteType)) {
    throw Object.assign(new TypeError(`note_type must be one of: ${NODE_NOTE_TYPES.join(', ')}`), { code: 'INVALID_ARGUMENT' });
  }
  const body = requiredText(input.body, 'body', NODE_NOTE_BODY_MAX_CHARS);
  const evidence = normalizeNodeNoteEvidence(input.evidence);
  if (noteType === 'finding' && evidence.length === 0) {
    throw Object.assign(new TypeError('finding notes require at least one structured evidence item'), { code: 'EVIDENCE_REQUIRED' });
  }
  return {
    noteId: input.note_id || input.noteId ? uuid(input.note_id ?? input.noteId, 'note_id') : randomUUID(),
    threadId: input.thread_id || input.threadId ? uuid(input.thread_id ?? input.threadId, 'thread_id') : null,
    noteType,
    body,
    evidence,
    createdAt: iso(input.created_at ?? input.createdAt),
  };
}

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; }
  catch { return fallback; }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function evidenceFingerprint(item) {
  // Observation time is transport metadata, not part of the observation itself.
  // Re-reporting the same evidence with a fresh timestamp must still count as
  // no progress.
  return stableJson({
    kind: item.kind,
    source_node_id: item.source_node_id,
    source_tool: item.source_tool,
    source_ref: item.source_ref,
    value: item.value,
  });
}

export const NODE_NOTE_AGENT_ACTIVE_MS = 24 * 60 * 60 * 1000;
const AGENT_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export function normalizeAgentKind(value, fallback = null) {
  const kind = String(value ?? '').trim().toLowerCase();
  if (!kind) {
    if (fallback !== null) return fallback;
    throw Object.assign(new TypeError('agent_kind is required'), { code: 'INVALID_ARGUMENT' });
  }
  if (!AGENT_KIND_RE.test(kind)) {
    throw Object.assign(new TypeError('agent_kind must be a short slug such as claude, codex, gemini or grok'), { code: 'INVALID_ARGUMENT' });
  }
  return kind;
}

// Best-effort mapping from an MCP clientInfo.name to an agent kind.
export function inferAgentKind(clientName) {
  const name = String(clientName || '').toLowerCase();
  if (!name) return 'other';
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex') || name.includes('openai') || name.includes('chatgpt')) return 'codex';
  if (name.includes('gemini') || name.includes('antigravity') || /\bagy\b/.test(name)) return 'gemini';
  if (name.includes('grok') || name.includes('xai')) return 'grok';
  if (name.includes('cursor')) return 'cursor';
  return 'other';
}

/**
 * A note address names a machine ("<node>"), one agent session on a machine
 * ("<node>/<agentId>"), or every live agent of a kind on a machine
 * ("<node>/kind:<kind>"). Machine addresses keep the original node-note
 * semantics; agent addresses get their own per-agent unread state.
 */
export function parseNoteAddress(value) {
  const raw = requiredText(value, 'address', 600).toLowerCase();
  const slash = raw.indexOf('/');
  const nodeId = requiredText(slash === -1 ? raw : raw.slice(0, slash), 'address node', 256);
  if (slash === -1) return { nodeId, agentId: null, agentKind: null };
  const rest = raw.slice(slash + 1).trim();
  if (rest.startsWith('kind:')) return { nodeId, agentId: null, agentKind: normalizeAgentKind(rest.slice(5)) };
  return { nodeId, agentId: uuid(rest, 'agent_id'), agentKind: null };
}

export function formatNoteAddress({ nodeId, agentId = null, agentKind = null }) {
  const node = String(nodeId || '').trim().toLowerCase();
  if (agentId) return `${node}/${String(agentId).toLowerCase()}`;
  if (agentKind) return `${node}/kind:${agentKind}`;
  return node;
}

function isAgentAddress(address) {
  return Boolean(address.agentId || address.agentKind);
}

function threadAwaitingReplyError(state) {
  return Object.assign(new Error(
    `This thread has ${NODE_NOTE_ALTERNATION_CAP} notes in a row from you with no reply. `
    + 'The thread is still open: wait for the other side to answer, then send again.',
  ), {
    code: 'AWAITING_REPLY',
    error: 'awaiting_reply',
    threadState: state,
  });
}

function threadOutcomeError(outcome) {
  return outcome.awaitingReply ? threadAwaitingReplyError(outcome.state) : threadBudgetError(outcome.state);
}

function threadBudgetError(state) {
  return Object.assign(new Error('Node thread paused until a human engages'), {
    code: 'THREAD_BUDGET_EXHAUSTED',
    error: 'thread_budget_exhausted',
    threadState: state,
  });
}

export class NodeNoteStore {
  constructor(db, { now = Date.now, ownerId = `node-note-sender:${process.pid}:${randomUUID()}` } = {}) {
    this.db = db;
    this.now = now;
    this.ownerId = ownerId;
    this.ensureSchema();
  }

  ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS node_notes (
        note_id TEXT PRIMARY KEY,
        thread_id TEXT,
        from_node_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        note_type TEXT NOT NULL CHECK (note_type IN ('note','question','finding','handoff')),
        body TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        participant_node_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE TABLE IF NOT EXISTS node_note_deliveries (
        note_id TEXT NOT NULL,
        target_node_id TEXT NOT NULL,
        delivered_at TEXT,
        read_at TEXT,
        failure_reason TEXT,
        state TEXT NOT NULL CHECK (state IN ('created','pending_delivery','delivered','read','failed','expired')),
        lease_owner TEXT,
        lease_expires_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (note_id, target_node_id),
        FOREIGN KEY (note_id) REFERENCES node_notes(note_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_node_notes_thread_created ON node_notes(thread_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_node_notes_sender_created ON node_notes(from_node_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_node_notes_retention ON node_notes(expires_at) WHERE expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_node_note_deliveries_target_state ON node_note_deliveries(target_node_id, state, note_id);
      CREATE INDEX IF NOT EXISTS idx_node_note_deliveries_retry ON node_note_deliveries(state, lease_expires_at);
      CREATE TABLE IF NOT EXISTS node_note_threads (
        thread_id TEXT PRIMARY KEY,
        session_budget INTEGER NOT NULL DEFAULT ${NODE_NOTE_THREAD_BUDGET},
        session_exchanges_used INTEGER NOT NULL DEFAULT 0,
        last_human_engaged_at TEXT,
        last_sender_node_id TEXT,
        consecutive_sender_notes INTEGER NOT NULL DEFAULT 0,
        no_progress_streak INTEGER NOT NULL DEFAULT 0,
        evidence_fingerprints_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
        pause_reason TEXT,
        paused_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_note_rate_events (
        thread_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        observed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_note_rate_node_time ON node_note_rate_events(node_id, observed_at);
      CREATE TABLE IF NOT EXISTS node_note_prompt_links (
        thread_id TEXT NOT NULL,
        queue_row_id INTEGER NOT NULL,
        PRIMARY KEY (thread_id, queue_row_id)
      );
      CREATE INDEX IF NOT EXISTS idx_node_note_prompt_links_row ON node_note_prompt_links(queue_row_id, thread_id);
      CREATE TABLE IF NOT EXISTS node_note_agents (
        agent_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        agent_kind TEXT NOT NULL,
        label TEXT,
        client_name TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_note_agents_node_kind ON node_note_agents(node_id, agent_kind, last_seen_at);
      CREATE TABLE IF NOT EXISTS node_note_agent_deliveries (
        note_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        delivered_at TEXT,
        read_at TEXT,
        state TEXT NOT NULL CHECK (state IN ('delivered','read')),
        PRIMARY KEY (note_id, node_id, agent_id),
        FOREIGN KEY (note_id) REFERENCES node_notes(note_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_node_note_agent_deliveries_agent ON node_note_agent_deliveries(node_id, agent_id, state);
    `);
    // Additive columns for agent-addressed notes. Older rows keep NULL and read
    // as plain machine-to-machine notes.
    const columns = new Set(this.db.prepare('PRAGMA table_info(node_notes)').all().map((row) => row.name));
    for (const [column, type] of [
      ['from_agent_id', 'TEXT'],
      ['from_agent_kind', 'TEXT'],
      ['target_agents_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['participant_addresses_json', 'TEXT'],
    ]) {
      if (!columns.has(column)) this.db.exec(`ALTER TABLE node_notes ADD COLUMN ${column} ${type}`);
    }
    // Several notes in a row from one side no longer pause a thread (the next
    // one is refused until the other side replies). Reopen threads an older
    // version paused for that reason; their counters are kept.
    this.db.prepare(`UPDATE node_note_threads SET status = 'active', pause_reason = NULL, paused_at = NULL
      WHERE status = 'paused' AND pause_reason = 'alternation_cap'`).run();
  }

  registerAgent({ agentId = null, nodeId, agentKind, label = null, clientName = null } = {}) {
    const node = requiredText(nodeId, 'node_id', 256).toLowerCase();
    const nowIso = new Date(this.now()).toISOString();
    const cleanLabel = optionalText(label, 120);
    const cleanClient = optionalText(clientName, 120);
    if (agentId) {
      const id = uuid(agentId, 'agent_id');
      const existing = this.db.prepare('SELECT * FROM node_note_agents WHERE agent_id = ?').get(id);
      if (existing) {
        if (existing.node_id !== node) {
          throw Object.assign(new Error('That agent id belongs to another node'), { code: 'AGENT_NODE_MISMATCH' });
        }
        this.db.prepare(`UPDATE node_note_agents SET last_seen_at = ?,
          agent_kind = COALESCE(?, agent_kind), label = COALESCE(?, label), client_name = COALESCE(?, client_name)
          WHERE agent_id = ?`).run(nowIso, agentKind ? normalizeAgentKind(agentKind) : null, cleanLabel, cleanClient, id);
        return { ...this.getAgent(id), resumed: true };
      }
      this.db.prepare(`INSERT INTO node_note_agents (agent_id, node_id, agent_kind, label, client_name, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, node, normalizeAgentKind(agentKind, inferAgentKind(cleanClient)), cleanLabel, cleanClient, nowIso, nowIso);
      return { ...this.getAgent(id), resumed: false };
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO node_note_agents (agent_id, node_id, agent_kind, label, client_name, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, node, normalizeAgentKind(agentKind, inferAgentKind(cleanClient)), cleanLabel, cleanClient, nowIso, nowIso);
    return { ...this.getAgent(id), resumed: false };
  }

  touchAgent(agentId) {
    const id = uuid(agentId, 'agent_id');
    this.db.prepare('UPDATE node_note_agents SET last_seen_at = ? WHERE agent_id = ?')
      .run(new Date(this.now()).toISOString(), id);
  }

  getAgent(agentId) {
    let id;
    try { id = uuid(agentId, 'agent_id'); } catch { return null; }
    const row = this.db.prepare('SELECT * FROM node_note_agents WHERE agent_id = ?').get(id);
    return row ? this._agentView(row) : null;
  }

  _agentView(row) {
    const lastSeenMs = Date.parse(row.last_seen_at);
    return {
      agentId: row.agent_id,
      nodeId: row.node_id,
      agentKind: row.agent_kind,
      label: row.label,
      clientName: row.client_name,
      address: formatNoteAddress({ nodeId: row.node_id, agentId: row.agent_id }),
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      active: Number.isFinite(lastSeenMs) && this.now() - lastSeenMs <= NODE_NOTE_AGENT_ACTIVE_MS,
    };
  }

  listAgents({ nodeId = null, agentKind = null, activeOnly = false } = {}) {
    const clauses = [];
    const params = [];
    if (nodeId) { clauses.push('node_id = ?'); params.push(requiredText(nodeId, 'node_id', 256).toLowerCase()); }
    if (agentKind) { clauses.push('agent_kind = ?'); params.push(normalizeAgentKind(agentKind)); }
    if (activeOnly) {
      clauses.push('last_seen_at >= ?');
      params.push(new Date(this.now() - NODE_NOTE_AGENT_ACTIVE_MS).toISOString());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM node_note_agents ${where} ORDER BY last_seen_at DESC LIMIT 200`)
      .all(...params).map((row) => this._agentView(row));
  }

  // Resolve agent addresses that name this node into concrete agent ids.
  // Unknown ids and kinds with no live agent resolve to nothing.
  _resolveLocalAgents(addresses, localNodeId, excludeAgentId = null) {
    const ids = new Set();
    for (const address of addresses) {
      if (address.nodeId !== localNodeId || !isAgentAddress(address)) continue;
      if (address.agentId) {
        const agent = this.getAgent(address.agentId);
        if (agent && agent.nodeId === localNodeId) ids.add(agent.agentId);
      } else {
        for (const agent of this.listAgents({ nodeId: localNodeId, agentKind: address.agentKind, activeOnly: true })) {
          ids.add(agent.agentId);
        }
      }
    }
    if (excludeAgentId) ids.delete(excludeAgentId);
    return [...ids];
  }

  _insertAgentDeliveries(noteId, nodeId, agentIds) {
    const at = new Date(this.now()).toISOString();
    const add = this.db.prepare(`INSERT INTO node_note_agent_deliveries (note_id, node_id, agent_id, delivered_at, state)
      VALUES (?, ?, ?, ?, 'delivered') ON CONFLICT(note_id, node_id, agent_id) DO NOTHING`);
    for (const agentId of agentIds) add.run(noteId, nodeId, agentId, at);
  }

  _ensureThread(threadId) {
    const id = uuid(threadId, 'thread_id');
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare(`INSERT INTO node_note_threads (thread_id, updated_at)
      VALUES (?, ?) ON CONFLICT(thread_id) DO NOTHING`).run(id, nowIso);
    return id;
  }

  threadState(threadId) {
    const id = uuid(threadId, 'thread_id');
    const row = this.db.prepare('SELECT * FROM node_note_threads WHERE thread_id = ?').get(id);
    if (!row) return null;
    const budget = Number(row.session_budget || NODE_NOTE_THREAD_BUDGET);
    const used = Number(row.session_exchanges_used || 0);
    const swarm = swarmThreadPolicy(this.db, id, this.now());
    return {
      threadId: row.thread_id,
      threadCode: nodeThreadCode(row.thread_id),
      sessionBudget: budget,
      sessionExchangesUsed: used,
      exchangesRemaining: Math.max(0, budget - used),
      lastHumanEngagedAt: row.last_human_engaged_at,
      lastSenderNodeId: row.last_sender_node_id,
      consecutiveSenderNotes: Number(row.consecutive_sender_notes || 0),
      alternationCap: NODE_NOTE_ALTERNATION_CAP,
      // The last sender has used its run of notes; it can send again once
      // anyone else on the thread replies. The thread itself stays open.
      awaitingReply: !swarm && Number(row.consecutive_sender_notes || 0) >= NODE_NOTE_ALTERNATION_CAP,
      swarmId: swarm?.swarmId || null,
      noProgressAlert: Boolean(swarm && Number(row.no_progress_streak || 0) >= NODE_NOTE_NO_PROGRESS_LIMIT),
      rateLimitPerMinute: NODE_NOTE_RATE_LIMIT_PER_MINUTE,
      noProgressStreak: Number(row.no_progress_streak || 0),
      noProgressLimit: NODE_NOTE_NO_PROGRESS_LIMIT,
      status: row.status,
      paused: row.status === 'paused',
      pauseReason: row.pause_reason,
      pausedAt: row.paused_at,
      updatedAt: row.updated_at,
      ...(row.status === 'paused' ? {
        error: 'thread_budget_exhausted',
        errorCode: 'THREAD_BUDGET_EXHAUSTED',
      } : {}),
    };
  }

  _pauseThread(id, reason, nowIso) {
    this.db.prepare(`UPDATE node_note_threads SET status = 'paused', pause_reason = ?,
      paused_at = COALESCE(paused_at, ?), updated_at = ? WHERE thread_id = ?`)
      .run(reason, nowIso, nowIso, id);
    return this.threadState(id);
  }

  _promptLinksForEvidence(threadId, evidence) {
    const add = this.db.prepare(`INSERT INTO node_note_prompt_links (thread_id, queue_row_id)
      VALUES (?, ?) ON CONFLICT(thread_id, queue_row_id) DO NOTHING`);
    for (const item of evidence) {
      const ref = item?.source_ref;
      const rowId = Number(ref?.queue_row_id ?? ref?.queueRowId ?? ref?.prompt_id ?? ref?.promptId);
      if (Number.isSafeInteger(rowId) && rowId > 0) add.run(threadId, rowId);
    }
  }

  _recordThreadNote(threadId, sender, evidence) {
    const normalizedThreadId = uuid(threadId, 'thread_id');
    const existed = Boolean(this.db.prepare('SELECT 1 FROM node_note_threads WHERE thread_id = ?').get(normalizedThreadId));
    const id = this._ensureThread(normalizedThreadId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let row = this.db.prepare('SELECT * FROM node_note_threads WHERE thread_id = ?').get(id);
    const swarm = swarmThreadPolicy(this.db, id, nowMs);
    if (swarm && !swarm.active) return { accepted: false, state: this._pauseThread(id, 'swarm_stopped', nowIso) };
    if (row.status === 'paused') return { accepted: false, state: this.threadState(id) };

    const cutoff = new Date(nowMs - 60_000).toISOString();
    this.db.prepare('DELETE FROM node_note_rate_events WHERE observed_at < ?').run(cutoff);
    const rate = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM node_note_rate_events
      WHERE node_id = ? AND observed_at >= ?`).get(sender, cutoff)?.count || 0);
    if (rate >= NODE_NOTE_RATE_LIMIT_PER_MINUTE) {
      const state = swarm ? { ...this.threadState(id), rateLimited: true } : this._pauseThread(id, 'rate_limit', nowIso);
      // A rate-limited attempt to start an unrelated thread must not leave an
      // empty paused thread that no human can open or acknowledge.
      if (!existed) this.db.prepare('DELETE FROM node_note_threads WHERE thread_id = ?').run(id);
      return { accepted: false, state };
    }

    const used = Number(row.session_exchanges_used || 0);
    if (!swarm && used >= Number(row.session_budget || NODE_NOTE_THREAD_BUDGET)) {
      return { accepted: false, state: this._pauseThread(id, 'budget_exhausted', nowIso) };
    }

    const consecutive = row.last_sender_node_id === sender
      ? Number(row.consecutive_sender_notes || 0) + 1
      : 1;
    if (!swarm && consecutive > NODE_NOTE_ALTERNATION_CAP) {
      // One side sending several notes with no reply is not a loop. Refuse
      // only this sender's next note until the other side answers; the thread
      // stays open and no human is needed. Nothing is counted for the refusal.
      return { accepted: false, awaitingReply: true, state: this.threadState(id) };
    }

    const remembered = new Set(parseJson(row.evidence_fingerprints_json, []));
    const fingerprints = evidence.map(evidenceFingerprint);
    const noProgress = fingerprints.length > 0 && fingerprints.every((fingerprint) => remembered.has(fingerprint));
    for (const fingerprint of fingerprints) remembered.add(fingerprint);
    const boundedEvidence = [...remembered].slice(-NODE_NOTE_EVIDENCE_MEMORY_MAX);
    const noProgressStreak = noProgress ? Number(row.no_progress_streak || 0) + 1 : 0;
    const nextUsed = used + 1;
    let pauseReason = null;
    if (!swarm) {
      if (noProgressStreak >= NODE_NOTE_NO_PROGRESS_LIMIT) pauseReason = 'no_progress';
      else if (nextUsed >= Number(row.session_budget || NODE_NOTE_THREAD_BUDGET)) pauseReason = 'budget_exhausted';
      else if (rate + 1 >= NODE_NOTE_RATE_LIMIT_PER_MINUTE) pauseReason = 'rate_limit';
    }

    this.db.prepare(`UPDATE node_note_threads SET
      session_exchanges_used = ?, last_sender_node_id = ?, consecutive_sender_notes = ?,
      no_progress_streak = ?, evidence_fingerprints_json = ?, status = ?, pause_reason = ?,
      paused_at = ?, updated_at = ? WHERE thread_id = ?`).run(
      nextUsed, sender, consecutive, noProgressStreak, JSON.stringify(boundedEvidence),
      pauseReason ? 'paused' : 'active', pauseReason, pauseReason ? nowIso : null, nowIso, id,
    );
    this.db.prepare('INSERT INTO node_note_rate_events (thread_id, node_id, observed_at) VALUES (?, ?, ?)')
      .run(id, sender, nowIso);
    this._promptLinksForEvidence(id, evidence);
    return { accepted: true, state: this.threadState(id) };
  }

  recordHumanEngagement(threadId, { reason = 'open' } = {}) {
    const id = uuid(threadId, 'thread_id');
    if (!this.db.prepare('SELECT 1 FROM node_note_threads WHERE thread_id = ?').get(id)) {
      throw Object.assign(new Error('Thread not found'), { code: 'THREAD_NOT_FOUND' });
    }
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare(`UPDATE node_note_threads SET session_exchanges_used = 0,
      last_human_engaged_at = ?, last_sender_node_id = NULL, consecutive_sender_notes = 0,
      no_progress_streak = 0, status = 'active', pause_reason = NULL, paused_at = NULL,
      updated_at = ? WHERE thread_id = ?`).run(nowIso, nowIso, id);
    return { ...this.threadState(id), engagementReason: requiredText(reason, 'reason', 64) };
  }

  applyRemoteHumanEngagement(threadId, engagedAt = null) {
    const id = this._ensureThread(threadId);
    const at = iso(engagedAt);
    const current = this.db.prepare('SELECT last_human_engaged_at FROM node_note_threads WHERE thread_id = ?').get(id);
    if (current?.last_human_engaged_at && Date.parse(current.last_human_engaged_at) > Date.parse(at)) return this.threadState(id);
    this.db.prepare(`UPDATE node_note_threads SET session_exchanges_used = 0,
      last_human_engaged_at = ?, last_sender_node_id = NULL, consecutive_sender_notes = 0,
      no_progress_streak = 0, status = 'active', pause_reason = NULL, paused_at = NULL,
      updated_at = ? WHERE thread_id = ?`).run(at, at, id);
    return this.threadState(id);
  }

  applyRemotePause(threadId, { reason, pausedAt, sessionExchangesUsed } = {}) {
    const id = this._ensureThread(threadId);
    if (swarmThreadPolicy(this.db, id, this.now()) && ['budget_exhausted', 'alternation_cap', 'no_progress', 'rate_limit'].includes(reason)) return this.threadState(id);
    const at = iso(pausedAt);
    const current = this.db.prepare('SELECT * FROM node_note_threads WHERE thread_id = ?').get(id);
    if (current.last_human_engaged_at && Date.parse(current.last_human_engaged_at) >= Date.parse(at)) return this.threadState(id);
    this.db.prepare(`UPDATE node_note_threads SET status = 'paused', pause_reason = ?, paused_at = ?,
      session_exchanges_used = MAX(session_exchanges_used, ?), updated_at = ? WHERE thread_id = ?`).run(
      requiredText(reason || 'budget_exhausted', 'pause_reason', 64), at,
      Math.max(0, Number(sessionExchangesUsed) || 0), at, id,
    );
    return this.threadState(id);
  }

  threadIdsForPrompt(queueRowId) {
    const id = Number(queueRowId);
    if (!Number.isSafeInteger(id) || id <= 0) return [];
    return this.db.prepare(`SELECT thread_id FROM node_note_prompt_links
      WHERE queue_row_id = ? ORDER BY thread_id`).all(id).map((row) => row.thread_id);
  }

  // Threads this machine holds, newest activity first, for joining by code.
  recentThreads({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    return this.db.prepare(`SELECT thread_id, MAX(created_at) AS last_at, COUNT(*) AS note_count
      FROM node_notes WHERE thread_id IS NOT NULL GROUP BY thread_id
      ORDER BY last_at DESC LIMIT ?`).all(safeLimit).map((row) => ({
      threadId: row.thread_id,
      threadCode: nodeThreadCode(row.thread_id),
      lastNoteAt: row.last_at,
      noteCount: Number(row.note_count || 0),
    }));
  }

  // Every note in a thread, oldest first, for catching a new participant up.
  threadHistory(threadId, { limit = 200 } = {}) {
    const id = uuid(threadId, 'thread_id');
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    return this.db.prepare(`SELECT * FROM (SELECT rowid AS rid, * FROM node_notes WHERE thread_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, rid ASC`).all(id, safeLimit)
      .map((row) => ({
        noteId: row.note_id,
        fromNodeId: row.from_node_id,
        fromAgentId: row.from_agent_id || null,
        fromAgentKind: row.from_agent_kind || null,
        fromAddress: formatNoteAddress({ nodeId: row.from_node_id, agentId: row.from_agent_id }),
        noteType: row.note_type,
        body: row.body,
        createdAt: row.created_at,
      }));
  }

  // Paused threads with the latest note, for the dashboard's Resume pop-up.
  pausedThreads() {
    const latest = this.db.prepare(`SELECT from_node_id, body, created_at FROM node_notes
      WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    return this.db.prepare(`SELECT thread_id FROM node_note_threads WHERE status = 'paused'
      ORDER BY paused_at ASC LIMIT 20`).all().map(({ thread_id: threadId }) => {
      const note = latest.get(threadId);
      return {
        threadId,
        threadState: this.threadState(threadId),
        lastNote: note ? {
          fromNodeId: note.from_node_id,
          preview: String(note.body || '').replace(/\s+/g, ' ').trim().slice(0, 200),
          createdAt: note.created_at,
        } : null,
      };
    });
  }

  pausedThreadWarnings() {
    return this.db.prepare(`SELECT * FROM node_note_threads WHERE status = 'paused'
      ORDER BY paused_at ASC LIMIT 100`).all().map((row) => {
      const state = this.threadState(row.thread_id);
      return {
        key: `node-thread:${row.thread_id}`,
        policyKey: 'node-thread-paused',
        kind: 'node_thread_paused',
        project: 'orbit',
        title: `Node thread ${row.thread_id.slice(0, 8)} paused`,
        reason: `Unattended Node Channel exchange paused (${row.pause_reason || 'budget exhausted'}). Open or reply to the thread to resume it. This limit bounds volume; it does not validate correctness.`,
        threadId: row.thread_id,
        threadState: state,
        createdAt: row.paused_at,
        actions: [],
      };
    });
  }

  cleanupExpired() {
    const nowIso = new Date(this.now()).toISOString();
    const ids = this.db.prepare('SELECT note_id FROM node_notes WHERE expires_at IS NOT NULL AND expires_at <= ?').all(nowIso);
    const remove = this.db.transaction((rows) => {
      const deleteDeliveries = this.db.prepare('DELETE FROM node_note_deliveries WHERE note_id = ?');
      const deleteAgentDeliveries = this.db.prepare('DELETE FROM node_note_agent_deliveries WHERE note_id = ?');
      const deleteNote = this.db.prepare('DELETE FROM node_notes WHERE note_id = ?');
      for (const row of rows) {
        deleteDeliveries.run(row.note_id);
        deleteAgentDeliveries.run(row.note_id);
        deleteNote.run(row.note_id);
      }
    });
    if (ids.length) remove(ids);
    return ids.length;
  }

  createOutgoing(input, {
    fromNodeId, fromAgentId = null, accountId, targetNodeIds = [], targetAddresses = [], system = false,
  }) {
    const note = normalizeNodeNoteInput(input);
    const sender = requiredText(fromNodeId, 'from_node_id', 256).toLowerCase();
    const account = requiredText(accountId, 'account_id', 256);
    let senderAgent = null;
    if (fromAgentId) {
      senderAgent = this.getAgent(fromAgentId);
      if (!senderAgent || senderAgent.nodeId !== sender) {
        throw Object.assign(new Error('The sending agent is not registered on this node; call orbit_agent_identify first'), { code: 'AGENT_NOT_REGISTERED' });
      }
      this.touchAgent(senderAgent.agentId);
    }
    const senderAddress = formatNoteAddress({ nodeId: sender, agentId: senderAgent?.agentId });
    const byKey = new Map();
    for (const value of [...(targetNodeIds || []), ...(targetAddresses || [])]) {
      const address = typeof value === 'string' ? parseNoteAddress(value) : parseNoteAddress(formatNoteAddress(value));
      byKey.set(formatNoteAddress(address), address);
    }
    if (senderAgent) byKey.delete(senderAddress);
    const addresses = [...byKey.values()];
    if (addresses.length === 0) {
      throw Object.assign(new TypeError('At least one recipient is required'), { code: 'NO_RECIPIENTS' });
    }
    for (const address of addresses) {
      // A machine cannot message itself; an agent may message another agent
      // on the same machine.
      if (address.nodeId === sender && !isAgentAddress(address)) {
        throw Object.assign(new TypeError('Self-send is not supported; name an agent on this machine to message it'), { code: 'SELF_SEND_FORBIDDEN' });
      }
    }
    const localAgentAddresses = addresses.filter((address) => address.nodeId === sender);
    const localAgentIds = this._resolveLocalAgents(localAgentAddresses, sender, senderAgent?.agentId);
    for (const address of localAgentAddresses) {
      if (address.agentId && !localAgentIds.includes(address.agentId)) {
        throw Object.assign(new Error(`Agent ${address.agentId} is not registered on this machine`), { code: 'AGENT_NOT_FOUND' });
      }
    }
    if (localAgentAddresses.length > 0 && localAgentIds.length === 0) {
      throw Object.assign(new Error('No live agent on this machine matches that address'), { code: 'AGENT_NOT_FOUND' });
    }
    const remoteNodes = [...new Set(addresses.filter((address) => address.nodeId !== sender).map((address) => address.nodeId))];
    const targetAgents = addresses.filter(isAgentAddress).map(formatNoteAddress);
    const participants = [...new Set([sender, ...addresses.map((address) => address.nodeId)])];
    const participantAddresses = [...new Set([senderAddress, ...addresses.map(formatNoteAddress)])];
    const threadId = note.threadId || note.noteId;
    let threadOutcome;
    const insert = this.db.transaction(() => {
      if (system) this._ensureThread(threadId);
      threadOutcome = system ? { accepted: true, state: this.threadState(threadId) } : this._recordThreadNote(threadId, senderAddress, note.evidence);
      if (!threadOutcome.accepted) return;
      this.db.prepare(`INSERT INTO node_notes (
        note_id, thread_id, from_node_id, account_id, note_type, body,
        evidence_json, participant_node_ids_json, created_at, expires_at,
        from_agent_id, from_agent_kind, target_agents_json, participant_addresses_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(
        note.noteId, threadId, sender, account, note.noteType, note.body,
        JSON.stringify(note.evidence), JSON.stringify(participants), note.createdAt,
        senderAgent?.agentId || null, senderAgent?.agentKind || null,
        JSON.stringify(targetAgents), JSON.stringify(participantAddresses),
      );
      // Remote machines get a relay delivery row. Agents on this machine are
      // delivered in place: no relay, no cloud round trip.
      const addDelivery = this.db.prepare(`INSERT INTO node_note_deliveries
        (note_id, target_node_id, state) VALUES (?, ?, 'created')`);
      for (const target of remoteNodes) addDelivery.run(note.noteId, target);
      this._insertAgentDeliveries(note.noteId, sender, localAgentIds);
    });
    insert();
    if (!threadOutcome.accepted) throw threadOutcomeError(threadOutcome);
    return {
      ...note, threadId, fromNodeId: sender, accountId: account,
      fromAgentId: senderAgent?.agentId || null, fromAgentKind: senderAgent?.agentKind || null,
      participantNodeIds: participants, participantAddresses,
      targetNodeIds: remoteNodes, targetAgents, localAgentIds,
      threadState: threadOutcome.state,
    };
  }

  receiveIncoming(input, { fromNodeId, accountId, localNodeId }) {
    const note = normalizeNodeNoteInput(input);
    const sender = requiredText(fromNodeId, 'from_node_id', 256).toLowerCase();
    const local = requiredText(localNodeId, 'local_node_id', 256).toLowerCase();
    const account = requiredText(accountId, 'account_id', 256);
    if (sender === local) {
      throw Object.assign(new TypeError('Self-send is not supported'), { code: 'SELF_SEND_FORBIDDEN' });
    }
    if (input.fromNodeId !== undefined || input.from_node_id !== undefined) {
      throw Object.assign(new TypeError('Sender identity must come from the relay transport'), { code: 'SENDER_IDENTITY_FORBIDDEN' });
    }
    if (input.accountId && String(input.accountId) !== account) {
      throw Object.assign(new TypeError('Note account does not match this relay account'), { code: 'ACCOUNT_MISMATCH' });
    }
    const participants = Array.isArray(input.participantNodeIds)
      ? [...new Set(input.participantNodeIds.map((value) => requiredText(value, 'participant_node_id', 256).toLowerCase()))]
      : [sender, local];
    // The sending node vouches for which of its agents wrote the note; the
    // node itself is authenticated by the relay transport.
    const fromAgentId = input.fromAgentId ? uuid(input.fromAgentId, 'from_agent_id') : null;
    const fromAgentKind = input.fromAgentKind ? normalizeAgentKind(input.fromAgentKind) : null;
    const senderAddress = formatNoteAddress({ nodeId: sender, agentId: fromAgentId });
    const targetAgentAddresses = Array.isArray(input.targetAgents)
      ? input.targetAgents.slice(0, 200).map((value) => parseNoteAddress(value)).filter(isAgentAddress)
      : [];
    const targetAgents = targetAgentAddresses.map(formatNoteAddress);
    const participantAddresses = Array.isArray(input.participantAddresses)
      ? [...new Set(input.participantAddresses.slice(0, 200).map((value) => formatNoteAddress(parseNoteAddress(value))))]
      : null;
    const threadId = note.threadId || note.noteId;
    let inserted = false;
    let threadState = null;
    let localAgentIds = [];
    const receive = this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM node_notes WHERE note_id = ?').get(note.noteId);
      if (existing) {
        const same = existing.thread_id === threadId
          && existing.from_node_id === sender
          && existing.account_id === account
          && existing.note_type === note.noteType
          && existing.body === note.body
          && existing.evidence_json === JSON.stringify(note.evidence)
          && (existing.from_agent_id || null) === fromAgentId;
        if (!same) {
          throw Object.assign(new Error('note_id already exists with different immutable content'), { code: 'NOTE_ID_CONFLICT' });
        }
      } else {
        // Preserve in-flight and final remote notes as history after stopping;
        // the waker independently refuses all stopped/expired swarm bindings.
        const swarm = swarmThreadPolicy(this.db, threadId, this.now());
        const threadOutcome = swarm && !swarm.active ? { accepted: true, state: this.threadState(threadId) }
          : this._recordThreadNote(threadId, senderAddress, note.evidence);
        if (!threadOutcome.accepted) throw threadOutcomeError(threadOutcome);
        threadState = threadOutcome.state;
        this.db.prepare(`INSERT INTO node_notes (
          note_id, thread_id, from_node_id, account_id, note_type, body,
          evidence_json, participant_node_ids_json, created_at, expires_at,
          from_agent_id, from_agent_kind, target_agents_json, participant_addresses_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(
          note.noteId, threadId, sender, account, note.noteType, note.body,
          JSON.stringify(note.evidence), JSON.stringify(participants), note.createdAt,
          fromAgentId, fromAgentKind, JSON.stringify(targetAgents),
          participantAddresses ? JSON.stringify(participantAddresses) : null,
        );
        inserted = true;
        // Agent addresses for this machine become per-agent inbox rows. A
        // note naming an agent this machine does not know stays a plain
        // machine note rather than disappearing.
        localAgentIds = this._resolveLocalAgents(targetAgentAddresses, local);
        this._insertAgentDeliveries(note.noteId, local, localAgentIds);
      }
      const deliveredAt = new Date(this.now()).toISOString();
      this.db.prepare(`INSERT INTO node_note_deliveries
        (note_id, target_node_id, delivered_at, state)
        VALUES (?, ?, ?, 'delivered')
        ON CONFLICT(note_id, target_node_id) DO UPDATE SET
          delivered_at = COALESCE(node_note_deliveries.delivered_at, excluded.delivered_at),
          state = CASE WHEN node_note_deliveries.state = 'read' THEN 'read' ELSE 'delivered' END,
          failure_reason = NULL`).run(note.noteId, local, deliveredAt);
    });
    receive();
    return {
      inserted, noteId: note.noteId, threadId, localAgentIds,
      deliveredAt: new Date(this.now()).toISOString(),
      threadState: threadState || this.threadState(threadId),
    };
  }

  claimDeliveries({ fromNodeId, connectedNodeIds, limit = 50 }) {
    const sender = requiredText(fromNodeId, 'from_node_id', 256).toLowerCase();
    const connected = [...new Set((connectedNodeIds || []).map((value) => String(value || '').trim().toLowerCase()).filter(Boolean))];
    if (connected.length === 0) return [];
    const nowIso = new Date(this.now()).toISOString();
    const leaseExpiresAt = new Date(this.now() + NODE_NOTE_DELIVERY_LEASE_MS).toISOString();
    const placeholders = connected.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT d.note_id, d.target_node_id
      FROM node_note_deliveries d
      JOIN node_notes n ON n.note_id = d.note_id
      WHERE n.from_node_id = ?
        AND d.target_node_id IN (${placeholders})
        AND d.state IN ('created','pending_delivery','failed')
        AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= ?)
      ORDER BY n.created_at ASC
      LIMIT ?`).all(sender, ...connected, nowIso, Math.max(1, Math.min(200, Number(limit) || 50)));
    const claim = this.db.transaction((candidates) => {
      const acquired = [];
      const update = this.db.prepare(`UPDATE node_note_deliveries
        SET state = 'pending_delivery', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1
        WHERE note_id = ? AND target_node_id = ?
          AND state IN ('created','pending_delivery','failed')
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`);
      for (const row of candidates) {
        if (update.run(this.ownerId, leaseExpiresAt, row.note_id, row.target_node_id, nowIso).changes === 1) acquired.push(row);
      }
      return acquired;
    });
    return claim(rows).map((row) => {
      const note = this.db.prepare('SELECT * FROM node_notes WHERE note_id = ?').get(row.note_id);
      return {
        noteId: note.note_id,
        targetNodeId: row.target_node_id,
        note: {
          noteId: note.note_id,
          threadId: note.thread_id,
          accountId: note.account_id,
          noteType: note.note_type,
          body: note.body,
          evidence: parseJson(note.evidence_json, []),
          participantNodeIds: parseJson(note.participant_node_ids_json, []),
          createdAt: note.created_at,
          ...(note.from_agent_id ? { fromAgentId: note.from_agent_id, fromAgentKind: note.from_agent_kind } : {}),
          ...(parseJson(note.target_agents_json, []).length ? { targetAgents: parseJson(note.target_agents_json, []) } : {}),
          ...(note.participant_addresses_json ? { participantAddresses: parseJson(note.participant_addresses_json, []) } : {}),
        },
      };
    });
  }

  markSendFailed(noteId, targetNodeId, reason) {
    return this.db.prepare(`UPDATE node_note_deliveries
      SET state = 'failed', failure_reason = ?, lease_owner = NULL, lease_expires_at = NULL
      WHERE note_id = ? AND target_node_id = ? AND state NOT IN ('delivered','read')`)
      .run(optionalText(reason, 500) || 'transport_unavailable', uuid(noteId, 'note_id'), requiredText(targetNodeId, 'target_node_id', 256).toLowerCase()).changes > 0;
  }

  applyDeliveryAck(noteId, targetNodeId, state, failureReason = null) {
    const id = uuid(noteId, 'note_id');
    const target = requiredText(targetNodeId, 'target_node_id', 256).toLowerCase();
    const nextState = requiredText(state, 'state', 32).toLowerCase();
    if (!DELIVERY_STATES.has(nextState) || !['delivered', 'read', 'failed', 'expired'].includes(nextState)) {
      throw Object.assign(new TypeError('ack state is invalid'), { code: 'INVALID_ARGUMENT' });
    }
    const current = this.db.prepare('SELECT state FROM node_note_deliveries WHERE note_id = ? AND target_node_id = ?').get(id, target);
    if (!current) return false;
    if (current.state === 'read' || (current.state === 'delivered' && nextState === 'failed')) return true;
    const at = new Date(this.now()).toISOString();
    this.db.prepare(`UPDATE node_note_deliveries SET
      state = ?,
      delivered_at = CASE WHEN ? IN ('delivered','read') THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
      read_at = CASE WHEN ? = 'read' THEN COALESCE(read_at, ?) ELSE read_at END,
      failure_reason = ?, lease_owner = NULL, lease_expires_at = NULL
      WHERE note_id = ? AND target_node_id = ?`).run(
      nextState, nextState, at, nextState, at,
      nextState === 'failed' ? (optionalText(failureReason, 500) || 'delivery_failed') : null,
      id, target,
    );
    this._applyRetentionIfFullyRead(id);
    return true;
  }

  markRead(noteId, localNodeId, { agentId = null } = {}) {
    const id = uuid(noteId, 'note_id');
    const local = requiredText(localNodeId, 'local_node_id', 256).toLowerCase();
    const agent = agentId ? uuid(agentId, 'agent_id') : null;
    const note = this.db.prepare('SELECT * FROM node_notes WHERE note_id = ?').get(id);
    if (!note) throw Object.assign(new Error('Note not found'), { code: 'NOTE_NOT_FOUND' });
    const agentRows = this.db.prepare('SELECT * FROM node_note_agent_deliveries WHERE note_id = ? AND node_id = ?').all(id, local);
    const delivery = this.db.prepare('SELECT * FROM node_note_deliveries WHERE note_id = ? AND target_node_id = ?').get(id, local);
    const nowIso = new Date(this.now()).toISOString();
    if (agentRows.length > 0) {
      // Agent-addressed: only a named agent may consume it, and each agent
      // keeps its own read state.
      const mine = agent ? agentRows.find((row) => row.agent_id === agent) : null;
      if (!mine) {
        throw Object.assign(new Error(agent
          ? 'Note is addressed to another agent on this machine'
          : 'Note is addressed to an agent; pass as_agent to acknowledge it'), { code: 'NOTE_NOT_RECIPIENT' });
      }
      const readAt = mine.read_at || nowIso;
      this.db.prepare(`UPDATE node_note_agent_deliveries SET state = 'read', read_at = ?,
        delivered_at = COALESCE(delivered_at, ?) WHERE note_id = ? AND node_id = ? AND agent_id = ?`)
        .run(readAt, readAt, id, local, agent);
      const unreadAgents = this.db.prepare(`SELECT COUNT(*) AS count FROM node_note_agent_deliveries
        WHERE note_id = ? AND node_id = ? AND state != 'read'`).get(id, local)?.count || 0;
      let machineReadNow = false;
      if (unreadAgents === 0 && delivery && delivery.state !== 'read') {
        this.db.prepare(`UPDATE node_note_deliveries SET state = 'read', delivered_at = COALESCE(delivered_at, ?),
          read_at = COALESCE(read_at, ?), failure_reason = NULL WHERE note_id = ? AND target_node_id = ?`)
          .run(readAt, readAt, id, local);
        machineReadNow = true;
      }
      this._applyRetentionIfFullyRead(id);
      return {
        noteId: id, threadId: note.thread_id, fromNodeId: note.from_node_id,
        fromAgentId: note.from_agent_id || null, agentId: agent,
        readAt, alreadyRead: Boolean(mine.read_at),
        sendAck: machineReadNow && note.from_node_id !== local,
      };
    }
    if (!delivery) throw Object.assign(new Error('Note is not addressed to this node'), { code: 'NOTE_NOT_RECIPIENT' });
    const readAt = delivery.read_at || nowIso;
    this.db.prepare(`UPDATE node_note_deliveries SET state = 'read', delivered_at = COALESCE(delivered_at, ?),
      read_at = ?, failure_reason = NULL WHERE note_id = ? AND target_node_id = ?`).run(readAt, readAt, id, local);
    this._applyRetentionIfFullyRead(id);
    return {
      noteId: id, threadId: note.thread_id, fromNodeId: note.from_node_id,
      fromAgentId: note.from_agent_id || null, agentId: agent,
      readAt, alreadyRead: Boolean(delivery.read_at),
      sendAck: note.from_node_id !== local,
    };
  }

  _applyRetentionIfFullyRead(noteId) {
    const remaining = (this.db.prepare(`SELECT COUNT(*) AS count FROM node_note_deliveries
      WHERE note_id = ? AND state != 'read'`).get(noteId)?.count || 0)
      + (this.db.prepare(`SELECT COUNT(*) AS count FROM node_note_agent_deliveries
      WHERE note_id = ? AND state != 'read'`).get(noteId)?.count || 0);
    if (remaining > 0) return;
    const latest = this.db.prepare(`SELECT MAX(read_at) AS read_at FROM (
      SELECT read_at FROM node_note_deliveries WHERE note_id = ?
      UNION ALL SELECT read_at FROM node_note_agent_deliveries WHERE note_id = ?)`).get(noteId, noteId)?.read_at;
    const base = Number.isFinite(Date.parse(latest)) ? Date.parse(latest) : this.now();
    const expiresAt = new Date(base + NODE_NOTE_READ_RETENTION_MS).toISOString();
    this.db.prepare('UPDATE node_notes SET expires_at = COALESCE(expires_at, ?) WHERE note_id = ?').run(expiresAt, noteId);
  }

  participantAddressesForThread(threadId) {
    const id = uuid(threadId, 'thread_id');
    const rows = this.db.prepare(`SELECT participant_node_ids_json, participant_addresses_json FROM node_notes
      WHERE thread_id = ? ORDER BY created_at ASC`).all(id);
    if (rows.length === 0) return null;
    const addresses = new Set();
    for (const row of rows) {
      const list = row.participant_addresses_json
        ? parseJson(row.participant_addresses_json, [])
        : parseJson(row.participant_node_ids_json, []);
      for (const value of list) addresses.add(String(value).toLowerCase());
    }
    return [...addresses];
  }

  participantsForThread(threadId) {
    const id = uuid(threadId, 'thread_id');
    const row = this.db.prepare(`SELECT participant_node_ids_json FROM node_notes
      WHERE thread_id = ? ORDER BY created_at ASC LIMIT 1`).get(id);
    return row ? parseJson(row.participant_node_ids_json, []) : null;
  }

  // Unread for a machine view: delivered to this machine and not addressed to
  // a specific agent here. Unread for an agent view adds that agent's own
  // inbox rows, so two agents on one machine never consume each other's notes.
  _unreadSql(agentId) {
    const machine = `(EXISTS (SELECT 1 FROM node_note_deliveries ud
        WHERE ud.note_id = n.note_id AND ud.target_node_id = ? AND ud.state = 'delivered')
      AND NOT EXISTS (SELECT 1 FROM node_note_agent_deliveries ad
        WHERE ad.note_id = n.note_id AND ad.node_id = ?))`;
    if (!agentId) return machine;
    return `(${machine} OR EXISTS (SELECT 1 FROM node_note_agent_deliveries md
        WHERE md.note_id = n.note_id AND md.node_id = ? AND md.agent_id = ? AND md.state = 'delivered'))`;
  }

  _unreadParams(local, agentId) {
    return agentId ? [local, local, local, agentId] : [local, local];
  }

  list({ localNodeId, agentId = null, unreadOnly = false, threadId = null, nodeId = null, limit = 50, offset = 0 } = {}) {
    this.cleanupExpired();
    const local = requiredText(localNodeId, 'local_node_id', 256).toLowerCase();
    const agent = agentId ? uuid(agentId, 'agent_id') : null;
    const clauses = [];
    const params = [];
    if (threadId) { clauses.push('n.thread_id = ?'); params.push(uuid(threadId, 'thread_id')); }
    if (nodeId) {
      const node = requiredText(nodeId, 'node_id', 256).toLowerCase();
      clauses.push(`(n.from_node_id = ? OR EXISTS (
        SELECT 1 FROM node_note_deliveries nd WHERE nd.note_id = n.note_id AND nd.target_node_id = ?
      ))`);
      params.push(node, node);
    }
    if (unreadOnly) {
      clauses.push(this._unreadSql(agent));
      params.push(...this._unreadParams(local, agent));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const rows = this.db.prepare(`SELECT n.* FROM node_notes n ${where}
      ORDER BY n.created_at DESC, n.note_id DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
    const deliveryQuery = this.db.prepare('SELECT * FROM node_note_deliveries WHERE note_id = ? ORDER BY target_node_id');
    const agentDeliveryQuery = this.db.prepare('SELECT * FROM node_note_agent_deliveries WHERE note_id = ? ORDER BY node_id, agent_id');
    return rows.map((row) => {
      const deliveries = deliveryQuery.all(row.note_id).map((delivery) => ({
        noteId: delivery.note_id,
        targetNodeId: delivery.target_node_id,
        deliveredAt: delivery.delivered_at,
        readAt: delivery.read_at,
        failureReason: delivery.failure_reason,
        state: delivery.state,
        attempts: delivery.attempts,
      }));
      const agentDeliveries = agentDeliveryQuery.all(row.note_id).map((delivery) => ({
        nodeId: delivery.node_id,
        agentId: delivery.agent_id,
        deliveredAt: delivery.delivered_at,
        readAt: delivery.read_at,
        state: delivery.state,
      }));
      const localAgentRows = agentDeliveries.filter((delivery) => delivery.nodeId === local);
      const machineUnread = localAgentRows.length === 0
        && deliveries.some((delivery) => delivery.targetNodeId === local && delivery.state === 'delivered');
      const agentUnread = Boolean(agent)
        && localAgentRows.some((delivery) => delivery.agentId === agent && delivery.state === 'delivered');
      return {
        noteId: row.note_id,
        threadId: row.thread_id,
        fromNodeId: row.from_node_id,
        fromAgentId: row.from_agent_id || null,
        fromAgentKind: row.from_agent_kind || null,
        fromAddress: formatNoteAddress({ nodeId: row.from_node_id, agentId: row.from_agent_id }),
        accountId: row.account_id,
        noteType: row.note_type,
        body: row.body,
        evidence: parseJson(row.evidence_json, []),
        participantNodeIds: parseJson(row.participant_node_ids_json, []),
        participantAddresses: row.participant_addresses_json ? parseJson(row.participant_addresses_json, []) : null,
        targetAgents: parseJson(row.target_agents_json, []),
        addressedTo: localAgentRows.length > 0 ? 'agent' : 'node',
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        threadState: this.threadState(row.thread_id),
        deliveries,
        agentDeliveries,
        unread: machineUnread || agentUnread,
      };
    });
  }

  // Cheap per-call count for the inbox hint on every MCP reply: one indexed
  // query, no retention sweep.
  unreadCount(localNodeId, { agentId = null } = {}) {
    const local = requiredText(localNodeId, 'local_node_id', 256).toLowerCase();
    const agent = agentId ? uuid(agentId, 'agent_id') : null;
    return Number(this.db.prepare(`SELECT COUNT(*) AS unread FROM node_notes n WHERE ${this._unreadSql(agent)}`)
      .get(...this._unreadParams(local, agent))?.unread || 0);
  }

  unreadSummary(localNodeId, { agentId = null } = {}) {
    this.cleanupExpired();
    const local = requiredText(localNodeId, 'local_node_id', 256).toLowerCase();
    const agent = agentId ? uuid(agentId, 'agent_id') : null;
    const row = this.db.prepare(`SELECT COUNT(*) AS unread, MIN(n.created_at) AS oldest
      FROM node_notes n WHERE ${this._unreadSql(agent)}`).get(...this._unreadParams(local, agent));
    const oldestMs = row?.oldest ? Date.parse(row.oldest) : NaN;
    return {
      unreadNotes: Number(row?.unread || 0),
      oldestUnreadAt: row?.oldest || null,
      oldestUnreadAgeMs: Number.isFinite(oldestMs) ? Math.max(0, this.now() - oldestMs) : null,
      ...(agent ? { agentId: agent } : {}),
    };
  }
}

let singleton = null;

export function getNodeNoteStore() {
  const db = getDb();
  if (!singleton || singleton.db !== db) singleton = new NodeNoteStore(db);
  return singleton;
}

export function __resetNodeNoteStoreForTests() {
  singleton = null;
}
