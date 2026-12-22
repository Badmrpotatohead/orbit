import { createHash } from 'node:crypto';
import { lstat, realpath, open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { PATTERNS } from '../apollo/secret-scan.js';
import { redact } from '../redact.js';

export function securityError(message, code = 'invalid_request', status = 400) {
  return Object.assign(new Error(message), { code, status });
}
// History actors: the desktop window is `operator`; MCP calls carry their
// resolved authority and session, e.g. `mcp:operator:3f9a1c2b`.
export function securityActor(value = 'operator') {
  const actor = String(value ?? '');
  if (actor === 'operator' || /^mcp:[a-z-]{1,40}:[A-Za-z0-9_-]{1,40}$/.test(actor)) return actor;
  throw securityError('Security actions need a recognized actor.', 'invalid_actor', 400);
}
export function hash(value) {
  return createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
}
export function maskSecurityText(value) {
  let out = String(value ?? '').replace(/-----BEGIN [^-]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, '[PRIVATE KEY OMITTED]');
  for (const { re, label } of PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    out = out.replace(new RegExp(re.source, flags), `[REDACTED:${label}]`);
  }
  const credential = String.raw`(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|credential)`;
  out = out.replace(new RegExp(`(\\b${credential}\\b\\s*[:=]\\s*)(["'])([^\\n]*?)\\2`, 'gi'), '$1$2[REDACTED]$2');
  // Unquoted values are common in env files and YAML. Limit the value to the
  // token after the credential label so surrounding source remains readable.
  out = out.replace(new RegExp(`(\\b${credential}\\b\\s*[:=]\\s*)(?!["']|\\[REDACTED\\])([^\\s,;}\\]]{8,})`, 'gi'), '$1[REDACTED]');
  return redact(out);
}
export function scrubSecurity(value) {
  if (typeof value === 'string') return maskSecurityText(value);
  if (Array.isArray(value)) return value.map(scrubSecurity);
  if (value && typeof value === 'object') {
    const sensitiveKey = /^(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?token|auth(?:orization)?|credential|private[_-]?key|client[_-]?secret)$/i;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sensitiveKey.test(k) ? '[REDACTED]' : scrubSecurity(v)]));
  }
  return value;
}
export function relativeSecurityPath(value) {
  const text = String(value ?? '').replaceAll('\\', '/');
  if (!text || text.includes('\0') || isAbsolute(text) || /^[A-Za-z]:/.test(text) || text.split('/').some(p => p === '..' || p === '.')) {
    throw securityError('A project-relative file path is required.', 'invalid_path');
  }
  return text;
}
export async function readSecurityFile(root, input, { maxBytes = 2_000_000, allowBinary = false } = {}) {
  const path = relativeSecurityPath(input);
  const base = await realpath(root);
  const full = resolve(base, path);
  const rel = relative(base, full);
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) throw securityError('File is outside the project.', 'outside_project');
  // Snapshot every component so a directory replacement is detected before
  // bytes can be returned. The same snapshot is required after the read;
  // any uncertainty fails closed as source_changed on every supported OS.
  // Node does not expose portable descriptor-relative openat traversal, so
  // this deliberately avoids claiming an atomic hostile-race guarantee.
  const assertCanonicalPath = async (changedCode = 'symlink_not_scanned') => {
    try {
      if (await realpath(base) !== base || await realpath(full) !== full) throw securityError('Symbolic links are not read by Security.', changedCode);
      const state = [];
      let current = base;
      const rootInfo = await lstat(current);
      if (rootInfo.isSymbolicLink()) throw securityError('Symbolic links are not read by Security.', changedCode);
      state.push({ path: current, dev: rootInfo.dev, ino: rootInfo.ino, mode: rootInfo.mode });
      for (const part of path.split('/')) {
        current = resolve(current, part);
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw securityError('Symbolic links are not read by Security.', changedCode);
        state.push({ path: current, dev: info.dev, ino: info.ino, mode: info.mode });
      }
      return state;
    } catch (error) {
      if (error?.code === changedCode) throw error;
      throw securityError('File path changed while Security was reading it.', 'source_changed');
    }
  };
  const initialPath = await assertCanonicalPath();
  const info = await lstat(full);
  if (!info.isFile() || info.size > maxBytes) throw securityError('File is unavailable or exceeds the scan limit.', 'file_limit');
  let handle;
  try {
    // lstat + readFile has a symlink swap race. O_NOFOLLOW rejects a final
    // replacement symlink, and fstat/read through the open handle keeps the
    // bytes and metadata tied to the same inode. Node has no openat-style
    // descriptor-relative traversal, so the canonical-path checks are a
    // practical boundary rather than a complete hostile-race guarantee.
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    handle = await open(full, fsConstants.O_RDONLY | noFollow);
    const stable = await handle.stat();
    if (!stable.isFile() || stable.size > maxBytes) throw securityError('File is too large or binary.', 'file_limit');
    if (stable.dev !== info.dev || stable.ino !== info.ino) throw securityError('File path changed while Security was reading it.', 'source_changed');
    // A growing file cannot turn the pre-open size check into an unbounded allocation.
    const bounded = Buffer.allocUnsafe(Math.min(maxBytes, stable.size) + 1);
    let used = 0;
    while (used < bounded.length) {
      const {bytesRead} = await handle.read(bounded, used, bounded.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const buffer = bounded.subarray(0, used);
    if (buffer.length > maxBytes || (buffer.includes(0) && !allowBinary)) throw securityError('File is too large or binary.', 'file_limit');
    if (buffer.length !== stable.size) throw securityError('File changed while Security was reading it.', 'source_changed');
    const after = await handle.stat();
    if (after.dev !== info.dev || after.ino !== info.ino || after.size !== stable.size) throw securityError('File path changed while Security was reading it.', 'source_changed');
    const finalPath = await assertCanonicalPath('source_changed');
    if (finalPath.length !== initialPath.length || finalPath.some((entry, index) => {
      const before = initialPath[index];
      return !before || entry.path !== before.path || entry.dev !== before.dev || entry.ino !== before.ino || entry.mode !== before.mode;
    })) throw securityError('File path changed while Security was reading it.', 'source_changed');
    const afterPath = await lstat(full);
    if (!afterPath.isFile() || afterPath.dev !== info.dev || afterPath.ino !== info.ino) throw securityError('File path changed while Security was reading it.', 'source_changed');
    return { path, content: buffer.toString('utf8'), ...(allowBinary ? { buffer } : {}), hash: hash(buffer) };
  } catch (error) {
    if (error?.code === 'ELOOP') throw securityError('Symbolic links are not read by Security.', 'symlink_not_scanned');
    throw error;
  } finally { await handle?.close().catch(() => {}); }
}
