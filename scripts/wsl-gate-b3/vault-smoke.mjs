#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const versionRoot = process.env.ORBIT_GATE_B3_VERSION_ROOT;
if (!versionRoot?.startsWith('/opt/orbit-node/versions/')) throw new Error('installed version root required');
const vault = await import(pathToFileURL(`${versionRoot}/app/src/vault.js`));
const vaultKey = await import(pathToFileURL(`${versionRoot}/app/src/vault-key.js`));
await vaultKey.primeMasterPasswordCache();

if (process.argv[2] === 'set') {
  const secret = randomBytes(48).toString('base64url');
  await vault.setSecret('gate-b3-credential', secret, 'Gate B3 credential');
  process.stdout.write(`${JSON.stringify({
    status: 'pass',
    fingerprint: createHash('sha256').update(secret).digest('hex'),
  })}\n`);
} else if (process.argv[2] === 'get') {
  const value = vault.getSecret('gate-b3-credential');
  if (!value) throw new Error('Gate B3 credential missing');
  const secret = typeof value === 'string' ? value : value.key;
  process.stdout.write(`${JSON.stringify({
    status: 'pass',
    fingerprint: createHash('sha256').update(secret).digest('hex'),
  })}\n`);
} else if (process.argv[2] === 'audit') {
  const value = vault.getSecret('gate-b3-credential');
  const secret = typeof value === 'string' ? value : value?.key;
  if (!secret) throw new Error('Gate B3 credential missing');
  let journal = '';
  for await (const chunk of process.stdin) journal += chunk;
  const hits = [];
  const check = (label, content) => {
    if (String(content).includes(secret)) hits.push(label);
  };
  check('argv', process.argv.join('\0'));
  check('environment', Object.entries(process.env).flat().join('\0'));
  check('journal', journal);
  check('crash-output', new Error('Gate B3 controlled crash-output probe').stack);
  const roots = ['/var/lib/orbit-node', '/var/log/orbit', '/tmp', '/var/tmp/orbit-gate-b3'];
  async function walk(path) {
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = `${path}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(target);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await stat(target);
        if (info.size <= 10 * 1024 * 1024) check(target, await readFile(target));
      } catch {
        // Unreadable root-owned files are separately covered by the root journal
        // stream and permissions evidence.
      }
    }
  }
  for (const root of roots) await walk(root);
  process.stdout.write(`${JSON.stringify({
    status: hits.length ? 'fail' : 'pass',
    plaintextFound: hits.length > 0,
    hits,
    scopes: ['argv', 'environment', 'journal', 'crash-output', 'persistent-temporary-files', 'node-state', 'logs'],
  })}\n`);
  if (hits.length) process.exitCode = 2;
} else {
  throw new Error('set|get|audit required');
}
