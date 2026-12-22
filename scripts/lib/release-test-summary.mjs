// One owner for the release-tests evidence file.
//
// The Windows installer and the macOS release script both write
// `dist/RELEASE-TESTS-<version>.md` through the release gate, and
// `scripts/publish-release.mjs` refuses to attach a draft without it. Three
// readers of one format is exactly the shape that drifts, so the path, the
// renderer, the parser, and the publish verdict live here and nowhere else.
//
// The file is deliberately machine-readable in its header block: every line
// before the first `## ` heading is `Key: value`, and `Result:` carries a closed
// vocabulary. A summary that does not parse is not a passing summary — the
// publisher fails closed on an unknown result rather than guessing.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RELEASE_TEST_RESULTS = Object.freeze(['PASS', 'FAIL', 'SKIPPED']);

/** `dist/RELEASE-TESTS-<version>.md`, next to `dist/RELEASE-NOTES-<version>.md`. */
export function releaseTestSummaryPath(root, version) {
  return join(root, 'dist', `RELEASE-TESTS-${String(version ?? '').trim()}.md`);
}

export function releaseTestSummaryName(version) {
  return `RELEASE-TESTS-${String(version ?? '').trim()}.md`;
}

function durationText(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.round((total % 60000) / 1000);
  if (minutes <= 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Render the passing/failing summary the gate writes after a real run.
 *
 * `newFailures` are the failures that are NOT in scripts/test-failure-baseline.json;
 * they are the only reason a release run fails, so they are listed by name.
 */
export function renderReleaseTestSummary({
  version,
  generatedAt = new Date().toISOString(),
  result,
  files = 0,
  filesOnDisk = 0,
  passed = 0,
  failed = 0,
  baselinedFailures = [],
  newFailures = [],
  wedgedOrCrashedBatches = 0,
  durationMs = 0,
  command = '',
  knownBaselineFailures = 0,
  platform = '',
  runtime = '',
} = {}) {
  const verdict = String(result || '').toUpperCase();
  if (!RELEASE_TEST_RESULTS.includes(verdict)) {
    throw new Error(`Release tests summary needs a result from ${RELEASE_TEST_RESULTS.join(', ')}; got ${JSON.stringify(result)}.`);
  }
  const lines = [
    `# Orbit release tests — ${version}`,
    '',
    `Result: ${verdict}`,
    `Version: ${version}`,
    `Generated: ${generatedAt}`,
    `Platform: ${platform}`,
    `Runtime: ${runtime}`,
    `Files: ${files}`,
    `Files on disk: ${filesOnDisk}`,
    `Passed: ${passed}`,
    `Failed: ${failed}`,
    `Baselined failures: ${baselinedFailures.length}`,
    `New failures: ${newFailures.length}`,
    `Wedged or crashed batches: ${wedgedOrCrashedBatches}`,
    `Duration: ${durationText(durationMs)}`,
    `Duration ms: ${Math.round(Number(durationMs) || 0)}`,
    `Known baseline failures: ${knownBaselineFailures}`,
    `Command: ${command}`,
    '',
  ];
  if (verdict === 'FAIL') {
    lines.push(
      'The release test gate ran the CI `test:default` file set against this version and',
      'found failures that are NOT in `scripts/test-failure-baseline.json`. Packaging stopped.',
      '',
    );
  } else {
    lines.push(
      'The release test gate ran the CI `test:default` file set against this version.',
      'Every failure observed is already listed in `scripts/test-failure-baseline.json`.',
      '',
    );
  }
  lines.push('## New failures', '');
  if (newFailures.length === 0) lines.push('- none');
  else for (const entry of newFailures) lines.push(`- ${entry.file} — ${entry.name}`);
  lines.push('', '## Baselined failures', '');
  if (baselinedFailures.length === 0) lines.push('- none');
  else for (const entry of baselinedFailures) lines.push(`- ${entry.file} — ${entry.name}`);
  lines.push(
    '',
    '## How to read this',
    '',
    '- `Passed` and `Failed` count per-test results reported by the runner, not files.',
    '- A baselined failure is a known-failing test recorded in `scripts/test-failure-baseline.json`;',
    '  it does not fail the gate. A new failure does, and so does a wedged or crashed batch,',
    '  because a batch that never reported its results has no evidence to forgive.',
    '',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Render the emergency-override summary.
 *
 * This file is the record that lets `publish-release.mjs` proceed without test
 * evidence, so it must never be mistakable for a pass: the result vocabulary and
 * the literal words "tests skipped" are both present.
 */
export function renderSkippedReleaseTestSummary({
  version,
  generatedAt = new Date().toISOString(),
  reason = 'ORBIT_SKIP_RELEASE_TESTS=1 with an interactive confirmation',
  confirmedBy = '',
  files = 0,
  command = '',
} = {}) {
  return `${[
    `# Orbit release tests — ${version}`,
    '',
    'Result: SKIPPED',
    `Version: ${version}`,
    `Generated: ${generatedAt}`,
    `Files: ${files}`,
    'Passed: 0',
    'Failed: 0',
    'Baselined failures: 0',
    'New failures: 0',
    'Wedged or crashed batches: 0',
    'Duration: 0s',
    'Duration ms: 0',
    `Command: ${command}`,
    '',
    '**tests skipped** — the release test gate did NOT run against this version. The operator',
    `override was used (${reason})${confirmedBy ? ` on ${confirmedBy}` : ''}. This build shipped without the CI`,
    '`test:default` test set, and `publish-release.mjs` will attach it to a draft only because',
    'this file records the override.',
    '',
  ].join('\n')}\n`;
}

function toCount(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Parse the header block. Unknown or missing `Result` is `UNKNOWN`, never a pass. */
export function parseReleaseTestSummary(text) {
  const fields = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('## ')) break;
    const match = line.match(/^([A-Za-z][A-Za-z ]*):\s*(.*)$/);
    if (match) fields[match[1].trim().toLowerCase()] = match[2].trim();
  }
  const raw = String(fields.result || '').toUpperCase();
  return {
    result: RELEASE_TEST_RESULTS.includes(raw) ? raw : 'UNKNOWN',
    rawResult: fields.result || '',
    version: fields.version || '',
    generatedAt: fields.generated || '',
    platform: fields.platform || '',
    runtime: fields.runtime || '',
    files: toCount(fields.files),
    passed: toCount(fields.passed),
    failed: toCount(fields.failed),
    baselinedFailures: toCount(fields['baselined failures']),
    newFailures: toCount(fields['new failures']),
    wedgedOrCrashedBatches: toCount(fields['wedged or crashed batches']),
    duration: fields.duration || '',
    skipped: /tests skipped/i.test(String(text ?? '')),
    fields,
  };
}

/**
 * The publisher's verdict on one version's evidence file.
 *
 * Fails closed: a missing, unreadable, version-mismatched, unknown-result, or
 * failure-recording summary all refuse. Only `Result: PASS` (with zero new
 * failures and no wedged batch) or `Result: SKIPPED` (the recorded override)
 * allow a draft to be assembled.
 */
export function judgeReleaseTestSummary({ root, version }) {
  const expected = String(version ?? '').trim();
  const path = releaseTestSummaryPath(root, expected);
  const name = releaseTestSummaryName(expected);
  if (!expected) {
    return { ok: false, override: false, reason: 'no-version', path, message: 'the release has no version, so its release-test evidence cannot be located.' };
  }
  if (!existsSync(path)) {
    return {
      ok: false,
      override: false,
      reason: 'missing',
      path,
      message: `dist/${name} is missing: no release-test evidence exists for ${expected}. Run the release gate (npm run test:release-gate) before publishing, or use the recorded override.`,
    };
  }
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { ok: false, override: false, reason: 'unreadable', path, message: `dist/${name} could not be read: ${error.message}` };
  }
  const parsed = parseReleaseTestSummary(text);
  if (parsed.version && parsed.version !== expected) {
    return {
      ok: false,
      override: false,
      reason: 'version-mismatch',
      path,
      parsed,
      message: `dist/${name} is evidence for version ${parsed.version}, not ${expected}.`,
    };
  }
  if (parsed.result === 'SKIPPED') {
    return {
      ok: true,
      override: true,
      reason: 'skipped',
      path,
      parsed,
      message: `dist/${name} records that tests skipped (operator override, ${parsed.generatedAt || 'no timestamp found'}).`,
    };
  }
  if (parsed.result !== 'PASS') {
    return {
      ok: false,
      override: false,
      reason: parsed.result === 'FAIL' ? 'failed' : 'unknown-result',
      path,
      parsed,
      message: parsed.result === 'FAIL'
        ? `dist/${name} shows ${plural(parsed.newFailures, 'unbaselined failure')} and ${plural(parsed.wedgedOrCrashedBatches, 'wedged or crashed batch')}: this version did not pass the release tests.`
        : `dist/${name} does not state a readable Result (found ${JSON.stringify(parsed.rawResult)}); expected PASS or SKIPPED.`,
    };
  }
  if (parsed.newFailures > 0 || parsed.wedgedOrCrashedBatches > 0) {
    return {
      ok: false,
      override: false,
      reason: 'failures-recorded',
      path,
      parsed,
      message: `dist/${name} says PASS but also records ${plural(parsed.newFailures, 'new failure')} and ${plural(parsed.wedgedOrCrashedBatches, 'wedged or crashed batch')}; the file contradicts itself.`,
    };
  }
  return {
    ok: true,
    override: false,
    reason: 'passed',
    path,
    parsed,
    message: `dist/${name} records ${plural(parsed.files, 'file')} run, ${plural(parsed.baselinedFailures, 'baselined failure')}, none new.`,
  };
}
