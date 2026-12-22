import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookSource = path.join(repoRoot, '.githooks', 'pre-push');
const existingCheckScripts = [
  'scripts/run-pre-push-at-refs.mjs',
  'scripts/run-electron-node-script.mjs',
  'scripts/prompt-number-pre-push-gate.mjs',
  'scripts/precommit-scope-guard.mjs',
  'scripts/performance-hotpath-gate.mjs',
  'scripts/check-duplicate-top-level-functions.mjs',
];
// Every gate the hook runs, named, in order: the at-refs runner, then the script or
// test file of each of its --command groups, then each run_step. Named rather than
// counted so a hook change shows which gate moved. Was a bare 10 until #8018: it
// went stale when 3f6954dc9 dropped the "Git hook installation" run_step, which
// rewrote core.hooksPath on every push and was never a check.
const EXPECTED_GATE_CALLS = [
  'run-pre-push-at-refs.mjs',
  'precommit-scope-guard.mjs',
  'ipc-channel-parity-6064.test.mjs',
  'route-auth-inventory-6065.test.mjs',
  'declared-vocabulary-writers-6063.test.mjs',
  'mcp-write-acting-node-6408.test.mjs',
  'run-electron-node-script.mjs',
  'performance-hotpath-gate.mjs',
  'check-duplicate-top-level-functions.mjs',
];

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: path.join(cwd, 'disabled-hooks'),
    },
  }).trim();
}

function createFixture({ stashMessage } = {}) {
  const scratchRoot = path.join(repoRoot, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const fixtureRoot = mkdtempSync(path.join(scratchRoot, 'pre-push-6957-'));
  const hookDirectory = path.join(fixtureRoot, '.githooks');
  const disabledHooksDirectory = path.join(fixtureRoot, 'disabled-hooks');
  const remoteDirectory = path.join(fixtureRoot, 'remote.git');
  const nodeLog = path.join(fixtureRoot, 'node-invocations.log');

  mkdirSync(hookDirectory, { recursive: true });
  mkdirSync(disabledHooksDirectory, { recursive: true });
  // The hook stops before any gate when the checkout has no dependency tree (#8015).
  mkdirSync(path.join(fixtureRoot, 'node_modules'), { recursive: true });
  copyFileSync(hookSource, path.join(hookDirectory, 'pre-push'));
  for (const scriptPath of existingCheckScripts) {
    const fullPath = path.join(fixtureRoot, scriptPath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    const source = scriptPath === 'scripts/run-pre-push-at-refs.mjs'
      ? [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "appendFileSync(process.env.ORBIT_PRE_PUSH_NODE_LOG, process.argv[1] + '\\n');",
        "const resultsFile = process.argv[process.argv.indexOf('--results-file') + 1];",
        "const rows = [];",
        "for (let i = 0; i < process.argv.length; i += 1) {",
        "  if (process.argv[i] !== '--command') continue;",
        "  const name = process.argv[i + 1];",
        "  let end = process.argv.indexOf('--command', i + 2);",
        "  if (end < 0) end = process.argv.length;",
        "  const commandScript = process.argv.slice(i + 2, end).find((arg) => /\\.m?js$/.test(arg));",
        "  if (commandScript) appendFileSync(process.env.ORBIT_PRE_PUSH_NODE_LOG, commandScript + '\\n');",
        "  rows.push(`PASS|${name}`);",
        "}",
        "writeFileSync(resultsFile, `${rows.join('\\n')}\\n`);",
        '',
      ].join('\n')
      : "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.ORBIT_PRE_PUSH_NODE_LOG, process.argv[1] + '\\n');\n";
    writeFileSync(fullPath, source);
  }

  runGit(['init', '--initial-branch=master'], fixtureRoot);
  runGit(['init', '--bare', remoteDirectory], fixtureRoot);
  runGit(['config', 'user.email', 'pre-push-test@example.invalid'], fixtureRoot);
  runGit(['config', 'user.name', 'Pre-push test'], fixtureRoot);
  runGit(['config', 'orbit.canonicalWrites', 'allow'], fixtureRoot);
  writeFileSync(path.join(fixtureRoot, 'tracked.txt'), 'base\n');
  runGit(['add', 'tracked.txt'], fixtureRoot);
  runGit(['commit', '-m', 'base'], fixtureRoot);
  runGit(['remote', 'add', 'origin', remoteDirectory], fixtureRoot);

  if (stashMessage) {
    writeFileSync(path.join(fixtureRoot, 'tracked.txt'), 'parked\n');
    runGit(['stash', 'push', '-m', stashMessage], fixtureRoot);
  }

  runGit(['commit', '--allow-empty', '-m', '[Orbit] Prompt #6957 — fixture push'], fixtureRoot);
  return { fixtureRoot, nodeLog };
}

function runHook(fixture) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_COUNT = '1';
  env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  env.GIT_CONFIG_VALUE_0 = path.join(fixture.fixtureRoot, '.githooks');
  env.ORBIT_PRE_PUSH_NODE_LOG = fixture.nodeLog;
  const result = spawnSync('git', ['push', 'origin', 'HEAD:master'], {
    cwd: fixture.fixtureRoot,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.error, undefined, result.error?.message);
  return {
    output: `${result.stdout}${result.stderr}`,
    status: result.status,
    nodeCalls: existsSync(fixture.nodeLog)
      ? readFileSync(fixture.nodeLog, 'utf8').trim().split(/\r?\n/).map((call) => path.basename(call))
      : [],
  };
}

function withFixture(options, assertion) {
  const fixture = createFixture(options);
  try {
    assertion(runHook(fixture));
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
}

test('refuses only a parked stash tied to a pushed prompt', () => {
  withFixture({ stashMessage: 'parked for #6957 push' }, ({ output, status, nodeCalls }) => {
    assert.equal(status, 1);
    assert.match(output, /Push blocked: stash@\{0\}/);
    assert.match(output, /commit the work \(on a branch if needed\), merge, resolve conflicts, then push\./);
    assert.equal(nodeCalls.length, 0);
  });
});

test('warns but allows a parked stash for a different prompt and runs existing checks', () => {
  withFixture({ stashMessage: 'parked for #7777 push' }, ({ output, status, nodeCalls }) => {
    assert.equal(status, 0, output);
    assert.match(output, /Warning: stash@\{0\}/);
    assert.match(output, /prompt #7777 is not in commits being pushed; allowing this push/);
    assert.deepEqual(nodeCalls, EXPECTED_GATE_CALLS);
  });
});

test('allows unrelated stashes without a parked-stash message', () => {
  withFixture({ stashMessage: 'ordinary WIP' }, ({ output, status, nodeCalls }) => {
    assert.equal(status, 0, output);
    assert.doesNotMatch(output, /Push blocked|Warning: stash@/);
    assert.deepEqual(nodeCalls, EXPECTED_GATE_CALLS);
  });
});

test('allows a push with no stashes without parked-stash output', () => {
  withFixture({}, ({ output, status, nodeCalls }) => {
    assert.equal(status, 0, output);
    assert.doesNotMatch(output, /Push blocked|Warning: stash@/);
    assert.deepEqual(nodeCalls, EXPECTED_GATE_CALLS);
  });
});
