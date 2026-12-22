import { createRequire } from 'node:module';
import { getSecret } from './vault.js';
import { redact } from './redact.js';
import { resolveOrbitPort } from './orbit-port.js';

const require = createRequire(import.meta.url);
const { orbitSentryBeforeSend, sanitizeOrbitSentryConfig } = require('./sentry-scrub.cjs');

let _sentryModulePromise = null;

function _canUseElectronSentry() {
  return !!process.versions?.electron;
}

async function _getSentry() {
  if (!_canUseElectronSentry()) return null;
  if (!_sentryModulePromise) {
    _sentryModulePromise = import('@sentry/electron/main').catch(() => null);
  }
  return _sentryModulePromise;
}

export { orbitSentryBeforeSend, sanitizeOrbitSentryConfig };

function sentryError(code, message) {
  return { error: true, code, message };
}

function getSentryToken() {
  const token = getSecret('sentry') || getSecret('SENTRY_TOKEN');
  if (!token) throw sentryError('AUTH_FAILED', 'Sentry token not found in vault. Add it with: orbit vault set sentry');
  return token;
}

async function sentryFetch(path, options = {}) {
  const token = getSentryToken();
  const url = `https://sentry.io/api/0${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw sentryError('RATE_LIMITED', 'Sentry API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw sentryError('AUTH_FAILED', 'Sentry token is invalid or lacks required permissions.');
  if (res.status === 404) throw sentryError('NOT_FOUND', `Sentry resource not found: ${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw sentryError('API_ERROR', `Sentry API error ${res.status}: ${body}`);
  }
  if (res.status === 204) return {};
  return res.json();
}

export async function sentryErrors(org, projectSlug, hours = 24) {
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const data = await sentryFetch(
    `/projects/${encodeURIComponent(org)}/${encodeURIComponent(projectSlug)}/events/?query=level:error&limit=25`
  );
  const filtered = (data || []).filter(e => {
    const seen = e.dateCreated || e.dateReceived;
    return seen && new Date(seen) >= new Date(cutoff);
  });
  return filtered.map(e => ({
    eventID: e.eventID,
    title: redact(e.title || e.message || '(no message)'),
    count: e.count || 1,
    lastSeen: e.dateCreated || e.dateReceived,
    firstSeen: e.dateCreated || e.dateReceived,
    url: `https://sentry.io/organizations/${encodeURIComponent(org)}/issues/?project=${encodeURIComponent(projectSlug)}&query=${encodeURIComponent(e.title || '')}`,
  }));
}

export async function sentryIssues(org, projectSlug, status = 'unresolved') {
  const data = await sentryFetch(
    `/projects/${encodeURIComponent(org)}/${encodeURIComponent(projectSlug)}/issues/?query=is:${encodeURIComponent(status)}&limit=25`
  );
  return (data || []).map(issue => ({
    id: issue.id,
    title: redact(issue.title),
    culprit: issue.culprit ? redact(issue.culprit) : null,
    count: issue.count || 0,
    lastSeen: issue.lastSeen,
    assignee: issue.assignedTo?.name || issue.assignedTo?.email || null,
    url: issue.permalink || null,
  }));
}

export async function sentryResolve(issueId) {
  const data = await sentryFetch(`/issues/${encodeURIComponent(issueId)}/`, {
    method: 'PUT',
    body: JSON.stringify({ status: 'resolved' }),
  });
  return {
    id: data.id,
    title: redact(data.title),
    status: data.status,
    resolved: data.status === 'resolved',
  };
}

export async function captureOrbitException(err, context = {}) {
  try {
    const Sentry = await _getSentry();
    if (!Sentry || typeof Sentry.captureException !== 'function') return;
    Sentry.withScope((scope) => {
      if (context && typeof context === 'object') {
        const { tags, extra, ...rest } = context;
        if (tags && typeof tags === 'object') {
          for (const [key, value] of Object.entries(tags)) scope.setTag(key, String(value));
        }
        scope.setContext('orbit', orbitSentryBeforeSend({ ...(extra || {}), ...rest }));
      }
      Sentry.captureException(err);
    });
  } catch {
    // Crash reporting must never become the crash.
  }
}

export function safeOrbitStateSnapshot({ activeCodeProcesses, config } = {}) {
  const entries = activeCodeProcesses && typeof activeCodeProcesses.values === 'function'
    ? [...activeCodeProcesses.values()]
    : [];
  const projects = config?.projects && typeof config.projects === 'object' ? config.projects : {};
  return {
    activeNodeCount: entries.filter((entry) => entry && entry.exitCode === null).length,
    sessionPromptCount: entries.length,
    config: {
      projectCount: Object.keys(projects).length,
      port: resolveOrbitPort({ configuredPort: config?.port }),
      parallelMode: config?.settings?.parallelMode || null,
      reviewEnabled: config?.settings?.promptReviewEnabled ?? null,
    },
  };
}
