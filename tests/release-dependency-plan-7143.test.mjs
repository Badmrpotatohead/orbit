import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  describeReleaseDependencyPlan,
  describeReleaseSourceIdentity,
  planDependencyInstallArgs,
  resolveReleaseDependencyPlan,
  resolveReleaseSourceIdentity,
} from '../src/modules/release-dependency-plan.js';
import {
  bootstrapNativeDependencies,
  dependencyBootstrapIsVerified,
  prepareProjectDependencies,
} from '../src/modules/native-dependency-bootstrap.js';

const repoRoot = resolve(import.meta.dirname, '..');
const fixtureRoot = join(repoRoot, '.orbit', 'tmp', `release-dependency-plan-7143-${process.pid}`);

const COMMIT = 'a'.repeat(40);

function writeFixture(directory, { manifest, lockfile = true } = {}) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (lockfile) writeFileSync(join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }), 'utf8');
  return directory;
}

function capacitorFixture(directory, version = '1.2.50') {
  return writeFixture(directory, {
    manifest: {
      name: 'hereforit',
      version,
      dependencies: { '@capacitor/core': '6.0.0', '@capacitor/android': '6.0.0' },
      devDependencies: { '@capacitor/cli': '6.0.0' },
    },
  });
}

function electronFixture(directory, version = '9.9.9') {
  return writeFixture(directory, {
    manifest: {
      name: 'orbit',
      version,
      dependencies: { 'better-sqlite3': '11.0.0', keytar: '7.9.0', 'node-pty': '1.0.0' },
      devDependencies: { electron: '32.0.0', esbuild: '0.23.0' },
    },
  });
}

/**
 * Records every command a bootstrap attempts and materializes node_modules for
 * the install stage, so a run can be inspected without touching a real npm.
 */
function recordingRunner(worktreePath, { manifest = null, failAt = null } = {}) {
  const commands = [];
  return {
    commands,
    async runCommand(command, cwd, options) {
      commands.push({ label: options?.label || null, executable: command.executable, args: [...command.args], cwd });
      if (failAt && options?.label === failAt) {
        return { exitCode: 1, stdout: '', stderr: `${failAt} refused`, timedOut: false, error: null };
      }
      if (options?.label === 'dependency-install' && manifest) {
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
          for (const name of Object.keys(manifest[field] || {})) {
            mkdirSync(join(worktreePath, 'node_modules', ...name.split('/')), { recursive: true });
          }
        }
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, error: null };
    },
  };
}

test.after(() => {
  try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch {}
});

test('a Capacitor Android target derives project-declared preparation with no Electron contract', () => {
  const worktree = capacitorFixture(join(fixtureRoot, 'plan-aab'));
  const plan = resolveReleaseDependencyPlan({
    worktreePath: worktree,
    project: 'hereforit',
    targetId: 'android-release',
    targetConfig: { kind: 'aab', platform: 'android' },
  });
  assert.equal(plan.mode, 'project-dependencies');
  assert.equal(plan.requiresElectron, false);
  assert.equal(plan.electronDeclared, false);
  assert.equal(plan.mobileTarget, true);
  assert.deepEqual(plan.requiredNativeModules, []);
  assert.deepEqual(plan.installScriptPackages, []);
  assert.deepEqual(planDependencyInstallArgs(plan), ['ci']);
  assert.match(describeReleaseDependencyPlan(plan), /Electron setup skipped/);
});

test('an Electron desktop target keeps the full native bootstrap contract', () => {
  const worktree = electronFixture(join(fixtureRoot, 'plan-exe'));
  const plan = resolveReleaseDependencyPlan({
    worktreePath: worktree,
    project: 'orbit',
    targetId: 'win-release',
    targetConfig: { kind: 'exe', platform: 'win' },
  });
  assert.equal(plan.mode, 'orbit-native-bootstrap');
  assert.equal(plan.requiresElectron, true);
  assert.deepEqual(plan.requiredNativeModules, ['better-sqlite3', 'keytar', 'node-pty']);
  assert.deepEqual(plan.installScriptPackages, ['esbuild']);
  assert.deepEqual(planDependencyInstallArgs(plan), ['ci', '--ignore-scripts']);
});

test('an Electron repository building a mobile target still skips Electron setup', () => {
  const worktree = electronFixture(join(fixtureRoot, 'plan-electron-mobile'));
  const plan = resolveReleaseDependencyPlan({
    worktreePath: worktree,
    project: 'orbit',
    targetId: 'android-release',
    targetConfig: { kind: 'apk', platform: 'android' },
  });
  assert.equal(plan.mode, 'project-dependencies');
  assert.equal(plan.electronDeclared, true);
  assert.equal(plan.requiresElectron, false);
});

test('the native bootstrap refuses to run for a project that does not declare Electron', async () => {
  const worktree = capacitorFixture(join(fixtureRoot, 'guard-aab'));
  const runner = recordingRunner(worktree);
  await assert.rejects(
    () => bootstrapNativeDependencies({
      worktreePath: worktree,
      projectRoot: worktree,
      buildId: 'guard-1',
      env: {},
      timeoutMs: 1000,
      runCommand: runner.runCommand,
      plan: resolveReleaseDependencyPlan({
        worktreePath: worktree,
        project: 'hereforit',
        targetId: 'android-release',
        targetConfig: { kind: 'aab', platform: 'android' },
      }),
    }),
    /does not declare electron|does not need it/i,
  );
  assert.deepEqual(runner.commands, [], 'no command may run for a target that does not need Electron');
});

test('Electron setup still runs when Electron is genuinely required', async () => {
  const worktree = electronFixture(join(fixtureRoot, 'electron-required'));
  const runner = recordingRunner(worktree, { failAt: 'electron-install' });
  await assert.rejects(() => bootstrapNativeDependencies({
    worktreePath: worktree,
    projectRoot: worktree,
    buildId: 'electron-1',
    env: {},
    timeoutMs: 1000,
    runCommand: runner.runCommand,
    plan: resolveReleaseDependencyPlan({
      worktreePath: worktree,
      project: 'orbit',
      targetId: 'win-release',
      targetConfig: { kind: 'exe', platform: 'win' },
    }),
  }));
  const electronStage = runner.commands.find(entry => entry.label === 'electron-install');
  assert.ok(electronStage, 'a declared Electron desktop target must still hydrate Electron');
  assert.deepEqual(electronStage.args, ['node_modules/electron/install.js']);
  assert.equal(runner.commands[0].label, 'dependency-install');
});

test('project dependency preparation installs only declared packages and never touches Electron', async () => {
  const worktree = capacitorFixture(join(fixtureRoot, 'prepare-aab'));
  const manifest = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'));
  const runner = recordingRunner(worktree, { manifest });
  const plan = resolveReleaseDependencyPlan({
    worktreePath: worktree,
    project: 'hereforit',
    targetId: 'android-release',
    targetConfig: { kind: 'aab', platform: 'android' },
  });
  const evidence = await prepareProjectDependencies({
    worktreePath: worktree,
    buildId: 'prepare-1',
    env: {},
    timeoutMs: 1000,
    runCommand: runner.runCommand,
    plan,
  });
  assert.equal(evidence.dependencyPreparationMode, 'project-dependencies');
  assert.equal(evidence.dependencyBootstrapStatus, 'verified');
  assert.deepEqual(evidence.modules, []);
  assert.deepEqual(evidence.requiredNativeModules, []);
  assert.equal(dependencyBootstrapIsVerified(evidence), true);
  assert.equal(runner.commands.length, 1);
  assert.equal(runner.commands[0].label, 'dependency-install');
  assert.equal(runner.commands.some(entry => entry.args.some(arg => String(arg).includes('electron'))), false);
});

test('a genuinely missing declared dependency names its package, target, and stage', async () => {
  const worktree = capacitorFixture(join(fixtureRoot, 'missing-dependency'));
  const runner = recordingRunner(worktree, { manifest: { dependencies: { '@capacitor/core': '6.0.0' } } });
  const plan = resolveReleaseDependencyPlan({
    worktreePath: worktree,
    project: 'hereforit',
    targetId: 'android-release',
    targetConfig: { kind: 'aab', platform: 'android' },
  });
  await assert.rejects(
    () => prepareProjectDependencies({
      worktreePath: worktree,
      buildId: 'missing-1',
      env: {},
      timeoutMs: 1000,
      runCommand: runner.runCommand,
      plan,
    }),
    error => {
      assert.match(error.message, /declared-dependency-check/);
      assert.match(error.message, /@capacitor\/android/);
      assert.match(error.message, /target android-release/);
      assert.equal(error.dependencyFailure.stage, 'declared-dependency-check');
      assert.equal(error.dependencyBootstrapEvidence.failedPackage, '@capacitor/android');
      return true;
    },
  );
});

test('a missing lockfile is reported as its own stage instead of a generic start failure', async () => {
  const worktree = writeFixture(join(fixtureRoot, 'missing-lockfile'), {
    manifest: { name: 'hereforit', version: '1.2.50', dependencies: {} },
    lockfile: false,
  });
  const runner = recordingRunner(worktree);
  await assert.rejects(
    () => prepareProjectDependencies({
      worktreePath: worktree,
      buildId: 'lock-1',
      env: {},
      timeoutMs: 1000,
      runCommand: runner.runCommand,
      plan: resolveReleaseDependencyPlan({
        worktreePath: worktree,
        project: 'hereforit',
        targetId: 'android-release',
        targetConfig: { kind: 'aab', platform: 'android' },
      }),
    }),
    /lockfile-check.*package-lock\.json/s,
  );
  assert.deepEqual(runner.commands, []);
});

test('a release version must be tied to the exact source revision it is built from', () => {
  const worktree = capacitorFixture(join(fixtureRoot, 'identity'), '1.2.49');
  const mismatched = resolveReleaseSourceIdentity({
    worktreePath: worktree,
    sourceRef: 'refs/tags/v1.2.50',
    pinnedCommit: COMMIT,
    requestedVersion: '1.2.50',
  });
  assert.equal(mismatched.tiedToSource, false);
  assert.match(mismatched.error, /1\.2\.50 is not present at source revision/);

  const recorded = resolveReleaseSourceIdentity({
    worktreePath: worktree,
    sourceRef: 'refs/tags/v1.2.50',
    pinnedCommit: COMMIT,
    requestedVersion: '1.2.50',
    versionRecordCommit: 'b'.repeat(40),
  });
  assert.equal(recorded.tiedToSource, true);

  const matched = resolveReleaseSourceIdentity({
    worktreePath: worktree,
    sourceRef: 'refs/tags/v1.2.49',
    pinnedCommit: COMMIT,
  });
  assert.equal(matched.tiedToSource, true);
  assert.equal(matched.version, '1.2.49');
  assert.match(describeReleaseSourceIdentity(matched), /Building 1\.2\.49 from refs\/tags\/v1\.2\.49 at aaaaaaaaaaaa/);

  const unresolved = resolveReleaseSourceIdentity({ worktreePath: worktree, sourceRef: 'HEAD', pinnedCommit: '' });
  assert.equal(unresolved.tiedToSource, false);
  assert.match(unresolved.error, /could not be resolved/);
});

test('repeated detached AAB preparations across five free slots stay Electron-free and reusable', async () => {
  const slotRoot = join(fixtureRoot, 'slots');
  const slots = [1, 2, 3, 4, 5].map(index => join(slotRoot, `slot-${index}`));
  for (let pass = 0; pass < 3; pass += 1) {
    for (const slot of slots) {
      rmSync(slot, { recursive: true, force: true });
      const worktree = capacitorFixture(slot, '1.2.49');
      const manifest = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'));
      const runner = recordingRunner(worktree, { manifest });
      const plan = resolveReleaseDependencyPlan({
        worktreePath: worktree,
        project: 'hereforit',
        targetId: 'android-release',
        targetConfig: { kind: 'aab', platform: 'android' },
      });
      assert.equal(plan.mode, 'project-dependencies');
      const identity = resolveReleaseSourceIdentity({
        worktreePath: worktree,
        sourceRef: 'refs/tags/v1.2.49',
        pinnedCommit: COMMIT,
      });
      assert.equal(identity.tiedToSource, true, 'every run keeps its exact source and version identity');
      assert.equal(identity.version, '1.2.49');
      const evidence = await prepareProjectDependencies({
        worktreePath: worktree,
        buildId: `slot-${pass}-${slot}`,
        env: {},
        timeoutMs: 1000,
        runCommand: runner.runCommand,
        plan,
      });
      assert.equal(dependencyBootstrapIsVerified(evidence), true);
      assert.equal(
        runner.commands.some(entry => entry.args.some(arg => String(arg).includes('electron/install.js'))),
        false,
        'no slot may run Orbit\'s Electron installer',
      );
      // The next configured step is the project's own typed Android build; the
      // preparation itself runs exactly one command.
      assert.equal(runner.commands.length, 1);
    }
    for (const slot of slots) {
      assert.equal(existsSync(join(slot, 'package.json')), true, 'every slot stays reusable after a run');
    }
  }
});

test('the detached release runner routes dependency work through the derived plan', () => {
  const runner = readFileSync(join(repoRoot, 'src', 'modules', 'build-runner.js'), 'utf8');
  assert.match(runner, /resolveReleaseDependencyPlan\(\{ worktreePath, project, targetId, targetConfig \}\)/);
  assert.match(runner, /dependencyPlan\.mode === 'orbit-native-bootstrap'\s*\n\s*\? dependencyBootstrapFn\s*\n\s*: projectDependencyFn/);
  assert.match(runner, /if \(!sourceIdentity\.tiedToSource\) throw new Error\(sourceIdentity\.error\);/);
  assert.match(runner, /A mobile release must never run Orbit.{0,2}s Electron or native-module bootstrap\./);
});

test('a local start failure keeps its Orbit-authored diagnostic instead of collapsing', () => {
  const dashboard = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
  const match = /function _pbStartFailureForLane\s*\(/.exec(dashboard);
  assert.ok(match, 'missing _pbStartFailureForLane');
  const open = dashboard.indexOf('{', match.index);
  let depth = 0;
  let source = '';
  for (let index = open; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) {
      source = dashboard.slice(match.index, index + 1);
      break;
    }
  }
  const build = new Function(
    'error',
    `function _pbPlatformName(key) { return String(key || 'Unknown'); }\n${source}\n`
      + "return _pbStartFailureForLane({ targetId: 'android-release', platform: 'android', source: 'local' }, error);",
  );

  const detailed = build({
    code: 'build_preflight_failed',
    message: 'This machine could not start the build.',
    diagnostic: 'Release dependency preparation failed at stage dependency-install for package @capacitor/android (project hereforit, target android-release, source abcdef123456, mode project-dependencies).',
  });
  assert.equal(detailed.code, 'build_preflight_failed');
  assert.match(detailed.detail, /stage dependency-install/);
  assert.match(detailed.detail, /@capacitor\/android/);

  // Raw local process output is still never promoted into the failure list.
  const generic = build({ message: 'sensitive local process output' });
  assert.equal(generic.code, 'local_build_start_failed');
  assert.equal(generic.message, 'This machine could not start the build.');
  assert.equal(Object.hasOwn(generic, 'detail'), false);
});

test('an absent optional dependency does not fail a release the project can still build', async () => {
  const worktree = writeFixture(join(fixtureRoot, 'optional-dependency'), {
    manifest: {
      name: 'hereforit',
      version: '1.2.49',
      dependencies: { '@capacitor/core': '6.0.0' },
      optionalDependencies: { '@rollup/rollup-linux-x64-gnu': '4.0.0' },
    },
  });
  const runner = recordingRunner(worktree, { manifest: { dependencies: { '@capacitor/core': '6.0.0' } } });
  const evidence = await prepareProjectDependencies({
    worktreePath: worktree,
    buildId: 'optional-1',
    env: {},
    timeoutMs: 1000,
    runCommand: runner.runCommand,
    plan: resolveReleaseDependencyPlan({
      worktreePath: worktree,
      project: 'hereforit',
      targetId: 'android-release',
      targetConfig: { kind: 'aab', platform: 'android' },
    }),
  });
  assert.equal(evidence.dependencyBootstrapStatus, 'verified');
});
