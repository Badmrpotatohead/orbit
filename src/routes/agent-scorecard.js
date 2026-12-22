// #8585 — Agent Scorecard local read API. Local only (requireLocalhost);
// bounded keyset-paged reads over agent_tool_calls.
// #8586 — the Benchmark tab's Everyday view: scorecard, sessions, tool health
// and gaps, each its own read so one view never waits on another.

import { getToolCallSession, listToolCallSessions, listToolCalls } from '../agent-scorecard/read.js';
import {
  computeGaps, computeScorecard, computeToolHealth, getActivitySession, listActivitySessions,
} from '../agent-scorecard/activity.js';
import { resolveToolIntentField } from '../agent-scorecard/record.js';
import {
  SURFACE_COMPLETION, SURFACE_DAILY_SUMMARY, completionLine, dailyScorecard, dismissSuggestion,
  offerSuggestion, pickerLine,
} from '../agent-scorecard/surfaces.js';
import { recordSurfaceEvent } from '../agent-scorecard/usage-sender.js';

const EVERYDAY_FILTERS = Object.freeze(['project', 'category', 'complexity', 'range', 'since', 'until']);
const CALL_FILTERS = Object.freeze(['session', 'tool', 'result', 'client', 'provider', 'model', 'project', 'since', 'until', 'cursor', 'limit']);

function pick(query, keys) {
  const out = {};
  for (const key of keys) {
    const value = query?.[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

export function mountAgentScorecardRoutes({ app, requireLocalhost, getDb, projectSettings = () => null, log = () => {} }) {
  if (typeof requireLocalhost !== 'function') throw new Error('Agent scorecard routes require the localhost guard.');

  app.get('/api/agent-scorecard/calls', requireLocalhost, (req, res) => {
    try {
      res.json({ ok: true, ...listToolCalls(getDb(), pick(req.query, CALL_FILTERS)) });
    } catch (error) {
      log(`[agent-scorecard] calls read failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The tool-call record is unavailable.' });
    }
  });

  app.get('/api/agent-scorecard/sessions', requireLocalhost, (req, res) => {
    try {
      res.json({ ok: true, ...listToolCallSessions(getDb(), pick(req.query, ['project', 'since', 'cursor', 'limit'])) });
    } catch (error) {
      log(`[agent-scorecard] sessions read failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The tool-call record is unavailable.' });
    }
  });

  app.get('/api/agent-scorecard/sessions/:sessionId', requireLocalhost, (req, res) => {
    try {
      const session = getToolCallSession(getDb(), req.params.sessionId);
      if (!session) return res.status(404).json({ ok: false, error: 'No calls were recorded for that session.' });
      res.json({ ok: true, session });
    } catch (error) {
      log(`[agent-scorecard] session read failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The tool-call record is unavailable.' });
    }
  });

  const everyday = (name, read) => (req, res) => {
    const started = Date.now();
    try {
      res.json({ ok: true, ...read(getDb(), pick(req.query, EVERYDAY_FILTERS), req), elapsedMs: Date.now() - started });
    } catch (error) {
      log(`[agent-scorecard] everyday ${name} read failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The agent scorecard is unavailable.' });
    }
  };
  const intentFieldOn = (project) => {
    if (!project) return null;
    try { return resolveToolIntentField(projectSettings(project)); } catch { return null; }
  };

  app.get('/api/agent-scorecard/everyday/scorecard', requireLocalhost,
    everyday('scorecard', (db, filters) => computeScorecard(db, filters)));
  app.get('/api/agent-scorecard/everyday/sessions', requireLocalhost,
    everyday('sessions', (db, filters, req) => listActivitySessions(db, filters, { limit: req.query?.limit, offset: req.query?.offset })));
  app.get('/api/agent-scorecard/everyday/tool-health', requireLocalhost,
    everyday('tool-health', (db, filters) => computeToolHealth(db, filters)));
  app.get('/api/agent-scorecard/everyday/gaps', requireLocalhost,
    everyday('gaps', (db, filters) => computeGaps(db, filters, { intentFieldOn: intentFieldOn(filters.project?.toLowerCase()) })));

  // #8590 — one-line scorecard surfaces. Each answers { ok, <surface>: null } when
  // there is not enough data (the 5-run floor in agent-scorecard/surfaces.js).
  const surface = (name, read, surfaceId = null) => (req, res) => {
    try {
      const value = read(getDb(), req);
      if (value && surfaceId) recordSurfaceEvent(surfaceId, 'shown');
      res.json({ ok: true, [name]: value || null });
    } catch (error) {
      log(`[agent-scorecard] surface ${name} failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The agent scorecard is unavailable.' });
    }
  };
  const bodyText = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

  // The picker line is told the prompt text only to pick its task category; it never answers with a model to select.
  app.post('/api/agent-scorecard/surface/picker', requireLocalhost, surface('picker', (db, req) => pickerLine(db, {
    project: bodyText(req.body?.project, 200), content: bodyText(req.body?.content, 8000), selectedModel: bodyText(req.body?.model, 200) || null,
  })));
  app.get('/api/agent-scorecard/surface/completion', requireLocalhost, surface('completion', (db, req) => completionLine(db, {
    project: typeof req.query?.project === 'string' ? req.query.project : null, promptNumber: typeof req.query?.number === 'string' ? req.query.number : null,
  }), SURFACE_COMPLETION));
  app.get('/api/agent-scorecard/surface/daily', requireLocalhost, surface('daily', (db) => dailyScorecard(db), SURFACE_DAILY_SUMMARY));
  app.post('/api/agent-scorecard/surface/suggestion', requireLocalhost, surface('suggestion', (db, req) => offerSuggestion(db, {
    project: bodyText(req.body?.project, 200),
  })));
  app.post('/api/agent-scorecard/surface/suggestion/dismiss', requireLocalhost, (req, res) => {
    try {
      res.json({ ok: true, dismissed: dismissSuggestion(getDb(), { project: bodyText(req.body?.project, 200) }) });
    } catch (error) {
      log(`[agent-scorecard] suggestion dismiss failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The suggestion could not be dismissed.' });
    }
  });

  app.get('/api/agent-scorecard/everyday/sessions/:sessionId', requireLocalhost, (req, res) => {
    try {
      const project = typeof req.query?.project === 'string' && req.query.project.trim() ? req.query.project.trim() : null;
      const session = getActivitySession(getDb(), req.params.sessionId, { project });
      if (!session) return res.status(404).json({ ok: false, error: 'No calls were recorded for that session.' });
      res.json({ ok: true, session });
    } catch (error) {
      log(`[agent-scorecard] everyday session read failed: ${error?.message || error}`);
      res.status(500).json({ ok: false, error: 'The agent scorecard is unavailable.' });
    }
  });
}
