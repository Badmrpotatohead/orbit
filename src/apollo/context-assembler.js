// ============================================================
// Orbit — Apollo Context Assembler (Phase 1b + 1d ALS)
// ============================================================
// Produces the live state context object that Phase 0's
// buildSystemPrompt(context) consumes. Calls Phase 1a Read
// bindings in parallel and maps their envelopes into the
// documented context shape. Never throws on binding failures —
// failed bindings become {unavailable: true, ...} sections.
// Throws TypeError only on missing/empty conversationId or turnId.
// Phase 1d: wraps work in withApolloContext for ALS propagation.

import {
  status,
  completions,
  queueList,
  serverStatus,
  sandboxStatus,
} from './bindings/read.js';
import { withApolloContext } from './context-storage.js';

/**
 * Build the live state context object Phase 0's buildSystemPrompt consumes.
 *
 * @param {object} config — Orbit's runtime config (passed through to bindings)
 * @param {{
 *   activeProjectSlug: string | null,
 *   conversationId: string,
 *   turnId: string,
 *   completionsCount?: number,
 *   _bindings?: object
 * }} options
 * @returns {Promise<{
 *   activeProject: {slug: string, name: string, path: string, color: string} | null,
 *   queueState: object,
 *   recentCompletions: object,
 *   serverStatus: object,
 *   sandboxState: object,
 *   runningSessions: {entries: unknown[], capturedAt: string},
 *   capturedAt: string
 * }>}
 */
export async function assembleContext(config, options) {
  const {
    activeProjectSlug,
    conversationId,
    turnId,
    completionsCount = 10,
    // _bindings is a test-only seam for injecting stub functions.
    // Do not use in production — real bindings are always used when absent.
    _bindings,
  } = options ?? {};

  // Hard Rule 7: validate IDs before dispatching any binding call.
  if (!conversationId || typeof conversationId !== 'string' || conversationId.trim() === '') {
    throw new TypeError('[apollo/context-assembler] conversationId must be a non-empty string');
  }
  if (!turnId || typeof turnId !== 'string' || turnId.trim() === '') {
    throw new TypeError('[apollo/context-assembler] turnId must be a non-empty string');
  }

  return withApolloContext({ conversationId, turnId }, async () => {
    const ctx = { conversationId, turnId };

    // Allow test injection; default to real Phase 1a bindings.
    const b = _bindings ?? { status, completions, queueList, serverStatus, sandboxStatus };

    // ── Section helper ───────────────────────────────────────────────────
    // capturedAt records the CALL START TIME (conservative staleness marker).
    // mapOk transforms envelope.data into the section's data fields.
    // emptyShape is spread into the unavailable form on failure.
    async function section(bindingFn, params, mapOk, emptyShape) {
      const startedAt = Date.now();
      const envelope = await bindingFn(config, params, ctx);
      const capturedAt = new Date(startedAt).toISOString();
      if (envelope.status === 'ok') {
        return { ...mapOk(envelope.data), capturedAt };
      }
      const reason = envelope.reason ?? envelope.summary ?? 'unknown failure';
      return { ...emptyShape, capturedAt, unavailable: true, reason };
    }

    // ── Null activeProjectSlug: skip all per-project binding calls ───────
    if (activeProjectSlug === null || activeProjectSlug === undefined) {
      const skippedAt = new Date().toISOString();
      const noProject = { capturedAt: skippedAt, unavailable: true, reason: 'no active project' };
      const queueState = { pending: [], running: [], waiting: [], ...noProject };
      return {
        activeProject: null,
        queueState,
        recentCompletions: { entries: [], ...noProject },
        serverStatus: { ...noProject },
        sandboxState: { ...noProject },
        runningSessions: { entries: [], capturedAt: queueState.capturedAt },
        capturedAt: new Date().toISOString(),
      };
    }

    // ── Run all per-project binding calls in parallel (Hard Rule 6) ──────
    const [
      activeProjectSection,
      queueStateSection,
      recentCompletionsSection,
      serverStatusSection,
      sandboxStateSection,
    ] = await Promise.all([
      section(
        b.status,
        { projectSlug: activeProjectSlug },
        d => ({ slug: d.slug, name: d.name || d.project, path: d.path, color: d.color }),
        {},
      ),
      section(
        b.queueList,
        { projectSlug: activeProjectSlug },
        d => {
          const entries = Array.isArray(d) ? d : [];
          return {
            pending: entries.filter(e => e.status === 'pending'),
            running: entries.filter(e => e.status === 'running'),
            waiting: entries.filter(e => e.status === 'waiting'),
          };
        },
        { pending: [], running: [], waiting: [] },
      ),
      section(
        b.completions,
        { projectSlug: activeProjectSlug, count: completionsCount },
        d => ({ entries: d.entries ?? [] }),
        { entries: [] },
      ),
      section(
        b.serverStatus,
        { projectSlug: activeProjectSlug },
        d => (Array.isArray(d) ? { servers: d } : { ...d }),
        {},
      ),
      section(
        b.sandboxStatus,
        { projectSlug: activeProjectSlug },
        d => (Array.isArray(d) ? { sessions: d } : { ...d }),
        {},
      ),
    ]);

    // ── Map activeProject (failed_* → null, not unavailable) ─────────────
    let activeProject = null;
    if (!activeProjectSection.unavailable) {
      activeProject = {
        slug: activeProjectSection.slug,
        name: activeProjectSection.name,
        path: activeProjectSection.path,
        color: activeProjectSection.color,
      };
    }

    // ── Normalise queueState ──────────────────────────────────────────────
    let queueState;
    if (queueStateSection.unavailable) {
      queueState = {
        pending: [],
        running: [],
        waiting: [],
        capturedAt: queueStateSection.capturedAt,
        unavailable: true,
        reason: queueStateSection.reason,
      };
    } else {
      queueState = {
        pending: queueStateSection.pending ?? [],
        running: queueStateSection.running ?? [],
        waiting: queueStateSection.waiting ?? [],
        capturedAt: queueStateSection.capturedAt,
      };
    }

    // ── runningSessions: derived from queueState, SHARES capturedAt ───────
    const runningSessions = {
      entries: queueState.running ?? [],
      capturedAt: queueState.capturedAt,
    };

    // ── Top-level capturedAt: assembler-completion time ───────────────────
    return {
      activeProject,
      queueState,
      recentCompletions: recentCompletionsSection,
      serverStatus: serverStatusSection,
      sandboxState: sandboxStateSection,
      runningSessions,
      capturedAt: new Date().toISOString(),
    };
  });
}
