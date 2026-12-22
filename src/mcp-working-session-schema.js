import { mcpToolCanRequireProjectWorktree } from './mcp-repo-effect-classifier.js';

export const WORKING_SESSION_DESCRIPTION_SUFFIX = ' Calls use the registered project path. Isolation is opt-in: pass working_session on every call that should use an explicitly started workspace.';

export const WORKING_SESSION_PARAM_SCHEMA = Object.freeze({
  type: 'string',
  description: 'Optional opt-in handle returned by orbit_start_worktree_session. Omit to use the registered project path.',
});

export function toolCanRequireWorkingSession(toolName) {
  return mcpToolCanRequireProjectWorktree(toolName) || ['orbit_read_file', 'orbit_list_files'].includes(toolName);
}

export function applyWorkingSessionSchema(toolDefs) {
  for (const tool of toolDefs || []) {
    if (!toolCanRequireWorkingSession(tool?.name)) continue;
    if (!tool.inputSchema || typeof tool.inputSchema !== 'object') continue;
    if (!tool.inputSchema.properties || typeof tool.inputSchema.properties !== 'object') {
      tool.inputSchema.properties = {};
    }
    tool.inputSchema.properties.working_session = { ...WORKING_SESSION_PARAM_SCHEMA };
    if (!Array.isArray(tool.inputSchema.required)) tool.inputSchema.required = [];
    tool.inputSchema.required = tool.inputSchema.required.filter(field => field !== 'working_session');
    if (typeof tool.description === 'string'
        && !tool.description.includes(WORKING_SESSION_DESCRIPTION_SUFFIX.trim())) {
      tool.description += WORKING_SESSION_DESCRIPTION_SUFFIX;
    }
  }
  return toolDefs;
}

export function workingSessionSchemaContractErrors(toolDefs) {
  const definitions = new Map((toolDefs || []).map(tool => [tool?.name, tool]));
  const errors = [];
  for (const [name, tool] of definitions) {
    if (!toolCanRequireWorkingSession(name)) continue;
    if (!tool?.inputSchema?.properties?.working_session) {
      errors.push({
        tool: name,
        code: 'working_session_contract_invalid',
        message: `${name} can require a working session but its public MCP input schema does not expose working_session.`,
      });
    }
  }
  return errors;
}

export function assertWorkingSessionSchemaContract(toolDefs) {
  const errors = workingSessionSchemaContractErrors(toolDefs);
  if (errors.length) {
    const error = new Error(errors.map(item => item.message).join(' '));
    error.code = 'working_session_contract_invalid';
    error.details = errors;
    throw error;
  }
  return toolDefs;
}
