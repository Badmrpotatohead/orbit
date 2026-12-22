// A local 127.0.0.1 stand-in for an itsaplan instance. It is NOT itsaplan: it
// implements only the routes orbit-itsaplan calls, with the request/response shapes
// read from itsaplan's source (croffasia/itsaplan main @ 4b482bc96b25):
//   apps/api/src/modules/agents/runner/index.ts + runner/model.ts + runner/service.ts
//     POST /agent-runs/claim, /agent-runs/:runId/heartbeat, /agent-runs/:runId/result
//     (lease per claim, attempts counted at claim, attempt-matched heartbeat/result,
//      409 when the agent has an endpoint URL, re-delivery after an expired lease,
//      failure after the last attempt)
//   apps/api/src/modules/projects/index.ts   GET /projects, GET /projects/:projectKey
//   apps/api/src/modules/issues/index.ts     GET/PATCH /issues/:issueId,
//     POST /issues/:issueId/comments, GET /issues/:issueId/feed?filter=comments
// Authentication is the agent key in x-api-key (packages/runner/src/client.ts).
import { createServer } from 'node:http';

export async function startItsaplanStub({ leaseMs = 300000, maxAttempts = 3, now = Date.now } = {}) {
  const agents = new Map(); // key -> { id, username, userId, endpointUrl }
  const projects = [];
  const columns = new Map(); // projectId -> [{ id, projectId, name, stateType, ... }]
  const issues = new Map();
  const feed = new Map(); // issueId -> [items], newest last
  const runs = new Map();
  const requests = [];
  let nextId = 1000;
  const id = () => nextId++;

  function addProject({ key, name, teamRef = 'team', states }) {
    const project = { id: id(), teamId: 1, teamName: 'Team', teamRef, key, ref: `${teamRef}.${key}`, name, description: '',
      mcpEnabled: true, teamMcpEnabled: true };
    projects.push(project);
    columns.set(project.id, states.map((state, position) => ({ id: id(), projectId: project.id, name: state.name,
      stateType: state.stateType, color: '#888888', position, wipLimit: null, wipMode: 'soft', autoAssignUserId: null })));
    return { project, columns: columns.get(project.id) };
  }
  function addAgent({ key, username = 'orbit-bot', endpointUrl = null, members = [] }) {
    const agent = { id: id(), username, userId: `user-${username}`, endpointUrl, members: new Set(members) };
    agents.set(key, agent);
    return agent;
  }
  function addIssue({ project, title, description = '', columnId, sequence }) {
    const issue = { id: id(), projectId: project.id, sequenceNumber: sequence, identifier: `${project.key}-${sequence}`,
      typeId: null, initiative: null, cycle: null, assigneeUserId: null, delegateUserId: null, columnId, parentId: null,
      title, description, priority: null, estimatePoints: null, estimateMinutes: null, loggedMinutes: 0, startDate: null,
      dueDate: null, position: 0, createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
      archivedAt: null, statusSince: new Date(now()).toISOString(), shareToken: null, shareExtended: false, shareExpiresAt: null,
      labelIds: [], fieldValues: [] };
    issues.set(issue.id, issue); feed.set(issue.id, []);
    return issue;
  }
  function addComment(issueId, body, actor = 'reviewer') {
    const item = { id: id(), issueId, kind: 'comment', replyToId: null, actorUserId: `user-${actor}`, actorName: actor, body,
      action: null, payload: null, createdAt: new Date(now()).toISOString(), editedAt: null };
    feed.get(issueId).push(item);
    return item;
  }
  // Delegating an issue to an agent queues a run for it (issues/agent-runs.ts).
  function assign(agentKey, issue, { prompt, trigger = 'delegation' } = {}) {
    const agent = agents.get(agentKey);
    const run = { id: id(), agentId: agent.id, trigger, prompt: prompt ?? `${issue.identifier}: ${issue.title}\n\n${issue.description}`,
      systemPrompt: 'Project and agent instructions.', attempts: 0, traceEvents: false, issueId: issue.id,
      issueIdentifier: issue.identifier, status: 'pending', nextAttemptAt: 0, claims: [], result: null, resultAt: null };
    runs.set(run.id, run);
    return run;
  }
  function expireLeases() {
    for (const run of runs.values()) {
      if (run.status === 'leased' && run.nextAttemptAt <= now()) {
        run.status = run.attempts >= maxAttempts ? 'failed' : 'pending';
        if (run.status === 'failed') run.result = { status: 'failed', error: 'lease expired on the last attempt' };
      }
    }
  }

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const noContent = res => { res.writeHead(204); res.end(); };
  async function readBody(req) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw) return undefined;
    try { return JSON.parse(raw); } catch { return Symbol.for('invalid'); }
  }
  const projectByRef = ref => projects.find(p => p.ref === ref || p.key === ref);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readBody(req);
    requests.push({ method: req.method, path: url.pathname, query: url.search, headers: { ...req.headers }, body, at: now() });
    if (body === Symbol.for('invalid')) return json(res, 400, { error: 'Invalid JSON' });
    const agent = agents.get(req.headers['x-api-key']);
    if (!agent) return json(res, 401, { error: 'Unauthorized' });
    expireLeases();
    const parts = url.pathname.split('/').filter(Boolean);
    const member = projectId => agent.members.has(projectId);

    if (req.method === 'POST' && url.pathname === '/agent-runs/claim') {
      if (agent.endpointUrl) return json(res, 409, { error: 'This agent receives its work at its invocation URL' });
      const run = [...runs.values()].filter(r => r.agentId === agent.id && r.status === 'pending' && r.nextAttemptAt <= now())
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.id - b.id)[0];
      if (!run) return json(res, 200, { run: null });
      run.attempts++; run.status = 'leased'; run.nextAttemptAt = now() + leaseMs; run.claims.push(now());
      const { id: runId, trigger, prompt, systemPrompt, attempts, traceEvents, issueId, issueIdentifier } = run;
      return json(res, 200, { run: { id: runId, trigger, prompt, systemPrompt, attempts, traceEvents, issueId, issueIdentifier } });
    }
    if (req.method === 'POST' && parts[0] === 'agent-runs' && ['heartbeat', 'result'].includes(parts[2])) {
      const run = runs.get(Number(parts[1]));
      const attemptOk = body?.attempt === undefined || body.attempt === run?.attempts;
      if (!run || run.agentId !== agent.id || run.status !== 'leased' || !attemptOk) return json(res, 404, { error: 'Run not found' });
      if (parts[2] === 'heartbeat') { run.nextAttemptAt = now() + leaseMs; return noContent(res); }
      if (!['success', 'failed'].includes(body?.status)) return json(res, 422, { error: 'Invalid body' });
      run.status = body.status === 'success' ? 'done' : 'failed';
      run.result = { status: body.status, output: body.output ?? null, error: body.error ?? null, attempt: body.attempt ?? null };
      run.resultAt = now();
      return noContent(res);
    }
    if (req.method === 'GET' && url.pathname === '/projects') {
      return json(res, 200, projects.filter(p => member(p.id)).map(p => ({ ...p, role: 'member', via: 'direct', lastActivityAt: null })));
    }
    if (req.method === 'GET' && parts[0] === 'projects' && parts.length === 2) {
      const project = projectByRef(decodeURIComponent(parts[1]));
      if (!project || !member(project.id)) return json(res, 404, { error: 'Project not found' });
      return json(res, 200, { project, columns: columns.get(project.id), issueTypes: [], labels: [], labelGroups: [], assignees: [],
        customFields: [], issueTemplates: [], viewer: { role: 'member', teamRole: null, via: 'direct' }, permissions: {} });
    }
    if (parts[0] === 'issues' && parts.length >= 2) {
      const issue = issues.get(Number(parts[1]));
      if (!issue || !member(issue.projectId)) return json(res, 404, { error: 'Issue not found' });
      if (req.method === 'GET' && parts.length === 2) return json(res, 200, { ...issue, fields: [], links: [], watchers: [], parent: null, subtasks: [], checklists: [], development: [] });
      if (req.method === 'PATCH' && parts.length === 2) {
        if (body?.columnId !== undefined) {
          if (!columns.get(issue.projectId).some(c => c.id === body.columnId)) return json(res, 422, { error: 'Unknown column' });
          issue.columnId = body.columnId; issue.statusSince = new Date(now()).toISOString();
        }
        return json(res, 200, issue);
      }
      if (req.method === 'POST' && parts[2] === 'comments') {
        if (typeof body?.body !== 'string' || !body.body || body.body.length > 50000) return json(res, 422, { error: 'Invalid body' });
        return json(res, 201, addComment(issue.id, body.body, agent.username));
      }
      if (req.method === 'GET' && parts[2] === 'feed') {
        const limit = Math.min(100, Number(url.searchParams.get('limit')) || 25);
        const filter = url.searchParams.get('filter');
        const items = feed.get(issue.id).filter(item => !filter || filter === 'comments' && item.kind === 'comment').slice().reverse().slice(0, limit);
        return json(res, 200, { items, nextCursor: null });
      }
    }
    return json(res, 404, { error: 'Not found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, agents, projects, columns, issues, feed, runs, requests,
    addProject, addAgent, addIssue, addComment, assign, expireLeases,
    close: () => new Promise(resolve => server.close(resolve)) };
}
