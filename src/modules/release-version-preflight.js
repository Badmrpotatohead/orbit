import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getBuildNumber } from '../build-numbers.js';

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/i;

function forwardSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function nativePlatformForTarget(target = {}) {
  const kind = String(target?.kind || '').trim().toLowerCase();
  const platform = String(target?.platform || '').trim().toLowerCase();
  if (kind === 'ipa' || platform === 'ios') return 'ios';
  if (kind === 'aab' || kind === 'apk' || platform === 'android') return 'android';
  return null;
}

function unique(values) {
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function positiveInteger(value) {
  const text = String(value ?? '').trim();
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

function findXcodeProjectFiles(root) {
  const iosRoot = join(root, 'ios');
  if (!existsSync(iosRoot)) return [];
  const found = [];
  const walk = (directory, depth = 0) => {
    if (depth > 5) return;
    let entries = [];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isFile() && entry.name === 'project.pbxproj' && directory.endsWith('.xcodeproj')) found.push(path);
      else if (entry.isDirectory()) walk(path, depth + 1);
    }
  };
  walk(iosRoot);
  return found.sort();
}

function readAndroidNativeState(projectRoot) {
  const candidates = ['android/app/build.gradle', 'android/app/build.gradle.kts'];
  const relativePath = candidates.find(candidate => existsSync(join(projectRoot, candidate)));
  if (!relativePath) throw new Error('android/app/build.gradle was not found on this node.');
  const source = readFileSync(join(projectRoot, relativePath), 'utf8');
  const versions = unique([...source.matchAll(/\bversionName\s*(?:=\s*)?["']([^"']+)["']/g)].map(match => match[1]));
  const buildNumbers = unique([...source.matchAll(/\bversionCode\s*(?:=\s*)?(\d+)/g)].map(match => match[1]));
  if (!versions.length) throw new Error(`${relativePath} has no readable versionName.`);
  if (!buildNumbers.length) throw new Error(`${relativePath} has no readable versionCode.`);
  return {
    file: relativePath,
    versionField: 'versionName',
    versionValues: versions,
    buildNumberField: 'versionCode',
    buildNumberValues: buildNumbers.map(Number),
  };
}

function readIosNativeState(projectRoot) {
  const files = findXcodeProjectFiles(projectRoot);
  if (!files.length) throw new Error('ios/**/*.xcodeproj/project.pbxproj was not found on this node.');
  const states = files.map((file) => {
    const source = readFileSync(file, 'utf8');
    return {
      file: forwardSlashes(relative(projectRoot, file)),
      versions: unique([...source.matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)].map(match => match[1])),
      buildNumbers: unique([...source.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*([^;]+);/g)].map(match => match[1])),
    };
  });
  const versions = unique(states.flatMap(state => state.versions));
  const buildNumbers = unique(states.flatMap(state => state.buildNumbers));
  if (!versions.length) throw new Error(`${states[0].file} has no readable MARKETING_VERSION.`);
  if (!buildNumbers.length) throw new Error(`${states[0].file} has no readable CURRENT_PROJECT_VERSION.`);
  return {
    file: states.map(state => state.file).join(', '),
    versionField: 'MARKETING_VERSION',
    versionValues: versions,
    buildNumberField: 'CURRENT_PROJECT_VERSION',
    buildNumberValues: buildNumbers.map(positiveInteger).filter(Number.isSafeInteger),
  };
}

export function inspectNativeReleaseFiles({ projectRoot, targetConfig } = {}) {
  const nativePlatform = nativePlatformForTarget(targetConfig);
  if (!nativePlatform) throw new Error('This release target is not an Android or iOS native target.');
  const state = nativePlatform === 'android'
    ? readAndroidNativeState(projectRoot)
    : readIosNativeState(projectRoot);
  if (!state.buildNumberValues.length) {
    throw new Error(`${state.file} has no valid positive ${state.buildNumberField}.`);
  }
  return { nativePlatform, ...state };
}

function historyBuildFloor(db, project, nativePlatform) {
  if (!db?.prepare) return 0;
  const kinds = nativePlatform === 'android' ? ['apk', 'aab'] : ['ipa'];
  try {
    const row = db.prepare(`
      SELECT MAX(build_number) AS value
      FROM builds
      WHERE project = ?
        AND build_number IS NOT NULL
        AND (platform = ? OR kind IN (${kinds.map(() => '?').join(', ')}))
        AND (status IN ('succeeded', 'failed-verify') OR upload_outcome = 'upload-completed')
    `).get(project, nativePlatform, ...kinds);
    return positiveInteger(row?.value) || 0;
  } catch {
    return 0;
  }
}

function declaredBumpSuggestion(projectRoot, releaseConfig, nativePlatform, intendedVersion) {
  const record = releaseConfig?.commandRecords?.version;
  const declared = String(record?.migration?.legacy?.original || '').trim();
  if (declared && /(?:bump|set).*(?:version|ios|android)|(?:version|ios|android).*(?:bump|set)/i.test(declared)) {
    return declared;
  }
  const platformScript = nativePlatform === 'ios' ? 'scripts/bump-ios-version.sh' : 'scripts/bump-android-version.sh';
  if (existsSync(join(projectRoot, platformScript))) return `${platformScript} ${intendedVersion}`;
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'));
    const name = Object.keys(pkg?.scripts || {}).find(key => new RegExp(`(?:bump|set).*(?:${nativePlatform}|version)|(?:${nativePlatform}|version).*(?:bump|set)`, 'i').test(key));
    if (name) return `npm run ${name} -- ${intendedVersion}`;
  } catch {}
  return null;
}

function actualValue(values) {
  return values.length === 1 ? String(values[0]) : values.join(', ');
}

export async function buildReleaseNodePreflight({
  project,
  projectRoot,
  target,
  targetConfig,
  releaseConfig,
  intendedVersion,
  versionCommit,
  releaseTag,
  pendingRef = null,
  nodeId = 'local',
  nodeLabel = 'This machine',
  db = null,
  getRecordedBuildNumber = getBuildNumber,
  verifyVersionCommit,
} = {}) {
  const normalizedVersion = String(intendedVersion || '').trim();
  const normalizedCommit = String(versionCommit || '').trim().toLowerCase();
  if (!SEMVER_PATTERN.test(normalizedVersion)) throw new Error('The intended release version must be X.Y.Z semver.');
  if (!COMMIT_PATTERN.test(normalizedCommit)) throw new Error('The recorded version commit is missing or invalid.');
  if (typeof verifyVersionCommit !== 'function') throw new TypeError('verifyVersionCommit is required');

  const native = inspectNativeReleaseFiles({ projectRoot, targetConfig });
  const actualVersion = actualValue(native.versionValues);
  const actualBuildNumber = native.buildNumberValues.length === 1 ? native.buildNumberValues[0] : null;
  const counterFloor = positiveInteger(getRecordedBuildNumber(project, native.nativePlatform)) || 0;
  const lastRecordedBuildNumber = Math.max(counterFloor, historyBuildFloor(db, project, native.nativePlatform));
  const bumpSuggestion = declaredBumpSuggestion(projectRoot, releaseConfig, native.nativePlatform, normalizedVersion);
  const checks = [];
  const remediation = [];

  const versionMatches = native.versionValues.length === 1 && native.versionValues[0] === normalizedVersion;
  if (versionMatches) {
    checks.push({
      key: 'native-version',
      pass: true,
      reason: `${nodeLabel}: ${native.file} ${native.versionField}=${actualVersion} matches intended version ${normalizedVersion}.`,
    });
  } else {
    const instruction = `${native.file} on ${nodeLabel}: ${native.versionField} is ${actualVersion}; set it to ${normalizedVersion}.`;
    remediation.push({ nodeId, nodeLabel, file: native.file, field: native.versionField, current: actualVersion, expected: normalizedVersion, suggestion: bumpSuggestion });
    checks.push({
      key: 'native-version',
      pass: false,
      reason: `${instruction}${bumpSuggestion ? ` Suggested command: ${bumpSuggestion}.` : ''}`,
    });
  }

  const buildNumberIsNew = actualBuildNumber !== null && actualBuildNumber > lastRecordedBuildNumber;
  if (buildNumberIsNew) {
    checks.push({
      key: 'native-build-number',
      pass: true,
      reason: `${nodeLabel}: ${native.file} ${native.buildNumberField}=${actualBuildNumber} is greater than Orbit's last recorded ${native.nativePlatform} build number ${lastRecordedBuildNumber}.`,
    });
  } else {
    const current = actualBuildNumber === null ? actualValue(native.buildNumberValues) : String(actualBuildNumber);
    const expected = String(lastRecordedBuildNumber + 1);
    remediation.push({ nodeId, nodeLabel, file: native.file, field: native.buildNumberField, current, expected, suggestion: bumpSuggestion });
    checks.push({
      key: 'native-build-number',
      pass: false,
      reason: `${native.file} on ${nodeLabel}: ${native.buildNumberField} is ${current}; it must be greater than Orbit's last recorded ${native.nativePlatform} build number ${lastRecordedBuildNumber} (use at least ${expected}).${bumpSuggestion ? ` Suggested command: ${bumpSuggestion}.` : ''}`,
    });
  }

  try {
    const record = await verifyVersionCommit({
      projectRoot,
      tag: releaseTag,
      pendingRef,
      commit: normalizedCommit,
      version: normalizedVersion,
    });
    checks.push({
      key: 'version-record',
      pass: record?.ok === true,
      reason: record?.ok === true
        ? `Version ${normalizedVersion} is recorded by commit ${normalizedCommit.slice(0, 12)} and reachable on ${nodeLabel}.`
        : (record?.reason || `${nodeLabel}: the recorded version commit could not be verified.`),
    });
  } catch (error) {
    checks.push({
      key: 'version-record',
      pass: false,
      reason: `${nodeLabel}: version ${normalizedVersion} commit ${normalizedCommit.slice(0, 12)} is not reachable (${error?.message || error}).`,
    });
  }

  return {
    ok: checks.every(check => check.pass === true),
    reachable: true,
    nodeId,
    nodeLabel,
    target,
    nativePlatform: native.nativePlatform,
    native: {
      file: native.file,
      versionField: native.versionField,
      version: actualVersion,
      buildNumberField: native.buildNumberField,
      buildNumber: actualBuildNumber ?? actualValue(native.buildNumberValues),
    },
    lastRecordedBuildNumber,
    checks,
    remediation,
  };
}

function unreachableReport(participant, error) {
  const nodeId = String(participant?.nodeId || '').trim() || 'unknown';
  const nodeLabel = String(participant?.nodeLabel || nodeId).trim() || nodeId;
  return {
    ok: false,
    reachable: false,
    nodeId,
    nodeLabel,
    target: participant?.target || null,
    native: null,
    remediation: [],
    checks: [{
      key: 'node-reachable',
      pass: false,
      reason: `${nodeLabel} could not be reached for native version preflight: ${error?.message || error || 'no response'}.`,
    }],
  };
}

function inspectionFailureReport(participant, error) {
  const nodeId = String(participant?.nodeId || '').trim() || 'local';
  const nodeLabel = String(participant?.nodeLabel || nodeId).trim() || nodeId;
  return {
    ok: false,
    reachable: true,
    nodeId,
    nodeLabel,
    target: participant?.target || null,
    native: null,
    remediation: [],
    checks: [{
      key: 'native-inspection',
      pass: false,
      reason: `${nodeLabel} could not inspect its native release file: ${error?.message || error || 'unknown error'}.`,
    }],
  };
}

export function aggregateReleaseGroupPreflight(reports = [], intendedVersion = '') {
  const normalizedReports = Array.isArray(reports) ? reports : [];
  const checks = normalizedReports.flatMap(report => (report?.checks || []).map(check => ({
    ...check,
    key: `${report.nodeId || 'unknown'}:${check.key}`,
    nodeId: report.nodeId || null,
    nodeLabel: report.nodeLabel || null,
  })));
  const ok = normalizedReports.length > 0 && normalizedReports.every(report => report?.ok === true && report?.reachable !== false);
  const nativeSummary = normalizedReports.map((report) => {
    if (!report?.native) return `${report?.nodeLabel || report?.nodeId || 'Unknown node'} — unavailable`;
    return `${report.nodeLabel || report.nodeId} — ${report.native.file} ${report.native.versionField}=${report.native.version}`;
  }).join('; ');
  const failures = checks.filter(check => !check.pass).map(check => check.reason);
  return {
    ok,
    intendedVersion: String(intendedVersion || '').trim(),
    reports: normalizedReports,
    checks,
    error: ok ? null : `Release preflight blocked. Native versions: ${nativeSummary}. ${failures.join(' ')}`.trim(),
  };
}

export async function runReleaseGroupPreflight({
  participants,
  intendedVersion,
  inspectLocal,
  inspectRemote,
} = {}) {
  const requested = Array.isArray(participants) ? participants : [];
  const reports = await Promise.all(requested.map(async (participant) => {
    const isLocal = participant?.isLocal === true || String(participant?.nodeId || '').trim() === 'local';
    try {
      return isLocal ? await inspectLocal(participant) : await inspectRemote(participant);
    } catch (error) {
      return isLocal ? inspectionFailureReport(participant, error) : unreachableReport(participant, error);
    }
  }));
  return aggregateReleaseGroupPreflight(reports, intendedVersion);
}
