import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildCompletionNotes, sanitizeCompletionNotes, summarizePushStatus } from '../src/completion-log.js';

const dirtyCodexNotes = [
  'Implemented the requested change.',
  '\u001b[49;220H',
  '{"type":"item.completed","item":{"type":"command_execution","output":"fatal: The current branch master has no upstream branch."}}',
  '{"type":"output","aggregated_output":"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\\nraw terminal dump","exit_code":0}',
  'Exit code: 1',
  'Wall time: 0.3 seconds',
  'Output:',
  'fatal: The current branch master has no upstream branch.',
  'error: raw git error line',
  'hint: raw git hint line',
  'C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe -NoProfile',
  '-Command Invoke-WebRequest https://example.invalid',
  'To push the current branch and set the remote as upstream, use',
  'use',
  'git push --set-upstream origin master',
  'To have this happen automatically fo',
  'Traceback (most recent call last):',
  '  File "runner.py", line 42, in <module>',
  'Exception: should remain in raw run log',
].join('\n');

const clean = sanitizeCompletionNotes(dirtyCodexNotes, { maxLength: 1000 });

assert.match(clean, /Implemented the requested change\./);
assert.match(clean, /push failed: current branch has no upstream branch\./);
assert.match(clean, /details remain in the run log/i);
assert.doesNotMatch(clean, /\u001b|\x1b/);
assert.doesNotMatch(clean, /"type":"item\.completed"/);
assert.doesNotMatch(clean, /aggregated_output/);
assert.doesNotMatch(clean, /"output":"fatal:/);
assert.doesNotMatch(clean, /C:\\\\Windows\\\\System32\\\\WindowsPowerShell/);
assert.doesNotMatch(clean, /Invoke-WebRequest/);
assert.doesNotMatch(clean, /^error:/m);
assert.doesNotMatch(clean, /^hint:/m);
assert.doesNotMatch(clean, /git push --set-upstream origin master/);
assert.doesNotMatch(clean, /To push the current branch/);
assert.doesNotMatch(clean, /To have this happen automatically fo/);
assert.doesNotMatch(clean, /Traceback \(most recent call last\):/);
assert.doesNotMatch(clean, /File "runner\.py"/);

function assertNoCodexNoise(value) {
  assert.doesNotMatch(value, /"exit_code"\s*:/);
  assert.doesNotMatch(value, /"status"\s*:\s*"(?:completed|in_progress)"/);
  assert.doesNotMatch(value, /aggregated_output/);
  assert.doesNotMatch(value, /C:\\\\Sivants Projects\\\\/);
  assert.doesNotMatch(value, /LF will be replaced by CRLF/);
  assert.doesNotMatch(value, /◆\s*CPU\s+\d+\s+cores/);
  assert.doesNotMatch(value, /SUCCESS: The process with PID \d+/);
  assert.doesNotMatch(value, /\\+"'/);
  assert.doesNotMatch(value, /\\{3,}"/);
}

const codexJsonlContaminatedNotes = [
  's/pipeline.js\', LF will be replaced by CRLF the next time Git touches it',
  ' ◆ CPU 24 cores — 24 rayon threads on P-cores [QoS: USER_INITIATED]',
  '","exit_code":0,"status":"completed"}}',
  't and push so the tree is clean."}}',
  'yId(\'\\"\'Eastern Standard Time\'); [System.TimeZoneInfo]::ConvertTime((Get-Date), \\"\'$tz).ToString(\'\\"\'yyyy-MM-ddTHH:mm:sszzz\')\\"","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
  '\\"\'$env:MEMTRACE_PRECOMMIT=\'\\"\'off\'; git add COMPLETION_LOG.md; git commit -m \\\\\\"docs: record prompt #1738 completion\\\\\\""',
  '","aggregated_output":"[master 12e3cbc] docs: record prompt #1738 completion\\nwarning: in the working copy of \'COMPLETION_LOG.md\', LF will be replaced by CRLF the next time Git touches it\\n ◆ CPU 24 cores — 24 rayon threads on P-cores [QoS: USER_INITIATED]\\n","exit_code":0,"status":"completed"}}',
  'C:\\\\Sivants Projects\\\\Orbit\\\\src\\\\modules\\\\pipeline.js:991: const data = Array.isArray(payload) ? payload : (payload.items || []);',
  'SUCCESS: The process with PID 44456 (child process of PID 18448) has been terminated.',
  'Removed raw JSON event stream, terminal control sequences, Windows path fragments from completion notes; details remain in the run log.',
].join('\n');

const codexCleaned = sanitizeCompletionNotes(codexJsonlContaminatedNotes, { maxLength: 4000 });
assert.match(codexCleaned, /Removed raw .*completion notes/i);
assertNoCodexNoise(codexCleaned);

const unchangedCleanNotes = 'Normalized `/queue/all` handling so both array and object responses render correctly again, and kept the capped-state note intact when the server returns the object shape. Verified the pipeline module parses cleanly with `node --check src/modules/pipeline.js`.';
assert.equal(sanitizeCompletionNotes(unchangedCleanNotes), unchangedCleanNotes);

try {
  const completionLog = readFileSync(new URL('../COMPLETION_LOG.md', import.meta.url), 'utf8');
  const prompt1738 = completionLog.match(/## PROMPT #1738\b[\s\S]*?(?=\n---\n|\n## PROMPT #|$)/)?.[0] || '';
  if (prompt1738) assertNoCodexNoise(sanitizeCompletionNotes(prompt1738, { maxLength: 8000 }));
} catch {
  // The sanitizer unit test can still run in packaged/test fixtures without a project log.
}

const pushFailed = summarizePushStatus({
  status: 'failed',
  stderr: [
    'fatal: The current branch master has no upstream branch.',
    'To push the current branch and set the remote as upstream, use',
    '    git push --set-upstream origin master',
  ].join('\n'),
});
assert.equal(pushFailed, 'Committed locally; push failed: The current branch master has no upstream branch.');
assert.doesNotMatch(pushFailed, /git push --set-upstream/);

assert.equal(
  summarizePushStatus({ status: 'pushed', branch: 'master' }),
  'Pushed current branch to origin/master',
);
assert.equal(
  summarizePushStatus({ status: 'missing_origin' }),
  'Committed locally; push skipped because origin is missing',
);
assert.equal(
  summarizePushStatus({ status: 'no_commit', reason: 'no changes detected' }),
  'No commit created: no changes detected',
);

const longNotes = sanitizeCompletionNotes(`ok\n${'x'.repeat(9000)}`);
assert.ok(longNotes.length <= 8000, `default sanitizer limit exceeded: ${longNotes.length}`);
assert.match(longNotes, / \[truncated\]$/);

const jsonlOnly = sanitizeCompletionNotes('{"type":"output","aggregated_output":"noisy output","exit_code":0}');
assert.equal(jsonlOnly, 'Run completed. See orbit.log for full output.');

const contaminatedRecentNote = [
  'ompt #1911\',\'Fix CLI stream historical\' -Context 1,4\\\"",,',
  '\'; git status --short\\\"",,',
  '2026-05-12T04:02:21.746845Z ERROR codex_core::tools::router: error=Exit code: 1',
  '◆ Fortress runner — mode=Default leaf=None category=None retry=3',
  '$env:MEMTRACE_PREPUSH=\'off\'; git push origin master\\\"",,',
  '- catch-up SSE events marked replay:true',
  '- dashboard chunk writing uses requestAnimationFrame FIFO',
  '- live event cancellation on close/reconnect',
  '- verification passed',
  'Removed raw JSON event stream, terminal control sequences, Git advice block, command output dump, Windows path fragments, PowerShell command text from completion notes; details remain in the run log.',
].join('\n');

const contaminatedCleaned = buildCompletionNotes({
  sessionResult: contaminatedRecentNote,
  status: '✅ Shipped',
  filesChanged: 'src/routes/agent.js, src/server.js, src/dashboard.html',
  commitHash: '82a0be5',
});
assert.match(contaminatedCleaned, /catch-up SSE events marked replay:true/);
assert.match(contaminatedCleaned, /dashboard chunk writing uses requestAnimationFrame FIFO/);
assert.match(contaminatedCleaned, /live event cancellation on close\/reconnect/);
assert.match(contaminatedCleaned, /verification passed/);
assert.doesNotMatch(contaminatedCleaned, /git status|git push|codex_core|Fortress runner|MEMTRACE_PREPUSH|Removed raw/i);

const handoffWins = buildCompletionNotes({
  sessionResult: [
    'noisy earlier text git status --short\\\"",,',
    '<!-- ORBIT_HANDOFF_BEGIN v1 -->',
    'Prompt: #1931 - Repair completion note cleanup',
    'Status: applied',
    'Files changed:',
    '  - src/completion-log.js',
    '  - scripts/test-completion-note-sanitizer.mjs',
    'Verification run by agent:',
    '  - [PASS] node scripts/test-completion-note-sanitizer.mjs',
    '<!-- ORBIT_HANDOFF_END v1 -->',
  ].join('\n'),
  status: '✅ Shipped',
  filesChanged: 'raw transcript should not win',
  commitHash: 'abc1234',
});
assert.match(handoffWins, /Prompt: #1931 - Repair completion note cleanup/);
assert.match(handoffWins, /src\/completion-log\.js/);
assert.match(handoffWins, /\[PASS\] node scripts\/test-completion-note-sanitizer\.mjs/);
assert.doesNotMatch(handoffWins, /git status|raw transcript should not win/);

const fallbackNotes = buildCompletionNotes({
  sessionResult: '{"type":"output","aggregated_output":"raw dump","exit_code":0}',
  status: '✅ Shipped',
  filesChanged: ['src/completion-log.js', 'src/server.js'],
  verification: ['node --check src/server.js', 'node scripts/test-completion-note-sanitizer.mjs'],
  commitHash: 'abc1234',
});
assert.equal(
  fallbackNotes,
  'Status: ✅ Shipped. Files changed: src/completion-log.js, src/server.js. Verification: node --check src/server.js, node scripts/test-completion-note-sanitizer.mjs. Commit: abc1234.',
);
assert.ok(fallbackNotes.length < 220);
assert.doesNotMatch(fallbackNotes, /aggregated_output|exit_code|raw dump/);

console.log('completion note sanitizer checks passed');
