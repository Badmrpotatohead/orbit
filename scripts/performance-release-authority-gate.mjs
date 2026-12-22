#!/usr/bin/env node
import {
  existsSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  captureCandidateIdentity,
  REPO_ROOT,
  validateQualificationEvidence,
} from './performance-qualification-core.mjs';

const DEFAULT_EVIDENCE = path.join(REPO_ROOT, '.orbit', 'performance-authority', 'tier-c.json');

function argument(argv, name, fallback = null) {
  const equals = argv.find(value => value.startsWith(name + '='));
  if (equals) return equals.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] || fallback : fallback;
}

export function verifyPerformanceReleaseEvidence({
  evidence,
  currentCandidate,
}) {
  return validateQualificationEvidence(evidence, currentCandidate, { requiredTier: 'C' });
}

async function main() {
  const configured = argument(
    process.argv.slice(2),
    '--evidence',
    process.env.ORBIT_PERFORMANCE_RELEASE_EVIDENCE || DEFAULT_EVIDENCE,
  );
  const candidateRoot = path.resolve(argument(
    process.argv.slice(2),
    '--candidate-root',
    process.env.ORBIT_PERFORMANCE_CANDIDATE_ROOT || REPO_ROOT,
  ));
  const evidencePath = path.resolve(configured);
  if (!existsSync(evidencePath)) {
    throw new Error('Tier C performance evidence is missing: ' + evidencePath);
  }

  let evidence;
  try {
    evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  } catch (error) {
    throw new Error('Tier C performance evidence is unreadable or truncated: ' + error.message);
  }
  const currentCandidate = captureCandidateIdentity({ root: candidateRoot });
  const result = verifyPerformanceReleaseEvidence({ evidence, currentCandidate });
  if (!result.passed) {
    process.stderr.write('PERFORMANCE_RELEASE_GATE FAIL\n');
    for (const failure of result.failures) process.stderr.write('- ' + failure + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write('PERFORMANCE_RELEASE_GATE PASS ' + JSON.stringify({
    head: result.candidateHead,
    sourceDigest: result.sourceDigest,
    evidence: evidencePath,
  }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stderr.write('PERFORMANCE_RELEASE_GATE FAIL\n- ' + (error?.message || error) + '\n');
    process.exitCode = 1;
  }
}
