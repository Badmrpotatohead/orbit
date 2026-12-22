import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PEAK_TIMEZONE,
  PEAK_WEEKDAYS_UTC,
  PEAK_WINDOWS_UTC,
  PEAK_MULTIPLIER,
  isWithinPeakWindowUtc,
  isPeakModel,
  peakMultiplierForModel,
} from '../src/peak-pricing.js';

test('PEAK_WINDOWS_UTC and PEAK_MULTIPLIER are the canonical constants', () => {
  assert.equal(PEAK_TIMEZONE, 'UTC');
  assert.deepEqual(PEAK_WEEKDAYS_UTC, [1, 2, 3, 4, 5]);
  assert.deepEqual(PEAK_WINDOWS_UTC, [['01:00', '04:00'], ['06:00', '10:00']]);
  assert.equal(PEAK_MULTIPLIER, 2);
});

test('isWithinPeakWindowUtc respects inclusive-start / exclusive-end UTC boundaries', () => {
  // First window 01:00–04:00
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T00:59:00Z')), false);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T01:00:00Z')), true);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T04:00:00Z')), false);
  // Second window 06:00–10:00
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T06:00:00Z')), true);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T10:00:00Z')), false);
});

test('isWithinPeakWindowUtc accepts epoch ms and ISO strings', () => {
  // Epoch ms for 2026-07-15T06:30:00Z
  const epochMs = Date.UTC(2026, 6, 15, 6, 30, 0);
  assert.equal(isWithinPeakWindowUtc(epochMs), true);
  // ISO with explicit Z is a peak instant
  assert.equal(isWithinPeakWindowUtc('2026-07-15T06:00:00Z'), true);
});

test('isWithinPeakWindowUtc parses explicit-offset ISO as a UTC instant', () => {
  // 08:00 at +02:00 == 06:00Z -> inside the 06:00–10:00 peak window
  assert.equal(isWithinPeakWindowUtc('2026-07-15T08:00:00+02:00'), true);
  // 06:00 at +02:00 == 04:00Z -> between windows -> off-peak
  assert.equal(isWithinPeakWindowUtc('2026-07-15T06:00:00+02:00'), false);
});

test('DeepSeek peak windows apply on weekdays only', () => {
  assert.equal(isWithinPeakWindowUtc('2026-07-17T06:30:00Z'), true, 'Friday is peak');
  assert.equal(isWithinPeakWindowUtc('2026-07-18T06:30:00Z'), false, 'Saturday is off-peak');
  assert.equal(isWithinPeakWindowUtc('2026-07-19T06:30:00Z'), false, 'Sunday is off-peak');
});

test('isWithinPeakWindowUtc is false for invalid or empty input', () => {
  assert.equal(isWithinPeakWindowUtc(null), false);
  assert.equal(isWithinPeakWindowUtc(undefined), false);
  assert.equal(isWithinPeakWindowUtc(''), false);
  assert.equal(isWithinPeakWindowUtc('not-a-date'), false);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T06:00:00Z'), []), false);
});

test('isPeakModel recognizes deepseek ids including provider-prefixed and mixed case', () => {
  assert.equal(isPeakModel('deepseek-flash'), true);
  assert.equal(isPeakModel('deepseek-v4-flash'), true);
  assert.equal(isPeakModel('  DeepSeek-V4-Pro  '), true);
  assert.equal(isPeakModel('openrouter/deepseek-v4-pro'), true);
  assert.equal(isPeakModel('provider:deepseek-v4-flash'), true);
  assert.equal(isPeakModel('gemini-3.1-flash-lite'), false);
  assert.equal(isPeakModel('claude-opus-4-8'), false);
  assert.equal(isPeakModel(''), false);
  assert.equal(isPeakModel(null), false);
});

test('peakMultiplierForModel only doubles deepseek inside a peak window', () => {
  const inPeak = new Date('2026-07-15T06:30:00Z');
  const offPeak = new Date('2026-07-15T13:00:00Z');
  assert.equal(peakMultiplierForModel('deepseek-flash', inPeak), 2);
  assert.equal(peakMultiplierForModel('deepseek-v4-flash', inPeak), 2);
  assert.equal(peakMultiplierForModel('deepseek-v4-flash', offPeak), 1);
  assert.equal(peakMultiplierForModel('gemini-3.1-flash-lite', inPeak), 1);
  assert.equal(peakMultiplierForModel('claude-opus-4-8', inPeak), 1);
});
