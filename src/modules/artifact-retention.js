import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';

const DEFAULT_RETAIN_BUILDS = 2;
const parseManifest = row => { try { const parsed = JSON.parse(row?.artifact_manifest || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; } };
const versionOf = value => String(value || '').trim().replace(/^v/i, '');
const isWindows = row => String(row?.platform || '').toLowerCase() === 'win' || String(row?.target || '').toLowerCase().includes('win');

export function orbitWindowsArtifactNames(version) {
  const v = versionOf(version); if (!v) return [];
  const installer = `Orbit-by-Sivants-Setup-${v}.exe`;
  return [installer, `${installer}.blockmap`, 'latest.yml'];
}

const relativeArtifactPath = item => item?.staged_relative_path || item?.source_relative_path || item?.relativePath || item?.path || '';

function materializeArtifactEntry(entry, artifactRoot) {
  if (!entry || typeof entry !== 'object') return entry;
  const relativePath = relativeArtifactPath(entry);
  return {
    ...entry,
    relativePath: entry.relativePath || relativePath,
    path: entry.path || (artifactRoot && relativePath ? resolve(artifactRoot, relativePath) : relativePath),
  };
}

export function deriveBuildArtifactManifest({ project, version, targetConfig, artifacts = [], artifactRoot = '' } = {}) {
  const entries = Array.isArray(artifacts) ? artifacts : [];
  const resolvedArtifactRoot = String(artifactRoot || '').trim();
  const materializedEntries = entries.map(entry => materializeArtifactEntry(entry, resolvedArtifactRoot));
  if (String(project || '').toLowerCase() !== 'orbit' || String(targetConfig?.platform || '').toLowerCase() !== 'win') return materializedEntries;
  const names = orbitWindowsArtifactNames(version);
  // Keep the release gate's summary (scripts/lib/release-test-summary.mjs
  // releaseTestSummaryName) so the publisher can find its evidence. It is not
  // an upload asset: selectPublishArtifacts still uploads only `names`.
  const summary = names.length ? `RELEASE-TESTS-${versionOf(version)}.md` : null;
  const derived = [...names, ...(summary ? [summary] : [])].map((name) => {
    const entry = materializedEntries.find(item => basename(String(relativeArtifactPath(item))) === name);
    if (!entry) return null;
    return entry;
  }).filter(Boolean);
  if (materializedEntries.length > 0 && names.length > 0 && derived.length === 0) {
    const paths = materializedEntries.map(relativeArtifactPath).filter(Boolean);
    throw new Error(`No Windows release artifacts matched expected names (${names.join(', ')}); inspected paths: ${paths.join(', ') || '(none)'}.`);
  }
  return derived;
}

/** Fix directory snapshots before any retention operation can inspect manifests. */
export function backfillArtifactManifests({ db } = {}) {
  const update = db.prepare('UPDATE builds SET artifact_manifest = ? WHERE id = ?'); let changed = 0;
  for (const row of db.prepare('SELECT id, version, platform, target, artifact_manifest FROM builds').all()) {
    const current = parseManifest(row);
    const next = !versionOf(row.version) ? [] : (!isWindows(row) ? current : deriveBuildArtifactManifest({ project: 'orbit', version: row.version, targetConfig: { platform: 'win' }, artifacts: current }));
    if (JSON.stringify(current) !== JSON.stringify(next)) { update.run(JSON.stringify(next), row.id); changed += 1; }
  }
  return { changed };
}

export function retentionCount(config = {}) {
  const n = Number(config?.artifactRetention?.keepBuilds);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_RETAIN_BUILDS;
}

const eligible = row => String(row?.verify_result || '').toLowerCase() === 'passed' && ['draft', 'published'].includes(String(row?.publish_state || '').toLowerCase()) && !row?.artifacts_pruned;
export function selectRetentionBuilds(rows, keep = DEFAULT_RETAIN_BUILDS) {
  const eligibleRows = (rows || []).filter(eligible).sort((a, b) => String(b.finished_at || b.started_at || '').localeCompare(String(a.finished_at || a.started_at || '')) || Number(b.id) - Number(a.id));
  return { retain: eligibleRows.slice(0, keep), prune: eligibleRows.slice(keep) };
}

function isSafeDistFile(file, root) {
  const resolved = resolve(file);
  if (!resolved.startsWith(root + sep)) return false;
  try { return !lstatSync(resolved).isSymbolicLink() && realpathSync(resolved).startsWith(root + sep); } catch { return false; }
}
const allArtifacts = rows => rows.flatMap(parseManifest);
const protectedPaths = rows => new Set(allArtifacts(rows).map(item => resolve(String(item?.path || item || ''))));

export function retentionPreview({ db, project, config = {} } = {}) {
  backfillArtifactManifests({ db });
  const selected = selectRetentionBuilds(db.prepare('SELECT * FROM builds WHERE project = ?').all(project), retentionCount(config));
  const protectedFiles = protectedPaths(selected.retain);
  const artifacts = allArtifacts(selected.prune).filter(item => !protectedFiles.has(resolve(String(item?.path || item || ''))));
  return { ...selected, artifacts, keep: retentionCount(config) };
}

export function pruneArtifacts({ db, project, projectRoot, config = {}, buildId = null } = {}) {
  const preview = retentionPreview({ db, project, config });
  const rows = buildId == null ? preview.prune : preview.prune.filter(row => String(row.id) === String(buildId));
  const protect = protectedPaths(preview.retain);
  const artifacts = allArtifacts(rows).filter(item => !protect.has(resolve(String(item?.path || item || ''))));
  const root = resolve(projectRoot, 'dist'); const removed = []; const refused = [];
  for (const item of artifacts) {
    const file = String(item?.path || item || '');
    if (!isSafeDistFile(file, root)) { refused.push(file); continue; }
    try { const size = lstatSync(file).size; unlinkSync(file); removed.push({ path: file, size }); } catch { refused.push(file); }
  }
  for (const row of rows) db.prepare('UPDATE builds SET artifacts_pruned = 1, artifacts_pruned_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  return { removed, refused, bytes: removed.reduce((sum, item) => sum + item.size, 0), buildIds: rows.map(row => row.id), keep: preview.keep };
}
