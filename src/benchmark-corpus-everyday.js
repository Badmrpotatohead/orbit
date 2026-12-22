// Everyday corpus contribution (#8587): one rolled-up row for a finished Orbit
// run, built from the #8585 scorecard record. Fresh object, every field derived
// explicitly — never spread a source row. No prompt text, code, file or project
// names, intent, or tool argument values are read into the output: the prompt is
// reduced to a category by the corpus classifier, the files to a language by
// extension, the tool calls to a count of failed calls.

import { randomUUID } from 'node:crypto';
import { classifyLanguage } from './benchmark-corpus-classifier.js';
import {
  EVERYDAY_COMPLEXITIES,
  CORPUS_CONTRIBUTION_TYPE_EVERYDAY,
  validateEverydayContribution,
} from './benchmark-corpus-schema.js';
import { collectRunFailureReasons } from './agent-scorecard/fault.js';

// Failure codes Orbit already records that mean the run stopped making progress.
const STUCK_CODES = new Set(['stalled_timeout', 'stage_timeout', 'timeout', 'tool_loop_exhaustion']);

function timestampMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return NaN;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z';
  return Date.parse(iso);
}

export function everydayDurationBucket(startedAt, completedAt) {
  const ms = timestampMs(completedAt) - timestampMs(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const minutes = ms / 60_000;
  if (minutes < 1) return '<1m';
  if (minutes < 5) return '1-5m';
  if (minutes < 15) return '5-15m';
  if (minutes < 60) return '15-60m';
  if (minutes < 240) return '1-4h';
  return '4h+';
}

function label(value) {
  const text = String(value ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,79}$/.test(text) ? text : 'unknown';
}

/**
 * @param row        the queue row (timestamps and recorded failure reasons only)
 * @param scorecard  the buildRunScorecard() record for the same run
 */
export function extractEverydayContribution(row, scorecard, {
  toolErrorCount = 0,
  orbitVersion = '',
  fileNames = [],
  idFactory = randomUUID,
  now = () => new Date().toISOString(),
} = {}) {
  const version = String(orbitVersion || '').trim();
  const complexity = String(scorecard?.complexity || '').toLowerCase();
  const errors = Number(toolErrorCount);
  const contribution = {
    id: idFactory(),
    schemaVersion: 1,
    contributionType: CORPUS_CONTRIBUTION_TYPE_EVERYDAY,
    createdAt: now(),
    provider: label(scorecard?.provider),
    model: label(scorecard?.model),
    harness: label(scorecard?.harness),
    taskCategory: scorecard?.task_category,
    language: classifyLanguage(fileNames),
    complexity: EVERYDAY_COMPLEXITIES.includes(complexity) ? complexity : 'unknown',
    outcome: scorecard?.outcome,
    fault: scorecard?.outcome === 'shipped' ? null : (scorecard?.fault ?? 'unknown'),
    durationBucket: everydayDurationBucket(row?.started_at, row?.completed_at),
    stuck: collectRunFailureReasons(row).some((reason) => STUCK_CODES.has(reason.code)),
    toolErrorCount: Number.isFinite(errors) && errors >= 0 ? Math.floor(errors) : 0,
    orbitVersion: version,
  };
  return validateEverydayContribution(contribution);
}

/** Failed tool calls for one run, from the local #8585 tool-call record. Count only. */
export function countRunToolErrors(db, runId) {
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM agent_tool_calls WHERE run_id = ? AND result != 'ok'")
      .get(Number(runId));
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}
