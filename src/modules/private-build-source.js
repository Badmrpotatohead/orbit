import { BUILD_SNAPSHOT_EXCLUDED_NAMES, capturePinnedBuildSourceSnapshot, packBuildSourceSnapshot, unpackBuildSourceSnapshot } from './build-source-snapshot.js';

export function privateBuildRequested(body = {}) {
  return body.buildMode === 'private';
}

export function assertPrivateBuildRequest(body = {}, target = {}) {
  if (!['win', 'mac'].includes(target.platform) || !['installer', 'dmg', 'zip', 'portable'].includes(target.kind)) {
    throw new Error('Private source builds support desktop installers only.');
  }
  if (body.uploadIntent && body.uploadIntent !== 'build_only' || body.releaseGroupId || body.version != null) {
    throw new Error('Private builds cannot publish, prepare a release version, or join a release group.');
  }
}

export async function preparePrivateBuildSource(projectRoot) {
  const snapshot = await capturePinnedBuildSourceSnapshot({ projectRoot });
  return { payload: packBuildSourceSnapshot(snapshot), digest: snapshot.digest, sourceCommit: snapshot.sourceCommit };
}

export function decodePrivateBuildSource(source) {
  if (!/^[0-9a-f]{64}$/.test(source?.digest || '') || !/^[0-9a-f]{40}$/.test(source?.sourceCommit || '')) {
    throw new Error('Private build source identity is missing.');
  }
  const snapshot = unpackBuildSourceSnapshot(source.payload);
  if (snapshot.digest !== source.digest || snapshot.sourceCommit !== source.sourceCommit) throw new Error('Private build source identity mismatch.');
  // Prevent case aliases and symlink-parent traversal when crossing platforms.
  const paths = new Map();
  const excluded = new Set(BUILD_SNAPSHOT_EXCLUDED_NAMES.map(name => name.toLowerCase()));
  for (const entry of snapshot.entries) {
    if (entry.path.split('/').some(part => excluded.has(part.toLowerCase()) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error('Private build source contains a reserved path.');
    }
    if (/[:\\\x00-\x1f]/.test(entry.path) || entry.path.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part))) {
      throw new Error('Private build source contains an unsafe path.');
    }
    const key = entry.path.toLowerCase();
    if (paths.has(key)) throw new Error('Private build source has colliding paths.');
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = paths.get(parts.slice(0, i).join('/'));
      if (parent && parent !== 'directory') throw new Error('Private build source has a non-directory parent.');
    }
    paths.set(key, entry.type);
  }
  return snapshot;
}

export function privateBuildConfig(config) {
  return { ...config, publish: null };
}
