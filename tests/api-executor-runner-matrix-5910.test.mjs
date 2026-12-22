import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { runApiExecutor } from '../src/api-executor.js';

function git(cwd, args) {
  return sanitizedGit(cwd, args, { GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' });
}

function repoFixture(runner) {
  const root = mkdtempSync(join(tmpdir(), `orbit-${runner}-executor-`));
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-m', 'base']);
  return root;
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

for (const matrix of [
  { runner: 'grok', provider: 'xai', model: 'grok-4.6' },
  { runner: 'deepseek', provider: 'deepseek', model: 'deepseek-v4-pro' },
]) {
  test(`${matrix.runner} executor writes, selectively stages, commits, and returns exact run facts`, async () => {
    const root = repoFixture(matrix.runner);
    try {
      const responses = [
        {
          choices: [{
            finish_reason: 'tool_calls',
            message: { content: '', tool_calls: [toolCall('write-1', 'write_file', {
              path: `${matrix.runner}.txt`,
              content: `${matrix.runner} runner proof\n`,
            })] },
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
        {
          choices: [{
            finish_reason: 'tool_calls',
            message: { content: '', tool_calls: [toolCall('commit-1', 'git_commit', {
              message: `[Orbit] Prompt #5910 — ${matrix.runner} runner proof`,
            })] },
          }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        },
        {
          choices: [{
            finish_reason: 'stop',
            message: { content: `${matrix.runner} completed`, tool_calls: [] },
          }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        },
      ];
      let calls = 0;
      const facts = await runApiExecutor({
        baseUrl: 'https://mock.invalid',
        directBaseUrl: 'https://mock.invalid',
        routing: { baseUrl: 'https://mock.invalid', source: 'provider_default' },
        fullPath: '/v1/chat/completions',
        model: matrix.model,
        apiKey: 'test-only',
        prompt: `Run ${matrix.runner} proof`,
        projectRoot: root,
        projectSlug: 'canary',
        queueRowId: 5910,
        complexity: 'low',
        toolSurfaceOverride: {
          mode: 'fallback',
          tools: [
            { type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'git_commit', parameters: { type: 'object' } } },
          ],
        },
        providerRequest: async ({ model }) => {
          assert.equal(model, matrix.model);
          return responses[calls++];
        },
      });
      assert.equal(facts.exitCode, 0, JSON.stringify(facts));
      assert.equal(facts.agentSummary, `${matrix.runner} completed`);
      assert.equal(facts.commits.length, 1);
      assert.equal(facts.headAfter, facts.commits[0].hash);
      assert.match(git(root, ['show', '-s', '--format=%s', facts.headAfter]), /Prompt #5910/);
      assert.equal(readFileSync(join(root, `${matrix.runner}.txt`), 'utf8'), `${matrix.runner} runner proof\n`);
      assert.equal(facts.tokenUsage.toolCalls, 2);
      assert.equal(facts.tokenUsage.iterations, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('API executor fails closed before provider dispatch when credentials are absent', async () => {
  const root = repoFixture('missing-key');
  try {
    let called = false;
    const facts = await runApiExecutor({
      baseUrl: 'https://mock.invalid',
      model: 'grok-4.6',
      apiKey: '',
      projectRoot: root,
      providerRequest: async () => { called = true; },
    });
    assert.equal(facts.exitCode, 1);
    assert.match(facts.agentSummary, /missing provider API key/);
    assert.equal(called, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
