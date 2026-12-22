import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scanReparsePointsSync } from '../src/worktree-reparse-scan.js';
import { scanPoolScratchSync } from '../src/pool-scratch-cleanup.js';
import { runScanTaskInWorker } from '../src/scan-executor.js';
import { spawn } from '../src/managed-child-process.js';
import { once } from 'node:events';
import { removeRunOrPoolTreeAsync } from '../src/worktree-delete-containment.js';

test('ASAR inventory and reparse scans leave archives removable while the owner stays alive', async t => {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'asar-8202-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'input');
  const worktreePath = join(root, 'slot');
  const archiveRoot = join(worktreePath, '.orbit', 'tmp', 'pgsql', 'runtime', 'resources');
  const commonDir = join(root, 'common');
  mkdirSync(input); mkdirSync(archiveRoot, { recursive: true }); mkdirSync(commonDir);
  writeFileSync(join(input, 'inside.txt'), 'not a physical directory entry');
  const archive = join(archiveRoot, 'default_app.asar');
  await createRequire(import.meta.url)('@electron/asar').createPackage(input, archive);
  const prior = process.noAsar;
  const scanned = scanReparsePointsSync(join(worktreePath, '.orbit', 'tmp'));
  assert.equal(scanned.ok, true);
  assert.equal(scanned.scanned, 4, 'an archive must remain a single physical leaf');
  const inventory = scanPoolScratchSync({ worktreePath, commonDir });
  assert.equal(inventory.files, 1);
  assert.equal(process.noAsar, prior, 'the synchronous flag is restored');
  const workerScan = await runScanTaskInWorker('worktree-reparse-scan', { root: join(worktreePath, '.orbit', 'tmp') });
  assert.equal(workerScan.scanned, scanned.scanned);
  renameSync(archive, `${archive}.released`);
  rmSync(`${archive}.released`);
});

test('Windows open-handle refusal preserves ownership until the holder releases its own file', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(resolve('.orbit/tmp'), 'handle-8202-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'disposable'); mkdirSync(target);
  const file = join(target, 'owned.bin'); writeFileSync(file, 'retained');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; $f=[System.IO.File]::Open($env:ORBIT_FIXTURE_LOCK_PATH,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read); try { [Console]::WriteLine("held"); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }'],
    { env: { ...process.env, ORBIT_FIXTURE_LOCK_PATH: file }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (holder.exitCode === null) holder.kill(); });
  await new Promise((resolveHeld, reject) => {
    holder.once('error', reject);
    holder.stdout.once('data', chunk => String(chunk).includes('held') ? resolveHeld() : reject(new Error(String(chunk))));
    holder.once('exit', code => reject(new Error(`holder exited before readiness: ${code}`)));
  });
  const options = { recursive: true, force: true, detachReparsePoints: true, allowedRoot: root };
  await assert.rejects(removeRunOrPoolTreeAsync(target, root, options, '8202-open-handle'), /EBUSY|EPERM|permission|busy/i);
  assert.equal(holder.exitCode, null, 'cleanup may not kill the holder');
  const exited = once(holder, 'exit'); holder.stdin.end('release\n'); await exited;
  assert.equal(await removeRunOrPoolTreeAsync(target, root, options, '8202-post-release'), true);
});
