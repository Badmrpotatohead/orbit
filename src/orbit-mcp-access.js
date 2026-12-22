export const ORBIT_SELF_MCP_SCOPE_HEADER = 'X-Orbit-Agent-MCP-Scope';
export const ORBIT_SELF_MCP_PROJECT_HEADER = 'X-Orbit-Agent-Project';
export const ORBIT_PROJECT_MCP_HEADER = 'X-Orbit-Project';
export const ORBIT_SELF_MCP_SCOPE_READ_ONLY = 'read-only';
export const ORBIT_SELF_MCP_PROJECT = 'orbit';
export const SELF_REFERENTIAL_ORBIT_MCP_LOG_MESSAGE =
  'self-referential Orbit session detected — restricting self-MCP to read-only tool surface';

export const ORBIT_SELF_MCP_READ_ONLY_TOOLS = new Set([
  'orbit_status',
  'orbit_status_markdown',
  'orbit_list_projects',
  'orbit_list_nodes',
  'orbit_list_work_claims',
  'orbit_get_project_settings',
  'orbit_get_context',
  'orbit_get_context_file',
  'orbit_list_context',
  'orbit_skills_list',
  'orbit_get_completions',
  'orbit_get_completion_full',
  'orbit_queue_list',
  'orbit_git_status',
  'orbit_git_diff',
  'orbit_git_log',
  'orbit_git_show',
  'orbit_read_file',
  'orbit_list_files',
  'orbit_code_search',
  'orbit_get_semantic_diffs',
  'orbit_get_presence_checks',
  'orbit_server_status',
  'orbit_server_logs',
  'orbit_pipeline_errors',
  'orbit_list_locks',
  'orbit_get_qa_results',
  'orbit_get_qa_history',
  'orbit_benchmark_results',
  'orbit_list_captures',
  'orbit_get_capture',
  'orbit_get_capture_image',
  'orbit_list_sandbox_sessions',
  'orbit_chat_history',
]);

// #7179 — findings tools are writes (add/mark create and mutate rows), so they
// do not belong in ORBIT_SELF_MCP_READ_ONLY_TOOLS: that set is consumed as a
// literal read-only allowlist elsewhere (see the "read-only MCP session"
// refusal text at the call sites in mcp-server.js) and folding a write tool
// into it would make that message a lie. Self-referential Orbit sessions are
// still allowed to call exactly these three, scoped to the "orbit" project by
// isOrbitSelfReferentialProjectSlug, so they get their own small allowlist
// instead.
export const ORBIT_SELF_MCP_FINDINGS_TOOLS = new Set([
  'orbit_findings_add',
  'orbit_findings_search',
  'orbit_findings_mark',
]);

export function isOrbitSelfReferentialProjectSlug(projectSlug) {
  return String(projectSlug || '').trim().toLowerCase() === ORBIT_SELF_MCP_PROJECT;
}

export function buildSelfReferentialOrbitMcpHeaders() {
  return {
    [ORBIT_SELF_MCP_SCOPE_HEADER]: ORBIT_SELF_MCP_SCOPE_READ_ONLY,
    [ORBIT_SELF_MCP_PROJECT_HEADER]: ORBIT_SELF_MCP_PROJECT,
  };
}

export function isSelfReferentialOrbitMcpRequest(headers = {}) {
  const scope = headers[String(ORBIT_SELF_MCP_SCOPE_HEADER).toLowerCase()]
    ?? headers[ORBIT_SELF_MCP_SCOPE_HEADER];
  const project = headers[String(ORBIT_SELF_MCP_PROJECT_HEADER).toLowerCase()]
    ?? headers[ORBIT_SELF_MCP_PROJECT_HEADER];
  return String(scope || '').trim().toLowerCase() === ORBIT_SELF_MCP_SCOPE_READ_ONLY
    && String(project || '').trim().toLowerCase() === ORBIT_SELF_MCP_PROJECT;
}

export function isSelfReferentialOrbitMcpReadOnlyTool(toolName) {
  return ORBIT_SELF_MCP_READ_ONLY_TOOLS.has(String(toolName || '').trim());
}

export function isSelfReferentialOrbitMcpFindingsTool(toolName) {
  return ORBIT_SELF_MCP_FINDINGS_TOOLS.has(String(toolName || '').trim());
}

// #7179 — the combined surface a self-referential Orbit session may reach:
// the read-only allowlist plus the three findings write tools. Use this (not
// isSelfReferentialOrbitMcpReadOnlyTool alone) at every gate that decides what
// a self-referential session can list or call.
export function isSelfReferentialOrbitMcpAllowedTool(toolName) {
  return isSelfReferentialOrbitMcpReadOnlyTool(toolName) || isSelfReferentialOrbitMcpFindingsTool(toolName);
}

export function filterSelfReferentialOrbitMcpTools(tools) {
  return (Array.isArray(tools) ? tools : []).filter((tool) => (
    isSelfReferentialOrbitMcpAllowedTool(tool?.name)
  ));
}
