// #7807 — ONE canonical usage-provider vocabulary for the rendered Usage drawer
// and the server-side quota machinery.
//
// The drawer and the sidebar chip list both render from an ordered provider list
// (src/dashboard.html, QUOTA_PROVIDERS) so the two surfaces cannot disagree about
// which runners are shown. This module is the server's half of that same list:
// it normalizes the persisted hide list and answers "is this runner hidden?"
// for the background pollers, the retry routes, and the alert cycle.
//
// Provider ids are the same keys the canonical quota snapshot uses
// (quota.claude / quota.codex / quota.antigravity / quota.grok / quota.opencodeGo / quota.commandCode).
export const QUOTA_PROVIDER_IDS = ['claude', 'codex', 'antigravity', 'grok', 'opencodeGo', 'commandCode'];

export const QUOTA_HIDDEN_PROVIDERS_SETTING = 'quotaHiddenProviders';

const QUOTA_PROVIDER_SET = new Set(QUOTA_PROVIDER_IDS);

// The persisted setting is the ONLY visibility authority both surfaces read, so
// a hand-edited or older value cannot produce an unknown provider or a duplicate.
export function normalizeQuotaHiddenProviders(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!QUOTA_PROVIDER_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function isQuotaProviderHidden(settings, id) {
  if (!QUOTA_PROVIDER_SET.has(id)) return false;
  return normalizeQuotaHiddenProviders(settings?.[QUOTA_HIDDEN_PROVIDERS_SETTING]).includes(id);
}

export function quotaHiddenProviderSet(settings) {
  return new Set(normalizeQuotaHiddenProviders(settings?.[QUOTA_HIDDEN_PROVIDERS_SETTING]));
}

// A copy of the canonical quota snapshot with every hidden provider's data
// removed. The alert cycle and the notification observers run on this copy, so a
// hidden runner can neither fire a threshold alert nor appear in a window-reset
// notification or the daily summary.
export function stripHiddenQuotaProviders(quotaData, settings) {
  if (!quotaData || typeof quotaData !== 'object') return quotaData;
  const hidden = quotaHiddenProviderSet(settings);
  if (!hidden.size) return quotaData;
  const stripped = { ...quotaData };
  let removed = false;
  for (const id of QUOTA_PROVIDER_IDS) {
    if (hidden.has(id) && Object.prototype.hasOwnProperty.call(stripped, id)) {
      delete stripped[id];
      removed = true;
    }
  }
  return removed ? stripped : quotaData;
}
