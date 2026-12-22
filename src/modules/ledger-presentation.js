// Ledger presentation layer (#8302). Pure functions only: no DOM, no fetch,
// no storage. Every figure on every Ledger screen is derived here from the
// entries + allocations DTO that src/ledger/views.js publishes through the
// Ledger service; the renderer never receives or invents a pre-summed total.
//
// Ported from the Ledger Mode design handoff
// (context/design-references/design_handoff_ledger_mode/design-files/led-atoms.jsx):
// computeStatement, weakest, headSentence and allocSentence keep the
// prototype's arithmetic and grammar; only the data access is parameterised.
// This file lives in src/modules/ because the dashboard can only load
// browser modules from /modules/:file; Node tests import it directly.

export const LEDGER_SCHEDULE_TIME = '03:00'; // createLedgerRuntime().tick() runs at 03:00 local
export const OVERHEAD = 'Overhead';
export const UNALLOCATED = 'Unallocated';

// The copy contract (led-manifest.js → copy). Reused verbatim.
export const LEDGER_COPY = Object.freeze({
  disabled: 'Billing import is not available yet.',
  internalOnly: "Only Orbit's own AI and media spend so far. Connect a host or a payments account to see the rest.",
  emptyTitle: 'No recorded spending yet',
  emptyBody: 'Connect one source and Ledger starts filling in what your apps cost and earn.',
  firstImport: t => `First import scheduled for ${t}`,
  unavailableTitle: v => `Connected to ${v} — billing amounts unavailable`,
  conservation: 'Reconciliation proves every amount imported landed in exactly one place. It does not prove it landed in the right app.',
  expectedLine: 'Entered by you; payment has not been confirmed.',
  unallocatedNote: "Charges Orbit couldn't tie to an app. They stay here until you decide — Ledger never assigns them for you.",
  cap: { connection_ok: 'Key works', resources_ok: 'Found your apps', billing_ok: 'Can see your bills' },
  capAka: { connection_ok: 'connection valid', resources_ok: 'resources discovered', billing_ok: 'billing data available' },
  amt: { invoice: 'Billed', metered: 'Measured', estimated: "Vendor's estimate", expected: 'Expected', manual: 'Entered by you' },
  amtAka: { invoice: 'invoice-backed', metered: 'metered', estimated: 'estimated', expected: 'expected', manual: 'manual' },
  amtLong: {
    invoice: 'The vendor sent a bill for this exact amount.',
    metered: "The vendor told Orbit how much you used; Orbit worked out the price from the vendor's published rates.",
    estimated: "The vendor's own running guess. The real bill can differ.",
    expected: 'A renewal you told Orbit about. Nobody has confirmed it was paid.',
    manual: 'An amount you typed in yourself.',
  },
  attr: { vendor: 'Vendor named the app', rule: 'Split by a rule' },
  attrAka: { vendor: 'vendor-attributed', rule: 'rule allocation' },
  attrLong: {
    vendor: "The vendor's bill said which app this was for.",
    rule: "The vendor didn't say which app, so Orbit divided it using a rule you set (evenly, by usage, or as a shared cost).",
  },
});

export const CATS = Object.freeze(['revenue', 'infra', 'ai', 'media', 'advertising', 'other']);
export const COST_CATS = Object.freeze(['infra', 'ai', 'media', 'advertising', 'other']);
export const CAT_LABEL = Object.freeze({ revenue: 'Revenue', infra: 'Hosting', ai: 'AI', media: 'Media', advertising:'Advertising', other: 'Other' });
export const AMT_ORDER = Object.freeze(['invoice', 'metered', 'estimated', 'manual', 'expected']); // strongest → weakest
export const ATTR_ORDER = Object.freeze(['vendor', 'rule']);
export const EST_AMT = Object.freeze(['metered', 'estimated', 'manual', 'expected']); // "of which … estimated amounts"
export const AMT_WORD = Object.freeze({ invoice: 'billed', metered: 'measured', estimated: 'estimated', manual: 'entered by you', expected: 'expected' });
export const RULE_KIND = Object.freeze({
  assign: ['All to one app', 'arrow_forward'], even: ['Split evenly', 'drag_handle'],
  overhead: ['Shared cost', 'domain'], metric: ['By usage', 'monitoring'],
});
export const RULE_TAG = Object.freeze({ metric: 'Rule: by usage', even: 'Rule: split evenly', overhead: 'Rule: shared cost', assign: 'Rule: assign' });

// A total shows the least certain thing inside it. Unknown values never win.
export function weakest(list, order) {
  const known = (Array.isArray(list) ? list : [list]).filter(v => order.includes(v));
  if (!known.length) return null;
  return known.reduce((w, f) => (order.indexOf(f) > order.indexOf(w) ? f : w), known[0]);
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const perLabel = (p, long) => { const [y, m] = String(p).split('-'); return (long ? MONL : MON)[+m - 1] + (long ? ' ' + y : ''); };
export const monthName = p => MONL[+String(p).split('-')[1] - 1];
export const dayLabel = d => { const [, m, dd] = String(d).split('-'); return MONL[+m - 1] + ' ' + (+dd); };
export const dayShort = d => { const [, m, dd] = String(d).split('-'); return MON[+m - 1] + ' ' + (+dd); };
export function timeLabel(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
// The local calendar day of an instant, so the day and the time agree.
export function localDayShort(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return null;
  return `${MON[date.getMonth()]} ${date.getDate()}`;
}
export function previousPeriod(p) {
  const [y, m] = String(p).split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
export function nextPeriod(p) {
  const [y, m] = String(p).split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}
export const currentPeriod = (now = new Date()) => now.toISOString().slice(0, 7);
// The statement opens on the last finished month.
export const lastClosedPeriod = (now = new Date()) => previousPeriod(currentPeriod(now));
export function addDays(day, n) { const x = new Date(`${day}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
export function daysBetween(a, b) { return Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 864e5); }

const CURRENCY_NAMES = { USD: 'US dollars', EUR: 'euros', GBP: 'British pounds', CAD: 'Canadian dollars', AUD: 'Australian dollars', JPY: 'Japanese yen', CHF: 'Swiss francs' };
export const currencyName = cur => CURRENCY_NAMES[cur] || cur;

export function currencyDigitsOf(currency) {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits; } catch { return 2; }
}

// Money is integer minor units. Display only: a negative uses U+2212.
export function fmt(minor, cur = 'USD', { short = false, signed = false, digits = null } = {}) {
  const d = digits ?? currencyDigitsOf(cur);
  const n = Number(minor) || 0;
  const neg = n < 0, abs = Math.abs(n), scale = 10 ** d;
  const whole = abs % scale === 0;
  const fraction = short && whole ? 0 : d;
  const text = new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(abs / scale);
  return (neg ? '−' : signed && n > 0 ? '+' : '') + text;
}

// ── DTO → presentation entries ──────────────────────────────────────────────
// views.js publishes one line per allocation (a wholly unassigned entry is one
// line on Unallocated). Regroup them into source entries with allocations so
// Unallocated is re-derived as entry − Σ allocations, never read as a row.
const INTERNAL_PREFIX = 'internal:';
const SUBSCRIPTION_PREFIX = 'subscription:';
export const isInternalSource = id => String(id || '').startsWith(INTERNAL_PREFIX);
export const isSubscriptionSource = id => String(id || '').startsWith(SUBSCRIPTION_PREFIX);

export function vendorName(vendorId, vendors = []) {
  const v = vendors.find(x => x.id === vendorId);
  if (v) return v.displayName;
  const s = String(vendorId || '');
  return s ? s[0].toUpperCase() + s.slice(1) : 'Unknown source';
}
export function sourceLabelFor(line, vendors = []) {
  if (isSubscriptionSource(line.source_id)) return 'Entered by you';
  if (isInternalSource(line.source_id)) return 'Orbit AI & media';
  return vendorName(line.vendor, vendors);
}
export function lineDescription(line) {
  if (isSubscriptionSource(line.source_id)) return line.vendor;
  const parts = [line.service, line.resource].filter(Boolean);
  if (line.entry_count>1) parts.push(`${line.entry_count.toLocaleString('en-US')} usage records`);
  return parts.length ? parts.join(' — ') : CAT_LABEL[line.column] || 'Source record';
}

export function entriesFromLines(lines = [], { vendors = [] } = {}) {
  const map = new Map();
  for (const l of lines) {
    let e = map.get(l.id);
    if (!e) {
      e = { id: l.id, entry_count:l.entry_count || 1, source_id: l.source_id, vendor: l.vendor, vendor_account: l.vendor_account, label: sourceLabelFor(l, vendors),
        description: lineDescription(l), period: l.month, day: l.day, period_end: l.period_end, currency: l.currency, digits: l.digits, basis: l.basis,
        financial_class:l.financial_class, exclusion_reason:l.exclusion_reason, kind: l.kind, against_kind:l.against_kind, category: l.column || 'other', amount_minor: l.billed_minor, amount_fidelity: l.amount_fidelity, finality: l.finality,
        monetary_evidence:l.monetary_evidence ?? null, financial_evidence:l.financial_evidence ?? null, amount_field: l.amount_field ?? null, quantity: l.quantity ?? null, unit: l.unit ?? null, rate_version: l.rate_version ?? null,
        reason: l.reason || null, resource: l.resource || '', resource_id: l.resource_id ?? null, suggestions: l.suggestions || [], flow: null, allocations: [] };
      map.set(l.id, e);
    }
    if (e.flow === null && l.assigned_minor) e.flow = Math.sign(l.net_minor) * Math.sign(l.assigned_minor) || 1;
    if (l.allocation_fidelity === 'vendor' || l.allocation_fidelity === 'rule') e.allocations.push({
      orbit_project: l.project, amount_minor: l.assigned_minor, net_minor: l.net_minor, allocation_fidelity: l.allocation_fidelity,
      rule_id: l.rule || null, basis: l.allocation_basis || null, basis_metric: l.metric || null, basis_version: l.basis_version ?? null, residual: Boolean(l.residual) });
  }
  for (const e of map.values()) if (e.flow === null) e.flow = e.category === 'revenue' ? 1 : -1;
  return [...map.values()];
}

const netOf = (e, a) => (a.net_minor != null ? a.net_minor : a.amount_minor * (e.flow ?? (e.category === 'revenue' ? 1 : -1)));

// ── statement math ──────────────────────────────────────────────────────────
// One statement = (period, currency, basis). Rows: apps by net ascending,
// then Overhead (when used), then Unallocated (always). Totals and the two
// sub-totals sum allocations (plus the derived Unallocated remainder) only.
export function computeStatement(entries, period, currency, { basis = 'billed', projects = [], only = null, unavailable = [], projection = 'actual', scopeProject = null } = {}) {
  const blank = id => ({ id, cells: Object.fromEntries(CATS.map(c => [c, { minor: 0, amt: [], attr: [], n: 0 }])), estAmt: 0, estAttr: 0, vendors: {}, lines: [], net: 0 });
  const rows = new Map([...projects, OVERHEAD, UNALLOCATED].map(id => [id, blank(id)]));
  const rowOf = id => { if (!rows.has(id)) rows.set(id, blank(id)); return rows.get(id); };
  const ents = entries.filter(e => (projection==='source' || e.financial_class==='actual') && e.period === period && e.currency === currency && (e.basis || 'billed') === basis && (!only || only(e)));
  for (const e of ents) {
    const allocated = e.allocations.reduce((s, a) => s + a.amount_minor, 0);
    const parts = [...e.allocations];
    if ((!scopeProject || scopeProject===UNALLOCATED) && e.amount_minor - allocated) parts.push({ orbit_project: UNALLOCATED, amount_minor: e.amount_minor - allocated, allocation_fidelity: null, net_minor: null });
    for (const a of parts) {
      if(scopeProject && a.orbit_project!==scopeProject)continue;
      const r = rowOf(a.orbit_project), col = CATS.includes(e.category) ? e.category : 'other', c = r.cells[col];
      const net = netOf(e, a);
      c.minor += col === 'revenue' ? net : -net; c.n++;
      c.amt.push(e.amount_fidelity); if (a.allocation_fidelity) c.attr.push(a.allocation_fidelity);
      if (EST_AMT.includes(e.amount_fidelity)) r.estAmt += a.amount_minor;
      if (a.allocation_fidelity === 'rule') r.estAttr += a.amount_minor;
      r.vendors[e.label] = (r.vendors[e.label] || 0) + net;
      r.net += net;
      r.lines.push({ e, a });
    }
  }
  const list = [...rows.values()].map(r => {
    r.any = r.lines.length > 0;
    r.na = unavailable.filter(u => u.orbit_project === r.id);
    return r;
  });
  const apps = list.filter(r => r.id !== UNALLOCATED && r.id !== OVERHEAD && (r.any || r.na.length))
    .sort((a, b) => a.net - b.net || String(a.id).localeCompare(String(b.id)));
  const pinned = list.filter(r => (r.id === OVERHEAD && r.any) || r.id === UNALLOCATED);
  const rowsOut = [...apps, ...pinned];
  const tot = { cells: Object.fromEntries(CATS.map(c => [c, { minor: 0, amt: [], attr: [], n: 0 }])), net: 0, estAmt: 0, estAttr: 0 };
  for (const r of rowsOut) {
    for (const c of CATS) { const t = tot.cells[c]; t.minor += r.cells[c].minor; t.n += r.cells[c].n; t.amt.push(...r.cells[c].amt); t.attr.push(...r.cells[c].attr); }
    tot.net += r.net; tot.estAmt += r.estAmt; tot.estAttr += r.estAttr;
  }
  return { rows: rowsOut, tot, currency, basis, period };
}
export const rowAmt = r => CATS.flatMap(c => r.cells[c].amt);
export const rowAttr = r => CATS.flatMap(c => r.cells[c].attr);

// Currency (and amount basis) groups present in a period. Never summed together.
export function statementKeys(entries, period) {
  const seen = new Map();
  for (const e of entries.filter(x => x.period === period)) seen.set(`${e.currency}|${e.basis || 'billed'}`, { currency: e.currency, basis: e.basis || 'billed' });
  return [...seen.values()].sort((a, b) => (a.basis === b.basis ? 0 : a.basis === 'billed' ? -1 : 1) || (a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : a.currency.localeCompare(b.currency)));
}

// ── plain-language sentences ────────────────────────────────────────────────
export function rulePlain(rule) {
  if (!rule) return null;
  const basis = rule.basis || rule.kind;
  return basis === 'metric' ? 'estimated usage shares' : basis === 'even' ? 'an even share' : basis === 'overhead' ? 'Overhead' : 'your rule';
}
export function ruleMetricLabel(rule) {
  return rule?.metric_name ? `how much each app used, measured as ${rule.metric_name}` : 'how much each app used';
}

export const headSentence = (e, label = e.label) => `${label}: ${fmt(e.amount_minor, e.currency, { short: true, digits: e.digits })} ${AMT_WORD[e.amount_fidelity] || 'recorded'}${e.financial_class==='actual' ? '' : ' · non-actual'}`;

export function allocSentence(e, { projectName = id => id, ruleOf = () => null, label = e.label } = {}) {
  const al = e.allocations; const short = m => fmt(m, e.currency, { short: true, digits: e.digits });
  const unal = e.amount_minor - al.reduce((s, a) => s + a.amount_minor, 0);
  if (!al.length) return "Not assigned to any app yet — it's waiting in Unallocated.";
  const rule = al[0].rule_id ? ruleOf(al[0].rule_id) : null;
  const parts = al.map((a, i) => (i === 0 ? `${short(a.amount_minor)} assigned to ${projectName(a.orbit_project)}` : `${short(a.amount_minor)} to ${projectName(a.orbit_project)}`));
  const joined = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
  const basis = rule?.basis || rule?.kind || al[0].basis;
  const how = al.every(a => a.allocation_fidelity === 'vendor') ? ` by ${label} itself`
    : basis === 'overhead' ? ' by your Overhead rule'
      : rule ? ` using ${rulePlain(rule)}`
        : basis === 'metric' ? ' using estimated usage shares' : basis === 'even' ? ' using an even share' : ' by your rule';
  return joined + how + '.' + (unal ? ` ${short(unal)} is still in Unallocated.` : '');
}

export function basisText({ e, a }, { projectName = id => id, ruleOf = () => null } = {}) {
  if (a.allocation_fidelity === 'vendor') return `${e.label} tied this ${e.financial_class==='actual'?'charge':'source record'} to ${projectName(a.orbit_project)} directly${isInternalSource(e.source_id) ? ' (Orbit recorded which project ran it)' : ''}.`;
  if (!a.allocation_fidelity) return e.reason ? `Not assigned: ${e.reason}` : "Not assigned to any app yet — it's waiting in Unallocated.";
  const r = a.rule_id ? ruleOf(a.rule_id) : null;
  const share = e.amount_minor ? Math.round((a.amount_minor / e.amount_minor) * 100) : 100;
  const basis = r?.basis || a.basis;
  const match = r ? ruleMatchText(r, e.label) : `${e.label} ${e.financial_class==='actual'?'charges':'source records'}`;
  if (basis === 'metric') return `Rule “${match}” splits by ${ruleMetricLabel(r || { metric_name: a.basis_metric })} (reported as ${a.basis_metric || r?.metric_name}, version ${a.basis_version || r?.metric_version}). ${projectName(a.orbit_project)} gets ${share}% of ${fmt(e.amount_minor, e.currency, { short: true, digits: e.digits })}.${a.residual ? ' This share absorbs the rounding residual.' : ''}`;
  if (basis === 'even') return `Rule “${match}” splits evenly across ${r ? parseProjects(r.projects).length : 'its'} apps: ${share}% here.${a.residual ? ' This share absorbs the rounding residual.' : ''}`;
  if (basis === 'overhead') return `Rule “${match}” sends it to Overhead.`;
  return `Rule “${match}” assigns it to ${projectName(a.orbit_project)}.`;
}
export function parseProjects(value) {
  if (Array.isArray(value)) return value;
  try { const v = JSON.parse(value); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function ruleMatchText(rule, vendorLabel) {
  const what = rule.vendor_resource_id ? rule.vendor_resource_id : rule.service ? `${rule.service} charges` : 'All charges';
  return `${vendorLabel} · ${what}`;
}

// Fleet focal sentence: the worst earning app in the first billed group.
export function focalSentence(st, { projectName = id => id, provisional = false, earns = () => true } = {}) {
  if (!st) return null;
  const apps = st.rows.filter(r => r.id !== OVERHEAD && r.id !== UNALLOCATED && r.any && earns(r.id));
  const worst = apps[0];
  if (!worst) return { lead: `Nothing has been tied to an app yet in ${monthName(st.period)}.`, follow: null, worst: null };
  if (worst.net >= 0) return { lead: `Every app earned more than it cost in ${monthName(st.period)}.`, follow: null, worst: null };
  const others = apps.filter(r => r !== worst && r.net < 0);
  return {
    lead: `${provisional ? 'So far, ' : ''}${projectName(worst.id)} ${provisional ? 'has cost' : 'cost'} ${fmt(-worst.net, st.currency)} more than it earned.`,
    amount: fmt(-worst.net, st.currency), worst,
    follow: others.length ? `${others.map(r => projectName(r.id)).join(' and ')} also cost more than ${others.length > 1 ? 'they' : 'it'} earned.` : `It's the only app in the red in ${currencyName(st.currency)}.`,
  };
}

// What changed: each app vs its own previous month, per currency, ≥ 3 units.
export function whatChanged(entries, period, currency, { threshold = 300 } = {}) {
  const sum = p => {
    const o = {};
    for (const e of entries.filter(x => x.financial_class==='actual' && x.period === p && x.currency === currency && (x.basis || 'billed') === 'billed'))
      for (const a of e.allocations) { const k = `${a.orbit_project}|${e.category}`; o[k] = (o[k] || 0) + a.amount_minor; }
    return o;
  };
  const now = sum(period), before = sum(previousPeriod(period));
  return Object.keys(now).filter(k => !k.startsWith(`${OVERHEAD}|`))
    .map(k => { const [p, c] = k.split('|'); return { p, c, now: now[k], before: before[k] || 0, d: now[k] - (before[k] || 0) }; })
    .filter(x => Math.abs(x.d) >= threshold).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 4);
}

// Per-source month aggregate for the Vendor view (srcAgg), per currency.
export function sourceMonth(entries, {projection='actual'} = {}) {
  entries=entries.filter(e=>projection==='source' || e.financial_class==='actual');
  const out = {};
  for (const e of entries) {
    const g = out[e.currency] || (out[e.currency] = { minor: 0, rev: 0, amt: [], attr: [], split: {}, entries: [], estAmt: 0, estAttr: 0 });
    if (e.category === 'revenue') g.rev += e.amount_minor; else g.minor += e.amount_minor;
    g.amt.push(e.amount_fidelity); g.entries.push(e);
    if (EST_AMT.includes(e.amount_fidelity)) g.estAmt += e.amount_minor;
    let left = e.amount_minor;
    for (const a of e.allocations) { g.attr.push(a.allocation_fidelity); g.split[a.orbit_project] = (g.split[a.orbit_project] || 0) + a.amount_minor; left -= a.amount_minor; if (a.allocation_fidelity === 'rule') g.estAttr += a.amount_minor; }
    if (left) g.split[UNALLOCATED] = (g.split[UNALLOCATED] || 0) + left;
  }
  return out;
}

// A project's month for the App statement / Costs tab, per currency + basis.
export function projectMonth(entries, project) {
  entries=entries.filter(e=>e.financial_class==='actual');
  const byKey = {};
  for (const e of entries) for (const a of e.allocations.length ? e.allocations : []) {
    if (a.orbit_project !== project) continue;
    const key = `${e.currency}|${e.basis || 'billed'}`;
    const g = byKey[key] || (byKey[key] = { currency: e.currency, basis: e.basis || 'billed', lines: [], net: 0, estAmt: 0, estAttr: 0, amt: [], attr: [] });
    g.lines.push({ e, a }); g.net += netOf(e, a); g.amt.push(e.amount_fidelity); g.attr.push(a.allocation_fidelity);
    if (EST_AMT.includes(e.amount_fidelity)) g.estAmt += a.amount_minor;
    if (a.allocation_fidelity === 'rule') g.estAttr += a.amount_minor;
  }
  for (const g of Object.values(byKey)) g.lines.sort((x, y) => (x.e.category === 'revenue' ? -1 : 0) - (y.e.category === 'revenue' ? -1 : 0) || y.a.amount_minor - x.a.amount_minor);
  return Object.values(byKey);
}

// Daily Summary Spend line, from the spend DTO's statement groups.
export function spendSummary(spend) {
  return (spend?.groups || []).filter(g => g.projection === 'actual').map(g => {
    const apps = g.rows.filter(r => r.amount_minor && r.project !== UNALLOCATED && r.project !== OVERHEAD);
    const top = [...apps].sort((a, b) => b.amount_minor - a.amount_minor)[0] || null;
    return { currency: g.currency, digits: g.total.digits, minor: g.total.amount_minor, amt: g.total.amount_fidelity, attr: g.total.allocation_fidelity,
      estAmt: g.total.estimated_amount_minor, estAttr: g.total.estimated_attribution_minor, apps: apps.length, top };
  });
}

// Renewals for the next 90 days grouped by month with per-currency totals.
export function renewalMonths(renewals = []) {
  const months = new Map();
  for (const r of renewals) {
    const k = r.next_renewal.slice(0, 7);
    if (!months.has(k)) months.set(k, { period: k, items: [], totals: {} });
    const m = months.get(k); m.items.push(r); m.totals[r.currency] = (m.totals[r.currency] || 0) + r.amount_minor;
  }
  return [...months.values()].sort((a, b) => a.period.localeCompare(b.period));
}

// Connections card state from the manifest entry and its bound source (if any).
export function connectionStatus(vendor, source, { testing = false } = {}) {
  const installed = vendor?.pollerInstalled === true && vendor.billingImportAvailable === true;
  if (!source) return installed ? 'new' : 'pre_import';
  if (testing) return 'testing';
  if (source.last_error && !source.connection_ok) return 'failed';
  if (!installed) return 'pre_import';
  if (source.connection_ok && !source.billing_ok) return 'unavailable';
  if (source.connection_ok && source.billing_ok && source.enabled) return 'connected';
  if (source.connection_ok && source.billing_ok) return 'tested';
  return 'key_added';
}
export const CONNECTION_CHIP = Object.freeze({
  new: null,
  pre_import: ['dash', 'hourglass_empty', 'Import not available yet'],
  key_added: ['', 'key', 'Key saved · not checked'],
  key_missing: ['yellow', 'key_off', 'Vault entry unavailable'],
  testing: ['', 'progress_activity', 'Checking…'],
  tested: ['green', 'check_circle', 'Works · confirm your apps'],
  connected: ['green', 'check_circle', 'Importing daily'],
  unavailable: ['yellow', 'do_not_disturb_on', "Connected · can't see bills"],
  failed: ['red', 'error', "Key didn't work"],
  not_installed: ['dash', 'hourglass_empty', 'Coming later'],
});

// The lead sentence of every screen state, used by the Grandma pass check.
export const SCREEN_LEADS = Object.freeze({
  statement: 'Statement',
  vendors: 'Every source Ledger reads, what it reported, and how complete each month is',
  rules: 'Decide where unmatched charges go, and how shared ones are split',
  subs: "Recurring costs no vendor reports. Ledger treats each as expected until it's paid or a bill replaces it.",
  connections: 'Choose a key already in Vault, bind the intended account, then check what Ledger can read. Daily import starts only when you enable it.',
});
