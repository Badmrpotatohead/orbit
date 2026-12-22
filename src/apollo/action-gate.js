// ============================================================
// Orbit — Apollo action gate (#7648)
// ============================================================
// ONE gate for every Apollo tool call that changes something.
//
// Before this module Apollo had two confirmation paths: the Electron IPC
// approval registry (electron/apollo-approval-registry.js), used by
// orbit_stash_resolve through a bespoke executeApolloStashResolve flow, and the
// staged-action path (apolloStageAction + POST /apollo/confirm/:approvalId),
// used by MCP tools, non-read SQL and the operate bindings. The stash-specific
// path is gone; this module is the classifier and card builder for the single
// remaining tool-call gate. The IPC registry survives only as orbit_exec_shell's
// per-COMMAND approval, which is a different unit of consent (a command line,
// not a tool call) and is therefore declared self-gated below so that no single
// call is ever confirmed twice.
//
// Classification is NOT re-derived here. It reads the built-in effect inventory
// in src/mcp-tool-effects.js, which a pre-push coverage test already forces to
// contain every built-in tool exactly once. A tool absent from both inventories
// fails closed as a write.

import { redact } from '../redact.js';
import {
  MCP_AMBIGUOUS_WRITE_REASONS,
  MCP_READ_TOOL_NAMES,
  MCP_SECRET_READ_TOOL_NAMES,
  MCP_WRITE_TOOL_NAMES,
} from '../mcp-tool-effects.js';
import {
  MIXED_MODE_CONTROL_PLANE_RESOLVERS,
  MIXED_MODE_REPO_EFFECT_RESOLVERS,
  REPO_EFFECT_READ_ONLY,
} from '../mcp-repo-effect-classifier.js';

export const APOLLO_ACTION_TIERS = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  DESTRUCTIVE: 'destructive',
});

export const APOLLO_GATE_DECISIONS = Object.freeze({
  RUN: 'run',
  GATE: 'gate',
  REJECT: 'reject',
});

// Tools whose own execution path already asks the operator about this exact call
// before anything happens. Routing them through the gate as well would put two
// cards in front of one action, which this change exists to remove.
export const APOLLO_SELF_GATED_TOOL_NAMES = Object.freeze(new Set([
  // Per-command approval card (executeApprovedShellExec + the IPC registry),
  // behind a read-only command allowlist.
  'orbit_exec_shell',
  // Spend-metered: _runApolloImageGenerateTool requires confirm_spend once the
  // accumulated spend passes its threshold.
  'orbit_image_generate',
]));

// Reads that return credential VALUES. An Approve button cannot make these safe:
// approving one copies a secret into the model context, which is exactly what
// this change must never do. They stay unreachable rather than gated.
export const APOLLO_BLOCKED_TOOL_NAMES = Object.freeze(new Set([
  'orbit_vault_get',
  'orbit_vault_search',
]));

// ORBIT_TOOL_DEFS (src/tools.js) and the MCP effect inventory are not the same
// universe: 19 executor-registry tools have no MCP server tool and so appear in
// neither MCP_READ_TOOL_NAMES nor MCP_WRITE_TOOL_NAMES. Fail-closed already puts
// their writes behind the gate; without these two lists it would also put their
// READS behind it, which would card a plain status lookup. Classified from each
// tool's own registered behaviour, verified against its ORBIT_TOOL_DEFS
// description. tests/apollo-action-gate-7648.test.mjs fails if a new
// ORBIT_TOOL_DEFS name lands in neither universe.
export const APOLLO_EXECUTOR_ONLY_READ_TOOL_NAMES = Object.freeze(new Set([
  'orbit_read_reference',
  'orbit_terminal_read',
  'orbit_grep_file',
  'orbit_server_log',
  'orbit_railway_status',
  'orbit_cloudflare_dns_list',
  'orbit_cloudflare_tunnel_list',
  'orbit_cloudflare_tunnel_get_config',
  'orbit_cloudflare_cert_list',
]));

export const APOLLO_EXECUTOR_ONLY_WRITE_TOOL_NAMES = Object.freeze(new Set([
  'orbit_edit_file',
  'orbit_terminal_start',
  'orbit_terminal_stop',
  'orbit_reseat_prompt_number',
  'orbit_reset_prompt',
  'orbit_import_design',
  // Calls a paid model and writes the changelog out.
  'orbit_generate_changelog',
  // Starts a model-backed drift run.
  'orbit_check_drift',
  'orbit_railway_restart',
  'orbit_railway_env_set',
  'orbit_cloudflare_dns_upsert',
  'orbit_cloudflare_dns_delete',
  'orbit_cloudflare_tunnel_set_config',
]));

// Pure dispatch with no effect of its own. resolveApolloToolCall normally
// replaces these with the target; they only survive when the target is missing
// or self-referential, which the executor rejects with a typed error.
export const APOLLO_DELEGATOR_TOOL_NAMES = Object.freeze(new Set([
  'orbit_find_tool',
  'orbit_call_tool',
]));

// Write tools whose blast radius reaches outside this machine, costs money, or
// destroys state. They get the loud card; none of them is ever auto-approved.
const APOLLO_ACTION_CATEGORY_RULES = Object.freeze([
  ['vault', (name) => /^orbit_vault_/.test(name)],
  ['deploy', (name) => /(?:^|_)deploy(?:ments)?(?:_|$)/.test(name)
    || /_(?:set_env|env_set|delete_env|sync_envs)$/.test(name)
    || /(?:^|_)(?:trigger_build|promote_sandbox|server_start|server_stop|server_register|server_unregister)(?:_|$)/.test(name)],
  ['send', (name) => /(?:^|_)(?:send|notify|post|campaign|issue_create|pr)(?:_|$)/.test(name)],
  ['delete', (name) => /(?:^|_)(?:delete|drop|remove|discard|cleanup|retention|unlock|cancel)(?:_|$)/.test(name)],
  ['spend', (name) => /(?:^|_)(?:topup|credits|generate|upscale|refine)(?:_|$)/.test(name)],
  ['queue', (name) => /(?:^|_)(?:queue|bypass|claim_work|decompose)(?:_|$)/.test(name)],
]);

const DESTRUCTIVE_CATEGORIES = Object.freeze(new Set(['vault', 'deploy', 'send', 'delete', 'spend', 'queue']));

// Tools whose name is not destructive but whose arguments can be. Keyed by tool
// so an argument change moves the tier instead of leaving a mild card on a
// permanent deletion.
const DESTRUCTIVE_ARG_CATEGORY = Object.freeze({
  orbit_stash_resolve: (args) => (String(args?.action || '').trim().toLowerCase() === 'drop' ? 'delete' : null),
});

// Argument names that carry a credential regardless of the tool.
const SECRET_KEY_PATTERN = /secret|token|api[_-]?key|(?:^|[_-])key$|password|passphrase|credential|bearer|cookie|private[_-]?key|client[_-]?secret|auth/i;

// Per-tool positive list: arguments that are a credential even though the name
// alone ("value") would not say so.
const SECRET_ARGS_BY_TOOL = Object.freeze({
  orbit_vault_set: ['value', 'secret'],
  orbit_vercel_set_env: ['value', 'values'],
  orbit_vercel_env_set: ['value', 'values'],
  orbit_railway_set_env: ['value', 'values'],
  orbit_vercel_set_env_batch: ['variables'],
  orbit_railway_set_env_batch: ['variables'],
  orbit_vercel_sync_envs: ['values', 'envMap'],
  orbit_railway_sync_envs: ['values', 'envMap'],
  orbit_server_register: ['env'],
});

const REDACTED = '[REDACTED]';
const MAX_ARG_STRING = 400;
const MAX_ARG_DEPTH = 4;
const MAX_ARG_ENTRIES = 40;

function isSecretArgName(toolName, key) {
  if (SECRET_KEY_PATTERN.test(String(key || ''))) return true;
  const perTool = SECRET_ARGS_BY_TOOL[String(toolName || '')];
  return Array.isArray(perTool) && perTool.includes(String(key || ''));
}

function redactValue(value, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const scrubbed = redact(value);
    return scrubbed.length > MAX_ARG_STRING ? `${scrubbed.slice(0, MAX_ARG_STRING)}[truncated]` : scrubbed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_ARG_DEPTH) return '[...]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARG_ENTRIES).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= MAX_ARG_ENTRIES) { out['...'] = '[truncated]'; break; }
      count += 1;
      out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redactValue(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Redact a tool-call argument object for the confirmation card, the model
 * context and the audit log. Secret-named arguments become [REDACTED] outright;
 * every surviving string is additionally run through src/redact.js so a
 * credential pasted into a non-secret argument cannot slip out.
 */
export function redactApolloToolArguments(args, toolName = '') {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(args)) {
    if (count >= MAX_ARG_ENTRIES) { out['...'] = '[truncated]'; break; }
    count += 1;
    out[key] = isSecretArgName(toolName, key) ? REDACTED : redactValue(value, 1);
  }
  return out;
}

/**
 * orbit_call_tool dispatches by NAME into the same executor and therefore
 * carries no gate of its own. Unwrap it so the TARGET is what gets classified,
 * carded and staged — otherwise a write would reach the executor labelled as a
 * read-tier delegator.
 */
export function resolveApolloToolCall(name, args = {}) {
  const toolName = String(name || '').trim();
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (toolName !== 'orbit_call_tool') {
    return { name: toolName, args: safeArgs, delegatedFrom: null };
  }
  const target = String(safeArgs?.name || '').trim();
  const targetArgs = safeArgs?.args && typeof safeArgs.args === 'object' && !Array.isArray(safeArgs.args)
    ? safeArgs.args
    : {};
  if (!target || target === 'orbit_call_tool' || target === 'orbit_find_tool') {
    // Let the executor emit its own typed error for these.
    return { name: toolName, args: safeArgs, delegatedFrom: null };
  }
  return { name: target, args: targetArgs, delegatedFrom: 'orbit_call_tool' };
}

/**
 * A mixed-mode tool (orbit_stash_resolve action=show, orbit_handoff mode=read,
 * orbit_scaffold dry_run, ...) is inventoried as a write because SOME branch
 * mutates. Its read branch must not draw a card. The branch predicate is the
 * one already used to decide whether a queued MCP call needs a worktree —
 * reusing it means an argument change moves both decisions together instead of
 * leaving this gate on a stale verdict.
 */
export function apolloMixedModeIsRead(name, args = {}) {
  const toolName = String(name || '');
  if (!Object.prototype.hasOwnProperty.call(MCP_AMBIGUOUS_WRITE_REASONS, toolName)) return false;
  const resolver = MIXED_MODE_REPO_EFFECT_RESOLVERS[toolName] || MIXED_MODE_CONTROL_PLANE_RESOLVERS[toolName];
  if (typeof resolver !== 'function') return false;
  try {
    return resolver(args || {}) === REPO_EFFECT_READ_ONLY;
  } catch {
    // A resolver that throws must not open the gate.
    return false;
  }
}

export function apolloActionCategory(name, args = {}) {
  const toolName = String(name || '');
  const argRule = DESTRUCTIVE_ARG_CATEGORY[toolName];
  if (typeof argRule === 'function') {
    let argCategory = null;
    try { argCategory = argRule(args || {}); } catch { argCategory = null; }
    if (argCategory) return argCategory;
  }
  for (const [category, test] of APOLLO_ACTION_CATEGORY_RULES) {
    if (test(toolName)) return category;
  }
  return 'write';
}

/**
 * Classify one resolved tool call.
 *
 * @param {string} name resolved tool name (post orbit_call_tool unwrap)
 * @param {object} args resolved arguments
 * @param {{ knownToolNames?: Set<string>|string[] }} [options]
 * @returns {{decision: string, tier: string, category: string, reason: string,
 *            requiresApproval: boolean, affectsProduction: boolean}}
 */
export function classifyApolloAction(name, args = {}, options = {}) {
  const toolName = String(name || '').trim();
  const known = options.knownToolNames instanceof Set
    ? options.knownToolNames
    : (Array.isArray(options.knownToolNames) ? new Set(options.knownToolNames) : null);

  if (!toolName) {
    return {
      decision: APOLLO_GATE_DECISIONS.REJECT,
      tier: APOLLO_ACTION_TIERS.WRITE,
      category: 'unknown',
      reason: 'missing_tool_name',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  if (APOLLO_BLOCKED_TOOL_NAMES.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.REJECT,
      tier: APOLLO_ACTION_TIERS.READ,
      category: 'vault',
      reason: 'secret_value_read_blocked',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  if (known && !known.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.REJECT,
      tier: APOLLO_ACTION_TIERS.WRITE,
      category: 'unknown',
      reason: 'unknown_tool',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  if (APOLLO_SELF_GATED_TOOL_NAMES.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.RUN,
      tier: APOLLO_ACTION_TIERS.WRITE,
      category: apolloActionCategory(toolName, args),
      reason: 'self_gated',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  // A secret-METADATA read (orbit_vault_list) is a read: listSecrets() returns
  // id/service/label/flags only, never a value. The value readers are blocked
  // above, so MCP_SECRET_READ_TOOL_NAMES is referenced here only to keep the two
  // lists visibly related.
  if (APOLLO_DELEGATOR_TOOL_NAMES.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.RUN,
      tier: APOLLO_ACTION_TIERS.READ,
      category: 'read',
      reason: 'delegator',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  if (APOLLO_EXECUTOR_ONLY_READ_TOOL_NAMES.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.RUN,
      tier: APOLLO_ACTION_TIERS.READ,
      category: 'read',
      reason: 'executor_read_inventory',
      requiresApproval: false,
      affectsProduction: false,
    };
  }
  if (MCP_READ_TOOL_NAMES.has(toolName) && !MCP_WRITE_TOOL_NAMES.has(toolName)) {
    return {
      decision: APOLLO_GATE_DECISIONS.RUN,
      tier: APOLLO_ACTION_TIERS.READ,
      category: MCP_SECRET_READ_TOOL_NAMES.has(toolName) ? 'secret-metadata' : 'read',
      reason: 'read_inventory',
      requiresApproval: false,
      affectsProduction: false,
    };
  }

  if (apolloMixedModeIsRead(toolName, args)) {
    return {
      decision: APOLLO_GATE_DECISIONS.RUN,
      tier: APOLLO_ACTION_TIERS.READ,
      category: 'read',
      reason: 'mixed_mode_read_branch',
      requiresApproval: false,
      affectsProduction: false,
    };
  }

  const category = apolloActionCategory(toolName, args);
  const destructive = DESTRUCTIVE_CATEGORIES.has(category);
  return {
    decision: APOLLO_GATE_DECISIONS.GATE,
    tier: destructive ? APOLLO_ACTION_TIERS.DESTRUCTIVE : APOLLO_ACTION_TIERS.WRITE,
    category,
    reason: (MCP_WRITE_TOOL_NAMES.has(toolName) || APOLLO_EXECUTOR_ONLY_WRITE_TOOL_NAMES.has(toolName))
      ? 'write_inventory'
      : 'unclassified_fail_closed',
    requiresApproval: true,
    affectsProduction: destructive,
  };
}

const CATEGORY_IMPACT = Object.freeze({
  vault: 'Writes a credential into the vault. The value is never shown here and never sent to the model.',
  deploy: 'Affects real systems outside this machine.',
  send: 'Sends something to people or an external service. It cannot be unsent.',
  delete: 'Removes state. This may not be reversible.',
  spend: 'Spends money.',
  queue: 'Changes Orbit’s work queue.',
  write: 'Changes local state on this machine.',
});

/**
 * Build the one confirmation card shape used by every gated Apollo tool call.
 * `params` carries the tool name and the EXACT arguments that will be executed,
 * redacted. The executor receives the server-held staged copy, never anything
 * the renderer echoes back.
 */
export function buildApolloActionGateCard({
  name,
  args = {},
  projectSlug = null,
  classification = null,
  delegatedFrom = null,
} = {}) {
  const toolName = String(name || '');
  const info = classification || classifyApolloAction(toolName, args);
  const redactedArgs = redactApolloToolArguments(args, toolName);
  const argCount = Object.keys(redactedArgs).length;
  return {
    title: `Run ${toolName}`,
    description: argCount
      ? `Apollo wants to run ${toolName} with these arguments. Nothing runs until you approve.`
      : `Apollo wants to run ${toolName} with no arguments. Nothing runs until you approve.`,
    project: projectSlug,
    tool: toolName,
    tier: info.tier,
    category: info.category,
    params: { tool: toolName, ...(delegatedFrom ? { via: delegatedFrom } : {}), ...redactedArgs },
    arguments: redactedArgs,
    action: 'Approve',
    cancel: 'Deny',
    impact: CATEGORY_IMPACT[info.category] || CATEGORY_IMPACT.write,
    warning: info.tier === APOLLO_ACTION_TIERS.DESTRUCTIVE
      ? 'This can affect real systems and may not be undoable.'
      : null,
    affectsProduction: !!info.affectsProduction,
  };
}

/**
 * The typed refusal the model receives when the operator presses Deny.
 * `declined` is the flag Apollo's system prompt already keys on ("If a tool
 * returns declined=true, acknowledge the user's choice ... rather than trying
 * again").
 */
export function apolloGateDenialEnvelope(name, { reason = 'user_denied' } = {}) {
  const toolName = String(name || 'the tool');
  return {
    ok: false,
    error: true,
    declined: true,
    status: 'failed_terminal',
    reason,
    code: 'APOLLO_ACTION_DENIED',
    tool: toolName,
    summary: `The operator denied ${toolName}. It did not run. Do not retry it in the same form — ask what they would prefer instead.`,
  };
}

export function apolloGateBlockedEnvelope(name, reason = 'secret_value_read_blocked') {
  const toolName = String(name || 'the tool');
  const summary = reason === 'secret_value_read_blocked'
    ? `${toolName} returns secret values and is not available to you at any approval level. Use orbit_vault_list for metadata, or ask the operator to read the value themselves.`
    : `${toolName} is not available to you.`;
  return {
    ok: false,
    error: true,
    declined: true,
    status: 'failed_terminal',
    reason,
    code: 'APOLLO_ACTION_BLOCKED',
    tool: toolName,
    summary,
  };
}
