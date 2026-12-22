const ZERO_SAVINGS = Object.freeze({ costSavedUsd: 0, queriesServed: 0 });
// This is the valuation used by the pre-#5229 Memtrace session-stats path:
// $3 per million avoided tokens.
const MEMTRACE_USD_PER_SAVED_TOKEN = 0.000003;

function numberFrom(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return 0;
}

function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function entryTimestampMs(entry) {
  return timestampMs(entry?.timestamp ?? entry?.created_at ?? entry?.createdAt ?? entry?.at ?? entry?.time);
}

function entrySavedTokens(entry) {
  return Math.max(0, numberFrom(
    entry?.context_tokens_avoided_est,
    entry?.contextTokensAvoidedEst,
  ));
}

function entryCostSavedUsd(entry) {
  return entrySavedTokens(entry) * MEMTRACE_USD_PER_SAVED_TOKEN;
}

function roundUsd(value) {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function entryQueryCount(entry) {
  const explicit = numberFrom(
    entry?.queries_served,
    entry?.queriesServed,
    entry?.query_count,
    entry?.queryCount,
    entry?.queries,
  );
  return explicit > 0 ? explicit : 1;
}

function addEntry(total, entry) {
  total.costSavedUsd += entryCostSavedUsd(entry);
  total.queriesServed += entryQueryCount(entry);
}

export function parseMemtraceLedgerJsonl(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const entry = JSON.parse(line);
      return entry && typeof entry === 'object' && !Array.isArray(entry) ? [entry] : [];
    } catch {
      return [];
    }
  });
}

export function aggregateMemtraceLedger(entries, sessionStartMs = null) {
  const allTime = { ...ZERO_SAVINGS };
  const session = { ...ZERO_SAVINGS };
  const start = timestampMs(sessionStartMs);
  const sessionScopeAvailable = Number.isFinite(start);

  for (const entry of Array.isArray(entries) ? entries : []) {
    addEntry(allTime, entry);
    if (sessionScopeAvailable && entryTimestampMs(entry) >= start) addEntry(session, entry);
  }

  allTime.costSavedUsd = roundUsd(allTime.costSavedUsd);
  session.costSavedUsd = roundUsd(session.costSavedUsd);

  return {
    allTime,
    session: sessionScopeAvailable ? session : null,
    sessionScopeAvailable,
  };
}

export function buildMemtraceSavingsSnapshot(text, sessionStartMs = null) {
  return aggregateMemtraceLedger(parseMemtraceLedgerJsonl(text), sessionStartMs);
}
