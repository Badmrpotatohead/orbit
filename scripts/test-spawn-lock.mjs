// ============================================================
// Test: spawn-lock atomicity + tamper resistance (#3315)
// ============================================================
// Covers audit DELTA-HIGH-002 (TOCTOU), DELTA-HIGH-003 (forged
// PID / unsigned locks), DELTA-LOW-002 (sessionId sanitization).
//
// Run: node scripts/test-spawn-lock.mjs

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, utimesSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from '../src/managed-child-process.js';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const spawnLockUrl = pathToFileURL(join(projectRoot, 'src', 'spawn-lock.js')).href;

// Isolate everything in a temp ~/.orbit so the real install is untouched.
const testOrbitDir = join(tmpdir(), `orbit-spawn-lock-test-${process.pid}-${Date.now()}`);
process.env.ORBIT_CONFIG_DIR = testOrbitDir;
mkdirSync(testOrbitDir, { recursive: true });

const {
  acquireLock,
  releaseLock,
  releaseUntransferredSpawnLock,
  inspectSessionLock,
  isLocked,
  getActiveSessionsForSlug,
  getActiveSourcesForSlug,
  hasActiveAgenticSession,
} =
  await import(spawnLockUrl);

const locksDir = join(testOrbitDir, 'locks');

let failures = 0;
function check(name, cond) {
  if (cond) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.error(`FAIL  ${name}`);
  }
}

// Production wiring: ownership is recorded immediately after acquisition and
// the guarded wrapper settles untransferred locks from its existing finally.
{
  const spawnSource = readFileSync(join(projectRoot, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const serverSource = readFileSync(join(projectRoot, 'src', 'server.js'), 'utf8');
  const acquireStart = spawnSource.indexOf('if (!acquireLock(sessionId, {');
  const registrationEnd = spawnSource.indexOf('PRE_REGISTRATION_EXIT_GATE_END', acquireStart);
  const postAcquirePreparation = spawnSource.slice(acquireStart, registrationEnd);
  const claimOwnershipAt = postAcquirePreparation.indexOf('claim.sessionId = sessionId;');
  const firstPostAcquireCallbackAt = postAcquirePreparation.indexOf("_dispatchMark('pid-lock-acquire');");
  check('spawn records lock ownership before post-acquire preparation',
    claimOwnershipAt > 0 && firstPostAcquireCallbackAt > claimOwnershipAt);
  check('post-acquire preparation has no process.exit bypass', !/process\.exit\s*\(/.test(postAcquirePreparation));

  const guardedStart = serverSource.indexOf('async function _spawnClaudeCodeGuarded');
  const guardedEnd = serverSource.indexOf('\n  async function scheduleDeferredFinalization', guardedStart);
  const guardedSource = serverSource.slice(guardedStart, guardedEnd);
  check('guarded spawn finally settles every untransferred lock',
    /finally\s*\{[\s\S]*?releaseUntransferredSpawnLock\(claim\)/.test(guardedSource));
}

// ── 1a. A post-acquire spawn crash is settled by the guarded finally ────────
{
  const id = 'proj-crash--q8';
  const claim = {};
  try {
    check('crashing spawn acquires its session lock', acquireLock(id) === true);
    claim.sessionId = id;
    throw new Error('post-acquire preparation crash');
  } catch (error) {
    check('post-acquire fixture reached the crash path', error.message === 'post-acquire preparation crash');
  } finally {
    releaseUntransferredSpawnLock(claim);
  }
  check('next spawn attempt acquires cleanly after crash settlement', acquireLock(id) === true);
  releaseLock(id);
}

// ── 1b. A self-PID lock with no registered session is debris ───────────────
{
  const id = 'proj-self-debris--q9';
  check('self-PID debris fixture acquires its initial lock', acquireLock(id) === true);
  check('self-PID lock remains live while its session is registered',
    inspectSessionLock(id, { isSessionRegistered: () => true }).state === 'live');
  const inspection = inspectSessionLock(id, { isSessionRegistered: () => false });
  check('self-PID lock without a registered session is stale', inspection.state === 'stale' && inspection.reason === 'self-unregistered');
  check('self-PID debris is reaped for the next attempt', acquireLock(id, { isSessionRegistered: () => false }) === true);
  releaseLock(id);
}

// ── 1c. A different live server PID remains authoritative ──────────────────
{
  const id = 'proj-cross-server--q10';
  const childCode = `
    import { acquireLock } from ${JSON.stringify(spawnLockUrl)};
    const acquired = acquireLock(${JSON.stringify(id)});
    console.log(acquired ? 'READY' : 'FAILED');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
    env: { ...process.env, ORBIT_CONFIG_DIR: testOrbitDir },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [readyChunk] = await once(child.stdout, 'data');
  check('different process acquired cross-server fixture lock', String(readyChunk).includes('READY'));
  check('different live PID still refuses acquisition', acquireLock(id, { isSessionRegistered: () => false }) === false);
  child.kill();
  await once(child, 'close');
  releaseLock(id);
}

function signLike(pid, startedAt, sessionId) {
  const secret = readFileSync(join(testOrbitDir, 'lock-secret'), 'utf8').trim();
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${pid}\n${startedAt}\n${sessionId}`)
    .digest('hex');
}

// ── 1. Basic acquire / re-acquire / release round-trip ──────────────────────
{
  const id = 'proj-a--q7';
  check('acquire succeeds on fresh session', acquireLock(id, { source: 'queue', promptId: '7' }) === true);
  check('isLocked true while held', isLocked(id) === true);
  check('second acquire in-process is refused', acquireLock(id) === false);

  const sessions = getActiveSessionsForSlug('proj-a');
  check('getActiveSessionsForSlug sees the session', sessions.includes(id));
  const sources = getActiveSourcesForSlug('proj-a');
  check('getActiveSourcesForSlug reports metadata', sources.some(s => s.sessionId === id && s.source === 'queue' && s.promptId === '7'));
  check('hasActiveAgenticSession true for queue lock', hasActiveAgenticSession('proj-a') === true);

  releaseLock(id);
  check('isLocked false after release', isLocked(id) === false);
  check('hasActiveAgenticSession false after release', hasActiveAgenticSession('proj-a') === false);
}

// ── 2. Forged lock: live PID, missing/invalid HMAC → not honored ────────────
{
  const id = 'proj-b--q1';
  const forged = { pid: process.pid, source: 'queue', startedAt: new Date().toISOString(), promptId: '1' };
  writeFileSync(join(locksDir, `${id}.pid`), JSON.stringify(forged), 'utf8');
  check('unsigned lock with live PID is not honored', isLocked(id) === false);
  check('acquire steals unsigned lock', acquireLock(id) === true);
  releaseLock(id);

  const badSig = { ...forged, sig: 'f'.repeat(64) };
  writeFileSync(join(locksDir, `${id}.pid`), JSON.stringify(badSig), 'utf8');
  check('bad-HMAC lock with live PID is not honored', isLocked(id) === false);
  check('acquire steals bad-HMAC lock', acquireLock(id) === true);
  releaseLock(id);
}

// ── 3. Valid HMAC but dead PID → stale ───────────────────────────────────────
{
  const id = 'proj-c--q2';
  const startedAt = new Date().toISOString();
  const deadPid = 999999;
  writeFileSync(join(locksDir, `${id}.pid`), JSON.stringify({
    pid: deadPid, source: 'queue', startedAt, promptId: '2',
    sig: signLike(deadPid, startedAt, id),
  }), 'utf8');
  check('signed lock with dead PID is stale', isLocked(id) === false);
  check('acquire reaps dead-PID lock', acquireLock(id) === true);
  releaseLock(id);
}

// ── 4. TTL measured from file mtime, not self-reported startedAt ────────────
{
  const id = 'proj-d--q3';
  check('acquire for TTL test', acquireLock(id) === true);
  const p = join(locksDir, `${id}.pid`);
  const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000; // 2h ago
  utimesSync(p, old, old);
  check('live-PID lock past mtime TTL is expired', isLocked(id) === false);
  check('acquire steals mtime-expired lock', acquireLock(id) === true);
  releaseLock(id);
}

// ── 5. Legacy bare-PID lock (unsigned) past grace window → reaped ───────────
{
  const id = 'proj-e--q4';
  const p = join(locksDir, `${id}.pid`);
  writeFileSync(p, String(process.pid), 'utf8');
  const old = (Date.now() - 60 * 1000) / 1000; // past the 10s write grace
  utimesSync(p, old, old);
  check('legacy bare-PID lock is not honored', isLocked(id) === false);
  check('acquire reaps legacy lock', acquireLock(id) === true);
  releaseLock(id);
}

// ── 6. sessionId sanitization — traversal cannot escape locksDir ────────────
{
  const evil = '..\\..\\pwn--q9';
  check('acquire with traversal sessionId succeeds (sanitized)', acquireLock(evil) === true);
  const files = readdirSync(locksDir).filter(f => f.endsWith('.pid'));
  check('sanitized lock file lives inside locksDir', files.length === 1 && /^[\w.-]+\.pid$/.test(files[0]));
  check('no file escaped to parent of locksDir', !existsSync(join(testOrbitDir, 'pwn--q9.pid')) && !existsSync(join(testOrbitDir, '..', 'pwn--q9.pid')));
  check('isLocked consistent with sanitized id', isLocked(evil) === true);
  releaseLock(evil);
  check('release with traversal sessionId cleans up', readdirSync(locksDir).filter(f => f.endsWith('.pid')).length === 0);
}

// ── 7. Concurrency: N processes race acquireLock for one sessionId ──────────
// O_EXCL must yield exactly one winner. The winner stays alive a few seconds
// so losers' PID-liveness checks see it as live.
{
  const N = 8;
  const childCode = `
    import { acquireLock } from ${JSON.stringify(spawnLockUrl)};
    const got = acquireLock('race--q1');
    console.log(got ? 'WIN' : 'LOSE');
    if (got) setTimeout(() => process.exit(0), 4000);
  `;
  const children = Array.from({ length: N }, () => new Promise((res) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, ORBIT_CONFIG_DIR: testOrbitDir },
      windowsHide: true,
    });
    let out = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { process.stderr.write(d); });
    c.on('close', () => res(out.trim()));
  }));
  const results = await Promise.all(children);
  const wins = results.filter(r => r.includes('WIN')).length;
  console.log(`concurrency: ${wins}/${N} winners (${results.join(', ')})`);
  check('exactly one concurrent acquirer wins', wins === 1);
}

// ── Cleanup + verdict ────────────────────────────────────────────────────────
try { rmSync(testOrbitDir, { recursive: true, force: true }); } catch { /* ignore */ }

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll spawn-lock checks passed.');
