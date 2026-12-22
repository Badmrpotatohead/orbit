// ============================================================
// Orbit — Deploy Integration (Vercel + Railway)
// ============================================================
// Provides API helpers for Vercel REST and Railway GraphQL APIs.
// Mutating calls refresh token state from the vault. High-frequency health
// polling may read the already-warm decrypted cache to avoid clone/decrypt work.

import { getSecretAsync, peekSecret } from './vault.js';
// #8057 — warm-cache read only; see redactDeployLogText.
import { peekVaultData } from './vault.js';
import { log } from './logger.js';
import { redactVaultSecrets } from './vault-redaction.js';
import { refreshVaultRedactionCache } from './vault-boundary.js';
import { cacheGet, cacheSet, matchProjectsForSlug } from './platform-discovery.js';

// ── Structured error helper ─────────────────────────────────
export function deployError(code, message) {
  return { error: true, code, message };
}

// `git remote get-url origin` exits 2 with "No such remote 'origin'" for a
// local-only project. That is an absent remote, not a failed git call, so
// auto-discovery must answer git_remote_missing (404) rather than a 500.
export function isMissingGitRemoteError(err) {
  if (!err) return false;
  const text = `${err.message || ''}\n${err.stderr || ''}`;
  return /No such remote\b/i.test(text);
}

export function buildVercelDeployBody({ name, deploymentId, target = 'production', orbitSlug = null } = {}) {
  const body = {
    name,
    deploymentId,
    target,
    meta: {
      orbitTrigger: 'true',
    },
  };

  const slug = typeof orbitSlug === 'string' ? orbitSlug.trim() : '';
  if (slug) body.meta.orbitProject = slug;

  return body;
}

// ── Vercel helpers ──────────────────────────────────────────

const VERCEL_TOKEN_NAMES = Object.freeze(['vercel', 'VERCEL', 'VERCEL_TOKEN', 'VERCEL_API_KEY', 'vercel_token', 'vercel_api_key']);
const RAILWAY_TOKEN_NAMES = Object.freeze(['railway', 'RAILWAY', 'RAILWAY_TOKEN', 'RAILWAY_API_KEY', 'railway_token', 'railway_api_key']);

// `read` defaults to getSecretAsync (not getSecret): the fallback fires only
// when every peekSecret lookup misses (cold vault cache), and at that point
// the key derivation must go through libuv's threadpool instead of blocking
// the main thread — see src/vault-cipher.js deriveKeyAsync. `read` is async
// (or a plain value — `await` on a non-promise just resolves immediately),
// so tests may still pass a sync stub.
export async function resolveDeployToken(names, {
  allowCached = false,
  peek = peekSecret,
  read = getSecretAsync,
} = {}) {
  if (allowCached) {
    for (const name of names) {
      const cached = peek(name);
      if (cached) return cached;
    }
  }
  const primary = await read(names[0]);
  if (primary) return primary;
  for (const name of names.slice(1)) {
    const warmed = peek(name);
    if (warmed) return warmed;
  }
  return null;
}

async function getVercelToken({ allowCached = false } = {}) {
  const token = await resolveDeployToken(VERCEL_TOKEN_NAMES, { allowCached });
  if (!token) throw deployError('AUTH_FAILED', 'Vercel token not found in vault. Add it with: orbit vault set VERCEL_TOKEN (or key name: vercel, VERCEL_TOKEN, VERCEL_API_KEY)');
  return token;
}

async function vercelFetch(path, options = {}, { allowCachedToken = false } = {}) {
  const token = await getVercelToken({ allowCached: allowCachedToken });
  const url = `https://api.vercel.com${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw deployError('RATE_LIMITED', 'Vercel API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw deployError('AUTH_FAILED', 'Vercel token is invalid or lacks required permissions.');
  if (res.status === 404) throw deployError('NOT_FOUND', `Vercel resource not found: ${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw deployError('API_ERROR', `Vercel API error ${res.status}: ${body}`);
  }
  // DELETE returns 204 with no body
  if (res.status === 204) return {};
  return res.json();
}

export async function vercelListProjects() {
  const data = await vercelFetch('/v9/projects?limit=100');
  const projects = (data.projects || []).map(p => ({
    id: p.id,
    name: p.name,
    url: p.targets?.production?.url || p.alias?.[0] || null,
    framework: p.framework || null,
    gitRepo: p.link ? { type: p.link.type, repo: p.link.repo } : null,
  }));
  return { projects, truncated: (data.projects || []).length >= 100 };
}

export async function vercelGetEnvs(projectId, { metadataOnly = false } = {}) {
  const data = await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/env`);
  return (data.envs || []).map(e => ({
    id: e.id,
    key: e.key,
    ...(metadataOnly ? { gitBranch: e.gitBranch || null, customEnvironmentIds: e.customEnvironmentIds || [] } : { value: e.value || null }),
    target: e.target || [],
    type: e.type || 'encrypted',
  }));
}

export async function vercelSetEnv(projectId, key, value, targets) {
  const t = targets || ['production', 'preview', 'development'];
  // Upsert: fetch existing to find envId
  const existing = await vercelGetEnvs(projectId);
  const match = existing.find(e => e.key === key && JSON.stringify(e.target.sort()) === JSON.stringify([...t].sort()));
  return vercelWriteEnv(projectId, key, value, t, match?.id);
}

// A reviewed batch uses the selected record ID, or a create request without
// upsert. An intervening create must not convert a reviewed create to PATCH.
export async function vercelWriteEnv(projectId, key, value, targets, envId, type = 'encrypted') {
  if (envId) {
    await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/env/${envId}`, {
      method: 'PATCH',
      body: JSON.stringify({ value, target: targets, type }),
    });
    return { updated: true, key, envId };
  }
  const created = await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/env`, {
    method: 'POST',
    body: JSON.stringify({ key, value, target: targets, type }),
  });
  return { created: true, key, envId: created.id || null };
}

export async function vercelSyncEnvs(projectId, envMap) {
  const keys = Object.keys(envMap);
  let synced = 0;
  const failed = [];
  for (const key of keys) {
    try {
      await vercelSetEnv(projectId, key, envMap[key]);
      synced++;
    } catch (err) {
      failed.push({ key, error: err.message || String(err) });
    }
  }
  return { synced, failed };
}

export async function vercelDeleteEnv(projectId, envId) {
  await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/env/${envId}`, { method: 'DELETE' });
  return { deleted: true, envId };
}

function appendTeamQuery(path, teamId) {
  const rawTeam = typeof teamId === 'string' ? teamId.trim() : '';
  if (!rawTeam) return path;
  const key = rawTeam.startsWith('team_') ? 'teamId' : 'slug';
  const joiner = path.includes('?') ? '&' : '?';
  return `${path}${joiner}${key}=${encodeURIComponent(rawTeam)}`;
}

export async function vercelGetProject(projectId, teamId = null) {
  return vercelFetch(appendTeamQuery(`/v9/projects/${encodeURIComponent(projectId)}`, teamId));
}

export async function vercelDeploy(projectId, target = 'production', orbitSlug = null, options = {}) {
  const teamId = typeof options?.teamId === 'string' ? options.teamId.trim() : '';
  // Strategy 1: Git-source build — preferred over deploymentId redeployment.
  // Deploys the live HEAD of the project's production branch instead of
  // cloning a stale deployment snapshot. Also bypasses [vercel skip] commit
  // message filtering — that flag suppresses Vercel's auto-deploy webhook only;
  // API-triggered git-source builds are unaffected, so read-only prompt commits
  // (which carry [vercel skip]) deploy correctly when triggered manually here.
  // Env vars: git-source builds read from the project's Vercel settings at build
  // time — identical to a git-push auto-deploy, so there is no env drift risk.
  let gitSourceFallbackReason = null;
  let projectMeta = null;
  try {
    projectMeta = await vercelGetProject(projectId, teamId);
  } catch (err) {
    log(`[vercel-deploy] project=${orbitSlug || projectId} metadata_fetch_skipped=${err.code || 'unknown'}`);
  }

  const gitLink = projectMeta?.link;
  const hasGitLink = !!(gitLink?.type && (gitLink?.repoId || gitLink?.repo));

  if (hasGitLink) {
    const ref = gitLink.productionBranch || gitLink.defaultBranch || 'main';
    // Scoped to the project's configured production branch to prevent
    // accidental writes to other branches. Vercel uses its own GitHub App
    // credentials for the build — no bot token needed for this API call.
    // Post-completion autoDeployOnShip git pushes are handled in server.js,
    // gated by project config, origin trust checks, and a push lock.
    const gitSource = { type: gitLink.type, ref, repoId: gitLink.repoId };
    if (gitLink.type === 'github' && typeof gitLink.repo === 'string' && gitLink.repo.includes('/')) {
      const [org, repo] = gitLink.repo.split('/');
      gitSource.org = org;
      gitSource.repo = repo;
    }

    try {
      const projectName = projectMeta.name || projectId;
      const result = await vercelDeployGitSource(projectName, gitSource, target, orbitSlug, {
        projectId,
        teamId: teamId || null,
      });
      log(`[vercel-deploy] project=${orbitSlug || projectId} strategy=git_source ref=${ref} new_id=${result.deploymentId} target=${target}`);
      return { ...result, strategy: 'git_source' };
    } catch (err) {
      if (err.code === 'AUTH_FAILED') {
        return deployError('GIT_SOURCE_AUTH_FAILED', 'Git source authorization failed — check your Vercel git integration.');
      }
      // Git remote unreachable or metadata malformed — fall through rather than
      // surfacing an error; the deploymentId strategy is a valid safe fallback.
      gitSourceFallbackReason = err.code || 'unknown';
      log(`[vercel-deploy] project=${orbitSlug || projectId} git_source_failed=${gitSourceFallbackReason} falling_back=deployment_id`);
    }
  } else {
    log(`[vercel-deploy] project=${orbitSlug || projectId} no_git_link strategy=deployment_id`);
  }

  // Strategy 2 (fallback): Redeploy from the latest READY deployment ID.
  const listData = await vercelFetch(
    `/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=1&state=READY`
  );
  const prev = listData.deployments?.[0];
  if (!prev) {
    log(`[vercel-deploy] project=${orbitSlug || projectId} error=no_previous_deployment`);
    return deployError('NO_PREVIOUS_DEPLOYMENT', 'No prior successful deployment - push to your connected git branch to trigger the first deploy.');
  }
  const prevId = prev.uid;
  const projectName = prev.name || projectId;

  let data;
  try {
    data = await vercelFetch('/v13/deployments', {
      method: 'POST',
      body: JSON.stringify(buildVercelDeployBody({
        name: projectName,
        deploymentId: prevId,
        target,
        orbitSlug,
      })),
    });
  } catch (err) {
    const code = err.code || 'unknown';
    const msg = err.message || String(err);
    log(`[vercel-deploy] project=${orbitSlug || projectId} error=${code} message=${msg}`);
    throw err;
  }

  log(`[vercel-deploy] project=${orbitSlug || projectId} strategy=${gitSourceFallbackReason ? 'git_source_failed_fallback' : 'deployment_id'} redeployed_from=${prevId} new_id=${data.id} target=${target}`);
  return {
    success: true,
    deploymentId: data.id,
    url: data.url,
    state: 'BUILDING',
    redeployedFrom: prevId,
    strategy: gitSourceFallbackReason ? 'git_source_failed_fallback' : 'deployment_id',
    ...(gitSourceFallbackReason ? { gitSourceFallbackReason } : {}),
  };
}

export async function vercelDeployGitSource(projectName, gitSource, target = 'production', orbitSlug = null, options = {}) {
  const teamId = typeof options?.teamId === 'string' ? options.teamId.trim() : '';
  const projectId = typeof options?.projectId === 'string' ? options.projectId.trim() : '';
  let data;
  try {
    const requestPath = appendTeamQuery('/v13/deployments', teamId);
    data = await vercelFetch(requestPath, {
      method: 'POST',
      body: JSON.stringify({
        name: projectName,
        ...(projectId ? { project: projectId } : {}),
        gitSource,
        target,
        meta: {
          orbitTrigger: 'true',
          ...(orbitSlug ? { orbitProject: orbitSlug } : {}),
          ...(teamId ? { vercelTeamId: teamId } : {}),
          ...(projectId ? { vercelProjectId: projectId } : {}),
        },
      }),
    });
  } catch (err) {
    const code = err.code || 'unknown';
    const msg = err.message || String(err);
    log(`[vercel-deploy-git] project=${orbitSlug || projectName} error=${code} message=${msg}`);
    throw err;
  }

  log(`[vercel-deploy-git] project=${orbitSlug || projectName} new_id=${data.id} target=${target}`);
  return {
    success: true,
    deploymentId: data.id,
    url: data.url,
    state: 'BUILDING',
  };
}

export async function vercelLatestDeployment(projectId, { allowCachedToken = false } = {}) {
  const data = await vercelFetch(
    `/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=1`,
    {},
    { allowCachedToken },
  );
  const d = data.deployments?.[0];
  if (!d) return null;
  const org = d.meta?.githubCommitOrg || d.meta?.githubOrg || null;
  const repo = d.meta?.githubCommitRepo || d.meta?.githubRepo || null;
  return {
    id: d.uid,
    url: d.url,
    state: d.state || d.readyState,
    created: d.created,
    createdAt: d.created,
    commitMessage: d.meta?.githubCommitMessage || null,
    commitSha: d.meta?.githubCommitSha || null,
    commitRef: d.meta?.githubCommitRef || null,
    commitRepoUrl: org && repo ? `https://github.com/${org}/${repo}` : null,
  };
}

// A deliberately small history window is enough to locate the state transition
// that matters for a failed deploy prompt. Do not fetch the whole deployment
// history: Apollo needs the boundary, not a noisy release ledger.
export async function vercelListDeployments(projectId, limit = 20, { allowCachedToken = false } = {}) {
  const clampedLimit = Math.min(Math.max(Number(limit) || 20, 2), 50);
  const data = await vercelFetch(
    `/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=${clampedLimit}`,
    {},
    { allowCachedToken },
  );
  return (data.deployments || []).map((deployment) => {
    const org = deployment.meta?.githubCommitOrg || deployment.meta?.githubOrg || null;
    const repo = deployment.meta?.githubCommitRepo || deployment.meta?.githubRepo || null;
    return {
      id: deployment.uid,
      state: deployment.state || deployment.readyState || 'UNKNOWN',
      createdAt: deployment.created || null,
      commitSha: deployment.meta?.githubCommitSha || null,
      commitMessage: deployment.meta?.githubCommitMessage || null,
      commitRef: deployment.meta?.githubCommitRef || null,
      commitRepoUrl: org && repo ? `https://github.com/${org}/${repo}` : null,
    };
  });
}

export async function vercelStatus(projectId) {
  const data = await vercelFetch(`/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=1`);
  const d = data.deployments?.[0];
  if (!d) return { error: 'No deployments found for this project.' };
  return { id: d.uid, state: d.state || d.readyState, url: d.url, created: d.created };
}

export async function vercelLogs(projectId, deploymentId, lines = 50, { allowCachedToken = false } = {}) {
  // If no deployment ID, get the latest
  let depId = deploymentId;
  if (!depId) {
    const latest = await vercelLatestDeployment(projectId, { allowCachedToken });
    if (!latest) return { error: 'No deployments found for this project.' };
    depId = latest.id;
  }
  const clampedLines = Math.min(Math.max(lines, 1), 500);
  const data = await vercelFetch(
    `/v2/deployments/${encodeURIComponent(depId)}/events`,
    {},
    { allowCachedToken },
  );
  // data is an array of event objects
  const events = Array.isArray(data) ? data : [];
  const logLines = events
    .filter(e => e.text || e.payload?.text)
    // #8057 — build logs can echo secrets; every consumer (dashboard, MCP,
    // Apollo, deploy health) receives the redacted text only.
    .map(e => ({ timestamp: e.date || e.created, text: redactDeployLogText(e.text || e.payload?.text || '') }))
    .slice(-clampedLines);
  return { deployment_id: depId, lines: logLines.length, logs: logLines };
}

export async function vercelEnvList(projectId) {
  const data = await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/env`);
  // Return names only — never values
  return (data.envs || []).map(e => ({
    key: e.key,
    target: e.target || [],
    type: e.type || 'encrypted',
  }));
}

export async function vercelEnvSet(projectId, key, value, environment = 'production') {
  const targets = [environment];
  // Upsert: check for existing
  const existing = await vercelGetEnvs(projectId);
  const match = existing.find(e => e.key === key && (e.target || []).includes(environment));
  return { ...await vercelWriteEnv(projectId, key, value, targets, match?.id), environment };
}

export async function vercelDomains(projectId) {
  const data = await vercelFetch(`/v9/projects/${encodeURIComponent(projectId)}/domains`);
  return (data.domains || []).map(d => ({
    name: d.name,
    verified: d.verified || false,
    redirect: d.redirect || null,
    gitBranch: d.gitBranch || null,
  }));
}

export async function vercelCreateProject(name, framework) {
  const body = { name };
  if (framework) body.framework = framework;
  const data = await vercelFetch('/v10/projects', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return { id: data.id, name: data.name };
}

// ── Railway helpers ─────────────────────────────────────────

const RAILWAY_GRAPHQL_URL = 'https://backboard.railway.app/graphql/v2';
const RAILWAY_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
const RAILWAY_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function getRailwayToken({ allowCached = false } = {}) {
  const token = await resolveDeployToken(RAILWAY_TOKEN_NAMES, { allowCached });
  if (!token) throw deployError('AUTH_FAILED', 'Railway token not found in vault. Add it with: orbit vault set RAILWAY_TOKEN (or key name: railway, RAILWAY_TOKEN, RAILWAY_API_KEY)');
  return token;
}

function assertRailwayId(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" is required and must be a non-empty string.`);
  }
  if (value !== value.trim() || !RAILWAY_ID_RE.test(value)) {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" is not a valid Railway ID.`);
  }
  return value;
}

function assertRailwayEnvName(value, fieldName = 'key') {
  if (typeof value !== 'string' || !value.trim()) {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" is required and must be a non-empty string.`);
  }
  if (value !== value.trim() || !RAILWAY_ENV_NAME_RE.test(value)) {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" must be a valid environment variable name.`);
  }
  return value;
}

function assertRailwayEnvValue(value, fieldName = 'value') {
  if (value === undefined || value === null) {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" is required.`);
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw deployError('VALIDATION_ERROR', `"${fieldName}" must be a string, number, or boolean.`);
  }
  return String(value);
}

function assertRailwayEnvMap(envMap) {
  if (!envMap || typeof envMap !== 'object' || Array.isArray(envMap)) {
    throw deployError('VALIDATION_ERROR', '"envMap" is required and must be an object.');
  }

  const entries = Object.entries(envMap);
  if (!entries.length) {
    throw deployError('VALIDATION_ERROR', '"envMap" must contain at least one environment variable.');
  }

  const normalized = {};
  for (const [key, value] of entries) {
    normalized[assertRailwayEnvName(key)] = assertRailwayEnvValue(value, key);
  }
  return normalized;
}

function assertRailwayLineCount(lines) {
  const parsed = Number(lines ?? 50);
  if (!Number.isFinite(parsed)) {
    throw deployError('VALIDATION_ERROR', '"lines" must be a finite number.');
  }
  return Math.min(Math.max(Math.trunc(parsed), 1), 500);
}

function railwayMutationLog(operation, phase, details = {}) {
  log(`[railway:${operation}] ${phase} ${JSON.stringify(details)}`);
}

function summarizeGraphqlErrors(errors) {
  return errors.map((err) => {
    const message = err?.message || 'Unknown GraphQL error';
    const code = err?.extensions?.code ? ` (${err.extensions.code})` : '';
    const path = Array.isArray(err?.path) ? ` at ${err.path.join('.')}` : '';
    return `${message}${code}${path}`;
  }).join('; ');
}

export async function railwayGql(query, variables = {}, operationName = 'RailwayGraphQL', { allowCachedToken = false, credential } = {}) {
  const token = credential === undefined ? await getRailwayToken({ allowCached: allowCachedToken }) : credential;
  if (typeof token !== 'string' || !token) throw deployError('AUTH_FAILED', 'Railway credential is empty.');
  const res = await fetch(RAILWAY_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw deployError('RATE_LIMITED', 'Railway API rate limit exceeded.');
  if (res.status === 401 || res.status === 403) throw deployError('AUTH_FAILED', 'Railway token is invalid or lacks required permissions.');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw deployError('API_ERROR', `Railway API ${operationName} failed with HTTP ${res.status}: ${body || res.statusText}`);
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw deployError('API_ERROR', `Railway API ${operationName} returned invalid JSON: ${err.message}`);
  }

  if (data.errors?.length) {
    throw deployError('API_ERROR', `Railway GraphQL ${operationName} error: ${summarizeGraphqlErrors(data.errors)}`);
  }
  return data.data;
}

export async function railwayListProjects() {
  const data = await railwayGql(`
    query {
      projects {
        edges {
          node {
            id
            name
            environments {
              edges { node { id name } }
            }
            services {
              edges { node { id name } }
            }
          }
        }
      }
    }
  `);
  return (data.projects.edges || []).map(e => ({
    id: e.node.id,
    name: e.node.name,
    environments: (e.node.environments.edges || []).map(ee => ({ id: ee.node.id, name: ee.node.name })),
    services: (e.node.services.edges || []).map(ee => ({ id: ee.node.id, name: ee.node.name })),
  }));
}

export async function railwayGetEnvs(projectId, environmentId, serviceId) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(environmentId, 'environmentId');
  assertRailwayId(serviceId, 'serviceId');

  const data = await railwayGql(`
    query($projectId: String!, $environmentId: String!, $serviceId: String!) {
      variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
    }
  `, { projectId, environmentId, serviceId }, 'Variables');
  // variables returns a flat object { KEY: "value", ... }
  const vars = data.variables || {};
  return Object.entries(vars).map(([name, value]) => ({ name, value }));
}

export async function railwaySetEnv(projectId, environmentId, serviceId, key, value, { skipDeploys = false } = {}) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(environmentId, 'environmentId');
  assertRailwayId(serviceId, 'serviceId');
  const name = assertRailwayEnvName(key);
  const envValue = assertRailwayEnvValue(value);
  const input = { projectId, environmentId, serviceId, name, value: envValue, ...(skipDeploys && { skipDeploys }) };

  railwayMutationLog('variableUpsert', 'request', { projectId, environmentId, serviceId, name, valueLength: envValue.length });
  const data = await railwayGql(`
    mutation VariableUpsert($input: VariableUpsertInput!) {
      variableUpsert(input: $input)
    }
  `, { input }, 'VariableUpsert');
  const upserted = data?.variableUpsert === true;
  railwayMutationLog('variableUpsert', 'response', { projectId, environmentId, serviceId, name, upserted });
  if (skipDeploys && !upserted) throw deployError('API_ERROR', 'Railway did not confirm the variable write.');
  return { upserted: true, key: name };
}

export async function railwaySyncEnvs(projectId, environmentId, serviceId, envMap) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(environmentId, 'environmentId');
  assertRailwayId(serviceId, 'serviceId');
  const normalizedEnvMap = assertRailwayEnvMap(envMap);
  const keys = Object.keys(normalizedEnvMap);
  let synced = 0;
  const failed = [];
  railwayMutationLog('syncEnvs', 'request', { projectId, environmentId, serviceId, keys });
  for (const key of keys) {
    try {
      await railwaySetEnv(projectId, environmentId, serviceId, key, normalizedEnvMap[key]);
      synced++;
    } catch (err) {
      failed.push({ key, error: err.message || String(err) });
    }
  }
  const result = { synced, failed };
  railwayMutationLog('syncEnvs', 'response', { projectId, environmentId, serviceId, synced, failed: failed.length });
  return result;
}

export async function railwayDeleteEnv(projectId, environmentId, serviceId, key) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(environmentId, 'environmentId');
  assertRailwayId(serviceId, 'serviceId');
  const name = assertRailwayEnvName(key);
  railwayMutationLog('variableDelete', 'request', { projectId, environmentId, serviceId, name });
  const data = await railwayGql(`
    mutation($input: VariableDeleteInput!) {
      variableDelete(input: $input)
    }
  `, {
    input: { projectId, environmentId, serviceId, name },
  }, 'VariableDelete');
  railwayMutationLog('variableDelete', 'response', { projectId, environmentId, serviceId, name, result: data.variableDelete });
  return { deleted: true, key: name };
}

export async function railwayDeploy(projectId, serviceId, environmentId) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(serviceId, 'serviceId');
  assertRailwayId(environmentId, 'environmentId');
  const before = await railwayStatus(projectId, serviceId).catch(() => null);
  railwayMutationLog('serviceInstanceDeploy', 'request', { projectId, serviceId, environmentId, previousDeploymentId: before?.id || null });
  const data = await railwayGql(`
    mutation($serviceId: String!, $environmentId: String!) {
      serviceInstanceDeploy(serviceId: $serviceId, environmentId: $environmentId, latestCommit: true)
    }
  `, { serviceId, environmentId }, 'ServiceInstanceDeploy');
  railwayMutationLog('serviceInstanceDeploy', 'response', { projectId, serviceId, environmentId, result: data.serviceInstanceDeploy });

  const waitForLatestDeployment = async (previousId, attempts = 8, delayMs = 1000) => {
    let latest = await railwayStatus(projectId, serviceId).catch(() => null);
    if (!latest || !previousId || latest.id !== previousId) return latest;

    for (let i = 0; i < attempts; i += 1) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      latest = await railwayStatus(projectId, serviceId).catch(() => null);
      if (!latest) continue;
      if (latest.id !== previousId) return latest;
    }
    return latest;
  };

  const latest = await waitForLatestDeployment(before?.id || null);
  return { deployed: true, serviceId, environmentId, latest: latest || before || null };
}

export async function railwayStatus(projectId, serviceId, { allowCachedToken = false } = {}) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(serviceId, 'serviceId');

  const data = await railwayGql(`
    query($projectId: String!, $serviceId: String!) {
      deployments(
        input: { projectId: $projectId, serviceId: $serviceId }
        first: 1
      ) {
        edges {
          node {
            id
            status
            staticUrl
            createdAt
          }
        }
      }
    }
  `, { projectId, serviceId }, 'Deployments', { allowCachedToken });
  const edges = data.deployments?.edges || [];
  if (!edges.length) return { error: 'No deployments found for this project/service.' };
  const d = edges[0].node;
  return { id: d.id, status: d.status, url: d.staticUrl || null, created: d.createdAt };
}

export async function railwayLogs(projectId, serviceId, lines = 50, environmentId = null, { allowCachedToken = false } = {}) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(serviceId, 'serviceId');
  if (environmentId !== null && environmentId !== undefined && environmentId !== '') {
    assertRailwayId(environmentId, 'environmentId');
  }
  const clampedLines = assertRailwayLineCount(lines);
  const vars = environmentId ? { projectId, serviceId, environmentId } : { projectId, serviceId };
  const inputFields = environmentId
    ? 'projectId: $projectId, serviceId: $serviceId, environmentId: $environmentId'
    : 'projectId: $projectId, serviceId: $serviceId';
  const queryArgs = environmentId
    ? 'query($projectId: String!, $serviceId: String!, $environmentId: String!)'
    : 'query($projectId: String!, $serviceId: String!)';
  const depData = await railwayGql(`
    ${queryArgs} {
      deployments(
        input: { ${inputFields} }
        first: 1
      ) {
        edges {
          node { id }
        }
      }
    }
  `, vars, 'DeploymentLookup', { allowCachedToken });
  const edges = depData.deployments?.edges || [];
  if (!edges.length) return { error: 'No deployments found for this project/service.' };
  const deploymentId = edges[0].node.id;
  // Fetch build/deploy logs
  const logData = await railwayGql(`
    query($deploymentId: String!, $limit: Int!) {
      deploymentLogs(deploymentId: $deploymentId, limit: $limit) {
        timestamp
        message
        severity
      }
    }
  `, { deploymentId, limit: clampedLines }, 'DeploymentLogs', { allowCachedToken });
  const logs = (logData.deploymentLogs || []).map(l => ({
    timestamp: l.timestamp,
    text: redactDeployLogText(l.message),
    severity: l.severity || null,
  }));
  return { deployment_id: deploymentId, lines: logs.length, logs };
}

export async function railwayDeployments(projectId, serviceId) {
  assertRailwayId(projectId, 'projectId');
  assertRailwayId(serviceId, 'serviceId');

  const data = await railwayGql(`
    query($projectId: String!, $serviceId: String!) {
      deployments(
        input: { projectId: $projectId, serviceId: $serviceId }
        first: 10
      ) {
        edges {
          node {
            id
            status
            createdAt
            meta
          }
        }
      }
    }
  `, { projectId, serviceId }, 'Deployments');
  const edges = data.deployments?.edges || [];
  if (!edges.length) return { deployments: [] };
  return {
    deployments: edges.map(e => ({
      id: e.node.id,
      status: e.node.status,
      createdAt: e.node.createdAt,
      commitMessage: e.node.meta?.commitMessage || null,
    })),
  };
}

export async function railwayRestart(serviceId) {
  assertRailwayId(serviceId, 'serviceId');
  railwayMutationLog('serviceInstanceRedeploy', 'request', { serviceId });
  const data = await railwayGql(`
    mutation($serviceId: String!) {
      serviceInstanceRedeploy(serviceId: $serviceId)
    }
  `, { serviceId }, 'ServiceInstanceRedeploy');
  railwayMutationLog('serviceInstanceRedeploy', 'response', { serviceId, result: data.serviceInstanceRedeploy });
  return { restarted: true, serviceId };
}

// #8057 — known vault values are removed by exact match first; the patterns
// below then catch credential-shaped text that never passed through the vault.
// The exact-match corpus is otherwise primed only by the first MCP response, so
// a dashboard health check right after startup primes it here, once, from the
// already-decrypted cache (never a sync decrypt on the polling path).
export function redactDeployLogText(value) {
  const warmVault = peekVaultData();
  if (warmVault) refreshVaultRedactionCache(() => warmVault);
  return redactVaultSecrets(String(value ?? ''))
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password|passwd|pwd|private[_-]?key)\s*[:=]\s*)["']?[^"'\s]+["']?/gi, '$1[REDACTED]')
    .replace(/([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL|DSN)\s*=\s*)[^\s]+/g, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s@/]+:[^\s@/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s]+/gi, '[REDACTED_CONNECTION_STRING]')
    .replace(/https:\/\/hooks\.slack\.com\/services\/[^\s]+/gi, '[REDACTED_WEBHOOK_URL]')
    .replace(/https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s]+/gi, '[REDACTED_WEBHOOK_URL]');
}

function _healthBase(provider, status, extra = {}) {
  return {
    provider,
    status,
    latestDeploymentId: null,
    latestUrl: null,
    checkedAt: new Date().toISOString(),
    message: null,
    failureReason: null,
    errorSnippet: null,
    ...extra,
  };
}

function _logText(logResult) {
  const logs = Array.isArray(logResult?.logs) ? logResult.logs : [];
  return logs.map(l => `${l.timestamp ? `[${l.timestamp}] ` : ''}${l.text || l.message || ''}`).join('\n');
}

function _failureSummary(snippet, providerStatus) {
  const s = snippet || '';
  const env = s.match(/(?:missing|required|not\s+set|undefined)[^\n]*(?:environment variable|env var|env)[^\n]*\b([A-Z][A-Z0-9_]{2,})\b/i)
    || s.match(/\b([A-Z][A-Z0-9_]{2,})\b[^\n]*(?:is not defined|missing|required|not set)/i);
  if (env) return `Build failed: missing environment variable ${env[1]}`;
  const ts = s.match(/([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs))[:(](\d+)(?::(\d+))?/);
  if (ts && /typescript|tsc|type error|error TS\d+|is not assignable|cannot find module/i.test(s)) {
    return `Build failed: TypeScript error in ${ts[1]}:${ts[2]}`;
  }
  if (/ERESOLVE|dependency conflict|unable to resolve dependency tree|peer dep/i.test(s)) {
    return 'Build failed: npm install dependency conflict';
  }
  if (/npm ERR!|pnpm ERR!|yarn (?:install|error)|command failed/i.test(s) && /install|dependency|package/i.test(s)) {
    return 'Build failed: dependency install error';
  }
  if (/test failed|tests failed|failing tests|jest|vitest|playwright/i.test(s)) return 'Build failed: test failure';
  if (/crash|uncaught exception|segmentation fault|out of memory|oom/i.test(s)) return 'Deployment failed: runtime crash';
  const firstError = s.split('\n').map(l => l.trim()).filter(Boolean).find(l => /error|failed|exception/i.test(l));
  return firstError ? `Build failed: ${firstError.slice(0, 140)}` : `Deployment failed${providerStatus ? `: ${providerStatus}` : ''}`;
}

export function extractDeployErrorSnippet(rawText, fallbackLines = 8) {
  const lines = redactDeployLogText(rawText).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';

  const errorMatchers = [
    /Error:/i,
    /error occurred/i,
    /Build error/i,
  ];

  const idx = lines.findIndex(line => errorMatchers.some(pattern => pattern.test(line)));
  if (idx < 0) {
    const start = Math.max(0, lines.length - fallbackLines);
    return lines.slice(start).join('\n').slice(0, 2500);
  }

  const contextBefore = 5;
  const contextAfter = 5;
  return lines
    .slice(Math.max(0, idx - contextBefore), Math.min(lines.length, idx + contextAfter + 1))
    .join('\n')
    .slice(0, 2500);
}

function _relevantSnippet(rawText) {
  return extractDeployErrorSnippet(rawText);
}

function _mapVercelStatus(state) {
  const st = String(state || '').toUpperCase();
  if (st === 'READY') return 'healthy';
  if (['ERROR', 'FAILED'].includes(st)) return 'failed';
  // Vercel cancels a deployment when the Ignored Build Step skips it, or when a
  // newer push supersedes it. Neither is a failure — no build ran and nothing
  // broke — and calling it one raised a deployment-failed toast on every commit
  // that did not touch the deployed directory.
  if (['CANCELED', 'CANCELLED'].includes(st)) return 'skipped';
  if (['BUILDING', 'QUEUED', 'PENDING', 'INITIALIZING'].includes(st)) return 'building';
  return 'unknown';
}

function _mapRailwayStatus(status) {
  const st = String(status || '').toUpperCase();
  if (['SUCCESS', 'SUCCEEDED', 'DEPLOYED', 'LIVE', 'COMPLETED'].includes(st)) return 'healthy';
  if (['FAILED', 'CRASHED', 'REMOVED', 'ERROR'].includes(st)) return 'failed';
  if (['BUILDING', 'DEPLOYING', 'INITIALIZING', 'QUEUED', 'WAITING', 'PENDING'].includes(st)) return 'building';
  return 'unknown';
}

export function getDeploymentHealthErrorDetails(err) {
  if (err?.code === 'RATE_LIMITED') {
    const structured = deployError('RATE_LIMITED', 'Deploy API rate limited — status may be stale.');
    return { status: 'degraded', reasonCode: structured.code, message: structured.message };
  }
  if (err?.code === 'NOT_FOUND') {
    const structured = deployError('NOT_FOUND', 'Deployment not found — it may have been deleted or never created.');
    return { status: 'unknown', reasonCode: structured.code, message: structured.message };
  }
  if (err?.code === 'API_ERROR') {
    const structured = deployError('API_ERROR', `Deploy API error: ${err?.message || 'Unknown API error'}`);
    return { status: 'unknown', reasonCode: structured.code, message: structured.message };
  }
  if (err?.name === 'TimeoutError' || err?.code === 'TIMEOUT' || /timed?\s*out|timeout/i.test(err?.message || '')) {
    const structured = deployError('TIMEOUT', 'Deploy API timed out after 30s.');
    return { status: 'unknown', reasonCode: structured.code, message: structured.message };
  }
  if (err?.code === 'AUTH_FAILED' || /token not found|invalid|permissions/i.test(err?.message || '')) {
    const structured = deployError('AUTH_FAILED', 'Deployment status unavailable: missing or invalid integration credentials.');
    return { status: 'unknown', reasonCode: structured.code, message: structured.message };
  }
  const structured = deployError('UNKNOWN', 'Deployment status unavailable.');
  return { status: 'unknown', reasonCode: structured.code, message: structured.message };
}

export async function getDeploymentHealth(projectConfig, {
  includeLogs = false,
  getVercelLatest = vercelLatestDeployment,
  getVercelLogs = vercelLogs,
  getRailwayStatus = railwayStatus,
  getRailwayLogs = railwayLogs,
} = {}) {
  const vercelProjectId = projectConfig?.services?.vercel?.project_id
    || projectConfig?.vercelProjectId || projectConfig?.vercel_project_id
    || projectConfig?.vercel?.projectId || projectConfig?.vercel?.project_id;
  const railwayProjectId = projectConfig?.services?.railway?.project_id
    || projectConfig?.railwayProjectId || projectConfig?.railway_project_id
    || projectConfig?.railway?.projectId || projectConfig?.railway?.project_id;
  const railwayServiceId = projectConfig?.services?.railway?.service_id
    || projectConfig?.railwayServiceId || projectConfig?.railway_service_id
    || projectConfig?.railway?.serviceId || projectConfig?.railway?.service_id;
  const railwayEnvironmentId = projectConfig?.services?.railway?.environment_id
    || projectConfig?.services?.railway?.environment
    || projectConfig?.railwayEnvironmentId || projectConfig?.railway_environment_id
    || projectConfig?.railway?.environmentId || projectConfig?.railway?.environment_id;

  if (!vercelProjectId && !(railwayProjectId && railwayServiceId)) {
    return _healthBase(null, 'not_configured', { message: 'No deployment integration configured.' });
  }

  try {
    if (vercelProjectId) {
      const latest = await getVercelLatest(vercelProjectId, { allowCachedToken: true });
      if (!latest) return _healthBase('vercel', 'unknown', { message: 'No Vercel deployments found.' });
      const status = _mapVercelStatus(latest.state);
      const health = _healthBase('vercel', status, {
        latestDeploymentId: latest.id || null,
        latestUrl: latest.url ? (latest.url.startsWith('http') ? latest.url : `https://${latest.url}`) : null,
        createdAt: latest.createdAt || latest.created || null,
        commitMessage: latest.commitMessage || null,
        commitSha: latest.commitSha || null,
        commitRef: latest.commitRef || null,
        commitRepoUrl: latest.commitRepoUrl || null,
        message: status === 'healthy' ? 'Deployment live'
          : status === 'building' ? 'Deployment building'
          : status === 'skipped' ? 'Deployment skipped — no build ran for this commit'
          : 'Deployment status unavailable',
      });
      if (status === 'failed') {
        health.failureReason = _failureSummary('', latest.state);
        health.message = health.failureReason;
        if (includeLogs) {
          const logs = await getVercelLogs(vercelProjectId, latest.id, 200, { allowCachedToken: true })
            .catch(err => ({ error: true, message: err.message }));
          const rawLogs = _logText(logs);
          const redacted = redactDeployLogText(rawLogs);
          const snippet = _relevantSnippet(redacted);
          health.failureReason = _failureSummary(snippet, latest.state);
          health.errorSnippet = snippet || 'No build log details were returned for this failed deployment.';
          health.message = health.failureReason;
          health.fullLogs = redacted;
        }
      }
      return health;
    }

    const latest = await getRailwayStatus(railwayProjectId, railwayServiceId, { allowCachedToken: true });
    if (latest?.error) return _healthBase('railway', 'unknown', { message: latest.error });
    const status = _mapRailwayStatus(latest.status);
    const health = _healthBase('railway', status, {
      latestDeploymentId: latest.id || null,
      latestUrl: latest.url || null,
      createdAt: latest.createdAt || latest.created || null,
      message: status === 'healthy' ? 'Deployment live' : status === 'building' ? 'Deployment building' : 'Deployment status unavailable',
    });
    if (status === 'failed') {
      health.failureReason = _failureSummary('', latest.status);
      health.message = health.failureReason;
      if (includeLogs) {
        const logs = await getRailwayLogs(
          railwayProjectId,
          railwayServiceId,
          200,
          railwayEnvironmentId || null,
          { allowCachedToken: true },
        ).catch(err => ({ error: true, message: err.message }));
        const rawLogs = _logText(logs);
        const redacted = redactDeployLogText(rawLogs);
        const snippet = _relevantSnippet(redacted);
        health.failureReason = _failureSummary(snippet, latest.status);
        health.errorSnippet = snippet || 'No build log details were returned for this failed deployment.';
        health.message = health.failureReason;
        health.fullLogs = redacted;
      }
    }
    return health;
  } catch (err) {
    const provider = vercelProjectId ? 'vercel' : 'railway';
    const details = getDeploymentHealthErrorDetails(err);
    return _healthBase(provider, 'unknown', {
      status: details.status,
      reasonCode: details.reasonCode,
      message: details.message,
      failureReason: null,
      errorSnippet: null,
    });
  }
}

// ── Discovery resolvers (session-cached) ────────────────────

/**
 * Resolve a Vercel project ID from a project name/slug.
 * Lookup order: session cache → Vercel API list (cached) → match.
 * Throws { error, code, message } on not-found or ambiguity.
 */
export async function resolveVercelProjectBySlug(slug) {
  const resolveKey = `vercel:id:${slug}`;
  const cached = cacheGet(resolveKey);
  if (cached) return cached;

  const listKey = 'vercel:projects';
  let projects = cacheGet(listKey);
  if (!projects) {
    const data = await vercelFetch('/v9/projects?limit=100');
    projects = (data.projects || []).map(p => ({ id: p.id, name: p.name }));
    cacheSet(listKey, projects);
  }

  const matches = matchProjectsForSlug(projects, slug);
  if (matches.length === 0) {
    throw deployError('NOT_FOUND', `No Vercel project found matching '${slug}'.`);
  }
  if (matches.length > 1) {
    throw deployError('AMBIGUOUS',
      `Multiple Vercel projects match '${slug}': ` +
      `${matches.map(p => p.name).join(', ')}. Please specify a more unique name.`);
  }

  const result = matches[0];
  cacheSet(resolveKey, result);
  return result;
}

/**
 * Resolve a Railway project (id, name, environments, services) from a slug.
 * Lookup order: session cache → Railway API list (cached) → match.
 * Throws { error, code, message } on not-found or ambiguity.
 */
export async function resolveRailwayProjectBySlug(slug) {
  const resolveKey = `railway:proj:${slug}`;
  const cached = cacheGet(resolveKey);
  if (cached) return cached;

  const listKey = 'railway:projects';
  let projects = cacheGet(listKey);
  if (!projects) {
    const data = await railwayGql(`
      query DiscoverProjects {
        projects {
          edges {
            node {
              id name
              environments { edges { node { id name } } }
              services { edges { node { id name } } }
            }
          }
        }
      }
    `, {}, 'DiscoverProjects');
    projects = (data.projects.edges || []).map(e => ({
      id: e.node.id,
      name: e.node.name,
      environments: (e.node.environments.edges || []).map(ee => ({ id: ee.node.id, name: ee.node.name })),
      services: (e.node.services.edges || []).map(ee => ({ id: ee.node.id, name: ee.node.name })),
    }));
    cacheSet(listKey, projects);
  }

  const matches = matchProjectsForSlug(projects, slug);
  if (matches.length === 0) {
    throw deployError('NOT_FOUND', `No Railway project found matching '${slug}'.`);
  }
  if (matches.length > 1) {
    throw deployError('AMBIGUOUS',
      `Multiple Railway projects match '${slug}': ` +
      `${matches.map(p => p.name).join(', ')}. Please specify a more unique name.`);
  }

  const result = matches[0];
  cacheSet(resolveKey, result);
  return result;
}
