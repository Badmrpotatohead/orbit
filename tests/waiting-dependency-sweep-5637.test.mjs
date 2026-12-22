import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';

import { decideDependencyLaunch, resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import {
  sweepWaitingDependencyRows,
  releaseWaitingDependentsForTerminal,
  WAITING_TERMINAL_DEPENDENTS_SQL,
  WAITING_DEPENDENCY_SWEEP_SQL,
} from '../src/waiting-dependency-sweep.js';

function fixture({ preApproved, promptNumber = '5637' }) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    prompt_number TEXT,
    status TEXT NOT NULL,
    pre_approved INTEGER,
    depends_on TEXT,
    metadata TEXT,
    error TEXT,
    created_at TEXT,
    next_recheck_at TEXT
  )`);
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at, next_recheck_at)
    VALUES (9875, 'orbit', ?, 'waiting', ?, '5621', '{}', 'fixture', NULL)`).run(promptNumber, preApproved);
  return db;
}

function runSatisfiedSweep(db, { releaseWorks = true } = {}) {
  const logs = [];
  const resolutionFor = (_entry, decisionOptions) => {
    const evaluations = [{ dependency: '5621', satisfied: true, resolvedState: 'SHIPPED', reason: 'fixture' }];
    return {
      ...decideDependencyLaunch(evaluations, decisionOptions),
      deps: ['5621'],
      evaluations,
      shippedDeps: ['5621'],
    };
  };
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: resolutionFor,
    release: (entry) => {
      if (releaseWorks) db.prepare(`UPDATE prompts SET status = 'pending', pre_approved = 0 WHERE id = ?`).run(entry.id);
    },
    requireApproval: entry => db.prepare(`UPDATE prompts SET status = 'pending_approval', pre_approved = 0 WHERE id = ?`).run(entry.id),
    markStuck: (entry, _resolution, message) => db.prepare(`UPDATE prompts SET metadata = ? WHERE id = ?`).run(
      JSON.stringify({ dependencyReleaseStuck: { detected: true, message } }),
      entry.id,
    ),
    log: message => logs.push(message),
  });
  return { result, logs };
}

test('satisfied and approved waiting dependency releases automatically', (t) => {
  const db = fixture({ preApproved: 1 });
  const { result, logs } = runSatisfiedSweep(db);
  const status = db.prepare(`SELECT status FROM prompts WHERE id = 9875`).get().status;
  const releaseLog = logs.find(line => line.startsWith('[dep-check] releasing #'));

  assert.equal(status, 'pending');
  assert.deepEqual(result.released, [9875]);
  assert.deepEqual(result.approvalRequired, []);
  assert.equal(releaseLog, '[dep-check] releasing #5637 (depends_on #5621 now shipped)');
  t.diagnostic(releaseLog);
  t.diagnostic(`approved fixture status=${status}`);
});

test('satisfied and unapproved waiting dependency returns to approval without launching', (t) => {
  for (const preApproved of [0, null]) {
    const db = fixture({ preApproved, promptNumber: 'unapproved-fixture' });
    const { result, logs } = runSatisfiedSweep(db);
    const status = db.prepare(`SELECT status FROM prompts WHERE id = 9875`).get().status;

    assert.equal(status, 'pending_approval');
    assert.deepEqual(result.released, []);
    assert.deepEqual(result.approvalRequired, [9875]);
    assert.ok(logs.includes('[dep-check] approval required #unapproved-fixture (depends_on #5621 now shipped)'));
    t.diagnostic(`pre_approved=${preApproved ?? 'NULL'} status=${status}; launched=${result.released.length > 0}`);
  }
});

test('q10064 restart replay releases a pre-approved waiting dependent without a terminal event', () => {
  const db = fixture({ preApproved: 1, promptNumber: '5778' });
  const { result } = runSatisfiedSweep(db);
  const row = db.prepare('SELECT status FROM prompts WHERE id = 9875').get();

  assert.equal(row.status, 'pending');
  assert.deepEqual(result.released, [9875]);
});

test('failed transition is marked and logged once across repeated sweeps', () => {
  const db = fixture({ preApproved: 1 });
  const first = runSatisfiedSweep(db, { releaseWorks: false });
  const second = runSatisfiedSweep(db, { releaseWorks: false });
  const row = db.prepare(`SELECT status, metadata FROM prompts WHERE id = 9875`).get();

  assert.equal(row.status, 'waiting');
  assert.equal(JSON.parse(row.metadata).dependencyReleaseStuck.detected, true);
  assert.equal(first.logs.filter(line => line.startsWith('[dep-check] stuck #')).length, 1);
  assert.equal(second.logs.filter(line => line.startsWith('[dep-check] stuck #')).length, 0);
  assert.equal(second.logs.filter(line => line.startsWith('[dependency-decision] ')).length, 1);
});

test('dependency and approval transition matrix never confuses approval with dependency evidence', () => {
  const missing = {
    dependency: '6584',
    satisfied: false,
    resolvedState: 'MISSING',
    reason: 'projection-missing',
    message: 'Dependency #6584 is missing',
  };
  const unresolvedUnapproved = decideDependencyLaunch([missing], {
    approved: false,
    approvalAuthority: 'missing',
  });
  assert.equal(unresolvedUnapproved.nextStatus, 'waiting');
  assert.equal(unresolvedUnapproved.preserveApproval, false);
  assert.deepEqual(unresolvedUnapproved.waitingFor, ['Dependency #6584 is missing - manual review required']);

  const satisfiedUnapproved = decideDependencyLaunch([], {
    approved: false,
    approvalAuthority: 'missing',
  });
  assert.equal(satisfiedUnapproved.nextStatus, 'pending_approval');
  assert.deepEqual(satisfiedUnapproved.waitingFor, []);
  assert.equal(satisfiedUnapproved.reason, 'approval-missing');
});

test('a completed dependency present before dependent insertion is launchable immediately after approval', () => {
  const evaluation = resolveDependencySatisfaction({
    dependency: '6584',
    queueRows: [{ id: 6584, status: 'completed' }],
    logShipped: false,
  });
  const decision = decideDependencyLaunch([evaluation], {
    approved: true,
    approvalAuthority: 'human_approved',
  });

  assert.equal(evaluation.reason, 'queue-completed');
  assert.equal(decision.ready, true);
  assert.equal(decision.action, 'launch');
  assert.equal(decision.nextStatus, 'pending');
});

test('legacy stranded row with durable approval authority self-heals without pre_approved', () => {
  const db = fixture({ preApproved: 0, promptNumber: 'stranded' });
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveApproval: () => ({ approved: true, authority: 'human_approved' }),
    resolveDependencies: (_entry, options) => {
      const evaluations = [{ dependency: '5621', satisfied: true, resolvedState: 'SHIPPED', reason: 'queue-completed' }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
    },
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ? AND status = 'waiting'").run(entry.id),
    requireApproval: () => assert.fail('durable approval must not be requested again'),
    markStuck: () => assert.fail('release should succeed'),
  });
  assert.deepEqual(result.released, [9875]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 9875').get().status, 'pending');
});

test('legacy recovery sweep query has no approval eligibility predicate', () => {
  const normalizedSql = WAITING_DEPENDENCY_SWEEP_SQL.replace(/\s+/g, ' ');

  assert.match(normalizedSql, /status = 'waiting'/);
  assert.match(normalizedSql, /SELECT id, project, prompt_number/);
  assert.match(normalizedSql, /TRIM\(depends_on\) <> ''/);
  assert.doesNotMatch(normalizedSql, /pre_approved\s*=\s*1/);
});

test('a NULL lifecycle recheck row is selected with its project and released on the next sweep', () => {
  const db = fixture({ preApproved: 1 });
  let resolverEntry = null;
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: (entry, options) => {
      resolverEntry = entry;
      const evaluations = [{ dependency: '5621', satisfied: true, resolvedState: 'SHIPPED', message: 'Dependency #5621 is shipped' }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
    },
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(entry.id),
    requireApproval: () => assert.fail('pre-approved row must return to pending'),
    markStuck: () => assert.fail('working release must not be marked stuck'),
  });

  assert.equal(db.prepare('SELECT next_recheck_at FROM prompts WHERE id = 9875').get().next_recheck_at, null);
  assert.equal(resolverEntry.project, 'orbit');
  assert.deepEqual(result.released, [9875]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 9875').get().status, 'pending');
});

test('unresolved dependency re-evaluation refreshes the waiting note instead of retaining its first snapshot', () => {
  const db = fixture({ preApproved: 1 });
  db.prepare("UPDATE prompts SET metadata = ?, error = ? WHERE id = 9875").run(
    JSON.stringify({ prelaunchDeferral: { reason: 'depends_on', waitingFor: ['Dependency #5621 is waiting'] } }),
    'Waiting for: Dependency #5621 is waiting',
  );
  const logs = [];
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: (_entry, options) => {
      const evaluations = [{ dependency: '5621', satisfied: false, resolvedState: 'RUNNING', message: 'Dependency #5621 is running' }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
    },
    refreshWaiting: (entry, resolution) => db.prepare('UPDATE prompts SET metadata = ?, error = ? WHERE id = ?').run(
      JSON.stringify({ prelaunchDeferral: { reason: 'depends_on', waitingFor: resolution.waitingFor } }),
      `Waiting for: ${resolution.waitingFor.join(', ')}`,
      entry.id,
    ),
    release: () => assert.fail('unshipped dependency must not release'),
    requireApproval: () => assert.fail('unshipped dependency must not require approval'),
    markStuck: () => assert.fail('unshipped dependency must not be marked stuck'),
    log: message => logs.push(message),
  });
  const row = db.prepare('SELECT status, metadata, error FROM prompts WHERE id = 9875').get();

  assert.equal(result.examined, 1);
  assert.equal(row.status, 'waiting');
  assert.deepEqual(JSON.parse(row.metadata).prelaunchDeferral.waitingFor, ['Dependency #5621 is running - manual review required']);
  assert.equal(row.error, 'Waiting for: Dependency #5621 is running - manual review required');
  assert.ok(logs.some(line => line.includes('[dependency-reconciler] q9875 #5637 re-evaluated: #5621=RUNNING')));
});

test('unchanged dependency evidence is a no-op and does not emit reconciler churn', () => {
  const db = fixture({ preApproved: 1 });
  const waitingFor = ['Dependency #5621 is running - manual review required'];
  db.prepare("UPDATE prompts SET metadata = ?, error = ? WHERE id = 9875").run(
    JSON.stringify({ prelaunchDeferral: { state: 'waiting', reason: 'depends_on', waitingFor } }),
    `Waiting for: ${waitingFor.join(', ')}`,
  );
  const logs = [];
  let writes = 0;
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: (_entry, options) => {
      const evaluations = [{ dependency: '5621', satisfied: false, resolvedState: 'RUNNING', message: waitingFor[0] }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations, waitingFor };
    },
    refreshWaiting: (entry, resolution) => {
      const metadata = JSON.parse(entry.metadata);
      const unchanged = entry.error === `Waiting for: ${resolution.waitingFor.join(', ')}`
        && JSON.stringify(metadata.prelaunchDeferral.waitingFor) === JSON.stringify(resolution.waitingFor);
      if (unchanged) return false;
      writes += 1;
      return true;
    },
    release: () => assert.fail('unshipped dependency must not release'),
    requireApproval: () => assert.fail('unshipped dependency must not require approval'),
    markStuck: () => assert.fail('unshipped dependency must not be marked stuck'),
    log: message => logs.push(message),
  });

  assert.equal(result.examined, 1);
  assert.deepEqual(result.refreshed, []);
  assert.equal(writes, 0);
  assert.equal(logs.filter(line => line.startsWith('[dependency-decision] ')).length, 1);
  assert.equal(logs.filter(line => line.startsWith('[dependency-reconciler] ')).length, 0);
});

test('failed and cancelled dependencies remain unreleased during the periodic sweep', () => {
  for (const state of ['FAILED', 'CANCELLED']) {
    const db = fixture({ preApproved: 1 });
    const result = sweepWaitingDependencyRows({
      db,
      project: 'orbit',
      resolveDependencies: (_entry, options) => {
        const evaluations = [{ dependency: '5621', satisfied: false, resolvedState: state, message: `Dependency #5621 is ${state.toLowerCase()}` }];
        return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
      },
      refreshWaiting: () => {},
      release: () => assert.fail(`${state} dependency must not release`),
      requireApproval: () => assert.fail(`${state} dependency must not become ready`),
      markStuck: () => assert.fail(`${state} dependency must not be marked stuck`),
    });
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 9875').get().status, 'waiting');
    assert.deepEqual(result.released, []);
  }
});

test('periodic sweep keeps a partial NEEDS_RECOVERY dependency in Waiting with manual review', () => {
  const db = fixture({ preApproved: 1, promptNumber: '6146' });
  const logs = [];
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: (_entry, options) => {
      const evaluations = [{
        dependency: '6145', satisfied: false, resolvedState: 'NEEDS_RECOVERY', verdict: 'PARTIAL',
        message: 'Dependency #6145 is needs recovery',
      }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['6145'], evaluations };
    },
    refreshWaiting: () => assert.fail('terminal dependency must use the explicit blocking callback'),
    release: () => assert.fail('partial dependency must not release'),
    requireApproval: () => assert.fail('partial dependency is not satisfied'),
    blockFailedDependency: (entry, _resolution, message) => db.prepare(
      "UPDATE prompts SET status = 'waiting', error = ? WHERE id = ? AND status = 'waiting'",
    ).run(message, entry.id),
    markStuck: () => assert.fail('terminal dependency is a known block, not a stuck release'),
    log: message => logs.push(message),
  });
  const row = db.prepare('SELECT status, error FROM prompts WHERE id = 9875').get();
  assert.equal(row.status, 'waiting');
  assert.equal(row.error, 'Blocked by dependency #6145, which settled partial (NEEDS_RECOVERY). Recover or retry #6145, or remove this dependency to continue. Manual review required.');
  assert.deepEqual(result.blocked, [9875]);
  assert.deepEqual(result.released, []);
  assert.ok(logs.some(message => message.includes('which settled partial (NEEDS_RECOVERY)')));
});

test('bounded lifecycle sweep inspects no more rows than its per-tick limit', () => {
  const db = fixture({ preApproved: 1 });
  db.prepare("INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at) VALUES (9876, 'orbit', '5638', 'waiting', 1, '5621', '{}', 'fixture')").run();
  db.prepare("INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at) VALUES (9877, 'orbit', '5639', 'waiting', 1, '5621', '{}', 'fixture')").run();
  let refreshes = 0;
  const result = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    limit: 2,
    resolveDependencies: (_entry, options) => {
      const evaluations = [{ dependency: '5621', satisfied: false, resolvedState: 'RUNNING', message: 'Dependency #5621 is running' }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
    },
    refreshWaiting: () => { refreshes++; },
    release: () => assert.fail('unresolved row must not release'),
    requireApproval: () => assert.fail('unresolved row must not require approval'),
    markStuck: () => assert.fail('unresolved row must not be marked stuck'),
  });
  assert.equal(result.examined, 2);
  assert.equal(refreshes, 2);
  assert.equal(db.prepare("SELECT count(*) AS count FROM prompts WHERE status = 'waiting'").get().count, 3);
});

test('global lifecycle pages advance a bounded cursor through one large backlog', () => {
  const db = fixture({ preApproved: 1 });
  for (let id = 9876; id <= 9915; id++) {
    db.prepare("INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at) VALUES (?, 'orbit', ?, 'waiting', 1, '5621', '{}', 'fixture')")
      .run(id, String(id));
  }
  let gitScans = 0;
  const seen = [];
  let afterId = 0;
  for (let page = 0; page < 5; page++) {
    const result = sweepWaitingDependencyRows({
      db,
      project: null,
      afterId,
      limit: 10,
      resolveDependencies: (entry, options) => {
        seen.push(entry.id);
        const evaluations = [{ dependency: '5621', satisfied: false, resolvedState: 'RUNNING', reason: 'queue-running', message: 'Dependency #5621 is running' }];
        return { ...decideDependencyLaunch(evaluations, options), deps: ['5621'], evaluations };
      },
      refreshWaiting: () => false,
      release: () => assert.fail('unresolved rows do not release'),
      requireApproval: () => assert.fail('unresolved rows do not surface approval'),
      markStuck: () => assert.fail('unresolved rows are not stuck'),
    });
    assert.ok(result.examined <= 10);
    afterId = result.lastId;
    if (!result.hasMore) break;
  }
  assert.equal(seen.length, 41);
  assert.equal(new Set(seen).size, 41);
  assert.equal(gitScans, 0);
});

test('a dependency chain drains in order as each upstream row is shipped', () => {
  const db = fixture({ preApproved: 1, promptNumber: 'B' });
  db.prepare("UPDATE prompts SET depends_on = 'A' WHERE id = 9875").run();
  db.prepare("INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at) VALUES (9876, 'orbit', 'C', 'waiting', 1, 'B', '{}', 'fixture')").run();
  const shipped = new Set(['A']);
  const sweep = () => sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveDependencies: (entry, options) => {
      const dependency = entry.depends_on;
      const evaluations = [{ dependency, satisfied: shipped.has(dependency), resolvedState: shipped.has(dependency) ? 'SHIPPED' : 'WAITING', message: `Dependency #${dependency} is waiting` }];
      return { ...decideDependencyLaunch(evaluations, options), deps: [dependency], evaluations };
    },
    refreshWaiting: () => {},
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(entry.id),
    requireApproval: () => assert.fail('pre-approved chain rows must not require approval'),
    markStuck: () => assert.fail('working chain rows must not be marked stuck'),
  });

  const first = sweep();
  assert.deepEqual(first.released, [9875]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 9876').get().status, 'waiting');
  shipped.add('B');
  const second = sweep();
  assert.deepEqual(second.released, [9876]);
});

function terminalFixture(dependsOn, { preApproved = 1 } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT,
    status TEXT NOT NULL, pre_approved INTEGER, depends_on TEXT,
    metadata TEXT, error TEXT, created_at TEXT
  )`);
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at)
    VALUES (1, 'imagestudio', '665', 'waiting', ?, ?, '{}', 'fixture')`).run(preApproved, dependsOn);
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, pre_approved, depends_on, metadata, created_at)
    VALUES (2, 'orbit', '999', 'waiting', 1, '9999', '{}', 'fixture')`).run();
  return db;
}

function terminalResolution({ satisfied = true, state = 'SHIPPED' } = {}) {
  return (_entry, options) => ({
    ...decideDependencyLaunch([{ dependency: '664', satisfied, resolvedState: state }], options),
    deps: ['664'],
    evaluations: [{ dependency: '664', satisfied, resolvedState: state }],
  });
}

test('terminal shipment releases a bare-number cross-project dependent without a queue sweep', () => {
  const db = terminalFixture('664');
  const result = releaseWaitingDependentsForTerminal({
    db,
    terminalPromptNumber: '664',
    matchesDependency: entry => entry.project === 'imagestudio' && entry.depends_on === '664',
    resolveDependencies: terminalResolution(),
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ? AND status = 'waiting'").run(entry.id),
    requireApproval: () => assert.fail('approved dependent must not require approval'),
    blockFailedDependency: () => assert.fail('shipped dependency must not block'),
  });
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 2').get().status, 'waiting');
  assert.deepEqual(result, { examined: 1, released: [1], approvalRequired: [], blocked: [] });
  assert.match(WAITING_TERMINAL_DEPENDENTS_SQL, /lower\(depends_on\) LIKE \?/);
  assert.match(WAITING_TERMINAL_DEPENDENTS_SQL, /SELECT id, project,/);
});

test('terminal shipment also matches the explicit cross-project slug form', () => {
  const db = terminalFixture('imagestudio#664');
  const result = releaseWaitingDependentsForTerminal({
    db,
    terminalPromptNumber: '664',
    matchesDependency: entry => entry.depends_on === 'imagestudio#664',
    resolveDependencies: terminalResolution(),
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(entry.id),
    requireApproval: () => assert.fail('approved dependent must not require approval'),
    blockFailedDependency: () => assert.fail('shipped dependency must not block'),
  });
  assert.deepEqual(result.released, [1]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
});

test('failed or cancelled terminal dependency keeps the dependent in Waiting for manual review', () => {
  for (const state of ['FAILED', 'CANCELLED']) {
    const db = terminalFixture('664');
    const result = releaseWaitingDependentsForTerminal({
      db,
      terminalPromptNumber: '664',
      matchesDependency: entry => entry.id === 1,
      resolveDependencies: terminalResolution({ satisfied: false, state }),
      release: () => assert.fail('failed dependency must not release'),
      requireApproval: () => assert.fail('failed dependency must not become ready'),
      blockFailedDependency: (entry, _resolution, message) => db.prepare("UPDATE prompts SET status = 'waiting', error = ? WHERE id = ? AND status = 'waiting'").run(message, entry.id),
    });
    const row = db.prepare('SELECT status, error FROM prompts WHERE id = 1').get();
    assert.equal(row.status, 'waiting');
    assert.match(row.error, /Blocked by failed dependency #664/);
    assert.match(row.error, /Manual review required/);
    assert.deepEqual(result.blocked, [1]);
  }
});

test('needs-attention terminal dependency keeps an actionable manual-review note in Waiting', () => {
  const db = terminalFixture('664');
  const result = releaseWaitingDependentsForTerminal({
    db,
    terminalPromptNumber: '664',
    matchesDependency: entry => entry.project === 'imagestudio' && entry.depends_on === '664',
    resolveDependencies: terminalResolution({ satisfied: false, state: 'EVIDENCE_INCOMPLETE' }),
    release: () => assert.fail('needs-attention dependency must not release'),
    requireApproval: () => assert.fail('needs-attention dependency must not become ready'),
    blockFailedDependency: (entry, _resolution, message) => db.prepare(
      "UPDATE prompts SET status = 'waiting', error = ? WHERE id = ? AND status = 'waiting'",
    ).run(message, entry.id),
  });
  const row = db.prepare('SELECT status, error FROM prompts WHERE id = 1').get();
  assert.equal(row.status, 'waiting');
  assert.equal(row.error, 'Blocked by a run that needs attention: #664. Manual review required.');
  assert.deepEqual(result.blocked, [1]);
});

test('partial terminal dependency does not release and names the verdict plus operator actions', () => {
  const db = terminalFixture('6145');
  const result = releaseWaitingDependentsForTerminal({
    db,
    terminalPromptNumber: '6145',
    matchesDependency: entry => entry.id === 1,
    resolveDependencies: (_entry, options) => {
      const evaluations = [{ dependency: '6145', satisfied: false, resolvedState: 'NEEDS_RECOVERY', verdict: 'PARTIAL' }];
      return { ...decideDependencyLaunch(evaluations, options), deps: ['6145'], evaluations };
    },
    release: () => assert.fail('partial dependency must not release'),
    requireApproval: () => assert.fail('partial dependency is not satisfied'),
    blockFailedDependency: (entry, _resolution, message) => db.prepare(
      "UPDATE prompts SET status = 'waiting', error = ? WHERE id = ? AND status = 'waiting'",
    ).run(message, entry.id),
  });
  const row = db.prepare('SELECT status, error FROM prompts WHERE id = 1').get();
  assert.equal(row.status, 'waiting');
  assert.match(row.error, /dependency #6145.*settled partial \(NEEDS_RECOVERY\)/);
  assert.match(row.error, /Recover or retry #6145, or remove this dependency/);
  assert.match(row.error, /Manual review required/);
  assert.deepEqual(result.released, []);
  assert.deepEqual(result.blocked, [1]);
});

test('a Partial row with exact canonical integration evidence releases its dependents', () => {
  const db = terminalFixture('694');
  const dependency = resolveDependencySatisfaction({
    dependency: '694',
    queueRows: [{
      id: 694,
      status: 'partial',
      verdict: 'partial',
      terminal_reason: JSON.stringify({
        state: 'COMMITTED_NEEDS_REPAIR',
        evidence: {
          integratedCanonical: true,
          integrationState: 'already-done',
          integrationCommit: '1b543b4'.padEnd(40, '0'),
        },
      }),
    }],
  });
  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.resolvedState, 'INTEGRATED');

  const result = releaseWaitingDependentsForTerminal({
    db,
    terminalPromptNumber: '694',
    matchesDependency: entry => entry.id === 1,
    resolveDependencies: (_entry, options) => ({
      ...decideDependencyLaunch([dependency], options),
      deps: ['694'],
      evaluations: [dependency],
    }),
    release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ? AND status = 'waiting'").run(entry.id),
    requireApproval: () => assert.fail('pre-approved dependent should release'),
    blockFailedDependency: () => assert.fail('integrated Partial is repository-satisfied'),
  });
  assert.deepEqual(result.released, [1]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
});

test('pending-approval dependency cards render the persisted block reason', () => {
  const source = readFileSync(resolve('src/modules/pipeline.js'), 'utf8');
  assert.match(source, /dependencyBlock = String\(item\.error \|\| item\.notes/);
  assert.match(source, /statusSubtitle = `\$\{dependencyBlock \|\| 'Waiting for you to approve'\}/);
});
