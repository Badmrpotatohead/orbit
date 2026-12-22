export const DEFAULT_BLOCKLIST = {
  files: [
    '.env*',
    '*.key', '*.pem', '*.pfx', '*.p12',
    'id_rsa', 'id_rsa.*', 'id_ed25519', 'id_ed25519.*',
    '*.kdbx',
    'credentials', 'credentials.json', 'service-account*.json',
    'secrets.json', 'secrets.yaml', 'secrets.yml',
  ],
  directories: [
    '.git/', '.aws/', '.ssh/',
    'node_modules/',
    'dist/', 'build/', 'out/',
    '.next/', '.nuxt/', '.turbo/',
    '.orbit-vault/',
  ],
};

function normalizeSegments(relativePath) {
  return relativePath
    .replaceAll('\\', '/')
    .split('/')
    .filter(Boolean);
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`);
}

export function isBlocked(relativePath, unlockedPatterns = []) {
  if (typeof relativePath !== 'string') {
    return { blocked: false };
  }

  const segments = normalizeSegments(relativePath);
  if (segments.length === 0) {
    return { blocked: false };
  }

  const basename = segments.at(-1);
  const filePattern = DEFAULT_BLOCKLIST.files.find((pattern) => globToRegExp(pattern).test(basename));

  if (filePattern) {
    return {
      blocked: !unlockedPatterns.includes(filePattern),
      pattern: filePattern,
    };
  }

  const directorySegments = segments.slice(0, -1);
  const directoryPattern = DEFAULT_BLOCKLIST.directories.find((pattern) => {
    const directoryName = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
    return directorySegments.includes(directoryName);
  });

  if (directoryPattern) {
    return {
      blocked: !unlockedPatterns.includes(directoryPattern),
      pattern: directoryPattern,
    };
  }

  return { blocked: false };
}
