// TEMPORARY diagnostic wrapper for runpod-mcp-bridge.cjs (issue: Transport closed in Codex).
// Spawns the real bridge, passes stdio through untouched, and logs ONLY lifecycle facts to
// %USERPROFILE%\.orbit\runpod-bridge-diag.log: timestamps, spawn errors, exit code/signal,
// stderr lines (bridge stderr never contains secrets per policy), and env-var NAMES present
// (never values). Point ~/.codex/config.toml [mcp_servers.runpod] args at THIS file, start a
// fresh Codex session, reproduce, then read the log. Revert config afterward.
const { spawn } = require('./managed-child-process.cjs');
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const os = require('node:os');

const LOG = join(os.homedir(), '.orbit', 'runpod-bridge-diag.log');
const log = (m) => { try { appendFileSync(LOG, `[${new Date().toISOString()}] ${m}\n`); } catch {} };

const ENV_KEYS_OF_INTEREST = ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'PATH', 'SYSTEMROOT', 'ProgramFiles'];
log(`WRAPPER START pid=${process.pid} node=${process.version} execPath=${process.execPath} cwd=${process.cwd()}`);
log(`ENV PRESENT: ${ENV_KEYS_OF_INTEREST.map((k) => `${k}=${process.env[k] ? 'yes' : 'MISSING'}`).join(' ')}`);
log(`ENV TOTAL KEYS: ${Object.keys(process.env).length}`);

const child = spawn(process.execPath, [join(__dirname, 'runpod-mcp-bridge.cjs')], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
log(`BRIDGE SPAWNED pid=${child.pid}`);

process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.on('data', (d) => {
  const s = d.toString('utf8');
  process.stderr.write(d);
  s.split('\n').filter(Boolean).forEach((line) => log(`BRIDGE STDERR: ${line.slice(0, 400)}`));
});
child.on('error', (e) => log(`BRIDGE SPAWN ERROR: ${e.message}`));
child.on('exit', (code, sig) => { log(`BRIDGE EXIT code=${code} signal=${sig}`); process.exit(code ?? 0); });
process.on('SIGTERM', () => { log('WRAPPER SIGTERM'); child.kill('SIGTERM'); });
process.on('SIGINT', () => { log('WRAPPER SIGINT'); child.kill('SIGINT'); });
process.stdin.on('end', () => log('PARENT STDIN END'));
