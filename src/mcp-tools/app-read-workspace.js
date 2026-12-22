// #8515 — second batch of read-only MCP doors onto app views agents could not see:
//   orbit_agent_sessions_list   — the Sessions workspace's live session list
//   orbit_agent_session_get     — one live session's summary/metadata
//   orbit_coordinator_plans_list — Coordinator plans and their statuses
//   orbit_coordinator_plan_get  — one plan's steps (subtasks) and statuses
//   orbit_run_diary_read        — a project's Run Diary runs, or one run's text
//   orbit_version_status        — running/available version from local state
// Every reader wraps the function the matching dashboard route already calls
// (supplied by server.js through `appReadSources`, or imported here). Nothing
// here writes, spends, spawns, calls a model, or touches the network. These
// tools are registered by app-read.js, in the same 'app-read' category.
import { existsSync, readFileSync } from 'node:fs';
import { diaryRunId, listRunDiaries, parseRunDiaryFeedback, resolveDiaryFile, resolveRunDiary } from '../routes/run-diary.js';

export const APP_READ_WORKSPACE_TOOL_NAMES = Object.freeze([
  'orbit_agent_sessions_list',
  'orbit_agent_session_get',
  'orbit_coordinator_plans_list',
  'orbit_coordinator_plan_get',
  'orbit_run_diary_read',
  'orbit_version_status',
]);

// Orbit's response backstop (MAX_TOOL_RESULT_CHARS in src/mcp-server.js) is
// 10,000 characters of the pretty-printed text item. #8536: every app-read
// reply (and orbit_setup_status) is trimmed until the serialized result fits
// under 80% of it. A test pins TRANSPORT_LIMIT_CHARS to the transport constant.
export const TRANSPORT_LIMIT_CHARS = 10_000;
export const RESPONSE_BUDGET_CHARS = Math.floor(TRANSPORT_LIMIT_CHARS * 0.8);

const LIST_DEFAULT = 20;
const LIST_MAX = 50;
const DIARY_TEXT_DEFAULT = 3_000;
const DIARY_TEXT_MAX = 6_000;

export function boundedLimit(value, { fallback = LIST_DEFAULT, max = LIST_MAX } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

export function clip(value, max) {
  if (value == null) return null;
  const text = String(value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

// Free text (diary prose, agent status lines, error messages, prompt excerpts)
// can carry a credential mid-sentence. Those substrings are replaced in place
// so the rest of the text survives the whole-value redaction pass.
const INLINE_SECRET_RES = [
  /\b(?:sk|rk|pk|sk_live|sk_test|pk_live)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{8,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]+/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\b(?:tok|key|sess|orbit)_[A-Za-z0-9]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]+/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(:\/\/)[^\s/:@]+:[^\s/@]+@/g,
  /([?&](?:key|token|api_key|apikey|access_token|secret|sig|signature)=)[^&\s"'<>]+/gi,
];
const LONG_RUN_RE = /[A-Za-z0-9+=_]{40,}/g;
// Contains a space so redactSecrets' `bearer <8+ chars>` rule does not then
// hide the whole scrubbed string.
export const REMOVED = '[secret removed]';

export function scrubText(value) {
  if (value == null) return value;
  let text = String(value);
  for (const re of INLINE_SECRET_RES) {
    text = text.replace(re, (match, lead) => {
      if (typeof lead === 'string' && /^(bearer|basic|token)$/i.test(lead)) return `${lead} ${REMOVED}`;
      if (lead === '://') return `://${REMOVED}@`;
      // The parameter name goes too: redactSecrets hides any whole string
      // that still contains `?token=`.
      if (typeof lead === 'string' && /=$/.test(lead)) return `${lead[0]}${REMOVED}`;
      return REMOVED;
    });
  }
  // A long mixed-case-and-digit run with no separators is treated as a key.
  // Pure hex (commit hashes) and hyphenated slugs or paths are left alone.
  return text.replace(LONG_RUN_RE, (run) => (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run) ? REMOVED : run));
}

const scrubClip = (value, max) => (value == null ? null : clip(scrubText(value), max));

// Identifier fields redactSecrets would otherwise mistake for a key (a
// 40-character commit hash, a long lowercase session id). Kept only when the
// value is a plain lowercase identifier with no credential prefix.
// #8518 adds `commit` (timeline prompt rows) and `alertId` (Sweep alert ids).
const SAFE_ID_KEYS = new Set(['sessionId', 'baseCommit', 'commitHash', 'commit', 'hash', 'runId', 'projectId', 'baseBranch', 'integrationBranch', 'file', 'alertId']);
const PLAIN_ID_RE = /^[a-z0-9][a-z0-9._:/-]{0,199}$/;
const ID_SECRET_PREFIX_RE = /^(?:sk|rk|pk|ghp|gho|ghs|ghu|ghr|github_pat|xox[abprs]|tok|key|sess|orbit|glpat)[-_]/;

function isMarker(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && value.redacted === true);
}

export function redactPayload(value, redact, key = '') {
  if (typeof value === 'string' && SAFE_ID_KEYS.has(key) && PLAIN_ID_RE.test(value) && !ID_SECRET_PREFIX_RE.test(value)) return value;
  if (value && typeof value === 'object') {
    // A credential-named key hides its whole value, whatever its shape.
    if (key && isMarker(redact({}, key))) return redact(value, key);
    if (Array.isArray(value)) return value.map((item) => redactPayload(item, redact, ''));
    const out = {};
    for (const [k, item] of Object.entries(value)) out[k] = redactPayload(item, redact, k);
    return out;
  }
  // Every string is scrubbed in place first, so a credential inside a title
  // or message is cut out without hiding the rest of the text.
  return redact(typeof value === 'string' ? scrubText(value) : value, key);
}

function parseJson(value) {
  if (value == null || typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return value; }
}

// Drops items from the end of `payload[listKey]` until the serialized payload
// fits the budget; records how many were dropped.
// result() pretty-prints with two-space indentation, so measure the same way.
export const sizeOf = (payload) => JSON.stringify(payload, null, 2).length;

export function fitList(payload, listKey, budget = RESPONSE_BUDGET_CHARS) {
  const list = payload[listKey];
  if (!Array.isArray(list)) return payload;
  let dropped = 0;
  while (list.length > 0 && sizeOf(payload) > budget) {
    list.pop();
    dropped += 1;
  }
  if (dropped) payload.truncatedForSize = { list: listKey, dropped };
  return payload;
}

// #8536 — the general form of fitList for nested read models (settings
// sections, quota, API usage, setup checks). While `payload` is over the
// budget, the largest array under `container[key]` loses items from its end,
// else the largest long string is clipped, else the largest object member is
// replaced by a size marker. Returns what was cut, as dotted paths relative to
// `container[key]`, so the caller can tell the agent how to read the rest.
const CUT_MIN_CHARS = 200;
// Room kept free for the leftOut notes a reader adds after cutting.
export const FIT_BUDGET_CHARS = RESPONSE_BUDGET_CHARS - 1_400;
// A last pass that runs after leftOut is written keeps room for its own notes.
export const BACKSTOP_BUDGET_CHARS = RESPONSE_BUDGET_CHARS - 600;

// Drops items from the end of `list` until `payload` fits; returns how many.
export function popUntilFits(payload, list, budget = FIT_BUDGET_CHARS, keep = 0) {
  let dropped = 0;
  while (Array.isArray(list) && list.length > keep && sizeOf(payload) > budget) {
    list.pop();
    dropped += 1;
  }
  return dropped;
}

function largestCuttable(node, path, parent, parentKey, best) {
  if (node == null || typeof node !== 'object') {
    if (typeof node === 'string' && node.length > CUT_MIN_CHARS && (!best.string || node.length > best.string.size)) {
      best.string = { parent, key: parentKey, path, size: node.length };
    }
    return;
  }
  if (Array.isArray(node)) {
    const size = JSON.stringify(node, null, 2).length;
    if (node.length > 0 && (!best.array || size > best.array.size)) best.array = { node, path, size };
    node.forEach((item, index) => largestCuttable(item, path ? `${path}.${index}` : String(index), node, index, best));
    return;
  }
  for (const [childKey, child] of Object.entries(node)) {
    const childPath = path ? `${path}.${childKey}` : childKey;
    if (child && typeof child === 'object') {
      const childSize = JSON.stringify(child, null, 2).length;
      if (childSize > CUT_MIN_CHARS && (!best.object || childSize > best.object.size)) {
        best.object = { parent: node, key: childKey, path: childPath, size: childSize };
      }
    }
    largestCuttable(child, childPath, node, childKey, best);
  }
}

export function shrinkToFit(payload, container, key, budget = FIT_BUDGET_CHARS) {
  const cuts = new Map();
  for (let guard = 0; guard < 400; guard += 1) {
    const over = sizeOf(payload) - budget;
    if (over <= 0) break;
    const best = {};
    largestCuttable(container[key], '', container, key, best);
    if (best.array && best.array.size > over / 2) {
      const { node, path, size } = best.array;
      // At most half per pass, so several large lists are cut evenly.
      const drop = Math.min(Math.ceil(node.length / 2), Math.max(1, Math.ceil((node.length * (over + 64)) / Math.max(1, size))));
      const from = node.length - drop;
      node.splice(from, drop);
      const prior = cuts.get(path);
      cuts.set(path, { path, kind: 'items', keptItems: from, droppedItems: drop + (prior?.droppedItems || 0) });
    } else if (best.string) {
      const { parent, key: stringKey, path, size } = best.string;
      const keep = Math.max(80, size - over - 64);
      parent[stringKey] = `${parent[stringKey].slice(0, keep)}…`;
      cuts.set(path, { path, kind: 'text', keptChars: keep, originalChars: cuts.get(path)?.originalChars || size });
    } else if (best.object) {
      const { parent, key: objectKey, path, size } = best.object;
      parent[objectKey] = { leftOut: true, chars: size };
      cuts.set(path, { path, kind: 'section', chars: size });
    } else if (best.array) {
      const { node, path } = best.array;
      node.pop();
      const prior = cuts.get(path);
      cuts.set(path, { path, kind: 'items', keptItems: node.length, droppedItems: 1 + (prior?.droppedItems || 0) });
    } else {
      break;
    }
  }
  return [...cuts.values()];
}

// ── Sessions workspace ─────────────────────────────────────────────────────

function sessionMatchesProject(session, project) {
  return String(session?.projectId || '') === project || String(session?.projectName || '') === project;
}

function sessionSummary(session) {
  return {
    sessionId: session.sessionId,
    projectId: session.projectId ?? null,
    projectName: session.projectName ?? null,
    title: clip(session.title, 120),
    agentId: session.agentId ?? null,
    agentLabel: session.agentLabel ?? null,
    processState: session.processState ?? null,
    alive: session.alive === true,
    staleReason: session.staleReason ?? null,
    channelMode: session.channelMode ?? null,
    turnState: session.turnState ?? null,
    startedAt: session.startedAt ?? null,
    lastActivityAt: session.lastActivityAt ?? null,
    endedAt: session.endedAt ?? null,
    pendingAskCount: Number(session.pendingAsks?.count || 0),
  };
}

function sessionDetail(session) {
  return {
    ...sessionSummary(session),
    workspacePath: session.workspacePath ?? null,
    baseCommit: session.baseCommit ?? null,
    baseBranch: session.baseBranch ?? null,
    viewers: Number(session.viewers || 0),
    hasLease: session.hasLease === true,
    leaseHolder: session.leaseHolder ?? null,
    pendingAsks: {
      count: Number(session.pendingAsks?.count || 0),
      first: clip(session.pendingAsks?.first, 120),
    },
    // The rail's one-line status: the agent's latest prose, already capped at
    // 200 characters by the session runtime. No transcript is read.
    lastAgentText: scrubClip(session.lastAgentText, 300),
    pipelineQueueRowIds: (Array.isArray(session.pipelineQueueRowIds) ? session.pipelineQueueRowIds : []).slice(0, 20),
  };
}

// ── Coordinator ────────────────────────────────────────────────────────────

function coordinatorSummary(row) {
  return {
    id: row.id,
    project: row.project ?? null,
    title: clip(row.title, 200),
    status: row.status ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
    startedAt: row.started_at ?? null,
    integrationBranch: row.integration_branch ?? null,
    baseCommit: row.base_commit ?? null,
    maxParallel: row.max_parallel ?? null,
  };
}

function subtaskStep(st, { includePrompts = false } = {}) {
  const files = Array.isArray(st.files_touched) ? st.files_touched : [];
  return {
    id: st.id,
    title: clip(st.title, 200),
    phase: st.phase ?? null,
    status: st.status ?? null,
    dependsOn: Array.isArray(st.depends_on) ? st.depends_on.slice(0, 20) : [],
    queueEntryId: st.queue_entry_id ?? null,
    commitHash: st.commit_hash ?? null,
    qaStatus: st.qa_status ?? null,
    complexity: st.complexity ?? null,
    model: st.model ?? null,
    retryCount: st.retry_count ?? 0,
    startedAt: st.started_at ?? null,
    completedAt: st.completed_at ?? null,
    errorMessage: scrubClip(st.error_message, 300),
    filesTouched: files.slice(0, 10),
    filesTouchedCount: files.length,
    conflictsWith: (Array.isArray(st.conflicts) ? st.conflicts : []).map((c) => c?.subtask_id).filter((v) => v != null).slice(0, 20),
    ...(includePrompts ? { promptExcerpt: scrubClip(st.prompt, 400) } : {}),
  };
}

function coordinatorDetail(detail, { includePrompts = false, limit = LIST_MAX } = {}) {
  const subtasks = Array.isArray(detail.subtasks) ? detail.subtasks : [];
  const counts = {};
  for (const st of subtasks) counts[st?.status || 'unknown'] = (counts[st?.status || 'unknown'] || 0) + 1;
  return {
    ...coordinatorSummary(detail),
    parentState: detail.parent_state ?? null,
    integrationQaStatus: detail.integration_qa_status ?? null,
    sharedContextExcerpt: scrubClip(detail.shared_context, 500),
    warnings: detail.warnings == null ? null : scrubClip(typeof detail.warnings === 'string' ? detail.warnings : JSON.stringify(detail.warnings), 600),
    decomposeError: parseJsonClip(detail.decompose_error, 400),
    resumeError: parseJsonClip(detail.resume_error, 400),
    costProjection: detail.cost_projection ?? null,
    subtaskCount: subtasks.length,
    subtaskStatusCounts: counts,
    steps: subtasks.slice(0, limit).map((st) => subtaskStep(st, { includePrompts })),
  };
}

export function parseJsonClip(value, max) {
  const parsed = parseJson(value);
  if (parsed == null) return null;
  if (typeof parsed === 'string') return scrubClip(parsed, max);
  const text = JSON.stringify(parsed);
  if (text.length > max) return scrubClip(text, max);
  try { return JSON.parse(scrubText(text)); } catch { return scrubClip(text, max); }
}

// ── Run Diary ──────────────────────────────────────────────────────────────

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

// The diary is an HTML page; agents get its readable text.
export function diaryHtmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|pre|blockquote|header|footer)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+|#39);/gi, (m, name) => {
      const key = name.toLowerCase();
      if (ENTITIES[key] != null) return ENTITIES[key];
      if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16) || 32);
      if (key.startsWith('#')) return String.fromCodePoint(Number(key.slice(1)) || 32);
      return m;
    })
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function diaryEntry(entry) {
  return {
    runId: diaryRunId({ selectedFile: entry.queryFile }),
    file: entry.queryFile,
    label: clip(entry.label, 120),
    status: entry.status ?? null,
    createdAt: entry.createdAt ?? null,
    updatedAt: entry.updatedAt ?? null,
    ...(entry.legacy ? { legacy: true } : {}),
  };
}

function readDiaryText(diary, { maxChars, from }) {
  let html;
  try { html = readFileSync(diary.filePath, 'utf8'); } catch { return null; }
  const text = scrubText(diaryHtmlToText(html));
  const truncated = text.length > maxChars;
  const shown = !truncated ? text : from === 'start' ? text.slice(0, maxChars) : text.slice(text.length - maxChars);
  let feedback = [];
  try {
    const path = diary.feedbackFilePath;
    if (path && existsSync(path)) feedback = parseRunDiaryFeedback(readFileSync(path, 'utf8'), diaryRunId(diary));
  } catch { feedback = []; }
  return {
    runId: diaryRunId(diary),
    file: diary.selectedFile || null,
    createdAt: diary.createdAt ?? null,
    updatedAt: diary.updatedAt ?? null,
    text: shown,
    textChars: text.length,
    truncated: truncated ? (from === 'start' ? 'end_cut' : 'start_cut') : false,
    feedbackCount: feedback.length,
    feedback: feedback.slice(-10).map((item) => ({
      timestamp: item.timestamp, author: clip(item.author, 80), kind: item.kind, text: scrubClip(item.text, 400),
    })),
  };
}

// ── Factory ────────────────────────────────────────────────────────────────

export function createAppReadWorkspaceTools({ sources = {}, redact, result, refuse, resolveProjectScope }) {
  const done = (payload) => result(redactPayload(payload, redact));

  async function sessionsList(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readAgentSessions !== 'function') return refuse('The Sessions workspace is not available in this Orbit process.', 'unavailable');
    const state = String(args.state || 'all').trim().toLowerCase();
    if (!['all', 'running', 'ended'].includes(state)) return refuse('state must be "all", "running" or "ended".', 'invalid_state');
    const limit = boundedLimit(args.limit);
    let sessions = (await sources.readAgentSessions()) || [];
    if (!Array.isArray(sessions)) sessions = [];
    if (scope.project) sessions = sessions.filter((s) => sessionMatchesProject(s, scope.project));
    if (state !== 'all') sessions = sessions.filter((s) => (s?.processState || (s?.endedAt ? 'ended' : 'running')) === state);
    sessions.sort((a, b) => String(b?.lastActivityAt || b?.startedAt || '').localeCompare(String(a?.lastActivityAt || a?.startedAt || '')));
    const total = sessions.length;
    const payload = {
      ok: true,
      ...(scope.project ? { project: scope.project } : {}),
      total,
      returned: Math.min(total, limit),
      sessions: sessions.slice(0, limit).map(sessionSummary),
      notes: ['Live Sessions held by this Orbit process (what the Sessions workspace rail shows). Ended Sessions\' saved history is not read here: it needs the encrypted history store and may ask other nodes over the network.',
        'No transcript is returned; orbit_agent_session_get gives one Session\'s latest status line.'],
    };
    return done(fitList(payload, 'sessions'));
  }

  async function sessionGet(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const sessionId = String(args.session_id ?? args.sessionId ?? '').trim();
    if (!sessionId) return refuse('session_id is required.', 'session_id_required');
    if (typeof sources.readAgentSessions !== 'function') return refuse('The Sessions workspace is not available in this Orbit process.', 'unavailable');
    const sessions = (await sources.readAgentSessions()) || [];
    const session = (Array.isArray(sessions) ? sessions : []).find((s) => s?.sessionId === sessionId);
    if (!session || (scope.project && !sessionMatchesProject(session, scope.project))) {
      return refuse(`No live Session '${sessionId}' in this Orbit process${scope.project ? ` for project ${scope.project}` : ''}.`, 'not_found');
    }
    return done({ ok: true, session: sessionDetail(session) });
  }

  async function plansList(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readCoordinators !== 'function') return refuse('Coordinator plans are not available in this Orbit process.', 'unavailable');
    const limit = boundedLimit(args.limit);
    let statuses = args.status ?? args.statuses ?? null;
    if (Array.isArray(statuses)) statuses = statuses.slice(0, 20);
    let rows;
    try { rows = await sources.readCoordinators(statuses || undefined); } catch (error) {
      return refuse(`Coordinator plans could not be read: ${clip(error?.message, 200)}`, 'queue_unavailable');
    }
    rows = Array.isArray(rows) ? rows : [];
    if (scope.project) rows = rows.filter((row) => String(row?.project || '') === scope.project);
    const payload = {
      ok: true,
      ...(scope.project ? { project: scope.project } : {}),
      total: rows.length,
      returned: Math.min(rows.length, limit),
      plans: rows.slice(0, limit).map(coordinatorSummary),
      notes: ['Newest first (by last update). Use orbit_coordinator_plan_get for a plan\'s steps.'],
    };
    return done(fitList(payload, 'plans'));
  }

  async function planGet(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const id = Number(args.id ?? args.coordinator_id);
    if (!Number.isSafeInteger(id) || id <= 0) return refuse('id must be a positive coordinator id.', 'id_required');
    if (typeof sources.readCoordinatorDetail !== 'function') return refuse('Coordinator plans are not available in this Orbit process.', 'unavailable');
    let detail;
    try { detail = await sources.readCoordinatorDetail(id); } catch (error) {
      return refuse(`The plan could not be read: ${clip(error?.message, 200)}`, 'queue_unavailable');
    }
    if (!detail || (scope.project && String(detail.project || '') !== scope.project)) {
      return refuse(`Coordinator plan ${id} was not found${scope.project ? ` in project ${scope.project}` : ''}.`, 'not_found');
    }
    const plan = coordinatorDetail(detail, { includePrompts: args.include_prompts === true, limit: boundedLimit(args.limit, { fallback: LIST_MAX }) });
    const payload = { ok: true, plan };
    // Trim steps first if the plan is still too large.
    let dropped = 0;
    while (plan.steps.length > 0 && sizeOf(payload) > RESPONSE_BUDGET_CHARS) { plan.steps.pop(); dropped += 1; }
    if (dropped) payload.truncatedForSize = { list: 'plan.steps', dropped };
    return done(payload);
  }

  async function diaryRead(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const slug = scope.project;
    if (!slug) return refuse('project is required.', 'project_required');
    if (typeof sources.readProjects !== 'function') return refuse('Projects are not available in this Orbit process.', 'unavailable');
    const project = (sources.readProjects() || {})[slug];
    if (!project) return refuse(`Project '${slug}' not found.`, 'project_not_found');
    const diary = resolveRunDiary(project, { readOnly: true });
    if (!diary?.exists) {
      return done({ ok: true, project: slug, available: false, configured: !!diary?.configured, runs: [], note: diary?.configured ? 'A diary path is configured but no diary file exists yet.' : 'No Run Diary is configured for this project.' });
    }
    const maxChars = boundedLimit(args.max_chars, { fallback: DIARY_TEXT_DEFAULT, max: DIARY_TEXT_MAX });
    const from = String(args.from || 'end').trim().toLowerCase() === 'start' ? 'start' : 'end';
    const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : null;
    if (diary.isIndex && !file) {
      const statusOf = typeof sources.readRunDiaryStatus === 'function' ? (run) => sources.readRunDiaryStatus(slug, run) : () => ({});
      const entries = listRunDiaries(project, statusOf, { readOnly: true });
      const limit = boundedLimit(args.limit);
      const payload = {
        ok: true,
        project: slug,
        available: true,
        total: entries.length,
        returned: Math.min(entries.length, limit),
        runs: entries.slice(0, limit).map(diaryEntry),
        notes: ['Newest first. Pass a run\'s `file` to read that run\'s text and feedback.'],
      };
      return done(fitList(payload, 'runs'));
    }
    const selected = diary.isIndex ? resolveDiaryFile(project, file, { readOnly: true }) : diary;
    if (!selected?.exists) return refuse(`No diary run '${clip(file, 200)}' in project ${slug}.`, 'not_found');
    const read = readDiaryText(selected, { maxChars, from });
    if (!read) return refuse('The diary file could not be read.', 'unreadable');
    const payload = { ok: true, project: slug, run: read };
    // Oldest feedback goes first, then the text is cut further, until it fits.
    while (read.feedback.length > 0 && sizeOf(payload) > RESPONSE_BUDGET_CHARS) read.feedback.shift();
    // Newlines and quotes are escaped in JSON, so cut by the text's encoded cost.
    const over = sizeOf(payload) - RESPONSE_BUDGET_CHARS;
    if (over > 0) {
      const perChar = Math.max(1, (JSON.stringify(read.text).length - 2) / Math.max(1, read.text.length));
      const keep = Math.max(0, Math.floor(read.text.length - over / perChar) - 50);
      read.text = from === 'start' ? read.text.slice(0, keep) : read.text.slice(read.text.length - keep);
      read.truncated = from === 'start' ? 'end_cut' : 'start_cut';
    }
    return done(payload);
  }

  async function versionStatus() {
    if (typeof sources.readVersion !== 'function') return refuse('Version status is not available in this Orbit process.', 'unavailable');
    const read = await sources.readVersion();
    if (!read) return refuse('Version status is not available in this Orbit process.', 'unavailable');
    const availability = read.availability || {};
    const running = read.running ?? read.version ?? null;
    const available = read.available ?? null;
    const updates = typeof sources.readUpdateSettings === 'function' ? (sources.readUpdateSettings() || null) : null;
    return done({
      ok: true,
      running,
      available,
      newerVersionKnown: Boolean(available && running && available !== running && availability.trustworthy === true),
      availability: {
        state: availability.state ?? null,
        reason: availability.reason ?? null,
        trustworthy: availability.trustworthy === true,
        trustSource: availability.trustSource ?? null,
        available: availability.available ?? null,
        canonicalBranch: availability.canonicalBranch ?? null,
        blockSubject: clip(availability.blockSubject, 200),
        blockDescription: clip(availability.blockDescription, 400),
        checkedAt: availability.checkedAt ?? null,
        error: clip(availability.error, 200),
      },
      gitState: read.gitState ?? null,
      environment: read.environment ?? null,
      autoUpdate: updates && typeof updates.autoUpdate === 'boolean' ? updates.autoUpdate : null,
      notes: ['From state this process already holds: the version locked at startup and the last availability snapshot. No update check, fetch or git read is started; if availability.state is "undetermined" with reason "not_checked_yet", open the app (its version badge starts the check) and read again.',
        'The desktop auto-updater\'s download state lives in the Electron main process and is not included.'],
    });
  }

  const handlers = {
    orbit_agent_sessions_list: sessionsList,
    orbit_agent_session_get: sessionGet,
    orbit_coordinator_plans_list: plansList,
    orbit_coordinator_plan_get: planGet,
    orbit_run_diary_read: diaryRead,
    orbit_version_status: versionStatus,
  };
  return { toolNames: APP_READ_WORKSPACE_TOOL_NAMES, handlers };
}
