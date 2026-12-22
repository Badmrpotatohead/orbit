// ── Credits + Stripe routes (Phase 2b modular split) ───────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §50.
//
// Mounts on the passed Express app:
//   • GET  /credits                 — balance + recent transactions + tier + usage summary
//   • GET  /credits/transactions    — paginated transaction history
//   • POST /credits/add             — deprecated stub (returns 410)
//   • GET  /credits/check           — pre-flight cost check for a provider/model
//   • GET  /credits/tiers           — purchase tier catalogue
//   • GET  /stripe/success          — post-Checkout redirect landing page (refreshes account, then auto-closes)
//   • GET  /stripe/cancel           — post-Checkout redirect landing page for cancellations (auto-closes)
//
// Dependencies:
//   • `app`                  — Express app instance
//   • `getCreditsModule`     — async helper that lazy-loads `./credits.js` (stays in server.js
//                              because the DevTools routes /api/dev/credits/grant and
//                              /api/dev/credits/remove also call it; per Phase 2b's "helpers
//                              used by other route groups stay" rule)
//   • `broadcastDeployEvent` — closure-bound on the per-app SSE/WebSocket client sets
//   • Direct import: `peekSecret` from `../vault.js` (cache-only; no request-path IO)
//
// What this file deliberately does NOT extract:
//   • `getCreditsModule` + the `_credits` lazy-import cache — see above.
//   • The Stripe Checkout creation route (if any) — none currently exists; the only
//     in-process Stripe surface is the two redirect landing pages.
//
// Notes on auth: none of these 7 routes use `requireLocalhost`. The two `/stripe/*`
// pages must be reachable from a tunneled URL (Stripe redirects the user there after
// a Checkout session) and the `/credits/*` routes lean on the global token auth
// applied by request-pipeline.js. Behavior preserved verbatim.

import { peekSecret } from '../vault.js';
import { log } from '../logger.js';
import { createJsonRouteCache } from '../route-response-cache.js';
import { createHash } from 'node:crypto';

export const CREDITS_ROUTE_TIMEOUT_MS = 12_000;

class CreditsRouteTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`Credits request timed out after ${timeoutMs}ms`);
    this.code = 'credits_timeout';
  }
}

async function withinTimeout(work, timeoutMs) {
  let timer = null;
  const pending = Promise.resolve().then(work);
  // A timed-out dependency may settle later. Keep its rejection observed while
  // the route cache releases the raced request from its in-flight map.
  pending.catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CreditsRouteTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function mountStripeRoutes({
  app,
  getCreditsModule,
  broadcastDeployEvent,
  peekSecretFn = peekSecret,
  fetchFn = fetch,
  logFn = log,
  creditsTimeoutMs = CREDITS_ROUTE_TIMEOUT_MS,
}) {
  const creditsCache = createJsonRouteCache('credits', { ttlMs: 5_000, maxEntries: 2 });
  // GET /credits?refresh=true bypasses the five-second response cache. Errors
  // stay typed JSON responses so the dashboard can distinguish an unavailable
  // balance from a real zero without turning an upstream auth failure into a
  // successful-looking empty balance.
  app.get('/credits', async (req, res) => {
    try {
      const force = req.query?.refresh === 'true';
      if (force) creditsCache.invalidate();
      // The route response cache is short-lived, but it must still be scoped to
      // the credential that owns the balance. A missing cache-only secret is
      // deliberately uncached; credits.js can warm the vault asynchronously.
      const jwt = peekSecretFn('sivants-jwt');
      if (!jwt) creditsCache.invalidate();
      const cacheKey = jwt
        ? `account:${createHash('sha256').update(String(jwt)).digest('hex').slice(0, 16)}`
        : `uncached:${Math.random().toString(36).slice(2)}`;
      await creditsCache.send(res, cacheKey, async () => {
        return withinTimeout(async () => {
          const c = await getCreditsModule();
          // `refresh=true` must cross both cache boundaries: this short route
          // cache and credits.js's longer authoritative-balance cache.
          const data = await c.getBalance({ force });
          const summary = await c.getUsageSummary({ balanceData: data });
          return {
            status: data.status || (typeof data.balance === 'number' ? 'ok' : 'unavailable'),
            authenticated: data.authenticated,
            balance: data.balance,
            ...(data.status === 'ok' ? { included: data.included ?? null, available: data.available ?? data.balance } : {}),
            transactions: data.transactions || [],
            tier: data.tier || null,
            is_alpha: !!data.is_alpha,
            error: data.error || null,
            code: data.code || null,
            retryable: !!data.retryable,
            accountKey: data.accountKey || null,
            summary,
          };
        }, creditsTimeoutMs);
      });
    } catch (err) {
      if (res.headersSent) return;
      if (err?.code === 'credits_timeout') {
        res.status(504).json({
          status: 'unavailable',
          authenticated: null,
          balance: null,
          error: 'Credits request timed out. Please try again.',
          code: 'credits_timeout',
          retryable: true,
        });
        return;
      }
      logFn(`[credits] GET /credits failed: ${err?.message || err}`);
      res.status(502).json({
        status: 'unavailable',
        authenticated: null,
        balance: null,
        error: 'Unable to load credits. Please try again.',
        code: 'credits_unavailable',
        retryable: true,
      });
    }
  });

  app.get('/credits/transactions', async (req, res) => {
    const c = await getCreditsModule();
    const count = parseInt(req.query.count) || 20;
    try {
      const transactions = await c.getTransactions(count);
      res.json({ transactions });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/credits/add', async (_req, res) => {
    res.status(410).json({ error: 'Local credit additions are deprecated. Credits are managed server-side via Stripe and sivants-api.' });
  });

  app.get('/credits/check', async (req, res) => {
    const c = await getCreditsModule();
    const { provider = 'anthropic', model = 'claude-sonnet-5' } = req.query;
    try {
      const result = await c.canSendMessage(provider, model, peekSecret);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/credits/tiers', async (_req, res) => {
    const c = await getCreditsModule();
    try {
      const tiers = typeof c.getPacks === 'function' ? await c.getPacks() : [];
      res.json({ tiers });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ==========================================================================
  // Stripe Checkout Redirect Routes (#645)
  // ==========================================================================

  app.get('/stripe/success', async (_req, res) => {
    // Refresh account state from sivants-api so the UI reflects the new tier immediately
    try {
      const secret = peekSecretFn('sivants-jwt');
      const jwt = (typeof secret === 'string' ? secret : null) || null;
      if (jwt) {
        const meResp = await fetchFn('https://api.sivants.com/auth/me', {
          headers: { 'Authorization': `Bearer ${jwt}` },
          signal: AbortSignal.timeout(10000),
        });
        if (meResp.ok) {
          const account = await meResp.json();
          broadcastDeployEvent({ type: 'stripe-subscription-activated', account });
        }
      }
    } catch (err) {
      logFn(`[stripe] checkout-success account refresh failed: ${err?.message || err}`);
      // Non-fatal: preserve the successful checkout landing page response.
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Subscription Activated — Orbit</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #0f1117; color: #e2e8f0; display: flex; align-items: center;
           justify-content: center; min-height: 100vh; padding: 2rem; }
    .card { background: #1a1d2e; border: 1px solid #2d3148; border-radius: 16px;
            padding: 2.5rem 3rem; max-width: 440px; width: 100%; text-align: center; }
    .icon { font-size: 3rem; margin-bottom: 1.25rem; }
    h1 { font-size: 1.4rem; font-weight: 700; color: #f8fafc; margin-bottom: 0.75rem; }
    p { font-size: 0.95rem; color: #94a3b8; line-height: 1.6; margin-bottom: 0.5rem; }
    .countdown { font-size: 0.8rem; color: #475569; margin-top: 1.5rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🎉</div>
    <h1>Subscription activated!</h1>
    <p>Your Orbit Pro features are now enabled.</p>
    <p>Return to Orbit and open <strong>Settings → Sivants</strong> to see your updated plan.</p>
    <p class="countdown" id="cd">This tab will close in 3 seconds…</p>
  </div>
  <script>
    let s = 3;
    const el = document.getElementById('cd');
    const t = setInterval(() => {
      s--;
      if (s <= 0) { clearInterval(t); window.close(); }
      else el.textContent = 'This tab will close in ' + s + ' second' + (s === 1 ? '' : 's') + '…';
    }, 1000);
  </script>
</body>
</html>`);
  });

  app.get('/stripe/cancel', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Checkout Cancelled — Orbit</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #0f1117; color: #e2e8f0; display: flex; align-items: center;
           justify-content: center; min-height: 100vh; padding: 2rem; }
    .card { background: #1a1d2e; border: 1px solid #2d3148; border-radius: 16px;
            padding: 2.5rem 3rem; max-width: 440px; width: 100%; text-align: center; }
    .icon { font-size: 3rem; margin-bottom: 1.25rem; }
    h1 { font-size: 1.4rem; font-weight: 700; color: #f8fafc; margin-bottom: 0.75rem; }
    p { font-size: 0.95rem; color: #94a3b8; line-height: 1.6; margin-bottom: 0.5rem; }
    .countdown { font-size: 0.8rem; color: #475569; margin-top: 1.5rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">↩️</div>
    <h1>Checkout cancelled</h1>
    <p>No charge was made. You can subscribe any time from <strong>Settings → Account</strong>.</p>
    <p class="countdown" id="cd">This tab will close in 3 seconds…</p>
  </div>
  <script>
    let s = 3;
    const el = document.getElementById('cd');
    const t = setInterval(() => {
      s--;
      if (s <= 0) { clearInterval(t); window.close(); }
      else el.textContent = 'This tab will close in ' + s + ' second' + (s === 1 ? '' : 's') + '…';
    }, 1000);
  </script>
</body>
</html>`);
  });
}
