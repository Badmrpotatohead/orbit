import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';
import { formatPrePushFailureSummary } from '../scripts/pre-push-failure-summary.mjs';

test('ledger-only failure prints its bind command without unrelated gate hints', () => {
  const summary = formatPrePushFailureSummary(
    '\\n  - Prompt-number ledger gate',
    '8419',
    '0123456789abcdef0123456789abcdef01234567',
  );

  assert.match(summary, /Prompt-number ledger gate/);
  assert.match(summary, /npm run git:claim -- --project orbit --number 8419 --bind-commit 0123456789abcdef0123456789abcdef01234567/);
  assert.doesNotMatch(summary, /Route-auth inventory/);
  assert.doesNotMatch(summary, /Performance hot-path/);
  assert.match(summary, /skips ALL gates, not just the failing gate/);
});

// Git uses /bin/sh on macOS, where Bash 3.2 must parse this substitution too.
// Windows has no system /bin/sh; the formatter contract above remains portable.
test('the complete pre-push hook parses in the system POSIX shell', { skip: process.platform === 'win32' }, () => {
  const hook = fileURLToPath(new URL('../.githooks/pre-push', import.meta.url));
  const result = spawnSync('/bin/sh', ['-n', hook], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('the real ledger substitution selects the exact prompt commit on macOS sh', { skip: process.platform === 'win32' }, () => {
  const hook = readFileSync(new URL('../.githooks/pre-push', import.meta.url), 'utf8');
  const start = hook.indexOf('LEDGER_PROMPT_COMMIT_SHA=$(while');
  const end = hook.indexOf('    done)', start) + '    done)'.length;
  assert.ok(start >= 0 && end > start);
  mkdirSync('.orbit/tmp', { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), '.orbit/tmp/prepush-shell-'));
  const ranges = join(directory, 'ranges.txt');
  writeFileSync(ranges, 'fixture-range\n');
  const expected = '0123456789abcdef0123456789abcdef01234567';
  const script = `
git() {
  printf '%s\\t%s\\n' other '[Orbit] Prompt #84230 — unrelated' '${expected}' '[Orbit] Prompt #8423 — hook repair'
}
${hook.slice(start, end)}
printf '%s\\n' "$LEDGER_PROMPT_COMMIT_SHA"
`;
  const result = spawnSync('/bin/sh', ['-c', script], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, LEDGER_PROMPT_NUMBER: '8423', PUSH_RANGES_FILE: ranges, TAB: '\t' },
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.stdout.trim(), expected);
});
