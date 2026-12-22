import { basename, isAbsolute, relative, resolve } from 'node:path';

export const PROTECTED_CONTEXT_NAMES = [
  'roadmap',
  'claude',
  'backlog',
  'business-model',
  'plugin-ecosystem',
  'handoff-default',
];

const SHELL_META_RE = /[;&|`$<>(){}[\]*?!'"#~:]/;
const DRIVE_LETTER_RE = /^[a-zA-Z]:/;

function isInsideBase(baseDir, targetPath) {
  const rel = relative(resolve(baseDir), targetPath);
  return rel && !rel.startsWith('..') && !isAbsolute(rel);
}

export function resolveContextToolPath({ baseDir, name, protectedNames = [], toolName = 'context tool' }) {
  const rawName = String(name ?? '').trim();
  if (!rawName) {
    return { error: '"name" parameter is required.' };
  }

  if (rawName.includes('\0')) {
    return { error: `Invalid name "${rawName}": null bytes are not allowed.` };
  }
  if (rawName.includes('\\')) {
    return { error: `Invalid name "${rawName}": use forward slashes only for subdirectories.` };
  }
  if (rawName.startsWith('/') || DRIVE_LETTER_RE.test(rawName) || isAbsolute(rawName)) {
    return { error: `Invalid name "${rawName}": absolute paths are not allowed.` };
  }
  if (SHELL_META_RE.test(rawName)) {
    return { error: `Invalid name "${rawName}": shell metacharacters are not allowed.` };
  }

  const withoutMd = rawName.replace(/\.md$/i, '');
  const segments = withoutMd.split('/');
  if (segments.some(segment => segment === '')) {
    return { error: `Invalid name "${rawName}": empty path segments are not allowed.` };
  }
  if (segments.some(segment => segment === '..')) {
    return { error: `Invalid name "${rawName}": ".." path segments are not allowed.` };
  }
  if (segments.some(segment => segment.startsWith('.'))) {
    return { error: `Invalid name "${rawName}": hidden files and dot-directories are not allowed.` };
  }
  const sanitizedName = segments.join('/');
  const filePath = resolve(baseDir, `${sanitizedName}.md`);
  const baseResolved = resolve(baseDir);
  if (!isInsideBase(baseResolved, filePath)) {
    return { error: `Invalid name "${rawName}": resolved path escapes the context directory.` };
  }

  const basenameWithoutExt = basename(sanitizedName).toLowerCase();
  if (protectedNames.map(value => String(value).toLowerCase()).includes(basenameWithoutExt)) {
    return {
      error: `${basename(sanitizedName)}.md is a protected file and cannot be overwritten via ${toolName}. Use orbit_append_context to add content, or ask the user to update it manually.`,
      protectedName: basename(sanitizedName),
    };
  }

  return {
    name: sanitizedName,
    basename: basename(sanitizedName),
    path: filePath,
  };
}

export function isHandoffContextName(name) {
  const rawName = String(name ?? '').trim().toLowerCase();
  return rawName.includes('handoff') || rawName.startsWith('handoffs/') || rawName.includes('session-handoff');
}

export function parseAuditSlugOnlyName(name) {
  const rawName = String(name ?? '').replace(/\\/g, '/').trim();
  const match = rawName.match(/^audit-([^/]+)\.md$/i);
  if (!match) return null;
  const slug = match[1];
  if (/^\d/.test(slug)) return null;
  return { filename: `audit-${slug}.md`, slug };
}

export function getHandoffContextError(toolName) {
  return `Handoff files must be written via orbit_handoff, not ${toolName}.\nCall orbit_handoff with mode='write', project='<project>', category='<category>', content='<your session summary>'. This ensures handoff-default.md is always embedded at the top.`;
}

export function contextToolHandoffNote(sanitizedName) {
  return String(sanitizedName || '').toLowerCase().startsWith('handoffs/')
    ? 'Note: For session handoffs, prefer orbit_handoff which auto-formats Session Summary / Previous Sessions. This call wrote a raw file.'
    : undefined;
}
