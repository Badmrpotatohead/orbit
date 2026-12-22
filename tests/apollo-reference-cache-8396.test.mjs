import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApolloReferenceLibrary, buildApolloReferenceIndex, readApolloReference } from '../src/apollo/reference-library.js';
import { apolloCachedSystem, apolloPromptBreakdown, APOLLO_VOLATILE_BOUNDARY } from '../src/apollo/prompt-metrics.js';
import { buildIncludedChatProxyPayload, includedProxyResponse } from '../src/apollo/included-proxy.js';
import { buildApolloTurnToolDefinitions, APOLLO_ALWAYS_LOADED_TOOL_NAMES, APOLLO_MODEL_FACING_TOOL_NAMES } from '../src/apollo/apollo-tool-schema.js';
import { ORBIT_TOOL_DEFS, createToolExecutor, formatToolsForProvider } from '../src/tools.js';
import { classifyApolloAction } from '../src/apollo/action-gate.js';
import { measureApolloPrompt } from '../scripts/measure-apollo-prompt-8396.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = { projects: { orbit: { path: root, context_dir: 'context' } }, coreContextDir: join(root, 'defaults/core'), defaultsGlobalDir: join(root, 'defaults/global') };
const executor = createToolExecutor(cfg);

const questions = [
  ['How do I queue a prompt?', 'Prompt Queue', /orbit_queue_prompt/],
  ['How do approval cards work?', 'Approval gate & review', /approve|approval/i],
  ['How do I wait for another prompt?', 'Waiting-prompt dependencies & pre-approval', /depends_on/],
  ['How do I depend on another project?', 'Cross-project prompt dependencies', /project|dependency/i],
  ['How do I pause for an answer?', 'Prompt pause-for-input (NEEDS_INPUT)', /NEEDS_INPUT/],
  ['How do I recover a stale stash?', 'Stale-stash / pre-pull recovery', /stash/i],
  ['How do I edit a queued prompt?', 'Edit pending queue prompts through MCP', /orbit_edit_prompt/],
  ['How do I stop a running prompt?', 'Stop-running-prompt confirmation', /stop|cancel/i],
  ['How do I search older completions?', 'Full completion-history search', /search|history/i],
  ['How do I see a run diary?', 'Run Diary', /diary/i],
];
for (const [question, section, evidence] of questions) {
  test(`reference lookup answers the evidence needed for: ${question}`, async () => {
    const result = await executor('orbit_read_reference', { id: 'core/orbit-reference', section });
    assert.ok(!result.error, JSON.stringify(result));
    assert.match(result.content, evidence);
    assert.ok(result.content.startsWith(`### ${section}`));
    assert.ok(result.content.length < readFileSync(join(cfg.coreContextDir, 'orbit-reference.md'), 'utf8').length);
  });
}

test('every advertised reference ID is readable, without project registration for global docs', () => {
  const entries = buildApolloReferenceLibrary(cfg, 'orbit', root);
  assert.ok(entries.some(e => e.id === 'core/imagestudio-apollo-reference'));
  assert.ok(entries.some(e => e.id === 'project/core/orbit-reference-v7'));
  for (const entry of entries) {
    const result = readApolloReference(cfg, { id: entry.id, project: 'orbit', section: '?' }, root);
    assert.ok(!result.error, entry.id);
  }
  const index = buildApolloReferenceIndex(entries);
  assert.ok(!index.includes('Per-project SQLite-backed queue'), 'document bodies stay out of the index');
  assert.ok(index.includes('orbit_read_reference'));
  const full = readApolloReference(cfg, { id: 'core/orbit-reference' });
  assert.equal(full.content, readFileSync(join(cfg.coreContextDir, 'orbit-reference.md'), 'utf8'));
});

test('reader rejects invented IDs and refreshes changed content, including nested heading boundaries', () => {
  mkdirSync('.orbit/tmp', { recursive: true });
  const directory = mkdtempSync(resolve('.orbit/tmp/reference-8396-'));
  try {
    const local = { coreContextDir: directory, projects: {} };
    const path = join(directory, 'example.md');
    writeFileSync(path, '# Example\n## First\nOne\n### Child\nTwo\n## Second\nThree');
    const first = readApolloReference(local, { id: 'core/example', section: 'First' });
    assert.match(first.content, /Child\nTwo/);
    assert.ok(!first.content.includes('Three'));
    writeFileSync(path, '# Example\n## First\nUpdated');
    assert.match(readApolloReference(local, { id: 'core/example', section: 'First' }).content, /Updated/);
    assert.ok(readApolloReference(local, { id: '../../secret' }).error);
    assert.ok(readApolloReference(local, { id: 'core/example', section: 'missing' }).error);
    const pinnedContext = { folderId: 'folder', pins: [path] };
    assert.ok(readApolloReference(local, { id: 'pin/folder/0' }).error);
    assert.match(readApolloReference(local, { id: 'pin/folder/0' }, null, pinnedContext).content, /Updated/);
    const outside = join(directory, 'outside'); mkdirSync(outside);
    writeFileSync(join(outside, 'secret.md'), '# Secret\nprivate');
    const scoped = join(directory, 'scoped'); mkdirSync(scoped);
    // Directory junctions are available on Windows without symlink elevation.
    symlinkSync(outside, join(scoped, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(scoped, 'context-manifest.json'), JSON.stringify({ rules: [{ id: 'escape', path: 'core/escape/secret.md', scope: 'core', loadPolicy: 'on_demand' }] }));
    assert.ok(!buildApolloReferenceLibrary({ coreContextDir: scoped, globalContextDir: scoped }).some(e => e.id.includes('escape')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the small declaration set preserves schemas and the same approval authority', () => {
  const defs = buildApolloTurnToolDefinitions(ORBIT_TOOL_DEFS);
  assert.equal(defs.length, APOLLO_ALWAYS_LOADED_TOOL_NAMES.length);
  assert.deepEqual(defs.map(d => d.name).sort(), formatToolsForProvider('anthropic', { allowedToolNames: APOLLO_MODEL_FACING_TOOL_NAMES, apolloCompact: true }).map(d => d.name).sort());
  for (const def of defs) assert.deepEqual(def.parameters, ORBIT_TOOL_DEFS.find(t => t.name === def.name).inputSchema);
  assert.equal(classifyApolloAction('orbit_read_reference', {}).tier, 'read');
  assert.equal(classifyApolloAction('orbit_vercel_deploy', { project: 'orbit' }).decision, 'gate');
  assert.ok(!defs.some(d => d.name === 'orbit_vault_get'));
  assert.deepEqual(buildApolloTurnToolDefinitions(ORBIT_TOOL_DEFS, { onboarding: true }).map(d => d.name).sort(), ['orbit_call_tool', 'orbit_find_tool', 'orbit_read_reference']);
});

test('stable prefix is explicitly cached while changing snapshots stay outside the breakpoint', () => {
  const stable = 'Stable instructions';
  const payload = value => buildIncludedChatProxyPayload('anthropic', 'claude-haiku-5-5', {
    systemInstruction: { parts: [{ text: stable + APOLLO_VOLATILE_BOUNDARY + value }] },
    contents: [{ role: 'user', parts: [{ text: 'Hello' }] }], tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] }],
  });
  const first = payload('snapshot A'), second = payload('snapshot B');
  assert.deepEqual(first.system[0], second.system[0]);
  assert.equal(first.system[0].cache_control.type, 'ephemeral');
  assert.equal(first.system[1].cache_control, undefined);
  assert.notEqual(first.system[1].text, second.system[1].text);
  assert.equal(apolloCachedSystem('plain')[0].text, 'plain');
  assert.equal(includedProxyResponse({ text: 'ok', usage: { inputTokens: 50, outputTokens: 2, cacheReadInputTokens: 2000, cacheCreationInputTokens: 100 } }).usageMetadata.promptTokenCount, 2150);
  assert.equal(apolloPromptBreakdown('plain', [], []).sections.piecesReferenceBlock, 0);
});

test('production builder remains within the no-project and icon-onboarding budgets', async () => {
  for (const [scenario, limit] of [['global', 12000], ['guided', 8000]]) {
    const result = await measureApolloPrompt(scenario);
    assert.ok(result.total <= limit, `${scenario}: ${result.total} > ${limit}`);
    assert.ok(!result.context.systemPrompt.includes('Per-project SQLite-backed queue'));
    assert.ok(result.context.systemPrompt.includes('Approve / Deny'));
    if (scenario === 'guided') assert.ok(result.context.systemPrompt.includes('Image Studio'));
  }
});
