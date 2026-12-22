import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';

export const releaseTestNode = () => hostname().toLowerCase();
const nodeKey = node => createHash('sha256').update(String(node)).digest('hex');
const resultPath = (commonDir, node, commit) => join(commonDir, 'orbit-release-tests', nodeKey(node), `${commit}.json`);

// Git's common directory survives removal of an isolated Dispatch worktree.
// One atomic file per node/revision avoids lost updates between parallel gates.
export function recordReleaseTestResult(commonDir, { commit, node = releaseTestNode(), ...verdict }) {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('Release test result requires a source commit.');
  const path = resultPath(commonDir, node, commit);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  const result = { ...verdict, commit, node };
  writeFileSync(temporary, JSON.stringify(result));
  renameSync(temporary, path);
  return result;
}

export function lookupReleaseTestResult(commonDir, commits, node = releaseTestNode()) {
  let available;
  try { available = new Set(readdirSync(dirname(resultPath(commonDir, node, 'unused')))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  for (const commit of commits) {
    if (!available.has(`${commit}.json`)) continue;
    try {
      const result = JSON.parse(readFileSync(resultPath(commonDir, node, commit), 'utf8'));
      if (result.commit === commit && result.node === node) return { ...result, stale: commit !== commits[0] };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

// Breadth-first ancestry gives the nearest tested revision even at merges;
// timestamps and Git's topological traversal can prefer a much older side.
export function releaseTestAncestors(history) {
  const rows = String(history).trim().split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/));
  const parents = new Map(rows.map(([commit, ...values]) => [commit, values]));
  const queue = rows.length ? [rows[0][0]] : [], seen = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    for (const parent of parents.get(queue[index]) || []) {
      if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
    }
  }
  return queue;
}

export function releaseTestReadiness(result) {
  const blockers = [], warnings = [];
  if (result && (!result.ok || result.newFailures?.length || result.wedgedBatches?.length)) {
    const failures = (result.newFailures || []).map(item => `${item.file} — ${item.name}`);
    if (result.stale) {
      const failureCount = failures.length || result.wedgedBatches?.length || result.problems?.length || 1;
      warnings.push({ code: 'release_tests_stale', message: `Last test run (${result.commit.slice(0, 7)}) had ${failureCount} failure${failureCount === 1 ? '' : 's'}. Newer code will be tested during the build.`, failures });
    } else {
      // #8455: a failing result is a warning, never a blocker. The build re-runs
      // the release gate itself, so this result must not disable Build.
      warnings.push({ code: 'release_tests_failed', message: `Release tests failed on ${result.node} at ${result.commit.slice(0, 7)}: ${failures.join('; ') || result.problems?.join('; ') || 'gate failed'}.`, failures });
    }
  }
  if ((!result || result.stale) && !warnings.length) warnings.push({ code: 'release_tests_stale', message: result
    ? `Release tests on ${result.node} cover ${result.commit.slice(0, 7)}; newer commits have not been tested. Run release tests.`
    : 'No release test result covers this source history. Run release tests.' });
  return { blockers, warnings };
}

export function releaseBuildFailure(text) {
  const lines = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const failures = lines.filter(line => /UNBASELINED FAILURE/.test(line));
  return failures.length ? failures.slice(0, 3).join('\n') : lines.filter(line => /error|failed|fatal|exception/i.test(line)).at(-1) || lines.at(-1) || 'Build failed without diagnostic output.';
}
