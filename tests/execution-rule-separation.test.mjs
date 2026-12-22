import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExecutionRuleContent } from '../src/project-rule-files.js';
import { reconcileProjectRuleFiles, resolveRuntimeRuleContract } from '../src/project-rule-file-service.js';
import { buildClaudePrintArgs, buildCodexExecArgs, queuedRuleDiscoveryArgs } from '../src/agent-cli-spawn.js';
import { applyAgentPreamble } from '../src/server.js';

function fixture(t) {
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-execution-rules-'));
  t.after(() => rmSync(projectPath, { recursive: true, force: true }));
  mkdirSync(join(projectPath, 'context'));
  return { projectPath, projectConfig: { path: projectPath, context_dir: 'context', display_name: 'Fixture' }, slug: 'execution-fixture' };
}

test('large project docs and authoring rules cannot inflate queued contracts', (t) => {
  const f = fixture(t);
  const rules = '# Coding rules\nNever weaken the validator.\n';
  writeFileSync(join(f.projectPath, 'context/rules.md'), rules);
  for (let n = 0; n < 60; n++) writeFileSync(join(f.projectPath, 'context', `reference-${n}.md`), 'IRRELEVANT_DOCUMENT '.repeat(500));
  reconcileProjectRuleFiles(f);
  const execution = readFileSync(join(f.projectPath, 'ORBIT.md'), 'utf8');
  const interactive = readFileSync(join(f.projectPath, 'AGENTS.md'), 'utf8');
  assert.ok(Buffer.byteLength(execution) < 1500);
  assert.doesNotMatch(execution, /IRRELEVANT_DOCUMENT|characters omitted|complexity:|orbit_get_completions/);
  assert.match(interactive, /complexity:|orbit_get_completions/);
  assert.match(interactive, /Never weaken the validator/);
  assert.match(execution, /read context\/rules\.md/);
  assert.equal(readFileSync(join(f.projectPath, 'context/rules.md'), 'utf8'), rules);
  assert.deepEqual(reconcileProjectRuleFiles(f).changedPaths, []);
});

test('queued composition ignores stale and custom interactive bodies without rewriting them', (t) => {
  const f = fixture(t);
  for (const name of ['ORBIT.md', 'AGENTS.md', 'CLAUDE.md']) writeFileSync(join(f.projectPath, name), `CUSTOM_INTERACTIVE_${name}\nAsk approval before drafting.\n`);
  for (const runner of ['codex', 'claude', 'api-executor']) {
    const contract = resolveRuntimeRuleContract({ ...f, runner, executionOnly: true });
    assert.equal(contract.decision, 'execution-only');
    assert.equal(contract.autoLoadedVerified, false);
    assert.equal(contract.autoLoadedContent, '');
    assert.doesNotMatch(contract.injectedBlock.content, /CUSTOM_INTERACTIVE|Ask approval/);
    const metadata = {};
    const task = 'Implement all 25 requirements.\nVERBATIM_TASK_END';
    const payload = applyAgentPreamble(f.projectConfig, f.projectPath, task, f.slug, { isCodeSession: true, runner, compositionMetadata: metadata });
    assert.equal(payload.split(task).length, 2);
    assert.equal(payload.split('# ORBIT EXECUTION RULES').length, 2);
    assert.doesNotMatch(payload, /CUSTOM_INTERACTIVE|Ask approval/);
  }
  for (const name of ['ORBIT.md', 'AGENTS.md', 'CLAUDE.md']) assert.match(readFileSync(join(f.projectPath, name), 'utf8'), /CUSTOM_INTERACTIVE/);
});

test('launch isolation is opt-in and retains auth and permission configuration', (t) => {
  const f = fixture(t);
  const headlessClaude = buildClaudePrintArgs({ executionOnly: true, projectPath: f.projectPath, model: 'model-fixture' });
  const ptyClaudeIsolation = queuedRuleDiscoveryArgs('claude', f.projectPath);
  const settings = JSON.parse(headlessClaude[headlessClaude.indexOf('--settings') + 1]);
  assert.deepEqual(settings, JSON.parse(ptyClaudeIsolation[1]));
  assert.ok(settings.claudeMdExcludes.includes(join(f.projectPath, 'CLAUDE.md').replaceAll('\\', '/')));
  assert.ok(!settings.claudeMdExcludes.some((path) => path.includes('*')));
  assert.ok(!settings.claudeMdExcludes.includes(join(f.projectPath, 'src/CLAUDE.md').replaceAll('\\', '/')));
  assert.ok(headlessClaude.includes('--dangerously-skip-permissions'));
  assert.ok(!headlessClaude.includes('--bare'));
  assert.ok(!buildClaudePrintArgs().includes('--settings'));
  assert.ok(buildCodexExecArgs({ codexCwd: f.projectPath, executionOnly: true }).includes('project_doc_max_bytes=0'));
  const queuedCodex = queuedRuleDiscoveryArgs('codex', f.projectPath);
  assert.ok(queuedCodex.includes('project_doc_max_bytes=0'));
  assert.ok(queuedCodex.includes('mcp_servers.memtrace={command="memtrace",args=["mcp","--attach-only"],enabled=false}'));
  assert.ok(!buildCodexExecArgs({ codexCwd: f.projectPath }).includes('project_doc_max_bytes=0'));
});

test('interactive runtime still uses interactive rules, never ORBIT execution text', (t) => {
  const f = fixture(t);
  reconcileProjectRuleFiles(f);
  const interactive = resolveRuntimeRuleContract({ ...f, runner: 'codex' });
  assert.equal(interactive.decision, 'auto-loaded-verified');
  assert.match(interactive.autoLoadedContent, /Prompt contract/);
  assert.ok(!interactive.skippedRuleBlocks.includes('ORBIT.md'));
  assert.doesNotMatch(interactive.autoLoadedContent, /# ORBIT EXECUTION RULES/);
  assert.equal(buildExecutionRuleContent(f.projectConfig, f.projectPath, f.slug), readFileSync(join(f.projectPath, 'ORBIT.md'), 'utf8'));
});
