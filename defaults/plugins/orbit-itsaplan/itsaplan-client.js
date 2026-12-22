'use strict';
// HTTP-only client for a self-hosted itsaplan instance (github.com/croffasia/itsaplan,
// AGPL-3.0). No itsaplan code is copied or bundled; Orbit only calls its public routes.
//
// Every route below was confirmed by reading itsaplan's source at
// croffasia/itsaplan main @ 4b482bc96b25 (2026-11-03). The file each one lives in is
// cited next to it. Routes are mounted at the API root (apps/api/src/app.ts).
//
// Authentication: the agent's API key in the `x-api-key` header, exactly as the
// official runner sends it (packages/runner/src/client.ts) and as
// docs/agent-endpoint.md documents for the run routes and the REST API.
// The runner routes resolve the agent from that key (apps/api/src/modules/agents/runner-auth.ts).
const DEFAULT_BASE_URL = 'http://localhost:3000';
const positive = value => Number.isSafeInteger(value) && value > 0;

class ItsaplanError extends Error {
  constructor(call, status = 0, retryAfterSec = 0) {
    // Never include remote text, URLs, request bodies or the API key in errors.
    super(`itsaplan ${call} failed${status ? ` (HTTP ${status})` : ''}.`);
    this.status = status;
    this.call = call;
    this.retryAfterSec = retryAfterSec;
  }
}

function normalizeBaseUrl(raw = DEFAULT_BASE_URL) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new Error('Enter a valid itsaplan address.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !!url.port;
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && local)) {
    // The key must never cross a network in clear text.
    throw new Error('Use HTTPS, or HTTP with a localhost port.');
  }
  return url.href.replace(/\/+$/, '');
}

const ROUTES = {
  // apps/api/src/modules/agents/runner/index.ts — POST /agent-runs/claim.
  // 200 ClaimResponse { run: RunnerRun | null } (runner/model.ts); 409 when the agent
  // has an invocation (endpoint) URL configured.
  claim: { method: 'POST', path: () => '/agent-runs/claim' },
  // runner/index.ts — POST /agent-runs/:runId/heartbeat, optional body { attempt } (heartbeatBody). 204.
  heartbeat: { method: 'POST', path: ({ runId }) => `/agent-runs/${runId}/heartbeat`, ids: ['runId'] },
  // runner/index.ts — POST /agent-runs/:runId/result, body { attempt?, status: 'success'|'failed',
  // output?, error? } (resultBody). 204; 404 when the run/attempt is no longer this lease.
  result: { method: 'POST', path: ({ runId }) => `/agent-runs/${runId}/result`, ids: ['runId'] },
  // apps/api/src/modules/projects/index.ts — GET /projects. ProjectListResponse (projects/model.ts):
  // id, key, ref ('<teamRef>.<key>', how {projectKey} routes name a project), name.
  projects: { method: 'GET', path: () => '/projects' },
  // projects/index.ts — GET /projects/:projectKey. ProjectBoardResponse { project, columns }.
  // Columns are the project's custom workflow states (columns/model.ts ColumnResponse:
  // id, name, stateType). This is how the plugin lists project states.
  project: { method: 'GET', path: ({ ref }) => `/projects/${encodeURIComponent(ref)}` },
  // apps/api/src/modules/issues/index.ts — GET /issues/:issueId. IssueResponse (issues/model.ts):
  // id, projectId, identifier, title, description, columnId.
  issue: { method: 'GET', path: ({ issueId }) => `/issues/${issueId}`, ids: ['issueId'] },
  // issues/index.ts — PATCH /issues/:issueId with updateIssueBody { columnId }: "Also handles
  // moving an issue between columns". This is how the plugin changes an issue's state.
  moveIssue: { method: 'PATCH', path: ({ issueId }) => `/issues/${issueId}`, ids: ['issueId'] },
  // issues/index.ts — POST /issues/:issueId/comments with createCommentBody { body }. 201 FeedItemResponse.
  comment: { method: 'POST', path: ({ issueId }) => `/issues/${issueId}/comments`, ids: ['issueId'] },
  // issues/index.ts — GET /issues/:issueId/feed with feedPageQuery filter=comments, newest first
  // by default. FeedPageResponse { items: FeedItemResponse[] (id, kind, body, createdAt) }.
  comments: { method: 'GET', path: ({ issueId }) => `/issues/${issueId}/feed?filter=comments&limit=10`, ids: ['issueId'] },
};

const string = (value, max = 50000) => typeof value === 'string' && value.length <= max;
const nullableString = (value, max) => value === null || value === undefined || string(value, max);

// Projections: only the fields Orbit uses ever leave this module.
const project = {
  run(value) {
    if (value === null) return null;
    if (!value || !positive(value.id) || !Number.isSafeInteger(value.attempts) || value.attempts < 0 ||
        !(value.issueId === null || value.issueId === undefined || positive(value.issueId)) ||
        !string(value.prompt, 200000) || !nullableString(value.issueIdentifier, 200) || !nullableString(value.trigger, 40)) {
      throw new Error('Invalid run.');
    }
    return { id: value.id, attempts: value.attempts, trigger: value.trigger || null, prompt: value.prompt,
      issueId: value.issueId ?? null, issueIdentifier: value.issueIdentifier ?? null };
  },
  claim(value) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'run')) throw new Error('Invalid claim.');
    return { run: project.run(value.run) };
  },
  projects(value) {
    if (!Array.isArray(value)) throw new Error('Invalid projects.');
    return value.filter(p => p && positive(p.id) && string(p.ref, 300) && p.ref && string(p.name, 300))
      .slice(0, 200).map(p => ({ id: p.id, ref: p.ref, key: string(p.key, 100) ? p.key : null, name: p.name }));
  },
  project(value) {
    if (!value?.project || !positive(value.project.id) || !Array.isArray(value.columns)) throw new Error('Invalid project.');
    return { id: value.project.id, ref: string(value.project.ref, 300) ? value.project.ref : null, name: String(value.project.name || ''),
      columns: value.columns.filter(c => c && positive(c.id) && string(c.name, 300))
        .map(c => ({ id: c.id, name: c.name, stateType: string(c.stateType, 40) ? c.stateType : null })) };
  },
  issue(value) {
    if (!value || !positive(value.id) || !positive(value.projectId) || !positive(value.columnId)) throw new Error('Invalid issue.');
    return { id: value.id, projectId: value.projectId, columnId: value.columnId,
      identifier: string(value.identifier, 200) ? value.identifier : null,
      title: string(value.title, 5000) ? value.title : '', description: string(value.description, 200000) ? value.description : '' };
  },
  comments(value) {
    if (!value || !Array.isArray(value.items)) throw new Error('Invalid feed.');
    return value.items.filter(item => item && positive(item.id) && string(item.body, 200000) && item.body)
      .map(item => ({ id: item.id, kind: string(item.kind, 40) ? item.kind : null, body: item.body,
        createdAt: string(item.createdAt, 60) ? item.createdAt : null }));
  },
};

function createClient({ baseUrl, getKey, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const base = normalizeBaseUrl(baseUrl);
  async function call(name, params = {}) {
    if (!Object.hasOwn(ROUTES, name)) throw new ItsaplanError('unknown call');
    const route = ROUTES[name];
    for (const id of route.ids || []) if (!positive(params[id])) throw new ItsaplanError(name, 400);
    if (name === 'project' && !(typeof params.ref === 'string' && params.ref && params.ref.length <= 300)) throw new ItsaplanError(name, 400);
    const key = getKey();
    if (typeof key !== 'string' || !key) throw new ItsaplanError(name, 401);
    const headers = { 'x-api-key': key, Accept: 'application/json' };
    const json = params.body === undefined ? undefined : JSON.stringify(params.body);
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    if (json && Buffer.byteLength(json, 'utf8') > 60000) throw new ItsaplanError(name, 400);
    let response;
    try {
      response = await fetchImpl(base + route.path(params), { method: route.method, headers, body: json,
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new ItsaplanError(name); }
    let result = null;
    if (response.status !== 204) { try { result = await response.json(); } catch { result = null; } }
    if (!response.ok) {
      const retry = Number(response.headers.get('Retry-After')) || 0;
      throw new ItsaplanError(name, response.status, Number.isFinite(retry) ? Math.max(0, retry) : 0);
    }
    // Run routes answer 204; an instance may answer { canceled: true } to stop the work.
    if (['heartbeat', 'result'].includes(name)) return { ok: true, canceled: result?.canceled === true };
    if (['moveIssue', 'comment'].includes(name)) return { ok: true };
    try { return project[name](result); } catch { throw new ItsaplanError(name); }
  }
  return { call, base };
}

module.exports = { DEFAULT_BASE_URL, ROUTES, ItsaplanError, normalizeBaseUrl, createClient };
