import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCandidateFiles,
  hasBuildIntent,
  assessOverlap,
  buildShippedWorkWarning,
  checkShippedWorkOverlap,
} from './shipped-work-check.js';

const NOW = Date.parse('2026-06-01T18:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

test('extractCandidateFiles pulls source paths and ignores tests/node_modules/log', () => {
  const prompt = [
    'Create components/dashboard/contacts/MigrationWizard.tsx and the',
    'app/contacts/migrate/page.tsx route; update contacts-client.tsx.',
    'Skip node_modules/foo/bar.js and src/x.test.tsx and COMPLETION_LOG.md.',
  ].join('\n');
  const files = extractCandidateFiles(prompt);
  assert.ok(files.includes('components/dashboard/contacts/MigrationWizard.tsx'));
  assert.ok(files.includes('app/contacts/migrate/page.tsx'));
  assert.ok(!files.some(f => f.includes('node_modules')));
  assert.ok(!files.some(f => /\.test\./.test(f)));
  assert.ok(!files.some(f => /COMPLETION_LOG/.test(f)));
});

test('hasBuildIntent: true for build/rebuild prompts, false for targeted fixes', () => {
  assert.equal(hasBuildIntent('[DanceOS] Prompt #276 — Pro: contact migration wizard UI\nImplement the new wizard.'), true);
  assert.equal(hasBuildIntent('[Orbit] Prompt #2897 — Quota drawer: full design pass'), true);
  assert.equal(hasBuildIntent('[DanceOS] Prompt #280 — Re-run migration wizard'), true);
  assert.equal(hasBuildIntent('[DanceOS] Prompt #281 — Fix: wizard step 3 poll stalls on empty domain'), false);
  assert.equal(hasBuildIntent('[Orbit] Prompt #2900 — Update copy on the billing page'), false);
});

test('assessOverlap flags substantial + recent existing files only', () => {
  const fileStat = (f) => ({
    'components/MigrationWizard.tsx': { exists: true, lines: 872 },
    'lib/old-stable.ts': { exists: true, lines: 400 },
    'components/Tiny.tsx': { exists: true, lines: 12 },
    'components/New.tsx': { exists: false, lines: 0 },
  }[f] || { exists: false, lines: 0 });
  const gitLastCommit = (f) => ({
    'components/MigrationWizard.tsx': { commit: '5959842', dateIso: daysAgo(1), message: 'Prompt #258 — contact migration wizard UI' },
    'lib/old-stable.ts': { commit: 'aaaaaaa', dateIso: daysAgo(120), message: 'old' },
    'components/Tiny.tsx': { commit: 'bbbbbbb', dateIso: daysAgo(1), message: 'tiny' },
  }[f] || null);
  const candidates = ['components/MigrationWizard.tsx', 'lib/old-stable.ts', 'components/Tiny.tsx', 'components/New.tsx'];
  const findings = assessOverlap({ candidates, fileStat, gitLastCommit, nowMs: NOW });
  assert.equal(findings.length, 1, 'only the substantial + recent existing file flags');
  assert.equal(findings[0].file, 'components/MigrationWizard.tsx');
  assert.equal(findings[0].commit, '5959842');
});

test('buildShippedWorkWarning formats a clear, actionable block', () => {
  const w = buildShippedWorkWarning([{ file: 'components/MigrationWizard.tsx', lines: 872, commit: '5959842', dateIso: daysAgo(1), message: 'Prompt #258 — wizard', ageDays: 1 }]);
  assert.match(w, /SHIPPED-WORK CHECK/);
  assert.match(w, /MigrationWizard\.tsx already exists \(872 lines\)/);
  assert.match(w, /5959842/);
  assert.match(w, /do not queue the rebuild/i);
});

test('checkShippedWorkOverlap: warns on a rebuild of shipped work, silent on a fix', () => {
  const fileStat = (f) => (f === 'components/MigrationWizard.tsx' ? { exists: true, lines: 872 } : { exists: false, lines: 0 });
  const gitLastCommit = (f) => (f === 'components/MigrationWizard.tsx' ? { commit: '5959842', dateIso: daysAgo(1), message: 'Prompt #258 — wizard' } : null);

  const rebuild = checkShippedWorkOverlap({
    promptContent: '[DanceOS] Prompt #276 — Pro: migration wizard UI\nCreate components/MigrationWizard.tsx with screens 1-4.',
    fileStat, gitLastCommit, nowMs: NOW,
  });
  assert.ok(rebuild.warning, 'rebuild prompt over shipped file should warn');

  // Same file, but a targeted Fix: prompt → no build intent → no warning.
  const fix = checkShippedWorkOverlap({
    promptContent: '[DanceOS] Prompt #281 — Fix: poll stalls in components/MigrationWizard.tsx step 3',
    fileStat, gitLastCommit, nowMs: NOW,
  });
  assert.equal(fix.warning, null, 'targeted fix should not warn');
});
