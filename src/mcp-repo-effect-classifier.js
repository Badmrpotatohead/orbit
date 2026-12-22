// Repository-worktree effect classification for MCP tool calls.
//
// This is deliberately separate from the broad MCP write/security inventory in
// ./mcp-tool-effects.js. That inventory answers "can this call mutate anything,
// spend money, or leave the machine?" and drives acting-node provenance and
// authorization. This module answers a narrower question: "does this call write
// into the selected project's repository checkout?" Only that third answer may
// require an isolated project worktree.
//
// Three effects:
//   read_only            — no mutation of Orbit state or the project checkout.
//   control_plane_write  — mutates Orbit's own state (queue database, config,
//                          boards, locks, vault, captures), writes canonical
//                          context/specification documentation, or calls an
//                          external service. These calls must reach their
//                          handler without provisioning.
//   project_repo_write   — can create, modify, delete, or build the selected
//                          project's code or source files inside its repository
//                          checkout. Requires a working session worktree so the
//                          canonical checkout is not mutated by an external
//                          agent. Documentation, configuration, queue state and
//                          run-evidence artifacts Orbit's own tools write are
//                          control_plane_write, not this.
//
// Coverage rule: every name in the built-in read/write inventory resolves here.
// Read-inventory tools are read_only. Every write-inventory tool appears in
// exactly one of PROJECT_REPO_WRITE_TOOLS / CONTROL_PLANE_WRITE_TOOLS, or has a
// mixed-mode resolver keyed by its actual arguments. The coverage test in
// tests/mcp-repo-effect-classifier-7179a.test.mjs rejects an unclassified tool.

import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from './mcp-tool-effects.js';
import { SECURITY_MCP_WRITE_TOOL_NAMES } from './mcp-security-tool-definitions.js';
import {
  EFFECT_HOST_SENSITIVE_READ,
  EFFECT_READ,
  classifyMcpCommandEffect,
} from './mcp-command-effects.js';

export const REPO_EFFECT_READ_ONLY = 'read_only';
export const REPO_EFFECT_CONTROL_PLANE_WRITE = 'control_plane_write';
export const REPO_EFFECT_PROJECT_REPO_WRITE = 'project_repo_write';

export const REPO_EFFECTS = Object.freeze([
  REPO_EFFECT_READ_ONLY,
  REPO_EFFECT_CONTROL_PLANE_WRITE,
  REPO_EFFECT_PROJECT_REPO_WRITE,
]);

// Writes that land on the selected project's code or source files inside its
// repository checkout. Every entry here changes source. Documentation,
// configuration, queue state and run-evidence artifacts belong in
// CONTROL_PLANE_WRITE_TOOLS instead, even when they are written under the
// project directory: the worktree gate exists for code changes only (#7574).
export const PROJECT_REPO_WRITE_TOOLS = new Set([
  'orbit_benchmark_apply',
  'orbit_delete_file',
  'orbit_godot_add_node',
  'orbit_godot_create_scene',
  'orbit_godot_save_scene',
  'orbit_run_script',
]);

export function isMcpDocumentationPath(value) {
  return /\.(?:md|mdx|rst|adoc|txt)$/i.test(String(value || '').trim());
}

// Writes that mutate Orbit's own control plane, canonical context/specification
// documentation, or an external service. Provisioning a worktree before one
// only stalls the caller — the failure mode #7179a exists to remove.
//
// #7574 — the worktree gate exists for code changes only. Tools that document,
// deploy, or drive an external or local service (orbit_handoff, orbit_scaffold,
// orbit_register_diary, orbit_server_start, orbit_godot_launch_editor /
// run_project / stop_project, orbit_vercel_deploy, orbit_railway_deploy,
// orbit_github_pr) were moved here after reading each handler; none writes
// project source. The godot scene mutations (add_node, create_scene,
// save_scene) and orbit_write_file / orbit_delete_file stay gated.
export const CONTROL_PLANE_WRITE_TOOLS = new Set([
  // #8622/#8623 — shared compute: jobs run in the launcher's job directories,
  // results land in Orbit's data folder, sharing lives in sivants-api. None
  // writes project source.
  'orbit_compute_submit',
  'orbit_compute_fetch',
  'orbit_compute_cancel',
  'orbit_compute_grants',
  // #8614 — changes a decision's status in Orbit's findings store, behind the operator card.
  'orbit_decision_supersede',
  // #8582 — stores an agent's result in Orbit's queue database; any reference
  // publication it triggers goes through Orbit's own governed publication path.
  'orbit_agent_work_complete',
  'orbit_backlog_add',
  'orbit_brainstorm_save',
  // #8483 — a control-plane write behind human approval: the card is the gate.
  'orbit_brainstorm_commit',
  'orbit_card_comment',
  'orbit_triage_connect_project',
  'discord_set_channel_permission',
  'discord_sync_category',
  'is_cancel_generation',
  'is_cancel_icon_generation',
  'is_create_character',
  'is_create_recraft_style',
  'is_delete_character',
  'is_delete_icon_generation',
  'is_delete_pass',
  'is_delete_world',
  'is_editor_inpaint',
  'is_editor_kontext_edit',
  'is_editor_outpaint',
  'is_editor_restore_photo',
  'is_generate_icon_batch',
  'is_generate_image',
  'is_generate_image_b64',
  'is_pixelart_generate',
  'is_generate_preview',
  'is_video_control',
  'is_sprite_control',
  'is_sprite_session_import',
  'is_scene_create',
  'is_game_project_create',
  'is_game_project_edit',
  'is_game_project_geometry_edit',
  'is_game_project_link_scene_asset',
  'is_game_project_undo',
  'is_game_project_redo',
  'is_game_project_export',
  'is_game_play_control',
  'is_game_model_import',
  'is_title_layout_edit',
  'is_scene_import',
  'is_scene_edit',
  'is_scene_control',
  'is_workspace_open',
  'is_generate_video',
  'is_refine_image',
  'is_remove_background',
  'is_save_icon_session',
  'is_save_pass_metadata',
  'is_save_projects',
  'is_save_winners',
  'is_set_active_icon_session',
  'is_skybox_generate',
  'is_topup_credits',
  'is_update_character',
  'is_upscale_image',
  'is_world_gen_start',
  'orbit_amend_prompt',
  'orbit_append_context',
  'orbit_append_global_context',
  'orbit_benchmark_suite_create', 'orbit_benchmark_suite_rerun_cell', 'orbit_benchmark_suite_cancel',
  'orbit_benchmark_cancel',
  'orbit_benchmark_create',
  'orbit_benchmark_review',
  'orbit_benchmark_replay_check',
  'orbit_benchmark_reverify',
  'orbit_board_activate',
  'orbit_board_attach_asset',
  'orbit_board_claim',
  'orbit_board_delete',
  'orbit_board_status',
  'orbit_board_update',
  'orbit_board_verify',
  'orbit_board_write',
  'orbit_bypass_queue_prompt',
  'orbit_cancel_prompt',
  'orbit_chat_send',
  'orbit_claim_work',
  'orbit_create_project',
  'orbit_danceos_commit_campaign_send',
  'orbit_danceos_create_contact',
  'orbit_danceos_create_draft_campaign',
  'orbit_danceos_prepare_campaign_send',
  'orbit_danceos_tag_contact',
  'orbit_danceos_untag_contact',
  'orbit_danceos_update_contact',
  'orbit_danceos_update_draft_campaign',
  'orbit_decompose',
  'orbit_delete_capture',
  'orbit_discord_notify',
  'orbit_edit_prompt',
  'orbit_end_worktree_session',
  'orbit_finish_worktree_session',
  'orbit_enforce_retention',
  'orbit_findings_add',
  'orbit_findings_mark',
  'orbit_github_create_repo',
  'orbit_github_issue_create',
  'orbit_github_pr',
  'orbit_godot_launch_editor',
  'orbit_godot_run_project',
  'orbit_godot_stop_project',
  'orbit_image_generate',
  // #7593 — the Image Studio restart stops and relaunches a local service
  // process. No project source is touched, so it stays control-plane.
  'orbit_image_studio_restart',
  'orbit_journey_log',
  'orbit_lock_file',
  'orbit_note_ack',
  'orbit_agent_identify',
  'orbit_note_send',
  'orbit_swarm_propose',
  'orbit_note_join',
  'orbit_open_url',
  'orbit_queue_prompt',
  'orbit_railway_delete_env',
  'orbit_railway_deploy',
  'orbit_railway_set_env',
  'orbit_railway_set_env_batch',
  'orbit_railway_sync_envs',
  'orbit_rearm_dependency_guard',
  'orbit_register_completion',
  'orbit_register_diary',
  'orbit_resume_worktree_session',
  'orbit_sentry_resolve',
  'orbit_server_register',
  'orbit_server_start',
  'orbit_server_stop',
  'orbit_server_unregister',
  'orbit_set_onboarding_milestone',
  'orbit_set_project_setting',
  'orbit_slack_deploy_notify',
  'orbit_slack_notify',
  'orbit_start_worktree_session',
  'orbit_tasks_create',
  'orbit_tasks_delete',
  'orbit_tasks_update',
  'orbit_unlock_file',
  'orbit_update_capture',
  'orbit_vault_set',
  'orbit_vercel_delete_env',
  'orbit_vercel_deploy',
  'orbit_vercel_env_set',
  'orbit_vercel_set_env',
  'orbit_vercel_set_env_batch',
  'orbit_vercel_sync_envs',
  'orbit_write_context',
  'orbit_write_global_context',
  // Security writes change Orbit's Security records or queue one approved
  // task; the queued coding run gets its own isolated checkout.
  ...SECURITY_MCP_WRITE_TOOL_NAMES,
  'relay_confirm',
  'relay_post',
]);

const ORBIT_WRITE_SQL_MARKER = /\/\*\s*orbit:write\s*\*\//i;

function truthyFlag(value) {
  return value === true || String(value).trim().toLowerCase() === 'true';
}

function normalizedMode(value) {
  return String(value ?? '').trim().toLowerCase();
}

function sqlDeclaresWrite(args) {
  return ORBIT_WRITE_SQL_MARKER.test(String(args?.sql ?? args?.query ?? ''));
}

// Mixed-mode tools are resolved from the arguments that decide their real
// filesystem effect. Names and descriptions are never the predicate: an
// argument change must move the classification with it, not silently keep a
// stale verdict.
//
// The split into two tables is load-bearing, not cosmetic (#7574). A resolver
// in this table can return project_repo_write, so every tool listed here must
// offer the working_session handle. MIXED_MODE_CONTROL_PLANE_RESOLVERS never
// can, so its tools must not advertise a handle they will never require.
// applyWorkingSessionSchema in src/mcp-server.js reads this table for exactly
// that reason.
export const MIXED_MODE_REPO_EFFECT_RESOLVERS = Object.freeze({
  // Documentation/report writes use canonical-tracked-publication's detached
  // index/worktree funnel. Source and asset writes need a linked workspace.
  orbit_write_file: (args) => (isMcpDocumentationPath(args?.path)
    ? REPO_EFFECT_CONTROL_PLANE_WRITE
    : REPO_EFFECT_PROJECT_REPO_WRITE),

  orbit_exec_shell: (args, { platform } = {}) => ([EFFECT_READ, EFFECT_HOST_SENSITIVE_READ].includes(
    classifyMcpCommandEffect(args?.command, { cwd: args?.cwd, platform }).effect,
  ) ? REPO_EFFECT_READ_ONLY : REPO_EFFECT_PROJECT_REPO_WRITE),

  orbit_stash_resolve: (args) => (normalizedMode(args?.action) === 'show'
    ? REPO_EFFECT_READ_ONLY
    : REPO_EFFECT_PROJECT_REPO_WRITE),
});

// Argument-dependent tools whose every branch is read_only or
// control_plane_write. None of these needs a project worktree, so none of their
// schemas gains the working_session handle.
export const MIXED_MODE_CONTROL_PLANE_RESOLVERS = Object.freeze({
  // Creates an operator grant and audit receipt, never executes its steps.
  orbit_vault_delegate_exec: (args) => (args?.confirm === true
    ? REPO_EFFECT_CONTROL_PLANE_WRITE : REPO_EFFECT_READ_ONLY),
  // Even the persisting path only imports derived history entries into Orbit's
  // own store. It reads the repository and never writes to it.
  orbit_bootstrap_from_git: (args) => (truthyFlag(args?.dryRun)
    ? REPO_EFFECT_READ_ONLY
    : REPO_EFFECT_CONTROL_PLANE_WRITE),

  // #8613 — reads local session transcripts; records summaries in Orbit's store.
  orbit_watch_sessions_scan: (args) => (truthyFlag(args?.dryRun)
    ? REPO_EFFECT_READ_ONLY
    : REPO_EFFECT_CONTROL_PLANE_WRITE),

  orbit_cleanup_old_logs: (args) => (truthyFlag(args?.dryRun)
    ? REPO_EFFECT_READ_ONLY
    : REPO_EFFECT_CONTROL_PLANE_WRITE),

  orbit_devtools: (args) => (normalizedMode(args?.action) === 'evaluate'
    ? REPO_EFFECT_CONTROL_PLANE_WRITE
    : REPO_EFFECT_READ_ONLY),

  orbit_handoff: (args) => {
    const mode = normalizedMode(args?.mode) || 'write';
    if (mode === 'read') return REPO_EFFECT_READ_ONLY;
    // #7574 — every write mode (write, update_project_default, and the
    // deprecated update_default alias) targets <project>/context/handoffs/,
    // canonical context documentation, never source. update_shared_default
    // writes Orbit's own defaults, beside them. None changes code.
    return REPO_EFFECT_CONTROL_PLANE_WRITE;
  },

  orbit_neon_query: (args) => (sqlDeclaresWrite(args)
    ? REPO_EFFECT_CONTROL_PLANE_WRITE
    : REPO_EFFECT_READ_ONLY),

  orbit_scaffold: (args) => (truthyFlag(args?.dry_run)
    ? REPO_EFFECT_READ_ONLY
    : REPO_EFFECT_CONTROL_PLANE_WRITE),

  orbit_supabase_query: (args) => (sqlDeclaresWrite(args)
    ? REPO_EFFECT_CONTROL_PLANE_WRITE
    : REPO_EFFECT_READ_ONLY),
});

/**
 * Classify one MCP call's effect on the selected project's repository.
 *
 * Unknown tools (plugin-supplied names CI cannot enumerate) report
 * control_plane_write with resolvedFrom='unclassified'. That preserves the
 * behaviour they have today — they reach their handler without provisioning —
 * while keeping them outside read_only so nothing downstream treats an
 * unreviewed plugin tool as inert.
 */
export function classifyMcpRepositoryEffect(toolName, args = {}, { platform = process.platform } = {}) {
  const name = String(toolName || '').trim();
  if (!name) {
    return { tool: name, effect: REPO_EFFECT_CONTROL_PLANE_WRITE, resolvedFrom: 'unclassified' };
  }

  const resolver = MIXED_MODE_REPO_EFFECT_RESOLVERS[name] || MIXED_MODE_CONTROL_PLANE_RESOLVERS[name];
  if (resolver) {
    return { tool: name, effect: resolver(args || {}, { platform }), resolvedFrom: 'arguments' };
  }
  if (PROJECT_REPO_WRITE_TOOLS.has(name)) {
    return { tool: name, effect: REPO_EFFECT_PROJECT_REPO_WRITE, resolvedFrom: 'inventory' };
  }
  if (CONTROL_PLANE_WRITE_TOOLS.has(name)) {
    return { tool: name, effect: REPO_EFFECT_CONTROL_PLANE_WRITE, resolvedFrom: 'inventory' };
  }
  if (MCP_READ_TOOL_NAMES.has(name)) {
    return { tool: name, effect: REPO_EFFECT_READ_ONLY, resolvedFrom: 'inventory' };
  }
  if (MCP_WRITE_TOOL_NAMES.has(name)) {
    // A write-inventory tool with no repository classification is a coverage
    // gap. Refuse to guess: keep the conservative worktree requirement so a
    // missed entry can never start writing into the canonical checkout.
    return { tool: name, effect: REPO_EFFECT_PROJECT_REPO_WRITE, resolvedFrom: 'unclassified-write' };
  }
  return { tool: name, effect: REPO_EFFECT_CONTROL_PLANE_WRITE, resolvedFrom: 'unclassified' };
}

export function mcpCallNeedsProjectWorktree(toolName, args = {}, platform = process.platform) {
  return classifyMcpRepositoryEffect(toolName, args, { platform }).effect === REPO_EFFECT_PROJECT_REPO_WRITE;
}

/**
 * Whether any valid argument set can classify this registered tool as a
 * project repository write. Unclassified names from the broad write inventory
 * are deliberately included so schema publication fails safe when a new tool
 * is added without an effect-table entry.
 */
export function mcpToolCanRequireProjectWorktree(toolName) {
  const name = String(toolName || '').trim();
  if (PROJECT_REPO_WRITE_TOOLS.has(name) || MIXED_MODE_REPO_EFFECT_RESOLVERS[name]) return true;
  if (CONTROL_PLANE_WRITE_TOOLS.has(name) || MIXED_MODE_CONTROL_PLANE_RESOLVERS[name]) return false;
  return MCP_WRITE_TOOL_NAMES.has(name);
}
