// ============================================================
// Orbit — Stripe Integration (Read-Only)
// ============================================================
// Provides read-only billing helpers via Stripe REST API.
// Token is read from vault on each call (never cached).
// Strictly read-only — no write operations.

import { getSecret } from './vault.js';

// ── Structured error helper ─────────────────────────────────
function stripeError(code, message) {
  return { error: true, code, message };
}

// ── Token + fetch ───────────────────────────────────────────

function getStripeToken(project) {
  const projKey = project ? getSecret(`stripe_${project}`) : null;
  if (projKey) return projKey;
  const generic = getSecret('stripe');
  if (generic) return generic;
  throw stripeError('AUTH_FAILED', 'Stripe secret key not found in vault. Add it with: orbit vault set stripe');
}

export async function stripeFetch(path, project, { credential, stripeAccount, apiVersion } = {}) {
  const token = credential === undefined ? getStripeToken(project) : credential;
  if (typeof token !== 'string' || !token) throw stripeError('AUTH_FAILED', 'Stripe credential is empty.');
  const url = `https://api.stripe.com${path}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(stripeAccount ? { 'Stripe-Account': stripeAccount } : {}),
      ...(apiVersion ? { 'Stripe-Version': apiVersion } : {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw stripeError('RATE_LIMITED', 'Stripe API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw stripeError('AUTH_FAILED', 'Stripe key is invalid or lacks required permissions.');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw stripeError('API_ERROR', `Stripe API error ${res.status}: ${body}`);
  }
  return res.json();
}

// ── Public API ──────────────────────────────────────────────

/**
 * Combined billing summary: active subs, MRR, recent charges.
 */
export async function stripeSummary(project) {
  const [subsData, chargesData] = await Promise.all([
    stripeFetch('/v1/subscriptions?status=active&limit=100', project),
    stripeFetch('/v1/charges?limit=5', project),
  ]);

  const subs = subsData.data || [];
  let mrrCents = 0;
  for (const sub of subs) {
    for (const item of (sub.items?.data || [])) {
      const plan = item.plan || item.price;
      if (!plan) continue;
      const amount = (plan.amount || 0) * (item.quantity || 1);
      const interval = plan.interval;
      if (interval === 'month') mrrCents += amount;
      else if (interval === 'year') mrrCents += Math.round(amount / 12);
      else if (interval === 'week') mrrCents += Math.round(amount * 52 / 12);
      else if (interval === 'day') mrrCents += Math.round(amount * 365 / 12);
    }
  }

  const charges = (chargesData.data || []).map(c => ({
    id: c.id,
    amount_cents: c.amount,
    amount_formatted: `$${(c.amount / 100).toFixed(2)}`,
    currency: c.currency,
    status: c.status,
    created: new Date(c.created * 1000).toISOString(),
    description: c.description || null,
  }));

  return {
    active_subscriptions: subs.length,
    mrr_cents: mrrCents,
    mrr_formatted: `$${(mrrCents / 100).toFixed(2)}`,
    recent_charges: charges,
  };
}

/**
 * List customers.
 */
export async function stripeCustomers(project, limit = 10) {
  const safeLimit = Math.min(Math.max(1, limit || 10), 25);
  const data = await stripeFetch(`/v1/customers?limit=${safeLimit}`, project);

  return (data.data || []).map(c => ({
    id: c.id,
    email: c.email || null,
    name: c.name || null,
    created: new Date(c.created * 1000).toISOString(),
    subscriptions: (c.subscriptions?.data || []).length > 0
      ? (c.subscriptions.data || []).map(s => s.status)
      : ['none'],
  }));
}

/**
 * Revenue for a period (today, week, month).
 */
export async function stripeRevenue(project, period = 'month') {
  const now = Math.floor(Date.now() / 1000);
  let created;
  if (period === 'today') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    created = Math.floor(d.getTime() / 1000);
  } else if (period === 'week') {
    created = now - 7 * 86400;
  } else {
    created = now - 30 * 86400;
  }

  // Fetch up to 100 charges in the period (paginate if needed for accuracy)
  let totalCents = 0;
  let chargeCount = 0;
  let hasMore = true;
  let startingAfter = null;

  while (hasMore) {
    let url = `/v1/charges?limit=100&created[gte]=${created}`;
    if (startingAfter) url += `&starting_after=${startingAfter}`;
    const data = await stripeFetch(url, project);
    const charges = data.data || [];

    for (const c of charges) {
      if (c.status === 'succeeded') {
        totalCents += c.amount;
        chargeCount++;
      }
    }

    hasMore = data.has_more && charges.length > 0;
    if (hasMore) startingAfter = charges[charges.length - 1].id;

    // Safety: cap at 1000 charges to avoid runaway pagination
    if (chargeCount > 1000) break;
  }

  return {
    period,
    total_cents: totalCents,
    total_formatted: `$${(totalCents / 100).toFixed(2)}`,
    charge_count: chargeCount,
    average_charge_cents: chargeCount > 0 ? Math.round(totalCents / chargeCount) : 0,
    average_charge_formatted: chargeCount > 0 ? `$${(Math.round(totalCents / chargeCount) / 100).toFixed(2)}` : '$0.00',
  };
}
