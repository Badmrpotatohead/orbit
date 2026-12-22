import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApolloHarness, user, modelResponse } from './helpers/apollo-agent-harness.mjs';
import { createMcpWorkingSessionRegistry } from '../src/mcp-working-session.js';
import { createApolloWorkspaceResolver } from '../src/apollo/workspace.js';
import { addExternalTurnTools, resolveApolloRequestedProject } from '../src/apollo/turn-tools.js';
import { applyApolloEdit } from '../src/apollo/agent-tools.js';
import { __sivantsDispatcherTest as transport } from '../src/server.js';
import { createApolloMcpFixture } from './helpers/apollo-mcp-fixture.mjs';

test('covered proxy preserves required choice before and after real tool results', () => {
  const body = { contents: [user('check status')], tools: [{ functionDeclarations: [{ name: 'orbit_status', parameters: { type: 'object', properties: {} } }] }], toolConfig: { functionCallingConfig: { mode: 'ANY' } }, systemInstruction: { parts: [{ text: 'rules' }] } };
  for (const contents of [body.contents, [...body.contents, { role: 'model', parts: [{ functionCall: { name: 'orbit_status', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'orbit_status', response: { output: 'actual result' } } }] }]]) {
    const payload = transport.buildOpenAiSivantsProxyPayload('gpt-6-luna', { ...body, contents });
    assert.equal(payload.tool_choice, 'required'); assert.equal(payload.system, 'rules');
    if (contents.length > 1) assert.match(JSON.stringify(payload.messages), /actual result/);
  }
});

test('actual HTTP turn executes a source read, reinjects it, retains rules and terminates', async () => {
  const fixture = await createApolloHarness({ callProvider: async (_model, body) => {
    assert.match(body.systemInstruction.parts[0].text, /Inspect real evidence/);
    const results = body.contents.flatMap(m => m.parts || []).filter(p => p.functionResponse);
    if (!results.length) {
      assert.equal(body.toolConfig.functionCallingConfig.mode, 'AUTO');
      return modelResponse([{ functionCall: { name: 'orbit_read_file', args: { project: 'fixture', path: 'answer.cjs' } } }]);
    }
    assert.match(JSON.stringify(results), /a - b/);
    assert.equal(body.toolConfig.functionCallingConfig.mode, 'AUTO');
    return modelResponse([{ text: 'The implementation subtracts in answer.cjs.' }]);
  } });
  try {
    for (const project of ['unrelated', null, 'fixture', 'unrelated']) {
      const result = await fixture.turn([user('inspect fixture addition')], { project });
      assert.equal(result.terminal.type, 'done'); assert.match(result.text, /subtracts/);
      assert.equal(fixture.calls.at(-1).project, 'fixture');
    }
    assert.equal(fixture.calls.length, 4);
  } finally { await fixture.close(); }
});

test('Apollo retries one live-state answer with a required tool, but normal conversation stays tool-optional', async () => {
  const toolChoices = [];
  const fixture = await createApolloHarness({ callProvider: async (_model, body) => {
    toolChoices.push(body.toolConfig.functionCallingConfig.mode);
    return modelResponse([{ text: 'Everything passed.' }]);
  } });
  try {
    const result = await fixture.turn([user('what is the status?')]);
    assert.equal(result.terminal.type, 'done');
    assert.match(result.text, /did not run a check/);
    assert.deepEqual(toolChoices, ['AUTO', 'ANY']);
    assert.equal(fixture.calls.length, 0);
  } finally { await fixture.close(); }
});

test('Apollo finishes a plain conversational reply without requesting a tool', async () => {
  const toolChoices = [];
  const fixture = await createApolloHarness({ callProvider: async (_model, body) => {
    toolChoices.push(body.toolConfig.functionCallingConfig.mode);
    return modelResponse([{ text: 'Thanks — happy to help.' }]);
  } });
  try {
    const result = await fixture.turn([user('thanks')]);
    assert.equal(result.terminal.type, 'done');
    assert.match(result.text, /happy to help/);
    assert.deepEqual(toolChoices, ['AUTO']);
    assert.equal(fixture.calls.length, 0);
  } finally { await fixture.close(); }
});

test('approved edit, persistent real command, later reads and reopened registry share one Git worktree', async () => {
  const fixture = await createApolloHarness({ callProvider: async () => modelResponse([{ functionCall: { name: 'orbit_edit_file', args: { project: 'fixture', path: 'answer.cjs', old_string: 'a - b', new_string: 'a + b' } } }]) });
  try {
    const before = await fixture.execute({ name: 'orbit_terminal_start', args: { project: 'fixture', command: 'node verify.cjs' }, conversationId: 'same-conversation', approved: true });
    let failed;
    do { failed = await fixture.execute({ name: 'orbit_terminal_read', args: { project: 'fixture', terminal_id: before.terminal_id, wait_ms: 1000 }, conversationId: 'same-conversation' }); } while (failed.status === 'running');
    assert.equal(failed.exitCode, 1); assert.match(failed.stderr, /AssertionError/);
    const response = await fixture.turn([user('fix fixture addition')]);
    const result = response.events.find(e => e.type === 'tool_result');
    const approval = result.result.result;
    assert.equal(approval.confirmation_required, true);
    assert.match(readFileSync(join(fixture.canonical, 'answer.cjs'), 'utf8'), /a - b/);
    const edit = await fixture.approve(approval.approvalId);
    assert.equal(edit.written, true); assert.notEqual(edit.workspace, fixture.canonical);
    assert.equal(edit.workspace, before.workspace);
    assert.equal((await fixture.approve(approval.approvalId)).error, 'approval_not_pending');
    const read = await fixture.execute({ name: 'orbit_read_file', args: { project: 'fixture', path: 'answer.cjs' }, conversationId: 'same-conversation' });
    assert.match(read.content, /a \+ b/); assert.equal(read.workspace, edit.workspace);
    const command = await fixture.execute({ name: 'orbit_terminal_start', args: { project: 'fixture', command: 'node verify.cjs' }, conversationId: 'same-conversation', approved: true });
    assert.equal(command.status, 'running');
    const recovered = await fixture.execute({ name: 'orbit_terminal_read', args: { project: 'fixture' }, conversationId: 'same-conversation' });
    assert.ok(recovered.terminals.some(t => t.terminal_id === command.terminal_id));
    let observed;
    do { await delay(20); observed = await fixture.execute({ name: 'orbit_terminal_read', args: { project: 'fixture', terminal_id: command.terminal_id }, conversationId: 'same-conversation' }); } while (observed.status === 'running');
    assert.equal(observed.exitCode, 0); assert.match(observed.stdout, /addition verified/);
    const foreign = await fixture.execute({ name: 'orbit_terminal_read', args: { project: 'fixture', terminal_id: command.terminal_id }, conversationId: 'different' });
    assert.equal(foreign.status, 'unknown');
    const reload = createApolloWorkspaceResolver({ registry: createMcpWorkingSessionRegistry({ storePath: fixture.storePath }), projects: () => fixture.config.projects, getNode: () => ({ nodeId: 'fixture-node' }), provision: () => assert.fail('reconnect must not provision') });
    assert.equal((await reload({ conversationId: 'same-conversation', project: 'fixture', create: true })).worktreePath, edit.workspace);
    const other = await fixture.workspace({ conversationId: 'same-conversation', project: 'unrelated', create: true });
    assert.notEqual(other.worktreePath, edit.workspace);
    assert.throws(() => applyApolloEdit(edit.workspace, fixture.canonical, { path: '../escape', old_string: '', new_string: 'bad' }), /outside/);
    assert.throws(() => applyApolloEdit(edit.workspace, fixture.canonical, { path: 'answer.cjs', old_string: 'a - b', new_string: 'wrong' }), /found 0/);
    const outside = join(fixture.root, 'outside'); mkdirSync(outside);
    symlinkSync(outside, join(edit.workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => applyApolloEdit(edit.workspace, fixture.canonical, { path: 'escape/new.cjs', old_string: '', new_string: 'bad' }), /outside/);
  } finally { await fixture.close(); }
});

test('denying a proposed edit prevents the side effect and retires its approval', async () => {
  const fixture = await createApolloHarness({ callProvider: async () => modelResponse([{ functionCall: { name: 'orbit_edit_file', args: { project: 'fixture', path: 'answer.cjs', old_string: 'a - b', new_string: 'a + b' } } }]) });
  try {
    const response = await fixture.turn([user('fix fixture addition')]);
    const approval = response.events.find(e => e.type === 'tool_result').result.result;
    const denied = fixture.gate.deny(approval.approvalId);
    assert.equal(denied.existed, true); assert.equal(denied.refusal.declined, true);
    assert.equal((await fixture.approve(approval.approvalId)).error, 'approval_not_pending');
    assert.match(readFileSync(join(fixture.canonical, 'answer.cjs'), 'utf8'), /a - b/);
    assert.equal(await fixture.workspace({ conversationId: 'same-conversation', project: 'fixture' }), null);
  } finally { await fixture.close(); }
});

test('external declarations are provider-safe on every wire; project identity is message-first', () => {
  for (const provider of ['google', 'openai', 'anthropic', 'local']) {
    const tools = []; const names = addExternalTurnTools(provider, tools, [{ name: 'mcp.fixture.read_value', description: 'read', parameters: { type: 'object' } }]);
    assert.equal(names.size, 1); assert.match([...names.keys()][0], /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(JSON.stringify(tools).includes([...names.keys()][0]));
  }
  assert.equal(resolveApolloRequestedProject('why are two cadenze slots blocked, but only one in use', 'hereforit', { cadenze: {}, hereforit: {} }), 'cadenze');
});

test('actual MCP discovery, execution, failure, disconnect and reconnect survive later scoped turns', async () => {
  const mcp = await createApolloMcpFixture();
  const fixture = await createApolloHarness({ external: mcp.enumerate, dispatchExternal: mcp.dispatch, callProvider: async (_model, body) => {
    const output = body.contents.flatMap(m => m.parts || []).find(p => p.functionResponse);
    if (output) return modelResponse([{ text: JSON.stringify(output.functionResponse.response) }]);
    const tool = body.tools[0].functionDeclarations.find(t => t.name.startsWith('mcp_'));
    assert.ok(tool, 'eligible MCP tool must remain offered with authoritative systemOverride');
    return modelResponse([{ functionCall: { name: tool.name, args: {} } }]);
  } });
  try {
    for (const iteration of [0, 1, 2, 3]) {
      if (iteration) { await mcp.disconnect();
        assert.equal((await mcp.enumerate({ projectSlug: 'fixture', sessionId: 'same-conversation' })).length, 0);
        const lost = await mcp.dispatch('mcp.fixture.read_value', {});
        assert.equal(lost.status, 'failed_recoverable');
        await mcp.reconnect(); mcp.change();
      }
      assert.equal((await mcp.enumerate({ projectSlug: 'unrelated', sessionId: 'same-conversation' })).length, 0);
      const result = await fixture.turn([user('read the external fixture value')]);
      assert.equal(result.terminal.type, 'done'); assert.match(result.text, new RegExp(mcp.value));
      assert.equal(fixture.calls.at(-1).name, 'mcp.fixture.read_value');
    }
    mcp.fail();
    assert.equal((await mcp.dispatch('mcp.fixture.read_value', {})).status, 'failed_recoverable');
    mcp.db.exec('UPDATE mcp_tool_classifications SET enabled=0');
    assert.equal((await mcp.enumerate({ projectSlug: 'fixture', sessionId: 'same-conversation' })).length, 0);
  } finally { await fixture.close(); await mcp.close(); }
});

test('terminal outlives the existing synchronous shell budget and reports actual failures', async () => {
  const fixture = await createApolloHarness();
  try {
    const input = { conversationId: 'same-conversation', project: 'fixture', approved: true };
    const workspace = await fixture.workspace({ ...input, create: true });
    writeFileSync(join(workspace.worktreePath, 'slow.cjs'), "setTimeout(() => { console.error('actual failure after synchronous budget'); process.exitCode = 7; }, 31000);\n");
    const started = performance.now();
    const command = await fixture.execute({ ...input, name: 'orbit_terminal_start', args: { project: 'fixture', command: 'node slow.cjs' } });
    assert.equal(command.status, 'running');
    let result;
    do { result = await fixture.execute({ ...input, name: 'orbit_terminal_read', args: { project: 'fixture', terminal_id: command.terminal_id, wait_ms: 25000 } }); } while (result.status === 'running');
    assert.ok(performance.now() - started >= 31000);
    assert.equal(result.exitCode, 7); assert.equal(result.status, 'failed'); assert.match(result.stderr, /actual failure/);
    const forbidden = await fixture.execute({ ...input, name: 'orbit_terminal_start', args: { project: 'fixture', command: 'node ../outside.cjs' } });
    assert.match(forbidden.error, /outside/);
    const unapproved = await fixture.execute({ ...input, approved: false, name: 'orbit_terminal_start', args: { project: 'fixture', command: 'node verify.cjs' } });
    assert.match(unapproved.error, /approval gate/);
  } finally { await fixture.close(); }
});
