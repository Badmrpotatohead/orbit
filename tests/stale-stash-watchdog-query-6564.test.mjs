import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testDir = join(tmpdir(), `orbit-stale-stash-watchdog-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { recheckStaleStashConcerns } = await import('../src/server.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const RESOLVED_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const LIVE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function insertPrompt(project, metadata, status = 'completed') {
  return Number(db.prepare(`
    INSERT INTO prompts(project, content, status, metadata)
    VALUES (?, 'watchdog query fixture', ?, ?)
  `).run(project, status, JSON.stringify(metadata)).lastInsertRowid);
}

test('stale-stash watchdog uses an indexed bounded projection and clears only resolved concerns', async () => {
  const resolvedId = insertPrompt('orbit', {
    operatorMessages: {
      'stale-stash': { evidence: { stashSha: RESOLVED_SHA } },
      'unrelated-notice': { evidence: { detail: 'keep me' } },
    },
  });
  const liveId = insertPrompt('orbit', {
    operatorMessages: { 'stale-stash': { evidence: { stashSha: LIVE_SHA } } },
  }, 'pending');
  insertPrompt('another-project', {
    operatorMessages: { 'unrelated-notice': { evidence: { detail: 'untouched' } } },
  });

  const firstPage = queue.getStaleStashConcernRows({ limit: 1 });
  const secondPage = queue.getStaleStashConcernRows({ afterId: firstPage[0].id, limit: 1 });
  const concernRows = [...firstPage, ...secondPage];

  assert.deepEqual(concernRows.map(row => row.id), [resolvedId, liveId]);
  assert.deepEqual(Object.keys(concernRows[0]).sort(), ['id', 'metadata', 'project']);

  const plan = db.prepare(`EXPLAIN QUERY PLAN
    SELECT id, project, metadata
      FROM prompts
     WHERE id > ?
       AND metadata LIKE '%"stale-stash":%'
     ORDER BY id ASC
     LIMIT ?
  `).all(0, 100).map(row => row.detail).join('\n');
  assert.match(plan, /idx_prompts_stale_stash_concern/);

  const result = await recheckStaleStashConcerns({
    concerns: concernRows.map(row => ({
      id: row.id,
      evidence: row.metadata.operatorMessages['stale-stash'].evidence,
    })),
    runGitList: async () => ({
      status: 0,
      stdout: `${LIVE_SHA}\x1fstash@{0}\x1fOn main: preserved work\n`,
    }),
    clearConcern: ({ id, stashSha }) => {
      const current = queue.getById(id)?.metadata?.operatorMessages?.['stale-stash'];
      if (String(current?.evidence?.stashSha || '').toLowerCase() !== stashSha) {
        return { ok: true, changed: false };
      }
      return queue.clearOperatorConcern(id, 'stale-stash');
    },
  });

  assert.equal(result.cleared, 1);
  assert.equal(result.present, 1);
  assert.equal(queue.getById(resolvedId).metadata.operatorMessages['stale-stash'], undefined);
  assert.equal(queue.getById(resolvedId).metadata.operatorMessages['unrelated-notice'].evidence.detail, 'keep me');
  assert.equal(queue.getById(liveId).metadata.operatorMessages['stale-stash'].evidence.stashSha, LIVE_SHA);

  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const queryStart = queueSource.indexOf('export function getStaleStashConcernRows');
  const queryEnd = queueSource.indexOf('\n}\n', queryStart) + 2;
  const querySource = queueSource.slice(queryStart, queryEnd);
  const sweepStart = serverSource.indexOf('async function _sweepResolvedStaleStashConcerns');
  const sweepEnd = serverSource.indexOf('\n  function _surfacePreservedPrePullAutostash', sweepStart);
  const sweepSource = serverSource.slice(sweepStart, sweepEnd);

  assert.match(querySource, /SELECT id, project, metadata/);
  assert.match(querySource, /LIMIT \?/);
  assert.doesNotMatch(querySource, /SELECT \*/);
  assert.match(sweepSource, /queueGetStaleStashConcernRows/);
  assert.doesNotMatch(sweepSource, /getQueueAll|getQueue\(\)/);
});
