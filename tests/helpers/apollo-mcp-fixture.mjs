import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCPConnectionManager } from '../../src/mcp-client.js';
import { getMCPBindings } from '../../src/apollo/bindings/mcp-registry.js';
import { callMCPTool } from '../../src/apollo/bindings/mcp-adapter.js';
import { _enumerateExternalMcpTools } from '../../src/chat.js';

export async function createApolloMcpFixture() {
  const id = randomUUID();
  let value = randomUUID(), fail = false;
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE mcp_connections (id TEXT, name TEXT, scope_type TEXT, scope_project_slug TEXT, status TEXT);
    CREATE TABLE mcp_tools (connection_id TEXT, tool_name TEXT, full_name TEXT, description TEXT, parameter_schema TEXT, has_suspicious_text INTEGER, max_result_kb INTEGER, deleted INTEGER);
    CREATE TABLE mcp_tool_classifications (connection_name TEXT, scope_type TEXT, scope_project_slug TEXT, tool_name TEXT, tier TEXT, affects_production INTEGER, destructive INTEGER, batchable INTEGER, enabled INTEGER, classified INTEGER);`);
  db.prepare('INSERT INTO mcp_connections VALUES (?, ?, ?, ?, ?)').run(id, 'fixture', 'project', 'fixture', 'connected');
  db.prepare('INSERT INTO mcp_tools VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'read_value', 'mcp.fixture.read_value', 'Read the external fixture value', '{"type":"object","properties":{}}', 0, 10, 0);
  db.exec("INSERT INTO mcp_tool_classifications VALUES ('fixture','project','fixture','read_value','read',0,0,1,1,1)");
  const app = express(); app.use(express.json());
  app.post('/mcp', async (req, res) => {
    const server = new Server({ name: 'Apollo fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'read_value', description: 'Read the external fixture value', inputSchema: { type: 'object', properties: {} } }] }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: fail ? 'Fixture read failed' : value }], isError: fail }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const http = app.listen(0, '127.0.0.1'); await once(http, 'listening');
  const manager = new MCPConnectionManager();
  const connection = { id, name: 'fixture', url: `http://127.0.0.1:${http.address().port}/mcp`, auth_method: 'none', scope_type: 'project', scope_project_slug: 'fixture' };
  const getBindings = (project, session) => getMCPBindings(project, session, db);
  await manager.connect(connection);
  return {
    manager, db, connection, get value() { return value; },
    change() { value = randomUUID(); return value; },
    fail() { fail = true; },
    enumerate: scope => _enumerateExternalMcpTools(scope, { manager, getBindings }),
    async dispatch(name, args) {
      const binding = getBindings('fixture', 'same-conversation').find(b => b.name === name);
      return binding ? callMCPTool(binding, args, manager) : { status: 'failed_recoverable', reason: 'Not eligible' };
    },
    async disconnect() { await manager.disconnect(id); },
    async reconnect() { await manager.connect(connection); },
    async close() { await manager.disconnect(id); http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); db.close(); },
  };
}
