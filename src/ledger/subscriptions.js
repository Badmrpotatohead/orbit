import { currencyDigits, safeMinor } from './money.js';

export function validDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '') || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)
    throw new Error('Invalid accounting date');
  return value;
}

export function occurrenceDay(subscription, index) {
  const start = new Date(`${subscription.start_date}T00:00:00Z`);
  if (subscription.cadence === 'once') {
    start.setUTCDate(start.getUTCDate() + index);
    return start.toISOString().slice(0,10);
  }
  if (['daily','weekly'].includes(subscription.cadence)) {
    start.setUTCDate(start.getUTCDate() + index * (subscription.cadence === 'weekly' ? 7 : 1));
    return start.toISOString().slice(0,10);
  }
  const months = index * (subscription.cadence === 'yearly' ? 12 : 1);
  const target = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months + 1, 0));
  const monthEnd = start.getUTCDate() === new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth()+1,0)).getUTCDate();
  target.setUTCDate(monthEnd ? target.getUTCDate() : Math.min(start.getUTCDate(), target.getUTCDate()));
  return target.toISOString().slice(0,10);
}

export function saveSubscription(db, input) {
  const previous = db.prepare('SELECT * FROM ledger_subscriptions WHERE id=?').get(input.id);
  const row = { vendor_account: '', project: 'Overhead', category: 'subscription', cancelled_from: null, ...previous, ...input };
  const columns = ['id','vendor','vendor_account','amount_minor','currency','start_date','cadence','project','category','cancelled_from'];
  if (Object.keys(input).some(k => !columns.includes(k))) throw new Error('Unknown subscription field');
  if (!row.id || !row.vendor || !row.project) throw new Error('Subscription identity and project required');
  safeMinor(row.amount_minor); currencyDigits(row.currency); validDay(row.start_date);
  if (row.cancelled_from) validDay(row.cancelled_from);
  if (previous && db.prepare('SELECT 1 FROM ledger_subscription_occurrences WHERE subscription_id=?').get(input.id)) {
    for (const field of ['vendor','vendor_account','currency','start_date','cadence'])
      if (row[field] !== previous[field]) throw new Error(`Recorded subscription anchor cannot change: ${field}`);
  }
  db.prepare(`INSERT INTO ledger_subscriptions(${columns}) VALUES(${columns.map(() => '?')})
    ON CONFLICT(id) DO UPDATE SET ${columns.slice(1).map(c => `${c}=excluded.${c}`)}`).run(...columns.map(c => row[c]));
  return row;
}

export function materialiseSubscription(store, id, asOf) {
  validDay(asOf);
  const { db } = store;
  const sub = db.prepare('SELECT * FROM ledger_subscriptions WHERE id=?').get(id);
  if (!sub) throw new Error('Unknown subscription');
  return db.transaction(() => {
    const isFixture=sub.id.startsWith('fixture:');
    const sourceId = `${isFixture?'fixture:':''}subscription:${sub.vendor}:${sub.vendor_account}`;
    store.putSource({ id: sourceId, vendor: sub.vendor, vendor_account: sub.vendor_account, ...(isFixture?{is_fixture:1,enabled:0}:{}) });
    const created = [];
    for (let i=0; sub.cadence !== 'once' || i === 0; i++) {
      const start = occurrenceDay(sub,i), end = occurrenceDay(sub,i+1);
      if (start > asOf || (sub.cancelled_from && start >= sub.cancelled_from)) break;
      if (db.prepare('SELECT 1 FROM ledger_subscription_occurrences WHERE subscription_id=? AND period_start=?').get(id,start)) continue;
      const entryId = store.writeEntry(sourceId, start, 'subscription', {
        external_id: `${id}:${start}`, kind: 'charge', amount_minor: sub.amount_minor, currency: sub.currency,
        basis: 'billed', amount_fidelity: 'expected', amount_field: 'subscription.amount_minor', finality: 'unknown',
        period_start: start, period_end: end, category: sub.category,
        allocation: { basis: 'assign', projects: [sub.project] },
      });
      db.prepare('INSERT INTO ledger_subscription_occurrences(subscription_id,period_start,period_end,entry_id) VALUES(?,?,?,?)').run(id,start,end,entryId);
      created.push(entryId);
    }
    store.refresh();
    return created;
  }).immediate();
}

export function subscriptionRenewals(db, asOf, days = 90) {
  validDay(asOf);
  const end = new Date(`${asOf}T00:00:00Z`); end.setUTCDate(end.getUTCDate()+days);
  const through = end.toISOString().slice(0,10), rows = [];
  for (const sub of db.prepare('SELECT * FROM ledger_subscriptions ORDER BY id').all()) {
    for (let i=0; sub.cadence !== 'once' || i === 0; i++) {
      const day = occurrenceDay(sub,i);
      if (day > through || (sub.cancelled_from && day >= sub.cancelled_from)) break;
      if (day >= asOf) rows.push({...sub, next_renewal:day, digits:currencyDigits(sub.currency), amount_fidelity:'expected', allocation_fidelity:'rule', payment_note:'Entered by you; payment has not been confirmed'});
    }
  }
  return rows.sort((a,b)=>a.next_renewal.localeCompare(b.next_renewal) || a.id.localeCompare(b.id));
}
