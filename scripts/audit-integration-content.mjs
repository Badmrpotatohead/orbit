#!/usr/bin/env node
// One-shot, read-only integration-content audit. Queue facts are not persisted;
// the scheduled server maintenance owns durable writes.

import Database from 'better-sqlite3';
import { loadConfig } from '../src/config.js';
import { queueDb } from '../src/paths.js';
import { resetGitExecutorForTests, runGitInWorker } from '../src/git-executor.js';
import { runIntegrationContentAudit } from '../src/integration-content-audit.js';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
}

const project = argument('--project');
const rowId = Number.parseInt(argument('--row') || '', 10);
const requestedLimit = Number.parseInt(argument('--limit') || '230', 10);
const limit = process.argv.includes('--all')
  ? null
  : (Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 230);
const db = new Database(queueDb, { readonly: true, fileMustExist: true });

try {
  const config = loadConfig();
  const projects = project
    ? { [project]: config.projects?.[project] }
    : (config.projects || {});
  if (project && !projects[project]?.path) {
    throw new Error(`Project '${project}' is not configured.`);
  }
  const result = await runIntegrationContentAudit({
    db,
    projects,
    project,
    rowIds: Number.isSafeInteger(rowId) && rowId > 0 ? [rowId] : null,
    force: true,
    persist: false,
    limit,
    runGit: runGitInWorker,
  });
  console.log(`Integration content audit (${limit == null ? 'all eligible rows' : `newest ${limit} eligible rows per project`}): merged ${result.tally.merged} | unmerged ${result.tally.unmerged} | undetermined ${result.tally.undetermined}`);
  for (const row of result.results.filter(item => item.state === 'unmerged')) {
    const commits = row.evidence.unmergedCommits.join(', ');
    console.log(`UNMERGED ${row.project} #${row.promptNumber || '?'} (q${row.queueRowId}) — ${commits}`);
  }
  const pct = share => `${(share * 100).toFixed(1)}%`;
  console.log(`Content present, no terminal verdict (absence, window ${result.auditWindow.windowStart} .. ${result.auditWindow.windowEnd}, population ${result.auditWindow.populationCount}): ${result.contentAbsence.count} (${pct(result.contentAbsence.share)}) — <1h ${result.contentAbsence.buckets.under_1h} | 1-6h ${result.contentAbsence.buckets['1h_to_6h']} | 6-24h ${result.contentAbsence.buckets['6h_to_24h']} | >24h ${result.contentAbsence.buckets.over_24h}`);
  console.log(`Manual verdict_source (window population ${result.auditWindow.populationCount}): ${result.manualVerdict.count} (${pct(result.manualVerdict.share)})`);
  const vp = result.verdictProvenance.buckets;
  console.log(`Verdict provenance (window population ${result.auditWindow.populationCount}): manual ${vp.manual} | git_evidence ${vp.git_evidence} | agent_report ${vp.agent_report} | recovery ${vp.recovery} | timeout ${vp.timeout} | stall_sweep ${vp.stall_sweep} | completion_log ${vp.completion_log} | guessed ${vp.guessed} | unranked ${vp.unranked}`);
  console.log(JSON.stringify({
    project: project || 'all',
    scope: limit == null ? 'all eligible rows' : `newest ${limit} eligible rows per project`,
    candidateCount: result.candidateCount,
    tally: result.tally,
    gitSpawns: result.spawns,
    auditWindow: result.auditWindow,
    contentAbsence: result.contentAbsence,
    manualVerdict: result.manualVerdict,
    verdictProvenance: result.verdictProvenance,
    unmerged: result.results.filter(item => item.state === 'unmerged').map(item => ({
      project: item.project,
      promptNumber: item.promptNumber,
      queueRowId: item.queueRowId,
      commits: item.evidence.unmergedCommits,
    })),
  }));
} finally {
  db.close();
  await resetGitExecutorForTests();
}
