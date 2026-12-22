import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runGitInWorker } from '../src/git-executor.js';
import { runScan } from '../scripts/verdict-integrity-scan.mjs';

test('scanner finds a false fail through git-executor and returns machine-readable proof candidates', async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'verdict-scan-6135-'));
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(['init', '-b', 'master']);
    git(['config', 'user.email', 'orbit-test@sivants.local']);
    git(['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(root, 'proof.txt'), 'proof\n');
    git(['add', '--', 'proof.txt']);
    git(['commit', '-m', '[scratch] Prompt #6135 — committed result']);
    const sha = git(['rev-parse', 'HEAD']);
    const commitDate = git(['show', '-s', '--format=%aI', 'HEAD']).slice(0, 10);
    git(['switch', '-c', 'salvage/q10320-2026-08-07']);
    writeFileSync(join(root, 'proof.txt'), 'salvage-only\n');
    git(['add', '--', 'proof.txt']);
    git(['commit', '-m', '[scratch] Prompt #6041 — salvage only']);
    const salvageSha = git(['rev-parse', 'HEAD']);
    git(['switch', 'master']);
    writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), `# Completion Log — Scratch

## PROMPT #6135 — false partial fixture
**Status:** ⚠️ Partial
**Date:** ${commitDate}
**Commit:** none
**Files changed:** proof.txt
**Notes:** fixture

---

## PROMPT #6041 — salvage-only failed fixture
**Status:** ❌ Failed
**Date:** ${commitDate}
**Commit:** none
**Files changed:** proof.txt
**Notes:** fixture
`, 'utf8');

    const calls = [];
    const status = await runScan({
      windowDays: 30,
      silent: true,
      configOverride: { projects: { scratch6135: { path: root } } },
      writeOutputs: false,
      runGit: async (cwd, args, options) => {
        calls.push({ cwd, args: [...args], label: options?.label });
        return runGitInWorker(cwd, args, options);
      },
    });
    const finding = status.findings.falseFails.find(item => item.project === 'scratch6135' && item.number === '6135');
    assert.ok(finding, JSON.stringify({ findings: status.findings, calls }));
    assert.equal(finding.taggedCommits[0].hash, sha);
    const salvageFinding = status.findings.falseFails.find(item => item.project === 'scratch6135' && item.number === '6041');
    assert.ok(salvageFinding);
    assert.equal(salvageFinding.taggedCommits[0].hash, salvageSha);
    assert.ok(calls.some(call => call.args[0] === 'log' && call.label === 'verdict-integrity-tagged-commits'));
    assert.ok(calls.filter(call => call.args[0] === 'log').every(call => call.args.includes('--all')));

    const scannerSource = readFileSync(new URL('../scripts/verdict-integrity-scan.mjs', import.meta.url), 'utf8');
    const schedulerSource = readFileSync(new URL('../src/verdict-integrity-scheduler.js', import.meta.url), 'utf8');
    assert.ok(scannerSource.includes("from '../src/git-executor.js'"));
    assert.ok(!scannerSource.includes('execFileSync'));
    assert.ok(schedulerSource.includes("[SCAN_SCRIPT, '--heal']"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
