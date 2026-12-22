import path from 'node:path';

const PRODUCTION_ROOTS = new Set(['src', 'app', 'apps', 'api', 'server', 'lib', 'electron', 'packages', 'services', 'workers', 'wake-receiver', 'orbit-mobile']);
const LOW_VALUE_ROOTS = new Set(['assets', 'context', 'docs', 'documentation', 'test', 'tests', 'test-results', 'fixtures', 'examples', 'samples', 'scratch', 'tmp', '.tmp', 'coverage']);
const LOW_VALUE_SEGMENTS = new Set(['__tests__', '__fixtures__', 'fixtures', 'evidence', 'snapshots', '__snapshots__', 'generated']);
const AUTHORITY_WORDS = /(?:^|[\/._-])(auth|authorization|credential|crypto|dispatch|http|ipc|key|login|middleware|permission|policy|release|route|sandbox|secret|security|server|session|spawn|token|update|upload|vault|webhook)(?:[\/._-]|$)/i;
const MANIFEST_NAME = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|requirements(?:-[^/]+)?\.txt|pyproject\.toml|uv\.lock|poetry\.lock|pipfile(?:\.lock)?|cargo\.lock|go\.(?:mod|sum)|gemfile\.lock|composer\.lock|orbit-release\.json|electron-builder[^/]*|vercel\.json|netlify\.toml|firebase\.json)$/i;
const BINARY_EXTENSION = /\.(?:7z|a|avi|bin|bmp|class|dll|dmg|docx?|eot|exe|gif|gz|ico|jar|jpe?g|mov|mp3|mp4|o|otf|pdf|png|pyc|so|tar|tgz|tiff?|ttf|wav|webm|webp|woff2?|xlsx?|zip)$/i;

export function normalizeSecurityPath(value) {
  return String(value || '').replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isLowValueSecurityArtifact(value) {
  const normalized = normalizeSecurityPath(value);
  const parts = normalized.split('/');
  const base = parts.at(-1) || '';
  return LOW_VALUE_ROOTS.has(parts[0])
    || parts.some(part => LOW_VALUE_SEGMENTS.has(part))
    || /(?:^|[._-])(?:test|spec|fixture|mock|sample|snapshot|harness)(?:[._-]|$)/i.test(base)
    || /(?:^|\.)min\.[cm]?[jt]s$/i.test(base);
}

export function isLikelyBinaryAssetPath(value) {
  return BINARY_EXTENSION.test(path.basename(normalizeSecurityPath(value)));
}

export function securityPathPriority(value) {
  const normalized = normalizeSecurityPath(value);
  const parts = normalized.split('/');
  const base = parts.at(-1) || '';
  const production = PRODUCTION_ROOTS.has(parts[0]) || (parts[0] === 'orbit-mobile' && parts[1] === 'src');
  if (isLikelyBinaryAssetPath(normalized)) return 30;
  if (parts[0] === '.github' && parts[1] === 'workflows') return 1;
  if (isLowValueSecurityArtifact(normalized)) return 20;
  if (MANIFEST_NAME.test(base)) return 2;
  if (parts[0] === 'src' && parts[1] === 'security' && parts[2] === 'data') return 8;
  if (parts[0] === 'src' && parts.some(part => /^(?:security|auth|authentication|authorization)$/i.test(part))) return 0;
  if (production && AUTHORITY_WORDS.test(normalized)) return 3;
  if (production) return 4;
  if ((parts[0] === 'scripts' || parts[0] === 'tools' || parts[0] === 'config') && AUTHORITY_WORDS.test(normalized)) return 5;
  if (parts.length === 1 || parts[0] === 'config') return 6;
  if (parts[0] === 'scripts' || parts[0] === 'tools' || parts[0] === '.sweep' || parts[0] === '.claude' || parts[0] === '.gemini') return 7;
  return 10;
}

export function compareSecurityPaths(left, right) {
  return securityPathPriority(left) - securityPathPriority(right)
    || normalizeSecurityPath(left).localeCompare(normalizeSecurityPath(right));
}

export const SECURITY_PATH_PRIORITY = Object.freeze({
  securityRuntime: 0,
  workflows: 1,
  manifests: 2,
  production: 4,
  ordinary: 10,
  lowValue: 20,
  binary: 30,
});
