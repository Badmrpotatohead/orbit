import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { mountChatRoutes } from '../../src/chat.js';
import { createToolExecutor, ORBIT_TOOL_DEFS } from '../../src/tools.js';
import { createApolloAgentExecutor } from '../../src/apollo/agent-tools.js';
import { createApolloWorkspaceResolver } from '../../src/apollo/workspace.js';
import { createMcpWorkingSessionRegistry } from '../../src/mcp-working-session.js';
import { provisionSessionWorktree } from '../../src/session-worktree-isolation.js';
import { registerManagedWorktreeLocation } from '../../src/managed-worktree-locations.js';
import { classifyApolloAction, resolveApolloToolCall } from '../../src/apollo/action-gate.js';
import { createApolloGateStore } from '../../src/apollo/action-gate-store.js';

// The provider is the only optional scripted dependency. Files, Git worktrees,
// child commands, the approval store, HTTP/SSE and the chat loop really execute.
export async function createApolloHarness({ callProvider, getSecret = () => 'fixture-key', mount = mountChatRoutes, external = async () => [], dispatchExternal = null, readDispatch = null, projects = null, context = 'Inspect real evidence. Do the requested task.', usage = () => {}, spendGate = null } = {}) {
  const scratch = resolve('.orbit/tmp'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'apollo-7995-'));
  const canonical = join(root, 'repo'); mkdirSync(canonical);
  writeFileSync(join(canonical, 'answer.cjs'), 'module.exports = (a, b) => a - b;\n');
  writeFileSync(join(canonical, 'verify.cjs'), "const assert = require('node:assert/strict'); assert.equal(require('./answer.cjs')(2, 3), 5); console.log('addition verified');\n");
  const git = args => execFileSync('git', args, { cwd: canonical, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'master']); git(['add', '--', 'answer.cjs', 'verify.cjs']);
  const tree = git(['write-tree']).trim();
  const commit = git(['-c', 'user.name=Apollo fixture', '-c', 'user.email=fixture@invalid', 'commit-tree', tree, '-m', 'fixture']).trim();
  git(['update-ref', 'HEAD', commit]);
  const managedBase = mkdtempSync(join(tmpdir(), 'orbit-apollo-worktrees-'));
  registerManagedWorktreeLocation(canonical, { projectId: 'apollo-7995-fixture', externalRoot: managedBase });
  const config = { settings: { port: 0 }, projects: projects || { fixture: { name: 'Fixture', path: canonical }, unrelated: { name: 'Unrelated', path: canonical } } };
  const storePath = join(root, 'sessions.json');
  const workspace = createApolloWorkspaceResolver({ registry: createMcpWorkingSessionRegistry({ storePath }), projects: () => config.projects, getNode: () => ({ nodeId: 'fixture-node' }), provision: options => provisionSessionWorktree({ ...options, linkDependencies: async () => ({ linked: false }) }) });
  const nativeExecutor = scoped => createToolExecutor(scoped);
  const execute = createApolloAgentExecutor({ getConfig: () => config, resolveWorkspace: workspace, nativeExecutor });
  const gate = createApolloGateStore({ store: new Map(), newApprovalId: () => `apollo:${randomUUID()}` });
  const calls = [];
  const app = express(); app.use(express.json({ limit: '10mb' }));
  app.post('/api/apollo/tool-call', async (req, res) => {
    try {
      const { name, args } = resolveApolloToolCall(req.body.name, req.body.args);
      calls.push({ name, args, project: req.body.project, conversationId: req.body.conversationId });
      if (name.startsWith('mcp.') && dispatchExternal) return res.json({ result: await dispatchExternal(name, args) });
      const classification = classifyApolloAction(name, args, { knownToolNames: new Set(ORBIT_TOOL_DEFS.map(def => def.name)) });
      if (classification.decision === 'reject') return res.json({ error: classification.reason });
      if (classification.decision === 'gate') {
        const approvalId = gate.stage({ binding: 'nativeToolCall', params: { name, args }, meta: { conversationId: req.body.conversationId }, projectSlug: args.project || req.body.project });
        return res.json({ result: { confirmation_required: true, approvalId, confirmationCard: { title: name } } });
      }
      const readResult = readDispatch ? await readDispatch(name, args) : undefined;
      res.json({ result: readResult === undefined ? await execute({ name, args, conversationId: req.body.conversationId, project: req.body.project }) : readResult });
    } catch (error) { res.json({ error: error.message }); }
  });
  const requests = [];
  mount(app, {
    config, getSecret, spendGate, apolloToolBase: () => base,
    resolveApolloChatModel: () => 'gpt-6-luna',
    enumerateExternalMcpTools: external,
    callOpenAiSivants: async (model, body, options) => {
      requests.push(body);
      const response = await callProvider(model, body, options);
      // The covered transport returns provider-owned continuation with tool calls.
      // Keep scripted responses equivalent to that wire contract.
      return { continuation: { provider: 'openai', model }, ...response };
    },
    _recordApiUsage: usage,
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.settings.port = server.address().port;
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, root, canonical, config, calls, requests, execute, workspace, gate, storePath,
    async turn(messages, { project = 'fixture', conversationId = 'same-conversation' } = {}) {
      const started = performance.now();
      const response = await fetch(`${base}/api/apollo/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ _apollo: true, conversationId, project, systemOverride: context, messages }) });
      const raw = await response.text();
      const events = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      return { events, text: events.filter(e => e.type === 'chunk').map(e => e.text).join(''), elapsedMs: Math.round(performance.now() - started), terminal: events.find(e => e.type === 'done' || e.type === 'error') };
    },
    async approve(id) {
      const pending = gate.take(id);
      if (!pending) return { error: 'approval_not_pending' };
      return execute({ ...pending.params, conversationId: pending.meta.conversationId, project: pending.projectSlug, approved: true });
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      rmSync(managedBase, { recursive: true, force: true });
    },
  };
}

export const user = text => ({ role: 'user', parts: [{ text }] });
export const modelResponse = parts => ({ candidates: [{ content: { role: 'model', parts } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
