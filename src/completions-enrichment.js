import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createQueueDataRevisionCache } from './queue-data-revision-cache.js';

// Reuse the queue's byte-bounded revision cache, replacing repeated whole-page
// terminal-card rebuilds. Retain at most one maximum page, without a TTL.
export function createCompletionsEnrichment({ maxEntries, getRows,
  reasons, evidence, availability, checks, fileSignature, setHeavyOp, clearHeavyOp, onMeasurement }) {
  const cache = createQueueDataRevisionCache({ maxEntries });
  return async function enrich(slug, entries, reachability) {
    const measurement = { project: slug, entries: entries.length, hits: 0, steps: {}, slowest: [], maxHoldMs: 0 };
    const started = performance.now();
    const label = `completions-enrichment:${slug}`;
    async function step(name, work) {
      // An async operation must never retain the breadcrumb while yielding:
      // unrelated work should not inherit this request's attribution.
      const start = performance.now();
      await work();
      measurement.steps[name] = (measurement.steps[name] || 0) + performance.now() - start;
    }
    async function hold(work) {
      const op = setHeavyOp(label);
      const start = performance.now();
      try { return work(); }
      finally {
        measurement.maxHoldMs = Math.max(measurement.maxHoldMs, performance.now() - start);
        clearHeavyOp(op);
        await yieldTurn();
      }
    }
    let byNumber, byId;
    await step('rows', async () => {
      // Live reads measured 21 ms for 100 and 46 ms for 343 full rows. Use
      // default-page-sized SQL batches so a maximum page yields between reads.
      const rows = [];
      for (let offset = 0; offset < entries.length; offset += 100) {
        rows.push(...await hold(() => {
          try { return getRows(slug, entries.slice(offset, offset + 100)); }
          catch (error) {
            // Preserve the original best-effort point readers' empty fallback,
            // but expose the failure in the request's measurement.
            measurement.rowReadError = error.message;
            return [];
          }
        }));
      }
      rows.sort((a,b) => b.id - a.id);
      byNumber = new Map();
      byId = new Map();
      for (const row of rows) {
        const number = String(row.prompt_number).trim().toLowerCase();
        if (row.project === slug && !byNumber.has(number)) byNumber.set(number, row);
        if (!byId.has(Number(row.id))) byId.set(Number(row.id), row);
      }
    });
    let logIndex;
    await step('agentLogAvailability', async () => { logIndex = await availability?.(slug, entries, { byId }, hold); });
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const tick = performance.now();
      const row = byNumber.get(String(entry.number).trim().toLowerCase()) || null;
      const evidenceRow = entry.queueRowId != null ? byId.get(Number(entry.queueRowId)) || null : row;
      const remote = entry.source === 'completion-log' && entry.ranOnAnotherNode === true;
      let reason = null;
      try { reason = JSON.parse(row?.__activeTerminalReason || 'null'); } catch { /* same reader fallback */ }
      const facts = { row: remote ? null : row, evidenceRow, byId, logIndex,
        // The old reason reader deliberately reads the active partition only.
        reason: remote ? null : reason, reachability };
      const file = remote ? '' : await fileSignature(slug, evidenceRow?.id ?? entry.queueRowId, entry, facts);
      const key = `${slug}:${entry.number}:${entry.queueRowId ?? ''}`;
      let version;
      await step('identity', () => hold(() => {
        version = createHash('sha256').update(JSON.stringify([
          row?.updated_at, row?.content_revision, row, evidenceRow === row ? null : evidenceRow, entry, file,
          reachability.reachable(entry.commit),
        ])).digest('hex');
      }));
      const hit = cache.get(key, version);
      if (hit.hit) {
        // Entries are request-owned; avoid sharing mutable nested evidence.
        const value = await hit.value;
        await hold(() => { entries[i] = structuredClone(value); });
        measurement.hits++;
      } else {
        // Store the shared computation in the same revision cache. Concurrent
        // phone/dashboard misses await it instead of rebuilding the same card.
        const pending = (async () => {
          await step('terminalReasons', () => reasons(slug, [entry], facts, hold));
          await step('terminalCardEvidence', () => evidence(slug, [entry], facts, hold));
          let value;
          await hold(() => { value = structuredClone(entry); });
          return value;
        })();
        cache.set(key, version, pending);
        try {
          const value = await pending;
          // A correction that arrived during I/O owns the newer cache slot.
          if (cache.get(key, version).value === pending) await hold(() => cache.set(key, version, value));
        } catch (error) {
          // Drop rejected work, allowing the next poll to try again.
          if (cache.get(key, version).value === pending) cache.set(key, `${version}:failed`, null);
          throw error;
        }
      }
      measurement.slowest.push({ number: entry.number, ms: performance.now() - tick });
      await yieldTurn();
    }
    await step('completionChecks', () => checks?.(slug, entries, hold));
    measurement.slowest.sort((a,b) => b.ms - a.ms);
    measurement.slowest = measurement.slowest.slice(0, 5);
    measurement.totalMs = performance.now() - started;
    onMeasurement?.(measurement);
    return entries;
  };
}
