import { buildGeneratedPromptHeader, validatePromptHeader } from '../prompt-contract.js';
// ── Deploy routes (Phase 2a modular split) ──────────────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §38
// and context/server-split-phase1-plan.md §7 (Phase 2 sequencing).
//
// Mounts on the passed Express app:
//   • POST /api/feedback                              — bug + feedback intake → Sivants API
//   • GET/POST/DELETE /deploy/vercel/*                — Vercel proxy (envs, deploys, logs, projects)
//   • GET/POST/DELETE /deploy/railway/*               — Railway proxy (envs, deploys, logs, status)
//   • GET /deploy/health, GET /deploy/health/:slug    — aggregated deployment health
//   • POST /deploy/health/:slug/draft-fix             — Apollo-drafted corrective prompt for a failed deploy
//   • GET /deploy/vault-entries/:slug                 — vault entries scoped to a project (Sync from Vault)
//
// The vercel*/railway*/getDeploymentHealth/redactDeployLogText helpers live in
// src/deploy.js and are imported directly. All-app-level deps (config, pkg,
// requireLocalhost, callSivants, resolveSivantsJwt, resolveGoogleApiKey)
// arrive via the factory params — either because they close over per-instance
// state (config, requireLocalhost) or because importing them from server.js
// would create a circular import (the module-level helpers).

import express from 'express';
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../logger.js';
import { orbitDir } from '../paths.js';
import { readRecentOrbitLogAttachment } from '../feedback-log.js';
import { prepareFeedbackDraft } from '../feedback-report.js';
import { loadVault } from '../vault.js';
import { maskDeployEnvList } from '../vault-boundary.js';
import {
  vercelListProjects, vercelGetEnvs, vercelSetEnv, vercelSyncEnvs,
  vercelDeleteEnv, vercelDeploy, vercelLatestDeployment, vercelListDeployments, vercelLogs, vercelCreateProject,
  railwayListProjects, railwayGetEnvs, railwaySetEnv, railwaySyncEnvs,
  railwayDeleteEnv, railwayDeploy, railwayStatus, railwayLogs, railwayDeployments,
  getDeploymentHealth, redactDeployLogText, deployError,
} from '../deploy.js';
import { parseCompletionEntriesAsync } from '../parser.js';
import { getAgentWorkService } from '../agent-work-service.js';

const DEPLOY_ERROR_RESPONSE = { error: 'deploy_rejected', message: 'Deployment failed. Check if your project settings or permissions are correct.' };
const SIVANTS_API_URL = process.env.SIVANTS_API_URL || 'https://api.sivants.com';

export function sanitizeDeployEnvKey(service) {
  const normalized = String(service || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const valid = normalized || '_';
  return /^[0-9]/.test(valid) ? `_${valid}` : valid;
}

function _groupVaultEnvEntries(sourceEntries) {
  const byKey = new Map();
  for (const entry of sourceEntries) {
    const sources = byKey.get(entry.key) || [];
    sources.push(entry);
    byKey.set(entry.key, sources);
  }
  const collisions = [];
  const entries = {};
  for (const [key, sources] of byKey) {
    if (sources.length > 1) collisions.push({ key, sources: sources.map(entry => entry.source) });
    else entries[key] = sources[0].value;
  }
  return { entries, collisions };
}

// #8057 — `entries` is what "Sync Env Vars" pushes without asking, so it holds
// only secrets the user scoped to this project. Global (unscoped) secrets such
// as AI provider keys stay in `sourceEntries` with scope 'global' so the
// new-project picker can still offer them for explicit, per-key selection.
export function buildVaultEnvEntries(vault, slug) {
  const sourceEntries = [];
  for (const [source, entry] of Object.entries(vault?.secrets || {})) {
    if (!entry || entry.disabled) continue;
    const projects = entry.projects || [];
    const scope = projects.length === 0 ? 'global' : projects.includes(slug) ? 'project' : null;
    if (!scope) continue;
    // Project-scoped rows are stored as `service::project::slug`; the deploy
    // key is named after the service, not the storage key.
    const service = entry.service || source.split('::project::')[0] || source;
    sourceEntries.push({ source, key: sanitizeDeployEnvKey(service), value: entry.key, scope });
  }
  const { collisions } = _groupVaultEnvEntries(sourceEntries);
  const scoped = _groupVaultEnvEntries(sourceEntries.filter(entry => entry.scope === 'project'));
  return { entries: scoped.entries, sourceEntries, collisions, syncCollisions: scoped.collisions };
}

function _deploymentTime(deployment) {
  const value = Date.parse(deployment?.createdAt || deployment?.created || '');
  return Number.isFinite(value) ? value : 0;
}

function _isReadyDeployment(deployment) {
  return ['READY', 'SUCCESS', 'SUCCEEDED', 'DEPLOYED', 'LIVE', 'COMPLETED'].includes(String(deployment?.state || deployment?.status || '').toUpperCase());
}

function _isFailedDeployment(deployment) {
  return ['ERROR', 'FAILED', 'CANCELED', 'CANCELLED', 'CRASHED', 'REMOVED'].includes(String(deployment?.state || deployment?.status || '').toUpperCase());
}

export function findDeploymentBreakBoundary(deployments) {
  const timeline = (Array.isArray(deployments) ? deployments : [])
    .filter((deployment) => deployment && typeof deployment === 'object')
    .slice()
    .sort((left, right) => _deploymentTime(left) - _deploymentTime(right));
  let lastKnownGood = null;
  for (const deployment of timeline) {
    if (_isReadyDeployment(deployment)) {
      lastKnownGood = deployment;
      continue;
    }
    if (lastKnownGood && _isFailedDeployment(deployment)) {
      return { lastKnownGood, firstBroken: deployment };
    }
  }
  return { lastKnownGood: null, firstBroken: null };
}

function _deploymentReference(deployment) {
  if (!deployment) return null;
  const revision = deployment.commitSha || deployment.commitRef || deployment.id || 'unknown revision';
  const detail = deployment.commitMessage ? ` — ${String(deployment.commitMessage).slice(0, 240)}` : '';
  return `${revision} (${deployment.state || deployment.status || 'unknown state'})${detail}`;
}

export function buildDeploymentDraftEvidence({ errorSnippet, boundary, historyAvailable = true } = {}) {
  const failureOutput = String(errorSnippet || '').trim();
  const lastKnownGood = _deploymentReference(boundary?.lastKnownGood);
  const firstBroken = _deploymentReference(boundary?.firstBroken);
  return `## Evidence gathered by Orbit

### Failure output
${failureOutput ? `The following is the verbatim redacted failing excerpt (not a diagnosis):\n\n\`\`\`text\n${failureOutput}\n\`\`\`` : 'Build logs were unavailable when this prompt was drafted. The cause is unknown; do not invent one.'}

### Deployment history boundary
${lastKnownGood && firstBroken
    ? `- Last known-good revision: ${lastKnownGood}\n- First broken revision: ${firstBroken}`
    : `- Last known-good revision: unavailable${historyAvailable ? ' in the inspected deployment history' : ' because deployment history could not be reached'}\n- First broken revision: unavailable${historyAvailable ? ' in the inspected deployment history' : ' because deployment history could not be reached'}`}

### Evidence handling
- These are observed symptoms, not a confirmed cause. Label any explanation as a hypothesis.
- Do not exclude a category of fix, including deployment-provider configuration, unless evidence above specifically rules it out.
- Verify the repair at the failed surface: obtain a successful provider deployment and confirm its production status, not only a local build.`;
}

export function attachDeploymentDraftEvidence(draftPrompt, evidence) {
  const prompt = String(draftPrompt || '').trim();
  const contextHeading = /^## Context\s*$/mi;
  if (contextHeading.test(prompt)) {
    return prompt.replace(contextHeading, (heading) => `${heading}\n\n${evidence}`);
  }
  if (validatePromptHeader(prompt).valid) {
    const lines = prompt.split(/\r?\n/);
    lines.splice(3, 0, '', evidence, '');
    return lines.join('\n');
  }
  return `${evidence}\n\n${prompt}`;
}

function deployFailedResponse(extra = {}) {
  return { ...extra, ...DEPLOY_ERROR_RESPONSE };
}

// On the first successful health check for a project, persist the matched project ID
// (and for Railway: environment_id + service_id) to services.{provider} in config.
// This ensures the Git/Deploy dropdown auto-selects the correct project on next open.
// saveFn is saveDeployServiceConfigIfMissing from server.js (guards against repeated writes).
function _persistHealthMatchToServices(slug, project, health, saveFn) {
  if (!saveFn || !health || !health.provider || health.status === 'not_configured') return;
  if (health.provider === 'vercel') {
    const id = project?.services?.vercel?.project_id
      || project?.vercelProjectId || project?.vercel_project_id
      || project?.vercel?.projectId || project?.vercel?.project_id;
    if (id) saveFn(slug, 'vercel', { project_id: id });
  } else if (health.provider === 'railway') {
    const id = project?.services?.railway?.project_id
      || project?.railwayProjectId || project?.railway_project_id
      || project?.railway?.projectId || project?.railway?.project_id;
    const envId = project?.services?.railway?.environment_id
      || project?.railwayEnvironmentId || project?.railway_environment_id;
    const svcId = project?.services?.railway?.service_id
      || project?.railwayServiceId || project?.railway_service_id;
    if (id) saveFn(slug, 'railway', { project_id: id, ...(envId && { environment_id: envId }), ...(svcId && { service_id: svcId }) });
  }
}

export function mountDeployRoutes({
  app,
  config,
  pkg,
  requireLocalhost,
  callSivants,
  resolveSivantsJwt,
  resolveGoogleApiKey,
  saveDeployServiceConfigIfMissing,
  getHealth = getDeploymentHealth,
  listVercelDeployments = vercelListDeployments,
  listRailwayDeployments = railwayDeployments,
  feedbackFetch = fetch,
  feedbackQueueDir = orbitDir,
  readRecentFeedbackLog = readRecentOrbitLogAttachment,
}) {
  // ==========================================================================
  // Feedback / Bug Report API  (POST /api/feedback)
  // ==========================================================================
  app.post('/api/feedback', requireLocalhost, express.json({ limit: '12mb' }), async (req, res) => {
    const { type, screenshotBase64, email, draftOnly } = req.body || {};
    const draft = prepareFeedbackDraft(req.body || {});
    const { title, description, includeRecentLog } = draft;
    if (!title || !description) return res.status(400).json({ error: 'Title and description are required.' });
    // The existing endpoint also prepares error-surface drafts. This performs no
    // upload, issue creation, persistence, or notification; the user must still
    // press Send Report to cross the machine boundary.
    if (draftOnly === true) return res.json({ success: true, draft });
    const feedbackType = type === 'feedback' ? 'feedback' : 'bug';
    const timestamp = new Date().toISOString();
    const version = pkg.version || 'unknown';
    const platform = process.platform;

    let recentLogText = '';
    if (includeRecentLog) {
      try {
        const recentLog = includeRecentLog && typeof includeRecentLog === 'object'
          ? { found: true, content: includeRecentLog.content }
          : await readRecentFeedbackLog();
        recentLogText = recentLog.found && recentLog.content ? recentLog.content : '';
      } catch (err) {
        log(`[feedback] recent activity read error: ${err.message}`);
      }
    }

    const payload = {
      type: feedbackType,
      title,
      description,
      email,
      version,
      platform,
      timestamp,
      screenshotBase64: screenshotBase64 || null,
      ...(recentLogText ? { recentLog: recentLogText } : {}),
    };
    const saveLocally = (message) => {
      try {
        if (!existsSync(feedbackQueueDir)) mkdirSync(feedbackQueueDir, { recursive: true });
        appendFileSync(join(feedbackQueueDir, 'feedback-queue.jsonl'), `${JSON.stringify(payload)}\n`, 'utf8');
      } catch (writeErr) {
        log(`[feedback] local fallback write failed: ${writeErr.message}`);
      }
      return res.json({ success: false, savedLocally: true, message });
    };

    // Resolve the signed-in Sivants session before crossing the network.
    let jwt = null;
    try {
      jwt = await resolveSivantsJwt();
    } catch (err) {
      log(`[feedback] Sivants session lookup failed: ${err.message}; saved locally`);
      return saveLocally('Could not send your report; it was saved on your computer.');
    }
    if (!jwt) {
      log('[feedback] Sivants API send skipped: no signed-in session; saved locally');
      return saveLocally('Sign in to send reports; this one was saved on your computer.');
    }

    try {
      const apiRes = await feedbackFetch(`${SIVANTS_API_URL}/orbit/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      if (!apiRes.ok) throw new Error(`Sivants API ${apiRes.status}`);
      const data = await apiRes.json();
      const issueUrl = data.issueUrl || data.issue_url || '';
      log(`[feedback] Sivants API send OK: status=${apiRes.status} issueUrl=${issueUrl || 'none'}`);
      return res.json({ success: true, issueUrl });
    } catch (err) {
      log(`[feedback] Sivants API send failed: ${err.message}; saved locally`);
      return saveLocally('Could not send your report; it was saved on your computer.');
    }
  });

  app.get('/api/feedback/recent-log-preview', requireLocalhost, async (_req, res) => {
    try {
      const recentLog = await readRecentFeedbackLog();
      return res.json({ ok: true, found: recentLog.found, lineCount: recentLog.lineCount, maxLines: 500 });
    } catch (err) {
      log(`[feedback] recent activity preview error: ${err.message}`);
      return res.status(500).json({ ok: false, error: 'Could not prepare recent activity.' });
    }
  });

  // ==========================================================================
  // Deploy Integration REST Endpoints (Vercel + Railway)
  // ==========================================================================

  // Vercel endpoints
  app.get('/deploy/vercel/projects', requireLocalhost, async (_req, res) => {
    try { res.json(await vercelListProjects()); }
    catch (err) { log(`[deploy] Vercel projects failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/vercel/projects/:projectId/envs', requireLocalhost, async (req, res) => {
    try { res.json(maskDeployEnvList(await vercelGetEnvs(req.params.projectId))); }
    catch (err) { log(`[deploy] Vercel envs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/vercel/projects/:projectId/envs', requireLocalhost, async (req, res) => {
    try { res.json(await vercelSetEnv(req.params.projectId, req.body.key, req.body.value, req.body.targets)); }
    catch (err) { log(`[deploy] Vercel set env failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/vercel/projects/:projectId/sync-envs', requireLocalhost, async (req, res) => {
    try { res.json(await vercelSyncEnvs(req.params.projectId, req.body.envMap)); }
    catch (err) { log(`[deploy] Vercel sync envs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.delete('/deploy/vercel/projects/:projectId/envs/:envId', requireLocalhost, async (req, res) => {
    try { res.json(await vercelDeleteEnv(req.params.projectId, req.params.envId)); }
    catch (err) { log(`[deploy] Vercel delete env failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/vercel/projects/:projectId/deploy', requireLocalhost, async (req, res) => {
    try { res.json(await vercelDeploy(req.params.projectId)); }
    catch (err) { log(`[deploy] Vercel deploy failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/vercel/projects/:projectId/latest', requireLocalhost, async (req, res) => {
    try { res.json(await vercelLatestDeployment(req.params.projectId)); }
    catch (err) { log(`[deploy] Vercel latest failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/vercel/projects/:projectId/logs', requireLocalhost, async (req, res) => {
    try { res.json(await vercelLogs(req.params.projectId, req.query.deploymentId || null, Number(req.query.lines || 200))); }
    catch (err) { log(`[deploy] Vercel logs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/vercel/create-project', requireLocalhost, async (req, res) => {
    try { res.json(await vercelCreateProject(req.body.name, req.body.framework)); }
    catch (err) { log(`[deploy] Vercel create project failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });

  // Railway endpoints
  app.get('/deploy/railway/projects', requireLocalhost, async (_req, res) => {
    try { res.json(await railwayListProjects()); }
    catch (err) { log(`[deploy] Railway projects failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/railway/envs', requireLocalhost, async (req, res) => {
    try { res.json(maskDeployEnvList(await railwayGetEnvs(req.query.projectId, req.query.environmentId, req.query.serviceId))); }
    catch (err) { log(`[deploy] Railway envs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/railway/envs', requireLocalhost, async (req, res) => {
    try { res.json(await railwaySetEnv(req.body.projectId, req.body.environmentId, req.body.serviceId, req.body.key, req.body.value)); }
    catch (err) { log(`[deploy] Railway set env failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/railway/sync-envs', requireLocalhost, async (req, res) => {
    try { res.json(await railwaySyncEnvs(req.body.projectId, req.body.environmentId, req.body.serviceId, req.body.envMap)); }
    catch (err) { log(`[deploy] Railway sync envs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.delete('/deploy/railway/envs', requireLocalhost, async (req, res) => {
    try { res.json(await railwayDeleteEnv(req.body.projectId, req.body.environmentId, req.body.serviceId, req.body.key)); }
    catch (err) { log(`[deploy] Railway delete env failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.post('/deploy/railway/deploy', requireLocalhost, async (req, res) => {
    try { res.json(await railwayDeploy(req.body.projectId, req.body.serviceId, req.body.environmentId)); }
    catch (err) { log(`[deploy] Railway deploy failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/railway/status', requireLocalhost, async (req, res) => {
    try { res.json(await railwayStatus(req.query.projectId, req.query.serviceId)); }
    catch (err) { log(`[deploy] Railway status failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });
  app.get('/deploy/railway/logs', requireLocalhost, async (req, res) => {
    try { res.json(await railwayLogs(req.query.projectId, req.query.serviceId, Number(req.query.lines || 200), req.query.environmentId || null)); }
    catch (err) { log(`[deploy] Railway logs failed: ${err.message}`); res.status(500).json(deployFailedResponse()); }
  });

  app.get('/deploy/health', async (_req, res) => {
    const entries = await Promise.all(Object.entries(config.projects || {}).map(async ([slug, project]) => {
      try {
        const health = await getHealth(project);
        _persistHealthMatchToServices(slug, project, health, saveDeployServiceConfigIfMissing);
        return [slug, health];
      } catch (err) {
        log(`[deploy-health] ${slug}: ${err.message}`);
        const structured = deployError(err.code || 'HEALTH_ERROR', DEPLOY_ERROR_RESPONSE.message);
        return [slug, {
          provider: null,
          status: 'unknown',
          checkedAt: new Date().toISOString(),
          code: structured.code,
          message: structured.message,
        }];
      }
    }));
    res.json(Object.fromEntries(entries));
  });

  app.get('/deploy/health/:slug', async (req, res) => {
    const slug = req.params.slug;
    const project = config.projects?.[slug];
    if (!project) return res.status(404).json({ error: true, message: `Project '${slug}' not found.` });
    try {
      const health = await getHealth(project, { includeLogs: req.query.logs === '1' });
      _persistHealthMatchToServices(slug, project, health, saveDeployServiceConfigIfMissing);
      res.json(health);
    } catch (err) {
      log(`[deploy-health] ${slug}: ${err.message}`);
      res.json({ provider: null, status: 'unknown', checkedAt: new Date().toISOString(), message: 'Deployment status unavailable.' });
    }
  });

  app.post('/deploy/health/:slug/draft-fix', requireLocalhost, express.json(), async (req, res) => {
    const slug = req.params.slug;
    const project = config.projects?.[slug];
    if (!project) return res.status(404).json({ error: true, message: `Project '${slug}' not found.` });
    const safeHealth = req.body?.health && typeof req.body.health === 'object'
      ? req.body.health
      : await getHealth(project).catch(() => null);
    const fullHealth = await getHealth(project, { includeLogs: true }).catch(() => safeHealth);
    const redactedSnippet = redactDeployLogText(fullHealth?.errorSnippet || safeHealth?.errorSnippet || '').slice(0, 2500);
    const projectName = project.display_name || project.project || slug;
    const vercelProjectId = project?.services?.vercel?.project_id
      || project?.vercelProjectId || project?.vercel_project_id
      || project?.vercel?.projectId || project?.vercel?.project_id;
    const railwayProjectId = project?.services?.railway?.project_id
      || project?.railwayProjectId || project?.railway_project_id
      || project?.railway?.projectId || project?.railway?.project_id;
    const railwayServiceId = project?.services?.railway?.service_id
      || project?.railwayServiceId || project?.railway_service_id
      || project?.railway?.serviceId || project?.railway?.service_id;
    let deploymentHistoryAvailable = Boolean(vercelProjectId || (railwayProjectId && railwayServiceId));
    let deploymentBoundary = { lastKnownGood: null, firstBroken: null };
    if (vercelProjectId) {
      try {
        deploymentBoundary = findDeploymentBreakBoundary(
          await listVercelDeployments(vercelProjectId, 20, { allowCachedToken: true }),
        );
      } catch {
        deploymentHistoryAvailable = false;
      }
    } else if (railwayProjectId && railwayServiceId) {
      try {
        const result = await listRailwayDeployments(railwayProjectId, railwayServiceId);
        deploymentBoundary = findDeploymentBreakBoundary(result?.deployments || result);
      } catch {
        deploymentHistoryAvailable = false;
      }
    }
    const evidence = buildDeploymentDraftEvidence({
      errorSnippet: redactedSnippet,
      boundary: deploymentBoundary,
      historyAvailable: deploymentHistoryAvailable,
    });

    let recentCompletion = null;
    try {
      const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
      const entries = await parseCompletionEntriesAsync(logPath, 1);
      recentCompletion = entries?.[0] || null;
    } catch { /* proceed without completion context */ }

    // #8582 — no model drafts this any more. The button gets a ready-made fix
    // prompt built from the same evidence, and the drafting job is recorded
    // for the connected agent; a finished agent draft is returned instead
    // when one exists for this deployment.
    const provider = safeHealth?.provider || fullHealth?.provider || 'unknown';
    const deploymentId = safeHealth?.latestDeploymentId || fullHealth?.latestDeploymentId || 'unknown';
    const failureSummary = safeHealth?.failureReason || fullHealth?.failureReason || safeHealth?.message || 'Deployment failed';
    const historyLine = (label, deployment) => `- ${label}: ${_deploymentReference(deployment) || (deploymentHistoryAvailable ? 'unavailable in the inspected history' : 'unavailable because history could not be reached')}`;
    const evidenceText = [
      `Project: ${projectName} (${slug})`,
      `Provider: ${provider}`,
      `Deployment status: ${safeHealth?.status || fullHealth?.status || 'failed'}`,
      `Deployment ID: ${deploymentId}`,
      `Failure summary: ${failureSummary}`,
      '',
      'Redacted relevant log snippet:',
      redactedSnippet || '(no snippet available)',
      '',
      'Deployment history boundary:',
      historyLine('Last known-good', deploymentBoundary.lastKnownGood),
      historyLine('First broken', deploymentBoundary.firstBroken),
      '',
      'Recent completion:',
      recentCompletion ? `#${recentCompletion.number} — ${recentCompletion.description || ''}\nNotes: ${(recentCompletion.notes || '').slice(0, 1200)}` : '(none available)',
    ].join('\n');
    const readyPrompt = [
      `[${projectName}] Prompt #NEXT — Fix: deployment failure`,
      'complexity: medium',
      'audit: false',
      '',
      '## Context',
      'The latest deployment failed. Use the evidence below as the starting point. The cause is unknown unless the evidence proves it; label any proposed cause as a hypothesis.',
      '',
      evidenceText,
      '',
      '## Task',
      'Investigate and fix the observed deployment failure. Treat deployment-provider configuration and repository code as possible areas unless the evidence rules one out.',
      '',
      '## Verification',
      '- Run relevant syntax/build checks',
      '- Confirm a new provider deployment succeeds and the production surface is healthy',
      '- Confirm no secrets are written to logs, UI, or completion notes',
      '- Commit all changes with a descriptive message referencing #NEXT',
    ].join('\n');
    try {
      const agentWork = getAgentWorkService();
      const target = `deployment:${deploymentId}`;
      const done = agentWork.latestResult({ project: slug, kind: 'deploy_analysis', target });
      const recorded = done?.result?.draftPrompt ? null : agentWork.record({
        project: slug,
        kind: 'deploy_analysis',
        target,
        input: { project: slug, projectName, evidence: evidenceText, readyPrompt },
      });
      const draft = done?.result?.draftPrompt || readyPrompt;
      res.json({
        draftPrompt: attachDeploymentDraftEvidence(buildGeneratedPromptHeader(draft, { project: projectName, title: 'Fix deployment failure', complexity: 'medium' }), evidence),
        source: done ? 'agent' : 'ready_made',
        agentWork: done ? { id: done.id, status: done.status } : recorded?.receipt || null,
        agentPrompt: recorded?.prompt || null,
      });
    } catch (err) {
      res.status(500).json(deployFailedResponse());
    }
  });

  // Vault entries for a project slug (for "Sync from Vault" feature)
  app.get('/deploy/vault-entries/:slug', requireLocalhost, (req, res) => {
    try {
      const vault = loadVault();
      res.json(buildVaultEnvEntries(vault, req.params.slug));
    } catch (err) {
      res.status(500).json(deployFailedResponse());
    }
  });
}
