// Orbit demo mode — the desktop approval bridge (window.orbit.approval.requestNative). Owner: core.
//
// Since #8002 every manual approval in the dashboard goes through Orbit desktop: an Approve click (a single prompt, Approve all, the
// Needs You card), a queue action (Release dependency, ...), Bypass, and the prepared approvals of Security fixes, Security plan steps
// and Coordinator jobs all call window.orbit.approval.requestNative (electron/preload.cjs), and Electron's main process
// (electron/native-approval-confirmation.js createNativeApprovalController) commits the approval and, for queue rows, dispatches it
// (OrbitApprovalSubmission.dispatchApprovedRows -> POST /queue/:p/:id/dispatch-approved). In a browser there is no window.orbit, so
// the dashboard refuses every one of them ("Manual approval requires an Approve click in Orbit desktop.").
//
// The demo stands in for the main process: requestNative performs the same operation through the demo's routes (the approval
// itself through the route the dashboard used before #8002, then the dispatch step through the real dispatchApprovedRows) and
// answers with the settlement shapes main returns, so the dashboard's own code settles the click. Queue clicks need no native dialog
// in the product either (confirmNative answers true for approve, bypass and queue-actions); enabling a no-approval policy and
// revoking approvals do show one there, and simply proceed here.
//
// window.orbit must NOT exist while the dashboard boots: its absence is how the page tags itself a web session (body.is-web-tunnel),
// which the demo relies on (demo-chrome.js). So the bridge is installed only after that tag is set, and it carries nothing but
// `approval` (plus openExternal, for the one inline handler that tests `window.orbit` before calling it).
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;

  // POST /queue/:p/:id/dispatch-approved (src/routes/queue.js): the approved row starts when a lane frees, which the demo's own
  // timeline does; the reply reports where the row is now.
  demo.route('POST', /^\/queue\/([a-z0-9-]+)\/(\d+)\/dispatch-approved$/, (ctx) => {
    const row = S.Q && S.Q.find(ctx.match[2]);
    if (!row || row.project !== ctx.match[1]) return { __status: 404, __body: { error: 'Queue entry not found.' } };
    if (row.section === 'approval') return { __status: 403, __body: { code: 'automated_approval_not_permitted', error: 'Click Approve on this exact prompt in Orbit desktop before running it.' } };
    const started = row.section === 'running';
    const entry = S.Q.publicRow ? S.Q.publicRow(row) : row;
    if (row.status === 'waiting') return { ok: true, preApproved: true, entry };
    return { ok: true, approved: true, launched: started, preparing: false, settled: false,
      launchMessage: started ? 'Started.' : 'Waiting for an available launch lane or queue resume.', entry };
  });

  async function call(url, { method = 'POST', body } = {}) {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { ok: res.ok && !(data && (data.ok === false || data.error)), status: res.status, data };
  }
  const enc = encodeURIComponent;
  const QUEUE_ACTION = {
    'clear-dependency': (t) => call(`/api/queue/${t.rowId}/clear-dependency`, { method: 'PATCH' }),
    'depends-on': (t) => call(`/api/queue/${t.rowId}/depends-on`, { method: 'PATCH', body: { depends_on: t.parameters && t.parameters.depends_on } }),
    'force-pending': (t) => call(`/queue/${enc(t.project)}/${t.rowId}/force-pending`, { body: { force: !!(t.parameters && t.parameters.force) } }),
    'override-parallel-guard': (t) => call(`/queue/${enc(t.project)}/${t.rowId}/override-parallel-guard`),
  };

  async function requestNative(request) {
    const action = request && request.action;
    if (action === 'approve') {
      const rowIds = [...(request.rowIds || [])].map(Number);
      let committed = rowIds.length > 0;
      for (const id of rowIds) committed = (await call(`/queue/${enc(request.project)}/${id}/approve`)).ok && committed;
      const APV = window.OrbitApprovalSubmission;
      const dispatch = committed && APV && typeof APV.dispatchApprovedRows === 'function'
        ? await APV.dispatchApprovedRows(request.project, rowIds, (url, init) => fetch(url, init)) : null;
      return { refresh: true, approved: committed, project: request.project, rowIds, dispatch };
    }
    if (action === 'bypass') {
      const id = Number((request.rowIds || [])[0]);
      const r = await call(`/api/queue/${id}/bypass`);
      if (!r.ok || (r.data && r.data.launched === false)) throw new Error((r.data && r.data.error) || 'Bypass did not launch this prompt.');
      return { refresh: true, launched: true, queueRowId: id };
    }
    if (action === 'queue-actions') {
      const results = [];
      for (const t of request.targets || []) {
        const run = QUEUE_ACTION[t.action];
        const r = run ? await run(t) : { ok: false };
        results.push({ action: t.action, project: t.project, rowId: t.rowId, ok: r.ok });
      }
      const ok = results.length > 0 && results.every((r) => r.ok);
      return { refresh: true, ok, error: ok ? null : 'The action could not be confirmed. Refresh the queue before retrying.', results, approved: false };
    }
    if (action === 'prepared-approval') {
      let r;
      if (request.kind === 'security-fix') r = await call(`/api/security/fixes/${enc(request.id)}/approve`, { body: { previewHash: request.previewHash } });
      else if (request.kind === 'security-step') r = await call(`/api/security/plans/${enc(request.planId)}/steps/${Number(request.stepId)}/approve`, { body: { previewHash: request.previewHash } });
      else if (request.kind === 'coordinator') r = await call(`/coordinators/${Number(request.id)}/approve-gate1`, { body: {} });
      else r = { ok: false, data: { error: 'Unknown prepared approval.' } };
      return { refresh: true, ok: r.ok, approved: r.ok, result: r.ok ? r.data : { error: (r.data && r.data.error) || 'Approval action was not confirmed.' } };
    }
    if (action === 'enable-policy' || action === 'revoke') return { refresh: true, ok: true };
    throw new Error('Invalid approval identity.');
  }

  let installed = false;
  function install() {
    if (installed || !document.body || !document.body.classList.contains('is-web-tunnel')) return;
    installed = true;
    mo.disconnect();
    try {
      if (!window.orbit) window.orbit = {};
      if (Object.isExtensible(window.orbit)) {
        window.orbit.approval = Object.freeze({ requestNative });
        if (typeof window.orbit.openExternal !== 'function') window.orbit.openExternal = (url) => window.open(url, '_blank', 'noopener');
      }
    } catch (e) { demo.log.errors.push({ kind: 'native-approval', msg: String(e && e.message) }); }
  }
  const mo = new MutationObserver(install);
  mo.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['class'] });
  install();
})();
