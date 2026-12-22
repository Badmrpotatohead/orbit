#!/usr/bin/env node
// Publish verified artifacts to a DRAFT GitHub release. Auth uses the logged-in
// `gh` CLI. The script independently refuses to mutate a published release.
//
// Usage:
//   node scripts/publish-release.mjs --build-id 12345
//   node scripts/publish-release.mjs --build-id 12345 --repo owner/repo --tag v1.2.3 --title "Title" --notes NOTES.md
//   node scripts/publish-release.mjs --build-id 12345 --dry-run
//
// Unscoped GitHub transport (no Dispatch provenance) is a separate contract:
//   node scripts/publish-release.mjs --raw-artifacts --repo owner/repo --tag v1.2.3 --title "Title" --file dist/app.exe
// Supplying --file/--files without --build-id does not publish a Dispatch release.

import { createHash } from 'node:crypto';
import { execFileSync } from '../src/managed-child-process.js';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordDraftRelease } from '../src/release-announce.js';
import { parseHelperAssetName, selectLinuxHelperReleaseAssets } from '../src/linux-helper-release-asset.js';
import { HELPER_WORKFLOW_FILE, classifyHelperWorkflowRuns, judgeReleaseAssets } from '../src/linux-helper-release-state.js';
import { judgeReleaseTestSummary, releaseTestSummaryName } from './lib/release-test-summary.mjs';

process.env.ORBIT_RELEASE_BUILD = '1';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ghBin = process.env.ORBIT_GH_BIN || 'gh';
const ghPrefixArgs = (() => {
  if (process.env.ORBIT_GH_ARGS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ORBIT_GH_ARGS_JSON);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {}
  }
  return String(process.env.ORBIT_GH_ARGS || '').split(/\s+/).filter(Boolean);
})();

const FAILED_VERIFY_REFUSAL = 'This build failed verification and cannot be published.';
const NEVER_VERIFIED_REFUSAL = 'This build was never verified and cannot be published.';

function missingBuildIdError(raw) {
  if (raw?.files?.length) {
    return new Error(
      '[publish] Missing --build-id. Supplying --file/--files does not publish a Dispatch release; pass --build-id <id> to publish that exact build\'s artifacts. Unscoped GitHub transport (no Dispatch provenance) requires the explicit --raw-artifacts flag together with --repo, --tag, and --file.',
    );
  }
  return new Error(
    '[publish] Missing --build-id. Dispatch publish requires the exact build id; it no longer uses the latest verified build.\nExample: npm run publish:release -- --build-id 12345',
  );
}

function parseArgs(argv) {
  const out = { files: [], dryRun: false, rawArtifacts: false, buildId: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--raw-artifacts') {
      out.rawArtifacts = true;
    } else if (arg === '--build-id') {
      out.buildId = String(argv[++i] ?? '').trim();
      if (!out.buildId) throw new Error('Missing value for --build-id.');
    } else if (arg === '--repo') {
      out.repo = argv[++i];
    } else if (arg === '--tag') {
      out.tag = argv[++i];
    } else if (arg === '--title') {
      out.title = argv[++i];
    } else if (arg === '--notes') {
      out.notes = argv[++i];
    } else if (arg === '--file') {
      out.files.push(argv[++i]);
    } else if (arg === '--files') {
      out.files.push(...String(argv[++i] || '').split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

function gh(args, { capture = false, allowFail = false } = {}) {
  try {
    return {
      ok: true,
      out: execFileSync(ghBin, [...ghPrefixArgs, ...args], {
        cwd: root,
        encoding: 'utf8',
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
      }) || '',
    };
  } catch (err) {
    const out = `${err?.stdout || ''}${err?.stderr || ''}`;
    if (allowFail) return { ok: false, out };
    throw new Error(out.trim() || err?.message || 'gh command failed.');
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Number(ms) || 1));
}

function inspectRelease(repo, tag) {
  const view = gh(['release', 'view', tag, '--repo', repo, '--json', 'databaseId,tagName,isDraft,url'], { capture: true, allowFail: true });
  if (!view.ok) return { exists: false, isDraft: false, url: '', error: view.out || '' };
  try {
    const parsed = JSON.parse(view.out || '{}');
    return { exists: true, isDraft: parsed.isDraft === true, url: parsed.url || '', data: parsed };
  } catch {
    return { exists: false, isDraft: false, url: '', error: 'GitHub returned an unreadable release record.' };
  }
}

function waitForDraft(repo, tag, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const release = inspectRelease(repo, tag);
    if (release.exists) return release;
    sleep(100);
  }
  return inspectRelease(repo, tag);
}

function ensureDraftRelease(options) {
  const existing = inspectRelease(options.repo, options.tag);
  if (existing.exists) {
    if (!existing.isDraft) throw new Error('This version is already published — publishing again would overwrite a live release.');
    return { ...existing, created: false };
  }

  const notesArgs = options.notes ? ['--notes-file', options.notes] : ['--notes', options.title];
  const created = gh([
    'release', 'create', options.tag,
    '--repo', options.repo,
    '--draft', '--target', 'main', '--title', options.title,
    ...notesArgs,
  ], { capture: true, allowFail: true });
  if (created.ok) {
    const release = waitForDraft(options.repo, options.tag);
    if (!release.exists || !release.isDraft) throw new Error('GitHub created the release but its draft identity could not be verified.');
    return { ...release, created: true };
  }

  // Two nodes may observe "missing" together. GitHub's unique release tag is
  // the cross-node compare-and-set: exactly one create succeeds; every loser
  // must discover and join that same draft rather than creating another.
  const joined = waitForDraft(options.repo, options.tag);
  if (!joined.exists) throw new Error(created.out.trim() || 'GitHub could not create or discover the draft release.');
  if (!joined.isDraft) throw new Error('This version became live while Orbit was joining its draft release.');
  return { ...joined, created: false, joinedAfterRace: true };
}

function releaseAssets(repo, releaseId) {
  const id = String(releaseId || '').trim();
  if (!id) throw new Error('GitHub draft release has no database id; its assets could not be inspected.');
  const response = gh(['api', `repos/${repo}/releases/${encodeURIComponent(id)}`], { capture: true, allowFail: true });
  if (!response.ok) throw new Error(response.out.trim() || 'GitHub release assets could not be inspected.');
  let parsed;
  try { parsed = JSON.parse(response.out || '{}'); } catch { throw new Error('GitHub returned unreadable release asset metadata.'); }
  return new Map((Array.isArray(parsed.assets) ? parsed.assets : []).map(asset => [String(asset?.name || ''), asset]));
}

function sha256File(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytesRead));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function localAsset(file) {
  const bytes = statSync(file).size;
  const sha256 = sha256File(file);
  return { file, name: file.split(/[\\/]/).pop(), bytes, digest: `sha256:${sha256}` };
}

function assetMatches(remote, local) {
  return Number(remote?.size) === local.bytes
    && String(remote?.digest || '').trim().toLowerCase() === local.digest;
}

function uploadDraftAsset(repo, tag, releaseId, file) {
  const release = inspectRelease(repo, tag);
  if (!release.exists || !release.isDraft) throw new Error('The release is no longer a draft; automatic asset attachment stopped.');
  const local = localAsset(file);
  const before = releaseAssets(repo, releaseId).get(local.name);
  if (before) {
    if (assetMatches(before, local)) {
      console.log(`[publish] already attached (verified): ${local.name}`);
      return { uploaded: false, replay: true };
    }
    throw new Error(`Draft asset ${local.name} already exists with different content; Orbit refused to overwrite it.`);
  }

  const upload = gh(['release', 'upload', tag, file, '--repo', repo], { capture: true, allowFail: true });
  if (upload.ok) return { uploaded: true, replay: false };

  // A same-name upload can win between inspection and upload. Re-read the
  // durable asset receipt and accept only byte-for-byte identity by size and
  // GitHub's sha256 digest. Never use --clobber.
  const raced = releaseAssets(repo, releaseId).get(local.name);
  if (raced && assetMatches(raced, local)) {
    console.log(`[publish] joined concurrent upload (verified): ${local.name}`);
    return { uploaded: false, replay: true };
  }
  throw new Error(upload.out.trim() || `GitHub could not upload ${local.name}.`);
}

function assertGhReady() {
  try {
    execFileSync(ghBin, [...ghPrefixArgs, '--version'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    throw new Error('GitHub CLI (gh) is not installed or is not on PATH. Install gh and sign in before publishing.');
  }
  const auth = gh(['auth', 'status'], { capture: true, allowFail: true });
  if (!auth.ok) {
    throw new Error('GitHub CLI (gh) is not authenticated. Run `gh auth login` before publishing.');
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function isNativeAbiLoadFailure(error) {
  return error?.code === 'ERR_DLOPEN_FAILED'
    || /NODE_MODULE_VERSION|better_sqlite3\.node|better-sqlite3.*(?:compiled|ABI)/i.test(String(error?.message || ''));
}

function parseManifest(row) {
  try {
    const parsed = JSON.parse(row?.artifact_manifest || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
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

function assertBuildPublishable(row) {
  const versionRecordState = String(row?.version_record_state || '').toLowerCase();
  if (versionRecordState === 'unrecorded' || versionRecordState === 'unpublishable') {
    throw new Error(row.version_record_message || `Version ${row.version} was built, but no commit records that version. Record the release or mark the artifact unpublishable.`);
  }
  const verify = String(row?.verify_result || '').trim().toLowerCase();
  if (verify === 'passed' || verify === 'pass') return;
  if (verify === 'failed' || row?.status === 'failed-verify') throw new Error(FAILED_VERIFY_REFUSAL);
  throw new Error(NEVER_VERIFIED_REFUSAL);
}

async function loadExactBuild(buildId) {
  try {
    const { initQueue } = await import('../src/queue.js');
    const { getBuild } = await import('../src/modules/build-runner.js');
    await initQueue();
    return getBuild(buildId);
  } catch (error) {
    if (isNativeAbiLoadFailure(error)) {
      const fault = new Error(
        '[publish] Queue history is unavailable because better-sqlite3 failed to load under the current Node ABI. Run publish:release through the Electron-Node wrapper.',
        { cause: error },
      );
      console.error(`[publish] runtime/environment fault: ${fault.message}`);
      throw fault;
    }
    throw error;
  }
}

async function artifactsFromBuild(row) {
  const { selectPublishArtifacts, selectMacPublishArtifacts } = await import('../src/modules/publish-runner.js');
  const manifest = parseManifest(row);
  if (!manifest.length) throw new Error(`[publish] build ${row.id} has no artifact manifest to publish.`);
  let files = manifest.map(entry => entry?.path).filter(Boolean);
  if (isOrbitWindowsBuild(row)) {
    files = selectPublishArtifacts({ version: row.version, artifacts: manifest });
  } else if (isOrbitMacBuild(row)) {
    files = selectMacPublishArtifacts({ version: row.version, artifacts: manifest });
  }
  const version = String(row.version || '').trim().replace(/^v/i, '');
  let helperFromCi = false;
  if (isOrbitWindowsBuild(row) && version) {
    const helperAssets = selectLinuxHelperReleaseAssets(version, join(root, 'dist'));
    if (helperAssets.length) {
      console.log(`[publish] including the locally built Linux helper for ${version}`);
      files = [...files, ...helperAssets];
    } else {
      console.log(`[publish] no local Linux helper for ${version}; GitHub Actions (${HELPER_WORKFLOW_FILE}) owns it.`);
      helperFromCi = true;
    }
  }
  return { files, helperFromCi };
}

// The gate's summary is staged with the build's artifacts, so it survives the
// throwaway release worktree the build ran in. Return the directory that holds
// that staged dist/ so judgeReleaseTestSummary can find the summary there;
// null falls back to this checkout.
function stagedEvidenceRoot(row, version) {
  const name = releaseTestSummaryName(version);
  for (const entry of parseManifest(row)) {
    const path = entry?.path;
    if (!path) continue;
    if (String(path).split(/[\\/]/).pop() !== name) continue;
    const dist = dirname(resolve(path));
    if (basename(dist).toLowerCase() !== 'dist') continue;
    return dirname(dist);
  }
  return null;
}

async function resolveBuildScopedOptions(raw) {
  const row = await loadExactBuild(raw.buildId);
  if (!row) {
    throw new Error(`[publish] Build ${raw.buildId} was not found. Pass the exact Dispatch build id, not a version or "latest verified".`);
  }
  assertBuildPublishable(row);
  const { files, helperFromCi } = await artifactsFromBuild(row);
  const version = String(row.version || '').trim().replace(/^v/i, '');
  if (!version) throw new Error(`[publish] build ${row.id} has no version, so it cannot be published.`);
  const releasePath = join(root, 'orbit-release.json');
  const release = existsSync(releasePath) ? readJson(releasePath) : {};
  const tag = String(raw.tag || '').trim() || `v${version}`;
  const title = String(raw.title || '').trim()
    || (release?.displayName ? `${release.displayName} ${version}` : `${row.project || 'Orbit'} ${version}`);
  const notes = raw.notes || row.release_notes_path || '';
  if (raw.files.length) {
    const buildSet = new Set(files.map(file => resolve(file)));
    const extra = raw.files.map(file => resolve(root, file)).filter(file => !buildSet.has(file));
    if (extra.length) {
      throw new Error(`[publish] --file is not a substitute for --build-id; extra files are not part of build ${row.id}: ${extra.join(', ')}`);
    }
  }
  console.log(`[publish] exact build-id ${row.id} (${version})`);
  return {
    repo: raw.repo || release?.publish?.repo || '',
    tag,
    title,
    notes,
    files,
    helperFromCi,
    buildId: String(row.id),
    evidenceRoot: stagedEvidenceRoot(row, version),
  };
}

// ── The Linux helper's other half ────────────────────────────
// The release is complete only when the Windows installer and the helper for
// the SAME version are both attached. This side asks GitHub what is actually
// on the release, refuses a helper for any other version by name, and starts
// the CI job when the helper is still missing.

function sourceRepoSlug() {
  const configured = String(process.env.ORBIT_HELPER_WORKFLOW_REPO || '').trim();
  if (configured) return configured;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim();
    const match = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function helperWorkflowRuns(sourceRepo, tag) {
  const listed = gh([
    'run', 'list', '--repo', sourceRepo, '--workflow', HELPER_WORKFLOW_FILE,
    '--limit', '20', '--json', 'databaseId,displayTitle,headBranch,status,conclusion,url,createdAt',
  ], { capture: true, allowFail: true });
  if (!listed.ok) return null;
  try {
    const parsed = JSON.parse(listed.out || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
}

function startHelperBuild(tag, version) {
  const sourceRepo = sourceRepoSlug();
  if (!sourceRepo) {
    console.error(`[publish] the Linux helper for ${version} was not started: this checkout has no origin remote to run ${HELPER_WORKFLOW_FILE} in.`);
    return;
  }
  const runs = helperWorkflowRuns(sourceRepo, tag);
  const current = classifyHelperWorkflowRuns(runs, { tag });
  if (current.state === 'queued' || current.state === 'building') {
    console.log(`[publish] the Linux helper for ${version} is already ${current.state} in GitHub Actions: ${current.url}`);
    return;
  }
  const dispatched = gh([
    'workflow', 'run', HELPER_WORKFLOW_FILE, '--repo', sourceRepo, '--ref', 'master',
    '-f', `tag=${tag}`, '-f', `version=${version}`,
  ], { capture: true, allowFail: true });
  if (!dispatched.ok) {
    console.error(`[publish] the Linux helper for ${version} could not be started: ${dispatched.out.trim() || 'GitHub refused the workflow dispatch.'}`);
    console.error(`[publish] start it by hand from the Actions tab of ${sourceRepo} (${HELPER_WORKFLOW_FILE}, ref master, tag ${tag}), or build it on the release machine with: npm run package:linux-helper`);
    return;
  }
  console.log(`[publish] started the Linux helper build for ${version} in ${sourceRepo} (${HELPER_WORKFLOW_FILE}, trusted master workflow, tag ${tag}).`);
}

/** Only Orbit's own release carries a Linux helper; other projects publish through here too. */
function isOrbitRelease(repo) {
  const releasePath = join(root, 'orbit-release.json');
  if (!existsSync(releasePath)) return false;
  try {
    return String(readJson(releasePath)?.publish?.repo || '').trim() === String(repo || '').trim();
  } catch {
    return false;
  }
}

// Orbit's own release must carry the release-test evidence the build gate wrote:
// dist/RELEASE-TESTS-<version>.md beside the release notes. This runs before any
// GitHub mutation, so a refusal leaves nothing half-created on the release page.
// Other projects never produce that file and are not gated on it.
function assertReleaseTestEvidence(options) {
  if (!isOrbitRelease(options.repo)) return;
  // A Dispatch build runs the gate inside its own throwaway release worktree,
  // so the summary it wrote never exists in this checkout's dist/. The build
  // stages it with the artifacts (role release_test_evidence), and
  // evidenceRoot points at that staged copy. Publishing outside Dispatch still
  // reads this checkout's dist/.
  const verdict = judgeReleaseTestSummary({ root: options.evidenceRoot || root, version: options.version });
  if (!verdict.ok) throw new Error(verdict.message);
  if (verdict.override) {
    console.error(`[publish] tests skipped for ${options.version}: ${verdict.message}`);
    console.error('[publish] this draft is assembled WITHOUT a passing release-test run; the override is recorded in the summary file.');
    return;
  }
  console.log(`[publish] release tests: ${verdict.message}`);
}

function reportReleaseCompleteness({ repo, tag, releaseId, version, helperFromCi }) {
  if (!isOrbitRelease(repo)) return null;
  const attached = [...releaseAssets(repo, releaseId).keys()];
  let verdict;
  try {
    verdict = judgeReleaseAssets({ version, assetNames: attached });
  } catch (error) {
    if (error?.code === 'helper_asset_version_invalid') {
      console.log(`[publish] ${tag} is not a version tag a Linux helper can be locked to; the helper check was skipped.`);
      return null;
    }
    throw error;
  }
  if (verdict.refusal) throw new Error(`${verdict.refusal.code}: ${verdict.refusal.message}`);
  if (!verdict.helperComplete && helperFromCi) startHelperBuild(tag, version);
  if (verdict.complete) {
    console.log(`[publish] release ${tag} is complete: the Windows installer and the Linux helper for ${version} are both attached.`);
  } else {
    console.log(`[publish] release ${tag} is NOT complete yet; still missing: ${verdict.missing.join(', ') || 'nothing named'}.`);
  }
  return verdict;
}

async function normalizeOptions(raw) {
  if (raw.rawArtifacts && raw.buildId) {
    throw new Error('[publish] --raw-artifacts and --build-id are mutually exclusive. Dispatch publish uses --build-id; unscoped GitHub transport uses --raw-artifacts.');
  }
  if (!raw.buildId && !raw.rawArtifacts) throw missingBuildIdError(raw);
  const base = raw.rawArtifacts ? raw : await resolveBuildScopedOptions(raw);
  const repo = String(base.repo || '').trim();
  const tag = String(base.tag || '').trim();
  const title = String(base.title || tag || '').trim();
  const notes = base.notes ? resolve(root, base.notes) : '';
  const files = (base.files || []).map(file => resolve(root, file));
  if (!repo) throw new Error('Missing --repo.');
  if (!tag) throw new Error('Missing --tag.');
  if (!title) throw new Error('Missing --title.');
  if (!files.length) throw new Error(raw.rawArtifacts ? 'Missing --file/--files artifacts.' : `[publish] build ${raw.buildId} has no artifacts to publish.`);
  for (const file of files) {
    if (!existsSync(file)) throw new Error(`Artifact does not exist: ${file}`);
  }
  if (notes && !existsSync(notes)) throw new Error(`Release notes file does not exist: ${notes}`);
  const version = tag.replace(/^v/i, '');
  // Whoever called us either handed over a helper pair or did not. When they
  // did not, CI owns the helper for this version and publishing starts it.
  const helperFromCi = base.helperFromCi ?? !files.some(file => parseHelperAssetName(file.split(/[\\/]/).pop()));
  return {
    repo,
    tag,
    title,
    notes,
    files,
    version,
    helperFromCi,
    // Carried from resolveBuildScopedOptions: the staged copy of the gate's
    // summary. Dropping it here sent the evidence check back to this checkout's
    // dist/, which a Dispatch build never writes — 2.163.55 built and staged
    // dist/RELEASE-TESTS-2.163.55.md and still refused to publish.
    evidenceRoot: base.evidenceRoot || null,
    dryRun: raw.dryRun,
    buildId: raw.rawArtifacts ? '' : String(base.buildId || raw.buildId),
    rawArtifacts: raw.rawArtifacts === true,
  };
}

let publishOptions = null;
let coordinatedDraft = null;

try {
  publishOptions = await normalizeOptions(parseArgs(process.argv.slice(2)));
  const options = publishOptions;
  assertGhReady();
  assertReleaseTestEvidence(options);

  console.log(`[publish] ${options.tag} -> ${options.repo} (DRAFT)${options.buildId ? ` build-id ${options.buildId}` : options.rawArtifacts ? ' raw-artifacts' : ''}`);
  for (const file of options.files) console.log(`  - ${file}`);
  console.log(`  notes: ${options.notes || '(none)'}`);

  const inspected = inspectRelease(options.repo, options.tag);
  if (inspected.exists && !inspected.isDraft) {
    throw new Error('This version is already published — publishing again would overwrite a live release.');
  }

  if (options.dryRun) {
    console.log(`[publish] DRY RUN — would ${inspected.exists ? 'join the existing draft' : 'claim or join one draft'} ${options.tag}.`);
    process.exit(0);
  }

  coordinatedDraft = ensureDraftRelease(options);
  console.log(`[publish] ${coordinatedDraft.created ? 'created' : 'joined'} draft ${options.tag} ...`);
  const releaseId = coordinatedDraft.data?.databaseId;
  for (const file of options.files) uploadDraftAsset(options.repo, options.tag, releaseId, file);
  reportReleaseCompleteness({
    repo: options.repo,
    tag: options.tag,
    releaseId,
    version: options.version,
    helperFromCi: options.helperFromCi,
  });

  const finalRelease = gh(['release', 'view', options.tag, '--repo', options.repo, '--json', 'databaseId,tagName,isDraft,url'], { capture: true, allowFail: true });
  let finalReleaseData = null;
  try { finalReleaseData = finalRelease.ok ? JSON.parse(finalRelease.out) : null; } catch {}
  if (!finalReleaseData || finalReleaseData.isDraft !== true) {
    throw new Error('The release draft could not be verified after asset upload.');
  }
  if (finalReleaseData?.databaseId && finalReleaseData?.tagName && finalReleaseData?.isDraft === true) {
    recordDraftRelease({ repo: options.repo, releaseId: finalReleaseData.databaseId, tag: finalReleaseData.tagName, version: options.tag.replace(/^v/i, ''), url: finalReleaseData.url || '' });
  } else {
    console.error('[release-announce] failed to persist draft watcher record; the draft remains safe but will not be announced automatically.');
  }
  console.log('');
  console.log('[publish] DRAFT ready. Review and click Publish here:');
  console.log(`PUBLISH_URL=${finalReleaseData?.url || `https://github.com/${options.repo}/releases`}`);
} catch (err) {
  const orphanNotice = coordinatedDraft?.created && publishOptions
    ? ` Draft ${publishOptions.tag} was created and remains on GitHub at ${coordinatedDraft.url || `https://github.com/${publishOptions.repo}/releases`}; retry will join it rather than create a duplicate.`
    : '';
  console.error(`[publish] ${err?.message || err}${orphanNotice}`);
  process.exit(1);
}
