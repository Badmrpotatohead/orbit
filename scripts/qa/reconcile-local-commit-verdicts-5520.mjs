import assert from 'node:assert/strict';

import { loadConfig } from '../../src/config.js';
import { getDb, initQueue, resolveVerdict } from '../../src/queue.js';
import { createApp } from '../../src/server.js';

// Use #5509's existing bounded maxima for a measured one-shot drain. This keeps
// the stable cursor and cooperative yields while allowing the per-pass local
// reachability cache to cover a useful chunk of historical rows.
process.env.ORBIT_COMPLETION_VERDICT_MAX_RESOLVES = '500';
process.env.ORBIT_COMPLETION_VERDICT_BUDGET_MS = '5000';
process.env.ORBIT_COMPLETION_VERDICT_YIELD_ROWS = '25';

const config = loadConfig();
await initQueue();
const db = getDb();
const readRows = () => db.prepare(`
  SELECT id, project, status, verdict, verdict_source, terminal_reason,
         commit_verified_hash, reported_commit_hash, updated_at
    FROM prompts
   WHERE status NOT IN ('pending', 'pending_approval', 'queued', 'waiting', 'running',
                        'launching', 'retrying', 'processing', 'awaiting_input')
`).all();

const beforeRows = readRows();
const beforeById = new Map(beforeRows.map(row => [row.id, row]));
const approvedGenuinelyPartial = new Set(beforeRows
  .filter(row => row.verdict_source === 'manual' && ['partial', 'failed'].includes(resolveVerdict(row)))
  .map(row => row.id));
const previouslyHealed = new Set(beforeRows
  .filter(row => row.verdict_source === 'manual' && resolveVerdict(row) === 'shipped')
  .map(row => row.id));
const countVerdicts = rows => rows.reduce((counts, row) => {
  const verdict = resolveVerdict(row) || 'unresolved';
  counts[verdict] = (counts[verdict] || 0) + 1;
  return counts;
}, {});

if (process.env.ORBIT_5520_MEASURE_ONLY === '1') {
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
    const result = await app._reconcileCompletionLogVerdictsForProject(slug, { trigger: 'prompt-5520-measured-reconcile' });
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

process.stdout.write(`${JSON.stringify({
  before: countVerdicts(beforeRows),
  after: countVerdicts(afterRows),
  invariantSets: {
    approvedGenuinelyPartial: approvedGenuinelyPartial.size,
    previouslyHealed: previouslyHealed.size,
  },
  metrics,
}, null, 2)}\n`);
process.exit(0);
