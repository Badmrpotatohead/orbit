import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  completionReportIntegrity,
  detectCompletionReportTemplateResidue,
} from '../src/completion-report-integrity.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';

const ROW_543 = {
  id: 543,
  project: 'orbit',
  prompt_number: '6159',
  content: '[Orbit] Prompt #6159 — template echo canary',
  status: 'completed',
  verdict: 'shipped',
  verdict_source: 'inferred',
  report_status: 'Shipped',
  report_summary: 'Implement\nfeature X and fix bug Y.\n(Replace this with a 1-3 sentence summary of what was done, what changed, and what was skipped — no brackets)',
  reported_commit_hash: '8a4b2c1d',
  commit_verified_hash: 'f4ce1b5561527d012d271f6abc8e9e77aec93ad7',
  terminal_reason: JSON.stringify({
    state: 'VERIFICATION_UNREPORTED',
    headline: 'verification not reported (review)',
    evidence: {
      source: 'git_commit',
      commit: 'f4ce1b5561527d012d271f6abc8e9e77aec93ad7',
      reportedCommitResolves: false,
    },
  }),
};

function queueItems(rows) {
  const payload = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    activeProcesses: [],
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    nowMs: Date.parse('2026-08-09T16:00:00.000Z'),
  });
  return JSON.parse(payload.body).items;
}

test('#6170 q543 is marked without changing its terminal verdict', () => {
  const integrity = completionReportIntegrity(ROW_543);
  assert.equal(integrity.flagged, true);
  assert.equal(integrity.templateResidue, true);
  assert.equal(integrity.commitMismatch, true);
  assert.equal(integrity.verdictInferred, true);
  assert.equal(integrity.safeSummary, null);
  assert.deepEqual(integrity.issues.map(issue => issue.code), [
    'template-summary',
    'reported-commit-unresolved',
    'verdict-inferred',
  ]);
  assert.equal(ROW_543.status, 'completed');
  assert.equal(ROW_543.verdict, 'shipped');
});

test('#6170 template residue catches instructions but preserves genuine summaries', () => {
  assert.equal(detectCompletionReportTemplateResidue('(Replace this with a real summary — no brackets)').templateResidue, true);
  assert.equal(detectCompletionReportTemplateResidue('[Shipped | Partial | Failed]').templateResidue, true);
  assert.equal(detectCompletionReportTemplateResidue('Implemented feature X.').templateResidue, true);
  assert.equal(detectCompletionReportTemplateResidue('Implemented report-integrity annotations and added regression coverage.').templateResidue, false);
  assert.equal(completionReportIntegrity({
    report_summary: 'Implemented report-integrity annotations and added regression coverage.',
    reported_commit_hash: 'abc1234',
    commit_verified_hash: 'abc1234567890',
    verdict_source: 'agent_report',
    terminal_reason: { state: 'SHIPPED' },
  }).flagged, false);
});

test('#6170 unresolved reported commits are marked from stored verification evidence', () => {
  const integrity = completionReportIntegrity({
    report_summary: 'A genuine agent summary.',
    reported_commit_hash: 'deadbee',
    commit_verified_hash: null,
    verdict_source: 'inferred',
    terminal_reason: { state: 'VERIFICATION_UNREPORTED', evidence: { reportedCommitResolves: false } },
  });
  assert.equal(integrity.commitUnresolved, true);
  assert.ok(integrity.issues.some(issue => issue.code === 'reported-commit-unresolved'));

  const terminalWithoutResolutionEvidence = completionReportIntegrity({
    status: 'completed',
    report_summary: 'A genuine agent summary.',
    reported_commit_hash: 'deadbee',
    commit_verified_hash: null,
    verdict_source: 'agent_report',
    terminal_reason: { state: 'COMPLETED_UNVERIFIED' },
  });
  assert.equal(terminalWithoutResolutionEvidence.commitUnresolved, false);
  assert.equal(terminalWithoutResolutionEvidence.flagged, false);
});

test('#6170 pipeline payload and Needs You consume the same q543 annotation', () => {
  const [pipelineItem] = queueItems([ROW_543]);
  assert.equal(pipelineItem.reportIntegrity.flagged, true);
  assert.equal(pipelineItem.reportIntegrity.verdictInferred, true);
  assert.equal(pipelineItem.reportSummary, null);

  const needsYou = buildNeedsYouEntries({ rows: [ROW_543] });
  assert.equal(needsYou.length, 1);
  assert.equal(needsYou[0].kind, 'completion_report_warning');
  assert.equal(needsYou[0].queueRowId, 543);
  assert.deepEqual(needsYou[0].reportIntegrity, pipelineItem.reportIntegrity);
});

test('#6170 completion projection hides q543 template notes and carries the warning', () => {
  const [entry] = buildProjection({
    commits: [],
    promptRows: [{
      ...ROW_543,
      has_verified_owned_task_commit: 1,
      started_at: '2026-08-09T15:30:00.000Z',
      completed_at: '2026-08-09T15:45:01.000Z',
    }],
  });
  const view = toViewEntry(entry);
  assert.equal(view.reportIntegrity.flagged, true);
  assert.equal(view.reportIntegrity.templateResidue, true);
  assert.equal(view.reportSummary, null);
  assert.doesNotMatch(String(view.notes || ''), /feature X|Replace this with/i);
});

test('#6170 every UI consumes reportIntegrity and no UI re-detects the template', () => {
  const sources = {
    desktopPipeline: readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    completionLog: readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    mobilePipeline: readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8'),
    needsYou: readFileSync(new URL('../src/needs-you.js', import.meta.url), 'utf8'),
  };
  assert.match(sources.desktopPipeline, /data-rp-report-integrity/);
  assert.match(sources.completionLog, /data-completion-report-integrity/);
  assert.match(sources.completionLog, /data-needs-you-report-integrity/);
  assert.match(sources.mobilePipeline, /data-orbit-report-integrity/);
  for (const [surface, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /(?:detect|is)CompletionReportTemplate/i, `${surface} must consume the annotation, not detect templates`);
  }
});
