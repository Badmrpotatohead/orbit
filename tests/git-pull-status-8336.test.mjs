import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const headline = dashboard.slice(dashboard.indexOf('  const remoteHealth = summary.remoteHealth;'), dashboard.indexOf('  const latestCommit = Array.isArray(summary.recentCommits)'));
function renderStatus(summary, status = {}, branches = []) {
  return runInNewContext(`${headline}\n({ aheadBehind, remoteTone, upstreamRef })`, {
    summary, s: status, gs: { branches }, dash: '—',
  });
}

test('Git headline shows behind and diverged branches as needing a pull', () => {
  for (const ahead of [0, 2, 8, null]) {
    const result = renderStatus({ ahead, behind: 3, upstreamRef: 'origin/main' });
    assert.match(result.aheadBehind, /There's an update for this project/);
    assert.doesNotMatch(result.aheadBehind, /up to date/i);
    assert.equal(result.remoteTone, 'is-warning');
    assert.doesNotMatch(result.aheadBehind, /ahead|behind|origin/);
  }
});

test('Git headline uses current tracking branch status when summary counts are missing', () => {
  const result = renderStatus({}, { ahead: 2, behind: 4 }, [{ current: true, tracking: 'origin/topic' }]);
  assert.match(result.aheadBehind, /There's an update for this project/);
  assert.equal(result.remoteTone, 'is-warning');
  const summaryWins = renderStatus({ ahead: 0, behind: 0, upstreamRef: 'origin/main' }, { ahead: 2, behind: 4 }, [{ current: true, tracking: 'origin/topic' }]);
  assert.match(summaryWins.aheadBehind, /up to date/);
});

test('Git headline preserves ahead, clean, unknown, and unavailable states', () => {
  assert.match(renderStatus({ ahead: 2, behind: 0 }).aheadBehind, /2 saved changes/);
  assert.equal(renderStatus({ ahead: 8, behind: 0 }).remoteTone, 'is-critical');
  assert.match(renderStatus({ ahead: 0, behind: 0 }).aheadBehind, /up to date/);
  assert.doesNotMatch(renderStatus({ ahead: 0 }).aheadBehind, /up to date/i);
  const unavailable = renderStatus({ ahead: 0, behind: 3, remoteHealth: { fetchStatus: { ok: false } } });
  assert.match(unavailable.aheadBehind, /Could not check for updates/);
  assert.equal(unavailable.remoteTone, 'is-warning');
});

test('dirty pull recovery is automatic and has no separate stash button', () => {
  assert.doesNotMatch(dashboard, /Stash All &amp; Pull/);
  assert.match(dashboard, /<summary>Advanced<\/summary>/);
});
