import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  WORKING_SESSION_OWNER_MARKER,
  WORKING_SESSION_REFUSALS,
  createMcpWorkingSessionRegistry,
  isWellFormedWorkingSessionHandle,
  mcpWorkingSessionBindingKey,
  mcpWorkingSessionCallerKey,
} from '../src/mcp-working-session.js';
import { resolveMcpWorkingSessionForCall } from '../src/mcp-session-worktree-provisioning.js';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-working-session-'));
  test.after?.(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  return dir;
}

/**
 * Fake workspace provisioning that writes the same owner marker the real
 * session-worktree layer writes, so ownership verification exercises the real
 * agreement check between registration and filesystem.
 */
function makeHarness(rootDir, { projectRoots = {} } = {}) {
  const provisioned = [];
  const registry = createMcpWorkingSessionRegistry({ storePath: join(rootDir, 'store', 'sessions.json') });
  const provision = ({ workspaceId, projectSlug }) => {
    const worktreePath = join(rootDir, 'workspaces', workspaceId);
    const branch = `session/external-agent/${workspaceId}`;
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, WORKING_SESSION_OWNER_MARKER), JSON.stringify({
      kind: 'external-agent', sessionId: workspaceId, branch,
    }), 'utf8');
    provisioned.push({ workspaceId, projectSlug, worktreePath });
    return { worktreePath, branch, canonicalRef: 'refs/heads/master', baselineCommit: 'a'.repeat(40), dependenciesLinked: true };
  };
  const start = (callerKey, projectSlug, taskScope) => registry.start({
    callerKey,
    taskScope,
    projectSlug,
    projectRoot: projectRoots[projectSlug] || join(rootDir, 'projects', projectSlug),
    node: { nodeId: 'node-a', nodeLabel: 'Node A', platform: process.platform },
    provision,
  });
  return { registry, provision, provisioned, start, storePath: join(rootDir, 'store', 'sessions.json') };
}

test('#7179a a started session issues an opaque unguessable handle that the store never keeps in plaintext', async () => {
  const dir = scratch();
  const { registry, start, storePath } = makeHarness(dir);

  const started = await start('token:alpha', 'orbit', 'issue-482');
  assert.equal(started.ok, true);
  assert.ok(isWellFormedWorkingSessionHandle(started.handle), 'handle must match the Orbit-issued shape');
  assert.match(started.handle, /^ows_/);
  // 32 random bytes of entropy; nothing in it is derived from caller, project,
  // task, path, or time.
  assert.equal(started.handle.length, 47);
  assert.equal(started.handle.includes('orbit'), false);
  assert.equal(started.handle.includes('issue-482'), false);

  const persisted = readFileSync(storePath, 'utf8');
  assert.equal(persisted.includes(started.handle), false, 'the store must hold only a digest, never the handle');
  assert.match(persisted, /"handleHashes"/);

  const attached = registry.attach({ handle: started.handle, callerKey: 'token:alpha', projectSlug: 'orbit' });
  assert.equal(attached.ok, true);
  assert.equal(attached.record.taskScope, 'issue-482');
});

test('#8351 operator preview detects changed record/node/path and cleanup failure preserves original ownership', async () => {
  const dir = scratch();
  const {registry,start,storePath} = makeHarness(dir);
  const started = await start('token:lost-legacy','orbit','operator-recovery');
  const other = await start('token:lost-legacy','orbit','unrelated');
  const selection = {workspaceId:started.record.workspaceId,projectSlug:'orbit',nodeId:'node-a',inspect:async ({record})=>({ok:true,snapshot:{path:record.worktreePath,head:'a'.repeat(40)}})};
  const before = readFileSync(storePath,'utf8');
  const preview = await registry.previewEndForOperator(selection);
  assert.equal(preview.ok,true);
  assert.equal(readFileSync(storePath,'utf8'),before);
  const apply = end => registry.endForOperator({...selection,expectedPreview:preview.expected_preview,operatorKey:'token:operator',end});
  for (const [key,value] of [['nodeId','node-b'],['worktreePath',join(dir,'wrong')],['branch','wrong-branch']]) {
    const original = started.record[key];
    started.record[key]=value;
    const result = await apply(async ({validateBeforeCleanup})=>validateBeforeCleanup());
    assert.equal(result.ok,false,key);
    assert.equal(started.record.state,'active');
    started.record[key]=original;
  }
  const failed = await apply(async ({validateBeforeCleanup})=>{
    assert.equal((await validateBeforeCleanup()).ok,true);
    return {ok:false,retained:true,reason:'preservation-failed'};
  });
  assert.equal(failed.ok,false);
  assert.equal(started.record.state,'active');
  const ended = await apply(async ({validateBeforeCleanup,onCleanupSuccess})=>{
    assert.equal((await validateBeforeCleanup()).ok,true);
    const result={ok:true,removed:true}; await onCleanupSuccess(result); return result;
  });
  assert.equal(ended.ok,true);
  assert.equal(started.record.callerKey,'token:lost-legacy');
  assert.equal(other.record.state,'active');
  assert.equal(registry.attach({handle:started.handle,callerKey:'token:operator'}).code,'working_session_caller_mismatch');
});

test('#7675 automatic bindings survive transport churn but remain caller, project, and node scoped', async () => {
  const dir = scratch();
  const { registry, start } = makeHarness(dir);
  const started = await start('token:alpha', 'orbit', 'bound-conversation');
  const bindingKey = mcpWorkingSessionBindingKey({
    conversationId: 'conversation-a', callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a', taskKey: 'task-a', authenticated: true,
  });
  assert.equal(registry.bind({ bindingKey, record: started.record }), true);
  assert.equal(registry.resolveBound({ bindingKey, callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a' }).record.id, started.record.id);

  const reconnectedKey = mcpWorkingSessionBindingKey({
    conversationId: 'conversation-b', callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a', taskKey: 'task-a', authenticated: true,
  });
  assert.equal(reconnectedKey, bindingKey, 'transport identity must not partition an authenticated principal binding');
  assert.equal(registry.resolveBound({ bindingKey: reconnectedKey, callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a' }).record.id, started.record.id);

  for (const mismatch of [
    { conversationId: 'conversation-a', callerKey: 'token:beta', projectSlug: 'orbit', nodeId: 'node-a', taskKey: 'task-a' },
    { conversationId: 'conversation-a', callerKey: 'token:alpha', projectSlug: 'other', nodeId: 'node-a', taskKey: 'task-a' },
    { conversationId: 'conversation-a', callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-b', taskKey: 'task-a' },
    { conversationId: 'conversation-a', callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a', taskKey: 'task-b' },
  ]) {
    const otherKey = mcpWorkingSessionBindingKey({ ...mismatch, authenticated: true });
    assert.equal(registry.resolveBound({ bindingKey: otherKey, ...mismatch }), null);
  }

  assert.equal(registry.attach({ handle: started.handle, callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-b' }).code, WORKING_SESSION_REFUSALS.NODE_MISMATCH);
  const ended = await registry.end({
    handle: started.handle,
    callerKey: 'token:alpha',
    nodeId: 'node-a',
    end: async () => ({ ok: true }),
  });
  assert.equal(ended.ok, true);
  assert.equal(registry.resolveBound({ bindingKey, callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a' }), null);
});

test('#7683 an automatically provisioned task binding survives an Orbit registry restart', async () => {
  const dir = scratch();
  const { registry, provision, storePath } = makeHarness(dir);
  const bindingKey = mcpWorkingSessionBindingKey({
    callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a', taskKey: 'durable-task', authenticated: true,
  });
  const ensured = await registry.ensureBound({
    bindingKey,
    callerKey: 'token:alpha',
    taskScope: 'mcp-task:durable-task',
    projectSlug: 'orbit',
    projectRoot: join(dir, 'projects', 'orbit'),
    node: { nodeId: 'node-a', nodeLabel: 'Node A', platform: process.platform },
    provision,
  });
  assert.equal(ensured.ok, true);

  const restarted = createMcpWorkingSessionRegistry({ storePath });
  const rebound = restarted.resolveBound({
    bindingKey, callerKey: 'token:alpha', projectSlug: 'orbit', nodeId: 'node-a',
  });
  assert.equal(rebound.ok, true);
  assert.equal(rebound.record.id, ensured.record.id);
  assert.equal(rebound.record.dependenciesLinked, true);
});

test('#7675 a guarded tool with an invalid public schema fails with a contract-specific error', async () => {
  const dir = scratch();
  const { registry } = makeHarness(dir);
  const result = await resolveMcpWorkingSessionForCall({
    toolName: 'orbit_write_file',
    args: { project: 'orbit', working_session: 'ows_invalid', path: join(dir, 'projects', 'orbit', 'src', 'x.js') },
    effectiveProjectSlug: 'orbit',
    projects: { orbit: { path: join(dir, 'projects', 'orbit') } },
    callerKey: 'token:alpha',
    registry,
    nodeId: 'node-a',
    publicContractValid: false,
  });
  assert.equal(result.refusal.code, WORKING_SESSION_REFUSALS.PUBLIC_CONTRACT_INVALID);
  assert.equal(result.refusal.tool, 'orbit_write_file');
});

test('#7179a independent tasks, projects, and callers stay isolated', async () => {
  const dir = scratch();
  const { start, provisioned, registry } = makeHarness(dir);

  const taskA = await start('token:alpha', 'orbit', 'issue-482');
  const taskB = await start('token:alpha', 'orbit', 'issue-901');
  assert.notEqual(taskA.record.workspaceId, taskB.record.workspaceId);
  assert.notEqual(taskA.record.worktreePath, taskB.record.worktreePath);
  assert.equal(provisioned.length, 2, 'two tasks for one caller and project are two worktrees');

  const otherProject = await start('token:alpha', 'lanternwake', 'issue-482');
  assert.notEqual(otherProject.record.worktreePath, taskA.record.worktreePath);
  assert.equal(provisioned.length, 3, 'the same task label in another project is another worktree');

  // Identical task label, different caller: no cross-attachment in either
  // direction, and the refusal discloses nothing about the other session.
  const otherCaller = await start('token:beta', 'orbit', 'issue-482');
  assert.notEqual(otherCaller.record.worktreePath, taskA.record.worktreePath);

  const crossed = registry.attach({ handle: taskA.handle, callerKey: 'token:beta', projectSlug: 'orbit' });
  assert.equal(crossed.ok, false);
  assert.equal(crossed.code, WORKING_SESSION_REFUSALS.FOREIGN);
  assert.equal(crossed.record, undefined, 'a foreign refusal must not hand back the record');
  assert.equal(crossed.message.includes(taskA.record.worktreePath), false);
  assert.equal(crossed.message.includes('issue-482'), false);

  const crossedBack = registry.attach({ handle: otherCaller.handle, callerKey: 'token:alpha' });
  assert.equal(crossedBack.ok, false);
  assert.equal(crossedBack.code, WORKING_SESSION_REFUSALS.FOREIGN);
});

test('#7179a same-label starts stay independent, including concurrent starts, and only handles resume', async () => {
  const dir = scratch();
  const { start, provisioned, registry } = makeHarness(dir);

  const first = await start('token:alpha', 'orbit', 'issue-482');
  const second = await start('token:alpha', 'orbit', 'issue-482');
  assert.equal(second.reused, false);
  assert.notEqual(second.record.workspaceId, first.record.workspaceId);
  assert.equal(provisioned.length, 2, 'a repeated label must not attach to an existing workspace');
  assert.notEqual(second.handle, first.handle);
  assert.equal(registry.attach({ handle: first.handle, callerKey: 'token:alpha' }).ok, true, 'the earlier handle stays valid');

  const concurrent = await Promise.all(Array.from({ length: 8 }, () => start('token:alpha', 'orbit', 'issue-777')));
  const workspaces = new Set(concurrent.map(result => result.record.workspaceId));
  assert.equal(workspaces.size, 8, 'concurrent same-label starts each own a workspace');
  assert.equal(provisioned.length, 10);
  for (const session of [first, second, ...concurrent]) {
    assert.equal(session.reused, false);
    const attached = registry.attach({ handle: session.handle, callerKey: 'token:alpha' });
    assert.equal(attached.ok, true);
    assert.equal(attached.record.workspaceId, session.record.workspaceId);
    assert.equal(session.record.handleHashes.length, 1, 'another start must not mint a handle for this session');
  }
  assert.equal(provisioned.length, 10, 'resuming by handle provisions nothing');

  // Omitting the task never re-enters anything by inference.
  const anonymousA = await start('token:alpha', 'orbit', undefined);
  const anonymousB = await start('token:alpha', 'orbit', undefined);
  assert.notEqual(anonymousA.record.workspaceId, anonymousB.record.workspaceId);
});

test('#7179a a valid handle resumes after an Orbit restart', async () => {
  const dir = scratch();
  const { start, storePath } = makeHarness(dir);
  const started = await start('token:alpha', 'orbit', 'issue-482');

  // A fresh registry over the same store is exactly what a restarted Orbit has:
  // no in-memory state, only the persisted registration.
  const afterRestart = createMcpWorkingSessionRegistry({ storePath });
  const attached = afterRestart.attach({ handle: started.handle, callerKey: 'token:alpha', projectSlug: 'orbit' });
  assert.equal(attached.ok, true);
  assert.equal(attached.record.worktreePath, started.record.worktreePath);
  assert.equal(afterRestart.isWorkspaceClaimed('external-agent', started.record.workspaceId), true);

  // And a caller who did not own it still cannot take it after a restart.
  const foreign = afterRestart.attach({ handle: started.handle, callerKey: 'token:beta' });
  assert.equal(foreign.code, WORKING_SESSION_REFUSALS.FOREIGN);
});

test('#7179a malformed, unknown, ended and project-mismatched handles are refused without starting anything', async () => {
  const dir = scratch();
  const { registry, start, provisioned } = makeHarness(dir);
  const started = await start('token:alpha', 'orbit', 'issue-482');
  const provisionsBefore = provisioned.length;

  for (const [handle, code] of [
    ['', WORKING_SESSION_REFUSALS.MALFORMED],
    ['not-a-handle', WORKING_SESSION_REFUSALS.MALFORMED],
    ['ows_short', WORKING_SESSION_REFUSALS.MALFORMED],
    [`ows_${'A'.repeat(43)}`, WORKING_SESSION_REFUSALS.UNKNOWN],
  ]) {
    const refusal = registry.attach({ handle, callerKey: 'token:alpha', projectSlug: 'orbit' });
    assert.equal(refusal.ok, false);
    assert.equal(refusal.code, code, `handle ${JSON.stringify(handle)} must refuse with ${code}`);
    assert.match(refusal.message, /orbit_start_worktree_session/, 'a refusal must say what to do next');
  }

  const wrongProject = registry.attach({ handle: started.handle, callerKey: 'token:alpha', projectSlug: 'lanternwake' });
  assert.equal(wrongProject.code, WORKING_SESSION_REFUSALS.PROJECT_MISMATCH);

  const ended = await registry.end({
    handle: started.handle,
    callerKey: 'token:alpha',
    end: () => ({ ok: true, removed: true }),
  });
  assert.equal(ended.ok, true);
  const afterEnd = registry.attach({ handle: started.handle, callerKey: 'token:alpha' });
  assert.equal(afterEnd.code, WORKING_SESSION_REFUSALS.ENDED);

  assert.equal(provisioned.length, provisionsBefore, 'no refusal path provisioned a replacement worktree');
});

test('#7179a a missing worktree and a stale registration are distinguished truthfully', async () => {
  const dir = scratch();
  const { registry, start } = makeHarness(dir);

  const missing = await start('token:alpha', 'orbit', 'workspace-deleted');
  rmSync(missing.record.worktreePath, { recursive: true, force: true });
  const missingVerdict = registry.attach({ handle: missing.handle, callerKey: 'token:alpha' });
  assert.equal(missingVerdict.code, WORKING_SESSION_REFUSALS.WORKTREE_MISSING);
  assert.match(missingVerdict.message, /orbit_end_worktree_session/);
  assert.equal(/reassign|replace it/.test(missingVerdict.message), true);

  const stale = await start('token:alpha', 'orbit', 'marker-rewritten');
  writeFileSync(join(stale.record.worktreePath, WORKING_SESSION_OWNER_MARKER), JSON.stringify({
    kind: 'external-agent', sessionId: 'ws-someone-else', branch: 'session/external-agent/ws-someone-else',
  }), 'utf8');
  const staleVerdict = registry.attach({ handle: stale.handle, callerKey: 'token:alpha' });
  assert.equal(staleVerdict.code, WORKING_SESSION_REFUSALS.STALE_REGISTRATION);
  assert.match(staleVerdict.message, /will not reassign ownership/);

  // A fresh start is independent; it must not repair or reassign the stale workspace.
  const restart = await start('token:alpha', 'orbit', 'marker-rewritten');
  assert.equal(restart.ok, true);
  assert.notEqual(restart.record.worktreePath, stale.record.worktreePath);
  assert.equal(registry.attach({ handle: stale.handle, callerKey: 'token:alpha' }).code, WORKING_SESSION_REFUSALS.STALE_REGISTRATION);
});

test('#7179a ending one session leaves the caller\'s other sessions untouched and preserves retained work', async () => {
  const dir = scratch();
  const { registry, start } = makeHarness(dir);
  const keep = await start('token:alpha', 'orbit', 'keep-me');
  const close = await start('token:alpha', 'orbit', 'close-me');

  const closed = [];
  const ended = await registry.end({
    handle: close.handle,
    callerKey: 'token:alpha',
    end: ({ record }) => { closed.push(record.workspaceId); return { ok: true, removed: true }; },
  });
  assert.equal(ended.ok, true);
  assert.deepEqual(closed, [close.record.workspaceId], 'exactly one workspace was closed');
  assert.equal(registry.attach({ handle: keep.handle, callerKey: 'token:alpha' }).ok, true);

  // A retained worktree (unintegrated work that could not be parked) must keep
  // its registration so the handle still reaches it.
  const retained = await start('token:alpha', 'orbit', 'retained');
  const retainedEnd = await registry.end({
    handle: retained.handle,
    callerKey: 'token:alpha',
    end: () => ({ ok: false, removed: false, retained: true, reason: 'parking-failed' }),
  });
  assert.equal(retainedEnd.result.retained, true);
  assert.equal(retainedEnd.record.state, 'active', 'a retained workspace keeps a usable handle');
  assert.equal(registry.attach({ handle: retained.handle, callerKey: 'token:alpha' }).ok, true);

  const foreignEnd = await registry.end({
    handle: keep.handle,
    callerKey: 'token:beta',
    end: () => { throw new Error('a foreign caller must never reach the cleanup path'); },
  });
  assert.equal(foreignEnd.ok, false);
  assert.equal(foreignEnd.code, WORKING_SESSION_REFUSALS.FOREIGN);
});

test('#7179a caller identity comes from authentication, never from connection heuristics', () => {
  assert.equal(
    mcpWorkingSessionCallerKey({ authorization: { authority: 'operator' }, authenticatedTokenId: 'tok-1', isSocketLocal: false }),
    'token:tok-1',
  );
  // Two different tokens are two callers even on the same machine, project and agent.
  assert.notEqual(
    mcpWorkingSessionCallerKey({ authorization: { authority: 'project-agent', requestedProject: 'orbit' }, authenticatedTokenId: 'tok-1' }),
    mcpWorkingSessionCallerKey({ authorization: { authority: 'project-agent', requestedProject: 'orbit' }, authenticatedTokenId: 'tok-2' }),
  );
  assert.equal(mcpWorkingSessionCallerKey({ authorization: { authority: 'operator', accountId: 'acct-9' } }), 'account:acct-9');
  assert.equal(mcpWorkingSessionCallerKey({ authorization: { authority: 'loopback-anonymous' }, isSocketLocal: true }), 'loopback:anonymous');
  assert.equal(
    mcpWorkingSessionCallerKey({ authorization: { authority: 'self-referential-read-only' } }),
    'cooperative:self-referential',
  );
  // Identity never varies with the transport session, agent name, or cwd.
  const stable = { authorization: { authority: 'operator' }, authenticatedTokenId: 'tok-1' };
  assert.equal(
    mcpWorkingSessionCallerKey({ ...stable, mcpSessionId: 'transport-1', cwd: '/a' }),
    mcpWorkingSessionCallerKey({ ...stable, mcpSessionId: 'transport-2', cwd: '/b' }),
  );
});
