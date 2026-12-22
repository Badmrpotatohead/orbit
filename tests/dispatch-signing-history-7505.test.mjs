import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  createReleaseExecSpec,
  releaseCommandAuthority,
} from '../src/modules/release-command.js';
import { startReleaseBuild } from '../src/modules/build-runner.js';
import { captureBuildSourceSnapshotForTests } from '../src/modules/build-source-snapshot.js';
import { summarizeArtifactSigning } from '../src/modules/artifact-signing-outcome.js';
import { clearDirectCommandIdempotencyForTests } from '../src/direct-command-engine.js';

const roots = [];
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-signing-7505-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  return root;
}

test.afterEach(() => {
  clearDirectCommandIdempotencyForTests();
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function directRecord(root, role, args, authority) {
  return {
    recordVersion: 1,
    role,
    spec: createReleaseExecSpec({
      executable: process.execPath,
      args,
      authority,
      label: `7505 ${role}`,
      timeoutMilliseconds: 10_000,
      environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
    }),
    migration: {
      classifierVersion: 1,
      state: 'migrated_exec_active',
      role,
      sourceField: role,
      sourceDigest: 'display-only',
      legacy: { original: `display-only:${role}` },
      originPlatform: authority.platform,
      reasonCodes: ['test'],
    },
  };
}

async function memoryBuildDb() {
  const rows = new Map();
  return {
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT 1 FROM builds WHERE id')) {
        return { get(id) { return rows.has(Number(id)) ? { 1: 1 } : undefined; } };
      }
      if (normalized.startsWith('INSERT INTO builds')) {
        return {
          run(row) {
            rows.set(Number(row.id), {
              ...row,
              version: null,
              finished_at: null,
              status: 'running',
              artifact_manifest: '[]',
              signing_outcomes: null,
              verify_result: null,
              verify_output: null,
              release_notes_path: null,
              publish_state: 'none',
              publish_url: null,
              upload_outcome: null,
              upload_message: null,
            });
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith('UPDATE builds SET')) {
        return {
          run(values) {
            const current = rows.get(Number(values.id));
            if (!current) return { changes: 0 };
            rows.set(Number(values.id), { ...current, ...values });
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith('SELECT * FROM builds WHERE id')) {
        return { get(id) { return rows.get(Number(id)); } };
      }
      if (normalized.startsWith('SELECT legacy_build_id FROM self_builds')) {
        return { get() { return undefined; } };
      }
      throw new Error(`Unexpected fake DB statement: ${normalized}`);
    },
    close() {},
  };
}

async function waitForBuild(db, buildId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId);
    if (row?.status && row.status !== 'running' && row.status !== 'preparing') return row;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error('build did not reach a terminal state');
}

function dashboardApi() {
  const start = dashboard.indexOf('function _pbVerifyKind(build) {');
  const end = dashboard.indexOf('function _pbPublishState(build) {', start);
  const context = {
    String, Array, Object, Set,
    esc(value) { return String(value ?? ''); },
  };
  vm.createContext(context);
  vm.runInContext(`${dashboard.slice(start, end)}\nglobalThis.api = { _pbSigningSummary, _pbSigningUserLabel };`, context);
  return context.api;
}

test('a mixed Windows artifact set keeps independent outcomes and an honest summary', () => {
  const api = dashboardApi();
  const build = {
    verify_result: 'passed',
    publish_state: 'none',
    signing_outcomes: [
      { name: 'Orbit-by-Sivants-Setup-1.0.0.exe', status: 'signed', signer: { kind: 'label', value: 'SivantsLLCCodeSigning' } },
      { name: 'elevate.exe', status: 'unsigned_by_design', signer: null },
      { name: 'latest.yml', status: 'not_applicable', signer: null },
    ],
  };
  const summary = api._pbSigningSummary(build);
  assert.equal(summary.mixed, true);
  assert.equal(summary.label, 'Signed; Unsigned by design');
  assert.doesNotMatch(summary.label, /unsigned-degraded/);
  assert.equal(api._pbSigningUserLabel('unsigned_credentials_unavailable'), "Unsigned - signing credentials weren't available");
  assert.equal(summarizeArtifactSigning(build.signing_outcomes).label, summary.label);
});

test('history copy never shows an internal signing enum', () => {
  assert.match(dashboard, /Unsigned - signing credentials weren't available/);
  assert.match(dashboard, /data-pb-signing-summary/);
  assert.match(dashboard, /_pbSigningSummaryLine\(build\)/);
  assert.match(readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8'), /_pbSigningOutcomeLines\(build\)/);
  assert.doesNotMatch(dashboard, /unsigned-degraded/);
  const publishStart = dashboard.indexOf('function _pbCanPublishFromHistory(build) {');
  const publishFn = dashboard.slice(publishStart, dashboard.indexOf('function _pbVersionRecordWarning(build) {', publishStart));
  assert.match(publishFn, /_pbVerifyKind\(build\) === 'passed'/);
  assert.doesNotMatch(publishFn, /signing/);
});

test('missing Windows signing credentials persist per artifact and do not become a verify gate', async () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const helper = join(root, 'scripts', 'lifecycle.mjs');
  const installer = join(root, 'dist', 'app.exe');
  const yml = join(root, 'dist', 'latest.yml');
  writeFileSync(helper, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [step, installerPath, ymlPath] = process.argv.slice(2);
if (step === 'targetBuild') {
  mkdirSync(dirname(installerPath), { recursive: true });
  writeFileSync(installerPath, 'exe');
  writeFileSync(ymlPath, 'yml');
}
if (step === 'version') process.stdout.write('1.0.0\\n');
`, 'utf8');
  const role = name => directRecord(root, name, [helper, name, installer, yml], authority);
  const target = {
    label: 'Windows installer',
    platform: 'win',
    artifacts: ['dist/app.exe', 'dist/latest.yml'],
    kind: 'exe',
    commandRecords: { build: role('targetBuild'), verify: role('targetVerify') },
  };
  const config = {
    displayName: 'Fixture',
    targets: { win: target },
    signing: { win: { env: { AZURE_CLIENT_SECRET: 'missing-azure-vault' } } },
    commandRecords: { verify: role('rootVerify'), version: role('version') },
    publish: null,
  };
  const db = await memoryBuildDb();
  try {
    const started = startReleaseBuild({
      project: 'fixture-signing-7505',
      projectRoot: root,
      target: 'win',
      config,
      db,
      snapshotBuild: true,
      captureSnapshotFn: ({ projectRoot }) => Promise.resolve(captureBuildSourceSnapshotForTests(projectRoot)),
      getActiveMobileBuildFn: () => null,
      getSecretFn: () => null,
    });
    assert.equal(started.ok, true);
    const row = await waitForBuild(db, started.buildId);
    assert.equal(row.status, 'succeeded');
    const outcomes = JSON.parse(row.signing_outcomes || '[]');
    const byName = Object.fromEntries(outcomes.map(item => [item.name, item]));
    assert.equal(byName['app.exe']?.status, 'unsigned_credentials_unavailable');
    assert.equal(byName['latest.yml']?.status, 'not_applicable');
    assert.equal(summarizeArtifactSigning(outcomes).label, "Unsigned - signing credentials weren't available");
    assert.doesNotMatch(row.signing_outcomes, /unsigned-degraded/);
    assert.doesNotMatch(row.signing_outcomes, /BEGIN CERTIFICATE|vault:/);
    assert.equal(row.verify_result, 'passed');
    if (started.logPath && existsSync(started.logPath)) unlinkSync(started.logPath);
  } finally {
    db.close();
  }
});
