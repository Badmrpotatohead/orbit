import { getDb as defaultGetDb, resolveVerdict } from '../queue.js';
import { WorkBoardStore } from '../work-board.js';

const TOOL_NAMES = ['orbit_backlog_add', 'orbit_backlog_list', 'orbit_card_comment'];
export function createWorkBoardToolCategory({ getDb = defaultGetDb, config } = {}) {
  return {
    category: 'work-board', toolNames: TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      const result = (data, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) });
      try {
        const operator = context.options?.authorization?.authority === 'operator';
        const project = context.sessionProjectSlug || context.workingSessionProjectSlug || (operator ? args.project : null);
        if (!project || args.project && args.project !== project || !config.projects?.[project]) throw new Error('An authenticated matching project is required.');
        const db = getDb();
        // Identity comes from the session context. Caller-supplied run/source
        // fields are neither read nor spread into a stored record.
        const rawRun = context.options?.queueRowId;
        let runId = null;
        if (rawRun != null) {
          const run = db.prepare('SELECT id, project FROM prompts WHERE id = ?').get(Number(rawRun));
          if (!run || run.project !== project) throw new Error('Session run does not belong to this project.');
          runId = run.id;
        }
        const actor = { runId, author: runId ? `agent run ${runId}` : `agent session ${context.mcpSessionId || 'unknown'}` };
        const store = new WorkBoardStore(db, { resolveVerdict });
        if (name === 'orbit_backlog_add') return result({ project, cards: store.add(project, args.cards, actor) });
        if (name === 'orbit_card_comment') return result(store.comment(project, args.card_key, args.body, actor));
        if (name === 'orbit_backlog_list') {
          // Compact allowlist: no host paths or full prompt history in MCP lists.
          const cards = store.list(project, { limit: args.limit, openOnly: true }).map(card => ({
            key: card.key, title: card.title, body: card.body, kind: card.kind, column: card.column,
            badge: card.badge, headQueueId: card.headQueueId, promptNumber: card.promptNumber,
          }));
          return result({ project, cards });
        }
        return undefined;
      } catch (error) { return result({ error: error.message }, true); }
    },
  };
}
