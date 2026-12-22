// ============================================================
// Orbit — GitHub Issues routes (#2653a)
// ============================================================
// Mounts the read endpoints, the manual sync trigger, the dismiss endpoint,
// and the webhook receiver. The webhook receiver MUST use a raw body parser
// because HMAC-SHA256 verification has to run against the exact bytes GitHub
// signed; an express.json() parse would mutate whitespace and break signatures.

import express from 'express';
import { getSecret } from '../vault.js';
import { githubWebhookVerify, computeBodyExcerpt } from '../github.js';
import {
  syncProjectIssues,
  getIssuesForProject,
  getAllIssues,
  dismissCorrelation,
  detectCorrelations,
} from '../github-issues-sync.js';
import { getDb } from '../queue.js';

const HANDLED_ISSUE_ACTIONS = new Set([
  'opened', 'closed', 'reopened', 'labeled', 'unlabeled', 'assigned', 'unassigned',
]);

function getProjectConfig(loadConfig, slug) {
  try {
    const cfg = loadConfig();
    return cfg?.projects?.[slug] || null;
  } catch {
    return null;
  }
}

function applyWebhookUpsert(projectSlug, issue) {
  const db = getDb();
  const now = Date.now();
  const createdAt = Date.parse(issue.created_at || '') || now;
  const closedAt = issue.closed_at ? (Date.parse(issue.closed_at) || null) : null;
  db.prepare(`
    INSERT INTO github_issues
      (project_slug, issue_number, title, body, body_excerpt, state,
       labels, assignees, apollo_assigned, notified,
       created_at, closed_at, html_url, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    ON CONFLICT(project_slug, issue_number) DO UPDATE SET
      title        = excluded.title,
      state        = excluded.state,
      labels       = excluded.labels,
      assignees    = excluded.assignees,
      body         = excluded.body,
      body_excerpt = excluded.body_excerpt,
      closed_at    = excluded.closed_at,
      html_url     = excluded.html_url,
      fetched_at   = excluded.fetched_at
  `).run(
    projectSlug,
    issue.number,
    issue.title || '',
    issue.body || '',
    computeBodyExcerpt(issue.body || ''),
    issue.state || 'open',
    JSON.stringify((issue.labels || []).map(l => ({ name: l.name || '', color: l.color || null }))),
    JSON.stringify((issue.assignees || []).map(a => a?.login || '').filter(Boolean)),
    createdAt,
    closedAt,
    issue.html_url || '',
    now,
  );
}

export function mountGithubIssuesRoutes({ app, loadConfig, broadcastDeployEvent, requireLocalhost = (_q, _r, n) => n() }) {
  // GET /api/github-issues/all — cross-project cached snapshot
  app.get('/api/github-issues/all', (req, res) => {
    const state = String(req.query.state || 'all');
    const payload = getAllIssues(state);
    res.json({ ok: true, ...payload });
  });

  // GET /api/github-issues/:projectSlug?state=open|closed|all&scope=project|all
  app.get('/api/github-issues/:projectSlug', (req, res) => {
    const { projectSlug } = req.params;
    const state = String(req.query.state || 'all');
    const scope = String(req.query.scope || 'project');
    const payload = scope === 'all' ? getAllIssues(state) : getIssuesForProject(projectSlug, state);
    res.json({ ok: true, ...payload });
  });

  // POST /api/github-issues/sync/:projectSlug — manual trigger
  app.post('/api/github-issues/sync/:projectSlug', requireLocalhost, express.json(), async (req, res) => {
    const { projectSlug } = req.params;
    const projectConfig = getProjectConfig(loadConfig, projectSlug);
    if (!projectConfig) return res.status(404).json({ ok: false, error: `Project '${projectSlug}' not found.` });
    if (!projectConfig.github_repo) {
      return res.status(400).json({ ok: false, error: `Project '${projectSlug}' has no github_repo in config.` });
    }
    try {
      const result = await syncProjectIssues(projectSlug, projectConfig);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // POST /api/github-issues/correlations/dismiss
  app.post('/api/github-issues/correlations/dismiss', requireLocalhost, express.json(), (req, res) => {
    const { id, reason } = req.body || {};
    if (!id) return res.status(400).json({ ok: false, error: '"id" is required.' });
    const ok = dismissCorrelation(id, reason);
    res.json({ ok });
  });

  // POST /api/webhook/github/:projectSlug — GitHub webhook receiver.
  // Uses express.raw so the HMAC-SHA256 verify runs over the exact bytes
  // GitHub signed. express.json() would mutate whitespace and break the
  // signature comparison.
  app.post(
    '/api/webhook/github/:projectSlug',
    express.raw({ type: () => true, limit: '5mb' }),
    async (req, res) => {
      const { projectSlug } = req.params;
      const projectConfig = getProjectConfig(loadConfig, projectSlug);
      if (!projectConfig) return res.status(404).json({ ok: false, error: 'project not found' });

      // Vault key precedence: project-specific secret wins over the global
      // fallback. Both stored unencrypted in vault — the project-specific key
      // is just `github_webhook_secret_${slug}`; the global is the literal
      // `github_webhook_secret`. Never collapse to a single lookup — the
      // fallback is what lets a single shared App secret service every project.
      const secret = getSecret(`github_webhook_secret_${projectSlug}`) || getSecret('github_webhook_secret');
      if (!secret) return res.status(401).json({ ok: false, error: 'webhook secret not configured' });

      const signature = req.header('x-hub-signature-256') || '';
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''), 'utf8');
      if (!githubWebhookVerify(secret, rawBody, signature)) {
        return res.status(401).json({ ok: false, error: 'signature mismatch' });
      }

      const eventType = req.header('x-github-event') || '';
      if (eventType === 'ping') {
        return res.status(200).json({ ok: true, pong: true });
      }

      let payload = null;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ ok: false, error: 'invalid json' });
      }

      if (eventType === 'issues') {
        const action = String(payload?.action || '');
        if (!HANDLED_ISSUE_ACTIONS.has(action)) {
          return res.status(200).json({ ok: true, skipped: action });
        }
        const issue = payload?.issue;
        if (!issue || typeof issue.number !== 'number') {
          return res.status(200).json({ ok: true, skipped: 'no issue body' });
        }
        try {
          applyWebhookUpsert(projectSlug, issue);
          await detectCorrelations(projectSlug, issue.number, projectConfig);
        } catch (err) {
          // Persist failures are non-fatal at the webhook layer — log and ack.
          console.warn(`[github-webhook] upsert/correlation failed for #${issue.number}: ${err.message}`);
        }
        try {
          if (typeof broadcastDeployEvent === 'function') {
            const counts = countsFor(projectSlug);
            broadcastDeployEvent({ type: 'github-issues-updated', projectSlug, counts });
            broadcastDeployEvent({
              type: 'github-webhook-status',
              projectSlug,
              status: 'live',
              lastDeliveryAt: Date.now(),
            });
          }
        } catch { /* SSE failure must not 500 the webhook */ }
        return res.status(200).json({ ok: true });
      }

      // Unknown / unhandled event types still ACK 200 so GitHub doesn't retry.
      return res.status(200).json({ ok: true, ignored: eventType });
    },
  );
}

function countsFor(projectSlug) {
  const db = getDb();
  const openRow = db.prepare(
    `SELECT COUNT(*) AS n FROM github_issues WHERE project_slug = ? AND state = 'open'`,
  ).get(projectSlug);
  const linkedRow = db.prepare(
    `SELECT COUNT(DISTINCT issue_number) AS n FROM issue_correlations
     WHERE project_slug = ? AND user_dismissed = 0`,
  ).get(projectSlug);
  return { open: openRow?.n || 0, linked: linkedRow?.n || 0 };
}
