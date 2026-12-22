import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildOpenCodeRunArgs,
  collectOpenCodeSettlement,
  formatOpenCodeModel,
  spawnOpenCodeProcess,
} from '../src/opencode-runner.js';
import { buildCodewhaleTuiArgs } from '../src/agent-cli-spawn.js';
import { buildCodewhaleSpawnEnv, CODEWHALE_QUEUED_SHELL_POSTURE } from '../src/codewhale-runner.js';

test('OpenCode arguments preserve provider/model format and prompt as one argv value', () => {
  const prompt = 'inspect && build; $(never interpolate)\nsecond line';
  assert.equal(formatOpenCodeModel('xai', 'grok-4.6'), 'xai/grok-4.6');
  assert.equal(formatOpenCodeModel('openai', 'openai/gpt-5'), 'openai/gpt-5');
  assert.deepEqual(buildOpenCodeRunArgs({ provider: 'xai', model: 'grok-4.6', prompt }), [
    'run', '--model', 'xai/grok-4.6', prompt,
  ]);
});

function fakeScript(contents) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-opencode-fake-'));
  const file = join(dir, 'fake-opencode.mjs');
  writeFileSync(file, contents);
  return { dir, file };
}

test('fake OpenCode executable streams and settles successful queued work', async () => {
  const fake = fakeScript("process.stdout.write('stream-one\\n'); setTimeout(() => { process.stdout.write('stream-two\\n'); process.exit(0); }, 15);");
  try {
    const child = spawnOpenCodeProcess({
      executable: process.execPath,
      prefixArgs: [fake.file],
      provider: 'openai', model: 'gpt-5.6-sol', prompt: 'queued prompt', cwd: fake.dir,
    });
    const settled = collectOpenCodeSettlement(child);
    const result = await settled.completion;
    assert.equal(result.status, 'completed');
    assert.match(result.stdout, /stream-one/);
    assert.match(result.stdout, /stream-two/);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('fake OpenCode cancellation settles and releases the child', async () => {
  const fake = fakeScript("process.stdout.write('started\\n'); setInterval(() => {}, 1000);");
  try {
    const child = spawnOpenCodeProcess({
      executable: process.execPath, prefixArgs: [fake.file],
      provider: 'deepseek', model: 'deepseek-v4-pro', prompt: 'wait', cwd: fake.dir,
    });
    const settled = collectOpenCodeSettlement(child);
    setTimeout(() => settled.cancel(), 25);
    const result = await settled.completion;
    assert.equal(result.status, 'cancelled');
    assert.equal(result.signal, 'SIGTERM');
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('fake OpenCode crash settles as failed with terminal evidence', async () => {
  const fake = fakeScript("process.stderr.write('provider crashed\\n'); process.exit(7);");
  try {
    const child = spawnOpenCodeProcess({
      executable: process.execPath, prefixArgs: [fake.file],
      provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'crash', cwd: fake.dir,
    });
    const result = await collectOpenCodeSettlement(child).completion;
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 7);
    assert.match(result.stderr, /provider crashed/);
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('CodeWhale queued posture enables shell and YOLO without the rejecting never flag', () => {
  const args = buildCodewhaleTuiArgs({
    cwd: 'C:\\workspace',
    prompt: 'test',
    model: 'deepseek-v4-pro',
    authorityArgs: ['--yolo'],
  });
  assert.ok(args.includes('--yolo'));
  assert.equal(args.includes('--approval-policy'), false);
  assert.equal(args.includes('never'), false);
  const env = buildCodewhaleSpawnEnv({ apiKey: 'secret', home: 'C:\\workspace\\.orbit\\cw', sourceEnv: {} });
  assert.equal(env.CODEWHALE_ALLOW_SHELL, '1');
  assert.equal(env.CODEWHALE_SANDBOX_MODE, 'workspace-write');
  assert.equal(env.DEEPSEEK_API_KEY, 'secret');
  for (const commandClass of ['inspection', 'test', 'build', 'package-script', 'git-inspection', 'git-commit']) {
    assert.ok(CODEWHALE_QUEUED_SHELL_POSTURE.ordinaryCommandClasses.includes(commandClass));
  }
  assert.equal(CODEWHALE_QUEUED_SHELL_POSTURE.windowsOsSandboxEnforced, false);
});
