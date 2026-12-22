import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMeetingProjectKnowledgeReader } from '../src/plugins/meeting-project-context.js';

async function fixture(t) {
  const scratch = new URL('../.orbit/tmp/', import.meta.url);
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(fileURLToPath(new URL('meeting-context-', scratch)));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'a'), b = join(root, 'b');
  await mkdir(join(a, 'context', 'core'), { recursive: true });
  await mkdir(join(b, 'context', 'core'), { recursive: true });
  const projects = { a: { path: a }, b: { path: b } };
  const read = createMeetingProjectKnowledgeReader({ getConfig: () => ({ projects }) });
  return { root, a, b, projects, read };
}

test('#8148 reads only selected numeric latest registry, delta and brief with content-bound IDs', async t => {
  const { a, b, read } = await fixture(t);
  await writeFile(join(a, 'context/core/a-reference-v2.md'), 'OBSOLETE');
  await writeFile(join(a, 'context/core/a-reference-v10.md'), '# Delivery\nLaunch deadline is Friday.');
  await writeFile(join(a, 'context/a-reference.md'), 'LEGACY');
  await writeFile(join(b, 'context/core/b-reference-v99.md'), 'OTHER PROJECT SECRET');
  await writeFile(join(a, 'context/core/a-reference-delta.md'), 'Recent launch capability.');
  await writeFile(join(a, 'context/meeting-brief.md'), 'Goal: agree delivery schedule.');
  const result = await read({ project: 'a', query: 'delivery' });
  assert.equal(result.status, 'ok'); assert.equal(result.sources.length, 3);
  assert.equal(result.sources[0].path, 'context/core/a-reference-v10.md');
  assert.doesNotMatch(JSON.stringify(result), /OBSOLETE|LEGACY|OTHER PROJECT|SECRET/);
  assert.deepEqual(await read({ project: 'a', query: 'delivery' }), result);
  await writeFile(join(a, 'context/core/a-reference-v10.md'), 'Changed delivery plan.');
  assert.notEqual((await read({ project: 'a' })).sources[0].id, result.sources[0].id);
});

test('#8148 bounds reads and excerpts, strips excluded imports, prioritizes query sections', async t => {
  const { a, read } = await fixture(t);
  const foreign = '<!-- orbit-git-import:v1 source=' + 'a'.repeat(40) + ' format=foreign-format apollo=exclude -->FOREIGN SECRET<!-- /orbit-git-import -->';
  await writeFile(join(a, 'context/core/a-reference-v1.md'), '# Background\n' + 'x'.repeat(9000) + '\n# Delivery\nDeadline agreement.\n' + foreign);
  await writeFile(join(a, 'context/core/a-reference-delta.md'), 'd'.repeat(20000));
  await writeFile(join(a, 'context/meeting-brief.md'), 'b'.repeat(20000));
  const result = await read({ project: 'a', query: 'deadline' });
  assert.equal(result.status, 'ok'); assert.match(result.sources[0].excerpt, /^# Delivery/);
  assert.doesNotMatch(JSON.stringify(result), /FOREIGN SECRET/);
  assert.ok(result.sources.every(source => source.excerpt.length <= 2600));
  assert.ok(result.sources.reduce((sum, source) => sum + source.excerpt.length, 0) <= 8000);
  await writeFile(join(a, 'context/core/a-reference-v1.md'), 'z'.repeat(300000));
  assert.equal((await read({ project: 'a' })).sources.length, 2);
});

test('#8148 rejects unknown projects, invalid inputs, context escapes and cancellation', async t => {
  const { a, b, projects, read } = await fixture(t);
  assert.equal((await read({ project: 'missing' })).status, 'unavailable');
  assert.equal((await read({ project: '../b' })).status, 'unavailable');
  assert.equal((await read({ project: 'a', query: 'q'.repeat(1001) })).status, 'unavailable');
  assert.equal((await read({ project: 'a', signal: AbortSignal.abort() })).status, 'unavailable');
  projects.a.context_dir = '../b/context';
  assert.equal((await read({ project: 'a' })).status, 'unavailable');
  projects.a.context_dir = join(b, 'context');
  assert.equal((await read({ project: 'a' })).status, 'unavailable');
  projects.a = { path: a };
  assert.deepEqual(await read({ project: 'a' }), { status: 'empty', sources: [] });
});

test('#8148 rejects core junction and file symlink escape to another registered project', async t => {
  const { a, b, read } = await fixture(t);
  await writeFile(join(b, 'context/core/a-reference-v99.md'), 'Cross project secret');
  await rm(join(a, 'context/core'), { recursive: true });
  await symlink(join(b, 'context/core'), join(a, 'context/core'), 'junction');
  assert.deepEqual(await read({ project: 'a' }), { status: 'unavailable', sources: [] });
  await rm(join(a, 'context/core'));
  await mkdir(join(a, 'context/core'));
  try { await symlink(join(b, 'context/core/a-reference-v99.md'), join(a, 'context/core/a-reference-v1.md'), 'file'); }
  catch (error) { if (error.code === 'EPERM') { t.diagnostic('File symlink privilege unavailable; core junction escape was verified.'); return; } throw error; }
  assert.deepEqual(await read({ project: 'a' }), { status: 'unavailable', sources: [] });
});
