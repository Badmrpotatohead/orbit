import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { applyPromptNumberToContent } from '../src/prompt-numbering.js';
import { inspectPromptRoutingTags } from '../src/model-routing-truth.js';
import { resolvePromptRoutingPlan } from '../src/prompt-routing-plan.js';

// Exercise the real server wrapper without starting the server or its timers.
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf('  function _stripRedundantLeadIn(');
const end = server.indexOf('  // #941/#1054/#1084:', start);
assert.ok(start >= 0 && end > start);
const serverStamp = runInNewContext(`${server.slice(start, end)}\napplyPromptNumberToContent;`, {
  applyPromptNumberToContentCore: applyPromptNumberToContent,
});
const config = {
  modelTiers: {
    medium: { provider: 'openai', model: 'gpt-6.1-sol' },
    high: { provider: 'openai', model: 'gpt-6.1-sol' },
  },
  curatedModels: { openai: ['gpt-6.1-sol'] },
};
const repro = 'complexity: medium\n\naudit: false\n\nProject: ...';

for (const [path, stamp] of [['core', applyPromptNumberToContent], ['server', serverStamp]]) {
  test(`${path}: first-line complexity survives the titleless submission repro`, () => {
    const stamped = stamp(repro, 8230);
    assert.equal(stamped, `Prompt #8230\n${repro}`);
    assert.deepEqual(inspectPromptRoutingTags(stamped), { complexity: 'medium', model: null });
  });

  test(`${path}: the stamped repro resolves the configured medium Codex tier`, () => {
    const plan = resolvePromptRoutingPlan({ content: stamp(repro, 8230), metadata: { complexity: 'medium' } }, config);
    assert.equal(plan.tierKey, 'medium');
    assert.equal(plan.harness, 'codex');
    assert.equal(plan.provider, 'openai');
  });

  test(`${path}: a well-formed header changes only its assigned number`, () => {
    const content = '[Orbit] Prompt #NEXT — title\ncomplexity: medium\naudit: false\n\nBody';
    assert.equal(stamp(content, 8230), content.replace('#NEXT', '#8230'));
  });

  for (const firstLine of ['model: gpt-6.1-sol', 'coordinator: true', 'audit: false', 'depends_on: #8229']) {
    test(`${path}: preserves first-line ${firstLine.split(':')[0]} and its routing`, () => {
      const content = `${firstLine}\ncomplexity: medium\n\nBody`;
      const stamped = stamp(content, 8230);
      assert.equal(stamped, `Prompt #8230\n${content}`);
      const plan = resolvePromptRoutingPlan({ content: stamped }, config);
      assert.equal(plan.tierKey, firstLine === 'coordinator: true' ? 'high' : 'medium');
      assert.equal(plan.harness, 'codex');
      if (firstLine.startsWith('model:')) assert.equal(plan.rawModelTag, 'gpt-6.1-sol');
    });
  }

  test(`${path}: preserves whitespace and case in a leading routing line`, () => {
    const content = '\n  CoMpLeXiTy : medium\n\naudit: false';
    assert.equal(stamp(content, 8230), '\nPrompt #8230\n  CoMpLeXiTy : medium\n\naudit: false');
  });
}
