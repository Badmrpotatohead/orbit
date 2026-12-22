import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  REPO_EFFECT_CONTROL_PLANE_WRITE,
  REPO_EFFECT_PROJECT_REPO_WRITE,
  REPO_EFFECT_READ_ONLY,
  extractWorkingSessionHandle,
  mcpToolNeedsProjectWorktree,
  projectSlugForMcpWrite,
  resolveMcpWorkingSessionForCall,
} from '../src/mcp-session-worktree-provisioning.js';
import {
  WORKING_SESSION_REFUSALS,
  createMcpWorkingSessionRegistry,
} from '../src/mcp-working-session.js';

const projects = {
  orbit: { path: 'C:/projects/orbit' },
};

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-mcp-gate-'));
  test.after?.(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  const provisioned = [];
  const registry = createMcpWorkingSessionRegistry({
    storePath: join(dir, 'sessions.json'),
    // The gate's contract is independent of how a workspace is verified; the
    // filesystem agreement checks have their own coverage in
    // tests/mcp-working-session-7179a.test.mjs.
    verifyWorkspace: () => ({ ok: true }),
  });
  const start = (callerKey, taskScope, projectSlug = 'orbit') => registry.start({
    callerKey,
    taskScope,
    projectSlug,
    projectRoot: projects[projectSlug]?.path,
    provision: ({ workspaceId }) => {
      provisioned.push(workspaceId);
      return {
        worktreePath: `C:/projects/${projectSlug}/.worktrees/sessions/external-agent-${workspaceId}`,
        branch: `session/external-agent/${workspaceId}`,
      };
    },
  });
  const gate = (toolName, args, { callerKey = 'token:alpha', ...rest } = {}) => resolveMcpWorkingSessionForCall({
    toolName,
    args,
    projects,
    callerKey,
    registry,
    platform: 'win32',
    ...rest,
  });
  return { registry, provisioned, start, gate };
}

test('#7179a control-plane and read-only calls reach their handler with no worktree', async () => {
  const { gate, provisioned } = harness();

  // The reported failure: completion registration is control-plane bookkeeping,
  // and used to be answered with a provisioning instruction instead of running.
  const completion = await gate('orbit_register_completion', {
    project: 'orbit', prompt_label: '#7179a', status: 'Shipped', summary: 'x',
  });
  assert.equal(completion.effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(completion.refusal, null);
  assert.equal(completion.session, null);

  const settings = await gate('orbit_set_project_setting', { project: 'orbit', key: 'a', value: 'b' });
  assert.equal(settings.effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(settings.refusal, null);

  for (const [tool, args] of [
    ['orbit_write_context', { project: 'orbit', name: 'specification', content: 'x' }],
    ['orbit_append_context', { project: 'orbit', name: 'specification', content: 'x' }],
  ]) {
    const contextWrite = await gate(tool, args);
    assert.equal(contextWrite.effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
    assert.equal(contextWrite.refusal, null, `${tool} must dispatch without setup refusal`);
    assert.equal(contextWrite.session, null);
  }

  const handoffRead = await gate('orbit_handoff', { mode: 'read', project: 'orbit' });
  assert.equal(handoffRead.effect, REPO_EFFECT_READ_ONLY);
  assert.equal(handoffRead.refusal, null);

  // #7574 — the write path of the same tool is control plane too.
  const handoffWrite = await gate('orbit_handoff', { mode: 'write', project: 'orbit' });
  assert.equal(handoffWrite.effect, REPO_EFFECT_CONTROL_PLANE_WRITE);
  assert.equal(handoffWrite.refusal, null);

  const readOnlyShell = await gate('orbit_exec_shell', { project: 'orbit', command: 'git status --short' });
  assert.equal(readOnlyShell.effect, REPO_EFFECT_READ_ONLY);
  assert.equal(readOnlyShell.refusal, null);

  const status = await gate('orbit_status', { project: 'orbit' });
  assert.equal(status.effect, REPO_EFFECT_READ_ONLY);
  assert.equal(status.refusal, null);

  assert.deepEqual(provisioned, [], 'no control-plane or read-only call may provision a worktree');
});

test('#7012 queueing and read-only shell inspection stay reachable while the dependency guard is tripped', async () => {
  const { gate, provisioned } = harness();

  // Provisioning a worktree before these would make a tripped dependency guard
  // unrepairable: the operator could not queue the fix that diagnoses it.
  for (const [tool, args] of [
    ['orbit_queue_prompt', { project: 'orbit', content: 'fixture prompt' }],
    ['orbit_edit_prompt', { project: 'orbit', id: 1 }],
    ['orbit_cancel_prompt', { project: 'orbit', id: 1 }],
    ['orbit_exec_shell', { project: 'orbit', command: 'powershell -Command "Get-Content package.json"' }],
  ]) {
    const result = await gate(tool, args);
    assert.equal(result.refusal, null, `${tool} must reach its handler`);
    assert.notEqual(result.effect, REPO_EFFECT_PROJECT_REPO_WRITE, `${tool} must not require a worktree`);
  }
  assert.deepEqual(provisioned, []);
  assert.equal(mcpToolNeedsProjectWorktree('orbit_exec_shell', { project: 'orbit', command: 'npm run test' }, 'win32'), true);
  assert.equal(mcpToolNeedsProjectWorktree('orbit_write_file', { project: 'orbit' }), true);
});

test('#7574 Board tools, handoff writes, and the moved service tools reach their handlers unhooked', async () => {
  const { gate, provisioned } = harness();
  // isInternalCall is passed explicitly as false: the point is that an
  // external client with no handle reaches its handler, not that Orbit's own
  // internal dispatch is exempt from the gate.
  const external = (toolName, args) => gate(toolName, args, { isInternalCall: false });

  // The reported failure: ChatGPT was asked to update a Board, could not see a
  // Board tool, fell back to orbit_exec_shell / orbit_write_file, and was then
  // refused working_session_required. Every Board tool is control plane.
  for (const [tool, args] of [
    ['orbit_board_status', { boardId: 'agent-wiki', project: 'orbit' }],
    ['orbit_board_verify', { boardId: 'agent-wiki', project: 'orbit' }],
    ['orbit_board_write', { boardId: 'agent-wiki', project: 'orbit', content: 'x' }],
    ['orbit_board_claim', { boardId: 'agent-wiki', project: 'orbit' }],
  ]) {
    const result = await external(tool, args);
    assert.equal(result.effect, REPO_EFFECT_CONTROL_PLANE_WRITE, `${tool} is control plane`);
    assert.equal(result.refusal, null, `${tool} must reach its handler with no handle`);
    assert.equal(result.session, null);
  }

  // orbit_handoff in write mode was the Cadenze miss: #7462 exempted the
  // context writers but not the handoff writer.
  for (const args of [
    { project: 'orbit' },
    { mode: 'write', project: 'orbit' },
    { mode: 'update_project_default', project: 'orbit' },
    { mode: 'update_default', project: 'orbit' },
    { mode: 'update_shared_default', confirm: true },
  ]) {
    const handoff = await external('orbit_handoff', args);
    assert.notEqual(
      handoff.effect,
      REPO_EFFECT_PROJECT_REPO_WRITE,
      `orbit_handoff ${JSON.stringify(args)} must not require a worktree`,
    );
    assert.equal(handoff.refusal, null, `orbit_handoff ${JSON.stringify(args)} must reach its handler`);
  }

  // The eight tools whose handlers were read before they moved.
  for (const tool of [
    'orbit_register_diary',
    'orbit_server_start',
    'orbit_godot_launch_editor',
    'orbit_godot_run_project',
    'orbit_godot_stop_project',
    'orbit_vercel_deploy',
    'orbit_railway_deploy',
    'orbit_github_pr',
  ]) {
    const result = await external(tool, { project: 'orbit' });
    assert.equal(result.effect, REPO_EFFECT_CONTROL_PLANE_WRITE, `${tool} is control plane`);
    assert.equal(result.refusal, null, `${tool} must reach its handler with no handle`);
  }

  assert.deepEqual(provisioned, []);

});

test('#7179a a valid handle executes the requested handler in its own workspace across fresh transports', async () => {
  const { gate, start, provisioned } = harness();
  const session = await start('token:alpha', 'issue-482');
  assert.equal(provisioned.length, 1);

  for (let reconnect = 0; reconnect < 25; reconnect += 1) {
    const result = await gate('orbit_write_file', {
      working_session: session.handle,
      path: `${session.record.worktreePath}/src/example.js`,
      content: 'x',
    });
    assert.equal(result.refusal, null, 'a valid handle must execute the requested handler');
    assert.equal(result.session.workspaceId, session.record.workspaceId);
    assert.equal(result.workspaceRoot, session.record.worktreePath);
  }
  assert.equal(provisioned.length, 1, 'one working session is one worktree, whatever the transport does');
});

test('#7179a a valid handle does not license a write to the canonical checkout', async () => {
  const { gate, start } = harness();
  const session = await start('token:alpha', 'issue-482');

  const refused = await gate('orbit_write_file', {
    working_session: session.handle,
    path: 'C:/projects/orbit/src/example.js',
    content: 'x',
  });
  assert.equal(refused.refusal.code, WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE);
  assert.equal(refused.refusal.working_directory, session.record.worktreePath);
  assert.equal(refused.refusal.suggested_path == null
    || /\.worktrees\/sessions\/.*\/src\/example\.js$/.test(refused.refusal.suggested_path.replace(/\\/g, '/')), true);

  const shell = await gate('orbit_exec_shell', {
    working_session: session.handle,
    cwd: 'C:/projects/orbit',
    command: 'npm run build',
  });
  assert.equal(shell.refusal.code, WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE);

  // A valid handle never licenses a repository write outside its worktree,
  // including a path outside every registered project.
  const outside = await gate('orbit_write_file', {
    working_session: session.handle,
    path: 'C:/elsewhere/a.js',
    content: 'x',
  });
  assert.equal(outside.refusal.code, WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE);
});

test('#7179a an invalid handle is refused on any call and never silently starts a session', async () => {
  const { gate, start, provisioned } = harness();
  const mine = await start('token:alpha', 'issue-482');
  const theirs = await start('token:beta', 'issue-482');
  const provisionsBefore = provisioned.length;

  const foreign = await gate('orbit_write_file', {
    working_session: theirs.handle, path: `${theirs.record.worktreePath}/a.js`,
  }, { callerKey: 'token:alpha' });
  assert.equal(foreign.refusal.code, WORKING_SESSION_REFUSALS.FOREIGN);

  const malformed = await gate('orbit_write_file', { working_session: 'nope', path: 'C:/projects/orbit/a.js' });
  assert.equal(malformed.refusal.code, WORKING_SESSION_REFUSALS.MALFORMED);

  const unknown = await gate('orbit_write_file', { working_session: `ows_${'A'.repeat(43)}`, path: 'C:/projects/orbit/a.js' });
  assert.equal(unknown.refusal.code, WORKING_SESSION_REFUSALS.UNKNOWN);

  // A bad handle is refused even on a call that would otherwise need no
  // worktree, rather than being quietly ignored.
  const controlPlane = await gate('orbit_register_completion', { project: 'orbit', working_session: 'nope' });
  assert.equal(controlPlane.refusal.code, WORKING_SESSION_REFUSALS.MALFORMED);

  const wrongProject = await gate('orbit_write_file', {
    working_session: mine.handle, project: 'orbit', path: 'C:/outside/a.js',
  });
  assert.equal(wrongProject.refusal.code, WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE,
    'a valid handle still cannot escape its registered worktree');

  assert.equal(provisioned.length, provisionsBefore, 'no refusal provisioned a worktree');
});

test('#7179a the lifecycle tools own handle semantics and stay reachable with a handle the gate would reject', async () => {
  const { gate, start, registry } = harness();
  const session = await start('token:alpha', 'workspace-vanished');

  // Ending a session whose workspace is gone is how a caller clears a stale
  // registration; the gate must not stand in front of that.
  for (const tool of ['orbit_end_worktree_session', 'orbit_resume_worktree_session', 'orbit_start_worktree_session']) {
    const result = await gate(tool, { working_session: 'ows_definitely-not-valid', project: 'orbit' });
    assert.equal(result.refusal, null, `${tool} must reach its own handler`);
    assert.equal(result.session, null);
  }

  const ended = await registry.end({
    handle: session.handle,
    callerKey: 'token:alpha',
    end: () => ({ ok: true, removed: true }),
  });
  assert.equal(ended.ok, true);
});

test('#7179a Orbit\'s own internal dispatch is not an external working session', async () => {
  const { gate, provisioned } = harness();
  const internal = await gate('orbit_write_file', { path: 'C:/projects/orbit/src/a.js' }, { isInternalCall: true });
  assert.equal(internal.refusal, null);
  assert.equal(internal.session, null);
  assert.deepEqual(provisioned, []);
});

test('#7179a project resolution and handle extraction keep their existing contracts', () => {
  assert.equal(projectSlugForMcpWrite({ args: { path: 'C:/projects/orbit/a.js' }, projects }), 'orbit');
  assert.equal(projectSlugForMcpWrite({ args: { path: 'C:/outside/a.js' }, projects }), null);
  assert.equal(projectSlugForMcpWrite({ args: { project: 'orbit' }, projects }), 'orbit');
  assert.equal(projectSlugForMcpWrite({ args: {}, effectiveProjectSlug: 'orbit', projects }), 'orbit');

  assert.equal(extractWorkingSessionHandle({ working_session: ' ows_x ' }), 'ows_x');
  assert.equal(extractWorkingSessionHandle({ workingSession: 'ows_y' }), 'ows_y');
  assert.equal(extractWorkingSessionHandle({}, { workingSessionHandle: 'ows_z' }), 'ows_z');
  assert.equal(extractWorkingSessionHandle({}, { headers: { 'x-orbit-working-session': 'ows_h' } }), 'ows_h');
  assert.equal(extractWorkingSessionHandle({}, {}), '');
});

test('#8199 calls without a handle never consult persisted bindings or provision', async () => {
  const args = { project: 'orbit', command: 'npm run perf:journeys' };
  const registry = new Proxy({}, { get() { throw new Error('ordinary calls must not consult the session registry'); } });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await resolveMcpWorkingSessionForCall({ toolName: 'orbit_exec_shell', args, projects, registry });
    assert.equal(result.refusal, null);
    assert.equal(result.session, null);
    assert.equal(result.args, args);
  }
});
