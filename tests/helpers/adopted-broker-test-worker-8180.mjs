import { appendFileSync } from 'node:fs';

const ownerPid = Number(process.env.ORBIT_TEST_BROKER_OWNER_PID);
const pidFile = String(process.env.ORBIT_TEST_BROKER_PID_FILE || '');
if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !pidFile) {
  throw new Error('test broker owner identity is required');
}

appendFileSync(pidFile, `${process.pid}\n`, 'utf8');
const ownerCheck = setInterval(() => {
  try { process.kill(ownerPid, 0); }
  catch { clearInterval(ownerCheck); process.exit(0); }
}, 50);
ownerCheck.unref();

await import(new URL('../../src/agent-pty-broker-child.js', import.meta.url).href);
