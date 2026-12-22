// #8518 — third batch of read-only MCP doors onto app views agents could not see:
//   orbit_sweep_runs_list     — Sweep convergence runs Orbit recorded (status, iterations, merge alert)
//   orbit_sweep_run_get       — one Sweep convergence run with its details
//   orbit_timeline_list       — the History timeline feed (prompts, deploys, merges, QA runs),
//                               plus imported git commits (#8560) and recorded
//                               outside sessions (#8613)
//   orbit_completion_run_log  — the end of a finished prompt's saved run log
//   orbit_queue_pause_status  — whether the queue is paused, globally and per project, and why
// Every reader wraps the function the matching dashboard route already calls
// (supplied by server.js through `appReadSources`). Nothing here writes, spends,
// starts a Sweep, refreshes a shared cache, or touches the network. These tools
// are registered by app-read.js, in the same 'app-read' category.
import { basename } from 'node:path';
import {
  RESPONSE_BUDGET_CHARS,
  boundedLimit,
  clip,
  fitList,
  parseJsonClip,
  redactPayload,
  scrubText,
  sizeOf,
} from './app-read-workspace.js';

export const APP_READ_HISTORY_TOOL_NAMES = Object.freeze([
  'orbit_sweep_runs_list',
  'orbit_sweep_run_get',
  'orbit_timeline_list',
  'orbit_completion_run_log',
  'orbit_queue_pause_status',
]);

const LIST_DEFAULT = 20;
const LIST_MAX = 50;
const TIMELINE_DEFAULT = 30;
const TIMELINE_MAX = 100;
// The timeline route itself caps a read at 500 events.
const TIMELINE_WINDOW = 500;
const TIMELINE_TYPES = new Set(['prompt', 'deploy', 'coordinator', 'qa', 'commit', 'session']);
// #8560 — commits imported from a project's git history (not Orbit runs).
const COMMIT_FILES_SHOWN = 10;
const COMMIT_LABEL = 'Imported from git history (not an Orbit run)';
// #8613 — Claude Code / Codex sessions recorded from local transcripts.
const SESSION_PROMPTS_SHOWN = 3;
const SESSION_FILES_SHOWN = 10;
const SESSION_HARNESS_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex' };
const LOG_DEFAULT = 4_000;
const LOG_MAX = 6_000;
const LOG_TAIL_MARGIN_BYTES = 2_048;
const PROMPT_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const scrubClip = (value, max) => (value == null ? null : clip(scrubText(value), max));

// ── Sweep convergence ──────────────────────────────────────────────────────

function sweepRunSummary(row) {
  return {
    id: row.id,
    project: row.project ?? null,
    target: row.target ?? null,
    coordinatorId: row.coordinator_id ?? null,
    status: row.status ?? null,
    reason: scrubClip(row.reason, 300),
    iterations: Number(row.iterations || 0),
    finalVerdictReference: scrubClip(row.final_verdict_reference, 300),
    pendingHumanMerge: row.pendingHumanMerge === true,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

// ── Timeline ───────────────────────────────────────────────────────────────

function timelineEvent(event) {
  const base = {
    id: event.id,
    type: event.type ?? null,
    ts: event.ts ?? null,
    project: event.project ?? null,
    projectName: clip(event.projectName, 80),
  };
  if (event.type === 'prompt') {
    return {
      ...base,
      promptNumber: event.promptNumber ?? null,
      description: scrubClip(event.description, 200),
      status: event.status ?? null,
      model: event.model ?? null,
      commit: event.commit ?? null,
      notesExcerpt: scrubClip(event.notes, 240),
    };
  }
  if (event.type === 'deploy') {
    return {
      ...base,
      source: event.source ?? null,
      status: event.status ?? null,
      url: scrubClip(event.url, 200),
      commitMessage: scrubClip(event.commitMessage, 200),
    };
  }
  if (event.type === 'coordinator') {
    return { ...base, title: scrubClip(event.title, 200), subtaskCount: event.subtaskCount ?? 0, integrationBranch: event.integrationBranch ?? null };
  }
  if (event.type === 'qa') {
    return { ...base, promptNumber: event.promptNumber ?? null, passCount: event.passCount ?? 0, failCount: event.failCount ?? 0, flakyCount: event.flakyCount ?? 0 };
  }
  if (event.type === 'commit') {
    const files = Array.isArray(event.files) ? event.files : [];
    return {
      ...base,
      source: 'git-import',
      label: COMMIT_LABEL,
      commit: event.commit ?? null,
      author: scrubClip(event.author, 80),
      subject: scrubClip(event.subject, 200),
      bodyExcerpt: scrubClip(event.bodyExcerpt, 240),
      files: files.slice(0, COMMIT_FILES_SHOWN).map((file) => clip(file, 160)),
      filesTotal: Number(event.filesTotal ?? files.length) || 0,
      ...(event.referencedPromptNumber ? { referencedPromptNumber: event.referencedPromptNumber } : {}),
    };
  }
  if (event.type === 'session') {
    const prompts = Array.isArray(event.prompts) ? event.prompts : [];
    const files = Array.isArray(event.files) ? event.files : [];
    return {
      ...base,
      source: 'session-watch',
      label: `Recorded from a ${SESSION_HARNESS_NAMES[event.harness] || 'local'} session Orbit did not run`,
      harness: event.harness ?? null,
      sessionId: event.sessionId ?? null,
      startedAt: event.startedAt ?? null,
      endedAt: event.endedAt ?? null,
      model: clip(event.model, 80),
      entrypoint: clip(event.entrypoint, 60),
      title: scrubClip(event.title, 160),
      promptCount: Number(event.promptCount ?? prompts.length) || 0,
      prompts: prompts.slice(0, SESSION_PROMPTS_SHOWN).map((text) => scrubClip(text, 240)),
      finalSummary: scrubClip(event.finalSummary, 300),
      files: files.slice(0, SESSION_FILES_SHOWN).map((file) => clip(file, 160)),
      filesTotal: Number(event.filesTotal ?? files.length) || 0,
      secretsRedacted: Number(event.secretsRedacted ?? 0) || 0,
    };
  }
  return base;
}

function parseFiles(value) {
  if (Array.isArray(value)) return value;
  try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

// Rows from listImportedGitCommits (src/git-import-entry-store.js).
export function importedCommitEvent(row, projectName = null) {
  const files = parseFiles(row.files_json ?? row.files);
  const hash = String(row.source_commit_hash || '');
  return {
    id: `commit-${row.project}-${hash.slice(0, 12)}`,
    type: 'commit',
    ts: row.committed_at ?? null,
    project: row.project ?? null,
    projectName: projectName || row.project || null,
    commit: hash || null,
    author: row.author_name ?? null,
    subject: row.subject ?? null,
    bodyExcerpt: row.body_excerpt ?? null,
    files,
    filesTotal: row.files_total ?? files.length,
    referencedPromptNumber: row.imported_prompt_number ?? null,
  };
}

// Rows from listWatchedSessions (src/watched-session-store.js). Their text was
// scrubbed by the secret scan before it was stored.
export function watchedSessionEvent(row, projectName = null) {
  const prompts = parseFiles(row.prompts_json ?? row.prompts);
  const files = parseFiles(row.files_json ?? row.files);
  return {
    // Short: redactPayload hides any 40+ character token-like string.
    id: `session-${row.harness}-${String(row.session_id || '').replace(/-/g, '').slice(0, 12)}`,
    type: 'session',
    ts: row.started_at ?? row.recorded_at ?? null,
    project: row.project ?? null,
    projectName: projectName || row.project || null,
    harness: row.harness ?? null,
    sessionId: row.session_id ?? null,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    model: row.model ?? null,
    entrypoint: row.entrypoint ?? null,
    title: row.title ?? null,
    prompts,
    promptCount: row.prompt_count ?? prompts.length,
    finalSummary: row.final_summary ?? null,
    files,
    filesTotal: row.files_total ?? files.length,
    secretsRedacted: row.secrets_redacted ?? 0,
  };
}

// ── Queue pause ────────────────────────────────────────────────────────────

const reasonShape = (reason) => (reason == null ? null : parseJsonClip(reason, 600));

function attributionShape(attribution) {
  if (!attribution) return null;
  return { actor: clip(attribution.actor, 64), surface: clip(attribution.surface, 120), timestamp: attribution.timestamp ?? null };
}

function projectPauseShape(state) {
  return {
    project: state.project ?? null,
    paused: state.paused === true,
    userPaused: state.userPaused === true,
    systemPaused: state.systemPaused === true,
    reason: reasonShape(state.reason),
    systemReason: state.systemPaused === true ? reasonShape(state.systemReason) : null,
    updatedAt: state.updatedAt ?? null,
    updatedBy: clip(state.updatedBy, 160),
    attribution: attributionShape(state.attribution),
  };
}

function pauseStatusShape(status, { project }) {
  const projectPauses = Array.isArray(status.projectPauses) ? status.projectPauses : [];
  const blocked = Array.isArray(status.blockedProjects) ? status.blockedProjects : [];
  return {
    ok: true,
    scope: project ? 'project' : 'global',
    ...(project ? { project } : {}),
    paused: status.paused === true,
    userPaused: status.userPaused === true,
    systemPaused: status.systemPaused === true,
    reason: reasonShape(status.reason),
    restoredFromLastSession: status.restored === true,
    running: Number(status.running || 0),
    held: Number(status.held || 0),
    updatedAt: status.updatedAt ?? null,
    updatedBy: clip(status.updatedBy, 160),
    attribution: attributionShape(status.attribution),
    systemPauseRecovery: clip(status.systemPauseRecovery, 400),
    ...(project ? {} : {
      projectPauseCount: projectPauses.length,
      projectPauses: projectPauses.slice(0, LIST_MAX).map(projectPauseShape),
      blockedProjects: blocked.slice(0, LIST_MAX).map((b) => ({
        project: b.project ?? null,
        reason: reasonShape(b.reason),
        running: Number(b.running || 0),
        held: Number(b.held || 0),
        recovery: clip(b.recovery, 200),
      })),
    }),
    notes: project
      ? ['This project\'s own pause row. globalManualPause is the fleet-wide manual pause, which also stops this project; dispatchStopped is true when either is on.']
      : ['Global: "paused" is the fleet-wide manual pause only. Projects paused by a person or stopped by Orbit for safety are listed in projectPauses; systemPaused projects also appear in blockedProjects.'],
  };
}

// ── Factory ────────────────────────────────────────────────────────────────

export function createAppReadHistoryTools({ sources = {}, redact, result, refuse, resolveProjectScope }) {
  const done = (payload) => result(redactPayload(payload, redact));

  async function sweepRunsList(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readSweepRuns !== 'function') return refuse('Sweep results are not available in this Orbit process.', 'unavailable');
    const limit = boundedLimit(args.limit, { fallback: LIST_DEFAULT, max: LIST_MAX });
    const status = typeof args.status === 'string' && args.status.trim() ? args.status.trim().slice(0, 64) : null;
    let read;
    try { read = await sources.readSweepRuns({ project: scope.project, status, limit }); } catch (error) {
      return refuse(`Sweep results could not be read: ${clip(error?.message, 200)}`, 'queue_unavailable');
    }
    const rows = Array.isArray(read?.rows) ? read.rows : [];
    const payload = {
      ok: true,
      ...(scope.project ? { project: scope.project } : {}),
      ...(status ? { status } : {}),
      total: Number(read?.total || 0),
      returned: Math.min(rows.length, limit),
      runs: rows.slice(0, limit).map(sweepRunSummary),
      notes: ['Sweep convergence runs Orbit recorded, newest first. pendingHumanMerge marks a run waiting for a person to merge (the dashboard\'s Sweep convergence alert).',
        'The Sweep view\'s own screenshots and findings live in the separate Sweep viewer service and are not read here. Use orbit_sweep_run_get for one run\'s details.'],
    };
    return done(fitList(payload, 'runs'));
  }

  async function sweepRunGet(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const id = Number(args.id ?? args.run_id);
    if (!Number.isSafeInteger(id) || id <= 0) return refuse('id must be a positive Sweep run id.', 'id_required');
    if (typeof sources.readSweepRun !== 'function') return refuse('Sweep results are not available in this Orbit process.', 'unavailable');
    let row;
    try { row = await sources.readSweepRun(id); } catch (error) {
      return refuse(`The Sweep run could not be read: ${clip(error?.message, 200)}`, 'queue_unavailable');
    }
    if (!row || (scope.project && String(row.project || '') !== scope.project)) {
      return refuse(`Sweep run ${id} was not found${scope.project ? ` in project ${scope.project}` : ''}.`, 'not_found');
    }
    return done({
      ok: true,
      run: {
        ...sweepRunSummary(row),
        alertId: row.alertId ?? null,
        details: row.details == null ? null : parseJsonClip(row.details, 3_000),
      },
    });
  }

  async function timelineList(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readTimeline !== 'function') return refuse('The timeline is not available in this Orbit process.', 'unavailable');
    const limit = boundedLimit(args.limit, { fallback: TIMELINE_DEFAULT, max: TIMELINE_MAX });
    const type = typeof args.type === 'string' && args.type.trim() ? args.type.trim().toLowerCase() : null;
    if (type && !TIMELINE_TYPES.has(type)) return refuse('type must be "prompt", "deploy", "coordinator", "qa", "commit" or "session".', 'invalid_type');
    const search = typeof args.search === 'string' ? args.search.trim().slice(0, 200) : '';
    if (search && type && type !== 'commit' && type !== 'session') return refuse('search applies to imported git history and recorded outside sessions; use it with type "commit", "session" or without a type.', 'invalid_search');
    // #8560 / #8613 — imported git history and recorded outside sessions join
    // the feed for one project, or come alone when asked for by type or search.
    // The History view's own feed is unchanged.
    const recordsOnly = type === 'commit' || type === 'session' || Boolean(search);
    const commitsAvailable = typeof sources.readImportedCommits === 'function';
    const sessionsAvailable = typeof sources.readWatchedSessions === 'function';
    const wantCommits = type === 'commit' || (!type && (Boolean(search) || Boolean(scope.project)));
    const wantSessions = type === 'session' || (!type && (Boolean(search) || Boolean(scope.project)));
    if (type === 'commit' && !commitsAvailable) return refuse('Imported git history is not available in this Orbit process.', 'unavailable');
    if (type === 'session' && !sessionsAvailable) return refuse('Recorded outside sessions are not available in this Orbit process.', 'unavailable');
    if (search && !type && !commitsAvailable && !sessionsAvailable) return refuse('Imported git history is not available in this Orbit process.', 'unavailable');
    const includeCommits = commitsAvailable && wantCommits;
    const includeSessions = sessionsAvailable && wantSessions;
    let events = [];
    let cached = false;
    if (!recordsOnly) {
      const feed = await sources.readTimeline({ projectFilter: scope.project, limit: TIMELINE_WINDOW });
      events = Array.isArray(feed?.events) ? feed.events : [];
      cached = feed?.cached === true;
      if (type) events = events.filter((e) => e?.type === type);
    }
    const readLimit = recordsOnly ? limit : TIMELINE_WINDOW;
    let recordMatches = 0;
    const records = [];
    if (includeCommits) {
      let read;
      try {
        read = await sources.readImportedCommits({ project: scope.project, search, limit: readLimit });
      } catch (error) {
        return refuse(`Imported git history could not be read: ${clip(error?.message, 200)}`, 'unavailable');
      }
      const commits = Array.isArray(read?.events) ? read.events : [];
      recordMatches += Number(read?.total ?? commits.length) || 0;
      records.push(...commits);
    }
    if (includeSessions) {
      let read;
      try {
        read = await sources.readWatchedSessions({ project: scope.project, search, limit: readLimit });
      } catch (error) {
        return refuse(`Recorded outside sessions could not be read: ${clip(error?.message, 200)}`, 'unavailable');
      }
      const sessions = Array.isArray(read?.events) ? read.events : [];
      recordMatches += Number(read?.total ?? sessions.length) || 0;
      records.push(...sessions);
    }
    const byNewest = (a, b) => (Date.parse(b?.ts) || 0) - (Date.parse(a?.ts) || 0);
    if (includeCommits || includeSessions) {
      events = recordsOnly
        ? (includeCommits && includeSessions ? records.sort(byNewest) : records)
        : [...events, ...records].sort(byNewest);
    }
    const matched = recordsOnly ? recordMatches : events.length;
    const recordNotes = [];
    if (includeCommits) recordNotes.push('Events with type "commit" were imported from git history, not run through Orbit (marked "Imported from git history (not an Orbit run)"); orbit_git_show with the hash shows the diff.');
    if (includeSessions) recordNotes.push('Events with type "session" were recorded from local Claude Code or Codex transcripts of sessions Orbit did not run, with their dates and session ids; their text passed Orbit\'s secret scan. orbit_watch_sessions_scan records new ones.');
    const notes = recordsOnly
      ? ['Newest first: records of work Orbit did not run itself. Nothing listed is an Orbit prompt completion.',
        search ? `Matched every word of "${clip(search, 80)}" in a commit's subject, message excerpt, changed paths or author, or in a session's prompts, final message, touched files or id.` : 'Pass search to find when something changed or what was done about it (e.g. search "auth login").',
        ...recordNotes]
      : [`Newest first, from the same feed the History view reads (its newest ${TIMELINE_WINDOW} events${scope.project ? ' for this project' : ''}). "matched" counts events in that window after the type filter.`,
        'Notes and descriptions are excerpts; orbit_get_completion_full has a prompt\'s full completion entry.',
        ...recordNotes];
    const payload = {
      ok: true,
      ...(scope.project ? { project: scope.project } : {}),
      ...(type ? { type } : {}),
      ...(search ? { search } : {}),
      matched,
      returned: Math.min(events.length, limit),
      cached,
      events: events.slice(0, limit).map(timelineEvent),
      notes,
    };
    return done(fitList(payload, 'events'));
  }

  async function completionRunLog(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    const slug = scope.project;
    if (!slug) return refuse('project is required.', 'project_required');
    const number = String(args.number ?? args.prompt_number ?? '').trim().replace(/^#/, '');
    if (!number) return refuse('number is required.', 'number_required');
    if (!PROMPT_NUMBER_RE.test(number)) return refuse('number must be a prompt number such as "1704" or "1704a".', 'invalid_number');
    if (typeof sources.readCompletionRunLog !== 'function') return refuse('Run logs are not available in this Orbit process.', 'unavailable');
    if (typeof sources.readProjects === 'function' && !(sources.readProjects() || {})[slug]) return refuse(`Project '${slug}' not found.`, 'project_not_found');
    const maxChars = boundedLimit(args.max_chars, { fallback: LOG_DEFAULT, max: LOG_MAX });
    // UTF-8 is at most 4 bytes a character; read extra and trim after scrubbing.
    const read = await sources.readCompletionRunLog(number, slug, { tailBytes: maxChars * 4 + LOG_TAIL_MARGIN_BYTES });
    // The shared resolver falls back to any project's log for that number when
    // this project has none; an agent only gets a log named for its project.
    if (!read?.path || !basename(String(read.path)).startsWith(`${number}-${slug}--q`)) {
      return refuse(`No saved run log for #${number} in project ${slug}.`, 'not_found');
    }
    if (!read.found) return refuse(`The run log for #${number} could not be read: ${clip(read.error, 200)}`, 'unreadable');
    let raw = String(read.content || '');
    // A byte cut can split a credential so the scrubber no longer recognizes
    // it; the partial first line is dropped before scrubbing.
    if (read.truncated === true) {
      const newline = raw.indexOf('\n');
      raw = newline >= 0 ? raw.slice(newline + 1) : '';
    }
    const text = scrubText(raw);
    const cut = text.length > maxChars || read.truncated === true;
    const run = {
      number,
      file: basename(String(read.path)),
      sizeBytes: read.sizeBytes ?? null,
      modifiedAt: read.modifiedAt ?? null,
      truncated: cut ? 'start_cut' : false,
      text: text.length > maxChars ? text.slice(text.length - maxChars) : text,
    };
    const payload = {
      ok: true,
      project: slug,
      run,
      notes: ['The end of the newest saved clean run log for this prompt on this machine (what the app replays when you open a finished run). Earlier attempts and other nodes\' logs are not read.',
        'For the code change, orbit_get_completion_full gives the commit and files, and orbit_git_show shows that commit\'s diff.'],
    };
    const over = sizeOf(payload) - RESPONSE_BUDGET_CHARS;
    if (over > 0) {
      const perChar = Math.max(1, (JSON.stringify(run.text).length - 2) / Math.max(1, run.text.length));
      const keep = Math.max(0, Math.floor(run.text.length - over / perChar) - 50);
      run.text = run.text.slice(run.text.length - keep);
      run.truncated = 'start_cut';
    }
    return done(payload);
  }

  async function queuePauseStatus(args, context) {
    const scope = resolveProjectScope(args, context);
    if (scope.error) return scope.error;
    if (typeof sources.readQueuePause !== 'function') return refuse('Queue pause state is not available in this Orbit process.', 'unavailable');
    let status;
    try { status = await sources.readQueuePause(scope.project || ''); } catch (error) {
      return refuse(`Queue pause state could not be read: ${clip(error?.message, 200)}`, 'queue_unavailable');
    }
    if (!status) return refuse('Queue pause state is not available in this Orbit process.', 'unavailable');
    const payload = pauseStatusShape(status, { project: scope.project });
    if (scope.project) {
      // The fleet-wide manual pause stops this project too; only its on/off
      // state is shown, never other projects' rows.
      let global = null;
      try { global = await sources.readQueuePause(''); } catch { global = null; }
      payload.globalManualPause = global ? { paused: global.paused === true, updatedAt: global.updatedAt ?? null } : null;
      payload.dispatchStopped = payload.paused || payload.globalManualPause?.paused === true;
    } else {
      fitList(payload, 'projectPauses');
      fitList(payload, 'blockedProjects');
    }
    return done(payload);
  }

  const handlers = {
    orbit_sweep_runs_list: sweepRunsList,
    orbit_sweep_run_get: sweepRunGet,
    orbit_timeline_list: timelineList,
    orbit_completion_run_log: completionRunLog,
    orbit_queue_pause_status: queuePauseStatus,
  };
  return { toolNames: APP_READ_HISTORY_TOOL_NAMES, handlers };
}
