import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { createBenchmarkJobV2 } from '../src/benchmark-store.js';
import { buildAgenticSpawnPlan, buildAgenticInteractivePlan, executeAgenticUnit, fitGrokImagesForArgv, agyReadExactImage, normalizeAgenticOptions } from '../src/benchmark-agentic-executor.js';

function dbFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE benchmark_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
    model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
    error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
  )`);
  return db;
}

test('agentic prose accepts five runners, forces clean/sub/off, and preserves prose defaults', () => {
  const db = dbFixture();
  for (const agent of ['claude', 'codex', 'opencode', 'grok', 'agy']) {
    const { id } = createBenchmarkJobV2(db, {
      project: 'orbit', mode: 'agentic', type: 'prose', responseFormat: 'raw',
      prompt: 'Describe the image.', contextMode: 'workspace', memtraceCondition: 'on',
      configs: [{ agent, model: 'example-model', tier: 'none', authMode: 'api' }],
    });
    const row = db.prepare('SELECT config FROM benchmark_jobs WHERE id = ?').get(id);
    const cfg = JSON.parse(row.config);
    assert.equal(cfg.contextMode, 'clean');
    assert.equal(cfg.memtraceCondition, 'off');
    assert.equal(cfg.authMode, 'sub');
    assert.equal(cfg.configs[0].authMode, 'sub');
  }
});

test('agentic code plans grant queued write authority to validated runners', () => {
  const db = dbFixture();
  for (const [runner, model] of [['agy', 'gemini-4-carbon'], ['grok', 'grok-4.7'], ['opencode', 'opencode-go/deepseek-v4.1-flash']]) {
    const row = { runner, model, tier: 'high' };
    createBenchmarkJobV2(db, { project: 'orbit', mode: 'agentic', prompt: 'Edit a file.', configs: [row] });
    const resolvedModel = runner === 'agy' ? 'gemini-4-carbon-high' : model;
    for (const plan of [
      buildAgenticSpawnPlan(row, { worktreePath: 'worktree', prompt: 'Edit', geminiLogin: 'api_key', resolvedModel }),
      buildAgenticInteractivePlan(row, { cwd: 'worktree', kickoff: 'Edit', resolvedModel }),
    ]) {
      assert.ok(plan.args.includes(resolvedModel));
      assert.ok(plan.args.includes({ agy: '--dangerously-skip-permissions', grok: '--always-approve', opencode: '--auto' }[runner]));
      for (const flag of ['--pure', '--disallowed-tools', 'read-only', '--disable-slash-commands']) assert.ok(!plan.args.includes(flag));
      if (runner === 'opencode') assert.equal(JSON.parse(plan.env.OPENCODE_PERMISSION).edit, 'allow');
    }
  }
});

test('API-key (headless) CLI plans carry images by each verified route', async () => {
  const image = { mediaType: 'image/png', data: 'aGVsbG8=' };
  const base = { worktreePath: 'C:\\temp\\bench', prompt: 'Name the food.', imagePaths: ['C:\\temp\\bench\\image-1.png'], imageInput: [image], proseOnly: true };
  const claude = buildAgenticSpawnPlan({ runner: 'claude', model: 'claude-sonnet-5' }, base);
  assert.ok(claude.args.includes('stream-json'));
  assert.match(claude.stdinData, /"type":"image"/);
  const codex = buildAgenticSpawnPlan({ runner: 'codex', model: 'gpt-6-luna' }, base);
  assert.ok(codex.args.includes('--image'));
  assert.ok(codex.args.includes('--ignore-user-config'));
  assert.ok(codex.args.indexOf('Name the food.') < codex.args.indexOf('--image'));
  assert.equal(codex.args.some((arg) => String(arg).startsWith('mcp_servers.')), false);
  const open = buildAgenticSpawnPlan({ runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }, base);
  assert.equal(open.args[0], 'run');
  assert.ok(open.args.indexOf('Name the food.') < open.args.indexOf('-f'));
  assert.ok(open.args.includes('--model'));
  const grok = buildAgenticSpawnPlan({ runner: 'grok', model: 'grok-4.7' }, base);
  assert.ok(grok.args.includes('--prompt-json'));
  assert.match(grok.args[grok.args.indexOf('--prompt-json') + 1], /"mimeType":"image\/png"/);
  const agy = buildAgenticSpawnPlan({ runner: 'agy', model: 'gemini-3.8-flash-medium' }, { ...base, resolvedModel: 'gemini-3.8-flash-medium', geminiLogin: 'api_key' });
  // #8632: the same agy plan on a subscription login is refused outright.
  assert.throws(() => buildAgenticSpawnPlan({ runner: 'agy', model: 'gemini-3.8-flash-medium' }, { ...base, resolvedModel: 'gemini-3.8-flash-medium' }),
    /Gemini needs a terminal on a subscription login/);
  assert.ok(agy.args.some((arg) => arg.startsWith('--print=')));
  assert.ok(agy.args.includes('gemini-3.8-flash-medium'));
  assert.deepEqual(agy.args.slice(agy.args.indexOf('--agent'), agy.args.indexOf('--agent') + 2), ['--agent', 'benchmark-photo']);

  const png = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: '#bbbbbb' } }).png().toBuffer();
  const fitted = await fitGrokImagesForArgv([{ mediaType: 'image/png', data: png.toString('base64') }], 'Name the food.', 'grok-4.7');
  assert.ok(fitted.argvChars <= 30_000);
  assert.ok(fitted.deliveredBytes > 0);
  assert.equal(fitted.images[0].mediaType, 'image/jpeg');
  await assert.rejects(fitGrokImagesForArgv([{ mediaType: 'image/png', data: png.toString('base64') }], 'Name the food.', 'grok-4.7', { limit: 100 }), /command-line limit/);
});

test('agy validates the exact viewed image and excludes all other tools', () => {
  const path = 'C:\\temp\\bench\\image-1.png';
  assert.equal(agyReadExactImage([{ type: 'tool_use', name: 'view_file', input: { AbsolutePath: path } }], [path]), true);
  assert.equal(agyReadExactImage([{ event: 'step_update', step_update: {
    state: 'DONE', step_type: 'tool', tool_name: 'view_file',
    tool_info: { name: 'view_file', parameters: { AbsolutePath: path } },
  } }], [path]), true);
  assert.equal(agyReadExactImage([{ type: 'tool_use', name: 'view_file', input: { AbsolutePath: 'C:\\wrong.png' } }], [path]), false);
  assert.equal(agyReadExactImage([{ type: 'tool_use', name: 'view_file', input: { AbsolutePath: path } }, { type: 'tool_use', name: 'shell' }], [path]), false);
});

test('agy accepts read_file with a Path parameter and still rejects every other shape', () => {
  const path = 'C:\\temp\\bench\\image-1.png';
  const toolEvent = (name, parameters, state = 'DONE') => ({ event: 'step_update', step_update: {
    step_type: 'tool', state, tool_name: name, tool_info: { name, parameters },
  } });
  assert.equal(agyReadExactImage([toolEvent('read_file', { Path: path })], [path]), true);
  assert.equal(agyReadExactImage([toolEvent('view_file', { AbsolutePath: path })], [path]), true);
  assert.equal(agyReadExactImage([toolEvent('read_file', { Path: 'C:\\temp\\bench\\other.png' })], [path]), false);
  assert.equal(agyReadExactImage([toolEvent('read_file', { Path: 'image-1.png' })], [path]), false);
  assert.equal(agyReadExactImage([toolEvent('read_file', { Path: path }), toolEvent('read_file', { Path: 'C:\\temp\\bench\\second.txt' })], [path]), false);
  assert.equal(agyReadExactImage([toolEvent('read_file', { Path: path }), toolEvent('find_by_name', { Pattern: '*.png' })], [path]), false);
  assert.equal(agyReadExactImage([{ event: 'result', result: { status: 'SUCCESS' } }], [path]), false);
  assert.equal(agyReadExactImage([], [path]), false);
});

test('raw prose on a subscription login runs in a terminal and grades the answer file', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-prose-project-'));
  const durableRawResponsesDir = mkdtempSync(join(tmpdir(), 'orbit-prose-durable-'));
  writeFileSync(join(projectRoot, 'AGENTS.md'), 'project-only instructions');
  let cwd;
  let launched;
  let headlessSpawned = false;
  const ptyHost = {
    async spawnPty(options) {
      launched = options;
      cwd = options.cwd;
      assert.equal(existsSync(join(cwd, 'AGENTS.md')), false);
      const child = new EventEmitter();
      child.pid = 4242;
      // The screen says something else entirely: grading must not read it.
      child._ptyScrollback = () => 'screen text that is not the answer';
      child._ptyChild = { write() {} };
      setTimeout(() => {
        const answerPath = join(cwd, '.orbit', 'tmp', 'benchmark-answer.json');
        assert.equal(readFileSync(join(cwd, '.orbit', 'tmp', 'benchmark-prompt.md'), 'utf8'), 'Name the food.');
        writeFileSync(answerPath, JSON.stringify({ answer: 'almonds, cauliflower, and a whole apple' }));
      }, 20);
      return child;
    },
    killPty(child) { child.emit('exit', 0); },
    resolveCommand: async (runner) => `C:\\bin\\${runner}.exe`,
  };
  try {
    const unit = {
      jobId: 7860, modelIndex: 0, benchmarkRunId: 7, runIndex: 0,
      task: { id: 'task-1', prompt: 'Name the food.' },
      config: { runner: 'claude', model: 'claude-sonnet-5', provider: 'claude', authMode: 'sub' },
    };
    const record = await executeAgenticUnit(unit, {
      __internalAgenticTestPath: true, projectRoot, norm: { type: 'prose', attachments: [] },
      agentic: normalizeAgenticOptions({}), durableRawResponsesDir, ptyHost, ptyPollMs: 10,
      spawnImpl: () => { headlessSpawned = true; throw new Error('headless spawn must not happen'); },
    });
    assert.equal(headlessSpawned, false);
    assert.equal(record.outcome, 'clean_completion_no_verify', record.error);
    assert.equal(record.agentRoute, 'pty');
    assert.equal(record.agent.route, 'pty');
    assert.equal(launched.command, 'C:\\bin\\claude.exe');
    assert.equal(launched.inheritParentEnv, false);
    assert.equal(launched.args.includes('--print'), false);
    assert.equal(launched.env.ANTHROPIC_API_KEY, undefined);
    assert.match(launched.args.at(-1), /benchmark-answer\.json/);
    assert.equal(record._responseText, 'almonds, cauliflower, and a whole apple');
    assert.equal(record.egress.costUSD, null);
    assert.equal(record.authMode, 'sub');
    assert.equal(record.responseFormat, 'raw');
    assert.equal(existsSync(cwd), false);
    assert.equal(readFileSync(join(durableRawResponsesDir, record.rawResponse.durableRelativePath), 'utf8'), record._responseText);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(durableRawResponsesDir, { recursive: true, force: true });
  }
});
