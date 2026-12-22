// Session usage arrives from the harness channel, never an agent tool argument.
import { AsyncLocalStorage } from 'node:async_hooks';
const sessionScope = new AsyncLocalStorage();
const spendChecks = new Set();
const listeners = new Set();
const totals = new Map();
export function onSwarmUsage(listener) { listeners.add(listener); return () => listeners.delete(listener); }
export function withSwarmMeteredSession(sessionId, callback) { return sessionId ? sessionScope.run(sessionId, callback) : callback(); }
export function registerSwarmSpendCheck(check) { spendChecks.add(check); return () => spendChecks.delete(check); }
export function assertSwarmSpendAvailable() {
  for (const check of spendChecks) {
    const reason = check(sessionScope.getStore());
    if (reason) throw Object.assign(new Error(reason), { code: 'SWARM_SPEND_LIMIT' });
  }
}
export function sessionTokenTotal(id) { return totals.get(id)?.tokens ?? null; }
export function recordSessionResultUsage(id, event) {
  const u = event?.usage;
  if (!u || typeof u !== 'object') return null;
  const input = u.input_tokens ?? u.inputTokens ?? u.prompt_tokens;
  const output = u.output_tokens ?? u.outputTokens ?? u.completion_tokens;
  if (![input, output].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return null;
  const prior = totals.get(id) || { tokens: 0, seen: new Set() };
  if (event.uuid && prior.seen.has(event.uuid)) return prior.tokens;
  if (event.uuid) prior.seen.add(event.uuid);
  prior.tokens += input + output + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
  totals.set(id, prior);
  for (const listener of listeners) listener({ sessionId: id, tokens: prior.tokens });
  return prior.tokens;
}
export function recordSwarmPaidUsage(row) {
  if (!row || ['subscription', 'local'].includes(row.billing_source) || /_subscription$/.test(row.call_type || '')) return;
  if (!(Number(row.cost_usd) > 0)) return;
  for (const listener of listeners) listener({ sessionId: sessionScope.getStore() || row.session_id || null, paidUsd: Number(row.cost_usd), row });
}
