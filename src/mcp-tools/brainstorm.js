// orbit_brainstorm_save / orbit_brainstorm_get (#8480) and orbit_brainstorm_commit (#8483).
//
// These tools belong to one caller: the agent session a brainstorm draft was
// launched with. That session reaches Orbit through its own MCP entry, which
// carries a per-launch credential (src/routes/brainstorms.js serves it on
// /mcp-brainstorm). The credential's hash, the session id and the draft id are
// recorded together on the draft at launch, exactly as orbit_backlog_add takes
// its source run from the session rather than from an argument.
//
// The general MCP registry also routes these names here, but it never supplies
// `brainstormCredential` — only the brainstorm endpoint does — so every other
// session, every queued run and Apollo receive a refusal with its reason.
//
// orbit_brainstorm_commit runs nothing itself. It raises the approval card
// (src/brainstorm-commit.js); only the user's approval creates the project.
import { getDb as defaultGetDb } from '../queue.js';
import { BRAINSTORM_COMMITTED_REASON, BRAINSTORM_LOCKED_REASON, BrainstormStore } from '../brainstorm-store.js';

export const BRAINSTORM_TOOL_NAMES = Object.freeze(['orbit_brainstorm_save', 'orbit_brainstorm_get', 'orbit_brainstorm_commit']);

export const BRAINSTORM_REFUSALS = Object.freeze({
  QUEUED_RUN: 'Brainstorm tools are not available to queued prompt runs. They work only inside the brainstorm agent session a draft was launched with.',
  APOLLO: 'Brainstorm tools are not available to Apollo. They work only inside the brainstorm agent session a draft was launched with.',
  NOT_BRAINSTORM_SESSION: 'Brainstorm tools work only inside the brainstorm agent session a draft was launched with. This caller is not that session.',
  STALE_CREDENTIAL: 'This session is no longer the brainstorm session for its draft: the draft was resumed in another session or discarded.',
  WRONG_DRAFT: 'This session was launched for a different draft. Use the draft ID from your first message.',
  NOT_ACTIVE: 'This draft is no longer active, so it cannot be read or saved here.',
  SESSION_ENDED: 'The agent session this draft was launched with has ended.',
  AWAITING_APPROVAL: BRAINSTORM_LOCKED_REASON,
  COMMITTED: BRAINSTORM_COMMITTED_REASON,
});

// Which draft statuses each tool works on. Save changes the draft, so it needs an
// open draft; a locked or committed one is refused with its own plain reason.
const TOOL_STATUSES = Object.freeze({
  orbit_brainstorm_save: ['active'],
  orbit_brainstorm_get: ['active', 'awaiting_approval', 'committed'],
  orbit_brainstorm_commit: ['active', 'awaiting_approval', 'committed'],
});

function isApolloCaller(context) {
  return context?.originContext?.origin === 'apollo' || context?.options?.origin === 'apollo' || context?.options?.apollo === true;
}

/**
 * The one caller check. Returns { row } for the launched session, or { refusal }.
 * Order matters: a queued run or Apollo is named as such even if it guessed a header.
 */
export function resolveBrainstormCaller(store, args = {}, context = {}, { isSessionLive = () => false, tool = 'orbit_brainstorm_get' } = {}) {
  if (context?.options?.queueRowId != null && String(context.options.queueRowId).trim()) return { refusal: BRAINSTORM_REFUSALS.QUEUED_RUN, code: 'queued-run' };
  if (isApolloCaller(context)) return { refusal: BRAINSTORM_REFUSALS.APOLLO, code: 'apollo' };
  const credential = typeof context?.brainstormCredential === 'string' ? context.brainstormCredential : '';
  if (!credential) return { refusal: BRAINSTORM_REFUSALS.NOT_BRAINSTORM_SESSION, code: 'not-brainstorm-session' };
  const row = store.byCredential(credential);
  if (!row) return { refusal: BRAINSTORM_REFUSALS.STALE_CREDENTIAL, code: 'stale-credential' };
  if (String(args.draftId || '') !== row.id) return { refusal: BRAINSTORM_REFUSALS.WRONG_DRAFT, code: 'wrong-draft' };
  if (!(TOOL_STATUSES[tool] || ['active']).includes(row.status)) {
    if (row.status === 'awaiting_approval') return { refusal: BRAINSTORM_REFUSALS.AWAITING_APPROVAL, code: 'awaiting-approval' };
    if (row.status === 'committed') return { refusal: BRAINSTORM_REFUSALS.COMMITTED, code: 'committed' };
    return { refusal: BRAINSTORM_REFUSALS.NOT_ACTIVE, code: 'not-active' };
  }
  if (!row.agent_session_id || !isSessionLive(row.agent_session_id)) return { refusal: BRAINSTORM_REFUSALS.SESSION_ENDED, code: 'session-ended' };
  return { row };
}

function draftView(draft) {
  return {
    draftId: draft.id, status: draft.status, workingTitle: draft.workingTitle,
    brief: draft.brief, cards: draft.cards, project: draft.project, model: draft.model, savedAt: draft.savedAt,
  };
}

export function createBrainstormToolCategory({
  getDb = defaultGetDb,
  isSessionLive = () => false,
  reportedModelFor = () => null,
  committer = null,
} = {}) {
  return {
    category: 'brainstorm',
    toolNames: [...BRAINSTORM_TOOL_NAMES],
    async execute(name, args = {}, context = {}) {
      if (!BRAINSTORM_TOOL_NAMES.includes(name)) return undefined;
      const result = (data, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) });
      try {
        const store = new BrainstormStore(getDb());
        const caller = resolveBrainstormCaller(store, args, context, { isSessionLive, tool: name });
        if (caller.refusal) return result({ error: caller.refusal, refused: true, reason: caller.code }, true);
        const { row } = caller;
        // The model the running session itself reported, when it has reported one.
        store.recordReportedModel(row.id, reportedModelFor(row.agent_session_id));
        if (name === 'orbit_brainstorm_get') return result(draftView(store.get(row.id)));
        if (name === 'orbit_brainstorm_commit') {
          if (!committer) return result({ error: 'Creating a project from a brainstorm is not available here.' }, true);
          const outcome = await committer.request(row.id, {
            via: 'tool',
            source: { origin: 'local', clientName: 'brainstorm session', mcpSessionId: row.agent_session_id || null },
          });
          return result({ draftId: row.id, ...outcome });
        }
        const saved = store.save(row.id, { brief: args.brief, cards: args.cards, project: args.project });
        return result({ saved: true, ...draftView(saved), note: 'Saved as an Orbit draft. Nothing was created, written or queued.' });
      } catch (error) {
        return result({ error: error.message }, true);
      }
    },
  };
}
