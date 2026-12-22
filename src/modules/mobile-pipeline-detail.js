// src/modules/mobile-pipeline-detail.js
// Mobile PWA v2.0 — Pipeline fullscreen prompt detail.
// Classic <script> — no import/export. Builds on the Sub-A shell
// (modules/mobile-shell.js): reuses window.CLIInput, window.PipeIcon and
// MobileShell.Icon, and on close/tab-tap drives MobileShell.switchTab().
//
// Renders a single self-contained fullscreen layer (above the shell) for one
// prompt in one of three states, matching context/design-references/
// design_handoff_mobile_pwa/mobile-pipeline.jsx precisely:
//
//   • pending  — signal block + prompt + Apollo pre-flight read;
//                action bar: [Cancel] [Approve & run]
//   • review   — Apollo review card (risk + Reconcile) + prompt;
//                action bar: [Cancel] [Reconcile]
//   • running  — slim status strip (Stop) + live terminal + CLIInput + tab bar
//
// The Cancel action (and the running Stop action — also destructive) is gated
// behind a confirmation dialog rendered over the detail. Nothing is wired to a
// backend in this prompt: Approve / Reconcile / Cancel / Stop fire optional
// opts callbacks and then close. Real queue wiring is a later sub-prompt.
//
// Open it: window.PipelineDetail.open({ state, project, id, ...overrides }).
// Declarative hook: any element with data-ob-detail="<state>" (plus optional
// data-ob-project / data-ob-id) opens the matching detail on click — the later
// Pipeline feed can stay markup-only.

(function (g) {
  'use strict';

  // ── escape helper (reuse dashboard-level esc() when present) ──────────
  function _esc(s) {
    if (typeof esc === 'function') {
      try { return esc(s); } catch { /* fall through */ }
    }
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ── Icon → HTML string (delegate to the shell's helper when available) ─
  function Icon(name, opts) {
    if (g.MobileShell && typeof g.MobileShell.Icon === 'function') {
      return g.MobileShell.Icon(name, opts);
    }
    opts = opts || {};
    const size = opts.size || 20;
    const fill = opts.fill || 0;
    const weight = opts.weight || 400;
    const color = opts.color ? `color:${opts.color};` : '';
    const extra = opts.style || '';
    return `<span class="material-symbols-rounded" style="font-size:${size}px;` +
      `font-variation-settings:'FILL' ${fill},'wght' ${weight},'GRAD' 0,'opsz' 24;` +
      `line-height:1;${color}flex-shrink:0;${extra}">${_esc(name)}</span>`;
  }

  // ── Palette → CSS custom properties (with hardcoded fallbacks) ─────────
  // Mirrors window.OB / the --ob-* table seeded under body.is-web-tunnel.
  const C = {
    bg:        'var(--ob-bg,#F5F0E8)',
    bgRaised:  'var(--ob-bg-raised,#EDE5D2)',
    surface:   'var(--ob-surface,#FFFFFF)',
    surfaceHi: 'var(--ob-surface-hi,#FBF6EA)',
    border:    'var(--ob-border,#E2D7BD)',
    textHi:    'var(--ob-text-hi,#2A2117)',
    text:      'var(--ob-text,#4A3F30)',
    textMuted: 'var(--ob-text-muted,#8A7E66)',
    textDim:   'var(--ob-text-dim,#B5A788)',
    amber:     'var(--ob-amber,#7B4F1E)',
    amberHi:   'var(--ob-amber-hi,#9C6428)',
    amberDim:  'var(--ob-amber-dim,rgba(123,79,30,0.10))',
    amberLine: 'var(--ob-amber-line,rgba(123,79,30,0.25))',
    green:     'var(--ob-green,#3A8758)',
    greenDim:  'var(--ob-green-dim,rgba(58,135,88,0.13))',
    red:       'var(--ob-red,#B23A3A)',
    redDim:    'var(--ob-red-dim,rgba(178,58,58,0.10))',
    yellow:    'var(--ob-yellow,#B58A2E)',
    yellowDim: 'var(--ob-yellow-dim,rgba(181,138,46,0.14))',
    purple:    'var(--ob-purple,#7C4A8E)',
    purpleDim: 'var(--ob-purple-dim,rgba(124,74,142,0.10))',
    mono:      "var(--ob-mono,'Geist Mono',ui-monospace,monospace)",
    sans:      "var(--ob-sans,'Geist',ui-sans-serif,system-ui,sans-serif)",
  };

  // Project dot color comes from the project's own configured color/colorIndex
  // (state.statuses via the shared window.projColor resolver), never a
  // name-keyed table.
  function projColor(p) {
    if (typeof g.projColor === 'function') {
      try { return g.projColor(p) || C.textMuted; } catch { return C.textMuted; }
    }
    return C.textMuted;
  }

  // One-time keyframe injection (live-terminal typing dots). Self-contained
  // so this module needs no dashboard.css edit.
  function _injectKeyframes() {
    if (document.getElementById('ob-pd-keyframes')) return;
    const st = document.createElement('style');
    st.id = 'ob-pd-keyframes';
    st.textContent = '@keyframes ob-dot{0%,100%{opacity:0.3}50%{opacity:1}}';
    (document.head || document.documentElement).appendChild(st);
  }

  // ── Atoms (HTML-string mirrors of the JSX components) ─────────────────
  function StatusPill(status) {
    const map = {
      pending:   { c: C.amber,  bg: C.amberDim,  ln: C.amberLine,            label: 'Pending',   dot: true,  pulse: true },
      running:   { c: C.green,  bg: C.greenDim,  ln: 'rgba(58,135,88,0.30)', label: 'Running',   dot: true,  pulse: true },
      completed: { c: C.green,  bg: C.greenDim,  ln: 'rgba(58,135,88,0.30)', label: 'Completed', dot: false },
      failed:    { c: C.red,    bg: C.redDim,    ln: 'rgba(178,58,58,0.30)', label: 'Failed',    dot: false, icon: 'close' },
      review:    { c: C.purple, bg: C.purpleDim, ln: 'rgba(124,74,142,0.30)', label: 'IN REVIEW',   dot: false, icon: 'rate_review' },
    };
    const s = map[status] || map.pending;
    const iconHtml = s.icon ? Icon(s.icon, { size: 11, color: s.c }) : '';
    const dotHtml = s.dot
      ? `<span style="width:6px;height:6px;border-radius:999px;background:${s.c};` +
        `${s.pulse ? `box-shadow:0 0 0 2.5px ${s.bg}` : ''}"></span>`
      : '';
    return `<span style="display:inline-flex;align-items:center;gap:5px;` +
      `padding:3px 8px 3px 7px;border-radius:999px;background:${s.bg};` +
      `border:1px solid ${s.ln};color:${s.c};font-size:10.5px;font-weight:600;` +
      `letter-spacing:0.2px">${iconHtml}${dotHtml}${s.label}</span>`;
  }

  function SectionLabel(text) {
    return `<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 6px">` +
      `<span style="width:5px;height:5px;border-radius:999px;background:${C.amber}"></span>` +
      `<span style="font-size:10.5px;font-weight:700;color:${C.textMuted};` +
        `text-transform:uppercase;letter-spacing:1.2px">${_esc(text)}</span>` +
    `</div>`;
  }

  function SignalBlock(items) {
    const cells = (items || []).map(it => {
      const col = it.color || C.textHi;
      return `<div style="display:flex;flex-direction:column;gap:2px">` +
        `<span style="font-size:9.5px;font-weight:700;color:${C.textMuted};` +
          `text-transform:uppercase;letter-spacing:1.1px">${_esc(it.label)}</span>` +
        `<div style="display:flex;align-items:center;gap:5px">` +
          `${Icon(it.icon, { size: 13, color: col })}` +
          `<span style="font-family:${C.mono};font-size:12px;font-weight:600;color:${col}">` +
            `${_esc(it.value)}</span>` +
        `</div>` +
      `</div>`;
    }).join('');
    return `<div style="margin:12px 14px 0;padding:10px 12px;background:${C.surface};` +
      `border-radius:12px;border:1px solid ${C.border};display:grid;` +
      `grid-template-columns:1fr 1fr;gap:8px">${cells}</div>`;
  }

  // Apollo review block — bracket-curl signature + risk pill + body
  // + Reconcile button. reviewer label drives both the header and the button,
  // so the same block serves Apollo's read and Gemini's read.
  function ReviewCard(reviewer, risk, body) {
    const tone = risk === 'high' ? C.red : C.yellow;
    return `<div style="margin:0 14px;padding:12px 14px 12px 18px;background:${C.surfaceHi};` +
      `border-radius:14px;border:1px solid ${C.border};position:relative;` +
      `box-shadow:0 1px 0 rgba(255,255,255,0.6) inset">` +
      `<div style="position:absolute;left:6px;top:8px;bottom:8px;width:4px;display:flex;` +
        `flex-direction:column;filter:drop-shadow(0 0 4px rgba(255,183,125,0.45))">` +
        `<svg width="4" height="6" viewBox="0 0 6 6"><path d="M 6 1 Q 1 1 1 6" stroke="#ffb77d" stroke-width="2" fill="none" stroke-linecap="round"/></svg>` +
        `<span style="width:2px;flex:1;background:linear-gradient(180deg,#ffb77d 0%,#b15f00 100%);margin-left:1px"></span>` +
        `<svg width="4" height="6" viewBox="0 0 6 6"><path d="M 1 0 Q 1 5 6 5" stroke="#b15f00" stroke-width="2" fill="none" stroke-linecap="round"/></svg>` +
      `</div>` +
      `<div style="display:flex;align-items:center;gap:7px;margin-bottom:8px">` +
        `<span style="width:14px;height:14px;border-radius:999px;` +
          `background:radial-gradient(circle at 32% 30%,#ffb77d 0%,#b15f00 55%,#8d4b00 100%)"></span>` +
        `<span style="font-size:11px;font-weight:700;color:#8d4b00;text-transform:uppercase;` +
          `letter-spacing:1.2px">${_esc(reviewer)}'s read</span>` +
        `<span style="flex:1"></span>` +
        `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;` +
          `border-radius:999px;background:rgba(178,58,58,0.10);border:1px solid rgba(178,58,58,0.25);` +
          `color:${tone};font-size:10px;font-weight:700;letter-spacing:0.4px;text-transform:uppercase">` +
          `${Icon('warning', { size: 10, color: tone, fill: 1 })}${_esc(risk)} risk</span>` +
      `</div>` +
      `<p style="margin:0;font-size:13.5px;line-height:1.5;color:${C.text}">${_esc(body)}</p>` +
      `<button type="button" data-pd-reconcile="1" style="margin-top:10px;display:inline-flex;` +
        `align-items:center;gap:6px;background:transparent;border:1px solid ${C.amberLine};` +
        `color:${C.amberHi};padding:7px 12px;border-radius:8px;font-size:12px;font-weight:600;` +
        `font-family:${C.sans};cursor:pointer">` +
        `${Icon('auto_fix_high', { size: 13, color: C.amberHi })}Reconcile with ${_esc(reviewer)}</button>` +
    `</div>`;
  }

  function DetailTopBar(project, id) {
    const c = projColor(project);
    return `<div class="ob-pd-topbar" style="flex-shrink:0;padding:8px 6px 10px;` +
      `padding-top:calc(8px + var(--ob-safe-top,0px));background:${C.bgRaised};` +
      `border-bottom:1px solid ${C.border};display:flex;align-items:center;gap:4px;` +
      `min-height:48px;box-sizing:border-box">` +
      `<button type="button" data-pd-back="1" aria-label="Back" style="width:40px;height:40px;` +
        `border:none;background:transparent;display:grid;place-items:center;cursor:pointer;` +
        `flex-shrink:0;-webkit-tap-highlight-color:transparent">` +
        `${Icon('arrow_back', { size: 22, color: C.amber })}</button>` +
      `<div style="display:flex;flex-direction:column;flex:1;gap:2px;min-width:0">` +
        `<div style="display:flex;align-items:center;gap:6px">` +
          `<span style="width:7px;height:7px;border-radius:999px;background:${c};flex-shrink:0"></span>` +
          `<span class="ob-pd-proj-click" style="font-size:12.5px;font-weight:600;color:${C.textHi};white-space:nowrap;` +
            `overflow:hidden;text-overflow:ellipsis;cursor:pointer;text-decoration:underline" title="Open project">${_esc(project)}</span>` +
        `</div>` +
        `<span style="font-family:${C.mono};font-size:10.5px;color:${C.textMuted}">${_esc(id)}</span>` +
      `</div>` +
      `<button type="button" data-pd-more="1" aria-label="More" style="width:40px;height:40px;` +
        `border-radius:10px;border:none;background:transparent;display:grid;place-items:center;` +
        `cursor:pointer;flex-shrink:0;-webkit-tap-highlight-color:transparent">` +
        `${Icon('more_horiz', { size: 20, color: C.textHi })}</button>` +
    `</div>`;
  }

  function ActionBar(inner) {
    return `<div style="flex-shrink:0;padding:12px 14px;` +
      `padding-bottom:calc(12px + var(--ob-safe-bottom,0px));background:rgba(245,240,232,0.92);` +
      `-webkit-backdrop-filter:blur(16px) saturate(180%);backdrop-filter:blur(16px) saturate(180%);` +
      `border-top:1px solid ${C.border};display:flex;gap:8px">${inner}</div>`;
  }

  function _bodyOpen() {
    return `<div class="ob-pd-body" style="flex:1;min-height:0;overflow-y:auto;` +
      `-webkit-overflow-scrolling:touch;background:${C.bg};padding-bottom:14px">`;
  }

  function _titleBlock(status, meta, title) {
    return `<div style="padding:16px 14px 8px">` +
      `<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">` +
        `${StatusPill(status)}` +
        `<span style="font-family:${C.mono};font-size:10.5px;color:${C.textMuted}">${_esc(meta)}</span>` +
      `</div>` +
      `<h1 style="margin:0;font-size:22px;line-height:1.2;color:${C.textHi};font-weight:700;` +
        `letter-spacing:-0.4px">${_esc(title)}</h1>` +
    `</div>`;
  }

  function _promptBox(text) {
    return `<div style="margin:0 14px;padding:12px 14px;background:${C.surface};border-radius:12px;` +
      `border:1px solid ${C.border};font-family:${C.mono};font-size:12.5px;line-height:1.55;` +
      `color:${C.text};white-space:pre-wrap">${_esc(text)}</div>`;
  }

  // ── Bottom tab bar (running state keeps it; Pipeline active) ───────────
  function _tabBar() {
    const TABS = (g.MobileShell && g.MobileShell.TABS) || [
      { id: 'pipeline', label: 'Pipeline', icon: 'PIPE' },
      { id: 'projects', label: 'Projects', icon: 'folder_open' },
      { id: 'captures', label: 'Captures', icon: 'photo_camera' },
      { id: 'cli',      label: 'CLI',      icon: 'terminal' },
      { id: 'apollo',   label: 'Apollo',   icon: 'auto_awesome', apollo: true },
    ];
    const pending = _state.opts && _state.opts.pendingCount != null ? _state.opts.pendingCount : 3;
    const buttons = TABS.map(t => {
      const on = t.id === 'pipeline';
      const accent = t.apollo ? (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)') : C.amber;
      let glyph;
      if (t.icon === 'PIPE') {
        glyph = (typeof g.PipeIcon === 'function') ? g.PipeIcon({ size: 22, on, badge: pending }) : '';
      } else {
        glyph = Icon(t.icon, { size: 22, fill: on ? 1 : 0, weight: on ? 600 : 400, color: on ? accent : C.textMuted });
      }
      const iconBg = on ? `background:${t.apollo ? 'rgba(141,75,0,0.10)' : C.amberDim};` : '';
      const liveDot = (t.id === 'pipeline')
        ? `<span style="position:absolute;top:-1px;right:0;width:8px;height:8px;border-radius:999px;` +
          `background:${C.green};box-shadow:0 0 0 2px ${C.bg},0 0 0 3.5px ${C.greenDim}"></span>`
        : '';
      return `<button class="ob-pd-tab" type="button" data-pd-tab="${t.id}" aria-label="${_esc(t.label)}" ` +
        `style="flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 0 2px;` +
        `min-height:48px;background:transparent;border:none;cursor:pointer;position:relative;` +
        `font-family:${C.sans};-webkit-tap-highlight-color:transparent">` +
        `<span style="position:relative;width:34px;height:30px;display:grid;place-items:center;` +
          `border-radius:8px;${iconBg}">${glyph}${liveDot}</span>` +
        `<span style="font-size:10px;font-weight:${on ? 600 : 500};letter-spacing:-0.1px;` +
          `color:${on ? accent : C.textMuted}">${_esc(t.label)}</span>` +
      `</button>`;
    }).join('');
    return `<div class="ob-pd-tabbar" style="flex-shrink:0;display:flex;gap:0;padding:6px 2px 2px;` +
      `padding-bottom:calc(2px + var(--ob-safe-bottom,0px));background:rgba(245,240,232,0.92);` +
      `-webkit-backdrop-filter:blur(16px) saturate(180%);backdrop-filter:blur(16px) saturate(180%);` +
      `border-top:1px solid ${C.border}">${buttons}</div>`;
  }

  const DEFAULT_TERMINAL =
    `<div style="color:#7a6857">$ orbit run --sha q3776 --project orbit</div>` +
    `<div>→ resolved 14 files (glossary/*, _system/*)</div>` +
    `<div>→ planning pass…</div>` +
    `<div style="color:#3A8758">✓ shell scaffold (14ms)</div>` +
    `<div style="color:#3A8758">✓ reading-list index (32ms)</div>` +
    `<div style="color:#3A8758">✓ reading-list detail (28ms)</div>` +
    `<div>→ writing glossary-data.js</div>` +
    `<div style="color:#3A8758">✓ 76 terms parsed</div>` +
    `<div style="color:#7a6857;margin-top:6px">$ orbit lint --staged</div>` +
    `<div>→ 14 files</div>` +
    `<div style="color:#B58A2E">! glossary/Glossary.html:46 — unused import</div>` +
    `<div style="color:#3A8758">✓ lint clean (1 warning, ignored)</div>` +
    `<div style="margin-top:6px">→ running tests…</div>` +
    `<span style="display:inline-flex;align-items:center;gap:4px;color:#ffb77d">` +
      `<span style="width:4px;height:4px;border-radius:999px;background:#ffb77d;animation:ob-dot 1.2s ease-in-out infinite"></span>` +
      `<span style="width:4px;height:4px;border-radius:999px;background:#ffb77d;animation:ob-dot 1.2s ease-in-out 0.18s infinite"></span>` +
      `<span style="width:4px;height:4px;border-radius:999px;background:#ffb77d;animation:ob-dot 1.2s ease-in-out 0.36s infinite"></span>` +
    `</span>`;

  // ── Reference defaults (so open({state}) reproduces the JSX verbatim) ──
  const DEFAULTS = {
    pending: {
      project: 'Orbit', id: '#2168', status: 'pending',
      meta: 'queued 10m ago · 4th · ~9m',
      title: 'Apollo UI fixes: accent curl, remove ⌘K, fix z-index',
      signals: [
        { label: 'Touches',    icon: 'draft',    value: '8 files' },
        { label: 'Cost',       icon: 'payments', value: '~$0.42',  color: C.green },
        { label: 'Complexity', icon: 'graph_3',  value: 'Medium',  color: C.yellow },
        { label: 'Recurrence', icon: 'history',  value: '3rd pass' },
      ],
      prompt:
        '#NEXT — Apollo: small visual fixes after the redesign.\n\n' +
        '- The accent curl on Apollo messages reads a touch\n' +
        '  too thin at 13.5px sans — push to 2.2px stroke\n' +
        '  and re-export the corner caps.\n' +
        '- Remove the ⌘K shortcut from the input shell;\n' +
        '  command palette has moved to the title bar.\n' +
        '- z-index on the model-switcher popover currently\n' +
        '  sits below the input shell at 990. Raise to 1100\n' +
        '  so it clears the textarea.\n\n' +
        'acceptance: visual diff against the figma,\n' +
        'no z-index regressions in /chat or /pathfind.',
      reviewer: 'Apollo', risk: 'low',
      review:
        'Mechanical UI cleanup — same kind of micro-fix we shipped twice this week. ' +
        'The z-index change is the only spooky one; everything above 1000 in the codebase ' +
        'is documented in z-stack.md. I’d ship it.',
    },
    review: {
      project: 'example-app', id: '#2170', status: 'review',
      meta: 'queued 3m ago · 2nd · ~6m',
      title: 'Watchlist push notifications — schedule 8pm digest',
      signals: [
        { label: 'Touches',    icon: 'draft',    value: '12 files',  color: C.yellow },
        { label: 'Cost',       icon: 'payments', value: '~$1.80',    color: C.yellow },
        { label: 'Complexity', icon: 'graph_3',  value: 'High',      color: C.red },
        { label: 'Touches DB', icon: 'database', value: 'Migration', color: C.red },
      ],
      reviewer: 'Apollo', risk: 'high',
      review:
        'This adds a scheduled job AND a new push-notif endpoint AND a DB migration in one shot. ' +
        'I’d split this — ship the migration alone first, verify on staging, then layer the ' +
        'cron + push handler in two follow-up prompts. If you want to proceed as-is, ack here and ' +
        'I’ll add a rollback note to the changelog.',
      prompt:
        '#NEXT — Watchlist digest:\n\n' +
        'every weekday at 8pm local, send each user a\n' +
        'push notification with the top 3 new items on\n' +
        'their watchlist since the last digest.\n\n' +
        '- new push endpoint: /api/notify/digest\n' +
        '- cron: vercel/cron.json daily 20:00 user TZ\n' +
        '- migration: add user.last_digest_at timestamp\n\n' +
        'acceptance: digest fires once per user per day,\n' +
        'opt-out toggle in /settings/notifications.',
    },
    running: {
      project: 'Orbit', id: '#2169',
      runTitle: 'Glossary v2: shell · Reading List',
      elapsed: '2m 14s',
      terminal: DEFAULT_TERMINAL,
      cliPlaceholder: 'type a command, paste, or ⌥ for Apollo…',
    },
  };

  // ── State + DOM refs ───────────────────────────────────────────────────
  const _state = { open: false, opts: null, confirm: null /* {action} */ };
  let _root = null;
  let _keyHandler = null;

  function _mergedOpts(opts) {
    opts = opts || {};
    const state = opts.state || 'pending';
    const base = DEFAULTS[state] || DEFAULTS.pending;
    const merged = Object.assign({}, base, opts);
    merged.state = state;
    return merged;
  }

  function _renderBody(o) {
    if (o.state === 'running') {
      const cli = (typeof g.CLIInput === 'function')
        ? g.CLIInput({ placeholder: o.cliPlaceholder, mode: 'shell' })
        : '';
      return DetailTopBar(o.project, o.id) +
        // Slim status strip — what's running, elapsed, stop.
        `<div style="flex-shrink:0;padding:8px 12px 8px 14px;background:${C.bgRaised};` +
          `border-bottom:1px solid ${C.border};display:flex;align-items:center;gap:8px">` +
          `${StatusPill('running')}` +
          `<span style="font-size:12.5px;font-weight:600;color:${C.textHi};letter-spacing:-0.1px;` +
            `overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${_esc(o.runTitle)}</span>` +
          `<span style="font-family:${C.mono};font-size:10.5px;color:${C.textMuted}">${_esc(o.elapsed)}</span>` +
          `<button type="button" data-pd-stop="1" aria-label="Stop run" style="width:32px;height:32px;` +
            `border-radius:8px;border:none;background:${C.redDim};color:${C.red};display:grid;` +
            `place-items:center;cursor:pointer">${Icon('stop_circle', { size: 17, color: C.red, fill: 1 })}</button>` +
        `</div>` +
        // Live terminal — full bleed.
        `<div style="flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;` +
          `background:#1B1C19;padding:12px 14px 14px;font-family:${C.mono};font-size:11.5px;` +
          `line-height:1.55;color:#E2D7BD">${o.terminal}</div>` +
        cli +
        _tabBar();
    }

    if (o.state === 'review') {
      return DetailTopBar(o.project, o.id) +
        _bodyOpen() +
          _titleBlock('review', o.meta, o.title) +
          SignalBlock(o.signals) +
          SectionLabel(o.reviewer + ' flagged this') +
          ReviewCard(o.reviewer, o.risk, o.review) +
          SectionLabel('Prompt') +
          _promptBox(o.prompt) +
        `</div>` +
        ActionBar(
          `<button type="button" data-pd-cancel="1" style="flex:1;height:46px;border-radius:12px;` +
            `background:transparent;border:1px solid ${C.border};color:${C.text};font-size:14px;` +
            `font-weight:600;font-family:${C.sans};cursor:pointer">Cancel</button>` +
          `<button type="button" data-pd-reconcile="1" style="flex:1;height:46px;border-radius:12px;` +
            `background:#8d4b00;color:#fff;border:none;font-size:14px;font-weight:700;font-family:${C.sans};` +
            `cursor:pointer;letter-spacing:-0.1px;display:inline-flex;align-items:center;` +
            `justify-content:center;gap:6px;box-shadow:inset 0 1px 0 rgba(255,255,255,0.18), 0 6px 14px -6px rgba(141,75,0,0.55)">` +
            `${Icon('auto_fix_high', { size: 16, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)') })}Reconcile</button>`
        );
    }

    // pending (default)
    return DetailTopBar(o.project, o.id) +
      _bodyOpen() +
        _titleBlock('pending', o.meta, o.title) +
        SignalBlock(o.signals) +
        SectionLabel('Prompt') +
        _promptBox(o.prompt) +
        SectionLabel('Pre-flight') +
        ReviewCard(o.reviewer, o.risk, o.review) +
      `</div>` +
      ActionBar(
        `<button type="button" data-pd-cancel="1" style="flex:0 0 auto;padding:0 16px;height:46px;` +
          `border-radius:12px;background:transparent;border:1px solid ${C.border};color:${C.text};` +
          `font-size:14px;font-weight:600;font-family:${C.sans};cursor:pointer">Cancel</button>` +
        `<button type="button" data-pd-approve="1" style="flex:1;height:46px;border-radius:12px;` +
          `background:${C.amber};color:#fff;border:none;font-size:14.5px;font-weight:700;` +
          `font-family:${C.sans};cursor:pointer;letter-spacing:-0.1px;display:inline-flex;` +
          `align-items:center;justify-content:center;gap:6px;` +
          `box-shadow:inset 0 1px 0 rgba(255,255,255,0.18), 0 6px 14px -6px rgba(123,79,30,0.5)">` +
          `${Icon('play_arrow', { size: 17, color: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), fill: 1 })}Approve &amp; run</button>`
      );
  }

  function _render() {
    if (!_root) return;
    _root.innerHTML = _renderBody(_state.opts);
    if (_state.confirm) _root.appendChild(_buildConfirmNode());
  }

  // ── Confirmation dialog (required before destructive Cancel / Stop) ────
  function _confirmCopy(kind, id) {
    if (kind === 'stop') {
      return {
        title: 'Stop this run?',
        body: `${id} will stop where it is. Any partial work in this run may be lost.`,
        keep: 'Keep running', confirm: 'Stop run',
      };
    }
    return {
      title: 'Cancel this prompt?',
      body: `This removes ${id} from the queue. This can’t be undone.`,
      keep: 'Keep it', confirm: 'Cancel prompt',
    };
  }

  function _buildConfirmNode() {
    const cp = _confirmCopy(_state.confirm.kind, _state.opts.id);
    const wrap = document.createElement('div');
    wrap.setAttribute('data-pd-confirm-scrim', '1');
    wrap.setAttribute('style',
      'position:absolute;inset:0;z-index:5;background:rgba(24,20,16,0.45);' +
      '-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);display:flex;' +
      'align-items:center;justify-content:center;padding:24px');
    wrap.innerHTML =
      `<div data-pd-confirm-card="1" role="dialog" aria-modal="true" style="width:100%;max-width:320px;` +
        `background:${C.surface};border-radius:16px;border:1px solid ${C.border};` +
        `box-shadow:0 18px 48px rgba(60,40,15,0.28);padding:18px 18px 14px;font-family:${C.sans}">` +
        `<div style="font-size:16px;font-weight:700;color:${C.textHi};letter-spacing:-0.2px;` +
          `margin-bottom:6px">${_esc(cp.title)}</div>` +
        `<div style="font-size:13px;line-height:1.5;color:${C.text};margin-bottom:16px">${_esc(cp.body)}</div>` +
        `<div style="display:flex;gap:8px">` +
          `<button type="button" data-pd-confirm-no="1" style="flex:1;height:42px;border-radius:10px;` +
            `background:transparent;border:1px solid ${C.border};color:${C.text};font-size:13.5px;` +
            `font-weight:600;font-family:${C.sans};cursor:pointer">${_esc(cp.keep)}</button>` +
          `<button type="button" data-pd-confirm-yes="1" style="flex:1;height:42px;border-radius:10px;` +
            `background:${C.red};border:none;color:#fff;font-size:13.5px;font-weight:700;` +
            `font-family:${C.sans};cursor:pointer;box-shadow:0 6px 14px -6px rgba(178,58,58,0.6)">` +
            `${_esc(cp.confirm)}</button>` +
        `</div>` +
      `</div>`;
    return wrap;
  }

  function _showConfirm(kind) {
    _state.confirm = { kind };
    if (_root) _root.appendChild(_buildConfirmNode());
  }

  function _dismissConfirm() {
    _state.confirm = null;
    if (!_root) return;
    const node = _root.querySelector('[data-pd-confirm-scrim]');
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  function _runCallback(name) {
    const fn = _state.opts && _state.opts[name];
    if (typeof fn === 'function') {
      try { fn(Object.assign({}, _state.opts)); } catch (e) { /* swallow — visual layer */ }
    }
  }

  // ── Event handling ─────────────────────────────────────────────────────
  function _onClick(e) {
    const t = e.target;
    const hit = sel => t.closest && t.closest(sel);

    // Confirm dialog takes priority while open.
    if (_state.confirm) {
      if (hit('[data-pd-confirm-yes]')) {
        e.preventDefault();
        const kind = _state.confirm.kind;
        _dismissConfirm();
        _runCallback(kind === 'stop' ? 'onStop' : 'onCancel');
        close();
        return;
      }
      if (hit('[data-pd-confirm-no]')) { e.preventDefault(); _dismissConfirm(); return; }
      // Click on the scrim itself (not the card) dismisses.
      if (t.getAttribute && t.hasAttribute('data-pd-confirm-scrim')) { e.preventDefault(); _dismissConfirm(); return; }
      return; // clicks inside the card with no handler: ignore
    }

    if (hit('.ob-pd-proj-click')) {
      e.preventDefault();
      close();
      if (g.MobileProjects && typeof g.MobileProjects.openProject === 'function') {
        g.MobileProjects.openProject(_state.opts.project);
      }
      return;
    }

    if (hit('[data-pd-back]'))    { e.preventDefault(); close(); return; }
    if (hit('[data-pd-cancel]'))  { e.preventDefault(); _showConfirm('cancel'); return; }
    if (hit('[data-pd-stop]'))    { e.preventDefault(); _showConfirm('stop'); return; }
    if (hit('[data-pd-approve]')) { e.preventDefault(); _runCallback('onApprove'); close(); return; }
    if (hit('[data-pd-reconcile]')) { e.preventDefault(); _runCallback('onReconcile'); close(); return; }
    const tab = hit('[data-pd-tab]');
    if (tab) {
      e.preventDefault();
      const id = tab.getAttribute('data-pd-tab');
      close();
      if (id !== 'pipeline' && g.MobileShell && typeof g.MobileShell.switchTab === 'function') {
        try { g.MobileShell.switchTab(id); } catch { /* noop */ }
      }
      return;
    }
    // data-pd-more: reserved (overflow menu) — no-op in this prompt.
  }

  function _onKey(e) {
    if (e.key !== 'Escape') return;
    if (_state.confirm) { e.preventDefault(); _dismissConfirm(); return; }
    e.preventDefault();
    close();
  }

  // ── Public API ──────────────────────────────────────────────────────────
  function open(opts) {
    _injectKeyframes();
    if (_state.open) close();
    _state.opts = _mergedOpts(opts);
    _state.confirm = null;
    _state.open = true;

    _root = document.getElementById('ob-pd-overlay');
    if (!_root) {
      _root = document.createElement('div');
      _root.id = 'ob-pd-overlay';
      _root.setAttribute('role', 'dialog');
      _root.setAttribute('aria-modal', 'true');
      _root.setAttribute('style',
        'position:fixed;inset:0;z-index:90001;display:flex;flex-direction:column;' +
        'background:' + C.bg + ';color:' + C.text + ';' +
        "font-family:" + C.sans + ';-webkit-font-smoothing:antialiased;' +
        'padding-left:var(--ob-safe-left,0px);padding-right:var(--ob-safe-right,0px);' +
        'overscroll-behavior:contain');
      document.body.appendChild(_root);
      _root.addEventListener('click', _onClick);
    }
    _render();
    _keyHandler = _onKey;
    document.addEventListener('keydown', _keyHandler);
    return true;
  }

  function close() {
    if (!_state.open) return;
    _state.open = false;
    _state.confirm = null;
    if (_keyHandler) { document.removeEventListener('keydown', _keyHandler); _keyHandler = null; }
    if (_root && _root.parentNode) _root.parentNode.removeChild(_root);
    _root = null;
  }

  // Declarative open hook — any element with data-ob-detail="<state>" opens the
  // matching detail. Lets the later Pipeline feed stay markup-only.
  document.addEventListener('click', function (e) {
    const el = e.target.closest && e.target.closest('[data-ob-detail]');
    if (!el) return;
    e.preventDefault();
    open({
      state: el.getAttribute('data-ob-detail') || 'pending',
      project: el.getAttribute('data-ob-project') || undefined,
      id: el.getAttribute('data-ob-id') || undefined,
    });
  });

  // ── Exports ──────────────────────────────────────────────────────────────
  g.PipelineDetail = {
    open,
    close,
    isOpen: () => _state.open,
    STATES: ['pending', 'review', 'running'],
  };
})(window);
