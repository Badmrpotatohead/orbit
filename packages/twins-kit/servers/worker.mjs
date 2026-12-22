import { spawn } from 'node:child_process';
import { freePort } from './ports.mjs';

export async function startWorker({ cwd = process.cwd(), entry, args = [], env = {}, portEnv = 'PORT',
  ready = 'Health server listening', timeout = 20000 }) {
  if (!entry || !ready) throw new Error('Worker entry and ready marker are required');
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', new URL('../register.mjs', import.meta.url).href, entry, ...args], {
    cwd, env: { ...process.env, ...env, [portEnv]: String(port) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  const closed = new Promise(resolve => child.once('close', resolve));
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(force); }
  }
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Worker readiness timed out:\n' + logs.join('\n'))), timeout);
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Worker exited (' + code + '):\n' + logs.join('\n'))));
      for (const stream of [child.stdout, child.stderr]) {
        let tail = '';
        stream.setEncoding('utf8');
        stream.on('data', chunk => {
          if (process.env.E2E_VERBOSE) process.stderr.write(chunk);
          const text = tail + chunk;
          const lines = text.split(/\r?\n/);
          tail = lines.pop();
          logs.push(...lines.filter(Boolean));
          if (text.includes(ready)) resolve();
        });
        stream.once('end', () => { if (tail) logs.push(tail); });
      }
    });
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { url: 'http://127.0.0.1:' + port, logs, stop };
}
