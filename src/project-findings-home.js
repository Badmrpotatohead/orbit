import { createHash, randomUUID } from 'node:crypto';

import {
  addProjectFinding,
  attachDecisionReplacements,
  ensureProjectFindingsSchema,
  fingerprintFinding,
  recordProjectFindingEvidenceEvent,
  rewriteProjectFindingEvidencePath,
  searchProjectFindings,
  supersedeProjectDecision,
} from './project-findings.js';
import { addAutoCapturedFinding } from './project-findings-auto-capture.js';

export const FINDINGS_RELAY_FRAME_TYPE = 'findings:relay';
export const FINDINGS_HOME_SETTING_KEY = 'findings.homeNode';
export const FINDINGS_HOME_ATTENTION_KEY = 'findings.homeAttention';
// 2026-09-13: seven Electron two-node fixtures completed in 793 ms; the
// slowest operation was 38.4 ms. Reads use a 1.5 s ceiling to leave relay
// headroom while preserving the prompt's non-blocking dispatch requirement;
// writes use 10 s because they spool rather than fail after that ceiling.
export const FINDINGS_HOME_READ_TIMEOUT_MS = 1_500;
export const FINDINGS_HOME_WRITE_TIMEOUT_MS = 10_000;
// A page stays below the generic 10,000-character MCP backstop including its
// envelope; the 43-row transport reproduction measured a 54,802-char reply.
const FINDINGS_TRANSFER_CHARS = 6_000;

function payloadDigest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function payloadPages(value) {
  const pages = [];
  for (let offset = 0; offset < value.length; offset += FINDINGS_TRANSFER_CHARS) {
    pages.push(value.slice(offset, offset + FINDINGS_TRANSFER_CHARS));
  }
  return pages.length ? pages : [''];
}

export async function fetchFindingsInventory(request) {
  let first;
  const parts = [];
  for (let index = 0; ; index += 1) {
    const page = await request(index);
    if (page?.error) return page;
    if (!first) first = page;
    if (!Number.isSafeInteger(first.totalChunks) || first.totalChunks < 1
        || !Number.isSafeInteger(first.totalChars) || first.totalChars < 0
        || !Number.isSafeInteger(first.count) || first.count < 0
        || !/^[0-9a-f]{64}$/i.test(first.digest || '')
        || page.index !== index || page.totalChunks !== first.totalChunks
        || page.digest !== first.digest || page.totalChars !== first.totalChars
        || page.count !== first.count || page.nodeId !== first.nodeId
        || page.projectId !== first.projectId || typeof page.data !== 'string') {
      return { error: 'inventory_incomplete' };
    }
    parts.push(page.data);
    if (index + 1 === first.totalChunks) break;
  }
  const serialized = parts.join('');
  if (serialized.length !== first.totalChars || payloadDigest(serialized) !== first.digest) {
    return { error: 'inventory_incomplete' };
  }
  let findings;
  try { findings = JSON.parse(serialized); } catch { return { error: 'inventory_incomplete' }; }
  if (!Array.isArray(findings)) return { error: 'project_identity_mismatch', check: 'findings_shape' };
  if (findings.length !== first.count) return { error: 'inventory_incomplete' };
  return { nodeId: first.nodeId, projectId: first.projectId, count: first.count, findings };
}

const FINDING_COLUMNS = Object.freeze([
  'id', 'project_id', 'project', 'assertion', 'detail', 'kind', 'scope', 'evidence', 'status',
  'status_reason', 'origin_run', 'origin_runner', 'observed_commit',
  'observed_commit_source', 'fingerprint', 'distinct_override', 'created_at', 'updated_at',
  'brief_count', 'cite_count', 'last_cited_run', 'checked_commit',
  // #8614 — decision status travels with the row on migration and home moves.
  'decision_status', 'superseded_by', 'superseded_at', 'superseded_reason', 'superseded_actor',
]);

function text(value) {
  return String(value || '').trim();
}

function normalizedNodeId(value) {
  return text(value).toLowerCase();
}

function authorityClass(authority) {
  return typeof authority === 'string' ? authority : authority?.authority;
}

function authorityCredential(authority, forwardedCredential) {
  if (forwardedCredential) return forwardedCredential;
  return authority && typeof authority === 'object'
    ? { delegationAuthority: authority }
    : null;
}

function parseEvidence(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value || '[]'); } catch { return []; }
}

function runRecord(runId, runner) {
  return {
    id: runId == null ? null : Number(runId),
    claimed_by: runner || null,
    metadata: JSON.stringify({ agentPromptComposition: { runner: runner || null } }),
  };
}

function serializeFindingRow(row) {
  const result = {};
  for (const column of FINDING_COLUMNS) result[column] = row[column] ?? null;
  return result;
}

export function ensureProjectFindingsHomeSchema(db, { projects = null } = {}) {
  ensureProjectFindingsSchema(db, { projects });
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_findings_spool (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT,
      project TEXT NOT NULL,
      home_node_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      operation TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(project_id, fingerprint)
    );
    CREATE TABLE IF NOT EXISTS project_findings_cache_state (
      project_id TEXT,
      project TEXT,
      home_node_id TEXT NOT NULL,
      last_refreshed_at TEXT,
      degraded TEXT,
      pending_changes INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS project_findings_home_state (
      project_id TEXT,
      project TEXT,
      mode TEXT NOT NULL DEFAULT 'active',
      move_id TEXT,
      target_node_id TEXT,
      staged_snapshot TEXT
    );
    CREATE TABLE IF NOT EXISTS project_findings_transfer_chunks (
      project_id TEXT NOT NULL,
      transfer_id TEXT NOT NULL,
      part INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (project_id, transfer_id, part)
    );
  `);
  for (const [table, key] of [['project_findings_spool', 'project_id'], ['project_findings_cache_state', 'project_id'], ['project_findings_home_state', 'project_id']]) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    if (!columns.has(key)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${key} TEXT`);
  }
  if (projects && typeof projects === 'object') {
    for (const [slug, project] of Object.entries(projects)) {
      const projectId = text(project?.id);
      if (!projectId) continue;
      for (const table of ['project_findings_spool', 'project_findings_cache_state', 'project_findings_home_state']) {
        db.prepare(`UPDATE ${table} SET project_id = ? WHERE project = ? AND project_id IS NULL`).run(projectId, slug);
      }
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_project_findings_spool_project_sequence
      ON project_findings_spool(project, sequence);
    CREATE INDEX IF NOT EXISTS idx_project_findings_spool_project_id_sequence
      ON project_findings_spool(project_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_project_findings_cache_state_project_id
      ON project_findings_cache_state(project_id);
    CREATE INDEX IF NOT EXISTS idx_project_findings_home_state_project_id
      ON project_findings_home_state(project_id);
  `);
}

export function chooseFindingsHomeNode(counts = []) {
  return (Array.isArray(counts) ? counts : [])
    .map(entry => ({ nodeId: normalizedNodeId(entry?.nodeId), count: Math.max(0, Number(entry?.count) || 0) }))
    .filter(entry => entry.nodeId)
    .sort((left, right) => right.count - left.count || left.nodeId.localeCompare(right.nodeId))[0] || null;
}

export function resolveFindingsHomeChoice(counts = [], { persistedHome = null, assignmentComplete = false } = {}) {
  const normalizedPersisted = normalizedNodeId(persistedHome);
  if (assignmentComplete && normalizedPersisted) {
    return (Array.isArray(counts) ? counts : []).find(entry => normalizedNodeId(entry?.nodeId) === normalizedPersisted) || null;
  }
  return chooseFindingsHomeNode(counts);
}

export function assertProjectFindingsWriteAuthority({ project, localNodeId, homeNodeId, mode = 'active' } = {}) {
  const local = normalizedNodeId(localNodeId);
  const home = normalizedNodeId(homeNodeId);
  if (!local || !home || local !== home || mode !== 'active') {
    const reason = mode !== 'active'
      ? `Findings writes for '${project}' are paused while wiki home is moving.`
      : `This node is a read cache for '${project}'; writes are accepted only by home node ${home || 'unknown'}.`;
    return { error: 'not_findings_home', reason, homeNodeId: home || null };
  }
  return null;
}

export function projectFindingsSyncState(db, { project, projectId = null, homeNodeId } = {}) {
  ensureProjectFindingsHomeSchema(db);
  const row = projectId
    ? db.prepare('SELECT * FROM project_findings_cache_state WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(projectId, project) || {}
    : db.prepare('SELECT * FROM project_findings_cache_state WHERE project = ?').get(project) || {};
  const waiting = projectId
    ? db.prepare('SELECT COUNT(*) AS n FROM project_findings_spool WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(projectId, project)?.n || 0
    : db.prepare('SELECT COUNT(*) AS n FROM project_findings_spool WHERE project = ?').get(project)?.n || 0;
  return {
    homeNodeId: normalizedNodeId(homeNodeId || row.home_node_id),
    lastRefreshedAt: row.last_refreshed_at || null,
    degraded: row.degraded || null,
    waitingToSync: Number(waiting),
  };
}

export function describeProjectFindingsSyncState(state = {}, localNodeId = null) {
  const home = normalizedNodeId(state.homeNodeId);
  const local = normalizedNodeId(localNodeId);
  if (state.waitingToSync > 0) {
    return `${state.waitingToSync} change${state.waitingToSync === 1 ? '' : 's'} waiting to sync to ${home}. Orbit will retry when that node reconnects.`;
  }
  if (state.degraded === 'home-unreachable') {
    return `Using cached Wiki information because home node ${home} is unreachable. Check that node's connection.`;
  }
  if (home && home === local) return 'This node is the Wiki home. The information shown here is current.';
  return `Current from home node ${home || 'unknown'}. This cache refreshes whenever the Wiki is opened.`;
}

export function createProjectFindingsNode(options) {
  return new ProjectFindingsNode(options);
}

export class ProjectFindingsNode {
  constructor({ db, nodeId, project, projectId = null, getHomeNode, setHomeNode, setProjectId, transport, recordAttention = null, getConfig = null } = {}) {
    if (!db?.prepare) throw new TypeError('ProjectFindingsNode requires a SQLite database');
    this.db = db;
    this.nodeId = normalizedNodeId(nodeId);
    this.project = text(project);
    this.projectId = text(projectId) || this.project;
    this.setProjectId = typeof setProjectId === 'function' ? setProjectId : () => {};
    this.getHomeNode = typeof getHomeNode === 'function' ? getHomeNode : () => this.nodeId;
    this.setHomeNode = typeof setHomeNode === 'function' ? setHomeNode : () => {};
    this.transport = transport || null;
    this.recordAttention = typeof recordAttention === 'function' ? recordAttention : () => {};
    // Read fresh on every add so a runtime config change applies without
    // recreating this node.
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => null;
    ensureProjectFindingsHomeSchema(db, { projects: { [this.project]: { id: this.projectId } } });
  }

  homeNodeId() {
    return normalizedNodeId(this.getHomeNode() || this.nodeId);
  }

  async _sendTransfer(request, operation, values) {
    const serialized = JSON.stringify({ operation, values });
    const pages = payloadPages(serialized);
    const transferId = randomUUID();
    const metadata = { transferId, totalChunks: pages.length, totalChars: serialized.length, digest: payloadDigest(serialized) };
    for (let index = 0; index < pages.length; index += 1) {
      const accepted = await request('transfer-chunk', { ...metadata, index, data: pages[index] });
      if (accepted?.error) return accepted;
      if (accepted?.received !== index) return { error: 'inventory_incomplete' };
    }
    return request('transfer-commit', metadata);
  }

  _mode() {
    return this.db.prepare('SELECT mode FROM project_findings_home_state WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(this.projectId, this.project)?.mode || 'active';
  }

  _setMode(mode, moveId = null, targetNodeId = null, snapshot = null) {
    const existing = this.db.prepare('SELECT rowid FROM project_findings_home_state WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(this.projectId, this.project);
    const values = [mode, moveId, targetNodeId, snapshot == null ? null : JSON.stringify(snapshot)];
    if (existing) {
      this.db.prepare('UPDATE project_findings_home_state SET project_id = ?, project = ?, mode = ?, move_id = ?, target_node_id = ?, staged_snapshot = ? WHERE rowid = ?')
        .run(this.projectId, this.project, ...values, existing.rowid);
    } else {
      this.db.prepare('INSERT INTO project_findings_home_state (project_id, project, mode, move_id, target_node_id, staged_snapshot) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.projectId, this.project, ...values);
    }
  }

  async directAdd({ finding, runId = null, runner = null, actor = 'findings-home', observedCommit = null, observedCommitSource = null, statusReason = null } = {}) {
    const refusal = assertProjectFindingsWriteAuthority({
      project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId(), mode: this._mode(),
    });
    if (refusal) return refusal;
    if (runner === 'auto-capture') {
      return addAutoCapturedFinding(this.db, {
        project: this.project, projectId: this.projectId, finding, runId, commit: observedCommit,
        projects: this.getConfig()?.projects || {},
      });
    }
    return addProjectFinding(this.db, {
      project: this.project, projectId: this.projectId,
      finding,
      run: runRecord(runId, runner),
      actor,
      observedCommit,
      observedCommitSource,
      statusReason,
    });
  }

  async add({ findings = [], runId = null, runner = null, originNodeId = this.nodeId, actor = 'findings-home', forwardedCredential = null, observedCommit = null, observedCommitSource = null, statusReason = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      const created = [];
      for (const finding of findings) {
        created.push(await this.directAdd({ finding, runId, runner, actor, observedCommit, observedCommitSource, statusReason }));
      }
      return { project: this.project, findings: created };
    }
    const results = [];
    let spooled = false;
    for (const finding of findings) {
      const fingerprint = fingerprintFinding(finding.assertion, finding.evidence);
      const frame = {
        type: FINDINGS_RELAY_FRAME_TYPE,
        operation: 'add',
        project: this.project,
        projectId: this.projectId,
        finding,
        fingerprint,
        origin: { runId, runner, nodeId: normalizedNodeId(originNodeId) },
        actor,
        observedCommit,
        observedCommitSource,
        statusReason,
        forwardedCredential,
      };
      try {
        const response = await this._requestHome(frame);
        results.push(response);
      } catch {
        // An auto-capture candidate must pass the home duplicate check before
        // it exists anywhere. Do not create an unchecked offline projection.
        if (runner === 'auto-capture') {
          results.push({ error: 'wiki_home_unavailable' });
          continue;
        }
        this._spool(frame);
        this._upsertSpooledProjection(finding, { runId, runner, fingerprint });
        results.push({ fingerprint, queued: true });
        spooled = true;
      }
    }
    return { project: this.project, findings: results, ...(spooled ? { spooled: true } : {}) };
  }

  async mark({ id, action, reason = null, runId = null, actor = 'findings-home', originNodeId = this.nodeId, forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      const { markProjectFinding } = await import('./project-findings.js');
      return markProjectFinding(this.db, { project: this.project, projectId: this.projectId, id, action, reason, runId, actor });
    }
    const fingerprint = `mark:${id}:${action}:${runId ?? ''}`;
    const frame = {
      type: FINDINGS_RELAY_FRAME_TYPE, operation: 'mark', project: this.project, projectId: this.projectId,
      id, action, reason, fingerprint, origin: { runId, nodeId: normalizedNodeId(originNodeId) }, actor, forwardedCredential,
    };
    try { return await this._requestHome(frame); }
    catch {
      this._spool(frame);
      return { id, action, queued: true, spooled: true };
    }
  }

  async confirm({ id, checkedCommit, evidenceAncestry = false, forwardedCredential = null } = {}) {
    if (this.homeNodeId() !== this.nodeId) {
      return this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'confirm', project: this.project, projectId: this.projectId,
        id, checkedCommit, evidenceAncestry, forwardedCredential,
      });
    }
    const refusal = assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId(), mode: this._mode() });
    if (refusal) return refusal;
    this.db.prepare("UPDATE project_findings SET status = 'confirmed', status_reason = NULL, checked_commit = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?))")
      .run(checkedCommit, id, this.projectId, this.project);
    if (evidenceAncestry) {
      this.db.prepare("UPDATE project_findings SET observed_commit_source = 'evidence-ancestry' WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?)) AND observed_commit IS NULL")
        .run(id, this.projectId, this.project);
    }
    return { id, status: 'confirmed' };
  }

  async renameEvidencePath({ id, oldPath, newPath, runId = null, actor = 'findings-briefing', forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      return rewriteProjectFindingEvidencePath(this.db, {
        project: this.project, projectId: this.projectId, id, oldPath, newPath, runId, actor,
      });
    }
    return this._requestHome({
      type: FINDINGS_RELAY_FRAME_TYPE, operation: 'rename-evidence', project: this.project, projectId: this.projectId,
      id, oldPath, newPath, runId, actor, forwardedCredential,
    });
  }

  async recordEvidenceEvent({ id, reason, runId = null, actor = 'findings-briefing', forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      return recordProjectFindingEvidenceEvent(this.db, {
        project: this.project, projectId: this.projectId, id, reason, runId, actor,
      });
    }
    return this._requestHome({
      type: FINDINGS_RELAY_FRAME_TYPE, operation: 'evidence-event', project: this.project, projectId: this.projectId,
      id, reason, runId, actor, forwardedCredential,
    });
  }

  async recordBrief(ids = [], { runId = null, briefedAt = null, forwardedCredential = null } = {}) {
    if (this.homeNodeId() !== this.nodeId) {
      return this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'briefed', project: this.project, projectId: this.projectId,
        ids, runId, briefedAt, forwardedCredential,
      });
    }
    const refusal = assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId(), mode: this._mode() });
    if (refusal) return refusal;
    const update = this.db.prepare(`UPDATE project_findings
      SET brief_count = brief_count + 1, last_briefed_at = COALESCE(?, last_briefed_at),
        last_briefed_run = COALESCE(?, last_briefed_run), archived_at = NULL
      WHERE (project_id = ? OR (project_id IS NULL AND project = ?)) AND id = ?`);
    for (const id of ids) update.run(briefedAt, runId, this.projectId, this.project, id);
    return { briefed: ids.length };
  }

  async search({ query = '', paths = [], scope = null, status = null, includeArchived = false, limit = 10, forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      return { findings: searchProjectFindings(this.db, { project: this.project, projectId: this.projectId, projectSlug: this.project, query, paths, scope, status, includeArchived, limit }), degraded: null, sync: this.syncState() };
    }
    try {
      const response = await this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'search', project: this.project, projectId: this.projectId,
        query, paths, scope, status, includeArchived, limit, forwardedCredential,
      }, FINDINGS_HOME_READ_TIMEOUT_MS);
      const inventory = await fetchFindingsInventory(index => this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'inventory', project: this.project,
        projectId: this.projectId, index, forwardedCredential,
      }, FINDINGS_HOME_READ_TIMEOUT_MS));
      if (inventory?.error) throw Object.assign(new Error(inventory.error), { code: inventory.error });
      this._refreshCache(inventory.findings);
      this._recordCacheState(null);
      return { findings: response.findings || [], degraded: null, sync: this.syncState() };
    } catch (error) {
      this._recordCacheState('home-unreachable', false);
      return {
        findings: searchProjectFindings(this.db, { project: this.project, projectId: this.projectId, projectSlug: this.project, query, paths, scope, status, includeArchived, limit }),
        degraded: 'home-unreachable',
        error: error?.message || String(error),
        sync: this.syncState(),
      };
    }
  }

  // #8614 — a supersession is applied only at the home node, after the caller
  // raised and passed its confirmation card. It is never spooled: an offline
  // home refuses rather than leaving two nodes disagreeing about what is current.
  async supersedeDecision({ id, replacedBy, reason, actor = 'findings-home', forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      const refusal = assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId(), mode: this._mode() });
      if (refusal) return refusal;
      return supersedeProjectDecision(this.db, { project: this.project, projectId: this.projectId, id, replacedBy, reason, actor });
    }
    try {
      return await this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'supersede-decision', project: this.project, projectId: this.projectId,
        id, replacedBy, reason, actor, forwardedCredential,
      });
    } catch (error) {
      return { error: 'wiki_home_unavailable', reason: error?.message || String(error) };
    }
  }

  // #8614 — decision reads search the home's rows (both statuses unless asked)
  // and fall back to this node's cache, flagged degraded, like search().
  async decisions({ query = '', paths = [], decision = 'any', limit = 10, forwardedCredential = null } = {}) {
    if (!['any', 'active', 'superseded'].includes(decision)) decision = 'any';
    const local = () => attachDecisionReplacements(this.db, searchProjectFindings(this.db, {
      project: this.project, projectId: this.projectId, projectSlug: this.project, query, paths, decision, limit,
    }));
    if (this.homeNodeId() === this.nodeId) return { decisions: local(), degraded: null };
    try {
      const response = await this._requestHome({
        type: FINDINGS_RELAY_FRAME_TYPE, operation: 'decisions', project: this.project, projectId: this.projectId,
        query, paths, decision, limit, forwardedCredential,
      }, FINDINGS_HOME_READ_TIMEOUT_MS);
      if (response?.error) throw Object.assign(new Error(response.error), { code: response.error });
      return { decisions: response.decisions || [], degraded: null };
    } catch (error) {
      return { decisions: local(), degraded: 'home-unreachable', error: error?.message || String(error) };
    }
  }

  async pilot(projectConfig, { forwardedCredential = null } = {}) {
    if (this.homeNodeId() === this.nodeId) {
      const { getProjectFindingsPilotSummary } = await import('./project-findings-wiki.js');
      return getProjectFindingsPilotSummary(this.db, { project: this.project, projectId: this.projectId, projectConfig });
    }
    return this._requestHome({
      type: FINDINGS_RELAY_FRAME_TYPE,
      operation: 'pilot',
      project: this.project,
      projectId: this.projectId,
      projectConfig,
      forwardedCredential,
    }, FINDINGS_HOME_READ_TIMEOUT_MS);
  }

  syncState() {
    return {
      ...projectFindingsSyncState(this.db, { project: this.project, projectId: this.projectId, homeNodeId: this.homeNodeId() }),
      isHome: this.homeNodeId() === this.nodeId,
    };
  }

  async replaySpool({ forwardedCredential = null } = {}) {
    const rows = this.db.prepare('SELECT sequence, operation, fingerprint FROM project_findings_spool WHERE project_id = ? OR (project_id IS NULL AND project = ?) ORDER BY sequence').all(this.projectId, this.project);
    let acknowledged = 0;
    for (const row of rows) {
      const frame = JSON.parse(row.operation);
      frame.forwardedCredential = forwardedCredential || frame.forwardedCredential || null;
      try {
        await this._requestHome(frame);
      } catch {
        break;
      }
      this.db.prepare('DELETE FROM project_findings_spool WHERE sequence = ?').run(row.sequence);
      this.db.prepare("DELETE FROM project_findings WHERE (project_id = ? OR (project_id IS NULL AND project = ?)) AND fingerprint = ? AND scope = 'spooled'").run(this.projectId, this.project, row.fingerprint);
      acknowledged += 1;
    }
    this._recordCacheState(null, false);
    return { acknowledged, remaining: this.syncState().waitingToSync };
  }

  exportSnapshot() {
    return this.db.prepare('SELECT * FROM project_findings WHERE project_id = ? OR (project_id IS NULL AND project = ?) ORDER BY created_at, id').all(this.projectId, this.project).map(serializeFindingRow);
  }

  importSnapshot(rows = []) {
    let created = 0;
    let matched = 0;
    for (const row of rows) {
      const fingerprint = row.fingerprint || fingerprintFinding(row.assertion, parseEvidence(row.evidence));
      const exists = this.db.prepare('SELECT id FROM project_findings WHERE (project_id = ? OR (project_id IS NULL AND project = ?)) AND fingerprint = ?').get(this.projectId, this.project, fingerprint);
      if (exists) matched += 1;
      else { this._importRow({ ...row, fingerprint }); created += 1; }
    }
    return { created, matched, count: this.exportSnapshot().length };
  }

  assignHome(homeNodeId, attention = null) {
    this.setHomeNode(normalizedNodeId(homeNodeId));
    if (attention) this.recordAttention(attention);
    return { project: this.project, homeNodeId: this.homeNodeId() };
  }

  async linkIdentity(sharedId, { authority = null, confirmed = false } = {}) {
    const id = text(sharedId);
    if (authorityClass(authority) !== 'operator') return { error: 'operator_required' };
    if (confirmed !== true) return { error: 'confirmation_required' };
    if (!id) return { error: 'project_id_required' };
    const previousId = this.projectId;
    const tables = ['project_findings', 'project_findings_events', 'project_findings_runs',
      'project_findings_briefing_cursors', 'project_findings_spool', 'project_findings_seen_again',
      'project_findings_cache_state', 'project_findings_home_state'];
    const transaction = this.db.transaction(() => {
      for (const table of tables) {
        const columns = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
        if (columns.has('project_id')) this.db.prepare(`UPDATE ${table} SET project_id = ? WHERE project_id = ? OR (project_id IS NULL AND project = ?)`)
          .run(id, previousId, this.project);
      }
      this.setProjectId(id);
      this.projectId = id;
    });
    transaction();
    return { linked: true, project: this.project, previousProjectId: previousId, projectId: id };
  }

  async linkIdentityAcrossNode(targetNodeId, { sharedId = this.projectId, authority = null, confirmed = false, forwardedCredential = null } = {}) {
    if (authorityClass(authority) !== 'operator') return { error: 'operator_required' };
    if (confirmed !== true) return { error: 'confirmation_required' };
    if (!this.transport?.request) return { error: 'home_unreachable' };
    const target = normalizedNodeId(targetNodeId);
    if (!target || target === this.nodeId) return { error: 'invalid_target' };
    const credential = authorityCredential(authority, forwardedCredential);
    const request = async (operation, values = {}) => this.transport.request(target, {
      type: FINDINGS_RELAY_FRAME_TYPE,
      operation,
      project: this.project,
      projectId: this.projectId,
      ...values,
      forwardedCredential: credential,
    });
    const response = await request('link-identity', { sharedId, confirmed: true });
    if (response?.error) return response;
    const linked = await this.linkIdentity(sharedId, { authority, confirmed: true });
    if (linked.error) return linked;
    const remote = await fetchFindingsInventory(index => request('inventory', { index }));
    if (remote?.error) return remote;
    if (remote?.projectId !== this.projectId) return { error: 'project_identity_mismatch', check: 'project_id', conflictingNodeId: target };
    if (remote?.nodeId !== target) return { error: 'project_identity_mismatch', check: 'node_id', conflictingNodeId: target };
    if (!Array.isArray(remote?.findings)) return { error: 'project_identity_mismatch', check: 'findings_shape', conflictingNodeId: target };
    const local = { nodeId: this.nodeId, count: this.exportSnapshot().length, findings: this.exportSnapshot() };
    const counts = [local, remote].map(({ nodeId, count }) => ({ nodeId, count }));
    // An explicit operator link is a fresh election. In particular, an old
    // self-only assignmentComplete cannot pin this node as home.
    const homeNodeId = chooseFindingsHomeNode(counts).nodeId;
    const losingNodeId = homeNodeId === this.nodeId ? target : this.nodeId;
    const roster = [this.nodeId, target].sort();
    const pendingAttention = {
      homeNode: homeNodeId,
      counts,
      roster,
      assignmentComplete: false,
      message: `Wiki home merge to ${homeNodeId} is in progress.`,
    };
    let loserRows;
    if (losingNodeId === this.nodeId) {
      this.assignHome(homeNodeId, pendingAttention);
      loserRows = this.exportSnapshot();
    } else {
      const demoted = await request('assign-home', { homeNodeId, attention: pendingAttention });
      if (demoted?.error) return demoted;
      if (demoted?.homeNodeId !== homeNodeId) return { error: 'home_assignment_failed' };
      const settledLoser = await fetchFindingsInventory(index => request('inventory', { index }));
      if (settledLoser?.error) return settledLoser;
      loserRows = settledLoser.findings;
    }
    const winnerRows = homeNodeId === this.nodeId ? this.exportSnapshot() : remote.findings;
    const byFingerprint = new Map();
    for (const row of [...winnerRows, ...loserRows]) {
      const fingerprint = row.fingerprint || fingerprintFinding(row.assertion, parseEvidence(row.evidence));
      if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, { ...row, fingerprint });
    }
    const union = [...byFingerprint.values()];
    const duplicatesCollapsed = winnerRows.length + loserRows.length - union.length;
    const merged = homeNodeId === this.nodeId
      ? this.importSnapshot(union)
      : await this._sendTransfer(request, 'merge-migration', { homeNodeId, findings: union });
    if (merged?.error) return merged;
    const finalHome = homeNodeId === this.nodeId
      ? { findings: this.exportSnapshot() }
      : await fetchFindingsInventory(index => request('inventory', { index }));
    if (finalHome?.error) return finalHome;
    const finalFingerprints = new Set((finalHome.findings || []).map(row => row.fingerprint));
    if (union.some(row => !finalFingerprints.has(row.fingerprint))) return { error: 'merge_verification_failed' };
    const rowsMoved = merged.created;
    const attention = {
      homeNode: homeNodeId,
      counts,
      tieBreak: 'highest findings count, then stable node-id ordering',
      rowsMoved,
      duplicatesCollapsed,
      roster,
      assignmentComplete: true,
      message: `Wiki home set to ${homeNodeId}. Rows moved: ${rowsMoved}; duplicates collapsed: ${duplicatesCollapsed}.`,
    };
    if (homeNodeId === this.nodeId) this.assignHome(homeNodeId, attention);
    else {
      const assigned = await request('assign-home', { homeNodeId, attention });
      if (assigned?.error) return assigned;
    }
    if (losingNodeId === this.nodeId) this.recordAttention(attention);
    else {
      const recorded = await request('assign-home', { homeNodeId, attention });
      if (recorded?.error) return recorded;
    }
    return { linked: true, homeNodeId, rowsMoved, duplicatesCollapsed, counts };
  }

  async receiveFrame(frame, { resolveAuthority } = {}) {
    const linking = frame?.operation === 'link-identity';
    if (frame?.type !== FINDINGS_RELAY_FRAME_TYPE || frame.project !== this.project
        || (!linking && frame.projectId !== this.projectId)) {
      return { error: 'invalid_findings_frame' };
    }
    const authorization = typeof resolveAuthority === 'function'
      ? await resolveAuthority(frame.forwardedCredential || {})
      : { authority: 'unauthenticated' };
    if (!['operator', 'project-agent'].includes(authorization?.authority)
        || (authorization.project && authorization.project !== this.project)) {
      return { error: 'authority_refused', reason: 'The target node could not resolve an authorized caller for this project.' };
    }
    if (frame.operation === 'inventory') {
      const findings = this.exportSnapshot();
      const serialized = JSON.stringify(findings);
      const pages = payloadPages(serialized);
      const index = frame.index ?? 0;
      if (!Number.isSafeInteger(index) || index < 0 || index >= pages.length) return { error: 'inventory_incomplete' };
      return { nodeId: this.nodeId, projectId: this.projectId, count: findings.length,
        index, totalChunks: pages.length, totalChars: serialized.length,
        digest: payloadDigest(serialized), data: pages[index] };
    }
    if (frame.operation === 'transfer-chunk' || frame.operation === 'transfer-commit') {
      if (authorization.authority !== 'operator') return { error: 'operator_required' };
      const transferId = text(frame.transferId);
      const totalChunks = frame.totalChunks;
      if (!/^[0-9a-f-]{36}$/i.test(transferId) || !Number.isSafeInteger(totalChunks) || totalChunks < 1
          || !Number.isSafeInteger(frame.totalChars) || frame.totalChars < 1
          || !/^[0-9a-f]{64}$/i.test(frame.digest)) return { error: 'inventory_incomplete' };
      if (frame.operation === 'transfer-chunk') {
        if (!Number.isSafeInteger(frame.index) || frame.index < 0 || frame.index >= totalChunks
            || typeof frame.data !== 'string' || frame.data.length > FINDINGS_TRANSFER_CHARS) return { error: 'inventory_incomplete' };
        this.db.prepare('INSERT OR IGNORE INTO project_findings_transfer_chunks (project_id, transfer_id, part, data) VALUES (?, ?, ?, ?)')
          .run(this.projectId, transferId, frame.index, frame.data);
        const stored = this.db.prepare('SELECT data FROM project_findings_transfer_chunks WHERE project_id = ? AND transfer_id = ? AND part = ?')
          .get(this.projectId, transferId, frame.index)?.data;
        return stored === frame.data ? { received: frame.index } : { error: 'inventory_incomplete' };
      }
      const rows = this.db.prepare('SELECT part, data FROM project_findings_transfer_chunks WHERE project_id = ? AND transfer_id = ? ORDER BY part')
        .all(this.projectId, transferId);
      if (rows.length !== totalChunks || rows.some((row, index) => row.part !== index)) return { error: 'inventory_incomplete' };
      const serialized = rows.map(row => row.data).join('');
      if (serialized.length !== frame.totalChars || payloadDigest(serialized) !== frame.digest) return { error: 'inventory_incomplete' };
      let payload;
      try { payload = JSON.parse(serialized); } catch { return { error: 'inventory_incomplete' }; }
      if (!['merge-migration', 'move-prepare'].includes(payload?.operation)) return { error: 'invalid_findings_frame' };
      const batch = payload.operation === 'merge-migration' ? payload.values?.findings : payload.values?.snapshot;
      if (!Array.isArray(batch)) return { error: 'inventory_incomplete' };
      const response = await this.receiveFrame({
        type: FINDINGS_RELAY_FRAME_TYPE, project: this.project, projectId: this.projectId,
        operation: payload.operation, ...payload.values,
      }, { resolveAuthority: () => authorization });
      if (!response?.error) this.db.prepare('DELETE FROM project_findings_transfer_chunks WHERE project_id = ? AND transfer_id = ?')
        .run(this.projectId, transferId);
      return response;
    }
    if (frame.operation === 'pilot') {
      if (this.homeNodeId() !== this.nodeId) return { error: 'not_findings_home', reason: `Home node is ${this.homeNodeId()}.` };
      const { getProjectFindingsPilotSummary } = await import('./project-findings-wiki.js');
      return getProjectFindingsPilotSummary(this.db, { project: this.project, projectId: this.projectId, projectConfig: frame.projectConfig || {} });
    }
    if (frame.operation === 'assign-home') {
      if (authorization.authority !== 'operator') return { error: 'operator_required' };
      const assigned = this.assignHome(frame.homeNodeId, frame.attention || null);
      return assigned;
    }
    if (frame.operation === 'link-identity') {
      return this.linkIdentity(frame.sharedId, { authority: authorization.authority, confirmed: frame.confirmed === true });
    }
    if (frame.operation === 'merge-migration') {
      if (authorization.authority !== 'operator') return { error: 'operator_required' };
      if (normalizedNodeId(frame.homeNodeId) !== this.nodeId) return { error: 'wrong_migration_target' };
      if (!Array.isArray(frame.findings)) return { error: 'inventory_incomplete' };
      return this.importSnapshot(frame.findings);
    }
    if (frame.operation === 'add') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return this.directAdd({
        finding: frame.finding, runId: frame.origin?.runId, runner: frame.origin?.runner,
        actor: frame.actor, observedCommit: frame.observedCommit,
        observedCommitSource: frame.observedCommitSource, statusReason: frame.statusReason,
      });
    }
    if (frame.operation === 'mark') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      const { markProjectFinding } = await import('./project-findings.js');
      return markProjectFinding(this.db, { project: this.project, projectId: this.projectId, id: frame.id, action: frame.action, reason: frame.reason, runId: frame.origin?.runId, actor: frame.actor });
    }
    if (frame.operation === 'confirm') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return this.confirm({ id: frame.id, checkedCommit: frame.checkedCommit, evidenceAncestry: frame.evidenceAncestry });
    }
    if (frame.operation === 'rename-evidence') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return rewriteProjectFindingEvidencePath(this.db, {
        project: this.project, projectId: this.projectId, id: frame.id, oldPath: frame.oldPath, newPath: frame.newPath,
        runId: frame.runId, actor: frame.actor,
      });
    }
    if (frame.operation === 'evidence-event') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return recordProjectFindingEvidenceEvent(this.db, {
        project: this.project, projectId: this.projectId, id: frame.id, reason: frame.reason, runId: frame.runId, actor: frame.actor,
      });
    }
    if (frame.operation === 'briefed') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return this.recordBrief(frame.ids || [], { runId: frame.runId, briefedAt: frame.briefedAt });
    }
    if (frame.operation === 'search') {
      if (this.homeNodeId() !== this.nodeId) return { error: 'not_findings_home', reason: `Home node is ${this.homeNodeId()}.` };
      return {
        findings: searchProjectFindings(this.db, {
          project: this.project, projectId: this.projectId, projectSlug: this.project, query: frame.query, paths: frame.paths,
          scope: frame.scope, status: frame.status, includeArchived: frame.includeArchived, limit: frame.limit,
        }),
      };
    }
    if (frame.operation === 'supersede-decision') {
      if (this.homeNodeId() !== this.nodeId) return assertProjectFindingsWriteAuthority({ project: this.project, localNodeId: this.nodeId, homeNodeId: this.homeNodeId() });
      return this.supersedeDecision({ id: frame.id, replacedBy: frame.replacedBy, reason: frame.reason, actor: frame.actor });
    }
    if (frame.operation === 'decisions') {
      if (this.homeNodeId() !== this.nodeId) return { error: 'not_findings_home', reason: `Home node is ${this.homeNodeId()}.` };
      return this.decisions({ query: frame.query, paths: frame.paths, decision: frame.decision, limit: frame.limit });
    }
    if (frame.operation === 'move-prepare') {
      if (authorization.authority !== 'operator' || frame.confirmed !== true) return { error: 'operator_confirmation_required' };
      if (!Array.isArray(frame.snapshot)) return { error: 'inventory_incomplete' };
      const existingFingerprints = this.exportSnapshot().map(row => row.fingerprint).sort();
      const expectedFingerprints = [...new Set([
        ...existingFingerprints,
        ...(frame.snapshot || []).map(row => row.fingerprint || fingerprintFinding(row.assertion, parseEvidence(row.evidence))),
      ])].sort();
      this.importSnapshot(frame.snapshot || []);
      const staged = this.exportSnapshot();
      const fingerprints = staged.map(row => row.fingerprint).sort();
      if (JSON.stringify(fingerprints) !== JSON.stringify(expectedFingerprints)) return { error: 'move_verification_failed' };
      this._setMode('staged', frame.moveId, this.nodeId, staged);
      return { prepared: true, count: staged.length, fingerprintDigest: payloadDigest(JSON.stringify(fingerprints)) };
    }
    if (frame.operation === 'move-commit') {
      if (authorization.authority !== 'operator' || frame.confirmed !== true) return { error: 'operator_confirmation_required' };
      const state = this.db.prepare('SELECT * FROM project_findings_home_state WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(this.projectId, this.project);
      if (state?.move_id === frame.moveId && state.mode === 'active' && this.homeNodeId() === this.nodeId) {
        return { committed: true, count: this.exportSnapshot().length, replayed: true };
      }
      if (!state || state.move_id !== frame.moveId || state.mode !== 'staged') return { error: 'move_not_prepared' };
      const snapshot = JSON.parse(state.staged_snapshot || '[]');
      const currentFingerprints = this.exportSnapshot().map(row => row.fingerprint).sort();
      const stagedFingerprints = snapshot.map(row => row.fingerprint).sort();
      if (JSON.stringify(currentFingerprints) !== JSON.stringify(stagedFingerprints)) return { error: 'move_verification_failed' };
      this.setHomeNode(this.nodeId);
      this._setMode('active', frame.moveId, this.nodeId);
      if (frame.attention) this.recordAttention(frame.attention);
      return { committed: true, count: snapshot.length };
    }
    return { error: 'unsupported_findings_operation' };
  }

  async moveHome(targetNodeId, { authority = null, confirmed = false, forwardedCredential = null } = {}) {
    const target = normalizedNodeId(targetNodeId);
    if (authorityClass(authority) !== 'operator') return { error: 'operator_required' };
    if (confirmed !== true) return { error: 'confirmation_required' };
    if (this.homeNodeId() !== this.nodeId) return { error: 'not_findings_home', reason: `Move must begin on home node ${this.homeNodeId()}.` };
    if (!target || target === this.nodeId) return { error: 'invalid_target' };
    const snapshot = this.exportSnapshot();
    const fingerprints = snapshot.map(row => row.fingerprint).sort();
    const moveId = randomUUID();
    const credential = authorityCredential(authority, forwardedCredential);
    const request = (operation, values = {}) => this.transport.request(target, {
      type: FINDINGS_RELAY_FRAME_TYPE, operation, project: this.project, projectId: this.projectId,
      ...values, forwardedCredential: credential,
    });
    let prior;
    try { prior = await fetchFindingsInventory(index => request('inventory', { index })); }
    catch (error) { return { error: 'home_unreachable', reason: error?.message || String(error) }; }
    if (prior?.error) return prior;
    if (prior.projectId !== this.projectId || prior.nodeId !== target) return { error: 'project_identity_mismatch' };
    const expectedFingerprints = [...new Set([...prior.findings.map(row => row.fingerprint), ...fingerprints])].sort();
    this._setMode('moving', moveId, target);
    let prepared;
    try {
      prepared = await this._sendTransfer(request, 'move-prepare', {
        moveId, targetNodeId: target, snapshot, confirmed: true,
      });
      if (!prepared?.prepared || prepared.count !== expectedFingerprints.length
          || prepared.fingerprintDigest !== payloadDigest(JSON.stringify(expectedFingerprints))) {
        this._setMode('active');
        return { error: prepared?.error || 'move_verification_failed' };
      }
    } catch (error) {
      this._setMode('active');
      return { error: 'home_unreachable', reason: error?.message || String(error) };
    }
    // The old home stops being a writer before the new home is committed.
    this.setHomeNode(target);
    const attention = {
      homeNode: target,
      assignmentComplete: true,
      movedFrom: this.nodeId,
      count: prepared.count,
      roster: [this.nodeId, target].sort(),
      message: `Wiki home moved from ${this.nodeId} to ${target} after ${prepared.count} finding fingerprints were verified.`,
    };
    const committed = await this.transport.request(target, {
      type: FINDINGS_RELAY_FRAME_TYPE, operation: 'move-commit', project: this.project, projectId: this.projectId,
      moveId, targetNodeId: target, confirmed: true, attention,
      forwardedCredential: credential,
    });
    this._setMode('active');
    if (committed?.committed === true) this.recordAttention(attention);
    return {
      moved: committed?.committed === true,
      fromNode: this.nodeId,
      toNode: target,
      count: prepared.count,
      fingerprintDigest: prepared.fingerprintDigest,
      writerOverlapObserved: false,
    };
  }

  async _requestHome(frame, timeoutMs = FINDINGS_HOME_WRITE_TIMEOUT_MS) {
    if (!this.transport?.request) throw Object.assign(new Error('Home node is unreachable'), { code: 'HOME_UNREACHABLE' });
    const response = await this.transport.request(this.homeNodeId(), frame, { timeoutMs });
    // Relay diagnostics retain the machine-readable reason, while callers see
    // the receiver's safe, plain-language message instead of an internal code.
    if (response?.error) throw Object.assign(new Error(response.message || response.reason || response.error), { code: response.error });
    return response;
  }

  _spool(frame) {
    // Credentials prove authority only for the live relay hop. Persisting a
    // bearer token in the offline queue would turn a local durability feature
    // into a credential store, so replay always reacquires current evidence.
    const durableFrame = { ...frame };
    delete durableFrame.forwardedCredential;
    this.db.prepare(`INSERT OR IGNORE INTO project_findings_spool (project_id, project, home_node_id, fingerprint, operation)
      VALUES (?, ?, ?, ?, ?)`)
      .run(this.projectId, this.project, this.homeNodeId(), frame.fingerprint, JSON.stringify(durableFrame));
    this._recordCacheState('home-unreachable', false);
  }

  _upsertSpooledProjection(finding, { runId, runner, fingerprint }) {
    const existing = this.db.prepare('SELECT id FROM project_findings WHERE (project_id = ? OR (project_id IS NULL AND project = ?)) AND fingerprint = ?').get(this.projectId, this.project, fingerprint);
    if (existing) return;
    this.db.prepare(`INSERT INTO project_findings
      (id, project_id, project, assertion, detail, kind, scope, evidence, status, status_reason,
       origin_run, origin_runner, fingerprint, decision_status)
      VALUES (?, ?, ?, ?, ?, ?, 'spooled', ?, 'lead', 'Waiting for the Wiki home to reconnect', ?, ?, ?, ?)`)
      .run(randomUUID(), this.projectId, this.project, finding.assertion, finding.detail, finding.kind, JSON.stringify(finding.evidence), runId, runner, fingerprint, finding.decision === true ? 'active' : null);
  }

  _recordCacheState(degraded = null, refreshed = true) {
    const pendingChanges = this.db.prepare('SELECT COUNT(*) AS n FROM project_findings_spool WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(this.projectId, this.project)?.n || 0;
    const existing = this.db.prepare('SELECT rowid FROM project_findings_cache_state WHERE project_id = ? OR (project_id IS NULL AND project = ?)').get(this.projectId, this.project);
    if (existing) {
      this.db.prepare(`UPDATE project_findings_cache_state
        SET project_id = ?, project = ?, home_node_id = ?,
          last_refreshed_at = ${refreshed ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" : 'last_refreshed_at'},
          degraded = ?, pending_changes = ? WHERE rowid = ?`)
        .run(this.projectId, this.project, this.homeNodeId(), degraded, pendingChanges, existing.rowid);
    } else {
      this.db.prepare(`INSERT INTO project_findings_cache_state
        (project_id, project, home_node_id, last_refreshed_at, degraded, pending_changes)
        VALUES (?, ?, ?, ${refreshed ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" : 'NULL'}, ?, ?)`)
        .run(this.projectId, this.project, this.homeNodeId(), degraded, pendingChanges);
    }
  }

  _refreshCache(rows) {
    // A cache may contain findings from an old self-home assignment. Until
    // those fingerprints have reached the elected home, replacing the cache
    // would be destructive, even if the remote snapshot is otherwise fresh.
    this.db.transaction(() => this.importSnapshot(rows))();
  }

  _importRow(row) {
    const values = serializeFindingRow(row);
    const importedAt = new Date().toISOString();
    values.id = values.id || randomUUID();
    values.project_id = this.projectId;
    values.project = this.project;
    values.evidence = JSON.stringify(parseEvidence(values.evidence));
    values.status = values.status || 'lead';
    values.fingerprint = values.fingerprint || fingerprintFinding(values.assertion, parseEvidence(values.evidence));
    values.created_at = values.created_at || importedAt;
    values.updated_at = values.updated_at || values.created_at;
    values.brief_count = Number(values.brief_count) || 0;
    values.cite_count = Number(values.cite_count) || 0;
    values.distinct_override = values.distinct_override ? 1 : 0;
    const placeholders = FINDING_COLUMNS.map(() => '?').join(', ');
    this.db.prepare(`INSERT INTO project_findings (${FINDING_COLUMNS.join(', ')}) VALUES (${placeholders})`)
      .run(...FINDING_COLUMNS.map(column => values[column]));
  }
}
