// Tool profile for Orbit-spawned coding agents.
//
// Orbit exposes ~209 MCP tools. Tool schemas are re-sent on EVERY request, so a
// queued run was spending a large fraction of its context window on tool
// definitions before reading a line of the repo — runs hit auto-compact after a
// couple of file reads and silently lost the instructions they had just loaded.
//
// Most of that surface is also redundant for a local coding agent: read/write/
// list/exec/git tools duplicate capabilities Claude Code already has natively
// and better. What is genuinely additive is what Orbit knows and the filesystem
// does not — the cross-project semantic index and the decision history.
//
// So a coding agent gets code search and the Cortex decision tools directly,
// plus a discovery/dispatch
// pair that reaches the entire remaining surface on demand. Nothing becomes
// unavailable and nothing has to be configured in advance: a run that needs
// Image Studio finds it and calls it; a run that does not never pays for it.
//
// Project-scoped coding agents and OpenAI chat clients both need bounded,
// stable schemas, but they use different direct-tool sets. Claude.ai keeps the
// full list. OpenAI clients get the common chat surface plus this same gateway,
// so adding a new Orbit capability never requires expanding their catalog.

import { isSelfReferentialOrbitMcpRequest, ORBIT_PROJECT_MCP_HEADER } from './orbit-mcp-access.js';

export const ORBIT_LIST_TOOLS_NAME = 'orbit_list_tools';
export const ORBIT_CALL_NAME = 'orbit_call';

// Kept as first-class tools: used constantly, and CLAUDE.md instructs agents to
// reach for them before grep or before changing unfamiliar code. Putting them
// behind the gateway would add a round trip to the two most common calls.
export const AGENT_CORE_TOOL_NAMES = Object.freeze([
  'orbit_code_search',
  'orbit_recall_decision',
  'orbit_why_here',
  'orbit_decision_detail',
  'orbit_claim_work',
  'orbit_list_work_claims',
  'orbit_note_send',
  'orbit_swarm_propose',
  'orbit_note_join',
  'orbit_note_list',
  'orbit_note_ack',
  'orbit_agent_identify',
  'orbit_agent_peers',
  // Findings are named directly by the capture instruction. Keep them
  // first-class so agents can record and cite durable project knowledge
  // without spending a gateway round trip to discover the tools.
  'orbit_findings_add',
  'orbit_findings_search',
  'orbit_findings_mark',
  'orbit_plan_check',
  // Boards are injected into queued prompts. Keep the whole authority-explicit
  // Board surface direct so workers see orbit_board_claim without first having
  // to discover it through the gateway.
  'orbit_board_list',
  'orbit_board_read',
  'orbit_board_activate',
  'orbit_board_update',
  'orbit_board_delete',
  'orbit_board_write',
  'orbit_board_claim',
  'orbit_board_status',
  'orbit_board_verify',
  'orbit_board_attach_asset',
  // #8582 — the agent work queue. Generated agent files tell the session to
  // list open work at start, so the pair is direct, not behind the gateway.
  'orbit_agent_work_list',
  'orbit_agent_work_complete',
  // #8586 — read-only scorecard and everyday views for this project; generated
  // agent files name it, so it is direct, not behind the gateway.
  'orbit_agent_activity',
]);

// Stable direct surface for ChatGPT/Codex app connections. This intentionally
// preserves the useful core of the former ChatGPT allowlist while adding the
// project-registration and working-session lifecycle tools that list omitted.
// Everything else remains reachable through orbit_list_tools/orbit_call.
export const CHATGPT_CORE_TOOL_NAMES = Object.freeze([
  'orbit_status',
  'orbit_list_projects',
  'orbit_create_project',
  'orbit_list_nodes',
  'orbit_get_completions',
  'orbit_get_completion_full',
  'orbit_register_completion',
  'orbit_register_diary',
  'orbit_bootstrap_from_git',
  'orbit_start_worktree_session',
  'orbit_resume_worktree_session',
  'orbit_end_worktree_session',
  'orbit_finish_worktree_session',
  'orbit_queue_list',
  'orbit_queue_prompt',
  'orbit_amend_prompt',
  'orbit_cancel_prompt',
  'orbit_claim_work',
  'orbit_list_work_claims',
  'orbit_note_send',
  'orbit_note_join',
  'orbit_note_list',
  'orbit_note_ack',
  'orbit_agent_identify',
  'orbit_agent_peers',
  'orbit_handoff',
  'orbit_list_context',
  'orbit_get_context',
  'orbit_get_context_file',
  'orbit_append_context',
  'orbit_write_context',
  'orbit_code_search',
  'orbit_git_status',
  'orbit_git_diff',
  'orbit_git_show',
  'orbit_git_log',
  'orbit_get_semantic_diffs',
  'orbit_get_presence_checks',
  'orbit_exec_shell',
  'orbit_read_file',
  'orbit_write_file',
  'orbit_list_files',
  'orbit_server_status',
  'orbit_debug_oauth',
  'orbit_benchmark_create',
  'orbit_benchmark_suite_status', 'orbit_benchmark_suite_results',
  'orbit_benchmark_status',
  'orbit_benchmark_list',
  'orbit_benchmark_review',
  'orbit_benchmark_replay_check',
  'orbit_benchmark_reverify',
  'orbit_benchmark_suite_create', 'orbit_benchmark_suite_rerun_cell', 'orbit_benchmark_suite_cancel',
  'orbit_benchmark_cancel',
  'orbit_benchmark_results',
  'orbit_benchmark_apply',
  'orbit_agent_work_list',
  'orbit_agent_work_complete',
  'orbit_agent_activity',
]);

export const AGENT_GATEWAY_TOOL_NAMES = Object.freeze([
  ORBIT_LIST_TOOLS_NAME,
  ORBIT_CALL_NAME,
]);

// #8634 — operator connections (Claude Code, Codex, AGY, claude.ai) choose a
// tool profile. "full" is the whole list; "core" is OPERATOR_CORE_TOOL_NAMES
// plus the same orbit_list_tools / orbit_call pair every other compact profile
// uses. A profile only controls what tools/list shows — every tool name stays
// callable by name, directly or through orbit_call, with identical arguments
// and results.
export const OPERATOR_TOOL_PROFILES = Object.freeze(['full', 'core']);
export const DEFAULT_OPERATOR_TOOL_PROFILE = 'full';
export const OPERATOR_TOOL_PROFILE_HEADER_NAME = 'X-Orbit-Tool-Profile';
export const OPERATOR_TOOL_PROFILE_HEADER = OPERATOR_TOOL_PROFILE_HEADER_NAME.toLowerCase();
export const OPERATOR_TOOL_PROFILE_QUERY_PARAM = 'profile';
export const OPERATOR_TOOL_PROFILE_SETTING = 'mcpToolProfile';

// What an operator reaches for every session. Each entry names why it is
// direct; everything else is one orbit_list_tools search away.
export const OPERATOR_CORE_TOOL_REASONS = Object.freeze({
  orbit_status: 'first call of any session: queue, projects and node health',
  orbit_list_projects: 'resolve a project slug before any project-scoped call',
  orbit_queue_list: 'see what is pending, running and finished',
  orbit_queue_prompt: 'queue work',
  orbit_cancel_prompt: 'stop queued work',
  orbit_amend_prompt: 'fix a queued prompt without re-queueing',
  orbit_get_completions: 'read what shipped and how it ended',
  orbit_board_list: 'find boards',
  orbit_board_read: 'read a board',
  orbit_board_status: 'board progress at a glance',
  orbit_git_status: 'working-tree state',
  orbit_git_log: 'recent history',
  orbit_git_diff: 'what changed',
  orbit_needs_you_list: 'items waiting on the operator',
  orbit_daily_summary: 'what happened today',
  orbit_list_context: 'discover project context files',
  orbit_get_context: 'read project context',
  orbit_get_context_file: 'read one context file',
  orbit_write_context: 'replace a context file',
  orbit_append_context: 'extend a context file',
  orbit_read_file: 'read project files',
  orbit_write_file: 'write project files',
  orbit_list_files: 'list project files',
  orbit_note_send: 'message another agent or node',
  orbit_note_list: 'read agent notes',
  orbit_note_ack: 'acknowledge a note',
  orbit_server_status: 'dev-server state',
  orbit_findings_search: 'recall durable project knowledge',
  orbit_findings_add: 'record durable project knowledge',
  orbit_recall_decision: 'recall why code is the way it is',
  orbit_plan_check: 'check a plan against active decisions',
  orbit_code_search: 'find code before grep',
});

export const OPERATOR_CORE_TOOL_NAMES = Object.freeze(Object.keys(OPERATOR_CORE_TOOL_REASONS));

/** 'core' | 'full' for a raw value, or null when it names neither. */
export function normalizeOperatorToolProfile(value) {
  const normalized = String(Array.isArray(value) ? value[0] : (value ?? '')).trim().toLowerCase();
  return OPERATOR_TOOL_PROFILES.includes(normalized) ? normalized : null;
}

/**
 * The profile for one operator connection: ?profile= on the MCP URL wins, then
 * the x-orbit-tool-profile header, then the global Orbit setting, then "full".
 * An unrecognised value never selects a profile — it falls through.
 */
export function resolveOperatorToolProfile({ query = {}, headers = {}, globalDefault = null } = {}) {
  return normalizeOperatorToolProfile(query?.[OPERATOR_TOOL_PROFILE_QUERY_PARAM])
    || normalizeOperatorToolProfile(headers?.[OPERATOR_TOOL_PROFILE_HEADER])
    || normalizeOperatorToolProfile(globalDefault)
    || DEFAULT_OPERATOR_TOOL_PROFILE;
}

/** Operator core tools (real schemas, as-is) plus the gateway pair. */
export function filterToolsForOperatorCore(tools) {
  const core = (tools || []).filter((tool) => OPERATOR_CORE_TOOL_NAMES.includes(tool?.name));
  return [...core, ...buildAgentGatewayTools(tools)];
}

/**
 * A connection carrying the project header is an Orbit-managed agent session
 * (written into the project .mcp.json). Self-referential sessions have their
 * own read-only profile and are left to it.
 */
export function isProjectScopedAgentRequest(headers = {}) {
  const slug = headers[String(ORBIT_PROJECT_MCP_HEADER).toLowerCase()]
    ?? headers[ORBIT_PROJECT_MCP_HEADER];
  if (!String(slug || '').trim()) return false;
  return !isSelfReferentialOrbitMcpRequest(headers);
}

function toolGroup(name) {
  const bare = String(name || '').replace(/^orbit_/, '').replace(/^is_/, 'image-studio_');
  const head = bare.split('_')[0];
  return head || 'other';
}

/** Distinct capability groups, for the discovery tool's description. */
export function toolGroups(tools) {
  return [...new Set((tools || []).map((tool) => toolGroup(tool?.name)))].sort();
}

// Categories for orbit_list_tools. A tool belongs to the first category whose
// `owns` accepts its name; names no category claims fall under "other".
const prefixed = (...prefixes) => (name) => prefixes.some((prefix) => name.startsWith(prefix));
export const TOOL_CATEGORIES = Object.freeze([
  { id: 'security', aliases: [], owns: prefixed('orbit_security_') },
  { id: 'image studio', aliases: ['image-studio', 'image_studio', 'images', 'image'], owns: (name) => name.startsWith('is_') || name.startsWith('orbit_image_') },
  { id: 'deploy', aliases: ['deploys', 'hosting', 'vercel', 'railway'], owns: prefixed('orbit_vercel_', 'orbit_railway_', 'orbit_appstore_', 'orbit_playstore_', 'orbit_slack_deploy_') },
  { id: 'data', aliases: ['database', 'databases', 'db', 'sql', 'firestore', 'neon', 'supabase', 'stripe'], owns: prefixed('orbit_neon_', 'orbit_supabase_', 'orbit_firestore_', 'orbit_stripe_', 'orbit_sentry_') },
  { id: 'github', aliases: ['git hub'], owns: prefixed('orbit_github_') },
  { id: 'godot', aliases: [], owns: prefixed('orbit_godot_') },
  { id: 'danceos/reach', aliases: ['danceos', 'reach', 'email'], owns: (name) => name.startsWith('orbit_danceos_') || name.startsWith('reach_') },
  { id: 'relay/discord', aliases: ['relay', 'discord'], owns: (name) => name.startsWith('relay_') || name.startsWith('discord_') || name === 'orbit_discord_notify' },
  { id: 'compute', aliases: [], owns: prefixed('orbit_compute_') },
  { id: 'benchmarks', aliases: ['benchmark'], owns: prefixed('orbit_benchmark_') },
  { id: 'vault', aliases: ['secrets'], owns: prefixed('orbit_vault_') },
  { id: 'queue', aliases: [], owns: (name) => /^orbit_(queue_|bypass_queue|amend_prompt|cancel_prompt|edit_prompt|decompose)/.test(name) },
  { id: 'boards', aliases: ['board'], owns: prefixed('orbit_board_', 'orbit_tasks_', 'orbit_backlog_') },
  { id: 'git', aliases: [], owns: (name) => /^orbit_(git_|stash_|get_semantic_diffs|get_presence_checks)/.test(name) },
  { id: 'context', aliases: ['handoff'], owns: (name) => /^orbit_(.*context|handoff)/.test(name) },
  { id: 'files', aliases: ['file'], owns: (name) => /^orbit_(read_file|write_file|delete_file|list_files|lock_file|unlock_file|list_locks)$/.test(name) },
  { id: 'servers', aliases: ['server', 'logs'], owns: prefixed('orbit_server_', 'orbit_run_script', 'orbit_read_server_log', 'orbit_mcp_') },
  { id: 'agents', aliases: ['notes', 'findings', 'decisions', 'work'], owns: (name) => /^orbit_(agent_|note_|findings_|claim_work|list_work_claims|recall_decision|decision_|why_here|plan_check|swarm_|code_search|coordinator_)/.test(name) },
  { id: 'worktrees', aliases: ['worktree', 'sessions'], owns: (name) => /^orbit_(start|resume|end|finish)_worktree_session$/.test(name) },
]);

const OTHER_CATEGORY = 'other';

function normalizeCategory(value) {
  return String(value || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

export function toolCategory(name) {
  const bare = String(name || '');
  return TOOL_CATEGORIES.find((category) => category.owns(bare))?.id || OTHER_CATEGORY;
}

/** Category ids present in `tools`, for the discovery tool's description. */
export function toolCategories(tools) {
  const present = new Set((tools || []).map((tool) => toolCategory(tool?.name)));
  return [...TOOL_CATEGORIES.map((category) => category.id), OTHER_CATEGORY].filter((id) => present.has(id));
}

/** The category id a caller's text names (id, alias or loose spelling), or null. */
export function resolveToolCategory(value) {
  const wanted = normalizeCategory(value);
  if (!wanted) return null;
  if (wanted === OTHER_CATEGORY) return OTHER_CATEGORY;
  const exact = TOOL_CATEGORIES.find((category) => normalizeCategory(category.id) === wanted
    || category.aliases.some((alias) => normalizeCategory(alias) === wanted));
  if (exact) return exact.id;
  return TOOL_CATEGORIES.find((category) => normalizeCategory(category.id).split(/[ /]/).includes(wanted))?.id || null;
}

function scoreTool(tool, terms, phrase) {
  const name = tool.name.toLowerCase();
  if (name === phrase) return 1000;
  const nameTokens = name.replace(/^orbit_/, '').split('_');
  let score = name.replace(/^orbit_/, '').includes(phrase.replace(/ /g, '_')) ? 100 : 0;
  for (const term of terms) {
    if (nameTokens.includes(term)) score += 10;
    else if (name.includes(term)) score += 5;
    else score += 1;
  }
  return score;
}

/**
 * Search the full surface by name and description. Plain substring matching on
 * whitespace-separated terms — every term must appear somewhere in the entry.
 * With a query the best match comes first (whole-word name hits outrank
 * description-only hits); without one the registered order is kept. `category`
 * narrows to one category first; an unknown category matches nothing.
 */
export function searchTools(tools, query, { limit = 40, category = null } = {}) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const phrase = terms.join(' ');
  const wantedCategory = category ? resolveToolCategory(category) : null;
  if (category && !wantedCategory) return [];
  const matches = (tools || [])
    .filter((tool) => {
      if (!tool?.name) return false;
      if (wantedCategory && toolCategory(tool.name) !== wantedCategory) return false;
      if (!terms.length) return true;
      const haystack = `${tool.name} ${tool.description || ''}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    })
    .map((tool, index) => ({ tool, index, score: terms.length ? scoreTool(tool, terms, phrase) : 0 }));
  if (terms.length) matches.sort((a, b) => b.score - a.score || a.index - b.index);
  return matches.slice(0, limit).map(({ tool }) => ({
    name: tool.name,
    description: tool.description || '',
    inputSchema: tool.inputSchema || { type: 'object' },
  }));
}

export const LIST_TOOLS_DEFAULT_LIMIT = 15;

export function buildAgentGatewayTools(tools) {
  const groups = toolGroups(tools).join(', ');
  const categories = toolCategories(tools).join(', ');
  return [
    {
      name: ORBIT_LIST_TOOLS_NAME,
      description:
        `Search Orbit's full tool surface (${(tools || []).length} tools) by keyword. `
        + `Returns matching tool names and descriptions; invoke them with ${ORBIT_CALL_NAME}. `
        + `Use this whenever you need an Orbit capability that is not already available as a direct tool `
        + `— for example image generation, deploys, databases, or issue tracking. `
        + `Results are best match first, up to ${LIST_TOOLS_DEFAULT_LIMIT} by default, each with its full input schema. `
        + `Narrow with category: ${categories}. `
        + `Available groups: ${groups}.`,
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords to match against tool names and descriptions, e.g. "generate image" or "vercel deploy". Omit to list everything.',
          },
          category: {
            type: 'string',
            description: `Only tools in this category: ${categories}. Combine with query to rank within it.`,
          },
          limit: {
            type: 'number',
            description: `Maximum results to return (default ${LIST_TOOLS_DEFAULT_LIMIT}).`,
          },
        },
      },
    },
    {
      name: ORBIT_CALL_NAME,
      description:
        `Invoke any Orbit tool by name. Discover names and their arguments with ${ORBIT_LIST_TOOLS_NAME} first. `
        + `Arguments are passed through unchanged to the named tool.`,
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: `Exact tool name, e.g. "is_generate_image".` },
          args: { type: 'object', description: 'Arguments object for that tool.', additionalProperties: true },
        },
        required: ['tool'],
      },
    },
  ];
}

/** Core tools (real schemas, preserved as-is) plus the gateway pair. */
export function filterToolsForAgent(tools) {
  const core = (tools || []).filter((tool) => AGENT_CORE_TOOL_NAMES.includes(tool?.name));
  return [...core, ...buildAgentGatewayTools(tools)];
}

export function isChatGptMcpClient(clientInfo = {}) {
  const name = String(clientInfo?.name || '').trim().toLowerCase();
  return name.includes('openai-mcp') || name.includes('chatgpt');
}

/** Stable direct chat tools (real schemas) plus full-surface discovery/dispatch. */
export function filterToolsForChatGpt(tools) {
  const core = (tools || []).filter((tool) => CHATGPT_CORE_TOOL_NAMES.includes(tool?.name));
  return [...core, ...buildAgentGatewayTools(tools)];
}

/**
 * Gemini chat asks the user to approve every tool individually, so the full
 * surface means hundreds of approvals. Only the gateway pair is listed: the
 * user approves orbit_list_tools and orbit_call once, and the rest of the
 * surface is reached through them. `remote` limits this to tunneled chat
 * connections; local Gemini CLI sessions keep their direct tools.
 */
export function isGeminiChatMcpClient(clientInfo = {}, { remote = false } = {}) {
  const name = String(clientInfo?.name || '').trim().toLowerCase();
  return Boolean(remote) && name.includes('gemini');
}

export function filterToolsForGeminiChat(tools) {
  return buildAgentGatewayTools(tools);
}

export function isAgentGatewayTool(name) {
  return AGENT_GATEWAY_TOOL_NAMES.includes(String(name || ''));
}

function textResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/**
 * Handle the two gateway tools. Returns null when `name` is not a gateway tool.
 *
 * - `tools` is every tool the server's executor dispatches by name — the
 *   listed surface plus opt-in tools held out of tools/list — so orbit_call
 *   resolves exactly what a direct call resolves (#8520).
 * - `refusal(name)` returns the session's authorization refusal message, or
 *   null when the session may call `name`. Discovery offers only tools the
 *   session may call, and orbit_call refuses the rest with that message.
 * - `dispatch(name, args)` is the server's normal tool executor, so orbit_call
 *   inherits every existing guard, confirmation and audit path.
 */
export async function handleAgentGatewayTool(name, args, { tools, dispatch, refusal = () => null }) {
  const callable = (tools || []).filter((tool) => tool?.name && !refusal(tool.name));

  if (name === ORBIT_LIST_TOOLS_NAME) {
    const category = String(args?.category || '').trim() || null;
    if (category && !resolveToolCategory(category)) {
      return {
        ...textResult({ error: `Unknown category: ${category}.`, categories: toolCategories(callable) }),
        isError: true,
      };
    }
    const total = searchTools(callable, args?.query, { limit: Infinity, category }).length;
    const requested = Number(args?.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? requested : LIST_TOOLS_DEFAULT_LIMIT;
    const results = searchTools(callable, args?.query, { limit, category });
    return textResult({
      tools: results,
      total,
      ...(total > results.length ? { truncated: true } : {}),
      groups: toolGroups(callable),
      categories: toolCategories(callable),
    });
  }

  if (name === ORBIT_CALL_NAME) {
    const target = String(args?.tool || '').trim();
    if (!target) {
      return { ...textResult({ error: `${ORBIT_CALL_NAME} requires a "tool" name.` }), isError: true };
    }
    if (isAgentGatewayTool(target)) {
      return { ...textResult({ error: `${target} cannot be invoked through ${ORBIT_CALL_NAME}.` }), isError: true };
    }
    if (!(tools || []).some((tool) => tool?.name === target)) {
      const suggestions = searchTools(callable, target, { limit: 5 }).map((tool) => tool.name);
      return {
        ...textResult({ error: `Unknown tool: ${target}.`, suggestions }),
        isError: true,
      };
    }
    const refused = refusal(target);
    if (refused) return { ...textResult({ error: refused }), isError: true };
    return dispatch(target, args?.args || {});
  }

  return null;
}
