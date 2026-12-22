// src/modules/external-panel-primitives.js
// Shared primitives for external-data right-rail panels (GitHub Issues, future).
// Classic <script> — no import/export. Attaches helpers to window/global scope.
//
// Single source of truth for projColor and reusable row chrome (dividers,
// banners, label chips, live indicators). Panel modules consume these from
// the shared global scope so visual chrome stays consistent across panels.

(function (g) {
  function _epEsc(s) {
    if (typeof esc === 'function') return esc(s);
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // Canonical project-color resolver. Reuses the dashboard-level
  // getProjectColorHex (which reads state.statuses) when available; falls back
  // to a neutral gray. Never let an unknown slug throw — panels render before
  // state.statuses is populated on cold start.
  function projColor(projectSlug) {
    if (typeof getProjectColorHex === 'function') {
      try { return getProjectColorHex(projectSlug) || '#6B7280'; } catch { return '#6B7280'; }
    }
    return '#6B7280';
  }

  function projColorHtml(projectSlug) {
    const c = projColor(projectSlug);
    return `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${c};flex-shrink:0" aria-hidden="true"></span>`;
  }

  function sectionDividerHtml(label, hint) {
    const hintHtml = hint
      ? `<span style="font-family:'Geist Mono',ui-monospace,monospace;font-size:10.5px;color:rgba(85,67,54,0.45);letter-spacing:0.03em">${_epEsc(hint)}</span>`
      : '';
    return `<div style="display:flex;align-items:center;gap:8px;padding:10px 12px 6px;border-top:1px dashed rgba(219,194,176,0.35)">
      <span style="font-family:'Geist Mono',ui-monospace,monospace;font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:0.08em;color:rgba(85,67,54,0.55)">${_epEsc(label)}</span>
      <span style="flex:1"></span>
      ${hintHtml}
    </div>`;
  }

  function emptyStateHtml(icon, title, body, actionHtml) {
    const bodyHtml = body
      ? `<div style="font-size:12px;color:rgba(85,67,54,0.55);max-width:260px;line-height:1.45;margin-top:6px">${_epEsc(body)}</div>`
      : '';
    const actHtml = actionHtml || '';
    return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 20px;text-align:center;gap:4px;flex:1">
      <div style="width:44px;height:44px;border-radius:50%;background:rgba(219,194,176,0.25);display:flex;align-items:center;justify-content:center;margin-bottom:10px">
        <span class="material-symbols-rounded" style="font-size:22px;color:rgba(85,67,54,0.6)">${_epEsc(icon)}</span>
      </div>
      <div style="font-size:13px;font-weight:700;color:rgba(27,28,25,0.85)">${_epEsc(title)}</div>
      ${bodyHtml}
      ${actHtml ? `<div style="margin-top:12px">${actHtml}</div>` : ''}
    </div>`;
  }

  // Banner colors map to the project palette's amber/red/blue tokens via
  // explicit hex values so the banner stays legible regardless of theme.
  function bannerHtml(type, message) {
    const palette = {
      warn:  { bg: 'rgba(245,158,11,0.10)', fg: '#8a5500', border: 'rgba(245,158,11,0.30)', icon: 'warning' },
      error: { bg: 'rgba(239,68,68,0.10)',  fg: '#9b1a1a', border: 'rgba(239,68,68,0.30)',  icon: 'error' },
      info:  { bg: 'rgba(59,130,246,0.10)', fg: '#1d4ed8', border: 'rgba(59,130,246,0.30)', icon: 'info' },
    };
    const p = palette[type] || palette.info;
    return `<div style="display:flex;align-items:center;gap:8px;padding:8px 12px;background:${p.bg};color:${p.fg};border-bottom:1px solid ${p.border};font-size:11.5px;font-weight:500;flex-shrink:0">
      <span class="material-symbols-rounded" style="font-size:14px">${p.icon}</span>
      <span style="flex:1;line-height:1.4">${_epEsc(message)}</span>
    </div>`;
  }

  function liveIndicatorHtml(status, label) {
    const cfg = {
      live:    { color: '#22c55e', pulse: true,  text: label || 'Live' },
      polling: { color: '#eab308', pulse: false, text: label || 'Polling' },
      offline: { color: '#6b7280', pulse: false, text: label || 'Offline' },
    }[status] || { color: '#6b7280', pulse: false, text: label || 'Unknown' };
    const dot = cfg.pulse
      ? `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${cfg.color};box-shadow:0 0 0 0 ${cfg.color};animation:ep-live-pulse 1.6s ease-out infinite"></span>`
      : `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${cfg.color}"></span>`;
    return `<span style="display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;color:rgba(85,67,54,0.7)">
      ${dot}<span>${_epEsc(cfg.text)}</span>
    </span>`;
  }

  // Label → color token. Match is case-insensitive. The table below is the
  // canonical mapping; defaults to textMuted gray for unknown labels.
  const LABEL_COLOR_TABLE = [
    { match: /^(bug|p0|critical)$/i,         bg: 'rgba(239,68,68,0.14)',  fg: '#b91c1c', border: 'rgba(239,68,68,0.35)'  },
    { match: /^(perf|warning)$/i,            bg: 'rgba(234,179,8,0.16)',  fg: '#a16207', border: 'rgba(234,179,8,0.36)'  },
    { match: /^(ui|ux)$/i,                   bg: 'rgba(59,130,246,0.14)', fg: '#1d4ed8', border: 'rgba(59,130,246,0.35)' },
    { match: /^(infra|correlation)$/i,       bg: 'rgba(139,92,246,0.14)', fg: '#6d28d9', border: 'rgba(139,92,246,0.35)' },
    { match: /^(feature|enhancement)$/i,     bg: 'rgba(34,197,94,0.14)',  fg: '#15803d', border: 'rgba(34,197,94,0.35)'  },
  ];
  const LABEL_DEFAULT = { bg: 'rgba(85,67,54,0.10)', fg: 'rgba(85,67,54,0.75)', border: 'rgba(85,67,54,0.20)' };

  function labelChipHtml(labelName) {
    const name = String(labelName || '');
    const m = LABEL_COLOR_TABLE.find(r => r.match.test(name)) || LABEL_DEFAULT;
    return `<span style="display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-family:'Geist Mono',ui-monospace,monospace;font-size:10px;font-weight:600;background:${m.bg};color:${m.fg};border:1px solid ${m.border};letter-spacing:0.02em;white-space:nowrap">${_epEsc(name)}</span>`;
  }

  // Inject the live-dot keyframes once.
  function _injectAnimations() {
    if (document.getElementById('external-panel-primitives-anim')) return;
    const style = document.createElement('style');
    style.id = 'external-panel-primitives-anim';
    style.textContent = `@keyframes ep-live-pulse { 0% { box-shadow: 0 0 0 0 rgba(34,197,94,0.55) } 70% { box-shadow: 0 0 0 6px rgba(34,197,94,0) } 100% { box-shadow: 0 0 0 0 rgba(34,197,94,0) } }`;
    document.head.appendChild(style);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _injectAnimations, { once: true });
  } else {
    _injectAnimations();
  }

  g.projColor = projColor;
  g.projColorHtml = projColorHtml;
  g.sectionDividerHtml = sectionDividerHtml;
  g.emptyStateHtml = emptyStateHtml;
  g.bannerHtml = bannerHtml;
  g.liveIndicatorHtml = liveIndicatorHtml;
  g.labelChipHtml = labelChipHtml;
})(window);
