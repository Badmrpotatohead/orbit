// src/modules/mobile-projects.js
// Mobile PWA v2.0 — Sub-D-1: Projects tab.
// Classic <script> — no import/export. Registers the Projects tab renderer with
// window.MobileShell (mobile-shell.js, Sub-A) and reuses MobileShell.Icon, the
// shell's pushView/popView nav, and the desktop project-color token table.
//
// What this file ships:
//   • Projects list  — Active / Paused / Archived sections, colored project tile,
//     pending-queue + last-active subtitle, live green dot on running rows,
//     pull-to-refresh, distinct loading / error / empty states.
//   • Project Detail (pushed fullscreen) — a horizontal section-pill strip
//     (Queue · Completions · Docs · CLI · Git · Builds) with Queue active by
//     default. CLI attaches to a running agent PTY; Git / Builds expose their
//     current mobile status surfaces.
//   • Queue sub-view  — project-scoped StatusPill rows, Approve / Cancel (Cancel
//     behind a confirm dialog), an always-visible Ship FAB (⚡), empty + error.
//   • Ship modal (bottom sheet) — compose + queue a prompt (textarea, complexity
//     pills, Queue button). POSTs to the canonical enqueue endpoint.
//   • Completions sub-view — last 20 entries, tap → fullscreen completion detail.
//   • Docs sub-view — the project's CLAUDE.md / README.md as pre-wrapped text.
//
// Data sources (all verified present in src/server.js / src/routes/queue.js):
//   • GET  /projects                       → { projects: [{ slug, display_name,
//                                              color, ... }] }
//   • GET  /queue/:slug                     → [ queue rows ]  (id, content,
//                                              status, promptNumber, elapsed…)
//   • POST /queue/:slug/:id/approve         → approve a pending row
//   • POST /queue/:slug/:id/cancel          → cancel a row (any status)
//   • POST /prompt/:slug { content, complexity }  → enqueue a new prompt (Ship)
//   • GET  /completions/:slug               → { entries: [{ number, description,
//                                              status, commit, date, notes }] }
//   • GET  /files/:slug/content?path=…      → { content, language } | 404
//
//   The per-project list subtitle (pending count · running · last active) is
//   derived from the desktop cross-project feed (window._rpPipelineData) so the
//   mobile remote stays in lockstep with the desktop Pipeline without an extra
//   round-trip. All globals are referenced lazily.
//
// Endpoint note: the source prompt named these `/api/queue/:slug`,
// `/api/completions/:slug`, `/api/projects/:slug/docs`. Those `/api/...` aliases
// do not exist in the server; the real canonical routes above are used instead
// (verified before writing). No new server routes are added by this prompt.

(function (g) {
  'use strict';

  var TAB_ID = 'projects';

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
    opts = opts || {};
    var size = opts.size || 20;
    var color = opts.color ? ('color:' + opts.color + ';') : '';
    return '<span class="material-symbols-rounded" style="font-size:' + size + 'px;line-height:1;' +
      color + 'flex-shrink:0">' + _esc(name) + '</span>';
  }

  // Canonical project color from the desktop token table (never a hardcoded hex).
  function _projColor(slug) {
    if (typeof g.projColor === 'function') { try { return g.projColor(slug) || '#6B7280'; } catch (_e) { return '#6B7280'; } }
    return '#6B7280';
  }
  function _dotHtml(slug, size) {
    var d = size || 8;
    return '<span style="display:inline-block;width:' + d + 'px;height:' + d + 'px;border-radius:50%;background:' +
      _projColor(slug) + ';flex-shrink:0" aria-hidden="true"></span>';
  }

  function _relTime(iso) {
    if (typeof g.rpPipelineRelativeTime === 'function') { try { return g.rpPipelineRelativeTime(iso) || ''; } catch (_e) { return ''; } }
    return '';
  }

  function _toast(msg, type, project) {
    if (typeof g.showToast === 'function') { try { g.showToast(msg, type || 'info', project); } catch (_e) { /* noop */ } }
  }

  // ── shell accessors ──────────────────────────────────────────────────
  function _shell() { return g.MobileShell; }
  function _shellMounted() { var s = _shell(); return !!(s && typeof s.isActive === 'function' && s.isActive()); }
  function _onProjectsTab() { var s = _shell(); return !!(s && typeof s.getActiveTab === 'function' && s.getActiveTab() === TAB_ID); }
  function _contentEl() { return document.getElementById('ob-content'); }
  function _shellRoot() { return document.getElementById('ob-mobile-shell'); }
  function _listPresent() { var c = _contentEl(); return !!(c && c.querySelector('.ob-pj-list')); }
  function _detailPresent() { var c = _contentEl(); return !!(c && c.querySelector('.ob-pj-detail')); }

  // ── network ──────────────────────────────────────────────────────────
  // Distinguish a real failure (reject) from a valid-but-empty response so the
  // UI can show a Retry error state vs. an empty state — never fake data.
  function _getJson(url) {
    var f = g.fetch;
    if (typeof f !== 'function') return Promise.reject(new Error('fetch unavailable'));
    return f(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r) throw new Error('No response');
      if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }
  function _postJson(url, body) {
    var f = g.fetch;
    if (typeof f !== 'function') return Promise.reject(new Error('fetch unavailable'));
    var headers = { 'Content-Type': 'application/json' };
    if (g.App && g.App.csrfToken) {
      headers['X-CSRF-Token'] = g.App.csrfToken;
    }
    return f(url, {
      method: 'POST', credentials: 'same-origin',
      headers: headers,
      body: JSON.stringify(body || {})
    }).then(function (r) {
      if (!r) throw new Error('No response');
      return Promise.resolve(r.json ? r.json() : {}).catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error((j && j.error) || ('HTTP ' + r.status)); e.status = r.status; e.data = j; throw e; }
        return j || {};
      });
    });
  }

  // ── status bucketing (mirrors mobile-pipeline.js) ────────────────────
  function _bucket(status) {
    var s = String(status == null ? '' : status).trim().toLowerCase();
    if (s === 'running') return 'running';
    if (['completed', 'done', 'merged', 'shipped', 'success', 'succeeded'].indexOf(s) !== -1) return 'completed';
    if (['failed', 'cancelled', 'canceled', 'stuck', 'timeout', 'error'].indexOf(s) !== -1) return 'failed';
    if (['pending', 'pending_approval', 'pending_review', 'waiting', 'queued',
      'staged', 'staged-approved', 'sending', 'retrying', 'suspended', 'needs_input'].indexOf(s) !== -1) return 'pending';
    return 'other';
  }
  function _pillKind(status) {
    var s = String(status == null ? '' : status).trim().toLowerCase();
    if (s === 'pending_review') return 'review';
    if (s === 'running') return 'running';
    if (['completed', 'done', 'merged', 'shipped', 'success', 'succeeded'].indexOf(s) !== -1) return 'completed';
    if (['failed', 'cancelled', 'canceled', 'stuck', 'timeout', 'error'].indexOf(s) !== -1) return 'failed';
    return 'pending';
  }
  function _isAwaiting(status) {
    var s = String(status || '').toLowerCase();
    return s === 'pending_approval' || s === 'pending_review';
  }
  function _isTerminal(status) {
    return _bucket(status) === 'completed' || _bucket(status) === 'failed';
  }

  // Completion status → { kind, emoji } from the parsed status string.
  function _completionKind(entry) {
    var s = String(entry && entry.status || '').toLowerCase();
    if (s.indexOf('fail') !== -1 || s.indexOf('❌') !== -1) return 'failed';
    if (s.indexOf('partial') !== -1 || s.indexOf('⚠') !== -1) return 'partial';
    return 'shipped';
  }
  function _completionEmoji(kind) {
    return kind === 'failed' ? '❌' : (kind === 'partial' ? '⚠️' : '✅');
  }

  // ── module state ─────────────────────────────────────────────────────
  // Per-surface fetch state: 'idle' | 'loading' | 'ready' | 'error'.
  var _surf = {
    projects: { state: 'idle', data: [], err: '' },
    queue: { slug: null, state: 'idle', data: [], err: '' },
    completions: { slug: null, state: 'idle', data: [], err: '' },
    docs: { slug: null, state: 'idle', text: '', source: '', err: '' },
    git: { slug: null, state: 'idle', status: null, commits: [], deploys: [], err: '', opBusy: false, opErr: '' },
    builds: { slug: null, state: 'idle', builds: [], err: '', activeBuildId: null, logLines: [], isAutoScroll: true }
  };
  var _activeSlug = null;
  var _activeSection = 'queue';
  var _pollTimer = null;
  var _pulling = false;
  var _refreshing = false;
  var _pullStartY = 0;
  var _confirmOpen = false;
  var _shipOpen = false;

  // ── one-time stylesheet injection ────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('ob-pj-styles')) return;
    var st = document.createElement('style');
    st.id = 'ob-pj-styles';
    st.textContent = [
      '.ob-pj-list{display:flex;flex-direction:column;min-height:100%}',
      '.ob-pj-body{flex:1;will-change:transform}',
      '.ob-pj-body.ob-pj-snap{transition:transform 180ms cubic-bezier(.2,.7,.3,1)}',
      '.ob-pj-ptr{display:flex;justify-content:center;align-items:center;gap:6px;height:30px;font-family:var(--ob-mono);font-size:10px;color:var(--ob-text-dim,#B5A788)}',
      '.ob-pj-spin{width:13px;height:13px;border-radius:50%;border:2px solid var(--ob-amber-line,rgba(123,79,30,0.25));border-top-color:var(--ob-amber,#7B4F1E);animation:ob-pj-spin 0.7s linear infinite}',
      '@keyframes ob-pj-spin{to{transform:rotate(360deg)}}',
      // section label
      '.ob-pj-seclabel{display:flex;align-items:center;gap:8px;padding:14px 14px 6px;font-size:10.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);text-transform:uppercase;letter-spacing:1.2px}',
      '.ob-pj-seclabel::before{content:"";width:5px;height:5px;border-radius:999px;background:var(--ob-amber,#7B4F1E);flex-shrink:0}',
      // project rows
      '.ob-pj-row{display:flex;align-items:center;gap:12px;padding:14px;border-bottom:1px solid var(--ob-border,#E2D7BD);background:var(--ob-bg,#F5F0E8);cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pj-row:active{background:var(--ob-surface-lo,#F0E9D8)}',
      '.ob-pj-tile{width:38px;height:38px;border-radius:10px;display:grid;place-items:center;flex-shrink:0;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18);font-size:15px;font-weight:700;color:#fff;letter-spacing:-0.4px}',
      '.ob-pj-row-main{flex:1;min-width:0}',
      '.ob-pj-row-top{display:flex;align-items:center;gap:6px}',
      '.ob-pj-name{font-size:15px;font-weight:600;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px}',
      '.ob-pj-sdot{width:6px;height:6px;border-radius:999px;flex-shrink:0}',
      '.ob-pj-live{position:relative;width:8px;height:8px;border-radius:999px;background:var(--ob-green,#3A8758);box-shadow:0 0 0 2px var(--ob-bg,#F5F0E8),0 0 0 3.5px var(--ob-green-dim,rgba(58,135,88,0.13));animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-pj-qpill{font-family:var(--ob-mono);font-size:10.5px;font-weight:600;background:var(--ob-amber-dim,rgba(123,79,30,0.10));color:var(--ob-amber-hi,#9C6428);border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));padding:1px 6px;border-radius:999px}',
      '.ob-pj-rowsub{font-family:var(--ob-mono);font-size:11px;color:var(--ob-text-muted,#8A7E66);margin-top:3px;text-overflow:ellipsis;overflow:hidden;white-space:nowrap}',
      '.ob-pj-rowsub.is-alert{color:var(--ob-red,#B23A3A)}',
      // generic state blocks
      '.ob-pj-state{display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 24px;text-align:center;gap:8px}',
      '.ob-pj-state-disc{width:48px;height:48px;border-radius:50%;background:var(--ob-amber-dim,rgba(123,79,30,0.10));display:grid;place-items:center;margin-bottom:4px}',
      '.ob-pj-state-t{font-size:15px;font-weight:700;color:var(--ob-text-hi,#2A2117)}',
      '.ob-pj-state-b{font-size:12.5px;color:var(--ob-text-muted,#8A7E66);max-width:260px;line-height:1.5}',
      '.ob-pj-btn{margin-top:6px;display:inline-flex;align-items:center;gap:6px;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;padding:9px 16px;border-radius:10px;font-family:var(--ob-sans);font-size:13px;font-weight:600;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 1px 2px rgba(60,40,15,0.12)}',
      '.ob-pj-btn:active{background:var(--ob-amber-hi,#9C6428)}',
      '.ob-pj-btn-ghost{background:transparent;border:1px solid var(--ob-border,#E2D7BD);color:var(--ob-text,#4A3F30);box-shadow:none}',
      // detail
      '.ob-pj-detail{display:flex;flex-direction:column;min-height:100%}',
      '.ob-pj-pills{position:sticky;top:0;z-index:5;display:flex;gap:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding:10px 14px;background:var(--ob-bg-raised,#EDE5D2);border-bottom:1px solid var(--ob-border,#E2D7BD);scrollbar-width:none}',
      '.ob-pj-pills::-webkit-scrollbar{display:none}',
      '.ob-pj-pill{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;padding:7px 13px;border-radius:999px;border:1px solid transparent;background:transparent;color:var(--ob-text-muted,#8A7E66);font-family:var(--ob-sans);font-size:12.5px;font-weight:500;cursor:pointer;-webkit-tap-highlight-color:transparent;white-space:nowrap}',
      '.ob-pj-pill.is-active{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428);font-weight:600}',
      '.ob-pj-pill.is-disabled{opacity:0.5}',
      '.ob-pj-pill .ob-pj-pill-c{font-family:var(--ob-mono);font-size:10px;opacity:0.8}',
      '.ob-pj-subbody{flex:1;position:relative}',
      // status pill (mirrors pipeline)
      '.ob-pj-pillst{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-family:var(--ob-sans);font-size:10.5px;font-weight:600;letter-spacing:0.2px;border:1px solid transparent;white-space:nowrap}',
      '.ob-pj-pillst-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0}',
      '.ob-pj-pillst.k-pending{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pj-pillst.k-pending .ob-pj-pillst-dot{background:var(--ob-amber-hi,#9C6428);animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-pj-pillst.k-running{background:var(--ob-green-dim,rgba(58,135,88,0.13));border-color:rgba(58,135,88,0.30);color:var(--ob-green,#3A8758)}',
      '.ob-pj-pillst.k-running .ob-pj-pillst-dot{background:var(--ob-green,#3A8758);animation:ob-pulse 1.6s ease-out infinite}',
      '.ob-pj-pillst.k-completed{background:var(--ob-green-dim,rgba(58,135,88,0.13));border-color:rgba(58,135,88,0.30);color:var(--ob-green,#3A8758)}',
      '.ob-pj-pillst.k-failed{background:var(--ob-red-dim,rgba(178,58,58,0.10));border-color:rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A)}',
      '.ob-pj-pillst.k-review{background:var(--ob-purple-dim,rgba(124,74,142,0.10));border-color:rgba(124,74,142,0.30);color:var(--ob-purple,#7C4A8E)}',
      // queue rows
      '.ob-pj-qrow{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border-bottom:1px solid var(--ob-border,#E2D7BD);background:var(--ob-bg,#F5F0E8)}',
      '.ob-pj-qmeta{display:flex;align-items:center;gap:8px}',
      '.ob-pj-qid{font-family:var(--ob-mono);font-size:11px;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pj-qwhen{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-left:auto}',
      '.ob-pj-qtitle{font-size:14px;line-height:1.4;color:var(--ob-text-hi,#2A2117);font-weight:500;letter-spacing:-0.15px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.ob-pj-qacts{display:flex;gap:8px;margin-top:2px}',
      '.ob-pj-qact{padding:6px 12px;border-radius:8px;font-family:var(--ob-sans);font-size:12px;font-weight:600;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pj-qact-approve{background:var(--ob-amber,#7B4F1E);color:#fff;border:none;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18)}',
      '.ob-pj-qact-cancel{background:transparent;color:var(--ob-red,#B23A3A);border:1px solid var(--ob-red-dim,rgba(178,58,58,0.30))}',
      '.ob-pj-qact:disabled{opacity:0.6;cursor:default}',
      // ship FAB
      '.ob-pj-fab{position:fixed;right:18px;bottom:calc(20px + var(--ob-safe-bottom,0px));z-index:40;width:56px;height:56px;border-radius:18px;border:none;background:var(--ob-amber,#7B4F1E);color:#fff;display:grid;place-items:center;cursor:pointer;box-shadow:0 10px 22px -8px rgba(123,79,30,0.6),inset 0 1px 0 rgba(255,255,255,0.2)}',
      '.ob-pj-fab:active{background:var(--ob-amber-hi,#9C6428)}',
      // completion rows
      '.ob-pj-crow{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--ob-border,#E2D7BD);background:var(--ob-bg,#F5F0E8);cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pj-crow:active{background:var(--ob-surface-lo,#F0E9D8)}',
      '.ob-pj-cemoji{font-size:15px;flex-shrink:0;line-height:1}',
      '.ob-pj-cmain{flex:1;min-width:0}',
      '.ob-pj-cnum{font-family:var(--ob-mono);font-size:11px;font-weight:600;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pj-ctitle{font-size:13.5px;color:var(--ob-text-hi,#2A2117);font-weight:500;letter-spacing:-0.1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ob-pj-cwhen{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);flex-shrink:0}',
      // completion detail + docs
      '.ob-pj-cdetail{padding:16px 14px 28px}',
      '.ob-pj-cdetail h1{margin:6px 0 0;font-size:20px;line-height:1.25;color:var(--ob-text-hi,#2A2117);font-weight:700;letter-spacing:-0.3px}',
      '.ob-pj-cd-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}',
      '.ob-pj-cd-mono{font-family:var(--ob-mono);font-size:11px;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pj-cd-label{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--ob-text-muted,#8A7E66);margin:18px 0 8px;display:flex;align-items:center;gap:6px}',
      '.ob-pj-cd-label::before{content:"";width:5px;height:5px;border-radius:999px;background:var(--ob-amber,#7B4F1E)}',
      '.ob-pj-pre{background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:12px;padding:12px 14px;font-family:var(--ob-mono);font-size:12.5px;line-height:1.55;color:var(--ob-text,#4A3F30);white-space:pre-wrap;word-break:break-word}',
      '.ob-pj-docs{padding:14px;height:100%;box-sizing:border-box}',
      '.ob-pj-docs pre{margin:0;background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:12px;padding:14px;font-family:var(--ob-mono);font-size:12px;line-height:1.6;color:var(--ob-text,#4A3F30);white-space:pre-wrap;word-break:break-word;overflow-x:auto}',
      '.ob-pj-docs-src{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-bottom:8px}',
      // scrim + confirm dialog + ship sheet
      '.ob-pj-scrim{position:fixed;inset:0;z-index:95000;background:rgba(27,20,8,0.45);display:flex;align-items:flex-end;justify-content:center;padding:16px;padding-bottom:calc(16px + var(--ob-safe-bottom,0px))}',
      '.ob-pj-dialog{width:100%;max-width:420px;background:var(--ob-surface,#fff);border-radius:18px;padding:18px 18px 14px;box-shadow:var(--ob-shadow-sheet,0 -8px 32px rgba(60,40,15,0.18));animation:ob-pj-rise 180ms cubic-bezier(.2,.7,.3,1)}',
      '@keyframes ob-pj-rise{from{transform:translateY(14px);opacity:0}to{transform:translateY(0);opacity:1}}',
      '.ob-pj-dialog-t{font-size:16px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px}',
      '.ob-pj-dialog-b{font-size:13px;line-height:1.5;color:var(--ob-text,#4A3F30);margin-top:8px}',
      '.ob-pj-dialog-acts{display:flex;gap:8px;margin-top:16px}',
      '.ob-pj-dialog-acts button{flex:1;height:44px;border-radius:11px;font-family:var(--ob-sans);font-size:14px;font-weight:600;cursor:pointer}',
      '.ob-pj-dialog-cancel{background:transparent;border:1px solid var(--ob-border,#E2D7BD);color:var(--ob-text,#4A3F30)}',
      '.ob-pj-dialog-confirm{background:var(--ob-red,#B23A3A);border:none;color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18)}',
      '.ob-pj-dialog-confirm:disabled{opacity:0.6;cursor:default}',
      // ship sheet
      '.ob-pj-sheet{width:100%;max-width:520px;background:var(--ob-bg,#F5F0E8);border-top-left-radius:22px;border-top-right-radius:22px;max-height:92%;display:flex;flex-direction:column;box-shadow:var(--ob-shadow-sheet,0 -8px 32px rgba(60,40,15,0.18));animation:ob-pj-rise 180ms cubic-bezier(.2,.7,.3,1)}',
      '.ob-pj-sheet-grab{display:flex;justify-content:center;padding:8px 0 4px}',
      '.ob-pj-sheet-grab span{width:38px;height:5px;border-radius:999px;background:var(--ob-border-hi,#C9BB9D)}',
      '.ob-pj-sheet-head{padding:6px 14px 12px;display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--ob-border,#E2D7BD)}',
      '.ob-pj-sheet-disc{width:30px;height:30px;border-radius:8px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));display:grid;place-items:center;flex-shrink:0}',
      '.ob-pj-sheet-t{font-size:17px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.3px}',
      '.ob-pj-sheet-s{font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)}',
      '.ob-pj-sheet-x{margin-left:auto;width:32px;height:32px;border-radius:999px;background:var(--ob-bg-raised,#EDE5D2);border:none;color:var(--ob-text,#4A3F30);display:grid;place-items:center;cursor:pointer}',
      '.ob-pj-sheet-body{flex:1;overflow:auto;padding:14px}',
      '.ob-pj-ta{width:100%;min-height:120px;box-sizing:border-box;resize:vertical;border-radius:12px;border:1px solid var(--ob-border,#E2D7BD);background:var(--ob-surface,#fff);padding:12px 14px;font-family:var(--ob-mono);font-size:13px;line-height:1.5;color:var(--ob-text-hi,#2A2117);outline:none}',
      '.ob-pj-ta:focus{border-color:var(--ob-amber-line,rgba(123,79,30,0.25))}',
      '.ob-pj-cxlabel{font-size:10.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);letter-spacing:1.2px;text-transform:uppercase;margin:14px 0 8px}',
      '.ob-pj-cx{display:flex;gap:8px}',
      '.ob-pj-cxpill{flex:1;text-align:center;padding:9px 0;border-radius:10px;border:1px solid var(--ob-border,#E2D7BD);background:var(--ob-surface,#fff);color:var(--ob-text,#4A3F30);font-family:var(--ob-sans);font-size:13px;font-weight:600;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pj-cxpill.is-active{background:var(--ob-amber-dim,rgba(123,79,30,0.10));border-color:var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428)}',
      '.ob-pj-ship-err{margin-top:12px;font-size:12.5px;line-height:1.5;color:var(--ob-red,#B23A3A);white-space:pre-wrap}',
      '.ob-pj-ship-go{margin-top:14px;width:100%;height:50px;border-radius:13px;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;font-family:var(--ob-sans);font-size:15px;font-weight:700;letter-spacing:-0.1px;display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 10px 20px -8px rgba(123,79,30,0.55)}',
      '.ob-pj-ship-go:disabled{opacity:0.6;cursor:default}',
      // #2970a — reusable sub-view header (project-color band)
      '.ob-pj-subhdr{flex-shrink:0;padding:4px 6px 12px;color:#fff}',
      '.ob-pj-subhdr-row{display:flex;align-items:center;gap:4px;min-height:44px}',
      '.ob-pj-subhdr-back{width:40px;height:40px;border:none;background:transparent;display:grid;place-items:center;cursor:pointer;-webkit-tap-highlight-color:transparent}',
      '.ob-pj-subhdr-act{width:40px;height:40px;border:none;background:transparent;display:grid;place-items:center;cursor:pointer}',
      '.ob-pj-subhdr-proj{font-size:13.5px;font-weight:600;color:rgba(255,255,255,0.90);letter-spacing:-0.1px}',
      '.ob-pj-subhdr-titles{padding:4px 14px 0}',
      '.ob-pj-subhdr-title{font-size:22px;font-weight:700;color:#fff;letter-spacing:-0.4px;line-height:1.15}',
      '.ob-pj-subhdr-sub{font-family:var(--ob-mono);font-size:11px;color:rgba(255,255,255,0.78);margin-top:3px}',
      // #2970a — reusable bottom sheet
      '.ob-pj-sheet-scrim{position:fixed;inset:0;z-index:96000;background:rgba(40,28,16,0.42);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);display:flex;align-items:flex-end}',
      '.ob-pj-sheet2{width:100%;max-width:520px;margin:0 auto;background:var(--ob-bg,#F5F0E8);border-top-left-radius:22px;border-top-right-radius:22px;max-height:92%;display:flex;flex-direction:column;box-shadow:var(--ob-shadow-sheet,0 -8px 32px rgba(60,40,15,0.18));animation:ob-pj-rise 180ms cubic-bezier(.2,.7,.3,1)}',
      '.ob-pj-sheet2-grab{display:flex;justify-content:center;padding:8px 0 4px}',
      '.ob-pj-sheet2-grab span{width:38px;height:5px;border-radius:999px;background:var(--ob-border-hi,#C9BB9D)}',
      '.ob-pj-sheet2-head{display:flex;align-items:center;gap:10px;padding:8px 14px 12px;border-bottom:1px solid var(--ob-border,#E2D7BD)}',
      '.ob-pj-sheet2-title{flex:1;min-width:0}',
      '.ob-pj-sheet2-x{width:32px;height:32px;border-radius:999px;background:var(--ob-bg-raised,#EDE5D2);border:none;color:var(--ob-text,#4A3F30);display:grid;place-items:center;cursor:pointer;flex-shrink:0}',
      '.ob-pj-sheet2-body{flex:1;overflow:auto;padding:10px 12px 14px}'
    ].join('');
    document.head.appendChild(st);
  }

  // ── shared render atoms ──────────────────────────────────────────────
  function _statusPill(status) {
    var kind = _pillKind(status);
    var labels = { pending: 'Pending', running: 'Running', completed: 'Completed', failed: 'Failed', review: 'IN REVIEW' };
    var label = labels[kind] || 'Pending';
    var inner = '';
    if (kind === 'pending' || kind === 'running') inner = '<span class="ob-pj-pillst-dot"></span>';
    else if (kind === 'failed') inner = _icon('close', { size: 11, color: 'var(--ob-red,#B23A3A)' });
    else if (kind === 'review') inner = _icon('rate_review', { size: 11, color: 'var(--ob-purple,#7C4A8E)' });
    return '<span class="ob-pj-pillst k-' + kind + '">' + inner + label + '</span>';
  }

  function _stateBlock(icon, title, body, btnHtml) {
    return '<div class="ob-pj-state">' +
      '<div class="ob-pj-state-disc">' + _icon(icon, { size: 24, color: 'var(--ob-amber,#7B4F1E)' }) + '</div>' +
      '<div class="ob-pj-state-t">' + _esc(title) + '</div>' +
      (body ? '<div class="ob-pj-state-b">' + _esc(body) + '</div>' : '') +
      (btnHtml || '') +
    '</div>';
  }
  function _spinnerBlock(label) {
    return '<div class="ob-pj-state">' +
      '<div class="ob-pj-spin" style="width:26px;height:26px;border-width:3px"></div>' +
      '<div class="ob-pj-state-b" style="margin-top:10px">' + _esc(label || 'Loading…') + '</div>' +
    '</div>';
  }
  function _errorBlock(msg, retryAttr) {
    return '<div class="ob-pj-state">' +
      '<div class="ob-pj-state-disc" style="background:var(--ob-red-dim,rgba(178,58,58,0.10))">' +
        _icon('error', { size: 24, color: 'var(--ob-red,#B23A3A)' }) + '</div>' +
      '<div class="ob-pj-state-t">' + _esc(msg) + '</div>' +
      '<button class="ob-pj-btn" type="button" ' + retryAttr + '>' +
        _icon('refresh', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Retry</button>' +
    '</div>';
  }

  // ── SHARED PRIMITIVES (#2970a) ───────────────────────────────────────
  // Reusable sub-view chrome consumed by the Git/Builds sub-views below and
  // by the #2971 sub-views. Kept dependency-free (string builder + a small
  // imperative overlay opener) so either consumption style works.

  // Full-width project-color header band with back button + title/subtitle.
  // `actionsHtml` fills the right slot; defaults to a more_horiz icon button.
  function _mobileSubHeader(slug, title, subtitle, actionsHtml) {
    var color = _projColor(slug);
    var name = _projName(slug);
    var actions = (actionsHtml != null && actionsHtml !== '')
      ? actionsHtml
      : '<button type="button" class="ob-pj-subhdr-act" aria-label="More">' +
          _icon('more_horiz', { size: 20, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '</button>';
    return '<div class="ob-pj-subhdr" style="background:' + color + '">' +
      '<div class="ob-pj-subhdr-row">' +
        '<button type="button" class="ob-pj-subhdr-back" data-ob-pj-subback="1" aria-label="Back">' +
          _icon('arrow_back_ios_new', { size: 18, weight: 500, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + '</button>' +
        '<span class="ob-pj-subhdr-proj">' + _esc(name) + '</span>' +
        '<span style="flex:1"></span>' +
        actions +
      '</div>' +
      '<div class="ob-pj-subhdr-titles">' +
        '<div class="ob-pj-subhdr-title">' + _esc(title) + '</div>' +
        (subtitle ? '<div class="ob-pj-subhdr-sub">' + _esc(subtitle) + '</div>' : '') +
      '</div>' +
    '</div>';
  }

  // Reusable bottom-sheet overlay. Opens immediately into the shell root and
  // returns { close, el }. Tapping the scrim or the × button closes it and runs
  // the optional onClose callback. titleHtml/contentHtml are trusted HTML.
  function _mobileBottomSheet(titleHtml, contentHtml, onClose) {
    var root = _shellRoot();
    if (!root) return { close: function () {}, el: null };
    var scrim = document.createElement('div');
    scrim.className = 'ob-pj-sheet-scrim';
    scrim.setAttribute('data-ob-pj-sheet-scrim', '1');
    scrim.innerHTML =
      '<div class="ob-pj-sheet2" role="dialog" aria-modal="true">' +
        '<div class="ob-pj-sheet2-grab"><span></span></div>' +
        '<div class="ob-pj-sheet2-head">' +
          '<div class="ob-pj-sheet2-title">' + (titleHtml || '') + '</div>' +
          '<button type="button" class="ob-pj-sheet2-x" data-ob-pj-sheet-close="1" aria-label="Close">' +
            _icon('close', { size: 18, color: 'var(--ob-text,#4A3F30)' }) + '</button>' +
        '</div>' +
        '<div class="ob-pj-sheet2-body">' + (contentHtml || '') + '</div>' +
      '</div>';
    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
      if (typeof onClose === 'function') { try { onClose(); } catch (_e) { /* noop */ } }
    }
    scrim.addEventListener('click', function (e) {
      var t = e.target;
      if (t === scrim) { close(); return; }
      if (t && t.closest && t.closest('[data-ob-pj-sheet-close]')) { close(); }
    });
    root.appendChild(scrim);
    return { close: close, el: scrim };
  }

  // ── PROJECTS LIST ────────────────────────────────────────────────────
  function _projBucket(p) {
    var s = String(p && p.status || '').toLowerCase();
    if (p && p.archived === true || s === 'archived') return 'archived';
    if (p && p.paused === true || s === 'paused') return 'paused';
    return 'active';
  }

  // Pending count / running flag / last-active label, derived from the desktop
  // cross-project feed (window._rpPipelineData) so we stay in lockstep without
  // an extra fetch per project.
  function _projMeta(slug) {
    var feed = Array.isArray(g._rpPipelineData) ? g._rpPipelineData : [];
    var mine = feed.filter(function (i) { return i && i.project === slug; });
    var pending = 0, running = false, lastIso = '';
    for (var i = 0; i < mine.length; i++) {
      var b = _bucket(mine[i].status);
      if (b === 'pending') pending++;
      if (b === 'running') running = true;
      var t = mine[i].time || mine[i].updatedAt || '';
      if (t && (!lastIso || String(t) > String(lastIso))) lastIso = t;
    }
    return { pending: pending, running: running, last: _relTime(lastIso) };
  }

  function _projRowHtml(p) {
    var slug = p.slug;
    var name = p.display_name || p.name || slug;
    var color = _projColor(slug);
    var meta = _projMeta(slug);
    var bucket = _projBucket(p);
    var dotColor = meta.running ? 'var(--ob-green,#3A8758)'
      : bucket === 'paused' ? 'var(--ob-text-dim,#B5A788)'
      : (meta.pending > 0 ? 'var(--ob-amber-hi,#9C6428)' : 'var(--ob-text-muted,#8A7E66)');
    var bits = [];
    if (meta.running) bits.push('1 running');
    bits.push(meta.pending > 0 ? (meta.pending + ' queued') : 'no prompts queued');
    if (meta.last) bits.push(meta.last);
    var live = meta.running
      ? '<span class="ob-pj-live" aria-label="running"></span>'
      : '';
    var qpill = meta.pending > 0 ? '<span class="ob-pj-qpill">' + meta.pending + '</span>' : '';
    return '<div class="ob-pj-row" data-ob-pj-proj="' + _esc(slug) + '">' +
      '<div class="ob-pj-tile" style="background:' + color + '">' + _esc(String(name).charAt(0).toUpperCase()) + '</div>' +
      '<div class="ob-pj-row-main">' +
        '<div class="ob-pj-row-top">' +
          '<span class="ob-pj-name">' + _esc(name) + '</span>' +
          '<span class="ob-pj-sdot" style="background:' + dotColor + '"></span>' +
          qpill + live +
        '</div>' +
        '<div class="ob-pj-rowsub">' + _esc(bits.join(' · ')) + '</div>' +
      '</div>' +
      _icon('chevron_right', { size: 18, color: 'var(--ob-text-dim,#B5A788)' }) +
    '</div>';
  }

  function _sectionHtml(label, rows) {
    if (!rows.length) return '';
    return '<div class="ob-pj-seclabel">' + _esc(label) + '</div>' + rows.map(_projRowHtml).join('');
  }

  // Inner list (without the .ob-pj-list wrapper / ptr) — reused for re-render.
  function _listInnerHtml() {
    var s = _surf.projects;
    if (s.state === 'loading' || (s.state === 'idle')) return _spinnerBlock('Loading projects…');
    if (s.state === 'error') {
      return _errorBlock('Couldn’t load projects', 'data-ob-pj-retry="projects"');
    }
    var list = Array.isArray(s.data) ? s.data : [];
    if (!list.length) {
      return _stateBlock('folder_off', 'No projects configured',
        'Add a project from the Orbit desktop app to see it here.', '');
    }
    var active = [], paused = [], archived = [];
    list.forEach(function (p) {
      var b = _projBucket(p);
      if (b === 'archived') archived.push(p);
      else if (b === 'paused') paused.push(p);
      else active.push(p);
    });
    // If everything is active, skip the lone "Active" label for a cleaner list.
    var onlyActive = paused.length === 0 && archived.length === 0;
    return (onlyActive ? active.map(_projRowHtml).join('') : _sectionHtml('Active', active)) +
      _sectionHtml('Paused', paused) +
      _sectionHtml('Archived', archived) +
      '<div style="height:14px"></div>';
  }

  function _renderList() {
    _injectStyles();
    if (g.requestAnimationFrame) g.requestAnimationFrame(_afterListRender);
    else setTimeout(_afterListRender, 0);
    var ptr = '<div class="ob-pj-ptr" data-ob-pj-ptr="1">' +
      _icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh</div>';
    return '<div class="ob-pj-list">' + ptr + '<div class="ob-pj-body">' + _listInnerHtml() + '</div></div>';
  }

  function _rerenderListInPlace() {
    var c = _contentEl();
    if (!c) return;
    var list = c.querySelector('.ob-pj-list');
    if (!list) return;
    var body = list.querySelector('.ob-pj-body');
    if (body) body.innerHTML = _listInnerHtml();
  }

  function _loadProjects(force) {
    var s = _surf.projects;
    if (s.state === 'loading') return;
    if (s.state === 'ready' && !force) return;
    s.state = 'loading';
    _rerenderListInPlace();
    _getJson('/projects').then(function (j) {
      var arr = (j && Array.isArray(j.projects)) ? j.projects : (Array.isArray(j) ? j : []);
      s.data = arr;
      s.state = 'ready';
      s.err = '';
    }).catch(function (e) {
      s.state = 'error';
      s.err = (e && e.message) || 'error';
    }).then(function () {
      _rerenderListInPlace();
    });
  }

  function _afterListRender() {
    var c = _contentEl();
    if (!c) return;
    _wireContent(c);
    if (_surf.projects.state === 'idle') _loadProjects(false);
    else _rerenderListInPlace();
    _maybeInitPipeline();
  }

  // Kick the desktop pipeline feed once so per-project subtitles populate.
  var _pipeKicked = false;
  function _maybeInitPipeline() {
    if (_pipeKicked) return;
    _pipeKicked = true;
    if ((Array.isArray(g._rpPipelineData) ? g._rpPipelineData.length : 0) > 0) return;
    if (typeof g.rpPipelineForceRefresh === 'function') {
      Promise.resolve(g.rpPipelineForceRefresh()).then(function () { _rerenderListInPlace(); }).catch(function () { /* noop */ });
    }
  }

  // ── PROJECT DETAIL (pushed) ──────────────────────────────────────────
  function _findProject(slug) {
    var list = Array.isArray(_surf.projects.data) ? _surf.projects.data : [];
    for (var i = 0; i < list.length; i++) if (list[i].slug === slug) return list[i];
    return null;
  }
  function _projName(slug) {
    var p = _findProject(slug);
    return p ? (p.display_name || p.name || slug) : slug;
  }
  function _detailSubtitle(slug) {
    var meta = _projMeta(slug);
    var bits = [];
    if (meta.running) bits.push('1 running');
    bits.push(meta.pending > 0 ? (meta.pending + ' queued') : 'queue empty');
    return bits.join(' · ');
  }

  function _pillsHtml() {
    var defs = [
      { id: 'queue', label: 'Queue' },
      { id: 'completions', label: 'Completions' },
      { id: 'docs', label: 'Docs' },
      { id: 'cli', label: 'CLI' },
      { id: 'git', label: 'Git' },
      { id: 'builds', label: 'Builds' }
    ];
    return '<div class="ob-pj-pills">' + defs.map(function (d) {
      var on = d.id === _activeSection;
      var cls = 'ob-pj-pill' + (on ? ' is-active' : '') + (d.disabled ? ' is-disabled' : '');
      return '<button class="' + cls + '" type="button" data-ob-pj-pill="' + d.id + '"' +
        (d.disabled ? ' data-disabled="1"' : '') + (on ? ' aria-current="true"' : '') + '>' +
        _esc(d.label) + '</button>';
    }).join('') + '</div>';
  }

  function _renderSubView(sec, slug) {
    if (sec === 'completions') return _completionsBodyHtml();
    if (sec === 'docs') return _docsBodyHtml();
    if (sec === 'cli') return _renderCliSubView(slug);
    if (sec === 'git') return _gitBodyHtml();
    if (sec === 'builds') return _buildsBodyHtml();
    return _queueBodyHtml();
  }

  function _sectionBodyHtml() {
    return _renderSubView(_activeSection, _activeSlug);
  }

  function _detailBodyHtml() {
    return '<div class="ob-pj-detail">' + _pillsHtml() +
      '<div class="ob-pj-subbody">' + _sectionBodyHtml() + '</div></div>';
  }

  function _rerenderDetailInPlace() {
    if (!_detailPresent()) return;
    var c = _contentEl();
    var detail = c.querySelector('.ob-pj-detail');
    if (detail) detail.innerHTML = _pillsHtml() + '<div class="ob-pj-subbody">' + _sectionBodyHtml() + '</div>';
  }

  function _openProject(slug) {
    _activeSlug = slug;
    _activeSection = 'queue';
    var s = _shell();
    if (!s || typeof s.pushView !== 'function') return;
    s.pushView({
      title: _projName(slug),
      subtitle: _detailSubtitle(slug),
      actions: _dotHtml(slug, 9),
      render: function () { return _detailBodyHtml(); },
      onBack: function () {
        if (_activeSection === 'cli') _projCliCleanup(slug);
        _cleanupSSE();
      }
    });
    _ensureSection('queue', slug, false);
  }

  function _setSection(sec) {
    if (sec === _activeSection) return;
    if (_activeSection === 'cli') _projCliCleanup(_activeSlug);
    if (sec !== 'builds') {
      _cleanupSSE();
    }
    _activeSection = sec;
    _ensureSection(sec, _activeSlug, false);
    _rerenderDetailInPlace();
  }

  // Lazy-load a section's data for a slug if not already loaded.
  function _ensureSection(sec, slug, force) {
    if (!slug) return;
    if (sec === 'queue') return _loadQueue(slug, force);
    if (sec === 'completions') return _loadCompletions(slug, force);
    if (sec === 'docs') return _loadDocs(slug, force);
    if (sec === 'git') return _loadGit(slug, force);
    if (sec === 'builds') return _loadBuilds(slug, force);
  }

  // ── CLI sub-view ─────────────────────────────────────────────────────
  function _renderCliSubView(slug) {
    const containerId = 'proj-cli-' + slug;
    const html = `
      <div id="${containerId}" style="height:100%;display:flex;flex-direction:column;background:#1B1C19;position:relative">
        <div id="${containerId}-status" style="padding:8px 12px;font-size:11px;color:rgba(255,248,232,0.4);font-family:monospace;flex-shrink:0">
          Connecting...
        </div>
        <div id="${containerId}-terminal" style="flex:1;overflow:hidden"></div>
        <div id="${containerId}-empty" style="display:none;position:absolute;inset:0;z-index:2;flex-direction:column;align-items:center;justify-content:center;background:#1B1C19;padding:24px;text-align:center">
          <span class="material-symbols-outlined" style="font-size:32px;color:rgba(255,248,232,0.2);margin-bottom:12px">terminal</span>
          <div style="font-size:13px;color:rgba(255,248,232,0.5);margin-bottom:16px">
            No active agent — start a prompt to open a live terminal
          </div>
          <button type="button" data-ob-pj-ship="1" onclick="_projOpenShipModal('${slug}')" style="padding:8px 16px;background:#7B4F1E;color:#FFF8E8;border:none;border-radius:7px;font-size:12px;font-weight:700;cursor:pointer">
            Queue a prompt →
          </button>
        </div>
        <div id="${containerId}-tap" style="position:absolute;inset:0;z-index:3;display:flex;align-items:center;justify-content:center;cursor:text">
          <span style="font-size:11px;color:rgba(255,248,232,0.25);pointer-events:none">Tap to type</span>
        </div>
      </div>`;
    setTimeout(function () { _projCliInit(slug, containerId); }, 50);
    return html;
  }

  function _projCliLoadXterm(cb) {
    if (g.Terminal) { cb(); return; }
    if (g.MobileCLI && g.MobileCLI.__test && typeof g.MobileCLI.__test.loadXterm === 'function') {
      g.MobileCLI.__test.loadXterm(cb);
      return;
    }
    if (typeof g._loadXterm === 'function') {
      g._loadXterm(cb);
      return;
    }
    if (!document.querySelector('link[href="/vendor/xterm.css"]')) {
      var css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = '/vendor/xterm.css';
      document.head.appendChild(css);
    }
    var js = document.createElement('script');
    js.src = '/vendor/xterm.js';
    js.onload = function () {
      var fit = document.createElement('script');
      fit.src = '/vendor/xterm-addon-fit.js';
      fit.onload = function () { cb(); };
      fit.onerror = function () { cb(new Error('fit load failed')); };
      document.head.appendChild(fit);
    };
    js.onerror = function () { cb(new Error('xterm load failed')); };
    document.head.appendChild(js);
  }

  function _projCliSessionIdFor(entry) {
    if (!entry) return null;
    if (entry.session) return entry.session;
    if (entry.sessionId) return entry.sessionId;
    if (entry._sessionId) return entry._sessionId;
    var id = String(entry.id || '');
    return id.indexOf('running-') === 0 ? id.slice(8) : null;
  }

  function _projCliInit(slug, containerId) {
    const pipeline = g._rpPipelineData || [];
    const running = pipeline.find(function (e) {
      return (e.slug === slug || e.project === slug) && e.status === 'running';
    });
    const emptyEl = document.getElementById(containerId + '-empty');
    const statusEl = document.getElementById(containerId + '-status');
    const termEl = document.getElementById(containerId + '-terminal');
    const tapEl = document.getElementById(containerId + '-tap');

    if (!running) {
      if (emptyEl) { emptyEl.style.display = 'flex'; }
      if (statusEl) statusEl.style.display = 'none';
      if (tapEl) tapEl.style.display = 'none';
      return;
    }

    const sessionId = _projCliSessionIdFor(running);
    if (!sessionId) {
      if (statusEl) statusEl.textContent = 'Agent running but PTY session not available';
      if (tapEl) tapEl.style.display = 'none';
      return;
    }

    const doConnect = function () { _projCliConnect(slug, containerId, sessionId, termEl, statusEl, tapEl); };
    if (g.Terminal) {
      doConnect();
    } else {
      _projCliLoadXterm(function (err) {
        if (err) {
          if (statusEl) statusEl.textContent = 'Terminal failed to load';
          if (tapEl) tapEl.style.display = 'none';
          return;
        }
        doConnect();
      });
    }
  }

  function _projCliConnect(slug, containerId, sessionId, termEl, statusEl, tapEl) {
    if (!termEl || !g.Terminal) return;
    const term = new g.Terminal({
      cursorBlink: true,
      convertEol: true,
      theme: { background: (globalThis.orbitThemeColor?.('--theme-color-on-background') ?? 'var(--theme-color-on-background)'), foreground: '#FFF8E8', cursor: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)') },
      fontFamily: 'monospace',
      fontSize: 12,
      scrollback: 500
    });
    let fitAddon = null;
    const FitCtor = (g.FitAddon && (g.FitAddon.FitAddon || g.FitAddon)) ||
      (g.XtermFitAddon && (g.XtermFitAddon.FitAddon || g.XtermFitAddon));
    if (FitCtor && term.loadAddon) {
      try { fitAddon = new FitCtor(); term.loadAddon(fitAddon); } catch (_e) { fitAddon = null; }
    }
    term.open(termEl);
    if (fitAddon) { try { fitAddon.fit(); } catch (_e2) { /* noop */ } }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams();
    const tok = (typeof g.getStoredToken === 'function') ? g.getStoredToken() : null;
    if (tok) qs.set('token', tok);
    qs.set('session', sessionId);
    const s = qs.toString();
    const url = proto + '//' + location.host + '/agent/terminal' + (s ? '?' + s : '');

    const ws = new WebSocket(url);
    termEl._ws = ws;
    termEl._term = term;
    termEl._fitAddon = fitAddon;
    termEl._slug = slug;

    ws.onopen = function () {
      if (statusEl) statusEl.style.display = 'none';
      try { ws.send(JSON.stringify({ type: 'resize', data: { cols: term.cols || 80, rows: term.rows || 24 } })); } catch (_e) { /* noop */ }
    };
    ws.onmessage = function (e) {
      let msg;
      try { msg = JSON.parse(e.data); } catch (_err) { return; }
      if (msg.type === 'data') {
        term.write(msg.data || '');
      } else if (msg.type === 'exit' || msg.type === 'error') {
        if (statusEl) {
          statusEl.textContent = msg.type === 'exit' ? 'Agent session ended' : (msg.data || 'Connection error');
          statusEl.style.display = '';
        }
      }
    };
    ws.onerror = ws.onclose = function () {
      if (statusEl) { statusEl.textContent = 'Disconnected'; statusEl.style.display = ''; }
    };
    termEl._inputDisposable = term.onData(function (data) {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'input', data: data })); } catch (_e3) { /* noop */ }
      }
    });
    if (tapEl) {
      tapEl.onclick = function () { term.focus(); tapEl.style.display = 'none'; };
    }
    termEl._keyDisposable = term.onKey(function () {
      if (tapEl) tapEl.style.display = 'none';
    });
  }

  function _projCliCleanup(slug) {
    const termEl = document.getElementById('proj-cli-' + slug + '-terminal');
    if (!termEl) return;
    if (termEl._inputDisposable) { try { termEl._inputDisposable.dispose(); } catch (_e) { /* noop */ } termEl._inputDisposable = null; }
    if (termEl._keyDisposable) { try { termEl._keyDisposable.dispose(); } catch (_e2) { /* noop */ } termEl._keyDisposable = null; }
    if (termEl._ws) { try { termEl._ws.close(); } catch (_e3) { /* noop */ } termEl._ws = null; }
    if (termEl._term) { try { termEl._term.dispose(); } catch (_e4) { /* noop */ } termEl._term = null; }
    termEl._fitAddon = null;
  }

  // ── QUEUE sub-view ───────────────────────────────────────────────────
  function _queueRowHtml(slug, row) {
    var num = (row.promptNumber != null && row.promptNumber !== '') ? ('#' + _esc(row.promptNumber))
      : (row.id != null ? ('#' + _esc(row.id)) : '');
    var title = row.description || row.title ||
      (row.content ? String(row.content).split('\n')[0] : '') || '—';
    var when = '';
    if (String(row.status).toLowerCase() === 'running' && row.elapsed != null) {
      var m = Math.floor(row.elapsed / 60), sec = row.elapsed % 60;
      when = (m > 0 ? (m + 'm ' + sec + 's') : (sec + 's'));
    } else {
      when = _relTime(row.updatedAt || row.created_at || row.time || '');
    }
    var acts = '';
    var id = _esc(String(row.id != null ? row.id : ''));
    if (_isAwaiting(row.status)) {
      acts += '<button class="ob-pj-qact ob-pj-qact-approve" type="button" data-ob-pj-approve="1" ' +
        'data-slug="' + _esc(slug) + '" data-id="' + id + '">Approve</button>';
    }
    if (!_isTerminal(row.status)) {
      acts += '<button class="ob-pj-qact ob-pj-qact-cancel" type="button" data-ob-pj-cancel="1" ' +
        'data-slug="' + _esc(slug) + '" data-id="' + id + '">Cancel</button>';
    }
    return '<div class="ob-pj-qrow">' +
      '<div class="ob-pj-qmeta">' + _statusPill(row.status) +
        '<span class="ob-pj-qid">' + num + '</span>' +
        (when ? '<span class="ob-pj-qwhen">' + _esc(when) + '</span>' : '') +
      '</div>' +
      '<div class="ob-pj-qtitle">' + _esc(title) + '</div>' +
      (acts ? '<div class="ob-pj-qacts">' + acts + '</div>' : '') +
    '</div>';
  }

  var _shipFab = '<button class="ob-pj-fab" type="button" data-ob-pj-ship="fab" aria-label="Queue a prompt">' +
    '<span class="material-symbols-rounded" style="font-size:26px;font-variation-settings:\'FILL\' 1">bolt</span></button>';

  function _queueBodyHtml() {
    var s = _surf.queue;
    if (s.slug !== _activeSlug || s.state === 'idle' || s.state === 'loading') {
      return _spinnerBlock('Loading queue…') + _shipFab;
    }
    if (s.state === 'error') {
      return _errorBlock('Couldn’t load queue', 'data-ob-pj-retry="queue"') + _shipFab;
    }
    var rows = Array.isArray(s.data) ? s.data : [];
    if (!rows.length) {
      return _stateBlock('inbox', 'No prompts queued',
        'Queue the first prompt for this project from your phone.',
        '<button class="ob-pj-btn" type="button" data-ob-pj-ship="cta">' +
          _icon('add', { size: 15, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Queue a prompt →</button>') + _shipFab;
    }
    return '<div>' + rows.map(function (r) { return _queueRowHtml(_activeSlug, r); }).join('') +
      '<div style="height:90px"></div></div>' + _shipFab;
  }

  function _loadQueue(slug, force) {
    var s = _surf.queue;
    if (s.slug === slug && s.state === 'loading') return;
    if (s.slug === slug && s.state === 'ready' && !force) return;
    s.slug = slug; s.state = 'loading'; s.err = '';
    _rerenderDetailInPlace();
    _getJson('/queue/' + encodeURIComponent(slug)).then(function (rows) {
      if (s.slug !== slug) return;
      s.data = Array.isArray(rows) ? rows : [];
      s.state = 'ready';
    }).catch(function (e) {
      if (s.slug !== slug) return;
      s.state = 'error'; s.err = (e && e.message) || 'error';
    }).then(function () {
      if (_activeSection === 'queue') _rerenderDetailInPlace();
    });
  }

  // #7148 — this surface shares the same three-valued outcome model as the
  // desktop approval paths. The old version turned every failure, including a
  // timeout or a dropped connection, into "Approval failed", which invites a
  // second click on an approval the server may already have applied. Control
  // feedback is cosmetic and fault-isolated; the queue reload is unconditional.
  function _approveQueue(slug, id, btnEl) {
    var core = g.OrbitApprovalSubmission || null;
    if (btnEl) {
      try { btnEl.setAttribute('disabled', 'disabled'); btnEl.textContent = 'Approving…'; }
      catch (_e) { /* a control that cannot be painted must still submit */ }
    }
    if (!core) {
      _toast('Manual approval requires Orbit desktop native confirmation. You can still view the queue here.', 'error', slug);
      if (btnEl) { try { btnEl.removeAttribute('disabled'); btnEl.textContent = 'Approve in desktop'; } catch { /* detached control */ } }
      return Promise.resolve({ outcome: 'rejected', status: 403 });
    }
    if (!core.beginInFlight(id)) return Promise.resolve({ outcome: 'skipped' });
    return core.submitApproval({
      url: '/queue/' + encodeURIComponent(slug) + '/' + encodeURIComponent(id) + '/approve',
      init: { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      fetchImpl: typeof g.fetch === 'function' ? g.fetch.bind(g) : null,
    }).then(function (result) {
      if (result.outcome === 'confirmed') _toast(core.describeOutcome(result), result.body?.launchUnknown || result.body?.dispatchRejected ? 'warning' : 'success', slug);
      else if (result.outcome === 'rejected') _toast('Approval failed: ' + (result.reason || 'the server refused it.'), 'error', slug);
      else _toast(core.UNCERTAIN_MESSAGE, 'warning', slug);
      return result;
    }).then(function (result) {
      core.endInFlight(id);
      _loadQueue(slug, true);
      return result;
    }, function (err) {
      core.endInFlight(id);
      _toast(core.UNCERTAIN_MESSAGE, 'warning', slug);
      _loadQueue(slug, true);
      throw err;
    });
  }

  function _cancelQueue(slug, id) {
    _confirmDialog({
      title: 'Cancel this prompt?',
      body: 'This removes the prompt from ' + _projName(slug) + '’s queue. This can’t be undone.',
      keep: 'Keep it', confirm: 'Cancel prompt',
      onConfirm: function () {
        _postJson('/queue/' + encodeURIComponent(slug) + '/' + encodeURIComponent(id) + '/cancel', {})
          .then(function () { _toast('Prompt cancelled', 'success', slug); })
          .catch(function () { _toast('Cancel failed — try again.', 'error', slug); })
          .then(function () { _loadQueue(slug, true); });
      }
    });
  }

  // ── COMPLETIONS sub-view ─────────────────────────────────────────────
  function _completionRowHtml(entry) {
    var kind = _completionKind(entry);
    var num = entry.number != null ? ('#' + _esc(String(entry.number).replace(/^#/, ''))) : '';
    var title = entry.description || entry.title || '—';
    var when = _relTime(entry.date) || _esc(entry.date || '');
    var key = _esc(String(entry.number != null ? entry.number : ''));
    return '<div class="ob-pj-crow" data-ob-pj-comp="' + key + '">' +
      '<span class="ob-pj-cemoji">' + _completionEmoji(kind) + '</span>' +
      '<div class="ob-pj-cmain">' +
        '<div class="ob-pj-cnum">' + num + '</div>' +
        '<div class="ob-pj-ctitle">' + _esc(title) + '</div>' +
      '</div>' +
      (when ? '<span class="ob-pj-cwhen">' + when + '</span>' : '') +
    '</div>';
  }

  function _completionsBodyHtml() {
    var s = _surf.completions;
    if (s.slug !== _activeSlug || s.state === 'idle' || s.state === 'loading') return _spinnerBlock('Loading completions…');
    if (s.state === 'error') return _errorBlock('Couldn’t load completions', 'data-ob-pj-retry="completions"');
    var rows = Array.isArray(s.data) ? s.data : [];
    if (!rows.length) return _stateBlock('task_alt', 'No completions yet', 'Shipped prompts for this project will appear here.', '');
    return '<div>' + rows.slice(0, 20).map(_completionRowHtml).join('') + '<div style="height:14px"></div></div>';
  }

  function _loadCompletions(slug, force) {
    var s = _surf.completions;
    if (s.slug === slug && s.state === 'loading') return;
    if (s.slug === slug && s.state === 'ready' && !force) return;
    s.slug = slug; s.state = 'loading'; s.err = '';
    _rerenderDetailInPlace();
    _getJson('/completions/' + encodeURIComponent(slug) + '?count=20').then(function (j) {
      if (s.slug !== slug) return;
      s.data = (j && Array.isArray(j.entries)) ? j.entries : (Array.isArray(j) ? j : []);
      s.state = 'ready';
    }).catch(function (e) {
      if (s.slug !== slug) return;
      s.state = 'error'; s.err = (e && e.message) || 'error';
    }).then(function () {
      if (_activeSection === 'completions') _rerenderDetailInPlace();
    });
  }

  function _findCompletion(numKey) {
    var rows = Array.isArray(_surf.completions.data) ? _surf.completions.data : [];
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].number) === String(numKey)) return rows[i];
    }
    return null;
  }

  function _completionDetailHtml(entry) {
    var kind = _completionKind(entry);
    var num = entry.number != null ? ('#' + String(entry.number).replace(/^#/, '')) : '';
    var statusLabel = entry.status || (kind === 'failed' ? 'Failed' : kind === 'partial' ? 'Partial' : 'Shipped');
    var html = '<div class="ob-pj-cdetail">' +
      '<div class="ob-pj-cd-row">' +
        '<span class="ob-pj-cemoji">' + _completionEmoji(kind) + '</span>' +
        '<span class="ob-pj-cd-mono">' + _esc(num) + '</span>' +
        (entry.date ? '<span class="ob-pj-cd-mono">' + _esc(entry.date) + '</span>' : '') +
      '</div>' +
      '<h1>' + _esc(entry.description || entry.title || ('Prompt ' + num)) + '</h1>' +
      '<div class="ob-pj-cd-label">Status</div>' +
      '<div class="ob-pj-pre">' + _esc(statusLabel) + '</div>';
    if (entry.commit) {
      html += '<div class="ob-pj-cd-label">Commit</div>' +
        '<div class="ob-pj-pre">' + _esc(entry.commit) + '</div>';
    }
    html += '<div class="ob-pj-cd-label">Notes</div>' +
      '<div class="ob-pj-pre">' + _esc(entry.notes != null && entry.notes !== '' ? entry.notes : 'No notes recorded.') + '</div>' +
    '</div>';
    return html;
  }

  function _openCompletion(numKey) {
    var entry = _findCompletion(numKey);
    var s = _shell();
    if (!entry || !s || typeof s.pushView !== 'function') return;
    s.pushView({
      title: _projName(_activeSlug),
      subtitle: '#' + String(entry.number).replace(/^#/, ''),
      render: function () { return _completionDetailHtml(entry); }
    });
  }

  // ── DOCS sub-view ────────────────────────────────────────────────────
  function _docsBodyHtml() {
    var s = _surf.docs;
    if (s.slug !== _activeSlug || s.state === 'idle' || s.state === 'loading') return _spinnerBlock('Loading docs…');
    if (s.state === 'error') return _errorBlock('Couldn’t load docs', 'data-ob-pj-retry="docs"');
    if (!s.text) return _stateBlock('description', 'No docs found', 'No CLAUDE.md or README.md was found for this project.', '');
    return '<div class="ob-pj-docs">' +
      (s.source ? '<div class="ob-pj-docs-src">' + _esc(s.source) + '</div>' : '') +
      '<pre>' + _esc(s.text) + '</pre>' +
    '</div>';
  }

  // Try CLAUDE.md, then README.md. A 404 on the first is not an error — it just
  // means we fall through to the next candidate; only a network failure is.
  function _loadDocs(slug, force) {
    var s = _surf.docs;
    if (s.slug === slug && s.state === 'loading') return;
    if (s.slug === slug && s.state === 'ready' && !force) return;
    s.slug = slug; s.state = 'loading'; s.err = ''; s.text = ''; s.source = '';
    _rerenderDetailInPlace();
    var candidates = ['CLAUDE.md', 'README.md'];
    var hadNetworkError = false;
    function tryNext(i) {
      if (i >= candidates.length) {
        if (s.slug !== slug) return;
        s.state = hadNetworkError ? 'error' : 'ready';
        if (_activeSection === 'docs') _rerenderDetailInPlace();
        return;
      }
      var name = candidates[i];
      _getJson('/files/' + encodeURIComponent(slug) + '/content?path=' + encodeURIComponent(name))
        .then(function (j) {
          if (s.slug !== slug) return;
          if (j && typeof j.content === 'string' && j.content.length) {
            s.text = j.content; s.source = name; s.state = 'ready';
            if (_activeSection === 'docs') _rerenderDetailInPlace();
          } else {
            tryNext(i + 1);
          }
        })
        .catch(function (e) {
          // 404 → try the next candidate; anything else is a real failure.
          if (e && e.status === 404) { tryNext(i + 1); return; }
          hadNetworkError = true;
          tryNext(i + 1);
        });
    }
    tryNext(0);
  }
  // ── GIT / DEPLOY sub-view logic ──────────────────────────────────────
  // Endpoints (confirmed in src/routes/git.js): GET /git/:slug/status (branch,
  // dirty, ahead/behind) + GET /git/:slug/log?limit=5 (recent commits). Deploy
  // state still comes from /deploys (read-only; no browser-callable trigger
  // exists, so the Trigger button stays Desktop-only — never faked).
  function _loadGit(slug, force) {
    var s = _surf.git;
    if (s.slug === slug && s.state === 'loading') return;
    if (s.slug === slug && s.state === 'ready' && !force) return;
    s.slug = slug; s.state = 'loading'; s.err = ''; s.opErr = '';
    _rerenderDetailInPlace();

    var pStatus = _getJson('/git/' + encodeURIComponent(slug) + '/status')
      .then(function (res) { return (res && res.isRepo) ? res : (res || null); })
      .catch(function (e) {
        if (e && (e.status === 401 || e.status === 404)) throw e;
        return null;
      });

    var pCommits = _getJson('/git/' + encodeURIComponent(slug) + '/log?limit=5')
      .then(function (res) { return (res && res.commits) || (Array.isArray(res) ? res : []); })
      .catch(function (e) {
        if (e && (e.status === 401 || e.status === 404)) throw e;
        return [];
      });

    var pDeploys = _getJson('/deploys')
      .then(function (res) {
        var arr = Array.isArray(res) ? res : (res && Array.isArray(res.deploys) ? res.deploys : []);
        return arr.filter(function (d) { return d && d.slug === slug; });
      })
      .catch(function (e) {
        if (e && (e.status === 401 || e.status === 404)) throw e;
        return [];
      });

    Promise.all([pStatus, pCommits, pDeploys]).then(function (results) {
      if (s.slug !== slug) return;
      s.status = results[0];
      s.commits = results[1];
      s.deploys = results[2];
      s.state = 'ready';
    }).catch(function (e) {
      if (s.slug !== slug) return;
      s.state = 'error';
      if (e && (e.status === 401 || e.status === 404)) {
        s.err = e.status === 401 ? 'Permission Denied' : 'Resource not found';
      } else {
        s.err = (e && e.message) || 'Network error';
      }
    }).then(function () {
      if (_activeSection === 'git') _rerenderDetailInPlace();
    });
  }

  function _gitBodyHtml() {
    var s = _surf.git;
    if (s.slug !== _activeSlug || s.state === 'idle' || s.state === 'loading') {
      return _spinnerBlock('Loading git and deploy status…');
    }
    if (s.state === 'error') {
      return _errorBlock(s.err || 'Couldn’t load git/deploys', 'data-ob-pj-retry="git"');
    }

    var st = s.status || {};
    var branch = st.branch || 'main';
    var ahead = st.ahead || 0;
    var behind = st.behind || 0;
    var dirty = !!st.dirty;
    var badge = dirty
      ? '<span style="margin-left:auto;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428);font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px">dirty</span>'
      : '<span style="margin-left:auto;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:var(--ob-green-dim,rgba(58,135,88,0.13));border:1px solid rgba(58,135,88,0.30);color:var(--ob-green,#3A8758);font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px">clean</span>';

    var subHeader = _mobileSubHeader(_activeSlug, 'Git · Deploy',
      branch + ' · ' + (dirty ? 'dirty' : 'clean') + ' · ↑' + ahead + ' ↓' + behind, '');

    var opErrHtml = s.opErr
      ? '<div style="margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--ob-red-dim,rgba(178,58,58,0.10));border:1px solid rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A);font-size:11.5px;line-height:1.4">' + _esc(s.opErr) + '</div>'
      : '';

    var statusCard = '<div style="margin:12px 12px 0;padding:14px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);box-shadow:var(--ob-shadow-card)">' +
      '<div style="display:flex;align-items:center;gap:10px">' +
        _icon('account_tree', { size: 20, color: 'var(--ob-amber,#7B4F1E)' }) +
        '<span style="font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117)">' + _esc(branch) + '</span>' +
        badge +
      '</div>' +
      '<div style="margin-top:10px;display:grid;grid-template-columns:1fr 1fr;gap:8px">' +
        '<div style="padding:8px 10px;border-radius:8px;background:var(--ob-bg,#F5F0E8);border:1px solid var(--ob-border,#E2D7BD)">' +
          '<div style="font-size:9.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);text-transform:uppercase;letter-spacing:1.1px">Ahead</div>' +
          '<div style="font-family:var(--ob-mono);font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);margin-top:1px">' + ahead + '</div>' +
        '</div>' +
        '<div style="padding:8px 10px;border-radius:8px;background:var(--ob-bg,#F5F0E8);border:1px solid var(--ob-border,#E2D7BD)">' +
          '<div style="font-size:9.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);text-transform:uppercase;letter-spacing:1.1px">Behind</div>' +
          '<div style="font-family:var(--ob-mono);font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);margin-top:1px">' + behind + '</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<button class="ob-pj-btn ob-pj-btn-ghost" style="flex:1;height:42px;border-radius:10px;font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer" type="button" data-ob-pj-git-pull="1"' + (s.opBusy ? ' disabled' : '') + '>' +
          _icon('sync', { size: 15 }) + 'Pull</button>' +
        '<button class="ob-pj-btn ob-pj-btn-ghost" style="flex:1;height:42px;border-radius:10px;font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer" type="button" data-ob-pj-git-push="1"' + (s.opBusy ? ' disabled' : '') + '>' +
          _icon('north', { size: 15 }) + 'Push</button>' +
      '</div>' +
      opErrHtml +
    '</div>';

    var deploys = s.deploys || [];
    var lastDeploy = deploys[0] || null;

    var deployTitle = lastDeploy ? (lastDeploy.source === 'vercel' ? 'Vercel · ' + (lastDeploy.projectName || _activeSlug) : 'Railway · ' + (lastDeploy.projectName || _activeSlug)) : 'No deploys recorded';
    var deploySub = 'No deploys recorded';
    if (lastDeploy) {
      var deployTime = _relTime(lastDeploy.ts) || 'recently';
      deploySub = 'status: ' + lastDeploy.status + ' · deployed ' + deployTime;
    }

    var dotBg = (lastDeploy && lastDeploy.status === 'success') ? 'var(--ob-green,#3A8758)' : (lastDeploy && lastDeploy.status === 'failed') ? 'var(--ob-red,#B23A3A)' : 'var(--ob-text-dim,#B5A788)';
    var dotShadow = (lastDeploy && lastDeploy.status === 'success') ? 'rgba(58,135,88,0.13)' : (lastDeploy && lastDeploy.status === 'failed') ? 'rgba(178,58,58,0.10)' : 'rgba(0,0,0,0.05)';

    var deployCard = '<div style="margin:10px 12px 0;padding:14px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);box-shadow:var(--ob-shadow-card)">' +
      '<div style="display:flex;align-items:center;gap:10px">' +
        _icon('rocket_launch', { size: 20, color: 'var(--ob-amber,#7B4F1E)' }) +
        '<div style="flex:1">' +
          '<div style="font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117)">' + _esc(deployTitle) + '</div>' +
          '<div style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:1px">' + _esc(deploySub) + '</div>' +
        '</div>' +
        '<span style="width:8px;height:8px;border-radius:999px;background:' + dotBg + ';box-shadow:0 0 0 3px ' + dotShadow + '"></span>' +
      '</div>' +
      '<button class="ob-pj-btn" style="margin-top:12px;width:100%;height:44px;border-radius:11px;background:var(--ob-amber,#7B4F1E);color:#fff;border:none;font-size:14px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:not-allowed;letter-spacing:-0.1px;box-shadow:none;opacity:0.6" type="button" disabled title="Deploy management only available on Desktop" aria-label="Deploy management only available on Desktop">' +
        _icon('rocket_launch', { size: 17, fill: 1, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Trigger deploy</button>' +
    '</div>';

    var commits = s.commits || [];
    var commitsHeader = '<div class="ob-pj-seclabel">Recent commits</div>';
    var commitsList = '';
    if (commits.length === 0) {
      commitsList = '<div style="padding:14px;font-size:12.5px;color:var(--ob-text-muted,#8A7E66);font-family:var(--ob-mono)">No commits found</div>';
    } else {
      commitsList = commits.map(function (c) {
        var cTime = _relTime(c.date) || c.date || 'some time ago';
        var subject = c.subject || c.message || '';
        var truncatedSubject = subject.length > 50 ? (subject.slice(0, 47) + '...') : subject;
        return '<div style="display:flex;align-items:center;gap:12px;padding:11px 14px;border-bottom:1px solid var(--ob-border,#E2D7BD)">' +
          '<span style="width:48px;height:28px;border-radius:6px;background:var(--ob-bg-raised,#EDE5D2);border:1px solid var(--ob-border,#E2D7BD);display:grid;place-items:center;flex-shrink:0;font-family:var(--ob-mono);font-size:10.5px;font-weight:700;color:var(--ob-amber,#7B4F1E)">' +
            _esc(c.shortHash || (c.hash || '').slice(0, 7)) + '</span>' +
          '<div style="flex:1;min-width:0">' +
            '<div style="font-size:13px;color:var(--ob-text-hi,#2A2117);font-weight:500;letter-spacing:-0.1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + _esc(truncatedSubject) + '</div>' +
            '<div style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:1px">' +
              _esc(c.author || '') + ' · ' + _esc(cTime) +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    return '<div style="flex:1;overflow:auto;background:var(--ob-bg,#F5F0E8)">' +
      subHeader +
      statusCard +
      deployCard +
      commitsHeader +
      commitsList +
      '<div style="height:12px"></div>' +
    '</div>';
  }

  // Git pull/push — POST /git/:slug/{pull|push}. Spinner on the button while in
  // flight; on failure the error surfaces inline in the status card (opErr) and
  // is never swallowed. On success the status card reloads.
  function _gitOp(slug, btnEl, kind) {
    var s = _surf.git;
    if (s.opBusy) return;
    s.opBusy = true; s.opErr = '';
    if (btnEl) {
      btnEl.setAttribute('disabled', 'disabled');
      btnEl.innerHTML = '<span class="ob-pj-spin"></span>' + (kind === 'pull' ? 'Pulling…' : 'Pushing…');
    }
    _postJson('/git/' + encodeURIComponent(slug) + '/' + kind, {})
      .then(function () {
        s.opBusy = false;
        _toast(kind === 'pull' ? 'Pulled latest' : 'Pushed to remote', 'success', slug);
        _loadGit(slug, true);
      })
      .catch(function (e) {
        s.opBusy = false;
        s.opErr = (kind === 'pull' ? 'Pull failed — ' : 'Push failed — ') + ((e && e.message) || 'error');
        if (_activeSection === 'git') _rerenderDetailInPlace();
      });
  }

  // ── BUILDS sub-view logic ────────────────────────────────────────────
  var _sseEventSource = null;
  var _sseRetryTimer = null;

  function _cleanupSSE() {
    if (_sseEventSource) {
      try { _sseEventSource.close(); } catch(e) {}
      _sseEventSource = null;
    }
    if (_sseRetryTimer) {
      clearTimeout(_sseRetryTimer);
      _sseRetryTimer = null;
    }
    var s = _surf.builds;
    s.activeBuildId = null;
    s.connectionState = 'closed';
  }

  function _connectSSE(slug, buildId) {
    if (_sseEventSource) {
      try { _sseEventSource.close(); } catch(e) {}
      _sseEventSource = null;
    }
    if (_sseRetryTimer) {
      clearTimeout(_sseRetryTimer);
      _sseRetryTimer = null;
    }

    var s = _surf.builds;
    s.activeBuildId = buildId;
    s.connectionState = 'connecting';
    _rerenderDetailInPlace();

    var url = '/api/projects/' + encodeURIComponent(slug) + '/mobile-build/' + encodeURIComponent(buildId) + '/stream';
    var es = new g.EventSource(url);
    _sseEventSource = es;

    es.onopen = function () {
      s.connectionState = 'connected';
      _rerenderDetailInPlace();
    };

    es.onerror = function (e) {
      if (s.connectionState === 'connecting') {
        s.connectionState = 'failed-init';
        _toast('Build process initiated but log connection failed', 'warning', slug);
        _rerenderDetailInPlace();
        return;
      }
      if (es.readyState === 2) {
        s.connectionState = 'closed';
        _rerenderDetailInPlace();
        return;
      }
      s.connectionState = 'retrying';
      _rerenderDetailInPlace();

      if (_sseRetryTimer) clearTimeout(_sseRetryTimer);
      _sseRetryTimer = setTimeout(function () {
        _connectSSE(slug, buildId);
      }, 3000);
    };

    es.onmessage = function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch(err) { return; }
      if (!data) return;

      if (data.type === 'stdout' || data.type === 'stderr' || data.type === 'upload-stdout' || data.type === 'upload-stderr') {
        var line = data.line || '';
        s.logLines.push(line);
        _appendLogLine(line);
      } else if (data.type === 'error') {
        var errMsg = data.message || 'Error occurred';
        s.logLines.push('[ERROR] ' + errMsg);
        _appendLogLine('[ERROR] ' + errMsg);
      } else if (data.type === 'build-warning') {
        var warnMsg = data.message || 'Warning';
        s.logLines.push('[WARNING] ' + warnMsg);
        _appendLogLine('[WARNING] ' + warnMsg);
      } else if (data.type === 'complete') {
        es.close();
        s.connectionState = 'closed';
        s.activeBuildId = null;
        _toast('Build completed successfully!', 'success', slug);
        _loadBuilds(slug, true);
      } else if (data.type === 'fail') {
        es.close();
        s.connectionState = 'closed';
        s.activeBuildId = null;
        _toast('Build failed.', 'error', slug);
        _loadBuilds(slug, true);
      }
    };
  }

  function _appendLogLine(line) {
    var codeEl = document.getElementById('ob-build-log-code');
    if (!codeEl) return;
    var pre = document.createElement('div');
    pre.textContent = line;
    codeEl.appendChild(pre);

    var s = _surf.builds;
    if (s.isAutoScroll) {
      var container = document.getElementById('ob-build-log-container');
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    }
  }

  function _loadBuilds(slug, force) {
    var s = _surf.builds;
    if (s.slug === slug && s.state === 'loading') return;
    if (s.slug === slug && s.state === 'ready' && !force) return;
    s.slug = slug; s.state = 'loading'; s.err = '';
    _rerenderDetailInPlace();
    // #7524 — Dispatch-owned history includes provenance-tagged legacy rows.
    _getJson('/release/builds/' + encodeURIComponent(slug) + '/history').then(function (res) {
      if (s.slug !== slug) return;
      var arr = Array.isArray(res) ? res : (res && Array.isArray(res.builds) ? res.builds : []);
      s.builds = arr.filter(function (build) {
        var target = String(build && build.target || '');
        return target.startsWith('ios') || target.startsWith('android');
      });
      s.state = 'ready';

      var runningBuild = s.builds.find(function (b) { return b && !b.ended_at; });
      if (runningBuild && !s.activeBuildId) {
        s.logLines = ['[SYSTEM] Re-attaching to active build #' + runningBuild.id + '...'];
        _connectSSE(slug, runningBuild.id);
      }
    }).catch(function (e) {
      if (s.slug !== slug) return;
      s.state = 'error';
      if (e && (e.status === 401 || e.status === 404)) {
        s.err = e.status === 401 ? 'Permission Denied' : 'Resource not found';
      } else {
        s.err = (e && e.message) || 'Network error';
      }
    }).then(function () {
      if (_activeSection === 'builds') _rerenderDetailInPlace();
    });
  }

  function _buildLogViewHtml() {
    var s = _surf.builds;
    var banner = '';
    if (s.connectionState === 'retrying') {
      banner = '<div style="background:var(--ob-red-dim,rgba(178,58,58,0.10));border:1px solid rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A);padding:8px 12px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px">' +
        _icon('sync_problem', { size: 14 }) + 'Connection lost, retrying...</div>';
    } else if (s.connectionState === 'connecting') {
      banner = '<div style="background:var(--ob-amber-dim,rgba(123,79,30,0.10));border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));color:var(--ob-amber-hi,#9C6428);padding:8px 12px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px">' +
        '<span class="ob-pj-spin" style="width:12px;height:12px;border-width:2px"></span>Connecting to build stream...</div>';
    } else if (s.connectionState === 'failed-init') {
      banner = '<div style="background:var(--ob-red-dim,rgba(178,58,58,0.10));border:1px solid rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A);padding:8px 12px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px">' +
        _icon('warning', { size: 14 }) + 'Build process initiated but log connection failed</div>';
    }

    var logLinesHtml = s.logLines.map(function (line) {
      return '<div>' + _esc(line) + '</div>';
    }).join('');

    var scrollLabel = s.isAutoScroll ? 'Pause Auto-scroll' : 'Resume Auto-scroll';
    var scrollIcon = s.isAutoScroll ? 'pause' : 'play_arrow';

    return '<div style="display:flex;flex-direction:column;height:100%">' +
      banner +
      '<div style="flex:1;overflow:auto;background:#1B1C19;padding:12px 14px;display:flex;flex-direction:column" id="ob-build-log-container">' +
        '<code style="font-family:var(--ob-mono,\'Geist Mono\',monospace);font-size:11.5px;line-height:1.55;color:#E2D7BD" id="ob-build-log-code">' +
          logLinesHtml +
        '</code>' +
      '</div>' +
      '<div style="padding:10px 14px;background:var(--ob-bg-raised,#EDE5D2);border-top:1px solid var(--ob-border,#E2D7BD);display:flex;gap:8px">' +
        '<button class="ob-pj-btn ob-pj-btn-ghost" style="flex:1;height:40px;border-radius:10px;font-size:12.5px;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer" type="button" data-ob-pj-build-scroll="1">' +
          _icon(scrollIcon, { size: 15 }) + scrollLabel + '</button>' +
      '</div>' +
    '</div>';
  }

  function _buildsBodyHtml() {
    var s = _surf.builds;
    if (s.slug !== _activeSlug || s.state === 'idle' || s.state === 'loading') {
      return _spinnerBlock('Loading builds…');
    }
    if (s.state === 'error') {
      return _errorBlock(s.err || 'Couldn’t load builds', 'data-ob-pj-retry="builds"');
    }
    if (s.activeBuildId) {
      return _buildLogViewHtml();
    }

    var buildsList = s.builds || [];

    var lastIos = buildsList.find(function (b) { return b && b.target && b.target.startsWith('ios'); });
    var lastAndroid = buildsList.find(function (b) { return b && b.target && b.target.startsWith('android'); });

    var iosCardSub = 'No uploaded builds';
    var iosLive = '';
    if (lastIos) {
      var iosTime = _relTime(lastIos.ended_at || lastIos.started_at) || 'recently';
      iosCardSub = 'build #' + lastIos.id + ' · uploaded ' + iosTime;
      if (lastIos.exit_code === 0) {
        iosLive = '<span style="display:inline-flex;align-items:center;gap:4px;color:var(--ob-green,#3A8758);font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px">' +
          _icon('check_circle', { size: 12, color: 'var(--ob-green,#3A8758)', fill: 1 }) + 'Live</span>';
      }
    }
    var androidCardSub = 'No uploaded builds';
    var androidLive = '';
    if (lastAndroid) {
      var androidTime = _relTime(lastAndroid.ended_at || lastAndroid.started_at) || 'recently';
      androidCardSub = 'build #' + lastAndroid.id + ' · uploaded ' + androidTime;
      if (lastAndroid.exit_code === 0) {
        androidLive = '<span style="display:inline-flex;align-items:center;gap:4px;color:var(--ob-green,#3A8758);font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.6px">' +
          _icon('check_circle', { size: 12, color: 'var(--ob-green,#3A8758)', fill: 1 }) + 'Live</span>';
      }
    }

    var iosCard = '<div style="margin:12px 12px 0;padding:14px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);box-shadow:var(--ob-shadow-card)">' +
      '<div style="display:flex;align-items:center;gap:10px">' +
        '<span style="width:32px;height:32px;border-radius:8px;background:var(--ob-bg-raised,#EDE5D2);display:grid;place-items:center">' +
          _icon('apple', { size: 19 }) + '</span>' +
        '<div style="flex:1">' +
          '<div style="font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px">iOS · TestFlight</div>' +
          '<div style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:2px">' + _esc(iosCardSub) + '</div>' +
        '</div>' +
        iosLive +
      '</div>' +
    '</div>';

    var androidCard = '<div style="margin:12px 12px 0;padding:14px;background:var(--ob-surface,#fff);border-radius:14px;border:1px solid var(--ob-border,#E2D7BD);box-shadow:var(--ob-shadow-card)">' +
      '<div style="display:flex;align-items:center;gap:10px">' +
        '<span style="width:32px;height:32px;border-radius:8px;background:var(--ob-bg-raised,#EDE5D2);display:grid;place-items:center">' +
          _icon('android', { size: 19 }) + '</span>' +
        '<div style="flex:1">' +
          '<div style="font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px">Android · Play Internal</div>' +
          '<div style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66);margin-top:2px">' + _esc(androidCardSub) + '</div>' +
        '</div>' +
        androidLive +
      '</div>' +
    '</div>';

    var runsHeader = '<div class="ob-pj-seclabel">Recent runs</div>';
    var runsList = '';
    if (buildsList.length === 0) {
      runsList = '<div style="padding:14px;font-size:12.5px;color:var(--ob-text-muted,#8A7E66);font-family:var(--ob-mono)">No builds run yet</div>';
    } else {
      runsList = buildsList.map(function (b) {
        var plat = b.target.startsWith('ios') ? 'apple' : 'android';
        var bTime = _relTime(b.ended_at || b.started_at) || 'some time ago';
        var statusClass = 'pending';
        var statusLabel = 'Running';
        if (b.ended_at) {
          statusClass = b.exit_code === 0 ? 'completed' : 'failed';
          statusLabel = b.exit_code === 0 ? 'Completed' : 'Failed';
        }
        var statusPill = '<span class="ob-pj-pillst k-' + statusClass + '">' +
          (statusClass === 'pending' ? '<span class="ob-pj-pillst-dot"></span>' : statusClass === 'completed' ? '' : _icon('close', { size: 11, color: 'var(--ob-red,#B23A3A)' })) +
          statusLabel + '</span>';

        var dur = '—';
        if (b.duration_ms) {
          var sec = Math.floor(b.duration_ms / 1000);
          var m = Math.floor(sec / 60);
          sec = sec % 60;
          dur = m > 0 ? (m + 'm ' + sec + 's') : (sec + 's');
        }

        return '<div style="display:flex;align-items:center;gap:10px;padding:11px 14px;border-bottom:1px solid var(--ob-border,#E2D7BD)">' +
          _icon(plat, { size: 16, color: 'var(--ob-text-muted,#8A7E66)' }) +
          '<span style="font-family:var(--ob-mono);font-size:12px;color:var(--ob-text-hi,#2A2117);font-weight:600">build #' + b.id + '</span>' +
          statusPill +
          '<span style="flex:1"></span>' +
          '<span style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)">' +
            _esc(dur) + ' · ' + _esc(bTime) +
          '</span>' +
        '</div>';
      }).join('');
    }

    var cutoverNotice = '<div style="margin:12px;padding:12px;border-radius:12px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));display:flex;gap:9px;align-items:flex-start">' +
      _icon('history', { size: 17, color: 'var(--ob-amber,#7B4F1E)' }) +
      '<div><strong style="font-size:13px;color:var(--ob-text-hi,#2A2117)">Read-only build history</strong>' +
      '<p style="margin:4px 0 0;font-size:12px;line-height:1.45;color:var(--ob-text-muted,#8A7E66)">Release actions moved to Dispatch in the current Orbit mobile app and desktop project view.</p></div></div>';

    var iosV = lastIos ? ('iOS #' + lastIos.id) : 'iOS —';
    var andV = lastAndroid ? ('Android #' + lastAndroid.id) : 'Android —';
    var subHeader = _mobileSubHeader(_activeSlug, 'Builds', iosV + ' · ' + andV, '');

    return '<div style="flex:1;overflow:auto;background:var(--ob-bg,#F5F0E8);position:relative">' +
      subHeader +
      cutoverNotice +
      iosCard +
      androidCard +
      runsHeader +
      runsList +
    '</div>';
  }

  // ── Retired ship-build modal implementation ─────────────────────────
  // Kept private until the legacy surface itself is removed. It has no DOM
  // trigger or public export, and its submit handler cannot call a write route.
  var _shipBuildState = { slug: null, version: 'patch', platforms: { ios: true, android: true }, sending: false, sheet: null };

  function _shipField(label, value, mono) {
    return '<div style="display:flex;align-items:center;gap:10px">' +
      '<span style="width:64px;font-size:11.5px;font-weight:600;color:var(--ob-text-muted,#8A7E66)">' + _esc(label) + '</span>' +
      '<div style="flex:1;padding:8px 10px;border-radius:8px;background:var(--ob-bg,#F5F0E8);border:1px solid var(--ob-border,#E2D7BD);display:flex;align-items:center;gap:6px;' +
        (mono ? 'font-family:var(--ob-mono);' : '') + 'font-size:13px;font-weight:500;color:var(--ob-text-hi,#2A2117)">' +
        _esc(value) +
        (mono
          ? '<span style="margin-left:auto;font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)">(auto)</span>'
          : _icon('expand_more', { size: 15, color: 'var(--ob-text-muted,#8A7E66)', style: 'margin-left:auto' })) +
      '</div>' +
    '</div>';
  }

  function _shipVerOpt(key, label, tag) {
    var sel = _shipBuildState.version === key;
    return '<div data-ob-pj-ver="' + key + '" style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:10px;cursor:pointer;background:' +
      (sel ? 'var(--ob-amber-dim,rgba(123,79,30,0.10))' : 'var(--ob-bg,#F5F0E8)') + ';border:1px solid ' +
      (sel ? 'var(--ob-amber-line,rgba(123,79,30,0.25))' : 'var(--ob-border,#E2D7BD)') + '">' +
      '<span style="width:18px;height:18px;border-radius:999px;border:2px solid ' + (sel ? 'var(--ob-amber,#7B4F1E)' : 'var(--ob-border-hi,#C9BB9D)') + ';display:grid;place-items:center;flex-shrink:0">' +
        (sel ? '<span style="width:8px;height:8px;border-radius:999px;background:var(--ob-amber,#7B4F1E)"></span>' : '') +
      '</span>' +
      '<span style="font-family:var(--ob-mono);font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.1px">' + _esc(label) + '</span>' +
      '<span style="font-size:11px;font-weight:600;color:var(--ob-text-muted,#8A7E66)">(' + _esc(tag) + ')</span>' +
    '</div>';
  }

  function _shipPlatRow(key, label, sub) {
    var sel = !!_shipBuildState.platforms[key];
    var isIos = key === 'ios';
    return '<div data-ob-pj-plat-row="' + key + '" style="padding:10px 12px;border-radius:12px;margin-bottom:8px;background:' +
      (sel ? 'var(--ob-surface,#fff)' : 'var(--ob-bg,#F5F0E8)') + ';border:1px solid ' +
      (sel ? 'var(--ob-amber-line,rgba(123,79,30,0.25))' : 'var(--ob-border,#E2D7BD)') + '">' +
      '<div style="display:flex;align-items:center;gap:10px">' +
        '<span data-ob-pj-plat="' + key + '" style="width:22px;height:22px;border-radius:6px;cursor:pointer;display:grid;place-items:center;flex-shrink:0;background:' +
          (sel ? 'var(--ob-amber,#7B4F1E)' : 'transparent') + ';border:' + (sel ? 'none' : '2px solid var(--ob-border-hi,#C9BB9D)') + '">' +
          (sel ? _icon('check', { size: 14, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), weight: 700 }) : '') +
        '</span>' +
        _icon(isIos ? 'apple' : 'android', { size: 17, color: 'var(--ob-text-hi,#2A2117)' }) +
        '<span style="font-size:14px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.2px">' + _esc(label) + '</span>' +
        '<span style="margin-left:auto;font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)">' + _esc(sub) + '</span>' +
      '</div>' +
      (sel
        ? '<div style="margin-top:10px;display:flex;flex-direction:column;gap:8px">' +
            _shipField('Track', isIos ? 'TestFlight · external' : 'Internal Testing', false) +
            _shipField('Build #', 'auto', true) +
          '</div>'
        : '') +
    '</div>';
  }

  function _shipBuildContentHtml() {
    var verCard = '<div style="padding:12px;border-radius:14px;background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);margin-bottom:10px">' +
      '<div style="font-size:10.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);letter-spacing:1.2px;text-transform:uppercase;margin-bottom:8px">Version</div>' +
      '<div style="display:flex;flex-direction:column;gap:6px">' +
        _shipVerOpt('patch', 'Patch', 'x.y.Z') +
        _shipVerOpt('minor', 'Minor', 'x.Y.0') +
        _shipVerOpt('major', 'Major', 'X.0.0') +
        '<div data-ob-pj-ver="custom" style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:10px;cursor:pointer;background:' +
          (_shipBuildState.version === 'custom' ? 'var(--ob-amber-dim,rgba(123,79,30,0.10))' : 'var(--ob-bg,#F5F0E8)') + ';border:1px solid ' +
          (_shipBuildState.version === 'custom' ? 'var(--ob-amber-line,rgba(123,79,30,0.25))' : 'var(--ob-border,#E2D7BD)') + '">' +
          '<span style="width:18px;height:18px;border-radius:999px;border:2px solid ' + (_shipBuildState.version === 'custom' ? 'var(--ob-amber,#7B4F1E)' : 'var(--ob-border-hi,#C9BB9D)') + ';display:grid;place-items:center;flex-shrink:0">' +
            (_shipBuildState.version === 'custom' ? '<span style="width:8px;height:8px;border-radius:999px;background:var(--ob-amber,#7B4F1E)"></span>' : '') + '</span>' +
          '<span style="font-size:13px;font-weight:600;color:var(--ob-text,#4A3F30)">Custom</span>' +
          '<input type="text" data-ob-pj-ver-custom="1" placeholder="x.y.z" style="flex:1;min-width:0;font-family:var(--ob-mono);font-size:12px;color:var(--ob-text-hi,#2A2117);background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);border-radius:7px;padding:6px 10px;outline:none" />' +
        '</div>' +
      '</div>' +
    '</div>';

    var platCard = '<div style="padding:12px;border-radius:14px;background:var(--ob-surface,#fff);border:1px solid var(--ob-border,#E2D7BD);margin-bottom:10px">' +
      '<div style="font-size:10.5px;font-weight:700;color:var(--ob-text-muted,#8A7E66);letter-spacing:1.2px;text-transform:uppercase;margin-bottom:8px">Platform</div>' +
      _shipPlatRow('ios', 'iOS', 'macOS host') +
      _shipPlatRow('android', 'Android', 'any host') +
    '</div>';

    var callout = '<div style="padding:10px 12px;border-radius:12px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));border:1px solid var(--ob-amber-line,rgba(123,79,30,0.25));display:flex;align-items:center;gap:8px;margin-bottom:12px">' +
      _icon('info', { size: 14, fill: 1, color: 'var(--ob-amber,#7B4F1E)' }) +
      '<span style="font-size:12px;color:var(--ob-amber-hi,#9C6428);font-weight:500;line-height:1.4">Selected platforms build, sign, and upload sequentially. Estimated ~14 minutes.</span>' +
    '</div>';

    var err = '<div data-ob-pj-shipbuild-err="1" style="display:none;margin-bottom:12px;padding:10px 12px;border-radius:12px;background:var(--ob-red-dim,rgba(178,58,58,0.10));border:1px solid rgba(178,58,58,0.30);color:var(--ob-red,#B23A3A);font-size:12.5px;line-height:1.45"></div>';

    var cta = '<button type="button" data-ob-pj-shipbuild-go="1" style="width:100%;height:52px;border-radius:13px;background:var(--ob-green,#3A8758);color:#fff;border:none;font-size:15.5px;font-weight:700;letter-spacing:-0.1px;display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18),0 10px 22px -10px rgba(58,135,88,0.6)">' +
      _icon('rocket_launch', { size: 18, fill: 1, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Build &amp; Ship</button>';

    return verCard + platCard + callout + err + cta;
  }

  function _rerenderShipBuild() {
    var sheet = _shipBuildState.sheet;
    if (!sheet || !sheet.el) return;
    var body = sheet.el.querySelector('.ob-pj-sheet2-body');
    if (body) body.innerHTML = _shipBuildContentHtml();
  }

  function _openShipBuildModal(slug) {
    var canBuild = false;
    try {
      if (g.App && g.App.user && typeof g.App.user.can === 'function') canBuild = !!g.App.user.can('build');
    } catch (_e) { canBuild = false; }
    if (!canBuild) { _toast('Permission Denied', 'error', slug); return; }

    _shipBuildState = { slug: slug, version: 'patch', platforms: { ios: true, android: true }, sending: false, sheet: null };
    var titleHtml =
      '<div style="display:flex;align-items:center;gap:10px;min-width:0">' +
        '<span style="width:30px;height:30px;border-radius:8px;background:var(--ob-amber-dim,rgba(123,79,30,0.10));display:grid;place-items:center;flex-shrink:0">' +
          _icon('rocket_launch', { size: 17, fill: 1, color: 'var(--ob-amber,#7B4F1E)' }) + '</span>' +
        '<div style="display:flex;flex-direction:column;min-width:0">' +
          '<span style="font-size:17px;font-weight:700;color:var(--ob-text-hi,#2A2117);letter-spacing:-0.3px">Ship ' + _esc(_projName(slug)) + '</span>' +
          '<span style="font-family:var(--ob-mono);font-size:10.5px;color:var(--ob-text-muted,#8A7E66)">Fastlane · select version &amp; platforms</span>' +
        '</div>' +
      '</div>';
    var sheet = _mobileBottomSheet(titleHtml, _shipBuildContentHtml(), null);
    _shipBuildState.sheet = sheet;
    if (sheet.el) sheet.el.addEventListener('click', _onShipBuildClick);
  }

  function _onShipBuildClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-ob-pj-ver-custom]')) return; // don't hijack typing
    var ver = t.closest('[data-ob-pj-ver]');
    if (ver) {
      _shipBuildState.version = ver.getAttribute('data-ob-pj-ver');
      _rerenderShipBuild();
      return;
    }
    var plat = t.closest('[data-ob-pj-plat]');
    if (plat) {
      var key = plat.getAttribute('data-ob-pj-plat');
      _shipBuildState.platforms[key] = !_shipBuildState.platforms[key];
      _rerenderShipBuild();
      return;
    }
    if (t.closest('[data-ob-pj-shipbuild-go]')) {
      e.preventDefault();
      _doShipBuild();
      return;
    }
  }

  function _doShipBuild() {
    var st = _shipBuildState;
    var sheet = st.sheet;
    var errEl = (sheet && sheet.el) ? sheet.el.querySelector('[data-ob-pj-shipbuild-err]') : null;
    if (errEl) {
      errEl.textContent = 'Release actions moved to Dispatch.';
      errEl.style.display = '';
    }
  }

  // ── SHIP modal (bottom sheet) ────────────────────────────────────────
  var _shipState = { slug: null, complexity: 'low', sending: false };

  function _shipSheetHtml(slug) {
    var name = _projName(slug);
    var cx = ['low', 'medium', 'high'];
    var pills = cx.map(function (c) {
      var on = c === _shipState.complexity;
      var label = c.charAt(0).toUpperCase() + c.slice(1);
      return '<button class="ob-pj-cxpill' + (on ? ' is-active' : '') + '" type="button" data-ob-pj-cx="' + c + '">' + label + '</button>';
    }).join('');
    return '<div class="ob-pj-sheet" role="dialog" aria-modal="true" data-ob-pj-ship-sheet="1">' +
      '<div class="ob-pj-sheet-grab"><span></span></div>' +
      '<div class="ob-pj-sheet-head">' +
        '<span class="ob-pj-sheet-disc">' + _icon('bolt', { size: 17, fill: 1, color: 'var(--ob-amber,#7B4F1E)' }) + '</span>' +
        '<div style="display:flex;flex-direction:column">' +
          '<span class="ob-pj-sheet-t">Queue a prompt</span>' +
          '<span class="ob-pj-sheet-s">' + _esc(name) + '</span>' +
        '</div>' +
        '<button class="ob-pj-sheet-x" type="button" data-ob-pj-ship-close="1" aria-label="Close">' +
          _icon('close', { size: 18, color: 'var(--ob-text,#4A3F30)' }) + '</button>' +
      '</div>' +
      '<div class="ob-pj-sheet-body">' +
        '<textarea class="ob-pj-ta" data-ob-pj-ship-ta="1" placeholder="Describe what to build…"></textarea>' +
        '<div class="ob-pj-cxlabel">Complexity</div>' +
        '<div class="ob-pj-cx" data-ob-pj-cx-row="1">' + pills + '</div>' +
        '<div class="ob-pj-ship-err" data-ob-pj-ship-err="1" style="display:none"></div>' +
        '<button class="ob-pj-ship-go" type="button" data-ob-pj-ship-go="1">' +
          _icon('bolt', { size: 17, fill: 1, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') }) + 'Queue prompt →</button>' +
      '</div>' +
    '</div>';
  }

  function _openShipModal(slug) {
    if (_shipOpen) return;
    var root = _shellRoot();
    if (!root) return;
    _shipState.slug = slug; _shipState.complexity = 'low'; _shipState.sending = false;
    _shipOpen = true;
    var scrim = document.createElement('div');
    scrim.className = 'ob-pj-scrim';
    scrim.setAttribute('data-ob-pj-ship-scrim', '1');
    scrim.innerHTML = _shipSheetHtml(slug);
    scrim.addEventListener('click', _onShipClick);
    root.appendChild(scrim);
  }

  function _closeShipModal() {
    _shipOpen = false;
    var scrim = document.querySelector('[data-ob-pj-ship-scrim]');
    if (scrim && scrim.parentNode) scrim.parentNode.removeChild(scrim);
  }

  function _shipTextarea() {
    var scrim = document.querySelector('[data-ob-pj-ship-scrim]');
    return scrim ? scrim.querySelector('[data-ob-pj-ship-ta]') : null;
  }

  function _onShipClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var scrim = document.querySelector('[data-ob-pj-ship-scrim]');

    // Complexity pill.
    var cx = t.closest('[data-ob-pj-cx]');
    if (cx) {
      _shipState.complexity = cx.getAttribute('data-ob-pj-cx') || 'low';
      if (scrim) {
        var row = scrim.querySelector('[data-ob-pj-cx-row]');
        if (row) {
          var pills = row.querySelectorAll('[data-ob-pj-cx]');
          for (var i = 0; i < pills.length; i++) {
            pills[i].classList.toggle('is-active', pills[i] === cx);
          }
        }
      }
      return;
    }

    // Close (×) — confirm only when there's unsent content.
    if (t.closest('[data-ob-pj-ship-close]')) {
      e.preventDefault();
      var ta = _shipTextarea();
      if (ta && String(ta.value || '').trim()) {
        _confirmDialog({
          title: 'Discard this prompt?',
          body: 'You’ve written a prompt but haven’t queued it. Close anyway?',
          keep: 'Keep editing', confirm: 'Discard',
          onConfirm: function () { _closeShipModal(); }
        });
      } else {
        _closeShipModal();
      }
      return;
    }

    // Scrim tap (outside the sheet) dismisses — same discard guard.
    if (t === scrim) {
      e.preventDefault();
      var ta2 = _shipTextarea();
      if (ta2 && String(ta2.value || '').trim()) {
        _confirmDialog({
          title: 'Discard this prompt?',
          body: 'You’ve written a prompt but haven’t queued it. Close anyway?',
          keep: 'Keep editing', confirm: 'Discard',
          onConfirm: function () { _closeShipModal(); }
        });
      } else {
        _closeShipModal();
      }
      return;
    }

    // Queue.
    if (t.closest('[data-ob-pj-ship-go]')) {
      e.preventDefault();
      _doShip();
      return;
    }
  }

  function _doShip() {
    if (_shipState.sending) return;
    var ta = _shipTextarea();
    var content = ta ? String(ta.value || '') : '';
    var scrim = document.querySelector('[data-ob-pj-ship-scrim]');
    var errEl = scrim ? scrim.querySelector('[data-ob-pj-ship-err]') : null;
    var goEl = scrim ? scrim.querySelector('[data-ob-pj-ship-go]') : null;
    if (!content.trim()) {
      if (errEl) { errEl.textContent = 'Describe what to build first.'; errEl.style.display = ''; }
      return;
    }
    _shipState.sending = true;
    if (goEl) { goEl.setAttribute('disabled', 'disabled'); }
    if (errEl) { errEl.style.display = 'none'; }
    var slug = _shipState.slug;
    _submitShip(slug, content, _shipState.complexity).then(function (res) {
      _shipState.sending = false;
      if (goEl) goEl.removeAttribute('disabled');
      if (res.ok) {
        _closeShipModal();
        // Switch to (and refresh) the Queue sub-view for this project.
        if (_activeSlug === slug) {
          _activeSection = 'queue';
          _loadQueue(slug, true);
          _rerenderDetailInPlace();
        }
        _toast('Prompt queued ✓', 'success', slug);
      } else {
        if (errEl) { errEl.textContent = res.error || 'Couldn’t queue the prompt.'; errEl.style.display = ''; }
      }
    });
  }

  // Pure submit — returns { ok, error?, data? }. POSTs to the canonical
  // enqueue endpoint (server normalizes the complexity tag into the content).
  function _submitShip(slug, content, complexity) {
    var c = String(content || '').trim();
    if (!c) return Promise.resolve({ ok: false, error: 'Describe what to build first.' });
    return _postJson('/prompt/' + encodeURIComponent(slug), { content: c, complexity: complexity || 'low' })
      .then(function (r) {
        if (r && r.success === false) return { ok: false, error: r.error || 'Queue failed' };
        return { ok: true, data: r };
      })
      .catch(function (e) { return { ok: false, error: (e && e.message) || 'Network error' }; });
  }

  // ── confirm dialog (generic) ─────────────────────────────────────────
  function _confirmDialog(opts) {
    if (_confirmOpen) return;
    var root = _shellRoot();
    if (!root) return;
    _confirmOpen = true;
    var scrim = document.createElement('div');
    scrim.className = 'ob-pj-scrim';
    scrim.setAttribute('data-ob-pj-confirm', '1');
    scrim.setAttribute('role', 'dialog');
    scrim.setAttribute('aria-modal', 'true');
    scrim.innerHTML =
      '<div class="ob-pj-dialog">' +
        '<div class="ob-pj-dialog-t">' + _esc(opts.title || 'Are you sure?') + '</div>' +
        '<div class="ob-pj-dialog-b">' + _esc(opts.body || '') + '</div>' +
        '<div class="ob-pj-dialog-acts">' +
          '<button type="button" class="ob-pj-dialog-cancel" data-ob-dlg="keep">' + _esc(opts.keep || 'Cancel') + '</button>' +
          '<button type="button" class="ob-pj-dialog-confirm" data-ob-dlg="confirm">' + _esc(opts.confirm || 'Confirm') + '</button>' +
        '</div>' +
      '</div>';
    function close() {
      _confirmOpen = false;
      if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
    }
    scrim.addEventListener('click', function (e) {
      if (e.target === scrim) { close(); return; }
      var act = e.target.closest && e.target.closest('[data-ob-dlg]');
      if (!act) return;
      if (act.getAttribute('data-ob-dlg') === 'confirm') {
        close();
        if (typeof opts.onConfirm === 'function') { try { opts.onConfirm(); } catch (_e) { /* noop */ } }
      } else {
        close();
      }
    });
    root.appendChild(scrim);
  }

  // ── content wiring (delegated; list + detail share #ob-content) ──────
  function _wireContent(content) {
    if (content._obPjWired) return;
    content._obPjWired = true;

    content.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      // Retry buttons.
      var retry = t.closest('[data-ob-pj-retry]');
      if (retry && content.contains(retry)) {
        e.preventDefault();
        var which = retry.getAttribute('data-ob-pj-retry');
        if (which === 'projects') _loadProjects(true);
        else if (which === 'queue') _loadQueue(_activeSlug, true);
        else if (which === 'completions') _loadCompletions(_activeSlug, true);
        else if (which === 'docs') _loadDocs(_activeSlug, true);
        return;
      }

      // Section pills.
      var pill = t.closest('[data-ob-pj-pill]');
      if (pill && content.contains(pill)) {
        e.preventDefault();
        _setSection(pill.getAttribute('data-ob-pj-pill'));
        return;
      }

      // Ship FAB / empty-state CTA.
      var ship = t.closest('[data-ob-pj-ship]');
      if (ship && content.contains(ship)) {
        e.preventDefault();
        _openShipModal(_activeSlug);
        return;
      }

      // Approve / Cancel in the queue sub-view.
      var approve = t.closest('[data-ob-pj-approve]');
      if (approve && content.contains(approve)) {
        e.preventDefault();
        _approveQueue(approve.getAttribute('data-slug'), approve.getAttribute('data-id'), approve);
        return;
      }
      var cancel = t.closest('[data-ob-pj-cancel]');
      if (cancel && content.contains(cancel)) {
        e.preventDefault();
        _cancelQueue(cancel.getAttribute('data-slug'), cancel.getAttribute('data-id'));
        return;
      }

      // Completion row → detail.
      var comp = t.closest('[data-ob-pj-comp]');
      if (comp && content.contains(comp)) {
        e.preventDefault();
        _openCompletion(comp.getAttribute('data-ob-pj-comp'));
        return;
      }

      // Sub-view header back → return to the project home (Queue) section.
      var subBack = t.closest('[data-ob-pj-subback]');
      if (subBack && content.contains(subBack)) {
        e.preventDefault();
        _setSection('queue');
        return;
      }

      // Git Pull / Push.
      var gitPull = t.closest('[data-ob-pj-git-pull]');
      if (gitPull && content.contains(gitPull)) {
        e.preventDefault();
        _gitOp(_activeSlug, gitPull, 'pull');
        return;
      }
      var gitPush = t.closest('[data-ob-pj-git-push]');
      if (gitPush && content.contains(gitPush)) {
        e.preventDefault();
        _gitOp(_activeSlug, gitPush, 'push');
        return;
      }

      // Build Scroll Toggle
      var buildScroll = t.closest('[data-ob-pj-build-scroll]');
      if (buildScroll && content.contains(buildScroll)) {
        e.preventDefault();
        var s = _surf.builds;
        s.isAutoScroll = !s.isAutoScroll;
        _rerenderDetailInPlace();
        if (s.isAutoScroll) {
          var container = document.getElementById('ob-build-log-container');
          if (container) container.scrollTop = container.scrollHeight;
        }
        return;
      }

      // Project row → detail.
      var row = t.closest('[data-ob-pj-proj]');
      if (row && content.contains(row)) {
        e.preventDefault();
        _openProject(row.getAttribute('data-ob-pj-proj'));
        return;
      }
    });

    // Pull-to-refresh over the projects list (top of scroll only).
    content.addEventListener('touchstart', function (e) {
      if (!_onProjectsTab() || !_listPresent() || _refreshing) return;
      if (content.scrollTop > 0) return;
      if (!e.touches || e.touches.length !== 1) return;
      _pulling = true;
      _pullStartY = e.touches[0].clientY;
      var body = content.querySelector('.ob-pj-body');
      if (body) body.classList.remove('ob-pj-snap');
    }, { passive: true });

    content.addEventListener('touchmove', function (e) {
      if (!_pulling) return;
      var body = content.querySelector('.ob-pj-body');
      if (!body) { _pulling = false; return; }
      var dy = e.touches[0].clientY - _pullStartY;
      if (dy <= 0) { body.style.transform = ''; return; }
      var pull = Math.min(dy * 0.5, 90);
      if (e.cancelable) e.preventDefault();
      body.style.transform = 'translateY(' + pull + 'px)';
      var ptr = content.querySelector('[data-ob-pj-ptr]');
      if (ptr && !_refreshing) {
        ptr.innerHTML = pull >= 60
          ? (_icon('arrow_upward', { size: 11, color: 'var(--ob-amber,#7B4F1E)' }) + 'release to refresh')
          : (_icon('arrow_downward', { size: 11, color: 'var(--ob-text-dim,#B5A788)' }) + 'pull to refresh');
      }
    }, { passive: false });

    function endPull(e) {
      if (!_pulling) return;
      _pulling = false;
      var body = content.querySelector('.ob-pj-body');
      if (!body) return;
      var dy = e.changedTouches && e.changedTouches.length ? (e.changedTouches[0].clientY - _pullStartY) : 0;
      var pull = Math.min(dy * 0.5, 90);
      body.classList.add('ob-pj-snap');
      body.style.transform = '';
      if (pull >= 60) _refreshList();
    }
    content.addEventListener('touchend', endPull, { passive: true });
    content.addEventListener('touchcancel', endPull, { passive: true });
  }

  function _refreshList() {
    if (_refreshing) return;
    _refreshing = true;
    var ptr = _contentEl() ? _contentEl().querySelector('[data-ob-pj-ptr]') : null;
    if (ptr) ptr.innerHTML = '<span class="ob-pj-spin"></span>refreshing…';
    var done = function () {
      _refreshing = false;
      if (typeof g.rpPipelineForceRefresh === 'function') {
        Promise.resolve(g.rpPipelineForceRefresh()).then(function () { _rerenderListInPlace(); }).catch(function () { _rerenderListInPlace(); });
      } else {
        _rerenderListInPlace();
      }
    };
    _surf.projects.state = 'loading';
    _getJson('/projects').then(function (j) {
      var arr = (j && Array.isArray(j.projects)) ? j.projects : (Array.isArray(j) ? j : []);
      _surf.projects.data = arr; _surf.projects.state = 'ready';
    }).catch(function (e) {
      _surf.projects.state = 'error'; _surf.projects.err = (e && e.message) || 'error';
    }).then(done);
  }

  // ── live refresh tick (cheap: refresh list subtitles from the feed) ──
  function _refreshTick() {
    if (!_shellMounted() || !_onProjectsTab()) return;
    if (_pulling || _refreshing) return;
    if (_listPresent() && _surf.projects.state === 'ready') _rerenderListInPlace();
  }

  // ── boot ─────────────────────────────────────────────────────────────
  function _register() {
    var s = g.MobileShell;
    if (!s || typeof s.registerTab !== 'function') return false;
    s.registerTab(TAB_ID, { render: _renderList });
    return true;
  }

  function init() {
    _injectStyles();
    if (!_register()) {
      var tries = 0;
      var iv = setInterval(function () {
        if (_register() || ++tries > 50) clearInterval(iv);
      }, 100);
    }
    if (!_pollTimer) _pollTimer = setInterval(_refreshTick, 3000);
  }

  // ── exports (diagnostics + test hooks) ───────────────────────────────
  g._projOpenShipModal = _openShipModal;
  g.MobileProjects = {
    render: _renderList,
    refresh: _refreshList,
    openProject: _openProject,
    setSection: _setSection,
    openShipModal: _openShipModal,
    submitShip: _submitShip,
    getActiveSection: function () { return _activeSection; },
    getActiveProject: function () { return _activeSlug; },
    // __test: pure builders + cache injectors for the jsdom QA harness. Harmless
    // in production — touches only module-local state.
    __test: {
      surf: _surf,
      injectProjects: function (arr, state) { _surf.projects.data = arr || []; _surf.projects.state = state || 'ready'; },
      injectQueue: function (slug, rows, state) { _surf.queue.slug = slug; _surf.queue.data = rows || []; _surf.queue.state = state || 'ready'; },
      injectCompletions: function (slug, rows, state) { _surf.completions.slug = slug; _surf.completions.data = rows || []; _surf.completions.state = state || 'ready'; },
      injectDocs: function (slug, text, source, state) { _surf.docs.slug = slug; _surf.docs.text = text || ''; _surf.docs.source = source || ''; _surf.docs.state = state || 'ready'; },
      setActive: function (slug, section) { _activeSlug = slug; if (section) _activeSection = section; },
      listInnerHtml: _listInnerHtml,
      detailBodyHtml: _detailBodyHtml,
      pillsHtml: _pillsHtml,
      queueBodyHtml: _queueBodyHtml,
      completionsBodyHtml: _completionsBodyHtml,
      docsBodyHtml: _docsBodyHtml,
      renderCliSubView: _renderCliSubView,
      projCliCleanup: _projCliCleanup,
      shipSheetHtml: _shipSheetHtml,
      completionDetailHtml: _completionDetailHtml,
      projRowHtml: _projRowHtml,
      isShipOpen: function () { return _shipOpen; },
      injectGit: function (slug, commits, deploys, state) { _surf.git.slug = slug; _surf.git.commits = commits || []; _surf.git.deploys = deploys || []; _surf.git.state = state || 'ready'; },
      injectBuilds: function (slug, builds, state) { _surf.builds.slug = slug; _surf.builds.builds = builds || []; _surf.builds.state = state || 'ready'; },
      gitBodyHtml: _gitBodyHtml,
      buildsBodyHtml: _buildsBodyHtml,
      renderSubView: _renderSubView,
      // Shared presentation primitives retained for the QA harness.
      mobileSubHeader: _mobileSubHeader,
      mobileBottomSheet: _mobileBottomSheet,
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
