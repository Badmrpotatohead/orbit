import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'rename-fixture-'));
process.env.ORBIT_CONFIG_DIR = root;
const repo = join(root, 'bondcraft');
mkdirSync(repo);
const project = { path: repo, completion_log: 'COMPLETION_LOG.md', display_name: 'Bondcraft', nextPromptNumber: 3 };
const projects = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [
  'fixture-' + i, { ...project, display_name: 'Fixture ' + i },
]));
projects.bondcraft = project;
const configPath = join(root, 'config.json');
writeFileSync(configPath, JSON.stringify({ projects }));
writeFileSync(join(repo, project.completion_log), '| #2 | Shipped | historical work | abc1234 | 2026-01-01 |\n');
const { loadConfig, getProject } = await import('../src/config.js');
const { createToolExecutor } = await import('../src/tools.js');
const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const queue = await import('../src/queue.js');

test('Exotherm settings, discovery and overlapping reservations share one historical ledger', async t => {
  await queue.initQueue();
  const live = loadConfig();
  const id = live.projects.bondcraft.id;
  assert.ok(id);
  const app = express();
  mountSettingsRoutes({ app, config: live, requireLocalhost: (_req, _res, next) => next() });
  const { executeMcpTool } = mountMcpServer({ app, config: live, pkg: { version: 'fixture' },
    getProjectColor: () => ({ hex: '', colorIndex: 0 }), _qaRegistry: {}, activeCodeProcesses: new Map() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  async function rename(slug, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/config/project/${slug}/rename`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  }
  const agent = createToolExecutor(live);
  const discover = async query => {
    const result = await executeMcpTool('orbit_list_projects', { query });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const historical = queue.getDb().prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('bondcraft','[Bondcraft] Prompt #2 — historical work', 'completed','2')").run();
  assert.equal((await rename('bondcraft', { display_name: 'Exotherm' })).project, 'bondcraft');
  const unfiltered = await executeMcpTool('orbit_list_projects', {});
  assert.doesNotMatch(unfiltered.content[0].text, /"display_name": "Exotherm"/);
  assert.deepEqual((await discover('EXOTHERM')).projects.map(p => p.slug), ['bondcraft']);
  const diskBefore = readFileSync(configPath, 'utf8');
  assert.equal((await rename('bondcraft', { slug: 'fixture-7', display_name: 'Wrong' })).status, 409);
  assert.equal(readFileSync(configPath, 'utf8'), diskBefore);
  assert.equal(live.projects.bondcraft.display_name, 'Exotherm');

  // Block the backup publish in the fixture to force a real persistence error.
  const backup = join(root, 'config.backup.json');
  renameSync(backup, backup + '.fixture');
  mkdirSync(backup);
  try {
    assert.equal((await rename('bondcraft', { slug: 'exotherm', display_name: 'Wrong' })).status, 500);
    assert.equal(readFileSync(configPath, 'utf8'), diskBefore);
    assert.equal(live.projects.bondcraft.display_name, 'Exotherm');
    assert.equal(getProject('exotherm'), null);
  } finally {
    rmdirSync(backup);
    renameSync(backup + '.fixture', backup);
  }
  const firstRename = await rename('bondcraft', { slug: 'exotherm' });
  assert.equal(firstRename.project_id, id);
  assert.equal(queue.previewNextPromptNumber('exotherm'), 3);

  let entered, release;
  const inspecting = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  queue.configurePromptNumberAssignments({ localNodeId: 'primary', authorityNodeId: 'primary',
    inspectAuthorityEvidence: async () => {
      entered();
      await resume;
      return { ok: true, repo: { logNums: ['2'], gitNums: [] } };
    },
  });
  const inFlight = agent('orbit_queue_prompt', { project: 'exotherm',
    content: '[Exotherm] Prompt #NEXT — first assignment\ncomplexity: low\naudit: false\ndepends_on: exotherm#2\n\nContinue the series.' });
  await Promise.race([inspecting, inFlight.then(() => assert.fail('expected concurrent evidence read'))]);
  try {
    const intermediate = await rename('exotherm', { slug: '2-exotherm-lab' });
    assert.equal(intermediate.project_id, id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await rename('bondcraft', { slug: 'exotherm', display_name: 'Exotherm' });
      assert.equal(saved.project_id, id, JSON.stringify(saved));
      assert.equal(saved.project, 'exotherm');
    }
  } finally { release(); }
  const first = await inFlight;
  assert.equal(first.queued, true, JSON.stringify(first));
  assert.equal(queue.getDb().prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(first.id).prompt_number, '3');
  assert.equal(queue.previewNextPromptNumber('exotherm'), 4);
  for (const slug of ['bondcraft', 'exotherm', '2-exotherm-lab']) {
    assert.equal(getProject(slug).id, id);
    assert.equal(getProject(slug).path, repo);
    const found = await discover(slug);
    assert.equal(found.ambiguous, false);
    assert.equal(found.projects[0].slug, 'exotherm');
    assert.equal(found.projects[0].path, repo);
    assert.equal(found.projects[0].project_id, id);
    const result = await executeMcpTool('orbit_queue_list', { project: slug, status: 'all' });
    assert.ok(!result.isError, result.content[0].text);
    const history = JSON.parse(result.content[0].text);
    assert.deepEqual(history.entries.map(row => row.id), [first.id, Number(historical.lastInsertRowid)]);
    const completion = await agent('orbit_get_completions', { project: slug, number: '2' });
    assert.equal(completion.entries[0].description, 'historical work');
    assert.equal(queue.dependencyRef(slug + '#2').key, 'bondcraft#2');
    assert.equal(queue.dependencyRef('#2', slug).key, 'bondcraft#2');
  }
  const { request_key } = queue.getDb().prepare('SELECT request_key FROM prompt_number_assignments WHERE canonical_number = 3').get();
  const retry = await queue.waitForPromptNumberBlockForAllocation('exotherm', { requestKey: request_key });
  assert.equal(retry.canonicalNumber, 3);
  const next = await queue.waitForPromptNumberBlockForAllocation('exotherm', { requestKey: 'fourth' });
  assert.equal(next.canonicalNumber, 4);
  const rows = queue.getDb().prepare('SELECT project, canonical_number FROM prompt_number_assignments ORDER BY canonical_number').all();
  assert.deepEqual(rows.map(r => [r.project, r.canonical_number]), [['bondcraft', 3], ['bondcraft', 4]]);
  const queued = await agent('orbit_queue_prompt', { project: 'exotherm',
    content: '[Exotherm] Prompt #NEXT — dependency fixture\ncomplexity: low\naudit: false\ndepends_on: exotherm#2\n\nExercise the renamed project.' });
  assert.equal(queued.queued, true, JSON.stringify(queued));
  const child = queue.getDb().prepare('SELECT project, prompt_number, depends_on FROM prompts WHERE id = ?').get(queued.id);
  assert.deepEqual(child, { project: 'bondcraft', prompt_number: '5', depends_on: 'bondcraft#2' });
  await rename('fixture-7', { display_name: 'Exotherm' });
  const matches = await discover('Exotherm');
  assert.equal(matches.ambiguous, true);
  assert.deepEqual(matches.projects.map(p => p.slug).sort(), ['exotherm', 'fixture-7']);
});
