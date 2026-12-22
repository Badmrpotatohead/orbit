#!/usr/bin/env node
// Bounded repair for Prompt #6599: rows that completed an explicit
// expected_outcome:none run and were then falsely failed by
// `no exact verified run commit attributed` / isolated-run-integration-failed.
//
// Safe to run on the node that owns the row (Mac Reach q800). This script
// uses that node's local queue database only. It never reruns the product
// prompt and never scans unbounded history.
//
// Usage:
//   node scripts/run-electron-node-script.mjs scripts/repair-explicit-none-no-change-6599.mjs --queue-row-id=800 --project=reach
//   node scripts/run-electron-node-script.mjs scripts/repair-explicit-none-no-change-6599.mjs --queue-row-id=800 --project=reach --apply --token=<dry-run-token>

import { loadConfig } from '../src/config.js';
import { initQueue, getDb, applyCanonicalVerdict } from '../src/queue.js';
import { AUTHORITATIVE_NO_CHANGE_HEADLINE } from '../src/authoritative-no-change.js';
import { repairMisclassifiedExplicitNoneNoChange } from '../src/worktree-run-integration.js';

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const queueRowArg = process.argv.find(value => value.startsWith('--queue-row-id='))?.split('=', 2)[1];
const project = process.argv.find(value => value.startsWith('--project='))?.split('=', 2)[1] || null;
const suppliedToken = process.argv.find(value => value.startsWith('--token='))?.split('=', 2)[1] || null;
const queueRowId = queueRowArg ? Number(queueRowArg) : null;

if (apply && !suppliedToken) {
  console.error('Refusing --apply without --token=<dry-run token>.');
  process.exit(2);
}

await initQueue();
const db = getDb();
const config = loadConfig();
const projectRoot = project ? config?.projects?.[project]?.path || null : null;

if (queueRowId != null && !Number.isInteger(queueRowId)) {
  console.error('--queue-row-id must be an integer.');
  process.exit(2);
}

const result = await repairMisclassifiedExplicitNoneNoChange({
  db,
  projectRoot,
  project,
  queueRowId,
  dryRun: !apply,
  settle: apply
    ? ({ queueRowId: id, outcome, row }) => applyCanonicalVerdict(id, {
        verdict: 'shipped',
        source: 'integration_evidence',
        reportStatus: row?.report_status || 'Unchanged',
        terminalReason: {
          state: 'ALREADY_DONE',
          headline: AUTHORITATIVE_NO_CHANGE_HEADLINE,
          retryable: false,
          evidence: {
            commit: null,
            alreadyDone: true,
            noCommitRequired: true,
            expectedOutcome: 'none',
            citedCommit: outcome.citedCommit || null,
            mode: 'explicit-none',
            repairedBy: 'prompt-6599',
            originalError: row?.error || null,
          },
        },
        evidence: {
          writer: 'explicit-none-no-change-repair',
          citedCommit: outcome.citedCommit || null,
        },
        broadcast: false,
      })
    : null,
});

if (!apply) {
  result.dryRun = true;
  result.token = `6599:${result.scanned}:${(result.repaired || []).join(',') || 'none'}`;
  console.log(JSON.stringify(result, null, 2));
  console.error('Dry run only. Re-run with --apply --token=<token> to persist.');
  process.exit(0);
}

if (suppliedToken !== `6599:${result.scanned}:${(result.repaired || []).join(',') || 'none'}`
    && suppliedToken !== `6599-apply:${queueRowId || 'scan'}`) {
  console.error('Apply token does not match this dry-run identity. Run without --apply first.');
  process.exit(2);
}

console.log(JSON.stringify(result, null, 2));
