// #8679 — every benchmark runner carries the row's effort in its launch, and
// the run records what was carried. Job 152's Grok row ran at "(high)" on a
// medium request because no effort reached the Grok launch.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAgenticInteractivePlan, buildAgenticSpawnPlan, describeAgenticEffort,
} from '../src/benchmark-agentic-executor.js';
import { openCodeEffortConfigContent } from '../src/agent-cli-spawn.js';

const cwd = 'C:\\wt\\benchmark-1-agentic-0-t-0';
const kickoff = 'Read the task and do it.';
const interactive = (config, extra = {}) => buildAgenticInteractivePlan(config, { cwd, kickoff, ...extra });
const headless = (config, extra = {}) => buildAgenticSpawnPlan(config, { worktreePath: cwd, prompt: 'do it', ...extra });
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('#8679 claude: terminal and headless launches carry --effort', () => {
  const config = { runner: 'claude', model: 'claude-opus-5-5', effort: 'medium' };
  for (const plan of [interactive(config), headless(config)]) {
    assert.equal(after(plan.args, '--effort'), 'medium');
    assert.deepEqual(describeAgenticEffort(config, plan), { effortRequestApplied: true, effortRequested: 'medium',
      effortRequestParams: { runner: 'claude', flag: '--effort', value: 'medium' } });
  }
});

test('#8679 codex: terminal and headless launches set model_reasoning_effort', () => {
  const config = { runner: 'codex', model: 'gpt-6.2-sol', effort: 'medium' };
  for (const plan of [interactive(config), headless(config)]) {
    assert.ok(plan.args.some((a) => /^model_reasoning_effort="?medium"?$/.test(a)), plan.args.join(' '));
    assert.equal(describeAgenticEffort(config, plan).effortRequestApplied, true);
  }
});

test('#8679 grok: terminal, headless and prose launches carry --reasoning-effort', () => {
  const config = { runner: 'grok', model: 'grok-5', effort: 'medium' };
  for (const plan of [interactive(config), headless(config), interactive(config, { proseOnly: true }), headless(config, { proseOnly: true })]) {
    assert.equal(after(plan.args, '--reasoning-effort'), 'medium', plan.args.join(' '));
    assert.deepEqual(describeAgenticEffort(config, plan).effortRequestParams, { runner: 'grok', flag: '--reasoning-effort', value: 'medium' });
  }
  // No effort, no flag: Grok keeps its own default.
  assert.equal(interactive({ runner: 'grok', model: 'grok-5' }).args.includes('--reasoning-effort'), false);
});

test('#8679 opencode: run takes --variant; the terminal gives the build agent the variant', () => {
  const config = { runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', effort: 'high' };
  const run = headless(config);
  assert.equal(after(run.args, '--variant'), 'high');
  const prose = headless(config, { proseOnly: true });
  assert.equal(after(prose.args, '--variant'), 'high');
  for (const tui of [interactive(config), interactive(config, { proseOnly: true })]) {
    assert.equal(tui.args.includes('--variant'), false, 'the TUI has no --variant flag');
    const content = JSON.parse(tui.env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(content.agent.build, { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high' });
    assert.deepEqual(describeAgenticEffort(config, tui).effortRequestParams,
      { runner: 'opencode', env: 'OPENCODE_CONFIG_CONTENT', agent: 'build', variant: 'high' });
  }
  // An inline config the row already sets is kept.
  const merged = JSON.parse(openCodeEffortConfigContent({ model: 'm/x', effort: 'max', existing: '{"theme":"dark","agent":{"plan":{"model":"a/b"}}}' }));
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(merged.agent.plan, { model: 'a/b' });
  assert.equal(merged.agent.build.variant, 'max');
});

test('#8679 agy: effort travels in the resolved model id, and is recorded', () => {
  const config = { runner: 'agy', model: 'gemini-4-pro', effort: 'high' };
  const plan = interactive(config, { resolvedModel: 'gemini-4-pro-high' });
  assert.equal(after(plan.args, '--model'), 'gemini-4-pro-high');
  assert.deepEqual(describeAgenticEffort(config, plan, { resolvedModel: 'gemini-4-pro-high' }).effortRequestParams,
    { runner: 'agy', resolvedModel: 'gemini-4-pro-high' });
});

test('#8679 a launch that drops the effort is recorded as skipped, not silently defaulted', () => {
  const config = { runner: 'grok', model: 'grok-5', effort: 'medium' };
  const stripped = { runner: 'grok', args: ['--model', 'grok-5', kickoff] };
  const evidence = describeAgenticEffort(config, stripped);
  assert.equal(evidence.effortRequestApplied, false);
  assert.match(evidence.effortSkipReason, /grok launch does not carry an effort/);
  assert.deepEqual(describeAgenticEffort({ runner: 'grok', effort: 'default' }, stripped), {});
});
