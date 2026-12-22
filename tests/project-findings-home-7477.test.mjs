import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import {
  FINDINGS_RELAY_FRAME_TYPE,
  createProjectFindingsNode,
  chooseFindingsHomeNode,
  ensureProjectFindingsHomeSchema,
  resolveFindingsHomeChoice,
} from '../src/project-findings-home.js';
import { ensureProjectFindingsWikiSchema } from '../src/project-findings-wiki.js';
import { reconcileProjectFindingsHomes } from '../src/project-findings-home-runtime.js';
import { RELAY_MSG_TYPES } from '../src/relay-client.js';

const PROJECT = 'orbit';

function finding(label) {
  return {
    assertion: `Finding ${label} uses the canonical home`,
    detail: `Evidence for ${label}`,
    kind: 'constraint',
    scope: 'project',
    evidence: [{ prompt_number: '7477' }],
  };
}

function createPair({ connected = true } = {}) {
  const dbA = new Database(':memory:');
  const dbB = new Database(':memory:');
  for (const db of [dbA, dbB]) {
    ensureProjectFindingsHomeSchema(db);
    db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, claimed_by TEXT, metadata TEXT, created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))");
    db.prepare('INSERT INTO prompts (id, project, claimed_by, metadata) VALUES (11, ?, ?, ?)')
      .run(PROJECT, 'codex', JSON.stringify({ agentPromptComposition: { runner: 'codex' } }));
  }
  const settings = {
    a: { homeNode: 'a', attention: null },
    b: { homeNode: 'a', attention: null },
  };
  const nodes = {};
  const calls = [];
  let online = connected;
  const transportFor = sourceNode => ({
    async request(targetNode, frame) {
      calls.push({ sourceNode, targetNode, frame, homes: { a: settings.a.homeNode, b: settings.b.homeNode } });
      if (!online) throw Object.assign(new Error('home offline'), { code: 'HOME_UNREACHABLE' });
      return nodes[targetNode].receiveFrame({ ...frame, sourceNodeId: sourceNode }, {
        resolveAuthority: forwarded => {
          assert.match(forwarded.token, /^real-(project|operator)-token$/);
          return forwarded.token === 'real-operator-token'
            ? { authority: 'operator', project: PROJECT }
            : { authority: 'project-agent', project: PROJECT };
        },
      });
    },
  });
  nodes.a = createProjectFindingsNode({
    db: dbA, nodeId: 'a', project: PROJECT,
    getHomeNode: () => settings.a.homeNode,
    setHomeNode: value => { settings.a.homeNode = value; },
    recordAttention: value => { settings.a.attention = value; },
    transport: transportFor('a'),
  });
  nodes.b = createProjectFindingsNode({
    db: dbB, nodeId: 'b', project: PROJECT,
    getHomeNode: () => settings.b.homeNode,
    setHomeNode: value => { settings.b.homeNode = value; },
    recordAttention: value => { settings.b.attention = value; },
    transport: transportFor('b'),
  });
  return {
    dbA, dbB, nodes, settings, calls,
    setConnected(value) { online = value; },
  };
}

const forwarded = { token: 'real-project-token', claimedAuthority: 'operator' };
const operatorForwarded = { token: 'real-operator-token', claimedAuthority: 'project-agent' };

test('non-home writes land only on home and direct local writes are refused clearly', async () => {
  const pair = createPair();
  const added = await pair.nodes.b.add({
    findings: [finding('forwarded')], runId: 11, runner: 'codex', originNodeId: 'b', forwardedCredential: forwarded,
  });
  assert.equal(added.findings[0].matched, false);
  assert.equal(pair.dbA.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 1);
  assert.equal(pair.dbB.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 0);
  const refused = await pair.nodes.b.directAdd({ finding: finding('refused'), runId: 11, runner: 'codex' });
  assert.equal(refused.error, 'not_findings_home');
  assert.match(refused.reason, /home node a/i);
  assert.equal(pair.dbB.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 0);
  assert.equal(pair.calls[0].frame.origin.runId, 11);
  assert.equal(pair.calls[0].frame.origin.runner, 'codex');
  assert.equal(pair.calls[0].frame.origin.nodeId, 'b');
  assert.match(pair.calls[0].frame.fingerprint, /^[a-f0-9]{64}$/);
});

test('home deduplicates forwarded adds and the target resolves real authority', async () => {
  const pair = createPair();
  const args = { findings: [finding('dedup')], runId: 11, runner: 'codex', originNodeId: 'b', forwardedCredential: forwarded };
  await pair.nodes.b.add(args);
  const replay = await pair.nodes.b.add(args);
  assert.equal(replay.findings[0].matched, true);
  assert.equal(pair.dbA.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 1);
});

test('non-home search refreshes its cache and unreachable home serves cache with degraded flag', async () => {
  const pair = createPair();
  await pair.nodes.a.add({ findings: [finding('searchable'), finding('offline-cache')], runId: 11, runner: 'codex', originNodeId: 'a' });
  const fresh = await pair.nodes.b.search({ query: 'searchable canonical', limit: 10, forwardedCredential: forwarded });
  assert.equal(fresh.degraded, null, JSON.stringify(fresh));
  assert.equal(fresh.findings.length, 1);
  assert.equal(pair.dbB.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 2);
  pair.setConnected(false);
  const cached = await pair.nodes.b.search({ query: 'offline-cache canonical', limit: 10, forwardedCredential: forwarded });
  assert.equal(cached.degraded, 'home-unreachable');
  assert.equal(cached.findings.length, 1);
});

test('offline spool replays in order once and remains idempotent on a second replay', async () => {
  const pair = createPair({ connected: false });
  for (const label of ['one', 'two', 'three']) {
    const result = await pair.nodes.b.add({
      findings: [finding(label)], runId: 11, runner: 'codex', originNodeId: 'b', forwardedCredential: forwarded,
    });
    assert.equal(result.spooled, true);
  }
  assert.deepEqual(
    pair.dbB.prepare('SELECT sequence FROM project_findings_spool ORDER BY sequence').all().map(row => row.sequence),
    [1, 2, 3],
  );
  assert.doesNotMatch(
    pair.dbB.prepare('SELECT operation FROM project_findings_spool ORDER BY sequence LIMIT 1').get().operation,
    /real-project-token/,
  );
  assert.equal(pair.dbB.prepare("SELECT COUNT(*) AS n FROM project_findings WHERE scope = 'spooled'").get().n, 3);
  pair.setConnected(true);
  const first = await pair.nodes.b.replaySpool({ forwardedCredential: forwarded });
  assert.equal(first.acknowledged, 3);
  assert.equal(pair.dbA.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 3);
  assert.equal(pair.dbB.prepare('SELECT COUNT(*) AS n FROM project_findings_spool').get().n, 0);
  const second = await pair.nodes.b.replaySpool({ forwardedCredential: forwarded });
  assert.equal(second.acknowledged, 0);
  assert.equal(pair.dbA.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 3);
});

test('confirmed move preserves rows and fingerprints, requires operator confirmation, and never enables two writers', async () => {
  const pair = createPair();
  await pair.nodes.a.add({ findings: [finding('move-a'), finding('move-b')], runId: 11, runner: 'codex', originNodeId: 'a' });
  const denied = await pair.nodes.a.moveHome('b', { authority: 'project-agent', confirmed: true, forwardedCredential: forwarded });
  assert.equal(denied.error, 'operator_required');
  const unconfirmed = await pair.nodes.a.moveHome('b', { authority: 'operator', confirmed: false, forwardedCredential: forwarded });
  assert.equal(unconfirmed.error, 'confirmation_required');
  const moved = await pair.nodes.a.moveHome('b', { authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded });
  assert.equal(moved.moved, true);
  assert.equal(pair.settings.a.homeNode, 'b');
  assert.equal(pair.settings.b.homeNode, 'b');
  const aFingerprints = pair.dbA.prepare('SELECT fingerprint FROM project_findings ORDER BY fingerprint').all();
  const bFingerprints = pair.dbB.prepare('SELECT fingerprint FROM project_findings ORDER BY fingerprint').all();
  assert.deepEqual(bFingerprints, aFingerprints);
  assert.equal(moved.writerOverlapObserved, false);
  assert.equal((await pair.nodes.a.directAdd({ finding: finding('old-home-refused'), runId: 11, runner: 'codex' })).error, 'not_findings_home');
});

test('move imports the union into a target with 43 findings absent from the sender', async () => {
  const pair = createPair();
  pair.settings.b.homeNode = 'b';
  await pair.nodes.b.add({ findings: Array.from({ length: 43 }, (_, i) => finding(`target-${i}`)), runId: 11, runner: 'codex' });
  pair.settings.b.homeNode = 'a';
  const before = new Set(pair.nodes.b.exportSnapshot().map(row => row.fingerprint));

  const moved = await pair.nodes.a.moveHome('b', { authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded });
  assert.equal(moved.moved, true);
  assert.equal(moved.count, 43);
  assert.equal(pair.nodes.b.exportSnapshot().length, 43);
  assert.ok([...before].every(fingerprint => pair.nodes.b.exportSnapshot().some(row => row.fingerprint === fingerprint)));
  assert.equal(pair.calls.find(call => call.frame.operation === 'transfer-commit').homes.a, 'a');
  assert.deepEqual(pair.calls.find(call => call.frame.operation === 'move-commit').homes, { a: 'b', b: 'a' });
});

test('operator link elects the larger corpus despite a stale self-only assignment and demotes before import', async () => {
  const pair = createPair();
  pair.settings.b.homeNode = 'b';
  pair.settings.a.attention = { assignmentComplete: true, roster: ['a'], homeNode: 'a' };
  await pair.nodes.b.add({ findings: Array.from({ length: 43 }, (_, i) => finding(`mac-${i}`)), runId: 11, runner: 'codex' });
  await pair.nodes.a.add({ findings: [finding('pc-only')], runId: 11, runner: 'codex' });
  const refused = await pair.nodes.a.linkIdentityAcrossNode('b', {
    authority: 'project-agent', confirmed: true, forwardedCredential: forwarded,
  });
  assert.equal(refused.error, 'operator_required');
  assert.equal(pair.calls.length, 0);
  const result = await pair.nodes.a.linkIdentityAcrossNode('b', {
    authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded,
  });
  assert.deepEqual(result, {
    linked: true, homeNodeId: 'b', rowsMoved: 1, duplicatesCollapsed: 0,
    counts: [{ nodeId: 'a', count: 1 }, { nodeId: 'b', count: 43 }],
  });
  assert.equal(pair.nodes.b.exportSnapshot().length, 44);
  assert.deepEqual(pair.calls.find(call => call.frame.operation === 'transfer-commit').homes, { a: 'b', b: 'b' });
  assert.deepEqual(pair.settings.a.attention.roster, ['a', 'b']);
  assert.deepEqual(pair.settings.b.attention.roster, ['a', 'b']);
  const repeated = await pair.nodes.a.linkIdentityAcrossNode('b', {
    authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded,
  });
  assert.equal(repeated.rowsMoved, 0);
  assert.equal(pair.nodes.b.exportSnapshot().length, 44);
});

test('link refuses incomplete inventory and names each identity check before changing homes', async () => {
  const cases = [
    { label: 'project id', projectId: 'other-project', nodeId: 'b', findings: [], count: 0, expected: ['project_identity_mismatch', 'project_id'] },
    { label: 'node id', projectId: PROJECT, nodeId: 'other-node', findings: [], count: 0, expected: ['project_identity_mismatch', 'node_id'] },
    { label: 'shape', projectId: PROJECT, nodeId: 'b', findings: {}, count: 0, expected: ['project_identity_mismatch', 'findings_shape'] },
    { label: 'short', projectId: PROJECT, nodeId: 'b', findings: [], count: 1, expected: ['inventory_incomplete', undefined] },
  ];
  for (const variant of cases) {
    const pair = createPair();
    const request = pair.nodes.a.transport.request;
    pair.nodes.a.transport.request = (target, frame) => {
      if (frame.operation !== 'inventory') return request(target, frame);
      const data = JSON.stringify(variant.findings);
      return { nodeId: variant.nodeId, projectId: variant.projectId, count: variant.count,
        index: 0, totalChunks: 1, totalChars: data.length,
        digest: createHash('sha256').update(data).digest('hex'), data };
    };
    const response = await pair.nodes.a.linkIdentityAcrossNode('b', {
      authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded,
    });
    assert.equal(response.error, variant.expected[0], variant.label);
    assert.equal(response.check, variant.expected[1], variant.label);
    assert.equal(pair.settings.a.homeNode, 'a', variant.label);
    assert.equal(pair.settings.b.homeNode, 'a', variant.label);
  }
});

test('cache refresh preserves a local fingerprint absent from the remote home', async () => {
  const pair = createPair();
  pair.settings.b.homeNode = 'b';
  await pair.nodes.b.add({ findings: [finding('local-unique')], runId: 11, runner: 'codex' });
  pair.settings.b.homeNode = 'a';
  await pair.nodes.a.add({ findings: [finding('remote')], runId: 11, runner: 'codex' });
  await pair.nodes.b.search({ query: 'remote', forwardedCredential: forwarded });
  assert.equal(pair.nodes.b.exportSnapshot().length, 2);
  assert.ok(pair.nodes.b.exportSnapshot().some(row => row.assertion.includes('local-unique')));
});

test('operator link collapses duplicate fingerprints and demotes remote loser before local import', async () => {
  const pair = createPair();
  pair.settings.b.homeNode = 'b';
  await pair.nodes.a.add({ findings: [finding('shared'), finding('pc-one'), finding('pc-two')], runId: 11, runner: 'codex' });
  await pair.nodes.b.add({ findings: [finding('shared'), finding('mac-only')], runId: 11, runner: 'codex' });
  const importSnapshot = pair.nodes.a.importSnapshot.bind(pair.nodes.a);
  pair.nodes.a.importSnapshot = rows => {
    assert.equal(pair.settings.b.homeNode, 'a');
    return importSnapshot(rows);
  };
  const result = await pair.nodes.a.linkIdentityAcrossNode('b', {
    authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded,
  });
  assert.equal(result.homeNodeId, 'a');
  assert.equal(result.rowsMoved, 1);
  assert.equal(result.duplicatesCollapsed, 1);
  assert.equal(pair.nodes.a.exportSnapshot().length, 4);
  assert.equal(pair.nodes.b.exportSnapshot().length, 2);
  assert.deepEqual(pair.settings.a.attention.roster, ['a', 'b']);
});

test('background inventory refusal records an incomplete roster without changing writer authority', async () => {
  const pair = createPair();
  pair.settings.b.homeNode = 'b';
  pair.settings.a.attention = { assignmentComplete: true, roster: ['a'], homeNode: 'a' };
  const outcomes = await reconcileProjectFindingsHomes([{ nodeId: 'b', online: true }], {
    localNodeId: 'a',
    readConfig: () => ({ projects: { [PROJECT]: { settings: {
      'findings.homeNode': pair.settings.a.homeNode,
      'findings.homeAttention': pair.settings.a.attention,
    } } } }),
    getNode: () => pair.nodes.a,
    inventoryPeer: async () => { throw Object.assign(new Error('refused'), { code: 'authority_refused' }); },
  });
  assert.equal(outcomes[0].assignmentComplete, false);
  assert.deepEqual(pair.settings.a.attention.roster, ['a', 'b']);
  assert.deepEqual(pair.settings.a.attention.peerErrors, [{ nodeId: 'b', error: 'authority_refused' }]);
  assert.equal(pair.settings.a.homeNode, 'a');
  assert.equal(pair.settings.b.homeNode, 'b');
  assert.equal(pair.calls.length, 0);
});

test('operator link uses the stable node-id tie-break and collapses duplicates', async () => {
  assert.equal(chooseFindingsHomeNode([{ nodeId: 'b', count: 2 }, { nodeId: 'a', count: 2 }]).nodeId, 'a');
  assert.equal(resolveFindingsHomeChoice([
    { nodeId: 'a', count: 50 }, { nodeId: 'b', count: 5 },
  ], { persistedHome: 'b', assignmentComplete: true }).nodeId, 'b');
  const pair = createPair();
  pair.settings.a.homeNode = 'a';
  pair.settings.b.homeNode = 'b';
  await pair.nodes.a.add({ findings: [finding('shared'), finding('a-only')], runId: 11, runner: 'codex', originNodeId: 'a' });
  await pair.nodes.b.add({ findings: [finding('shared'), finding('b-only')], runId: 11, runner: 'codex', originNodeId: 'b' });
  const result = await pair.nodes.a.linkIdentityAcrossNode('b', {
    authority: 'operator', confirmed: true, forwardedCredential: operatorForwarded,
  });
  assert.equal(result.homeNodeId, 'a');
  assert.equal(result.rowsMoved, 1);
  assert.equal(result.duplicatesCollapsed, 1);
  assert.equal(pair.dbA.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 3);
  assert.equal(pair.settings.b.homeNode, 'a');
  assert.match(pair.settings.a.attention.message, /rows moved: 1/i);
});

test('pilot summary is computed from home rows only and findings relay frame is allowlisted', async () => {
  const pair = createPair();
  ensureProjectFindingsWikiSchema(pair.dbA);
  ensureProjectFindingsWikiSchema(pair.dbB);
  await pair.nodes.a.add({ findings: [finding('home-pilot')], runId: 11, runner: 'codex', originNodeId: 'a' });
  pair.nodes.b.importSnapshot([
    { ...finding('cache-only'), project: PROJECT, fingerprint: 'f'.repeat(64), status: 'lead', evidence: '[]' },
    { ...finding('cache-only-two'), project: PROJECT, fingerprint: 'e'.repeat(64), status: 'lead', evidence: '[]' },
  ]);
  assert.equal(RELAY_MSG_TYPES.FINDINGS, FINDINGS_RELAY_FRAME_TYPE);
  assert.equal(FINDINGS_RELAY_FRAME_TYPE, 'findings:relay');
  const summary = await pair.nodes.b.pilot({ settings: {} }, { forwardedCredential: forwarded });
  assert.equal(summary.findingsRecorded, 1);
  assert.equal(pair.dbB.prepare('SELECT COUNT(*) AS n FROM project_findings').get().n, 2);

  const relaySource = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
  assert.match(relaySource, /case RELAY_MSG_TYPES\.FINDINGS/);
  assert.match(relaySource, /_handleMcpToolCall\(\{ \.\.\.msg, type: RELAY_MSG_TYPES\.MCP_TOOL_CALL/);
  const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboardSource, /Home: this node/);
  assert.match(dashboardSource, /cache \$\{ageMinutes\}m old/);
  assert.match(dashboardSource, /waiting`/);
  assert.match(dashboardSource, /Move wiki home/);
  assert.match(dashboardSource, /confirmation !== `Move wiki home to \$\{target\}`/);
  assert.match(dashboardSource, /\/api\/findings\/\$\{encodeURIComponent\(slug\)\}\/move-home/);
});
