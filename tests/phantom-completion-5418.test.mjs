import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-phantom-completion-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 }); } catch { /* best-effort */ }
});

function insertPrompt({ project = null, number = null, authoritativeNumber = number, status = 'pending_approval', startedAt = null, commit = null, verdictSource = null } = {}) {
  const info = db.prepare(`
    INSERT INTO prompts (project, content, prompt_number, authoritative_prompt_number, status, started_at, reported_commit_hash, verdict_source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(project || `phantom-${randomUUID()}`, '[Orbit] Prompt #5418 — phantom completion regression', number, authoritativeNumber, status, startedAt, commit, verdictSource);
  return Number(info.lastInsertRowid);
}

test('completed write choke-point rejects a never-started prompt', () => {
  assert.equal(queue.canWriteCompletedStatus({ started_at: null, reported_commit_hash: 'abc1234' }), false);
  assert.equal(queue.canWriteCompletedStatus({ started_at: '2026-07-17T00:00:00Z', reported_commit_hash: 'abc1234' }), true);
  assert.equal(queue.canWriteCompletedStatus({
    started_at: '2026-07-17T00:00:00Z',
    expected_outcome: 'none',
  }, { terminalReason: { state: 'ALREADY_DONE', explicitNoop: true } }), true);
});

test('concurrent cancellation remains sticky when reconciliation attempts a shipped verdict', async () => {
  const ids = [
    insertPrompt({ startedAt: '2026-07-17T00:00:00Z', commit: 'abc1234' }),
    insertPrompt({ startedAt: '2026-07-17T00:00:00Z', commit: 'def5678' }),
  ];
  await Promise.all(ids.map(async (id) => queue.markCancelledByUser(id)));
  for (const id of ids) {
    const result = queue.setVerdict(id, 'shipped', {
      source: 'git_commit',
      evidence: { publish: { state: 'SHIPPED', upstream: { fetchOk: true, containsCommit: true } } },
    });
    assert.equal(result.rejected, true, 'reconcile writer must observe cancellation as sticky');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'cancelled');
  }
});

test('normal queue initialization performs zero historical phantom repairs', () => {
  const startupDir = join(tmpdir(), `orbit-phantom-startup-${randomUUID()}`);
  mkdirSync(startupDir, { recursive: true });
  const queueUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'queue.js')).href;
  const run = (body) => spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    encoding: 'utf8',
    env: { ...process.env, ORBIT_CONFIG_DIR: startupDir },
  });
  try {
    const seed = run(`
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      queue.getDb().prepare("INSERT INTO prompts (project, content, status) VALUES ('startup-proof', 'phantom', 'completed')").run();
    `);
    assert.equal(seed.status, 0, seed.stderr);
    const startup = run(`
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      const row = queue.getDb().prepare("SELECT status, verdict, terminal_reason FROM prompts WHERE project = 'startup-proof'").get();
      process.stdout.write(JSON.stringify(row));
    `);
    assert.equal(startup.status, 0, startup.stderr);
    const output = startup.stdout.trim().split(/\r?\n/).at(-1);
    assert.deepEqual(JSON.parse(output), { status: 'completed', verdict: null, terminal_reason: null });
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'queue.js'), 'utf8');
    const initBody = source.slice(source.indexOf('export function initQueue(options = {})'), source.indexOf('\nexport function getDb'));
    assert.doesNotMatch(initBody, /applyPhantomCompletionRepairs|repairPhantomCompletedPrompts|healVerdictSplit/);
  } finally {
    rmSync(startupDir, { recursive: true, force: true });
  }
});

test('temporary phantom repair adapters are absent after durable launch ownership', () => {
  assert.equal(queue.discoverPhantomCompletionRepairs, undefined);
  assert.equal(queue.applyPhantomCompletionRepairs, undefined);
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'queue.js'), 'utf8');
  assert.doesNotMatch(source, /PHANTOM_COMPLETION_REPAIRED|controlled-phantom-completion-repair|phantom_completion_repair/);
});
