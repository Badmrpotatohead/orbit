import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readReleaseConfig } from './release-config.js';

export const IOS_RELEASE_NOTE = 'iOS builds need a Mac build machine. You can save this target now, but it cannot run on this computer.';

// Distribution intent is part of a target definition, not a display-label
// convention.  Setup persists this field in orbit-release.json, where a
// project can intentionally override it (for example, a sideloaded APK).
export const ANDROID_TARGETS = [
  {
    id: 'android-debug',
    label: 'Debug APK',
    gradleTask: 'assembleDebug',
    artifact: 'android/app/build/outputs/apk/debug/app-debug.apk',
    kind: 'apk',
    storeBound: false,
    preferredScript: 'dispatch:android-debug',
  },
  {
    id: 'android-release-apk',
    label: 'Release APK',
    gradleTask: 'assembleRelease',
    artifact: 'android/app/build/outputs/apk/release/app-release.apk',
    kind: 'apk',
    storeBound: false,
    preferredScript: 'dispatch:android-release-apk',
  },
  {
    id: 'android-release-aab',
    label: 'Release AAB',
    gradleTask: 'bundleRelease',
    artifact: 'android/app/build/outputs/bundle/release/app-release.aab',
    kind: 'aab',
    storeBound: true,
    preferredScript: 'dispatch:android-release-aab',
  },
];

export const IOS_TARGET = {
  id: 'ios-release',
  label: 'iOS Release',
  platform: 'mac',
  artifacts: ['ios/App/build/*.ipa'],
  kind: 'ipa',
  nativeOperation: 'ios-fastlane',
  storeBound: true,
};

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readPackage(projectPath) {
  const pkg = readJson(join(projectPath, 'package.json'));
  return isPlainObject(pkg) ? pkg : {};
}

function detectorProvenance(projectPath, command) {
  const match = /^npm run ([A-Za-z0-9:_-]+)$/.exec(String(command || ''));
  if (!match) return null;
  try {
    const raw = readFileSync(join(projectPath, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const script = parsed?.scripts?.[match[1]];
    if (typeof script !== 'string') return null;
    const digest = value => createHash('sha256').update(value).digest('hex');
    return {
      version: 1,
      kind: 'package-json-script',
      sourceRelative: 'package.json',
      scriptName: match[1],
      manifestDigest: digest(raw),
      scriptDigest: digest(script),
    };
  } catch {
    return null;
  }
}

function withDetectorProvenance(projectPath, proposal) {
  const provenance = detectorProvenance(projectPath, proposal?.buildCommand);
  return provenance ? { ...proposal, detectorProvenance: provenance } : proposal;
}

function packageDeps(pkg) {
  return { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
}

export function detectMobileBuildFacts(projectPath) {
  const androidDir = join(projectPath, 'android');
  const iosDir = join(projectPath, 'ios');
  const hasAndroid = existsSync(androidDir);
  const hasIos = existsSync(iosDir);

  let framework = 'unknown';
  const deps = packageDeps(readPackage(projectPath));
  if (deps['@capacitor/cli']) framework = 'capacitor';
  else if (deps['react-native']) framework = 'react-native';
  else if (deps.expo) framework = 'expo';

  const supported = framework === 'capacitor';
  const unsupportedReason = framework === 'react-native' ? 'React Native builds not yet supported'
    : framework === 'expo' ? 'Expo builds not yet supported'
    : framework === 'unknown' ? 'Unknown framework - Capacitor required' : null;

  let fastlaneDetected = false;
  let fastlaneLanes = [];
  const fastfilePath = join(projectPath, 'fastlane', 'Fastfile');
  if (existsSync(fastfilePath)) {
    fastlaneDetected = true;
    try {
      const content = readFileSync(fastfilePath, 'utf8');
      const matches = content.matchAll(/lane\s+:(\w+)\s+do/g);
      fastlaneLanes = [...matches].map(match => match[1]);
    } catch {
      fastlaneLanes = [];
    }
  }

  return {
    framework,
    hasAndroid,
    hasIos,
    supported,
    unsupportedReason,
    fastlaneDetected,
    fastlaneLanes,
  };
}

export function computeMobileBuilds(projectPath) {
  if (!projectPath) return null;
  const facts = detectMobileBuildFacts(projectPath);
  if (!facts.hasAndroid && !facts.hasIos) return null;
  return {
    android: {
      available: facts.hasAndroid,
      framework: facts.framework,
      supported: facts.hasAndroid && facts.supported,
      unsupportedReason: facts.hasAndroid && !facts.supported ? facts.unsupportedReason : null,
    },
    ios: {
      available: facts.hasIos,
      framework: facts.framework,
      supported: facts.hasIos && facts.supported,
      unsupportedReason: facts.hasIos && !facts.supported ? facts.unsupportedReason : null,
      requiresMac: true,
    },
    fastlane: {
      detected: facts.fastlaneDetected,
      lanes: facts.fastlaneLanes,
    },
  };
}

function findConfidentBuildScript(scripts = {}) {
  if (typeof scripts.build === 'string' && scripts.build.trim()) {
    return { key: 'build', command: scripts.build.trim(), confidence: 'high' };
  }
  const patterns = [
    /vite\s+build/i,
    /react-scripts\s+build/i,
    /next\s+build/i,
    /tsc\b.*&&.*vite\s+build/i,
  ];
  for (const [key, value] of Object.entries(scripts)) {
    const command = typeof value === 'string' ? value.trim() : '';
    if (command && patterns.some(pattern => pattern.test(command))) {
      return { key, command, confidence: 'high' };
    }
  }
  return null;
}

function npmRun(scriptName) {
  return `npm run ${scriptName}`;
}

function androidBuildCommand(target, scripts, buildScript) {
  void scripts;
  void buildScript;
  return `cd android && gradlew.bat ${target.gradleTask}`;
}

function findDesktopScript(scripts, platform) {
  const exact = platform === 'win' ? ['dist:win', 'build:win', 'package:win'] : ['dist:mac', 'build:mac', 'package:mac'];
  for (const key of exact) {
    if (typeof scripts[key] === 'string' && scripts[key].trim()) return key;
  }
  const flag = platform === 'win' ? /--win\b/i : /--mac\b/i;
  const keyHint = platform === 'win' ? /win/i : /mac|dmg/i;
  for (const [key, value] of Object.entries(scripts)) {
    const command = typeof value === 'string' ? value.trim() : '';
    if (command && /electron-builder/i.test(command) && (flag.test(command) || keyHint.test(key))) return key;
  }
  return null;
}

function existingTargets(projectPath, options) {
  const release = readReleaseConfig(projectPath, {
    projectSlug: options?.projectSlug || basename(projectPath),
    projectMeta: options?.projectMeta || null,
  });
  return release.enabled ? (release.config.targets || {}) : {};
}

function targetExists(id, proposal, targets) {
  if (targets[id]) return true;
  if (id === 'win-installer') {
    return Object.values(targets).some(target => target?.platform === 'win' && target?.kind === 'installer');
  }
  if (id === 'mac-dmg') {
    return Object.values(targets).some(target => target?.platform === 'mac' && target?.kind === 'dmg');
  }
  return Object.values(targets).some(target => target?.platform === proposal.platform && target?.kind === proposal.kind && target?.buildCommand === proposal.buildCommand);
}

function proposalEntry({ id, proposal, targets, confidence = 'high', actionable = true, detectedFrom, note = null }) {
  if (targetExists(id, proposal, targets)) {
    return { id, status: 'existing', proposal: null, confidence, actionable: false, detectedFrom, note };
  }
  return { id, status: 'new', proposal, confidence, actionable, detectedFrom, note };
}

function flaggedBuildScript(id, detectedFrom) {
  return {
    code: 'build_script_unresolved',
    targetId: id,
    message: 'Build script could not be determined confidently.',
    confidence: 'low',
    actionable: false,
    detectedFrom,
    note: 'Build script could not be determined confidently.',
  };
}

export function detectReleaseTargets(projectPath, options = {}) {
  const pkg = readPackage(projectPath);
  const scripts = isPlainObject(pkg.scripts) ? pkg.scripts : {};
  const deps = packageDeps(pkg);
  const targets = existingTargets(projectPath, options);
  const buildScript = findConfidentBuildScript(scripts);
  const proposals = [];
  const flagged = [];

  if (existsSync(join(projectPath, 'Cargo.toml'))) {
    flagged.push({
      code: 'rust_tauri_detected',
      message: "Rust project detected — Dispatch doesn't have a build template for this yet.",
    });
  }
  if (existsSync(join(projectPath, 'pubspec.yaml'))) {
    flagged.push({
      code: 'flutter_detected',
      message: "Flutter project detected — Dispatch doesn't have a build template for this yet.",
    });
  }

  const mobile = detectMobileBuildFacts(projectPath);
  const hasNativePlatforms = mobile.hasAndroid || mobile.hasIos;
  const hasCapacitorConfig = existsSync(join(projectPath, 'capacitor.config.json'))
    || existsSync(join(projectPath, 'capacitor.config.ts'));
  if (mobile.framework === 'capacitor' && hasCapacitorConfig && !hasNativePlatforms) {
    flagged.push({
      code: 'capacitor_no_native_platforms',
      message: 'Capacitor detected, but no native platforms are set up yet. Run npx cap add android (or ios) in this project, then run setup again.',
    });
  }
  if (mobile.framework === 'react-native' && !hasNativePlatforms) {
    flagged.push({
      code: 'react_native_no_native_platforms',
      message: "React Native detected, but the native android/ and ios/ folders aren't present. Make sure the project has been fully checked out, then run setup again.",
    });
  }
  if (deps['electron-builder'] && !isPlainObject(pkg.build)) {
    flagged.push({
      code: 'electron_no_dist_config',
      message: "Electron Builder is installed, but this project doesn't have a build config in package.json yet.",
    });
  }
  if (mobile.framework === 'capacitor' && mobile.hasAndroid) {
    if (buildScript) {
      for (const target of ANDROID_TARGETS) {
        const proposal = withDetectorProvenance(projectPath, {
          label: target.label,
          platform: 'win',
          buildCommand: androidBuildCommand(target, scripts, buildScript),
          artifacts: [target.artifact],
          kind: target.kind,
          storeBound: target.storeBound,
        });
        proposals.push(proposalEntry({
          id: target.id,
          proposal,
          targets,
          detectedFrom: 'capacitor:android',
        }));
      }
    } else {
      for (const target of ANDROID_TARGETS) {
        flagged.push(flaggedBuildScript(target.id, 'capacitor:android'));
      }
    }
  }

  if (mobile.framework === 'capacitor' && mobile.hasIos) {
    const proposal = { ...IOS_TARGET };
    proposals.push(proposalEntry({
      id: 'ios-release',
      proposal,
      targets,
      confidence: 'low',
      actionable: false,
      detectedFrom: 'capacitor:ios',
      note: IOS_RELEASE_NOTE,
    }));
  }

  if (deps['electron-builder'] && isPlainObject(pkg.build)) {
    const winScript = findDesktopScript(scripts, 'win');
    const macScript = findDesktopScript(scripts, 'mac');
    if (winScript) {
      proposals.push(proposalEntry({
        id: 'win-installer',
        proposal: withDetectorProvenance(projectPath, {
          label: 'Windows installer',
          platform: 'win',
          buildCommand: npmRun(winScript),
          artifacts: ['dist/*.exe', 'dist/latest.yml', 'dist/*.blockmap'],
          kind: 'installer',
        }),
        targets,
        detectedFrom: 'electron-builder',
      }));
    } else {
      flagged.push(flaggedBuildScript('win-installer', 'electron-builder'));
    }
    if (macScript) {
      proposals.push(proposalEntry({
        id: 'mac-dmg',
        proposal: withDetectorProvenance(projectPath, {
          label: 'macOS DMG',
          platform: 'mac',
          buildCommand: npmRun(macScript),
          artifacts: ['dist/*.dmg', 'dist/latest-mac.yml'],
          kind: 'dmg',
        }),
        targets,
        confidence: 'low',
        actionable: false,
        detectedFrom: 'electron-builder',
        note: 'Mac builds need a Mac build machine. You can save this target now, but it cannot run on this computer.',
      }));
    } else {
      flagged.push(flaggedBuildScript('mac-dmg', 'electron-builder'));
    }
  }

  return { proposals, flagged };
}

export const _releaseDetectForTests = {
  detectorProvenance,
  findConfidentBuildScript,
};
