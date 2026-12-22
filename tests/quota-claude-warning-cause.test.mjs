import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractQuotaUsageCard(source) {
  const name = '_quotaUsageCard';
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const end = source.indexOf('\nfunction _quotaNormalizeAgyModels(', start);
  assert.notEqual(end, -1, `${name} should have a stable next-function boundary`);
  return source.slice(start, end);
}

const render = new Function(`
  const QD_ZONE = { safe: { text: '#000' } };
  const esc = value => String(value ?? '');
  const _quotaFinite = value => Number.isFinite(Number(value));
  const _quotaPct = value => Math.round(Number(value) || 0);
  const _quotaUsageZone = () => 'safe';
  const _quotaClaudeStatusActions = () => '';
  const _quotaCodexStatusActions = () => '';
  const _quotaProviderHead = () => '';
  const _quotaLiveStatus = () => '';
  const _quotaCodexHasUsage = () => true;
  const _quotaErrorCard = () => '';
  const _quotaBarHtml = () => '';
  const _quotaChip = () => '';
  const _quotaCountdown = () => '';
  const _quotaTsMs = value => value == null ? null : Number(value);
  const _quotaElapsed = () => 'recently';
  const _quotaClockLabel = () => 'later';
  const _quotaClaudeRateLimitCooldownUntil = data => {
    const value = Number(data?.probeStatus?.rateLimitCooldownUntil);
    return Number.isFinite(value) && value > Date.now() ? value : null;
  };
  ${extractQuotaUsageCard(dashboard)}
  return _quotaUsageCard;
`)();

function claudeData(probeStatus = {}) {
  return {
    model: 'Max',
    lastUpdated: Date.now(),
    fiveHour: { usedPct: 20, resetsAt: null },
    sevenDay: { usedPct: 40, resetsAt: null },
    probeStatus,
  };
}

test('plain stale timeout shows only the light last-known line', () => {
  const html = render('claude', claudeData({
    lastFailureReason: 'timeout',
    backoffActive: false,
    backoffUntil: null,
    rateLimitCooldownUntil: null,
  }), { forceStale: true });

  assert.match(html, /Showing last-known usage — last probe timed out/);
  assert.doesNotMatch(html, /Claude Code may be throttling/);
  assert.doesNotMatch(html, /<code>\/login<\/code>/);
});

test('real backoff and rate-limit cooldown retain the heavy login warning', () => {
  const staleTs = Date.now() - 25 * 60 * 1000;
  const backoffHtml = render('claude', {
    ...claudeData({ backoffActive: true }),
    lastUpdated: staleTs,
  }, {});
  assert.match(backoffHtml, /Claude Code may be throttling/);
  assert.match(backoffHtml, /<code>\/login<\/code>/);

  const cooldownHtml = render('claude', {
    ...claudeData({
      backoffActive: false,
      rateLimitCooldownUntil: Date.now() + 60_000,
    }),
    lastUpdated: staleTs,
  }, {});
  assert.match(cooldownHtml, /Claude Code may be throttling/);
});

test('recent backoff or rate-limit cooldown omits the heavy login warning', () => {
  const recentTs = Date.now() - 3 * 60 * 1000;
  const backoffHtml = render('claude', {
    ...claudeData({ backoffActive: true }),
    lastUpdated: recentTs,
  }, {});
  assert.match(backoffHtml, /Showing last-known usage/);
  assert.doesNotMatch(backoffHtml, /Claude Code may be throttling/);
  assert.doesNotMatch(backoffHtml, /<code>\/login<\/code>/);

  const cooldownHtml = render('claude', {
    ...claudeData({
      backoffActive: false,
      rateLimitCooldownUntil: Date.now() + 60_000,
    }),
    lastUpdated: recentTs,
  }, {});
  assert.match(cooldownHtml, /Showing last-known usage/);
  assert.doesNotMatch(cooldownHtml, /Claude Code may be throttling/);
  assert.doesNotMatch(cooldownHtml, /<code>\/login<\/code>/);
});

test('does not render Fable usage meter even if fable window is present', () => {
  const htmlWithFable = render('claude', {
    ...claudeData(),
    fable: { usedPct: 15, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
  }, {});
  assert.doesNotMatch(htmlWithFable, /Fable limit/);

  const htmlWithoutFable = render('claude', claudeData(), {});
  assert.doesNotMatch(htmlWithoutFable, /Fable limit/);
});
