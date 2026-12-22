import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordDraftRelease, runReleaseAnnouncementWatcher, loadReleaseAnnouncementState, extractHighlights } from '../src/release-announce.js';

const config = { settings: { discord: { changelogChannelId: 'channel' } } };
function fixture() { return mkdtempSync(join(tmpdir(), 'orbit-release-announce-')); }
function release(draft = false) { return { id: 7, draft, tag_name: 'v2.163.9', body: '## Highlights\n- Ship it\n\n## Full changelog\n- omitted', html_url: 'https://example.test/release' }; }

test('draft -> published -> announced persists across restart and posts highlights only', async () => {
  const dir = fixture(); let posted = [];
  try {
    recordDraftRelease({ repo: 'owner/repo', releaseId: 7, tag: 'v2.163.9', dataDir: dir, now: () => 0, log: () => {} });
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 1, getLatestRelease: async () => null, getRelease: async () => release(true), postMessage: async item => posted.push(item), log: () => {} });
    assert.equal(posted.length, 0);
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 2, getLatestRelease: async () => null, getRelease: async () => release(false), postMessage: async item => posted.push(item), log: () => {} });
    assert.equal(posted.length, 1); assert.match(posted[0].content, /Ship it/); assert.doesNotMatch(posted[0].content, /Full changelog/);
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 3, getRelease: async () => release(false), postMessage: async item => posted.push(item), log: () => {} });
    assert.equal(posted.length, 1); assert.ok(loadReleaseAnnouncementState({ dataDir: dir }).records[0].announcedAt);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pending records expire after fourteen days', async () => {
  const dir = fixture(); let reads = 0;
  try {
    recordDraftRelease({ repo: 'owner/repo', releaseId: 7, tag: 'v2.0.0', dataDir: dir, now: () => 0, log: () => {} });
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 14 * 24 * 60 * 60_000 + 1, getLatestRelease: async () => null, getRelease: async () => { reads++; return release(false); }, postMessage: async () => {}, log: () => {} });
    assert.equal(reads, 0); assert.ok(loadReleaseAnnouncementState({ dataDir: dir }).records[0].expiredAt);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('extractHighlights returns only the Highlights section', () => {
  assert.equal(extractHighlights('## Highlights\n- A\n\n## Details\n- B'), '- A');
});

test('first boot backfills the latest published release once', async () => {
  const dir = fixture(); let posted = 0;
  try {
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 1, getLatestRelease: async () => release(false), getRelease: async () => release(false), postMessage: async () => { posted++; }, log: () => {} });
    await runReleaseAnnouncementWatcher({ config, dataDir: dir, now: () => 2, getLatestRelease: async () => release(false), getRelease: async () => release(false), postMessage: async () => { posted++; }, log: () => {} });
    assert.equal(posted, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
