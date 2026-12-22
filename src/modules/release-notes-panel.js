// ============================================================
// Orbit — Dispatch release-notes review panel (renderer)
// ============================================================
// ONE review panel serves every Dispatch target: desktop, web, backend/service,
// Android, iOS, and custom. It shows the editable draft, the source range, the
// target, channel, destination, locale, the destination limit, and whether the
// notes will be sent externally or retained only in Orbit. Actions are Approve,
// Edit, and Regenerate. Approval is blocked whenever the notes exceed a
// destination limit, so no adapter ever truncates approved wording.

/* global esc, escJsAttr, _pbState, _pbSectionLabel, _pbPanelEl, _pbRenderBuilds, _pbBtn, _pbStatusPill */

var RN_PANEL_TEXT = {
  heading: 'Release notes',
  noTarget: 'Choose a Dispatch target to review its release notes.',
};

function rnEsc(value) {
  if (typeof esc === 'function') return esc(value);
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function rnAttr(value) {
  if (typeof escJsAttr === 'function') return escJsAttr(value);
  return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Panel state normally rides on the Dispatch panel's own state object. The
// fallback store keeps the panel usable (and testable) when it is rendered
// outside that host.
var RN_FALLBACK_STATE = {};

function rnState(cKey) {
  var st;
  if (typeof _pbState === 'function') {
    st = _pbState(cKey);
  } else {
    if (!RN_FALLBACK_STATE[cKey]) RN_FALLBACK_STATE[cKey] = {};
    st = RN_FALLBACK_STATE[cKey];
  }
  if (!st.releaseNotes) {
    st.releaseNotes = {
      loading: false, error: '', notice: '', review: null, editing: false, draftBody: '',
      target: '', channel: '', locale: 'en-US', version: '', buildIdentifier: '',
      fromCommit: '', actor: '', busy: false,
      // Populated on each render from the configured target list so the copy-to-target
      // action (below) can resolve ids to labels without re-deriving the target list.
      otherTargets: [], copyTarget: '', currentTargetLabel: '',
      // The operator's pasted notes for the build they are about to start (see
      // rnRenderDispatchNotesBox / rnAttachDispatchNotesToBuild below). Independent
      // of whichever target/version is loaded in the review panel above, because the
      // operator writes this BEFORE a build (and its identity) exists.
      dispatchDraft: '', dispatchSaving: false, dispatchResults: [],
      // The popout editor for the above. `dispatchModalDraft` is a SEPARATE buffer
      // from `dispatchDraft` — typing only ever touches this one, so Cancel (see
      // rnDispatchNotesCloseModal) can throw it away and leave the staged draft
      // exactly as it was. Both fields ride on this same persistent per-cKey state
      // object, so they survive the Dispatch panel's own poll-driven re-renders
      // untouched — see rnDispatchNotesMount for why the modal's DOM does too.
      dispatchModalOpen: false, dispatchModalDraft: '',
    };
  }
  return st.releaseNotes;
}

function rnRerender(cKey, slug) {
  var el = typeof _pbPanelEl === 'function' ? _pbPanelEl(cKey) : null;
  if (el && typeof _pbRenderBuilds === 'function') _pbRenderBuilds(cKey, slug, el);
}

function rnQuery(rn) {
  var params = new URLSearchParams();
  params.set('target', rn.target || '');
  if (rn.channel) params.set('channel', rn.channel);
  if (rn.locale) params.set('locale', rn.locale);
  if (rn.version) params.set('version', rn.version);
  if (rn.buildIdentifier) params.set('buildIdentifier', rn.buildIdentifier);
  if (rn.fromCommit) params.set('fromCommit', rn.fromCommit);
  if (rn.toCommit) params.set('toCommit', rn.toCommit);
  if (rn.buildId) params.set('buildId', rn.buildId);
  if (rn.nodeId) params.set('nodeId', rn.nodeId);
  return params.toString();
}

async function rnReleaseNotesSelectBuild(cKey, slug, build) {
  if (!build || build._legacyMobile || build.provenance === 'legacy-mobile') return;
  var rn = rnState(cKey);
  rn.buildId = String(build.id);
  rn.nodeId = build.sourceNodeId || 'local';
  rn.target = build.target || '';
  rn.version = String(build.version || '');
  rn.buildIdentifier = String(['ipa', 'aab', 'apk'].indexOf(build.kind) >= 0 ? (build.build_number || '') : build.id);
  rn.channel = '';
  rn.toCommit = build.source_commit || '';
  rn.fromCommit = '';
  rn.review = null;
  rn.editing = false;
  rn.draftBody = '';
  await rnLoadReleaseNotes(cKey, slug);
}

async function rnLoadReleaseNotes(cKey, slug) {
  var rn = rnState(cKey);
  if (!rn.target) {
    rn.review = null;
    rn.error = '';
    rn.notice = '';
    rnRerender(cKey, slug);
    return;
  }
  rn.loading = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  var query = rnQuery(rn);
  var applied = false;
  try {
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/review?' + query);
    var data = await response.json().catch(function () { return {}; });
    if (query !== rnQuery(rn)) return;
    if (!response.ok || !data.ok) throw new Error(data.error || 'Release notes could not be loaded.');
    applied = true;
    rn.review = data.review;
    if (data.review) {
      if (rn.buildId) {
        rn.target = data.review.target || '';
        rn.version = data.review.version || '';
        rn.buildIdentifier = data.review.buildIdentifier || '';
      }
      rn.channel = data.review.channel || rn.channel;
      rn.toCommit = data.review.sourceRange && data.review.sourceRange.toCommit || rn.toCommit;
      if (data.review.note) rn.draftBody = data.review.note.body || '';
    }
  } catch (error) {
    if (query !== rnQuery(rn)) return;
    rn.review = null;
    rn.error = (error && error.message) || 'Release notes could not be loaded.';
  } finally {
    if (applied || query === rnQuery(rn)) {
      rn.loading = false;
      rnRerender(cKey, slug);
    }
  }
}

async function rnReleaseNotesRegenerate(cKey, slug) {
  var rn = rnState(cKey);
  if (rn.busy) return;
  rn.busy = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  try {
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: rn.target, channel: rn.channel, locale: rn.locale,
        version: rn.version, buildIdentifier: rn.buildIdentifier, fromCommit: rn.fromCommit,
        toCommit: rn.toCommit, buildId: rn.buildId, nodeId: rn.nodeId,
      }),
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.ok) throw new Error(data.error || 'Orbit could not redraft these release notes.');
    rn.review = data.review;
    rn.draftBody = (data.review && data.review.note && data.review.note.body) || '';
    rn.editing = false;
  } catch (error) {
    rn.error = (error && error.message) || 'Orbit could not redraft these release notes.';
  } finally {
    rn.busy = false;
    rnRerender(cKey, slug);
  }
}

function rnReleaseNotesEdit(cKey, slug) {
  var rn = rnState(cKey);
  rn.editing = true;
  rn.notice = '';
  rnRerender(cKey, slug);
}

function rnReleaseNotesSetBody(cKey, value) {
  rnState(cKey).draftBody = String(value == null ? '' : value);
}

// ── Paste-before-you-build notes ────────────────────────────────────────────
// The operator wants to paste release notes once, before Dispatch starts a
// build, instead of retyping the target/channel/version/build identifier the
// review panel above requires. This box collects that paste; the identity it
// is saved under always comes from the build Dispatch actually started (see
// dashboard.html's _pbStartLaneBuild), never from a guess.

function rnDispatchNotesSetDraft(cKey, value) {
  rnState(cKey).dispatchDraft = String(value == null ? '' : value);
}

function rnDispatchNotesResult(rn, target, entry) {
  rn.dispatchResults = (rn.dispatchResults || [])
    .filter(function (r) { return r.target !== target; })
    .concat([entry]);
}

/**
 * Saves the pasted draft as a revision for ONE build Dispatch already
 * started, using that build's own identity (target, version, build
 * identifier, and the commit the build is pinned to). Called after the build
 * row exists and is never awaited by the caller, so it can never delay or
 * block a build: every outcome — including an incomplete identity, which
 * Orbit will not guess the rest of — lands in rn.dispatchResults for the
 * panel to show instead of being thrown.
 */
async function rnAttachDispatchNotesToBuild(cKey, slug, build) {
  var rn = rnState(cKey);
  var draft = String(rn.dispatchDraft || '');
  if (!draft.trim()) return;
  var target = (build && build.target) || '';
  var label = (build && build.targetLabel) || target;
  if (!target || !build.version || !build.buildIdentifier || !build.toCommit) {
    rnDispatchNotesResult(rn, target, {
      target: target, label: label, ok: false,
      error: 'Orbit could not resolve a complete release identity (target, version, build id, and source commit) for '
        + label + ', so no notes were attached. It never guesses one — save them from the review panel above once the build has one.',
    });
    rnRerender(cKey, slug);
    return;
  }
  rn.dispatchSaving = true;
  rnRerender(cKey, slug);
  try {
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/revision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: target,
        version: build.version,
        buildIdentifier: build.buildIdentifier,
        toCommit: build.toCommit,
        fromCommit: rn.fromCommit || null,
        channel: build.channel || undefined, locale: build.locale || undefined,
        body: draft,
        origin: 'dispatched',
        actor: rn.actor,
      }),
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.ok) throw new Error(data.error || ('These notes could not be saved for ' + label + '.'));
    rnDispatchNotesResult(rn, target, { target: target, label: label, ok: true });
  } catch (error) {
    rnDispatchNotesResult(rn, target, {
      target: target, label: label, ok: false,
      error: (error && error.message) || ('These notes could not be saved for ' + label + '.'),
    });
  } finally {
    rn.dispatchSaving = false;
    rnRerender(cKey, slug);
  }
}

/**
 * Renders the compact paste-in-notes control. Placed on the Dispatch panel
 * next to the version field and the Build all control (see dashboard.html),
 * NOT inside the review panel below, since it applies before any
 * target/build exists.
 *
 * This is deliberately just a status line + button, not an editable field:
 * the Dispatch panel this lives in gets fully re-rendered by a poll every
 * couple of seconds (see dashboard.html's _pbRenderBuilds), and a real
 * textarea embedded here would be torn down and rebuilt on every one of
 * those polls, stealing focus and the caret out from under anyone mid-paste.
 * The actual editor lives in a popout modal mounted straight onto
 * document.body (see rnDispatchNotesMount), a sibling of the panel element
 * this box renders into rather than a descendant of it, so panel repaints
 * never touch it.
 */
function rnRenderDispatchNotesBox(cKey, slug) {
  var rn = rnState(cKey);
  var results = rn.dispatchResults || [];
  var resultsHtml = results.length
    ? '<div style="margin-top:4px;display:flex;flex-direction:column;gap:2px;max-width:280px">' + results.map(function (r) {
        return '<div style="font-size:10px;color:' + (r.ok ? 'var(--parchment-green)' : 'var(--parchment-amber-high)') + '">'
          + rnEsc(r.label) + ': ' + (r.ok ? 'Notes saved to the review panel.' : rnEsc(r.error)) + '</div>';
      }).join('') + '</div>'
    : '';
  var count = String(rn.dispatchDraft || '').length;
  var summary = count > 0
    ? ('Release notes: ' + count + ' character' + (count === 1 ? '' : 's'))
    : 'No release notes for this build';
  return '<div style="display:flex;flex-direction:column;gap:2px;min-width:220px;max-width:280px">'
    + '<span style="font-size:10px;color:var(--parchment-text-muted);font-weight:700">Release notes for this build</span>'
    + '<button type="button" onclick="rnDispatchNotesOpenModal(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')" '
    + 'aria-haspopup="dialog" style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;'
    + 'margin-top:2px;text-align:left;padding:6px 9px;border:1px solid var(--parchment-border-strong);border-radius:6px;background:var(--parchment-surface);'
    + 'color:var(--parchment-text);font:11px \'Geist Mono\',ui-monospace,monospace;cursor:pointer">'
    + '<span>' + rnEsc(summary) + '</span><span aria-hidden="true">✎</span></button>'
    + (rn.dispatchSaving ? '<span style="font-size:10px;color:var(--parchment-text-muted)">Saving notes…</span>' : '')
    + resultsHtml
    + '</div>';
}

/**
 * The popout editor's markup. A pure function of state (like the rest of
 * this file's renderers) so it is unit-testable without a DOM — the actual
 * mount/unmount side effects live in rnDispatchNotesMount/rnDispatchNotesUnmount
 * below. Returns '' when the modal isn't open, so mounting it when closed
 * clears whatever was there.
 */
function rnRenderDispatchNotesModal(cKey, slug) {
  var rn = rnState(cKey);
  if (!rn.dispatchModalOpen) return '';
  var closeArgs = "'" + rnAttr(cKey) + "','" + rnAttr(slug) + "'";
  return '<div id="rn-dispatch-notes-modal-overlay" role="presentation" '
    + 'onmousedown="if(event.target===this){rnDispatchNotesCloseModal(' + closeArgs + ',false)}" '
    + 'onkeydown="if(event.key===\'Escape\'){event.preventDefault();rnDispatchNotesCloseModal(' + closeArgs + ',false)}" '
    + 'style="position:fixed;inset:0;z-index:10050;background:color-mix(in srgb,var(--parchment-text-high) 45%,transparent);display:flex;align-items:center;'
    + 'justify-content:center;padding:24px">'
    + '<div role="dialog" aria-modal="true" aria-labelledby="rn-dispatch-notes-modal-title" '
    + 'style="width:min(640px,100%);max-height:min(640px,90vh);display:flex;flex-direction:column;'
    + 'background:var(--parchment-surface, var(--parchment-surface-high));border:1px solid var(--parchment-border, var(--parchment-border));border-radius:14px;'
    + 'box-shadow:0 24px 64px -16px color-mix(in srgb,var(--parchment-text-high) 35%,transparent);padding:20px 22px">'
    + '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">'
    + '<h2 id="rn-dispatch-notes-modal-title" style="margin:0 0 4px;font-size:16px;font-weight:700;'
    + 'color:var(--parchment-text-high, var(--parchment-text-high))">Release notes for this build</h2>'
    + '<button type="button" aria-label="Close" onclick="rnDispatchNotesCloseModal(' + closeArgs + ',false)" '
    + 'style="border:none;background:transparent;font-size:20px;line-height:1;cursor:pointer;'
    + 'color:var(--parchment-text-muted)">&times;</button>'
    + '</div>'
    + '<p style="margin:0 0 12px;color:var(--parchment-text-muted);font-size:12px;line-height:1.4">'
    + 'These notes are attached to whichever build Dispatch starts next, using that build’s own identity. '
    + 'Paste as much as you need — Cancel leaves the previously staged draft untouched.</p>'
    + '<textarea id="rn-dispatch-notes-modal-textarea" aria-labelledby="rn-dispatch-notes-modal-title" '
    + 'placeholder="Paste release notes here before starting a build…" '
    + 'oninput="rnDispatchNotesModalInput(\'' + rnAttr(cKey) + '\',this.value)" '
    + 'style="flex:1;min-height:320px;width:100%;padding:12px 14px;border:1px solid var(--parchment-border-strong);border-radius:9px;'
    + 'font:13px \'Geist Mono\',ui-monospace,monospace;resize:vertical;background:var(--parchment-surface, var(--parchment-surface));'
    + 'color:var(--parchment-text-high, var(--parchment-text-high))">'
    + rnEsc(rn.dispatchModalDraft || '') + '</textarea>'
    + '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">'
    + rnButton('Cancel', 'rnDispatchNotesCloseModal(' + closeArgs + ',false)', false)
    + rnButton('Done', 'rnDispatchNotesCloseModal(' + closeArgs + ',true)', false, 'primary')
    + '</div></div></div>';
}

/**
 * Where the modal mounts: a host div appended directly to document.body,
 * NOT inside the Dispatch panel element (see rnRenderDispatchNotesBox's
 * comment for why). Created once and reused, mirroring the
 * apollo-as-modal-host / pd-builds-settings-overlay pattern already used
 * elsewhere in dashboard.html.
 */
function rnDispatchNotesModalHost() {
  if (typeof document === 'undefined') return null;
  var host = document.getElementById('rn-dispatch-notes-modal-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'rn-dispatch-notes-modal-host';
    document.body.appendChild(host);
  }
  return host;
}

/**
 * Paints the modal into its host. Called only on open (and on Cancel/Done,
 * which clear it) — never on every keystroke and never by the Dispatch
 * panel's poll-driven re-render, so a re-render while the operator is
 * mid-paste cannot touch this DOM subtree, steal focus, or reset the caret.
 * The textarea's value after that point is owned entirely by the browser;
 * rnDispatchNotesModalInput only mirrors it into state for Done to read.
 */
function rnDispatchNotesMount(cKey, slug) {
  var host = rnDispatchNotesModalHost();
  if (!host) return;
  host.innerHTML = rnRenderDispatchNotesModal(cKey, slug);
  var textarea = document.getElementById('rn-dispatch-notes-modal-textarea');
  if (textarea && typeof textarea.focus === 'function') {
    setTimeout(function () {
      textarea.focus();
      try { textarea.setSelectionRange(textarea.value.length, textarea.value.length); } catch (e) { /* not all inputs support range selection */ }
    }, 0);
  }
}

function rnDispatchNotesUnmount() {
  if (typeof document === 'undefined') return;
  var host = document.getElementById('rn-dispatch-notes-modal-host');
  if (host) host.innerHTML = '';
}

/**
 * Opens the popout editor, seeding its buffer from whatever draft is
 * currently staged. `dispatchModalDraft` is intentionally a copy, not an
 * alias — see the field comment in rnState.
 */
function rnDispatchNotesOpenModal(cKey, slug) {
  var rn = rnState(cKey);
  rn.dispatchModalDraft = String(rn.dispatchDraft || '');
  rn.dispatchModalOpen = true;
  rnDispatchNotesMount(cKey, slug);
}

/** Mirrors the textarea's live value into state; never re-renders the modal. */
function rnDispatchNotesModalInput(cKey, value) {
  rnState(cKey).dispatchModalDraft = String(value == null ? '' : value);
}

/**
 * Closes the popout. `commit` true is Done (the edited buffer replaces the
 * staged draft); `commit` false is Cancel, Escape, the backdrop, or the
 * close button (the buffer is discarded and the previously staged draft is
 * left exactly as it was). Either way the header control is re-rendered
 * afterward so its character count reflects the outcome.
 */
function rnDispatchNotesCloseModal(cKey, slug, commit) {
  var rn = rnState(cKey);
  if (commit) rn.dispatchDraft = String(rn.dispatchModalDraft || '');
  rn.dispatchModalOpen = false;
  rn.dispatchModalDraft = '';
  rnDispatchNotesUnmount();
  rnRerender(cKey, slug);
}

/**
 * Copies the notes body currently on screen (the draft being edited, or the
 * last-loaded revision) to the OS clipboard. Always available when there is a
 * body to copy; degrades to an error message rather than throwing when the
 * Clipboard API is unavailable or rejects.
 */
async function rnReleaseNotesCopyToClipboard(cKey, slug) {
  var rn = rnState(cKey);
  if (rn.busy) return;
  var body = rn.draftBody || '';
  if (!body.trim()) return;
  rn.busy = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  try {
    if (!navigator || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      throw new Error('Clipboard access is not available in this window.');
    }
    await navigator.clipboard.writeText(body);
    rn.notice = 'Notes copied to clipboard.';
  } catch (error) {
    rn.error = (error && error.message) || 'Could not copy notes to the clipboard.';
  } finally {
    rn.busy = false;
    rnRerender(cKey, slug);
  }
}

/**
 * Picks which other configured Dispatch target a "copy to another target"
 * action should write to. Rendered fresh on every render (see
 * rnRenderReleaseNotesPanel) from the full target list minus the one on
 * screen, so this just records the operator's choice when more than one
 * candidate exists.
 */
function rnReleaseNotesSetCopyTarget(cKey, value) {
  var rn = rnState(cKey);
  rn.copyTarget = String(value == null ? '' : value).trim();
}

/**
 * Saves the notes body currently on screen as a new draft revision for
 * another configured Dispatch target, at the same version and build
 * identifier as the target on screen. Goes through the same revision
 * endpoint as a manual edit (see rnReleaseNotesSaveEdit) so the copy is a
 * real saved revision, not just a UI trick. If the destination target
 * already has a draft, the operator is asked to confirm before it is
 * replaced.
 */
async function rnReleaseNotesCopyToTarget(cKey, slug) {
  var rn = rnState(cKey);
  if (rn.busy) return;
  var body = rn.draftBody || '';
  if (!body.trim()) return;
  var others = rn.otherTargets || [];
  var destId = rn.copyTarget || (others[0] && others[0].id) || '';
  var dest = null;
  for (var i = 0; i < others.length; i++) {
    if (others[i].id === destId) { dest = others[i]; break; }
  }
  if (!dest) {
    rn.error = 'Choose another Dispatch target to copy these notes to.';
    rnRerender(cKey, slug);
    return;
  }
  rn.busy = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  try {
    var existingBody = '';
    var checkFailed = false;
    try {
      var checkParams = new URLSearchParams();
      checkParams.set('target', dest.id);
      if (rn.channel) checkParams.set('channel', rn.channel);
      if (rn.locale) checkParams.set('locale', rn.locale);
      if (rn.version) checkParams.set('version', rn.version);
      if (rn.buildIdentifier) checkParams.set('buildIdentifier', rn.buildIdentifier);
      if (rn.fromCommit) checkParams.set('fromCommit', rn.fromCommit);
      var checkResponse = await fetch('/release/notes/' + encodeURIComponent(slug) + '/review?' + checkParams.toString());
      var checkData = await checkResponse.json().catch(function () { return {}; });
      if (checkResponse.ok && checkData.ok && checkData.review && checkData.review.note) {
        existingBody = checkData.review.note.body || '';
      }
      checkFailed = !(checkResponse.ok && checkData.ok);
    } catch (checkError) {
      checkFailed = true;
    }
    if (checkFailed) {
      // Unknown is not the same as empty. Copying anyway could silently destroy
      // notes somebody wrote, so ask instead of guessing.
      if (!window.confirm(
        'Orbit could not check whether ' + dest.label + ' already has draft release notes.'
        + '\n\nCopy anyway? Any existing draft there would be replaced.'
      )) {
        rn.busy = false;
        rnRerender(cKey, slug);
        return;
      }
    }
    if (existingBody.trim()) {
      var preview = existingBody.length > 160 ? existingBody.slice(0, 160) + '…' : existingBody;
      var confirmed = window.confirm(
        dest.label + ' already has draft release notes (' + existingBody.length + ' characters):\n\n' + preview
        + '\n\nReplace them with the notes copied from ' + (rn.currentTargetLabel || rn.target) + '?'
      );
      if (!confirmed) {
        rn.busy = false;
        rnRerender(cKey, slug);
        return;
      }
    }
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/revision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: dest.id, channel: rn.channel, locale: rn.locale,
        version: rn.version, buildIdentifier: rn.buildIdentifier, fromCommit: rn.fromCommit,
        body: body, origin: 'copied', actor: rn.actor,
      }),
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.ok) throw new Error(data.error || ('These notes could not be copied to ' + dest.label + '.'));
    rn.notice = existingBody.trim()
      ? ('Replaced ' + dest.label + '’s existing draft with these notes.')
      : ('Copied these notes to ' + dest.label + '.');
  } catch (error) {
    rn.error = (error && error.message) || ('These notes could not be copied to ' + dest.label + '.');
  } finally {
    rn.busy = false;
    rnRerender(cKey, slug);
  }
}

async function rnReleaseNotesSaveEdit(cKey, slug) {
  var rn = rnState(cKey);
  if (rn.busy) return;
  if (!rn.target || !rn.version || !rn.buildIdentifier || !rn.toCommit) {
    rn.dispatchDraft = rn.draftBody;
    rn.notice = 'Draft staged for the next build. Approval needs the missing release identity and source range.';
    rn.editing = false;
    rnRerender(cKey, slug);
    return;
  }
  rn.busy = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  try {
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/revision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: rn.target, channel: rn.channel, locale: rn.locale,
        version: rn.version, buildIdentifier: rn.buildIdentifier, fromCommit: rn.fromCommit,
        toCommit: rn.toCommit, buildId: rn.buildId, nodeId: rn.nodeId,
        body: rn.draftBody, origin: 'edited', actor: rn.actor,
      }),
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.ok) throw new Error(data.error || 'These release notes could not be saved.');
    rn.editing = false;
    await rnLoadReleaseNotes(cKey, slug);
    return;
  } catch (error) {
    rn.error = (error && error.message) || 'These release notes could not be saved.';
  } finally {
    rn.busy = false;
    rnRerender(cKey, slug);
  }
}

async function rnReleaseNotesApprove(cKey, slug) {
  var rn = rnState(cKey);
  var review = rn.review;
  if (!review || !review.note || rn.busy) return;
  var limit = review.destinationInfo && review.destinationInfo.maxLength;
  if (limit && (review.note.body || '').length > limit) {
    rn.error = 'These notes are longer than ' + limit + ' characters, which ' + review.destinationInfo.label
      + ' will not accept. Edit them; Orbit never truncates approved wording.';
    rnRerender(cKey, slug);
    return;
  }
  rn.busy = true;
  rn.error = '';
  rn.notice = '';
  rnRerender(cKey, slug);
  try {
    var response = await fetch('/release/notes/' + encodeURIComponent(slug) + '/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        noteId: review.note.id,
        identityFingerprint: review.identityFingerprint,
        buildId: rn.buildId, nodeId: rn.nodeId, fromCommit: review.sourceRange && review.sourceRange.fromCommit,
        locale: rn.locale,
        approvedBy: rn.actor || 'operator',
        maxLength: limit || null,
      }),
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.ok) throw new Error(data.error || 'These release notes could not be approved.');
    await rnLoadReleaseNotes(cKey, slug);
    return;
  } catch (error) {
    rn.error = (error && error.message) || 'These release notes could not be approved.';
  } finally {
    rn.busy = false;
    rnRerender(cKey, slug);
  }
}

async function rnReleaseNotesUpload(cKey, slug) {
  var rn = rnState(cKey);
  if (!rn.buildId || rn.nodeId !== 'local' || !rn.review || !rn.review.ready || rn.busy) return;
  rn.busy = true;
  rn.error = '';
  rnRerender(cKey, slug);
  try {
    var response = await fetch('/release/build/' + encodeURIComponent(rn.buildId) + '/upload', { method: 'POST' });
    var data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || 'The verified artifact could not be uploaded.');
    rn.notice = 'Store upload completed using the retained artifact.';
    if (typeof _pbLoadBuilds === 'function') await _pbLoadBuilds(cKey, slug, typeof _pbPanelEl === 'function' ? _pbPanelEl(cKey) : null);
  } catch (error) { rn.error = error.message; }
  finally { rn.busy = false; rnRerender(cKey, slug); }
}

function rnReleaseNotesSetField(cKey, slug, field, value) {
  var rn = rnState(cKey);
  if (field === 'editing') {
    rn.editing = false;
    rn.draftBody = rn.review && rn.review.note ? rn.review.note.body : rn.draftBody;
    rnRerender(cKey, slug);
    return;
  }
  rn[field] = String(value == null ? '' : value).trim();
  if (['target', 'version', 'buildIdentifier', 'channel'].indexOf(field) >= 0) rn.buildId = '';
  if (field === 'target') { rn.channel = ''; rn.toCommit = ''; }
  rn.review = null;
  rn.notice = '';
  return rnLoadReleaseNotes(cKey, slug);
}

function rnBadge(label, tone) {
  if (typeof _pbStatusPill === 'function') return _pbStatusPill(label, tone === 'ok' ? 'green' : tone === 'warn' ? 'amber' : 'muted');
  var colors = {
    ok: ['var(--parchment-green-a12)', 'var(--parchment-green)'],
    warn: ['var(--parchment-amber-a10)', 'var(--parchment-amber-high)'],
    info: ['var(--parchment-surface-low)', 'var(--parchment-text)'],
  };
  var pair = colors[tone] || colors.info;
  return '<span style="display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;background:' + pair[0]
    + ';color:' + pair[1] + ";font:700 10px 'Geist Mono',ui-monospace,monospace\">" + rnEsc(label) + '</span>';
}

function rnFactRow(label, value) {
  return '<div style="display:flex;gap:8px;align-items:baseline"><span style="min-width:104px;color:var(--parchment-text-muted);font-size:10px;text-transform:uppercase;letter-spacing:0.04em">'
    + rnEsc(label) + '</span><span style="flex:1;color:var(--parchment-text-high);font-size:11px;font-family:\'Geist Mono\',ui-monospace,monospace;word-break:break-all">'
    + rnEsc(value == null || value === '' ? '—' : value) + '</span></div>';
}

function rnButton(label, handler, disabled, tone) {
  if (typeof _pbBtn === 'function') return _pbBtn(label, 'edit_note', handler, 'var(--parchment-amber)', disabled, '', true);
  var background = tone === 'primary' ? 'var(--parchment-green)' : 'var(--parchment-surface)';
  var color = tone === 'primary' ? 'var(--parchment-surface)' : 'var(--parchment-text)';
  return '<button type="button" ' + (disabled ? 'disabled ' : '') + 'onclick="' + handler
    + '" style="border:1px solid var(--parchment-border);border-radius:6px;padding:5px 10px;font-size:11px;font-weight:700;cursor:'
    + (disabled ? 'not-allowed' : 'pointer') + ';opacity:' + (disabled ? '0.5' : '1')
    + ';background:' + background + ';color:' + color + '">' + rnEsc(label) + '</button>';
}

/**
 * Render the shared review panel. `targets` is the configured Dispatch target
 * list, so the same panel serves desktop, web, service, mobile, and custom.
 */
function rnRenderReleaseNotesPanel(cKey, slug, targets) {
  var rn = rnState(cKey);
  var options = (targets || []).map(function (entry) {
    var id = entry && entry[0];
    var spec = (entry && entry[1]) || {};
    return '<option value="' + rnEsc(id) + '"' + (rn.target === id ? ' selected' : '') + '>'
      + rnEsc(spec.label || id) + '</option>';
  }).join('');

  // Recomputed on every render from the full configured target list, so the
  // "copy to another target" action always offers every OTHER configured
  // target (not the one currently on screen) with a human label.
  var otherTargets = (targets || [])
    .filter(function (entry) { return entry && entry[0] && entry[0] !== rn.target; })
    .map(function (entry) {
      var spec = entry[1] || {};
      return { id: entry[0], label: spec.label || entry[0] };
    });
  rn.otherTargets = otherTargets;
  if (otherTargets.length && !otherTargets.some(function (o) { return o.id === rn.copyTarget; })) {
    rn.copyTarget = otherTargets[0].id;
  } else if (!otherTargets.length) {
    rn.copyTarget = '';
  }
  var currentTargetEntry = (targets || []).filter(function (entry) { return entry && entry[0] === rn.target; })[0];
  rn.currentTargetLabel = (currentTargetEntry && currentTargetEntry[1] && currentTargetEntry[1].label) || rn.target;

  var builds = typeof _pbState === 'function' ? (_pbState(cKey).builds || []) : [];
  var buildChoices = builds.filter(function (build) { return !build._legacyMobile && String(build.id || '').indexOf('intent:') !== 0; }).map(function (build) {
    var key = typeof _pbBuildKey === 'function' ? _pbBuildKey(build) : String(build.id);
    return '<option value="' + rnEsc(key) + '"' + (String(build.id) === rn.buildId ? ' selected' : '') + '>'
      + rnEsc((build.target || '') + ' · ' + (build.version || 'version missing') + ' (' + (build.build_number || build.id) + ') · ' + build.status) + '</option>';
  }).join('');
  var controls = '<label style="display:block;margin-top:8px;font-size:10px">Build from history<select style="width:100%" onchange="pdBuildsSelectBuild(\''
    + rnAttr(cKey) + "','" + rnAttr(slug) + '\',this.value)"><option value="">Draft before a build / select a finished build…</option>' + buildChoices + '</select></label>'
    + '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-top:8px">'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Target<select onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'target\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px">'
    + '<option value="">Select…</option>' + options + '</select></label>'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Channel<input value="' + rnEsc(rn.channel)
    + '" placeholder="production" onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'channel\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px"></label>'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Version<input value="' + rnEsc(rn.version)
    + '" placeholder="1.2.3" onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'version\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px"></label>'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Build identifier<input value="' + rnEsc(rn.buildIdentifier)
    + '" placeholder="version code / build number" onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'buildIdentifier\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px"></label>'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Locale<input value="' + rnEsc(rn.locale)
    + '" onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'locale\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px"></label>'
    + '<label style="font-size:10px;color:var(--parchment-text-muted)">Source range start<input value="' + rnEsc(rn.fromCommit)
    + '" placeholder="commit (required with no prior release)" onchange="rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug)
    + '\',\'fromCommit\',this.value)" style="width:100%;margin-top:2px;padding:4px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px"></label>'
    + '</div>';

  var body = '';
  if (rn.loading) {
    body = '<div style="padding:10px 0;color:var(--parchment-text-muted);font-size:12px">Loading release notes…</div>';
  } else if (!rn.target) {
    body = '<div style="padding:10px 0;color:var(--parchment-text-muted);font-size:12px">' + rnEsc(RN_PANEL_TEXT.noTarget)
      + ' You can draft now; approval needs the real release identity and source range.</div>'
      + rnButton('Edit draft', 'rnDispatchNotesOpenModal(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', false);
  } else if (rn.error && !rn.review) {
    body = '<div role="alert" style="padding:9px 11px;border-radius:8px;background:var(--parchment-amber-a10);border:1px solid var(--parchment-amber-a25);color:var(--parchment-amber-high);font-size:12px">'
      + rnEsc(rn.error) + '</div>'
      + rnButton('Edit draft', 'rnDispatchNotesOpenModal(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', false);
  } else if (rn.review) {
    var review = rn.review;
    var missing = review.missingFields || [!rn.version && 'version', !rn.buildIdentifier && 'build number / identifier'].filter(Boolean);
    var destination = review.destinationInfo || {};
    var note = review.note;
    var length = note ? (note.body || '').length : 0;
    var overLimit = !!(destination.maxLength && length > destination.maxLength);
    var delivery = destination.sentExternally
      ? rnBadge('Sent to ' + (destination.label || review.destination), 'ok')
      : rnBadge('Retained in Orbit only', 'warn');
    var approval = note && note.approvalState === 'approved'
      ? rnBadge('Approved by ' + (note.approvedBy || 'unknown'), 'ok')
      : rnBadge(note ? 'Awaiting approval' : 'No notes yet', 'warn');

    var facts = '<div style="display:grid;gap:4px;margin-top:8px">'
      + rnFactRow('Target', review.target)
      + rnFactRow('Channel', review.channel)
      + rnFactRow('Destination', (destination.label || review.destination) + (destination.field ? ' · ' + destination.field : ''))
      + rnFactRow('Locale', review.locale)
      + rnFactRow('Version / build', review.version + ' · ' + review.buildIdentifier)
      + rnFactRow('Source range', (review.sourceRange.fromCommit || '[source start required]') + ' → ' + (review.sourceRange.toCommit || '[source commit missing]'))
      + rnFactRow('Destination limit', destination.maxLength ? destination.maxLength + ' characters (' + length + ' used)' : 'No published limit')
      + '</div>';

    var editor = rn.editing
      ? '<textarea id="rn-body-' + rnEsc(cKey) + '" oninput="rnReleaseNotesSetBody(\'' + rnAttr(cKey) + '\',this.value)"'
        + ' style="width:100%;margin-top:8px;min-height:120px;padding:9px;border:1px solid var(--parchment-border-strong);border-radius:8px;font:12px \'Geist Mono\',ui-monospace,monospace">'
        + rnEsc(rn.draftBody) + '</textarea>'
        + '<div style="display:flex;gap:6px;margin-top:6px">'
        + rnButton('Save revision', 'rnReleaseNotesSaveEdit(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', rn.busy, 'primary')
        + rnButton('Cancel', 'rnReleaseNotesSetField(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\',\'editing\',\'\')', rn.busy)
        + '</div>'
      : '<pre style="margin:8px 0 0;padding:10px;background:var(--parchment-surface);border:1px solid var(--parchment-border);border-radius:8px;white-space:pre-wrap;font:12px \'Geist Mono\',ui-monospace,monospace;color:var(--parchment-text-high);max-height:190px;overflow:auto">'
        + rnEsc(note ? note.body : (review.blockedReason || 'No draft yet.')) + '</pre>';

    // Notes are usually identical across Dispatch targets (desktop, web, mobile,
    // …), so once a draft body is on screen the operator can copy it verbatim
    // instead of retyping it for every other target.
    var hasBody = !!((rn.draftBody || '').trim());
    var copyRow = '';
    if (hasBody) {
      var copyTargetControl = '';
      var copyToTargetLabel = 'Copy to another target';
      if (rn.otherTargets.length > 1) {
        var copyTargetOptions = rn.otherTargets.map(function (candidate) {
          return '<option value="' + rnEsc(candidate.id) + '"' + (rn.copyTarget === candidate.id ? ' selected' : '') + '>'
            + rnEsc(candidate.label) + '</option>';
        }).join('');
        copyTargetControl = '<select onchange="rnReleaseNotesSetCopyTarget(\'' + rnAttr(cKey) + '\',this.value)" '
          + 'style="padding:5px 6px;border:1px solid var(--parchment-border-strong);border-radius:6px;font-size:11px">' + copyTargetOptions + '</select>';
        copyToTargetLabel = 'Copy to selected target';
      } else if (rn.otherTargets.length === 1) {
        copyToTargetLabel = 'Copy to ' + rn.otherTargets[0].label;
      }
      var copyToTargetDisabled = rn.busy || !rn.otherTargets.length;
      copyRow = '<div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center">'
        + rnButton('Copy to clipboard', 'rnReleaseNotesCopyToClipboard(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', rn.busy)
        + copyTargetControl
        + rnButton(copyToTargetLabel, 'rnReleaseNotesCopyToTarget(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', copyToTargetDisabled)
        + (rn.otherTargets.length ? '' : '<span style="font-size:10px;color:var(--parchment-text-muted)">No other Dispatch targets are configured.</span>')
        + '</div>';
    }

    var limitWarning = overLimit
      ? '<div role="alert" style="margin-top:8px;padding:9px 11px;border-radius:8px;background:var(--parchment-amber-a10);border:1px solid var(--parchment-amber-a25);color:var(--parchment-amber-high);font-size:12px">'
        + 'These notes are ' + length + ' characters but ' + rnEsc(destination.label || review.destination) + ' accepts '
        + destination.maxLength + '. Edit them before approving — Orbit will not truncate approved wording.</div>'
      : '';

    var blocked = review.blockedReason && !overLimit
      ? '<div role="status" style="margin-top:8px;padding:9px 11px;border-radius:8px;background:var(--parchment-amber-a10);border:1px solid var(--parchment-amber-a25);color:var(--parchment-amber-high);font-size:12px">'
        + rnEsc(review.blockedReason) + '</div>'
      : '';

    var errorBox = rn.error
      ? '<div role="alert" style="margin-top:8px;padding:9px 11px;border-radius:8px;background:var(--parchment-amber-a10);border:1px solid var(--parchment-amber-a25);color:var(--parchment-amber-high);font-size:12px">'
        + rnEsc(rn.error) + '</div>'
      : '';

    var noticeBox = rn.notice
      ? '<div role="status" style="margin-top:8px;padding:9px 11px;border-radius:8px;background:var(--parchment-green-a10);border:1px solid var(--parchment-green-a30);color:var(--parchment-green);font-size:12px">'
        + rnEsc(rn.notice) + '</div>'
      : '';

    var actions = '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">'
      + rnButton('Approve', 'rnReleaseNotesApprove(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')',
        rn.busy || !note || overLimit || (note && note.approvalState === 'approved'), 'primary')
      + rnButton('Edit', 'rnReleaseNotesEdit(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', rn.busy || rn.editing)
      + rnButton('Regenerate', 'rnReleaseNotesRegenerate(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', rn.busy)
      + (rn.buildId && rn.nodeId === 'local' && builds.some(function (build) { return String(build.id) === rn.buildId && ['ipa', 'aab'].indexOf(build.kind) >= 0 && build.upload_outcome !== 'upload-completed'; })
        ? rnButton('Upload verified artifact', 'rnReleaseNotesUpload(\'' + rnAttr(cKey) + "','" + rnAttr(slug) + '\')', rn.busy || !review.ready || rn.editing || !!review.artifactReuseReason) : '')
      + '</div>';

    body = (missing.length ? '<div role="status">Missing: ' + rnEsc(missing.join(', ')) + '. Drafting remains available.</div>' : '')
      + (rn.notice ? '<div role="status">' + rnEsc(rn.notice) + '</div>' : '')
      + (review.artifactReuseReason ? '<div role="status">' + rnEsc(review.artifactReuseReason) + '</div>' : '')
      + (rn.buildId && rn.nodeId !== 'local' ? '<div role="status">Notes remain in this Orbit database. Continue publication on the build machine with its approved notes.</div>' : '')
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">' + delivery + approval + '</div>'
      + facts + editor + copyRow + limitWarning + blocked + errorBox + noticeBox + actions;
  }

  var heading = typeof _pbSectionLabel === 'function'
    ? _pbSectionLabel(RN_PANEL_TEXT.heading)
    : '<span style="font-size:11px;font-weight:700;color:var(--parchment-text-muted)">' + RN_PANEL_TEXT.heading + '</span>';

  return '<section data-release-notes-panel="' + rnEsc(cKey)
    + '" style="margin-top:16px;padding:12px 14px;background:var(--parchment-surface, var(--parchment-surface-high));border:1px solid var(--parchment-border, var(--parchment-border));border-radius:9px">'
    + heading
    + '<div style="margin-top:4px;color:var(--parchment-text-muted);font-size:11px">Every customer-facing publication needs approved, source-linked notes. Build-only actions stay available.</div>'
    + controls + body + '</section>';
}

if (typeof window !== 'undefined') {
  window.rnRenderReleaseNotesPanel = rnRenderReleaseNotesPanel;
  window.rnLoadReleaseNotes = rnLoadReleaseNotes;
  window.rnReleaseNotesSelectBuild = rnReleaseNotesSelectBuild;
  window.rnReleaseNotesApprove = rnReleaseNotesApprove;
  window.rnReleaseNotesUpload = rnReleaseNotesUpload;
  window.rnReleaseNotesEdit = rnReleaseNotesEdit;
  window.rnReleaseNotesSaveEdit = rnReleaseNotesSaveEdit;
  window.rnReleaseNotesRegenerate = rnReleaseNotesRegenerate;
  window.rnReleaseNotesSetBody = rnReleaseNotesSetBody;
  window.rnReleaseNotesSetField = rnReleaseNotesSetField;
  window.rnReleaseNotesCopyToClipboard = rnReleaseNotesCopyToClipboard;
  window.rnReleaseNotesSetCopyTarget = rnReleaseNotesSetCopyTarget;
  window.rnReleaseNotesCopyToTarget = rnReleaseNotesCopyToTarget;
  window.rnRenderDispatchNotesBox = rnRenderDispatchNotesBox;
  window.rnDispatchNotesSetDraft = rnDispatchNotesSetDraft;
  window.rnAttachDispatchNotesToBuild = rnAttachDispatchNotesToBuild;
  window.rnRenderDispatchNotesModal = rnRenderDispatchNotesModal;
  window.rnDispatchNotesOpenModal = rnDispatchNotesOpenModal;
  window.rnDispatchNotesModalInput = rnDispatchNotesModalInput;
  window.rnDispatchNotesCloseModal = rnDispatchNotesCloseModal;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    rnRenderReleaseNotesPanel, rnState, rnFactRow, rnBadge,
    rnReleaseNotesCopyToClipboard, rnReleaseNotesSetCopyTarget, rnReleaseNotesCopyToTarget,
    rnRenderDispatchNotesBox, rnDispatchNotesSetDraft, rnAttachDispatchNotesToBuild,
    rnRenderDispatchNotesModal, rnDispatchNotesOpenModal, rnDispatchNotesModalInput, rnDispatchNotesCloseModal,
  };
}
