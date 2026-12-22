import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGrokBillingSnapshot, parseGrokUsageSnapshot, stripGrokUsageText, formatGrokTierLabel } from './quota-grok-usage.js';

test('stripGrokUsageText removes ANSI codes and cleans text', () => {
  const raw = '\x1b[32mWeekly limit (X Premium+)\x1b[0m\n[░░░░░░░░░░] 0%\nResets: August 15, 18:51';
  const clean = stripGrokUsageText(raw);
  assert.match(clean, /Weekly limit \(X Premium\+\)/);
  assert.match(clean, /0%/);
  assert.match(clean, /Resets: August 15, 18:51/);
});

test('parseGrokUsageSnapshot parses 0% used weekly limit from Grok CLI output', () => {
  const sample = `
Context usage  Usage limit  Session info
--------------------------------------------------------------------------------
Weekly limit (X Premium+)

[░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 0%
Resets: August 15, 18:51

Session usage: no model calls yet in this session.
`;
  const parsed = parseGrokUsageSnapshot(sample);
  assert.ok(parsed);
  assert.equal(parsed.tier, 'X Premium+');
  assert.equal(parsed.weekly.usedPct, 0);
  assert.equal(parsed.weekly.remainingPct, 100);
  assert.equal(parsed.weekly.resetsInText, 'Resets August 15, 18:51');
  assert.ok(parsed.weekly.resetsAt > 0);
});

test('parseGrokUsageSnapshot parses non-zero percentage', () => {
  const sample = `
Weekly limit (X Premium+)
[██████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 25%
Resets: August 15, 18:51
`;
  const parsed = parseGrokUsageSnapshot(sample);
  assert.ok(parsed);
  assert.equal(parsed.weekly.usedPct, 25);
  assert.equal(parsed.weekly.remainingPct, 75);
});

test('parseGrokUsageSnapshot returns null for invalid text', () => {
  assert.equal(parseGrokUsageSnapshot('hello world'), null);
  assert.equal(parseGrokUsageSnapshot(''), null);
});

test('parseGrokUsageSnapshot reads Next reset and left-percent remaining', () => {
  const sample = `
Weekly limit
left: 46%
Next reset: August 15, 18:51
`;
  const parsed = parseGrokUsageSnapshot(sample, Date.UTC(2026, 7, 13, 12, 0, 0));
  assert.ok(parsed);
  assert.equal(parsed.weekly.usedPct, 54);
  assert.equal(parsed.weekly.remainingPct, 46);
  assert.match(parsed.weekly.resetsInText, /August 15/);
});

test('formatGrokTierLabel maps XPremiumPlus', () => {
  assert.equal(formatGrokTierLabel('XPremiumPlus'), 'X Premium+');
});

test('parseGrokBillingSnapshot reads GrokBuild weekly percent', () => {
  const parsed = parseGrokBillingSnapshot({
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-08-08T22:51:19.723281+00:00',
        end: '2026-08-15T22:51:19.723281+00:00',
      },
      creditUsagePercent: 12,
      productUsage: [
        { product: 'GrokBuild', usagePercent: 54 },
        { product: 'GrokChat' },
      ],
      billingPeriodEnd: '2026-08-15T22:51:19.723281+00:00',
    },
  }, { nowMs: Date.UTC(2026, 7, 13, 12, 0, 0), tier: 'XPremiumPlus' });
  assert.ok(parsed);
  assert.equal(parsed.source, 'grok-billing');
  assert.equal(parsed.tier, 'X Premium+');
  assert.equal(parsed.weekly.usedPct, 54);
  assert.equal(parsed.weekly.remainingPct, 46);
  assert.equal(parsed.weekly.resetsAt, Math.floor(Date.parse('2026-08-15T22:51:19.723281+00:00') / 1000));
});

test('parseGrokBillingSnapshot returns null without a percent', () => {
  assert.equal(parseGrokBillingSnapshot({ config: { productUsage: [{ product: 'GrokChat' }] } }), null);
  assert.equal(parseGrokBillingSnapshot(null), null);
});
