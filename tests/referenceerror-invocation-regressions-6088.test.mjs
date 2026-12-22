import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as acorn from 'acorn';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const serverAst = acorn.parse(serverSource, {
  ecmaVersion: 'latest',
  sourceType: 'module',
});

function visit(node, callback) {
  if (!node || typeof node.type !== 'string') return null;
  const result = callback(node);
  if (result) return result;
  for (const [key, value] of Object.entries(node)) {
    if (['type', 'start', 'end'].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = visit(child, callback);
        if (found) return found;
      }
    } else {
      const found = visit(value, callback);
      if (found) return found;
    }
  }
  return null;
}

function functionSource(name) {
  const node = visit(serverAst, candidate => (
    candidate.type === 'FunctionDeclaration' && candidate.id?.name === name
      ? candidate
      : null
  ));
  assert.ok(node, `expected ${name} in src/server.js`);
  return serverSource.slice(node.start, node.end);
}

function compileFunction(name, dependencies) {
  const factory = new Function(
    ...Object.keys(dependencies),
    `'use strict'; ${functionSource(name)}; return ${name};`,
  );
  return factory(...Object.values(dependencies));
}

function createDependencyFixture() {
  const dependencyRow = {
    id: 7,
    project: 'orbit',
    prompt_number: '7',
    authoritative_prompt_number: '7',
    status: 'completed',
    verdict: 'shipped',
  };
  const db = {
    prepare(sql) {
      assert.match(sql, /FROM prompts/);
      return { all: () => [dependencyRow] };
    },
  };
  const calls = { configLoads: 0, dbReads: 0 };
  const dependencies = {
    parseSupersedes: () => [],
    _basePromptNumber: value => String(value).match(/\d+/)?.[0] || null,
    _getQueueEntryDeps: entry => String(entry.depends_on || '').split(',').filter(Boolean),
    getLiveConfig: () => {
      calls.configLoads += 1;
      return { projects: { orbit: { path: '/fixture/orbit' } } };
    },
    join,
    _getDependencyQueueRowsByBase: () => {
      calls.dbReads += 1;
      return db.prepare('SELECT * FROM prompts').all();
    },
    resolveDependencySatisfaction: ({ dependency, queueRows }) => ({
      dependency,
      satisfied: queueRows.some(row => row.verdict === 'shipped'),
    }),
    isPromptShipped: () => false,
    queueGetTerminalReason: () => null,
    decideDependencyLaunch: evaluations => ({
      ready: evaluations.every(evaluation => evaluation.satisfied),
      action: evaluations.every(evaluation => evaluation.satisfied) ? 'launch' : 'wait',
      waitingFor: [],
    }),
  };
  return { calls, db, dependencies };
}

test('resolveQueueDependencies executes against a fixture DB without ReferenceError', () => {
  const fixture = createDependencyFixture();
  const resolveQueueDependencies = compileFunction('resolveQueueDependencies', fixture.dependencies);

  const resolution = resolveQueueDependencies(
    { project: 'orbit', depends_on: '7', content: 'depends_on: 7' },
    'orbit',
    '/fixture/orbit/COMPLETION_LOG.md',
    () => null,
  );

  assert.equal(resolution.ready, true);
  assert.equal(resolution.action, 'launch');
  assert.equal(fixture.calls.configLoads, 1, 'the runtime config path must be reached');
  assert.equal(fixture.calls.dbReads, 1, 'the dependency query path must be reached');
});

test('_waitingDependencyReleaseCallbacks().resolveDependencies executes the real resolver', () => {
  const fixture = createDependencyFixture();
  const resolveQueueDependencies = compileFunction('resolveQueueDependencies', fixture.dependencies);
  const callbacksFactory = compileFunction('_waitingDependencyReleaseCallbacks', {
    getLiveConfig: fixture.dependencies.getLiveConfig,
    join,
    resolveQueueDependencies,
    _projectionDependencyEntryLookup: () => () => null,
    log: () => {},
  });

  const resolution = callbacksFactory().resolveDependencies({
    id: 8,
    project: 'orbit',
    depends_on: '7',
    content: 'depends_on: 7',
  });

  assert.equal(resolution.ready, true);
  assert.equal(resolution.action, 'launch');
  assert.equal(fixture.calls.configLoads, 2, 'both callback and resolver config reads must execute');
  assert.equal(fixture.calls.dbReads, 1);
});

function startupRepairTrySource() {
  const node = visit(serverAst, (candidate) => {
    if (candidate.type !== 'TryStatement') return null;
    const source = serverSource.slice(candidate.start, candidate.end);
    return source.includes('_isoEnsureLifecycleSchema(getDb())')
      && source.includes('_isoRecoverInterruptedIntegration')
      ? candidate
      : null;
  });
  assert.ok(node, 'expected the startup worktree-repair try statement in src/server.js');
  return serverSource.slice(node.start, node.end);
}

test('startup worktree-repair sweep invokes recovery on a minimal fixture DB without scope errors', async () => {
  const updates = [];
  const logs = [];
  const calls = { recover: 0, telemetry: 0 };
  const db = {
    prepare(sql) {
      if (sql.includes('FROM worktree_run_lifecycle')) {
        return { all: () => [{ queue_row_id: 41, slug: 'orbit' }] };
      }
      if (sql.includes('FROM run_integration_transactions')) {
        return { all: () => [] };
      }
      if (sql.includes('UPDATE run_integration_transactions')) {
        return { run: (...params) => updates.push(params) };
      }
      throw new Error(`Unexpected fixture SQL: ${sql}`);
    },
  };
  const dependencies = {
    getDb: () => db,
    _isoEnsureLifecycleSchema: () => {},
    _isoEnsureIntegrationTransactionSchema: () => {},
    _isoSweepProjectRoots: () => ({ orbit: '/fixture/orbit' }),
    _isoRecoverInterruptedIntegration: async ({ db: receivedDb, projectRoot, queueRowId }) => {
      calls.recover += 1;
      assert.equal(receivedDb, db);
      assert.equal(projectRoot, '/fixture/orbit');
      assert.equal(queueRowId, 41);
      return { state: 'healed' };
    },
    log: message => logs.push(message),
    _isoEmitTelemetry: () => { calls.telemetry += 1; },
    _isoRecordTelemetry: () => ({ event: 'fixture' }),
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runStartupRepair = new AsyncFunction(
    ...Object.keys(dependencies),
    `'use strict'; ${startupRepairTrySource()}`,
  );

  await runStartupRepair(...Object.values(dependencies));

  assert.equal(calls.recover, 1, 'the repair call path must actually execute');
  assert.equal(calls.telemetry, 1);
  assert.equal(updates.length, 1, 'the recovered transaction must be settled');
  assert.doesNotMatch(logs.join('\n'), /ReferenceError|is not defined/);
});
