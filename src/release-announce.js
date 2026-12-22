// Durable GitHub-release to Discord changelog bridge.
import { execFile } from './managed-child-process.js';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { orbitDir } from './paths.js';
import { sendDiscordBotMessage } from './plugins/discord-api.js';

const execFileAsync = promisify(execFile);
const WATCH_MS = 5 * 60_000;
const EXPIRY_MS = 14 * 24 * 60 * 60_000;
const STATE_FILE = 'release-announcements.json';

function nowIso(now) { return new Date(now()).toISOString(); }
function statePath(dataDir = orbitDir) { return join(dataDir, STATE_FILE); }

export function loadReleaseAnnouncementState({ dataDir = orbitDir } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(dataDir), 'utf8'));
    return { version: 1, records: Array.isArray(parsed.records) ? parsed.records : [] };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, records: [] };
    throw new Error(`[release-announce] could not read durable state: ${error.message}`);
  }
}

export function saveReleaseAnnouncementState(state, { dataDir = orbitDir } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const target = statePath(dataDir);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, records: state.records || [] }, null, 2), 'utf8');
  renameSync(temp, target);
}

export function recordDraftRelease({ repo, releaseId, tag, version, url = '', dataDir = orbitDir, now = Date.now, log = console.log } = {}) {
  if (!repo || !releaseId || !tag) throw new Error('repo, releaseId, and tag are required to watch a draft release');
  const state = loadReleaseAnnouncementState({ dataDir });
  const key = `${repo}:${releaseId}`;
  let record = state.records.find(item => item.key === key);
  if (!record) {
    record = { key, repo, releaseId: String(releaseId), tag, version: version || tag.replace(/^v/i, ''), url, createdAt: nowIso(now), announcedAt: null };
    state.records.push(record);
    saveReleaseAnnouncementState(state, { dataDir });
    log(`[release-announce] created repo=${repo} release=${releaseId} tag=${tag}`);
  }
  return record;
}

export function extractHighlights(notes = '') {
  const match = String(notes).match(/^#{1,6}\s+highlights\s*\r?\n([\s\S]*?)(?=^#{1,6}\s|\s*$)/im);
  return match ? match[1].trim() : '';
}

export function buildReleaseAnnouncement(release) {
  const version = String(release.tag_name || release.tag || release.name || '').replace(/^v/i, '');
  const highlights = extractHighlights(release.body || release.notes || '');
  const body = highlights || '_Highlights were not provided in the release notes._';
  const message = `🚀 **Orbit v${version} is live**\n\n**Highlights**\n${body}\n\n${release.html_url || release.url || ''}`.trim();
  return message.length <= 2000 ? message : `${message.slice(0, 1997)}...`;
}

async function githubRelease(repo, releaseId) {
  const { stdout } = await execFileAsync(process.env.ORBIT_GH_BIN || 'gh', ['api', `repos/${repo}/releases/${releaseId}`], { windowsHide: true });
  return JSON.parse(stdout);
}

async function githubLatestRelease(repo) {
  const { stdout } = await execFileAsync(process.env.ORBIT_GH_BIN || 'gh', ['api', `repos/${repo}/releases/latest`], { windowsHide: true });
  return JSON.parse(stdout);
}

export async function runReleaseAnnouncementWatcher({
  config = {}, dataDir = orbitDir, now = Date.now, log = console.log,
  getRelease = githubRelease, getLatestRelease = githubLatestRelease,
  postMessage = sendDiscordBotMessage,
} = {}) {
  const channelId = config?.settings?.discord?.changelogChannelId;
  if (!channelId) return { skipped: 'no-changelog-channel' };
  const state = loadReleaseAnnouncementState({ dataDir });
  const current = now();
  let changed = false;

  // First boot backfill: publication may have occurred before the draft watcher existed.
  if (!state.records.some(record => record.announcedAt)) {
    try {
      const latest = await getLatestRelease('Badmrpotatohead/orbit-releases');
      if (latest && !latest.draft && !state.records.some(record => record.repo === 'Badmrpotatohead/orbit-releases' && String(record.releaseId) === String(latest.id))) {
        state.records.push({ key: `Badmrpotatohead/orbit-releases:${latest.id}`, repo: 'Badmrpotatohead/orbit-releases', releaseId: String(latest.id), tag: latest.tag_name, version: String(latest.tag_name || '').replace(/^v/i, ''), url: latest.html_url || '', createdAt: nowIso(now), announcedAt: null, backfill: true });
        changed = true;
        log(`[release-announce] created backfill release=${latest.id} tag=${latest.tag_name}`);
      }
    } catch (error) { log(`[release-announce] failed backfill: ${error.message}`); }
  }

  for (const record of state.records) {
    if (record.announcedAt || current - Date.parse(record.createdAt) > EXPIRY_MS) {
      if (!record.announcedAt && !record.expiredAt) { record.expiredAt = nowIso(now); changed = true; }
      continue;
    }
    try {
      const release = await getRelease(record.repo, record.releaseId);
      if (release.draft) continue;
      log(`[release-announce] detected repo=${record.repo} release=${record.releaseId} tag=${record.tag}`);
      await postMessage({ channelId, content: buildReleaseAnnouncement(release) });
      // Persist immediately after a successful post. A crash in this narrow interval can duplicate,
      // but a failed post is never silently marked announced.
      record.announcedAt = nowIso(now);
      record.url = release.html_url || record.url;
      changed = true;
      saveReleaseAnnouncementState(state, { dataDir });
      log(`[release-announce] posted repo=${record.repo} release=${record.releaseId} channel=${channelId}`);
    } catch (error) { log(`[release-announce] failed repo=${record.repo} release=${record.releaseId}: ${error.message}`); }
  }
  if (changed) saveReleaseAnnouncementState(state, { dataDir });
  return state;
}

export function startReleaseAnnouncementWatcher(options = {}) {
  void runReleaseAnnouncementWatcher(options);
  const timer = setInterval(() => { void runReleaseAnnouncementWatcher(options); }, WATCH_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
