// #7148 — approval submission core.
//
// Every dashboard approval entry point (Pipeline single approve, Pipeline
// "Approve all", the project-detail queue row, the project-detail "Approve all",
// and the mobile project queue) shares this module.  It exists to break one
// specific coupling: an approval used to be *submitted* through the same code
// path that *painted* the card, so a rendering exception thrown before the
// request could silently swallow the click — no request, a disabled
// "Approving…" button, an in-flight guard that was never released, and no
// error anywhere.
//
// Rules this module enforces for its callers:
//
//  1. Nothing here touches row status, section membership, card placement,
//     queue ordering, or cached queue data.  Control feedback is cosmetic and
//     every DOM operation is individually fault-isolated, so a paint failure
//     can never prevent (or undo) a submission.
//  2. The authoritative in-flight guard is a plain Map keyed by queue row id.
//     It does not live on a DOM node, so a re-render, a detached button, or a
//     replaced card cannot leak or lose it.  It is bounded by a TTL so a lost
//     settlement cannot block a row forever.
//  3. Outcomes are three-valued.  `confirmed` and `rejected` require server
//     evidence; anything else — a timeout, a dropped connection, a 5xx, a
//     success status whose body cannot be read — is `uncertain`, and callers
//     must say so rather than claiming either result.
//  4. `createFinalizer()` gives callers a single unconditional cleanup path.
//     Each step is isolated: one throwing step never prevents the rest.
//
// Loaded as a classic script by src/dashboard.html and as CommonJS by tests.
(function installOrbitApprovalSubmission(root, factory) {
  'use strict';

  const api = Object.freeze(factory());
  root.OrbitApprovalSubmission = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : window, function createApprovalSubmission() {
  'use strict';

  const OUTCOME = Object.freeze({
    CONFIRMED: 'confirmed',
    REJECTED: 'rejected',
    UNCERTAIN: 'uncertain',
    SKIPPED: 'skipped',
  });

  // Plain language, no jargon, and deliberately non-committal in both
  // directions: the client genuinely does not know, and must not guess.
  const UNCERTAIN_MESSAGE = 'Approval status not confirmed. Orbit couldn’t confirm the result. The queue will reflect the server’s current status.';

  // Longer than any request timeout the callers use, so a settlement that never
  // arrives still frees the row instead of stranding it.
  const INFLIGHT_TTL_MS = 60_000;
  // Existing pipeline response budget, moved here with dispatch ownership.
  // #7997 measured approval committed before this budget expired; expiry is
  // unknown execution, never a second approval decision.
  const MUTATION_TIMEOUT_MS = 30_000;

  const _inFlight = new Map(); // rowKey → startedAt (ms)

  function warn(label, err) {
    try {
      // eslint-disable-next-line no-console
      console.warn(`[approval:${label}]`, err && err.message ? err.message : err);
    } catch { /* console itself is not a dependency */ }
  }

  function rowKey(queueRowId) {
    return String(queueRowId);
  }

  function isInFlight(queueRowId, now = Date.now()) {
    const key = rowKey(queueRowId);
    const startedAt = _inFlight.get(key);
    if (startedAt == null) return false;
    if (now - startedAt >= INFLIGHT_TTL_MS) {
      _inFlight.delete(key);
      return false;
    }
    return true;
  }

  // Returns false when a click for this row is already in flight. Callers treat
  // that as a dropped duplicate click, never as a failure.
  function beginInFlight(queueRowId, now = Date.now()) {
    if (queueRowId == null) return false;
    if (isInFlight(queueRowId, now)) return false;
    _inFlight.set(rowKey(queueRowId), now);
    return true;
  }

  function endInFlight(queueRowId) {
    if (queueRowId == null) return false;
    return _inFlight.delete(rowKey(queueRowId));
  }

  function inFlightKeys() {
    return [..._inFlight.keys()];
  }

  function clearInFlight() {
    _inFlight.clear();
  }

  // ── unconditional finalization ────────────────────────────────────────────
  // Steps run in registration order.  A throwing step is reported and skipped;
  // it never prevents a later step, so guard release cannot be lost behind a
  // failed repaint, a failed toast, or a detached node.
  function createFinalizer(options = {}) {
    const steps = [];
    let ran = false;
    const onError = typeof options.onError === 'function' ? options.onError : null;
    return {
      add(label, fn) {
        if (typeof fn === 'function') steps.push([String(label || 'step'), fn]);
        return this;
      },
      get size() { return steps.length; },
      get hasRun() { return ran; },
      run() {
        if (ran) return { ran: true, failures: [] };
        ran = true;
        const failures = [];
        for (const [label, fn] of steps) {
          try {
            fn();
          } catch (err) {
            failures.push({ label, error: err });
            warn(`finalize:${label}`, err);
            if (onError) { try { onError(label, err); } catch { /* never rethrow */ } }
          }
        }
        return { ran: true, failures };
      },
    };
  }

  // Run one fault-isolated side effect. Returns true when it completed.
  function runStep(label, fn) {
    try {
      fn();
      return true;
    } catch (err) {
      warn(label, err);
      return false;
    }
  }

  // ── control (button) feedback ─────────────────────────────────────────────
  // Purely cosmetic.  Every helper tolerates a null, detached, or replaced node
  // and never throws, because a control that cannot be painted must still be
  // able to submit.
  function nodeIsUsable(control) {
    if (!control || typeof control !== 'object') return false;
    try {
      if ('isConnected' in control) return control.isConnected === true;
    } catch { return false; }
    return true;
  }

  function captureControl(control) {
    if (!nodeIsUsable(control)) return null;
    try {
      return {
        node: control,
        html: control.innerHTML,
        style: (typeof control.getAttribute === 'function' ? control.getAttribute('style') : null) || '',
        title: typeof control.getAttribute === 'function' ? control.getAttribute('title') : null,
        onclick: typeof control.getAttribute === 'function' ? control.getAttribute('onclick') : null,
        disabled: control.disabled === true,
      };
    } catch (err) {
      warn('capture-control', err);
      return null;
    }
  }

  // Interactive state and cosmetic state are written as SEPARATE isolated steps
  // in every helper below. A label or style that cannot be written must never
  // leave a control disabled, busy, or without its click handler — that is the
  // "stuck Approving… button" this prompt exists to remove.
  function markControlBusy(control, label = 'Approved', style = null, title = label) {
    if (!nodeIsUsable(control)) return false;
    const cosmetic = runStep('control-busy-label', () => {
      control.title = title;
      control.innerHTML = label;
      if (style) control.setAttribute('style', style);
      control.removeAttribute('data-rp-approval-rejected');
      for (const child of Array.from(control.parentElement?.children || [])) {
        if (child !== control && child.getAttribute?.('data-rp-approval-feedback-for') === control.id) child.remove();
      }
    });
    const interactive = runStep('control-busy-state', () => {
      control.disabled = true;
      control.setAttribute('aria-busy', 'true');
      control.setAttribute('data-rp-approving', '1');
      if (control.dataset) control.dataset.inFlight = '1';
      control.removeAttribute('onclick');
    });
    return cosmetic || interactive;
  }

  // Restore the exact pre-click appearance. Used when the row is still awaiting
  // approval — an explicit rejection, or an outcome the client could not verify.
  function restoreControl(snapshot) {
    if (!snapshot || !nodeIsUsable(snapshot.node)) return false;
    const control = snapshot.node;
    // Interactive first, so a failing repaint cannot strand a dead control.
    const interactive = runStep('control-restore-state', () => {
      control.removeAttribute('aria-busy');
      control.removeAttribute('data-rp-approving');
      if (control.dataset) control.dataset.inFlight = '';
      if (snapshot.onclick != null) control.setAttribute('onclick', snapshot.onclick);
      control.disabled = snapshot.disabled === true;
    });
    const cosmetic = runStep('control-restore-label', () => {
      control.innerHTML = snapshot.html;
      control.setAttribute('style', snapshot.style || '');
      if (snapshot.title == null) control.removeAttribute('title'); else control.title = snapshot.title;
    });
    return interactive || cosmetic;
  }

  // A refusal is server evidence, so put its reason beside the restored control
  // rather than relying on a transient toast. This changes only the control's
  // own card subtree; it never touches row state, placement, or ordering.
  function markControlRejected(control, reason) {
    if (!nodeIsUsable(control)) return false;
    const message = String(reason || 'The server refused the approval.').trim();
    const cosmetic = runStep('control-rejection', () => {
      control.title = `Approval refused: ${message}`;
      control.setAttribute('data-rp-approval-rejected', '1');
      const parent = control.parentElement;
      const doc = control.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!parent || !doc) return;
      if (parent.style && !parent.style.position) parent.style.position = 'relative';
      for (const child of Array.from(parent.children || [])) {
        if (child !== control && child.getAttribute?.('data-rp-approval-feedback-for') === control.id) child.remove();
      }
      const feedback = doc.createElement('span');
      feedback.setAttribute('data-rp-approval-feedback-for', control.id || 'approval-control');
      feedback.setAttribute('role', 'status');
      feedback.style.cssText = 'position:absolute;inset-inline-start:0;top:calc(100% + 4px);z-index:1;max-width:320px;padding:3px 6px;border:1px solid rgb(from var(--rp-state-failed) r g b / 0.35);border-radius:4px;background:var(--rp-surface);font-size:10px;font-weight:700;color:var(--rp-state-failed);line-height:1.3;white-space:normal;pointer-events:none';
      feedback.textContent = `Approval refused: ${message}`;
      control.insertAdjacentElement('afterend', feedback);
    });
    return cosmetic;
  }

  // Leave the control reading as approved. Used when this click confirmed, and
  // when cleanup finds the row already confirmed by a queue update — restoring
  // the pre-click "Approve" label there would contradict newer authoritative
  // state.
  function markControlSettled(control, label = 'Approved') {
    if (!nodeIsUsable(control)) return false;
    const interactive = runStep('control-settle-state', () => {
      control.removeAttribute('aria-busy');
      control.removeAttribute('data-rp-approving');
      if (control.dataset) control.dataset.inFlight = '';
      control.disabled = true;
    });
    const cosmetic = runStep('control-settle-label', () => {
      control.title = label;
      control.innerHTML = label;
    });
    return interactive || cosmetic;
  }

  // Drop only the ephemeral in-flight decoration, leaving the label alone.
  function releaseControlBusy(control) {
    if (!nodeIsUsable(control)) return false;
    return runStep('control-release', () => {
      control.removeAttribute('aria-busy');
      control.removeAttribute('data-rp-approving');
      if (control.dataset) control.dataset.inFlight = '';
    });
  }

  // ── outcome classification ────────────────────────────────────────────────
  function readableRejection(response, body) {
    const fromBody = body && typeof body === 'object'
      ? (body.error || body.message || body.disabledReason || body.reason)
      : null;
    if (fromBody) return String(fromBody);
    const statusText = response && response.statusText ? String(response.statusText) : '';
    if (statusText) return statusText;
    return `The server refused the approval (HTTP ${response ? response.status : 'unknown'}).`;
  }

  function classifyOutcome({ fetchError = null, response = null, body, bodyError = null } = {}) {
    if (fetchError) {
      // Timeout, abort, DNS, dropped socket. The request may well have been
      // received and applied; the client simply cannot tell.
      return {
        outcome: OUTCOME.UNCERTAIN,
        status: null,
        body: null,
        reason: fetchError.message ? String(fetchError.message) : String(fetchError),
        error: fetchError,
      };
    }
    if (!response || typeof response.status !== 'number') {
      return {
        outcome: OUTCOME.UNCERTAIN,
        status: null,
        body: null,
        reason: 'The server response could not be read.',
        error: null,
      };
    }
    const status = response.status;
    const ok = response.ok === true || (status >= 200 && status < 300);
    if (ok) {
      if (bodyError) {
        // A 2xx whose body is unreadable is NOT evidence of rejection, and the
        // shape the caller needs to settle the card is missing. Uncertain.
        return {
          outcome: OUTCOME.UNCERTAIN,
          status,
          body: null,
          reason: 'The server accepted the request but its response could not be read.',
          error: bodyError,
        };
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return {
          outcome: OUTCOME.UNCERTAIN,
          status,
          body: null,
          reason: 'The server returned an unexpected response to the approval.',
          error: null,
        };
      }
      return { outcome: OUTCOME.CONFIRMED, status, body, reason: null, error: null };
    }
    if (status >= 400 && status < 500) {
      // An explicit refusal: review still required, dependency policy, a
      // conflicting state. The server said no and said why.
      return {
        outcome: OUTCOME.REJECTED,
        status,
        body: body && typeof body === 'object' ? body : null,
        reason: readableRejection(response, body),
        error: null,
      };
    }
    // 5xx and anything else: the server may have applied the approval before
    // failing. Never report that as a rejection.
    return {
      outcome: OUTCOME.UNCERTAIN,
      status,
      body: body && typeof body === 'object' ? body : null,
      reason: readableRejection(response, body),
      error: null,
    };
  }

  // Submit one approval. Never throws: transport and parse failures are
  // classified, not propagated, so a caller's cleanup is never skipped.

  async function submitNativeIdentities(project, rowIds) {
    const requestNative = typeof globalThis !== 'undefined' ? globalThis.orbit?.approval?.requestNative : null;
    if (typeof requestNative !== 'function') return { outcome: OUTCOME.REJECTED, status: 403, body: null,
      reason: 'Manual approval requires an Approve click in Orbit desktop. Queue access remains available.' };
    try {
      // Identity list order is intentional. No renderer title/hash/actor,
      // operation ID or modal result is forwarded or interpreted as authority.
      const settlement = await requestNative({ action: 'approve', project, rowIds: [...rowIds] });
      if (settlement?.approved === false) return { outcome: OUTCOME.REJECTED, status: null, body: null,
        reason: 'Approval was not committed.', refresh: true };
      const approvalConfirmed = settlement?.approved === true && settlement.project === project
        && Array.isArray(settlement.rowIds) && settlement.rowIds.length === rowIds.length
        && settlement.rowIds.every((id, index) => id === rowIds[index]);
      if (!approvalConfirmed) return { outcome: OUTCOME.UNCERTAIN, status: null, body: null,
        reason: 'Approval status could not be read from the desktop response.', refresh: true };
      return settlement.dispatch || { outcome: OUTCOME.CONFIRMED, status: null, refresh: true,
        body: { approved: true, launched: null, launchUnknown: true,
          launchMessage: 'Launch status could not be confirmed. The queue will show its current state.' } };
    } catch (error) {
      // A lost IPC response may follow a durable commit. Preserve uncertainty,
      // but expose the actual native failure instead of hiding it in a toast.
      return { ...classifyOutcome({ fetchError: error }), nativeError: true, refresh: true };
    }
  }

  // Runs in desktop main after the receipt commits. This replaces the
  // renderer's second request; HTTP consumes authority and cannot grant it.
  async function dispatchApprovedRows(project, rowIds, fetchImpl) {
    try {
      let result = { outcome: OUTCOME.REJECTED, status: null, body: null, reason: 'No prompts selected.' };
      const results = await Promise.all(rowIds.map(async id => {
        try {
          const response = await fetchImpl(`/queue/${encodeURIComponent(project)}/${id}/dispatch-approved`, { method: 'POST' });
          let body, bodyError;
          try { body = await response.json(); } catch (error) { bodyError = error; }
          return classifyOutcome({ response, body, bodyError });
        } catch (error) { return classifyOutcome({ fetchError: error }); }
      }));
      result = results.find(item => item.outcome !== OUTCOME.CONFIRMED) || results.at(-1) || result;
      if (results.some(item => item.outcome !== OUTCOME.CONFIRMED)) {
        const unknown = results.filter(item => item.outcome === OUTCOME.UNCERTAIN).length;
        const refused = results.filter(item => item.outcome === OUTCOME.REJECTED);
        return { outcome: OUTCOME.CONFIRMED, status: result.status, refresh: true,
          dispatchOutcomes: results, body: { approved: true, launched: null,
            launchUnknown: unknown > 0, dispatchRejected: refused.length > 0,
            launchMessage: [unknown ? (rowIds.length === 1 ? 'Launch status could not be confirmed. The queue will show its current state.'
              : `${unknown} prompt(s) have an unconfirmed launch status.`) : '',
            ...refused.map(item => `Dispatch refused: ${item.reason}`)].filter(Boolean).join(' ') } };
      }
      if (rowIds.length > 1 && results.every(item => item.outcome === OUTCOME.CONFIRMED)) {
        const deferred = results.filter(item => item.body?.approved && item.body.launched !== true && item.body.settled !== true);
        if (deferred.length) result = { ...result, body: { ...result.body,
          launchMessage: `${deferred.length} prompt(s) have not started. ${deferred.map(item => item.body.launchMessage).filter(Boolean).join(' ')}` } };
      }
      return { ...result, refresh: true };
    } catch (error) {
      return { outcome: OUTCOME.CONFIRMED, status: null, refresh: true,
        body: { approved: true, launched: null, launchUnknown: true, launchMessage: `Launch status could not be confirmed: ${error.message}` } };
    }
  }

  async function submitNativeSelection(items) {
    const groups = new Map();
    for (const item of items) {
      const ids = groups.get(item.project) || [];
      if (!ids.includes(Number(item.queueRowId))) ids.push(Number(item.queueRowId));
      groups.set(item.project, ids);
    }
    // Start every group before awaiting: all belong to this single click.
    const results = await Promise.all([...groups].map(async ([project, ids]) => ({
      project, count: ids.length, result: await submitNativeIdentities(project, ids),
    })));
    const tally = { confirmed: 0, rejected: 0, uncertain: 0 };
    for (const { count, result } of results) tally[result.outcome] += count;
    const result = results.find(item => item.result.outcome !== OUTCOME.CONFIRMED)?.result || results[0]?.result
      || { outcome: OUTCOME.REJECTED, reason: 'No prompts selected.' };
    return { ...result, tally, results, reason: results.length > 1
      ? results.map(item => `${item.project}: ${describeOutcome(item.result)}`).join(' ') : result.reason };
  }

  async function submitPreparedApproval(identity) {
    const requestNative = globalThis.orbit?.approval?.requestNative;
    if (typeof requestNative !== 'function') return { outcome: OUTCOME.REJECTED, status: 403, body: null,
      reason: 'Approve this item in Orbit desktop.' };
    try {
      const settlement = await requestNative({ action: 'prepared-approval', ...identity });
      if (settlement?.approved === true && settlement?.ok !== true) return {
        outcome: OUTCOME.CONFIRMED, status: null, refresh: true,
        body: { approved: true, launched: null, launchUnknown: true,
          launchMessage: settlement.result?.error || 'Launch status could not be confirmed.' },
      };
      if (settlement?.ok !== true) return { outcome: OUTCOME.UNCERTAIN, status: null, body: null, refresh: true,
        reason: settlement?.result?.error || 'Approval action was not confirmed.' };
      return { outcome: OUTCOME.CONFIRMED, status: 200, body: settlement.result, refresh: true };
    } catch (error) { return { outcome: OUTCOME.UNCERTAIN, nativeError: true, status: null, body: null, refresh: true, reason: error.message }; }
  }

  async function submitApproval({ url, init = {}, fetchImpl = null } = {}) {
    const single = typeof url === 'string' && url.match(/^\/queue\/([^/]+)\/([1-9]\d*)\/approve$/);
    if (single) return submitNativeIdentities(decodeURIComponent(single[1]), [Number(single[2])]);
    const coordinator = typeof url === 'string' && url.match(/^\/coordinators\/([1-9]\d*)\/approve-gate1$/);
    const fix = typeof url === 'string' && url.match(/^\/api\/security\/fixes\/([^/]+)\/approve$/);
    const step = typeof url === 'string' && url.match(/^\/api\/security\/plans\/([^/]+)\/steps\/([1-9]\d*)\/approve$/);
    if (coordinator || fix || step) {
      try {
        const body = init.body ? JSON.parse(init.body) : {};
        const identity = coordinator ? { kind: 'coordinator', id: Number(coordinator[1]) }
          : fix ? { kind: 'security-fix', id: decodeURIComponent(fix[1]), previewHash: body.previewHash }
          : { kind: 'security-step', planId: decodeURIComponent(step[1]), stepId: Number(step[2]), previewHash: body.previewHash };
        return submitPreparedApproval(identity);
      } catch (error) { return { outcome: OUTCOME.UNCERTAIN, nativeError: true, status: null, body: null, refresh: true, reason: error.message }; }
    }

    const doFetch = typeof fetchImpl === 'function'
      ? fetchImpl
      : (typeof fetch === 'function' ? fetch : null);
    if (!doFetch) {
      return {
        outcome: OUTCOME.UNCERTAIN,
        status: null,
        body: null,
        reason: 'No network transport is available.',
        error: new Error('fetch unavailable'),
      };
    }
    let response = null;
    let fetchError = null;
    let body;
    let bodyError = null;
    try {
      response = await doFetch(url, init);
    } catch (err) {
      fetchError = err instanceof Error ? err : new Error(String(err));
    }
    if (!fetchError && response && typeof response.json === 'function') {
      try {
        body = await response.json();
      } catch (err) {
        bodyError = err instanceof Error ? err : new Error(String(err));
      }
    }
    return classifyOutcome({ fetchError, response, body, bodyError });
  }

  // One-line, plain-language description of a settled result, for toasts.
  function describeOutcome(result) {
    if (result?.results?.length > 1) return result.results
      .map(item => `${item.project}: ${describeOutcome(item.result)}`).join(' ');
    if (!result) return UNCERTAIN_MESSAGE;
    if (result.outcome === OUTCOME.CONFIRMED) return result.body?.launchMessage
      ? `Approved. ${result.body.launchMessage}` : 'Approved.';
    if (result.outcome === OUTCOME.REJECTED) return `Approval failed: ${result.reason || 'the server refused it.'}`;
    if (result.nativeError && result.reason) return `Approval status not confirmed: ${result.reason}`;
    return UNCERTAIN_MESSAGE;
  }

  return {
    OUTCOME,
    UNCERTAIN_MESSAGE,
    INFLIGHT_TTL_MS,
    MUTATION_TIMEOUT_MS,
    rowKey,
    isInFlight,
    beginInFlight,
    endInFlight,
    inFlightKeys,
    clearInFlight,
    createFinalizer,
    runStep,
    captureControl,
    markControlBusy,
    restoreControl,
    markControlRejected,
    markControlSettled,
    releaseControlBusy,
    classifyOutcome,
    submitApproval,
    submitNativeIdentities,
    submitNativeSelection,
    submitPreparedApproval,
    dispatchApprovedRows,
    describeOutcome,
  };
}));
