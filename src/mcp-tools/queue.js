import {
  countActive as queueCountActive,
  getDb,
  getManualQueuePauseState,
  getQueueProjectPauseState,
  getPromptContentRevisions,
  getSubtasksByCoordinator as getCoordinatorSubtasks,
  listActive as queueListActive,
  pendingPromptContentHash,
  approvePrompt,
  getById,
  recordQueueBypassAudit,
  resolveVerdict,
  statusForVerdict,
} from '../queue.js';
import { executionLaneRefusalMessage } from '../queue-live-slot-accounting.js';
import { completionDimensionProjection } from '../completion-dimensions.js';
import { resolveApprovalPolicy } from '../approval-actor-policy.js';
import { loadConfig } from '../config.js';
import { isAgentSessionOriginRow } from '../dispatch-approval-authority.js';
import { readPromptSubmissionRevision } from '../prompt-submission-revisions.js';

export const QUEUE_TOOL_NAMES = Object.freeze([
  'orbit_queue_list',
  'orbit_pipeline_errors',
  'orbit_list_sandbox_sessions',
  'orbit_bypass_queue_prompt',
]);

export function createQueueToolCategory({ config, spawnClaudeCode, broadcastDeployEvent, getExecutionSlotStatus = null } = {}) {
  const resolveProject = (slug) => {
    if (!slug) return { error: '"project" parameter is required.' };
    const project = config.projects[slug];
    if (!project) return { error: `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}` };
    return { project };
  };
  const normalizeSandboxMcpStatus = (status) => {
    if (status === 'active') return 'healthy';
    if (status === 'discarded' || status === 'promoted') return 'stopped';
    if (status === 'conflict') return 'error';
    return status || 'unknown';
  };
  const formatSandboxSessionForMcp = (row) => ({
    id: String(row.id),
    branch: row.branch || null,
    port: row.port ?? row.server_port ?? row.serverPort ?? row.dev_port ?? row.devPort ?? row.sandbox_port ?? row.sandboxPort ?? null,
    status: normalizeSandboxMcpStatus(row.status),
    project: row.project,
    createdAt: row.created_at || row.createdAt || null,
  });

  return {
    category: 'queue',
    toolNames: QUEUE_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      const runQueueToolDbPhase = context.runQueueToolDbPhase || ((_phase, fn) => fn());
      if (name === 'orbit_bypass_queue_prompt') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const id = Number(args.prompt_id);
        if (!Number.isSafeInteger(id) || id <= 0) return { content: [{ type: 'text', text: '"prompt_id" must be a positive queue row ID.' }], isError: true };
        const row = runQueueToolDbPhase('queue-bypass-read', () => getById(id));
        if (!row || row.project !== args.project) return { content: [{ type: 'text',
          text: `Queue row #${id} was not found in project '${args.project}'.` }], isError: true };
        const actor = context.originContext?.accountId ? `mcp:${context.originContext.accountId}` : 'mcp';
        const actorGate = resolveApprovalPolicy({ project: args.project,
          projectConfig: loadConfig().projects?.[args.project], headers: { 'x-orbit-actor': actor } });
        if (!actorGate.allowed || isAgentSessionOriginRow(getDb(), row.id)) return { content: [{ type: 'text', text: JSON.stringify({
          code: 'automated_approval_not_permitted', error: actorGate.reason || 'Agent Session prompts require fresh native confirmation.', statusCode: 403 }) }], isError: true };
        const audit = (outcome, reason) => runQueueToolDbPhase('queue-bypass-audit', () => recordQueueBypassAudit({
          queueRowId: id, project: args.project, actor, sourceSurface: 'mcp', outcome, reason,
        }));
        const globalPause = runQueueToolDbPhase('queue-bypass-global-pause', () => getManualQueuePauseState());
        const projectPause = runQueueToolDbPhase('queue-bypass-project-pause', () => getQueueProjectPauseState(args.project));
        if (projectPause.systemPaused === true || (globalPause.paused !== true && projectPause.userPaused !== true)) {
          audit('refused', projectPause.systemPaused === true ? 'system pause remains a dispatch barrier' : 'queue is not manually or user paused');
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Bypass is available only for a global manual pause or this project\'s user pause.', queueRowId: id }, null, 2) }], isError: true };
        }
        if (row.status === 'pending_approval') {
          const approval = runQueueToolDbPhase('queue-bypass-approve', () => approvePrompt(id, { actor, surface: 'mcp-bypass', authority: 'mcp' }));
          if (!approval.ok) {
            audit('refused', approval.error || 'approval failed');
            return { content: [{ type: 'text', text: JSON.stringify({ error: approval.error || 'Prompt could not be approved.', queueRowId: id }, null, 2) }], isError: true };
          }
        }
        const accepted = runQueueToolDbPhase('queue-bypass-refresh', () => getById(id));
        if (!accepted || !['pending', 'queued', 'retrying'].includes(String(accepted.status || ''))) {
          audit('refused', `row is not launchable after approval: ${accepted?.status || 'missing'}`);
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'This prompt cannot be launched in its current state.', queueRowId: id, status: accepted?.status || null }, null, 2) }], isError: true };
        }
        audit('requested', 'run while paused');
        const launch = await spawnClaudeCode(args.project, 'queue-bypass', id);
        const refreshed = runQueueToolDbPhase('queue-bypass-result', () => getById(id));
        if (launch?.reason === 'provider_capacity') {
          audit('no_lane', 'provider concurrency lane unavailable');
          let slots = null;
          try { slots = typeof getExecutionSlotStatus === 'function' ? getExecutionSlotStatus(args.project) : null; } catch { /* preserve the provider refusal */ }
          return { content: [{ type: 'text', text: JSON.stringify({
            error: executionLaneRefusalMessage(args.project, slots || {}),
            code: 'no_lane_available',
            constraint: slots?.constraint || null,
            occupants: Array.isArray(slots?.occupants) ? slots.occupants : [],
            queueRowId: id,
            status: refreshed?.status || accepted.status,
          }, null, 2) }], isError: true };
        }
        if (!['launching', 'running'].includes(String(refreshed?.status || ''))) {
          audit('deferred', launch?.reason || `launch did not claim row (status=${refreshed?.status || 'missing'})`);
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'This prompt could not enter its launch lane and remains waiting.', code: 'bypass_not_launched', queueRowId: id, status: refreshed?.status || accepted.status }, null, 2) }], isError: true };
        }
        audit('launched', 'run while paused');
        broadcastDeployEvent?.({ type: 'queue-updated', project: args.project, id });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, queueRowId: id, launched: true, status: refreshed?.status || accepted.status, message: 'Prompt bypassed the paused queue; all other rows remain paused.' }, null, 2) }] };
      }
      // ── orbit_queue_list ──
      if (name === 'orbit_queue_list') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        // Bound the read AT THE SOURCE. status="all" matched thousands of rows and the
        // DB materialized every one of them to build a 50-row answer; the transport
        // truncator then kept the OLDEST and dropped everything recent. SQL now does the
        // ordering and the bound, and `total` comes from a COUNT over the same WHERE, so
        // the window is honest rather than silent.
        // Default 20, not 50: a row serializes to ~425 chars, so 50 rows measured 21280
        // chars against MAX_TOOL_RESULT_CHARS (10000) and fired the transport backstop —
        // i.e. the source bound was still leaving the truncator to do the real work, which
        // is the thing Tier 2 set out to stop. Bounding by ROW COUNT against a BYTE ceiling
        // only works if the count is chosen from the measured row size. 20 * 425 ~= 8.5k.
        const QUEUE_LIST_MAX = 500;
        const rawLimit = typeof args.limit === 'number' ? args.limit : 20;
        const limit = Math.max(1, Math.min(rawLimit, QUEUE_LIST_MAX));
        const rows = runQueueToolDbPhase('queue-list-active', () => queueListActive(args.project, args.status || null, { limit, newestFirst: true, authoritative: true }));
        const total = runQueueToolDbPhase('queue-count-active', () => queueCountActive(args.project, args.status || null));
        const contentRevisions = runQueueToolDbPhase('queue-list-content-revisions', () => getPromptContentRevisions(rows.map(row => row.id)));
        const parsePNum = (content) => {
          const match = (content || '').match(/Prompt\s*#(\d+)/i);
          return match ? parseInt(match[1], 10) : null;
        };
        const stripPromptTitleIdentity = (text) => {
          const firstLine = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0] || '';
          return (firstLine.replace(/^\s*(?:\[[^\]]+\]\s*)?(?:Prompt\s*)?#(?:\d+[a-z]*|NEXT)\b\s*(?:[-â€”:]\s*)?/i, '').trim() || firstLine).substring(0, 120);
        };
        const compactMeta = (meta) => {
          if (!meta || typeof meta !== 'object') return {};
          const out = {};
          for (const k of ['complexity', 'sourceNode', 'submittedAs']) {
            if (meta[k] !== undefined) out[k] = meta[k];
          }
          const model = meta.resolvedModel || meta.model;
          if (model !== undefined) out.model = model;
          return out;
        };
        const entries = rows.map(r => {
          const promptNumber = r.prompt_number || parsePNum(r.content) || r.id;
          const verdict = resolveVerdict(r);
          const revision = readPromptSubmissionRevision(getDb(), r, { diffLimit: 10000 / limit / 2 });
          return {
            ...(verdict ? completionDimensionProjection(r) : {}),
            id: r.id,
            project: r.project,
            status: statusForVerdict(verdict) || r.status,
            verdict,
            promptNumber,
            promptNumberParsed: !!(r.prompt_number || parsePNum(r.content)),
            description: stripPromptTitleIdentity(r.content),
            contentHash: pendingPromptContentHash(r.content),
            contentRevision: contentRevisions.get(Number(r.id)) || 0,
            ...(revision?.revisions.length ? { contentRevisions: revision } : {}),
            createdAt: r.created_at,
            metadata: compactMeta(r.metadata),
          };
        });
        const coordinatorJobs = getDb().prepare(`
          SELECT id, title, status, started_at, created_at
          FROM coordinators
          WHERE project = ? AND status IN ('executing', 'executing_starting', 'running', 'approved_gate1')
          ORDER BY updated_at DESC
        `).all(args.project).map(job => {
          const subtasks = getCoordinatorSubtasks(job.id);
          const active = subtasks.filter(st => ['pending', 'running', 'paused_input'].includes(st.status));
          const phase = active.length ? Math.min(...active.map(st => Number(st.phase || 1))) : null;
          const phaseSubtasks = phase == null ? [] : subtasks.filter(st => Number(st.phase || 1) === phase);
          const completed = phaseSubtasks.filter(st => ['completed', 'skipped'].includes(st.status)).length;
          const elapsedMs = job.started_at ? Math.max(0, Date.now() - new Date(job.started_at).getTime()) : null;
          return { jobId: job.id, promptNumber: null, title: job.title, status: job.status, phaseProgress: phase == null ? null : { phase, completed, total: phaseSubtasks.length }, elapsedMs };
        });
        const listResult = { showing: entries.length, total, entries, coordinatorJobs };
        if (total > entries.length) {
          listResult.notice = `Showing ${entries.length} of ${total} (newest first). Pass a larger "limit" or a narrower "status" to see more.`;
        }
        return { content: [{ type: 'text', text: JSON.stringify(listResult, null, 2) }] };
      }

      // ── orbit_pipeline_errors ──
      if (name === 'orbit_pipeline_errors') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };

        const limit = typeof args.limit === 'number' ? args.limit : 20;
        const includeRetried = args.include_retried === true;

        // Bound the scan in SQL. This used to read EVERY failed row for the project and
        // then slice to `limit` in JS. FAILED_RETRIED rows are filtered after the read,
        // so the scan window is deliberately wider than `limit`; if it saturates we say
        // so below rather than silently under-reporting.
        const scanWindow = Math.min(1000, Math.max(limit * 5, 100));
        const candidateRows = getDb().prepare(`
          SELECT id, content, status, verdict, report_status, metadata, terminal_reason, created_at
          FROM prompts
          WHERE project = ?
            AND (verdict IS NOT NULL OR report_status IS NOT NULL OR status IN ('completed', 'partial', 'failed'))
          ORDER BY completed_at DESC, id DESC
          LIMIT ?
        `).all(args.project, scanWindow);
        const rows = candidateRows.filter(row => resolveVerdict(row) === 'failed');

        const parsePNum = (content) => {
          const match = (content || '').match(/Prompt\s*#(\d+)/i);
          return match ? parseInt(match[1], 10) : null;
        };

        let mapped = rows.map(r => {
          let meta = {};
          if (r.metadata) {
            try { meta = JSON.parse(r.metadata); } catch { /* ignore */ }
          }
          let term = {};
          if (r.terminal_reason) {
            try { term = JSON.parse(r.terminal_reason); } catch { /* ignore */ }
          }

          const gitDirty = meta.gitPreflightDirty;
          const dirtyWorktree = !!gitDirty;
          const dirtyFiles = Array.isArray(gitDirty?.paths)
            ? gitDirty.paths.map(path => String(path || '').trim()).filter(Boolean)
            : (gitDirty && typeof gitDirty.statusShort === 'string')
              ? gitDirty.statusShort.split('\n').map(l => l.trim()).filter(Boolean)
              : [];

          return {
            id: r.id,
            promptNumber: parsePNum(r.content),
            model: meta.resolvedModel || null,
            provider: meta.resolvedProvider || null,
            status: statusForVerdict(resolveVerdict(r)),
            verdict: resolveVerdict(r),
            description: String(r.content || '').substring(0, 120),
            terminalState: term.state || null,
            terminalHeadline: term.headline || null,
            dirtyWorktree,
            dirtyFiles,
            fallbackTo: meta.fallback_to || null,
            createdAt: r.created_at,
          };
        });

        if (!includeRetried) {
          mapped = mapped.filter(item => item.terminalState !== 'FAILED_RETRIED');
        }

        const errors = mapped.slice(0, limit);
        const result = { showing: errors.length, errors };
        // Only possible under-report: the window filled AND retried rows crowded out
        // enough entries that we could not fill `limit`. Declare it instead of
        // returning a short list that looks complete.
        if (candidateRows.length === scanWindow && errors.length < limit) {
          result.degraded = {
            truncated: true,
            reason: 'scan_window_saturated',
            scanWindow,
            note: 'Scanned the most recent failures only; more may exist beyond the window.',
          };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      // -- orbit_list_sandbox_sessions --
      if (name === 'orbit_list_sandbox_sessions') {
        const projectFilter = args.project ? String(args.project) : null;
        if (projectFilter) {
          const { error } = resolveProject(projectFilter);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
        }
        const rows = projectFilter
          ? getDb().prepare(`
            SELECT *
            FROM sandbox_sessions
            WHERE project = ?
            ORDER BY created_at DESC, id DESC
          `).all(projectFilter)
          : getDb().prepare(`
            SELECT *
            FROM sandbox_sessions
            ORDER BY created_at DESC, id DESC
          `).all();
        const sessions = rows.map(formatSandboxSessionForMcp);
        const result = { sessions };
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }


      return undefined;
    },
  };
}
