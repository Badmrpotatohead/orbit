import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
const dashboardSource = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const devtoolsSource = await readFile(new URL('../src/routes/devtools.js', import.meta.url), 'utf8');

test('Claude /usage rate-limit response has a fixed persisted cooldown', () => {
  assert.match(serverSource, /CLAUDE_USAGE_RATE_LIMIT_COOLDOWN_MS = 60 \* 60 \* 1000/);
  assert.match(serverSource, /quota-claude-cooldown\.json/);
  assert.match(serverSource, /reason: 'rate_limited'/);
  assert.match(serverSource, /function _isClaudeUsageRateLimitResponse[\s\S]*usage endpoint is rate limited/i);
  assert.match(serverSource, /if \(_isClaudeUsageRateLimitResponse\(message\)\) _armClaudeUsageRateLimitCooldown\(\)/);
});

test('every Claude probe path honors a restored rate-limit cooldown', () => {
  const refreshStart = serverSource.indexOf('async function refreshClaudeQuotaFromCLI');
  const rateLimitGate = serverSource.indexOf('probe suppressed by persisted rate-limit cooldown', refreshStart);
  const onDemandBypass = serverSource.indexOf("reason === 'on-demand' && _claudeUsageBackoffUntil", refreshStart);
  assert.ok(rateLimitGate > refreshStart, 'rate-limit gate must be inside the shared refresh path');
  assert.ok(rateLimitGate < onDemandBypass, 'rate-limit gate must run before the ordinary manual-backoff bypass');
  assert.match(serverSource, /function startClaudeUsageScheduler\(\) \{[\s\S]*?_loadClaudeUsageRateLimitCooldown\(\);[\s\S]*?claude quota boot poll/);
  assert.match(serverSource, /CLAUDE_USAGE_POLL_INTERVAL_MS = 15 \* 60 \* 1000/);
});

test('quota API and desktop card expose and disable active rate-limit cooldowns', () => {
  assert.match(devtoolsSource, /rateLimitCooldownUntil/);
  assert.match(devtoolsSource, /rateLimitCooldownActive/);
  assert.match(dashboardSource, /Rate limited — next check at/);
  assert.match(dashboardSource, /const disabled = refreshing \|\| !!cooldownUntil/);
  assert.match(dashboardSource, /_quotaClaudeRateLimitCooldownUntil/);
});
