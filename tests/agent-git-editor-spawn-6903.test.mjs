import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { composeAgentGitEditorEnv } from '../src/agent-git-environment.js';
import { prepareAgentCliSpawn } from '../src/agent-cli-spawn.js';
import { buildChildEnv } from '../src/spawn-helpers.js';

function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
  });
}

function createMergeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-agent-git-editor-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n', 'utf8');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-m', 'base']);
  git(root, ['checkout', '-b', 'topic']);
  writeFileSync(join(root, 'topic.txt'), 'topic\n', 'utf8');
  git(root, ['add', '--', 'topic.txt']);
  git(root, ['commit', '-m', 'topic']);
  git(root, ['checkout', 'master']);
  writeFileSync(join(root, 'master.txt'), 'master\n', 'utf8');
  git(root, ['add', '--', 'master.txt']);
  git(root, ['commit', '-m', 'master']);
  const blockingEditor = join(root, 'blocking-editor.cjs');
  const editorMarker = join(root, 'blocking-editor-started');
  writeFileSync(
    blockingEditor,
    `require('node:fs').writeFileSync(${JSON.stringify(editorMarker)}, 'started'); setTimeout(() => process.exit(0), 20000);\n`,
    'utf8',
  );
  git(root, ['config', 'core.editor', `"${process.execPath}" "${blockingEditor}"`]);
  return { root, editorMarker };
}

for (const runner of ['claude', 'codex', 'gemini', 'antigravity', 'codewhale', 'grok', 'opencode']) {
  test(`${runner} composed agent environment disables Git editors`, () => {
    const config = prepareAgentCliSpawn({
      runner,
      mode: 'queue',
      command: process.execPath,
      args: ['--version'],
      cwd: process.cwd(),
      env: { GIT_EDITOR: 'operator-editor', GIT_SEQUENCE_EDITOR: 'operator-sequence-editor' },
    });
    assert.equal(config.options.env.GIT_EDITOR, 'true');
    assert.equal(config.options.env.GIT_SEQUENCE_EDITOR, 'true');
  });
}

test('API executor command environment disables Git editors', () => {
  const env = composeAgentGitEditorEnv({ GIT_EDITOR: 'operator-editor', GIT_SEQUENCE_EDITOR: 'operator-sequence-editor' });
  assert.equal(env.GIT_EDITOR, 'true');
  assert.equal(env.GIT_SEQUENCE_EDITOR, 'true');
});

test('shared helper and direct runner boundaries compose the Git editor environment', () => {
  const helperEnv = buildChildEnv({ GIT_EDITOR: 'operator-editor', GIT_SEQUENCE_EDITOR: 'operator-sequence-editor' });
  assert.equal(helperEnv.GIT_EDITOR, 'true');
  assert.equal(helperEnv.GIT_SEQUENCE_EDITOR, 'true');

  const queueSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const ptySource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const apiSource = readFileSync(new URL('../src/api-executor.js', import.meta.url), 'utf8');
  assert.match(queueSource, /const _antigravityEnv = composeAgentGitEditorEnv\(/);
  assert.match(ptySource, /buildAgentPtyChildEnv\(\{ env: composeAgentGitEditorEnv\(env\), inheritParentEnv \}\)/);
  assert.match(apiSource, /env: composeAgentGitEditorEnv\(execSpec\.env \|\| process\.env\)/);
});

test('a merge completes under the composed agent environment when core.editor blocks', () => {
  const { root, editorMarker } = createMergeFixture();
  try {
    const startedAt = performance.now();
    const result = spawnSync('git', ['merge', '--no-ff', 'topic'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
      env: composeAgentGitEditorEnv(process.env),
    });
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(elapsedMs < 10_000, `merge exceeded the non-blocking deadline: ${elapsedMs}ms`);
    assert.equal(existsSync(editorMarker), false, 'the configured blocking editor was invoked');
    assert.match(git(root, ['log', '-1', '--format=%s']), /^Merge branch 'topic'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
