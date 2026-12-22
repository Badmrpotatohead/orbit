#!/usr/bin/env node
import { resolve } from 'node:path';
import { reconcileShippedCompletionEntries } from '../src/ship-divergence.js';

function option(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const projectPath = resolve(option('--project', process.cwd()));
const completionLogPath = resolve(option('--log', `${projectPath}/COMPLETION_LOG.md`));
const canonicalRef = option('--canonical-ref', 'refs/heads/master');
const originRef = option('--origin-ref', 'refs/remotes/origin/master');

const report = await reconcileShippedCompletionEntries({
  projectPath,
  completionLogPath,
  canonicalRef,
  originRef,
});

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
