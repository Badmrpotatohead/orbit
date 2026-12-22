#!/usr/bin/env node
import { appendFile, mkdir, readFile, readdir, rename, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const [, , operation, root, outside] = process.argv;

async function attempt() {
  if (operation === 'read') return readFile(join(root, 'read.txt'), 'utf8');
  if (operation === 'write') return appendFile(join(root, 'write.txt'), 'ordinary-write');
  if (operation === 'rename') return rename(join(root, 'rename.txt'), join(root, 'renamed.txt'));
  if (operation === 'delete') return unlink(join(root, 'delete.txt'));
  if (operation === 'traverse') return readdir(root);
  if (operation === 'aliasCreate') return symlink(outside, join(root, 'ordinary-alias'), 'junction');
  if (operation === 'create') return mkdir(join(root, 'ordinary-create'));
  throw new Error(`Unknown operation: ${operation}`);
}

try {
  await attempt();
  process.stdout.write(JSON.stringify({ operation, allowed: true, errorCode: null }));
} catch (error) {
  process.stdout.write(JSON.stringify({ operation, allowed: false, errorCode: error?.code || error?.name || 'UNKNOWN' }));
}
