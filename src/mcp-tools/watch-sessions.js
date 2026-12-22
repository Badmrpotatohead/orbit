// #8613 — orbit_watch_sessions_scan: record Claude Code and Codex sessions
// Orbit did not run. Reads this machine's local transcripts (read-only) and
// writes scrubbed summaries into Orbit's own record (src/session-watch.js).
// Nothing is sent off this machine. Recorded sessions are read back through
// orbit_timeline_list (type "session", or search) and orbit_findings_search.
import { getDb as defaultGetDb } from '../queue.js';
import { loadConfig as defaultLoadConfig } from '../config.js';
import { startWatchedSessionScan } from '../session-watch.js';
import { countWatchedSessions } from '../watched-session-store.js';
import { clip, fitList } from './app-read-workspace.js';

export const WATCH_SESSIONS_TOOL_NAMES = Object.freeze(['orbit_watch_sessions_scan']);

const EXAMPLE_PROMPTS_SHOWN = 2;

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function refuse(error, code) {
  return result({ ok: false, error, code }, true);
}

// Same rule as the app-read and findings tools: a project-scoped session may
// only scan for its own project; an operator (or in-process) caller may scan
// one project or all of them.
function resolveScope(args = {}, context = {}) {
  const supplied = String(args.project ?? '').trim() || null;
  const authorization = context.options?.authorization || null;
  if (!authorization || authorization.authority === 'operator') return { project: supplied };
  const bound = String(context.sessionProjectSlug || context.effectiveProjectSlug || '').trim() || null;
  if (!bound) return { error: refuse('This tool needs an operator session or a project-scoped session.', 'project_scope_required') };
  if (supplied && supplied !== bound) {
    return { error: refuse(`Caller-supplied project '${supplied}' does not match the session's project (${bound}).`, 'project_scope_mismatch') };
  }
  return { project: bound };
}

// Example records are already scrubbed; only their size is reduced here.
function exampleRecord(record) {
  return {
    project: record.project,
    harness: record.harness,
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    model: record.model,
    entrypoint: record.entrypoint,
    promptCount: record.promptCount,
    firstPrompts: (record.prompts || []).slice(0, EXAMPLE_PROMPTS_SHOWN).map((text) => clip(text, 300)),
    finalSummary: clip(record.finalSummary, 300),
    files: (record.files || []).slice(0, 8),
    filesTotal: record.filesTotal,
    secretsRedacted: record.secretsRedacted,
  };
}

export function shapeWatchScanForMcp(scan, { db = null } = {}) {
  if (!scan?.ok) return scan;
  const payload = {
    ok: true,
    outcome: scan.outcome,
    dryRun: scan.dryRun,
    ...(scan.project ? { project: scan.project } : {}),
    counts: scan.counts,
    perProject: scan.perProject,
    ...(db && !scan.dryRun ? { recordedTotal: countWatchedSessions(db, { project: scan.project || null }) } : {}),
    examples: (scan.examples || []).map(exampleRecord),
    notes: [
      'Read-only to the transcripts; nothing left this machine. Only a summary is kept per session (user prompts clipped, final message, touched files, times, harness, model, id), never the transcript.',
      'Every captured text passed Orbit\'s secret scan before it was stored; "secretsRedacted" counts replacements and a text the scan still flagged is withheld whole.',
      'Sessions Orbit launched itself (queued runs) are skipped: skippedOrbitLaunched were tied to a queue row; skippedOrbitLaunchedUnmatched carried Orbit\'s launch prompt but their row is not on this machine.',
      'Unchanged transcripts are skipped on later scans ("unchanged"); pass force to re-read them.',
      'Find them with orbit_timeline_list type "session" (or search "words"), or orbit_findings_search.',
    ],
  };
  return fitList(payload, 'examples');
}

export function createWatchSessionsToolCategory({
  getDb = defaultGetDb,
  loadConfig = defaultLoadConfig,
  startScan = startWatchedSessionScan,
  log = () => {},
} = {}) {
  return {
    category: 'watch-sessions',
    toolNames: WATCH_SESSIONS_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (name !== 'orbit_watch_sessions_scan') return undefined;
      const scope = resolveScope(args || {}, context || {});
      if (scope.error) return scope.error;
      try {
        const db = getDb();
        const options = {
          db,
          config: loadConfig(),
          project: scope.project,
          dryRun: args?.dryRun === true,
          force: args?.force === true,
          log,
        };
        // A scan already running (the hourly one, or another caller) may cover
        // other projects, so its result is never handed to this caller: wait
        // for it, then run this caller's own scan (cheap: unchanged
        // transcripts are skipped).
        let run = startScan(options);
        for (let attempt = 0; run.alreadyRunning && attempt < 3; attempt += 1) {
          await run.promise.catch(() => {});
          run = startScan(options);
        }
        if (run.alreadyRunning) return refuse('Another session scan is still running; try again shortly.', 'scan_busy');
        const scan = await run.promise;
        if (!scan?.ok) return refuse(scan?.error || 'The session scan did not finish.', scan?.outcome || 'scan_failed');
        return result(shapeWatchScanForMcp(scan, { db }));
      } catch (error) {
        return refuse(`The session scan failed: ${clip(String(error?.message || error), 300)}`, 'scan_failed');
      }
    },
  };
}
