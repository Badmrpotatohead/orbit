import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { canonicalDismissKey } from '../src/pipeline-dismissal.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { resolveVerdict } from '../src/queue.js';
import { completionVerdictForRow } from '../src/completion-verdict-authority.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { correctCompletionRowFromAuthority } from '../src/completion-log.js';

function buildItems(row) {
  const result = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    nowMs: Date.now(),
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
  });
  return JSON.parse(result.body).items;
}

// Rewritten for the detached-canonical contract. This suite previously asserted
// that report_status alone could make a row terminal, which was true before
// canonical verdicts became the authority. resolveVerdict now consults canonical
// evidence and the verdict column only; a bare legacy report is not enough.
test('legacy report_status alone is a projection, never authority', () => {
  const legacyOnly = {
    id: 9386,
    project: 'orbit',
    prompt_number: '5317',
    content: '[Orbit] Prompt #5317 — fixture',
    status: 'failed',
    report_status: 'Shipped',
    verdict: null,
    terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Stale sweep failure' }),
  };
  assert.equal(resolveVerdict(legacyOnly), null);

  // Canonical evidence reaches the resolver through the persisted verdict column,
  // which #7370 (5c5704b57) made the single readership path; a row-level
  // `canonicalVerdict` payload is not a shape any writer produces, so asserting on it
  // tested a fixture rather than the product. The guarantee is unchanged: canonical
  // evidence outranks a contradictory stall-sweep write in the legacy columns.
  const canonical = {
    ...legacyOnly,
    report_status: 'Failed',
    verdict: 'shipped',
    verdict_source: 'manual',
    verdict_evidence: JSON.stringify({
      terminalState: 'SHIPPED',
      commitEvidence: { sha: 'a'.repeat(40) },
      publishState: 'PUSHED',
    }),
  };
  assert.equal(resolveVerdict(canonical), 'shipped');

  const items = buildItems(canonical);
  assert.equal(items.length, 1);
  assert.equal(items[0].verdict, 'shipped');
  assert.equal(items[0].dismissKey, canonicalDismissKey(items[0].id));
});

test('canonical shipped verdict survives contradictory stall-sweep legacy fields', () => {
  const row = {
    id: 9355,
    project: 'orbit',
    prompt_number: '5291',
    content: '[Orbit] Prompt #5291 — stall fixture',
    status: 'failed',
    report_status: 'Failed',
    verdict: 'shipped',
  };

  assert.equal(resolveVerdict(row), 'shipped');
  const [item] = buildItems(row);
  assert.equal(item.verdict, 'shipped');
  assert.equal(item.status, 'completed');
  assert.equal([item].filter(candidate => candidate.verdict === 'failed').length, 0);
});

test('neither status nor report_status can make a row terminal on its own', () => {
  assert.equal(resolveVerdict({ status: 'failed', report_status: 'Partial', verdict: null }), null);
  assert.equal(resolveVerdict({ status: 'running', report_status: null, verdict: null }), null);
  // The canonical verdict column remains authoritative over both legacy fields.
  assert.equal(resolveVerdict({ status: 'failed', report_status: 'Shipped', verdict: 'failed' }), 'failed');
});

test('legacy Partial has no settlement authority across pipeline, attention, dependencies and log correction', () => {
  const row = { id: 9387, project: 'orbit', prompt_number: '5318', content: 'fixture',
    status: 'failed', report_status: 'Partial', verdict: null };
  assert.equal(completionVerdictForRow(row).verdict, null);
  const [item] = buildItems(row);
  assert.equal(item.verdict, null);
  assert.equal(item.status, 'partial');
  assert.equal(projectPipelineOutcome(row).kind, 'neutral');
  // Needs You may request review of a report without asserting terminal truth.
  const inventory = buildNeedsYouInventory({ rows: [row] });
  assert.ok(JSON.stringify(inventory).includes('reported_partial'));
  const dependency = resolveDependencySatisfaction({ dependency: '5318', queueRows: [row] });
  assert.equal(dependency.satisfied, false);
  assert.notEqual(dependency.resolvedState, 'PARTIAL');
  const predecessor = { id: 9386, project: 'orbit', status: 'superseded', replaced_by_queue_id: row.id };
  const successor = resolveDependencySatisfaction({ dependency: '5317', queueRows: [predecessor, row] });
  assert.equal(successor.satisfied, false);
  assert.equal(successor.resolvedState, 'FAILED');
  // Unresolvable authority returns before touching a log file.
  assert.equal(correctCompletionRowFromAuthority('unused', row).reason, 'unresolvable_verdict');
});

test('canonical settlement and verified publication retain the delivered Partial report', () => {
  const row = { status: 'failed', report_status: 'Partial', verdict: 'partial' };
  assert.equal(resolveVerdict(row), 'partial');
  const hash = 'a'.repeat(40);
  const published = { ...row, verdict: null, run_commit_hash: hash,
    integrated_commit_hash: hash, push_confirmed_at: 'receipt' };
  assert.equal(resolveVerdict(published), 'partial');
  assert.equal(completionVerdictForRow(published).evidence.verifiedRemoteIntegration, true);
  assert.equal(resolveVerdict({ ...published, verdict: 'cancelled' }), 'cancelled');
});

// Follow the current reader owners, including extracted MCP tools.
test('named server and desktop readers do not reimplement terminal precedence', async () => {
  const [pipeline, mcp, queue, server, finalization] = await Promise.all([
    readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/mcp-tools/queue.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/queue.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/queue-finalization.js', import.meta.url), 'utf8'),
  ]);

  const readers = [
    // The desktop pipeline no longer classifies failures inline; it defers to the
    // server's disposition via pipelineOutcome, which is a stronger form of this
    // invariant than the verdict comparison these patterns used to assert.
    ['pipeline', pipeline, /_rpPipelineLiveItems\(\)\.filter\(_rpIsActionableFailure\)/, 'contains'],
    ['pipeline', pipeline, /pipelineOutcome\?\.kind === 'actionable_failure'/, 'contains'],
    ['pipeline', pipeline, /_rpPipelineData\.filter\(i => i\.verdict === 'failed'\)/, 'lacks'],
    ['mcp-server', mcp, /WHERE project = \? AND status = 'failed'/, 'lacks'],
    ['mcp-server', mcp, /filter\(row => resolveVerdict\(row\) === 'failed'\)/, 'contains'],
    ['queue', queue, /filter\(row => resolveVerdict\(row\) === 'failed'\)\.length/, 'contains'],
    ['server', server, /resolveVerdict\(row\) === 'shipped'\) return false/, 'contains'],
    // Finalization is a writer: it parses report evidence before persisting a
    // decision, rather than treating an unpersisted report as a row verdict.
    ['queue-finalization', finalization, /const reportedTerminalVerdict = normalizeLegacyVerdict/, 'contains'],
  ];

  const drifted = readers.filter(([, source, pattern, kind]) => (
    kind === 'contains' ? !source.match(pattern) : !!source.match(pattern)
  ));
  for (const [name, , pattern, kind] of drifted) {
    console.error(`DRIFTED: ${name} no longer satisfies (${kind}) ${pattern}`);
  }
  assert.equal(
    drifted.length,
    0,
    `${drifted.length} of ${readers.length} terminal-precedence readers drifted: ${drifted.map(([name]) => name).join(', ')}`,
  );
});
