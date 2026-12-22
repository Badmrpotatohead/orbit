// #6477 — boot-integrity posture: an UNREADABLE diagnostic must never block
// publication. It is recorded as a concern and publication proceeds. Only an
// inspection that actually FOUND a broken relative import may block.
//
// Posture contract (guardrail adopted 2026-08-13, recorded in CLAUDE.md):
//   - "inspection failed"  -> PROCEED-AND-RECORD (concern reaches the row)
//   - "inspection found a defect" -> BLOCK (the check keeps its teeth)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { guardCommittedBootIntegrity } from '../src/boot-integrity-guard.js';
import { publishAttributedFinalizationCommit } from '../src/finalization-publish.js';
import { publishAndInspectCommit } from '../src/git-publish-state.js';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function realGitRunner(root) {
  return (args, options = {}) => {
    try {
      const stdout = execFileSync('git', args, {
        cwd: root,
        env: cleanGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeoutMs || options.timeout || 30_000,
      });
      return { ok: true, status: 0, stdout, stderr: '' };
    } catch (error) {
      return {
        ok: false,
        status: Number.isInteger(error.status) ? error.status : -1,
        stdout: String(error.stdout || ''),
        stderr: String(error.stderr || error.message || 'git failed'),
      };
    }
  };
}

// runGit that refuses inspection calls the way the boot I/O governor does
// before admission opens: the subprocess is aborted, git returns non-zero.
// With no failPrefixes, every git call fails (fully unreadable inspection).
function unreadableGitRunner(root, { failPrefixes = null } = {}) {
  const real = realGitRunner(root);
  return (args, options = {}) => {
    const command = String(Array.isArray(args) ? args.join(' ') : args || '');
    const shouldFail = failPrefixes === null
      ? true
      : failPrefixes.some(prefix => command.startsWith(prefix));
    if (shouldFail) {
      return {
        ok: false,
        status: -1,
        stdout: '',
        stderr: `git-worker aborted before boot I/O admission (${command})`,
      };
    }
    return real(args, options);
  };
}

function fixture() {
  const root = mkdtempSync(join(process.cwd(), '.tmp-boot-integrity-posture-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  const run = realGitRunner(root);
  run(['init']);
  run(['config', 'user.email', 'orbit-tests@example.com']);
  run(['config', 'user.name', 'Orbit Tests']);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, 'src', 'server.js'), 'export const boot = true;\n');
  run(['add', '--', 'package.json', 'src/server.js']);
  run(['commit', '-m', 'base']);
  return {
    root,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

test('inspection failure records a concern and PERMITS publication (posture, not check)', async () => {
  const f = fixture();
  try {
    const attributedCommit = realGitRunner(f.root)(['rev-parse', 'HEAD']).stdout.trim();
    const logs = [];
    const runGit = unreadableGitRunner(f.root); // every git inspection aborts

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit,
      log: message => logs.push(message),
    });

    // Posture: the diagnostic could not be read, so publication proceeds.
    assert.equal(result.ok, true, `unreadable inspection must not block: ${JSON.stringify(result)}`);
    assert.equal(result.inspected, false, 'result must record that no inspection happened');
    assert.ok(Array.isArray(result.concerns) && result.concerns.length >= 1, 'concern must be recorded');
    assert.match(result.concerns[0].reason, /unable to inspect commit/, 'concern names the unreadable diagnostic');
    assert.equal(result.blocked.length, 0, 'nothing was actually found broken');
    assert.match(logs.join('\n'), /PROCEED/, 'the guard must log the proceed-with-concern posture');

    // And the finalizer publishes instead of blocking.
    let publishCalls = 0;
    let persisted = null;
    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 6477,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      runGit,
      publishCommit: async ({ commitResult }) => {
        publishCalls += 1;
        return { state: 'SHIPPED', push: { attempted: true, exitCode: 0, reason: 'fixture' } };
      },
      persistPushResult: (rowId, push) => { persisted = { rowId, push }; },
    });
    assert.notEqual(publishResult.decision, 'blocked', `must not block: ${JSON.stringify(publishResult)}`);
    assert.equal(publishCalls, 1, 'publishCommit must be called when inspection was unavailable');
  } finally {
    f.cleanup();
  }
});

test('recorded inspection concern reaches the row via the persisted push result', async () => {
  const f = fixture();
  try {
    const attributedCommit = realGitRunner(f.root)(['rev-parse', 'HEAD']).stdout.trim();
    const runGit = unreadableGitRunner(f.root);
    const persisted = [];

    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 6477,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      runGit,
      publishCommit: async () => ({ state: 'SHIPPED', push: { attempted: true, exitCode: 0 } }),
      persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    });

    assert.equal(publishResult.decision, 'attempted');
    assert.equal(persisted.length, 1, 'exactly one push outcome is persisted for the row');
    const push = persisted[0].push;
    assert.ok(Array.isArray(push.bootIntegrityConcerns) && push.bootIntegrityConcerns.length >= 1,
      `persisted push must carry the concern so the row is auditable: ${JSON.stringify(push)}`);
    assert.match(push.bootIntegrityConcerns[0].reason, /unable to inspect commit/);
  } finally {
    f.cleanup();
  }
});

test('unreadable committed trees also proceed with a recorded concern (second failure branch)', async () => {
  const f = fixture();
  try {
    const attributedCommit = realGitRunner(f.root)(['rev-parse', 'HEAD']).stdout.trim();
    // diff-tree succeeds, ls-tree (tree read) aborts — the ~line-250 branch.
    const runGit = unreadableGitRunner(f.root, { failPrefixes: ['ls-tree'] });
    const logs = [];

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit,
      log: message => logs.push(message),
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.inspected, false);
    assert.ok(result.concerns.some(concern => /unable to read committed trees/.test(concern.reason)),
      JSON.stringify(result.concerns));
    assert.match(logs.join('\n'), /PROCEED/);
  } finally {
    f.cleanup();
  }
});

test('a genuinely broken relative import STILL blocks when inspection succeeds', async () => {
  const f = fixture();
  try {
    const run = realGitRunner(f.root);
    writeFileSync(join(f.root, 'src', 'server.js'), "import { missing } from './missing.js';\nmissing();\n");
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'add missing import']);
    const attributedCommit = run(['rev-parse', 'HEAD']).stdout.trim();
    const logs = [];
    let publishCalls = 0;

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit: run,
      log: message => logs.push(message),
    });
    assert.equal(result.ok, false, `a found defect must block: ${JSON.stringify(result)}`);
    assert.equal(result.inspected, true);
    assert.match(result.blocked[0].reason, /dangling local import: src\/server\.js → \.\/missing\.js \(file not in commit\)/);

    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 6477,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      runGit: run,
      publishCommit: async () => { publishCalls += 1; return { state: 'SHIPPED', push: { attempted: true, exitCode: 0 } }; },
      persistPushResult: () => {},
    });
    assert.equal(publishResult.decision, 'blocked', `the check keeps its teeth: ${JSON.stringify(publishResult)}`);
    assert.equal(publishCalls, 0, 'publishCommit must not run for a genuinely broken import');
  } finally {
    f.cleanup();
  }
});

test('an unchanged ignored generated import is not checked for an unrelated edit', async () => {
  const f = fixture();
  try {
    const run = realGitRunner(f.root);
    const importer = join('src', 'server.js');
    const generated = join(f.root, 'src', 'x.generated.cjs');
    writeFileSync(join(f.root, importer), "require('./x.generated.cjs');\nexport const boot = true;\n");
    writeFileSync(join(f.root, '.gitignore'), 'src/x.generated.cjs\n');
    run(['add', '--', '.gitignore', importer]);
    run(['commit', '-m', 'add existing generated require']);

    writeFileSync(generated, 'module.exports = {};\n');
    writeFileSync(join(f.root, importer), "require('./x.generated.cjs');\nexport const boot = 'edited';\n");
    run(['add', '--', importer]);
    run(['commit', '-m', 'edit importer without changing require']);
    const attributedCommit = run(['rev-parse', 'HEAD']).stdout.trim();

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit: run,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.blocked, []);
    assert.deepEqual(result.repaired, []);
    assert.equal(existsSync(generated), true, 'the ignored generated file must not be parked');
    assert.equal(run(['ls-files', '--', 'src/x.generated.cjs']).stdout.trim(), '',
      'the ignored generated file must remain outside the commit');
  } finally {
    f.cleanup();
  }
});

test('a new file with a dangling relative import still blocks', async () => {
  const f = fixture();
  try {
    const run = realGitRunner(f.root);
    writeFileSync(join(f.root, 'src', 'new.js'), "import './missing.js';\n");
    run(['add', '--', 'src/new.js']);
    run(['commit', '-m', 'add file with missing import']);
    const attributedCommit = run(['rev-parse', 'HEAD']).stdout.trim();

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit: run,
    });

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.blocked.length, 1);
    assert.match(result.blocked[0].reason, /dangling local import: src\/new\.js → \.\/missing\.js \(file not in commit\)/);
  } finally {
    f.cleanup();
  }
});

test('an unreadable parent importer falls back to checking all committed specifiers and records a concern', async () => {
  const f = fixture();
  try {
    const run = realGitRunner(f.root);
    const parentCommit = run(['rev-parse', 'HEAD']).stdout.trim();
    writeFileSync(join(f.root, 'src', 'server.js'), "import './missing.js';\n");
    run(['add', '--', 'src/server.js']);
    run(['commit', '-m', 'add missing import']);
    const attributedCommit = run(['rev-parse', 'HEAD']).stdout.trim();
    const logs = [];
    const gitCalls = [];
    const recordingRun = (args, options) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'show' && args[1] === `${parentCommit}:src/server.js`) {
        return { ok: false, status: -1, stdout: '', stderr: 'parent source read unavailable' };
      }
      return run(args, options);
    };

    const result = await guardCommittedBootIntegrity({
      projectRoot: f.root,
      attributedCommit,
      runGit: recordingRun,
      log: message => logs.push(message),
    });

    assert.ok(gitCalls.includes(`show ${parentCommit}:src/server.js`), gitCalls.join('\n'));
    assert.equal(result.ok, false, 'the fallback still blocks on the found dangling import');
    assert.equal(result.blocked.length, 1, JSON.stringify(result.blocked));
    assert.ok(result.concerns.length > 0, JSON.stringify(result.concerns));
    assert.match(logs.join('\n'), /BLOCKED dangling local import: src\/server\.js → \.\/missing\.js/,
      'fallback inspection still checks the committed specifier');
    assert.match(logs.join('\n'), /CONCERN \(inspection unavailable; concern recorded\)/);

    let persisted = null;
    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 6477,
      slug: 'fixture',
      attributedCommit,
      worktreePath: f.root,
      projectConfig: { gitPublish: { mode: 'push-upstream' } },
      runGit: recordingRun,
      publishCommit: async () => ({ state: 'SHIPPED', push: { attempted: true, exitCode: 0 } }),
      persistPushResult: (_rowId, push) => { persisted = push; },
    });
    assert.equal(publishResult.decision, 'blocked');
    assert.ok(persisted?.bootIntegrityConcerns?.length > 0, JSON.stringify(persisted));
  } finally {
    f.cleanup();
  }
});

test('end-to-end: an integrated run reaches its real remote without a manual git push', async () => {
  const sandbox = mkdtempSync(join(process.cwd(), '.tmp-boot-integrity-e2e-'));
  const bareRoot = join(sandbox, 'origin.git');
  const workRoot = join(sandbox, 'work');
  const work = realGitRunner(workRoot);
  try {
    // A real bare repository acts as the remote.
    execFileSync('git', ['init', '--bare', bareRoot], { env: cleanGitEnv(), windowsHide: true });
    mkdirSync(join(workRoot, 'src'), { recursive: true });
    work(['init']);
    work(['config', 'user.email', 'orbit-tests@example.com']);
    work(['config', 'user.name', 'Orbit Tests']);
    writeFileSync(join(workRoot, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = true;\n');
    work(['add', '--', 'package.json', 'src/server.js']);
    work(['commit', '-m', 'base']);
    work(['remote', 'add', 'origin', bareRoot]);
    work(['push', '-u', 'origin', 'master']);

    // The "integrated run": a new commit with a clean relative import.
    writeFileSync(join(workRoot, 'src', 'helper.js'), 'export const helper = true;\n');
    writeFileSync(join(workRoot, 'src', 'server.js'), "import { helper } from './helper.js';\nexport const boot = helper;\n");
    work(['add', '--', 'src/helper.js', 'src/server.js']);
    work(['commit', '-m', 'integrated run commit']);
    const attributedCommit = work(['rev-parse', 'HEAD']).stdout.trim();

    // The boot-time defect this prompt fixes: git inspection is refused before
    // admission opens. With the posture fix, the finalizer must still publish.
    const runGit = unreadableGitRunner(workRoot);
    const publishResult = await publishAttributedFinalizationCommit({
      rowId: 6477,
      slug: 'fixture',
      attributedCommit,
      worktreePath: workRoot,
      projectConfig: { gitPublish: { mode: 'push-upstream', branch: 'master', remote: 'origin' } },
      runGit,
      // The production publisher, driven by real git against a real remote.
      publishCommit: ({ commitResult, projectConfig }) => publishAndInspectCommit({
        cwd: workRoot,
        commit: commitResult.commitHash,
        project: projectConfig,
        runGit: (args, _dir, options) => work(args, options),
      }),
      persistPushResult: () => {},
    });

    assert.notEqual(publishResult.decision, 'blocked', JSON.stringify(publishResult));
    assert.equal(publishResult.outcome?.state, 'SHIPPED', `commit must be on the remote: ${JSON.stringify(publishResult.outcome)}`);
    const remoteTip = execFileSync('git', ['--git-dir', bareRoot, 'rev-parse', 'master'], {
      env: cleanGitEnv(), encoding: 'utf8', windowsHide: true,
    }).trim();
    assert.equal(remoteTip, attributedCommit, 'the remote now contains the integrated commit — no manual git push was issued');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
