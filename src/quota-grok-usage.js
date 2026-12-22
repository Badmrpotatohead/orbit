// Grok usage parsers — billing API payload + TUI `/usage` panel text.

const TIER_LABELS = {
  XPremiumPlus: 'X Premium+',
  x_premium_plus: 'X Premium+',
  XPremium: 'X Premium',
  x_premium: 'X Premium',
  SuperGrok: 'SuperGrok',
  SuperGrokHeavy: 'SuperGrok Heavy',
  SuperGrokPlus: 'SuperGrok Plus',
  SuperGrokLite: 'SuperGrok Lite',
  supergrok: 'SuperGrok',
  supergrok_heavy: 'SuperGrok Heavy',
  supergrok_plus: 'SuperGrok Plus',
  supergrok_lite: 'SuperGrok Lite',
};

export function formatGrokTierLabel(raw, fallback = 'X Premium+') {
  const key = String(raw || '').trim();
  if (!key) return fallback;
  if (TIER_LABELS[key]) return TIER_LABELS[key];
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\bPlus\b/i, '+')
    .replace(/\s+/g, ' ')
    .trim() || fallback;
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function resetFromIso(endRaw, nowMs) {
  const endMs = Date.parse(endRaw);
  if (!Number.isFinite(endMs)) return { resetsAt: null, resetsInText: null };
  const date = new Date(endMs);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const resetsInText = `Resets ${months[date.getMonth()]} ${date.getDate()}`;
  return {
    resetsAt: Math.floor(endMs / 1000),
    resetsInText: endMs > nowMs ? resetsInText : 'Resets soon',
  };
}

export function parseGrokBillingSnapshot(payload, { nowMs = Date.now(), tier } = {}) {
  const config = payload?.config && typeof payload.config === 'object'
    ? payload.config
    : (payload && typeof payload === 'object' ? payload : null);
  if (!config) return null;

  const products = Array.isArray(config.productUsage) ? config.productUsage : [];
  const grokBuild = products.find((item) => String(item?.product || '').toLowerCase() === 'grokbuild');
  const period = config.currentPeriod && typeof config.currentPeriod === 'object' ? config.currentPeriod : {};
  const hasBillingPeriod = Object.keys(period).length > 0
    || (config.billingPeriodStart && config.billingPeriodEnd);
  const parsedUsedPct = clampPct(
    grokBuild?.usagePercent ?? grokBuild?.usedPercent ?? grokBuild?.usedPct ?? config.creditUsagePercent,
  );
  const usedPct = parsedUsedPct == null && hasBillingPeriod ? 0 : parsedUsedPct;
  if (usedPct == null) return null;

  const { resetsAt, resetsInText } = resetFromIso(period.end || config.billingPeriodEnd, nowMs);
  // #8539 — the period start lets weekly history measure pace over the real window.
  const startMs = Date.parse(period.start || config.billingPeriodStart);
  const startsAt = Number.isFinite(startMs) ? Math.floor(startMs / 1000) : null;
  const resolvedTier = formatGrokTierLabel(tier || config.subscriptionTier || config.subscription_tier);

  return {
    account: resolvedTier,
    tier: resolvedTier,
    source: 'grok-billing',
    lastUpdated: nowMs,
    weekly: {
      usedPct,
      remainingPct: 100 - usedPct,
      resetsAt,
      startsAt,
      resetsInText,
      tier: resolvedTier,
    },
  };
}

export function stripGrokUsageText(raw) {
  return String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;]*[Hf]/g, '\n')
    .replace(/\x1b\[[0-9;?]*[JK]/g, '')
    .replace(/\x1b\[[0-9;?=>!]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()#][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>78Mc]/g, '')
    .replace(/[─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯░▒▓█▀▄▌▐■□▪▫◦•·]/g, ' ')
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣷⣯⣟⡿⢿⣻⣽⣾]/gu, '')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function parseGrokUsageSnapshot(raw, nowMs = Date.now()) {
  const clean = stripGrokUsageText(raw);
  if (!clean) return null;

  const weeklyIdx = clean.search(/Weekly limit/i);
  if (weeklyIdx < 0) return null;

  const weeklyText = clean.slice(weeklyIdx);

  // Extract tier label inside parentheses, e.g. "Weekly limit (X Premium+)"
  const tierMatch = weeklyText.match(/Weekly limit\s*\(([^)]+)\)/i);
  const tier = tierMatch ? tierMatch[1].trim() : 'X Premium+';

  // Prefer an explicit used bar. "left: 46%" is remaining, not used.
  const leftMatch = weeklyText.match(/left:\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  const pctMatch = weeklyText.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  if (!pctMatch && !leftMatch) return null;

  let usedPct;
  if (leftMatch && (!pctMatch || weeklyText.indexOf(leftMatch[0]) <= weeklyText.indexOf(pctMatch[0]))) {
    usedPct = clampPct(100 - Number(leftMatch[1]));
  } else {
    usedPct = clampPct(pctMatch[1]);
  }
  if (usedPct == null) return null;
  const remainingPct = 100 - usedPct;

  // Extract reset date line. Current Grok modal uses "Next reset:".
  let resetsAt = null;
  let resetsInText = null;

  const resetDateMatch = weeklyText.match(/(?:Next reset|Resets):\s*([A-Za-z]+\s+\d{1,2}(?:,\s*\d{1,2}:\d{2})?)/i);
  if (resetDateMatch) {
    resetsInText = `Resets ${resetDateMatch[1].trim()}`;
    try {
      const nowObj = new Date(nowMs);
      const year = nowObj.getFullYear();
      const dateStr = `${resetDateMatch[1].trim()} ${year}`;
      const parsedTs = Date.parse(dateStr);
      if (Number.isFinite(parsedTs)) {
        resetsAt = Math.floor(parsedTs / 1000);
      }
    } catch { /* ignore date parse failure */ }
  } else {
    const refreshM = weeklyText.match(/Resets in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
    if (refreshM && (refreshM[1] || refreshM[2] || refreshM[3])) {
      const days = refreshM[1] ? parseInt(refreshM[1], 10) : 0;
      const hours = refreshM[2] ? parseInt(refreshM[2], 10) : 0;
      const minutes = refreshM[3] ? parseInt(refreshM[3], 10) : 0;
      const totalSec = days * 86400 + hours * 3600 + minutes * 60;
      if (totalSec > 0) {
        resetsAt = Math.floor((nowMs + totalSec * 1000) / 1000);
        resetsInText = `Resets in ${days ? `${days}d ` : ''}${hours ? `${hours}h ` : ''}${minutes}m`.trim();
      }
    }
  }

  return {
    account: tier,
    tier,
    source: 'grok-cli',
    lastUpdated: nowMs,
    weekly: {
      usedPct,
      remainingPct,
      resetsAt,
      resetsInText,
      tier,
    },
  };
}
