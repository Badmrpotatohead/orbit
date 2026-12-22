// ============================================================
// Orbit — Spend Gate (#3982, "Spend gate 1B")
// ============================================================
// Two-threshold spend model enforced at a SHARED pre-flight that every
// Sivants-billed provider request passes through:
//
//   • softCapUsd     — under this, Sivants-billed calls are subscription-covered
//                      (free). At/over it, calls fall through to Sivants Credits.
//   • hardCeilingUsd — at/over this, ALL Sivants spend (incl. credits) is BLOCKED
//                      until a manual same-day override (auto-resets at midnight).
//
// BYOK and free/local Orbit ops are NEVER gated and NEVER move the accumulator.
//
// FAIL-SAFE ASYMMETRY (deliberate — do NOT "fix" it):
//   • Soft cap fails OPEN: if the remote balance can't be verified we treat the
//     call as covered so under-cap covered work never hard-blocks on a network
//     blip. The LOCAL hard ceiling still guards.
//   • Hard ceiling fails CLOSED: it is enforced from local data only (the
//     in-memory accumulator seeded from the local api_usage table), so it holds
//     even when sivants-api is down.
//
// Classifier consistency: the pre-flight derives its BYOK/Sivants classification
// from the SAME resolver the recorder uses (resolveApiUsageBillingSource). A call
// is classified ONCE so the gate's exemption can never disagree with the
// accumulator's exclusion.
import { normalizeApiUsageCallType } from './verification-input-trim.js';
import { assertSwarmSpendAvailable } from './swarm-meter.js';

//
// SUBSCRIPTION-ESTIMATE EXCLUSION (#spend-gate subscription bug):
// The claude/codex/agy subscription ingests record API-RATE ESTIMATES of
// flat-rate subscription usage (tokens × API price) under call_type
// `*_subscription`. These are informational only — they are NOT real Sivants
// metered spend and must NEVER move the daily ceiling. A large Claude Code
// session (e.g. 1.7M Opus output tokens ≈ $43 at API rates) would otherwise
// trip the $20 ceiling and block real Sivants-proxied work, even though no
// Sivants money was spent. Some of these rows were also mis-tagged
// billing_source='sivants' instead of 'subscription', so we exclude by
// call_type — which holds regardless of how the row's billing_source is tagged.
export const SUBSCRIPTION_ESTIMATE_CALL_TYPES = new Set([
  'claude_subscription',
  'codex_subscription',
  'agy_subscription',
  'grok_subscription',
]);
const SUBSCRIPTION_ESTIMATE_SQL_LIST = [...SUBSCRIPTION_ESTIMATE_CALL_TYPES]
  .map((c) => `'${c}'`)
  .join(', ');

/**
 * Epoch ms of the most recent local midnight in `tz`. Computed without any
 * dependency: read the current wall-clock time in the zone and subtract the
 * seconds elapsed since its midnight. DST transitions shift this by an hour at
 * most, which is immaterial for a daily spend window.
 */
export function startOfDayMs(tz, now = Date.now()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]),
    );
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    const second = Number(parts.second);
    if ([hour, minute, second].some((n) => !Number.isFinite(n))) throw new Error('bad tz parts');
    const secsSinceMidnight = hour * 3600 + minute * 60 + second;
    return now - secsSinceMidnight * 1000 - (now % 1000);
  } catch {
    // UTC-midnight fallback if the timezone is invalid in this runtime.
    return now - (now % 86_400_000);
  }
}

/**
 * Create a spend-gate instance. All collaborators are injected so the gate is
 * unit-testable without a live DB, config file, or sivants-api.
 *
 * @param {object} deps
 * @param {() => object}   deps.loadConfig          — returns the Orbit disk config
 * @param {() => object}   deps.getSpendCapConfig   — (diskConfig) => normalized spendCap
 * @param {() => object}   [deps.getApolloChatRollingCapConfig] — (diskConfig) => normalized apollo chat rolling cap
 * @param {() => object}   deps.getDb               — returns the better-sqlite-like db
 * @param {Function}       deps.resolveBillingSource— resolveApiUsageBillingSource (classifier)
 * @param {object}         deps.credits             — { canSendMessage, spendCredits }
 * @param {Function}       deps.getSecretFn         — vault getSecret (for isByok)
 * @param {Function}       [deps.log]
 * @param {() => number}   [deps.now]
 */
export function createSpendGate(deps = {}) {
  const {
    loadConfig,
    getSpendCapConfig,
    getApolloChatRollingCapConfig = null,
    getDb,
    resolveBillingSource,
    credits,
    getSecretFn,
    log = () => {},
    now = () => Date.now(),
  } = deps;

  let _todaySpendUsd = 0;
  let _dayStartMs = null;          // start-of-day the accumulator is seeded for
  let _overrideDayStartMs = null;  // start-of-day the manual override is active for
  let _seeded = false;

  function _cfg() {
    try {
      return getSpendCapConfig(loadConfig());
    } catch {
      // If config can't be read, fall closed on the ceiling but keep the gate on.
      return { enabled: true, softCapUsd: 5, hardCeilingUsd: 20, timezone: 'America/New_York', dayResetMode: 'calendar' };
    }
  }

  // Roll the accumulator over at the day boundary and seed lazily on first use.
  function _ensureCurrentDay(cfg = _cfg()) {
    const todayStart = startOfDayMs(cfg.timezone, now());
    if (_dayStartMs === todayStart && _seeded) return;
    _dayStartMs = todayStart;
    _seeded = true;
    _todaySpendUsd = _seedFromDb(todayStart);
    // A stale override from a previous day no longer applies.
    if (_overrideDayStartMs !== null && _overrideDayStartMs !== todayStart) {
      _overrideDayStartMs = null;
    }
  }

  // Seed today's Sivants-billed spend from the local api_usage table. Filter on
  // billing_source (never model name). Rows recorded before #3965 deployed were
  // tagged 'sivants' by the queue.js:1427 backfill — that over-assigns BYOK
  // history to 'sivants', which is the SAFE direction for a ceiling (it can only
  // make us stop sooner, never spend past it).
  function _seedFromDb(dayStart) {
    try {
      const db = getDb();
      const row = db.prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total
           FROM api_usage
          WHERE billing_source = 'sivants'
            AND call_type NOT IN (${SUBSCRIPTION_ESTIMATE_SQL_LIST})
            AND ts >= ?`,
      ).get(dayStart);
      const total = Number(row?.total);
      return Number.isFinite(total) && total > 0 ? total : 0;
    } catch (err) {
      log(`[spend-gate] seed skipped: ${err?.message || err}`);
      return 0;
    }
  }

  function isOverrideActive() {
    if (_overrideDayStartMs === null) return false;
    const todayStart = startOfDayMs(_cfg().timezone, now());
    return _overrideDayStartMs === todayStart;
  }

  // ── #4695 — Apollo chat rolling cap (separate + additive to the daily gate) ──
  // Resolve the rolling-cap config, defaulting to disabled if no resolver was
  // injected (keeps the gate usable in harnesses that don't wire this).
  const APOLLO_CHAT_CALL_TYPE = 'apollo_chat';
  function _apolloCfg() {
    if (typeof getApolloChatRollingCapConfig !== 'function') {
      return { enabled: false, capUsd: 0.02, windowHours: 5 };
    }
    try {
      return getApolloChatRollingCapConfig(loadConfig());
    } catch {
      // Fall closed on the guard (enabled) with generous defaults if unreadable.
      return { enabled: true, capUsd: 0.02, windowHours: 5 };
    }
  }

  // TRUE SLIDING SUM: the total cost_usd of call_type='apollo_chat' rows whose
  // ts falls within the trailing windowHours from `nowMs`. Recomputed from the
  // DB on every read (rows age out continuously) — never a fixed-bucket reset.
  // The apollo_chat cap ignores everything spent before onboarding finished. Onboarding
  // is a heavy, one-time flow; counting it would leave a brand-new user throttled the
  // moment they start real work. onboardingCompletedAt is stamped when onboarding ends,
  // so the rolling window never reaches back past it. Absent (never onboarded, or a
  // pre-stamp install) → no floor, behaves as before.
  function _onboardingCompletedFloorMs() {
    try {
      const at = Number(loadConfig()?.settings?.onboardingCompletedAt);
      return Number.isFinite(at) && at > 0 ? at : 0;
    } catch { return 0; }
  }

  // Returns { spentUsd, oldestTsInWindow }. oldestTsInWindow is the ts of the
  // earliest in-window row (used to estimate when the window rolls forward).
  function _apolloRollingSpend(windowHours, nowMs) {
    const windowMs = Math.max(1, Number(windowHours) || 5) * 3600 * 1000;
    const windowStartMs = Math.max(nowMs - windowMs, _onboardingCompletedFloorMs());
    try {
      const db = getDb();
      const row = db.prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total, MIN(ts) AS oldest
           FROM api_usage
          WHERE call_type = ?
            AND ts >= ?`,
      ).get(APOLLO_CHAT_CALL_TYPE, windowStartMs);
      const total = Number(row?.total);
      const oldest = Number(row?.oldest);
      return {
        spentUsd: Number.isFinite(total) && total > 0 ? total : 0,
        oldestTsInWindow: Number.isFinite(oldest) && oldest > 0 ? oldest : null,
      };
    } catch (err) {
      log(`[spend-gate] apollo rolling sum skipped: ${err?.message || err}`);
      return { spentUsd: 0, oldestTsInWindow: null };
    }
  }

  return {
    // Explicit startup seed (idempotent — _ensureCurrentDay also seeds lazily).
    seed() {
      try {
        _seeded = false;
        _ensureCurrentDay();
        log(`[spend-gate] seeded todaySpend=$${_todaySpendUsd.toFixed(4)} (since ${new Date(_dayStartMs).toISOString()})`);
      } catch (err) {
        log(`[spend-gate] seed failed: ${err?.message || err}`);
      }
    },

    getTodaySpendUsd() {
      _ensureCurrentDay();
      return _todaySpendUsd;
    },

    isOverrideActive,

    // Owner action: "raise ceiling for today". Logged, manual-only, auto-resets
    // at the next day boundary (because isOverrideActive compares day starts).
    raiseCeilingForToday() {
      const cfg = _cfg();
      _ensureCurrentDay(cfg);
      _overrideDayStartMs = startOfDayMs(cfg.timezone, now());
      log(`[spend-gate] OWNER OVERRIDE — ceiling raised for today (todaySpend=$${_todaySpendUsd.toFixed(2)}, hardCeiling=$${cfg.hardCeilingUsd.toFixed(2)}); resets at midnight ${cfg.timezone}`);
      return this.getState();
    },

    // RECORDER CONVERGENCE — called for every recorded api_usage row (server.js
    // wraps recordApiUsage). Increments the accumulator for billing_source
    // 'sivants' rows ONLY, and runs the tripwire backstop (item 2): if a Sivants
    // row records while we were ALREADY at/over the hard ceiling with no active
    // override, a pre-call site escaped the gate. It can't block (spend already
    // happened) but it makes the missed bypasser loudly visible.
    noteRecordedRow(row = {}, { onEscape } = {}) {
      const source = String(row.billing_source ?? row.billingSource ?? '').trim().toLowerCase();
      if (source !== 'sivants') return; // BYOK / system never move the accumulator
      const callType = String(row.call_type ?? row.callType ?? '').trim().toLowerCase();
      // Subscription-usage estimates are informational only — never move the ceiling.
      if (SUBSCRIPTION_ESTIMATE_CALL_TYPES.has(callType)) return;
      const cfg = _cfg();
      _ensureCurrentDay(cfg);
      if (cfg.enabled && !isOverrideActive() && _todaySpendUsd >= cfg.hardCeilingUsd) {
        try { onEscape?.(_todaySpendUsd, cfg.hardCeilingUsd); } catch { /* logging must never throw */ }
      }
      const cost = Number(row.cost_usd ?? row.costUsd);
      if (Number.isFinite(cost) && cost > 0) _todaySpendUsd += cost;
    },

    /**
     * SHARED PRE-FLIGHT. Call BEFORE every Sivants-billed provider request.
     * Returns a decision; throws (with .code) when the call must be blocked.
     *
     *   decision.state        'exempt' | 'covered' | 'credits'
     *   decision.chargeCredits boolean — settle() spends credits after success
     *   decision.settle(usage) async — POST /credits/spend when chargeCredits
     *
     * @param {{provider?:string, model?:string, isByok?:boolean, callType?:string, call_type?:string}} call
     */
    async assertSivantsSpendAllowed(call = {}) {
      assertSwarmSpendAvailable();
      const { provider = null, model = null, isByok = false } = call;
      // Guided onboarding is Sivants' cost, not the new user's. These are the
      // background calls -- the guided chat, the world matcher, the narrator --
      // that a person never asked for and cannot see happening, so watching them
      // eat a credit balance reads as being charged for the tour.
      //
      // Image generation is deliberately NOT covered here. A user watches an
      // image being made, understands it as work they asked for, and can ask for
      // more of it; it goes through Image Studio's own path and never reaches
      // this gate. Covering it would also make the one expensive, repeatable
      // call in onboarding free to loop.
      if (call.onboarding === true) {
        return { state: 'covered', chargeCredits: false, settle: async () => {}, reason: 'onboarding' };
      }
      // The recorder uses this same normalizer, so a spend debit carries the
      // exact call_type vocabulary stored in api_usage.
      const callType = normalizeApiUsageCallType(call.callType ?? call.call_type);
      const noop = async () => {};
      const cfg = _cfg();
      // Wiki curation is a subscription service. Its call type is fail-closed
      // before the ordinary BYOK/soft-cap/credit decision can be reached.
      if (callType === 'wiki_curator') {
        _ensureCurrentDay(cfg);
        const blocked = (reason) => {
          const error = new Error(`Covered Wiki curator unavailable: ${reason}`);
          error.code = 'CURATOR_COVERED_UNAVAILABLE';
          error.reason = reason;
          throw error;
        };
        if (isByok || resolveBillingSource({ provider, model, isByok }) !== 'sivants') blocked('billing_source_unavailable');
        if (_todaySpendUsd >= cfg.softCapUsd) blocked('soft_cap_exhausted');
        if (_todaySpendUsd >= cfg.hardCeilingUsd && !isOverrideActive()) blocked('hard_ceiling_exhausted');
        let balance;
        try { balance = await credits.getBalance(); }
        catch { blocked('subscription_unavailable'); }
        const subscription = balance?.subscription;
        const covers = subscription?.covers;
        if (balance?.authenticated !== true || subscription?.status !== 'active'
            || !Array.isArray(covers) || !covers.some((value) => value === 'wiki_curator' || value === 'apollo')) {
          blocked('subscription_unavailable');
        }
        log('[spend-gate] wiki_curator covered by Sivants subscription');
        return { state: 'covered', chargeCredits: false, settle: noop, reason: 'wiki_curator_subscription' };
      }
      if (!cfg.enabled) return { state: 'covered', chargeCredits: false, settle: noop };

      // Classify ONCE, from the recorder's resolver, so exemption == exclusion.
      const billingSource = resolveBillingSource({ provider, model, isByok });
      if (billingSource !== 'sivants') {
        return { state: 'exempt', chargeCredits: false, settle: noop };
      }

      _ensureCurrentDay(cfg);
      const todaySpend = _todaySpendUsd;

      // HARD CEILING — local data only, fail-closed.
      if (todaySpend >= cfg.hardCeilingUsd && !isOverrideActive()) {
        const err = new Error(
          `Daily Sivants spend limit reached ($${todaySpend.toFixed(2)} of $${cfg.hardCeilingUsd.toFixed(2)}). ` +
          `Spending is paused until you raise the ceiling for today, or it resets at midnight (${cfg.timezone}).`,
        );
        err.code = 'SPEND_HARD_CEILING';
        err.userFacing = true;
        throw err;
      }

      // SOFT CAP -> CREDITS. Under the cap → covered (free). Over → credits/blocked.
      const subscriptionCapExceeded = todaySpend >= cfg.softCapUsd;
      let verdict;
      try {
        verdict = await credits.canSendMessage(provider, model, getSecretFn, { subscriptionCapExceeded });
      } catch (err) {
        // Soft cap FAILS OPEN — a thrown balance check must not hard-block
        // under/over-cap covered work; the local hard ceiling above still guards.
        log(`[spend-gate] canSendMessage threw (${err?.message || err}); failing open (covered). Hard ceiling still guards.`);
        return { state: 'covered', chargeCredits: false, settle: noop };
      }

      if (verdict?.allowed) {
        const viaCredits = subscriptionCapExceeded
          && verdict.byok !== true
          && verdict.subscription !== true
          && verdict.covered !== true;
        if (viaCredits) {
          return {
            state: 'credits',
            chargeCredits: true,
            settle: async (usage = {}) => {
              try {
                const result = await credits.spendCredits(model, {
                  input: Number(usage.input) || 0,
                  output: Number(usage.output) || 0,
                  callType,
                });
                if (!result?.ok) log(`[spend-gate] credit spend not recorded (${result?.reason || 'unknown'}) model=${model}`);
              } catch (err) {
                log(`[spend-gate] credit spend failed model=${model}: ${err?.message || err}`);
              }
            },
          };
        }
        return { state: 'covered', chargeCredits: false, settle: noop };
      }

      // Not allowed. Block ONLY on a definitive, authenticated insufficient
      // balance. Anything that smells like a fetch/connectivity failure FAILS
      // OPEN (soft cap fails open; the hard ceiling is the real guard).
      const definitiveInsufficient =
        verdict?.authenticated !== false &&
        !verdict?.fetchError &&
        Number.isFinite(verdict?.balance);
      if (definitiveInsufficient) {
        const err = new Error(verdict?.reason || 'Insufficient Sivants credits.');
        err.code = 'SPEND_CREDITS_BLOCKED';
        err.userFacing = true;
        throw err;
      }
      log(`[spend-gate] balance unverifiable (${verdict?.reason || verdict?.fetchError || 'unknown'}); failing open (covered). Hard ceiling still guards.`);
      return { state: 'covered', chargeCredits: false, settle: noop };
    },

    // State for the api-usage/health endpoint + dashboard banner.
    getState() {
      const cfg = _cfg();
      _ensureCurrentDay(cfg);
      const todaySpendUsd = Math.round(_todaySpendUsd * 10000) / 10000;
      const overrideActive = isOverrideActive();
      let state = 'covered';
      if (cfg.enabled) {
        if (todaySpendUsd >= cfg.hardCeilingUsd && !overrideActive) state = 'blocked';
        else if (todaySpendUsd >= cfg.softCapUsd) state = 'credits';
      }
      return {
        enabled: cfg.enabled,
        todaySpendUsd,
        softCapUsd: cfg.softCapUsd,
        hardCeilingUsd: cfg.hardCeilingUsd,
        timezone: cfg.timezone,
        state,
        overrideActive,
      };
    },

    // ── #4695 — Apollo chat rolling cap ─────────────────────────────────────
    // Live state for the Apollo chat window's headroom indicator + block copy.
    // Everything here is scoped strictly to call_type='apollo_chat' and never
    // touches the daily accumulator above.
    getApolloChatRollingState() {
      const cfg = _apolloCfg();
      const nowMs = now();
      const { spentUsd, oldestTsInWindow } = _apolloRollingSpend(cfg.windowHours, nowMs);
      const capUsd = cfg.capUsd;
      const remainingUsd = Math.max(0, capUsd - spentUsd);
      const usedFraction = capUsd > 0 ? Math.min(1, spentUsd / capUsd) : 1;
      const blocked = cfg.enabled && spentUsd >= capUsd;
      // Rough estimate of when the window rolls forward enough to matter: the
      // earliest in-window row ages out at oldestTs + windowMs. Upper-bounded by
      // the full window length. Used only for plain-language "clears soon" copy.
      const windowMs = Math.max(1, cfg.windowHours) * 3600 * 1000;
      const clearsAtMs = oldestTsInWindow ? oldestTsInWindow + windowMs : nowMs + windowMs;
      return {
        enabled: cfg.enabled,
        blocked,
        capUsd,
        spentUsd: Math.round(spentUsd * 1e6) / 1e6,
        remainingUsd: Math.round(remainingUsd * 1e6) / 1e6,
        usedFraction: Math.round(usedFraction * 1000) / 1000,
        windowHours: cfg.windowHours,
        clearsAtMs,
      };
    },

    // ENFORCEMENT GATE. Call BEFORE an apollo_chat model turn. Throws a
    // user-facing error (code APOLLO_CHAT_ROLLING_CAP) when the trailing-window
    // sum is at/over the cap — a real block, not informational. No-op when the
    // guard is disabled. Never affects any other call_type or the daily cap.
    assertApolloChatRollingAllowed() {
      const cfg = _apolloCfg();
      if (!cfg.enabled) return { blocked: false };
      const nowMs = now();
      const { spentUsd, oldestTsInWindow } = _apolloRollingSpend(cfg.windowHours, nowMs);
      if (spentUsd >= cfg.capUsd) {
        // Tell the user WHAT the limit is and WHEN it lifts, not just that something
        // paused. The oldest in-window turn ages out at oldestTs + window, which is the
        // soonest chat can resume (usually enough, since the cap is crossed by one turn).
        const windowHours = Math.max(1, Math.round(cfg.windowHours));
        const windowMs = windowHours * 3600 * 1000;
        const clearsAtMs = oldestTsInWindow ? oldestTsInWindow + windowMs : nowMs + windowMs;
        let when;
        try {
          when = new Date(clearsAtMs).toLocaleTimeString('en-US', {
            timeZone: _cfg().timezone, hour: 'numeric', minute: '2-digit',
          });
        } catch { when = null; }
        const err = new Error(
          `Apollo chat has a rolling ${windowHours}-hour usage limit, and you've reached it for now. `
          + (when
            ? `It lifts automatically around ${when}`
            : 'It lifts automatically in a few hours')
          + ` — you don't need to do anything, and the rest of Orbit keeps working. `
          + `If you want more headroom, add your own API key in Vault to run Apollo on your key instead.`,
        );
        err.code = 'APOLLO_CHAT_ROLLING_CAP';
        err.userFacing = true;
        err.clearsAtMs = clearsAtMs;
        throw err;
      }
      return { blocked: false };
    },

    // ── Test seam ────────────────────────────────────────────────────────────
    _internals: {
      reset() { _todaySpendUsd = 0; _dayStartMs = null; _overrideDayStartMs = null; _seeded = false; },
      setTodaySpend(v) { _ensureCurrentDay(); _todaySpendUsd = Number(v) || 0; },
    },
  };
}
