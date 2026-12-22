import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
};
const stableJson = value => JSON.stringify(stableValue(value));
const changeKey = change => `${change.type}:${change.oldLine ?? ''}:${change.newLine ?? ''}:${change.contentHash || ''}`;

function splitGitTokens(value) {
  const tokens = [];
  let token = '';
  let quoted = false;
  let escaped = false;
  for (const char of String(value || '')) {
    if (escaped) { token += `\\${char}`; escaped = false; continue; }
    if (char === '\\' && quoted) { escaped = true; continue; }
    if (char === '"') { quoted = !quoted; token += char; continue; }
    if (char === ' ' && !quoted) { if (token) tokens.push(token); token = ''; continue; }
    token += char;
  }
  if (token) tokens.push(token);
  return tokens;
}
function decodeGitPath(value) {
  let path = String(value || '').trim();
  if (path === '/dev/null') return null;
  if (path.startsWith('"') && path.endsWith('"')) {
    try { path = JSON.parse(path); } catch { return null; }
  }
  return normalizePath(path.replace(/^[ab]\//, ''));
}

function parseHunk(lines, start) {
  const header = lines[start];
  const match = header.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  if (!match) return null;
  let oldLine = Number(match[1]);
  let newLine = Number(match[3]);
  const changes = [];
  const raw = [header];
  let index = start + 1;
  for (; index < lines.length && !lines[index].startsWith('@@ ') && !lines[index].startsWith('diff --git '); index += 1) {
    const line = lines[index];
    raw.push(line);
    if (line.startsWith('\\ No newline')) continue;
    const marker = line[0];
    const contentHash = sha256(Buffer.from(line.slice(1), 'utf8'));
    if (marker === '-') { changes.push({ type: 'delete', oldLine, newLine: null, contentHash }); oldLine += 1; }
    else if (marker === '+') { changes.push({ type: 'add', oldLine: null, newLine, contentHash }); newLine += 1; }
    else { oldLine += 1; newLine += 1; }
  }
  const hunk = {
    oldStart: Number(match[1]),
    oldLines: match[2] == null ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newLines: match[4] == null ? 1 : Number(match[4]),
    changes,
    raw: `${raw.join('\n')}\n`,
  };
  hunk.hash = sha256(Buffer.from(stableJson({
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    changes: hunk.changes,
  }), 'utf8'));
  return { hunk, next: index };
}

function parseEntry(lines, start, end) {
  const headerTokens = splitGitTokens(lines[start].slice('diff --git '.length));
  let oldPath = decodeGitPath(headerTokens[0]);
  let path = decodeGitPath(headerTokens[1]);
  let status = 'M';
  let oldMode = null;
  let newMode = null;
  let binary = false;
  let wholeFileHash = null;
  let oldBlob = null;
  let newBlob = null;
  let intentToAdd = false;
  const headerLines = [];
  const hunks = [];
  let index = start;
  while (index < end) {
    const line = lines[index];
    if (line.startsWith('@@ ')) {
      const parsed = parseHunk(lines, index);
      if (!parsed) { index += 1; continue; }
      hunks.push(parsed.hunk);
      index = parsed.next;
      continue;
    }
    headerLines.push(line);
    if (line.startsWith('new file mode ')) { status = 'A'; newMode = line.slice(14).trim(); }
    else if (line.startsWith('deleted file mode ')) { status = 'D'; oldMode = line.slice(18).trim(); }
    else if (line.startsWith('old mode ')) oldMode = line.slice(9).trim();
    else if (line.startsWith('new mode ')) newMode = line.slice(9).trim();
    else if (line.startsWith('rename from ')) { status = 'R'; oldPath = decodeGitPath(line.slice(12)); }
    else if (line.startsWith('rename to ')) { status = 'R'; path = decodeGitPath(line.slice(10)); }
    else if (line.startsWith('--- ')) oldPath = decodeGitPath(line.slice(4)) ?? oldPath;
    else if (line.startsWith('+++ ')) path = decodeGitPath(line.slice(4)) ?? path;
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) binary = true;
    else if (line.startsWith('index ')) {
      const blobs = line.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/i);
      if (blobs) {
        oldBlob = blobs[1];
        newBlob = blobs[2];
        wholeFileHash = status === 'D' ? oldBlob : newBlob;
      }
    }
    index += 1;
  }
  const patch = `${lines.slice(start, end).join('\n')}\n`;
  const mode = newMode || oldMode;
  const entry = {
    path,
    oldPath: status === 'D' ? (oldPath || path) : oldPath === path ? null : oldPath,
    status,
    oldMode,
    newMode,
    modeOnly: hunks.length === 0 && !!oldMode && !!newMode && oldMode !== newMode,
    symlink: mode === '120000',
    binary,
    wholeFileHash,
    oldBlob,
    newBlob,
    intentToAdd,
    partiallyStaged: false,
    sparse: false,
    hunks,
    headerPatch: `${headerLines.join('\n')}\n`,
    patch,
    patchHash: sha256(Buffer.from(patch, 'utf8')),
  };
  entry.identityHash = sha256(Buffer.from(stableJson({
    path: entry.path,
    oldPath: entry.oldPath,
    status: entry.status,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
    oldBlob: entry.oldBlob,
    newBlob: entry.newBlob,
    patchHash: entry.patchHash,
  }), 'utf8'));
  return entry;
}

export function normalizeStagedPatch(input, indexState = {}) {
  if (input && typeof input === 'object' && Array.isArray(input.entries)) {
    const entries = input.entries.map(rawEntry => {
      const entry = {
        ...rawEntry,
        path: normalizePath(rawEntry.path),
        oldPath: rawEntry.oldPath ? normalizePath(rawEntry.oldPath) : null,
        hunks: (rawEntry.hunks || []).map(hunk => ({ ...hunk, changes: hunk.changes || [] })),
      };
      entry.patchHash ||= sha256(Buffer.from(String(entry.patch || ''), 'utf8'));
      entry.identityHash ||= sha256(Buffer.from(stableJson({
        path: entry.path, oldPath: entry.oldPath, status: entry.status, oldMode: entry.oldMode,
        newMode: entry.newMode, oldBlob: entry.oldBlob, newBlob: entry.newBlob, patchHash: entry.patchHash,
      }), 'utf8'));
      return entry;
    }).sort((a, b) => `${a.path}\0${a.oldPath || ''}`.localeCompare(`${b.path}\0${b.oldPath || ''}`));
    const normalized = { ...input, ...indexState, entries };
    normalized.patchHash = input.patchHash || sha256(Buffer.from(stableJson(entries.map(entry => ({ path: entry.path, oldPath: entry.oldPath, status: entry.status, oldMode: entry.oldMode, newMode: entry.newMode, binary: entry.binary, hunks: entry.hunks }))), 'utf8'));
    normalized.treeHash = indexState.treeHash || input.treeHash || sha256(Buffer.from(stableJson(entries.map(entry => ({ path: entry.path, status: entry.status, patchHash: entry.patchHash }))), 'utf8'));
    return normalized;
  }
  const patch = String(input || '').replace(/\r\n/g, '\n');
  const lines = patch.endsWith('\n') ? patch.slice(0, -1).split('\n') : patch.split('\n');
  const starts = [];
  lines.forEach((line, index) => { if (line.startsWith('diff --git ')) starts.push(index); });
  const entries = starts.map((start, index) => parseEntry(lines, start, starts[index + 1] ?? lines.length))
    .filter(entry => entry.path)
    .sort((a, b) => `${a.path}\0${a.oldPath || ''}`.localeCompare(`${b.path}\0${b.oldPath || ''}`));
  return {
    entries,
    patch,
    patchHash: sha256(Buffer.from(patch, 'utf8')),
    treeHash: indexState.treeHash || sha256(Buffer.from(stableJson(entries.map(entry => ({ path: entry.path, oldPath: entry.oldPath, status: entry.status, patchHash: entry.patchHash }))), 'utf8')),
    mergeIndex: !!indexState.mergeIndex,
    sparseIndex: !!indexState.sparseIndex,
  };
}

export function boundedPatchHunks(patch) {
  return normalizeStagedPatch(patch).entries.flatMap(entry => entry.hunks.map(hunk => ({
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    hash: hunk.hash,
    changes: hunk.changes,
  })));
}
