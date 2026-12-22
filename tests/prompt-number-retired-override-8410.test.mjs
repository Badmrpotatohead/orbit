import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { retiredProvisionalNumberOverrideError } from '../src/prompt-number-options.js';

const root = join(process.cwd(), '.orbit/tmp', `retired-8410-${randomUUID()}`);
mkdirSync(root, { recursive: true });
const config = { projectsRoot: root, projects: { isolated: { path: root, nextPromptNumber: 1 } } };
writeFileSync(join(root, 'config.json'), JSON.stringify(config));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { queuePrompt } = await import('../src/prompt.js');
const apollo = await import('../src/apollo/bindings/queue.js');
const { createToolExecutor, ORBIT_TOOL_DEFS } = await import('../src/tools.js');
const { createOrbitProjectOperationDependencies } = await import('../src/project-operation-production.js');
const content = '[Orbit] Prompt #NEXT — Isolated refusal\ncomplexity: low\naudit: false\n\nNo execution.';
const retired = result => {
  assert.equal(result.code, 'PROVISIONAL_PROMPT_NUMBERS_RETIRED');
  assert.match(result.error || result.reason || result.message, /retired in #8406/);
};
const unchanged = () => {
  assert.equal(db.prepare('SELECT COUNT(*) n FROM prompts').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM prompt_number_assignments').get().n, 0);
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'))).projects.isolated.nextPromptNumber, 1);
};
test.after(() => { db.close(); try { rmSync(root, { recursive: true, force: true }); } catch {} });

test('legacy true overrides refuse through allocator, prompt, tool, Apollo and project operation boundaries before writes', async () => {
  const execute = createToolExecutor(config);
  const operations = createOrbitProjectOperationDependencies({ config, activeCodeProcesses: new Map() });
  for (const key of ['provisional_number_override', 'provisionalNumberOverride', 'provisionalOverride']) {
    const options = { [key]: true };
    await assert.rejects(queue.waitForPromptNumberBlockForAllocation('isolated', options), error => {
      retired(error); return true;
    });
    retired(await queuePrompt('isolated', content, config, 'pending_approval', null, null, options));
    retired(await execute('orbit_queue_prompt', { project: 'isolated', content, ...options }));
    let called = false;
    const result = await apollo.queuePrompt({ ...config, _helpers: { queueEnqueue: () => { called = true; } } },
      { projectSlug: 'isolated', content, ...options });
    assert.equal(result.code, 'PROVISIONAL_PROMPT_NUMBERS_RETIRED');
    assert.match(result.reason, /retired in #8406/);
    assert.equal(called, false);
    await assert.rejects(operations.queue.assign('isolated', content, null, 'pending', null, options), error => {
      retired(error); return true;
    });
    unchanged();
  }
  assert.equal(retiredProvisionalNumberOverrideError({ provisional_number_override: false }), null);
});

test('workspace REST legacy overrides return HTTP 400, including remote submissions', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('app._queueWorkspacePrompt = async');
  const end = source.indexOf("app.post('/prompt/:project'", start);
  const app = {};
  vm.runInNewContext(source.slice(start, end), { app, retiredProvisionalNumberOverrideError });
  for (const sourceNodeId of [null, 'remote-node']) {
    for (const key of ['provisional_number_override', 'provisionalNumberOverride']) {
      const result = await app._queueWorkspacePrompt({ project: 'isolated', sourceNodeId, body: { content, [key]: true } });
      assert.equal(result.status, 400);
      retired(result.body);
    }
  }
  unchanged();
});

test('tool schemas no longer advertise provisional issuance', () => {
  const def = ORBIT_TOOL_DEFS.find(tool => tool.name === 'orbit_queue_prompt');
  assert.equal(Object.hasOwn(def.inputSchema.properties, 'provisional_number_override'), false);
  for (const file of ['../src/mcp-server.js', '../src/tools.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /provisional_number_override:\s*\{\s*type:/);
    assert.doesNotMatch(source, /permit this queue action to use a provisional number/);
  }
});

test('isolated offline project refuses ordinary allocation without consuming a reservation or config hint', async () => {
  queue.configurePromptNumberAssignments({ localNodeId: 'requester', authorityNodeId: 'primary', authorityReady: true,
    requestAssignment: async () => { throw Object.assign(new Error('isolated offline authority'), { code: 'node_offline' }); } });
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('isolated'), error => {
    assert.equal(error.code, 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE');
    console.log(`isolated offline refusal: ${error.code}; zero reservations, zero prompts, config hint unchanged`);
    return true;
  });
  unchanged();
});
