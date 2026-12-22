/* global enterBenchmarkMode */
// #8590 — Agent Scorecard surfaces in the dashboard: the one-line reads from
// agent-scorecard/surfaces.js shown on the new-prompt model picker, the
// completion card and the daily summary, plus the "Run a benchmark…" offer.
//
// Classic script (window.OrbitScorecardSurfaces). Every call is fail-open: a
// slow or failing read shows nothing, never an error. Nothing here writes to
// the model <select>; the picker line informs only. No pop-ups: the lines and
// the offer sit inline under the picker.
//
// Styling follows the new-prompt modal's existing note text
// (--parchment-text-muted, 11px) and the completion card's evidence block.
(function () {
  'use strict';

  var PICKER_DEBOUNCE_MS = 400;
  var DAILY_TTL_MS = 5 * 60 * 1000;
  var state = {
    pickerTimer: null,
    pickerSeq: 0,
    shownPicker: '',
    suggestion: null,
    suggestionSeq: 0,
    completions: new Map(),
    daily: { status: 'idle', data: null, at: 0 },
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fetcher() {
    return typeof safeFetch === 'function' ? safeFetch : null;
  }

  function call(path, body) {
    var f = fetcher();
    if (!f) return Promise.resolve(null);
    var options = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    };
    return Promise.resolve(f(path, 5000, options)).catch(function () { return null; });
  }

  // Reports shown / followed / dismissed to the opt-in usage sender (#8588).
  function reportSurface(surface, action) {
    return call('/api/usage-sharing/surface-event', { surface: surface, action: action });
  }

  function field(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  // ── model picker ───────────────────────────────────────────────────────

  function pickerInputs() {
    var project = field('np-project');
    var content = field('np-content');
    var model = field('np-model');
    return {
      project: project ? project.value : '',
      content: content ? content.value : '',
      model: model ? model.value : '',
    };
  }

  function renderPickerLine(text) {
    var el = field('np-scorecard-line');
    if (!el) return;
    el.textContent = text || '';
    el.style.display = text ? '' : 'none';
  }

  function refreshPicker() {
    var input = pickerInputs();
    var seq = ++state.pickerSeq;
    if (!input.project) { renderPickerLine(''); return Promise.resolve(null); }
    return call('/api/agent-scorecard/surface/picker', input).then(function (body) {
      if (seq !== state.pickerSeq) return null; // a newer read superseded this one
      var picker = body && body.ok ? body.picker : null;
      var text = picker && picker.line ? picker.line : '';
      renderPickerLine(text);
      if (text && text !== state.shownPicker) reportSurface('model-picker', 'shown');
      state.shownPicker = text;
      return picker;
    });
  }

  function scheduleRefreshPicker() {
    if (state.pickerTimer) clearTimeout(state.pickerTimer);
    state.pickerTimer = setTimeout(function () { state.pickerTimer = null; void refreshPicker(); }, PICKER_DEBOUNCE_MS);
  }

  // ── benchmark suggestion ───────────────────────────────────────────────

  function renderSuggestion() {
    var host = field('np-scorecard-suggestion');
    if (!host) return;
    var s = state.suggestion;
    if (!s) { host.style.display = 'none'; host.innerHTML = ''; return; }
    var link = 'background:none;border:none;padding:0;cursor:pointer;font:inherit;font-weight:700;color:var(--parchment-amber);text-decoration:underline';
    host.style.display = '';
    host.innerHTML = '<span data-scorecard-suggestion-text="true">' + esc(s.text) + '</span> '
      + '<button type="button" data-scorecard-suggestion-follow="true" style="' + link + '" onclick="OrbitScorecardSurfaces.followSuggestion()">Pre-fill Benchmark Mode</button> '
      + '<button type="button" data-scorecard-suggestion-dismiss="true" style="' + link + ';font-weight:500;color:var(--parchment-text-muted)" onclick="OrbitScorecardSurfaces.dismissSuggestion()">Not now</button>';
  }

  // Offered once a week per project and not for 30 days after a dismissal; the
  // server enforces both, so asking again just returns nothing.
  function offerSuggestion() {
    var project = pickerInputs().project;
    if (!project) { state.suggestion = null; renderSuggestion(); return Promise.resolve(null); }
    if (state.suggestion && state.suggestion.project === project) { renderSuggestion(); return Promise.resolve(state.suggestion); }
    var seq = ++state.suggestionSeq;
    return call('/api/agent-scorecard/surface/suggestion', { project: project }).then(function (body) {
      if (seq !== state.suggestionSeq) return null;
      state.suggestion = body && body.ok ? body.suggestion : null;
      renderSuggestion();
      return state.suggestion;
    });
  }

  function followSuggestion() {
    var s = state.suggestion;
    if (!s) return;
    reportSurface('benchmark-suggestion', 'followed');
    state.suggestion = null;
    renderSuggestion();
    if (typeof closeNewPromptModal === 'function') closeNewPromptModal();
    if (typeof enterBenchmarkMode === 'function') enterBenchmarkMode();
    if (typeof window !== 'undefined' && typeof window._benchPrefill === 'function') {
      window._benchPrefill({ category: s.category, models: s.models, project: s.project });
    }
  }

  function dismissSuggestion() {
    var s = state.suggestion;
    if (!s) return;
    state.suggestion = null;
    renderSuggestion();
    void call('/api/agent-scorecard/surface/suggestion/dismiss', { project: s.project });
  }

  // Called when the new-prompt modal opens and when its project changes.
  function onPromptModalOpen() {
    state.shownPicker = '';
    renderPickerLine('');
    state.suggestion = null;
    renderSuggestion();
    void refreshPicker();
    void offerSuggestion();
  }

  function onPromptProjectChange() {
    state.suggestion = null;
    renderSuggestion();
    void refreshPicker();
    void offerSuggestion();
  }

  // ── completion card ────────────────────────────────────────────────────

  function completionKey(slug, number) {
    return slug && number != null && number !== '' ? String(slug) + '#' + String(number) : null;
  }

  function completionHtml(slug, number) {
    var key = completionKey(slug, number);
    var hit = key ? state.completions.get(key) : null;
    if (!hit || hit.status !== 'ready' || !hit.line) return '';
    return '<div data-scorecard-completion-line="true" class="bold-completions-__terminal-evidence" style="margin-top:6px" onclick="event.stopPropagation()">'
      + esc(hit.line) + '</div>';
  }

  // Loads the line once per card, then asks the card to redraw.
  function ensureCompletion(slug, number, onReady) {
    var key = completionKey(slug, number);
    if (!key || state.completions.has(key)) return Promise.resolve(null);
    state.completions.set(key, { status: 'loading', line: null });
    var path = '/api/agent-scorecard/surface/completion?project=' + encodeURIComponent(slug) + '&number=' + encodeURIComponent(String(number));
    return call(path).then(function (body) {
      var completion = body && body.ok ? body.completion : null;
      state.completions.set(key, { status: 'ready', line: completion && completion.line ? completion.line : null });
      if (completion && completion.line && typeof onReady === 'function') onReady();
      return completion;
    });
  }

  // ── daily summary ──────────────────────────────────────────────────────

  function dailyHtml(onReady) {
    var daily = state.daily;
    var now = Date.now();
    if (daily.status !== 'loading' && (daily.status === 'idle' || now - daily.at > DAILY_TTL_MS)) {
      daily.status = 'loading';
      void call('/api/agent-scorecard/surface/daily').then(function (body) {
        var lines = body && body.ok && body.daily && Array.isArray(body.daily.lines) ? body.daily.lines : [];
        state.daily = { status: 'ready', data: lines, at: Date.now() };
        if (lines.length && typeof onReady === 'function') onReady();
      });
    }
    var lines = state.daily.data;
    if (!lines || !lines.length) return '';
    return '<div class="ds-narr-card" data-scorecard-daily="true">'
      + lines.map(function (line) { return '<p class="ds-narr-body">' + esc(line) + '</p>'; }).join('')
      + '</div>';
  }

  var api = {
    refreshPicker: refreshPicker,
    scheduleRefreshPicker: scheduleRefreshPicker,
    offerSuggestion: offerSuggestion,
    followSuggestion: followSuggestion,
    dismissSuggestion: dismissSuggestion,
    onPromptModalOpen: onPromptModalOpen,
    onPromptProjectChange: onPromptProjectChange,
    completionHtml: completionHtml,
    ensureCompletion: ensureCompletion,
    dailyHtml: dailyHtml,
    _state: state,
  };
  if (typeof window !== 'undefined') window.OrbitScorecardSurfaces = api;
}());
