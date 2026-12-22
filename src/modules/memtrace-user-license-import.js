import { join } from 'node:path';

export const MEMTRACE_LICENSE_SOURCE_SERVICE = 'memtrace_license_source';
export const MEMTRACE_IMPORTED_LICENSE_BACKUP_SERVICE = 'memtrace_user_imported_license_key';
export const MEMTRACE_LICENSE_SOURCES = Object.freeze({
  USER_IMPORTED: 'user-imported',
  OEM_BAKED: 'oem-baked',
  SERVER_ISSUED: 'server-issued',
  NONE: 'none',
});

function normalize(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function getExistingMemtraceLicenseCandidate({ env = process.env, platform = process.platform, readWindowsEnv } = {}) {
  const direct = normalize(env.MEMTRACE_LICENSE_KEY);
  if (direct) return { key: direct, source: 'environment' };
  if (platform === 'win32' && typeof readWindowsEnv === 'function') {
    for (const scope of ['User', 'Machine']) {
      const key = normalize(readWindowsEnv('MEMTRACE_LICENSE_KEY', scope));
      if (key) return { key, source: `windows-${scope.toLowerCase()}-environment` };
    }
  }
  return null;
}

export function getMemtraceCredentialsPath({ env = process.env, homeDir } = {}) {
  const configDir = normalize(env.XDG_CONFIG_HOME) || join(homeDir, '.config');
  return join(configDir, 'memtrace', 'credentials.json');
}

export function readMemtraceCredentialsLicense({ readFile, credentialsPath }) {
  try {
    const parsed = JSON.parse(readFile(credentialsPath, 'utf8'));
    const key = normalize(parsed?.license_key);
    return key ? { key, source: 'credentials-file' } : null;
  } catch {
    return null;
  }
}

export function selectUserMemtraceLicense({ existingVaultKey, bakedKey, envCandidate, credentialsCandidate } = {}) {
  if (normalize(existingVaultKey)) return { imported: false, reason: 'vault-present' };
  const candidate = envCandidate || credentialsCandidate;
  if (!candidate?.key) return { imported: false, reason: 'not-found' };
  if (normalize(candidate.key) === normalize(bakedKey) && normalize(bakedKey)) {
    return { imported: false, reason: 'matches-baked-key' };
  }
  return { imported: true, key: normalize(candidate.key), discoverySource: candidate.source };
}

export function resolveMemtraceLicenseSource({ serverLicense, vaultKey, vaultSource, bakedKey } = {}) {
  if (normalize(serverLicense)) return MEMTRACE_LICENSE_SOURCES.SERVER_ISSUED;
  if (!normalize(vaultKey)) return MEMTRACE_LICENSE_SOURCES.NONE;
  if (normalize(vaultSource) === MEMTRACE_LICENSE_SOURCES.USER_IMPORTED) return MEMTRACE_LICENSE_SOURCES.USER_IMPORTED;
  return normalize(vaultKey) === normalize(bakedKey) && normalize(bakedKey)
    ? MEMTRACE_LICENSE_SOURCES.OEM_BAKED
    : MEMTRACE_LICENSE_SOURCES.USER_IMPORTED;
}
