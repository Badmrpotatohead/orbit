import { posix, win32 } from 'node:path';

import { isReadOnlyShellCommand } from './shell-exec-policy.js';

export const EFFECT_READ = 'read';
export const EFFECT_PROJECT_WRITE = 'project-write';
export const EFFECT_CONTROL_PLANE_WRITE = 'control-plane-write';
export const EFFECT_HOST_SENSITIVE_READ = 'host-sensitive-read';

function normalizedPath(value, platform = process.platform) {
  const text = String(value || '').trim();
  if (!text) return '';
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = pathApi.resolve(text).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isInside(candidate, root, platform) {
  const path = normalizedPath(candidate, platform);
  const base = normalizedPath(root, platform);
  return Boolean(path && base && (path === base || path.startsWith(`${base}/`)));
}

export function commandMentionsRoot(command, root, platform = process.platform) {
  const base = normalizedPath(root, platform);
  if (!base) return false;
  const normalized = String(command || '').replace(/\\/g, '/');
  const haystack = platform === 'win32' ? normalized.toLowerCase() : normalized;
  return haystack.includes(base);
}

export function commandReferencesOutsideRoot(command, cwd, root, platform = process.platform) {
  if (!root) return false;
  if (/\$(?:env:|home\b)|%[^%]+%|(?:^|\s)~(?:[\\/]|\s|$)/i.test(String(command || ''))) return true;
  if (/(?:^|[\s("'=])\.\.[\\/]/.test(String(command || ''))) return true;
  const pathApi = platform === 'win32' ? win32 : posix;
  const tokens = [];
  String(command || '').replace(/"([^"]*)"|'([^']*)'|(\S+)/g, (_match, doubleQuoted, singleQuoted, bare) => {
    tokens.push(doubleQuoted ?? singleQuoted ?? bare);
    return '';
  });
  return tokens.slice(1).some((raw) => {
    const value = raw.replace(/[,;)&|]$/g, '');
    const pathLike = platform === 'win32'
      ? /^(?:[a-z]:[\\/]|\\\\|\.\.?[\\/]|\.\.?$)/i.test(value)
      : /^(?:\/|\.\.?\/|\.\.?$)/.test(value);
    if (!pathLike) return false;
    return !isInside(pathApi.resolve(cwd, value), root, platform);
  });
}

/** Classify command effect only. Identity and capability checks live elsewhere. */
export function classifyMcpCommandEffect(command, {
  cwd = process.cwd(),
  projectRoot = null,
  orbitRoot = null,
  platform = process.platform,
} = {}) {
  if (!isReadOnlyShellCommand(command, platform)) {
    return { effect: EFFECT_PROJECT_WRITE, reason: 'command is not on the read allowlist' };
  }
  if (isInside(cwd, orbitRoot, platform) || commandMentionsRoot(command, orbitRoot, platform)) {
    return { effect: EFFECT_HOST_SENSITIVE_READ, reason: 'read targets Orbit host state' };
  }
  if (projectRoot && (!isInside(cwd, projectRoot, platform)
      || commandReferencesOutsideRoot(command, cwd, projectRoot, platform))) {
    return { effect: EFFECT_HOST_SENSITIVE_READ, reason: 'read targets outside the registered project' };
  }
  return { effect: EFFECT_READ, reason: 'command is on the read allowlist' };
}
