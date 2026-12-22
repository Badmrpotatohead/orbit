// src/modules/approval-presentation.js
// Optional structured presentation for Orbit's approval popup (#8050).
//
// A caller of requireDestructiveOpApproval may put `details.presentation` on a
// request to get a richer card (Reach plugin artboards 16–19):
//
//   details.presentation = {
//     title: 'Activate sequence "Onboarding v2"',
//     sendsEmail: true,                       // red "SENDS REAL EMAIL" pill
//     summaryLines: [['Emails', '4 emails over 9 days'], ...],
//     warning: 'Also active on this tag: …',  // optional yellow line
//     requestLine: 'POST /v1/sequences/seq_2c9/activate',
//     requestSubline: 'workspace ws_7Hq2kD9', // optional
//     approveLabel: 'Approve & activate',
//     requestedBy: 'you · Reach panel',       // meta line; time is appended
//     sourceLabel: 'Reach plugin',            // source chip
//     sourceIcon: 'reach-icon.png',           // file in the requesting plugin's folder
//     listLabel: 'Cards for the Backlog',     // #8483: an optional numbered list,
//     listItems: ['Read one tide table · issue', …], // up to 12 items, every one shown
//   }
//
// Requests WITHOUT a presentation never reach this module's card builder:
// normalizeApprovalPresentation() returns null and the dashboard renders its
// existing card unchanged. Every string is set with textContent; nothing a
// caller supplies is ever parsed as HTML.

const LIMITS = { title: 200, key: 40, value: 400, lines: 8, warning: 300, request: 300, sub: 200, approve: 40, by: 80, source: 40, listLabel: 60, listItems: 12, listItem: 240 };

function str(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Plugin id from a request source ("plugin:orbit-reach"), or null. */
export function pluginIdFromSource(source) {
  const caller = source && typeof source.callerName === 'string' ? source.callerName : '';
  const m = /^plugin:([A-Za-z0-9_-]{1,64})$/.exec(caller);
  return m ? m[1] : null;
}

/**
 * Validate a request's optional presentation. Returns a clean object, or null
 * when the request has none (→ the classic card renders exactly as before).
 */
export function normalizeApprovalPresentation(req) {
  const raw = req && req.details && typeof req.details === 'object' ? req.details.presentation : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = str(raw.title, LIMITS.title);
  if (!title) return null;
  const summaryLines = [];
  if (Array.isArray(raw.summaryLines)) {
    for (const line of raw.summaryLines.slice(0, LIMITS.lines)) {
      if (!Array.isArray(line)) continue;
      const k = str(line[0], LIMITS.key);
      const v = str(line[1], LIMITS.value);
      if (k && v) summaryLines.push([k, v]);
    }
  }
  // #8483 — a numbered list the card shows in full (a brainstorm commit lists
  // every starter card). Items past the cap are not silently dropped: a list
  // that does not fit is refused, and the classic card shows every detail.
  let listItems = [];
  if (Array.isArray(raw.listItems)) {
    if (raw.listItems.length > LIMITS.listItems) return null;
    listItems = raw.listItems.map(item => str(item, LIMITS.listItem)).filter(Boolean);
  }
  const pluginId = pluginIdFromSource(req.source);
  const iconName = str(raw.sourceIcon, 80);
  const sourceIcon = pluginId && /^[A-Za-z0-9_-]+\.(png|svg|webp)$/.test(iconName)
    ? `/plugins/${pluginId}/${iconName}`
    : null;
  return {
    title,
    sendsEmail: raw.sendsEmail === true,
    summaryLines,
    listLabel: listItems.length ? (str(raw.listLabel, LIMITS.listLabel) || 'Items') : null,
    listItems,
    warning: str(raw.warning, LIMITS.warning) || null,
    requestLine: str(raw.requestLine, LIMITS.request) || null,
    requestSubline: str(raw.requestSubline, LIMITS.sub) || null,
    approveLabel: str(raw.approveLabel, LIMITS.approve) || (req.actionVerb ? String(req.actionVerb) : 'Approve'),
    requestedBy: str(raw.requestedBy, LIMITS.by) || null,
    sourceLabel: str(raw.sourceLabel, LIMITS.source) || (pluginId ? `${pluginId} plugin` : null),
    sourceIcon,
  };
}

function clockTime(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * How long a card has been waiting, e.g. "just now", "42 min", "3 h 12 min",
 * "2 d 4 h". Cards never expire (#8474), so an operator approving an old one
 * needs its age. Returns '' when the timestamp is missing or unparseable.
 */
export function formatPendingAge(iso, now = Date.now()) {
  const then = iso ? new Date(iso).getTime() : NaN;
  if (Number.isNaN(then)) return '';
  const minutes = Math.max(0, Math.floor((now - then) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' h ' + (minutes % 60) + ' min';
  return Math.floor(hours / 24) + ' d ' + (hours % 24) + ' h';
}

const STYLE_ID = 'orbit-approval-presentation-style';
const CSS = `
.oap-card{--oap-bg:#F5F0E8;--oap-raised:#EDE5D2;--oap-surface:#FFFFFF;--oap-lo:#F0E9D8;--oap-border:#E2D7BD;--oap-border-hi:#C9BB9D;--oap-hi:#2A2117;--oap-text:#4A3F30;--oap-muted:#8A7E66;--oap-amber:#7B4F1E;--oap-amber-hi:#9C6428;--oap-red:#B23A3A;--oap-red-dim:rgba(178,58,58,.07);--oap-red-line:rgba(178,58,58,.28);--oap-yellow-ink:#8C6A1F;--oap-mono:'Geist Mono',ui-monospace,'JetBrains Mono',monospace;
  width:min(520px,100%);background:var(--oap-bg);border:1px solid var(--oap-border);border-radius:14px;box-shadow:0 20px 60px rgba(60,40,15,.30),inset 0 1px 0 rgba(255,255,255,.6);font-family:'Geist',ui-sans-serif,system-ui,sans-serif;color:var(--oap-text);font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased;overflow:hidden;box-sizing:border-box}
.oap-card *,.oap-card *::before,.oap-card *::after{box-sizing:border-box}
.oap-card .oap-msr{font-family:'Material Symbols Rounded';font-weight:normal;font-style:normal;line-height:1;letter-spacing:normal;text-transform:none;white-space:nowrap;display:inline-block;flex-shrink:0;-webkit-font-smoothing:antialiased}
.oap-head{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--oap-border);background:var(--oap-raised)}
.oap-head-t{font-size:13px;font-weight:600;color:var(--oap-hi)}
.oap-sp{flex:1}
.oap-chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:6px;background:var(--oap-surface);border:1px solid var(--oap-border);font:11px var(--oap-mono);color:var(--oap-text)}
.oap-chip img{width:13px;height:13px;border-radius:3px;display:block}
.oap-body{display:flex;flex-direction:column;gap:14px;padding:16px 18px}
.oap-titlewrap{display:flex;flex-direction:column;gap:7px}
.oap-title{font-size:15.5px;font-weight:600;color:var(--oap-hi);letter-spacing:-.2px;line-height:1.35}
.oap-metarow{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.oap-pill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:999px;font-size:9.5px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;border:1px solid var(--oap-red-line);color:var(--oap-red);background:var(--oap-red-dim);white-space:nowrap}
.oap-pill::before{content:"";width:6px;height:6px;border-radius:999px;background:currentColor}
.oap-meta{font:11px var(--oap-mono);color:var(--oap-muted);letter-spacing:.2px}
.oap-summary{background:var(--oap-surface);border:1px solid var(--oap-border);border-radius:10px;padding:2px 14px}
.oap-row{display:grid;grid-template-columns:104px minmax(0,1fr);gap:12px;padding:10px 0;border-bottom:1px solid var(--oap-border)}
.oap-row:last-child{border-bottom:0}
.oap-k{font-size:10px;font-weight:600;letter-spacing:.8px;text-transform:uppercase;color:var(--oap-muted);padding-top:2px}
.oap-v{font-size:12.5px;color:var(--oap-hi);overflow-wrap:anywhere}
.oap-list{margin:0;padding:6px 14px 6px 34px;background:var(--oap-surface);border:1px solid var(--oap-border);border-radius:10px;font-size:12.5px;color:var(--oap-hi)}
.oap-list li{padding:4px 0;overflow-wrap:anywhere}
.oap-warn{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--oap-yellow-ink)}
.oap-reqwrap{display:flex;flex-direction:column;gap:5px}
.oap-flabel{font-size:10px;font-weight:600;letter-spacing:.8px;text-transform:uppercase;color:var(--oap-muted)}
.oap-req{background:var(--oap-lo);border:1px solid var(--oap-border);border-radius:8px;padding:10px 12px;font:11px/1.6 var(--oap-mono);color:var(--oap-text);overflow-wrap:anywhere}
.oap-req-sub{color:var(--oap-muted);display:block}
.oap-foot{display:flex;align-items:center;gap:8px;padding:12px 18px;border-top:1px solid var(--oap-border);background:var(--oap-raised)}
.oap-keys{display:flex;align-items:center;gap:5px;flex:1;font:11px var(--oap-mono);color:var(--oap-muted)}
.oap-kbd{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 4px;border-radius:4px;background:var(--oap-surface);border:1px solid var(--oap-border);border-bottom-width:2px;font:10px var(--oap-mono);color:var(--oap-muted)}
.oap-btn{height:30px;padding:0 12px;border-radius:7px;font:600 12px 'Geist',ui-sans-serif,system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;border:1px solid transparent;white-space:nowrap;letter-spacing:.1px;transition:background 120ms cubic-bezier(.4,0,.2,1)}
.oap-btn.deny{background:var(--oap-surface);color:var(--oap-hi);border-color:var(--oap-border-hi)}
.oap-btn.deny:hover{background:#FBF6EA}
.oap-btn.approve{background:var(--oap-amber);color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 1px 2px rgba(60,40,15,.08)}
.oap-btn.approve:hover{background:var(--oap-amber-hi)}
.oap-btn:focus-visible{outline:3px solid rgba(123,79,30,.25);outline-offset:1px}
.oap-retry{font-size:10px;font-weight:700;color:var(--oap-red)}
`;

export function ensureApprovalPresentationStyles(doc) {
  if (!doc || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head || doc.documentElement).appendChild(style);
}

function el(doc, tag, cls, text) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function icon(doc, name, size, color) {
  const node = el(doc, 'span', 'oap-msr', name);
  node.setAttribute('aria-hidden', 'true');
  node.style.fontSize = size + 'px';
  if (color) node.style.color = color;
  return node;
}

/**
 * Build the structured approval card. `onRespond(requestId, approved)` is the
 * dashboard's existing responder. Esc (deny) and Ctrl/⌘+Enter (approve) work
 * while focus is inside the card, so typing elsewhere can never answer it.
 */
export function buildApprovalPresentationCard(doc, req, pres, { onRespond } = {}) {
  ensureApprovalPresentationStyles(doc);
  const card = el(doc, 'div', 'oap-card');
  card.dataset.requestId = req.requestId;
  card.dataset.presentation = 'true';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Approval needed: ' + pres.title);

  const head = el(doc, 'div', 'oap-head');
  head.appendChild(icon(doc, 'shield_person', 18, 'var(--oap-amber)'));
  head.appendChild(el(doc, 'span', 'oap-head-t', 'Approval needed'));
  head.appendChild(el(doc, 'span', 'oap-sp'));
  if (pres.sourceLabel) {
    const chip = el(doc, 'span', 'oap-chip');
    if (pres.sourceIcon) {
      const img = doc.createElement('img');
      img.src = pres.sourceIcon;
      img.alt = '';
      chip.appendChild(img);
    }
    chip.appendChild(doc.createTextNode(pres.sourceLabel));
    head.appendChild(chip);
  }
  card.appendChild(head);

  const body = el(doc, 'div', 'oap-body');
  const titleWrap = el(doc, 'div', 'oap-titlewrap');
  titleWrap.appendChild(el(doc, 'div', 'oap-title', pres.title));
  const metaRow = el(doc, 'div', 'oap-metarow');
  if (pres.sendsEmail) metaRow.appendChild(el(doc, 'span', 'oap-pill', 'sends real email'));
  const metaBits = [pres.requestedBy ? 'requested by ' + pres.requestedBy : null, clockTime(req.requestedAt)].filter(Boolean);
  if (metaBits.length) metaRow.appendChild(el(doc, 'span', 'oap-meta', metaBits.join(' · ')));
  const age = formatPendingAge(req.requestedAt);
  if (age) {
    const ageEl = el(doc, 'span', 'oap-meta', 'pending ' + age);
    ageEl.dataset.pendingSince = req.requestedAt;
    metaRow.appendChild(ageEl);
  }
  titleWrap.appendChild(metaRow);
  body.appendChild(titleWrap);

  if (pres.summaryLines.length) {
    const summary = el(doc, 'div', 'oap-summary');
    for (const [k, v] of pres.summaryLines) {
      const row = el(doc, 'div', 'oap-row');
      row.appendChild(el(doc, 'span', 'oap-k', k));
      row.appendChild(el(doc, 'span', 'oap-v', v));
      summary.appendChild(row);
    }
    body.appendChild(summary);
  }

  if (pres.listItems && pres.listItems.length) {
    const listWrap = el(doc, 'div', 'oap-reqwrap');
    listWrap.appendChild(el(doc, 'span', 'oap-flabel', pres.listLabel));
    const list = el(doc, 'ol', 'oap-list');
    for (const item of pres.listItems) list.appendChild(el(doc, 'li', null, item));
    listWrap.appendChild(list);
    body.appendChild(listWrap);
  }

  if (pres.warning) {
    const warn = el(doc, 'div', 'oap-warn');
    warn.appendChild(icon(doc, 'warning', 15));
    warn.appendChild(doc.createTextNode(pres.warning));
    body.appendChild(warn);
  }

  if (pres.requestLine) {
    const reqWrap = el(doc, 'div', 'oap-reqwrap');
    reqWrap.appendChild(el(doc, 'span', 'oap-flabel', 'request'));
    const reqBox = el(doc, 'div', 'oap-req', pres.requestLine);
    if (pres.requestSubline) reqBox.appendChild(el(doc, 'span', 'oap-req-sub', pres.requestSubline));
    reqWrap.appendChild(reqBox);
    body.appendChild(reqWrap);
  }

  if (req.retryCount > 0) {
    body.appendChild(el(doc, 'div', 'oap-retry', `Redelivered ${req.retryCount} time${req.retryCount === 1 ? '' : 's'} — one decision applies to all retries`));
  }
  card.appendChild(body);

  const foot = el(doc, 'div', 'oap-foot');
  const keys = el(doc, 'span', 'oap-keys');
  keys.appendChild(el(doc, 'span', 'oap-kbd', 'esc'));
  keys.appendChild(doc.createTextNode('deny'));
  const mod = el(doc, 'span', 'oap-kbd', isMac(doc) ? '⌘' : 'Ctrl');
  mod.style.marginLeft = '8px';
  keys.appendChild(mod);
  keys.appendChild(el(doc, 'span', 'oap-kbd', '↵'));
  keys.appendChild(doc.createTextNode('approve'));
  foot.appendChild(keys);

  const respond = (approved) => { if (typeof onRespond === 'function') onRespond(req.requestId, approved); };
  // Deny comes first in the DOM so Enter on a focused card defaults to the safe answer.
  const deny = el(doc, 'button', 'oap-btn deny', 'Deny');
  deny.type = 'button';
  deny.onclick = () => respond(false);
  const approve = el(doc, 'button', 'oap-btn approve');
  approve.type = 'button';
  approve.appendChild(icon(doc, 'check', 15));
  approve.appendChild(doc.createTextNode(pres.approveLabel));
  approve.onclick = () => respond(true);
  foot.appendChild(deny);
  foot.appendChild(approve);
  card.appendChild(foot);

  card.tabIndex = -1;
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); respond(false); }
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); respond(true); }
  });
  return card;
}

function isMac(doc) {
  const nav = doc && doc.defaultView && doc.defaultView.navigator;
  return !!(nav && /Mac/i.test(nav.platform || nav.userAgent || ''));
}

// ── Browser self-registration ──────────────────────────────────────────────
if (typeof window !== 'undefined') {
  window.OrbitApprovalPresentation = {
    normalize: normalizeApprovalPresentation,
    formatAge: formatPendingAge,
    buildCard: (req, pres, opts) => buildApprovalPresentationCard(document, req, pres, opts),
  };
}

export default normalizeApprovalPresentation;
