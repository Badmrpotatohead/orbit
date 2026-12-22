/**
 * Shared computers settings routes (prompt #8623). Localhost only.
 *
 * These routes cannot confirm anything on the owner's behalf: turning sharing
 * on, inviting someone, letting someone do more and standing approval each
 * open the native Orbit dialog (or return a pending action answered there).
 * Request bodies are read field by field; a confirmation token or
 * user_confirmed flag in a body is never passed on.
 *
 * #8624: the owner's Shared compute panel (jobs here, storage, each person's
 * usage from sivants-api's job records, history), the "Pause while I'm using
 * this PC" switch, and the in-app requester: send a job to a computer you can
 * use, follow it, cancel it and download its results. A submit takes the
 * template's params and one local .blend; nothing else reaches the job.
 */
import { createReadStream, lstatSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { getComputeGrantActions, getComputeRuntime } from '../compute/runtime.js';
import { INVITE_TEMPLATES } from '../compute/grant-actions.js';
import { requesterStateSentence, WORDING } from '../compute/sharing-wording.js';

function sendError(res, error) {
  const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
  res.status(status).json({ ok: false, code: error?.code || 'compute_error', error: String(error?.message || error) });
}

export function mountSharedComputeRoutes({ app, requireLocalhost, runtime = getComputeRuntime, grantActions = getComputeGrantActions }) {
  const need = (res) => {
    const compute = runtime();
    const actions = grantActions();
    if (!compute || !actions) {
      res.status(503).json({ ok: false, code: 'compute_unavailable', error: 'Shared computers are not running in this Orbit.' });
      return null;
    }
    return { compute, actions };
  };
  const handle = fn => async (req, res) => {
    const ready = need(res);
    if (!ready) return;
    try {
      res.json({ ok: true, ...(await fn(ready, req)) });
    } catch (error) {
      sendError(res, error);
    }
  };
  const termsFrom = body => {
    const preset = INVITE_TEMPLATES[String(body?.preset || '')];
    const terms = { ...(preset ? preset.terms : {}) };
    for (const key of ['templates', 'maxActiveJobs', 'gpuSecondsPerDay', 'maxInputBytes', 'maxRuntimeSec', 'allowedHours', 'expiresAt', 'approvalMode']) {
      if (body?.terms && body.terms[key] !== undefined) terms[key] = body.terms[key];
    }
    return terms;
  };

  app.get('/api/compute/sharing', requireLocalhost, handle(async ({ compute, actions }) => {
    let shares = { owner: [], invites: [], grantee: [] };
    let sharesError = null;
    try { shares = await actions.list(); } catch (error) { sharesError = { code: error?.code || 'unavailable', message: String(error?.message || error) }; }
    const jobs = compute.requester.list().map(job => ({
      ...job, message: requesterStateSentence(compute.requester.getJob(job.jobId)),
    }));
    return {
      sharing: compute.sharing.status(),
      approvedProjects: compute.approvedProjects?.() || [],
      computers: compute.listNodes(),
      shares,
      sharesError,
      pending: actions.listPending(),
      jobs,
      presets: Object.entries(INVITE_TEMPLATES).map(([id, preset]) => ({ id, label: preset.label })),
      wording: WORDING,
    };
  }));
  app.post('/api/compute/sharing/on', requireLocalhost, handle(async ({ compute }) => ({ sharing: await compute.sharing.requestOn() })));
  app.post('/api/compute/projects/:id/forget', requireLocalhost, handle(async ({ compute }, req) => ({ forgotten: compute.forgetProject(req.params.id) })));
  app.post('/api/compute/node-worker/setup', requireLocalhost, handle(async ({ compute }) => ({ sharing: await compute.setupNodeWorker() })));
  app.post('/api/compute/render-worker/setup', requireLocalhost, handle(async ({ compute }) => ({ sharing: await compute.setupRenderWorker() })));
  app.post('/api/compute/sharing/stop', requireLocalhost, handle(async ({ compute }) => ({ sharing: await compute.sharing.stop() })));

  app.post('/api/compute/shares/invite', requireLocalhost, handle(async ({ actions }, req) => ({
    pending: actions.invite({ email: req.body?.email, terms: termsFrom(req.body) }),
  })));
  app.post('/api/compute/shares/:id/change', requireLocalhost, handle(async ({ actions }, req) => (
    actions.change(String(req.params.id), termsFrom({ terms: req.body?.terms }))
  )));
  app.post('/api/compute/shares/:id/revoke', requireLocalhost, handle(async ({ actions }, req) => actions.revoke(String(req.params.id))));
  app.post('/api/compute/shares/:id/leave', requireLocalhost, handle(async ({ actions }, req) => actions.leave(String(req.params.id))));
  app.post('/api/compute/invites/accept', requireLocalhost, handle(async ({ actions }, req) => actions.accept(String(req.body?.code || ''))));
  app.post('/api/compute/invites/decline', requireLocalhost, handle(async ({ actions }, req) => actions.decline(String(req.body?.code || ''))));
  app.post('/api/compute/pending/:id/review', requireLocalhost, handle(async ({ actions }, req) => ({ pending: await actions.review(String(req.params.id)) })));

  // ── #8624: owner panel and pause ──────────────────────────────────────────
  app.get('/api/compute/owner', requireLocalhost, handle(async ({ compute }) => ({ panel: await compute.ownerPanel() })));
  app.post('/api/compute/own-projects', requireLocalhost, handle(async ({ compute }, req) => compute.ownProjects.set(req.body?.on === true)));
  app.post('/api/compute/browser-worker', requireLocalhost, handle(async ({ compute }, req) => compute.browserWorker.set(req.body?.on === true)));
  app.post('/api/compute/own-browser-tests', requireLocalhost, handle(async ({ compute }, req) => compute.browserWorker.setTrustOwn(req.body?.on === true)));
  app.post('/api/compute/pause', requireLocalhost, handle(async ({ compute }, req) => ({ paused: compute.pause.set(req.body?.on === true) })));

  // ── #8624: in-app requester ───────────────────────────────────────────────
  app.post('/api/compute/jobs', requireLocalhost, handle(async ({ compute }, req) => {
    const target = compute.resolveNode(String(req.body?.computer || ''));
    if (!target) throw Object.assign(new Error('That computer is not available to you right now.'), { code: 'unknown_computer', status: 404 });
    const tplName = String(req.body?.template || '').split('@')[0];
    if (tplName === 'node.project' && !target.templates?.includes('node.project@1')) throw new Error('The selected computer has not enabled its Node worker.');
    if (tplName === 'browser.test' && !target.templates?.includes('browser.test@1')) throw new Error('The selected computer has not enabled its Browser test worker.');
    const params = req.body?.params && typeof req.body.params === 'object' && !Array.isArray(req.body.params) ? req.body.params : {};
    const submitted = await compute.requester.submit({ node: target.nodeId, template: String(req.body?.template || ''), params,
      scene: String(req.body?.scene || ''), project: req.body?.project, siteDir: req.body?.siteDir, siteZip: req.body?.siteZip,
      expectedRevision: req.body?.expectedRevision, shared: target.relation === 'granted',
      idempotencyKey: req.body?.idempotencyKey, textures: [], waitMs: 1_000 });
    return { job: submitted };
  }));
  app.get('/api/compute/jobs/:id', requireLocalhost, handle(async ({ compute }, req) => ({ job: compute.status(req.params.id) })));
  app.post('/api/compute/jobs/:id/cancel', requireLocalhost, handle(async ({ compute }, req) => ({ job: compute.requester.cancel(String(req.params.id)) })));
  app.post('/api/compute/jobs/:id/fetch', requireLocalhost, handle(async ({ compute }, req) => {
    const fetched = await compute.requester.fetch(String(req.params.id));
    return { files: fetched.files.map(file => ({ index: file.index, name: file.name, bytes: file.bytes })) };
  }));
  // Serves only a file this computer fetched and checked for that job, from Orbit's fetched folder.
  app.get('/api/compute/jobs/:id/files/:index', requireLocalhost, (req, res) => {
    const compute = runtime();
    if (!compute) { res.status(503).json({ ok: false, code: 'compute_unavailable' }); return; }
    const job = compute.requester.getJob(String(req.params.id));
    const entry = (job?.fetched || []).find(file => file.index === Number(req.params.index));
    const root = resolve(compute.requester.fetchRoot || '');
    const full = entry ? resolve(entry.path) : '';
    let ok = Boolean(entry && compute.requester.fetchRoot && full.startsWith(`${join(root, job.job_id)}${sep}`));
    if (ok) {
      try { const st = lstatSync(full); ok = st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size === entry.bytes; } catch { ok = false; }
    }
    if (!ok) { res.status(404).json({ ok: false, code: 'not_fetched', error: 'Download the results first.' }); return; }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${basename(entry.name).replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    createReadStream(full).pipe(res);
  });
}
