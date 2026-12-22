import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from '../managed-child-process.js';
import { execFileSync } from '../instrumented-child-process.js';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logsDir } from '../paths.js';
import { getDb } from '../queue.js';
import { getBuild } from './build-runner.js';
import { orbitWindowsArtifactNames, pruneArtifacts } from './artifact-retention.js';
import { applyRecordedProvenance } from './release-provenance.js';
import {
  ARTIFACT_FETCH_CODES,
  FETCHED_ARTIFACT_ROOT,
  describeArtifactFetchOutcome,
  describeLocalArtifactAvailability,
  fetchAndVerifyArtifacts,
} from './fetched-artifact-availability.js';
import {
  prepareGithubReleaseNotes,
  recordGithubReleaseOutcome,
  resolveDispatchReleaseIdentity,
} from '../release-notes-dispatch.js';
import { assertReleaseNotesReady, resolveApprovedReleaseNote } from '../release-notes.js';
import { getReleaseNoteAdapter } from '../release-notes-adapters.js';
import { helperAssetNames, selectLinuxHelperReleaseAssets } from '../linux-helper-release-asset.js';
import { HELPER_WORKFLOW_FILE, classifyHelperWorkflowRuns, describeHelperState } from '../linux-helper-release-state.js';

const PUBLISH_LOG_MAX_TAIL_BYTES = 256 * 1024;
const PUBLISHED_REFUSAL = 'This version is already published — publishing again would overwrite a live release.';
const FAILED_VERIFY_REFUSAL = 'This build failed verification and cannot be published.';
const NEVER_VERIFIED_REFUSAL = 'This build was never verified and cannot be published.';

const activePublishes = new Map();
const orbitRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function ghCommandArgs(args) {
  let prefix = [];
  if (process.env.ORBIT_GH_ARGS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ORBIT_GH_ARGS_JSON);
      if (Array.isArray(parsed)) prefix = parsed.map(String);
    } catch {}
  }
  if (!prefix.length) prefix = String(process.env.ORBIT_GH_ARGS || '').split(/\s+/).filter(Boolean);
  return {
    bin: process.env.ORBIT_GH_BIN || 'gh',
    args: [...prefix, ...args],
  };
}

function nowSql() {
  return new Date().toISOString();
}

function sanitizeSlug(slug) {
  return String(slug || 'project').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'project';
}

function buildsLogDir() {
  const dir = join(logsDir, 'builds');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function appendLog(stream, text) {
  stream.write(String(text || ''));
}

function parseManifest(row) {
  try {
    const parsed = JSON.parse(row?.artifact_manifest || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeVerify(value) {
  return String(value || '').trim().toLowerCase();
}

function releaseTag(row) {
  const version = String(row?.version || '').trim();
  if (!version) return '';
  return version.toLowerCase().startsWith('v') ? version : `v${version}`;
}

function releaseTitle(config, row) {
  const version = String(row?.version || '').trim().replace(/^v/i, '');
  return `${config?.displayName || row?.project || 'Release'} ${version}`.trim();
}

function normalizeRelativePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function selectPublishArtifacts({ version, artifacts, projectRoot = orbitRoot } = {}) {
  const root = resolve(projectRoot);
  const expected = orbitWindowsArtifactNames(version);
  if (!expected.length) throw new Error('Cannot select release artifacts without a version.');
  const entries = Array.isArray(artifacts) ? artifacts : [];
  const byRelativePath = new Map();

  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry?.path;
    const relativePath = normalizeRelativePath(
      typeof entry === 'string' ? relative(root, resolve(entry)) : (entry?.relativePath || relative(root, resolve(path || ''))),
    );
    if (relativePath.startsWith('dist/')) byRelativePath.set(relativePath, path);
  }

  const missing = expected.filter(name => !byRelativePath.has(`dist/${name}`));
  if (missing.length) {
    throw new Error(`Missing expected Windows release artifact(s) for ${String(version).trim()}: ${missing.join(', ')}`);
  }
  return expected.map(name => byRelativePath.get(`dist/${name}`));
}

function isOrbitWindowsBuild(row) {
  const platform = String(row?.platform || row?.target || '').trim().toLowerCase();
  return String(row?.project || '').trim().toLowerCase() === 'orbit'
    && (platform === 'win' || platform === 'windows');
}

function isOrbitMacBuild(row) {
  const platform = String(row?.platform || row?.target || '').trim().toLowerCase();
  return String(row?.project || '').trim().toLowerCase() === 'orbit'
    && (platform === 'mac' || platform === 'macos' || platform === 'darwin');
}

// The mac artifact glob is `dist/*.dmg`, but dist/ accumulates a DMG from every past
// build — so a raw publish uploaded EVERY old DMG (2.157, 2.158, 2.162.x …) to the
// release instead of just the built version. Windows already narrows to exact names
// (selectPublishArtifacts); do the version-scoped equivalent for mac: keep this
// version's DMG(s) plus versionless metadata (latest-mac.yml), drop stale versions.
export function selectMacPublishArtifacts({ version, artifacts } = {}) {
  const v = String(version || '').trim().replace(/^v/i, '');
  if (!v) throw new Error('Cannot select release artifacts without a version.');
  const versionRx = new RegExp(`(^|[^0-9.])${v.replace(/\./g, '\\.')}([^0-9.]|$)`);
  const anySemverRx = /\d+\.\d+\.\d+/;
  const kept = [];
  for (const entry of (Array.isArray(artifacts) ? artifacts : [])) {
    const path = typeof entry === 'string' ? entry : entry?.path;
    if (!path) continue;
    const name = String(path).split(/[\\/]/).pop();
    // Keep versionless files (latest-mac.yml) and current-version artifacts only.
    if (!anySemverRx.test(name) || versionRx.test(name)) kept.push(path);
  }
  if (!kept.some((p) => /\.dmg$/i.test(p))) {
    throw new Error(`Missing expected macOS release artifact (DMG) for ${v}.`);
  }
  return kept;
}

// ── The Linux helper's state, for the panel ─────────────────────────────────
// The helper is built by GitHub Actions from the release commit. Dispatch shows
// where it has got to beside the Windows build, and never blocks on it: a
// Windows release can be staged while the helper is still building.

function ghJson(args, fallback = null) {
  try {
    const command = ghCommandArgs(args);
    const out = execFileSync(command.bin, command.args, {
      cwd: orbitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    return JSON.parse(out || 'null');
  } catch {
    return fallback;
  }
}

function helperReleaseAssetNames(repo, tag) {
  const view = ghJson(['release', 'view', tag, '--repo', repo, '--json', 'assets']);
  return Array.isArray(view?.assets) ? view.assets.map(asset => String(asset?.name || '')) : [];
}

function helperWorkflowRuns(sourceRepo) {
  if (!sourceRepo) return null;
  return ghJson([
    'run', 'list', '--repo', sourceRepo, '--workflow', HELPER_WORKFLOW_FILE,
    '--limit', '20', '--json', 'databaseId,displayTitle,headBranch,status,conclusion,url,createdAt',
  ]);
}

// Resolved once per process: this is a request path, and the origin remote
// does not change under a running server.
let cachedHelperSourceRepo = null;
function helperSourceRepo() {
  if (cachedHelperSourceRepo !== null) return cachedHelperSourceRepo;
  const configured = String(process.env.ORBIT_HELPER_WORKFLOW_REPO || '').trim();
  if (configured) {
    cachedHelperSourceRepo = configured;
    return cachedHelperSourceRepo;
  }
  cachedHelperSourceRepo = (() => {
    try {
      const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
        cwd: orbitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      }).trim();
      const match = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
      return match ? match[1] : '';
    } catch {
      return '';
    }
  })();
  return cachedHelperSourceRepo;
}

/** A locally built helper pair for this version, or [] — and never a wrong one. */
export function localHelperAssets(version, projectRoot = orbitRoot) {
  try {
    return { assets: selectLinuxHelperReleaseAssets(version, join(projectRoot, 'dist')), error: null };
  } catch (error) {
    return { assets: [], error: error?.message || String(error) };
  }
}

function ghReleaseView(repo, tag) {
  try {
    const command = ghCommandArgs(['release', 'view', tag, '--repo', repo, '--json', 'isDraft,url']);
    const out = execFileSync(command.bin, command.args, {
      cwd: orbitRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const parsed = JSON.parse(out || '{}');
    return { exists: true, isDraft: parsed.isDraft === true, url: parsed.url || '' };
  } catch (err) {
    const text = `${err?.stdout || ''}${err?.stderr || ''}`;
    if (/not found|could not resolve|HTTP 404/i.test(text)) return { exists: false, isDraft: false, url: '' };
    return { exists: false, isDraft: false, url: '', error: text.trim() || err?.message || 'Could not inspect GitHub release.' };
  }
}

/**
 * Start the Linux helper build for a release that has just gone live.
 *
 * Draft releases are already discoverable by tag through `gh release view`, and
 * scripts/publish-release.mjs starts the helper at draft time. This go-live
 * fallback only starts it when the helper is still missing and no matching run
 * already exists.
 *
 * Best-effort by construction: a release that is already live is not un-published
 * because its helper could not be started. Every outcome is logged and nothing
 * throws.
 */
function dispatchLinuxHelperBuild({ tag, repo = '', log }) {
  const version = String(tag || '').replace(/^v/i, '').trim();
  if (!version) return { ok: false, reason: 'no version in tag' };
  const sourceRepo = helperSourceRepo();
  if (!sourceRepo) {
    log?.(`[publish-runner] could not resolve the workflow repository, so the Linux helper for ${version} was not started.`);
    return { ok: false, reason: 'no source repo' };
  }
  const releaseRepo = String(repo || sourceRepo).trim();
  const attached = helperReleaseAssetNames(releaseRepo, tag);
  const expected = helperAssetNames(version);
  if (attached.includes(expected.archive) && attached.includes(expected.manifest)) {
    log?.(`[publish-runner] skipped the Linux helper build for ${version}: both helper assets are already attached to ${releaseRepo}/${tag}.`);
    return { ok: true, skipped: 'assets' };
  }
  const current = classifyHelperWorkflowRuns(helperWorkflowRuns(sourceRepo), { tag });
  if (['queued', 'building', 'published'].includes(current.state)) {
    const state = current.state === 'published' ? 'succeeded' : current.state;
    log?.(`[publish-runner] skipped the Linux helper build for ${version}: a ${state} run for ${tag} already exists${current.url ? `: ${current.url}` : '.'}`);
    return { ok: true, skipped: current.state, url: current.url };
  }
  try {
    const command = ghCommandArgs([
      'workflow', 'run', HELPER_WORKFLOW_FILE, '--repo', sourceRepo, '--ref', 'master', '-f', `tag=${tag}`, '-f', `version=${version}`,
    ]);
    execFileSync(command.bin, command.args, {
      cwd: orbitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    log?.(`[publish-runner] started the Linux helper build for ${version} in ${sourceRepo} (${HELPER_WORKFLOW_FILE}, ref master, tag ${tag}).`);
    return { ok: true };
  } catch (err) {
    const text = `${err?.stdout || ''}${err?.stderr || ''}`.trim();
    log?.(`[publish-runner] the Linux helper for ${version} could not be started: ${text || err?.message || 'GitHub refused the workflow dispatch.'}`);
    log?.(`[publish-runner] start it by hand from the Actions tab of ${sourceRepo} (${HELPER_WORKFLOW_FILE}, ref ${tag}).`);
    return { ok: false, reason: text || 'dispatch failed' };
  }
}

function ghReleaseEditDraft(repo, tag) {
  try {
    const command = ghCommandArgs(['release', 'edit', tag, '--repo', repo, '--draft=false']);
    const out = execFileSync(command.bin, command.args, {
      cwd: orbitRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, output: out || '' };
  } catch (err) {
    const text = `${err?.stdout || ''}${err?.stderr || ''}`.trim();
    return { ok: false, error: text || err?.message || 'GitHub could not publish this release.' };
  }
}

// ── Reviewed release notes for a desktop / package release ──────────────────
// The GitHub release body is the approved wording, and going live is blocked
// without it. Building and staging a draft stay available so a blocked release
// never loses its artifact.

export function githubReleaseIdentityInput(row, config, { channel = 'production', locale = 'en-US' } = {}) {
  return {
    project: String(row?.project || '').trim(),
    target: String(row?.target || row?.platform || '').trim(),
    targetConfig: config?.targets?.[String(row?.target || '').trim()] || null,
    channel,
    locale,
    destination: 'github_release',
    version: String(row?.version || '').trim().replace(/^v/i, ''),
    buildIdentifier: String(row?.id ?? '').trim(),
    headCommit: String(row?.source_commit || row?.version_commit || '').trim(),
    publishProvider: config?.publish?.provider || null,
  };
}

export function resolveGithubReleaseNotesState({ row, config, db = getDb() } = {}) {
  const resolved = resolveDispatchReleaseIdentity(db, githubReleaseIdentityInput(row, config));
  if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason, identity: null };
  const adapter = getReleaseNoteAdapter('github_release');
  const gate = assertReleaseNotesReady(db, {
    identity: resolved.identity, action: 'publish', maxLength: adapter.maxLength,
  });
  if (!gate.allowed) return { ok: false, code: gate.code, reason: gate.reason, identity: resolved.identity };
  const approved = resolveApprovedReleaseNote(db, resolved.identity, { maxLength: adapter.maxLength });
  return { ok: approved.ok, code: approved.code, reason: approved.reason, identity: resolved.identity, note: approved.note };
}

function writeApprovedNotesFile(project, buildId, body) {
  const path = join(buildsLogDir(), `${sanitizeSlug(project)}-${buildId}-release-notes.md`);
  writeFileSync(path, `${String(body || '').replace(/\r\n/g, '\n').trimEnd()}\n`, 'utf8');
  return path;
}

// -- Two separate facts about a build ---------------------------------------
// `row.node` is provenance: the machine that built this. It is history and this
// file never writes it - a build made on the Mac stays a Mac-origin build after
// its files are copied to the PC.
// Local artifact availability is a present-tense fact: every artifact this exact
// build declared is on THIS disk and matches the checksums the build recorded.
// Publishing needs the second fact. It used to ask for the first one, which is
// why a fetched remote build could still not be published.

const LOCAL_AVAILABILITY_ROOT = FETCHED_ARTIFACT_ROOT;

function nodeLabel(node) {
  return String(node || '').trim() || 'another machine';
}

/**
 * Resolve the publish locality of one build without mutating anything.
 * Returns the node check plus, when the artifacts were fetched here, the local
 * paths that stand in for the source machine's paths.
 */
export async function resolvePublishLocality({
  row,
  localNode = 'local',
  fetchedArtifactRoot = LOCAL_AVAILABILITY_ROOT,
  mode = 'full',
} = {}) {
  const rowNode = String(row?.node || '').trim() || 'local';
  const currentNode = String(localNode || '').trim() || 'local';
  if (rowNode === currentNode) {
    return {
      ok: true,
      origin: 'local_build',
      buildNode: rowNode,
      check: { key: 'node', pass: true, reason: `Artifacts are on this node (${currentNode}).` },
      availability: null,
    };
  }
  const availability = await describeLocalArtifactAvailability({ row, root: fetchedArtifactRoot, mode });
  if (availability.available) {
    return {
      ok: true,
      origin: 'fetched_artifacts',
      buildNode: rowNode,
      check: {
        key: 'node',
        pass: true,
        reason: `This build was created on ${nodeLabel(rowNode)}; its files were transferred here and verified against the checksums that build recorded, so it can be published from this node. The build still belongs to ${nodeLabel(rowNode)}.`,
      },
      availability,
    };
  }
  const fetchable = availability.code === ARTIFACT_FETCH_CODES.NOT_FETCHED;
  return {
    ok: false,
    origin: 'remote_build',
    buildNode: rowNode,
    fetchable,
    check: {
      key: 'node',
      pass: false,
      fetchable,
      fetchSourceNode: rowNode,
      fetchCode: availability.code,
      reason: fetchable
        ? `This build was created on ${nodeLabel(rowNode)}, which still holds its files. Fetch them to this machine and Orbit will verify them before publishing.`
        : describeArtifactFetchOutcome(availability.code, { sourceLabel: nodeLabel(rowNode), reason: availability.reason }),
    },
    availability,
  };
}

/** Re-point a manifest at the verified local copies, leaving every other field alone. */
function manifestWithLocalPaths(manifest, availability) {
  if (!availability?.available) return manifest;
  const byRelative = new Map();
  for (const [index, entry] of (availability.authorization?.entries || []).entries()) {
    byRelative.set(entry.relativePath, availability.artifacts[index]);
  }
  return manifest.map((entry) => {
    const relativePath = normalizeRelativePath(entry?.relativePath || entry?.path);
    const local = byRelative.get(relativePath);
    return local ? { ...entry, path: local } : entry;
  });
}

/**
 * Bring a remote-origin build's artifacts to this machine and verify them.
 * Never touches `row.node`, and never makes a partially arrived set visible:
 * that guarantee lives in fetchAndVerifyArtifacts.
 */
export async function fetchBuildArtifactsForPublish({
  buildId,
  localNode = 'local',
  db = getDb(),
  projectRoot = null,
  createTransfer = null,
  fetchedArtifactRoot = LOCAL_AVAILABILITY_ROOT,
  log = null,
} = {}) {
  const row = await applyRecordedProvenance(getBuild(buildId, { db }), projectRoot);
  if (!row) return { ok: false, statusCode: 404, code: 'build_not_found', error: 'Build not found.' };
  const rowNode = String(row.node || '').trim() || 'local';
  const currentNode = String(localNode || '').trim() || 'local';
  if (rowNode === currentNode) {
    return { ok: true, statusCode: 200, code: ARTIFACT_FETCH_CODES.ALREADY_CACHED, message: 'This build was made on this machine; its files are already here.' };
  }
  // Imported lazily: the relay client registers live socket handlers at module
  // load, and the publish path is also reached from scripts and tests that have
  // no relay.
  const factory = createTransfer
    || (await import('./remote-build-client.js')).createRelayArtifactTransfer;
  const result = await fetchAndVerifyArtifacts({
    row,
    transfer: factory(rowNode, { nodeLabel: rowNode }),
    root: fetchedArtifactRoot,
    log,
  });
  const message = describeArtifactFetchOutcome(result.code, { sourceLabel: nodeLabel(rowNode), reason: result.reason });
  if (typeof log === 'function') log(`[publish-runner] ${row.project}: artifact fetch for build ${row.id} from ${rowNode} - ${result.code}`);
  return {
    ok: result.ok,
    statusCode: result.ok ? 200 : (result.code === ARTIFACT_FETCH_CODES.SOURCE_OFFLINE ? 503 : 409),
    code: result.code,
    message,
    error: result.ok ? null : message,
    buildNode: rowNode,
    artifacts: result.artifacts || [],
  };
}

export async function buildPublishPreflight({
  buildId,
  config,
  localNode = 'local',
  db = getDb(),
  projectRoot = null,
  fetchedArtifactRoot = LOCAL_AVAILABILITY_ROOT,
  // The Dispatch panel re-runs preflight on every selection and refresh, and a
  // Windows release is a ~150 MB installer plus metadata. Re-hashing that set on
  // each poll would put minutes of streaming reads on a request path, so the
  // panel re-checks presence and size and the two acting paths below re-hash in
  // full. The set was hashed in full when it was fetched, and neither publish
  // path acts on the cheaper answer.
  localityMode = 'quick',
} = {}) {
  const row = await applyRecordedProvenance(getBuild(buildId, { db }), projectRoot);
  if (!row) return { ok: false, statusCode: 404, error: 'Build not found.', checks: [] };

  const checks = [];
  const versionRecordState = String(row.version_record_state || '').toLowerCase();
  if (versionRecordState === 'recorded') {
    checks.push({ key: 'version-record', pass: true, reason: `Version ${row.version} is recorded by commit ${String(row.version_commit || '').slice(0, 12)}.` });
  } else if (versionRecordState === 'unrecorded' || versionRecordState === 'unpublishable') {
    checks.push({
      key: 'version-record',
      pass: false,
      reason: row.version_record_message || `Version ${row.version} was built, but no commit records that version. Record the release or mark the artifact unpublishable.`,
    });
  }
  const verify = normalizeVerify(row.verify_result);
  if (verify === 'passed' || verify === 'pass') {
    checks.push({ key: 'verification', pass: true, reason: 'This build passed verification.' });
  } else if (verify === 'failed' || row.status === 'failed-verify') {
    checks.push({ key: 'verification', pass: false, reason: FAILED_VERIFY_REFUSAL });
  } else {
    checks.push({ key: 'verification', pass: false, reason: NEVER_VERIFIED_REFUSAL });
  }

  const repo = String(config?.publish?.repo || '').trim();
  const tag = releaseTag(row);
  if (!repo || !tag || config?.publish?.provider !== 'github') {
    checks.push({ key: 'release', pass: false, reason: 'Release publishing is not configured for this build.' });
  } else {
    const release = ghReleaseView(repo, tag);
    if (release.exists && !release.isDraft) checks.push({ key: 'release', pass: false, reason: PUBLISHED_REFUSAL, url: release.url });
    else if (release.error) checks.push({ key: 'release', pass: false, reason: release.error });
    else checks.push({ key: 'release', pass: true, reason: release.exists ? 'A draft release exists and can be updated.' : 'No published release exists for this version.', url: release.url || '' });
  }

  const locality = await resolvePublishLocality({ row, localNode, fetchedArtifactRoot, mode: localityMode });
  checks.push(locality.check);

  // Provenance is untouched by a fetch, so a fetched build still reports its
  // original builder. Only the PATHS move to the verified local copies.
  const manifest = manifestWithLocalPaths(parseManifest(row), locality.availability);
  let artifacts = manifest.map(entry => entry?.path).filter(Boolean);
  let selectionError = null;
  if (isOrbitWindowsBuild(row)) {
    try {
      artifacts = selectPublishArtifacts({ version: row.version, artifacts: manifest });
    } catch (error) {
      selectionError = error?.message || String(error);
    }
  } else if (isOrbitMacBuild(row)) {
    try {
      artifacts = selectMacPublishArtifacts({ version: row.version, artifacts: manifest });
    } catch (error) {
      selectionError = error?.message || String(error);
    }
  }
  const missing = artifacts.filter(file => !file || !existsSync(file));
  if (!manifest.length) {
    checks.push({ key: 'artifacts', pass: false, reason: 'This build has no artifact manifest to publish.', missing: [] });
  } else if (selectionError) {
    checks.push({ key: 'artifacts', pass: false, reason: selectionError, missing: [] });
  } else if (missing.length) {
    checks.push({ key: 'artifacts', pass: false, reason: `Missing artifacts: ${missing.join(', ')}`, missing });
  } else {
    checks.push({ key: 'artifacts', pass: true, reason: 'All artifacts still exist on disk.', artifacts: manifest.map(entry => entry.path) });
  }

  // The Linux helper sits beside the Windows build. A locally built pair is
  // attached with the rest; otherwise GitHub Actions owns it and this reports
  // where that build has got to. Never blocking — a Windows release is not
  // held up by it, and a mismatched helper is named rather than published.
  if (isOrbitWindowsBuild(row) && repo && tag) {
    const version = String(row.version || '').trim().replace(/^v/i, '');
    const local = localHelperAssets(version, projectRoot || orbitRoot);
    if (local.error) {
      checks.push({ key: 'linux-helper', pass: false, blocking: false, reason: local.error });
    } else {
      if (local.assets.length) artifacts = [...artifacts, ...local.assets];
      const assetNames = helperReleaseAssetNames(repo, tag);
      const settled = local.assets.length > 0
        || assetNames.includes(`orbit-linux-helper-${version}-linux-x64.tar.gz`);
      // Only ask GitHub about the workflow when the answer is still open.
      const runs = settled ? null : helperWorkflowRuns(helperSourceRepo());
      checks.push(describeHelperState({
        version,
        tag,
        assetNames,
        hasLocalAssets: local.assets.length > 0,
        runs,
      }));
    }
  }

  // Reviewed notes decide the release body and gate go-live. Staging a draft
  // stays possible without them so a blocked release keeps its artifact; the
  // check is reported either way so the Dispatch panel can show what is left.
  const notesState = resolveGithubReleaseNotesState({ row, config, db });
  let notesPath = row.release_notes_path || '';
  if (notesState.ok && notesState.note?.body) {
    try {
      notesPath = writeApprovedNotesFile(row.project, row.id, notesState.note.body);
    } catch (error) {
      notesState.ok = false;
      notesState.reason = `Approved release notes could not be written for publication: ${error?.message || error}`;
    }
  }
  checks.push({
    key: 'release-notes',
    pass: notesState.ok === true,
    blocking: false,
    reason: notesState.ok
      ? `Approved release notes (revision ${notesState.note.revision}) will be the release body.`
      : `${notesState.reason || 'No approved release notes exist for this release.'} A draft can still be staged; going live is blocked until notes are approved.`,
  });

  const failed = checks.find(check => !check.pass && check.blocking !== false);
  return {
    ok: !failed,
    statusCode: failed ? 409 : 200,
    error: failed?.reason || null,
    build: row,
    repo,
    tag,
    title: releaseTitle(config, row),
    notes: notesPath,
    releaseNotes: notesState,
    artifacts,
    checks,
    locality,
  };
}

function runPublishScript({ projectRoot, repo, tag, title, notes, artifacts, logPath, buildId }) {
  return new Promise((resolveRun) => {
    const logStream = createWriteStream(logPath, { flags: 'a' });
    const args = [join(orbitRoot, 'scripts', 'publish-release.mjs'), '--build-id', String(buildId), '--repo', repo, '--tag', tag, '--title', title];
    if (notes) args.push('--notes', notes);
    for (const artifact of artifacts) args.push('--file', artifact);

    appendLog(logStream, `[${nowSql()}] $ node ${args.map(arg => JSON.stringify(arg)).join(' ')}\n`);
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let output = '';
    const capture = (chunk) => {
      const text = chunk.toString();
      output += text;
      appendLog(logStream, text);
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.on('error', (err) => {
      appendLog(logStream, `\n[publish-error] ${err.message}\n`);
      logStream.end();
      resolveRun({ ok: false, error: err.message, output });
    });
    child.on('close', (code, signal) => {
      appendLog(logStream, `\n[exit] code=${code ?? 'null'} signal=${signal ?? 'null'}\n`);
      logStream.end();
      const urlMatch = output.match(/PUBLISH_URL=(\S+)/);
      resolveRun({
        ok: code === 0,
        code,
        signal,
        output,
        url: urlMatch ? urlMatch[1] : '',
        error: code === 0 ? null : (output.trim().split(/\r?\n/).filter(Boolean).at(-1) || 'Publish failed.'),
      });
    });
  });
}

export async function startPublishDraft({
  buildId,
  config,
  projectRoot,
  localNode = 'local',
  db = getDb(),
  fetchedArtifactRoot = LOCAL_AVAILABILITY_ROOT,
  log = null,
} = {}) {
  // Creating the draft uploads real bytes, so this path re-hashes in full.
  const preflight = await buildPublishPreflight({ buildId, config, localNode, db, projectRoot, fetchedArtifactRoot, localityMode: 'full' });
  if (!preflight.ok) return { ok: false, statusCode: preflight.statusCode || 409, error: preflight.error, checks: preflight.checks };
  const project = preflight.build.project;
  if (activePublishes.has(project)) {
    return { ok: false, statusCode: 409, error: 'Publish already running for this project.', checks: preflight.checks };
  }
  const logPath = join(buildsLogDir(), `${sanitizeSlug(project)}-${preflight.build.id}-publish.log`);
  const promise = runPublishScript({
    projectRoot,
    buildId: preflight.build.id,
    repo: preflight.repo,
    tag: preflight.tag,
    title: preflight.title,
    notes: preflight.notes,
    artifacts: preflight.artifacts,
    logPath,
  }).then((result) => {
    if (!result.ok) {
      if (typeof log === 'function') log(`[publish-runner] ${project}: publish failed for build ${preflight.build.id} — ${result.error}`);
      return result;
    }
    const publishUrl = result.url || `https://github.com/${preflight.repo}/releases`;
    db.prepare("UPDATE builds SET publish_state = 'draft', publish_url = ? WHERE id = ?").run(publishUrl, preflight.build.id);
    pruneArtifacts({ db, project, projectRoot, config });
    if (typeof log === 'function') log(`[publish-runner] ${project}: draft ready for build ${preflight.build.id}`);
    return { ...result, publish_state: 'draft', publish_url: publishUrl };
  }).finally(() => {
    activePublishes.delete(project);
  });
  activePublishes.set(project, { buildId: Number(buildId), startedAt: nowSql(), promise, logPath });
  return { ok: true, promise, logPath, checks: preflight.checks };
}

export async function goLivePublish({
  buildId,
  config,
  localNode = 'local',
  db = getDb(),
  projectRoot = null,
  fetchedArtifactRoot = LOCAL_AVAILABILITY_ROOT,
  log = null,
} = {}) {
  const row = await applyRecordedProvenance(getBuild(buildId, { db }), projectRoot);
  if (!row) return { ok: false, statusCode: 404, error: 'Build not found.' };
  if (['unrecorded', 'unpublishable'].includes(String(row.version_record_state || '').toLowerCase())) {
    return { ok: false, statusCode: 409, error: row.version_record_message || `Version ${row.version} is not recorded and cannot be published.` };
  }

  const state = String(row.publish_state || 'none').toLowerCase();
  if (state === 'published') return { ok: false, statusCode: 409, error: 'This release is already live.' };
  if (state !== 'draft') return { ok: false, statusCode: 409, error: "This build isn't published as a draft yet." };
  if (activePublishes.has(row.project)) return { ok: false, statusCode: 409, error: 'Publish already running for this project.' };

  const repo = String(config?.publish?.repo || '').trim();
  const tag = releaseTag(row);
  if (!repo || !tag || config?.publish?.provider !== 'github') {
    return { ok: false, statusCode: 409, error: 'Release publishing is not configured for this build.' };
  }

  // Same separation as the draft path: a remote-origin build may go live from
  // here once its artifacts are verified locally. `row.node` is not consulted as
  // a stand-in for that fact, and is not rewritten by it.
  const locality = await resolvePublishLocality({ row, localNode, fetchedArtifactRoot, mode: 'full' });
  if (!locality.ok) {
    return { ok: false, statusCode: 409, code: locality.check.fetchCode || 'artifacts_not_local', error: locality.check.reason };
  }

  // Going live is customer-facing, so approved, current notes are mandatory.
  // The artifact and the draft are preserved when this blocks.
  const notesState = resolveGithubReleaseNotesState({ row, config, db });
  if (!notesState.ok) {
    return {
      ok: false,
      statusCode: 409,
      code: notesState.code || 'release_notes_required',
      error: `${notesState.reason || 'This release has no approved release notes.'} Approve them in Dispatch, then publish. The draft and its artifacts are untouched.`,
    };
  }
  const notesPublication = prepareGithubReleaseNotes(db, {
    identity: notesState.identity,
    artifactReference: { buildId: row.id, tag },
    actor: notesState.note?.approved_by || null,
  });
  if (!notesPublication.ok) {
    return {
      ok: false,
      statusCode: 409,
      code: notesPublication.code || 'release_notes_required',
      error: `${notesPublication.reason || 'Approved release notes could not be bound to this publication.'} The draft and its artifacts are untouched.`,
    };
  }

  const release = ghReleaseView(repo, tag);
  if (release.error) return { ok: false, statusCode: 502, error: release.error };
  if (!release.exists) return { ok: false, statusCode: 404, error: 'The draft release no longer exists on GitHub.' };
  if (!release.isDraft) {
    const publishUrl = release.url || row.publish_url || `https://github.com/${repo}/releases`;
    db.prepare("UPDATE builds SET publish_state = 'published', publish_url = ? WHERE id = ?").run(publishUrl, row.id);
    if (notesPublication.record?.id) {
      recordGithubReleaseOutcome(db, notesPublication.record.id, {
        uploaded: true, confirmed: true, released: true, url: publishUrl,
        response: 'The release was already live on GitHub with the approved body.',
      });
    }
    if (typeof log === 'function') log(`[publish-runner] ${row.project}: release already live for build ${row.id}; synced local state`);
    return { ok: true, publish_state: 'published', publish_url: publishUrl, alreadyLive: true };
  }

  const result = ghReleaseEditDraft(repo, tag);
  if (!result.ok) {
    if (notesPublication.record?.id) {
      recordGithubReleaseOutcome(db, notesPublication.record.id, { uploaded: true, confirmed: false, response: result.error });
    }
    return { ok: false, statusCode: 502, error: result.error };
  }

  const publishUrl = release.url || row.publish_url || `https://github.com/${repo}/releases`;
  db.prepare("UPDATE builds SET publish_state = 'published', publish_url = ? WHERE id = ?").run(publishUrl, row.id);
  // The tag exists only now, so this is the first moment the helper job can find
  // the release. Never allowed to affect the outcome of a release that is live.
  dispatchLinuxHelperBuild({ tag, repo, log });
  if (notesPublication.record?.id) {
    recordGithubReleaseOutcome(db, notesPublication.record.id, {
      uploaded: true, confirmed: true, released: true, url: publishUrl,
      response: 'GitHub reported the release as published with the approved body.',
    });
  }
  if (typeof log === 'function') log(`[publish-runner] ${row.project}: release published for build ${row.id}`);
  return { ok: true, publish_state: 'published', publish_url: publishUrl, alreadyLive: false };
}

export function getPublishLogPath(buildId, { db = getDb() } = {}) {
  const row = getBuild(buildId, { db });
  if (!row) return null;
  const active = activePublishes.get(row.project);
  if (active?.buildId === Number(buildId) && active.logPath) return active.logPath;
  return join(buildsLogDir(), `${sanitizeSlug(row.project)}-${row.id}-publish.log`);
}

export function hasActivePublish(project) {
  return activePublishes.has(project);
}

export function tailPublishLog(logPath, { lines = 200, maxBytes = PUBLISH_LOG_MAX_TAIL_BYTES } = {}) {
  if (!logPath || !existsSync(logPath)) return '';
  const stat = statSync(logPath);
  const start = Math.max(0, stat.size - Math.max(1, maxBytes));
  const stream = createReadStream(logPath, { start, end: stat.size > 0 ? stat.size - 1 : 0 });
  return new Promise((resolveTail, rejectTail) => {
    let data = '';
    stream.on('data', chunk => { data += chunk.toString(); });
    stream.on('error', rejectTail);
    stream.on('end', () => {
      const count = Math.max(1, Math.min(Number(lines) || 200, 1000));
      resolveTail(data.split(/\r?\n/).slice(-count).join('\n'));
    });
  });
}

export {
  FAILED_VERIFY_REFUSAL,
  NEVER_VERIFIED_REFUSAL,
  PUBLISHED_REFUSAL,
  activePublishes as _activePublishesForTests,
  dispatchLinuxHelperBuild,
};
