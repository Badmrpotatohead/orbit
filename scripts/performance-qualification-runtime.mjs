#!/usr/bin/env node
import { spawn } from '../src/managed-child-process.js';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  captureCandidateIdentity,
  digestJson,
  PERFORMANCE_QUALIFICATION_SCHEMA,
  PERFORMANCE_TIERS,
  REPO_ROOT,
  validateQualificationEvidence,
} from './performance-qualification-core.mjs';
import { runTierA } from './performance-qualification-tier-a.mjs';

const DEFAULT_OUTPUT = path.join(REPO_ROOT, '.orbit', 'tmp', 'performance-qualification-tier-c.json');
const MAX_CAPTURE_BYTES = 128 * 1024;

function boundedAppend(current, chunk) {
  const combined = String(current || '') + String(chunk || '');
  return combined.length <= MAX_CAPTURE_BYTES ? combined : combined.slice(-MAX_CAPTURE_BYTES);
}

function argument(argv, name, fallback = null) {
  const equals = argv.find(value => value.startsWith(name + '='));
  if (equals) return equals.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] || fallback : fallback;
}

function normalizeTier(value) {
  const tier = String(value || '').trim().toUpperCase();
  if (!PERFORMANCE_TIERS[tier]) throw new Error('--tier must be B or C.');
  return tier;
}

export function composeQualificationEvidence({
  tier,
  candidate,
  tierA,
  runs,
  fixture = false,
  currentCandidate = candidate,
}) {
  const normalizedTier = normalizeTier(tier);
  const evidence = {
    schema: PERFORMANCE_QUALIFICATION_SCHEMA,
    authorityKind: 'exact-head-layered-performance-authority',
    tier: normalizedTier,
    fixture: fixture === true,
    partial: false,
    skipped: false,
    candidate,
    tierA,
    requirements: PERFORMANCE_TIERS[normalizedTier],
    runs,
    status: tierA?.passed === true
      && Array.isArray(runs)
      && runs.length === PERFORMANCE_TIERS[normalizedTier].starts.length
      && runs.every(run => run?.status === 'PASS')
      ? 'PASS'
      : 'FAIL',
  };
  const validation = validateQualificationEvidence(evidence, currentCandidate, { requiredTier: normalizedTier });
  evidence.status = validation.passed ? 'PASS' : 'FAIL';
  evidence.validation = validation;
  return evidence;
}

function runExistingAuthority({
  tier,
  startMode,
  outputDirectory,
  predecessorEvidenceSha256 = null,
}) {
  const requirements = PERFORMANCE_TIERS[tier];
  const evidencePath = path.join(outputDirectory, 'integrated-' + requirements.authorityMode + '-' + startMode + '.json');
  rmSync(evidencePath, { force: true });
  const started = performance.now();
  return new Promise(resolvePromise => {
    const child = spawn(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'performance-recovery-release-authority-6803b.mjs'),
      '--mode=' + requirements.authorityMode,
      '--output=' + evidencePath,
    ], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ORBIT_PERFORMANCE_QUALIFICATION_START_MODE: startMode,
        ORBIT_PERFORMANCE_QUALIFICATION_TIER: tier,
        ...(predecessorEvidenceSha256
          ? { ORBIT_PERFORMANCE_QUALIFICATION_PREDECESSOR_EVIDENCE_SHA256: predecessorEvidenceSha256 }
          : {}),
      },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (record) => {
      if (settled) return;
      settled = true;
      resolvePromise(record);
    };
    child.stdout.on('data', chunk => { stdout = boundedAppend(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = boundedAppend(stderr, chunk); });
    child.once('error', error => settle({
      startMode,
      predecessorEvidenceSha256,
      status: 'FAIL',
      exitCode: null,
      signal: null,
      durationMs: performance.now() - started,
      evidencePath,
      evidenceSha256: null,
      authority: null,
      stdout,
      stderr,
      error: error.message,
    }));
    child.once('close', (code, signal) => {
      let authority = null;
      let readError = null;
      try {
        authority = JSON.parse(readFileSync(evidencePath, 'utf8'));
      } catch (error) {
        readError = error.message;
      }
      settle({
        startMode,
        predecessorEvidenceSha256,
        status: code === 0 && authority?.overall?.status === 'PASS' ? 'PASS' : 'FAIL',
        exitCode: code,
        signal: signal || null,
        durationMs: performance.now() - started,
        evidencePath,
        evidenceSha256: authority ? digestJson(authority) : null,
        authority,
        stdout,
        stderr,
        error: readError,
      });
    });
  });
}

function writeEvidence(outputPath, evidence) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
}

async function main() {
  const argv = process.argv.slice(2);
  const tier = normalizeTier(argument(argv, '--tier', 'C'));
  const outputPath = path.resolve(argument(argv, '--output', DEFAULT_OUTPUT));
  const fixtureInputPath = argument(argv, '--fixture-input');

  if (fixtureInputPath) {
    if (process.env.ORBIT_PERFORMANCE_TEST_FIXTURE !== '1') {
      throw new Error('--fixture-input requires ORBIT_PERFORMANCE_TEST_FIXTURE=1.');
    }
    const fixtureInput = JSON.parse(readFileSync(path.resolve(fixtureInputPath), 'utf8'));
    const evidence = composeQualificationEvidence({
      tier,
      candidate: fixtureInput.candidate,
      tierA: fixtureInput.tierA,
      runs: fixtureInput.runs,
      fixture: true,
    });
    writeEvidence(outputPath, evidence);
    process.stdout.write('PERFORMANCE_RUNTIME_QUALIFICATION ' + JSON.stringify({
      tier,
      status: evidence.status,
      fixture: true,
      output: outputPath,
    }) + '\n');
    if (!evidence.validation.passed) process.exitCode = 1;
    return;
  }

  const candidate = captureCandidateIdentity({ root: REPO_ROOT });
  const tierA = runTierA({
    root: REPO_ROOT,
    candidate,
    requireClean: tier === 'C',
  });
  if (!tierA.passed) {
    const evidence = composeQualificationEvidence({ tier, candidate, tierA, runs: [] });
    writeEvidence(outputPath, evidence);
    process.stdout.write('PERFORMANCE_RUNTIME_QUALIFICATION ' + JSON.stringify({
      tier,
      status: evidence.status,
      output: outputPath,
      failures: evidence.validation.failures,
    }) + '\n');
    process.exitCode = 1;
    return;
  }

  const outputDirectory = path.join(path.dirname(outputPath), 'performance-qualification-' + tier.toLowerCase());
  mkdirSync(outputDirectory, { recursive: true });
  const runs = [];
  for (const startMode of PERFORMANCE_TIERS[tier].starts) {
    const candidateBefore = captureCandidateIdentity({ root: REPO_ROOT });
    process.stdout.write('PERFORMANCE_RUNTIME_START ' + JSON.stringify({ tier, startMode }) + '\n');
    const predecessorEvidenceSha256 = startMode === 'warm' ? runs[0]?.evidenceSha256 || null : null;
    const run = await runExistingAuthority({
      tier,
      startMode,
      outputDirectory,
      predecessorEvidenceSha256,
    });
    const candidateAfter = captureCandidateIdentity({ root: REPO_ROOT });
    run.candidateBefore = candidateBefore;
    run.candidateAfter = candidateAfter;
    run.candidateStable = candidateBefore.head === candidate.head
      && candidateBefore.sourceDigest === candidate.sourceDigest
      && candidateAfter.head === candidate.head
      && candidateAfter.sourceDigest === candidate.sourceDigest
      && (tier !== 'C' || (candidateBefore.clean === true && candidateAfter.clean === true));
    if (!run.candidateStable) run.status = 'FAIL';
    runs.push(run);
    process.stdout.write('PERFORMANCE_RUNTIME_COMPLETE ' + JSON.stringify({
      tier,
      startMode,
      status: run.status,
      durationMs: run.durationMs,
    }) + '\n');
    if (run.status !== 'PASS') break;
  }

  const finalCandidate = captureCandidateIdentity({ root: REPO_ROOT });
  const evidence = composeQualificationEvidence({ tier, candidate, tierA, runs, currentCandidate: finalCandidate });
  evidence.finalCandidate = finalCandidate;
  writeEvidence(outputPath, evidence);
  process.stdout.write('PERFORMANCE_RUNTIME_QUALIFICATION ' + JSON.stringify({
    tier,
    status: evidence.status,
    head: candidate.head,
    sourceDigest: candidate.sourceDigest,
    output: outputPath,
    failures: evidence.validation.failures,
  }) + '\n');
  if (!evidence.validation.passed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
