import express from 'express';
import { BoardHumanAcceptance } from '../boards/human-acceptance.js';
import { WORK_COLUMNS, WorkBoardStore } from '../work-board.js';
import { ensureAgentReviewSchema, publicReview } from '../agent-review.js';

export function registerWorkBoardRoutes(app, requireLocalhost, { getDb, resolveVerdict, config }) {
  const human = new BoardHumanAcceptance({ cookieName: 'orbit_work_session', cookiePath: '/' });
  const store = () => new WorkBoardStore(getDb(), { resolveVerdict });
  const authorize = (req, res) => {
    if (human.verify(req, req.headers['x-orbit-board-acceptance']).valid) return true;
    res.status(403).json({ error: 'Use this action in the Work board UI.', code: 'work_human_required' });
    return false;
  };
  app.locals.workBoardAuthorize = authorize;
  app.locals.workBoardStore = store;
  app.locals.workBoardQueueClaims = new Set();
  const project = (req, res, next) => {
    if (!config.projects?.[req.params.project]) return res.status(404).json({ error: 'Project not found.' });
    next();
  };
  const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(error => res.status(error.status || 400).json({ error: error.message }));
  app.post('/boards/work/acceptance', requireLocalhost, express.json(), (req, res) => {
    const minted = human.mint(req, req.body);
    res.status(minted.ok ? 200 : minted.status).json(minted);
  });
  app.get('/boards/work/:project', requireLocalhost, project, wrap((req, res) => {
    human.primeSession(req, res);
    res.set('Cache-Control', 'no-store');
    const cards = store().list(req.params.project, { showHidden: req.query.hidden === 'true', limit: null }).map(card => ({
      key: card.key, id: card.id, project: card.project, title: card.title, kind: card.kind,
      column: card.column, badge: card.badge, hidden: card.hidden, headQueueId: card.headQueueId,
      promptNumber: card.promptNumber, canApprove: card.canApprove, canUnqueue: card.canUnqueue, reviewNote: card.reviewNote || null,
      draft: card.draft ? { unqueued_from_row_id: card.draft.unqueued_from_row_id } : null,
    }));
    res.json({ columns: WORK_COLUMNS, cards });
  }));
  app.get('/boards/work/:project/cards/:key', requireLocalhost, project, wrap((req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ card: store().get(req.params.project, req.params.key) });
  }));
  app.post('/boards/work/:project/cards', requireLocalhost, project, express.json(), wrap((req, res) => {
    if (!authorize(req, res)) return;
    res.json({ cards: store().add(req.params.project, req.body.cards) });
  }));
  app.post('/boards/work/:project/cards/:key/comment', requireLocalhost, project, express.json(), wrap((req, res) => {
    if (!authorize(req, res)) return;
    res.json(store().comment(req.params.project, req.params.key, req.body.body));
  }));
  // #8479 — the full report of one agent review. Review settings live in
  // Settings → Model Tiers, not here; nothing on this board writes a review.
  app.get('/boards/work/:project/reviews/:id/report', requireLocalhost, project, wrap((req, res) => {
    res.set('Cache-Control', 'no-store');
    const db = getDb();
    ensureAgentReviewSchema(db);
    const record = db.prepare('SELECT * FROM agent_reviews WHERE id = ? AND project = ?').get(Number(req.params.id), req.params.project);
    if (!record) return res.status(404).json({ error: 'Review not found.' });
    res.json({ review: publicReview(record, { includeReport: true }) });
  }));
  app.post('/boards/work/:project/cards/:key/accept', requireLocalhost, project, express.json(), wrap((req, res) => {
    if (!authorize(req, res)) return;
    res.json(store().accept(req.params.project, req.params.key));
  }));
}
