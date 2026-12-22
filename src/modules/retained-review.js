// Deep Review renders as a docked side panel inside the dashboard's right-rail
// dock (#7585) — the same dock container and behaviour the other docked panels
// already use, including QA Intelligence, whose bottom third is the Apollo chat
// panel. It used to be a full-screen <dialog>/showModal(): a backdrop plus a
// top-layer focus trap, which made the rest of the dashboard unusable exactly
// while the operator needed to work the queue (approve a different prompt, edit
// a card, scroll the feed). A docked panel has no backdrop and no trap.
//
// The dock owns the container, the resize handle, the open/close animation and
// the keep-alive DOM cache; this module renders its own chrome into the mount
// point the dock creates for it (#retained-review-root, see panelHtml('review')
// in dashboard.html) and builds no second dock, overlay or dialog of its own.
//
// Only the two caches below persist across opens, so a close-and-reopen keeps
// its diff baseline and discussion transcript without asking the server for
// anything it doesn't already track.
var _retainedReviewOriginalText = new Map();
var _retainedReviewChatLog = new Map();
// Row identity survives a card scrolling out of the fetched page, so a reopened
// panel still names the prompt it is reviewing.
var _retainedReviewRowLabels = new Map();
// The row the panel is bound to, the row the dock was last asked to show, and
// the active panel's teardown (its poll timer). Panel row and requested row
// differ only while the dock is at its three-panel limit and has to wait for the
// operator to close one.
var _retainedReviewPanelRowId = null;
var _retainedReviewRequestedRowId = null;
var _retainedReviewTeardown = null;

function _retainedReviewRoot() {
  return document.getElementById('retained-review-root');
}

function _retainedReviewPipelineItem(key) {
  return (typeof _rpPipelineData !== 'undefined' && Array.isArray(_rpPipelineData))
    ? (_rpPipelineData.find(candidate => String(candidate?.queueRowId) === key) || null)
    : null;
}

function _retainedReviewIdentity(id) {
  const key = String(id);
  const item = _retainedReviewPipelineItem(key);
  if (item || !_retainedReviewRowLabels.has(key)) {
    _retainedReviewRowLabels.set(key,
      `#${item?.promptNumber || id}${item?.title ? ` — ${item.title}` : ''}${item?.project ? ` · ${item.project}` : ''}`);
  }
  return _retainedReviewRowLabels.get(key);
}

// Panel membership belongs to the dock. Ask through the dock's own entry point
// so the resize handle, the keep-alive cache and the three-panel limit behave
// exactly as they do for every other panel. When the limit is reached the dock
// shows its own "close a panel to open this one" popover, and retainedReviewMount
// finishes the open once the operator has freed a slot.
function _retainedReviewShowPanel() {
  if (_retainedReviewRoot()) return true;
  if (typeof toggleRightPanel !== 'function') return false;
  try { toggleRightPanel('review', { reason: 'user' }); } catch { return false; }
  return Boolean(_retainedReviewRoot());
}

// While the review panel is open in the dock, poll for reviewer output. The dock
// is authoritative on whether that panel is still open; a host without the dock
// keeps polling while its mount point is in the document.
function _retainedReviewPanelStillOpen() {
  const panels = typeof globalThis === 'undefined' ? null : globalThis._rightPanels;
  if (Array.isArray(panels)) return panels.includes('review');
  return true;
}

// Plain markdown for pasting a review into another agent: prompt number/title,
// verdict, then each finding with its number, message, evidence and suggestion.
// The operator's own [x]/[ ] selection rides along so the receiving agent sees
// exactly what was accepted, not just what was found.
function retainedReviewCopyText({ identity, verdict, findings, selectedIds }) {
  const oneLine = value => String(value == null ? '' : value).replace(/\s*\n+\s*/g, ' ').trim();
  const lines = [oneLine(identity) || 'Deep Review'];
  lines.push(`Verdict: ${oneLine(verdict) || 'not reported'}`);
  (Array.isArray(findings) ? findings : []).forEach((finding, index) => {
    const checked = !selectedIds || selectedIds.has(finding?.id);
    lines.push(`- [${checked ? 'x' : ' '}] ${index + 1}. ${oneLine(finding?.message || finding?.id)}`);
    const evidence = oneLine(finding?.evidence);
    if (evidence) lines.push(`  Evidence: ${evidence}`);
    const suggestion = oneLine(finding?.correction);
    if (suggestion) lines.push(`  Suggestion: ${suggestion}`);
  });
  return lines.join('\n');
}

async function _retainedReviewWriteClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  // Hosts without the async clipboard API (and headless test hosts) fall back to
  // the selection-based copy the rest of the dashboard already relies on.
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  let copied = false;
  try { area.select(); copied = document.execCommand('copy') === true; } catch { copied = false; }
  area.remove();
  return copied;
}

// The dashboard owns the toast surface. The panel also keeps a visible status
// line, so a copy is never silent where the toast is not mounted.
function _retainedReviewToast(message, type) {
  const status = document.querySelector('[data-copy-status]');
  if (status) { status.textContent = message; status.dataset.type = type; }
  if (typeof showToast === 'function') { try { showToast(message, type); } catch { /* non-fatal */ } }
}

// Closing the PANEL never closes the REVIEWER SESSION: the retained session stays
// open (same-session integration) until an explicit session action in the footer.
// The dock caches this panel's DOM, so it is cleared here and rebuilt from the
// server when the card reopens it.
function closeRetainedReviewPanel() {
  _retainedReviewTeardown?.();
  _retainedReviewTeardown = null;
  _retainedReviewPanelRowId = null;
  const root = _retainedReviewRoot();
  if (root) root.innerHTML = '';
  // The dock's close entry point (dashboard.html) is reached through the global
  // object so this module stays readable in hosts that have no dock at all.
  if (typeof window.closeRightPanel === 'function') {
    try { window.closeRightPanel('review'); } catch { /* dock-less host: the cleared root is the close */ }
  }
}

async function _retainedReviewReturnToQueue(id, message) {
  closeRetainedReviewPanel();
  if (typeof rpPipelineRefresh === 'function') {
    try { await rpPipelineRefresh({ force: true }); } catch { /* the queue's normal refresh remains available */ }
  }
  const card = document.querySelector(`.rp-pipeline-card[data-queue-row-id="${id}"]`);
  if (card) {
    card.scrollIntoView?.({ block: 'nearest' });
    try { card.focus({ preventScroll: true }); } catch { card.focus?.(); }
  }
  if (typeof showToast === 'function') showToast(message, 'success');
}

function _retainedReviewEnsureStyle() {
  if (document.getElementById('retained-review-style')) return;
  const style = document.createElement('style');
  style.id = 'retained-review-style';
  // Panel-shaped, not dialog-shaped: the dock supplies the width, the resize
  // handle and the animation, so nothing here sets a viewport size, a backdrop
  // or a radius that would make it read as a modal.
  style.textContent = `
    #retained-review-root { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; overflow:hidden;
      background:var(--rp-surface); color:var(--rp-ink); container-type:inline-size; }
    #retained-review-root .rr-head { flex:0 0 auto; display:flex; align-items:flex-start; justify-content:space-between;
      gap:10px; padding:12px 14px; border-bottom:1px solid var(--rp-line); }
    #retained-review-root .rr-head-text { min-width:0; }
    #retained-review-root .rr-head-actions { display:flex; align-items:center; gap:6px; flex-shrink:0; }
    #retained-review-root h2 { margin:0; font-size:14px; }
    #retained-review-root .rr-subtitle { margin:2px 0 0; font-size:11.5px; opacity:0.72; overflow-wrap:anywhere; }
    #retained-review-root .rr-body { flex:1 1 auto; min-height:0; overflow-y:auto; padding:12px 14px 6px; font-size:12px; line-height:1.5; }
    #retained-review-root .rr-footer { display:flex; gap:8px; flex-wrap:wrap; align-items:center; padding:10px 0 0; }
    #retained-review-root .rr-status { margin:0; padding:0 14px; font-size:11px; min-height:14px; }
    #retained-review-root .rr-status[data-type="success"] { color:var(--rp-state-passed,#1d8e4a); }
    #retained-review-root .rr-status[data-type="error"] { color:var(--rp-state-failed,#b23a3a); }
    #retained-review-root .rr-finding { border:1px solid var(--rp-line); border-radius:7px; background:var(--rp-surface-warm); padding:10px 12px;
      margin:0 0 8px; display:flex; gap:10px; align-items:flex-start; }
    #retained-review-root .rr-finding label { font-weight:700; font-size:12px; }
    #retained-review-root .rr-chat { border:1px solid var(--rp-line); border-radius:7px; padding:10px 12px;
      max-height:200px; overflow-y:auto; margin:10px 0; font-size:11.5px; }
    #retained-review-root .rr-chat p { margin:0 0 8px; }
    #retained-review-root .rr-chat p.rr-you { font-weight:700; }
    #retained-review-root .rr-diff { white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,Consolas,monospace;
      font-size:11px; line-height:1.5; border:1px solid var(--rp-line); border-radius:7px; padding:10px 12px;
      max-height:320px; overflow:auto; margin:0; }
    #retained-review-root .rr-diff ins { text-decoration:none; background:rgba(30,140,60,0.20); display:inline; }
    #retained-review-root .rr-diff del { text-decoration:line-through; background:rgba(178,58,58,0.20); display:inline; }
    #retained-review-root textarea[data-reply-text] { width:100%; min-height:60px; resize:vertical; border-radius:8px;
      border:1px solid var(--rp-line); background:var(--rp-surface); color:var(--rp-ink); padding:8px; font:inherit; box-sizing:border-box; }
    #retained-review-root button { font-family:inherit; }
    #retained-review-root button:disabled { cursor:not-allowed; opacity:0.55; }
    #retained-review-root button:focus-visible, #retained-review-root input:focus-visible,
    #retained-review-root textarea:focus-visible { outline:2px solid var(--rp-neutral); outline-offset:2px; }
    #retained-review-root .rr-footer > button { white-space:normal; text-align:center; }
    @container (max-width: 360px) { #retained-review-root .rr-footer { flex-direction:column; align-items:stretch; }
      #retained-review-root .rr-footer > button { width:100%; justify-content:center; } }
    #retained-review-root .rr-link-btn { border:none; background:transparent; padding:0; font-size:11px;
      font-weight:700; text-decoration:underline; color:var(--rp-neutral,inherit); }
    #retained-review-root .rr-error { margin:0; padding:0 14px 10px; color:var(--rp-state-failed,#b23a3a);
      font-size:11.5px; font-weight:700; }`;
  (document.head || document.body).appendChild(style);
}

function _retainedReviewPanelShell(identityLabel) {
  return `
    <div class="rr-head">
      <div class="rr-head-text">
        <h2 id="rr-title">Deep Review</h2>
        <p class="rr-subtitle" data-review-identity>${esc(identityLabel)}</p>
      </div>
      <div class="rr-head-actions">
        <button type="button" class="gate1-btn-secondary" data-copy-review hidden title="Copy this review as markdown for another agent">Copy review</button>
        <button type="button" class="gate1-btn-secondary" data-close aria-label="Close panel — the review keeps running" title="Close panel — the review keeps running">✕</button>
      </div>
    </div>
    <div class="rr-body" data-review-content tabindex="-1">Loading…</div>
    <p class="rr-status" role="status" aria-live="polite" data-copy-status></p>
    <p class="rr-error" role="alert" aria-live="assertive" data-review-error></p>`;
}

function _retainedReviewWireClose(root) {
  const closeButton = root.querySelector('[data-close]');
  if (closeButton) closeButton.onclick = () => closeRetainedReviewPanel();
}

// The dock can mount this panel with nothing requested yet (its rail entry is
// shared infrastructure). Say what the panel is for instead of showing a blank
// rectangle.
function _retainedReviewRenderIdlePanel() {
  const root = _retainedReviewRoot();
  if (!root) return;
  _retainedReviewEnsureStyle();
  root.classList.add('rr-panel');
  root.setAttribute('aria-label', 'Deep Review');
  root.innerHTML = `
    <div class="rr-head">
      <div class="rr-head-text">
        <h2 id="rr-title">Deep Review</h2>
        <p class="rr-subtitle">No review open</p>
      </div>
      <div class="rr-head-actions">
        <button type="button" class="gate1-btn-secondary" data-close aria-label="Close panel" title="Close panel">✕</button>
      </div>
    </div>
    <div class="rr-body" data-review-content tabindex="-1">
      <p>Choose “Deep Review — new review” on a prompt card to start or reopen a review here. The panel docks beside the Pipeline, so the queue stays usable while a review runs.</p>
    </div>
    <p class="rr-status" role="status" aria-live="polite" data-copy-status></p>
    <p class="rr-error" role="alert" aria-live="assertive" data-review-error></p>`;
  _retainedReviewWireClose(root);
}

async function openRetainedReview(queueRowId) {
  const id = Number(queueRowId);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  const key = String(id);
  if (!_retainedReviewOriginalText.has(key)) {
    const item = _retainedReviewPipelineItem(key);
    const text = (typeof _rpPromptTextForReview === 'function' && item) ? _rpPromptTextForReview(item) : (item?.content || '');
    if (text) _retainedReviewOriginalText.set(key, text);
  }
  if (!_retainedReviewChatLog.has(key)) _retainedReviewChatLog.set(key, []);
  _retainedReviewRequestedRowId = id;
  // Deck the dock first: nothing renders anywhere until the dock has a slot for
  // this panel (at its limit, its popover asks which open panel to close, and
  // retainedReviewMount completes the open).
  if (!_retainedReviewShowPanel()) return;
  await _retainedReviewActivate(id);
}

// Called by the dock (dashboard.html toggleRightPanel) when the review panel is
// mounted.
async function retainedReviewMount() {
  const requested = _retainedReviewRequestedRowId;
  if (!requested) { _retainedReviewRenderIdlePanel(); return; }
  if (_retainedReviewPanelRowId === requested && _retainedReviewRoot()?.childElementCount) return;
  await _retainedReviewActivate(requested);
}

// Called by the dock when the review panel is closed from anywhere but this
// module. Stops the poll loop; never touches the reviewer session.
function retainedReviewUnmount() {
  _retainedReviewTeardown?.();
  _retainedReviewPanelRowId = null;
}

async function _retainedReviewActivate(id) {
  const root = _retainedReviewRoot();
  if (!root) return false;
  const key = String(id);
  // A second card's Deep Review retargets this one panel.
  _retainedReviewTeardown?.();
  _retainedReviewTeardown = null;
  _retainedReviewPanelRowId = id;
  _retainedReviewRequestedRowId = id;

  const chatLog = _retainedReviewChatLog.get(key) || [];
  _retainedReviewChatLog.set(key, chatLog);
  const identityLabel = _retainedReviewIdentity(id);

  _retainedReviewEnsureStyle();
  root.classList.add('rr-panel');
  root.setAttribute('aria-label', 'Deep Review');
  root.innerHTML = _retainedReviewPanelShell(identityLabel);
  _retainedReviewWireClose(root);

  let timer; let busy = false; let pendingAction = '';
  let awaitingAppliedRevision = false;
  let lastJson = ''; let lastResult = null; let selectedIds = null; let draftReply = '';
  const body = root.querySelector('[data-review-content]');
  const error = root.querySelector('[data-review-error]');
  const copyButton = root.querySelector('[data-copy-review]');

  _retainedReviewTeardown = () => { clearTimeout(timer); };

  // Small bounded LCS line diff. Prompts are capped at 1MB server-side, but the
  // quadratic table is only safe for ordinary prompt sizes, so very large or
  // wildly rewritten text falls back to a plain "after" view instead of hanging.
  function diffLines(a, b) {
    const n = a.length, m = b.length;
    if (n * m > 250000) return null;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push({ type: 'ctx', text: a[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++; }
      else { out.push({ type: 'ins', text: b[j] }); j++; }
    }
    while (i < n) out.push({ type: 'del', text: a[i++] });
    while (j < m) out.push({ type: 'ins', text: b[j++] });
    return out;
  }

  function renderDiffHtml(before, after) {
    if (!before || before === after) return `<pre class="rr-diff">${esc(after)}</pre>`;
    const parts = diffLines(before.split(/\r?\n/), String(after || '').split(/\r?\n/));
    if (!parts) {
      return `<details><summary style="cursor:pointer;font-size:11.5px">Prompt is large — showing the full amended text (line diff skipped)</summary><pre class="rr-diff">${esc(after)}</pre></details>`;
    }
    const html = parts.map(part => {
      const text = esc(part.text) || '&nbsp;';
      if (part.type === 'ins') return `<ins>+ ${text}</ins>`;
      if (part.type === 'del') return `<del>- ${text}</del>`;
      return `  ${text}`;
    }).join('\n');
    return `<pre class="rr-diff">${html}</pre>`;
  }

  function findingIds(session) { return (session?.review?.findings || []).map(finding => finding.id); }

  function syncCheckboxUi() {
    body.querySelectorAll('[data-finding-id]').forEach(input => {
      input.checked = selectedIds ? selectedIds.has(input.dataset.findingId) : true;
    });
    const applyBtn = body.querySelector('[data-action="integration"]');
    if (applyBtn && selectedIds) {
      applyBtn.disabled = selectedIds.size === 0;
      applyBtn.textContent = 'Apply selected changes and return to queue';
    }
  }

  function findingsHtml(session) {
    const findings = session?.review?.findings || [];
    if (!findings.length) return '';
    if (!selectedIds) selectedIds = new Set(findings.map(finding => finding.id));
    const canAct = ['awaiting_user_decision', 'format_error'].includes(session.state);
    return `<div data-findings>
      <div style="display:flex;justify-content:space-between;align-items:center;margin:8px 0 6px">
        <strong style="font-size:12px">Findings (${findings.length})</strong>
        ${canAct ? `<span style="display:flex;gap:12px">
          <button type="button" class="rr-link-btn" data-select-all>Select all</button>
          <button type="button" class="rr-link-btn" data-select-none>Select none</button>
        </span>` : ''}
      </div>
      ${findings.map((finding, index) => `
        <div class="rr-finding">
          ${canAct ? `<input type="checkbox" data-finding-id="${esc(finding.id)}" ${selectedIds.has(finding.id) ? 'checked' : ''} aria-label="Include finding ${index + 1} when applying" style="margin-top:3px">` : ''}
          <div>
            <label>${index + 1}. ${esc(finding.message || finding.id)}</label>
            ${finding.evidence ? `<p style="margin:4px 0 0;opacity:0.82">${esc(finding.evidence)}</p>` : ''}
            ${finding.correction ? `<p style="margin:4px 0 0;font-weight:600">Suggested: ${esc(finding.correction)}</p>` : ''}
          </div>
        </div>`).join('')}
    </div>`;
  }

  function chatHtml() {
    if (!chatLog.length) return '';
    return `<div class="rr-chat" aria-label="Discussion with the reviewer">
      ${chatLog.map(entry => `<p class="${entry.role === 'user' ? 'rr-you' : ''}">${entry.role === 'user' ? 'You: ' : 'Reviewer: '}${esc(entry.text)}</p>`).join('')}
    </div>`;
  }

  function integrationHtml(session) {
    if (!session?.integration) return '';
    const integration = session.integration;
    const findings = session.review?.findings || [];
    const label = findingId => { const index = findings.findIndex(finding => finding.id === findingId); return index >= 0 ? `#${index + 1}` : findingId; };
    const incorporated = Array.isArray(integration.integratedFindingIds) ? integration.integratedFindingIds : [];
    const unresolved = Array.isArray(integration.unresolvedFindingIds) ? integration.unresolvedFindingIds : [];
    const before = _retainedReviewOriginalText.get(key) || '';
    return `<div style="margin-top:14px">
      <h3 style="font-size:13px;margin:0 0 6px">Proposed prompt changes</h3>
      <p style="margin:0 0 6px">Incorporated: ${incorporated.length ? incorporated.map(label).join(', ') : 'none'}. Unresolved: ${unresolved.length ? unresolved.map(label).join(', ') : 'none'}.</p>
      ${integration.summary ? `<p style="font-style:italic;margin:0 0 8px">${esc(integration.summary)}</p>` : ''}
      ${renderDiffHtml(before, integration.finalPrompt || '')}
      <p style="margin:8px 0 0;font-size:11px">The queued prompt was revised. Review it and approve it for launch from the queue.</p>
    </div>`;
  }

  async function request(action, payload = {}) {
    if (busy) return;
    busy = true; pendingAction = action; error.textContent = '';
    render(lastResult);
    try {
      const response = await fetch(`/api/prompts/${id}/deep-review${action === 'start' ? '' : '/actions'}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'start' ? {} : { action, actionKey: crypto.randomUUID(), ...payload }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Review action failed.');
      if (action === 'integration' || action === 'correct_integration') awaitingAppliedRevision = true;
      if (['keep_findings', 'cancelled'].includes(action) && result.session?.state !== 'closed') {
        throw new Error('The reviewer session has not closed yet.');
      }
      if (action === 'keep_findings') {
        await _retainedReviewReturnToQueue(id, 'No changes were applied. The current prompt and its Luna review remain active.');
        return;
      }
      if (action === 'cancelled') {
        await _retainedReviewReturnToQueue(id, result.session?.integration
          ? 'Deep Review changes applied. Review the revised prompt, then approve it for launch.'
          : 'Deep Review cancelled. The current prompt remains unchanged.');
        return;
      }
    } catch (failure) { error.textContent = `${failure.message} Retry this action or keep the current prompt.`; }
    finally { busy = false; pendingAction = ''; lastJson = ''; await refresh(); }
  }

  async function sendReply() {
    const text = draftReply.trim();
    if (!text || busy) return;
    chatLog.push({ role: 'user', text });
    draftReply = '';
    await request('discuss', { message: text, selectedFindingIds: selectedIds ? [...selectedIds] : [] });
    chatLog.push({ role: 'reviewer', text: 'Updated the findings based on your message — see the list below.' });
    render(lastResult);
  }

  function render(result) {
    if (!result) { body.textContent = 'Loading…'; return; }
    const session = result.session;
    const labels = {
      starting: 'Starting', reviewing: pendingAction === 'discuss' ? 'Sending your reply…' : 'Reviewing',
      integrating: 'Applying selected findings', awaiting_user_decision: 'Waiting for your decision',
      awaiting_prompt_approval: 'Prompt updated; waiting for approval',
      format_error: 'The last turn did not produce a usable result', closing: 'Closing the session', closed: 'Session closed',
    };
    const button = (action, text, tier = 'secondary', disabled = false) => `<button type="button" class="gate1-btn-${tier}" data-action="${action}" ${busy || disabled ? 'disabled' : ''}>${text}</button>`;
    // Findings exist is the only condition Copy review needs: it is a read-only
    // export of what the panel already shows, so it stays available while the
    // session is closed, waiting, or applying.
    const copyableFindings = (session?.review?.findings || []).length > 0;
    if (copyButton) copyButton.hidden = !copyableFindings;
    body.innerHTML = `${session ? `<p style="font-weight:700;font-size:12.5px" aria-live="polite">${esc(labels[session.state] || session.state)}</p><p style="margin:0 0 10px;color:var(--rp-ink-soft)">${session.state === 'awaiting_user_decision' ? 'Select findings to revise the prompt, or keep the current prompt and its Luna review.' : session.state === 'awaiting_prompt_approval' ? 'Changes were applied. The revised prompt still needs queue approval.' : session.state === 'closed' && session.disposition === 'keep_findings' ? 'No changes were applied. The current prompt and its Luna review remain active.' : `Reviewer: ${esc(session.model)} · ${esc(session.authSource === 'byok_api' ? 'Your API key' : 'Your subscription')}`}</p>` : ''}
      <p style="margin:0 0 6px">Uses your selected billing source. Every review or integration turn can incur usage. The reviewer sees prompt text only.</p>
      ${result.standard ? `<details style="margin-bottom:10px"><summary style="cursor:pointer">Luna review · ${session?.integration ? 'previous revision' : 'current prompt'}</summary><p>${esc(result.standard.receipt?.fullText || result.standard.receipt?.text || result.standard.receipt?.verdict || 'The included review was already attempted.')}</p></details>` : ''}
      ${session ? `
        ${session.authSource === 'subscription' && !['closed', 'closing'].includes(session.state) ? '<p>This reviewer holds an agent session slot while waiting. Closing it ends same-session integration.</p>' : ''}
        ${findingsHtml(session)}
        ${chatHtml()}
        ${session.state === 'awaiting_user_decision' && (session.review?.findings || []).length ? `
          <div style="margin:10px 0">
            <label for="rr-reply-text" style="font-weight:700;display:block;margin-bottom:4px">Reply to the reviewer (for example: "I agree with 2 and 3, not 4")</label>
            <textarea id="rr-reply-text" data-reply-text placeholder="Discuss the findings before applying…" ${busy ? 'disabled' : ''}></textarea>
            <div style="margin-top:6px">${button('reply', 'Send reply')}</div>
          </div>` : ''}
        ${integrationHtml(session)}
        <div class="rr-footer">
          ${session.state === 'awaiting_user_decision' ? button('integration', 'Apply selected changes and return to queue', 'approve', !selectedIds?.size) + button('keep_findings', 'Keep current prompt and close review') : ''}
          ${session.state === 'format_error' ? button(session.review ? 'correct_integration' : 'correct_review', 'Request corrected result (uses your account)') + button('keep_findings', 'Keep current prompt and close review') : ''}
          ${['starting', 'reviewing', 'integrating'].includes(session.state) ? button('cancelled', 'Cancel review', 'danger') : ''}
          ${session.state === 'closing' && ['cancelled', 'keep_findings'].includes(session.disposition) ? button(session.disposition, 'Retry closing review') : ''}
          ${session.state === 'awaiting_prompt_approval' ? button('return', 'Return to queue', 'approve') : ''}
        </div>` : ''}
      ${!session || session.state === 'closed' ? (
        result.promptStatus != null && result.promptStatus !== 'pending_approval'
          ? `<p>Deep Review can only be started while this prompt is awaiting approval. Its current status is "${esc(result.promptStatus)}". ${session ? 'Existing review history stays available above.' : ''}</p>`
          : (result.readiness?.supported
            ? button('start', 'Start Deep Review using my account', 'approve')
            : `<p>${esc(result.readiness?.reason || 'Choose a reviewer in Settings → Reviews.')}</p><button type="button" class="rr-link-btn" data-open-review-settings>Open Settings → Reviews</button>`)
      ) : ''}
      ${result.automatic?.reason ? `<p style="font-size:11px">${esc(result.automatic.reason)}</p>` : ''}
      <p style="font-size:10.5px;opacity:0.7;margin-top:10px">Closing this panel keeps the reviewer session open. Closing the session ends same-session integration.</p>`;

    body.querySelectorAll('[data-finding-id]').forEach(input => {
      input.addEventListener('change', () => {
        if (!selectedIds) return;
        if (input.checked) selectedIds.add(input.dataset.findingId); else selectedIds.delete(input.dataset.findingId);
        syncCheckboxUi();
      });
    });
    const reviewSettingsLink = body.querySelector('[data-open-review-settings]');
    if (reviewSettingsLink) {
      reviewSettingsLink.onclick = () => {
        if (typeof openSettingsToReviews === 'function') openSettingsToReviews();
      };
    }
    const selectAll = body.querySelector('[data-select-all]');
    const selectNone = body.querySelector('[data-select-none]');
    if (selectAll) selectAll.onclick = () => { selectedIds = new Set(findingIds(session)); syncCheckboxUi(); };
    if (selectNone) selectNone.onclick = () => { selectedIds = new Set(); syncCheckboxUi(); };
    const replyEl = body.querySelector('[data-reply-text]');
    if (replyEl) {
      replyEl.value = draftReply;
      replyEl.addEventListener('input', () => { draftReply = replyEl.value; });
    }
    body.querySelectorAll('[data-action]').forEach(element => {
      element.onclick = () => {
        const action = element.dataset.action;
        if (action === 'reply') return sendReply();
        if (action === 'return') return _retainedReviewReturnToQueue(id, 'Deep Review changes applied. Review the revised prompt, then approve it for launch.');
        if (action === 'integration') return request(action, { selectedFindingIds: selectedIds ? [...selectedIds] : [] });
        return request(action);
      };
    });
  }

  if (copyButton) {
    copyButton.onclick = async () => {
      const session = lastResult?.session || null;
      const findings = session?.review?.findings || [];
      if (!findings.length) return;
      const text = retainedReviewCopyText({
        identity: `Deep Review — ${identityLabel}`,
        verdict: session?.review?.verdict || lastResult?.standard?.receipt?.verdict || null,
        findings,
        selectedIds,
      });
      try {
        const copied = await _retainedReviewWriteClipboard(text);
        if (!copied) throw new Error('the clipboard is unavailable');
        _retainedReviewToast('Review copied to clipboard', 'success');
      } catch (failure) {
        _retainedReviewToast(`Copy failed: ${failure?.message || 'clipboard unavailable'}`, 'error');
      }
    };
  }

  async function refresh() {
    clearTimeout(timer);
    // Superseded by another card's review, or the panel was closed. The reviewer
    // session is untouched; only this view stops polling.
    if (_retainedReviewPanelRowId !== id || !_retainedReviewPanelStillOpen()) return;
    try {
      const response = await fetch(`/api/prompts/${id}/deep-review`);
      if (!response.ok) throw new Error('Deep Review is unavailable in this build.');
      const result = await response.json();
      if (busy) return;
      if (awaitingAppliedRevision && result.session?.state === 'awaiting_prompt_approval') {
        awaitingAppliedRevision = false;
        await _retainedReviewReturnToQueue(id, 'Deep Review changes applied. Review the revised prompt, then approve it for launch.');
        return;
      }
      if (awaitingAppliedRevision && result.session?.state === 'format_error') {
        awaitingAppliedRevision = false;
        error.textContent = 'The revised prompt could not be applied. Request a corrected result or keep the current prompt.';
      }
      const json = JSON.stringify(result);
      if (json !== lastJson) { lastJson = json; lastResult = result; render(result); }
    } catch (failure) { error.textContent = failure.message; }
    finally { if (_retainedReviewPanelRowId === id && _retainedReviewPanelStillOpen()) timer = setTimeout(refresh, 2000); }
  }

  await refresh();
  return true;
}

if (typeof window !== 'undefined') {
  window.retainedReviewMount = retainedReviewMount;
  window.retainedReviewUnmount = retainedReviewUnmount;
}
