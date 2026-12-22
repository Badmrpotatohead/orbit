const project = { type: 'string', description: 'Registered project slug. Use the project the user named.' };
// Existing Apollo dispatch budget, shared with the endpoint and terminal reads.
export const APOLLO_TOOL_DISPATCH_TIMEOUT_MS = 30_000;
export const APOLLO_AGENT_TOOL_DEFS = [
  {
    name: 'orbit_edit_file',
    description: 'Apply one exact, unique text replacement in this conversation’s isolated task checkout. Requires approval. Read the file first. An empty old_string creates a missing file only. Returns the real path and content hash; never overwrites a mismatched file.',
    inputSchema: { type: 'object', properties: { project, path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['project', 'path', 'old_string', 'new_string'] },
  },
  {
    name: 'orbit_terminal_start',
    description: 'Run an allowlisted command or project test runner in this conversation’s task checkout after approval. Returns a terminal id. Execution continues across turns and client reconnects; use orbit_terminal_read until it exits. A start is not a passing test. Does not launch another AI or change the model.',
    inputSchema: { type: 'object', properties: { project, command: { type: 'string' }, cwd: { type: 'string', description: 'Optional subdirectory within the task checkout.' } }, required: ['project', 'command'] },
  },
  {
    name: 'orbit_terminal_read',
    description: 'Read actual stdout, stderr and exit status of this conversation’s command. Omit terminal_id to recover owned handles after reconnect. Running means unfinished. Use returned offsets and wait_ms below the 30000ms dispatch budget to wait for output or exit. Lost terminals are unknown, never successful.',
    inputSchema: { type: 'object', properties: { project, terminal_id: { type: 'string' }, stdout_offset: { type: 'integer' }, stderr_offset: { type: 'integer' }, wait_ms: { type: 'integer', minimum: 0, maximum: APOLLO_TOOL_DISPATCH_TIMEOUT_MS } }, required: ['project'] },
  },
  {
    name: 'orbit_terminal_stop',
    description: 'Request termination of this conversation’s command after approval. Read its final exit status; a stop request alone does not prove exit.',
    inputSchema: { type: 'object', properties: { project, terminal_id: { type: 'string' } }, required: ['project', 'terminal_id'] },
  },
];
