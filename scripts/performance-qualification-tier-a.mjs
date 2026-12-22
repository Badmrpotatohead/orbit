#!/usr/bin/env node
import { spawnSync } from '../src/managed-child-process.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { QUALIFICATION_MODES_6803B } from './performance-recovery-release-authority-6803b.mjs';
import {
  captureCandidateIdentity,
  PERFORMANCE_QUALIFICATION_SCHEMA,
  REPO_ROOT,
} from './performance-qualification-core.mjs';

const DEFAULT_OUTPUT = path.join(REPO_ROOT, '.orbit', 'tmp', 'performance-qualification-tier-a.json');
const MAX_OUTPUT_BYTES = 64 * 1024;

function check(name, passed, detail = null) {
  return { name, passed: passed === true, detail };
}

function bounded(value) {
  const text = String(value || '');
  return text.length <= MAX_OUTPUT_BYTES ? text : text.slice(-MAX_OUTPUT_BYTES);
}

function sourceContains(root, relative, patterns) {
  const absolute = path.join(root, relative);
  if (!existsSync(absolute)) return false;
  const source = readFileSync(absolute, 'utf8');
  return patterns.every(pattern => pattern.test(source));
}

export function runTierA({
  root = REPO_ROOT,
  candidate = null,
  requireClean = false,
  skipHotpath = false,
  fixture = false,
} = {}) {
  if (skipHotpath && !fixture) throw new Error('Skipping the static hot-path gate is allowed only for explicit test fixtures.');
  const identity = candidate || captureCandidateIdentity({ root });
  const checks = [];

  checks.push(check(
    'covered-source-manifest',
    typeof identity.sourceDigest === 'string' && identity.sourceDigest.length === 64
      && Number(identity.coveredFileCount) > 20,
    { sourceDigest: identity.sourceDigest, fileCount: identity.coveredFileCount },
  ));
  checks.push(check(
    'candidate-cleanliness',
    !requireClean || identity.clean === true,
    { required: requireClean, clean: identity.clean, dirtyEntries: identity.dirtyEntries || [] },
  ));
  checks.push(check(
    'qualification-duration-floors',
    QUALIFICATION_MODES_6803B.routine.durationMs >= 5 * 60_000
      && QUALIFICATION_MODES_6803B.routine.minimumCycles >= 5
      && QUALIFICATION_MODES_6803B.release.durationMs >= 30 * 60_000
      && QUALIFICATION_MODES_6803B.release.minimumCycles >= 30,
    QUALIFICATION_MODES_6803B,
  ));
  checks.push(check(
    'existing-authority-composition',
    sourceContains(root, 'scripts/performance-recovery-release-authority-6803b.mjs', [
      /concurrent-launch-recovery-6801\.mjs/,
      /server-memory-retention-soak-6802\.mjs/,
      /performance-recovery-renderer-soak\.mjs/,
      /--candidate-only/,
    ]),
  ));
  checks.push(check(
    'hidden-renderer-authority',
    sourceContains(root, 'scripts/performance-recovery-renderer-soak-electron.mjs', [
      /show:\s*false/,
      /parent-acknowledged/,
      /sequenceRecoveries/,
      /lifecycleOwnerFailures/,
    ]),
  ));
  checks.push(check(
    'release-gate-wiring',
    sourceContains(root, 'package.json', [
      /gate:performance:release/,
      /performance:qualify:release/,
      /prepublish:release/,
    ]) && sourceContains(root, '.github/workflows/release.yml', [
      /performance_run_id/,
      /performance-release-authority-gate\.mjs/,
      /--candidate-root/,
    ]) && sourceContains(root, '.github/workflows/performance-release-authority.yml', [
      /performance:qualify:release/,
      /performance-release-authority-gate\.mjs/,
      /trusted-revalidation/,
      /upload-artifact@v4/,
    ]),
  ));

  const cleanlinessBlocked = requireClean && identity.clean !== true;
  let hotpath = {
    status: null,
    stdout: '',
    stderr: '',
    skipped: skipHotpath || cleanlinessBlocked,
    reason: cleanlinessBlocked ? 'dirty-candidate' : (skipHotpath ? 'fixture-request' : null),
  };
  if (!skipHotpath && !cleanlinessBlocked) {
    const result = spawnSync(process.execPath, [
      path.join(root, 'scripts', 'performance-hotpath-gate.mjs'),
      '--all',
      '--explain',
    ], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    hotpath = {
      status: result.status,
      signal: result.signal || null,
      error: result.error?.message || null,
      stdout: bounded(result.stdout),
      stderr: bounded(result.stderr),
      skipped: false,
    };
  }
  checks.push(check(
    'static-performance-hotpath-gate',
    fixture ? skipHotpath || hotpath.status === 0 : !cleanlinessBlocked && hotpath.status === 0,
    hotpath,
  ));
  const finalCandidate = fixture ? identity : captureCandidateIdentity({ root });
  checks.push(check(
    'candidate-stable-during-tier-a',
    String(finalCandidate.head || '') === String(identity.head || '')
      && String(finalCandidate.sourceDigest || '') === String(identity.sourceDigest || '')
      && finalCandidate.clean === identity.clean,
    {
      before: { head: identity.head, clean: identity.clean, sourceDigest: identity.sourceDigest },
      after: { head: finalCandidate.head, clean: finalCandidate.clean, sourceDigest: finalCandidate.sourceDigest },
    },
  ));

  const evidence = {
    schema: PERFORMANCE_QUALIFICATION_SCHEMA,
    tier: 'A',
    fixture: fixture === true,
    candidate: identity,
    finalCandidate,
    checks,
    passed: checks.every(entry => entry.passed),
  };
  return evidence;
}

function argument(argv, name, fallback = null) {
  const equals = argv.find(value => value.startsWith(name + '='));
  if (equals) return equals.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] || fallback : fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const outputPath = path.resolve(argument(argv, '--output', DEFAULT_OUTPUT));
  const fixture = argv.includes('--fixture');
  if (fixture && process.env.ORBIT_PERFORMANCE_TEST_FIXTURE !== '1') {
    throw new Error('--fixture requires ORBIT_PERFORMANCE_TEST_FIXTURE=1.');
  }
  const evidence = runTierA({
    root: REPO_ROOT,
    requireClean: argv.includes('--require-clean'),
    skipHotpath: argv.includes('--skip-hotpath'),
    fixture,
  });
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  process.stdout.write('PERFORMANCE_TIER_A ' + JSON.stringify({
    passed: evidence.passed,
    head: evidence.candidate.head,
    clean: evidence.candidate.clean,
    sourceDigest: evidence.candidate.sourceDigest,
    output: outputPath,
  }) + '\n');
  if (!evidence.passed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
