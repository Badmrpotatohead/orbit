// Ledger Mode (#8302) — rebuilt to the Ledger Mode design handoff
// (context/design-references/design_handoff_ledger_mode). Presentation only:
// money, scope filtering and secret redaction are owned by the shared Ledger
// service; ledger-presentation.js reuses its figure helpers for grouped figures
// and for the bounded allocation pages opened by the viewer. Escape every text sink, including vendor errors.
//
// Marks are shapes, not hues: every figure carries an amount glyph and an
// attribution glyph (or an en dash when nothing is assigned yet), readable
// without a hover. "Estimated" is a neutral dotted underline plus ≈.
import { refreshLedgerRenewalNotifications } from './ledger-notifications.js';
import * as P from './ledger-presentation.js';
import { inLedgerProjection } from './ledger-projection.js';

const { LEDGER_COPY: COPY, CATS, CAT_LABEL, AMT_ORDER, ATTR_ORDER, OVERHEAD, UNALLOCATED } = P;
export const LEDGER_PANELS = ['Fleet statement', 'Vendor view', 'Project statement', 'Unallocated & rules', 'Subscriptions', 'Connections'];
// Sub-nav (design SUBS). The app statement is a drill-in, not a tab.
const SUBNAV = [['Fleet statement', 'Statement', 'table_rows'], ['Vendor view', 'Vendors', 'storefront'], ['Unallocated & rules', 'Unallocated & rules', 'call_split'],
  ['Subscriptions', 'Subscriptions', 'event_repeat'], ['Connections', 'Connections', 'power']];
export const escapeLedger = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const e = escapeLedger;
const recordCount = entries => [...new Map(entries.map(x=>[x.id,x.entry_count || 1])).values()].reduce((n,count)=>n+count,0);
export function money(minor, currency, digits = 2) { return P.fmt(minor, currency, { digits }); }
function httpsUrl(value) { try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; } }

// ── primitives ──────────────────────────────────────────────────────────────
export const icon = (n, { s = 16, fill = false, cls = '' } = {}) => `<span class="material-symbols-rounded lg-ic lg-ic-${s}${fill ? ' lg-fill' : ''}${cls ? ' ' + cls : ''}" aria-hidden="true">${e(n)}</span>`;
function btn(label, { kind = '', sm = true, ic = null, attrs = '', disabled = false, title = '' } = {}) {
  return `<button type="button" class="lg-btn${kind ? ' ' + kind : ''}${sm ? ' sm' : ''}"${disabled ? ' disabled' : ''}${title ? ` title="${e(title)}"` : ''} ${attrs}>${ic ? icon(ic, { s: sm ? 14 : 16 }) : ''}${e(label)}</button>`;
}
const nounFor = (n, noun) => (n === 1 ? String(noun).replace(/ies$/, 'y').replace(/s$/, '') : noun);
const aka = term => `<span class="lg-aka">aka ${e(term)}</span>`;
const eyebrow = text => `<div class="lg-eyebrow">${text}</div>`;
export const amtGlyph = f => `<span class="g g-${e(f)}" role="img" aria-label="${e(COPY.amt[f] || f)}">${f === 'manual' ? icon('edit', { s: 12 }) : ''}</span>`;
export const attrGlyph = f => `<span class="g g-${e(f)}" role="img" aria-label="${e(COPY.attr[f] || f)}">${f === 'rule' ? icon('call_split', { s: 12 }) : ''}</span>`;
export function marks(amt, attr) {
  return `<span class="lg-mk">${amt ? amtGlyph(amt) : ''}<span class="sep"></span>${attr ? attrGlyph(attr) : '<span class="g g-none" role="img" aria-label="Not assigned to an app">–</span>'}</span>`;
}
// A figure: number + its two marks. Arrays are aggregates → the weakest mark.
export function fig({ minor, cur = 'USD', digits = null, amt, attr, signed = false, short = false, size = 'md', bold = false, tone = null, showMarks = true, na = false, naText = 'not available' }) {
  if (na) return `<span class="lg-fig na">${naText}</span>`;
  const a = Array.isArray(amt) ? P.weakest(amt, AMT_ORDER) : amt;
  const t = Array.isArray(attr) ? P.weakest(attr, ATTR_ORDER) : attr;
  const cls = a === 'estimated' ? ' est' : a === 'expected' ? ' exp' : '';
  const toneCls = tone === 'auto' ? (minor < 0 ? ' neg' : minor > 0 ? ' pos' : '') : tone ? ` ${tone}` : '';
  return `<span class="lg-fig lg-fig-${size}${bold ? ' bold' : ''}${cls}${toneCls}"><span class="v">${e(P.fmt(minor, cur, { short, signed, digits }))}</span>${showMarks && a ? marks(a, t) : ''}</span>`;
}
export function markTags(amt, attr, basis = null) {
  const ruleTxt = basis && P.RULE_TAG[basis] ? P.RULE_TAG[basis] : COPY.attr.rule;
  return `<span class="lg-tags"><span class="lg-tag amt${amt === 'estimated' ? ' est' : ''}">${amtGlyph(amt)}${e(COPY.amt[amt] || amt)}</span>${attr === 'vendor' || attr === 'rule'
    ? `<span class="lg-tag attr">${attrGlyph(attr)}${e(attr === 'vendor' ? COPY.attr.vendor : ruleTxt)}</span>`
    : '<span class="lg-tag attr unassigned">Not assigned</span>'}</span>`;
}
export function legend({ open = false } = {}) {
  const items = AMT_ORDER.map(f => `<span class="it">${amtGlyph(f)}${e(COPY.amt[f].toLowerCase())}</span>`).join('');
  const attrItems = ['vendor', 'rule'].map(f => `<span class="it">${attrGlyph(f)}${e(COPY.attr[f].toLowerCase())}</span>`).join('');
  const panel = open ? `<div class="lg-flat lg-legend-panel">${AMT_ORDER.map(f => `<div class="lg-legend-def">${amtGlyph(f)}<span><b class="lg-hi">${e(COPY.amt[f])}</b> ${aka(COPY.amtAka[f])}<br>${e(COPY.amtLong[f])}</span></div>`).join('')}
      ${['vendor', 'rule'].map(f => `<div class="lg-legend-def">${attrGlyph(f)}<span><b class="lg-hi">${e(COPY.attr[f])}</b> ${aka(COPY.attrAka[f])}<br>${e(COPY.attrLong[f])}</span></div>`).join('')}
      <div class="lg-legend-note">Every number has two marks: one for the amount, one for the app. A total shows the least sure mark of anything inside it.</div></div>` : '';
  return `<div class="lg-legend-wrap"><div class="lg-legend" role="note" aria-label="How to read the marks">
    <span class="grp"><b>How sure is the amount?</b>${items}</span><span class="wall"></span>
    <span class="grp"><b>How sure is the app?</b>${attrItems}</span>
    <button type="button" class="lg-link" data-ledger-legend aria-expanded="${open}">${icon(open ? 'expand_less' : 'help', { s: 14 })}${open ? 'Hide' : 'What do these mean?'}</button></div>${panel}</div>`;
}
export function subTotals(estAmt, estAttr, cur, digits = null, align = 'right') {
  return `<div class="lg-subt ${align}"><span>of which <b>${e(P.fmt(estAmt, cur, { digits }))}</b> estimated amounts <span class="lg-dim">— not from a bill</span></span>
    <span>of which <b>${e(P.fmt(estAttr, cur, { digits }))}</b> estimated attribution <span class="lg-dim">— split by a rule</span></span></div>`;
}
// One-line form of the two sub-totals, for compact surfaces (Spend line, vendor totals, money flow).
export function subTotalsInline(estAmt, estAttr, cur, digits = null) {
  return `<span class="lg-subt-inline">of which <b class="mono">${e(P.fmt(estAmt, cur, { digits }))}</b> estimated amounts · <b class="mono">${e(P.fmt(estAttr, cur, { digits }))}</b> estimated attribution</span>`;
}
export function caps(source, { state = 'done', noun = 'resources' } = {}) {
  return `<div class="lg-caps">${['connection_ok', 'resources_ok', 'billing_ok'].map((key, i) => {
    const label = COPY.cap[key];
    if (state === 'testing') return `<span class="lg-cap wait">${icon(i === 0 ? 'progress_activity' : 'radio_button_unchecked', { s: 14, cls: i === 0 ? 'lg-spin' : '' })}${e(label)}</span>`;
    if (state === 'untested') return `<span class="lg-cap wait">${icon('radio_button_unchecked', { s: 14 })}${e(label)}</span>`;
    if (state === 'failed') return i === 0 ? `<span class="lg-cap fail">${icon('cancel', { s: 14, fill: true })}${e(label)}: no</span>` : `<span class="lg-cap wait">${icon('remove', { s: 14 })}${e(label)}: not checked</span>`;
    const ok = Boolean(source?.[key]);
    const count = key === 'resources_ok' && ok && Array.isArray(source?.test_result?.resources?.discovered) ? ` · ${source.test_result.resources.discovered.length} ${e(nounFor(source.test_result.resources.discovered.length, noun))}` : '';
    return `<span class="lg-cap ${ok ? 'ok' : 'no'}">${icon(ok ? 'check_circle' : 'do_not_disturb_on', { s: 14, fill: true })}${e(label)}${ok ? count : ': no'}</span>`;
  }).join('')}</div>`;
}
const COV_LABEL = { complete: 'complete', partial: 'partial', not_imported: 'not imported' };
export const coverageStrip = months => `<div class="lg-cov" aria-label="Coverage by month">${(months || []).map(m => `<span class="cv-${m.status === 'not_imported' ? 'none' : e(m.status)}"><i></i><b>${e(P.perLabel(m.period))}</b>${e(COV_LABEL[m.status] || m.status)}</span>`).join('')}</div>`;
// 90-day outflow: one dot per recorded day. Missing days are not zero charges,
// so nothing is drawn between them.
export function spark(trend, { w = 84, h = 22 } = {}) {
  const points = trend?.points || [];
  if (!points.length) return `<span class="lg-dim lg-spark-none">no recorded days</span>`;
  const start = Date.parse(trend.start), end = Date.parse(trend.end), scale = Math.max(1, ...points.map(p => Math.abs(p.amount_minor)));
  const dots = points.map(p => `<circle cx="${(((Date.parse(p.day) - start) / Math.max(1, end - start)) * (w - 4) + 2).toFixed(1)}" cy="${(h - 3 - (Math.abs(p.amount_minor) / scale) * (h - 6)).toFixed(1)}" r="1.8"/>`).join('');
  return `<svg class="lg-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Recorded spend on ${points.length} of the last 90 days; gaps have no recorded data"><line x1="0" x2="${w}" y1="${h - 3}" y2="${h - 3}"/>${dots}</svg>`;
}
function tileClass(id, ctx) {
  if (id === UNALLOCATED) return 'un';
  if (id === OVERHEAD) return 'ov';
  const i = Math.max(0, ctx.projectList.indexOf(id));
  return `t${i % 5}`;
}
export function appTile(id, ctx, size = 28) {
  const inner = id === UNALLOCATED ? icon('help', { s: 16 }) : id === OVERHEAD ? icon('domain', { s: 16 }) : e(String(id).replace(/^app[\s-]+/i, '')[0]?.toUpperCase() || '?');
  return `<span class="lg-tile ${tileClass(id, ctx)} s${size}" aria-hidden="true">${inner}</span>`;
}
const banner = (kind, ic, html, role = '') => `<div class="lg-banner ${kind}"${role ? ` role="${role}"` : ''}>${icon(ic, { s: 17, fill: kind === 'err' })}<span class="lg-banner-body">${html}</span></div>`;
export function errorPanel(title, body, detail, action = 'Try again') {
  return `<div class="lg-banner err lg-error" role="alert">${icon('error', { s: 18, fill: true })}<div class="lg-error-body"><b class="lg-hi">${e(title)}</b><span>${e(body)}</span>
    ${detail ? `<details class="lg-tech"><summary class="lg-link">${icon('expand_more', { s: 16 })}Technical detail</summary><code>${e(detail)}</code></details>` : ''}</div>
    ${btn(action, { ic: 'refresh', attrs: 'data-ledger-retry' })}</div>`;
}
export function emptyState(ic, title, body, children = '') {
  return `<div class="lg-empty"><div class="ic">${icon(ic, { s: 26 })}</div><div class="lg-h2 lg-empty-title">${e(title)}</div>${body ? `<p class="lg-lead lg-empty-body">${e(body)}</p>` : ''}${children}</div>`;
}
export function loadingRows(rows = 6, cols = 6) {
  return `<div class="lg-card lg-loading" aria-busy="true" aria-label="Loading">${Array.from({ length: rows }, (_, i) => `<div class="lg-skel-row" style="grid-template-columns:1.6fr repeat(${cols},1fr)"><div class="lg-skel" style="width:${55 + (i * 13) % 35}%"></div>${Array.from({ length: cols }, (__, j) => `<div class="lg-skel end" style="width:${50 + ((i + j) * 17) % 40}%"></div>`).join('')}</div>`).join('')}</div>`;
}
const skel = (w, h = 12) => `<div class="lg-skel" style="width:${w};height:${h}px"></div>`;
export const pageHead = (title, lead, right = '') => `<div class="lg-head"><div class="lg-head-main"><h1 class="lg-h1">${e(title)}</h1>${lead ? `<p class="lg-lead">${e(lead)}</p>` : ''}</div>${right}</div>`;
function syncBanner(data) {
  const node = data?.node;
  if (!node?.secondary) return '';
  const at = P.timeLabel(node.asOf);
  const day = !node.asOf ? '' : P.localDayShort(node.asOf) === P.localDayShort(new Date().toISOString()) ? 'today' : `on ${P.localDayShort(node.asOf)}`;
  return banner('info', 'sync_alt', `<b class="lg-hi">Showing data as of ${e(at || 'the last sync')} ${e(day)}.</b> Imports run on your primary Orbit machine; this machine shows a copy and can't refresh it.${node.stale ? ' Primary unavailable · cached view.' : ''}`, 'status');
}

// ── shared context ─────────────────────────────────────────────────────────
function context(data) {
  const vendors = data?.vendors || [];
  const projectList = (data?.projects || []).filter(p => p !== OVERHEAD && p !== UNALLOCATED);
  const rules = data?.rules || [];
  const ruleOf = id => rules.find(r => r.id === id) || null;
  const projectName = id => String(id);
  const allLines = data?.aggregates || (data?.months?.length ? data.months.flatMap(m => m.lines || []) : data?.lines || []);
  return { data, vendors, projectList, rules, ruleOf, projectName,
    entries: P.entriesFromLines(data?.aggregates?.filter(r=>r.month===data.month) || data?.lines || [], { vendors }), allEntries: P.entriesFromLines(allLines, { vendors }),
    secondary: Boolean(data?.node?.secondary) };
}
const vendorSources = data => (data?.sources || []).filter(s => !P.isInternalSource(s.id) && !P.isSubscriptionSource(s.id));
function sourceActions(source, vendor) {
  const installed = vendor?.pollerInstalled === true && vendor.billingImportAvailable === true && !source.is_fixture;
  const ready = installed && Boolean(source.billing_ok) && Boolean(source.connection_ok) && Boolean(source.test_result?.billing?.available);
  return { installed, ready, poll: ready && Boolean(source.enabled) };
}
const monthTitle = (period, now = new Date()) => (period >= P.currentPeriod(now) ? `${P.monthName(period)} so far` : P.perLabel(period, true));

const NON_ACTUAL_LABEL = {advertising_reconciliation:'Advertising · provisional incurred costs; invoice/payment overlap unresolved',usage_value:'Usage / list-price value',covered_usage:'Subscription-covered usage value',prepaid_use:'Prepaid consumption value',expected_renewal:'Expected renewals',amount_estimate:'Amount estimates',unsupported_evidence:'Unconfirmed monetary evidence',practice_data:'Practice data',money_movement:'Transfers and payouts'};
function groupNonActual(entries) {
  const groups=new Map();
  for(const x of entries.filter(entry=>entry.financial_class!=='actual')) {
    const key=JSON.stringify([x.currency,x.exclusion_reason]);
    const row=groups.get(key) || {currency:x.currency,reason:x.exclusion_reason,amount_minor:0};
    row.amount_minor+=x.amount_minor;groups.set(key,row);
  }
  return [...groups.values()];
}
function nonActualPanel(data,source_id=null,{internal=false}={}) {
  const rows=data.non_actual || [];
  if(!rows.length)return '';
  const currencies=[...new Set(rows.filter(r=>r.amount_minor!==0).map(r=>r.currency))].sort();
  return `<details class="lg-supplement"><summary>${icon('chevron_right', {s:18,cls:'lg-supplement-chevron'})}<span><b>Usage values and expectations</b><span class="lg-supplement-note">Supplementary · excluded from actual spending</span></span></summary><div class="lg-supplement-body">
    <p class="lg-muted">These source values are not confirmed charges. Currencies are kept separate.</p>
    ${currencies.map(cur=>`<section class="lg-supplement-currency" aria-label="${e(cur)} source values">${eyebrow(e(cur))}<dl>${rows.filter(r=>r.currency===cur && r.amount_minor!==0).map(r=>`<div><dt>${e(NON_ACTUAL_LABEL[r.reason] || 'Unconfirmed evidence')}</dt><dd class="mono">${e(P.fmt(r.amount_minor,cur))}</dd></div>`).join('')}</dl></section>`).join('')}
    ${lineGroup({month:data.month,projection:'non_actual',...(data.project?{project:data.project}:{}),...(source_id?{source_id}:{}),...(internal?{internal:true}:{})},'Show source records')}</div></details>`;
}

// ── 1 · Fleet statement ─────────────────────────────────────────────────────
function periodSeg(month, ui) {
  const now = ui.now || new Date(), closed = P.lastClosedPeriod(now), cur = P.currentPeriod(now);
  const opt = (k, l) => `<button type="button" aria-pressed="${month === k}" class="${month === k ? 'on' : ''}" data-ledger-period="${e(k)}">${e(l)}</button>`;
  return `<div class="lg-period-controls"><div class="lg-seg" role="group" aria-label="Quick period">${opt(closed, P.monthName(closed))}${opt(cur, `${P.monthName(cur)} so far`)}</div>
    <label class="lg-in lg-month"><span class="lg-muted">Month</span><input type="month" data-ledger-month value="${e(month)}" aria-label="Month"></label></div>`;
}
function rowSubline(r, cur, digits) {
  const bits = [];
  if (r.estAmt) bits.push(`<span>est. amount <b>${e(P.fmt(r.estAmt, cur, { digits }))}</b></span>`);
  if (r.estAttr) bits.push(`<span>est. attribution <b>${e(P.fmt(r.estAttr, cur, { digits }))}</b></span>`);
  return bits.length ? `<div class="slot lg-rowsub">${bits.join('')}</div>` : '';
}
function statementGroup(st, ctx, ui) {
  const cur = st.currency, digits = P.currencyDigitsOf(cur);
  const trends = ctx.data.trends || [];
  const mapped = new Set((ctx.data.projectMap || []).map(m => m.orbit_project));
  const effective = st.basis === 'effective';
  const rows = st.rows.map(r => {
    const key = `${cur}|${st.basis}|${r.id}`, open = ui.expanded === key, isUn = r.id === UNALLOCATED, isOv = r.id === OVERHEAD;
    const vendorNames = Object.keys(r.vendors);
    const unmapped = !isUn && !isOv && !mapped.has(r.id) && vendorNames.length > 0 && vendorNames.every(v => v === 'Orbit AI & media' || v === 'Entered by you');
    const sub = isUn ? (r.any ? `${recordCount(r.lines.map(l=>l.e))} charges waiting for you` : 'Nothing waiting')
      : isOv ? 'Shared costs, by your rules'
        : unmapped ? '<span class="lg-chip dash xs">Unmapped</span>Orbit spend only'
          : `${vendorNames.length} ${vendorNames.length === 1 ? 'source' : 'sources'}`;
    const trend = trends.find(t => t.project === r.id && t.currency === cur && t.basis === st.basis)?.sparkline;
    const cells = CATS.map(c => {
      const cell = r.cells[c], na = r.na.find(u => u.category === c);
      if (na && !cell.n) return `<td>${fig({ na: true, naText: `not available<br>${e(na.label)}` })}</td>`;
      const mx = Math.max(1, ...st.rows.map(x => x.cells[c].minor));
      return `<td>${cell.n ? fig({ minor: cell.minor, cur, digits, amt: cell.amt, attr: cell.attr, size: 'sm' }) : '<span class="lg-dim slot">–</span>'}
        ${cell.n > 0 && cell.minor > 0 ? `<div class="slot lg-bar-slot"><span class="lg-bar c-${c}" style="width:${Math.max(6, Math.round((cell.minor / mx) * 56))}px"></span></div>` : ''}
        ${na ? `<div class="lg-dim slot lg-na-note">+ ${e(na.label)} not available</div>` : ''}</td>`;
    }).join('');
    const detail = open ? `<tr class="det"><td colspan="${CATS.length+3}"><div class="lg-det">
      ${isUn ? `<div class="lg-muted">${e(COPY.unallocatedNote)}</div>` : ''}
      <div class="lg-row wrap"><span class="lg-eyebrow">By vendor</span>
        ${Object.entries(r.vendors).map(([v, m]) => `<span class="lg-chip"><span>${e(v)}</span><span class="mono ${m < 0 ? '' : 'lg-pos'}">${e(P.fmt(m, cur, { signed: true, digits }))}</span></span>`).join('')}
        ${r.na.map(u => `<span class="lg-chip dash">${e(u.label)} · billing amounts unavailable</span>`).join('')}
        ${!r.any && !r.na.length ? '<span class="lg-muted">No charges this month.</span>' : ''}</div>
      <div class="lg-row">${isUn ? `<button type="button" class="lg-link" data-ledger-view="Unallocated &amp; rules">Decide where these go ${icon('arrow_forward', { s: 15 })}</button>`
        : isOv ? `<button type="button" class="lg-link" data-ledger-view="Unallocated &amp; rules">Review rules ${icon('arrow_forward', { s: 15 })}</button>`
          : `<button type="button" class="lg-link" data-ledger-open-project="${e(r.id)}">Open ${e(ctx.projectName(r.id))}'s statement ${icon('arrow_forward', { s: 15 })}</button>`}</div>
      ${ctx.data.aggregates ? lineGroup({month:ctx.data.month,project:r.id,currency:cur,basis:st.basis,projection:'actual'}) : ''}
    </div></td></tr>` : '';
    return `<tr class="click${isUn ? ' pin' : ''}" tabindex="0" aria-expanded="${open}" data-ledger-row="${e(key)}">
      <td><div class="lg-row tight">${icon(open ? 'expand_more' : 'chevron_right', { s: 16, cls: 'lg-muted' })}${appTile(r.id, ctx)}
        <div class="lg-rowname"><div class="lg-hi b">${e(ctx.projectName(r.id))}</div><div class="lg-rowmeta">${sub}</div></div></div></td>
      <td class="left">${spark(trend)}</td>${cells}
      <td>${r.any ? fig({ minor: r.net, cur, digits, signed: true, tone: 'auto', amt: P.rowAmt(r), attr: P.rowAttr(r), bold: true }) : '<span class="lg-dim slot">–</span>'}${rowSubline(r, cur, digits)}</td></tr>${detail}`;
  }).join('');
  return `<section class="lg-card lg-group" aria-label="Statement in ${e(P.currencyName(cur))}">
    <div class="lg-row lg-group-head"><span class="lg-chip amber mono">${e(cur)}</span><span class="lg-muted">Amounts in ${e(P.currencyName(cur))}. Never added to other currencies.</span>
      ${effective ? `<span class="lg-chip dash">List-price value ${aka('effective basis')} — not money you were billed; kept apart from billed amounts</span>` : ''}</div>
    <div class="lg-tbl-wrap"><table class="lg-tbl fleet"><thead><tr><th class="c-app">App</th><th class="left c-spark">90 days</th>${CATS.map(c => `<th><span class="lg-th-cat"><span class="lg-catdot c-${c}"></span>${e(CAT_LABEL[c])}</span></th>`).join('')}<th class="c-net">Net<div class="lg-th-sub">earned − spent</div></th></tr></thead>
    <tbody>${rows}
      <tr class="tot"><td><b class="lg-hi">All apps</b><div class="lg-rowmeta">incl. Overhead &amp; Unallocated</div></td><td></td>
        ${CATS.map(c => `<td>${st.tot.cells[c].n ? fig({ minor: st.tot.cells[c].minor, cur, digits, amt: st.tot.cells[c].amt, attr: st.tot.cells[c].attr, size: 'sm', bold: true }) : '<span class="lg-dim slot">–</span>'}</td>`).join('')}
        <td>${fig({ minor: st.tot.net, cur, digits, signed: true, tone: 'auto', amt: P.rowAmt(st.tot), attr: P.rowAttr(st.tot), bold: true, size: 'lg' })}</td></tr>
      <tr class="subt"><td colspan="${CATS.length+3}">${subTotals(st.tot.estAmt, st.tot.estAttr, cur, digits)}</td></tr>
    </tbody></table></div></section>`;
}
function moneyFlow(st) {
  const cur = st.currency, digits = P.currencyDigitsOf(cur), earned = st.tot.cells.revenue.minor;
  const cats = P.COST_CATS.map(c => [c, st.tot.cells[c].minor]).filter(([, m]) => m > 0);
  const spent = cats.reduce((s, [, m]) => s + m, 0), max = Math.max(earned, spent, 1);
  const bar = (inner, pct) => `<div class="lg-flowbar"><div class="lg-flowfill" style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%">${inner}</div></div>`;
  return `<div class="lg-card lg-flow"><div class="lg-flow-bars">
    <div class="lg-row"><span class="lg-flow-label">Earned</span>${bar(earned > 0 ? '<div class="lg-seg-fill c-revenue"></div>' : '', (earned / max) * 100)}${st.tot.cells.revenue.n ? `<span class="mono lg-hi lg-flow-amt">${e(P.fmt(earned, cur, { digits }))}</span>` : '<span class="lg-muted lg-flow-amt">no revenue recorded</span>'}</div>
    <div class="lg-row"><span class="lg-flow-label">Spent</span>${bar(cats.map(([c, m]) => `<div class="lg-seg-fill c-${c}" style="flex:${m}" title="${e(CAT_LABEL[c])}"></div>`).join(''), (spent / max) * 100)}<span class="mono lg-hi lg-flow-amt">${e(P.fmt(spent, cur, { digits }))}</span></div>
    <div class="lg-row wrap lg-flow-key">${cats.map(([c, m]) => `<span class="lg-row tight"><span class="lg-catdot c-${c}"></span>${e(CAT_LABEL[c])} <span class="mono lg-muted">${e(P.fmt(m, cur, { short: true, digits }))}</span></span>`).join('')}</div></div>
    <div class="lg-flow-net"><span class="lg-eyebrow">Net · ${e(cur)}</span>${fig({ minor: st.tot.net, cur, digits, signed: true, bold: true, size: 'xl', tone: 'auto', amt: P.rowAmt(st.tot), attr: P.rowAttr(st.tot) })}
      <span class="lg-muted">${st.tot.net >= 0 ? 'more came in than went out' : 'more went out than came in'}</span>${subTotalsInline(st.tot.estAmt, st.tot.estAttr, cur, digits)}</div></div>`;
}
function whatChangedCard(ctx, st) {
  const list = P.whatChanged(ctx.allEntries, st.period, st.currency);
  if (!list.length) return '';
  const digits = P.currencyDigitsOf(st.currency);
  return `<section class="lg-card lg-changes"><div class="lg-row">${icon('trending_up', { s: 18, cls: 'lg-amber' })}<b class="lg-hi">What changed since ${e(P.monthName(P.previousPeriod(st.period)))}</b><span class="lg-muted">Each app compared with its own last month · changes over ${e(P.fmt(300, st.currency, { short: true, digits }))}</span></div>
    <div class="lg-changes-grid">${list.map(x => {
      const rev = x.c === 'revenue', good = rev ? x.d > 0 : x.d < 0, pct = x.before ? Math.round((x.d / x.before) * 100) : null;
      const what = rev ? (x.d > 0 ? 'earned more' : 'earned less') : x.before ? (x.d > 0 ? `spent more on ${CAT_LABEL[x.c]}` : `spent less on ${CAT_LABEL[x.c]}`) : `started paying for ${CAT_LABEL[x.c]}`;
      return `<div class="lg-change">${appTile(x.p, ctx, 26)}<div><div><b class="lg-hi">${e(ctx.projectName(x.p))}</b> ${e(what)}</div>
        <div class="lg-row tight"><span class="mono b ${good ? 'lg-pos' : 'lg-neg'}">${e(P.fmt(x.d, st.currency, { signed: true, digits }))}</span><span class="lg-muted">${pct != null ? `${pct > 0 ? '+' : ''}${pct}% · ${e(P.fmt(x.before, st.currency, { short: true, digits }))} → ${e(P.fmt(x.now, st.currency, { short: true, digits }))}` : 'new this month'}</span></div></div></div>`;
    }).join('')}</div></section>`;
}
function firstTour(step, ctx, st) {
  const worst = st.rows.find(r => r.id !== OVERHEAD && r.id !== UNALLOCATED && r.any);
  const inv = ctx.entries.find(x => x.amount_fidelity === 'invoice'), est = ctx.entries.find(x => x.amount_fidelity !== 'invoice');
  const ruled = ctx.entries.find(x => x.allocations.some(a => a.allocation_fidelity === 'rule'));
  const steps = [
    ['Every app gets one row', `Apps losing money are at the top. <b class="lg-hi">Net</b> is what came in minus what went out — green means you came out ahead.`,
      worst ? `<span class="lg-row">${appTile(worst.id, ctx, 24)}${fig({ minor: worst.net, cur: st.currency, signed: true, tone: 'auto', bold: true, showMarks: false })}</span>` : ''],
    ['The first mark: how sure is the amount?', `${amtGlyph('invoice')} means a real bill. ${amtGlyph('estimated')} means the vendor's own guess — the dotted line under the number is your reminder it can still change.`,
      `<span class="lg-row">${inv ? fig({ minor: inv.amount_minor, cur: inv.currency, amt: 'invoice', attr: inv.allocations[0]?.allocation_fidelity || null }) : ''}${est ? fig({ minor: est.amount_minor, cur: est.currency, amt: est.amount_fidelity, attr: est.allocations[0]?.allocation_fidelity || null }) : ''}</span>`],
    ['The second mark: how sure is the app?', `${attrGlyph('vendor')} means the vendor said which app. ${attrGlyph('rule')} means Orbit split it using a rule you can change in <b class="lg-hi">Unallocated &amp; rules</b>.`,
      ruled ? `<span class="lg-row">${fig({ minor: ruled.amount_minor, cur: ruled.currency, amt: ruled.amount_fidelity, attr: 'rule' })}<span class="lg-subt left"><span>of which <b>${e(P.fmt(ruled.allocations.filter(a => a.allocation_fidelity === 'rule').reduce((s, a) => s + a.amount_minor, 0), ruled.currency))}</b> estimated attribution</span></span></span>` : ''],
  ];
  const [t, body, ex] = steps[step - 1];
  return `<section class="lg-tour" aria-label="How to read your first statement"><div class="lg-tour-main"><div class="lg-row"><span class="lg-chip amber">Your first statement · ${step} of 3</span><span class="lg-sp"></span>
      ${[1, 2, 3].map(i => `<span class="lg-tour-dot${i === step ? ' on' : ''}${i <= step ? ' done' : ''}"></span>`).join('')}</div>
    <b class="lg-hi lg-tour-title">${e(t)}</b><span>${body}</span></div>${ex ? `<div class="lg-tour-ex">${ex}</div>` : ''}
    <div class="lg-tour-actions">${btn(step < 3 ? 'Next' : 'Got it', { kind: 'primary', ic: step < 3 ? 'arrow_forward' : 'check', attrs: 'data-ledger-tour="next"' })}${btn('Skip', { attrs: 'data-ledger-tour="skip"' })}</div></section>`;
}
function provisionalBanner(ctx) {
  const bySource = new Map();
  for (const x of ctx.entries) { const s = bySource.get(x.source_id) || []; s.push(x); bySource.set(x.source_id, s); }
  const total = bySource.size, final = [...bySource.values()].filter(list => list.every(x => x.finality === 'final')).length;
  const expected = ctx.entries.filter(x => x.amount_fidelity === 'expected').length;
  const month = P.monthName(ctx.data.month);
  return banner('warn', 'hourglass_top', `<b class="lg-hi">${e(month)} isn't finished.</b> ${final} of ${total} sources have sent a final number; the rest are running estimates${expected ? `, and ${expected} renewal${expected === 1 ? ' is' : 's are'} still expected` : ''}. Everything here will move until early ${e(P.monthName(P.nextPeriod(ctx.data.month)))}.`);
}
export function fleetStatements(data) {
  const ctx = context(data);
  const na = (data.unavailable || []).map(u => ({ ...u, category: ctx.vendors.find(v => v.id === u.vendor)?.column || 'infra', label: P.vendorName(u.vendor, ctx.vendors) }));
  const keys = P.statementKeys(ctx.entries.filter(x=>x.financial_class==='actual'), data.month);
  return keys.map((k, i) => P.computeStatement(ctx.entries, data.month, k.currency, { basis: k.basis, projects: ctx.projectList, scopeProject:data.project || null, unavailable: i === 0 ? na : [] }))
    .filter(st => st.rows.some(r => r.any));
}
export function renderFleet(input, ui = {}) {
  const now = ui.now || new Date();
  const data = { ...input, month: input?.month || P.lastClosedPeriod(now) };
  const ctx = context(data);
  const provisional = data.month >= P.currentPeriod(now);
  const groups = fleetStatements(data);
  const anyHistory = (data.months || []).length > 0 || (data.trends || []).some(t => t.sparkline?.points?.length);
  const installEmpty = data.empty && !anyHistory && !(data.sources || []).length && !(data.non_actual || []).length && data.financial_coverage?.status!=='complete';
  const lead = `${P.perLabel(data.month, true)} · ${provisional ? 'so far · ' : ''}actual income and expenses · per currency`;
  const canRefresh = !ctx.secondary && vendorSources(data).some(s => sourceActions(s, ctx.vendors.find(v => v.id === s.vendor)).poll);
  const right = `<div class="lg-statement-controls">${periodSeg(data.month, ui)}<div class="lg-header-actions">${btn('Export', { ic: 'download', attrs: 'data-ledger-export', disabled: !groups.length })}${btn('Refresh', { ic: 'refresh', attrs: 'data-ledger-refresh', disabled: !canRefresh, title: ctx.secondary ? 'Refresh runs on your primary Orbit machine' : !canRefresh ? 'Connect and turn on a source to refresh it' : '' })}</div></div>`;
  const head = `<header class="lg-head lg-statement-head"><div class="lg-head-main"><h1 class="lg-h1">Statement</h1><p class="lg-lead">${e(lead)}</p></div>${right}</header>`;
  if (installEmpty) return head + syncBanner(data) + `<div class="lg-card">${emptyState('receipt_long', COPY.emptyTitle, COPY.emptyBody, `<div class="lg-callout">${icon('power', { s: 22, cls: 'lg-amber' })}<div class="lg-callout-body"><b class="lg-hi">Connect your first source</b><div class="lg-muted">A payments account shows what you earn; a host shows what you spend. Either is a good start.</div></div>${btn('Choose a source', { kind: 'primary', sm: false, ic: 'add', attrs: 'data-ledger-view="Connections"' })}</div>`)}</div>`;
  if (!groups.length) {
    const recorded = (data.trends || []).filter(t => t.sparkline?.points?.length);
    const complete = data.financial_coverage?.status==='complete';
    const action = complete ? '' : btn('Review Connections', {kind:'tinted',sm:false,ic:'power',attrs:'data-ledger-view="Connections"'});
    return head + syncBanner(data) + `<section class="lg-flat lg-financial-state" aria-label="Actual financial state">${emptyState(complete ? 'task_alt' : 'event_busy', complete ? 'No charges in this complete report' : 'No actual expense has been confirmed', complete ? `Recorded billing sources reported no charges in ${P.perLabel(data.month,true)}. This covers only those sources.` : 'Billing coverage is incomplete. Review Connections to check billing access. Usage values and expected renewals are not evidence of a charge.', action)}
      ${recorded.length ? `<div class="lg-trend-list"><div class="lg-eyebrow">Recorded in the 90 days before</div>${recorded.map(t => `<div class="lg-row">${appTile(t.project, ctx, 22)}<span class="lg-hi">${e(ctx.projectName(t.project))}</span><span class="mono lg-muted">${e(t.currency)}</span><span class="lg-sp"></span>${spark(t.sparkline, { w: 120, h: 22 })}</div>`).join('')}<div class="lg-muted">Each dot is a day with a recorded charge. Days without a dot have no record — they are not zero.</div></div>` : ''}</section>${nonActualPanel(data)}`;
  }
  const first = groups.find(g=>g.basis==='billed');
  const internalOnly = !vendorSources(data).length;
  const focal = internalOnly ? null : P.focalSentence(first, { projectName: ctx.projectName, provisional });
  const internalSpend = internalOnly ? -first.tot.net : 0;
  const showTour = ui.tourStep && !provisional;
  return head + `<div class="lg-stack">${syncBanner(data)}${showTour ? firstTour(ui.tourStep, ctx, first) : ''}${provisional ? provisionalBanner(ctx) : ''}
    ${internalOnly ? `<div class="lg-callout wide">${icon('power', { s: 22, cls: 'lg-amber' })}<div class="lg-callout-body"><b class="lg-hi">No vendors connected yet</b><div class="lg-muted">${e(COPY.internalOnly)}</div></div>${btn('Choose a source', { kind: 'primary', sm: false, ic: 'add', attrs: 'data-ledger-view="Connections"' })}</div>` : ''}
    <div class="lg-focal">${internalOnly ? `<span class="lg-focal-lead">Orbit's own AI and media cost <span class="mono">${e(P.fmt(internalSpend, first.currency))}</span> across your apps in ${e(P.monthName(data.month))}.</span>`
      : `<span class="lg-focal-lead">${e(focal.lead)}</span>${focal.follow ? `<span class="lg-muted">${e(focal.follow)}</span>` : ''}`}</div>
    ${groups.map(st=>moneyFlow(st)).join('')}${!provisional && !internalOnly && !showTour ? whatChangedCard(ctx, first) : ''}
    ${data.financial_coverage?.status!=='complete' ? banner('info','info','Billing coverage is incomplete. These are confirmed recorded expenses, not a complete account of all spending.') : ''}
    ${legend({ open: ui.legendOpen })}
    ${groups.map(st => statementGroup(st, ctx, ui)).join('')}${nonActualPanel(data)}
    <div class="lg-row lg-muted lg-foot">${icon('balance', { s: 16 })}<span class="lg-sp">Every imported amount for ${e(provisional ? `${P.monthName(data.month)} so far` : P.monthName(data.month))} is accounted for exactly once. ${e(COPY.conservation.split('. ')[1])}</span>
      <button type="button" class="lg-link" data-ledger-view="Unallocated &amp; rules">Review rules ${icon('arrow_forward', { s: 15 })}</button></div></div>`;
}

// ── 2 · Vendor view ─────────────────────────────────────────────────────────
const t24 = iso => (iso ? `<time datetime="${e(iso)}">${e(P.localDayShort(iso) || P.dayShort(iso.slice(0, 10)))}, ${e(P.timeLabel(iso) || iso.slice(11, 16))}</time>` : 'never');
function lineGroup(args,label='Show source records') {
  return `<div data-ledger-page role="region" aria-label="Ledger source records" tabindex="-1">${btn(label,{ic:'expand_more',attrs:`data-ledger-lines="${e(JSON.stringify(args))}"`})}</div>`;
}
export async function loadLedgerLineGroup(button,data,choices={}) {
  const slot=button.closest('[data-ledger-page]'),args=JSON.parse(button.dataset.ledgerLines);
  if(!slot)return;
  const hadFocus=slot.contains(globalThis.document?.activeElement);
  slot.setAttribute('aria-busy','true');
  button.disabled=true;
  try {
    const query=new URLSearchParams(Object.entries(args).filter(([,v])=>v!=null));
    const response=await fetch(`/api/ledger/lines?${query}`),page=await response.json();
    if(!response.ok)throw new Error(page.error || `HTTP ${response.status}`);
    slot._ledgerLines=page.lines;
    const ctx=context(data);
    slot.innerHTML=page.lines.map(line=>line.project===UNALLOCATED?unallocItem(P.entriesFromLines([line],{vendors:ctx.vendors})[0],ctx,choices):renderAllocation(line,data)).join('') || '<p class="lg-muted">No source records in this group.</p>';
    const controls=`<div class="lg-row wrap">${args.after?btn('First page',{attrs:`data-ledger-lines="${e(JSON.stringify({...args,after:0}))}"`}):''}${page.next?btn('Next page',{ic:'arrow_forward',attrs:`data-ledger-lines="${e(JSON.stringify({...args,after:page.next}))}"`}):''}<span class="lg-muted" data-ledger-page-label>${page.lines.length} source records on this page</span></div>`;
    slot.insertAdjacentHTML('beforeend',controls);
    slot.dataset.ledgerAfter=String(args.after || 0);
    // The initiating button was replaced. Keep keyboard focus in its page,
    // without moving focus back if the user left while the read was pending.
    if(hadFocus && (!document.activeElement || document.activeElement===document.body || slot.contains(document.activeElement)))slot.focus();
  } catch(error) {
    button.disabled=false;
    slot.querySelector('[role="alert"]')?.remove();
    slot.insertAdjacentHTML('beforeend',`<p role="alert">${e(error.message)}</p>`);
  } finally {slot.setAttribute('aria-busy','false');}
}
function monthBlock(title, period, ctx, opts = {}) {
  const aggregateRows=period.aggregates || (ctx.data.aggregates?.filter(r=>r.month===period.period && r.source_id===opts.source_id));
  if (period.coverage === 'not_imported' && !aggregateRows?.length && !period.lines?.length) return `<div class="lg-month-block">${eyebrow(e(title))}<div class="lg-fig na lg-notimported">Not imported</div></div>`;
  const allEntries = P.entriesFromLines(aggregateRows || period.lines || [], { vendors: ctx.vendors });
  const entries=allEntries.filter(x=>x.financial_class==='actual');
  const nonActual=nonActualPanel({non_actual:groupNonActual(allEntries),month:period.period},opts.source_id,{internal:!opts.source_id});
  if (!entries.length) return `<div class="lg-month-block">${eyebrow(e(title))}<div class="lg-muted lg-nothing">No actual expense has been confirmed.</div>${nonActual}</div>`;
  const agg = P.sourceMonth(entries);
  const multi = Object.keys(agg).length > 1;
  return `<div class="lg-month-block wide">${eyebrow(e(title))}${Object.entries(agg).map(([cur, g]) => {
    const single = !aggregateRows && g.entries.length === 1 ? g.entries[0] : null, digits = P.currencyDigitsOf(cur);
    if (single) return `<div class="lg-month-cur"><div class="lg-row tight"><span class="lg-head-sentence">${e(P.headSentence(single, opts.label || single.label))}</span>${marks(single.amount_fidelity, P.weakest(g.attr, ATTR_ORDER))}</div>
      <span class="lg-alloc">${e(P.allocSentence(single, { projectName: ctx.projectName, ruleOf: ctx.ruleOf, label: opts.label || single.label }))}</span></div>`;
    const weak = P.weakest(g.amt, AMT_ORDER);
    return `<div class="lg-month-cur"><div class="lg-row tight">${multi ? `<span class="lg-chip amber mono xs">${e(cur)}</span>` : ''}
        <span class="lg-head-sentence">${g.rev ? `${e(P.fmt(g.rev, cur, { short: true, digits }))} earned` : `${e(P.fmt(g.minor, cur, { short: true, digits }))} ${e(P.AMT_WORD[weak] || 'recorded')}`}</span>${marks(weak, P.weakest(g.attr, ATTR_ORDER))}
        ${g.rev > 0 && g.minor > 0 ? `<span class="lg-muted">· ${e(P.fmt(g.minor, cur, { digits }))} in fees</span>` : ''}</div>
      ${subTotalsInline(g.estAmt, g.estAttr, cur, digits)}
      <div class="lg-row wrap tight">${Object.entries(g.split).map(([p, m]) => `<span class="lg-chip${p === UNALLOCATED ? ' dash' : ''}"><span class="lg-dot ${tileClass(p, ctx)}"></span>${e(ctx.projectName(p))} <span class="mono">${e(P.fmt(m, cur, { digits }))}</span></span>`).join('')}</div>
      ${aggregateRows ? lineGroup({month:period.period,currency:cur,projection:'actual',...(opts.source_id?{source_id:opts.source_id}:{internal:true})},`Show ${recordCount(g.entries)} financial records`) : `<details class="lg-lines"><summary class="lg-link">${icon('expand_more', { s: 15 })}Show ${g.entries.length} lines</summary><div class="lg-lines-body">${g.entries.map(x => `<div class="lg-line-mini"><div class="lg-row tight"><b class="lg-hi">${e(x.description)}</b>${fig({ minor: x.amount_minor, cur, digits, amt: x.amount_fidelity, attr: x.allocations[0]?.allocation_fidelity || null, size: 'sm' })}</div><span class="lg-muted">${e(P.allocSentence(x, { projectName: ctx.projectName, ruleOf: ctx.ruleOf }))}</span></div>`).join('')}</div></details>` }</div>`;
  }).join('')}${nonActual}</div>`;
}
function supersededStrip(row, ctx) {
  const sub = (ctx.data.subscriptions || []).find(s => (s.occurrences || []).some(o => o.entry_id === row.id));
  const digits = row.digits ?? P.currencyDigitsOf(row.currency);
  const billAttr = P.weakest(row.bill_allocation_fidelity || [], ATTR_ORDER), expAttr = P.weakest(row.allocation_fidelity || [], ATTR_ORDER);
  return `<div class="lg-superseded"><span class="lg-row tight lg-muted">${marks('expected', expAttr)}<s class="mono">${e(P.fmt(row.amount_minor, row.currency, { short: true, digits }))}</s> expected ${e(P.dayShort(row.period_start))}${sub ? ` · ${e(sub.vendor)}` : ''} · ${e(COPY.expectedLine)}</span>${icon('arrow_forward', { s: 14, cls: 'lg-muted' })}
    <span class="lg-row tight">${marks(row.bill_fidelity, billAttr)}<b class="mono lg-hi">${e(P.fmt(row.bill_minor, row.currency, { short: true, digits }))}</b> ${e(P.AMT_WORD[row.bill_fidelity] || 'recorded')} replaced it</span></div>`;
}
function technicalReading(source) {
  const b = source.test_result?.billing;
  if (!b) return '';
  return `<details class="lg-tech"><summary class="lg-link">${icon('expand_more', { s: 15 })}How Ledger reads this account</summary><dl class="lg-dl">
    ${b.status ? `<dt>What the vendor reported</dt><dd>${e(b.status)}</dd>` : ''}${b.path ? `<dt>Billing path</dt><dd class="mono">${e(b.path)}</dd>` : ''}
    <dt>Amount field</dt><dd class="mono">${e(b.amount_field || 'not recorded')}</dd><dt>Rate version</dt><dd class="mono">${e(b.rate_version || 'none')}</dd><dt>Finality</dt><dd class="mono">${e(b.finality_marker || 'not recorded')}</dd></dl></details>`;
}
function backfillDialog(source, enabled) {
  const now = new Date(), months = [];
  let p = P.previousPeriod(P.previousPeriod(P.currentPeriod(now)));
  for (let i = 0; i < 6; i++) { months.push(p); p = P.previousPeriod(p); }
  // The form holds only its fields and submit, so its first button is the action.
  return `<dialog class="lg-modal" data-ledger-dialog="backfill-${e(source.id)}" aria-label="Load older months"><div class="lg-modal-card">
    <div class="lg-modal-head"><div><b class="lg-hi lg-modal-title">Load older months from ${e(source.display_name || source.vendor)}</b><div class="lg-muted">Ledger keeps the last 35 days up to date by itself. Older months load once, when you ask.</div></div>${btn('', { ic: 'close', attrs: 'data-ledger-close aria-label="Close"' })}</div>
    <form data-ledger-form="backfill"><input type="hidden" name="id" value="${e(source.id)}"><div class="lg-modal-body"><div class="lg-form-row"><label class="lg-field"><span>From</span><input class="lg-in" type="month" name="from" required value="${e(months.at(-1))}"></label><label class="lg-field"><span>To</span><input class="lg-in" type="month" name="to" required value="${e(months[0])}"></label></div>
      ${banner('', 'rule', 'Uses the same checks as the nightly import, and your current rules split the charges. A month only appears once every page of it was read — never a partial number. Up to 13 months.')}</div>
    <div class="lg-modal-foot"><span class="lg-sp"></span><button class="lg-btn sm primary"${enabled ? '' : ' disabled'}>${icon('history', { s: 14 })}Load months</button></div></form>
    <div class="lg-modal-foot lg-modal-foot-tail">${btn('Cancel', { attrs: 'data-ledger-close' })}</div></div></dialog>`;
}
function sourceCard(source, ctx, ui) {
  const vendor = ctx.vendors.find(v => v.id === source.vendor);
  const name = source.display_name || P.vendorName(source.vendor, ctx.vendors);
  const can = sourceActions(source, vendor);
  const unavailable = Boolean(source.connection_ok) && !source.billing_ok;
  const scheduled = can.poll && !source.last_run && !source.last_success;
  const failed = Boolean(source.last_error);
  const refreshing = Boolean(source.refreshing) || ui.refreshing?.has(source.id);
  const scope = [source.account_kind ? (source.account_kind === 'organization' ? 'Organization account' : 'Personal account') : null,
    source.source_mode === 'test' ? 'Practice data (test mode)' : null, source.vendor_account].filter(Boolean).join(' · ');
  const [cur, prev] = source.periods || [];
  const refreshBtn = refreshing ? btn('Refreshing…', { ic: 'progress_activity', disabled: true })
    : btn(scheduled ? 'Run now' : 'Refresh', { kind: scheduled ? 'tinted' : '', ic: scheduled ? 'play_arrow' : 'refresh', attrs: `data-ledger-source-refresh="${e(source.id)}"`, disabled: !can.poll || ctx.secondary, title: !can.poll ? 'Check the key and turn on daily import first' : '' });
  return `<article class="lg-card lg-source" aria-label="${e(name)}">
    <div class="lg-row top">${`<div class="lg-vtile">${e(name[0]?.toUpperCase() || '?')}</div>`}<div class="lg-grow"><div class="lg-hi lg-card-title">${e(unavailable ? COPY.unavailableTitle(P.vendorName(source.vendor, ctx.vendors)) : scheduled ? `${name} · connected` : name)}</div>
      <div class="lg-muted">${unavailable ? e(vendor?.billingUnavailableExplanation || '') : scheduled ? 'Connected. Nothing has been imported yet.' : `${e(scope)}${source.currencies?.length ? ` · ${e(source.currencies.join(' and '))}` : ''}`}</div></div>${refreshBtn}</div>
    ${caps(source, { noun: vendor?.resourceNoun })}
    ${refreshing ? banner('info', 'progress_activity', `<b class="lg-hi">Already refreshing</b> — an import started at ${e(P.timeLabel(source.refreshing?.since) || 'just now')}. Pressing Refresh again won't start a second one. The numbers below stay as they are until it finishes.`, 'status') : ''}
    ${scheduled ? banner('', 'schedule', `<b class="lg-hi">${e(COPY.firstImport(P.LEDGER_SCHEDULE_TIME))}</b> · Run now to import the recent months immediately.`)
      : failed && !unavailable ? banner('err', 'error', `<b class="lg-hi">The last import failed${source.last_run ? ` at ${t24(source.last_run)}` : ''}.</b> ${e(P.vendorName(source.vendor, ctx.vendors))} answered: <span class="mono">${e(source.last_error)}</span>. Nothing from that run was kept — the figures below are the last complete import. Likely fix: press Refresh to try again; if it keeps failing, Check the key's minimum scope in Connections.`, 'alert') : ''}
    <div class="lg-row top lg-months">${cur ? monthBlock(monthTitle(cur.period), cur, ctx, {source_id:source.id}) : ''}${prev ? monthBlock(monthTitle(prev.period), prev, ctx, {source_id:source.id}) : ''}
      ${unavailable ? `<button type="button" class="lg-link end" data-ledger-view="Connections">What would fix this</button>` : ''}</div>
    ${(source.superseded || []).map(row => supersededStrip(row, ctx)).join('')}
    ${technicalReading(source)}
    ${source.vendor==='marketing' ? banner('warn','receipt_long','Advertising reports incurred costs, with settlement unproven. Invoice/payment reconciliation is unresolved, so these records are excluded from actual expenses. Campaigns and account remainders remain available in bounded source records.') + (source.marketing || []).map(p=>`<details class="lg-tech"><summary class="lg-link">${e(p.period)} · stored account coverage · revision ${e(p.revision)}</summary><div class="lg-col">${p.coverage.map(d=>`<span class="lg-muted">${e(d.reportingDay)} · ${e(d.state)} · ${e(d.currency)} · ${e(d.accountTimezone)}${d.lastRefresh?` · last attempt ${e(d.lastRefresh.state)}`:''}</span>`).join('')}</div></details>`).join('') : ''}
    <hr class="lg-hr">
    <div class="lg-row bottom wrap"><div>${eyebrow('Months imported')}${coverageStrip(source.coverage_months || (source.periods || []).map(x => ({ period: x.period, status: x.coverage })).reverse())}</div>
      <button type="button" class="lg-link end" data-ledger-open-dialog="backfill-${e(source.id)}"${can.poll ? '' : ' disabled'}>${icon('history', { s: 15 })}Load older months</button>
      <span class="lg-sp"></span><span class="lg-muted lg-right">Last successful import<br><span class="mono lg-hi">${source.last_success ? t24(source.last_success) : 'none yet'}</span></span></div>
    ${backfillDialog(source, can.poll)}</article>`;
}
function internalCard(sources, ctx) {
  const periods = [0, 1].map(i => {
    const list = sources.map(s => s.periods?.[i]).filter(Boolean);
    if (!list.length) return null;
    const status = list.every(p => p.coverage === 'complete') ? 'complete' : list.some(p => p.coverage !== 'not_imported') ? 'partial' : 'not_imported';
    return { period: list[0].period, coverage: status, ...(ctx.data.aggregates?{aggregates:ctx.data.aggregates.filter(r=>r.month===list[0].period && P.isInternalSource(r.source_id))}:{lines:list.flatMap(p=>p.lines || [])}) };
  }).filter(Boolean);
  const last = sources.map(s => s.last_success).filter(Boolean).sort().at(-1);
  const cov = (sources[0]?.coverage_months || []).map((m, i) => {
    const all = sources.map(s => s.coverage_months?.[i]?.status || 'not_imported');
    return { period: m.period, status: all.every(x => x === 'complete') ? 'complete' : all.some(x => x !== 'not_imported') ? 'partial' : 'not_imported' };
  });
  return `<article class="lg-card lg-source" aria-label="Orbit AI &amp; media"><div class="lg-row top"><div class="lg-vtile">${icon('smart_toy', { s: 18 })}</div><div class="lg-grow"><div class="lg-hi lg-card-title">Orbit AI &amp; media</div><div class="lg-muted">Recorded AI and media expenses and usage values</div></div></div>
    <div class="lg-row top lg-months">${periods.map(p => monthBlock(monthTitle(p.period), p, ctx, { label: 'Orbit AI & media' })).join('')}</div><hr class="lg-hr">
    <div class="lg-row bottom wrap"><div>${eyebrow('Months imported')}${coverageStrip(cov)}</div><span class="lg-sp"></span><span class="lg-muted lg-right">Last successful import<br><span class="mono lg-hi">${last ? t24(last) : 'none yet'}</span></span></div></article>`;
}
export function renderVendors(data, ui = {}) {
  const ctx = context(data);
  const vendorList = vendorSources(data), internal = (data.sources || []).filter(s => P.isInternalSource(s.id));
  const anyPoll = vendorList.some(s => sourceActions(s, ctx.vendors.find(v => v.id === s.vendor)).poll);
  const head = pageHead('Vendors', P.SCREEN_LEADS.vendors, vendorList.length ? btn('Refresh all', { ic: 'refresh', attrs: 'data-ledger-refresh', disabled: !anyPoll || ctx.secondary }) : '');
  if (!vendorList.length && !internal.length) return head + `<div class="lg-card">${emptyState('storefront', 'No sources connected', "Vendors appear here once you connect them. Orbit's own AI and media spend shows up as soon as an agent runs.", btn('Go to Connections', { kind: 'primary', sm: false, ic: 'power', attrs: 'data-ledger-view="Connections"' }))}</div>`;
  const order = id => { const i = ctx.vendors.findIndex(v => v.id === id); return i < 0 ? 99 : i; };
  return head + syncBanner(data) + legend({ open: ui.legendOpen }) + `<div class="lg-grid vendors">${[...vendorList].sort((a, b) => order(a.vendor) - order(b.vendor) || a.id.localeCompare(b.id)).map(s => sourceCard(s, ctx, ui)).join('')}${internal.length ? internalCard(internal, ctx) : ''}</div>`;
}

// ── 3 · App statement / Costs tab ───────────────────────────────────────────
function lineRow({ e: x, a }, ctx, narrow) {
  const rev = x.category === 'revenue', digits = x.digits ?? P.currencyDigitsOf(x.currency);
  const share = a.amount_minor !== x.amount_minor ? `${P.fmt(a.amount_minor, x.currency, { digits })} of ${P.fmt(x.amount_minor, x.currency, { digits })}` : null;
  const net = a.net_minor ?? (rev ? a.amount_minor : -a.amount_minor);
  const amountDetail = [x.amount_field ? `Field <span class="mono">${e(x.amount_field)}</span>` : null, x.quantity ? `${e(x.quantity)} ${e(x.unit || '')}` : null,
    x.rate_version ? `rates <span class="mono">${e(x.rate_version)}</span>` : null, e(x.finality)].filter(Boolean).join(' · ');
  return `<details class="lg-linerow${narrow ? ' narrow' : ''}"><summary>
      <span class="lg-line-main"><span class="lg-row tight between"><b class="lg-hi">${e(x.label)}</b>${narrow ? fig({ minor: net, cur: x.currency, digits, signed: true, amt: x.amount_fidelity, attr: a.allocation_fidelity, showMarks: false, bold: true, tone: rev ? 'pos' : null }) : ''}</span>
        <span class="lg-muted lg-ellipsis">${x.financial_class==='actual' ? '' : 'Non-actual · '}${e(x.description)}${share ? ` · ${e(share)} assigned` : ''}</span></span>
      ${narrow ? '' : `<span class="lg-muted lg-row tight"><span class="lg-catdot c-${e(x.category)}"></span>${e(CAT_LABEL[x.category] || 'Other')}</span>`}
      ${markTags(x.amount_fidelity, a.allocation_fidelity, (a.rule_id && ctx.ruleOf(a.rule_id)?.basis) || a.basis)}
      ${narrow ? '' : `<span class="lg-right">${fig({ minor: net, cur: x.currency, digits, signed: true, amt: x.amount_fidelity, attr: a.allocation_fidelity, showMarks: false, bold: true, tone: rev ? 'pos' : null })}</span>${icon('expand_more', { s: 16, cls: 'lg-muted lg-chev' })}`}
    </summary><div class="lg-line-detail"><div>${eyebrow('The amount')}${e(x.financial_evidence?'Provider-reported provisional incurred cost; settlement unproven. Invoice/payment overlap unresolved.':COPY.amtLong[x.amount_fidelity] || '')} <span class="lg-muted">${amountDetail}</span>${x.financial_evidence?`<dl class="lg-dl">${[['Platform/account',`${x.financial_evidence.provider} / ${x.financial_evidence.accountRef}`],['Campaign',x.financial_evidence.externalCampaignRef || 'Account remainder (Unallocated)'],['Reporting timezone',x.financial_evidence.accountTimezone],['Provider period',`${x.financial_evidence.periodStart} – ${x.financial_evidence.periodEndExclusive}`],['Source microcurrency',x.financial_evidence.evidence.sourceAmount],['Rounding adjustment',x.financial_evidence.evidence.roundingAdjustmentMicros],['Source updated',x.financial_evidence.sourceUpdatedAt || 'unknown'],['Snapshot revision',x.financial_evidence.snapshotRevision]].map(([k,v])=>`<dt>${e(k)}</dt><dd class="mono">${e(v)}</dd>`).join('')}</dl>`:''}</div>
      <div>${eyebrow("Why it's here")}${e(P.basisText({ e: x, a }, { projectName: ctx.projectName, ruleOf: ctx.ruleOf }))} ${a.rule_id ? `<button type="button" class="lg-link" data-ledger-edit-rule="${e(a.rule_id)}">Edit rule</button>` : ''}</div></div></details>`;
}
// One published allocation line rendered as an App statement row.
export function renderAllocation(line, data = {}) {
  const ctx = context({ ...data, lines: [line] });
  const [x] = P.entriesFromLines([line], { vendors: ctx.vendors });
  const a = x.allocations.find(p => p.orbit_project === line.project) || { orbit_project: line.project, amount_minor: line.assigned_minor, net_minor: line.net_minor, allocation_fidelity: null };
  return lineRow({ e: x, a }, ctx, false);
}
function projectBody(data, ctx, { narrow = false } = {}) {
  const months = data.months || [];
  const sections = months.map(m => {
    const groups = P.projectMonth(P.entriesFromLines(data.aggregates?.filter(r=>r.month===m.month) || m.lines || [], { vendors: ctx.vendors }), data.project);
    if (!groups.length) return '';
    const closed = m.month < P.currentPeriod();
    return `<section class="lg-card lg-monthsec" data-period="${e(m.month)}">${groups.map(g => {
      const digits = P.currencyDigitsOf(g.currency);
      return `<div><div class="lg-row top lg-monthsec-head${narrow ? ' wrap' : ''}"><div class="lg-grow"><div class="lg-hi lg-card-title">${e(P.perLabel(m.month, true))}</div><div class="lg-muted">${closed ? 'Finished month' : 'So far'} · ${recordCount(g.lines.map(l=>l.e))} ${data.aggregates?'charges':g.lines.length===1?'line':'lines'} · ${e(g.currency)}${g.basis === 'effective' ? ' · list-price value' : ''}</div></div>
        <div class="lg-col-end">${fig({ minor: g.net, cur: g.currency, digits, signed: true, tone: 'auto', amt: g.amt, attr: g.attr, bold: true, size: 'lg' })}${subTotals(g.estAmt, g.estAttr, g.currency, digits)}</div></div>
        ${data.aggregates ? lineGroup({month:m.month,project:data.project,currency:g.currency,basis:g.basis,projection:'actual'}) : g.lines.map(l => lineRow(l, ctx, narrow)).join('')}</div>`;
    }).join('')}</section>`;
  }).join('');
  if (!sections.trim()) return `<div class="lg-card">${emptyState('receipt_long', `No actual expense has been confirmed for ${data.project || 'this app'}`, 'Once a connected vendor reports a charge tied to this app — or you explicitly record an actual expense for it — it shows up here, month by month.',
    `<div class="lg-row wrap center">${btn('Connect a source', { kind: 'primary', sm: false, ic: 'power', attrs: 'data-ledger-view="Connections"' })}${btn('Add a subscription', { sm: false, ic: 'event_repeat', attrs: 'data-ledger-view="Subscriptions"' })}</div>`)}</div>`;
  return sections;
}
export function renderProject(data, ui = {}) {
  const ctx = context(data);
  const picker = `<label class="lg-in lg-picker">${icon('apps', { s: 15 })}<select data-ledger-project aria-label="App">${(ui.projectChoices || ctx.projectList).map(p => `<option value="${e(p)}"${p === data.project ? ' selected' : ''}>${e(p)}</option>`).join('')}</select></label>`;
  return `<button type="button" class="lg-link" data-ledger-view="Fleet statement">${icon('arrow_back', { s: 15 })}All apps</button>
    <div class="lg-row">${data.project ? appTile(data.project, ctx, 40) : ''}<div class="lg-grow">${pageHead(`${data.project || 'App'} · statement`, 'Month by month. Every line carries both marks; open a line to see the rule and the basis behind its share.', picker)}</div></div>
    ${syncBanner(data)}${(data.months || []).length ? legend({ open: ui.legendOpen }) : ''}${projectBody(data, ctx)}${nonActualPanel(data)}`;
}

// ── 4 · Unallocated & rules ─────────────────────────────────────────────────
// The stored reason, in plain words when Ledger recognises it; otherwise verbatim.
export function plainReason(x) {
  const record = x.financial_class==='actual'?'charge':'source record';
  const reason = x.reason || '', missing = /^Metric coverage incomplete or query failed for (.+); Not assigned$/.exec(reason);
  if (!reason || reason === 'No project mapping or allocation rule') return `${x.resource ? `No Orbit app is linked to ${x.resource}` : `No Orbit app is linked to this ${record}`}, and no rule covers it.`;
  if (missing) return `The usage numbers for ${missing[1]} aren't complete, so Ledger didn't split this ${record}.`;
  if (reason === 'Metric denominator is zero') return `Every app reported zero usage, so there is nothing to split this ${record} by.`;
  if (/^Metric coverage requires/.test(reason)) return `The usage rule needs a fresh import before it can split this ${record}.`;
  if (/^Metric or version is not approved/.test(reason)) return "The usage measure this rule names isn't one Ledger accepts for this vendor.";
  return reason;
}
function unallocItem(x, ctx, ui) {
  const pick = ui.picks?.[x.id] || null, future = ui.future?.[x.id] !== false;
  const choices = [...ctx.projectList, OVERHEAD];
  const digits = x.digits ?? P.currencyDigitsOf(x.currency);
  if (x.entry_count>1) return `<div class="lg-unalloc" data-ledger-entry="${e(x.id)}"><div class="lg-row top"><div class="lg-grow"><b class="lg-hi">${e(P.headSentence(x))}</b><div class="lg-muted">${e(x.description)} · ${e(P.perLabel(x.period,true))}</div><div class="lg-reason">${e(plainReason(x))}</div></div>${markTags(x.amount_fidelity,null)}</div><p class="lg-muted">These usage records are grouped for display. Use an allocation rule to assign them; this is not a single charge to confirm.</p></div>`;
  return `<div class="lg-unalloc" data-ledger-entry="${e(x.id)}"><div class="lg-row top"><div class="lg-grow"><div class="lg-row tight wrap"><b class="lg-hi">${e(P.headSentence(x))}</b><span class="lg-muted">· ${e(x.description)} · ${e(P.perLabel(x.period, true))}</span></div>
      <div class="lg-reason">${e(plainReason(x))}</div></div>${markTags(x.amount_fidelity, null)}</div>
    ${x.financial_evidence?`<p class="lg-muted">Advertising · provisional incurred cost · settlement unproven · invoice/payment overlap unresolved. This record is excluded from actual expenses.</p>${lineRow({e:x,a:{orbit_project:UNALLOCATED,amount_minor:x.amount_minor,allocation_fidelity:null}},ctx,false)}`:''}
    <div class="lg-row wrap tight"><span class="lg-eyebrow">${x.suggestions.length ? 'Suggestions' : 'Where should it go?'}</span>
      ${x.suggestions.map(s => { const on = pick === s.project; return `<button type="button" aria-pressed="${on}" class="lg-chip ${on ? 'amber' : 'dash'} lg-sugg" data-ledger-suggest="${e(x.id)}" data-project="${e(s.project)}">${icon(on ? 'check' : 'add', { s: 13 })}${e(ctx.projectName(s.project))}<span class="lg-why">· ${e(s.why)}</span></button>`; }).join('')}
      <label class="lg-chip dash lg-sugg-other">${icon('more_horiz', { s: 13 })}<select data-ledger-suggest-other="${e(x.id)}" aria-label="Another app"><option value="">Another app…</option>${choices.map(p => `<option value="${e(p)}"${pick === p && !x.suggestions.some(s => s.project === p) ? ' selected' : ''}>${e(ctx.projectName(p))}</option>`).join('')}</select></label></div>
    ${pick ? `<div class="lg-confirm"><span class="lg-grow">${e(P.fmt(x.amount_minor, x.currency, { short: true, digits }))} will be assigned to <b class="lg-hi">${e(ctx.projectName(pick))}</b>. It will carry the <span class="lg-row tight inline">${attrGlyph('rule')}split by a rule</span> mark, because you decided it — not ${e(x.label)}.</span>
      <label class="lg-row tight lg-check"><input type="checkbox" data-ledger-future="${e(x.id)}"${future ? ' checked' : ''}${x.resource_id ? '' : ' disabled'}>Do the same for future records${x.resource_id ? '' : ' <span class="lg-muted">(this record names no vendor resource)</span>'}</label>
      ${btn('Confirm', { kind: 'primary', ic: 'check', attrs: `data-ledger-allocate="${e(x.id)}"`, disabled: ctx.secondary })}</div>` : ''}</div>`;
}
function ruleEditor(data, ctx, ui) {
  const editing = ui.editRule ? ctx.rules.find(r => r.id === ui.editRule) : null;
  const basis = ui.ruleBasis || editing?.basis || 'even';
  const selected = new Set(ui.ruleProjects || (editing ? P.parseProjects(editing.projects) : []));
  const metrics = ctx.vendors.flatMap(v => Object.entries(v.metrics || {}).flatMap(([service, names]) => names.map(name => `${v.id}:${service}:${name}`)));
  const vendorOpts = ctx.vendors.map(v => `<option value="${e(v.id)}"${editing?.vendor === v.id ? ' selected' : ''}>${e(v.displayName)}</option>`).join('');
  const preview = rulePreview(data, ctx, { vendor: ui.ruleVendor || editing?.vendor || ctx.vendors[0]?.id, basis, projects: [...selected] });
  return `<details class="lg-card lg-editor" data-ledger-editor${ui.editorOpen ? ' open' : ''}><summary class="lg-editor-sum">${icon('add', { s: 14 })}${editing ? `Edit rule · ${e(P.vendorName(editing.vendor, ctx.vendors))}` : 'New rule'}</summary>
    <form data-ledger-form="rule" class="lg-editor-form"><input type="hidden" name="id" value="${e(editing?.id || '')}">
      <div class="lg-editor-grid"><span class="lg-muted">Applies to</span><div class="lg-row wrap"><label class="lg-in"><select name="vendor" aria-label="Vendor">${vendorOpts}</select></label>
          <label class="lg-in lg-grow"><input name="vendor_resource_id" placeholder="All charges, or one vendor resource id" value="${e(editing?.vendor_resource_id || '')}" aria-label="Vendor resource"></label><label class="lg-in"><input name="service" placeholder="Any service" value="${e(editing?.service || '')}" aria-label="Service"></label></div>
        <span class="lg-muted">How to split</span><div class="lg-seg" role="radiogroup" aria-label="How to split"><input type="hidden" name="basis" value="${e(basis)}">${Object.entries(P.RULE_KIND).map(([k, [l, ic]]) => `<button type="button" role="radio" aria-checked="${basis === k}" class="${basis === k ? 'on' : ''}" data-ledger-rule-basis="${e(k)}">${icon(ic, { s: 14 })}${e(l)}</button>`).join('')}</div>
        <span class="lg-muted">Between</span><div class="lg-row wrap tight"><input type="hidden" name="projects" value="${e([...selected].join(', '))}">${ctx.projectList.map(p => `<button type="button" class="lg-chip ${selected.has(p) ? 'amber' : 'dash'}" aria-pressed="${selected.has(p)}" data-ledger-rule-project="${e(p)}">${icon(selected.has(p) ? 'close' : 'add', { s: 12 })}${e(p)}</button>`).join('') || '<span class="lg-muted">No registered apps yet.</span>'}</div>
        <span class="lg-muted">Measured by</span><div class="lg-row wrap"><label class="lg-in"><select name="metric" aria-label="Usage measure">${metrics.map(m => `<option value="${e(m)}"${editing && `${editing.vendor}:${editing.service}:${editing.metric_name}` === m ? ' selected' : ''}>${e(m.split(':').slice(1).join(' · '))}</option>`).join('')}</select></label>${aka(`version ${data.metricVersion || 'ledger-metric-v1'}`)}<span class="lg-muted">Used only by “By usage”. Missing or partial usage leaves the charge Not assigned — no fallback split.</span></div></div>
      <div class="lg-preview">${eyebrow(`Preview · ${e(P.monthName(data.month))}`)}<span data-ledger-rule-preview>${e(preview)}</span>
        <div class="lg-muted">Every share this rule makes carries the ${attrGlyph('rule')} mark. Past months recompute; their billed totals don't change.</div></div>
      <div class="lg-row end">${btn('Cancel', { attrs: 'data-ledger-editor-close' })}<button class="lg-btn sm primary"${ctx.secondary ? ' disabled' : ''}>${icon('check', { s: 14 })}Save rule</button></div></form></details>`;
}
export function rulePreview(data, ctx, { vendor, basis, projects }) {
  const sample = ctx.entries.filter(x => x.vendor === vendor).sort((a, b) => b.amount_minor - a.amount_minor)[0];
  if (!sample) return `No ${P.vendorName(vendor, ctx.vendors)} source records recorded for ${P.monthName(data.month)} to preview.`;
  const head = `${P.headSentence(sample)} — `;
  if (basis === 'overhead') return `${head}${P.fmt(sample.amount_minor, sample.currency, { short: true })} assigned to Overhead by your rule.`;
  const list = [...projects].sort();
  if (!list.length) return `${head}choose at least one app.`;
  if (basis === 'metric') return `${head}split by each app's measured usage once every app has reported it; nothing is split until then.`;
  if (basis === 'assign' && list.length !== 1) return `${head}“All to one app” needs exactly one app.`;
  let left = sample.amount_minor;
  const parts = list.map((p, i) => { const part = i === list.length - 1 ? left : Math.floor((sample.amount_minor * 1) / list.length); left -= part; return { orbit_project: p, amount_minor: part, allocation_fidelity: 'rule' }; });
  return head + P.allocSentence({ ...sample, allocations: parts.map(a => ({ ...a, basis })) }, { projectName: ctx.projectName });
}
function rulesList(ctx) {
  if (!ctx.rules.length) return `<div class="lg-flat lg-pad">${icon('call_split', { s: 18, cls: 'lg-muted' })} <span class="lg-muted">No rules yet. Shared charges stay in Unallocated until you add one.</span></div>`;
  return `<div class="lg-card lg-list">${ctx.rules.map(r => {
    const projects = P.parseProjects(r.projects), [label, ic] = P.RULE_KIND[r.basis] || [r.basis, 'rule'];
    const to = r.basis === 'metric' ? `${projects.join(', ')}, by how much each app used` : r.basis === 'even' ? `${projects.join(', ')}, evenly` : r.basis === 'overhead' ? 'Overhead' : projects.join(', ');
    return `<div class="lg-list-row"><span class="lg-tag attr lg-kind">${icon(ic, { s: 13 })}${e(label)}</span><span class="lg-grow"><b class="lg-hi">${e(P.ruleMatchText(r, P.vendorName(r.vendor, ctx.vendors)))}</b><span class="lg-muted"> → ${e(to)}</span>${r.metric_name ? ` ${aka(`${r.metric_name} ${r.metric_version}`)}` : ''}</span>
      ${btn('Edit', { ic: 'edit', attrs: `data-ledger-edit-rule="${e(r.id)}"` })}${btn('Delete', { ic: 'delete', attrs: `data-ledger-delete-rule="${e(r.id)}"`, disabled: ctx.secondary })}</div>`;
  }).join('')}</div>`;
}
function reconTable(data) {
  const rows = data.reconciliation || [];
  return `<div class="lg-card lg-recon">${banner('', 'balance', `<b class="lg-hi">${e(COPY.conservation.split('. ')[0])}.</b> ${e(COPY.conservation.split('. ')[1])}`)}
    ${rows.length ? `<div class="lg-tbl-wrap"><table class="lg-tbl"><thead><tr><th>Vendor · account</th><th class="left">Period · basis</th><th>Imported</th><th>Given to apps</th><th>Still waiting</th><th>Adds up?</th></tr></thead><tbody>
      ${rows.map(r => { const d = r.digits ?? P.currencyDigitsOf(r.currency); return `<tr><td><span class="lg-hi b">${e(P.vendorName(r.vendor, data.vendors || []))}${r.vendor_account ? ` · ${e(r.vendor_account)}` : ''}</span> <span class="lg-chip mono xs">${e(r.currency)}</span>${marks(P.weakest(r.amount_fidelity || [], AMT_ORDER), P.weakest(r.allocation_fidelity || [], ATTR_ORDER))}</td><td class="left lg-muted">${e(P.dayShort(r.period_start))} – ${e(P.dayShort(r.period_end))} · ${e(r.basis)}</td>
        <td class="mono">${e(P.fmt(r.entry_minor, r.currency, { digits: d }))}</td><td class="mono">${e(P.fmt(r.allocation_minor, r.currency, { digits: d }))}</td><td class="mono">${e(P.fmt(r.unallocated_minor, r.currency, { digits: d }))}</td>
        <td>${r.drift_minor ? `<span class="lg-chip yellow">${icon('error', { s: 13, fill: true })}${e(P.fmt(r.drift_minor, r.currency, { signed: true, digits: d }))} off</span>` : r.ok === false ? `<span class="lg-chip yellow">${icon('error', { s: 13, fill: true })}needs review</span>` : `<span class="lg-chip green">${icon('check', { s: 13 })}adds up</span>`}</td></tr>`; }).join('')}</tbody></table></div>`
      : `<p class="lg-muted lg-pad">No imported totals to check for ${e(P.monthName(data.month))} yet.</p>`}</div>`;
}
function mappingSection(data, ctx) {
  const suggestions = data.mappingSuggestions || [], maps = data.projectMap || [];
  if (!suggestions.length && !maps.length) return '';
  return `<section class="lg-sec"><div class="lg-row"><h2 class="lg-h2">Vendor projects and your apps</h2><span class="lg-muted">Advertising campaign matches use rule attribution. A name match always requires your confirmation.</span></div>
    <div class="lg-card lg-list">${suggestions.map(m => `<div class="lg-list-row"><span class="mono">${e(m.resource)}</span>${icon('arrow_forward', { s: 14, cls: 'lg-muted' })}<button type="button" class="lg-chip amber" aria-pressed="false" data-ledger-confirm-map="${e(JSON.stringify(m))}"${ctx.secondary ? ' disabled' : ''}>${icon('add', { s: 13 })}${e(m.project)}<span class="lg-why">· names look alike — confirm</span></button><span class="lg-muted">${e(P.vendorName(m.vendor, ctx.vendors))}</span></div>`).join('')}
      ${maps.map(m => `<div class="lg-list-row"><span class="mono">${e(m.vendor_resource_id)}</span>${icon('arrow_forward', { s: 14, cls: 'lg-muted' })}<b class="lg-hi">${e(m.orbit_project)}</b><span class="lg-chip xs">${e({ setting: 'from app settings', name_match: 'names look alike', user: 'you confirmed', metadata: 'product metadata' }[m.confidence] || m.confidence)}</span><span class="lg-muted">${e(P.vendorName(m.vendor, ctx.vendors))}</span></div>`).join('')}</div></section>`;
}
export function renderUnallocated(data, ui = {}) {
  const ctx = context(data);
  const items = P.entriesFromLines(data.aggregates?.filter(r=>r.month===data.month && r.project===UNALLOCATED) || data.unallocated || [], { vendors: ctx.vendors });
  const allocationSection = (projection, title, note, empty) => {
    const selected=items.filter(x=>inLedgerProjection(x,projection));
    if(!selected.length && projection!=='expense')return '';
    const count=recordCount(selected),byCur={};
    for(const x of selected)byCur[x.currency]=(byCur[x.currency] || 0)+x.amount_minor;
    const content=data.aggregates ? lineGroup({month:data.month,project:UNALLOCATED,projection},`Review ${count.toLocaleString('en-US')} ${projection==='expense'?'actual expense':projection==='income'?'income':'source'} record${count===1?'':'s'}`) : selected.map(x=>unallocItem(x,ctx,ui)).join('');
    return `<section class="lg-sec" data-ledger-allocation-scope="${projection}"><div class="lg-row wrap"><h2 class="lg-h2">${title}</h2>${projection==='non_actual'?'':Object.entries(byCur).map(([c,m])=>fig({minor:m,cur:c,amt:selected.filter(x=>x.currency===c).map(x=>x.amount_fidelity),attr:[],bold:true})).join(' ')}</div><p class="lg-muted lg-section-note">${note}</p>
      ${selected.length ? `<div class="lg-card lg-list lg-source-page">${content}</div>` : `<div class="lg-flat lg-row lg-pad">${icon('inbox',{s:20,cls:'lg-pos'})}<span class="lg-hi">${empty}</span></div>`}</section>`;
  };
  const failures = (data.metric_failures || []).map(f => {
    const src = vendorSources(data).find(s => s.vendor === f.vendor && sourceActions(s, ctx.vendors.find(v => v.id === s.vendor)).poll);
    return banner('warn', 'sensors_off', `<b class="lg-hi">Couldn't split some ${e(P.vendorName(f.vendor, ctx.vendors))} source records for ${e(P.perLabel(f.period, true))} — the usage numbers are missing.</b> ${aka(`${f.metric_name} ${f.metric_version}`)} ${e(plainReason({ reason: f.reason }))} Those records stay in Unallocated until the usage numbers are back. Nothing was guessed. <span class="mono">${e(P.fmt(f.affected_minor, f.currency, { digits: f.digits }))}</span> affected.
      ${src ? btn('Retry usage', { ic: 'refresh', attrs: `data-ledger-source-refresh="${e(src.id)}"`, disabled: ctx.secondary }) : ''}`, 'status');
  }).join('');
  return pageHead('Unallocated & rules', P.SCREEN_LEADS.rules) + syncBanner(data) + `<div class="lg-stack">
    ${allocationSection('expense','Actual expenses to allocate','Confirmed expense records waiting for an app or Overhead. Allocating a record does not change its amount fidelity.','No actual expenses waiting to be allocated.')}
    ${allocationSection('income','Recorded income to allocate','Confirmed income records waiting for an app.','')}
    ${allocationSection('non_actual','Retained source records','Usage values, estimates and expectations are excluded from actual spending. You can still inspect their evidence and assign them; assigning a source record does not make it an actual charge.','')}
    ${failures}
    <section class="lg-sec"><div class="lg-row wrap"><h2 class="lg-h2">Rules</h2><span class="lg-muted">How shared charges are split. Anything a rule splits carries the ${attrGlyph('rule')} mark.</span></div>
      ${ruleEditor(data, ctx, ui)}${rulesList(ctx)}</section>
    ${mappingSection(data, ctx)}
    <section class="lg-sec"><div class="lg-row"><h2 class="lg-h2">Does every dollar add up?</h2>${aka('reconciliation')}</div>${reconTable(data)}</section></div>`;
}

// ── 5 · Subscriptions & renewals ────────────────────────────────────────────
export function renewalItem(r, { compact = false, today = new Date().toISOString().slice(0, 10), secondary = false, editAttrs = null } = {}) {
  const left = P.daysBetween(today, r.next_renewal);
  return `<div class="lg-renewal${compact ? ' compact' : ''}"><div class="lg-renewal-tile">${icon('event_upcoming', { s: compact ? 16 : 19 })}</div><div class="lg-grow">
    <div class="lg-row tight wrap"><b class="lg-hi lg-renewal-title">Expected renewal: ${e(P.fmt(r.amount_minor, r.currency, { short: true, digits: r.digits }))} on ${e(P.dayLabel(r.next_renewal))}</b>${marks(r.amount_fidelity || 'expected', r.allocation_fidelity || 'rule')}</div>
    <div>${e(COPY.expectedLine)}</div><div class="lg-muted">${e(r.vendor)} · ${e(r.project)} · ${left <= 0 ? 'due today' : `in ${left} day${left === 1 ? '' : 's'}`}</div>
    <div class="lg-row tight lg-renewal-actions">${btn('Mark as paid', { kind: compact ? '' : 'primary', ic: 'check', disabled: true, title: 'Marking a renewal as paid is not available yet. A matching vendor bill replaces it automatically.' })}${btn('Edit amount', { ic: 'edit', attrs: editAttrs || `data-ledger-edit-sub="${e(r.id)}"`, disabled: secondary })}${compact ? '' : btn("It didn't renew", { ic: 'event_busy', attrs: `data-ledger-cancel-sub="${e(r.id)}"`, disabled: secondary })}</div></div></div>`;
}
function subForm(data, ctx) {
  const bound = vendorSources(data);
  return `<dialog class="lg-modal" data-ledger-dialog="subscription" aria-label="Add a subscription"><form data-ledger-form="subscription" class="lg-modal-card"><input type="hidden" name="id">
    <div class="lg-modal-head"><div><b class="lg-hi lg-modal-title" data-ledger-sub-title>Add a subscription</b><div class="lg-muted" data-ledger-sub-sub>For anything you pay regularly that no connected service reports. Changes apply from the next renewal; months already recorded stay exactly as they were.</div></div>${btn('', { ic: 'close', attrs: 'data-ledger-close aria-label="Close"' })}</div>
    <div class="lg-modal-body">
      <label class="lg-field"><span>What is it?</span><input class="lg-in" name="vendor" required placeholder="Domain renewal"></label>
      <div class="lg-form-row"><label class="lg-field"><span>How much</span><input class="lg-in mono" name="amount" type="number" step="any" min="0" required></label><label class="lg-field narrow"><span>Currency</span><input class="lg-in mono" name="currency" value="USD" required maxlength="3"></label>
        <label class="lg-field"><span>How often</span><select class="lg-in" name="cadence"><option value="monthly">Every month</option><option value="yearly">Every year</option><option value="once">Once</option></select></label></div>
      <label class="lg-field"><span>Next renewal</span><input class="lg-in" name="start_date" type="date" required></label>
      <label class="lg-field"><span>Which app is it for?</span><select class="lg-in" name="project">${ctx.projectList.map(p => `<option value="${e(p)}">${e(p)}</option>`).join('')}<option value="${OVERHEAD}">Shared cost (Overhead)</option></select></label>
      <label class="lg-field"><span>Does a connected service send the bill? <span class="lg-muted">If yes, the account id lets a matching bill replace your entry, so it's never counted twice.</span></span><input class="lg-in" name="vendor_account" placeholder="${bound.length ? `e.g. ${e(bound[0].vendor_account)}` : 'No, I pay it directly'}"></label>
      <div class="lg-preview">${eyebrow('How it will show')}<div class="lg-row tight"><b class="lg-hi">Expected renewal: the amount on its date</b>${marks('expected', 'rule')}</div><div>${e(COPY.expectedLine)}</div><div class="lg-muted">You'll get a reminder 14 days before.</div></div></div>
    <div class="lg-modal-foot"><span class="lg-sp"></span>${btn('Cancel', { attrs: 'data-ledger-close' })}<button class="lg-btn sm primary"${ctx.secondary ? ' disabled' : ''}>${icon('check', { s: 14 })}Save subscription</button></div></form></dialog>`;
}
export function renderSubscriptions(data, ui = {}) {
  const ctx = context(data), today = (ui.now || new Date()).toISOString().slice(0, 10);
  const head = pageHead('Subscriptions & renewals', P.SCREEN_LEADS.subs);
  const renewals = data.renewals || [], subs = data.subscriptions || [];
  const form = subForm(data, ctx);
  if (!renewals.length && !subs.length) return head + syncBanner(data) + `<div class="lg-card">${emptyState('event_repeat', 'No subscriptions entered', 'Some costs never show up in a vendor feed — a domain, a design tool seat, a plan billed to a card. Add them once and Ledger expects them on schedule.', btn('Add a subscription', { kind: 'primary', sm: false, ic: 'add', attrs: 'data-ledger-open-dialog="subscription" data-ledger-new-sub', disabled: ctx.secondary }))}</div>${form}`;
  const soon = renewals.find(r => P.daysBetween(today, r.next_renewal) <= 14);
  const vendorIds = new Set(ctx.vendors.map(v => v.id));
  const months = P.renewalMonths(renewals);
  return head + syncBanner(data) + `<div class="lg-stack">
    ${soon ? `<section class="lg-card lg-pad-lg"><div class="lg-row">${eyebrow('Within 14 days')}<span class="lg-sp"></span><span class="lg-muted lg-row tight">${icon('notifications', { s: 14 })}Also in your Notifications</span></div>${renewalItem(soon, { today, secondary: ctx.secondary })}</section>` : ''}
    <section class="lg-sec"><div class="lg-row wrap"><h2 class="lg-h2">Next 90 days</h2><span class="lg-muted">Expected, not confirmed. A vendor bill replaces its expectation when it arrives.</span></div>
      ${months.length ? `<div class="lg-card lg-list">${months.map(m => `<div><div class="lg-row lg-month-head"><b class="lg-hi">${e(P.perLabel(m.period, true))}</b><span class="lg-sp"></span>${Object.entries(m.totals).map(([c, v]) => `<span class="lg-row tight">${fig({ minor: v, cur: c, amt: 'expected', attr: 'rule', size: 'sm' })}<span class="lg-muted">expected</span></span>`).join('')}</div>
        ${m.items.map(r => `<div class="lg-renewal-row lg-list-row"><span class="mono lg-muted lg-date">${e(P.dayShort(r.next_renewal))}</span><span class="lg-grow"><span class="lg-hi b">${e(r.vendor)}</span> <span class="lg-muted">· ${e(r.project)} · ${e(r.currency)}</span></span>
          ${vendorIds.has(r.vendor) ? `<span class="lg-chip dash">Replaced when ${e(P.vendorName(r.vendor, ctx.vendors))} bills</span>` : ''}${fig({ minor: r.amount_minor, cur: r.currency, digits: r.digits, amt: 'expected', attr: r.allocation_fidelity || 'rule', size: 'sm' })}</div>`).join('')}</div>`).join('')}</div>`
        : `<div class="lg-flat lg-pad lg-muted">No renewals expected in the next 90 days.</div>`}</section>
    <section class="lg-sec"><div class="lg-row"><h2 class="lg-h2">Register</h2><span class="lg-muted">Everything you've entered by hand</span><span class="lg-sp"></span>${btn('Add a subscription', { ic: 'add', attrs: 'data-ledger-open-dialog="subscription" data-ledger-new-sub', disabled: ctx.secondary })}</div>
      <div class="lg-card lg-list">${subs.map(s => {
        if (s.historyOnly) return `<div class="lg-list-row"><b class="lg-hi">${e(s.vendor)}</b><span class="lg-muted">Recorded history for this project. Future renewals are assigned elsewhere.</span></div>`;
        const occ = (s.occurrences || [])[0];
        const last = !occ ? '<span class="lg-dim">none yet</span>' : occ.superseded_by
          ? `<span class="lg-chip lg-occ">${e(P.perLabel(occ.period_start.slice(0, 7)))} · ${e(P.fmt(occ.amount_minor, occ.currency, { digits: occ.digits }))} ${e(occ.currency)}${marks('expected', P.weakest(occ.allocation_fidelity || [], ATTR_ORDER))} replaced by ${occ.bill_fidelity === 'invoice' ? 'the bill' : `a ${e(P.AMT_WORD[occ.bill_fidelity] || 'recorded')} charge`} ${e(P.fmt(occ.bill_minor, occ.currency, { digits: occ.digits }))}${marks(occ.bill_fidelity, P.weakest(occ.bill_allocation_fidelity || [], ATTR_ORDER))}</span>`
          : `<span class="lg-chip lg-occ">${e(P.perLabel(occ.period_start.slice(0, 7)))} · ${e(P.fmt(occ.amount_minor, occ.currency, { digits: occ.digits }))} ${e(occ.currency)}${marks('expected', P.weakest(occ.allocation_fidelity || [], ATTR_ORDER))} expected · not confirmed</span>`;
        return `<div class="lg-list-row wrap" data-ledger-sub="${e(s.id)}"><span class="lg-grow"><b class="lg-hi">${e(s.vendor)}</b> <span class="lg-muted">· ${e(s.cadence)} · ${e(s.project)}${s.cancelled_from ? ` · stops ${e(P.dayShort(s.cancelled_from))}` : ''}</span></span>
          ${fig({ minor: s.amount_minor, cur: s.currency, digits: s.digits, amt: 'expected', attr: 'rule', size: 'sm' })}<span class="lg-muted">${e(COPY.expectedLine)}</span>${last}
          ${btn('Edit', { ic: 'edit', attrs: `data-ledger-edit-sub="${e(s.id)}"`, disabled: ctx.secondary })}${s.cancelled_from ? '' : btn('Stop tracking', { ic: 'event_busy', attrs: `data-ledger-cancel-sub="${e(s.id)}"`, disabled: ctx.secondary })}</div>`;
      }).join('') || '<div class="lg-pad lg-muted">Nothing entered yet.</div>'}</div></section></div>${form}`;
}

// ── 6 · Connections + 8 · Guide (both from the manifest entry) ─────────────
function setupSteps(v) {
  const url = httpsUrl(v.keyUrl);
  return `<details class="lg-setup"><summary class="lg-link">Key and permission guide</summary><span>Ledger makes read requests to ${e(v.displayName)}. Reuse a suitable existing key, or create one with the minimum read access below. An existing key may have broader permissions; Ledger does not change them.</span>
    ${(v.steps || []).length ? `<ol>${v.steps.slice(0, 3).map(s => `<li>${e(s)}</li>`).join('')}</ol>` : ''}
    <div class="lg-row wrap">${url ? `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">Open ${e(v.displayName)}'s key page ↗</a>` : ''}
      <details class="lg-tech"><summary class="lg-link">${icon('expand_more', { s: 15 })}Exact permissions</summary><dl class="lg-dl"><dt>Key type</dt><dd>${e(v.keyType)}</dd><dt>Minimum access</dt><dd class="mono">${e(v.minimumScope)}</dd>
        ${v.setupNote ? `<dt>Notes</dt><dd>${e(v.setupNote)}</dd>` : ''}${httpsUrl(v.docsUrl) ? `<dt>Reference</dt><dd><a href="${e(httpsUrl(v.docsUrl))}" target="_blank" rel="noopener noreferrer">Key permissions ↗</a></dd>` : ''}</dl></details></div></details>`;
}
function bindForm(v, ctx, { source = null } = {}) {
  if(v.id==='marketing')return '<p class="lg-muted">Manage this immutable grant and select additional advertiser accounts in the Marketing connection below. Reauthorization creates a separate grant; do not enable overlapping account imports.</p>';
  const choice = v.accountChoice, mode = v.modeChoice;
  const entries = ctx.credentials || [], suggested = entries.filter(c => c.suggested_vendors?.includes(v.id)), others = entries.filter(c => !c.suggested_vendors?.includes(v.id));
  const options = rows => rows.map(c => `<option value="${e(c.id)}"${source?.vault_entry_id === c.id ? ' selected' : ''}${c.disabled ? ' disabled' : ''}>${e(c.label)} · ${e(c.service)} · ${e(c.project_id ? `Project: ${c.project_id}` : 'Global')}${c.disabled ? ' · disabled' : ''}</option>`).join('');
  return `<form data-ledger-form="source" class="lg-bind"><input type="hidden" name="vendor" value="${e(v.id)}"><input type="hidden" name="id" value="${e(source?.id || '')}">
    <label class="lg-field"><span>Use existing key</span><select class="lg-in" name="vault_entry_id" required><option value="">Choose a Vault entry…</option>${suggested.length ? `<optgroup label="Suggested by name — access not checked">${options(suggested)}</optgroup>` : ''}${others.length ? `<optgroup label="Other eligible entries (advanced)">${options(others)}</optgroup>` : ''}</select><span class="lg-muted">${ctx.credentialsError ? e(ctx.credentialsError) : !ctx.credentialsKnown ? 'Read the Vault key list to choose an entry.' : !entries.some(c => !c.disabled) ? 'No eligible entries found. Add a key in Vault, then refresh this list.' : 'Names are hints. Choose the intended account below, then check access.'}</span></label>
    <div class="lg-row wrap">${btn('Add key in Vault', { ic: 'key', attrs: `data-ledger-key="${e(v.serviceRegistryKey)}"` })}${btn('Refresh key list', { attrs: 'data-ledger-credentials-refresh' })}</div>
    ${source ? `<input type="hidden" name="source_mode" value="${e(source.source_mode || 'live')}">` /* mode is immutable on a bound source; rebinding never changes it */
      : mode ? `<div class="lg-field"><span>${e(mode.label)}</span><input type="hidden" name="source_mode" value="live"><div class="lg-seg" role="radiogroup" aria-label="${e(mode.label)}">${mode.options.map(([k, l]) => `<button type="button" role="radio" aria-checked="${k === 'live'}" class="${k === 'live' ? 'on' : ''}" data-ledger-choice="source_mode" data-value="${e(k)}">${e(l)}</button>`).join('')}</div><span class="lg-muted">${e(mode.note)}</span></div>`
        : '<input type="hidden" name="source_mode" value="live">'}
    ${choice || (v.accountKinds || []).length ? `<label class="lg-field"><span>${e(choice?.label || 'Which account')}</span><select class="lg-in" name="account_kind"><option value="">Choose…</option>${(v.accountKinds || []).map(k => `<option value="${e(k)}"${source?.account_kind === k ? ' selected' : ''}>${e(choice?.options?.find(([id]) => id === k)?.[1] || k)}</option>`).join('')}</select>${choice?.note ? `<span class="lg-muted">${e(choice.note)}</span>` : ''}</label>` : ''}
    <div class="lg-form-row"><label class="lg-field"><span>Account id</span><input class="lg-in" name="vendor_account" required value="${e(source?.vendor_account || '')}"${source ? ' readonly' : ''}></label>
      </div><input type="hidden" name="scope" value="billing:read">
    <div class="lg-row wrap"><button class="lg-btn sm"${ctx.secondary ? ' disabled' : ''}>${icon('link', { s: 14 })}${source ? 'Save the new key reference' : 'Bind selected key and account'}</button><span class="lg-muted">Saves only a reference. Billing permission is checked separately. Daily import stays off.</span></div></form>`;
}
function matchesBlock(source, data, ctx) {
  if(source.vendor==='marketing')return '<p class="lg-muted">Map a reported campaign from Unallocated &amp; rules. Confirming a campaign or choosing Overhead uses rule attribution. Account remainder records remain Unallocated unless you explicitly apply a shared-cost rule.</p>';
  const discovered = source.test_result?.resources?.discovered || [];
  const suggestions = (data.mappingSuggestions || []).filter(m => m.source_id === source.id);
  const mapped = new Set((data.projectMap || []).filter(m => m.vendor === source.vendor).map(m => m.vendor_resource_id));
  const v = ctx.vendors.find(x => x.id === source.vendor);
  if (!discovered.length) return '';
  return `<div class="lg-matches"><span><b class="lg-hi">Found ${discovered.length} ${e(P.vendorName(source.vendor, ctx.vendors))} ${e(nounFor(discovered.length, v?.resourceNoun || 'resources'))}.</b> Confirm which of your apps each one belongs to. Nothing is matched until you say so.</span>
    ${discovered.map(r => {
      const s = suggestions.find(m => m.resource === r.id);
      return `<div class="lg-row tight wrap"><span class="mono lg-res">${e(r.name || r.id)}</span>${icon('arrow_forward', { s: 14, cls: 'lg-muted' })}${mapped.has(r.id) ? '<span class="lg-chip green">matched</span>'
        : s ? `<button type="button" class="lg-chip amber" aria-pressed="false" data-ledger-confirm-map="${e(JSON.stringify(s))}">${icon('add', { s: 13 })}${e(s.project)}<span class="lg-why">· names look alike</span></button>`
          : `<form data-ledger-form="map" class="lg-row tight"><input type="hidden" name="vendor" value="${e(source.vendor)}"><input type="hidden" name="source_id" value="${e(source.id)}"><input type="hidden" name="resource" value="${e(r.id)}"><label class="lg-chip dash"><select name="project" aria-label="Choose an app for ${e(r.name || r.id)}">${[...ctx.projectList, OVERHEAD].map(p => `<option value="${e(p)}">${e(p)}</option>`).join('')}</select></label><button class="lg-btn sm">Match</button></form>`}</div>`;
    }).join('')}<span class="lg-muted">Anything you leave unmatched goes to Unallocated.</span></div>`;
}
// Separate plain-language lines for account, monetary coverage and supplementary
// detail (#8561). Readable history is never presented as complete spending.
const BILLING_LINE = {
  history: 'Billing history is readable. Supported invoices and charges count as actual spending.',
  history_unclassified: "Billing history is readable, but Cloudflare doesn't document which events are invoices, payments or refunds. None counts as actual spending yet.",
  billing_unauthorized: "This token can't read billing for this account.",
  history_unavailable: "Cloudflare didn't offer billing history for this account.",
};
const DETAIL_LINE = {
  available: 'Daily usage detail is available. It is shown separately and never added to actual spending.',
  unauthorized: "Usage detail isn't readable with this token. Billing history is unaffected.",
  unavailable: "Cloudflare didn't offer usage detail for this account.",
  not_covered: "Cloudflare reports this account isn't covered by usage detail.",
  no_subscriptions: 'Cloudflare listed no subscriptions with usage detail.',
  failed: 'The usage detail check failed. Billing history is unaffected.',
};
const PERIOD_DETAIL = { complete: n => `usage detail: ${n} ${n === 1 ? 'record' : 'records'}`, partial: n => `usage detail: ${n} records; some were left out`,
  unauthorized: () => 'usage detail not readable; earlier detail kept', unavailable: () => 'usage detail unavailable; earlier detail kept', failed: () => 'usage detail failed; earlier detail kept',
  not_covered: () => 'no usage detail for this account', no_active_subscription: () => 'no subscription active this month' };
function periodLine({ period, coverage }) {
  const f = coverage?.financial || {}, d = coverage?.detail || {};
  const limited = Object.values(f.limitations || {}).reduce((n, row) => n + (row.count || 0), 0);
  const counted = f.status === 'complete' ? (f.counted ? `${f.counted} billing ${f.counted === 1 ? 'event' : 'events'} counted` : 'billing history read, no billing events this month')
    : `${limited} billing ${limited === 1 ? 'event' : 'events'} not counted (meaning not documented)${f.counted ? `; ${f.counted} counted` : ''}`;
  return `<li><b class="lg-hi">${e(P.perLabel(period, true))}:</b> ${e(counted)} · ${e((PERIOD_DETAIL[d.status] || (() => 'usage detail not imported'))(d.records || 0))}</li>`;
}
function sourceCoverage(v, source, status) {
  const billing = source?.test_result?.billing;
  if (!source || (!billing?.detail && !source.period_coverage?.length)) return '';
  const account = source.test_result?.connection?.account;
  const next = status === 'unavailable' ? (v.unavailableReasons?.scope && billing?.status === 'billing_unauthorized' ? v.unavailableReasons.scope : 'Use a different key, or check this account in Cloudflare.')
    : status === 'tested' ? 'Confirm zone mappings if you want them, then turn on daily import when you are ready.'
      : status === 'connected' && !source.period_coverage?.length ? 'Run now to import recent months.'
        : status === 'connected' && billing?.status !== 'history' ? "Totals stay unconfirmed. Compare a closed month with Cloudflare's billing page."
          : status === 'connected' ? "Compare a closed month with Cloudflare's billing page." : 'Press Check it works.';
  return `<dl class="lg-dl lg-coverage" data-ledger-coverage="${e(source.id)}"><dt>Account</dt><dd class="mono">${e(source.vendor_account)}<span class="lg-muted"> · ${account === 'readable' ? 'confirmed by Cloudflare' : account === 'not_readable' ? 'ID bound; details not readable with this token' : 'not checked yet'}</span></dd>
    <dt>Spending coverage</dt><dd>${e(BILLING_LINE[billing?.status] || 'Not checked yet.')}</dd>
    <dt>Usage detail</dt><dd>${e(DETAIL_LINE[billing?.detail] || 'Not checked yet.')}</dd>
    ${source.period_coverage?.length ? `<dt>Imported</dt><dd><ul class="lg-plain">${[...source.period_coverage].sort((a, b) => b.period.localeCompare(a.period)).map(periodLine).join('')}</ul></dd>` : ''}
    <dt>Next</dt><dd>${e(next)}</dd></dl>`;
}
function connectionCard(v, source, data, ctx, ui) {
  const unavailableEntry = source?.vault_entry_id && ctx.credentialsKnown && !ctx.credentials?.some(c => c.id === source.vault_entry_id && !c.disabled);
  const status = unavailableEntry ? 'key_missing' : P.connectionStatus(v, source, { testing: source ? ui.testing?.has(source.id) : false });
  const chip = P.CONNECTION_CHIP[status];
  const can = sourceActions(source || {}, v);
  const title = status === 'unavailable' ? COPY.unavailableTitle(v.displayName) : source && (data.sources || []).filter(s => s.vendor === v.id).length > 1 ? `${v.displayName} · ${source.vendor_account}` : v.displayName;
  const sid = source ? e(source.id) : '';
  const steps = ['new', 'pre_import', 'key_added', 'failed'].includes(status);
  const neverRun = source && !source.last_run && !source.last_success;
  let body;
  if (status === 'key_missing') body = banner('warn', 'key_off', 'The selected Vault entry is disabled, deleted or unavailable. Select another entry below and check access again. Previous capability results do not establish access to this entry.');
  else if (status === 'unavailable') body = banner('warn', 'visibility', `${e(v.billingUnavailableExplanation)}${source?.test_result?.billing?.status ? ` <span class="lg-muted">${e(v.displayName)} reported: ${e(source.test_result.billing.status)}</span>` : ''}`);
  else if (status === 'failed') body = banner('err', 'key_off', `<span class="lg-col"><span><b class="lg-hi">${e(v.displayName)} said no to this key</b>${source.last_run ? ` · ${t24(source.last_run)}` : ''}. Nothing was imported and nothing was changed.</span><code class="mono">${e(source.last_error)}</code><span><b class="lg-hi">Likely fix:</b> check the selected account and permissions. Restore the entry in Vault or choose another existing key below.</span></span>`, 'alert');
  else body = `<p class="lg-gets">${e(v.whatYouGet)}</p>`;
  const actions = {
    new: '<span class="lg-muted">Choose an existing Vault entry below. No account is bound yet.</span>',
    pre_import: `<span class="lg-muted">${e(COPY.disabled)}</span>`,
    key_added: btn('Check it works', { kind: 'primary', ic: 'play_arrow', attrs: `data-ledger-test="${sid}"`, disabled: ctx.secondary }),
    testing: btn('Checking…', { ic: 'hourglass_top', disabled: true }),
    failed: `${btn('Use existing key', { kind: 'primary', ic: 'key', attrs: `data-ledger-rebind="${sid}"` })}${btn('Check again', { ic: 'play_arrow', attrs: `data-ledger-test="${sid}"`, disabled: ctx.secondary })}`,
    unavailable: `${btn('Use a different key', { ic: 'key', attrs: `data-ledger-rebind="${sid}"` })}${btn('Check again', { ic: 'play_arrow', attrs: `data-ledger-test="${sid}"`, disabled: ctx.secondary })}${btn('Turn on daily import', { ic: 'schedule', attrs: `data-ledger-enable="${sid}"`, disabled: true, title: 'Daily import turns on only when billing data is available.' })}`,
    tested: `${btn('Confirm mappings and enable daily import', { kind: 'primary', ic: 'schedule', attrs: `data-ledger-enable="${sid}"`, disabled: !can.ready || ctx.secondary })}${btn('Check again', { ic: 'play_arrow', attrs: `data-ledger-test="${sid}"`, disabled: ctx.secondary })}`,
    connected: `${btn('Check it works', { ic: 'play_arrow', attrs: `data-ledger-test="${sid}"`, disabled: ctx.secondary })}${btn('Turn off daily import', { ic: 'pause_circle', attrs: `data-ledger-enable="${sid}"`, disabled: ctx.secondary })}`,
  }[status] || '';
  return `<article class="lg-card lg-conn" data-ledger-connection="${e(source?.id || v.id)}" tabindex="-1" aria-label="${e(v.displayName)}"><div class="lg-row top"><div class="lg-vtile">${e(v.displayName[0])}</div><div class="lg-grow"><b class="lg-hi lg-card-title">${e(title)}</b><div class="lg-muted">${e(v.kind || '')}${source ? ` · ${e(source.vendor_account)}${source.source_mode === 'test' ? ' · practice data' : ''}` : ''}</div></div>
      ${chip ? `<span class="lg-chip ${chip[0]}">${icon(chip[1], { s: 13, fill: true, cls: status === 'testing' ? 'lg-spin' : '' })}${e(chip[2])}</span>` : ''}</div>
    ${source ? `<p class="lg-credential lg-muted">Vault entry: <b>${e(source.vault_key || 'Legacy key reference')}</b>${source.vault_project ? ` · Project: ${e(source.vault_project)}` : ' · Global'} · ${e(source.account_kind || 'account')} · ${source.source_mode === 'test' ? 'test' : 'live'}</p>` : ''}
    ${body}${sourceCoverage(v, source, status)}${steps && can.installed ? setupSteps(v) : ''}
    ${source && status === 'connected' && neverRun ? `${banner('', 'schedule', `<b class="lg-hi">${e(COPY.firstImport(P.LEDGER_SCHEDULE_TIME))}</b> · Run now to import the recent months immediately.`)}<div class="lg-row">${btn('Run now', { kind: 'tinted', ic: 'play_arrow', attrs: `data-ledger-source-refresh="${sid}"`, disabled: !can.poll || ctx.secondary })}</div>` : ''}
    ${v.currenciesNote && status === 'connected' ? `<span class="lg-muted">${e(v.currenciesNote)}</span>` : ''}
    ${!['new', 'pre_import'].includes(status) ? caps(source, { state: status === 'testing' ? 'testing' : ['key_added','key_missing'].includes(status) ? 'untested' : status === 'failed' ? 'failed' : 'done', noun: v.resourceNoun }) : ''}
    ${status === 'tested' || status === 'unavailable' || status === 'connected' ? matchesBlock(source, data, ctx) : ''}
    ${v.metadataMapping && source ? `<div class="lg-row wrap"><span class="lg-muted">Product metadata mapping: ${source.metadata_opt_in ? 'on for registered apps' : 'off'}</span><button type="button" class="lg-btn sm" data-ledger-metadata="${sid}"${ctx.secondary ? ' disabled' : ''}>${source.metadata_opt_in ? 'Disable' : 'Enable'} product metadata mapping for this source</button></div>` : ''}
    <div class="lg-row wrap">${actions}<span class="lg-sp"></span>${source && can.installed ? `<button type="button" class="lg-link" data-ledger-rebind="${sid}">Use a different key reference</button>` : ''}<button type="button" class="lg-link" data-ledger-guide="${e(v.id)}">Step-by-step guide</button></div>
    ${!can.installed ? '' : source ? `<details class="lg-tech lg-rebind" data-ledger-rebind-panel="${sid}"${unavailableEntry ? ' open' : ''}><summary class="lg-link">${icon('link', { s: 15 })}Key reference for this account</summary>${bindForm(v, ctx, { source })}</details>` : bindForm(v, ctx)}
    ${!['new', 'pre_import'].includes(status) ? `<div class="lg-row lg-muted lg-card-foot">${icon(can.poll && !unavailableEntry ? 'schedule' : 'pause_circle', { s: 14 })}${unavailableEntry ? 'Daily import blocked — restore or replace the selected Vault entry.' : can.poll ? `Daily import on · next at ${e(P.LEDGER_SCHEDULE_TIME)}` : 'Daily import off — check access, confirm mappings, then explicitly enable it.'}</div>` : ''}</article>`;
}
function marketingConnections(data,ctx,ui) {
  if(!ctx.vendors.some(v=>v.id==='marketing'))return '';
  return `<section class="lg-sec"><h2 class="lg-h2">Advertising · StudioAnchor Marketing</h2><div class="lg-card lg-conn">
    ${banner('warn','verified_user','Financial read access only. Provider credentials stay in Marketing. Its published feed does not expose authenticated tenant identity; verify the tenant on the consent screen. The name below is your own label, not a verified tenant name.')}
    <form data-ledger-form="marketing-connect" class="lg-bind"><div class="lg-form-row"><label class="lg-field"><span>Approved Marketing MCP URL</span><input class="lg-in" name="resource" type="url" placeholder="https://your-marketing-deployment/api/mcp" required></label><label class="lg-field"><span>Your label for this grant</span><input class="lg-in" name="label" maxlength="160" required></label></div><button class="lg-btn sm"${ctx.secondary?' disabled':''}>${icon('link',{s:14})}Authorize financial read</button></form>
    ${ui.marketingAuthorization?`<p><a class="lg-link" href="${e(httpsUrl(ui.marketingAuthorization.url))}" target="_blank" rel="noopener noreferrer">Continue to Marketing consent ↗</a><span class="lg-muted"> Return here afterward and discover accounts.</span></p>`:''}
    ${(data.marketing_connections || []).map(c=>`<article class="lg-flat"><div class="lg-row wrap"><b class="lg-hi">${e(c.label)}</b><span class="lg-muted">Tenant identity unavailable · grant ${e(c.id)}</span>${btn('Discover accounts',{attrs:`data-ledger-marketing-discover="${e(c.id)}"`,disabled:ctx.secondary})}${btn('Disconnect grant',{attrs:`data-ledger-marketing-disconnect="${e(c.id)}"`,disabled:ctx.secondary})}</div><span class="lg-muted">${e(c.resource)}</span>
      ${c.inventory?`<div class="lg-col">${c.inventory.providers.map(p=>`<span class="lg-muted">${e(p.provider)} · ${e(p.state)}${p.reason?` · ${e(p.reason)}`:''}</span>`).join('')}</div><form data-ledger-form="marketing-select" class="lg-bind"><input type="hidden" name="id" value="${e(c.id)}"><label class="lg-field"><span>Select your business advertiser account</span><select class="lg-in" name="accountRef" required><option value="">Choose one account…</option>${c.inventory.accounts.map(a=>`<option value="${e(a.accountRef)}"${a.provider!=='REDDIT'?' disabled':''}>${e(a.provider)} · ${e(a.label)} · ${e(a.accountRef)}</option>`).join('')}</select></label><button class="lg-btn sm"${ctx.secondary?' disabled':''}>Connect selected account</button><span class="lg-muted">Only this account is selected. Check access, then explicitly enable its daily import.</span></form>`:'<p class="lg-muted">Finish consent, then discover accounts. No account has been selected.</p>'}</article>`).join('')}
    <p class="lg-muted">Only Reddit currently supplies a live financial feed. Period coverage is separate from connection success. Provisional advertising costs remain outside actual expenses while invoice/payment reconciliation is unresolved.</p>
  </div></section>`;
}
export function renderConnections(data, ui = {}) {
  const ctx = context(data);
  ctx.credentials = ui.credentials || [];
  ctx.credentialsKnown = Array.isArray(ui.credentials);
  ctx.credentialsError = ui.credentialsError;
  const sources = vendorSources(data);
  const anyBound = sources.length > 0;
  const cards = ids => `<div class="lg-grid conn">${ids.flatMap(id => {
    const v = ctx.vendors.find(x => x.id === id);
    const own = sources.filter(s => s.vendor === id);
    return own.length ? [...own.map(s => connectionCard(v, s, data, ctx, ui)), ...(v.pollerInstalled && v.billingImportAvailable ? [`<details class="lg-flat lg-another" data-ledger-another="${e(v.id)}"><summary class="lg-link">${icon('add', { s: 15 })}Connect another ${e(v.displayName)} account</summary>${bindForm(v, ctx)}</details>`] : [])]
      : [connectionCard(v, null, data, ctx, ui)];
  }).join('')}</div>`;
  const incoming = ctx.vendors.filter(v => v.flow === 'in').map(v => v.id);
  const outgoing = ctx.vendors.filter(v => v.flow !== 'in' && (v.id!=='marketing' || sources.some(s=>s.vendor==='marketing'))).map(v => v.id);
  const planned = data.plannedVendors || [];
  return pageHead('Connections', P.SCREEN_LEADS.connections) + syncBanner(data) + `<div class="lg-stack">
    ${marketingConnections(data,ctx,ui)}
    ${!anyBound ? banner('', 'lightbulb', "<b class=\"lg-hi\">You only need one to start.</b> Pick the service you pay the most each month — or the one that takes your customers' payments. You can add the rest any time.") : ''}
    ${incoming.length ? `<section class="lg-sec"><h2 class="lg-h2">Where your money comes in</h2>${cards(incoming)}</section>` : ''}
    ${outgoing.length ? `<section class="lg-sec"><div class="lg-row"><h2 class="lg-h2">Where your money goes</h2><span class="lg-muted">Hosting, databases, code</span></div>${cards(outgoing)}</section>` : ''}
    ${planned.length ? `<section class="lg-sec"><div class="lg-col"><h2 class="lg-h2">Coming later</h2><p class="lg-muted">These services cannot import yet. Expected renewals and subscription-covered usage values are supplementary; only confirmed invoice or charge evidence counts as actual spending.</p></div>
      <div class="lg-grid later">${planned.map(v => `<article class="lg-flat lg-later" aria-label="${e(v.displayName)}"><b class="lg-card-title">${e(v.displayName)}</b><p class="lg-muted">${e(v.kind)} · ${e(v.description || 'Billing import is not available yet. A saved key cannot enable it.')}</p><span class="lg-chip dash">${icon('hourglass_empty', { s: 13 })}Coming later</span></article>`).join('')}</div></section>` : ''}
  </div>`;
}
export function renderLedgerGuide(v) {
  const url = httpsUrl(v.keyUrl), reasons = v.unavailableReasons || {};
  const checks = [['connection_ok', `${v.displayName} accepts the key.`], ['resources_ok', `Orbit can see your ${v.displayName} ${v.resourceNoun || 'resources'}. You then confirm which of your apps each one belongs to.`],
    ['billing_ok', 'Orbit can read billing data. Confirm resource mappings, then explicitly enable daily import. Successful access alone does not prove complete financial coverage.']];
  return `<div class="lg lg-guide"><div class="lg-crumbs">${icon('menu_book', { s: 16, cls: 'lg-amber' })}<span class="lg-muted">Guide</span>${icon('chevron_right', { s: 14, cls: 'lg-dim' })}<span class="lg-muted">Ledger</span>${icon('chevron_right', { s: 14, cls: 'lg-dim' })}<b class="lg-hi">Connect ${e(v.displayName)}</b></div>
    <article class="lg-guide-body"><header>${eyebrow(`${e(v.kind || 'Billing')} · Ledger source`)}<h1 class="lg-h1">Connect ${e(v.displayName)}</h1><p class="lg-guide-gets">${e(v.whatYouGet)}</p></header>
      <section><h2 class="lg-h2">What you'll need</h2><p>A suitable Vault entry for ${e(v.displayName)}. Ledger makes read requests; an existing credential may have broader permissions, which Ledger does not change. ${e(v.displayName)} calls this ${/^[AEIOU]/i.test(v.keyType || '') ? 'an' : 'a'} “${e(v.keyType)}”. Use the minimum read access below when creating a key.</p>
        <dl class="lg-flat lg-dl wide"><dt>Where to make it</dt><dd>${url ? `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(v.displayName)} key page ↗</a>` : 'See the vendor\'s settings'}</dd><dt>What it must see</dt><dd class="mono">${e(v.minimumScope)}</dd>
          <dt>Key name in Vault</dt><dd class="mono">${e(v.serviceRegistryKey)}</dd>${v.accountChoice ? `<dt>${e(v.accountChoice.label)}</dt><dd>${e(v.accountChoice.options.map(o => o[1]).join(' or '))}. ${e(v.accountChoice.note)}</dd>` : ''}${v.modeChoice ? `<dt>${e(v.modeChoice.label)}</dt><dd>${e(v.modeChoice.options.map(o => o[1]).join(' or '))}. ${e(v.modeChoice.note)}</dd>` : ''}</dl></section>
      ${(v.steps || []).length ? `<section><h2 class="lg-h2">Steps</h2><ol>${v.steps.map(s => `<li>${e(s)}</li>`).join('')}</ol></section>` : ''}
      ${v.setupNote ? `<section><h2 class="lg-h2">Details for this vendor</h2><p class="lg-muted">${e(v.setupNote)}</p></section>` : ''}
      <section><h2 class="lg-h2">What “Check it works” looks at</h2><div class="lg-checks">${checks.map(([k, t], i) => `<div class="lg-row top"><span class="lg-num">${i + 1}</span><span><b class="lg-hi">${e(COPY.cap[k])}</b> ${aka(COPY.capAka[k])} — ${e(t)}</span></div>`).join('')}</div></section>
      <section><h2 class="lg-h2">If it says “can't see bills”</h2><p>The key works — Orbit just isn't allowed to read what ${e(v.displayName)} charged you, so it shows “not available” instead of a number. It never shows $0 for a month it couldn't read.</p>
        <p class="lg-muted">${e(v.billingUnavailableExplanation)}</p>
        ${reasons.plan || reasons.scope ? `<ul>${reasons.plan ? `<li><b class="lg-hi">Your plan:</b> ${e(reasons.plan)}</li>` : ''}${reasons.personal ? `<li><b class="lg-hi">Personal account:</b> ${e(reasons.personal)}</li>` : ''}${reasons.scope ? `<li><b class="lg-hi">The key's access:</b> ${e(reasons.scope)}</li>` : ''}</ul>` : ''}</section>
      <div class="lg-row">${v.pollerInstalled && v.billingImportAvailable ? '' : `<span class="lg-muted">${e(COPY.disabled)}</span>`}</div></article></div>`;
}

// ── 7 · Spend line + bell item ──────────────────────────────────────────────
export function renderSpend(spend) {
  const label = `<span class="lg-row tight lg-spend-label">${icon('receipt_long', { s: 15, cls: 'lg-amber' })}<b class="lg-hi">Spend</b></span>`;
  const wrap = content => `<div class="lg lg-spend-wrap"><div class="lg-spend">${label}${content}</div></div>`;
  if (spend?.loading) return wrap(`<div class="lg-grow lg-col">${skel('45%')}${skel('70%', 10)}</div>`);
  if (!spend) return wrap('<span class="lg-muted lg-grow">No recorded spending yet. <button type="button" class="lg-link" onclick="window.enterLedgerMode&&window.enterLedgerMode()">Connect a source in Ledger</button></span>');
  if (spend.unavailable) return wrap('<span class="lg-grow">Ledger didn\'t answer, so spend is left out of today\'s summary. <button type="button" class="lg-link" onclick="window.enterLedgerMode&&window.enterLedgerMode()">Open Ledger</button></span>');
  const groups = P.spendSummary(spend).sort((a, b) => (a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : a.currency.localeCompare(b.currency)));
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const when = !spend.day || spend.day === yesterday ? 'yesterday' : `on ${P.dayShort(spend.day)}`;
  const stale = spend.node?.secondary ? `<span class="lg-chip xs">Showing data as of ${e(P.timeLabel(spend.node.asOf) || 'the last sync')}${spend.node.stale ? ' · cached view' : ''}</span>` : '';
  if (!groups.length) return wrap(`<span class="lg-muted lg-grow">${spend.financial_coverage?.status==='complete' ? 'Complete report for recorded sources: no charges' : 'No actual expense has been confirmed; billing coverage is incomplete'} for ${e(spend.day ? P.dayShort(spend.day) : 'yesterday')}. <button type="button" class="lg-link" onclick="window.enterLedgerMode&&window.enterLedgerMode()">Connect a source in Ledger</button></span>${stale}`);
  return wrap(`<div class="lg-grow lg-spend-lines">${groups.map(g => `<div class="lg-row tight wrap">${fig({ minor: g.minor, cur: g.currency, digits: g.digits, amt: g.amt, attr: g.attr, bold: true })}<span>spent ${e(when)} across ${g.apps} ${g.apps === 1 ? 'app' : 'apps'}</span>${stale}${spend.financial_coverage?.status!=='complete' ? '<span class="lg-muted">Recorded expenses; billing coverage is incomplete.</span>' : ''}</div>
    <span class="lg-muted lg-spend-sub">${subTotalsInline(g.estAmt, g.estAttr, g.currency, g.digits)}${g.top ? ` · ${e(g.top.project)} spent most (${e(P.fmt(g.top.amount_minor, g.currency, { digits: g.digits }))})` : ''}</span>`).join('')}</div>
    <button type="button" class="lg-link" onclick="window.enterLedgerMode&&window.enterLedgerMode()">Ledger</button>`);
}
// The Notifications bell renders this for a ledger-renewal item.
export function renderRenewalNotification(meta = {}) {
  if (meta.amountMinor == null || !meta.currency || !meta.nextRenewal) return '';
  const today = new Date().toISOString().slice(0, 10), left = P.daysBetween(today, meta.nextRenewal);
  return `<div class="lg lg-bell-item"><div class="lg-row tight"><span class="lg-eyebrow">Ledger</span><span class="lg-dim">· renewal in ${left <= 0 ? 'today' : `${left} day${left === 1 ? '' : 's'}`}</span></div>
    ${renewalItem({ id: meta.subscriptionId, vendor: meta.name || 'Subscription', project: meta.projectSlug || OVERHEAD, amount_minor: meta.amountMinor, currency: meta.currency, digits: meta.digits ?? null, next_renewal: meta.nextRenewal }, { compact: true, today, editAttrs: 'onclick="window.closeNotificationPanel&&window.closeNotificationPanel();window.enterLedgerMode&&window.enterLedgerMode(&quot;Subscriptions&quot;)"' })}
    <button type="button" class="lg-link" onclick="window.closeNotificationPanel&&window.closeNotificationPanel();window.enterLedgerMode&&window.enterLedgerMode('Subscriptions')">Open in Ledger</button></div>`;
}

// ── loading / error states per view ─────────────────────────────────────────
function headFor(view) {
  const [title, lead] = { 'Fleet statement': ['Statement', ''], 'Vendor view': ['Vendors', P.SCREEN_LEADS.vendors], 'Unallocated & rules': ['Unallocated & rules', P.SCREEN_LEADS.rules],
    Subscriptions: ['Subscriptions & renewals', P.SCREEN_LEADS.subs], Connections: ['Connections', P.SCREEN_LEADS.connections], 'Project statement': ['App statement', ''] }[view] || ['Ledger', ''];
  return pageHead(title, lead);
}
export function renderLoading(view) {
  const cards = n => `<div class="lg-grid vendors">${Array.from({ length: n }, () => `<div class="lg-card lg-pad-lg lg-skel-card" aria-busy="true">${skel('40%', 16)}${skel('80%')}${skel('60%', 22)}${skel('90%')}</div>`).join('')}</div>`;
  const body = view === 'Vendor view' || view === 'Connections' ? cards(4) : view === 'Subscriptions' ? `<div class="lg-card lg-pad-lg lg-row" aria-busy="true">${skel('38px', 38)}<div class="lg-grow lg-col">${skel('50%', 16)}${skel('70%')}</div></div>${loadingRows(5, 4)}`
    : view === 'Unallocated & rules' ? `${skel('260px', 18)}${loadingRows(3, 2)}` : view === 'Project statement' ? `<div class="lg-card lg-pad-lg" aria-busy="true">${Array.from({ length: 5 }, () => `<div class="lg-row between">${skel('45%')}${skel('22%')}</div>`).join('')}</div>` : `${skel('320px', 18)}${loadingRows(7)}`;
  return `${headFor(view)}<div class="lg-stack" role="status" aria-label="Reading recorded spending">${body}</div>`;
}
const ERRORS = {
  'Fleet statement': ["Ledger couldn't build this statement", "Your imported data is safe. The statement couldn't be read from Ledger's database, so nothing is shown rather than a partial number."],
  'Vendor view': ["Ledger couldn't load your sources", 'No source was changed or disconnected.'],
  'Project statement': ["Couldn't load this app's costs", "Ledger is running but this project's statement didn't load. The project itself is unaffected."],
  'Unallocated & rules': ["Couldn't load Unallocated and rules", 'Nothing was assigned or changed. Rules keep applying to new imports while this view is unavailable.'],
  Subscriptions: ["Couldn't load your subscriptions", 'Nothing you entered was lost. Renewal reminders are paused until this loads.'],
  Connections: ["Couldn't load the list of services", 'Nothing was disconnected, and imports that are already set up keep running.'],
};
export function renderError(view, detail) {
  const [title, body] = ERRORS[view] || ERRORS['Fleet statement'];
  // Nothing partial is shown: the error replaces the whole body.
  return `${headFor(view)}<div class="lg-stack">${errorPanel(title, body, detail)}</div>`;
}
export function renderLedgerPanel(data, view, ui = {}) {
  const renderer = { 'Fleet statement': renderFleet, 'Vendor view': renderVendors, 'Project statement': renderProject, 'Unallocated & rules': renderUnallocated, Subscriptions: renderSubscriptions, Connections: renderConnections }[view] || renderFleet;
  return renderer(data, ui);
}

// ── export for an accountant (client-side from the published lines) ─────────
export function exportFiles(data, { scope = 'month', perApp = false, includeCurrent = true, now = new Date() } = {}) {
  const ctx = context(data);
  const year = data.month.slice(0, 4), current = P.currentPeriod(now);
  const months = (data.months || []).map(m => m.month).filter(m => (scope === 'year' ? m.startsWith(year) : m === data.month) && (includeCurrent || m < current));
  const entries = ctx.allEntries.filter(x => x.financial_class==='actual' && months.includes(x.period));
  const csv = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const files = new Map();
  for (const x of entries) {
    const allocated = x.allocations.reduce((s, a) => s + a.amount_minor, 0);
    const parts = [...x.allocations, ...(x.amount_minor - allocated ? [{ orbit_project: UNALLOCATED, amount_minor: x.amount_minor - allocated, allocation_fidelity: null, net_minor: null }] : [])];
    for (const a of parts) {
      if(data.project && a.orbit_project!==data.project)continue;
      const name = `ledger-${scope === 'year' ? year : data.month}-${x.currency}${x.basis === 'effective' ? '-effective' : ''}${perApp ? `-${a.orbit_project}` : ''}.csv`;
      const net = a.net_minor ?? a.amount_minor * x.flow;
      const rule = a.rule_id ? ctx.ruleOf(a.rule_id) : null;
      const row = [x.period, a.orbit_project, x.label, data.aggregates?`${x.day} · ${x.entry_count} charges · ${x.description}`:x.description, (net / 10 ** P.currencyDigitsOf(x.currency)).toFixed(P.currencyDigitsOf(x.currency)), x.currency,
        P.AMT_WORD[x.amount_fidelity] === 'estimated' ? "vendor's estimate" : P.AMT_WORD[x.amount_fidelity], a.allocation_fidelity === 'vendor' ? 'vendor named the app' : a.allocation_fidelity === 'rule' ? 'split by a rule' : 'not assigned',
        rule ? `${P.RULE_KIND[rule.basis]?.[0] || rule.basis}${rule.metric_name ? ` (${rule.metric_name} ${rule.metric_version})` : ''}` : '', x.finality === 'final' && x.period < current ? 'final' : 'not final','actual',CAT_LABEL[x.category] || 'Other'];
      if (!files.has(name)) files.set(name, ['month,app,vendor,description,amount,currency,amount_mark,app_mark,rule,final,projection,category']);
      files.get(name).push(row.map(csv).join(','));
    }
  }
  return [...files.entries()].map(([name, rows]) => ({ name, text: rows.join('\n') + '\n' }));
}
function exportDialog(data, ui) {
  const opts = ui.exportOpts || { scope: 'month', perApp: false, includeCurrent: true };
  const files = exportFiles(data, opts);
  const seg = (key, options) => `<div class="lg-seg" role="radiogroup">${options.map(([k, l]) => `<button type="button" role="radio" aria-checked="${String(opts[key]) === String(k)}" class="${String(opts[key]) === String(k) ? 'on' : ''}" data-ledger-export-opt="${key}" data-value="${e(k)}">${e(l)}</button>`).join('')}</div>`;
  return `<dialog class="lg-modal" data-ledger-dialog="export" aria-label="Export for your accountant"><div class="lg-modal-card wide">
    <div class="lg-modal-head"><div><b class="lg-hi lg-modal-title">Export for your accountant</b><div class="lg-muted">A spreadsheet file (CSV) of actual recorded income and expenses, with both marks spelled out.</div></div>${btn('', { ic: 'close', attrs: 'data-ledger-export-close aria-label="Close"' })}</div>
    <div class="lg-modal-body"><label class="lg-field"><span>Which months</span>${seg('scope', [['year', 'This year so far'], ['month', `${P.monthName(data.month)} only`]])}</label>
      <label class="lg-field"><span>Which apps</span>${seg('perApp', [[false, 'All apps, one file'], [true, 'One file per app']])}</label>
      <label class="lg-row tight lg-check"><input type="checkbox" data-ledger-export-current${opts.includeCurrent ? ' checked' : ''}>Include ${e(P.monthName(P.currentPeriod()))} so far <span class="lg-muted">— marked “not final” in the file</span></label>
      ${files.length ? `<div>${eyebrow(`Preview · ${e(files[0].name)}`)}<pre class="lg-pre">${e(files[0].text.split('\n').slice(0, 4).join('\n'))}</pre></div>` : '<p class="lg-muted">Nothing recorded in the chosen months.</p>'}
      <span class="lg-muted">Daily grouped figures include Unallocated, so the file adds up to the actual financial projection. Open charges in Ledger for individual evidence.</span></div>
    <div class="lg-modal-foot"><span class="lg-muted lg-grow">${files.length} file${files.length === 1 ? '' : 's'} — one per currency${opts.perApp ? ' and app' : ''}. Amounts are never converted.</span>${btn('Cancel', { attrs: 'data-ledger-export-close' })}${btn(`Download ${files.length} file${files.length === 1 ? '' : 's'}`, { kind: 'primary', ic: 'download', attrs: 'data-ledger-export-download', disabled: !files.length })}</div></div></dialog>`;
}

// ── mode controller ────────────────────────────────────────────────────────
const TOUR_KEY = 'orbit-ledger-tour-dismissed';
const ui = { view: 'Fleet statement', month: null, project: '', expanded: null, legendOpen: false, picks: {}, future: {}, testing: new Set(), refreshing: new Set(),
  editorOpen: false, editRule: null, ruleBasis: null, ruleProjects: null, ruleVendor: null, exportOpen: false, exportOpts: null, tourStep: null, projectChoices: [] };
let generation = 0, currentData = null;
const host = () => document.getElementById('ledger-mode-panel');
async function manageLedger(action, input = {}) {
  const response = await fetch('/api/ledger/manage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Ledger change failed');
  if (['subscription', 'cancel-subscription'].includes(action)) void refreshLedgerRenewalNotifications(); return result;
}
function storageGet(key) { try { return globalThis.localStorage?.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { globalThis.localStorage?.setItem(key, value); } catch { /* per-viewer convenience only */ } }
function paintNav() {
  const h = host(); if (!h) return;
  const unallocated = currentData?.unallocated_count ?? recordCount((currentData?.unallocated || []).filter(r=>inLedgerProjection(r,'expense')));
  h.querySelector('[data-ledger-nav]').innerHTML = `<span class="lg-sub-t">${icon('receipt_long', { s: 18, cls: 'lg-amber' })}Ledger</span>${SUBNAV.map(([id, label, ic]) => {
    const on = ui.view === id || (id === 'Fleet statement' && ui.view === 'Project statement');
    return `<button type="button" class="lg-tab${on ? ' on' : ''}" data-ledger-view="${e(id)}"${on ? ' aria-current="page"' : ''}>${icon(ic, { s: 15 })}${e(label)}${id === 'Unallocated & rules' && unallocated ? `<span class="cnt" aria-label="${unallocated} actual expenses to allocate">${unallocated.toLocaleString('en-US')}</span>` : ''}</button>`;
  }).join('')}<span class="lg-sub-r"><span class="lg-muted lg-row tight"><span class="lg-kbd">G</span> then <span class="lg-kbd">L</span></span></span>`;
}
function paint() {
  const h = host(); if (!h || !currentData) return;
  paintNav();
  const content = h.querySelector('[data-ledger-content]');
  content.innerHTML = renderLedgerPanel(currentData, ui.view, ui) + (ui.exportOpen ? exportDialog(currentData, ui) : '');
  const dialog = ui.exportOpen && content.querySelector('dialog[data-ledger-dialog="export"]');
  if (dialog) {
    if (typeof dialog.showModal === 'function') { try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); } } else dialog.setAttribute('open', '');
    dialog.addEventListener('close', () => { if (ui.exportOpen) { ui.exportOpen = false; paint(); } });
  }
}
// Keep drafts and keyboard position when metadata changes; never reset the page
// just because Vault emitted its existing change event.
export function ledgerConnectionsSnapshot(root) {
  const forms = [...root.querySelectorAll('form[data-ledger-form="source"]')];
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const focusedForm = active?.closest('form[data-ledger-form="source"]');
  const focusedCard = active?.closest('[data-ledger-connection]')?.dataset.ledgerConnection;
  const key = form => `${form.elements.namedItem('vendor')?.value}:${form.elements.namedItem('id')?.value}`;
  const drafts = new Map(forms.map(form => [key(form), [...form.elements].filter(el => el.name).map(el => [el.name, el.value])]));
  const opened = [...root.querySelectorAll('details[open][data-ledger-rebind-panel]')].map(el => el.dataset.ledgerRebindPanel);
  const another = [...root.querySelectorAll('details[open][data-ledger-another]')].map(el => el.dataset.ledgerAnother);
  return () => {
    const nextForms = [...root.querySelectorAll('form[data-ledger-form="source"]')];
    for (const form of nextForms) for (const [name, value] of drafts.get(key(form)) || []) {
      const el = form.elements.namedItem(name);
      if (el && (!el.options || [...el.options].some(o => o.value === value && !o.disabled))) el.value = value;
    }
    for (const form of nextForms) for (const button of form.querySelectorAll('[data-ledger-choice]')) {
      const on=form.elements.namedItem(button.dataset.ledgerChoice)?.value===button.dataset.value;
      button.classList.toggle('on',on);button.setAttribute('aria-checked',String(on));
    }
    for (const el of root.querySelectorAll('[data-ledger-rebind-panel]')) if (opened.includes(el.dataset.ledgerRebindPanel)) el.open = true;
    for (const el of root.querySelectorAll('[data-ledger-another]')) if (another.includes(el.dataset.ledgerAnother)) el.open = true;
    // A user moving into Vault while the request is pending owns the focus.
    if (!active || (document.activeElement && document.activeElement !== document.body && !root.contains(document.activeElement))) return;
    const form = focusedForm && nextForms.find(f => key(f) === key(focusedForm));
    const card = [...root.querySelectorAll('[data-ledger-connection]')].find(c => c.dataset.ledgerConnection === focusedCard);
    const attr = active.getAttributeNames?.().find(n => n.startsWith('data-ledger-'));
    const next = form?.elements.namedItem(active.name) || (attr && [...(card || root).querySelectorAll(`[${attr}]`)].find(el => el.getAttribute(attr) === active.getAttribute(attr))) || card;
    (next?.disabled ? card : next)?.focus?.();
  };
}
let credentialsGeneration = 0;
export async function refreshLedgerCredentials({ repaint = true } = {}) {
  if (!host() || ui.view !== 'Connections' || !globalThis.window?._ledgerModeActive) return;
  const id = ++credentialsGeneration;
  try {
    const response = await fetch('/api/ledger/credentials', { cache: 'no-store' });
    if (!response.ok) throw new Error('Vault metadata is unavailable. Open Ledger on the primary node, then refresh the key list.');
    const result = await response.json();
    if (id !== credentialsGeneration || ui.view !== 'Connections') return;
    ui.credentials = result.candidates; ui.credentialsError = null;
  } catch (error) {
    if (id !== credentialsGeneration) return;
    ui.credentials = undefined; ui.credentialsError = error.message;
  }
  if (repaint && currentData && ui.view === 'Connections') {
    const restore = ledgerConnectionsSnapshot(host()); paint(); restore();
  }
}
async function refreshLedger() {
  const id = ++generation, h = host(); if (!h) return;
  const restore = ui.view === 'Connections' ? ledgerConnectionsSnapshot(h) : null;
  const content = h.querySelector('[data-ledger-content]');
  content.innerHTML = renderLoading(ui.view);
  try {
    const qs = new URLSearchParams({ month: ui.month }); if (ui.project && ui.view === 'Project statement') qs.set('project', ui.project);
    const response = await fetch(`/api/ledger/summary?${qs}`);
    if (!response.ok) { let detail = `HTTP ${response.status}`; try { detail = (await response.json()).error || detail; } catch { /* keep status */ } throw new Error(detail); }
    const data = await response.json(); if (id !== generation) return;
    if (!data.project || !ui.projectChoices.length) ui.projectChoices = (data.projects || []).filter(p => p !== OVERHEAD && p !== UNALLOCATED);
    if (ui.view === 'Project statement' && !ui.project && ui.projectChoices.length) { ui.project = ui.projectChoices[0]; return refreshLedger(); }
    currentData = data;
    if (ui.view === 'Connections') await refreshLedgerCredentials({ repaint: false });
    if (id !== generation) return;
    if (ui.tourStep === null) ui.tourStep = storageGet(TOUR_KEY) ? 0 : 1;
    paint();
    restore?.();
  } catch (error) {
    if (id !== generation) return;
    paintNav();
    content.innerHTML = renderError(ui.view, error.message);
  }
}
function showLedgerError(error) {
  const content = host()?.querySelector('[data-ledger-content]'); if (!content) return;
  content.querySelector('[data-ledger-action-error]')?.remove();
  const p = document.createElement('div'); p.setAttribute('role', 'alert'); p.setAttribute('data-ledger-action-error', '');
  p.className = 'lg-banner err'; p.textContent = error.message; content.prepend(p);
}
function openDialog(name) {
  const d = host()?.querySelector(`[data-ledger-dialog="${globalThis.CSS?.escape ? globalThis.CSS.escape(name) : name}"]`); if (!d) return null;
  if (typeof d.showModal === 'function') { try { d.showModal(); } catch { d.setAttribute('open', ''); } } else d.setAttribute('open', '');
  return d;
}
function closeDialog(el) { const d = el.closest('dialog'); if (!d) return; if (typeof d.close === 'function') d.close(); else d.removeAttribute('open'); }
function fillForm(form, row) { for (const [key, value] of Object.entries(row)) { const control = form.elements.namedItem(key); if (control && 'value' in control) control.value = value ?? ''; } }
function downloadFiles(files) {
  for (const f of files) {
    const url = URL.createObjectURL(new Blob([f.text], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = f.name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
function setView(view) { ui.view = view; ui.expanded = null; ui.exportOpen = false; }
async function act(fn) {
  const restore = ui.view === 'Connections' ? ledgerConnectionsSnapshot(host()) : null;
  try { await fn(); await refreshLedger(); restore?.(); } catch (error) { showLedgerError(error); }
}
function updateRulePreview(form) {
  const out = form.querySelector('[data-ledger-rule-preview]'); if (!out || !currentData) return;
  const ctx = context(currentData);
  out.textContent = rulePreview(currentData, ctx, { vendor: form.elements.namedItem('vendor')?.value, basis: form.elements.namedItem('basis')?.value,
    projects: String(form.elements.namedItem('projects')?.value || '').split(',').map(s => s.trim()).filter(Boolean) });
}
async function onClick(event) {
  const target = event.target.closest('button, [data-ledger-row], summary');
  if (!target) return;
  if (target.tagName === 'SUMMARY') { const editor = target.parentElement; if (editor?.hasAttribute('data-ledger-editor')) ui.editorOpen = !editor.open; return; }
  const d = target.dataset;
  if(d.ledgerLines)return loadLedgerLineGroup(target,currentData,ui);
  if (d.ledgerView) { setView(d.ledgerView); return refreshLedger(); }
  if (d.ledgerRow) { ui.expanded = ui.expanded === d.ledgerRow ? null : d.ledgerRow; return paint(); }
  if (d.ledgerPeriod) { ui.month = d.ledgerPeriod; ui.expanded = null; return refreshLedger(); }
  if (d.ledgerOpenProject) { setView('Project statement'); ui.project = d.ledgerOpenProject; return refreshLedger(); }
  if (target.hasAttribute('data-ledger-legend')) { ui.legendOpen = !ui.legendOpen; return paint(); }
  if (target.hasAttribute('data-ledger-retry')) return refreshLedger();
  if (d.ledgerTour) { if (d.ledgerTour === 'skip' || ui.tourStep >= 3) { ui.tourStep = 0; storageSet(TOUR_KEY, '1'); } else ui.tourStep += 1; return paint(); }
  if (target.hasAttribute('data-ledger-export')) { ui.exportOpen = true; ui.exportOpts = ui.exportOpts || { scope: 'month', perApp: false, includeCurrent: true }; return paint(); }
  if (target.hasAttribute('data-ledger-export-close')) { ui.exportOpen = false; return paint(); }
  if (target.hasAttribute('data-ledger-export-download')) { downloadFiles(exportFiles(currentData, ui.exportOpts)); ui.exportOpen = false; return paint(); }
  if (d.ledgerExportOpt) { ui.exportOpts[d.ledgerExportOpt] = d.ledgerExportOpt === 'perApp' ? d.value === 'true' : d.value; return paint(); }
  if (d.ledgerOpenDialog) {
    const dialog = openDialog(d.ledgerOpenDialog);
    if (dialog && target.hasAttribute('data-ledger-new-sub')) { const form = dialog.querySelector('form'); form.reset(); fillForm(form, { id: '' }); dialog.querySelector('[data-ledger-sub-title]').textContent = 'Add a subscription'; }
    return;
  }
  if (target.hasAttribute('data-ledger-close')) { event.preventDefault(); return closeDialog(target); }
  if (target.hasAttribute('data-ledger-refresh')) return act(() => manageLedger('refresh-all', { month: ui.month }));
  if (target.hasAttribute('data-ledger-credentials-refresh')) return refreshLedgerCredentials();
  if (d.ledgerKey) {
    await globalThis.openVaultModal?.(null);
    const vaultField = document.getElementById('vf-service');
    if (vaultField) { vaultField.value = d.ledgerKey; vaultField.dispatchEvent(new Event('input', { bubbles: true })); }
    return;
  }
  if (d.ledgerGuide) {
    const vendor = currentData?.vendors?.find(v => v.id === d.ledgerGuide); if (!vendor) return;
    const dialog = document.createElement('dialog'); dialog.className = 'lg-modal lg-guide-dialog';
    dialog.innerHTML = renderLedgerGuide(vendor) + `<form method="dialog" class="lg-row end lg-pad"><button class="lg-btn sm">Close</button><button type="button" class="lg-btn sm primary" data-ledger-key="${e(vendor.serviceRegistryKey)}">${icon('key', { s: 14 })}Open Vault</button></form>`;
    host().append(dialog); dialog.addEventListener('close', () => dialog.remove());
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    return;
  }
  if (d.ledgerSuggest) { ui.picks[d.ledgerSuggest] = ui.picks[d.ledgerSuggest] === d.project ? null : d.project; return repaintLineChoice(target); }
  if (d.ledgerAllocate) {
    const entryId = d.ledgerAllocate, project = ui.picks[entryId], box = host().querySelector(`[data-ledger-future="${globalThis.CSS?.escape ? globalThis.CSS.escape(entryId) : entryId}"]`);
    return act(async () => { await manageLedger('allocate', { entry_id: Number(entryId), project, future: Boolean(box?.checked && !box.disabled) }); delete ui.picks[entryId]; });
  }
  if (d.ledgerRuleBasis) { const form = target.closest('form'); form.elements.namedItem('basis').value = d.ledgerRuleBasis; ui.ruleBasis = d.ledgerRuleBasis;
    form.querySelectorAll('[data-ledger-rule-basis]').forEach(b => { const on = b.dataset.ledgerRuleBasis === d.ledgerRuleBasis; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); }); return updateRulePreview(form); }
  if (d.ledgerRuleProject) { const form = target.closest('form'), field = form.elements.namedItem('projects');
    const set = new Set(String(field.value).split(',').map(s => s.trim()).filter(Boolean)); set.has(d.ledgerRuleProject) ? set.delete(d.ledgerRuleProject) : set.add(d.ledgerRuleProject);
    field.value = [...set].join(', '); ui.ruleProjects = [...set]; const on = set.has(d.ledgerRuleProject); target.classList.toggle('amber', on); target.classList.toggle('dash', !on); target.setAttribute('aria-pressed', String(on)); return updateRulePreview(form); }
  if (target.hasAttribute('data-ledger-editor-close')) { ui.editorOpen = false; ui.editRule = null; ui.ruleBasis = null; ui.ruleProjects = null; return paint(); }
  if (d.ledgerChoice) { const form = target.closest('form'); form.elements.namedItem(d.ledgerChoice).value = d.value;
    target.parentElement.querySelectorAll('button').forEach(b => { const on = b === target; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); }); return; }
  try {
    if (d.ledgerEditSub) {
      const row = (currentData.subscriptions || []).find(r => r.id === d.ledgerEditSub) || (currentData.renewals || []).find(r => r.id === d.ledgerEditSub);
      if (ui.view !== 'Subscriptions') { setView('Subscriptions'); await refreshLedger(); }
      const dialog = openDialog('subscription'); if (!dialog || !row) return;
      fillForm(dialog.querySelector('form'), { ...row, amount: (row.amount_minor / (10 ** (row.digits ?? 2))).toFixed(row.digits ?? 2) });
      dialog.querySelector('[data-ledger-sub-title]').textContent = `Edit ${row.vendor}`;
      return;
    }
    if (d.ledgerEditRule) { ui.editorOpen = true; ui.editRule = d.ledgerEditRule; ui.ruleBasis = null; ui.ruleProjects = null; if (ui.view !== 'Unallocated & rules') { setView('Unallocated & rules'); ui.editorOpen = true; return refreshLedger(); } return paint(); }
    if (d.ledgerRebind) { const panel = host().querySelector(`[data-ledger-rebind-panel="${globalThis.CSS?.escape ? globalThis.CSS.escape(d.ledgerRebind) : d.ledgerRebind}"]`); if (panel) { panel.open = true; panel.scrollIntoView?.({ block: 'nearest' }); panel.querySelector('[name="vault_entry_id"]')?.focus(); } return; }
    if (d.ledgerMetadata) { const row = currentData.sources.find(r => r.id === d.ledgerMetadata); return act(() => manageLedger('metadata-policy', { id: row.id, enabled: !row.metadata_opt_in })); }
    if (d.ledgerMarketingDiscover)return act(()=>manageLedger('marketing-discover',{id:d.ledgerMarketingDiscover}));
    if (d.ledgerMarketingDisconnect)return act(()=>manageLedger('marketing-disconnect',{id:d.ledgerMarketingDisconnect}));
    if (d.ledgerTest) {
      const restore=ledgerConnectionsSnapshot(host()); ui.testing.add(d.ledgerTest); paint(); restore();
      try { await manageLedger('test', { id: d.ledgerTest }); }
      catch (error) { ui.testing.delete(d.ledgerTest); await refreshLedger(); restore(); return showLedgerError(error); }
      ui.testing.delete(d.ledgerTest); await refreshLedger(); restore(); return;
    }
    if (d.ledgerEnable) { const row = currentData.sources.find(r => r.id === d.ledgerEnable); return act(() => manageLedger('enable', { id: row.id, enabled: !row.enabled })); }
    if (d.ledgerSourceRefresh) { const id = d.ledgerSourceRefresh; ui.refreshing.add(id); paint(); try { await manageLedger('refresh', { id, month: ui.month }); } catch (error) { ui.refreshing.delete(id); await refreshLedger(); return showLedgerError(error); } ui.refreshing.delete(id); return refreshLedger(); }
    if (d.ledgerCancelSub) return act(() => manageLedger('cancel-subscription', { id: d.ledgerCancelSub }));
    if (d.ledgerDeleteRule) return act(() => manageLedger('delete-rule', { id: d.ledgerDeleteRule }));
    if (d.ledgerConfirmMap) { const s = JSON.parse(d.ledgerConfirmMap); return act(() => manageLedger('map', { vendor: s.vendor, source_id: s.source_id, resource: s.resource, project: s.project })); }
  } catch (error) { showLedgerError(error); }
}
async function onSubmit(event) {
  const form = event.target.closest('[data-ledger-form]'); if (!form) return; event.preventDefault();
  const recoverFocus = form.contains(document.activeElement);
  const input = Object.fromEntries(new FormData(form)), action = form.dataset.ledgerForm;
  try {
    if (action === 'source') {
      const entry = ui.credentials?.find(c => c.id === input.vault_entry_id && !c.disabled);
      if (!entry) throw new Error('Choose an available Vault entry, or refresh the key list.');
      input.credential_ref = { vault_key: entry.service, vault_entry_id: entry.id, ...(entry.project_id ? { vault_project: entry.project_id } : {}), scope: 'billing:read', account_id: input.vendor_account, ...(input.account_kind ? { account_kind: input.account_kind } : {}) };
      delete input.vault_entry_id; delete input.scope; delete input.account_kind; if (!input.id) delete input.id;
    }
    if (action === 'rule') {
      input.projects = String(input.projects || '').split(',').map(p => p.trim()).filter(Boolean);
      const [vendor, service, ...metric] = String(input.metric || '').split(':');
      if (input.basis === 'metric') { if (vendor !== input.vendor) throw new Error('Choose a usage measure for the selected vendor'); input.service = service; }
      input.metric_name = metric.join(':'); input.metric_version = currentData?.metricVersion; delete input.metric;
      if (!input.id) delete input.id; if (!input.vendor_resource_id) delete input.vendor_resource_id; if (!input.service) delete input.service;
    }
    if (action === 'subscription' && !input.id) delete input.id;
    const result=await manageLedger(action, input);
    if(action==='marketing-connect')ui.marketingAuthorization=result;
    closeDialog(form);
    if (action === 'rule') { ui.editorOpen = false; ui.editRule = null; ui.ruleBasis = null; ui.ruleProjects = null; }
    await refreshLedger();
    if (action === 'source' && recoverFocus && (!document.activeElement || document.activeElement === document.body || host()?.contains(document.activeElement))) {
      [...host().querySelectorAll('[data-ledger-connection]')].find(card => card.dataset.ledgerConnection === result.id)?.focus();
    }
  } catch (error) { showLedgerError(error); }
}
function repaintLineChoice(target) {
  const slot=target.closest('[data-ledger-page]'),item=target.closest('.lg-unalloc');
  if(!slot || !item)return paint();
  const id=target.dataset.ledgerSuggest || target.dataset.ledgerSuggestOther;
  const line=slot._ledgerLines?.find(l=>String(l.id)===id);
  if(line)item.outerHTML=unallocItem(P.entriesFromLines([line],{vendors:currentData.vendors})[0],context(currentData),ui);
}
function onChange(event) {
  const t = event.target;
  if (t.hasAttribute('data-ledger-month')) { if (!t.value) return; ui.month = t.value; ui.expanded = null; return void refreshLedger(); }
  if (t.hasAttribute('data-ledger-project')) { ui.project = t.value; return void refreshLedger(); }
  if (t.dataset.ledgerSuggestOther !== undefined) { ui.picks[t.dataset.ledgerSuggestOther] = t.value || null; return repaintLineChoice(t); }
  if (t.dataset.ledgerFuture !== undefined) { ui.future[t.dataset.ledgerFuture] = t.checked; return; }
  if (t.hasAttribute('data-ledger-export-current')) { ui.exportOpts.includeCurrent = t.checked; return paint(); }
  const form = t.closest('[data-ledger-form="rule"]'); if (form) { if (t.name === 'vendor') ui.ruleVendor = t.value; updateRulePreview(form); }
}
function onKeyDown(event) {
  const row = event.target.closest?.('[data-ledger-row]');
  if (row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); ui.expanded = ui.expanded === row.dataset.ledgerRow ? null : row.dataset.ledgerRow; paint(); host()?.querySelector(`[data-ledger-row="${globalThis.CSS?.escape ? globalThis.CSS.escape(row.dataset.ledgerRow) : row.dataset.ledgerRow}"]`)?.focus(); }
}
// Project window Costs tab: the App statement body at 420px, stacked.
export function renderCosts(data, slug, { legendOpen = false } = {}) {
  const ctx = context(data), has = (data.months || []).length > 0;
  return `<div class="lg lg-costs">${syncBanner(data)}${has ? legend({ open: legendOpen }) : ''}${projectBody(data, ctx, { narrow: true })}${nonActualPanel(data)}${has ? `<button type="button" class="lg-link" data-ledger-open-costs="${e(slug)}">Open in Ledger ${icon('arrow_forward', { s: 15 })}</button>` : ''}</div>`;
}
export async function loadLedgerCosts(slug, element) {
  element.innerHTML = `<div class="lg lg-costs"><div class="lg-card lg-pad-lg" aria-busy="true" role="status" aria-label="Reading recorded spending">${skel('45%')}${skel('70%')}${skel('55%')}</div></div>`;
  try {
    const response = await fetch(`/api/ledger/summary?${new URLSearchParams({ month: P.currentPeriod(), project: slug })}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json(); if (!element.isConnected) return;
    let legendOpen = false;
    element.innerHTML = renderCosts(data, slug);
    element.onclick = event => {
      const b = event.target.closest('button'); if (!b) return;
      if(b.dataset.ledgerLines)return void loadLedgerLineGroup(b,data);
      if (b.hasAttribute('data-ledger-legend')) { legendOpen = !legendOpen; element.innerHTML = renderCosts(data, slug, { legendOpen }); }
      else if (b.dataset.ledgerOpenCosts) enterLedgerMode('Project statement', slug);
      else if (b.dataset.ledgerView) enterLedgerMode(b.dataset.ledgerView);
      else if (b.dataset.ledgerEditRule) enterLedgerMode('Unallocated & rules');
    };
  } catch (error) {
    if (!element.isConnected) return;
    element.innerHTML = `<div class="lg lg-costs">${errorPanel(`Couldn't load ${slug}'s costs`, "Ledger is running but this project's statement didn't load. The project itself is unaffected.", error.message)}</div>`;
    element.onclick = event => { if (event.target.closest('[data-ledger-retry]')) void loadLedgerCosts(slug, element); };
  }
}
export function enterLedgerMode(view = null, project = null) {
  globalThis.exitTriageMode?.({ preserveCanvas: true });
  globalThis.showMissionControlMode?.();
  const h = host(); if (!h) return;
  window._ledgerModeActive = true;
  h.classList.add('active'); document.querySelector('.canvas-zone')?.style.setProperty('display', 'none');
  document.querySelectorAll('.coord-mode-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('coord-mode-btn-ledger')?.classList.add('active'); localStorage.setItem('orbit-top-mode', 'ledger');
  if (typeof view === 'string' && LEDGER_PANELS.includes(view)) setView(view);
  if (typeof project === 'string') ui.project = project;
  ui.month = ui.month || P.lastClosedPeriod();
  h.innerHTML = `<div class="lg ledger-shell"><nav class="lg-sub" aria-label="Ledger sections" data-ledger-nav></nav><div class="lg-body"><div class="lg-page" data-ledger-content aria-live="polite"></div></div></div>`;
  paintNav();
  h.onclick = onClick; h.onsubmit = onSubmit; h.onchange = onChange; h.onkeydown = onKeyDown;
  void refreshLedger();
  void refreshLedgerRenewalNotifications();
}
export function exitLedgerMode({ preserveCanvas = false } = {}) {
  generation++; credentialsGeneration++; ui.credentials = undefined; window._ledgerModeActive = false;
  document.getElementById('ledger-mode-panel')?.classList.remove('active');
  document.getElementById('coord-mode-btn-ledger')?.classList.remove('active');
  if (!preserveCanvas) document.querySelector('.canvas-zone')?.style.removeProperty('display');
}
// Suggested shortcut: G then L opens Ledger (ignored while typing).
function installShortcut() {
  let armed = 0;
  document.addEventListener('keydown', event => {
    const t = event.target; if (event.ctrlKey || event.metaKey || event.altKey || t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName || '')) return;
    if (event.key === 'g' || event.key === 'G') { armed = Date.now(); return; }
    if ((event.key === 'l' || event.key === 'L') && Date.now() - armed < 1200) { armed = 0; enterLedgerMode(); }
  });
}
if (typeof window !== 'undefined') {
  Object.assign(window, { enterLedgerMode, exitLedgerMode, loadLedgerCosts, refreshLedgerCredentials, OrbitLedger: { renderSpend, renderRenewalNotification } });
  window.addEventListener?.('focus', () => { void refreshLedgerCredentials(); });
  if (typeof document !== 'undefined' && document.addEventListener && !window.__orbitLedgerShortcut) { window.__orbitLedgerShortcut = true; installShortcut(); }
}
