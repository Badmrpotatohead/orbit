export const CONFLICT_PARSE_MAX_FILE_BYTES = 100 * 1024;

export function isProbablyBinaryBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return true;
  if (buffer.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return false;
  } catch {
    return true;
  }
}

export function parseGitConflictBlocks(content) {
  if (typeof content !== 'string' || content.length === 0) return [];
  const lines = content.split(/\r\n|\n|\r/);
  const blocks = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('<<<<<<<')) {
      current = {
        startLine: i + 1,
        oursLabel: line.slice(7).trim() || 'ours',
        ours: [],
        theirsLabel: '',
        theirs: [],
        side: 'ours',
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith('=======') && current.side === 'ours') {
      current.side = 'theirs';
      continue;
    }

    if (line.startsWith('>>>>>>>') && current.side === 'theirs') {
      current.endLine = i + 1;
      current.theirsLabel = line.slice(7).trim() || 'theirs';
      blocks.push({
        startLine: current.startLine,
        endLine: current.endLine,
        oursLabel: current.oursLabel,
        theirsLabel: current.theirsLabel,
        ours: current.ours.join('\n'),
        theirs: current.theirs.join('\n'),
      });
      current = null;
      continue;
    }

    if (current.side === 'ours') current.ours.push(line);
    else current.theirs.push(line);
  }

  return blocks;
}

export function parseConflictFileBuffer({ path, buffer, maxBytes = CONFLICT_PARSE_MAX_FILE_BYTES }) {
  if (!path || typeof path !== 'string') {
    return { ok: false, path: path || '', reason: 'Invalid path.' };
  }
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, path, reason: 'Unreadable file.' };
  }
  if (buffer.length > maxBytes) {
    return { ok: false, path, reason: 'File exceeds 100KB.' };
  }
  if (isProbablyBinaryBuffer(buffer)) {
    return { ok: false, path, reason: 'Binary or non-text file skipped.' };
  }

  const content = buffer.toString('utf8');
  const conflictBlocks = parseGitConflictBlocks(content);
  if (conflictBlocks.length === 0) {
    return { ok: false, path, reason: 'Unsupported conflict type.' };
  }

  return {
    ok: true,
    file: {
      path,
      lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF',
      content,
      conflictBlocks,
      conflictCount: conflictBlocks.length,
    },
  };
}
