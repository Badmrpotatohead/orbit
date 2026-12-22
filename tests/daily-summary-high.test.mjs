import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateDailySummaryData, getDailySumHigh } from '../src/routes/daily-summary.js';

test('getDailySumHigh computes 7d, 30d, and all-time highs from daily counts', () => {
  const now = Date.parse('2026-05-27T12:00:00-04:00');
  const dailyCounts = new Map([
    ['2026-03-15', 216],
    ['2026-05-12', 183],
    ['2026-05-21', 41],
    ['2026-05-25', 97],
    ['2026-05-26', 56],
  ]);

  assert.deepEqual(getDailySumHigh(dailyCounts, now), {
    high7d: { count: 97, date: '2026-05-25' },
    high30d: { count: 183, date: '2026-05-12' },
    highAllTime: { count: 216, date: '2026-03-15' },
  });
});

test('aggregateDailySummaryData accumulates high stats while scanning completion entries', async () => {
  const now = Date.parse('2026-05-27T12:00:00-04:00');
  const config = {
    projects: {
      alpha: { display_name: 'Alpha' },
    },
  };

  const getCompletionProjectionEntries = async () => ([
    { number: '1', date: '2026-03-15T09:00:00-04:00', status: 'Shipped' },
    { number: '2', date: '2026-05-12T10:00:00-04:00', status: 'Shipped' },
    { number: '3', date: '2026-05-25T08:00:00-04:00', status: 'Shipped' },
    { number: '4', date: '2026-05-25T14:00:00-04:00', status: 'Shipped' },
    { number: '5', date: '2026-05-26T11:00:00-04:00', status: 'Shipped' },
    { number: '6', date: '2026-05-27T09:15:00-04:00', status: 'Shipped' },
  ]);

  const data = await aggregateDailySummaryData({
    config,
    getCompletionProjectionEntries,
    winKey: '24h',
    now,
  });

  assert.equal(data.window, '24h');
  assert.equal(data.projects.length, 1);
  assert.equal(data.projects[0].name, 'Alpha');
  assert.equal(data.high30d.count, 2);
  assert.equal(data.high30d.date, '2026-05-25');
  assert.equal(data.high7d.count, 2);
  assert.equal(data.high7d.date, '2026-05-25');
  assert.equal(data.highAllTime.count, 2);
  assert.equal(data.highAllTime.date, '2026-05-25');
});
