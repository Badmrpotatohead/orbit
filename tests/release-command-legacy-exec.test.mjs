// Regression cover for the Dispatch outage introduced with the typed release command engine
// (#5803): ordinary legacy release commands — `node <script in the project>` and
// `npm run <script>` — classified as `ambiguous_legacy_command`, which made every command
// non-executable and blocked every build on every target.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  classifyReleaseCommand,
  RELEASE_ARTIFACT_PATH_ARG,
  releaseCommandAuthority,
  releaseCommandState,
} from '../src/modules/release-command.js';
import { _directCommandInternalsForTests } from '../src/direct-command-engine.js';

const roots = [];

function fixture({ scripts = { 'dist:win': 'electron-builder --win' } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-release-legacy-exec-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'version.mjs'), 'process.stdout.write("1.2.3");\n', 'utf8');
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.2.3', scripts }, null, 2)}\n`, 'utf8');
  return root;
}

test.afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function classify(root, legacyValue, extra = {}) {
  return classifyReleaseCommand({
    role: 'version',
    legacyValue,
    projectRoot: root,
    authority: releaseCommandAuthority(root),
    sourceField: 'versionCommand',
    ...extra,
  });
}

test('a node script inside the project migrates to a typed exec command', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const state = releaseCommandState(classify(root, 'node scripts/version.mjs'), authority);

  assert.equal(state.migrationStatus, 'migrated_exec_active');
  assert.equal(state.executable, true);
  assert.equal(state.mode, 'exec');
  assert.deepEqual(state.command, { executable: 'node', args: ['scripts/version.mjs'] });
});

test('literal arguments after the script are preserved as argv', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const state = releaseCommandState(classify(root, 'node scripts/version.mjs current'), authority);

  assert.equal(state.executable, true);
  assert.deepEqual(state.command.args, ['scripts/version.mjs', 'current']);
});

test('the version setter can append arguments because the record is exec mode', () => {
  const root = fixture();
  const record = classify(root, 'node scripts/version.mjs');

  // routes/release.js refuses to append `set <version>` to anything that is not exec mode.
  assert.equal(record.spec.mode, 'exec');
  assert.deepEqual([...record.spec.args, 'set', '2.0.0'], ['scripts/version.mjs', 'set', '2.0.0']);
});

test('a node script that does not exist is not migrated', () => {
  const root = fixture();
  const record = classify(root, 'node scripts/absent.mjs');

  assert.equal(record.spec, null);
  assert.equal(record.migration.state, 'edit_required');
  assert.deepEqual(record.migration.reasonCodes, ['ambiguous_legacy_command']);
});

test('a node script outside the project root is not migrated', () => {
  const root = fixture();
  const record = classify(root, 'node ../escape.mjs');

  assert.equal(record.spec, null);
  assert.equal(record.migration.state, 'edit_required');
});

test('a quoted command is left alone rather than split into guessed argv', () => {
  const root = fixture();
  const record = classify(root, 'node scripts/version.mjs "two words"');

  assert.equal(record.spec, null);
  assert.equal(record.migration.state, 'edit_required');
});

test('shell syntax still routes to the explicit shell approval gate', () => {
  const root = fixture();
  const record = classify(root, 'node scripts/version.mjs && node scripts/version.mjs');

  assert.equal(record.spec.mode, 'shell');
  assert.equal(record.migration.state, 'shell_confirmation_required');
});

test('a quoted Orbit artifact path migrates to one typed argv value without shell approval', () => {
  const root = fixture();
  writeFileSync(join(root, 'scripts', 'verify-ios-health-privacy.cjs'), 'process.exit(0);\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const legacyValue = 'node scripts/verify-ios-health-privacy.cjs --ipa "$ORBIT_ARTIFACT_PATH"';
  const record = classifyReleaseCommand({
    role: 'targetVerify',
    legacyValue,
    projectRoot: root,
    authority,
    sourceField: 'targets.ios-testflight.verifyCommand',
  });
  const state = releaseCommandState(record, authority);

  assert.equal(state.executable, true);
  assert.equal(state.approvalRequired, false);
  assert.equal(state.mode, 'exec');
  assert.deepEqual(state.command.args, ['scripts/verify-ios-health-privacy.cjs', '--ipa', RELEASE_ARTIFACT_PATH_ARG]);
  assert.deepEqual(record.migration.reasonCodes, ['project_node_script_artifact_path']);
});

test('a stored shell-confirmation artifact verifier automatically heals to structured exec', () => {
  const root = fixture();
  writeFileSync(join(root, 'scripts', 'verify-ios-health-privacy.cjs'), 'process.exit(0);\n', 'utf8');
  const authority = releaseCommandAuthority(root);
  const legacyValue = 'node scripts/verify-ios-health-privacy.cjs --ipa "$ORBIT_ARTIFACT_PATH"';
  const stale = {
    recordVersion: 1,
    role: 'targetVerify',
    spec: null,
    migration: {
      classifierVersion: 1,
      state: 'shell_confirmation_required',
      role: 'targetVerify',
      sourceField: 'targets.ios-testflight.verifyCommand',
      sourceDigest: 'stale',
      legacy: { original: legacyValue },
      originPlatform: authority.platform,
      reasonCodes: ['explicit_shell_approval_required'],
    },
  };
  const record = classifyReleaseCommand({
    role: 'targetVerify',
    legacyValue,
    existingRecord: stale,
    projectRoot: root,
    authority,
    sourceField: 'targets.ios-testflight.verifyCommand',
  });
  assert.equal(record.migration.state, 'migrated_exec_active');
  assert.equal(record.spec.mode, 'exec');
});

test('unrelated environment expansion still requires shell approval', () => {
  const root = fixture();
  const record = classifyReleaseCommand({
    role: 'targetVerify',
    legacyValue: 'node scripts/version.mjs "$SOME_OTHER_PATH"',
    projectRoot: root,
    authority: releaseCommandAuthority(root),
    sourceField: 'targets.ios.verifyCommand',
  });
  assert.equal(record.migration.state, 'shell_confirmation_required');
});

test('npm run migrates when the script exists in package.json', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const record = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run dist:win',
    projectRoot: root,
    authority,
    sourceField: 'platforms.win.buildCommand',
  });
  const state = releaseCommandState(record, authority);

  assert.equal(state.migrationStatus, 'migrated_exec_active');
  assert.equal(state.executable, true);
  // Windows has no native npm binary the engine can validate, so npm's own CLI entry point runs
  // under node.exe — the same thing npm.cmd does internally.
  if (authority.platform === 'windows') {
    assert.equal(state.command.executable, 'node');
    assert.match(state.command.args[0], /npm-cli\.js$/);
    assert.deepEqual(state.command.args.slice(1), ['run', 'dist:win']);
  } else {
    assert.deepEqual(state.command, { executable: 'npm', args: ['run', 'dist:win'] });
  }
});

test('npm run is not migrated when the script is absent from package.json', () => {
  const root = fixture();
  const record = classifyReleaseCommand({
    role: 'targetBuild',
    legacyValue: 'npm run not-a-script',
    projectRoot: root,
    authority: releaseCommandAuthority(root),
    sourceField: 'platforms.win.buildCommand',
  });

  assert.equal(record.spec, null);
  assert.equal(record.migration.state, 'edit_required');
});

test('a stored edit_required placeholder is reclassified instead of staying stuck', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const stale = {
    recordVersion: 1,
    role: 'version',
    spec: null,
    migration: {
      classifierVersion: 1,
      state: 'edit_required',
      role: 'version',
      sourceField: 'versionCommand',
      sourceDigest: 'stale',
      legacy: { original: 'node scripts/version.mjs' },
      originPlatform: 'unknown',
      reasonCodes: ['ambiguous_legacy_command'],
    },
  };
  const state = releaseCommandState(
    classify(root, 'node scripts/version.mjs', { existingRecord: stale }),
    authority,
  );

  assert.equal(state.migrationStatus, 'migrated_exec_active');
  assert.equal(state.executable, true);
});

test('a record owned by another node is re-derived locally rather than disabled', () => {
  const root = fixture();
  const authority = releaseCommandAuthority(root);
  const foreignAuthority = releaseCommandAuthority(root, { nodeId: 'some-other-node' });
  const foreign = classifyReleaseCommand({
    role: 'version',
    legacyValue: 'node scripts/version.mjs',
    projectRoot: root,
    authority: foreignAuthority,
    sourceField: 'versionCommand',
  });
  assert.equal(foreign.spec.owner.nodeId, 'some-other-node');

  const state = releaseCommandState(
    classify(root, 'node scripts/version.mjs', { existingRecord: foreign }),
    authority,
  );

  assert.equal(state.migrationStatus, 'migrated_exec_active');
  assert.equal(state.executable, true);
  assert.equal(state.authorityNodeId, authority.nodeId);
});

test('a disabled record stays disabled', () => {
  const root = fixture();
  const disabled = {
    recordVersion: 1,
    role: 'version',
    spec: null,
    migration: {
      classifierVersion: 1,
      state: 'disabled',
      role: 'version',
      sourceField: 'versionCommand',
      sourceDigest: 'disabled',
      legacy: { original: 'node scripts/version.mjs' },
      originPlatform: 'windows',
      reasonCodes: ['disabled_by_user'],
    },
  };
  const record = classify(root, 'node scripts/version.mjs', { existingRecord: disabled });

  assert.equal(record.migration.state, 'disabled');
  assert.equal(record.spec, null);
});

test('a Windows child can resolve the .cmd shims npm run depends on', () => {
  const { inheritedSafeEnvironment } = _directCommandInternalsForTests;
  const env = inheritedSafeEnvironment({ SYSTEMROOT: 'C:\\Windows' }, ['C:\\Windows\\System32'], 'windows');

  // `npm run build` reaches electron-builder through node_modules/.bin/electron-builder.cmd.
  // Without .CMD in PATHEXT the child shell cannot resolve it and every Windows build fails.
  const extensions = env.PATHEXT.split(';');
  assert.ok(extensions.includes('.CMD'), `PATHEXT must allow .cmd shims, got ${env.PATHEXT}`);
  assert.ok(extensions.includes('.EXE'));
  assert.equal(env.PATH, 'C:\\Windows\\System32');
});

test('an absent command is still optional-absent, not a migration failure', () => {
  const root = fixture();
  const record = classify(root, '');

  assert.equal(record.spec, null);
  assert.equal(record.migration.state, 'disabled');
  assert.deepEqual(record.migration.reasonCodes, ['optional_command_absent']);
});
