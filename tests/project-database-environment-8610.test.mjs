import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { readProjectDatabaseEnvironment, applyProjectDatabaseEnvironment } from '../src/project-database-environment.js';
import { validateProjectSettingValue } from '../src/config.js';

async function fixture(t) {
  await mkdir(resolve('.orbit/tmp'), { recursive: true });
  const root = await mkdtemp(resolve('.orbit/tmp/database-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('#8610 opt-in is explicit and disabled projects do not read a credential file', async () => {
  for (const enabled of [false, undefined, 'true', 1]) {
    assert.equal(await readProjectDatabaseEnvironment({ projectRoot: '/missing', enabled }), null);
  }
  assert.equal(validateProjectSettingValue('runner.databaseEnvironment', true), null);
  assert.match(validateProjectSettingValue('runner.databaseEnvironment', 'true'), /true or false/);
});

test('#8610 isolated descendants receive only their registered project database keys', async t => {
  const root = await fixture(t);
  const isolated = join(root, 'isolated'); await mkdir(isolated);
  await writeFile(join(root, '.env.local'), [
    'DATABASE_URL="postgresql://fixture:fake-password@localhost/database?sslmode=require"',
    'SCHEMA_CHECK_DATABASE_URL=postgresql://fixture@localhost/schema',
    'STRIPE_SECRET_KEY=unrelated-fixture-secret',
    'NODE_OPTIONS=untrusted-project-override',
    'SKIP_SCHEMA_DRIFT_CHECK=1',
  ].join('\n'));
  await writeFile(join(isolated, '.env.local'), 'DATABASE_URL=foreign-worktree-value');
  const databaseEnv = await readProjectDatabaseEnvironment({ projectRoot: root, enabled: true });
  assert.deepEqual(Object.keys(databaseEnv).sort(), ['DATABASE_URL', 'SCHEMA_CHECK_DATABASE_URL']);
  const base = { ...process.env, DATABASE_URL_UNPOOLED: 'another-project', ORBIT_PROJECT_SLUG: 'fixture' };
  const env = applyProjectDatabaseEnvironment(base, databaseEnv);
  assert.equal(env.DATABASE_URL_UNPOOLED, undefined);
  assert.equal(base.DATABASE_URL_UNPOOLED, 'another-project', 'no mutation of server environment');
  assert.equal(env.NODE_OPTIONS, base.NODE_OPTIONS);
  assert.equal(env.SKIP_SCHEMA_DRIFT_CHECK, base.SKIP_SCHEMA_DRIFT_CHECK);
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    assert.equal(process.env.DATABASE_URL, ${JSON.stringify(databaseEnv.DATABASE_URL)});
    assert.equal(process.env.SCHEMA_CHECK_DATABASE_URL, ${JSON.stringify(databaseEnv.SCHEMA_CHECK_DATABASE_URL)});
    assert.equal(process.env.DATABASE_URL_UNPOOLED, undefined);
    console.log('ISOLATED_DATABASE_ENV_OK');
  `], { cwd: isolated, env });
  assert.equal(stdout.trim(), 'ISOLATED_DATABASE_ENV_OK');
});

test('#8610 a later launch reads rotated values without copying env files', async t => {
  const root = await fixture(t);
  const path = join(root, '.env.local');
  await writeFile(path, 'DATABASE_URL=first-fixture-value');
  const first = await readProjectDatabaseEnvironment({ projectRoot: root, enabled: true });
  await writeFile(path, 'DATABASE_URL=second-fixture-value');
  const second = await readProjectDatabaseEnvironment({ projectRoot: root, enabled: true });
  assert.notEqual(first.DATABASE_URL, second.DATABASE_URL);
});

test('#8610 absent, empty and symlink sources fail without exposing credentials', async t => {
  const root = await fixture(t);
  const load = () => readProjectDatabaseEnvironment({ projectRoot: root, enabled: true });
  await assert.rejects(load, /could not be read.*ENOENT/);
  const path = join(root, '.env.local');
  await writeFile(path, 'UNRELATED_SETTING=fixture-value');
  await assert.rejects(load, /^Error: Project .env.local has no configured database variables\.$/);
  await rm(path);
  await writeFile(join(root, 'foreign'), 'DATABASE_URL=do-not-report-this');
  await symlink(join(root, 'foreign'), path);
  await assert.rejects(load, /REGULAR_FILE_REQUIRED/);
});

test('#8610 scoped native verification cannot inherit a customer database', async () => {
  await assert.rejects(() => readProjectDatabaseEnvironment({ projectRoot: '/missing', enabled: true,
    nativeVerification: { kind: 'postgres16' } }), /cannot enter a scoped native verification/);
});

test('#8610 launch resolves secrets before all runner branches and records names only', async () => {
  const source = await readFile(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = source.indexOf('    const databaseEnv = await _runLaunchStage');
  const end = source.indexOf('  // ── #7396: browser policy', start);
  assert.ok(start > 0 && end > start);
  const block = source.slice(start, end);
  const run = new Function('projectRoot', 'projectConfig', '_nativeVerification', '_credentialSpawnEnv',
    '_runLaunchStage', 'readProjectDatabaseEnvironment', 'applyProjectDatabaseEnvironment', 'getSpawnEnv',
    'queueMergeMetadata', 'log', 'row', 'slug', '_complexity', '_tagAuthMode',
    `return (async () => { ${block.slice(0, block.indexOf('  } catch'))} return _credentialSpawnEnv; })();`);
  let metadata;
  const env = await run('/registered', { settings: { 'runner.databaseEnvironment': true } }, null, null,
    (_stage, fn) => fn(), async args => {
      assert.equal(args.projectRoot, '/registered'); assert.equal(args.enabled, true);
      return { DATABASE_URL: 'fixture-secret-not-for-metadata' };
    }, applyProjectDatabaseEnvironment, () => ({ PATH: '/fixture' }),
    (_id, value) => { metadata = value; }, () => {}, { id: 1 }, 'fixture', 'low', 'subscription');
  assert.equal(env.DATABASE_URL, 'fixture-secret-not-for-metadata');
  assert.deepEqual(metadata, { projectDatabaseEnvironment: {
    source: 'registered-project/.env.local', variables: ['DATABASE_URL'],
  } });
  assert.ok(!JSON.stringify(metadata).includes('fixture-secret-not-for-metadata'));
});
