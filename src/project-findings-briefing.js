import { spawn as defaultSpawn } from './managed-child-process.js';
import path from 'node:path';

import {
  ensureProjectFindingsSchema,
  backfillProjectFindingsObservedCommits,
  markProjectFindingContentChanged,
  markProjectFinding,
  recordProjectFindingEvidenceEvent,
  rewriteProjectFindingEvidencePath,
  searchProjectFindings,
} from './project-findings.js';
import { recordProjectFindingsRunActivity } from './project-findings-wiki.js';

// This is deliberately below the transport limit. It reserves enough room for
// the fixed PTY wrapper and for the degraded-store notice without changing a
// run which was eligible for the PTY path before a briefing was considered.
export const FINDINGS_PTY_CHARACTER_CEILING = 30_000;
export const FINDINGS_PTY_SAFETY_MARGIN = 512;
export const FINDINGS_BRIEFING_MAX_TOKENS = 1_200;
export const FINDINGS_BRIEFING_MODES = Object.freeze(['on', 'off', 'alternate']);
export const FINDINGS_BRIEFING_SETTING_KEY = 'findings.briefing';
export const FINDINGS_BRIEFING_LAST_MODE_SETTING_KEY = 'findings.briefing.lastMode';
export const FINDINGS_USAGE_DECAY_RUNS = 200;
export const FINDINGS_USAGE_DECAY_DAYS = 90;
export const FINDINGS_MEMTRACE_PROBE_TIMEOUT_MS = 5_000;
const FINDINGS_BRIEFING_MAX_CHARS = FINDINGS_BRIEFING_MAX_TOKENS * 4;

function tokenCount(value) {
  return Math.ceil(Buffer.byteLength(String(value || ''), 'utf8') / 4);
}

function text(value) {
  return String(value ?? '').trim();
}

function briefingErrorReason(error) {
  const name = text(error?.name) || 'Error';
  const message = text(error?.message) || text(error) || 'Unknown error';
  return `${name}: ${message}`.replace(/\s+/g, ' ');
}

function logBriefingDegraded(logger, project, reason) {
  const line = `[findings] briefing degraded for ${project}: ${reason}`;
  try {
    if (typeof logger === 'function') logger(line);
    else logger?.error?.(line);
  } catch { /* logging must never block dispatch */ }
}

function projectSettings(projectConfig) {
  return projectConfig?.settings && typeof projectConfig.settings === 'object' && !Array.isArray(projectConfig.settings)
    ? projectConfig.settings
    : {};
}

function settingValue(projectConfig, key) {
  const settings = projectSettings(projectConfig);
  if (Object.prototype.hasOwnProperty.call(settings, key)) return settings[key];
  const [group, child] = String(key).split('.');
  if (settings[group] && typeof settings[group] === 'object' && !Array.isArray(settings[group])
      && Object.prototype.hasOwnProperty.call(settings[group], child)) {
    return settings[group][child];
  }
  if (Object.prototype.hasOwnProperty.call(projectConfig || {}, key)) return projectConfig[key];
  const projectGroup = projectConfig?.[group];
  return projectGroup && typeof projectGroup === 'object' && !Array.isArray(projectGroup)
    ? projectGroup[child]
    : undefined;
}

function normalizedConfiguredMode(projectConfig) {
  const configured = settingValue(projectConfig, FINDINGS_BRIEFING_SETTING_KEY);
  return FINDINGS_BRIEFING_MODES.includes(configured) ? configured : 'on';
}

export function resolveProjectFindingsBriefingMode(projectConfig = {}) {
  const configured = normalizedConfiguredMode(projectConfig);
  if (configured !== 'alternate') return configured;
  return settingValue(projectConfig, FINDINGS_BRIEFING_LAST_MODE_SETTING_KEY) === 'on' ? 'off' : 'on';
}

function runImmediateTransaction(db, callback) {
  if (typeof db?.transaction === 'function') {
    const transaction = db.transaction(callback);
    return typeof transaction?.immediate === 'function' ? transaction.immediate() : transaction();
  }
  if (typeof db?.exec !== 'function') throw new Error('findings briefing cursor requires a SQLite database');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the transaction error */ }
    throw error;
  }
}

function legacyLastMode(projectConfig) {
  return settingValue(projectConfig, FINDINGS_BRIEFING_LAST_MODE_SETTING_KEY) === 'on' ? 'on' : 'off';
}

/**
 * Select the mode for one dispatch and persist the alternate cursor before
 * prompt construction. The cursor lives beside findings in queue.db so the
 * read/flip is serialized by SQLite across concurrent dispatchers and process
 * restarts. The legacy config cursor is read only to seed a new row.
 */
export async function selectProjectFindingsBriefingMode({
  config,
  project,
  projectConfig,
  loadConfig,
  db,
  runId,
} = {}) {
  let diskConfig = null;
  try { diskConfig = typeof loadConfig === 'function' ? loadConfig() : null; } catch { /* use live config */ }
  const latestProject = diskConfig?.projects?.[project] || config?.projects?.[project] || projectConfig || {};
  const projectId = latestProject?.id || projectConfig?.id || null;
  const configured = normalizedConfiguredMode(latestProject);
  if (configured !== 'alternate') return configured;
  ensureProjectFindingsSchema(db, { projects: { [project]: latestProject } });
  return runImmediateTransaction(db, () => {
    const cursor = projectId
      ? db.prepare(`SELECT last_mode FROM project_findings_briefing_cursors WHERE project_id = ? OR (project_id IS NULL AND project = ?)`).get(projectId, project)
      : db.prepare(`SELECT last_mode FROM project_findings_briefing_cursors WHERE project = ?`).get(project);
    const previous = cursor?.last_mode === 'on' || cursor?.last_mode === 'off'
      ? cursor.last_mode
      : legacyLastMode(latestProject);
    const mode = previous === 'on' ? 'off' : 'on';
    if (cursor) {
      db.prepare(`UPDATE project_findings_briefing_cursors
        SET project_id = COALESCE(project_id, ?), last_mode = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_by_run = ?
        WHERE ${projectId ? '(project_id = ? OR (project_id IS NULL AND project = ?))' : 'project = ?'}`).run(...(projectId ? [projectId, mode, runId ?? null, projectId, project] : [null, mode, runId ?? null, project]));
    } else {
      db.prepare(`INSERT INTO project_findings_briefing_cursors
        (project_id, project, last_mode, updated_at, updated_by_run)
        VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)`).run(projectId, project, mode, runId ?? null);
    }
    return mode;
  });
}

function emptyBriefingRecord(mode) {
  return {
    includedIds: [],
    excludedForBudgetIds: [],
    tokenCount: 0,
    terms: [],
    candidateCount: 0,
    canonicalCommitChecked: null,
    blobHashes: [],
    degraded: false,
    degradedReason: null,
    mode,
  };
}

function oneEvidenceReference(finding) {
  const evidence = Array.isArray(finding?.evidence) ? finding.evidence : [];
  const item = evidence[0] || {};
  if (item.path && item.commit) return `${item.path}@${item.commit}`;
  if (item.command && item.commit) return `${item.command}@${item.commit}`;
  if (item.prompt_number != null) return `prompt #${item.prompt_number}`;
  return 'recorded evidence';
}

export function extractFindingPaths(promptText) {
  const paths = new Set();
  const source = String(promptText || '');
  const pattern = /(?:^|[\s"'`(])((?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?[A-Za-z0-9_@%+=:,./\\-]+\.[A-Za-z0-9]{1,12})(?=$|[\s"'`),.:;])/gm;
  for (const match of source.matchAll(pattern)) {
    const candidate = match[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (candidate && !candidate.includes('..')) paths.add(candidate);
  }
  return [...paths].slice(0, 12);
}

export function buildFindingsQuery({ promptText, paths = [], projectSlug }) {
  // The store's lexical search receives one query string. Keep the operator's
  // words, named files, and the project identity together, while bounding
  // untrusted prompt text before it reaches SQLite.
  return [text(projectSlug), ...paths, text(promptText).slice(0, 1_500)]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decayTimestamp(now) {
  const value = now instanceof Date ? now.getTime() : Number.isFinite(Number(now)) ? Number(now) : Date.parse(String(now || ''));
  const base = Number.isFinite(value) ? value : Date.now();
  return new Date(base - FINDINGS_USAGE_DECAY_DAYS * 24 * 60 * 60 * 1_000).toISOString();
}

function recentDispatchedRunBoundary(db, project) {
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
    if (!columns.has('project') || !columns.has('id')) return null;
    const entryTypeClause = columns.has('entry_type') ? "AND COALESCE(entry_type, 'prompt') = 'prompt'" : '';
    const rows = db.prepare(`SELECT id FROM prompts
      WHERE project = ? ${entryTypeClause}
      ORDER BY id DESC LIMIT ?`).all(project, FINDINGS_USAGE_DECAY_RUNS);
    if (rows.length < FINDINGS_USAGE_DECAY_RUNS) return null;
    const oldest = Number(rows[rows.length - 1]?.id);
    return Number.isSafeInteger(oldest) && oldest > 0 ? oldest : null;
  } catch {
    return null;
  }
}

/**
 * Archive only the candidates that the current briefing is about to inspect.
 * The UPDATE is candidate-id bounded; it never sweeps the findings table.
 */
export function archiveUnusedProjectFindingCandidates(db, {
  project,
  projectId = null,
  candidates = [],
  now = Date.now(),
} = {}) {
  const ids = [...new Set((Array.isArray(candidates) ? candidates : [])
    .map(candidate => String(candidate?.id || '').trim()).filter(Boolean))];
  if (!db || !project || !ids.length) return [];
  ensureProjectFindingsSchema(db);
  const cutoff = decayTimestamp(now);
  const runBoundary = recentDispatchedRunBoundary(db, project);
  const hasRunWindow = runBoundary != null;
  const placeholders = ids.map(() => '?').join(', ');
  const recentCitation = hasRunWindow
    ? `e.created_at >= ? OR EXISTS (
              SELECT 1 FROM prompts AS p
              WHERE p.id = e.run_id AND p.project = e.project
                AND COALESCE(p.entry_type, 'prompt') = 'prompt'
                AND p.id >= ?
            )`
    : 'e.created_at >= ?';
  const usageRunWindow = hasRunWindow
    ? 'OR COALESCE(f.last_briefed_run, f.origin_run) < ?'
    : '';
  const usageNow = Number.isFinite(Number(now)) ? Number(now) : Date.parse(String(now || '')) || Date.now();
  const scope = projectId
    ? { sql: '(f.project_id = ? OR (f.project_id IS NULL AND f.project = ?))', params: [projectId, project] }
    : { sql: 'f.project = ?', params: [project] };
  const usageParams = [
    new Date(usageNow).toISOString(), new Date(usageNow).toISOString(),
    ...scope.params, ...ids, cutoff,
  ];
  if (hasRunWindow) usageParams.push(runBoundary);
  usageParams.push(new Date(usageNow).toISOString());
  if (hasRunWindow) usageParams.push(runBoundary);
  const rows = db.prepare(`UPDATE project_findings AS f
    SET archived_at = ?, updated_at = ?
    WHERE ${scope.sql} AND f.archived_at IS NULL AND f.id IN (${placeholders})
      AND (
        COALESCE(f.last_briefed_at, f.created_at) < ?
        ${usageRunWindow}
      )
      AND NOT EXISTS (
        SELECT 1 FROM project_findings_events AS e
        WHERE e.finding_id = f.id AND (e.project_id = f.project_id OR (e.project_id IS NULL AND e.project = f.project)) AND e.action = 'cited'
          AND e.run_id IS NOT f.origin_run
          AND (
            ${recentCitation}
          )
      )
    RETURNING id`).all(...usageParams);
  return rows.map(row => row.id);
}

class GitCatFileSession {
  constructor({ cwd, spawnImpl = defaultSpawn }) {
    this.cwd = cwd;
    this.spawnImpl = spawnImpl;
    this.child = spawnImpl('git', ['-C', cwd, 'cat-file', '--batch-command', '--buffer'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.closed = false;
    this.child.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      this._drain();
    });
    this.child.on('error', (error) => this._fail(error));
    this.child.on('close', () => this._fail(new Error('git cat-file closed during findings briefing')));
  }

  _fail(error) {
    if (this.closed) return;
    this.closed = true;
    while (this.pending.length) this.pending.shift().reject(error);
  }

  _line() {
    const newline = this.buffer.indexOf(0x0a);
    if (newline < 0) return null;
    const line = this.buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '');
    this.buffer = this.buffer.subarray(newline + 1);
    return line;
  }

  _drain() {
    while (this.pending.length) {
      const request = this.pending[0];
      if (!request.header) {
        const header = this._line();
        if (header === null) return;
        request.header = header;
        if (request.kind === 'info' || /\bmissing$/.test(header)) {
          this.pending.shift().resolve({ header, content: null });
          continue;
        }
        const size = Number(header.split(/\s+/)[2]);
        if (!Number.isSafeInteger(size) || size < 0) {
          this.pending.shift().reject(new Error(`unexpected git cat-file header: ${header}`));
          continue;
        }
        request.size = size;
      }
      if (this.buffer.length < request.size + 1) return;
      const content = this.buffer.subarray(0, request.size).toString('utf8');
      this.buffer = this.buffer.subarray(request.size + 1);
      this.pending.shift().resolve({ header: request.header, content });
    }
  }

  request(kind, spec) {
    if (this.closed) return Promise.reject(new Error('git cat-file is unavailable'));
    return new Promise((resolve, reject) => {
      this.pending.push({ kind, resolve, reject, header: null, size: null });
      // --buffer intentionally waits for an explicit flush. Sending it per
      // request preserves the single long-lived Git handle while avoiding a
      // dispatch wait on buffered output.
      this.child.stdin.write(`${kind} ${spec}\nflush\n`);
    });
  }

  async objectId(spec) {
    const response = await this.request('info', spec);
    const match = response.header.match(/^([0-9a-f]{40,64})\s+/i);
    return match ? match[1] : null;
  }

  async blobIdAtCommit(commit, path) {
    const revision = text(commit).toLowerCase();
    const normalizedPath = String(path || '').replace(/\\/g, '/');
    if (!(/^(?:head|[0-9a-f]{7,64})$/.test(revision)) || !normalizedPath || /[\r\n]/.test(normalizedPath)) return null;
    const response = await this.request('info', `${revision}:${normalizedPath}`);
    const match = response.header.match(/^([0-9a-f]{40,64})\s+(\S+)/i);
    return match && match[2] === 'blob' ? match[1] : null;
  }

  async commitObjectId(commit) {
    const candidate = text(commit).toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(candidate)) return null;
    return this.objectId(`${candidate}^{commit}`);
  }

  async pathExistsAtHead(path) {
    // `HEAD:path` is interpreted by Git rather than by a shell, so evidence
    // paths cannot alter the command and no checkout is touched.
    return Boolean(await this.objectId(`HEAD:${String(path).replace(/\\/g, '/')}`));
  }

  async findRenames({ baselineCommit, paths = [] } = {}) {
    const baseline = text(baselineCommit).toLowerCase();
    const candidates = [...new Set((Array.isArray(paths) ? paths : [])
      .map(value => String(value || '').replace(/\\/g, '/').trim()).filter(Boolean))];
    if (!/^[0-9a-f]{7,64}$/.test(baseline) || !candidates.length) return new Map();
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let child;
      try {
        child = this.spawnImpl('git', [
          '-C', this.cwd, 'diff', '--name-status', '-M70%', '--no-color', '-z',
          baseline, 'HEAD',
        ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      } catch {
        finish(new Map());
        return;
      }
      child.stdout?.on('data', (chunk) => { output += Buffer.from(chunk).toString('utf8'); });
      child.on('error', () => finish(new Map()));
      child.on('close', () => {
        const requested = new Set(candidates);
        finish(new Map([...parseRenameDiff(output)].filter(([oldPath]) => requested.has(oldPath))));
      });
    });
  }

  async commitParents(commit) {
    const response = await this.request('contents', commit);
    if (/\bmissing$/.test(response.header)) return [];
    const type = response.header.split(/\s+/)[1];
    if (type !== 'commit') return [];
    return response.content.split('\n')
      .filter((line) => line.startsWith('parent '))
      .map((line) => line.slice('parent '.length).trim())
      .filter((parent) => /^[0-9a-f]{40,64}$/i.test(parent));
  }

  async isAncestor(ancestor, head) {
    const needle = text(ancestor).toLowerCase();
    if (!/^[0-9a-f]{40,64}$/.test(needle)) return false;
    const seen = new Set();
    const pending = [head];
    while (pending.length) {
      const current = pending.pop();
      if (!current || seen.has(current)) continue;
      if (current.toLowerCase() === needle) return true;
      seen.add(current);
      pending.push(...await this.commitParents(current));
    }
    return false;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const closed = new Promise((resolve) => this.child.once('close', resolve));
    try { this.child.stdin.end(); } catch { /* best effort */ }
    try { this.child.kill(); } catch { /* best effort */ }
    await closed;
  }
}

function parseRenameDiff(output) {
  const renames = new Map();
  const source = String(output || '');
  if (!source) return renames;
  if (source.includes('\0')) {
    const fields = source.split('\0').filter(Boolean);
    for (let index = 0; index < fields.length;) {
      const status = fields[index++];
      if (/^R\d*$/i.test(status)) {
        const oldPath = fields[index++];
        const newPath = fields[index++];
        const similarity = Number.parseInt(status.slice(1), 10);
        if (oldPath && newPath && (Number.isNaN(similarity) || similarity >= 70)) renames.set(oldPath, newPath);
      } else {
        index += 1;
      }
    }
    return renames;
  }
  for (const line of source.split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\t');
    const status = fields.shift() || '';
    if (!/^R\d*$/i.test(status)) continue;
    const [oldPath, newPath] = fields;
    const similarity = Number.parseInt(status.slice(1), 10);
    if (oldPath && newPath && (Number.isNaN(similarity) || similarity >= 70)) renames.set(oldPath, newPath);
  }
  return renames;
}

function normalizeRepositoryPath(value, canonicalRoot) {
  const candidate = String(value || '').trim().replace(/\\/g, '/');
  if (!candidate) return null;
  const root = path.resolve(String(canonicalRoot || process.cwd()));
  const absolute = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(root, candidate);
  const relative = path.relative(root, absolute);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return relative.replace(/\\/g, '/');
}

function parseCodeSearchResult(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { return JSON.parse(block.text); } catch { /* continue through non-JSON MCP text */ }
  }
  return result && typeof result === 'object' ? result : null;
}

function unavailableCodeSearchResult(result) {
  const parsed = parseCodeSearchResult(result);
  return !parsed || parsed.unavailable === true || parsed.warmingUp === true
    || parsed.status === 'unavailable' || parsed.status === 'warming' || parsed.status === 'not_indexed'
    || parsed.indexed === false || parsed.isError === true || typeof parsed.error === 'string';
}

function codeSearchSymbolMatches(result, symbol, canonicalRoot) {
  const parsed = parseCodeSearchResult(result) || {};
  const rawMatches = [
    ...(Array.isArray(parsed.likelySymbols) ? parsed.likelySymbols : []),
    ...(Array.isArray(parsed.symbols) ? parsed.symbols : []),
    ...(Array.isArray(parsed.results) ? parsed.results : []),
    ...(Array.isArray(parsed.items) ? parsed.items : []),
  ];
  const matches = new Map();
  for (const item of rawMatches) {
    if (!item || typeof item !== 'object') continue;
    const name = item.name ?? item.symbol ?? item.symbolName ?? item.symbol_name;
    if (String(name || '').trim() !== symbol) continue;
    const file = item.file ?? item.path ?? item.file_path ?? item.filePath;
    const repositoryPath = normalizeRepositoryPath(file, canonicalRoot);
    if (!repositoryPath) continue;
    const symbolId = item.symbol_id ?? item.symbolId ?? item.node_id ?? item.nodeId ?? '';
    const key = `${repositoryPath}\0${String(symbolId)}`;
    if (!matches.has(key)) matches.set(key, { path: repositoryPath, symbolId: symbolId || null });
  }
  return [...matches.values()];
}

async function resolveBriefingSymbols({ candidates, codeSearch, project, canonicalRoot, memtraceEnabled }) {
  if (typeof codeSearch !== 'function' || memtraceEnabled === false || process.env.ORBIT_MEMTRACE_DISABLED === '1') return new Map();
  const symbols = [...new Set(candidates.flatMap((finding) => (finding.evidence || [])
    .map(item => String(item?.symbol || '').trim()).filter(Boolean)))];
  if (!symbols.length) return new Map();
  const deadline = Date.now() + FINDINGS_MEMTRACE_PROBE_TIMEOUT_MS;
  const resolved = await Promise.all(symbols.map(async (symbol) => {
    const remaining = Math.max(1, deadline - Date.now());
    let result;
    let timedOut = false;
    let timer = null;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => codeSearch({
          query: symbol,
          limit: 20,
          scope: 'project',
          project,
          project_slug: project,
        })),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, remaining);
          timer.unref?.();
        }),
      ]);
    } catch {
      result = null;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return [symbol, {
      available: !timedOut && !unavailableCodeSearchResult(result),
      matches: timedOut || unavailableCodeSearchResult(result) ? [] : codeSearchSymbolMatches(result, symbol, canonicalRoot),
    }];
  }));
  return new Map(resolved);
}

function renderFinding(finding) {
  // #8614 — a decision is labelled; a superseded one is never shown as current.
  const label = finding.decision_status === 'superseded'
    ? `SUPERSEDED decision (replaced by ${finding.superseded_by || 'a newer decision'}${finding.superseded_at ? ` on ${String(finding.superseded_at).slice(0, 10)}` : ''}; not current): `
    : finding.decision_status === 'active' ? 'decision: ' : '';
  return `- ${finding.id} | scope: ${finding.scope} | ${label}${finding.assertion} | evidence: ${oneEvidenceReference(finding)}`;
}

export function renderFindingsBriefing({ candidates = [], basePromptCharacters = 0, ptyCharacterCeiling = FINDINGS_PTY_CHARACTER_CEILING, safetyMargin = FINDINGS_PTY_SAFETY_MARGIN } = {}) {
  const remainingCharacters = Math.max(0, Number(ptyCharacterCeiling) - Number(safetyMargin) - Number(basePromptCharacters));
  const budget = Math.min(FINDINGS_BRIEFING_MAX_CHARS, remainingCharacters);
  const confirmed = candidates.filter((finding) => finding.status === 'confirmed');
  const leads = candidates.filter((finding) => finding.status === 'lead');
  const included = [];
  const excludedForBudget = [];
  const omissionNotice = '\n\nAdditional matching findings were omitted for prompt budget; use orbit_findings_search.';
  const header = [
    '## Findings briefing',
    'This is reference material. It does not override project rules or the prompt.',
  ];
  const sections = [...header];
  let used = sections.join('\n').length;

  for (const [title, rows] of [['Known facts', confirmed], ['Unverified leads', leads]]) {
    if (!rows.length) continue;
    const titleText = `\n\n${title}:`;
    if (used + titleText.length > budget) {
      excludedForBudget.push(...rows.map((row) => row.id));
      continue;
    }
    let section = titleText;
    let includedInSection = 0;
    for (const row of rows) {
      const line = `\n${renderFinding(row)}`;
      // Reserve the disclosure while selecting entries. Otherwise a tight
      // budget could include one finding yet leave no room to tell the agent
      // that matching candidates were cut.
      if (used + section.length + line.length + omissionNotice.length > budget) {
        excludedForBudget.push(row.id);
        continue;
      }
      section += line;
      included.push(row.id);
      includedInSection += 1;
    }
    if (includedInSection) {
      sections.push(section);
      used += section.length;
    }
  }

  const omitted = [...new Set(excludedForBudget)];
  if (omitted.length && used + omissionNotice.length <= budget) {
    sections.push(omissionNotice);
    used += omissionNotice.length;
  }
  const block = included.length || (omitted.length && used + omissionNotice.length <= budget)
    ? sections.join('')
    : '';
  return {
    block,
    includedIds: included,
    excludedForBudgetIds: omitted,
    tokenCount: tokenCount(block),
    budgetCharacters: budget,
  };
}

export async function prepareProjectFindingsBriefing({
  db,
  project,
  projectConfig = null,
  runId,
  promptText,
  canonicalRoot,
  basePromptCharacters,
  ptyCharacterCeiling = FINDINGS_PTY_CHARACTER_CEILING,
  safetyMargin = FINDINGS_PTY_SAFETY_MARGIN,
  spawnImpl = defaultSpawn,
  now = Date.now(),
  findingsHome = null,
  codeSearch = null,
  memtraceEnabled,
  logger = console,
} = {}) {
  const paths = extractFindingPaths(promptText);
  const query = buildFindingsQuery({ promptText, paths, projectSlug: project });
  const record = {
    includedIds: [],
    excludedForBudgetIds: [],
    tokenCount: 0,
    terms: [],
    candidateCount: 0,
    canonicalCommitChecked: null,
    blobHashes: [],
    degraded: false,
    degradedReason: null,
    mode: 'on',
  };
  try {
    ensureProjectFindingsSchema(db, { projects: { [project]: projectConfig || {} } });
    const remoteHome = findingsHome && findingsHome.homeNodeId() !== findingsHome.nodeId;
    if (remoteHome) {
      const refreshed = await findingsHome.search({ query, paths, limit: 6 });
      if (refreshed.degraded === 'home-unreachable') {
        record.degraded = 'home-unreachable';
        record.degradedReason = refreshed.error ? briefingErrorReason(refreshed.error) : 'home-unreachable';
        logBriefingDegraded(logger, project, record.degradedReason);
      }
    }
    const git = new GitCatFileSession({ cwd: canonicalRoot, spawnImpl });
    try {
      const head = await git.objectId('HEAD');
      if (!head) throw new Error('canonical HEAD is unavailable');
      record.canonicalCommitChecked = head;
      const searchMetadata = {};
      const candidates = searchProjectFindings(db, {
        project, projectId: projectConfig?.id || null, projectSlug: project, query, paths, metadata: searchMetadata, limit: 6,
      });
      record.terms = searchMetadata.terms || [];
      record.candidateCount = searchMetadata.candidateCount || 0;
      const archivedIds = new Set(archiveUnusedProjectFindingCandidates(db, { project, projectId: projectConfig?.id || null, candidates, now }));
      const liveCandidates = candidates.filter(finding => !archivedIds.has(finding.id));
      const backfill = () => remoteHome ? Promise.resolve({ resolved: 0, unresolved: 0 }) : backfillProjectFindingsObservedCommits(db, {
        project,
        resolveCommit: commit => git.commitObjectId(commit),
      });
      if (!liveCandidates.length) {
        await backfill();
        return { block: '', record };
      }

      const missingEvidence = [];
      for (const finding of liveCandidates) {
        const baselineCommit = finding.status === 'confirmed' ? finding.checked_commit : finding.observed_commit;
        for (const evidence of (finding.evidence || []).filter((item) => item?.path && item?.commit)) {
          const evidencePath = String(evidence.path).replace(/\\/g, '/');
          if (!await git.blobIdAtCommit(head, evidencePath)) {
            missingEvidence.push({ finding, evidence, path: evidencePath, baselineCommit });
          }
        }
      }

      // Git's rename detector accepts one revision range, so collect every
      // missing path from the briefing into one query. Findings normally share
      // the canonical observation commit; a result is only applied to evidence
      // carrying the exact baseline used for the query.
      const renameBaseline = missingEvidence.find(entry => /^[0-9a-f]{7,64}$/i.test(String(entry.baselineCommit || '')))?.baselineCommit || null;
      const renameCandidates = missingEvidence.filter(entry => entry.baselineCommit === renameBaseline);
      const gitRenames = renameBaseline
        ? await git.findRenames({ baselineCommit: renameBaseline, paths: renameCandidates.map(entry => entry.path) })
        : new Map();
      const renamedPaths = new Map();
      const markRenamedPath = (findingId, path) => {
        if (!renamedPaths.has(findingId)) renamedPaths.set(findingId, new Set());
        renamedPaths.get(findingId).add(path);
      };
      const rewriteEvidencePath = async (finding, oldPath, newPath) => {
        const result = remoteHome && typeof findingsHome?.renameEvidencePath === 'function'
          ? await findingsHome.renameEvidencePath({
            id: finding.id, oldPath, newPath, runId, actor: 'dispatch-findings-briefing',
          })
          : rewriteProjectFindingEvidencePath(db, {
            project, projectId: projectConfig?.id || null, id: finding.id, oldPath, newPath, runId, actor: 'dispatch-findings-briefing',
          });
        if (result?.changed) {
          finding.evidence = Array.isArray(result.evidence)
            ? result.evidence
            : (finding.evidence || []).map(item => item?.path === oldPath ? { ...item, path: newPath } : item);
          markRenamedPath(finding.id, newPath);
        }
        return result;
      };
      for (const entry of renameCandidates) {
        const renamedTo = normalizeRepositoryPath(gitRenames.get(entry.path), canonicalRoot);
        if (renamedTo && renamedTo !== entry.path) {
          await rewriteEvidencePath(entry.finding, entry.path, renamedTo);
        }
      }

      const symbolResolutions = await resolveBriefingSymbols({
        candidates: liveCandidates,
        codeSearch,
        project,
        canonicalRoot,
        memtraceEnabled,
      });
      const markStale = async (finding, reason) => {
        if (remoteHome) {
          await findingsHome.mark({
            id: finding.id, action: 'stale', reason, runId, actor: 'dispatch-findings-briefing',
          });
        } else {
          markProjectFinding(db, {
            project, projectId: projectConfig?.id || null, id: finding.id, action: 'stale', reason,
            runId, actor: 'dispatch-findings-briefing',
          });
        }
        finding.status = 'stale';
        finding.status_reason = reason;
      };
      const recordEvidenceEvent = async (finding, reason) => {
        if (remoteHome && typeof findingsHome?.recordEvidenceEvent === 'function') {
          await findingsHome.recordEvidenceEvent({
            id: finding.id, reason, runId, actor: 'dispatch-findings-briefing',
          });
        } else if (!remoteHome) {
          recordProjectFindingEvidenceEvent(db, {
            project, projectId: projectConfig?.id || null, id: finding.id, reason, runId, actor: 'dispatch-findings-briefing',
          });
        }
      };

      for (const finding of liveCandidates) {
        let pathEvidence = (finding.evidence || []).filter((item) => item?.path && item?.commit);
        let symbolRemoved = false;
        for (const evidence of pathEvidence) {
          const symbol = String(evidence.symbol || '').trim();
          if (!symbol) continue;
          const resolution = symbolResolutions.get(symbol);
          if (!resolution?.available) continue;
          if (resolution.matches.length === 0) {
            await markStale(finding, 'symbol removed');
            symbolRemoved = true;
            break;
          }
          if (resolution.matches.length > 1) {
            await recordEvidenceEvent(finding, `symbol resolution ambiguous: ${symbol}`);
            continue;
          }
          const currentPath = String(evidence.path).replace(/\\/g, '/');
          const resolvedPath = resolution.matches[0].path;
          if (resolvedPath !== currentPath) {
            await rewriteEvidencePath(finding, currentPath, resolvedPath);
            pathEvidence = (finding.evidence || []).filter((item) => item?.path && item?.commit);
          }
        }
        if (symbolRemoved) continue;

        pathEvidence = (finding.evidence || []).filter((item) => item?.path && item?.commit);
        let missingPath = null;
        let contentChanged = false;
        const baselineCommit = finding.status === 'confirmed' ? finding.checked_commit : finding.observed_commit;
        for (const evidence of pathEvidence) {
          const evidencePath = String(evidence.path).replace(/\\/g, '/');
          const renamed = renamedPaths.get(finding.id)?.has(evidencePath) === true;
          const canonicalBlob = await git.blobIdAtCommit(head, evidencePath);
          // A renamed path did not exist under its new name at the baseline;
          // the check is intentionally against the new canonical path and does
          // not interpret the expected old-name lookup as content invalidation.
          const checkedBlob = baselineCommit && !renamed ? await git.blobIdAtCommit(baselineCommit, evidencePath) : null;
          record.blobHashes.push({
            findingId: finding.id,
            path: evidencePath,
            checkedCommit: baselineCommit || null,
            checkedBlobHash: checkedBlob,
            canonicalCommit: head,
            canonicalBlobHash: canonicalBlob,
            changed: Boolean(checkedBlob && canonicalBlob && checkedBlob !== canonicalBlob),
          });
          if (!canonicalBlob && !missingPath) {
            missingPath = evidencePath;
          }
          if (!renamed && checkedBlob && canonicalBlob && checkedBlob !== canonicalBlob) {
            contentChanged = true;
          }
        }
        if (missingPath) {
          await markStale(finding, `path missing at ${head}`);
          continue;
        }
        if (contentChanged) {
          if (finding.status === 'confirmed') {
            const reason = `content changed since ${baselineCommit}`;
            markProjectFindingContentChanged(db, {
              project, projectId: projectConfig?.id || null, id: finding.id, reason, runId, actor: 'dispatch-findings-briefing',
            });
            finding.status = 'lead';
            finding.status_reason = reason;
          }
          continue;
        }
        const observedAncestor = pathEvidence.length > 0 && finding.observed_commit
          ? await git.isAncestor(finding.observed_commit, head)
          : false;
        const evidenceAncestor = !finding.observed_commit && pathEvidence.length > 0
          && (await Promise.all(pathEvidence.map(async evidence => {
            const commit = await git.commitObjectId(evidence.commit);
            return Boolean(commit && await git.isAncestor(commit, head));
          }))).every(Boolean);
        if (observedAncestor || evidenceAncestor) {
          if (remoteHome) await findingsHome.confirm({ id: finding.id, checkedCommit: head, evidenceAncestry: evidenceAncestor });
          else {
            db.prepare("UPDATE project_findings SET status = 'confirmed', status_reason = NULL, checked_commit = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?))")
              .run(head, finding.id, projectConfig?.id || null, project);
            if (evidenceAncestor) {
              db.prepare("UPDATE project_findings SET observed_commit_source = 'evidence-ancestry' WHERE id = ? AND (project_id = ? OR (project_id IS NULL AND project = ?)) AND observed_commit IS NULL")
                .run(finding.id, projectConfig?.id || null, project);
            }
          }
          finding.status = 'confirmed';
          finding.checked_commit = head;
        }
      }
      await backfill();
      const rendered = renderFindingsBriefing({
        candidates: liveCandidates,
        basePromptCharacters,
        ptyCharacterCeiling,
        safetyMargin,
      });
      record.includedIds = rendered.includedIds;
      record.excludedForBudgetIds = rendered.excludedForBudgetIds;
      record.tokenCount = rendered.tokenCount;
      if (record.includedIds.length) {
        const value = Number.isFinite(Number(now)) ? Number(now) : Date.parse(String(now || '')) || Date.now();
        const briefedAt = new Date(value).toISOString();
        if (remoteHome) await findingsHome.recordBrief(record.includedIds, { runId, briefedAt });
        else {
          const update = db.prepare(`UPDATE project_findings
            SET brief_count = brief_count + 1, last_briefed_at = ?, last_briefed_run = ?, archived_at = NULL
            WHERE ${projectConfig?.id ? 'project_id = ?' : 'project = ?'} AND id = ?`);
          for (const id of record.includedIds) update.run(briefedAt, runId ?? null, projectConfig?.id || project, id);
        }
      }
      return { block: rendered.block, record };
    } finally {
      await git.close();
    }
  } catch (error) {
    record.degraded = true;
    record.degradedReason = briefingErrorReason(error);
    logBriefingDegraded(logger, project, record.degradedReason);
    // Findings are additive context. A database or Git problem must never stop
    // dispatch, and the notice is deliberately one line so it fits the reserve.
    return { block: 'Findings briefing unavailable; continue the task without it.', record };
  }
}

export async function prepareProjectFindingsBriefingForMode({ mode = 'on', ...options } = {}) {
  if (mode === 'off') {
    const record = emptyBriefingRecord('off');
    recordProjectFindingsRunActivity(options.db, { project: options.project, projectId: options.projectConfig?.id || null, runId: options.runId, mode: 'off' });
    return { block: '', record };
  }
  const result = await prepareProjectFindingsBriefing(options);
  const record = { ...emptyBriefingRecord(result?.record?.degraded ? 'unavailable' : mode), ...(result?.record || {}) };
  record.mode = record.degraded ? 'unavailable' : (FINDINGS_BRIEFING_MODES.includes(mode) ? mode : 'unavailable');
  recordProjectFindingsRunActivity(options.db, {
    project: options.project,
    projectId: options.projectConfig?.id || null,
    runId: options.runId,
    mode: record.mode,
    shownIds: record.includedIds,
    tokenCount: record.tokenCount,
    canonicalCommit: record.canonicalCommitChecked,
    blobHashes: record.blobHashes,
    degraded: record.degraded,
    degradedReason: record.degradedReason,
    searchTerms: record.terms,
  });
  return { block: result?.block || '', record };
}
