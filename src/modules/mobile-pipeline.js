// src/modules/mobile-pipeline.js
// Mobile PWA v2.0 — Pipeline tab list view.
// Classic <script> — no import/export. Registers the Pipeline tab renderer
// with window.MobileShell (shipped in mobile-shell.js, Phase 1 / Sub-A).
//
// What this file provides:
//   • The cross-project Pipeline feed (list rows) rendered into the mobile
//     shell's content region.
//   • Filter chips — All · Pending · Running · Completed — with live counts.
//   • Pull-to-refresh (native-feeling drag at scrollTop 0) → rpPipelineForceRefresh.
//   • An "Approve all" action bar (shown when ≥1 prompt awaits approval) that
//     ALWAYS confirms via a dialog before approving.
//   • Tap a row → fullscreen prompt detail (MobileShell.pushView).
//   • Distinct empty states per filter.
//
// Data + behaviour are sourced from the existing desktop pipeline runtime so
// the mobile remote stays in lockstep with the desktop:
//   • window._rpPipelineData       — the live cross-project feed array
//   • rpPipelineForceRefresh()     — re-fetch /queue/all (pull-to-refresh)
//   • rpPipelineRelativeTime(iso)  — relative-time formatter
//   • pipelineApproveQueueItem(…)  — the canonical approve action (optimistic)
//   • projColor(slug)              — canonical project-color token lookup
//                                    (reads state.statuses — NO hardcoded dots)
// All of the above are referenced lazily (at interaction time), so load order
// relative to pipeline.js does not matter.

(function (g) {
  'use strict';

  var TAB_ID = 'pipeline';

  // ── local helpers ────────────────────────────────────────────────────
  function _esc(s) {
    if (typeof g.esc === 'function') { try { return g.esc(s); } catch (_e) { /* fall through */ } }
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function _icon(name, opts) {
    var shell = g.MobileShell;
    if (shell && typeof shell.Icon === 'function') return shell.Icon(name, opts);
    // Minimal fallback if the shell helper is unavailable.
    opts = opts || {};
    var size = opts.size || 20;
    var color = opts.color ? ('color:' + opts.color + ';') : '';
    return '<span class="material-symbols-rounded" style="font-size:' + size + 'px;line-height:1;' +
      color + 'flex-shrink:0">' + _esc(name) + '</span>';
  }

  // Canonical project dot — color comes from the token table (state.statuses),
  // never a hardcoded per-project hex.
  function _projColor(slug) {
    if (typeof g.projColor === 'function') { try { return g.projColor(slug) || '#6B7280'; } catch (_e) { return '#6B7280'; } }
    return '#6B7280';
  }
  function _dotHtml(slug) {
    if (typeof g.projColorHtml === 'function') { try { return g.projColorHtml(slug); } catch (_e) { /* fall through */ } }
    return '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
      _projColor(slug) + ';flex-shrink:0" aria-hidden="true"></span>';
  }

  function _relTime(iso) {
    if (typeof g.rpPipelineRelativeTime === 'function') { try { return g.rpPipelineRelativeTime(iso) || ''; } catch (_e) { return ''; } }
    return '';
  }

  function _toast(msg, type, project) {
    if (typeof g.showToast === 'function') { try { g.showToast(msg, type || 'info', project); } catch (_e) { /* noop */ } }
  }

  // ── data access ──────────────────────────────────────────────────────
  function _rawItems() {
    return Array.isArray(g._rpPipelineData) ? g._rpPipelineData : [];
  }

  function _liveItems() {
    var items = _rawItems().slice();
    var dashState = g._dashState;
    var pipelineItems = dashState && dashState.pipeline && dashState.pipeline.items;
    if (!pipelineItems || typeof pipelineItems.forEach !== 'function') return items;
    var byQueueRowId = new Map();
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item && item.queueRowId != null) byQueueRowId.set(String(item.queueRowId), i);
    }
    pipelineItems.forEach(function (item, queueRowId) {
      var key = String(queueRowId);
      if (byQueueRowId.has(key)) items[byQueueRowId.get(key)] = item;
      else items.push(item);
    });
    return items;
  }

  function _isRecentError(item) {
    return item?.pipelineOutcome?.kind === 'actionable_failure'
      && item.pipelineOutcome.actionAvailable === true;
  }

  function _badgeLabel(value) {
    if (value == null || value === '') return null;
    var n = Number(value);
    if (Number.isFinite(n) && n === 0) return null;
    if (Number.isFinite(n) && n > 9) return '9+';
    return String(value);
  }

  function _bucket(item) {
    return g.OrbitPipelineStore.derivePresentation(item).filterBucket;
  }

  function _pillKind(item) {
    return g.OrbitPipelineStore.derivePresentation(item).badge.kind;
  }

  // Items that carry an actionable approve (drives the bar + Approve all + badge).
  function _awaitingItems() {
    return _liveItems().filter(function (i) {
      return g.OrbitPipelineActionPolicy.evaluatePipelineAction('approve', i).allowed;
    });
  }

  function _runningCount() {
    return _liveItems().filter(function (i) { return _bucket(i) === 'running'; }).length;
  }

  function _filteredItems(filter) {
    var items = _liveItems();
    if (filter === 'all') return items.slice();
    return items.filter(function (i) { var b = _bucket(i); return b === filter || (filter === 'completed' && b === 'not_merged'); });
  }

  function _numLabel(item) {
    if (item.queueRowId != null && item.queueRowId !== '') return '#' + _esc(item.queueRowId);
    if (item.promptNumber != null && item.promptNumber !== '') return '#' + _esc(item.promptNumber);
    return '';
  }

  function _projectName(item) { return item.projectName || item.project || '—'; }

  function _titleText(item) {
    return item.description || item.title || item.prompt_title || (item.content ? String(item.content).split('\n')[0] : '') || '—';
  }

  // ── module state ─────────────────────────────────────────────────────
  var _filter = 'all';
  var _fingerprint = '';
  var _pollTimer = null;
  var _pulling = false;        // pull-to-refresh drag in progress
  var _refreshing = false;     // refresh request in flight
  var _dialogOpen = false;
  var _initialLoadTried = false;
  var _pullStartY = 0;
  var _badgeUpdateQueued = false;

  // ── live PTY stream state (#2971) ────────────────────────────────────
  // iOS WKWebView is unreliable with EventSource / ReadableStream.getReader(),
  // so the running-detail terminal is fed by res.text() polling only.
  var _ptyPolling = {};   // promptId -> bool (active)
  var _ptyLastTs = {};    // promptId -> last poll cursor (ms)
  var _retryCount = {};   // promptId -> consecutive failures
  var _ptyActiveId = null; // the prompt whose detail is currently open

  // ── completion detail cache (#4739) ──────────────────────────────────
  // Tapping a terminal prompt loads the full completion-log entry (ship
  // status, verification checks, QA, commit, changed files)
  // from /completions/:project — the SAME source the desktop Completions tab
  // reads (server route app.get('/completions/:project')). No parallel path.
  //   key = String(_promptId(item))
  //   value: undefined = not fetched, null = fetched but no entry, object = entry
  var _compCache = {};
  var _compPending = {};

  function _shell() { return g.MobileShell; }
  function _shellMounted() { var s = _shell(); return !!(s && typeof s.isActive === 'function' && s.isActive()); }
  function _onPipelineTab() { var s = _shell(); return !!(s && typeof s.getActiveTab === 'function' && s.getActiveTab() === TAB_ID); }
  function _contentEl() { return document.getElementById('ob-content'); }
  function _feedBodyEl() { var c = _contentEl(); return c ? c.querySelector('.ob-pl-body') : null; }
  function _feedPresent() { return !!_feedBodyEl(); }

  // ── one-time stylesheet injection ────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('ob-pl-styles')) return;
    var st = document.createElement('style');
    st.id = 'ob-pl-styles';
    st.textContent = [
      '.ob-pl{display:flex;flex-direction:column;min-height:100%}',
      '.ob-pl-sub{padding:8px 14px 0;font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);letter-spacing:0.1px}',
      // sticky chip row
      '.ob-pl-chips{position:sticky;top:0;z-index:5;display:flex;gap:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding:10px 14px;background:var(--ob-bg,#F5F0E8);scrollbar-width:none}',
      '.ob-pl-chips::-webkit-scrollbar{display:none}',
      '.ob-pl-chip{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;border:1px solid transparent;background:transparent;color:var(--ob-text-muted,#8A7E66);font-family:var(--ob-sans);font-size:12.5px;font-weight:500;cursor:pointer;-webkit-tap-highlight-color:transparent;white-space:nowrap}',
      '.ob-pl-chip .ob-pl-chip-n{font-family:var(--ob-mono);font-size:10.5px;opacity:0.75}',
      '.ob-pl-chip.is-active{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428);font-weight:600}',
      // body + pull-to-refresh
      '.ob-pl-body{flex:1;will-change:transform}',
      '.ob-pl-body.ob-pl-snap{transition:transform 180ms cubic-bezier(.2,.7,.3,1)}',
      '.ob-pl-ptr{display:flex;justify-content:center;align-items:center;gap:6px;height:30px;font-family:var(--ob-mono);font-size:10px;color:var(--ob-text-dim,#B5A788)}',
      '.ob-pl-spin{width:12px;height:12px;border-radius:50%;border:2px solid var(--ob-amber-line,rgba(123,79,30,0.25));border-top-color:var(--ob-amber,#7B4F1E);animation:ob-pl-spin 0.7s linear infinite}',
      '@keyframes ob-pl-spin{to{transform:rotate(360deg)}}',
      // rows
      '.ob-pl-row{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border-bottom:1px solid var(--ob-border,#E2D7BD);background:var(--ob-bg,#F5F0E8);cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pl-row:active{background:var(--ob-surface-lo,#F0E9D8)}',
      '.ob-pl-row-meta{display:flex;align-items:center;gap:8px}',
      '.ob-pl-proj{font-size:12px;font-weight:600;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.1px}',
      '.ob-pl-id{font-family:var(--ob-mono);font-size:13px;font-weight:700;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pl-title{font-size:14px;line-height:1.4;color:var(--ob-text-hi,#2A2117);font-weight:500;letter-spacing:-0.15px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.ob-pl-foot{display:flex;align-items:center;gap:10px;margin-top:2px}',
      '.ob-pl-foot .ob-pl-mono{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)}',
      // status pill
      '.ob-pl-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-family:var(--ob-sans);font-size:10.5px;font-weight:600;letter-spacing:0.2px;border:1px solid transparent;white-space:nowrap}',
      '.ob-pl-pill-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0}',
      '.ob-pl-pill.k-pending{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pl-pill.k-not_merged{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pl-pill.k-pending .ob-pl-pill-dot{background:var(--ob-amber-hi,#9C6428);animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-pl-pill.k-running{background:var(--ob-green-dim,rgba(58,135,88,0.13));border-color:rgba(58,135,88,0.30);color:var(--ob-green,#3A8758)}',
      '.ob-pl-pill.k-running .ob-pl-pill-dot{background:var(--ob-green,#3A8758);animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-pl-pill.k-completed{background:var(--ob-green-dim,rgba(58,135,88,0.13));border-color:rgba(58,135,88,0.30);color:var(--ob-green,#3A8758)}',
      '.ob-pl-pill.k-failed{background:var(--ob-red-dim,rgba(178,58,58,0.10));border-color:rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A)}',
      '.ob-pl-pill.k-review{background:var(--ob-purple-dim,rgba(124,74,142,0.10));border-color:rgba(124,74,142,0.30);color:var(--ob-purple,#7C4A8E)}',
      // pending action bar
      '.ob-pl-bar{display:flex;align-items:center;gap:10px;margin:10px 12px 6px;padding:10px 12px;background:var(--ob-surface,#fff);border-radius:12px;border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));box-shadow:var(--ob-shadow-card)}',
      '.ob-pl-bar-disc{width:30px;height:30px;border-radius:8px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));display:grid;place-items:center;flex-shrink:0}',
      '.ob-pl-bar-t{font-size:13px;font-weight:600;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.1px}',
      '.ob-pl-bar-s{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:1px}',
      '.ob-pl-bar-btn{flex-shrink:0;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;padding:8px 12px;border-radius:8px;font-family:var(--ob-sans);font-size:12.5px;font-weight:600;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 1px 2px rgba(60,40,15,0.12)}',
      '.ob-pl-bar-btn:active{background:var(--ob-amber-hi,#9C6428)}',
      // detail
      '.ob-pl-detail{padding:16px 14px 28px}',
      '.ob-pl-detail h1{margin:8px 0 0;font-size:22px;line-height:1.2;color:var(--ob-text-hi,#2A2117);font-weight:700;letter-spacing:-0.4px}',
      '.ob-pl-detail-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.ob-pl-detail-when{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pl-section{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--ob-text-muted,#8A7E66);margin:18px 0 8px;display:flex;align-items:center;gap:6px}',
      '.ob-pl-section::before{content:"";width:5px;height:5px;border-radius:999px;background:var(--ob-amber,#7B4F1E)}',
      '.ob-pl-code{background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:12px;padding:12px 14px;font-family:var(--ob-mono);font-size:12.5px;line-height:1.55;color:var(--ob-text,#4A3F30);white-space:pre-wrap;word-break:break-word}',
      '.ob-pl-detail-btn{margin-top:18px;width:100%;height:46px;border-radius:12px;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;font-family:var(--ob-sans);font-size:14.5px;font-weight:700;letter-spacing:-0.1px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 6px 14px -6px rgba(123,79,30,0.5)}',
      '.ob-pl-detail-note{margin-top:14px;font-size:12.5px;line-height:1.5;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pl-detail-err{margin-top:10px;font-size:12.5px;line-height:1.5;color:var(--ob-red,#B23A3A);white-space:pre-wrap}',
      // confirm dialog
      '.ob-pl-scrim{position:fixed;inset:0;z-index:95000;background:rgba(27,20,8,0.45);display:flex;align-items:flex-end;justify-content:center;padding:16px;padding-bottom:calc(16px + var(--ob-safe-bottom,0px))}',
      '.ob-pl-dialog{width:100%;max-width:420px;background:var(--ob-surface,#fff);border-radius:18px;padding:18px 18px 14px;box-shadow:var(--ob-shadow-sheet);animation:ob-pl-rise 180ms cubic-bezier(.2,.7,.3,1)}',
      '@keyframes ob-pl-rise{from{transform:translateY(14px);opacity:0}to{transform:translateY(0);opacity:1}}',
      '.ob-pl-dialog-t{font-size:16px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px}',
      '.ob-pl-dialog-b{font-size:13px;line-height:1.5;color:var(--ob-text,#4A3F30);margin-top:8px}',
      '.ob-pl-dialog-acts{display:flex;gap:8px;margin-top:16px}',
      '.ob-pl-dialog-acts button{flex:1;height:44px;border-radius:11px;font-family:var(--ob-sans);font-size:14px;font-weight:600;cursor:pointer}',
      '.ob-pl-dialog-cancel{background:transparent;border:1px solid var(--ob-border,#E2D7BD);color:var(--ob-text,#4A3F30)}',
      '.ob-pl-dialog-confirm{background:var(--ob-amber,#7B4F1E);border:none;color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18)}',
      '.ob-pl-dialog-confirm:disabled{opacity:0.6;cursor:default}',
      // signal block (pending detail)
      '.ob-pl-signals{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 4px}',
      '.ob-pl-tile{background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:10px;padding:10px 12px}',
      '.ob-pl-tile-l{font-size:9.5px;font-weight:700;text-transform:uppercase;letter-spacing:1.1px;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pl-tile-v{font-family:var(--ob-mono);font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);margin-top:3px;display:flex;align-items:center}',
      '.ob-pl-cxpill{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;font-family:var(--ob-sans);font-size:11.5px;font-weight:700;letter-spacing:0.2px;margin-top:2px}',
      '.ob-pl-cxpill.cx-low{background:var(--ob-green-dim,rgba(58,135,88,0.13));color:var(--ob-green,#3A8758);border:1px solid rgba(58,135,88,0.30)}',
      '.ob-pl-cxpill.cx-medium{background:var(--ob-amber-dim,rgba(123,79,30,0.10));color:var(--ob-amber-hi,#9C6428);border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25))}',
      '.ob-pl-cxpill.cx-high{background:var(--ob-red-dim,rgba(178,58,58,0.10));color:var(--ob-red,#B23A3A);border:1px solid rgba(178,58,58,0.30)}',
      // live terminal (running detail)
      '.ob-pl-term{background:#1B1C19;font-family:var(--ob-mono);font-size:11.5px;font-weight:400;line-height:1.55;color:#E2D7BD;padding:12px 14px;border-radius:12px;margin:2px 0 0;max-height:52vh;overflow-y:auto;-webkit-overflow-scrolling:touch;white-space:pre-wrap;word-break:break-word}',
      '.ob-pl-term-line{white-space:pre-wrap;word-break:break-word}',
      '.ob-pl-term-banner{margin-top:10px;padding:9px 12px;border-radius:10px;font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:7px}',
      '.ob-pl-term-banner.ok{background:var(--ob-green-dim,rgba(58,135,88,0.13));border:1px solid rgba(58,135,88,0.30);color:var(--ob-green,#3A8758)}',
      '.ob-pl-term-banner.warn{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pl-term-refresh{margin-left:auto;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;padding:5px 11px;border-radius:7px;font-family:var(--ob-sans);font-size:11.5px;font-weight:600;cursor:pointer}',
      // Apollo review panel
      '.ob-pl-review{margin-top:14px;border-radius:12px;border:1px solid var(--ob-border,#E2D7BD);background:var(--ob-surface,#fff);overflow:hidden}',
      '.ob-pl-review.k-yellow{border-color:rgba(245,158,11,0.36);background:rgba(254,243,199,0.42)}',
      '.ob-pl-review.k-red{border:2px solid rgba(220,38,38,0.78);background:rgba(254,242,242,0.94)}',
      '.ob-pl-review.k-green{display:inline-flex;align-items:center;gap:6px;margin-top:14px;padding:7px 10px;border-color:rgba(34,197,94,0.22);background:rgba(34,197,94,0.07);color:#15803d;font-size:12px;font-weight:700}',
      '.ob-pl-review-head{width:100%;display:flex;align-items:center;gap:8px;padding:10px 12px;border:none;background:transparent;text-align:left;font-family:var(--ob-sans);cursor:pointer;color:inherit}',
      '.ob-pl-review-title{font-size:12px;font-weight:800;letter-spacing:0.3px;text-transform:uppercase;flex:1;min-width:0}',
      '.ob-pl-review-arrow{font-family:var(--ob-mono);font-size:12px;flex-shrink:0}',
      '.ob-pl-review-body{padding:0 12px 12px}',
      '.ob-pl-review-text{max-height:300px;overflow:auto;-webkit-overflow-scrolling:touch;font-size:12.5px;line-height:1.5;color:var(--ob-text,#4A3F30);white-space:pre-wrap;word-break:break-word}',
      '.ob-pl-review-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}',
      '.ob-pl-review-btn{display:inline-flex;align-items:center;gap:5px;padding:7px 10px;border-radius:8px;background:transparent;border:1px solid var(--ob-border,#E2D7BD);font-family:var(--ob-sans);font-size:12px;font-weight:700;cursor:pointer;color:var(--ob-text,#4A3F30)}',
      '.ob-pl-review-btn.primary{border-color:rgba(123,79,30,0.34);background:var(--ob-amber-dim,rgba(123,79,30,0.10));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pl-review-btn.danger{border-color:rgba(220,38,38,0.32);background:rgba(254,226,226,0.55);color:#dc2626}',
      '.ob-pl-review-btn:disabled{opacity:0.65;cursor:wait}',
      // completion detail (#4739) — full desktop Completions data on mobile
      '.ob-pl-comp-status{font-size:14.5px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.1px}',
      '.ob-pl-comp-checks{display:flex;flex-direction:column;gap:8px}',
      '.ob-pl-comp-check{background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:10px;padding:9px 11px}',
      '.ob-pl-comp-check-head{display:flex;align-items:center;gap:8px}',
      '.ob-pl-comp-check-name{font-family:var(--ob-mono);font-size:12px;font-weight:700;color:var(--ob-text-hi,#2A2117)}',
      '.ob-pl-comp-check-chip{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:10px;font-weight:800;border:1px solid currentColor;background:transparent;letter-spacing:0.2px;white-space:nowrap}',
      '.ob-pl-comp-check-sum{margin-top:6px;font-size:12px;line-height:1.45;color:var(--ob-text,#4A3F30);white-space:pre-wrap;word-break:break-word}',
      '.ob-pl-comp-files{display:flex;flex-direction:column;gap:4px}',
      '.ob-pl-comp-file{font-family:var(--ob-mono);font-size:11.5px;line-height:1.4;color:var(--ob-text,#4A3F30);word-break:break-all;background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:8px;padding:6px 9px}',
      '.ob-pl-comp-file-more{color:var(--ob-text-muted,#8A7E66);font-style:italic;background:transparent;border:none;padding:2px 2px}'
    ].join('');
    document.head.appendChild(st);
  }

  // ── HTML builders ────────────────────────────────────────────────────
  function _pillHtml(item) {
    var kind = _pillKind(item);
    var label = _esc(g.OrbitPipelineStore.derivePresentation(item).badge.label);
    var inner = '';
    if (kind === 'pending' || kind === 'running') inner = '<span class="ob-pl-pill-dot"></span>';
    else if (kind === 'failed') inner = _icon('close', { size: 11, color: 'var(--ob-red,#B23A3A)' });
    else if (kind === 'review') inner = _icon('rate_review', { size: 11, color: 'var(--ob-purple,#7C4A8E)' });
    var nm = g.OrbitPipelineStore.derivePresentation(item).notMerged;
    return '<span class="ob-pl-pill k-' + kind + '"' + (nm && nm.detail ? ' title="' + _esc(nm.detail) + '"' : '') + '>' + inner + label + '</span>';
  }

  function _footMeta(item) {
    var bits = [];
    if (g.OrbitPipelineStore.derivePresentation(item).elapsedLiveEligible && item.elapsed != null) {
      var m = Math.floor(item.elapsed / 60), s = item.elapsed % 60;
      bits.push('<span class="ob-pl-mono">' + (m > 0 ? (m + 'm ' + s + 's') : (s + 's')) + '</span>');
    } else {
      var t = _relTime(item.time);
      if (t) bits.push('<span class="ob-pl-mono">' + _esc(t) + '</span>');
    }
    var st = String(item.status || '').toLowerCase();
    if (g.OrbitPipelineActionPolicy.evaluatePipelineAction('approve', item).allowed) {
      bits.push('<span class="ob-pl-mono" style="color:var(--ob-amber-hi,#9C6428);font-weight:600">awaiting approval</span>');
    } else if (st === 'waiting') {
      bits.push('<span class="ob-pl-mono">waiting on dependency</span>');
    }
    return bits.join('<span style="color:var(--ob-text-dim,#B5A788)">·</span>');
  }

  function _rowHtml(item) {
    var key = _esc(String(item.id != null ? item.id : (item.queueRowId != null ? item.queueRowId : '')));
    return '<div class="ob-pl-row" data-ob-pl-row="1" data-id="' + key + '">' +
      '<div class="ob-pl-row-meta">' +
        _dotHtml(item.project) +
        '<span class="ob-pl-proj" style="cursor:pointer" title="Open project" data-ob-proj-click="' + _esc(item.project) + '">' + _esc(_projectName(item)) + '</span>' +
        '<span class="ob-pl-id">' + _numLabel(item) + '</span>' +
        '<span style="margin-left:auto">' + _pillHtml(item) + '</span>' +
      '</div>' +
      '<div class="ob-pl-title">' + _esc(_titleText(item)) + '</div>' +
      '<div class="ob-pl-foot">' + _footMeta(item) +
        '<span style="margin-left:auto;display:inline-flex">' + _icon('chevron_right', { size: 16, color: 'var(--ob-text-dim,#B5A788)' }) + '</span>' +
      '</div>' +
    '</div>';
  }

  function _emptyStateHtml(filter) {
    var meta = {
      all: { icon: 'inbox', title: 'No prompts yet', body: 'Queued, running, and completed prompts across all your projects will show up here.' },
      pending: { icon: 'schedule', title: 'Nothing pending', body: 'Prompts waiting in the queue or for your approval will appear here.' },
      running: { icon: 'bolt', title: 'Nothing running', body: 'When a prompt is executing, it streams here live.' },
      completed: { icon: 'task_alt', title: 'No completed prompts', body: 'Finished prompts will be listed here once they ship.' }
    }[filter] || { icon: 'inbox', title: 'Nothing here', body: '' };
    if (typeof g.emptyStateHtml === 'function') {
      try { return g.emptyStateHtml(meta.icon, meta.title, meta.body); } catch (_e) { /* fall through */ }
    }
    return '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;' +
      'padding:48px 24px;text-align:center;gap:6px">' +
      '<div style="width:48px;height:48px;border-radius:50%;background:var(--ob-amber-dim,rgba(123,79,30,0.10));' +
      'display:grid;place-items:center;margin-bottom:6px">' + _icon(meta.icon, { size: 24, color: 'var(--ob-amber,#7B4F1E)' }) + '</div>' +
      '<div style="font-size:15px;font-weight:700;color:var(--ob-text-hi,#2A2117)">' + _esc(meta.title) + '</div>' +
      '<div style="font-size:12.5px;color:var(--ob-text-muted,#8A7E66);max-width:260px;line-height:1.5">' + _esc(meta.body) + '</div>' +
    '</div>';
  }

  function _chipsHtml() {
    var all = _rawItems().length;
    var counts = {
      all: all,
      pending: _filteredItems('pending').length,
      running: _filteredItems('running').length,
      completed: _filteredItems('completed').length
    };
    var defs = [
      { id: 'all', label: 'All' },
      { id: 'pending', label: 'Pending' },
      { id: 'running', label: 'Running' },
      { id: 'completed', label: 'Completed' }
    ];
    return '<div class="ob-pl-chips">' + defs.map(function (d) {
      var on = _filter === d.id;
      return '<button class="ob-pl-chip' + (on ? ' is-active' : '') + '" type="button" ' +
        'data-ob-pl-chip="' + d.id + '"' + (on ? ' aria-current="true"' : '') + '>' +
        _esc(d.label) + '<span class="ob-pl-chip-n">' + counts[d.id] + '</span></button>';
    }).join('') + '</div>';
  }

  function _pendingBarHtml() {
    var awaiting = _awaitingItems();
    if (!awaiting.length) return '';
    var n = awaiting.length;
    return '<div class="ob-pl-bar">' +
      '<span class="ob-pl-bar-disc">' + _icon('bolt', { size: 17, fill: 1, color: 'var(--ob-amber,#7B4F1E)' }) + '</span>' +
      '<div style="flex:1;min-width:0">' +
        '<div class="ob-pl-bar-t">' + n + ' prompt' + (n === 1 ? '' : 's') + ' awaiting approval</div>' +
        '<div class="ob-pl-bar-s">Review and approve from your phone</div>' +
      '</div>' +
      '<button class="ob-pl-bar-btn" type="button" data-ob-pl-approve-all="1">Approve all</button>' +
    '</div>';
  }

  function _subHtml() {
    var awaiting = _awaitingItems().length;
    var running = _runningCount();
    return '<div class="ob-pl-sub">all projects · ' + awaiting + ' awaiting · ' + running + ' running</div>';
  }

  function _bodyInnerHtml() {
    var items = _filteredItems(_filter);
    var ptr = '<div class="ob-pl-ptr" data-ob-pl-ptr="1">' +
      _icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh</div>';
    // Approve-all bar only makes sense alongside pending items.
    var bar = (_filter === 'all' || _filter === 'pending') ? _pendingBarHtml() : '';
    var list = items.length ? items.map(_rowHtml).join('') : _emptyStateHtml(_filter);
    return ptr + bar + list;
  }

  // Full tab render — returned to MobileShell.registerTab.
  function _render() {
    _injectStyles();
    // Schedule post-injection wiring (shell sets innerHTML synchronously after
    // this returns, so the DOM exists by the next frame).
    if (g.requestAnimationFrame) g.requestAnimationFrame(_afterRender);
    else setTimeout(_afterRender, 0);
    return '<div class="ob-pl">' + _subHtml() + _chipsHtml() +
      '<div class="ob-pl-body">' + _bodyInnerHtml() + '</div></div>';
  }

  // ── refresh / re-render plumbing ─────────────────────────────────────
  function _computeFingerprint() {
    return _liveItems().map(function (i) {
      return (i.queueRowId != null ? i.queueRowId : i.id) + ':' + (i.status || '');
    }).join('|') + '#' + _filter;
  }

  function _scheduleBadgeUpdate() {
    if (_badgeUpdateQueued) return;
    _badgeUpdateQueued = true;
    var flush = function () {
      _badgeUpdateQueued = false;
      _updateBadge();
    };
    if (g.requestAnimationFrame) g.requestAnimationFrame(flush);
    else setTimeout(flush, 0);
  }

  function _installBadgeHooks() {
    var installed = false;
    var dashState = g._dashState;
    if (dashState && typeof dashState.subscribe === 'function' && !dashState._obMobilePipelineBadgeSubscribed) {
      dashState.subscribe('pipeline', _scheduleBadgeUpdate);
      dashState._obMobilePipelineBadgeSubscribed = true;
      installed = true;
    }
    if (typeof g.rpPipelineRefresh === 'function' && !g.rpPipelineRefresh._obMobilePipelineBadgeWrapped) {
      var origRefresh = g.rpPipelineRefresh;
      g.rpPipelineRefresh = async function () {
        var result = await origRefresh.apply(this, arguments);
        _scheduleBadgeUpdate();
        return result;
      };
      g.rpPipelineRefresh._obMobilePipelineBadgeWrapped = true;
      installed = true;
    }
    return installed;
  }

  function _updateBadge() {
    var s = _shell();
    if (!s || typeof s.setBadge !== 'function') return;
    var awaiting = _awaitingItems().length;
    var errors = _liveItems().filter(_isRecentError).length;
    var live = _runningCount() > 0;
    var badge = awaiting > 9 ? '9+' : (awaiting > 0 ? String(awaiting) : null);
    var errorBadge = errors > 9 ? '9+' : (errors > 0 ? String(errors) : null);
    try { s.setBadge({ pendingCount: badge, errorCount: errorBadge, live: live }); } catch (_e) { /* noop */ }
  }

  // Re-render the feed in place (preserve scroll) without disturbing the shell.
  function _rerenderInPlace() {
    if (!_shellMounted() || !_onPipelineTab() || !_feedPresent()) return;
    if (_pulling || _refreshing || _dialogOpen) return;
    var content = _contentEl();
    if (!content) return;
    var scroll = content.scrollTop;
    var pl = content.querySelector('.ob-pl');
    if (!pl) return;
    pl.innerHTML = _subHtml() + _chipsHtml() + '<div class="ob-pl-body">' + _bodyInnerHtml() + '</div>';
    content.scrollTop = scroll;
  }

  function _refreshTick() {
    if (!_shellMounted() || !_onPipelineTab()) return;
    _installBadgeHooks();
    _updateBadge();
    if (!_feedPresent()) return; // a detail view is open — leave it alone
    var fp = _computeFingerprint();
    if (fp !== _fingerprint) {
      _fingerprint = fp;
      _rerenderInPlace();
    }
  }

  async function _doRefresh() {
    if (_refreshing) return;
    _refreshing = true;
    var ptr = _contentEl() ? _contentEl().querySelector('[data-ob-pl-ptr]') : null;
    if (ptr) ptr.innerHTML = '<span class="ob-pl-spin"></span>refreshing…';
    try {
      if (typeof g.rpPipelineForceRefresh === 'function') {
        await g.rpPipelineForceRefresh();
      }
    } catch (_e) { /* surfaced by the desktop runtime already */ }
    _refreshing = false;
    _fingerprint = _computeFingerprint();
    _rerenderInPlace();
    _updateBadge();
  }

  // Kick a single load if the feed is empty on first paint.
  function _maybeInitialLoad() {
    if (_initialLoadTried) return;
    if (_rawItems().length > 0) { _initialLoadTried = true; return; }
    _initialLoadTried = true;
    if (typeof g.rpPipelineForceRefresh === 'function') {
      Promise.resolve(g.rpPipelineForceRefresh()).then(function () {
        _fingerprint = _computeFingerprint();
        _rerenderInPlace();
        _updateBadge();
      }).catch(function () { /* noop */ });
    }
  }

  // ── post-render wiring (delegated listeners + pull-to-refresh) ────────
  function _afterRender() {
    var content = _contentEl();
    if (!content) return;
    _wireContent(content);
    _installBadgeHooks();
    _maybeInitialLoad();
    _updateBadge();
    _fingerprint = _computeFingerprint();
  }

  function _wireContent(content) {
    // Gate on the element itself — the shell rebuilds #ob-content on remount,
    // so a module-level flag would leave the fresh element unwired.
    if (content._obPlWired) return;
    content._obPlWired = true;

    // Click delegation: chips, rows, approve-all.
    content.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      var chip = t.closest('[data-ob-pl-chip]');
      if (chip && content.contains(chip)) {
        var id = chip.getAttribute('data-ob-pl-chip');
        if (id && id !== _filter) { _filter = id; _rerenderInPlace(); }
        return;
      }

      var approveAll = t.closest('[data-ob-pl-approve-all]');
      if (approveAll && content.contains(approveAll)) {
        e.preventDefault();
        _showApproveAllDialog();
        return;
      }

      var approveOne = t.closest('[data-ob-pl-approve-one]');
      if (approveOne && content.contains(approveOne)) {
        e.preventDefault();
        _approveOne(approveOne.getAttribute('data-project'), approveOne.getAttribute('data-id'),
          approveOne.getAttribute('data-name'), approveOne.getAttribute('data-num'), approveOne);
        return;
      }

      var ptyRefresh = t.closest('[data-ob-pty-refresh]');
      if (ptyRefresh && content.contains(ptyRefresh)) {
        e.preventDefault();
        if (_ptyActiveId != null) _restartPty(_ptyActiveId);
        return;
      }

      var reviewToggle = t.closest('[data-ob-pl-review-toggle]');
      if (reviewToggle && content.contains(reviewToggle)) {
        e.preventDefault();
        _toggleReviewPanel(reviewToggle.getAttribute('data-id'));
        return;
      }

      var reviewReconcile = t.closest('[data-ob-pl-review-reconcile]');
      if (reviewReconcile && content.contains(reviewReconcile)) {
        e.preventDefault();
        _reconcilePrompt(reviewReconcile.getAttribute('data-queue-row-id'), reviewReconcile.getAttribute('data-item-id'), reviewReconcile);
        return;
      }

      var reviewCopy = t.closest('[data-ob-pl-review-copy]');
      if (reviewCopy && content.contains(reviewCopy)) {
        e.preventDefault();
        _copyReviewText(reviewCopy.getAttribute('data-id'), reviewCopy);
        return;
      }

      var reviewDismiss = t.closest('[data-ob-pl-review-dismiss]');
      if (reviewDismiss && content.contains(reviewDismiss)) {
        e.preventDefault();
        _dismissReview(reviewDismiss.getAttribute('data-queue-row-id'));
        return;
      }

      var projLabel = t.closest('[data-ob-proj-click]');
      if (projLabel && content.contains(projLabel)) {
        e.preventDefault();
        e.stopPropagation();
        var slug = projLabel.getAttribute('data-ob-proj-click');
        if (slug && g.MobileProjects && typeof g.MobileProjects.openProject === 'function') {
          g.MobileProjects.openProject(slug);
        }
        return;
      }

      var row = t.closest('[data-ob-pl-row]');
      if (row && content.contains(row)) {
        _openDetail(row.getAttribute('data-id'));
        return;
      }
    });

    // Pull-to-refresh (only active over the feed, at the top of the scroll).
    content.addEventListener('touchstart', function (e) {
      if (!_onPipelineTab() || !_feedPresent() || _refreshing) return;
      if (content.scrollTop > 0) return;
      if (!e.touches || e.touches.length !== 1) return;
      _pulling = true;
      _pullStartY = e.touches[0].clientY;
      var body = _feedBodyEl();
      if (body) body.classList.remove('ob-pl-snap');
    }, { passive: true });

    content.addEventListener('touchmove', function (e) {
      if (!_pulling) return;
      var body = _feedBodyEl();
      if (!body) { _pulling = false; return; }
      var dy = e.touches[0].clientY - _pullStartY;
      if (dy <= 0) { body.style.transform = ''; return; }
      // Resist as it stretches; cap the pull distance.
      var pull = Math.min(dy * 0.5, 90);
      if (e.cancelable) e.preventDefault();
      body.style.transform = 'translateY(' + pull + 'px)';
      var ptr = body.querySelector('[data-ob-pl-ptr]');
      if (ptr && !_refreshing) {
        ptr.innerHTML = pull >= 60
          ? (_icon('arrow_upward', { size: 11, color: 'var(--ob-amber,#7B4F1E)' }) + 'release to refresh')
          : (_icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh');
      }
    }, { passive: false });

    function _endPull(e) {
      if (!_pulling) return;
      _pulling = false;
      var body = _feedBodyEl();
      if (!body) return;
      var dy = e.changedTouches && e.changedTouches.length ? (e.changedTouches[0].clientY - _pullStartY) : 0;
      var pull = Math.min(dy * 0.5, 90);
      body.classList.add('ob-pl-snap');
      body.style.transform = '';
      if (pull >= 60) _doRefresh();
    }
    content.addEventListener('touchend', _endPull, { passive: true });
    content.addEventListener('touchcancel', _endPull, { passive: true });
  }

  // ── approve flows ────────────────────────────────────────────────────
  function _findItem(idAttr) {
    var items = _rawItems();
    return items.find(function (i) {
      return String(i.id) === String(idAttr) || String(i.queueRowId) === String(idAttr);
    }) || null;
  }

  function _reviewPanelKey(item) {
    return item && (item.queueRowId != null ? item.queueRowId : item.id);
  }

  function _reviewPanelOpenKey(id) {
    return 'orbit-mobile-apollo-review-open:' + id;
  }

  function _isReviewOpen(item) {
    var verdict = String(item && item.reviewVerdict || '');
    if (verdict === 'HIGH_RISK') {
      try { return sessionStorage.getItem(_reviewPanelOpenKey(_reviewPanelKey(item))) !== '0'; } catch (_e) { return true; }
    }
    try { return sessionStorage.getItem(_reviewPanelOpenKey(_reviewPanelKey(item))) === '1'; } catch (_e2) { return false; }
  }

  function _setReviewOpen(id, isOpen) {
    if (id == null || id === '') return;
    try { sessionStorage.setItem(_reviewPanelOpenKey(id), isOpen ? '1' : '0'); } catch (_e) { /* best effort */ }
  }

  function _toggleReviewPanel(id) {
    var body = document.getElementById('ob-pl-review-body-' + id);
    var btn = document.getElementById('ob-pl-review-toggle-' + id);
    var nextOpen = body ? body.style.display === 'none' : true;
    _setReviewOpen(id, nextOpen);
    if (body) body.style.display = nextOpen ? 'block' : 'none';
    if (btn) {
      btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      var arrow = btn.querySelector('.ob-pl-review-arrow');
      if (arrow) arrow.innerHTML = _icon(nextOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down', { size: 16, color: 'currentColor' });
    }
  }

  function _reviewHtml(item) {
    var verdict = String(item && item.reviewVerdict || '');
    if (!verdict || item.reviewSkipped) return '';
    var id = _reviewPanelKey(item);
    if (id == null || id === '') return '';
    if (verdict === 'READY') {
      return '<div class="ob-pl-review k-green">' +
        _icon('check_circle', { size: 14, fill: 1, color: '#15803d' }) + 'Apollo reviewed</div>';
    }
    if (verdict !== 'NEEDS_CLARIFICATION' && verdict !== 'HIGH_RISK') return '';

    var isRed = verdict === 'HIGH_RISK';
    var isReconciling = item.queueRowId != null && item.reconcileStatus === 'working';
    var isOpen = isReconciling ? false : _isReviewOpen(item);
    var title = isRed ? 'Apollo review - high risk' : 'Apollo review - needs clarification';
    var icon = isRed ? 'warning' : 'report_problem';
    var tone = isRed ? '#dc2626' : '#d97706';
    var queueRowId = item.queueRowId != null ? String(item.queueRowId) : '';
    var itemId = item.id != null ? String(item.id) : '';
    var reconcileDisabled = item.reviewAck || isReconciling || !queueRowId;
    var bodyStyle = isOpen ? 'block' : 'none';
    var text = item.reviewText || 'Apollo review text is unavailable.';

    return '<div class="ob-pl-section">Apollo review</div>' +
      '<div class="ob-pl-review ' + (isRed ? 'k-red' : 'k-yellow') + '">' +
        '<button id="ob-pl-review-toggle-' + _esc(id) + '" type="button" class="ob-pl-review-head" data-ob-pl-review-toggle="1" data-id="' + _esc(id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">' +
          _icon(icon, { size: 16, fill: 1, color: tone }) +
          '<span class="ob-pl-review-title" style="color:' + tone + '">' + _esc(title) + '</span>' +
          '<span class="ob-pl-review-arrow">' + _icon(isOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down', { size: 16, color: 'currentColor' }) + '</span>' +
        '</button>' +
        '<div id="ob-pl-review-body-' + _esc(id) + '" class="ob-pl-review-body" style="display:' + bodyStyle + '">' +
          '<div id="ob-pl-review-text-' + _esc(id) + '" class="ob-pl-review-text">' + _esc(text) + '</div>' +
          '<div class="ob-pl-review-actions">' +
            '<button id="reconcile-btn-' + _esc(queueRowId) + '" type="button" class="ob-pl-review-btn ' + (isRed ? 'danger' : 'primary') + '" data-ob-pl-review-reconcile="1" data-queue-row-id="' + _esc(queueRowId) + '" data-item-id="' + _esc(itemId) + '"' + (reconcileDisabled ? ' disabled' : '') + '>' +
              (isReconciling ? _icon('progress_activity', { size: 13, color: tone }) + 'Reconciling...' : _icon('auto_fix_high', { size: 13, color: tone }) + 'Reconcile') +
            '</button>' +
            '<button type="button" class="ob-pl-review-btn" data-ob-pl-review-copy="1" data-id="' + _esc(id) + '">Copy</button>' +
            '<button type="button" class="ob-pl-review-btn" data-ob-pl-review-dismiss="1" data-queue-row-id="' + _esc(queueRowId) + '"' + (!queueRowId ? ' disabled' : '') + '>Dismiss</button>' +
          '</div>' +
        '</div>' +
      '</div>';
  }

  async function _reconcilePrompt(queueRowId, itemId, btnEl) {
    if (!queueRowId || typeof g.rpReconcilePrompt !== 'function') {
      _toast('Reconcile is unavailable right now — try again after a refresh.', 'error');
      return;
    }
    if (btnEl) { btnEl.setAttribute('disabled', 'disabled'); btnEl.innerHTML = _icon('progress_activity', { size: 13, color: 'currentColor' }) + 'Reconciling...'; }
    var item = _findItem(queueRowId);
    if (item) item.reconcileStatus = 'working';
    try {
      await g.rpReconcilePrompt(queueRowId, itemId || (item && item.id) || '', item);
      _setReviewOpen(queueRowId, false);
    } catch (_e) {
      _toast('Reconcile failed — try again from desktop if this repeats.', 'error');
    }
    _doRefresh();
  }

  async function _copyReviewText(id, btnEl) {
    var el = document.getElementById('ob-pl-review-text-' + id);
    var text = el ? el.textContent || '' : '';
    if (!text.trim()) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else if (typeof g.rpCopyTextWithFallback === 'function') await g.rpCopyTextWithFallback(text);
      else throw new Error('Clipboard unavailable');
      if (btnEl) btnEl.textContent = 'Copied';
      setTimeout(function () { if (btnEl) btnEl.textContent = 'Copy'; }, 1500);
    } catch (_e) {
      _toast('Copy failed.', 'error');
    }
  }

  async function _dismissReview(queueRowId) {
    if (!queueRowId) return;
    try {
      await fetch('/api/prompts/' + encodeURIComponent(queueRowId) + '/review-skip', { method: 'POST' });
      _toast('Review dismissed', 'success');
    } catch (_e) {
      _toast('Dismiss failed — try again.', 'error');
    }
    _doRefresh();
  }

  // #7148 — pipelineApproveQueueItem no longer signals failure by throwing: it
  // classifies every outcome and returns it. Reading the returned outcome is
  // what keeps this surface from reporting "Approved" after a refusal or after
  // a result the client could not verify.
  function _approvalCore() {
    return g.OrbitApprovalSubmission || null;
  }

  function _reportApprovalOutcome(result, project) {
    var core = _approvalCore();
    var outcome = result && result.outcome;
    if (outcome === 'confirmed') { _toast('Approved — queued for execution', 'success', project); return 'confirmed'; }
    if (outcome === 'rejected') { _toast('Approval failed: ' + (result.reason || 'the server refused it.'), 'error', project); return 'rejected'; }
    if (outcome === 'skipped') { return 'skipped'; }
    _toast(core ? core.UNCERTAIN_MESSAGE : 'Approval status not confirmed.', 'warning', project);
    return 'uncertain';
  }

  async function _approveOne(project, queueRowId, name, num, btnEl) {
    if (typeof g.pipelineApproveQueueItem !== 'function') {
      _toast('Approve is unavailable right now — try again after a refresh.', 'error', project);
      return 'uncertain';
    }
    if (btnEl) { try { btnEl.setAttribute('disabled', 'disabled'); btnEl.textContent = 'Approving…'; } catch (_e0) { /* cosmetic only */ } }
    var settled = 'uncertain';
    try {
      var result = await g.pipelineApproveQueueItem(project, queueRowId, name || project, num || '');
      settled = _reportApprovalOutcome(result, project);
    } catch (_e) {
      _toast(_approvalCore() ? _approvalCore().UNCERTAIN_MESSAGE : 'Approval status not confirmed.', 'warning', project);
    }
    var s = _shell();
    if (s && typeof s.popView === 'function') { try { s.popView(); } catch (_e2) { /* noop */ } }
    _doRefresh();
    return settled;
  }

  function _showApproveAllDialog() {
    if (_dialogOpen) return;
    var awaiting = _awaitingItems();
    if (!awaiting.length) { _toast('Nothing awaiting approval.', 'info'); return; }
    var n = awaiting.length;
    var root = document.getElementById('ob-mobile-shell');
    if (!root) return;
    _dialogOpen = true;

    var scrim = document.createElement('div');
    scrim.className = 'ob-pl-scrim';
    scrim.setAttribute('role', 'dialog');
    scrim.setAttribute('aria-modal', 'true');
    scrim.innerHTML =
      '<div class="ob-pl-dialog">' +
        '<div class="ob-pl-dialog-t">Approve all ' + n + ' pending prompt' + (n === 1 ? '' : 's') + '?</div>' +
        '<div class="ob-pl-dialog-b">They’ll be approved in order and queued for execution. You can’t undo this from here.</div>' +
        '<div class="ob-pl-dialog-acts">' +
          '<button type="button" class="ob-pl-dialog-cancel" data-ob-dlg="cancel">Cancel</button>' +
          '<button type="button" class="ob-pl-dialog-confirm" data-ob-dlg="confirm">Approve all</button>' +
        '</div>' +
      '</div>';

    function close() {
      _dialogOpen = false;
      if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
    }

    scrim.addEventListener('click', function (e) {
      var act = e.target.closest && e.target.closest('[data-ob-dlg]');
      if (e.target === scrim) { close(); return; }       // scrim tap dismisses
      if (!act) return;
      if (act.getAttribute('data-ob-dlg') === 'cancel') { close(); return; }
      // Confirm → approve all sequentially.
      var confirmBtn = scrim.querySelector('[data-ob-dlg="confirm"]');
      var cancelBtn = scrim.querySelector('[data-ob-dlg="cancel"]');
      if (confirmBtn) { confirmBtn.setAttribute('disabled', 'disabled'); confirmBtn.textContent = 'Approving…'; }
      if (cancelBtn) cancelBtn.setAttribute('disabled', 'disabled');
      _approveAll(awaiting).then(function (tally) {
        close();
        var parts = [tally.confirmed + ' of ' + n + ' approved'];
        if (tally.rejected) parts.push(tally.rejected + ' refused');
        if (tally.uncertain) parts.push(tally.uncertain + ' unconfirmed');
        if (tally.skipped) parts.push(tally.skipped + ' skipped');
        _toast(parts.join(', '), tally.confirmed === n ? 'success' : 'warning');
        _doRefresh();
      });
    });

    root.appendChild(scrim);
  }

  // One item's outcome — including an exception — never stops the ones after
  // it, and mixed results are reported as mixed rather than as one failure.
  async function _approveAll(items) {
    var tally = { confirmed: 0, rejected: 0, uncertain: 0, skipped: 0 };
    if (typeof g.pipelineApproveQueueItem !== 'function') {
      tally.uncertain = items.length;
      return tally;
    }
    for (var idx = 0; idx < items.length; idx++) {
      var it = items[idx];
      try {
        var result = await g.pipelineApproveQueueItem(
          it.project,
          it.queueRowId,
          it.projectName || it.project,
          it.promptNumber != null ? it.promptNumber : ''
        );
        var outcome = (result && result.outcome) || 'uncertain';
        if (outcome === 'confirmed') tally.confirmed++;
        else if (outcome === 'rejected') tally.rejected++;
        else if (outcome === 'skipped') tally.skipped++;
        else tally.uncertain++;
      } catch (_e) { tally.uncertain++; }
    }
    return tally;
  }

  // ── signal block (#2971, pending detail) ────────────────────────────
  function _promptId(item) {
    return item && item.queueRowId != null ? item.queueRowId : (item ? item.id : null);
  }

  function _metaObj(item) {
    if (!item) return {};
    var m = item.metadata;
    if (m && typeof m === 'object' && !Array.isArray(m)) return m;
    if (typeof m === 'string') { try { var p = JSON.parse(m); return (p && typeof p === 'object') ? p : {}; } catch (_e) { return {}; } }
    return {};
  }

  // Cost is a coarse signal derived from complexity, mirroring the design.
  function _costGlyph(complexity) {
    var c = String(complexity || '').toLowerCase();
    if (c === 'high') return '$$$';
    if (c === 'medium' || c === 'med') return '$$';
    if (c === 'low') return '$';
    return '—';
  }

  // Recurrence: how many prompts in the loaded feed share this title's first 40
  // chars. The full completion-log history isn't available client-side, so this
  // is computed from the cross-project feed (which includes completed prompts).
  function _recurrence(item) {
    var title = _titleText(item);
    var key = String(title || '').trim().slice(0, 40).toLowerCase();
    if (!key) return 'First run';
    var n = 0;
    _rawItems().forEach(function (i) {
      var t = String(_titleText(i) || '').trim().slice(0, 40).toLowerCase();
      if (t && t === key) n++;
    });
    return n <= 1 ? 'First run' : ('Run ' + n);
  }

  function _signalBlockHtml(item) {
    var meta = _metaObj(item);
    var touched = (meta.touchedFiles && meta.touchedFiles.length != null) ? meta.touchedFiles.length
      : (meta.touched_files && meta.touched_files.length != null ? meta.touched_files.length : null);
    var touchVal = touched != null ? String(touched) : '—';
    var cx = String(item.complexity || '').toLowerCase();
    var cxNorm = (cx === 'med') ? 'medium' : cx;
    var cxLabel = cxNorm ? (cxNorm.charAt(0).toUpperCase() + cxNorm.slice(1)) : '—';
    var cxClass = (cxNorm === 'low' || cxNorm === 'medium' || cxNorm === 'high') ? ('cx-' + cxNorm) : '';
    var cost = _costGlyph(item.complexity);
    var recur = _recurrence(item);

    function tile(label, valueHtml) {
      return '<div class="ob-pl-tile">' +
        '<div class="ob-pl-tile-l">' + _esc(label) + '</div>' +
        '<div class="ob-pl-tile-v">' + valueHtml + '</div>' +
      '</div>';
    }
    var cxVal = cxClass
      ? '<span class="ob-pl-cxpill ' + cxClass + '">' + _esc(cxLabel) + '</span>'
      : _esc(cxLabel);

    return '<div class="ob-pl-signals">' +
      tile('Touches', _esc(touchVal)) +
      tile('Cost', _esc(cost)) +
      tile('Complexity', cxVal) +
      tile('Recurrence', _esc(recur)) +
    '</div>';
  }

  // ── live PTY terminal (#2971, running detail) ────────────────────────
  function _ptyTerminalHtml(promptId) {
    return '<div class="ob-pl-term" data-ob-pty="' + _esc(String(promptId)) + '" aria-live="polite"></div>';
  }

  function _ptyContainer(promptId) {
    var c = _contentEl();
    if (!c) return null;
    return c.querySelector('[data-ob-pty="' + (window.CSS && CSS.escape ? CSS.escape(String(promptId)) : String(promptId)) + '"]');
  }

  function _appendPtyLine(container, data) {
    if (!container) return;
    var atBottom = (container.scrollHeight - container.scrollTop - container.clientHeight) < 24;
    var line = document.createElement('div');
    line.className = 'ob-pl-term-line';
    line.textContent = String(data == null ? '' : data);
    container.appendChild(line);
    if (atBottom) container.scrollTop = container.scrollHeight;
  }

  function _showPtyUnavailable(container) {
    if (!container || container.querySelector('.ob-pl-term-banner')) return;
    var b = document.createElement('div');
    b.className = 'ob-pl-term-banner warn';
    b.innerHTML = _icon('bolt', { size: 14, fill: 1, color: 'var(--ob-amber-hi,#9C6428)' }) +
      '<span>Output unavailable — agent is running</span>' +
      '<button type="button" class="ob-pl-term-refresh" data-ob-pty-refresh="1">Refresh</button>';
    container.appendChild(b);
    container.scrollTop = container.scrollHeight;
  }

  function _showPtyCompleted(container) {
    if (!container || container.querySelector('.ob-pl-term-banner.ok')) return;
    var b = document.createElement('div');
    b.className = 'ob-pl-term-banner ok';
    b.innerHTML = _icon('check_circle', { size: 14, fill: 1, color: 'var(--ob-green,#3A8758)' }) + '<span>Completed</span>';
    container.appendChild(b);
    container.scrollTop = container.scrollHeight;
  }

  // res.text() polling ONLY — never EventSource / getReader (unreliable in iOS
  // WKWebView). Never writes stdin (queue agents are headless).
  async function _pollPtyOutput(promptId, container) {
    if (!_ptyPolling[promptId]) return;
    // The detail view may have been popped while a poll was in flight.
    if (!container || !container.isConnected) { _stopPty(promptId); return; }

    // If the prompt is no longer running, freeze + show the Completed banner.
    var item = _findItem(promptId);
    if (item && String(item.status || '').toLowerCase() !== 'running') {
      _showPtyCompleted(container);
      _stopPty(promptId);
      return;
    }

    try {
      var res = await fetch('/api/events?filter=stdout&promptId=' + encodeURIComponent(promptId) +
        '&since=' + (_ptyLastTs[promptId] || 0));
      if (!res || !res.ok) throw new Error('bad status ' + (res && res.status));
      var text = await res.text();
      text.split('\n').forEach(function (line) {
        if (line.indexOf('data:') === 0) {
          var data = line.slice(5).trim();
          if (data) _appendPtyLine(container, data);
          _ptyLastTs[promptId] = Date.now();
        }
      });
      _retryCount[promptId] = 0;
    } catch (_e) {
      _retryCount[promptId] = (_retryCount[promptId] || 0) + 1;
      if (_retryCount[promptId] >= 3) {
        _showPtyUnavailable(container);
        return; // stop the loop; Refresh button restarts it
      }
    }
    setTimeout(function () { _pollPtyOutput(promptId, container); }, 2000);
  }

  function _startPty(promptId) {
    if (promptId == null) return;
    _ptyPolling[promptId] = true;
    _retryCount[promptId] = 0;
    var container = _ptyContainer(promptId);
    if (container) _pollPtyOutput(promptId, container);
  }

  function _stopPty(promptId) {
    if (promptId == null) { return; }
    _ptyPolling[promptId] = false;
  }

  function _restartPty(promptId) {
    var container = _ptyContainer(promptId);
    if (!container) return;
    // Clear the unavailable banner and resume polling.
    var banner = container.querySelector('.ob-pl-term-banner.warn');
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    _retryCount[promptId] = 0;
    _ptyPolling[promptId] = true;
    _pollPtyOutput(promptId, container);
  }

  // ── completion detail (#4739) ────────────────────────────────────────
  // A prompt is "terminal" once it has finished (shipped / failed / partial /
  // cancelled) — anything that is neither queued/awaiting nor running. Only
  // terminal prompts have a completion-log entry to show.
  function _isTerminalItem(item) {
    return g.OrbitPipelineStore.derivePresentation(item).terminal;
  }

  function _compKey(item) { return String(_promptId(item)); }

  function _compContainer(item) {
    var c = _contentEl();
    if (!c) return null;
    var key = _compKey(item);
    return c.querySelector('[data-ob-pl-comp="' + (window.CSS && CSS.escape ? CSS.escape(key) : key) + '"]');
  }

  // Fetch the completion-log entry from the SAME endpoint the desktop
  // Completions tab uses (/completions/:project). Cache per prompt; inject
  // into the open detail when it resolves.
  function _fetchCompletionDetail(item) {
    var slug = item && item.project;
    if (!slug) return;
    var key = _compKey(item);
    if (_compCache[key] !== undefined) { _injectCompletionSection(item); return; }
    if (_compPending[key]) return;
    _compPending[key] = true;
    var num = (item.promptNumber != null && item.promptNumber !== '')
      ? String(item.promptNumber).replace(/^#/, '') : null;
    var qid = item.queueRowId != null ? String(item.queueRowId) : null;
    var url = '/completions/' + encodeURIComponent(slug) +
      (num ? ('?number=' + encodeURIComponent(num)) : '?count=50');
    fetch(url).then(function (res) {
      if (!res || !res.ok) throw new Error('bad status ' + (res && res.status));
      return res.json();
    }).then(function (j) {
      var entries = j && Array.isArray(j.entries) ? j.entries : [];
      var entry = null;
      if (num) entry = entries.find(function (e) { return String(e.number) === num; }) || null;
      if (!entry && qid) entry = entries.find(function (e) { return String(e.queueRowId) === qid; }) || null;
      if (!entry && num == null) entry = entries[0] || null;
      _compCache[key] = entry || null;
    }).catch(function () {
      _compCache[key] = null;
    }).then(function () {
      _compPending[key] = false;
      _injectCompletionSection(item);
    });
  }

  function _injectCompletionSection(item) {
    var el = _compContainer(item);
    if (!el || !el.isConnected) return;
    el.innerHTML = _completionInnerHtml(item, _compCache[_compKey(item)]);
  }

  function _compLoadingHtml() {
    return '<div class="ob-pl-detail-note">Loading completion details…</div>';
  }

  // ── section builders (mirror the desktop Completions data verbatim) ───
  function _compShipStatusHtml(entry) {
    var label = entry.status ? String(entry.status) : '';
    var tr = entry.terminalReason || null;
    var headline = tr && tr.headline ? String(tr.headline) : '';
    var ev = tr && tr.evidence && typeof tr.evidence === 'object' ? tr.evidence : {};
    var body = '';
    if (tr && tr.state === 'COMMITTED_LOCAL_UNPUSHED') {
      var target = ev.upstream || ev.remote || ev.branch || 'remote';
      var commit = ev.commit ? String(ev.commit).slice(0, 12) : '';
      body += '<div class="ob-pl-comp-status">Committed locally</div>';
      body += '<div class="ob-pl-detail-note" style="margin-top:6px">Committed locally — push not confirmed' + (target ? ' on ' + _esc(String(target)) : '') + '.</div>';
      if (commit) body += '<div class="ob-pl-code" style="margin-top:6px">' + _esc(commit) + '</div>';
      return '<div class="ob-pl-section">Result</div>' + body;
    }
    if (label) body += '<div class="ob-pl-comp-status">' + _esc(label) + '</div>';
    if (headline && headline !== label) body += '<div class="ob-pl-detail-note" style="margin-top:6px">' + _esc(headline) + '</div>';
    if (!body) return '';
    return '<div class="ob-pl-section">Result</div>' + body;
  }

  function _compCheckRow(check) {
    if (!check) return '';
    var count = Math.max(0, Number(check.findingCount || 0));
    var unreadable = check.status === 'unreadable' || check.outcome === 'unreadable';
    var label = check.source === 'presence_check' ? 'presence_check' : 'semantic_diff';
    var chip, color;
    if (unreadable) { chip = 'Unreadable'; color = '#6b7280'; }
    else if (count) {
      chip = count + ' finding' + (count === 1 ? '' : 's');
      color = check.severity === 'high' ? 'var(--ob-red,#B23A3A)'
        : check.severity === 'low' ? 'var(--ob-yellow,#B58A2E)' : 'var(--ob-amber-hi,#9C6428)';
    } else { chip = 'Clean'; color = 'var(--ob-green,#3A8758)'; }
    var summary = check.summary ? '<div class="ob-pl-comp-check-sum">' + _esc(String(check.summary)) + '</div>' : '';
    return '<div class="ob-pl-comp-check">' +
      '<div class="ob-pl-comp-check-head">' +
        '<span class="ob-pl-comp-check-name">' + _esc(label) + '</span>' +
        '<span class="ob-pl-comp-check-chip" style="color:' + color + '">' + _esc(chip) + '</span>' +
      '</div>' + summary +
    '</div>';
  }

  function _compChecksHtml(entry) {
    var checks = entry.checks && typeof entry.checks === 'object' ? entry.checks : null;
    if (!checks) return '';
    var sem = checks.semantic_diff, pres = checks.presence_check;
    if (!sem && !pres) return '';
    return '<div class="ob-pl-section">Verification</div>' +
      '<div class="ob-pl-comp-checks">' + _compCheckRow(sem) + _compCheckRow(pres) + '</div>';
  }

  function _compQaHtml(entry) {
    // Match desktop: QA badges only render once QA has been enabled for the
    // project. No qa_enabled_date → the system never ran → show nothing.
    if (!entry.qa_enabled_date) return '';
    var qa = entry.qa_result || null;
    var state = qa && qa.state ? String(qa.state) : null;
    var map = {
      pass: { label: 'Passed', color: 'var(--ob-green,#3A8758)' },
      fail: { label: 'Failed' + (qa && qa.failCount ? ' (' + qa.failCount + ')' : ''), color: 'var(--ob-red,#B23A3A)' },
      flaky: { label: 'Flaky', color: 'var(--ob-yellow,#B58A2E)' },
      setup_error: { label: 'Setup error', color: '#a855f7' },
      skipped: { label: 'Skipped', color: 'var(--ob-text-muted,#8A7E66)' },
      excluded: { label: 'Excluded', color: 'var(--ob-text-muted,#8A7E66)' },
      pending: { label: 'Running', color: 'var(--ob-amber-hi,#9C6428)' }
    };
    var m = state && map[state] ? map[state] : { label: 'Not run', color: 'var(--ob-text-dim,#B5A788)' };
    return '<div class="ob-pl-section">QA</div>' +
      '<div class="ob-pl-comp-checks">' +
        '<span class="ob-pl-comp-check-chip" style="color:' + m.color + '">' + _esc(m.label) + '</span>' +
      '</div>';
  }

  function _compCommitHtml(entry) {
    var c = entry.commit ? String(entry.commit).trim() : '';
    if (!c || !/^[0-9a-f]{7,40}$/i.test(c)) return '';
    return '<div class="ob-pl-section">Commit</div>' +
      '<div class="ob-pl-code">' + _esc(c.slice(0, 12)) + '</div>';
  }

  function _compChangedFilesHtml(entry) {
    var files = Array.isArray(entry.changedFiles) ? entry.changedFiles.filter(Boolean) : [];
    if (!files.length) return '';
    var shown = files.slice(0, 40);
    var more = files.length > shown.length
      ? '<div class="ob-pl-comp-file ob-pl-comp-file-more">+' + (files.length - shown.length) + ' more</div>' : '';
    return '<div class="ob-pl-section">Changed files (' + files.length + ')</div>' +
      '<div class="ob-pl-comp-files">' +
        shown.map(function (f) { return '<div class="ob-pl-comp-file">' + _esc(String(f)) + '</div>'; }).join('') +
        more +
      '</div>';
  }

  function _compNotesHtml(entry) {
    var n = entry.notes != null ? String(entry.notes).trim() : '';
    if (!n) return '';
    return '<div class="ob-pl-section">Notes</div>' +
      '<div class="ob-pl-code">' + _esc(n) + '</div>';
  }

  function _completionInnerHtml(item, entry) {
    if (entry === undefined) return _compLoadingHtml();
    if (entry === null) return '<div class="ob-pl-detail-note">Completion details are not available for this prompt yet.</div>';
    return _compShipStatusHtml(entry) +
      _compChecksHtml(entry) +
      _compQaHtml(entry) +
      _compCommitHtml(entry) +
      _compChangedFilesHtml(entry) +
      _compNotesHtml(entry);
  }

  // ── detail view ──────────────────────────────────────────────────────
  function _openDetail(idAttr) {
    var item = _findItem(idAttr);
    var s = _shell();
    if (!item || !s || typeof s.pushView !== 'function') return;
    var pid = _promptId(item);
    var isRunning = g.OrbitPipelineStore.derivePresentation(item).live;
    var isTerminal = _isTerminalItem(item);
    _ptyActiveId = pid;
    s.pushView({
      title: _projectName(item),
      subtitle: _numLabel(item),
      render: function () { return _detailHtml(item); },
      onBack: function () { if (pid != null) _stopPty(pid); _ptyActiveId = null; }
    });
    if (isRunning && pid != null) {
      var kick = function () { _startPty(pid); };
      if (g.requestAnimationFrame) g.requestAnimationFrame(kick); else setTimeout(kick, 0);
    }
    // Terminal prompts → load the full completion-log entry (same source as the
    // desktop Completions tab) and inject it once it resolves.
    if (isTerminal) {
      var loadComp = function () { _fetchCompletionDetail(item); };
      if (g.requestAnimationFrame) g.requestAnimationFrame(loadComp); else setTimeout(loadComp, 0);
    }
  }

  function _detailHtml(item) {
    var isAwaiting = g.OrbitPipelineActionPolicy.evaluatePipelineAction('approve', item).allowed;
    var isRunning = g.OrbitPipelineStore.derivePresentation(item).live;
    var isPending = _bucket(item) === 'pending';
    var isFailed = _pillKind(item) === 'failed';
    var isTerminal = _isTerminalItem(item);
    var when = '';
    if (isRunning && item.elapsed != null) {
      var m = Math.floor(item.elapsed / 60), sec = item.elapsed % 60;
      when = (m > 0 ? (m + 'm ' + sec + 's') : (sec + 's')) + ' elapsed';
    } else {
      var t = _relTime(item.time);
      when = t ? t : '';
    }
    var promptText = item.content || item.description || '';
    var html = '<div class="ob-pl-detail">' +
      '<div class="ob-pl-detail-meta">' + _pillHtml(item) +
        (when ? '<span class="ob-pl-detail-when">' + _esc(when) + '</span>' : '') +
      '</div>' +
      '<h1>' + _esc(_titleText(item)) + '</h1>';

    // Terminal → the authoritative result/notes come from the completion
    // section below, so skip the queue item's short error preview to avoid a
    // stale/duplicate blurb.
    if (isFailed && !isTerminal && (item.error || item.notes)) {
      html += '<div class="ob-pl-detail-err">' + _esc(String(item.error || item.notes).split('\n').slice(0, 4).join('\n')) + '</div>';
    }

    // Running → live terminal stream (replaces the old placeholder note).
    if (isRunning) {
      html += '<div class="ob-pl-section">Live output</div>' +
        _ptyTerminalHtml(_promptId(item));
    }

    // Terminal → full completion-log detail (ship status, verification checks,
    // QA, commit, changed files, notes) from /completions/:project
    // — the same data source the desktop Completions tab reads. Populated
    // synchronously from cache when available; otherwise the fetch kicked off in
    // _openDetail injects it once it resolves.
    if (isTerminal) {
      var compKey = _compKey(item);
      html += '<div class="ob-pl-comp" data-ob-pl-comp="' + _esc(compKey) + '">' +
        _completionInnerHtml(item, _compCache[compKey]) +
      '</div>';
    }

    // Pending → 2×2 signal block above the prompt description.
    if (isPending && !isRunning) {
      html += '<div class="ob-pl-section">Signals</div>' + _signalBlockHtml(item);
    }

    html += _reviewHtml(item);

    if (promptText) {
      html += '<div class="ob-pl-section">Prompt</div>' +
        '<div class="ob-pl-code">' + _esc(promptText) + '</div>';
    }

    if (isAwaiting) {
      html += '<button type="button" class="ob-pl-detail-btn" data-ob-pl-approve-one="1" ' +
        'data-project="' + _esc(item.project) + '" ' +
        'data-id="' + _esc(item.queueRowId) + '" ' +
        'data-name="' + _esc(_projectName(item)) + '" ' +
        'data-num="' + _esc(item.promptNumber != null ? item.promptNumber : '') + '">' +
        _icon('play_arrow', { size: 17, fill: 1, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Approve &amp; run</button>';
    }

    html += '</div>';
    return html;
  }

  // ── boot ─────────────────────────────────────────────────────────────
  function _register() {
    var s = g.MobileShell;
    if (!s || typeof s.registerTab !== 'function') return false;
    s.registerTab(TAB_ID, { render: _render });
    return true;
  }

  function init() {
    _injectStyles();
    // The shell may load just before this module; retry briefly if needed.
    if (!_register()) {
      var tries = 0;
      var iv = setInterval(function () {
        if (_register() || ++tries > 50) clearInterval(iv);
      }, 100);
    }
    _installBadgeHooks();
    if (!_pollTimer) _pollTimer = setInterval(_refreshTick, 2500);
  }

  // Expose for diagnostics / later sub-prompts.
  g.MobilePipeline = {
    render: _render,
    refresh: _doRefresh,
    setFilter: function (f) { if (['all', 'pending', 'running', 'completed'].indexOf(f) !== -1) { _filter = f; _rerenderInPlace(); } },
    getFilter: function () { return _filter; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
