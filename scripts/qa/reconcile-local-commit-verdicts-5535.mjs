import assert from 'node:assert/strict';

import { loadConfig } from '../../src/config.js';
import { canonicalVerdictResultFromRow } from '../../src/local-commit-verdict.js';
import { getDb, initQueue, resolveVerdict } from '../../src/queue.js';
import { createApp } from '../../src/server.js';

process.env.ORBIT_COMPLETION_VERDICT_MAX_RESOLVES = '500';
process.env.ORBIT_COMPLETION_VERDICT_BUDGET_MS = '5000';
process.env.ORBIT_COMPLETION_VERDICT_YIELD_ROWS = '25';

const config = loadConfig();
await initQueue();
const db = getDb();
const readRows = () => db.prepare(`
  SELECT id, project, status, verdict, verdict_source, terminal_reason, metadata,
         commit_verified_hash, reported_commit_hash, updated_at
    FROM prompts
   WHERE status NOT IN ('pending', 'pending_approval', 'queued', 'waiting', 'running',
                        'launching', 'retrying', 'processing', 'awaiting_input')
`).all();
const countVerdicts = rows => rows.reduce((counts, row) => {
  const verdict = resolveVerdict(row) || 'unresolved';
  counts[verdict] = (counts[verdict] || 0) + 1;
  return counts;
}, {});

const beforeRows = readRows();
const beforeById = new Map(beforeRows.map(row => [row.id, row]));
const approvedGenuinelyPartial = new Set(beforeRows
  .filter(row => row.verdict_source === 'manual' && ['partial', 'failed'].includes(resolveVerdict(row)))
  .map(row => row.id));
const previouslyHealed = new Set(beforeRows
  .filter(row => row.verdict_source === 'manual' && resolveVerdict(row) === 'shipped')
  .map(row => row.id));

if (process.env.ORBIT_5535_MEASURE_ONLY === '1') {
  process.stdout.write(`${JSON.stringify({
    current: countVerdicts(beforeRows),
    invariantSets: {
      approvedGenuinelyPartial: approvedGenuinelyPartial.size,
      previouslyHealed: previouslyHealed.size,
    },
  }, null, 2)}\n`);
  process.exit(0);
}

const app = await createApp(config);
const metrics = {};
for (const [slug, project] of Object.entries(config.projects || {})) {
  if (!project?.path) continue;
  const totals = { passes: 0, scanned: 0, resolved: 0, corrected: 0, linked: 0, yields: 0 };
  for (let pass = 0; pass < 10_000; pass++) {
    const result = await app._reconcileCompletionLogVerdictsForProject(slug, { trigger: 'prompt-5535-measured-reconcile' });
    totals.passes++;
    for (const key of ['scanned', 'resolved', 'corrected', 'linked', 'yields']) totals[key] += Number(result?.[key] || 0);
    if (!result?.hasMore) break;
    if (pass === 9_999) throw new Error(`Reconcile did not drain for ${slug}`);
  }
  metrics[slug] = totals;
}

const afterRows = readRows();
const afterById = new Map(afterRows.map(row => [row.id, row]));
for (const id of approvedGenuinelyPartial) {
  const before = beforeById.get(id);
  const after = afterById.get(id);
  assert.ok(after, `manual genuinely-partial row q${id} disappeared`);
  assert.equal(resolveVerdict(after), resolveVerdict(before), `manual genuinely-partial row q${id} changed verdict`);
  assert.equal(after.updated_at, before.updated_at, `manual genuinely-partial row q${id} was rewritten`);
}
for (const id of previouslyHealed) {
  const after = afterById.get(id);
  assert.ok(after, `previously-healed row q${id} disappeared`);
  assert.equal(resolveVerdict(after), 'shipped', `previously-healed row q${id} was un-shipped`);
}
for (const after of afterRows) {
  const before = beforeById.get(after.id);
  if (!before || resolveVerdict(before) === 'shipped' || resolveVerdict(after) !== 'shipped') continue;
  const canonical = canonicalVerdictResultFromRow(after);
  assert.equal(canonical?.terminalState, 'SHIPPED', `q${after.id} promoted without canonical Shipped`);
  assert.match(String(canonical?.commitEvidence?.hash || ''), /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, `q${after.id} promoted without a full commit hash`);
  assert.equal(canonical?.commitEvidence?.attributed, true, `q${after.id} promoted without exact attribution`);
  assert.equal(canonical?.commitEvidence?.reachable, true, `q${after.id} promoted without local reachability`);
  assert.ok(canonical?.commitEvidence?.authoritativeRef, `q${after.id} promoted without an authoritative ref`);
}

const firstPassById = new Map(afterRows.map(row => [row.id, row]));
const idempotency = {};
for (const [slug, project] of Object.entries(config.projects || {})) {
  if (!project?.path) continue;
  const result = await app._reconcileCompletionLogVerdictsForProject(slug, { trigger: 'prompt-5535-idempotency-check' });
  assert.equal(Number(result?.corrected || 0), 0, `${slug} second pass mutated a terminal verdict`);
  idempotency[slug] = { scanned: result?.scanned || 0, resolved: result?.resolved || 0, corrected: result?.corrected || 0 };
}
const finalRows = readRows();
for (const row of finalRows) {
  const first = firstPassById.get(row.id);
  if (!first || first.updated_at === row.updated_at) continue;
  const beforePublish = canonicalVerdictResultFromRow(first)?.publishState || null;
  const afterPublish = canonicalVerdictResultFromRow(row)?.publishState || null;
  assert.notEqual(afterPublish, beforePublish, `q${row.id} timestamp changed without a publish-state change`);
}

process.stdout.write(`${JSON.stringify({
  before: countVerdicts(beforeRows),
  after: countVerdicts(afterRows),
  invariantSets: {
    approvedGenuinelyPartial: approvedGenuinelyPartial.size,
    previouslyHealed: previouslyHealed.size,
  },
  metrics,
  idempotency,
}, null, 2)}\n`);
process.exit(0);
