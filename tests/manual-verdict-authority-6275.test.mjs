import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { gateTerminalVerdictWrite } from '../src/completion-verdict-authority.js';
import { applySettlementVerdictGates } from '../src/post-publish-assertions.js';

const verificationItem = 'the canonical commit is reachable';
const promptText = `[Orbit] Prompt #6275 — fixture\n\n## Verification\n- ${verificationItem}`;
const storedFailure = {
  state: 'VERIFICATION_FAILED',
  headline: `verification failed: ${verificationItem}`,
  evidence: {
    verificationChecklist: [{
      item: verificationItem,
      status: 'fail',
      answered: true,
      evidence: 'exit 1 before integration',
    }],
  },
};
const manualReason = {
  state: 'SHIPPED',
  headline: 'Operator-marked shipped',
  evidence: { source: 'operator_verified_commit', manualOverride: true },
};

test('#6358 manual verdict retains stored verification evidence without needing an override', () => {
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    verdictSource: 'manual',
    promptText,
    terminalReason: manualReason,
    existingTerminalReason: storedFailure,
  });

  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationChecklist[0].status, 'fail');
  assert.equal(result.terminalReason.evidence.verificationState, 'verification_failed');
});

test('#6358 inferred verdict also treats the stored verification failure as record-only', () => {
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    verdictSource: 'inferred',
    promptText,
    terminalReason: { state: 'SHIPPED', evidence: {} },
    existingTerminalReason: storedFailure,
  });

  assert.equal(result.verdict, 'shipped');
  assert.equal(result.gated, false);
  assert.equal(result.terminalReason.state, 'SHIPPED');
  assert.equal(result.terminalReason.evidence.verificationChecklist[0].status, 'fail');
});

test('#6275 settlement cannot overwrite a persisted manual verdict', () => {
  const refusal = gateTerminalVerdictWrite({
    persisted: { source: 'manual', verdict: 'shipped', rank: 50 },
    incoming: { source: 'inferred', verdict: 'partial' },
    context: { writer: 'settlement-sweep', queueRowId: 6275 },
  });
  assert.equal(refusal.allowed, false);
  assert.equal(refusal.reason, 'manual-locked');
});

test('#6275 resolve-shipped reports named refusal layers and replaces commit attribution atomically', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf("app.post('/api/queue/:id/resolve-shipped'");
  const end = server.indexOf("app.post('/api/queue/:id/resolve-superseded'", start);
  const route = server.slice(start, end);
  assert.match(route, /layer: 'canonical-verdict-write'/);
  assert.match(route, /'terminal-state-persistence'/);
  assert.match(route, /'commit-attribution-persistence'/);
  assert.match(route, /previousVerifiedCommit: row\.commit_verified_hash \|\| null/);
  assert.doesNotMatch(route, /commit_verified_hash IS NULL OR commit_verified_hash =/);

  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.match(queue, /WHEN \? IS NOT NULL THEN \? ELSE commit_verified_hash END/);
});

test('#6275 canonical writer replaces a stale verified hash and manual lock survives a later sweep', async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const stateRoot = mkdtempSync(join(scratchRoot, 'manual-authority-6275-'));
  const projectRoot = join(stateRoot, 'project');
  mkdirSync(projectRoot, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'master');
    git('config', 'user.name', 'Orbit Test');
    git('config', 'user.email', 'orbit-test@example.invalid');
    writeFileSync(join(projectRoot, 'old.txt'), 'old\n');
    git('add', 'old.txt');
    git('commit', '-m', '[Orbit] old attribution');
    const oldHash = git('rev-parse', 'HEAD');
    writeFileSync(join(projectRoot, 'new.txt'), 'new\n');
    git('add', 'new.txt');
    git('commit', '-m', '[Orbit] Prompt #6275 — operator verified');
    const operatorHash = git('rev-parse', 'HEAD');

    writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
      projectsRoot: stateRoot,
      projects: { orbit: { path: projectRoot, display_name: 'Orbit Fixture' } },
    }));
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const script = `
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      const db = queue.getDb();
      const storedFailure = ${JSON.stringify(storedFailure)};
      const manualReason = ${JSON.stringify(manualReason)};
      const id = Number(db.prepare(\`INSERT INTO prompts
        (project, content, prompt_number, status, verdict, verdict_source, verdict_rank,
         started_at, completed_at, expected_outcome, commit_verified_hash, terminal_reason)
        VALUES ('orbit', ?, '96275', 'partial', 'partial', 'inferred', 10,
                CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'commit', ?, ?)\`).run(
        ${JSON.stringify(promptText)}, ${JSON.stringify(oldHash)}, JSON.stringify(storedFailure),
      ).lastInsertRowid);
      const resolved = queue.setVerdict(id, 'shipped', {
        source: 'manual', verdictSource: 'manual', correctionReason: 'manual_override',
        evidence: { writer: 'manual-resolve-shipped', manualOverride: true, commit: ${JSON.stringify(operatorHash)}, actor: 'test-operator' },
        terminalReason: {
          ...manualReason,
          evidence: { ...manualReason.evidence, commit: ${JSON.stringify(operatorHash)}, previousVerifiedCommit: ${JSON.stringify(oldHash)} },
        },
      });
      const afterResolve = db.prepare('SELECT status, verdict, verdict_source, commit_verified_hash, terminal_reason FROM prompts WHERE id = ?').get(id);
      const sweep = queue.setVerdict(id, 'partial', {
        source: 'classifier', verdictSource: 'inferred', correctionReason: 'canonical_git_contradiction',
        evidence: { writer: 'settlement-sweep' }, terminalReason: storedFailure,
      });
      const afterSweep = db.prepare('SELECT status, verdict, verdict_source, commit_verified_hash, terminal_reason FROM prompts WHERE id = ?').get(id);
      db.close();
      process.stdout.write(JSON.stringify({ resolved, afterResolve, sweep, afterSweep }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: stateRoot, ORBIT_SANDBOX: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.resolved.rejected, undefined);
    let row = result.afterResolve;
    let reason = JSON.parse(row.terminal_reason);
    assert.deepEqual(
      { status: row.status, verdict: row.verdict, source: row.verdict_source, commit: row.commit_verified_hash, state: reason.state },
      { status: 'completed', verdict: 'shipped', source: 'manual', commit: operatorHash, state: 'SHIPPED' },
    );
    assert.equal(reason.evidence.previousVerifiedCommit, oldHash);
    assert.equal(reason.evidence.supersededReason.state, 'VERIFICATION_FAILED');

    assert.equal(result.sweep.dropped, true);
    row = result.afterSweep;
    reason = JSON.parse(row.terminal_reason);
    assert.deepEqual(
      { status: row.status, verdict: row.verdict, source: row.verdict_source, commit: row.commit_verified_hash, state: reason.state },
      { status: 'completed', verdict: 'shipped', source: 'manual', commit: operatorHash, state: 'SHIPPED' },
    );
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
