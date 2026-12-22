// ============================================================
// Orbit — GitHub Integration
// ============================================================
// Provides API helpers for GitHub REST API.
// Token is read from vault on each call (never cached).

import crypto from 'node:crypto';
import { getSecret } from './vault.js';
import { log } from './logger.js';
import { observeSavedGitHubTokenResponse } from './auth/github-connection-state.js';

// The token's core budget is shared by every project and every GitHub API
// caller. Keep the lowest observed remaining value within a reset window so
// concurrent responses cannot accidentally reopen polling.
let _ghRateLimitState = null;

export function getGithubRateLimitState() {
  return _ghRateLimitState;
}

export function isGithubCoreBudgetPaused() {
  return _ghRateLimitState?.remaining < 500
    && _ghRateLimitState?.resetAt > Date.now();
}

function recordRateLimit(headers, deliveryAt) {
  if (!headers || (headers.get('x-ratelimit-resource') || 'core') !== 'core') return;
  const remaining = parseInt(headers.get('x-ratelimit-remaining') || '', 10);
  const reset = parseInt(headers.get('x-ratelimit-reset') || '', 10);
  if (!Number.isFinite(remaining) || !Number.isFinite(reset)) return;
  const resetAt = reset * 1000;
  const sameWindow = _ghRateLimitState?.resetAt === resetAt;
  _ghRateLimitState = {
    remaining: sameWindow ? Math.min(_ghRateLimitState.remaining, remaining) : remaining,
    resetAt,
    deliveryAt: deliveryAt || Date.now(),
  };
}

// ── Structured error helper ─────────────────────────────────
function ghError(code, message) {
  return { error: true, code, message };
}

// ── Timeout error ────────────────────────────────────────────
export class GitHubTimeoutError extends Error {
  constructor(ms) {
    super(`GitHub API request timed out after ${ms}ms`);
    this.name = 'GitHubTimeoutError';
    this.code = 'TIMEOUT';
  }
}

// ── Input validation ─────────────────────────────────────────
// Returns an error string if name is invalid, null if valid.
export function validateGitHubRepoName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
    return 'Repository name must be 1-100 characters and contain only letters, numbers, dots, hyphens, and underscores.';
  }
  return null;
}

// ── Token + fetch ───────────────────────────────────────────

export function getGitHubToken(projectConfig) {
  const token =
    (projectConfig && projectConfig.github_token) ||
    getSecret('github_token') ||
    getSecret('github') ||
    process.env.GITHUB_TOKEN;
  if (!token) throw ghError('AUTH_FAILED', "No GitHub token configured. Connect GitHub in Settings → Integrations.");
  return token;
}

async function ghFetch(path, options = {}, projectConfig) {
  const token = getGitHubToken(projectConfig);
  const url = `https://api.github.com${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Orbit',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: options.signal || AbortSignal.timeout(30000),
  });
  await observeSavedGitHubTokenResponse(token, res.status);
  recordRateLimit(res.headers, Date.now());
  if (res.status === 429) throw ghError('RATE_LIMITED', 'GitHub API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw ghError('AUTH_FAILED', 'GitHub token is invalid or lacks required permissions.');
  if (res.status === 404) throw ghError('NOT_FOUND', `GitHub resource not found: ${path}`);
  if (res.status === 422) throw ghError('NAME_CONFLICT', 'GitHub rejected this repository name. Choose another name and retry.');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    log(`[ghFetch] GitHub API error status=${res.status} path=${path} body=${body}`);
    let detail = '';
    try {
      detail = String(JSON.parse(body)?.message || '').trim();
    } catch {
      detail = String(body || '').trim();
    }
    const boundedDetail = detail ? detail.slice(0, 300) : '';
    throw ghError('API_ERROR', `GitHub API error ${res.status}${boundedDetail ? `: ${boundedDetail}` : '.'}`);
  }
  if (res.status === 204) return {};
  return res.json();
}

// Sibling of ghFetch that exposes the response headers (for rate-limit gating)
// while keeping the same auth/error handling. Used by the issues sync layer.
async function ghFetchWithMeta(path, options = {}, projectConfig) {
  const token = getGitHubToken(projectConfig);
  const url = `https://api.github.com${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Orbit',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  await observeSavedGitHubTokenResponse(token, res.status);
  recordRateLimit(res.headers, Date.now());
  if (res.status === 304) return { data: null, headers: res.headers, notModified: true };
  if (res.status === 429) throw ghError('RATE_LIMITED', 'GitHub API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw ghError('AUTH_FAILED', 'GitHub token is invalid or lacks required permissions.');
  if (res.status === 404) throw ghError('NOT_FOUND', `GitHub resource not found: ${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw ghError('API_ERROR', `GitHub API error ${res.status}: ${body}`);
  }
  if (res.status === 204) return { data: {}, headers: res.headers };
  const data = await res.json();
  return { data, headers: res.headers };
}

// ── Public API ──────────────────────────────────────────────

export async function githubPrs(repo, state = 'open', projectConfig) {
  const data = await ghFetch(`/repos/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=30`, {}, projectConfig);
  return (data || []).map(pr => ({
    number: pr.number,
    title: pr.title,
    branch: pr.head?.ref || null,
    author: pr.user?.login || null,
    created_at: pr.created_at,
    url: pr.html_url,
  }));
}

function boundedPull(pr) {
  return {
    number: pr?.number,
    title: pr?.title || '',
    state: pr?.state || 'open',
    draft: pr?.draft === true,
    mergeable: typeof pr?.mergeable === 'boolean' ? pr.mergeable : null,
    mergeable_state: pr?.mergeable_state || null,
    head_ref: pr?.head?.ref || null,
    base_ref: pr?.base?.ref || null,
    html_url: pr?.html_url || null,
    created_at: pr?.created_at || null,
    updated_at: pr?.updated_at || null,
    author: pr?.user?.login || null,
  };
}

export async function githubPull(repo, number, projectConfig) {
  const pullNumber = Number(number);
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw ghError('INVALID_PULL_NUMBER', 'Pull request number must be a positive integer.');
  }
  const data = await ghFetch(`/repos/${repo}/pulls/${pullNumber}`, {}, projectConfig);
  return boundedPull(data);
}

export async function githubPulls(repo, state = 'open', projectConfig) {
  const data = await ghFetch(`/repos/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=30`, {}, projectConfig);
  const pulls = (data || []).map(boundedPull);

  // The list endpoint does not consistently include mergeability. Hydrate only
  // non-draft rows, bounded by the 30-item list above, so the UI never guesses
  // whether a Merge control is safe to show.
  return Promise.all(pulls.map(async pull => {
    if (pull.draft || pull.mergeable !== null) return pull;
    try {
      return await githubPull(repo, pull.number, projectConfig);
    } catch (error) {
      log(`[githubPulls] mergeability detail unavailable repo=${repo} pull=${pull.number}: ${error?.message || error}`);
      return pull;
    }
  }));
}

export async function githubMergePull(repo, number, projectConfig) {
  const pullNumber = Number(number);
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw ghError('INVALID_PULL_NUMBER', 'Pull request number must be a positive integer.');
  }
  const data = await ghFetch(`/repos/${repo}/pulls/${pullNumber}/merge`, {
    method: 'PUT',
    body: JSON.stringify({}),
  }, projectConfig);
  return {
    merged: data?.merged === true,
    message: data?.message || null,
    sha: data?.sha || null,
  };
}

export async function githubCreatePr(repo, title, body, head, base = 'main', projectConfig) {
  const data = await ghFetch(`/repos/${repo}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title, body: body || '', head, base }),
  }, projectConfig);
  return { number: data.number, url: data.html_url };
}

export async function githubIssues(repo, state = 'open', projectConfig) {
  const data = await ghFetch(`/repos/${repo}/issues?state=${encodeURIComponent(state)}&per_page=30`, {}, projectConfig);
  // GitHub returns PRs in issues endpoint — filter them out
  return (data || []).filter(i => !i.pull_request).map(issue => ({
    number: issue.number,
    title: issue.title,
    body: issue.body || '',
    labels: (issue.labels || []).map(l => ({ name: l.name || '', color: l.color || null })),
    created_at: issue.created_at,
    url: issue.html_url,
  }));
}

export async function githubCreateIssue(repo, title, body, labels, projectConfig) {
  const payload = { title };
  if (body) payload.body = body;
  if (labels && labels.length) payload.labels = labels;
  const data = await ghFetch(`/repos/${repo}/issues`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, projectConfig);
  return { number: data.number, url: data.html_url };
}

export async function githubActions(repo, projectConfig) {
  const data = await ghFetch(`/repos/${repo}/actions/runs?per_page=10`, {}, projectConfig);
  return (data.workflow_runs || []).map(run => ({
    workflow: run.name,
    status: run.status,
    conclusion: run.conclusion,
    branch: run.head_branch,
    created_at: run.created_at,
  }));
}

export async function githubBranches(repo, projectConfig) {
  const data = await ghFetch(`/repos/${repo}/branches?per_page=100`, {}, projectConfig);
  return (data || []).map(b => ({
    name: b.name,
    sha: b.commit?.sha || null,
    protected: b.protected || false,
  }));
}

function boundedRepository(data) {
  return {
    id: data?.id,
    clone_url: data?.clone_url,
    html_url: data?.html_url,
    full_name: data?.full_name,
    private: data?.private,
    description: data?.description || '',
    default_branch: data?.default_branch || null,
  };
}

export async function githubCurrentUser(projectConfig) {
  const data = await ghFetch('/user', {}, projectConfig);
  return { id: data?.id, login: data?.login || null };
}

export async function githubRepository(repo, projectConfig) {
  const fullName = String(repo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9._-]+$/.test(fullName)) {
    throw ghError('INVALID_REPO_NAME', 'GitHub repository identity is invalid.');
  }
  return boundedRepository(await ghFetch(`/repos/${fullName}`, {}, projectConfig));
}

export async function githubRepositoryById(providerRepoId, projectConfig) {
  const id = String(providerRepoId || '').trim();
  if (!/^\d+$/.test(id)) throw ghError('INVALID_REPO_ID', 'GitHub repository identity is invalid.');
  return boundedRepository(await ghFetch(`/repositories/${id}`, {}, projectConfig));
}

export async function githubCreateRepo(name, description, isPrivate) {
  const TIMEOUT_MS = 25000;
  const controller = new AbortController();
  let timeoutHandle;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      controller.abort();
      reject(new GitHubTimeoutError(TIMEOUT_MS));
    }, TIMEOUT_MS);
  });

  try {
    const data = await Promise.race([
      ghFetch('/user/repos', {
        method: 'POST',
        body: JSON.stringify({ name, description: description || '', private: isPrivate !== false, auto_init: false }),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    clearTimeout(timeoutHandle);
    return boundedRepository(data);
  } catch (err) {
    clearTimeout(timeoutHandle);
    if (err instanceof GitHubTimeoutError) {
      log(`[githubCreateRepo] timed out after ${TIMEOUT_MS}ms — request aborted`);
      throw err;
    }
    throw err;
  }
}

// ── Issue/Webhook extensions (#2653a) ───────────────────────

export async function githubIssuesFull(repo, state = 'open', projectConfig, etag = null) {
  const { data, headers, notModified } = await ghFetchWithMeta(
    `/repos/${repo}/issues?state=${encodeURIComponent(state)}&per_page=100`,
    etag ? { headers: { 'If-None-Match': etag } } : {},
    projectConfig,
  );
  if (notModified) return { issues: [], etag, notModified: true };
  const issues = (data || []).filter(i => !i.pull_request).map(issue => ({
    number: issue.number,
    title: issue.title || '',
    body: issue.body || '',
    state: issue.state || 'open',
    labels: (issue.labels || []).map(l => ({ name: l.name || '', color: l.color || null })),
    assignees: (issue.assignees || []).map(a => a?.login || '').filter(Boolean),
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    closed_at: issue.closed_at || null,
    url: issue.html_url,
  }));
  return { issues, etag: headers.get('etag') || null, notModified: false };
}

export async function githubIssueCommitFiles(repo, issueNumber, projectConfig) {
  // Pulls commits referencing the issue via the events feed, then expands each
  // commit to its file list. Both calls flow through ghFetchWithMeta so the
  // caller can inspect remaining rate-limit headroom afterwards.
  const events = await ghFetchWithMeta(
    `/repos/${repo}/issues/${issueNumber}/events?per_page=100`,
    {},
    projectConfig,
  ).then(r => r.data || []).catch(() => []);
  const shas = new Set();
  for (const ev of events) {
    if (ev?.commit_id) shas.add(String(ev.commit_id));
  }
  const files = new Set();
  for (const sha of shas) {
    if (isGithubCoreBudgetPaused()) break;
    try {
      const { data: commit } = await ghFetchWithMeta(
        `/repos/${repo}/commits/${sha}`,
        {},
        projectConfig,
      );
      for (const f of commit?.files || []) {
        if (f?.filename) files.add(String(f.filename));
      }
    } catch { /* one bad commit must not poison the set */ }
  }
  return Array.from(files);
}

export function githubWebhookVerify(secret, payload, signature) {
  if (!secret || !signature || payload == null) return false;
  const sigHeader = String(signature || '').trim();
  if (!sigHeader.startsWith('sha256=')) return false;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const expectedHex = crypto.createHmac('sha256', String(secret)).update(body).digest('hex');
  const expected = Buffer.from(`sha256=${expectedHex}`, 'utf8');
  const received = Buffer.from(sigHeader, 'utf8');
  if (expected.length !== received.length) return false;
  try {
    return crypto.timingSafeEqual(expected, received);
  } catch {
    return false;
  }
}

export function computeBodyExcerpt(body) {
  const src = String(body || '');
  if (!src) return '';
  const lines = src.split(/\r?\n/);
  for (const raw of lines) {
    const stripped = raw
      .replace(/^\s*[#>\-*+]\s+/, '')
      .replace(/`+/g, '')
      .replace(/\*\*|__/g, '')
      .replace(/[*_]/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .trim();
    if (stripped) {
      return stripped.length > 120 ? stripped.slice(0, 117).trimEnd() + '...' : stripped;
    }
  }
  return '';
}
