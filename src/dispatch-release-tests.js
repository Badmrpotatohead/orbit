import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { execGitInWorker } from './git-executor.js';
import { createNightlyReleaseRunner } from './nightly-release-check.js';
import { lookupReleaseTestResult, recordReleaseTestResult, releaseTestReadiness, releaseTestAncestors } from '../scripts/lib/release-test-results.mjs';

import { supportsDispatchReadiness, dispatchReadinessUnsupported } from './dispatch-readiness-capability.js';

async function git(root, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CONFIG_COUNT|CONFIG_KEY_.*|CONFIG_VALUE_.*)$/.test(key)) delete env[key];
  const result = await execGitInWorker(root, args, { label: 'dispatch-release-tests', env });
  return String(result.stdout || '').trim();
}

// Readiness reports only the release tests for the origin tip that will be
// built. The node's own checkout (HEAD, behind, ahead, edits) is not read:
// builds run in a worktree pinned to the release ref (#8454).
export async function dispatchNodeReadiness({ projectRoot, projectConfig = {}, analyze } = {}) {
  const analysis = await analyze(projectRoot, projectConfig);
  const tip = analysis.remoteTip || analysis.result.head;
  const [common, history] = await Promise.all([
    git(projectRoot, ['rev-parse', '--git-common-dir']),
    git(projectRoot, ['rev-list', '--parents', tip]),
  ]);
  const tests = lookupReleaseTestResult(resolve(projectRoot, common), releaseTestAncestors(history));
  return { ...releaseTestReadiness(tests), tests, source: { tip } };
}

const running = new Map();
export function runDispatchReleaseTests({ projectRoot, projectConfig = {}, project, run = null }) {
  if (running.has(projectRoot)) return running.get(projectRoot);
  const task = (async () => {
    if (!existsSync(resolve(projectRoot, 'scripts/release-test-gate.mjs'))) throw new Error('This project has no release-test gate.');
    // Reuse the existing isolated test runner and dependency preparation. This
    // explicit action does not schedule an occurrence or run attribution.
    const runner = run || createNightlyReleaseRunner({ projectRoot, project,
      gatePath: fileURLToPath(new URL('../scripts/release-test-gate.mjs', import.meta.url)) });
    const result = await runner({ attribute: false,
      remote: projectConfig.gitPublish?.remote || projectConfig.git?.remote || 'origin',
      branch: projectConfig.gitPublish?.branch || projectConfig.git?.branch || 'master' });
    const common = await git(projectRoot, ['rev-parse', '--git-common-dir']);
    recordReleaseTestResult(resolve(projectRoot, common), { ...result.verdict, commit: result.commit });
    return result;
  })().finally(() => running.delete(projectRoot));
  running.set(projectRoot, task);
  return task;
}

export async function remoteDispatchReadiness(nodes, project, request) {
  return Promise.all(nodes.map(async node => {
    try {
      if (node.online === false) throw new Error('The node is offline.');
      if (!supportsDispatchReadiness(node)) throw new Error(dispatchReadinessUnsupported(node));
      const report = await request(node.nodeId, project, { operation: 'readiness' });
      if (!report.source) throw new Error(report.error || 'Build node does not support source readiness; update it and retry.');
      return { ...report, state: report.blockers?.length ? 'blocked' : 'ready', nodeId: node.nodeId, nodeLabel: node.nodeLabel };
    } catch (error) {
      return { nodeId: node.nodeId, nodeLabel: node.nodeLabel, state: 'unknown', blockers: [{ code: 'remote_readiness_failed', message: error.message }], warnings: [] };
    }
  }));
}
