import assert from 'node:assert/strict';
import {
  CONFLICT_PARSE_MAX_FILE_BYTES,
  isProbablyBinaryBuffer,
  parseConflictFileBuffer,
  parseGitConflictBlocks,
} from '../src/conflict-parser.js';

{
  const blocks = parseGitConflictBlocks([
    'before',
    '<<<<<<< HEAD',
    'ours line',
    '=======',
    'theirs line',
    '>>>>>>> feature',
    'after',
  ].join('\n'));
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], {
    startLine: 2,
    endLine: 6,
    oursLabel: 'HEAD',
    theirsLabel: 'feature',
    ours: 'ours line',
    theirs: 'theirs line',
  });
}

{
  const content = '<<<<<<< ours\r\na\r\n=======\r\nb\r\n>>>>>>> theirs\r\n';
  const parsed = parseConflictFileBuffer({ path: 'src/app.js', buffer: Buffer.from(content, 'utf8') });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.file.lineEnding, 'CRLF');
  assert.equal(parsed.file.conflictCount, 1);
}

{
  const binary = Buffer.from([0x61, 0x00, 0x62]);
  assert.equal(isProbablyBinaryBuffer(binary), true);
  const parsed = parseConflictFileBuffer({ path: 'asset.png', buffer: binary });
  assert.equal(parsed.ok, false);
  assert.match(parsed.reason, /Binary/);
}

{
  const oversized = Buffer.alloc(CONFLICT_PARSE_MAX_FILE_BYTES + 1, 'a');
  const parsed = parseConflictFileBuffer({ path: 'large.txt', buffer: oversized });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'File exceeds 100KB.');
}

{
  const parsed = parseConflictFileBuffer({ path: 'renamed.txt', buffer: Buffer.from('no markers here', 'utf8') });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'Unsupported conflict type.');
}

console.log('conflict-parser tests passed');
