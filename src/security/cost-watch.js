import { getSecretAsync, getSecretRecord } from '../vault.js';
import { observeSavedGitHubTokenResponse } from '../auth/github-connection-state.js';

const DAY = 24 * 60 * 60 * 1000;
const PROVIDERS = Object.freeze(['vercel', 'neon', 'github']);
const RESULT_STATES = new Set(['checked', 'unavailable', 'error', 'gap']);
const SEVERITY_RANK = Object.freeze({ important: 1, urgent: 2 });

function iso(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanText(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : fallback;
}

function providerLabel(provider) {
  return provider === 'github' ? 'GitHub Actions' : provider === 'neon' ? 'Neon' : 'Vercel';
}

function unavailable(provider, project, checkedAt, reason) {
  return { provider, project, status: 'unavailable', checkedAt, stale: false, reason, findings: [] };
}

function failed(provider, project, checkedAt, status, reason) {
  return { provider, project, status, checkedAt, stale: false, reason, findings: [] };
}

function responseStatus(status) {
  if (status === 401 || status === 403) return 'unavailable';
  if (status === 429 || status >= 500) return 'error';
  return 'gap';
}

async function requestJson(url, token, { fetchImpl = fetch, headers = {}, signal } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...headers },
      signal: signal || AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return { ok: false, status: 'error', reason: error?.name === 'TimeoutError' ? 'The provider request timed out.' : 'The provider could not be reached.' };
  }
  if (String(url).startsWith('https://api.github.com/')) {
    await observeSavedGitHubTokenResponse(token, response?.status);
  }
  if (!response?.ok) {
    const code = Number(response?.status || 0);
    const rateLimited = code === 429 || response?.headers?.get?.('retry-after') || response?.headers?.get?.('x-ratelimit-remaining') === '0';
    const status = rateLimited ? 'error' : responseStatus(code);
    const reason = status === 'unavailable'
      ? 'The connected account does not expose this activity, or its credential is no longer authorized.'
      : status === 'error' ? 'The provider could not complete the activity check.' : 'The provider returned an unexpected response.';
    return { ok: false, status, reason };
  }
  try {
    const body = await response.json();
    if (!body || typeof body !== 'object') return { ok: false, status: 'gap', reason: 'The provider returned a malformed response.' };
    return { ok: true, body, headers: response.headers };
  } catch {
    return { ok: false, status: 'gap', reason: 'The provider returned a malformed response.' };
  }
}

async function vaultCredential(names, projectConfig = {}) {
  for (const key of names) {
    if (typeof projectConfig[key] === 'string' && projectConfig[key]) return projectConfig[key];
  }
  for (const key of names) {
    try {
      const value = await getSecretAsync(key);
      if (value) return value;
    } catch { /* An unavailable Vault is represented as an unavailable provider. */ }
  }
  return null;
}

function credentialRecordLabel(names, fallback) {
  for (const name of names) {
    try {
      const record = getSecretRecord(name);
      if (record?.label) return cleanText(record.label, fallback);
    } catch { /* Labels are optional presentation data. */ }
  }
  return fallback;
}

export function costWatchCredentialLabels(projectConfig = {}) {
  return {
    vercel: 'Vercel token from Vault',
    neon: 'Neon API key from Vault',
    github: `GitHub account ${credentialRecordLabel(['github_token', 'github', 'GITHUB_TOKEN'], cleanText(projectConfig.github_account_label, 'from Settings'))}`,
  };
}

export function normalizeCostWatchSettings(value = {}) {
  const settings = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const providers = settings.providers && typeof settings.providers === 'object' ? settings.providers : {};
  const policies = settings.neonEndpointPolicies && typeof settings.neonEndpointPolicies === 'object' && !Array.isArray(settings.neonEndpointPolicies)
    ? Object.fromEntries(Object.entries(settings.neonEndpointPolicies).filter(([key, item]) => key && (item === true || item === false || item === null)).map(([key, item]) => [key.slice(0, 200), item])) : {};
  return {
    providers: Object.fromEntries(PROVIDERS.map(provider => [provider, { enabled: providers[provider]?.enabled === true }])),
    neonEndpointPolicies: policies,
  };
}

export function analyzeVercelDeployments(deployments, { project, now = new Date().toISOString() } = {}) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs) || !Array.isArray(deployments)) return { status: 'gap', findings: [], reason: 'Vercel returned a malformed deployment list.' };
  const parsed = [];
  for (const deployment of deployments) {
    const createdAt = number(deployment?.createdAt ?? deployment?.created);
    if (createdAt == null) return { status: 'gap', findings: [], reason: 'Vercel returned a deployment without its creation time.' };
    parsed.push({ ...deployment, createdAt });
  }
  const current = parsed.filter(item => item.createdAt >= nowMs - DAY && item.createdAt < nowMs);
  const baseline = parsed.filter(item => item.createdAt >= nowMs - (8 * DAY) && item.createdAt < nowMs - DAY);
  const average = baseline.length / 7;
  const nearZero = average < 1;
  const urgent = current.length >= 200 || current.length >= 50 && (nearZero || current.length >= 5 * average);
  const important = current.length >= 10 && (nearZero || current.length >= 3 * average);
  if (!urgent && !important) return { status: 'checked', findings: [] };
  const branches = [...new Set(current.map(item => item.meta?.githubCommitRef ?? item.meta?.gitlabCommitRef ?? item.meta?.bitbucketCommitRef).filter(Boolean))].slice(0, 20);
  const commits = [...new Set(current.map(item => item.meta?.githubCommitSha ?? item.meta?.gitlabCommitSha ?? item.meta?.bitbucketCommitSha).filter(Boolean))].slice(0, 20);
  const averageText = Number.isInteger(average) ? String(average) : average.toFixed(1).replace(/\.0$/, '');
  return { status: 'checked', findings: [{
    fingerprint: `vercel:activity:${project}`,
    severity: urgent ? 'urgent' : 'important',
    summary: `Vercel activity is much higher than usual · ${current.length} deployments in the last 24 hours. Previous 7-day average: ${averageText}/day.`,
    details: { deployments24h: current.length, baselineDeployments: baseline.length, baselineDailyAverage: average, ...(branches.length ? { branches } : {}), ...(commits.length ? { commits } : {}) },
  }] };
}

async function listVercelDeployments({ projectId, token, oldest, fetchImpl, signal }) {
  const deployments = [];
  const seen = new Set();
  let until = null;
  for (let page = 0; page < 50; page += 1) {
    const query = new URLSearchParams({ projectId, limit: '100', since: String(oldest) });
    if (until != null) query.set('until', String(until));
    const response = await requestJson(`https://api.vercel.com/v6/deployments?${query}`, token, { fetchImpl, signal });
    if (!response.ok) return response;
    if (!Array.isArray(response.body.deployments)) return { ok: false, status: 'gap', reason: 'Vercel returned a malformed deployment list.' };
    for (const deployment of response.body.deployments) {
      const key = String(deployment?.uid || `${deployment?.createdAt ?? deployment?.created}:${deployment?.url || ''}`);
      if (!seen.has(key)) { seen.add(key); deployments.push(deployment); }
    }
    const next = number(response.body.pagination?.next);
    if (next == null || response.body.deployments.length === 0 || next >= Number(until ?? Infinity)) break;
    until = next;
  }
  return { ok: true, deployments };
}

export async function checkVercelCostActivity({ project, projectConfig = {}, now = new Date().toISOString(), fetchImpl = fetch, signal, credential } = {}) {
  const checkedAt = new Date(now).toISOString();
  const projectId = cleanText(projectConfig.vercelProjectId || projectConfig.vercel_project_id || projectConfig.services?.vercel?.project_id);
  if (!projectId) return unavailable('vercel', project, checkedAt, 'No Vercel project is linked to this Orbit project.');
  const token = credential || await vaultCredential(['vercel', 'VERCEL_TOKEN', 'VERCEL_API_KEY', 'vercel_token', 'vercel_api_key'], projectConfig);
  if (!token) return unavailable('vercel', project, checkedAt, 'Vercel token from Vault is not available.');
  const listed = await listVercelDeployments({ projectId, token, oldest: Date.parse(checkedAt) - (8 * DAY), fetchImpl, signal });
  if (!listed.ok) return failed('vercel', project, checkedAt, listed.status, listed.reason);
  return { provider: 'vercel', project, checkedAt, stale: false, ...analyzeVercelDeployments(listed.deployments, { project, now: checkedAt }) };
}

function defaultNeonPolicy(branchName) {
  const name = cleanText(branchName).toLowerCase();
  if (!name || /^(prod|production|main|master)(?:[-_]|$)/.test(name)) return null;
  return true;
}

function endpointActiveHours(endpoint, nowMs) {
  const direct = number(endpoint.active_hours ?? endpoint.activeHours);
  if (direct != null) return direct;
  const seconds = number(endpoint.active_time_seconds ?? endpoint.activeTimeSeconds);
  if (seconds != null) return seconds / 3600;
  const since = iso(endpoint.active_since ?? endpoint.activeSince ?? endpoint.state_changed_at);
  return since ? Math.max(0, nowMs - Date.parse(since)) / 3_600_000 : null;
}

export function analyzeNeonEndpoints({ project, endpoints, branches = [], endpointPolicies = {}, now = new Date().toISOString() } = {}) {
  if (!Array.isArray(endpoints) || !Array.isArray(branches)) return { status: 'gap', findings: [], reason: 'Neon returned a malformed endpoint list.' };
  const branchById = new Map(branches.map(branch => [branch.id, branch]));
  const findings = [];
  const resources = [];
  let missingSuspendField = false;
  for (const endpoint of endpoints) {
    const endpointId = cleanText(endpoint?.id);
    if (!endpointId) return { status: 'gap', findings: [], reason: 'Neon returned an endpoint without an id.' };
    const branch = branchById.get(endpoint.branch_id) || {};
    const branchName = cleanText(branch.name || endpoint.branch_slug, 'Unnamed branch');
    const configured = Object.hasOwn(endpointPolicies, endpointId) ? endpointPolicies[endpointId] : defaultNeonPolicy(branchName);
    const shouldSuspend = configured === true;
    const suspendSeconds = number(endpoint.suspend_timeout_seconds);
    if (suspendSeconds == null) missingSuspendField = true;
    const activeHours = endpoint.current_state === 'active' ? endpointActiveHours(endpoint, Date.parse(now)) : null;
    resources.push({ endpointId, branchName, shouldAutoSuspend: configured, suspendTimeoutSeconds: suspendSeconds, ...(activeHours == null ? {} : { activeHours }) });
    if (!shouldSuspend) continue;
    if (suspendSeconds === 0) findings.push({
      fingerprint: `neon:configuration:${endpointId}`,
      severity: 'important',
      summary: `Neon auto-suspend is off · ${branchName} endpoint ${endpointId} is expected to auto-suspend.`,
      details: { endpointId, branchName, kind: 'configuration' },
    });
    if (endpoint.current_state === 'active' && activeHours != null && activeHours >= 48) findings.push({
      fingerprint: `neon:activity:${endpointId}`,
      severity: activeHours >= 168 ? 'urgent' : 'important',
      summary: `Neon endpoint has stayed active · ${branchName} endpoint has been active for ${Math.floor(activeHours)} hours without suspending.`,
      details: { endpointId, branchName, kind: 'activity', activeHours },
    });
  }
  return missingSuspendField
    ? { status: 'gap', findings, resources, reason: 'Neon omitted auto-suspend settings for one or more endpoints.' }
    : { status: 'checked', findings, resources };
}

function matchProviderProject(projects, project, projectConfig) {
  const explicit = cleanText(projectConfig.neonProjectId || projectConfig.neon_project_id || projectConfig.services?.neon?.project_id);
  if (explicit) return projects.find(item => item?.id === explicit) || { id: explicit, name: project };
  const normalized = String(project).toLowerCase().replace(/[^a-z0-9]/g, '');
  const matches = projects.filter(item => String(item?.name || '').toLowerCase().replace(/[^a-z0-9]/g, '') === normalized);
  return matches.length === 1 ? matches[0] : null;
}

export async function checkNeonCostActivity({ project, projectConfig = {}, settings = {}, now = new Date().toISOString(), fetchImpl = fetch, signal, credential } = {}) {
  const checkedAt = new Date(now).toISOString();
  const token = credential || await vaultCredential(['neon_api_key', 'NEON_API_KEY'], projectConfig);
  if (!token) return unavailable('neon', project, checkedAt, 'Neon API key from Vault is not available.');
  const projectsResult = await requestJson('https://console.neon.tech/api/v2/projects?limit=100', token, { fetchImpl, signal });
  if (!projectsResult.ok) return failed('neon', project, checkedAt, projectsResult.status, projectsResult.status === 'unavailable' ? "The connected account doesn't expose usage details on this plan." : projectsResult.reason);
  if (!Array.isArray(projectsResult.body.projects)) return failed('neon', project, checkedAt, 'gap', 'Neon returned a malformed project list.');
  const linked = matchProviderProject(projectsResult.body.projects, project, projectConfig);
  if (!linked?.id) return unavailable('neon', project, checkedAt, 'No Neon project is linked to this Orbit project.');
  const [branchesResult, endpointsResult] = await Promise.all([
    requestJson(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(linked.id)}/branches?limit=100`, token, { fetchImpl, signal }),
    requestJson(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(linked.id)}/endpoints`, token, { fetchImpl, signal }),
  ]);
  const failure = [branchesResult, endpointsResult].find(item => !item.ok);
  if (failure) return failed('neon', project, checkedAt, failure.status, failure.status === 'unavailable' ? "The connected account doesn't expose usage details on this plan." : failure.reason);
  const analyzed = analyzeNeonEndpoints({ project, branches: branchesResult.body.branches, endpoints: endpointsResult.body.endpoints, endpointPolicies: settings.neonEndpointPolicies, now: checkedAt });
  return { provider: 'neon', project, checkedAt, stale: false, ...analyzed };
}

function githubRepo(projectConfig = {}) {
  const explicit = cleanText(projectConfig.github_repo || projectConfig.githubRepo || projectConfig.gitPublish?.repo || projectConfig.git?.primaryRemote);
  const combined = projectConfig.github_repo_owner && projectConfig.github_repo_name ? `${projectConfig.github_repo_owner}/${projectConfig.github_repo_name}` : explicit;
  const match = String(combined || '').match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?$/i) || String(combined || '').match(/^([^/\s]+)\/([^/\s]+)$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

export function analyzeGitHubRuns(runs, { project, repo, policy = 'automatic', now = new Date().toISOString() } = {}) {
  if (!Array.isArray(runs)) return { status: 'gap', findings: [], reason: 'GitHub returned a malformed workflow-run list.' };
  const nowMs = Date.parse(now);
  const parsed = [];
  for (const run of runs) {
    const createdAt = iso(run?.created_at);
    if (!createdAt || (!run?.workflow_id && !run?.name)) return { status: 'gap', findings: [], reason: 'GitHub returned a workflow run without the fields needed for this check.' };
    parsed.push({ ...run, createdMs: Date.parse(createdAt) });
  }
  const current = parsed.filter(item => item.createdMs >= nowMs - DAY && item.createdMs < nowMs);
  const baseline = parsed.filter(item => item.createdMs >= nowMs - (8 * DAY) && item.createdMs < nowMs - DAY);
  const findings = [];
  const automatic = current.filter(item => !['workflow_dispatch', 'repository_dispatch'].includes(item.event));
  if (policy === 'manual-only' && automatic.length) findings.push({
    fingerprint: `github:policy:${repo}`,
    severity: 'important',
    summary: `GitHub Actions ran automatically · ${automatic.length} run${automatic.length === 1 ? '' : 's'} in the last 24 hours while this project is manual-only.`,
    details: { kind: 'policy', repository: repo, events: [...new Set(automatic.map(item => item.event).filter(Boolean))] },
  });
  if (current.length >= 200) findings.push({
    fingerprint: `github:activity:${repo}`,
    severity: 'urgent',
    summary: `GitHub Actions activity is very high · ${current.length} runs in the last 24 hours.`,
    details: { kind: 'repository-activity', repository: repo, runs24h: current.length },
  });
  const workflowIds = new Set([...current, ...baseline].map(item => String(item.workflow_id || item.name)));
  for (const workflowId of workflowIds) {
    const recent = current.filter(item => String(item.workflow_id || item.name) === workflowId);
    const prior = baseline.filter(item => String(item.workflow_id || item.name) === workflowId);
    const average = prior.length / 7;
    if (recent.length < 20 || average > 0 && recent.length < 5 * average) continue;
    const name = cleanText(recent[0]?.name || prior[0]?.name, `Workflow ${workflowId}`);
    const averageText = Number.isInteger(average) ? String(average) : average.toFixed(1).replace(/\.0$/, '');
    findings.push({
      fingerprint: `github:workflow:${repo}:${workflowId}`,
      severity: 'important',
      summary: `GitHub Actions workflow activity is much higher than usual · ${name} ran ${recent.length} times in the last 24 hours. Previous 7-day average: ${averageText}/day.`,
      details: { kind: 'workflow-activity', repository: repo, workflowId, workflow: name, runs24h: recent.length, baselineRuns: prior.length, baselineDailyAverage: average },
    });
  }
  return { status: 'checked', findings };
}

async function listGitHubRuns({ repo, token, oldest, fetchImpl, signal }) {
  const runs = [];
  for (let page = 1; page <= 20; page += 1) {
    const query = new URLSearchParams({ per_page: '100', page: String(page), created: `>=${new Date(oldest).toISOString()}` });
    const response = await requestJson(`https://api.github.com/repos/${repo}/actions/runs?${query}`, token, { fetchImpl, signal, headers: { 'User-Agent': 'Orbit', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!response.ok) return response;
    if (!Array.isArray(response.body.workflow_runs)) return { ok: false, status: 'gap', reason: 'GitHub returned a malformed workflow-run list.' };
    runs.push(...response.body.workflow_runs);
    if (response.body.workflow_runs.length < 100) break;
  }
  return { ok: true, runs };
}

export async function checkGitHubCostActivity({ project, projectConfig = {}, policy = 'automatic', now = new Date().toISOString(), fetchImpl = fetch, signal, credential } = {}) {
  const checkedAt = new Date(now).toISOString();
  const repo = githubRepo(projectConfig);
  if (!repo) return unavailable('github', project, checkedAt, 'No GitHub repository is linked to this Orbit project.');
  const token = credential || await vaultCredential(['github_token', 'github', 'GITHUB_TOKEN'], projectConfig);
  if (!token) return unavailable('github', project, checkedAt, 'GitHub account from Settings is not available.');
  const listed = await listGitHubRuns({ repo, token, oldest: Date.parse(checkedAt) - (8 * DAY), fetchImpl, signal });
  if (!listed.ok) return failed('github', project, checkedAt, listed.status, listed.reason);
  return { provider: 'github', project, checkedAt, stale: false, ...analyzeGitHubRuns(listed.runs, { project, repo, policy, now: checkedAt }) };
}

export async function checkCostWatchProvider({ provider, ...options } = {}) {
  if (provider === 'vercel') return checkVercelCostActivity(options);
  if (provider === 'neon') return checkNeonCostActivity(options);
  if (provider === 'github') return checkGitHubCostActivity(options);
  throw new Error('unknown cost-watch provider');
}

export function createCostWatchPersistence(db, { now = () => new Date().toISOString(), recordNotification = () => {} } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS security_cost_watch_results (
      project_id TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL,
      checked_at TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0, reason TEXT,
      resources_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (project_id, provider)
    );
    CREATE TABLE IF NOT EXISTS security_cost_watch_findings (
      project_id TEXT NOT NULL, provider TEXT NOT NULL, fingerprint TEXT NOT NULL,
      severity TEXT NOT NULL, summary TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'active', stale INTEGER NOT NULL DEFAULT 0,
      recurrence_count INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL,
      last_confirmed_at TEXT NOT NULL, resolved_at TEXT, PRIMARY KEY (project_id, provider, fingerprint)
    );
  `);
  const parse = (value, fallback) => { try { return JSON.parse(value); } catch { return fallback; } };
  const notify = ({ project, provider, fingerprint, recurrence, event, type = 'warning', message }) => recordNotification({
    key: `cost-watch:${project}:${provider}:${fingerprint}:${recurrence}:${event}`, type, message, project,
  });
  function reconcileCostWatchResult(input = {}) {
    const provider = cleanText(input.provider);
    const project = cleanText(input.project);
    const status = cleanText(input.status);
    const checkedAt = iso(input.checkedAt) || now();
    if (!PROVIDERS.includes(provider) || !project || !RESULT_STATES.has(status)) throw new Error('invalid cost-watch result');
    const incoming = Array.isArray(input.findings) ? input.findings.filter(item => item?.fingerprint && ['important', 'urgent'].includes(item.severity)) : [];
    const existing = db.prepare('SELECT * FROM security_cost_watch_findings WHERE project_id=? AND provider=?').all(project, provider);
    const priorResult = db.prepare('SELECT status,checked_at FROM security_cost_watch_results WHERE project_id=? AND provider=?').get(project, provider);
    const seen = new Set();
    const tx = db.transaction(() => {
      for (const finding of incoming) {
        const fingerprint = cleanText(finding.fingerprint);
        const prior = existing.find(item => item.fingerprint === fingerprint);
        seen.add(fingerprint);
        let recurrence = Number(prior?.recurrence_count || 0);
        let event = null;
        if (!prior) event = 'new';
        else if (prior.state === 'resolved') { recurrence += 1; event = 'recurrence'; }
        else if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[prior.severity]) event = 'worsened';
        db.prepare(`INSERT INTO security_cost_watch_findings
          (project_id,provider,fingerprint,severity,summary,details_json,state,stale,recurrence_count,first_seen_at,last_confirmed_at,resolved_at)
          VALUES (?,?,?,?,?,?,'active',0,?,?,?,NULL)
          ON CONFLICT(project_id,provider,fingerprint) DO UPDATE SET severity=excluded.severity,summary=excluded.summary,
          details_json=excluded.details_json,state='active',stale=0,recurrence_count=excluded.recurrence_count,
          last_confirmed_at=excluded.last_confirmed_at,resolved_at=NULL`).run(project, provider, fingerprint, finding.severity, cleanText(finding.summary), JSON.stringify(finding.details || {}), recurrence, prior?.first_seen_at || checkedAt, checkedAt);
        if (event) notify({ project, provider, fingerprint, recurrence, event: event === 'worsened' ? `worsened:${checkedAt}` : event, message: event === 'recurrence' ? `${finding.summary} This activity has recurred.` : event === 'worsened' ? `${finding.summary} Severity increased to urgent.` : finding.summary });
      }
      if (status === 'checked') {
        for (const prior of existing.filter(item => item.state === 'active' && !seen.has(item.fingerprint))) {
          db.prepare("UPDATE security_cost_watch_findings SET state='resolved',stale=0,resolved_at=? WHERE project_id=? AND provider=? AND fingerprint=?").run(checkedAt, project, provider, prior.fingerprint);
          notify({ project, provider, fingerprint: prior.fingerprint, recurrence: Number(prior.recurrence_count || 0), event: 'resolved', type: 'success', message: `${providerLabel(provider)} activity returned to normal · ${prior.summary}` });
        }
      } else {
        db.prepare("UPDATE security_cost_watch_findings SET stale=1 WHERE project_id=? AND provider=? AND state='active'").run(project, provider);
        if ((status === 'unavailable' || status === 'error') && (!priorResult || priorResult.status === 'checked')) for (const prior of existing.filter(item => item.state === 'active')) {
          notify({ project, provider, fingerprint: prior.fingerprint, recurrence: Number(prior.recurrence_count || 0), event: `unavailable:${priorResult?.checked_at || 'initial'}`, message: `${providerLabel(provider)} activity couldn't be checked · ${cleanText(input.reason, 'The provider did not return current activity.')}` });
        }
      }
      const activeCount = db.prepare("SELECT COUNT(*) AS n FROM security_cost_watch_findings WHERE project_id=? AND provider=? AND state='active'").get(project, provider).n;
      const stale = status !== 'checked' && activeCount > 0 ? 1 : 0;
      db.prepare(`INSERT INTO security_cost_watch_results (project_id,provider,status,checked_at,stale,reason,resources_json)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(project_id,provider) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at,
        stale=excluded.stale,reason=excluded.reason,resources_json=excluded.resources_json`).run(project, provider, status, checkedAt, stale, cleanText(input.reason) || null, JSON.stringify(input.resources || []));
    });
    tx();
    return getCostWatchResult(project, provider);
  }
  function getCostWatchResult(project, provider) {
    const result = db.prepare('SELECT * FROM security_cost_watch_results WHERE project_id=? AND provider=?').get(project, provider);
    if (!result) return null;
    const findings = db.prepare("SELECT * FROM security_cost_watch_findings WHERE project_id=? AND provider=? AND state='active' ORDER BY CASE severity WHEN 'urgent' THEN 0 ELSE 1 END, fingerprint").all(project, provider).map(item => ({
      fingerprint: item.fingerprint, severity: item.severity, summary: item.summary, details: parse(item.details_json, {}), state: item.state,
      stale: Boolean(item.stale), recurrenceCount: item.recurrence_count, firstSeenAt: item.first_seen_at, lastConfirmedAt: item.last_confirmed_at,
    }));
    return { provider: result.provider, project: result.project_id, status: result.status, checkedAt: result.checked_at, stale: Boolean(result.stale), reason: result.reason || null, resources: parse(result.resources_json, []), findings };
  }
  function listCostWatchResults({ projects = null } = {}) {
    // Security accepts at most 30 projects and three providers per check. Keep
    // a little migration headroom while making the recurring read bounded.
    const rows = db.prepare('SELECT project_id,provider FROM security_cost_watch_results ORDER BY project_id,provider LIMIT 200').all();
    const allowed = Array.isArray(projects) ? new Set(projects) : null;
    return rows.filter(row => !allowed || allowed.has(row.project_id)).map(row => getCostWatchResult(row.project_id, row.provider));
  }
  function costWatchDue(project, provider, at = now()) {
    const row = db.prepare('SELECT checked_at FROM security_cost_watch_results WHERE project_id=? AND provider=?').get(project, provider);
    return !row || Date.parse(row.checked_at) <= Date.parse(at) - DAY;
  }
  return { reconcileCostWatchResult, getCostWatchResult, listCostWatchResults, costWatchDue };
}

export const costWatchInternals = Object.freeze({ DAY, PROVIDERS, githubRepo, defaultNeonPolicy, requestJson });
