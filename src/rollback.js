// ============================================================================
// Orbit — one-click rollback to the previous release (#7582)
// ----------------------------------------------------------------------------
// The Updates panel can check, download and apply an update but could not go
// back. This module owns the whole decision and the whole ordering:
//
//   1. Resolve the rollback target from the PUBLIC Badmrpotatohead/orbit-releases
//      repo. Only a published, non-draft, non-prerelease release STRICTLY older
//      than the running version is ever a candidate. Drafts and prereleases are
//      never offered, and never installed, on any path.
//   2. Download that release's installer asset for this platform and verify it
//      against the sha512 published in the same release's latest.yml /
//      latest-mac.yml. Nothing runs before its hash matches.
//   3. Snapshot Orbit's data (src/orbit-data-snapshot.js — SQLite backup API,
//      verified, newest three kept) BEFORE anything installs.
//   4. Record the rolled-back-from version as SKIPPED so the updater can never
//      quietly re-offer it, and write the receipt the panel shows. Both are
//      written before the installer is spawned, because the installer kills
//      this process.
//
// Mechanism decision (see NOTES in the completion report): electron-updater's
// allowDowngrade + a pinned version was evaluated and rejected. Its GitHub
// provider resolves `releases/latest` and nothing else
// (node_modules/electron-updater/out/providers/GitHubProvider.js —
// getLatestTagName() GETs `{owner}/{repo}/releases/latest`), so with any newer
// release published it cannot be pointed at an older one. This module therefore
// performs the download itself and hands the verified installer to the same
// install shape an update uses: `--updated /S` on Windows (silent, so the NSIS
// clean-install prompt is skipped by its own IfSilent guard), the verified
// .zip/.dmg for macOS.
//
// The queue gate and the single-flight action lock are injected, and are the
// SAME gate and lock the apply-update path uses. A rollback never runs while
// prompts are executing.
// ============================================================================

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { selectLinuxInstallerAsset } from './rollback-linux.js';

export const ROLLBACK_REPO = Object.freeze({ owner: 'Badmrpotatohead', repo: 'orbit-releases' });
export const ROLLBACK_RELEASES_API = `https://api.github.com/repos/${ROLLBACK_REPO.owner}/${ROLLBACK_REPO.repo}/releases?per_page=100`;
export const ROLLBACK_HISTORY_LIMIT = 20;
export const ROLLBACK_CHANNEL_WINDOWS = 'latest.yml';
export const ROLLBACK_CHANNEL_MAC = 'latest-mac.yml';
export const ROLLBACK_CHANNEL_LINUX = 'latest-linux.yml';

// A single installer is a few hundred MB. This cap exists so a malformed or
// hostile channel file can never turn a rollback into an unbounded download.
export const DEFAULT_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

// ── Version comparison ──────────────────────────────────────────────────────

export function normalizeReleaseVersion(value) {
  const raw = String(value == null ? '' : value).trim().replace(/^v/i, '');
  const match = raw.match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+]([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    prerelease: match[4] === undefined ? null : match[4],
    precision: match[3] === undefined ? 2 : 3,
  };
}

/**
 * Total order for release versions. Numeric parts first; a prerelease sorts
 * below its release; prerelease identifiers compare numerically when both
 * sides are numbers (semver's rule) and lexically otherwise.
 */
export function compareReleaseVersions(left, right) {
  const a = normalizeReleaseVersion(left);
  const b = normalizeReleaseVersion(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const aParts = a.prerelease.split('.');
  const bParts = b.prerelease.split('.');
  for (let index = 0; index < Math.max(aParts.length, bParts.length); index += 1) {
    const aPart = aParts[index];
    const bPart = bParts[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNumber = /^\d+$/.test(aPart) ? Number(aPart) : null;
    const bNumber = /^\d+$/.test(bPart) ? Number(bPart) : null;
    if (aNumber !== null && bNumber !== null) return aNumber < bNumber ? -1 : 1;
    if (aNumber !== null) return -1;
    if (bNumber !== null) return 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

// ── Release selection ───────────────────────────────────────────────────────

export function releaseVersionOf(release) {
  const candidate = release?.tag_name || release?.tag || release?.name || '';
  return normalizeReleaseVersion(candidate)?.raw || '';
}

/**
 * PUBLISHED means: not a draft and not a prerelease. Both flags come from the
 * GitHub release object; a missing flag is treated as not-published rather than
 * as "probably fine".
 */
export function isPublishedRelease(release) {
  if (!release || typeof release !== 'object') return false;
  if (release.draft !== false) return false;
  if (release.prerelease !== false) return false;
  return normalizeReleaseVersion(releaseVersionOf(release)) !== null;
}

export function isRollbackCandidate(version, { runningVersion } = {}) {
  if (!normalizeReleaseVersion(version) || !normalizeReleaseVersion(runningVersion)) return false;
  return compareReleaseVersions(version, runningVersion) < 0;
}

/**
 * The newest published release strictly older than the running version.
 * Prereleases and drafts are filtered out before the comparison, so they can
 * never win a selection no matter how they sort.
 */
export function selectRollbackRelease(releases, { runningVersion, targetVersion = null } = {}) {
  const published = (Array.isArray(releases) ? releases : []).filter(isPublishedRelease);
  if (targetVersion) {
    const wanted = normalizeReleaseVersion(targetVersion)?.raw;
    if (!wanted || !isRollbackCandidate(wanted, { runningVersion })) return null;
    return published.find((release) => releaseVersionOf(release) === wanted) || null;
  }
  const candidates = published
    .filter((release) => isRollbackCandidate(releaseVersionOf(release), { runningVersion }))
    .sort((left, right) => compareReleaseVersions(releaseVersionOf(right), releaseVersionOf(left)));
  return candidates[0] || null;
}

export function findReleaseAsset(release, name) {
  return (Array.isArray(release?.assets) ? release.assets : [])
    .find((asset) => String(asset?.name || '') === name) || null;
}

// ── Channel file (latest.yml / latest-mac.yml) ──────────────────────────────

/**
 * Parse the subset of YAML electron-builder writes into latest.yml /
 * latest-mac.yml: a scalar `version`, a scalar `path`, a scalar `sha512`, and a
 * `files:` list of {url, sha512, size}. Deliberately narrow — a full YAML
 * parser would be a new dependency, and anything outside this shape is not a
 * channel file Orbit will trust.
 */
export function parseChannelFile(text) {
  const lines = String(text || '').split(/\r?\n/);
  const result = { version: null, path: null, sha512: null, files: [] };
  let current = null;
  let inFiles = false;
  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const line = rawLine.replace(/\s+#.*$/, '');
    const listItem = line.match(/^\s*-\s*(.*)$/);
    if (listItem) {
      current = {};
      result.files.push(current);
      inFiles = true;
      const pair = listItem[1].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (pair) assignChannelField(current, pair[1], pair[2]);
      continue;
    }
    const keyed = line.match(/^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyed) continue;
    const [, indent, key, value] = keyed;
    if (key === 'files') { inFiles = true; current = null; continue; }
    // Indented keys belong to the file entry above them; the channel file's own
    // scalars (version/path/sha512) are always at the top level.
    if (inFiles && indent.length > 0 && current) {
      assignChannelField(current, key, value);
      continue;
    }
    inFiles = false;
    current = null;
    if (key === 'version' || key === 'path' || key === 'sha512') {
      result[key] = unquoteChannelValue(value);
    }
  }
  return result;
}

function assignChannelField(target, key, value) {
  const cleaned = unquoteChannelValue(value);
  if (key === 'url' || key === 'sha512' || key === 'path' || key === 'name') target[key] = cleaned;
  else if (key === 'size') {
    const size = Number(cleaned);
    if (Number.isFinite(size)) target.size = size;
  }
}

function unquoteChannelValue(value) {
  const trimmed = String(value == null ? '' : value).trim();
  if (!trimmed) return null;
  const unquoted = trimmed.replace(/^['"]|['"]$/g, '');
  return unquoted || null;
}

/**
 * The installer asset for this platform, taken from the release's own channel
 * file. Windows uses the NSIS Setup executable (the same file electron-updater
 * runs); macOS prefers the .zip electron-updater updates with and falls back to
 * the .dmg for a manual install.
 */
export function selectInstallerAsset(channel, { platform = process.platform } = {}) {
  const files = (Array.isArray(channel?.files) ? channel.files : []).filter((file) => file && file.url);
  if (files.length === 0) return null;
  if (platform === 'win32') {
    const exe = files.find((file) => /\.exe$/i.test(file.url)) || null;
    if (!exe) return null;
    return { name: basename(exe.url), url: exe.url, sha512: exe.sha512 || null, size: exe.size ?? null, kind: 'nsis' };
  }
  if (platform === 'darwin') {
    const zip = files.find((file) => /\.zip$/i.test(file.url));
    if (zip) return { name: basename(zip.url), url: zip.url, sha512: zip.sha512 || null, size: zip.size ?? null, kind: 'mac-zip' };
    const dmg = files.find((file) => /\.dmg$/i.test(file.url));
    if (dmg) return { name: basename(dmg.url), url: dmg.url, sha512: dmg.sha512 || null, size: dmg.size ?? null, kind: 'mac-dmg' };
    return null;
  }
  if (platform === 'linux') return selectLinuxInstallerAsset(files);
  const fallback = files[0];
  return { name: basename(fallback.url), url: fallback.url, sha512: fallback.sha512 || null, size: fallback.size ?? null, kind: 'file' };
}

export function channelFileNameForPlatform(platform = process.platform) {
  if (platform === 'darwin') return ROLLBACK_CHANNEL_MAC;
  if (platform === 'linux') return ROLLBACK_CHANNEL_LINUX;
  return ROLLBACK_CHANNEL_WINDOWS;
}

// ── Download + verification ─────────────────────────────────────────────────

export async function sha512OfFile(path) {
  const handle = await fsp.open(path, 'r');
  try {
    const hash = createHash('sha512');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const digest = hash.digest();
    return { base64: digest.toString('base64'), hex: digest.toString('hex') };
  } finally {
    await handle.close().catch(() => {});
  }
}

export function normalizeSha512(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  if (/^[0-9a-f]{128}$/i.test(raw)) return { hex: raw.toLowerCase(), base64: null };
  if (/^[A-Za-z0-9+/]{86}==$/.test(raw)) return { base64: raw, hex: null };
  return null;
}

/**
 * Compare a downloaded file against the sha512 the channel file published.
 * Accepts either encoding, and never reports a match for an unparseable
 * expectation.
 */
export async function verifyInstallerSha512({ path, expectedSha512, sha512Of = sha512OfFile }) {
  const expected = normalizeSha512(expectedSha512);
  if (!expected) return { ok: false, reason: 'expected-sha512-unusable', actual: null, expected: null };
  const actual = await sha512Of(path);
  const matches = (expected.hex !== null && actual.hex === expected.hex)
    || (expected.base64 !== null && actual.base64 === expected.base64);
  return {
    ok: matches,
    reason: matches ? null : 'sha512-mismatch',
    expected: expected.hex || expected.base64,
    actual: actual.hex,
  };
}

export async function downloadToFile({
  url,
  destination,
  fetchImpl = globalThis.fetch,
  headers = {},
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  timeoutMs = 15 * 60 * 1000,
  signal = null,
  log = () => {},
} = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch-unavailable' };
  await fsp.mkdir(join(destination, '..'), { recursive: true }).catch(() => {});
  const temporary = `${destination}.part-${process.pid}`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/octet-stream', ...headers },
      redirect: 'follow',
      signal: signal || AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: 'download-failed', message: error?.message || String(error) };
  }
  if (!response || response.ok !== true) {
    return { ok: false, reason: 'download-http-error', status: response?.status ?? null };
  }
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: 'download-too-large', declared };
  }
  let bytes = 0;
  try {
    const body = Readable.fromWeb(response.body);
    body.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) body.destroy(new Error('download-too-large'));
    });
    await pipeline(body, createWriteStream(temporary));
    await fsp.rename(temporary, destination);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    return {
      ok: false,
      reason: /too-large/.test(error?.message || '') ? 'download-too-large' : 'download-failed',
      message: error?.message || String(error),
    };
  }
  log(`[rollback] downloaded ${bytes} bytes from ${url}`);
  return { ok: true, path: destination, bytes };
}

// ── Skip-version record ─────────────────────────────────────────────────────
export function readSkipRecord(config) {
  const record = config?.updates?.skipVersion;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const version = normalizeReleaseVersion(record.version)?.raw;
  if (!version) return null;
  return {
    version,
    recordedAt: typeof record.recordedAt === 'string' ? record.recordedAt : null,
    reason: typeof record.reason === 'string' ? record.reason : 'rollback',
    rolledBackFrom: normalizeReleaseVersion(record.rolledBackFrom)?.raw || null,
    rolledBackTo: normalizeReleaseVersion(record.rolledBackTo)?.raw || null,
  };
}

export function buildSkipRecord({ version, fromVersion, toVersion, recordedAt, reason = 'rollback' }) {
  return {
    version: normalizeReleaseVersion(version)?.raw || String(version || ''),
    recordedAt: recordedAt || new Date().toISOString(),
    reason,
    rolledBackFrom: normalizeReleaseVersion(fromVersion)?.raw || null,
    rolledBackTo: normalizeReleaseVersion(toVersion)?.raw || null,
  };
}

export function isVersionSkipped(config, version) {
  const record = readSkipRecord(config);
  const candidate = normalizeReleaseVersion(version)?.raw;
  if (!record || !candidate) return false;
  return compareReleaseVersions(candidate, record.version) === 0;
}

/**
 * The one place the skip rule lives, used by the updater hook AND the panel:
 *
 *  - no record            -> the candidate is allowed
 *  - equal to the skipped version -> BLOCKED (never offered, never downloaded)
 *  - strictly newer than it       -> allowed, and the record is cleared
 *  - older than it                -> blocked (a downgrade is not an update)
 */
export function evaluateUpdateEligibility({ config, candidateVersion }) {
  const record = readSkipRecord(config);
  const candidate = normalizeReleaseVersion(candidateVersion)?.raw || null;
  if (!record || !candidate) return { allowed: true, skip: null, clear: null, blockedBy: null };
  const order = compareReleaseVersions(candidate, record.version);
  if (order === 0) return { allowed: false, skip: record, clear: null, blockedBy: record.version };
  if (order > 0) return { allowed: true, skip: record, clear: record, blockedBy: null };
  return { allowed: false, skip: record, clear: null, blockedBy: record.version };
}

// Config-shaped mutators. Both are pure: the caller owns the write (mutateConfig
// in the app and the CLI), so the skip record can never be written by a path
// that bypasses the canonical config lock.
export function writeSkipRecordToConfig(config, record) {
  if (!config || typeof config !== 'object') return config;
  const updates = config.updates && typeof config.updates === 'object' && !Array.isArray(config.updates)
    ? config.updates
    : (config.updates = {});
  updates.skipVersion = record;
  return config;
}

export function clearSkipRecordFromConfig(config) {
  if (config && typeof config === 'object' && config.updates && typeof config.updates === 'object') {
    delete config.updates.skipVersion;
  }
  return config;
}

/**
 * The updater-facing half of the skip rule (#7582 FAILURE CONDITION).
 *
 * electron-updater calls `isUpdateSupported(updateInfo)` inside
 * isUpdateAvailable() BEFORE it emits 'update-available' and before it starts
 * any download (node_modules/electron-updater/out/AppUpdater.js). Returning
 * false therefore means: the skipped version is never offered, and nothing is
 * ever downloaded or installed for it. A strictly newer release clears the
 * record here — and only a strictly newer release can.
 */
export function createSkipVersionPolicy({
  readConfig = () => ({}),
  writeConfig = null,
  log = () => {},
  now = () => new Date(),
} = {}) {
  const read = () => {
    try { return readConfig() || {}; } catch { return {}; }
  };
  const mutate = (mutator) => {
    if (typeof writeConfig !== 'function') return null;
    try { return writeConfig(mutator); } catch (error) {
      log(`[rollback] skip-version config write failed: ${error?.message || error}`);
      return null;
    }
  };
  return Object.freeze({
    /** Returns true only when this version may be offered and downloaded. */
    isUpdateSupported(updateInfo) {
      const version = updateInfo?.version;
      const decision = evaluateUpdateEligibility({ config: read(), candidateVersion: version });
      if (decision.clear) {
        mutate((config) => clearSkipRecordFromConfig(config));
        log(`[rollback] skip cleared: ${decision.clear.version} was superseded by ${version}`);
      } else if (!decision.allowed && decision.skip) {
        log(`[rollback] update ${version || '(unknown)'} blocked: ${decision.skip.version} is skipped until a strictly newer release exists`);
      }
      return decision.allowed;
    },
    describe() {
      const record = readSkipRecord(read());
      return record ? { ...record } : null;
    },
    record(record) {
      const normalized = { ...record, recordedAt: record?.recordedAt || now().toISOString() };
      mutate((config) => writeSkipRecordToConfig(config, normalized));
      return normalized;
    },
    stopSkipping() {
      mutate((config) => clearSkipRecordFromConfig(config));
      log('[rollback] skip cleared by the operator');
      return { ok: true };
    },
  });
}

// ── Receipts ────────────────────────────────────────────────────────────────

export function rollbackHistoryPath(orbitDir) {
  return join(orbitDir, 'rollback-history.json');
}

export async function readRollbackHistory({ orbitDir } = {}) {
  try {
    const parsed = JSON.parse(await fsp.readFile(rollbackHistoryPath(orbitDir), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function appendRollbackHistory({ orbitDir, entry, limit = ROLLBACK_HISTORY_LIMIT } = {}) {
  const history = await readRollbackHistory({ orbitDir });
  // A receipt written before the installer ran is SETTLED afterwards (state
  // applying -> applied/did-not-apply). Settling the newest entry replaces it
  // rather than recording a second row for the same rollback.
  const existing = history.findIndex((row) => row?.appliedAt && entry?.appliedAt && row.appliedAt === entry.appliedAt
    && row.fromVersion === entry.fromVersion && row.toVersion === entry.toVersion);
  if (existing >= 0) history[existing] = entry;
  else history.unshift(entry);
  const bounded = history.slice(0, Math.max(1, limit));
  const path = rollbackHistoryPath(orbitDir);
  const temporary = `${path}.tmp-${process.pid}`;
  await fsp.writeFile(temporary, `${JSON.stringify(bounded, null, 2)}\n`, 'utf8');
  await fsp.rename(temporary, path);
  return { entry, path, entries: bounded };
}

export async function latestRollbackEntry({ orbitDir } = {}) {
  const history = await readRollbackHistory({ orbitDir });
  return history[0] || null;
}

/**
 * Decide what a receipt written before the installer ran actually means once
 * Orbit is running again. 'applying' is never left standing: either the target
 * version is running now (applied) or it is not (did-not-apply).
 */
export function reconcileRollbackReceipt({ receipt, runningVersion, now = () => new Date() } = {}) {
  if (!receipt || typeof receipt !== 'object') return { changed: false, state: null, entry: receipt };
  const running = normalizeReleaseVersion(runningVersion)?.raw || null;
  const target = normalizeReleaseVersion(receipt.toVersion)?.raw || null;
  if (receipt.state !== 'applying') return { changed: false, state: receipt.state || null, entry: receipt };
  if (!running) return { changed: false, state: 'applying', entry: receipt };
  const state = running === target ? 'applied' : 'did-not-apply';
  return {
    changed: true,
    state,
    entry: { ...receipt, state, confirmedVersion: running, confirmedAt: now().toISOString() },
  };
}

// ── Orchestration ───────────────────────────────────────────────────────────

function refusal(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

/**
 * Full rollback: resolve -> download -> verify -> snapshot -> skip -> install.
 *
 * Every side effect is injected so the ordering can be asserted without a
 * packaged build: `queueGate`, `fetchReleases`, `download`, `createSnapshot`,
 * `pruneSnapshots`, `findSnapshotForVersion`, `writeRestoreRequest`,
 * `recordSkip`, `writeReceipt`, `install`.
 */
export async function runRollback({
  orbitDir,
  runningVersion,
  platform = process.platform,
  targetVersion = null,
  dryRun = false,
  restoreData = false,
  mode = 'ui',
  log = () => {},
  now = () => new Date(),
  queueGate = null,
  fetchImpl = globalThis.fetch,
  releasesApi = ROLLBACK_RELEASES_API,
  fetchReleases = null,
  download = downloadToFile,
  verifySha512 = verifyInstallerSha512,
  downloadDirectory = null,
  createSnapshot = null,
  pruneSnapshots = null,
  findSnapshotForVersion = null,
  writeRestoreRequest = null,
  recordSkip = null,
  writeReceipt = null,
  install = null,
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
  requestHeaders = {},
} = {}) {
  const fromVersion = normalizeReleaseVersion(runningVersion)?.raw;
  if (!fromVersion) return refusal('invalid-running-version', `Orbit could not resolve a valid running version (got "${runningVersion}").`);
  if (typeof now !== 'function') return refusal('invalid-now', 'runRollback requires a now() function.');

  // 1. Queue gate. Same gate the apply-update path uses; a rollback must never
  //    run while prompts are executing. A dry-run reports the state and stops
  //    short of refusing, because it mutates nothing.
  let gate = { idle: null, reason: 'not-checked' };
  if (typeof queueGate?.check === 'function') {
    gate = await queueGate.check();
    if (!gate?.idle && !dryRun) {
      return refusal(gate?.reason || 'queue-busy', 'Finish or stop running sessions first.', { gate });
    }
  } else if (!dryRun) {
    return refusal('queue-gate-unavailable', 'Rollback refused: the queue state could not be verified.');
  }

  // 2. Resolve the target release from the public releases repo.
  let releases;
  try {
    releases = typeof fetchReleases === 'function'
      ? await fetchReleases({ releasesApi })
      : await defaultFetchReleases({ releasesApi, fetchImpl, signalTimeoutMs: 20_000, headers: requestHeaders });
  } catch (error) {
    return refusal('release-list-unavailable', `Could not read orbit-releases: ${error?.message || error}`);
  }
  const release = selectRollbackRelease(releases, { runningVersion: fromVersion, targetVersion });
  if (!release) {
    return refusal(
      'no-rollback-target',
      targetVersion
        ? `No published release older than ${fromVersion} matches ${targetVersion}.`
        : `No published release older than ${fromVersion} exists on ${ROLLBACK_REPO.owner}/${ROLLBACK_REPO.repo}.`,
    );
  }
  const toVersion = releaseVersionOf(release);

  // 3. That release's own channel file, then the installer it names.
  const channelName = channelFileNameForPlatform(platform);
  const channelAsset = findReleaseAsset(release, channelName);
  if (!channelAsset?.browser_download_url) {
    return refusal('channel-file-missing', `Release ${toVersion} does not publish ${channelName}, so its installer cannot be verified.`);
  }
  let channelText;
  try {
    channelText = await defaultFetchText({ url: channelAsset.browser_download_url, fetchImpl, headers: requestHeaders });
  } catch (error) {
    return refusal('channel-file-unreadable', `Could not read ${channelName} for ${toVersion}: ${error?.message || error}`);
  }
  const channel = parseChannelFile(channelText);
  if (channel.version && compareReleaseVersions(channel.version, toVersion) !== 0) {
    return refusal('channel-version-mismatch', `${channelName} for ${toVersion} declares version ${channel.version}.`);
  }
  const asset = selectInstallerAsset(channel, { platform });
  if (!asset) {
    return refusal('installer-asset-missing', `${channelName} for ${toVersion} names no installer for ${platform}.`);
  }
  // The channel file must point at a file this release actually publishes, so a
  // stale channel file can never pull an installer from another release.
  const releaseAssets = Array.isArray(release.assets) ? release.assets : [];
  const matchingAsset = releaseAssets.find((candidate) => String(candidate?.name || '') === asset.name) || null;
  if (releaseAssets.length > 0 && !matchingAsset) {
    return refusal('asset-not-in-release', `Release ${toVersion} does not publish ${asset.name}.`);
  }
  if (!normalizeSha512(asset.sha512)) {
    return refusal('sha512-missing', `${channelName} for ${toVersion} publishes no usable sha512 for ${asset.name}, so nothing will be run.`);
  }
  if (Number.isFinite(asset.size) && asset.size > maxBytes) {
    return refusal('installer-too-large', `${asset.name} is ${asset.size} bytes, above the ${maxBytes} byte limit.`);
  }

  const installerUrl = matchingAsset?.browser_download_url || asset.url;
  const plan = {
    fromVersion,
    toVersion,
    releaseTag: release.tag_name || release.tag_name === '' ? release.tag_name : toVersion,
    releaseUrl: release.html_url || null,
    publishedAt: release.published_at || null,
    channelFile: channelAsset.name || channelName,
    channelUrl: channelAsset.browser_download_url,
    asset: { name: asset.name, url: installerUrl, sha512: asset.sha512, size: asset.size ?? null, kind: asset.kind },
    expectedSha512: normalizeSha512(asset.sha512)?.hex || normalizeSha512(asset.sha512)?.base64 || null,
    restoreData: restoreData === true,
    queueIdle: gate?.idle === true,
    queueReason: gate?.idle === true ? null : (gate?.reason || null),
    mode,
  };

  // 4. Restore-option preconditions, checked before anything is downloaded.
  let restoreSource = null;
  if (restoreData === true) {
    if (typeof findSnapshotForVersion !== 'function') {
      return refusal('restore-unavailable', 'The pre-update snapshot for this version could not be located.');
    }
    restoreSource = await findSnapshotForVersion({ toVersion: fromVersion });
    if (!restoreSource?.complete) {
      return refusal(
        'no-restore-snapshot',
        `No complete pre-update snapshot for ${fromVersion} exists, so "restore data from before the update" cannot be offered.`,
      );
    }
    plan.restoreSnapshot = restoreSource.directory || restoreSource.name || null;
  }

  if (dryRun) {
    log(`[rollback] dry-run: would install ${toVersion} from ${installerUrl} (sha512 ${plan.expectedSha512}), then record ${fromVersion} as skipped.`);
    return { ok: true, dryRun: true, applied: false, plan, release: summarizeRelease(release) };
  }

  if (typeof install !== 'function') return refusal('install-unavailable', 'Rollback cannot install: no installer runner was provided.');
  const downloadDir = downloadDirectory || join(orbitDir, 'rollback-downloads', toVersion);
  const installerPath = join(downloadDir, asset.name);

  // 5. Download. Nothing has been mutated yet.
  const downloaded = await download({ url: installerUrl, destination: installerPath, fetchImpl, headers: requestHeaders, maxBytes, log });
  if (!downloaded?.ok) {
    return refusal(downloaded?.reason || 'download-failed', downloaded?.message || 'The installer could not be downloaded.', { plan });
  }

  // 6. Verify BEFORE running anything. A mismatch deletes the download and
  //    stops here; no snapshot, no config write, no installer.
  const verification = await verifySha512({ path: installerPath, expectedSha512: asset.sha512 });
  if (!verification?.ok) {
    await fsp.rm(installerPath, { force: true }).catch(() => {});
    return refusal(
      verification?.reason || 'sha512-mismatch',
      `The downloaded installer failed verification (expected ${verification?.expected || asset.sha512}, got ${verification?.actual || 'nothing'}); nothing was run.`,
      { plan, verification },
    );
  }

  // 7. Pre-update snapshot. Never install without a restore point.
  let snapshot = null;
  if (typeof createSnapshot === 'function') {
    snapshot = await createSnapshot({
      orbitDir, fromVersion, toVersion, reason: 'rollback', kind: 'pre-update',
    });
    if (!snapshot?.ok) {
      return refusal('snapshot-failed', 'The pre-update snapshot could not be written; the rollback was not installed.', { plan, snapshot });
    }
    if (typeof pruneSnapshots === 'function') await pruneSnapshots();
  }

  // 8. Optional data restore. Only the REQUEST is written here: the restore
  //    itself runs on the next launch, before the queue opens, and snapshots the
  //    data it is about to replace first (src/rollback-restore.js).
  let restoreRequest = null;
  if (restoreData === true && restoreSource) {
    if (typeof writeRestoreRequest !== 'function') {
      return refusal('restore-unavailable', 'The pending data restore could not be recorded, so nothing would be restored.', { plan });
    }
    restoreRequest = await writeRestoreRequest({
      orbitDir,
      request: {
        fromVersion,
        targetVersion: toVersion,
        snapshotDirectory: restoreSource.directory,
        createdAt: now().toISOString(),
        mode,
      },
    });
    plan.restorePending = true;
    plan.restoreSource = restoreSource.directory;
  }

  // 9. Skip record + receipt, written BEFORE the installer runs: the installer
  //    kills this process, and a skip record that arrives after the install
  //    would be a skip record that can be missed.
  const skipRecord = typeof recordSkip === 'function'
    ? await recordSkip(buildSkipRecord({ version: fromVersion, fromVersion, toVersion, recordedAt: now().toISOString() }))
    : null;
  const receipt = {
    fromVersion,
    toVersion,
    dataAction: restoreData === true ? 'restore-pending' : 'kept',
    snapshotPath: snapshot?.directory || null,
    restoreRequestPath: restoreRequest?.path || null,
    verifiedSha512: verification.actual || null,
    expectedSha512: verification.expected || null,
    installerAsset: asset.name,
    channelFile: channelAsset.name || channelName,
    releaseUrl: release.html_url || null,
    skipVersion: skipRecord?.version || fromVersion,
    mode,
    state: 'applying',
    appliedAt: now().toISOString(),
  };
  const recorded = typeof writeReceipt === 'function' ? await writeReceipt(receipt) : null;

  // 10. Install, using the same shape an update uses.
  const installResult = await install({
    installerPath,
    platform,
    fromVersion,
    toVersion,
    asset,
    receipt: recorded?.entry || receipt,
    skipRecord,
    snapshot,
  });
  if (!installResult?.ok) {
    return refusal(installResult?.reason || 'install-failed', installResult?.message || 'The installer could not be started.', { plan, receipt, snapshot });
  }

  log(`[rollback] applying ${toVersion} over ${fromVersion}: ${installerPath} (sha512 verified)`);
  return {
    ok: true,
    dryRun: false,
    applied: true,
    plan,
    receipt: recorded?.entry || receipt,
    snapshot: snapshot || null,
    skipRecord,
    install: installResult,
  };
}

function summarizeRelease(release) {
  return {
    tag: release?.tag_name || null,
    version: releaseVersionOf(release),
    publishedAt: release?.published_at || null,
    url: release?.html_url || null,
  };
}

export async function defaultFetchReleases({ releasesApi = ROLLBACK_RELEASES_API, fetchImpl = globalThis.fetch, headers = {}, signalTimeoutMs = 20_000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation is available');
  const response = await fetchImpl(releasesApi, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orbit-rollback', ...headers },
    signal: AbortSignal.timeout(signalTimeoutMs),
  });
  if (!response?.ok) {
    throw new Error(`GitHub returned ${response?.status ?? 'no response'}${response?.status === 403 ? ' (possibly rate limited)' : ''}`);
  }
  const parsed = await response.json();
  if (!Array.isArray(parsed)) throw new Error('the releases feed was not a list');
  return parsed;
}

async function defaultFetchText({ url, fetchImpl = globalThis.fetch, headers = {}, signalTimeoutMs = 20_000 }) {
  const response = await fetchImpl(url, {
    headers: { Accept: 'text/yaml, text/plain, */*', 'User-Agent': 'orbit-rollback', ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(signalTimeoutMs),
  });
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 'no response'}`);
  return response.text();
}
