import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { selectClaudeCompletionEvidence, recoverClaudeCompletionReport, persistCompletionArtifact } from '../src/claude-completion-recovery.js';
import { resolveCompletionCommit } from '../src/completion-capture-quality.js';
import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';

const identity = { claudeSessionId: 'exact-launch', runIdentity: 'launch-owner', cwd: process.cwd(), startedAt: 1000 };
const report = '<completion_report>\nSTATUS: Shipped\nSUMMARY: Implemented recovery\nFILES: src/recovery.js\nCOMMIT: 034c585\nNOTES: none\nVERIFICATION: PASS | recovery | command: node test; result: passed\n</completion_report>';
const record = overrides => JSON.stringify({ type: 'assistant', sessionId: identity.claudeSessionId,
  cwd: identity.cwd, timestamp: new Date(2000).toISOString(),
  message: { role: 'assistant', content: [{ type: 'text', text: report }] }, ...overrides });

test('only exact launch assistant report evidence survives old sessions, other worktrees and user/tool echoes', () => {
  for (const override of [
    { type: 'user' }, { sessionId: 'prior-owner-of-same-slot' }, { cwd: resolve('other-worktree') },
    { timestamp: new Date(500).toISOString() }, { timestamp: 'invalid' },
    { message: { role: 'user', content: [{ type: 'text', text: report }] } },
    { message: { role: 'assistant', content: [{ type: 'tool_result', content: report }] } },
    { message: { role: 'assistant', content: [{ type: 'text', text: `Example:\n${report}` }] } },
  ]) assert.equal(selectClaudeCompletionEvidence(record(override), identity, 3000).candidate, null);
  assert.equal(selectClaudeCompletionEvidence(record(), identity, 3000).candidate.parsedReport.commit, '034c585');
});

test('tail report recovery accepts introductory prose without accepting examples or continued work', () => {
  const textRecord = text => record({ message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const prefaced = `Findings recorded. Now the completion report:\n\n${report}`;
  assert.equal(selectClaudeCompletionEvidence(textRecord(prefaced), identity, 3000).candidate.parsedReport.commit, '034c585');
  assert.equal(selectClaudeCompletionEvidence(textRecord(report), identity, 3000).candidate.parsedReport.commit, '034c585');
  for (const rejected of [
    `Example:\n${report}`,
    `> ${report.replace(/\n/g, '\n> ')}`,
    `\`\`\`text\n${report}\n\`\`\``,
    `${report}\nI will now continue working.`,
  ]) assert.equal(selectClaudeCompletionEvidence(textRecord(rejected), identity, 3000).candidate, null);
  assert.equal(selectClaudeCompletionEvidence(record({ message: { role: 'assistant', content: [
    { type: 'text', text: prefaced }, { type: 'tool_use', name: 'test', input: {} },
  ] } }), identity, 3000).candidate, null);
  const conflictingBlocks = `${report}\n${report.replace('STATUS: Shipped', 'STATUS: Failed')}`;
  assert.equal(selectClaudeCompletionEvidence(textRecord(conflictingBlocks), identity, 3000).conflicts[0].reason, 'status-disagreement');
});

test('exact UUID discovery never selects a newer transcript, and report artifact write errors reject', async () => {
  await mkdir('.orbit/tmp', { recursive: true });
  const root = await mkdtemp(resolve('.orbit/tmp/recovery-7267-'));
  try {
    const dir = join(root, 'projects', 'workspace');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'other-session.jsonl'), record());
    assert.equal((await recoverClaudeCompletionReport({ ...identity, configDir: root })).candidate, null);
    await writeFile(join(dir, 'exact-launch.jsonl'), record());
    const recovered = await recoverClaudeCompletionReport({ ...identity, configDir: root });
    assert.equal(recovered.candidate.sourcePath, join(dir, 'exact-launch.jsonl'));
    const path = join(root, 'report.json');
    await persistCompletionArtifact(path, { identity, ...recovered });
    assert.equal(JSON.parse(await readFile(path)).identity.runIdentity, identity.runIdentity);
    await assert.rejects(persistCompletionArtifact(root, recovered));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('short references require exact-repository unique commit resolution', async () => {
  const root = await mkdtemp(resolve('.orbit/tmp/git-recovery-7267-'));
  const execute = async (cwd, args) => ({ stdout: execFileSync('git', ['-c', 'core.hooksPath=.fixture-hooks', ...args], { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) });
  try {
    await execute(root, ['init', '-q']);
    await execute(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', '[Orbit] Prompt #7316 — fixture']);
    const hash = (await execute(root, ['rev-parse', 'HEAD'])).stdout.trim();
    assert.equal(await resolveCompletionCommit(root, hash.slice(0, 7), execute), hash);
    const wrong = join(root, 'wrong-repository');
    await mkdir(wrong);
    await execute(wrong, ['init', '-q']);
    assert.equal(await resolveCompletionCommit(wrong, hash.slice(0, 7), execute), null);
    // Construct a real ambiguous seven-character Git prefix without invoking
    // thousands of child processes or touching any project repository objects.
    const tree = (await execute(root, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    const prefixes = new Map();
    let collision;
    for (let i = 0; i < 250000 && !collision; i++) {
      const content = Buffer.from(`tree ${tree}\nauthor Fixture <f@example.invalid> 1 +0000\ncommitter Fixture <f@example.invalid> 1 +0000\n\nfixture-${i}\n`);
      const object = Buffer.concat([Buffer.from(`commit ${content.length}\0`), content]);
      const sha = createHash('sha1').update(object).digest('hex');
      const prefix = sha.slice(0, 7);
      if (prefixes.has(prefix)) collision = [prefixes.get(prefix), { sha, object }];
      else prefixes.set(prefix, { sha, object });
    }
    assert.ok(collision, 'bounded deterministic fixture finds a prefix collision');
    for (const { sha, object } of collision) {
      const dir = join(root, '.git', 'objects', sha.slice(0, 2));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, sha.slice(2)), deflateSync(object));
    }
    const ambiguous = collision[0].sha.slice(0, 7);
    await assert.rejects(execute(root, ['rev-parse', '--verify', `${ambiguous}^{commit}`]), /ambiguous/);
    assert.equal(await resolveCompletionCommit(root, ambiguous, execute), null);
    assert.equal(await resolveCompletionCommit(root, 'HEAD', execute), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repainted work lines do not refresh progress and a quiet tool has no fabricated idle event', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'active-tool' });
  assert.ok(scanner.push('Running tool: slow compilation\n', 1).some(e => e.metadata?.working));
  for (let seq = 2; seq < 100; seq++) {
    const events = scanner.push('\r\x1b[KRunning tool: slow compilation\n', seq);
    assert.equal(events.some(e => e.metadata?.working || e.type === 'turn_idle'), false);
  }
  assert.equal(scanner.push('diagnostic output\n', 101).some(e => e.type === 'turn_idle'), false);
  assert.ok(scanner.push('Running tool: slow compilation\n❯ ', 102).some(e => e.type === 'turn_idle'));
  for (let seq = 103; seq < 150; seq++) {
    assert.equal(scanner.push('Running tool: slow compilation\n❯ ', seq).some(e => e.metadata?.working), false);
  }
});

test('authoritative same-commit supplementation retains prior verification and surfaces conflicts', () => {
  const full = report.replace('034c585', 'a'.repeat(40));
  const message = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const damaged = full.replace(/VERIFICATION:[^\n]+\n/, '');
  const upgraded = selectClaudeCompletionEvidence([
    record({ message: message(damaged) }), record({ message: message(full) }),
  ].join('\n'), identity, 3000);
  assert.equal(upgraded.conflicts.length, 0);
  assert.match(upgraded.candidate.parsedReport.verification, /PASS/);
  const conflicting = selectClaudeCompletionEvidence([
    record({ message: message(full) }), record({ message: message(full.replace('STATUS: Shipped', 'STATUS: Failed')) }),
  ].join('\n'), identity, 3000);
  assert.equal(conflicting.conflicts[0].reason, 'status-disagreement');
});
