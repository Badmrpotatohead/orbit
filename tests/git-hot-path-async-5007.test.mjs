import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runPrePullGitWithAttribution } from '../src/pre-pull-instrumentation.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = readFileSync(join(root, 'src', 'server.js'), 'utf8');

function block(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('hot paths contain no direct execSync git invocation', () => {
  assert.doesNotMatch(source, /execSync\(\s*['"`]git\b/);
  assert.doesNotMatch(source, /require\(['"]child_process['"]\)\.execSync\(\s*['"`]git\b/);
});

test('git-finalize uses bounded async spawn and no synchronous child process', () => {
  const finalization = block(
    'function _runFinalizationGitAsync(',
    '// #4367 — COMPLETION_LOG_AUTOCOMMIT_FILES',
  );
  assert.match(finalization, /spawn\('git', args/);
  assert.match(finalization, /setTimeout\(\(\) =>/);
  assert.match(finalization, /options\.timeout \|\| 15000/);
  assert.doesNotMatch(finalization, /spawnSync|execSync|execFileSync/);
  assert.doesNotMatch(finalization, /setHeavyOp|clearHeavyOp/);
});

test('pre-pull remains on its existing async spawnAgent path', () => {
  const prePull = block(
    'async function _runPrePullGit(',
    'const PRE_PULL_AUTOSTASH_RE',
  );
  assert.match(prePull, /runPrePullGitWithAttribution/);
  assert.match(prePull, /spawnGit: spawnAgent/);
  assert.doesNotMatch(prePull, /spawnSync|execSync|execFileSync/);
  assert.doesNotMatch(prePull, /setHeavyOp|clearHeavyOp/);
});

test('pre-pull async wait yields the loop and is not registered as a blocking heavy op', async () => {
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 2);
  try {
    const result = await runPrePullGitWithAttribution({
      args: ['rev-parse', 'HEAD'],
      projectRoot: root,
      timeoutMs: 100,
      label: 'git-head:test',
      spawnGit: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { code: 0, stdout: 'abc123\n', stderr: '' };
      },
      setHeavyOp: () => { throw new Error('async git must not claim the event-loop heavy-op slot'); },
      clearHeavyOp: () => { throw new Error('async git must not claim the event-loop heavy-op slot'); },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'abc123\n');
    assert.ok(ticks > 0, 'event loop should continue ticking while git is awaited');
  } finally {
    clearInterval(ticker);
  }
});

test('deploy HEAD poll, PTY git probes, and prompt-number floor do not block', () => {
  const deployPoller = block('async function startDeployPoller()', '// #3195 hotfix');
  assert.match(deployPoller, /await _runFinalizationGitAsync/);
  assert.doesNotMatch(deployPoller, /spawnSync|execSync|execFileSync/);

  const ptySpawn = block('async function spawnAgentPtyAsChild(', 'function captureServerException');
  assert.match(ptySpawn, /await execFileAsync\('git'/);
  assert.doesNotMatch(ptySpawn, /execSync\(\s*['"`]git\b/);

  const floorSource = block('function _getPromptNumberGitNums(', '// THE single shared floor helper');
  assert.match(floorSource, /_primeGitTagNumberCache/);
  assert.match(floorSource, /_getCachedGitTagNums/);
  assert.doesNotMatch(floorSource, /execSync|spawnSync|execFileSync/);
});
