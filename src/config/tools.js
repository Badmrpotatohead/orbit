// Apollo's model-facing READ surface. This is deliberately a name allowlist:
// descriptions are prose and cannot be a security boundary. `isApolloReadOnlyTool`
// in apollo-tool-schema.js verifies every entry against ORBIT_TOOL_DEFS and rejects
// mutating verb names before a declaration reaches a provider.
export const ALLOWED_APOLLO_TOOLS = Object.freeze([
  // Discovery, Orbit status, project/context/completion and source inspection.
  'orbit_find_tool',
  'orbit_read_reference',
  'orbit_terminal_read',
  'orbit_status',
  'orbit_debug_oauth',
  'orbit_status_markdown',
  'orbit_list_projects',
  'orbit_get_context',
  'orbit_get_context_file',
  'orbit_list_context',
  'orbit_get_completions',
  'orbit_get_completion_full',
  'orbit_git_status',
  'orbit_git_diff',
  'orbit_git_log',
  'orbit_git_show',
  'orbit_read_file',
  'orbit_grep_file',
  'orbit_list_files',
  'orbit_web_fetch',
  'orbit_exec_shell',
  'orbit_queue_list',
  'orbit_vault_list',
  'orbit_mcp_detect_services',
  'orbit_mcp_get_service_url',
  'orbit_vault_detect_services',
  'orbit_image_models',
  // Read-only credit answers. Executors reuse is.getCredits / is.getTransactions.
  // No top-up, spend, or refund tool belongs in this set.
  'is_get_balance',
  'is_get_transactions',

  // Live delivery, source control, monitoring, stores and releases.
  'orbit_vercel_list_projects',
  'orbit_vercel_get_envs',
  'orbit_vercel_status',
  'orbit_vercel_logs',
  'orbit_vercel_env_list',
  'orbit_vercel_domains',
  'orbit_railway_list_projects',
  'orbit_railway_status',
  'orbit_railway_logs',
  'orbit_railway_deployments',
  'orbit_github_prs',
  'orbit_github_issues',
  'orbit_github_actions',
  'orbit_github_branches',
  'orbit_sentry_errors',
  'orbit_sentry_issues',
  'orbit_neon_query',
  'orbit_neon_tables',
  'orbit_neon_schema',
  'orbit_supabase_query',
  'orbit_supabase_schema',
  'orbit_supabase_storage',
  'orbit_firestore_query',
  'orbit_firestore_collections',
  'orbit_firestore_schema',
  'orbit_stripe_summary',
  'orbit_stripe_customers',
  'orbit_stripe_revenue',
  'orbit_appstore_status',
  'orbit_appstore_builds',
  'orbit_playstore_status',
  'discord_list_roles',
  'discord_get_channel_permissions',
  'orbit_get_presence_checks',
  'orbit_get_semantic_diffs',

  // Orbit's own diagnostic tools (#7647) — let Apollo investigate an "outcome
  // check" (was this shipped, published, reviewed?) with the same read tools
  // a human MCP session already has, instead of a fixed evidence summary.
  'orbit_query_queue_db_readonly',
  'orbit_code_search',
  'orbit_recall_decision',
  'orbit_findings_search',
  'orbit_get_review_detail',
  'orbit_pipeline_errors',
  'orbit_why_here',
  'orbit_read_server_log',

  'orbit_server_status',
  'orbit_server_logs',
  'orbit_server_log',
  'orbit_cloudflare_dns_list',
  'orbit_cloudflare_tunnel_list',
  'orbit_cloudflare_tunnel_get_config',
  'orbit_cloudflare_cert_list',

  // Read-only DanceOS tools have a separate registry but share the same executor.
  'orbit_danceos_get_org_summary',
  'orbit_danceos_list_contacts',
  'orbit_danceos_get_contact',
  'orbit_danceos_list_tags',
  'orbit_danceos_list_campaigns',
  'orbit_danceos_get_campaign_stats',
  'orbit_danceos_list_sequences',
  'orbit_danceos_list_inbox',
  'orbit_danceos_search_contacts',
]);

// Apollo's model-facing WRITE surface (#7648). Everything here changes something,
// so nothing here runs without a per-call operator Approve: /api/apollo/tool-call
// classifies each call against the built-in effect inventory in
// src/mcp-tool-effects.js and stages it on the one action gate
// (apolloStageAction + POST /apollo/confirm/:approvalId).
//
// This list is about DISCOVERABILITY, not permission. It is the set Apollo sees a
// schema for every turn; `orbit_call_tool` reaches every other Orbit tool through
// the same gate, so a tool's absence here costs a lookup, never a capability. Keep
// it to the actions a person actually asks Apollo for in-app - each entry is paid
// for in prompt tokens on every request.
//
// Secret VALUE readers (orbit_vault_get, orbit_vault_search) are deliberately not
// here and are not gateable: approving one would copy a credential into the model
// context. See APOLLO_BLOCKED_TOOL_NAMES in src/apollo/action-gate.js.
export const APOLLO_GATED_WRITE_TOOLS = Object.freeze([
  // Reach: dispatches by name into the same executor, so the TARGET is what the
  // gate classifies and cards, never this delegator.
  'orbit_call_tool',

  // Orbit's own work queue and repository state.
  'orbit_queue_prompt',
  'orbit_cancel_prompt',
  'orbit_stash_resolve',
  'orbit_create_project',
  'orbit_handoff',

  // Project files and context.
  'orbit_write_file',
  'orbit_edit_file',
  'orbit_terminal_start',
  'orbit_terminal_stop',
  'orbit_delete_file',
  'orbit_write_context',
  'orbit_append_context',

  // Servers, deploys and environment.
  'orbit_server_start',
  'orbit_server_stop',
  'orbit_vercel_deploy',
  'orbit_railway_deploy',
  'orbit_vercel_set_env',
  'orbit_railway_set_env',

  // Credentials. The value never reaches the card, the model or the log.
  'orbit_vault_set',

  // Outbound sends and source control.
  'orbit_slack_notify',
  'orbit_discord_notify',
  'orbit_github_issue_create',
  'orbit_github_pr',
  'orbit_sentry_resolve',
]);
