// #7838 — "Run in:" node re-routing for queued prompts.
//
// Both halves of the handoff run in this one process against one temporary
// queue database: the originating node's coordinator sends through the real
// relay-client framing (captured by the relay test hook), the frame is handed
// to the real prompt:incoming handler as the relay would deliver it, and the
// receiving node's ack is fed back to the coordinator.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = join(repoRoot, '.orbit', 'tmp', `relay-move-7838-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const identityProjectRoot = join(testRoot, 'identity-project');
const project = `move-${randomUUID().slice(0, 8)}`;
const fifoProject = `${project}-fifo`;
const identityReceiverProject = `${project}-receiver`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { nodeName: 'RelayMoveTestNode' },
  projects: {
    [project]: {
      path: projectRoot,
      display_name: 'Move Test',
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: true },
    },
    [fifoProject]: {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: true },
    },
    [identityReceiverProject]: {
      path: identityProjectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: true },
    },
  },
}, null, 2));
mkdirSync(identityProjectRoot, { recursive: true });
execFileSync('git', ['init'], { cwd: identityProjectRoot, stdio: 'ignore' });
execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Org/Repo.git'], { cwd: identityProjectRoot, stdio: 'ignore' });
process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
await queue.initQueue();
const relay = await import('../src/relay-client.js');
const {
  createRelayPromptMoveCoordinator,
  relayMoveTargets,
  describeRemoteGitStatus,
  buildMovedPromptFinalCompletion,
  isRelayMovedPromptRow,
} = await import('../src/relay-prompt-move.js');
const { normalizeImportGitRemote } = await import('../src/import-existing-clone.js');
const { resolveDispatchApproval } = await import('../src/dispatch-approval-authority.js');
const { authorizeRelayMoveFrame } = await import('../src/relay-move-approval.js');

function enqueueAuthenticatedMove(project, content, metadata, options) {
  const id = options.relayPromptId;
  const meta = { ...metadata, relayPromptId: id, sourceNodeId: 'origin-node-id' };
  const relayMoveCapability = authorizeRelayMoveFrame({ id, project, content, metadata: meta, sourceNodeId: 'origin-node-id' }, [{ nodeId: 'origin-node-id' }]);
  return queue.enqueueRelayMovedPrompt(project, content, meta, { ...options, relayMoveCapability });
}

let nextNumber = 783800;
function promptContent(number, title = 'Move me') {
  return [`[Orbit] Prompt #${number} — ${title}`, 'complexity: low', '', 'Do the bounded task.'].join('\n');
}

function originRow(status = 'pending_approval', slug = project) {
  const number = String(nextNumber++);
  const id = Number(queue.enqueue(slug, promptContent(number), { source: 'test' }, status));
  queue.getDb().prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(number, id);
  return { id, number };
}

function metaOf(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object') return raw;
  return JSON.parse(raw || '{}');
}

// Relay framing: every frame the relay client would put on the socket.
const sent = [];
relay.__setPromptNumberBlockRelayTestHooks({ send: (frame) => { sent.push(frame); return true; } });
await relay.__handleRelayPromptMessageForTests({ type: 'nodes:update', nodes: [{ nodeId: 'origin-node-id' }] });

/** Deliver a captured prompt:send to the receiving handler the way the relay does. */
async function deliverAsIncoming(frame) {
  await relay.__handleRelayPromptMessageForTests({
    type: 'prompt:incoming',
    id: frame.id,
    project: frame.project,
    content: frame.content,
    sourceNode: 'OriginNode',
    sourceNodeId: 'origin-node-id',
    metadata: frame.metadata,
  });
  const ack = sent.filter(f => f.type === 'prompt:ack' && f.messageId === frame.id).at(-1) || null;
  assert.equal(ack?.target, 'origin-node-id', 'ack returns to the relay-stamped source node id');
  return ack;
}

function makeCoordinator(overrides = {}) {
  const events = [];
  const coordinator = createRelayPromptMoveCoordinator({
    getRow: (id) => queue.getById(id),
    reserve: queue.reservePromptForRelayMove,
    settleAck: queue.settleRelayMoveAck,
    acceptLate: queue.acceptLateRelayMove,
    updateProgress: queue.updateRelayMoveProgress,
    findByRelayPromptId: queue.findRelayMovedPrompt,
    sendPrompt: (targetNodeId, proj, content, options) => relay.sendPromptToNode(targetNodeId, proj, content, { ...options, targetNodeId }),
    broadcast: (event) => events.push(event),
    localNodeLabel: () => 'OriginNode',
    localNodeId: () => 'origin-node-id',
    ...overrides,
  });
  return { coordinator, events };
}

test('#7838 only other online nodes that have the project are eligible; the current node is never listed', () => {
  const targets = relayMoveTargets({
    project,
    localNodeId: 'node-pc',
    nodes: [
      { nodeId: 'node-pc', nodeLabel: 'Chris-PC', online: true, projects: [{ slug: project }] },
      { nodeId: 'local', nodeLabel: 'This machine', isLocal: true, projects: [{ slug: project }] },
      { nodeId: 'node-mac', nodeLabel: 'Mac-mini', platform: 'darwin', online: true, projects: [{ slug: project }] },
      { nodeId: 'node-laptop', nodeLabel: 'Laptop', online: false, projects: [{ slug: project }] },
      { nodeId: 'node-linux', nodeLabel: 'Linux box', online: true, projects: [{ slug: 'something-else' }] },
    ],
  });
  assert.deepEqual(targets.map(t => t.nodeId), ['node-mac', 'node-laptop', 'node-linux']);
  assert.deepEqual(targets.filter(t => t.eligible).map(t => t.nodeLabel), ['Mac-mini']);
  assert.equal(targets.find(t => t.nodeId === 'node-laptop').reason, 'Offline');
  assert.equal(targets.find(t => t.nodeId === 'node-linux').reason, `No ${project} on this node`);
  // Mac → PC direction: the same rule from the other node's point of view.
  const fromMac = relayMoveTargets({
    project,
    localNodeId: 'node-mac',
    nodes: [
      { nodeId: 'node-mac', nodeLabel: 'Mac-mini', online: true, projects: [project] },
      { nodeId: 'node-pc', nodeLabel: 'Chris-PC', online: true, projects: [project] },
    ],
  });
  assert.deepEqual(fromMac.map(t => [t.nodeLabel, t.eligible]), [['Chris-PC', true]]);
});

test('#7861 repository identity selects the receiver-local slug while preserving the primary numbering slug', () => {
  const primarySlug = 'studioanchor-people';
  const receiverSlug = 'studioanchor-people-v2';
  const remoteForms = [
    'git@github.com:Org/Repo.git',
    'https://github.com/org/repo',
    'https://user:tok@github.com/org/repo.git',
  ];
  assert.equal(new Set(remoteForms.map(normalizeImportGitRemote)).size, 1);
  assert.notEqual(normalizeImportGitRemote('https://github.com/org/other-repo.git'), normalizeImportGitRemote(remoteForms[0]));

  const targets = relayMoveTargets({
    project: primarySlug,
    projectRemote: remoteForms[0],
    nodes: [{ nodeId: 'mac', nodeLabel: 'Mac-mini', online: true, projects: [{ slug: receiverSlug, remote: remoteForms[1] }] }],
  });
  assert.deepEqual(targets.map(target => [target.eligible, target.nodeLabel, target.targetProject]), [[true, `Mac-mini — as ${receiverSlug}`, receiverSlug]]);

  const ambiguous = relayMoveTargets({
    project: primarySlug,
    projectRemote: remoteForms[0],
    nodes: [{ nodeId: 'mac', nodeLabel: 'Mac-mini', online: true, projects: [{ slug: receiverSlug, remote: remoteForms[1] }, { slug: 'people-copy', remote: remoteForms[2] }] }],
  })[0];
  assert.equal(ambiguous.eligible, false);
  assert.equal(ambiguous.reason, `ambiguous: matches ${receiverSlug}, people-copy`);

  const oldPeer = relayMoveTargets({
    project: primarySlug,
    projectRemote: remoteForms[0],
    nodes: [{ nodeId: 'mac', nodeLabel: 'Mac-mini', online: true, projects: [{ slug: receiverSlug }] }],
  })[0];
  assert.equal(oldPeer.eligible, false);
  assert.match(oldPeer.reason, /Mac-mini runs an older Orbit — update it to move across different project names/);

  const slugFallback = relayMoveTargets({
    project: primarySlug,
    nodes: [{ nodeId: 'mac', nodeLabel: 'Mac-mini', online: true, projects: [{ slug: primarySlug }] }],
  })[0];
  assert.equal(slugFallback.eligible, true, 'two remotes absent means exact-slug compatibility remains available');
});

test('#7861 a moved row uses its primary slug for numbering while its local receiver slug stays runnable', () => {
  const primarySlug = 'studioanchor-people';
  const receiverSlug = identityReceiverProject;
  const number = String(nextNumber++);
  const moved = enqueueAuthenticatedMove(receiverSlug, promptContent(number, 'Repository identity'), {
    relay: true,
    sourceNode: 'PC',
    relayPromptId: `identity-${randomUUID()}`,
    relayMove: { promptNumber: number, numberingProject: primarySlug },
    numberingProject: primarySlug,
  }, { promptNumber: number, relayPromptId: `identity-${randomUUID()}`, sourceNodeLabel: 'PC', numberingProject: primarySlug });
  const row = queue.getById(moved.id);
  assert.equal(row.project, receiverSlug, 'execution stays under the receiver-local slug');
  assert.equal(queue.numberingProjectForRow(row), primarySlug, 'numbering and completion identity stays primary');
  assert.equal(metaOf(row).promptNumberAllocation, 'relay-move-carried', 'the receiver did not allocate a number');
  const local = originRow('pending_approval');
  assert.equal(queue.numberingProjectForRow(queue.getById(local.id)), project, 'non-moved rows retain their normal project identity');
});

test('#7861 receiver resolves by remote before slug and queues under its local slug', async () => {
  const number = String(nextNumber++);
  const frameId = `identity-receive-${randomUUID()}`;
  await relay.__handleRelayPromptMessageForTests({
    type: 'prompt:incoming', id: frameId, project: 'studioanchor-people', content: promptContent(number, 'Remote receiver'), sourceNode: 'PC', sourceNodeId: 'origin-node-id',
    metadata: { relayMove: {
      promptNumber: number,
      numberingProject: 'studioanchor-people',
      projectRemote: 'https://github.com/org/repo',
      approved: true,
      approvedBy: 'operator',
      originNodeLabel: 'PC',
    } },
  });
  const ack = sent.find(frame => frame.type === 'prompt:ack' && frame.messageId === frameId);
  assert.equal(ack.status, 'queued', ack.error);
  const received = queue.getById(ack.queueRowId);
  assert.equal(received.project, identityReceiverProject);
  assert.equal(metaOf(received).sourceNodeId, 'origin-node-id');
  assert.equal(queue.numberingProjectForRow(received), 'studioanchor-people');
  assert.equal(received.prompt_number, number);
});

test('#7861 completion registration uses the primary numbering slug for a moved receiver row', async () => {
  const number = String(nextNumber++);
  const moved = enqueueAuthenticatedMove(identityReceiverProject, promptContent(number, 'Completion identity'), {
    relay: true,
    sourceNode: 'PC',
    relayPromptId: `completion-${randomUUID()}`,
    relayMove: { promptNumber: number, numberingProject: 'studioanchor-people' },
    numberingProject: 'studioanchor-people',
  }, { promptNumber: number, relayPromptId: `completion-${randomUUID()}`, sourceNodeLabel: 'PC', numberingProject: 'studioanchor-people' });
  const proposed = await queue.registerCompletionRecord({
    project: identityReceiverProject,
    projectPath: identityProjectRoot,
    projectConfig: { path: identityProjectRoot },
    promptLabel: number,
    status: 'partial',
    summary: 'Primary identity regression guard',
    queueRowId: moved.id,
    featureOverride: true,
    apply: false,
  });
  assert.equal(proposed.proposal.project, 'studioanchor-people');
  assert.equal(proposed.proposal.queue_row_id, moved.id);
  queue.getDb().prepare(`UPDATE prompts SET status = 'finalizing' WHERE id = ?`).run(moved.id);
  const settlement = queue.settleVerifiedPublishedCompletion({
    queueRowId: moved.id,
    project: 'studioanchor-people',
    promptLabel: number,
    commitHash: 'abcdef0123456789',
    status: 'shipped',
    resolvedState: 'SHIPPED',
    publishEvidence: { state: 'SHIPPED' },
  });
  assert.notEqual(settlement.reason, 'project-mismatch', 'settlement uses the numbering identity, not the receiver-local slug');
});

test('#7838 a move keeps the prompt number, carries approval, and the original row can never run here', async () => {
  const origin = originRow('pending_approval');
  const effortOverride = { effort: 'ultra', ultracode: false, setBy: 'operator', setAt: 'fixture' };
  queue.mergeMetadata(origin.id, { effortOverride });
  const { coordinator } = makeCoordinator({
    sendPrompt: (targetNodeId, proj, content, options) => {
      const id = relay.sendPromptToNode(targetNodeId, proj, content, { ...options, targetNodeId });
      const frame = sent.filter(f => f.type === 'prompt:send' && f.id === id).at(-1);
      // The origin row is already reserved before the frame leaves this node.
      assert.equal(queue.getById(origin.id).status, 'moved');
      assert.equal(frame.target, 'node-mac', 'send uses the stable target node id');
      assert.equal(frame.metadata.relayMove.promptNumber, origin.number);
      assert.equal(frame.relayMove.promptNumber, origin.number, 'envelope is mirrored at the top level');
      assert.equal(frame.metadata.relayMove.approvalReceipt.eventType, 'auto_approved_by_policy');
      assert.deepEqual(frame.metadata.effortOverride, effortOverride);
      queueMicrotask(async () => {
        const ack = await deliverAsIncoming(frame);
        coordinator.handleRelayEvent('prompt:ack', { promptId: id, status: ack.status, error: ack.error, queueRowId: ack.queueRowId, moveAccepted: ack.moveAccepted, promptNumber: ack.promptNumber });
      });
      return id;
    },
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-mac', targetNodeLabel: 'Mac-mini' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.receiverConfirmedMove, true);

  const after = queue.getById(origin.id);
  assert.equal(after.status, 'moved', 'original row is kept and marked moved, not deleted');
  assert.equal(metaOf(after).relayMove.state, 'queued');
  assert.equal(metaOf(after).relayMove.targetNodeLabel, 'Mac-mini');
  assert.equal(after.prompt_number, origin.number, 'the original row keeps its number');

  const remote = queue.getById(result.remoteQueueRowId);
  assert.ok(remote, 'the receiving node queued a row');
  assert.deepEqual(metaOf(remote).effortOverride, effortOverride, '#8150 receiver preserves a stale override for spawn revalidation');
  assert.notEqual(remote.id, origin.id);
  assert.equal(remote.prompt_number, origin.number, 'the receiving node used the carried number');
  assert.equal(remote.authoritative_prompt_number, origin.number);
  assert.equal(remote.status, 'pending', 'approved and waiting in normal FIFO order');
  assert.equal(metaOf(remote).promptNumberAllocation, 'relay-move-carried');
  assert.equal(isRelayMovedPromptRow(remote), true);
  const approval = resolveDispatchApproval(remote, { db: queue.getDb() });
  assert.equal(approval.authority, 'policy_auto_approved', 'the receiver uses its own enabled policy authority');
  assert.equal(approval.receipt?.surface, 'policy_claim');

  const numbered = queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompts WHERE project = ? AND prompt_number = ?').get(project, origin.number).n;
  assert.equal(numbered, 2, 'one number, two rows: the moved original and the receiving copy');
  const otherNumbers = queue.getDb().prepare(`SELECT COUNT(*) AS n FROM prompts WHERE project = ? AND content LIKE ? AND prompt_number <> ?`).get(project, `%#${origin.number} —%`, origin.number).n;
  assert.equal(otherNumbers, 0, 'the prompt never ends up with a second number');

  // The original row cannot be claimed by local dispatch any more.
  const claim = queue.claimPromptForRunner(origin.id, { source: 'test-7838' });
  assert.equal(claim.ok, false);
  assert.equal(queue.getById(origin.id).status, 'moved');
});

test('#7838 local dispatch that wins the race makes the move refuse instead of running twice', () => {
  const origin = originRow('pending');
  queue.approvePrompt(origin.id, { actor: 'operator', surface: 'dashboard' });
  queue.getDb().prepare(`UPDATE prompts SET status = 'running' WHERE id = ?`).run(origin.id);
  const reserved = queue.reservePromptForRelayMove(origin.id, { relayPromptId: `race-${randomUUID()}`, targetNodeId: 'node-mac' });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.code, 'not_movable');
  assert.equal(queue.getById(origin.id).status, 'running');
});

test('#7838 a rejected move restores the exact previous status and shows the reason', async () => {
  const origin = originRow('pending_review');
  const { coordinator } = makeCoordinator({
    sendPrompt: (_target, _proj, _content, options) => {
      queueMicrotask(() => coordinator.handleRelayEvent('prompt:ack', { promptId: options.id, status: 'rejected', error: 'Project "x" not found on this node' }));
      return options.id;
    },
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-mac', targetNodeLabel: 'Mac-mini' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rejected');
  const row = queue.getById(origin.id);
  assert.equal(row.status, 'pending_review');
  assert.match(metaOf(row).relayMoveFailure.reason, /Mac-mini did not accept the prompt: Project "x" not found/);
  assert.equal(metaOf(row).relayMove, undefined);

  // Receiver side: a number already owned locally is refused, never renumbered.
  const holder = originRow('pending_approval');
  sent.length = 0;
  const frameId = `dup-${randomUUID()}`;
  await relay.__handleRelayPromptMessageForTests({
    type: 'prompt:incoming', id: frameId, project, content: promptContent(holder.number), sourceNode: 'OriginNode', sourceNodeId: 'origin-node-id',
    metadata: { relayMove: { promptNumber: holder.number, approved: true, approvedBy: 'operator', originNodeLabel: 'OriginNode' } },
  });
  const ack = sent.find(f => f.type === 'prompt:ack' && f.messageId === frameId);
  assert.equal(ack.status, 'rejected');
  assert.equal(ack.moveAccepted, false);
  assert.match(ack.error, /already in this node's queue/);
});

test('#7838 a send timeout restores the row; a late acceptance re-reserves it before it can start here', async () => {
  const origin = originRow('pending_approval');
  const timers = [];
  let promptId = null;
  const { coordinator } = makeCoordinator({
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    sendPrompt: (_target, _proj, _content, options) => {
      promptId = options.id;
      queueMicrotask(() => timers.shift()?.());
      return options.id;
    },
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-mac', targetNodeLabel: 'Mac-mini' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'timeout');
  assert.equal(queue.getById(origin.id).status, 'pending_approval');
  assert.match(metaOf(queue.getById(origin.id)).relayMoveFailure.reason, /did not answer/);

  coordinator.handleRelayEvent('prompt:ack', { promptId, status: 'queued', queueRowId: 999, moveAccepted: true });
  const after = queue.getById(origin.id);
  assert.equal(after.status, 'moved', 'the late acceptance wins while the row has not started here');
  assert.equal(metaOf(after).relayMove.acceptedLate, true);

  // Restart recovery: an orphaned 'sending' reservation is restored.
  const orphan = originRow('pending');
  queue.reservePromptForRelayMove(orphan.id, { relayPromptId: `orphan-${randomUUID()}`, targetNodeId: 'node-mac', targetNodeLabel: 'Mac-mini' });
  const { coordinator: fresh } = makeCoordinator({ now: () => Date.now() + 10 * 60_000 });
  assert.equal(fresh.recoverStaleReservations(queue.listSendingRelayMoveReservations()), 1);
  assert.equal(queue.getById(orphan.id).status, 'pending');
});

test('#7838 a moved prompt waits behind running prompts on the receiving node (FIFO, same parallel limit)', async () => {
  const serverSource = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  const incoming = serverSource.slice(serverSource.indexOf('onIncomingPrompt: (project, queueRowId, content, metadata = {}) => {'));
  const movedBranch = incoming.slice(0, incoming.indexOf('} else if (metadata && metadata.relay)'));
  assert.match(movedBranch, /metadata\.relayMove[\s\S]*spawnClaudeCode\(project, 'queue'\);/, 'moved prompts use the untargeted FIFO dispatch');
  assert.doesNotMatch(movedBranch, /spawnClaudeCode\(project, 'relay', queueRowId\)/);

  // Receiving-node queue: one older approved prompt waiting, three running.
  const db = queue.getDb();
  const older = originRow('pending', fifoProject);
  queue.approvePrompt(older.id, { actor: 'operator', surface: 'dashboard' });
  const running = [originRow('pending', fifoProject), originRow('pending', fifoProject), originRow('pending', fifoProject)];
  for (const r of running) db.prepare(`UPDATE prompts SET status = 'running' WHERE id = ?`).run(r.id);
  const moved = enqueueAuthenticatedMove(fifoProject, promptContent(String(nextNumber++), 'Moved in'), {
    relay: true, sourceNode: 'OriginNode', relayPromptId: `fifo-${randomUUID()}`, relayMove: { promptNumber: null },
  }, { promptNumber: String(nextNumber - 1), relayPromptId: `fifo-${randomUUID()}`, sourceNodeLabel: 'OriginNode' });
  assert.equal(moved.status, 'pending');

  const maxParallel = 3;
  const capacityAuthority = {
    hasCapacity: () => {
      const n = db.prepare(`SELECT COUNT(*) AS n FROM prompts WHERE project = ? AND status IN ('running', 'launching')`).get(fifoProject).n;
      return n >= maxParallel ? { allowed: false, reason: 'live-project-capacity' } : { allowed: true };
    },
  };
  assert.equal(queue.dequeue(fifoProject, { maxParallel, capacityAuthority, source: 'test-7838' }), null, 'at the parallel limit nothing starts');
  assert.equal(queue.getById(moved.id).status, 'pending', 'the moved prompt waits');

  db.prepare(`UPDATE prompts SET status = 'completed' WHERE id = ?`).run(running[0].id);
  const first = queue.dequeue(fifoProject, { maxParallel, capacityAuthority, source: 'test-7838' });
  assert.equal(first?.id, older.id, 'the prompt that was already waiting goes first');
  db.prepare(`UPDATE prompts SET status = 'completed' WHERE id IN (?, ?)`).run(running[1].id, first.id);
  const second = queue.dequeue(fifoProject, { maxParallel, capacityAuthority, source: 'test-7838' });
  assert.equal(second?.id, moved.id, 'then the moved prompt, through the normal claim');
});

test('#7838 behind / dirty copies warn before the move and nothing ever pulls, merges, or rebases', async () => {
  const calls = [];
  const git = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'fetch') return '';
    if (args[0] === 'rev-parse') return 'origin/main';
    if (args[0] === 'rev-list') return '0\t7';
    return '';
  };
  const info = { slug: project, exists: true, ...(await relay.gitAheadBehindForMove(git, ' M src/a.js\n?? b.txt')) };
  assert.equal(info.behind, 7);
  assert.equal(info.changedFiles, 2);
  assert.ok(calls.some(c => c.startsWith('fetch')), 'a fetch refreshes the count');
  assert.equal(calls.some(c => /^(pull|merge|rebase|reset|checkout)\b/.test(c)), false, `no working-tree mutation: ${calls.join(' | ')}`);
  const warn = describeRemoteGitStatus({ nodeLabel: 'Mac-mini', projectName: 'sivants-api', info });
  assert.equal(warn.requiresConfirmation, true);
  assert.equal(warn.level, 'warn');
  assert.match(warn.message, /^Mac-mini's copy of sivants-api is 7 commits behind the remote repository and has 2 uncommitted changes — run there anyway\?$/);

  const unknown = describeRemoteGitStatus({ nodeLabel: 'Mac-mini', projectName: 'sivants-api', failed: true, reason: 'timed out waiting for node' });
  assert.equal(unknown.requiresConfirmation, true, 'an unknown status still lets the operator continue');
  assert.match(unknown.message, /Couldn't check Mac-mini's copy of sivants-api \(timed out waiting for node\)/);

  const clean = describeRemoteGitStatus({ nodeLabel: 'Mac-mini', projectName: 'sivants-api', info: { exists: true, aheadBehindChecked: true, behind: 0, ahead: 0, changedFiles: 0, upstream: 'origin/main', fetchOk: true } });
  assert.equal(clean.requiresConfirmation, false);

  // Real repositories: the receiving clone is 2 behind; the check reports it and leaves HEAD alone.
  const base = join(testRoot, 'git');
  const noHooks = join(testRoot, 'no-hooks');
  mkdirSync(base, { recursive: true });
  mkdirSync(noHooks, { recursive: true });
  // Fixture repos must not inherit this checkout's hooks.
  const run = (cwd, ...args) => execFileSync('git', ['-c', `core.hooksPath=${noHooks}`, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run(base, 'init', '--bare', '-b', 'main', 'remote.git');
  run(base, 'clone', 'remote.git', 'receiver');
  run(base, 'clone', 'remote.git', 'other');
  const receiver = join(base, 'receiver');
  const other = join(base, 'other');
  for (const dir of [receiver, other]) {
    run(dir, 'config', 'user.email', 't@example.com');
    run(dir, 'config', 'user.name', 'T');
  }
  writeFileSync(join(receiver, 'a.txt'), 'a');
  run(receiver, 'add', '.');
  run(receiver, 'commit', '-m', 'base');
  run(receiver, 'push', 'origin', 'HEAD:main');
  run(receiver, 'branch', '--set-upstream-to=origin/main');
  run(other, 'pull', 'origin', 'main');
  for (const n of [1, 2]) {
    writeFileSync(join(other, `b${n}.txt`), String(n));
    run(other, 'add', '.');
    run(other, 'commit', '-m', `ahead ${n}`);
  }
  run(other, 'push', 'origin', 'HEAD:main');
  const headBefore = run(receiver, 'rev-parse', 'HEAD');
  const realGit = async (args) => { try { return run(receiver, ...args); } catch { return null; } };
  const real = await relay.gitAheadBehindForMove(realGit, '');
  assert.equal(real.fetchOk, true);
  assert.equal(real.behind, 2);
  assert.equal(run(receiver, 'rev-parse', 'HEAD'), headBefore, 'the receiving copy was not pulled');
});

test('#7838 remote output reaches the original row\'s CLI stream and the card tracks queued → running → completed', async () => {
  const origin = originRow('pending_approval');
  const { coordinator, events } = makeCoordinator({
    sendPrompt: (_target, _proj, _content, options) => {
      queueMicrotask(() => coordinator.handleRelayEvent('prompt:ack', { promptId: options.id, status: 'queued', queueRowId: 42, moveAccepted: true }));
      return options.id;
    },
    // #7942 — Shipped stays Shipped only when the reported commit is reachable
    // from the publication target. This fixture's commit is that case.
    commitReachableFromPublication: () => true,
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-mac', targetNodeLabel: 'Mac-mini' });
  assert.equal(result.ok, true);

  // The relay client delivers a remote chunk through its listener set.
  const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => coordinator.handleRelayEvent(kind, payload));
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:status', promptId: result.relayPromptId, status: 'running', nodeLabel: 'Mac-mini' });
  assert.equal(metaOf(queue.getById(origin.id)).relayMove.state, 'running', 'a receiver status frame advances the origin before output arrives');
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: result.relayPromptId, seq: 0, chunk: 'hello from the mac', nodeLabel: 'Mac-mini' });
  const out = events.find(e => e.type === 'relay:moved-output');
  assert.ok(out, 'an output event is broadcast for the CLI tab');
  assert.equal(out.queueRowId, origin.id, 'linked to the ORIGINAL queue row');
  assert.equal(out.project, project);
  assert.equal(out.promptNumber, origin.number);
  assert.equal(out.nodeLabel, 'Mac-mini');
  assert.equal(out.chunk, 'hello from the mac');
  assert.equal(metaOf(queue.getById(origin.id)).relayMove.state, 'running');

  // A duplicate (reconnect replay) chunk is discarded by the existing seq guard.
  const before = events.filter(e => e.type === 'relay:moved-output').length;
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: result.relayPromptId, seq: 0, chunk: 'hello from the mac', nodeLabel: 'Mac-mini' });
  assert.equal(events.filter(e => e.type === 'relay:moved-output').length, before);

  relay.__handleRelayPromptMessageForTests({ type: 'prompt:status', promptId: result.relayPromptId, status: 'finalizing', nodeLabel: 'Mac-mini' });
  assert.equal(metaOf(queue.getById(origin.id)).relayMove.state, 'finalizing');
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:complete', promptId: result.relayPromptId, exitCode: 0, seq: 0, nodeLabel: 'Mac-mini' });
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:complete', promptId: result.relayPromptId, final: true, status: 'completed', verdict: 'shipped', commit: 'abc1234def', branch: 'master', nodeLabel: 'Mac-mini' });
  const done = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(done.state, 'completed');
  assert.equal(done.commit, 'abc1234def');
  assert.equal(done.branch, 'master');
  unsubscribe();

  // Receiving node builds that final completion from its settled row.
  const remoteRow = {
    status: 'completed', verdict: 'shipped', commit_verified_hash: 'abc1234def', push_ref: 'master',
    metadata: JSON.stringify({ relay: true, sourceNode: 'OriginNode', relayPromptId: 'rp-1', relayMove: { promptNumber: '1' }, relayBranch: 'orbit/relay/rp-1-x' }),
  };
  const final = buildMovedPromptFinalCompletion(remoteRow, { nodeLabel: 'Mac-mini' });
  assert.deepEqual([final.type, final.final, final.verdict, final.commit, final.branch, final.relayBranch], ['prompt:complete', true, 'shipped', 'abc1234def', 'master', 'orbit/relay/rp-1-x']);
  assert.equal(final.target, 'OriginNode', 'legacy rows fall back to the source node label for routing');
  assert.equal(buildMovedPromptFinalCompletion({ ...remoteRow, metadata: '{"relay":true}' }), null);

  const serverSource = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  assert.match(serverSource, /publishToCliStream: \(slug, sessionId, event\)[\s\S]*_echoRelayPromptOutputFromCli\(sessionId, event\)/);
  assert.match(serverSource, /_sendRelayPromptStatus\(_relayMetaExit, 'finalizing'\)/);
  const spawnSource = readFileSync(join(repoRoot, 'src/spawn/spawn-claude-code.js'), 'utf8');
  assert.match(spawnSource, /sourceNodeId: rowMetadata\.sourceNodeId \|\| null/);
  assert.match(spawnSource, /relayPromptStatus\?\.\(rowMetadata, 'running'\)/);

  // Renderer: the event lands in this project's CLI tab, labelled with the node.
  const dashboard = readFileSync(join(repoRoot, 'src/dashboard.html'), 'utf8');
  const start = dashboard.indexOf('var _relayMovedOutputHeaders');
  const end = dashboard.indexOf("_sseRouter.on('relay:moved-output'", start);
  const writes = [];
  const context = vm.createContext({
    _pdCliTerminals: new Map([
      ['win-1', { _slug: project, _termOpened: true, _disposed: false }],
      ['win-2', { _slug: 'other-project', _termOpened: true, _disposed: false }],
    ]),
    _pdCliEntryVisible: () => true,
    _pdCliWrite: (entry, data) => writes.push([entry._slug, data]),
  });
  vm.runInContext(`${dashboard.slice(start, end)}; this.append = _pdCliAppendMovedPromptOutput;`, context);
  assert.equal(context.append({ project, queueRowId: origin.id, promptNumber: origin.number, nodeLabel: 'Mac-mini', chunk: 'line one\nline two' }), 1);
  assert.deepEqual(writes.map(w => w[0]), [project, project]);
  assert.match(writes[0][1], new RegExp(`#${origin.number} running on Mac-mini`));
  assert.equal(writes[1][1], 'line one\r\nline two\r\n');
});

test('#7977 a same-number shipped completion cannot settle a different transfer', async () => {
  const origin = originRow('pending_approval');
  const commit = '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac';
  const { coordinator, events } = makeCoordinator({
    sendPrompt: (_target, _proj, _content, options) => {
      queueMicrotask(() => coordinator.handleRelayEvent('prompt:ack', { promptId: options.id, status: 'queued', queueRowId: 12553, moveAccepted: true }));
      return options.id;
    },
    resolveCanonicalCompletion: async () => ({
      verdict: 'shipped', commit, branch: 'master', completedAt: '2026-09-30T15:08:10.047Z',
    }),
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-pc', targetNodeLabel: 'PC' });
  assert.equal(await coordinator.handleRelayEvent('sync:miss', { promptId: result.relayPromptId, reason: 'buffer_expired' }), true);
  const settled = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(settled.state, 'partial');
  assert.equal(settled.verdict, 'evidence_incomplete');
  assert.equal(settled.commit, undefined);
  assert.equal(settled.reconciliationSource, 'relay-sync-miss');
  assert.ok(events.some(event => event.type === 'relay:move' && event.reconciled === true));
});

test('#6996 relay sync misses reach server-side prompt-event subscribers', () => {
  const observed = [];
  const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => observed.push([kind, payload]));
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:miss', promptId: 'expired-replay-6996', reason: 'buffer_expired' });
  unsubscribe();
  assert.deepEqual(observed, [['sync:miss', { promptId: 'expired-replay-6996', reason: 'buffer_expired' }]]);
});

test('#6996 an expired relay replay becomes reviewable instead of remaining a running zombie', async () => {
  const origin = originRow('pending_approval');
  const { coordinator } = makeCoordinator({
    sendPrompt: (_target, _proj, _content, options) => {
      queueMicrotask(() => coordinator.handleRelayEvent('prompt:ack', { promptId: options.id, status: 'queued', queueRowId: 99, moveAccepted: true }));
      return options.id;
    },
    resolveCanonicalCompletion: async () => null,
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'node-pc', targetNodeLabel: 'PC' });
  assert.equal(await coordinator.handleRelayEvent('sync:miss', { promptId: result.relayPromptId, reason: 'buffer_expired' }), true);
  const settled = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(settled.state, 'partial');
  assert.equal(settled.verdict, 'evidence_incomplete');
  assert.equal(settled.reconciliationSource, 'relay-sync-miss');
});

test('#7838 the "Run in:" popover lists eligible nodes as buttons and the rest as disabled rows with the reason', () => {
  const pipelineSource = readFileSync(join(repoRoot, 'src/modules/pipeline.js'), 'utf8');
  const start = pipelineSource.indexOf('// ── #7838 "Run in:" → Nodes');
  const end = pipelineSource.indexOf('window._rpSelectRunInTarget = async function', start);
  assert.ok(start > 0 && end > start, 'the Nodes block is present');
  assert.match(pipelineSource, /\$\{sessionRows\}\s*\n\s*\$\{_rpRunInNodeRowsHtml\(item, projectName\)\}/, 'Nodes section renders below Sandbox');
  const escHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const context = vm.createContext({ window: {}, esc: escHtml, escJsAttr: (v) => String(v).replace(/'/g, "\'") });
  vm.runInContext(`${pipelineSource.slice(start, end)}; this.rows = _rpRunInNodeRowsHtml; this.moveLine = _rpRelayMoveHtml; this.nodeBadgeModel = _rpNodeBadgeModel; this.targets = _rpMoveTargetsByRow;`, context);
  context.targets.set(7, {
    loading: false,
    relayConnected: true,
    targets: relayMoveTargets({
      project: 'sivants-api',
      localNodeId: 'node-pc',
      nodes: [
        { nodeId: 'node-mac', nodeLabel: 'Mac-mini', platform: 'darwin', online: true, projects: ['sivants-api'] },
        { nodeId: 'node-laptop', nodeLabel: 'Laptop', online: false, projects: ['sivants-api'] },
      ],
    }),
  });
  const html = context.rows({ queueRowId: 7, project: 'sivants-api' }, 'sivants-api');
  assert.match(html, /Nodes/);
  assert.match(html, /data-node-id="node-mac" data-eligible="1"[^>]*onclick="event\.stopPropagation\(\); _rpRunInPickNode\(7, 'node-mac', 'Mac-mini'/);
  assert.match(html, /data-node-id="node-laptop" data-eligible="0" disabled/);
  assert.match(html, />Offline</);

  const moved = context.moveLine({ queueRowId: 7, status: 'moved', relayMove: { state: 'running', targetNodeLabel: 'Mac-mini' } });
  assert.match(moved, /Moved to <strong>Mac-mini<\/strong> · Running there/);
  assert.match(moved, /running on Mac-mini/);
  const completed = context.moveLine({ queueRowId: 7, status: 'moved', relayMove: { state: 'completed', targetNodeLabel: 'Mac-mini', commit: 'abc1234def99', branch: 'master' } });
  assert.match(completed, /Completed there · commit <code>abc1234def<\/code> · branch <code>master<\/code>/);
  const activeMoved = context.moveLine({ queueRowId: 7, status: 'running', relayMoveOrigin: true, relayMove: { state: 'running', targetNodeLabel: 'Mac-mini' } });
  assert.match(activeMoved, /Running there/);
  const movedBadge = context.nodeBadgeModel({
    status: 'failed',
    relayMoveOrigin: true,
    relayMove: { state: 'failed', targetNodeId: 'node-mac', targetNodeLabel: 'Orbit-Chriss-Mac-mini.local' },
  });
  assert.equal(movedBadge.kind, 'outbound');
  assert.equal(movedBadge.node, 'Orbit-Chriss-Mac-mini.local');
  assert.equal(movedBadge.inFlight, false);
  assert.match(pipelineSource, /const _nodeBadgeModel = _rpNodeBadgeModel\(item\)/, 'cards render their node badge from the shared provenance model');
  assert.match(pipelineSource, /item\.relayMoveOrigin === true \|\| !_historySourceIsLocal/, 'moved History cards preserve their remote-node badge');
  const failedMove = context.moveLine({ queueRowId: 8, status: 'pending_approval', relayMoveFailure: { targetNodeLabel: 'Mac-mini', reason: 'Mac-mini did not answer within 35 seconds. The prompt stayed here.' } });
  assert.match(failedMove, /Move to <strong>Mac-mini<\/strong> failed: Mac-mini did not answer/);
});

test('#7871 the move modal confirm hook calls native main once without replacing its implementation function', async () => {
  const pipelineSource = readFileSync(join(repoRoot, 'src/modules/pipeline.js'), 'utf8');
  const start = pipelineSource.indexOf('function _rpMoveModalHtml');
  const end = pipelineSource.indexOf('const RP_RELAY_MOVE_RETRY_STATUSES', start);
  assert.ok(start > 0 && end > start, 'move modal functions are present');
  assert.match(pipelineSource.slice(start, end), /window\._rpMoveModalConfirm/, 'the modal uses a distinct bound callback');

  const calls = [];
  const nativeCalls = [];
  const modalHost = { outerHTML: '' };
  const context = vm.createContext({
    window: {},
    orbit: { approval: { requestNative: async identities => { nativeCalls.push(identities); return { ok: true, state: 'queued' }; } } },
    Map,
    JSON,
    Error,
    encodeURIComponent,
    _rpPipelineData: [{ queueRowId: 7, promptNumber: '7871' }],
    _rpMovesInFlight: new Map(),
    _rpMoveTargetsByRow: new Map(),
    esc: value => String(value ?? ''),
    openModal: () => {},
    closeModal: () => {},
    showToast: () => {},
    rpPipelineRender: () => {},
    rpPipelineRefresh: () => {},
    document: {
      querySelector: () => modalHost,
      getElementById: () => null,
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, level: 'ok', requiresConfirmation: false, message: 'Ready' }),
      };
    },
  });
  vm.runInContext(`${pipelineSource.slice(start, end)}; this.pick = _rpRunInPickNode;`, context);
  await context.pick(7, 'node-mac', 'Mac', 'people', 'People');
  await context.window._rpMoveModalConfirm();
  const moveCalls = calls.filter(call => call.options.method === 'POST');
  assert.equal(moveCalls.length, 0, 'main owns move mutation');
  assert.deepEqual(JSON.parse(JSON.stringify(nativeCalls)), [{ action: 'approve-move', project: 'people', rowIds: [7], targetNodeId: 'node-mac' }]);
  assert.match(modalHost.outerHTML, /data-orbit-native-action="approve-move"/);
});

test('#7844 the header Run in select shares node targets and routes node picks to the move modal', async () => {
  const pipelineSource = readFileSync(join(repoRoot, 'src/modules/pipeline.js'), 'utf8');
  assert.match(pipelineSource, /_rpEnsureMoveTargetsLoaded\(item\.queueRowId\)/, 'header rendering loads shared move targets');
  assert.match(pipelineSource, /<optgroup label="Nodes">\$\{_rpRunInNodeOptionsHtml\(item\)\}<\/optgroup>/, 'header select renders the shared Nodes optgroup');
  assert.match(pipelineSource, /onfocus="_rpLoadMoveTargets\(\$\{item\.queueRowId\}\)"/, 'focusing the header select refreshes shared move targets');

  const helpersStart = pipelineSource.indexOf('function _rpRunInNodeOptionsHtml');
  const helpersEnd = pipelineSource.indexOf('function _rpRunInNodeRowsHtml', helpersStart);
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart, 'header option helper is present');
  const optionsContext = vm.createContext({
    window: {},
    Map,
    _rpMoveTargetsByRow: new Map(),
    esc: (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  });
  vm.runInContext(`${pipelineSource.slice(helpersStart, helpersEnd)}; this.options = _rpRunInNodeOptionsHtml; this.targets = _rpMoveTargetsByRow;`, optionsContext);
  optionsContext.targets.set(7, {
    loading: false,
    relayConnected: true,
    targets: relayMoveTargets({
      project: 'sivants-api',
      localNodeId: 'node-pc',
      nodes: [
        { nodeId: 'node-mac', nodeLabel: 'Mac-mini', platform: 'darwin', online: true, projects: ['sivants-api'] },
        { nodeId: 'node-laptop', nodeLabel: 'Laptop', online: false, projects: ['sivants-api'] },
      ],
    }),
  });
  const optionHtml = optionsContext.options({ queueRowId: 7 });
  assert.match(optionHtml, /<option value="node:node-mac">Mac-mini<\/option>/);
  assert.match(optionHtml, /<option value="node:node-laptop" disabled>Laptop — Offline<\/option>/);

  const changeStart = pipelineSource.indexOf('async function rpSandboxRunTargetChange');
  const changeEnd = pipelineSource.indexOf('function rpOpenNewSandboxSessionModal', changeStart);
  assert.ok(changeStart > 0 && changeEnd > changeStart, 'header target change handler is present');
  const picked = [];
  const changeContext = vm.createContext({
    window: {},
    Map,
    _rpMoveTargetsByRow: new Map([[7, { targets: [{ nodeId: 'node-mac', nodeLabel: 'Mac-mini', eligible: true }] }]]),
    _rpSandboxUpdatePlayIconColor: (...args) => picked.push(['icon', ...args]),
    _rpRunInPickNode: (...args) => picked.push(['node', ...args]),
  });
  vm.runInContext(`${pipelineSource.slice(changeStart, changeEnd)}; this.change = rpSandboxRunTargetChange;`, changeContext);
  const select = { value: 'node:node-mac', dataset: { current: 'sandbox:17' } };
  await changeContext.change(select, 'sivants-api', 7, 'Sivants API');
  assert.equal(select.value, 'sandbox:17', 'node pick restores the current sandbox target');
  assert.deepEqual(picked, [
    ['icon', 7, 'sandbox:17'],
    ['node', 7, 'node-mac', 'Mac-mini', 'sivants-api', 'Sivants API'],
  ]);
});
