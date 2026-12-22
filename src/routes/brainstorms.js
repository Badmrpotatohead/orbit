// Brainstorm mode routes (#8480 B1, #8483 B2).
//
//   /api/brainstorms…   the Agent Sessions front door: launch plan, drafts list
//                       (with the created projects), draft view, start, resume,
//                       discard and Finish. Localhost only.
//   /mcp-brainstorm     the brainstorm session's own MCP endpoint. It serves only
//                       orbit_brainstorm_save, orbit_brainstorm_get and
//                       orbit_brainstorm_commit, and only to a loopback caller
//                       presenting a launch credential.
//
// Nothing here creates a project, writes a project folder or adds Work board
// cards by itself. orbit_brainstorm_commit and Finish raise an approval card;
// only the user's approval runs the commit (src/brainstorm-commit.js), through
// the shared project creation and context write the MCP tools use.
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { getDb as getQueueDb } from '../queue.js';
import { loadConfig } from '../config.js';
import { orbitDir as defaultOrbitDir } from '../paths.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { BrainstormStore } from '../brainstorm-store.js';
import { BRAINSTORM_SESSION_HEADER, createBrainstormService } from '../brainstorm-launch.js';
import { createBrainstormToolCategory } from '../mcp-tools/brainstorm.js';
import { isLocalhost, isSocketLoopback } from '../utils/network.js';
import { deliverFirstMessage, getLiveSession } from '../agent-sessions/session-runtime.js';
import { structuredModeSupportFor } from '../agent-sessions/recorded-outcomes.js';
import { lastUsedPreferences } from '../agent-sessions/last-used.js';
import { endAgentSessionById, launchAgentSessionInternal } from './agent-sessions.js';
import { createBrainstormCommitter } from '../brainstorm-commit.js';
import { createOrbitProject } from '../project-create.js';
import { writeProjectContextFile } from '../project-context-write.js';
import { listPendingDestructiveOps, queueDestructiveOpApproval } from '../destructive-op-gate.js';
import { resolveCanonicalProjectsRoot } from '../config.js';

// The definitions the brainstorm endpoint lists: the same names and input schemas
// as the general MCP registry's entries in src/mcp-server.js, worded for the session.
export const BRAINSTORM_MCP_TOOLS = Object.freeze([
  {
    name: 'orbit_brainstorm_save',
    description: 'Replace this brainstorm draft\'s brief, starter cards and (optionally) proposed project name and ID. Always send the full brief and the full card list (cards: [] before you have any). Never creates a project, writes files or adds Work board cards.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      draftId: { type: 'string', description: 'The draft ID from your first message.' },
      brief: { type: 'string', description: 'The whole brief as markdown, at most 16 KB.' },
      project: { type: 'object', additionalProperties: false, description: 'The project name and ID the user confirmed. Optional until you are ready to commit.', properties: {
        name: { type: 'string', maxLength: 80 }, slug: { type: 'string', maxLength: 40, pattern: '^[a-z0-9-]+$', description: 'Lower-case letters, digits and hyphens.' } }, required: ['name', 'slug'] },
      cards: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false, properties: {
        title: { type: 'string', maxLength: 160 }, body: { type: 'string', description: 'At most 8 KB.' },
        kind: { type: 'string', enum: ['issue', 'tech_debt', 'deferred', 'idea'] } }, required: ['title', 'body', 'kind'] } },
    }, required: ['draftId', 'brief', 'cards'] },
  },
  {
    name: 'orbit_brainstorm_get',
    description: 'Read what is saved now for this brainstorm draft: its brief, cards and proposed project. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { draftId: { type: 'string' } }, required: ['draftId'] },
  },
  {
    name: 'orbit_brainstorm_commit',
    description: 'Ask the user to approve creating the project from this saved draft: the project, its context/brief.md and its starter cards. Raises one approval card on the Orbit dashboard and creates nothing until the user approves it. Call it again to get the result. Takes no other arguments.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { draftId: { type: 'string', description: 'The draft ID from your first message.' } }, required: ['draftId'] },
  },
]);

function header(req, name) {
  const value = req.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** One JSON-RPC message → response object, or null for a notification. */
async function answerMcpMessage(message, { category, credential }) {
  const id = message?.id;
  const isNotification = id === undefined || id === null;
  const reply = result => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const error = (code, text) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } });
  switch (message?.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      return reply({
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'orbit-brainstorm', version: '1' },
        instructions: 'Orbit brainstorm tools for this session\'s draft only.',
      });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: BRAINSTORM_MCP_TOOLS });
    case 'tools/call': {
      const name = message.params?.name;
      const output = await category.execute(name, message.params?.arguments || {}, { brainstormCredential: credential });
      if (!output) return error(-32602, `Unknown tool: ${name}`);
      return reply(output);
    }
    default:
      if (String(message?.method || '').startsWith('notifications/')) return null;
      return error(-32601, `Method not found: ${message?.method}`);
  }
}

export function mountBrainstormRoutes({
  app,
  requireLocalhost,
  getDb = getQueueDb,
  orbitDir = defaultOrbitDir,
  port = () => resolveOrbitPort(),
  launchSession = launchAgentSessionInternal,
  deliver = deliverFirstMessage,
  liveSession = getLiveSession,
  endSession = sessionId => endAgentSessionById(sessionId, 'brainstorm-discarded'),
  config = loadConfig,
  // The server's live config object, the same one orbit_create_project updates.
  liveConfig = null,
  approvals = { queue: queueDestructiveOpApproval, isPending: requestId => listPendingDestructiveOps().some(item => item.requestId === requestId) },
  createProject = options => createOrbitProject(options),
  writeBrief = options => writeProjectContextFile({ ...options, name: 'brief', toolName: 'orbit_brainstorm_commit' }),
  lastUsedAgentId = () => { try { return lastUsedPreferences().agentId || 'claude-code'; } catch { return 'claude-code'; } },
}) {
  const store = () => new BrainstormStore(getDb());
  let service = null;
  const brainstorms = () => {
    if (!service) {
      service = createBrainstormService({
        store: store(), orbitDir, loadConfig: config, port, launchSession, deliverFirstMessage: deliver,
        getLiveSession: liveSession, endSession,
        structuredSupported: runnerId => structuredModeSupportFor(runnerId).supported === true,
        lastUsedAgentId,
      });
    }
    return service;
  };
  const live = () => liveConfig || config();
  let commitEngine = null;
  const committer = () => {
    if (!commitEngine) {
      commitEngine = createBrainstormCommitter({
        store: store(),
        getConfig: live,
        projectsRoot: () => resolveCanonicalProjectsRoot(config()),
        projectRegistered: slug => Boolean(live().projects?.[slug] || config().projects?.[slug]),
        projectFor: slug => config().projects?.[slug] || null,
        createProject: ({ slug, name, projectPath, config: target }) => createProject({ slug, name, projectPath, config: target }),
        writeBrief: ({ projectSlug, project, content }) => writeBrief({ projectSlug, project, content }),
        approvals,
      });
    }
    return commitEngine;
  };
  const category = createBrainstormToolCategory({
    getDb,
    isSessionLive: sessionId => brainstorms().isLive(sessionId),
    reportedModelFor: sessionId => brainstorms().reportedModelFor(sessionId),
    committer: { request: (id, options) => committer().request(id, options) },
  });
  const send = (res, outcome) => res.status(outcome.status).json(outcome.body);
  const guard = handler => async (req, res) => {
    try { await handler(req, res); }
    catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  };

  app.get('/api/brainstorms/launch-plan', requireLocalhost, guard((_req, res) => res.json(brainstorms().plan())));
  const withPhase = draft => (draft ? { ...draft, commitPhase: committer().phase(draft.id) } : draft);
  app.get('/api/brainstorms', requireLocalhost, guard((_req, res) => res.json({ drafts: brainstorms().list().map(withPhase), created: brainstorms().created() })));
  app.post('/api/brainstorms', requireLocalhost, guard(async (req, res) => send(res, await brainstorms().start(req.body || {}))));
  app.get('/api/brainstorms/:id', requireLocalhost, guard((req, res) => {
    const draft = brainstorms().get(req.params.id);
    if (!draft) return res.status(404).json({ ok: false, error: 'Draft not found.' });
    return res.json({ draft: withPhase(draft) });
  }));
  app.post('/api/brainstorms/:id/resume', requireLocalhost, guard(async (req, res) => send(res, await brainstorms().resume(req.params.id, req.body || {}))));
  app.post('/api/brainstorms/:id/discard', requireLocalhost, guard(async (req, res) => send(res, await brainstorms().discard(req.params.id))));
  // #8483 — the draft view's Finish: a new approval card listing only the steps
  // still to run. Nothing runs until that card is approved.
  app.post('/api/brainstorms/:id/finish', requireLocalhost, guard(async (req, res) => {
    const outcome = await committer().request(req.params.id, { via: 'dashboard', source: { origin: 'local', clientName: 'Orbit dashboard (brainstorm Finish)' } });
    const ok = ['finish_waiting', 'waiting', 'committed'].includes(outcome.status);
    return res.status(ok ? 200 : outcome.status === 'not_found' ? 404 : 409).json({ ok, ...outcome });
  }));

  // The session's MCP endpoint. Loopback only and never through a tunnel: the
  // credential is minted per launch on this computer and is never accepted remotely.
  app.post('/mcp-brainstorm', guard(async (req, res) => {
    if (!isLocalhost(req) || !isSocketLoopback(req)) return res.status(403).json({ error: 'The brainstorm endpoint is available only on this computer.' });
    const credential = String(header(req, BRAINSTORM_SESSION_HEADER) || '').trim();
    if (!credential) return res.status(401).json({ error: 'A brainstorm session credential is required.' });
    const body = req.body;
    const messages = Array.isArray(body) ? body : [body];
    const answers = [];
    for (const message of messages) {
      const answer = await answerMcpMessage(message, { category, credential });
      if (answer) answers.push(answer);
    }
    if (!answers.length) return res.status(202).end();
    return res.json(Array.isArray(body) ? answers : answers[0]);
  }));
  // No server-initiated stream: a client that asks for one is told so.
  app.get('/mcp-brainstorm', (_req, res) => res.status(405).set('Allow', 'POST').end());
  app.delete('/mcp-brainstorm', (_req, res) => res.status(405).set('Allow', 'POST').end());

  return { brainstorms, category, committer };
}
