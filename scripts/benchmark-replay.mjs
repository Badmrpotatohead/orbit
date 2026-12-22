import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { importSavedReplays, listSavedReplays, replayStorageDir } from '../src/benchmark-replay.js';
import { executeAgenticUnit, normalizeAgenticOptions } from '../src/benchmark-agentic-executor.js';

const [action, id, runner, model, effort] = process.argv.slice(2);
if (action === 'import') {
  const tasks = await importSavedReplays();
  console.log(`Imported ${tasks.length} saved replays into ${replayStorageDir}`);
} else if (action === 'run' && id && ['claude', 'codex'].includes(runner) && model) {
  const task = (await listSavedReplays()).find(task => task.id === id);
  if (!task) throw new Error(`Unknown saved replay: ${id}`);
  const outputDir = process.env.ORBIT_REPLAY_OUTPUT_DIR || join(replayStorageDir, 'results');
  await mkdir(outputDir, { recursive: true });
  const record = await executeAgenticUnit({ jobId: `replay-${process.pid}`, modelIndex: 0, runIndex: 0,
    config: { runner, provider: runner === 'codex' ? 'openai' : 'anthropic', model, effort, authMode: 'sub',
      agentEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {} },
    task: { ...task, prompt: task.prompt_text, verification: task.verify_command, files: task.files_changed_in_fix },
  }, { __internalAgenticTestPath: true, projectRoot: resolve(task.repo_path), contextMode: 'clean', memtraceCondition: 'off',
    norm: { verifyTimeoutMs: 600_000 }, agentic: normalizeAgenticOptions({}) });
  const reviews = JSON.parse(await readFile(join(replayStorageDir, 'coding', 'review.json'), 'utf8'));
  const config = runner === 'codex' ? `luna6-${effort || 'high'}` : `haiku-${effort === 'high' ? 'high' : 'med'}`;
  const standalone = reviews.find(review => review.task === id && review.config === config);
  const evidence = { task: id, runner, model, effort, standalonePass: standalone?.test_pass ?? null,
    matchesStandalone: standalone ? record.verification?.passed === standalone.test_pass : null, record };
  const output = join(outputDir, `${id}-${runner}-${effort || 'default'}.json`);
  await writeFile(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, passed: record.verification?.passed, matchesStandalone: evidence.matchesStandalone, outcome: record.outcome, error: record.error }));
  if (record.agent?.spawnError || !record.verification?.ran) process.exitCode = 1;
} else {
  console.error('Usage: node scripts/benchmark-replay.mjs import | run <saved-id> <claude|codex> <model> <effort>');
  process.exitCode = 1;
}
