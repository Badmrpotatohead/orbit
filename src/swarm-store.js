import { createHash, randomUUID } from 'node:crypto';

// This ledger replaces unattended note budgets ONLY for owner-approved swarms.
// No note, MCP argument, or renderer-supplied receipt can create this binding.
export function ensureSwarmSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS orbit_swarms (
    id TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL, state TEXT NOT NULL,
    plan_json TEXT NOT NULL, runtime_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orbit_swarm_threads (
    thread_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, state TEXT NOT NULL,
    deadline REAL NOT NULL, members_json TEXT NOT NULL
  );`);
}

export function swarmThreadPolicy(db, threadId, now = Date.now()) {
  // Avoid schema writes in the hot note path and preserve old stores.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'orbit_swarm_threads'").get()) return null;
  const row = db.prepare('SELECT * FROM orbit_swarm_threads WHERE thread_id = ?').get(threadId);
  if (!row) return null;
  return { swarmId: row.swarm_id, active: row.state === 'running' && now < row.deadline,
    deadline: row.deadline, members: JSON.parse(row.members_json) };
}

export function bindSwarmThread(db, { threadId, id, state, deadline, members }) {
  ensureSwarmSchema(db);
  db.prepare(`INSERT INTO orbit_swarm_threads VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET state=excluded.state, deadline=excluded.deadline,
    members_json=excluded.members_json
    WHERE orbit_swarm_threads.state IN ('running', 'starting') OR excluded.state NOT IN ('running', 'starting')`).run(threadId, id, state, deadline, JSON.stringify(members));
}

const text = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
};
const positive = (value, name, zero = false) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || (zero ? value < 0 : value <= 0)) throw new Error(`${name} must be ${zero ? 'nonnegative' : 'positive'}`);
  return value;
};
export function validateSwarmLimits(value) {
  const g = value || {};
  return {
    wallClockMs: positive(g.wallClockMs, 'wallClockMs'),
    totalTokens: positive(g.totalTokens, 'totalTokens'),
    spendUsd: positive(g.spendUsd, 'spendUsd', true),
    perMemberTokens: g.perMemberTokens == null ? null : positive(g.perMemberTokens, 'perMemberTokens'),
    endAt: g.endAt == null ? null : positive(g.endAt, 'endAt'),
  };
}
export function normalizeSwarmPlan(input) {
  if (!input || Object.keys(input).some(k => !['goal', 'members', 'guardrails', 'queueMembers'].includes(k))) throw new Error('Only plan fields are accepted; approval cannot be supplied.');
  if (!Array.isArray(input.members) || !input.members.length) throw new Error('At least one member is required');
  const members = input.members.map((m, index) => ({
    id: `member-${index + 1}`, agentId: text(m.agentId, 'agentId'), modelId: text(m.modelId, 'modelId'),
    nodeId: text(m.nodeId, 'nodeId').toLowerCase(), project: text(m.project, 'project'),
    workspaceRoot: text(m.workspaceRoot, 'workspaceRoot'), role: text(m.role, 'role'),
  }));
  const queueMembers = input.queueMembers ?? [];
  if (!Array.isArray(queueMembers) || queueMembers.some(id => !members.some(m => m.id === id))) throw new Error('queueMembers must name plan member IDs (member-1, member-2, …)');
  return { goal: text(input.goal, 'goal'), members, guardrails: validateSwarmLimits(input.guardrails), queueMembers: [...new Set(queueMembers)] };
}
export const swarmPlanDigest = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

export class SwarmStore {
  constructor(db) { this.db = db; ensureSwarmSchema(db); }
  propose(input) {
    const plan = normalizeSwarmPlan(input);
    const row = { id: randomUUID(), threadId: randomUUID(), state: 'proposed', plan,
      runtime: { members: plan.members.map(m => ({ ...m, state: 'pending', tokens: null, spendUsd: 0 })), startedAt: null } };
    this.save(row); return row;
  }
  save(s) {
    this.db.prepare(`INSERT INTO orbit_swarms VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, plan_json=excluded.plan_json, runtime_json=excluded.runtime_json`)
      .run(s.id, s.threadId, s.state, JSON.stringify(s.plan), JSON.stringify(s.runtime));
    return s;
  }
  get(id) {
    const r = this.db.prepare('SELECT * FROM orbit_swarms WHERE id=?').get(id);
    return r ? { id: r.id, threadId: r.thread_id, state: r.state, plan: JSON.parse(r.plan_json), runtime: JSON.parse(r.runtime_json) } : null;
  }
  list() { return this.db.prepare('SELECT id FROM orbit_swarms ORDER BY rowid DESC').all().map(r => this.get(r.id)); }
}
