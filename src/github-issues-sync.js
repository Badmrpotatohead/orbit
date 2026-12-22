// ============================================================
// Orbit — GitHub Issues sync + correlation (#2653a)
// ============================================================
// Pulls open/closed issues from GitHub into the SQLite cache, runs three
// independent correlation paths against shipped prompts, and emits SSE
// events through the broadcastDeployEvent function passed in at boot.
//
// Routes consume:
//   getIssuesForProject, getAllIssues  → cached list reads (ORDER BY fetched_at DESC LIMIT 200)
//   syncProjectIssues                  → manual or webhook-triggered upsert
//   detectCorrelations                 → three independent try/catch paths
//   dismissCorrelation                 → user dismiss
//   startIssuePolling / stopIssuePolling → 60s poller, interval refs tracked
//
// Notification trigger uses an atomic UPDATE … WHERE notified = 0 so a
// concurrent webhook + poll never double-notifies for the same issue row.

import { randomUUID } from 'node:crypto';
import { getDb } from './queue.js';
import {
  githubIssuesFull,
  githubIssueCommitFiles,
  computeBodyExcerpt,
  getGithubRateLimitState,
  isGithubCoreBudgetPaused,
} from './github.js';
import { getGitHubConnectionStatus } from './auth/github-connection-state.js';

const POLL_INTERVAL_MS = 60_000;
const TEMPORAL_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEFAULT_NOTIFY_REGEX = /^(bug|critical|error|crash|p0|severity:high)$/i;
const ROW_LIMIT = 200;

const _intervals = new Map(); // projectSlug → interval handle
const _polling = new Set(); // prevent overlapping ticks for the same project
const _broadcastRef = { fn: null };

export function setBroadcastDeployEvent(fn) {
  _broadcastRef.fn = typeof fn === 'function' ? fn : null;
}

function emit(event) {
  try {
    if (_broadcastRef.fn) _broadcastRef.fn(event);
  } catch { /* SSE failures must not break sync */ }
}

function notifyRegexFor(projectConfig) {
  const raw = projectConfig?.github?.notification_trigger_regex;
  if (typeof raw === 'string' && raw.trim()) {
    try { return new RegExp(raw, 'i'); } catch { /* fall through */ }
  }
  return DEFAULT_NOTIFY_REGEX;
}

function toEpochMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function rowToIssue(row) {
  if (!row) return null;
  let labels = []; let assignees = [];
  try { labels = JSON.parse(row.labels || '[]'); } catch { labels = []; }
  try { assignees = JSON.parse(row.assignees || '[]'); } catch { assignees = []; }
  return {
    id: row.id,
    projectSlug: row.project_slug,
    number: row.issue_number,
    title: row.title,
    body: row.body,
    bodyExcerpt: row.body_excerpt,
    state: row.state,
    labels,
    assignees,
    apolloAssigned: !!row.apollo_assigned,
    notified: !!row.notified,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    htmlUrl: row.html_url,
    fetchedAt: row.fetched_at,
  };
}

function correlationsForIssues(projectSlug, issueNumbers) {
  if (!issueNumbers.length) return [];
  const db = getDb();
  const placeholders = issueNumbers.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT * FROM issue_correlations
     WHERE project_slug = ? AND issue_number IN (${placeholders})
       AND user_dismissed = 0
     ORDER BY detected_at DESC`,
  ).all(projectSlug, ...issueNumbers);
  return rows.map(r => {
    let matched = [];
    try { matched = JSON.parse(r.matched_files || '[]'); } catch { matched = []; }
    return {
      id: r.id,
      projectSlug: r.project_slug,
      issueNumber: r.issue_number,
      issueUrl: r.issue_url,
      promptNumber: r.prompt_number,
      promptUuid: r.prompt_uuid,
      confidence: r.confidence,
      matchReason: r.match_reason,
      matchedFiles: matched,
      detectedAt: r.detected_at,
    };
  });
}

export function getIssuesForProject(projectSlug, state = 'all') {
  if (!projectSlug) return { issues: [], correlations: [] };
  const db = getDb();
  let sql = `SELECT * FROM github_issues WHERE project_slug = ?`;
  const args = [projectSlug];
  if (state && state !== 'all') {
    sql += ` AND state = ?`;
    args.push(state);
  }
  sql += ` ORDER BY fetched_at DESC LIMIT ${ROW_LIMIT}`;
  const rows = db.prepare(sql).all(...args).map(rowToIssue);
  const correlations = correlationsForIssues(projectSlug, rows.map(r => r.number));
  return { issues: rows, correlations };
}

export function getAllIssues(state = 'all') {
  const db = getDb();
  let sql = `SELECT * FROM github_issues`;
  const args = [];
  if (state && state !== 'all') {
    sql += ` WHERE state = ?`;
    args.push(state);
  }
  sql += ` ORDER BY fetched_at DESC LIMIT ${ROW_LIMIT}`;
  const rows = db.prepare(sql).all(...args).map(rowToIssue);
  const bySlug = new Map();
  for (const issue of rows) {
    if (!bySlug.has(issue.projectSlug)) bySlug.set(issue.projectSlug, []);
    bySlug.get(issue.projectSlug).push(issue.number);
  }
  const correlations = [];
  for (const [slug, numbers] of bySlug) {
    correlations.push(...correlationsForIssues(slug, numbers));
  }
  return { issues: rows, correlations };
}

// Atomic single-statement notify gate. Returns true exactly once per issue row,
// even if a webhook fire and the 60s poller race against each other. Never
// replace with a two-step read-then-write — that's the bug this guards against.
function tryMarkNotified(projectSlug, issueNumber) {
  const db = getDb();
  const info = db.prepare(
    `UPDATE github_issues SET notified = 1
     WHERE issue_number = ? AND project_slug = ? AND notified = 0`,
  ).run(issueNumber, projectSlug);
  return info.changes === 1;
}

function maybeNotify(projectSlug, projectConfig, issue) {
  const regex = notifyRegexFor(projectConfig);
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  const triggered = labels.some(l => regex.test(String(l?.name || '')));
  if (!triggered) return;
  if (!tryMarkNotified(projectSlug, issue.number)) return;
  emit({
    type: 'github-issue-notified',
    projectSlug,
    issue: {
      number: issue.number,
      title: issue.title,
      labels: labels.map(l => l?.name).filter(Boolean),
    },
  });
}

export async function syncProjectIssues(projectSlug, projectConfig, { polling = false } = {}) {
  if (!projectSlug || !projectConfig?.github_repo) {
    return { added: 0, updated: 0, errors: ['Project missing github_repo'] };
  }
  const repo = projectConfig.github_repo;
  const errors = [];
  let added = 0;
  let updated = 0;
  const db = getDb();
  // Note the explicit column list in DO UPDATE SET — `notified` and
  // `apollo_assigned` are intentionally omitted so an atomic notify or an
  // Apollo assignment is never wiped by the next poll cycle.
  const upsert = db.prepare(`
    INSERT INTO github_issues
      (project_slug, issue_number, title, body, body_excerpt, state,
       labels, assignees, apollo_assigned, notified,
       created_at, updated_at, closed_at, html_url, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)
    ON CONFLICT(project_slug, issue_number) DO UPDATE SET
      title        = excluded.title,
      state        = excluded.state,
      labels       = excluded.labels,
      assignees    = excluded.assignees,
      body         = excluded.body,
      body_excerpt = excluded.body_excerpt,
      updated_at = excluded.updated_at,
      -- Legacy rows have no correlation watermark. Their last fetch already
      -- observed older updates; only updates newer than that fetch need work.
      correlated_updated_at = CASE
        WHEN github_issues.updated_at IS NULL
         AND github_issues.correlated_updated_at IS NULL
         AND excluded.updated_at <= github_issues.fetched_at
        THEN excluded.updated_at
        ELSE github_issues.correlated_updated_at
      END,
      closed_at    = excluded.closed_at,
      html_url     = excluded.html_url,
      fetched_at   = excluded.fetched_at
  `);
  const existsStmt = db.prepare(
    `SELECT 1 FROM github_issues WHERE project_slug = ? AND issue_number = ?`,
  );
  for (const state of ['open', 'closed']) {
    if (polling && isGithubCoreBudgetPaused()) break;
    const saved = db.prepare(
      `SELECT repo, etag FROM github_issue_list_etags WHERE project_slug = ? AND state = ?`,
    ).get(projectSlug, state);
    let response;
    try {
      response = await githubIssuesFull(repo, state, projectConfig, saved?.repo === repo ? saved.etag : null);
    } catch (err) {
      errors.push(`${state} fetch failed: ${err?.message || err}`);
      continue;
    }
    if (response.notModified) continue;
    const now = Date.now();
    let stateFailed = false;
    for (const issue of response.issues) {
      try {
        const isNew = !existsStmt.get(projectSlug, issue.number);
        upsert.run(
          projectSlug,
          issue.number,
          issue.title || '',
          issue.body || '',
          computeBodyExcerpt(issue.body || ''),
          issue.state || state,
          JSON.stringify(issue.labels || []),
          JSON.stringify(issue.assignees || []),
          toEpochMs(issue.created_at) ?? now,
          toEpochMs(issue.updated_at) ?? toEpochMs(issue.created_at) ?? now,
          toEpochMs(issue.closed_at),
          issue.url || '',
          now,
        );
        if (isNew) added++; else updated++;
        maybeNotify(projectSlug, projectConfig, issue);
      } catch (err) {
        stateFailed = true;
        errors.push(`issue #${issue.number}: ${err.message}`);
      }
    }
    if (!stateFailed) {
      if (response.etag) {
        db.prepare(`INSERT INTO github_issue_list_etags (project_slug, state, repo, etag)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(project_slug, state) DO UPDATE SET repo = excluded.repo, etag = excluded.etag`)
          .run(projectSlug, state, repo, response.etag);
      } else {
        db.prepare(`DELETE FROM github_issue_list_etags WHERE project_slug = ? AND state = ?`)
          .run(projectSlug, state);
      }
    }
  }

  const rateState = getGithubRateLimitState();
  if (isGithubCoreBudgetPaused()) {
    emit({
      type: 'github-webhook-status',
      projectSlug,
      status: 'rate-limited',
      lastDeliveryAt: rateState.deliveryAt || Date.now(),
      resetAt: rateState.resetAt,
    });
  } else {
    const counts = countsFor(projectSlug);
    emit({ type: 'github-issues-updated', projectSlug, counts });
  }
  return { added, updated, errors, needsReconnect: getGitHubConnectionStatus().needsReconnect === true };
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

export function stopIssuePolling(projectSlug) {
  const handle = _intervals.get(projectSlug);
  if (handle) {
    clearInterval(handle);
    _intervals.delete(projectSlug);
  }
}

export function startIssuePolling(projectSlug, projectConfig) {
  if (!projectSlug) return;
  // Stop any prior interval before installing a new one so the Map only ever
  // holds one handle per project (otherwise the GC loses the previous ref and
  // it leaks under the table for the lifetime of the process).
  stopIssuePolling(projectSlug);
  const tick = async () => {
    if (_polling.has(projectSlug) || isGithubCoreBudgetPaused()) return;
    _polling.add(projectSlug);
    try {
      await syncProjectIssues(projectSlug, projectConfig, { polling: true });
      if (isGithubCoreBudgetPaused()) return;
      const db = getDb();
      const pending = db.prepare(
        `SELECT issue_number, updated_at FROM github_issues
         WHERE project_slug = ? AND updated_at IS NOT NULL
           AND (correlated_updated_at IS NULL OR correlated_updated_at != updated_at)`,
      ).all(projectSlug);
      for (const r of pending) {
        if (isGithubCoreBudgetPaused()) break;
        try {
          const completed = await detectCorrelations(projectSlug, r.issue_number, projectConfig);
          if (completed) db.prepare(
            `UPDATE github_issues SET correlated_updated_at = ?
             WHERE project_slug = ? AND issue_number = ? AND updated_at = ?`,
          ).run(r.updated_at, projectSlug, r.issue_number, r.updated_at);
        }
        catch { /* per-issue isolation already handled inside */ }
      }
    } catch { /* never let one bad cycle kill the poller */ }
    finally { _polling.delete(projectSlug); }
  };
  const handle = setInterval(tick, POLL_INTERVAL_MS);
  if (typeof handle.unref === 'function') handle.unref();
  _intervals.set(projectSlug, handle);
  // Fire one cycle immediately so a freshly-started project has data quickly.
  void tick();
}

// ── Correlation detection ───────────────────────────────────────────────────

const FILE_PATH_RE = /(?:^|[\s`("'])([A-Za-z0-9_./\\-]{2,}\.[A-Za-z0-9]{1,8})(?=[\s`)"',]|$)/g;

function extractFilePaths(text) {
  if (!text) return [];
  const out = new Set();
  const src = String(text);
  let m;
  while ((m = FILE_PATH_RE.exec(src))) {
    const candidate = m[1].replace(/\\/g, '/');
    if (candidate.length < 4) continue;
    if (candidate.includes('..')) continue;
    out.add(candidate);
  }
  return Array.from(out);
}

function getShippedPrompts(projectSlug) {
  const db = getDb();
  return db.prepare(
    `SELECT id, prompt_number, content, started_at, completed_at, created_at
     FROM prompts
     WHERE project = ? AND prompt_number IS NOT NULL
     ORDER BY id DESC LIMIT 200`,
  ).all(projectSlug);
}

function upsertCorrelation(row) {
  const db = getDb();
  // Skip dismissed rows entirely — never re-resurrect after a user dismiss.
  const existing = db.prepare(
    `SELECT id, user_dismissed FROM issue_correlations
     WHERE project_slug = ? AND issue_number = ? AND prompt_number = ? AND match_reason = ?`,
  ).get(row.projectSlug, row.issueNumber, row.promptNumber, row.matchReason);
  if (existing) {
    if (existing.user_dismissed) return;
    db.prepare(
      `UPDATE issue_correlations
       SET issue_url = ?, prompt_uuid = ?, confidence = ?,
           matched_files = ?, detected_at = ?
       WHERE id = ?`,
    ).run(
      row.issueUrl, row.promptUuid, row.confidence,
      JSON.stringify(row.matchedFiles || []), row.detectedAt,
      existing.id,
    );
    return;
  }
  db.prepare(
    `INSERT INTO issue_correlations
      (id, project_slug, issue_number, issue_url, prompt_number, prompt_uuid,
       confidence, match_reason, matched_files, detected_at, user_dismissed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    randomUUID(), row.projectSlug, row.issueNumber, row.issueUrl,
    row.promptNumber, row.promptUuid, row.confidence, row.matchReason,
    JSON.stringify(row.matchedFiles || []), row.detectedAt,
  );
}

function loadIssueRow(projectSlug, issueNumber) {
  const db = getDb();
  const row = db.prepare(
    `SELECT * FROM github_issues WHERE project_slug = ? AND issue_number = ?`,
  ).get(projectSlug, issueNumber);
  return row || null;
}

function detectExplicitCorrelations(projectSlug, issueRow, prompts) {
  const needle = new RegExp(`#${issueRow.issue_number}\\b`);
  for (const p of prompts) {
    if (!p.content) continue;
    if (!needle.test(p.content)) continue;
    upsertCorrelation({
      projectSlug,
      issueNumber: issueRow.issue_number,
      issueUrl: issueRow.html_url,
      promptNumber: parseInt(p.prompt_number, 10) || 0,
      promptUuid: String(p.id),
      confidence: 'explicit',
      matchReason: 'prompt_reference',
      matchedFiles: [],
      detectedAt: Date.now(),
    });
  }
}

async function detectFileOverlapCorrelations(projectSlug, projectConfig, issueRow, prompts) {
  if (isGithubCoreBudgetPaused()) return false;
  if (!projectConfig?.github_repo) return true;
  const issueFiles = await githubIssueCommitFiles(
    projectConfig.github_repo,
    issueRow.issue_number,
    projectConfig,
  );
  if (isGithubCoreBudgetPaused()) return false;
  if (!issueFiles.length) return true;
  const issueSet = new Set(issueFiles.map(f => f.toLowerCase()));
  for (const p of prompts) {
    const candidates = extractFilePaths(p.content || '');
    const overlap = candidates.filter(c => issueSet.has(c.toLowerCase()));
    if (!overlap.length) continue;
    upsertCorrelation({
      projectSlug,
      issueNumber: issueRow.issue_number,
      issueUrl: issueRow.html_url,
      promptNumber: parseInt(p.prompt_number, 10) || 0,
      promptUuid: String(p.id),
      confidence: 'strong',
      matchReason: 'file_overlap',
      matchedFiles: overlap,
      detectedAt: Date.now(),
    });
  }
  return true;
}

function detectTemporalCorrelations(projectSlug, issueRow, prompts) {
  const openMs = issueRow.created_at;
  const closeMs = issueRow.closed_at;
  for (const p of prompts) {
    const ts = toEpochMs(p.completed_at) || toEpochMs(p.started_at) || toEpochMs(p.created_at);
    if (!ts) continue;
    const nearOpen = openMs && Math.abs(ts - openMs) <= TEMPORAL_WINDOW_MS;
    const nearClose = closeMs && Math.abs(ts - closeMs) <= TEMPORAL_WINDOW_MS;
    if (!nearOpen && !nearClose) continue;
    upsertCorrelation({
      projectSlug,
      issueNumber: issueRow.issue_number,
      issueUrl: issueRow.html_url,
      promptNumber: parseInt(p.prompt_number, 10) || 0,
      promptUuid: String(p.id),
      confidence: 'weak',
      matchReason: 'time_only',
      matchedFiles: [],
      detectedAt: Date.now(),
    });
  }
}

// Three independent paths — each wrapped in its OWN try/catch so a failure in
// one (e.g. rate-limit hit during file overlap) never poisons the other two.
// Do not refactor into a shared try/catch.
export async function detectCorrelations(projectSlug, issueNumber, projectConfigOverride) {
  if (!projectSlug || !issueNumber) return false;
  const issueRow = loadIssueRow(projectSlug, issueNumber);
  if (!issueRow) return false;
  const prompts = getShippedPrompts(projectSlug);
  let projectConfig = projectConfigOverride;
  if (!projectConfig) {
    try {
      const mod = await import('./config.js');
      const cfg = mod.loadConfig();
      projectConfig = cfg?.projects?.[projectSlug] || null;
    } catch { projectConfig = null; }
  }

  let completed = true;
  try { detectExplicitCorrelations(projectSlug, issueRow, prompts); }
  catch (err) { completed = false; console.warn(`[github-issues] explicit correlation failed for #${issueNumber}: ${err.message}`); }

  try { if (!await detectFileOverlapCorrelations(projectSlug, projectConfig, issueRow, prompts)) completed = false; }
  catch (err) { completed = false; console.warn(`[github-issues] file_overlap correlation failed for #${issueNumber}: ${err.message}`); }

  try { detectTemporalCorrelations(projectSlug, issueRow, prompts); }
  catch (err) { completed = false; console.warn(`[github-issues] temporal correlation failed for #${issueNumber}: ${err.message}`); }
  return completed;
}

export function dismissCorrelation(id, reason) {
  if (!id) return false;
  const db = getDb();
  const info = db.prepare(
    `UPDATE issue_correlations
     SET user_dismissed = 1, dismissed_reason = ?
     WHERE id = ?`,
  ).run(String(reason || ''), String(id));
  return info.changes > 0;
}
