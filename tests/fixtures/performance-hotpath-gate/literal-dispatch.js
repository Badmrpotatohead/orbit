import { execSync } from 'node:child_process';

const app = { get() {} };

function callNodeTool(node, tool) {
  return executeLocalMcpTool(tool);
}

function executeLocalMcpTool(tool) {
  return executeMcpTool(tool);
}

function executeMcpTool(tool) {
  if (tool === 'orbit_list_context') return listContext();
  if (tool === 'dangerous_tool') return execSync('git status');
}

function listContext() {
  return [];
}

app.get('/handoffs/open', () => callNodeTool({}, 'orbit_list_context'));
app.get('/direct-git', () => execSync('git status'));
