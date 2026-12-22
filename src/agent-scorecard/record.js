// #8585 — Agent Scorecard: the local tool-call record.
//
// One row per MCP tools/call, written to Orbit's own SQLite database. This
// module owns the record format, the redaction step and the insert so a later
// proxy can import the same pieces; src/mcp-server.js only hands it the call.
//
// Guarantees:
//   - Local only. Nothing here opens a socket or calls a model.
//   - Recording never fails, slows or changes a tool call: the call path only
//     captures references; sizing, redaction, classification and the insert
//     run after the response on a deferred flush, and every step is fail-open.
//   - 'shape' (the default) stores names, sizes and outcome only; argument and
//     result values are stored only under 'full', redacted and cut to 4 KB.
//     Environment mutations record shape only, including through orbit_call.
//     'off' stores nothing.
//   - Tables are additive (CREATE ... IF NOT EXISTS). No existing table or row
//     is altered, and no historical row is backfilled.

import { performance } from 'node:perf_hooks';
import { redact } from '../redact.js';
import { rememberFirstRunProjectList } from '../first-run-setup.js';

export const TOOL_CALL_TABLE = 'agent_tool_calls';
export const TOOL_CALL_SERVER = 'orbit';
export const TOOL_CALL_LOGGING_MODES = Object.freeze(['off', 'shape', 'full']);
export const DEFAULT_TOOL_CALL_LOGGING = 'shape';
export const TOOL_CALL_RESULTS = Object.freeze(['ok', 'error', 'refused', 'timeout']);
export const TOOL_CALL_TRANSPORTS = Object.freeze(['local', 'http', 'tunneled']);
export const TOOL_CALL_VALUE_CAP_BYTES = 4096;
export const TOOL_INTENT_MAX_CHARS = 280;
export const TOOL_INTENT_PROPERTY_NAME = 'intent';
export const TOOL_INTENT_PROPERTY = Object.freeze({
  type: 'string',
  description: 'One short sentence: what you are trying to achieve with this call.',
});
export const TOOL_CALL_RETENTION_DAYS = Object.freeze({ default: 30, min: 7, max: 365 });
export const AGENT_SCORECARD_SETTING_KEYS = Object.freeze(['toolCallLogging', 'toolIntentField', 'toolCallRetentionDays']);

// The record format: every column of agent_tool_calls, in order.
export const TOOL_CALL_RECORD_FIELDS = Object.freeze([
  'id', 'started_at', 'finished_at', 'duration_ms',
  'project', 'session_id', 'client_name', 'client_version', 'server', 'transport',
  'provider', 'model', 'harness', 'run_id', 'agent_session_id',
  'tool', 'result', 'error_code',
  'arg_keys', 'arg_bytes', 'result_bytes',
  'intent', 'args_value', 'result_value', 'logging',
]);

export function ensureAgentScorecardSchema(db, { now = Date.now() } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_tool_calls (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at       TEXT NOT NULL,
      finished_at      TEXT NOT NULL,
      duration_ms      INTEGER NOT NULL,
      project          TEXT,
      session_id       TEXT,
      client_name      TEXT,
      client_version   TEXT,
      server           TEXT NOT NULL DEFAULT 'orbit',
      transport        TEXT NOT NULL CHECK (transport IN ('local', 'http', 'tunneled')),
      provider         TEXT,
      model            TEXT,
      harness          TEXT,
      run_id           INTEGER,
      agent_session_id TEXT,
      tool             TEXT NOT NULL,
      result           TEXT NOT NULL CHECK (result IN ('ok', 'error', 'refused', 'timeout')),
      error_code       TEXT,
      arg_keys         TEXT NOT NULL DEFAULT '[]',
      arg_bytes        INTEGER NOT NULL DEFAULT 0,
      result_bytes     INTEGER NOT NULL DEFAULT 0,
      intent           TEXT,
      args_value       TEXT,
      result_value     TEXT,
      logging          TEXT NOT NULL CHECK (logging IN ('shape', 'full'))
    );
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_started ON agent_tool_calls(started_at);
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_session ON agent_tool_calls(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_project ON agent_tool_calls(project, started_at);
    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_run ON agent_tool_calls(run_id);

    CREATE TABLE IF NOT EXISTS agent_run_scorecard (
      run_id        INTEGER PRIMARY KEY,
      project       TEXT,
      outcome       TEXT NOT NULL CHECK (outcome IN ('shipped', 'partial', 'failed')),
      fault         TEXT CHECK (fault IS NULL OR fault IN ('orbit', 'external', 'agent', 'unknown')),
      fault_reason  TEXT,
      task_category TEXT NOT NULL,
      complexity    TEXT,
      provider      TEXT,
      model         TEXT,
      harness       TEXT,
      recorded_at   TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_run_scorecard_project ON agent_run_scorecard(project, updated_at);

    CREATE TABLE IF NOT EXISTS agent_scorecard_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Rows start at release: runs created before this moment never get a fault.
  db.prepare('INSERT OR IGNORE INTO agent_scorecard_meta (key, value) VALUES (?, ?)')
    .run('records_started_at', new Date(now).toISOString());
}

const _schemaReady = new WeakSet();
export function ensureAgentScorecardSchemaOnce(db) {
  if (!db || _schemaReady.has(db)) return;
  ensureAgentScorecardSchema(db);
  _schemaReady.add(db);
}

// ── per-project settings ──────────────────────────────────────────────────

export function resolveToolCallLogging(settings) {
  const value = settings?.toolCallLogging;
  return TOOL_CALL_LOGGING_MODES.includes(value) ? value : DEFAULT_TOOL_CALL_LOGGING;
}

export function resolveToolIntentField(settings) {
  return settings?.toolIntentField === true;
}

export function resolveToolCallRetentionDays(settings) {
  const raw = Number(settings?.toolCallRetentionDays);
  if (!Number.isFinite(raw)) return TOOL_CALL_RETENTION_DAYS.default;
  return Math.min(TOOL_CALL_RETENTION_DAYS.max, Math.max(TOOL_CALL_RETENTION_DAYS.min, Math.floor(raw)));
}

/** Validation for POST /projects/:slug/settings. null/'global' clears a key. */
export function validateAgentScorecardSetting(key, value) {
  if (!AGENT_SCORECARD_SETTING_KEYS.includes(key) || value === null || value === undefined || value === 'global') return null;
  if (key === 'toolCallLogging' && !TOOL_CALL_LOGGING_MODES.includes(value)) {
    return 'toolCallLogging must be "off", "shape" or "full".';
  }
  if (key === 'toolIntentField' && typeof value !== 'boolean') return 'toolIntentField must be true or false.';
  if (key === 'toolCallRetentionDays') {
    const { min, max } = TOOL_CALL_RETENTION_DAYS;
    if (!Number.isInteger(value) || value < min || value > max) {
      return `toolCallRetentionDays must be a whole number from ${min} to ${max}.`;
    }
  }
  return null;
}

// ── the optional intent field ─────────────────────────────────────────────

function canCarryIntent(tool) {
  const schema = tool?.inputSchema;
  return !!schema && typeof schema === 'object' && (schema.type === undefined || schema.type === 'object')
    && !Object.prototype.hasOwnProperty.call(schema.properties || {}, TOOL_INTENT_PROPERTY_NAME);
}

const _intentToolLists = new WeakMap();
/**
 * The tool list with one optional `intent` string added to every tool's input
 * schema. The original list and schemas are not modified; the result is
 * memoized per list so tools/list does not rebuild it on every request.
 */
export function withToolIntentField(tools) {
  if (!Array.isArray(tools)) return tools;
  const cached = _intentToolLists.get(tools);
  if (cached) return cached;
  const next = tools.map((tool) => {
    if (!canCarryIntent(tool)) return tool;
    const schema = tool.inputSchema;
    return {
      ...tool,
      inputSchema: {
        ...schema,
        type: schema.type || 'object',
        properties: { ...(schema.properties || {}), [TOOL_INTENT_PROPERTY_NAME]: { ...TOOL_INTENT_PROPERTY } },
      },
    };
  });
  _intentToolLists.set(tools, next);
  return next;
}

/** Remove `intent` from a call's arguments. Returns the handler's args and the intent. */
export function splitToolIntent(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || !Object.prototype.hasOwnProperty.call(args, TOOL_INTENT_PROPERTY_NAME)) {
    return { args, intent: null };
  }
  const { [TOOL_INTENT_PROPERTY_NAME]: raw, ...rest } = args;
  const intent = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, TOOL_INTENT_MAX_CHARS) : null;
  return { args: rest, intent };
}

// ── redaction, sizes and outcome ──────────────────────────────────────────

function safeJson(value) {
  if (value === undefined) return '';
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}

function cutUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  // Drop a trailing partial code point left by the byte cut.
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/�$/, '');
}

/** The stored form of a value under 'full': secret-redacted, then cut to 4 KB. */
export function redactToolCallValue(value, { maxBytes = TOOL_CALL_VALUE_CAP_BYTES } = {}) {
  const text = typeof value === 'string' ? value : safeJson(value);
  if (!text) return null;
  return cutUtf8(redact(text), maxBytes);
}

const REFUSAL_CODES = new Set(['mcp_authority_forbidden', 'project_scope_mismatch', 'refused']);
const REFUSAL_MESSAGE_RE = /\b(?:is not available (?:to this MCP session|in read-only MCP sessions)|is reserved for the node operator|is blocked during unauthenticated remote MCP dev bypass)\b/;
const TIMEOUT_CODES = new Set(['timeout', 'QUEUE_MCP_TIMEOUT', 'tool_timeout']);
const CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const MAX_PARSED_ERROR_CHARS = 65_536;

function shortCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `rpc_${value}`;
  const text = typeof value === 'string' ? value.trim() : '';
  return CODE_RE.test(text) ? text : null;
}

function firstText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const part = content.find((entry) => entry?.type === 'text' && typeof entry.text === 'string');
  return part ? part.text : '';
}

/**
 * Read a call's outcome from the tool's actual result: 'ok' | 'error' |
 * 'refused' | 'timeout', plus a short error code (never a message body).
 * An MCP result with isError — which travels with HTTP 200 — is an error.
 */
export function classifyToolResult(result, { thrown = null, refused = false } = {}) {
  if (thrown) {
    const code = shortCode(thrown?.code);
    if (TIMEOUT_CODES.has(thrown?.code) || /time(?:d)?[ -]?out/i.test(String(thrown?.name || ''))) {
      return { result: 'timeout', errorCode: code || 'timeout' };
    }
    return { result: refused ? 'refused' : 'error', errorCode: code || (refused ? 'refused' : 'exception') };
  }
  if (!result || typeof result !== 'object' || result.isError !== true) {
    return { result: 'ok', errorCode: null };
  }
  const text = firstText(result);
  let parsed = null;
  if (text && text.length <= MAX_PARSED_ERROR_CHARS && /^\s*[{[]/.test(text)) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  const errorField = typeof parsed?.error === 'string' ? parsed.error : '';
  const codeField = parsed?.code;
  if (parsed?.classification === 'timeout' || TIMEOUT_CODES.has(codeField) || /^Tool timed out\b/.test(errorField || text)) {
    return { result: 'timeout', errorCode: shortCode(codeField) || 'timeout' };
  }
  if (refused || REFUSAL_CODES.has(errorField) || REFUSAL_CODES.has(codeField) || REFUSAL_MESSAGE_RE.test(errorField || text)) {
    return { result: 'refused', errorCode: shortCode(codeField) || shortCode(errorField) || 'refused' };
  }
  return { result: 'error', errorCode: shortCode(codeField) || shortCode(errorField) || 'tool_error' };
}

/** Names only: the top-level argument keys. */
export function toolArgKeys(args) {
  return args && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args).slice(0, 64) : [];
}

/**
 * Build the stored row for one finished call. `call` carries what the call
 * path captured; nothing here runs on the call path.
 */
export function buildToolCallRecord(call, { logging = DEFAULT_TOOL_CALL_LOGGING, runContext = null } = {}) {
  const outcome = classifyToolResult(call.result, { thrown: call.thrown, refused: call.refused === true });
  const argsJson = safeJson(call.args ?? {});
  const resultJson = call.thrown ? '' : safeJson(call.result);
  const tool = call.tool === 'orbit_call' ? String(call.args?.tool || '').trim() : call.tool;
  // Env values are opaque. A name- or token-based redactor cannot identify a
  // credential supplied as a generic value, an envMap entry or free-form intent.
  const envMutation = /^orbit_(?:vercel|railway)_(?:set_env(?:_batch)?|env_set|sync_envs|delete_env)$/.test(tool);
  const full = logging === 'full' && !envMutation;
  return {
    started_at: new Date(call.startedAt).toISOString(),
    finished_at: new Date(call.finishedAt).toISOString(),
    duration_ms: Math.max(0, Math.round(call.durationMs || 0)),
    project: call.project || runContext?.project || null,
    session_id: call.sessionId || null,
    client_name: call.clientName || null,
    client_version: call.clientVersion || null,
    server: TOOL_CALL_SERVER,
    transport: TOOL_CALL_TRANSPORTS.includes(call.transport) ? call.transport : 'http',
    provider: runContext?.provider || null,
    model: runContext?.model || null,
    harness: runContext?.harness || null,
    run_id: Number.isSafeInteger(call.runId) ? call.runId : null,
    agent_session_id: call.agentSessionId || null,
    tool: String(call.tool || 'unknown').slice(0, 200),
    result: outcome.result,
    error_code: outcome.errorCode,
    arg_keys: JSON.stringify(toolArgKeys(call.args)),
    arg_bytes: Buffer.byteLength(argsJson, 'utf8'),
    result_bytes: Buffer.byteLength(resultJson, 'utf8'),
    intent: call.intent && !envMutation ? cutUtf8(redact(call.intent), TOOL_INTENT_MAX_CHARS * 4) : null,
    args_value: full ? redactToolCallValue(call.args ?? {}) : null,
    result_value: full ? (call.thrown ? redactToolCallValue({ error: shortCode(call.thrown?.code) || 'exception' }) : redactToolCallValue(call.result)) : null,
    logging: full ? 'full' : 'shape',
  };
}

const INSERT_COLUMNS = TOOL_CALL_RECORD_FIELDS.filter((field) => field !== 'id');
const _insertStatements = new WeakMap();

/** Insert finished-call rows in one transaction. Returns the number inserted. */
export function insertToolCalls(db, records) {
  if (!db || !Array.isArray(records) || !records.length) return 0;
  ensureAgentScorecardSchemaOnce(db);
  let statement = _insertStatements.get(db);
  if (!statement) {
    statement = db.prepare(`INSERT INTO agent_tool_calls (${INSERT_COLUMNS.join(', ')})
      VALUES (${INSERT_COLUMNS.map((column) => '@' + column).join(', ')})`);
    _insertStatements.set(db, statement);
  }
  const insertAll = db.transaction((rows) => { for (const row of rows) statement.run(row); });
  insertAll(records);
  return records.length;
}

export function insertToolCall(db, record) {
  return insertToolCalls(db, [record]);
}

// ── run context (provider, model, harness) ────────────────────────────────

export function resolveToolCallRunContext(db, { runId = null, agentSessionId = null } = {}) {
  const context = { project: null, provider: null, model: null, harness: null };
  if (Number.isSafeInteger(runId)) {
    try {
      const row = db.prepare(`
        SELECT project, model,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.resolvedProvider') END AS resolved_provider,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.provider') END AS meta_provider,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.resolvedModel') END AS resolved_model,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.resolvedRunner') END AS resolved_runner,
          CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.runner') END AS meta_runner
        FROM prompts WHERE id = ?`).get(runId);
      if (row) {
        context.project = row.project || null;
        context.provider = textOrNull(row.resolved_provider) || textOrNull(row.meta_provider);
        context.model = textOrNull(row.resolved_model) || textOrNull(row.model);
        context.harness = textOrNull(row.resolved_runner) || textOrNull(row.meta_runner);
      }
    } catch { /* no prompts table here */ }
  }
  if (agentSessionId && !context.harness) {
    try {
      const session = db.prepare('SELECT project_id, agent_id FROM agent_sessions WHERE session_id = ?').get(String(agentSessionId));
      if (session) {
        context.harness = textOrNull(session.agent_id);
        context.project = context.project || textOrNull(session.project_id);
      }
    } catch { /* no agent sessions table here */ }
  }
  return context;
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null;
}

// ── retention ─────────────────────────────────────────────────────────────

/**
 * Delete tool-call rows older than each project's toolCallRetentionDays
 * (default 30, 7–365). Called from Orbit's storage-retention job.
 */
export function pruneToolCalls(db, { projectSettings = () => null, now = Date.now(), batchSize = 5000 } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const projects = db.prepare('SELECT DISTINCT project FROM agent_tool_calls').all().map((row) => row.project);
  const remove = db.prepare(`DELETE FROM agent_tool_calls WHERE id IN (
    SELECT id FROM agent_tool_calls WHERE project IS ? AND started_at < ? LIMIT ?)`);
  let deleted = 0;
  for (const project of projects) {
    let settings = null;
    try { settings = project ? projectSettings(project) : null; } catch { settings = null; }
    const cutoff = new Date(now - resolveToolCallRetentionDays(settings) * 86_400_000).toISOString();
    for (;;) {
      const { changes } = remove.run(project, cutoff, batchSize);
      deleted += changes;
      if (changes < batchSize) break;
    }
  }
  return { deleted };
}

// ── the recorder the MCP transport calls ──────────────────────────────────

const CLIENT_MEMORY_LIMIT = 256;
const RUN_PROJECT_CACHE_LIMIT = 512;

/**
 * createToolCallRecorder({ getDb, projectSettings }) → recorder
 *
 *   recorder.begin(context) → handle  (call path; never throws)
 *     context: { tool, args, project, listProject, sessionId, clientName,
 *                clientVersion, clientKey, transport, runId, agentSessionId,
 *                refused }
 *     handle.args    — the arguments to pass to the handler (intent removed
 *                      when the project's toolIntentField is on)
 *     handle.finish({ result } | { thrown })
 *   recorder.toolsFor(project, tools) — tools/list with the intent field when on
 *   recorder.flush() — write pending rows now (tests; the deferred flush calls it)
 */
export function createToolCallRecorder({
  getDb,
  projectSettings = () => null,
  schedule = (fn) => setImmediate(fn),
  log = () => {},
} = {}) {
  let pending = [];
  let scheduled = false;
  let loggedFailure = false;
  const clients = new Map();
  const runProjects = new Map();

  const settingsFor = (project) => {
    if (!project) return null;
    try { return projectSettings(project) || null; } catch { return null; }
  };

  const runProject = (runId) => {
    if (!Number.isSafeInteger(runId)) return null;
    if (runProjects.has(runId)) return runProjects.get(runId);
    let project = null;
    try { project = getDb()?.prepare('SELECT project FROM prompts WHERE id = ?').get(runId)?.project || null; } catch { project = null; }
    if (runProjects.size >= RUN_PROJECT_CACHE_LIMIT) runProjects.clear();
    runProjects.set(runId, project);
    return project;
  };

  const flush = () => {
    scheduled = false;
    if (!pending.length) return 0;
    const batch = pending;
    pending = [];
    try {
      const db = getDb();
      if (!db) return 0;
      const contexts = new Map();
      const records = [];
      for (const call of batch) {
        try {
          const key = `${call.runId ?? ''}|${call.agentSessionId ?? ''}`;
          if (!contexts.has(key)) {
            contexts.set(key, (call.runId != null || call.agentSessionId)
              ? resolveToolCallRunContext(db, { runId: call.runId, agentSessionId: call.agentSessionId })
              : null);
          }
          const record = buildToolCallRecord(call, { logging: call.logging, runContext: contexts.get(key) });
          records.push(record);
          rememberFirstRunProjectList({ ...call, outcome: record.result });
        } catch { /* one malformed call never drops the batch */ }
      }
      return insertToolCalls(db, records);
    } catch (error) {
      if (!loggedFailure) {
        loggedFailure = true;
        try { log(`[agent-scorecard] tool-call record write failed: ${error?.message || error}`); } catch { /* ignore */ }
      }
      return 0;
    }
  };

  const enqueue = (call) => {
    pending.push(call);
    if (scheduled) return;
    scheduled = true;
    try { schedule(flush); } catch { scheduled = false; }
  };

  const passthrough = (args) => ({ args, finish() {} });

  function begin(context = {}) {
    const originalArgs = context.args;
    try {
      const runId = /^\d+$/.test(String(context.runId ?? '').trim()) ? Number(String(context.runId).trim()) : null;
      const project = textOrNull(context.project) || runProject(runId) || null;
      const settings = settingsFor(project);
      // The intent field is listed per session project; a call that names a
      // different project still has it removed when either project turned it on.
      const listProject = textOrNull(context.listProject);
      const intentOn = resolveToolIntentField(settings)
        || (listProject && listProject !== project && resolveToolIntentField(settingsFor(listProject)));
      const split = intentOn ? splitToolIntent(originalArgs) : { args: originalArgs, intent: null };
      const logging = resolveToolCallLogging(settings);
      if (logging === 'off') return passthrough(split.args);
      const remembered = context.clientKey ? clients.get(context.clientKey) : null;
      const startedAt = Date.now();
      const t0 = performance.now();
      let finished = false;
      return {
        args: split.args,
        finish({ result, thrown } = {}) {
          if (finished) return;
          finished = true;
          try {
            enqueue({
              tool: context.tool,
              args: split.args,
              intent: split.intent,
              result,
              thrown: thrown || null,
              refused: context.refused === true,
              project,
              sessionId: context.sessionId || null,
              clientName: context.clientName || remembered?.name || null,
              clientVersion: context.clientVersion || remembered?.version || null,
              transport: context.transport,
              runId,
              agentSessionId: context.agentSessionId || null,
              logging,
              startedAt,
              finishedAt: Date.now(),
              durationMs: performance.now() - t0,
            });
          } catch { /* recording never fails the call */ }
        },
      };
    } catch {
      return passthrough(originalArgs);
    }
  }

  /** Remember a client's initialize clientInfo for transports without a session id. */
  function noteClient(key, clientInfo) {
    try {
      if (!key || !clientInfo || typeof clientInfo !== 'object') return;
      if (clients.size >= CLIENT_MEMORY_LIMIT) clients.delete(clients.keys().next().value);
      clients.set(key, {
        name: typeof clientInfo.name === 'string' ? clientInfo.name.slice(0, 200) : null,
        version: typeof clientInfo.version === 'string' ? clientInfo.version.slice(0, 100) : null,
      });
    } catch { /* ignore */ }
  }

  function toolsFor(project, tools) {
    try {
      return resolveToolIntentField(settingsFor(project)) ? withToolIntentField(tools) : tools;
    } catch {
      return tools;
    }
  }

  return { begin, flush, noteClient, toolsFor, pendingCount: () => pending.length };
}

/**
 * Run one tool call through the recorder. The handler gets the recorder's
 * arguments (intent removed when enabled); its result or error is returned or
 * rethrown unchanged.
 */
export async function runRecordedToolCall(recorder, context, invoke) {
  let handle = null;
  try { handle = recorder ? recorder.begin(context) : null; } catch { handle = null; }
  const args = handle ? handle.args : context?.args;
  let result;
  try {
    result = await invoke(args);
  } catch (error) {
    try { handle?.finish({ thrown: error }); } catch { /* ignore */ }
    throw error;
  }
  try { handle?.finish({ result }); } catch { /* ignore */ }
  return result;
}
