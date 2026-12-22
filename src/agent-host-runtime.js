// #7010: replace nested, sandbox-inherited native launches with one run-owned
// host endpoint. Only fixed hook programs and a restricted headless browser may
// cross it; this is not a shell/command execution endpoint.
import { createServer, createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { spawn } from './managed-child-process.js';

const inside = (root, path) => {
  const rel = relative(root, path);
  return !rel || (!rel.startsWith('..') && !isAbsolute(rel));
};
const canonical = path => realpathSync(path);

export function installedMacAutomationBrowsers() {
  const paths = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cache)) for (const entry of readdirSync(cache)) {
    if (!/^(chromium|chromium_headless_shell)-\d+$/.test(entry)) continue;
    for (const arch of ['arm64', 'x64']) paths.push(
      join(cache, entry, `chrome-headless-shell-mac-${arch}`, 'chrome-headless-shell'),
      join(cache, entry, `chrome-mac-${arch}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    );
  }
  return [...new Set(paths.filter(existsSync).map(canonical))];
}

// Chromium needs Mac bootstrap/Mach services even when headless. Give its OWN
// sandbox those services, retaining project/profile filesystem limits rather
// than granting the coding agent access to the operator's browser or secrets.
export function macAutomationBrowserProfile({ executionRoot, profileDir, executable, httpPort = null }) {
  const bundle = executable.indexOf('.app/Contents/');
  const browserRoot = bundle < 0 ? dirname(executable) : executable.slice(0, bundle + 4);
  const readRoots = httpPort
    ? [profileDir, browserRoot, '/System', '/usr', '/dev']
    : [executionRoot, dirname(executable), '/System', '/usr', '/Library', '/dev',
      '/private/var/db', '/private/var/folders', '/private/tmp', '/Applications/Google Chrome.app'];
  const rules = roots => [...new Set(roots.filter(existsSync).map(canonical))]
    .map(path => `(subpath ${JSON.stringify(path)})`).join(' ');
  return `(version 1)
(deny default)
(import "system.sb")
(allow process-exec process-fork sysctl-read mach-lookup mach-register ipc-posix* iokit-open)
${httpPort ? `(allow network-outbound (remote tcp "localhost:${httpPort}"))` : '(allow network*)'}
(allow signal (target same-sandbox))
(allow file-read-metadata)
(allow file-read* ${rules(readRoots)})
(allow file-write* ${rules(httpPort ? [profileDir] : [profileDir, '/private/tmp', '/private/var/folders'])})
`;
}

export function createAgentHostRuntime({ executionRoot, profileDirs, maxAttempts, hooks = {}, browsers = installedMacAutomationBrowsers(), spawnChild = spawn, token = randomUUID(), port = 0, socketPath = null, http = null }) {
  if (http && (!isAbsolute(socketPath || '') || http.socketPath !== join(dirname(socketPath), 'http.sock')
    || (http.port != null && (!Number.isInteger(http.port) || http.port < 0 || http.port > 65535)))) {
    throw new Error('Run HTTP relay requires its exact owned native socket');
  }
  const clients = new Set();
  const children = new Set();
  const used = new Set();
  const allowedBrowsers = new Set(browsers.map(canonical));
  const allowedProfiles = profileDirs.map(canonical);
  let closing = false;
  let httpPort = null;
  // The existing host owns these connections and closes them with the run.
  // No request can select a destination or execute another host program.
  const relay = http ? createServer(socket => {
    if (closing) { socket.destroy(); return; }
    const upstream = createConnection({ path: http.socketPath });
    clients.add(socket); clients.add(upstream);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => { clients.delete(socket); upstream.destroy(); });
    upstream.on('close', () => { clients.delete(upstream); if (!upstream.readableEnded) socket.destroy(); });
    socket.pipe(upstream); upstream.pipe(socket);
  }) : null;
  const server = createServer(socket => {
    clients.add(socket);
    let pending = '';
    let child = null;
    let initialized = false;
    const send = value => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); };
    const stop = () => { if (child && child.exitCode == null && child.signalCode == null) child.kill(); };
    socket.on('error', stop);
    socket.on('close', () => { clients.delete(socket); stop(); });
    const start = request => {
      if (closing || request.token !== token) throw new Error('Run host authorization failed');
      if (request.kind === 'hook') {
        const hook = hooks[request.action];
        if (!Object.hasOwn(hooks, request.action) || !hook) throw new Error('Unknown run hook');
        if (hook.exclusive && used.has(request.action)) throw new Error('Run native capability is already in use');
        const args = [...hook.args];
        if (request.action === 'commit-message') {
          const file = canonical(resolve(executionRoot, String(request.file || '')));
          if (!hook.messageRoots.some(root => inside(canonical(root), file))) throw new Error('Commit message is outside this run');
          args.push(file);
        }
        child = spawnChild(hook.command, args, { cwd: executionRoot,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: [hook.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
        if (hook.exclusive) used.add(request.action);
      } else if (request.kind === 'browser') {
        const executable = canonical(String(request.executable || ''));
        if (!allowedBrowsers.has(executable)) throw new Error('Browser executable is not installed in an approved location');
        const profileDir = canonical(String(request.profileDir || ''));
        const index = allowedProfiles.indexOf(profileDir);
        if (index < 0 || used.has(index) || [...used].filter(key => Number.isInteger(key)).length >= maxAttempts) throw new Error('Run browser attempt is unavailable');
        const args = request.args;
        if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw new Error('Invalid browser arguments');
        if (http && (!args.includes('--remote-debugging-pipe') || args.some(arg => /^--remote-debugging-port(?:=|$)/.test(arg)))) {
          throw new Error('Scoped HTTP browsers require the existing debugging pipe');
        }
        // Do not accept native program injection, extensions, arbitrary output
        // paths or debugging listeners through the browser-only capability.
        if (args.some(arg => /^--(?:.*cmd-prefix|.*launcher|browser-subprocess-path|load-extension|load-and-launch-app|log-file|crash-dumps-dir|screenshot|print-to-pdf|remote-debugging-address)(?:=|$)/i.test(arg)
          || (/^--remote-debugging-port(?:=|$)/.test(arg) && arg !== '--remote-debugging-port=0'))) throw new Error('Browser argument is outside managed automation');
        const cleaned = [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--user-data-dir') { i++; continue; }
          if (/^--(?:user-data-dir=|headless(?:=|$)|headed$)/.test(args[i])) continue;
          cleaned.push(args[i]);
        }
        cleaned.push('--headless=new', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
          '--disable-crashpad-for-testing', '--noerrdialogs', '--remote-debugging-address=127.0.0.1');
        used.add(index);
        const profile = macAutomationBrowserProfile({ executionRoot, profileDir, executable, httpPort });
        child = spawnChild('/usr/bin/sandbox-exec', ['-p', profile, executable, ...cleaned], {
          cwd: executionRoot, env: { PATH: process.env.PATH, HOME: profileDir, TMPDIR: profileDir, LANG: process.env.LANG },
          stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true,
        });
      } else throw new Error('Unsupported run host operation');
      children.add(child);
      child.stdout?.on('data', data => send({ fd: 1, data: data.toString('base64') }));
      child.stderr?.on('data', data => send({ fd: 2, data: data.toString('base64') }));
      child.stdio?.[4]?.on('data', data => send({ fd: 4, data: data.toString('base64') }));
      child.on('error', error => send({ error: error.message }));
      child.on('close', (code, signal) => {
        children.delete(child);
        // Exclusive native hooks own a live child, not a lifetime attempt.
        // Release only after its cleanup finishes; concurrent starts stay refused.
        if (request.kind === 'hook' && hooks[request.action]?.exclusive) used.delete(request.action);
        if (request.kind === 'browser') {
          const profileDir = canonical(String(request.profileDir || ''));
          const index = allowedProfiles.indexOf(profileDir);
          if (index >= 0) used.delete(index);
        }
        send({ exit: true, code, signal });
        socket.end();
      });
    };
    socket.on('data', data => {
      pending += data.toString();
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        try {
          const request = JSON.parse(line);
          if (!initialized) { initialized = true; start(request); }
          else if (request.signal) stop();
          else if ([0, 3].includes(request.fd) && child?.stdio?.[request.fd]) {
            if (request.end) child.stdio[request.fd].end();
            else child.stdio[request.fd].write(Buffer.from(request.data || '', 'base64'));
          } else throw new Error('Invalid run host stream');
        } catch (error) { send({ error: error.message }); socket.end(); stop(); }
      }
    });
  });
  const env = { ORBIT_AGENT_HOST_TOKEN: token };
  const relayReady = relay ? new Promise((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(http.port || 0, '127.0.0.1', () => {
      if (closing) { relay.close(); resolve(); return; }
      httpPort = relay.address().port;
      env.ORBIT_NATIVE_HTTP_SOCKET = http.socketPath;
      env.ORBIT_NATIVE_HTTP_URL = `http://127.0.0.1:${httpPort}`;
      relay.unref(); resolve();
    });
  }) : Promise.resolve();
  const hostReady = new Promise((resolve, reject) => {
    server.once('error', reject);
    const listening = () => {
      if (closing) { server.close(); resolve(); return; }
      if (socketPath) env.ORBIT_AGENT_HOST_SOCKET = socketPath;
      else env.ORBIT_AGENT_HOST_PORT = String(server.address().port);
      server.unref();
      resolve();
    };
    if (socketPath) server.listen(socketPath, listening);
    else server.listen(port, '127.0.0.1', listening);
  });
  const ready = Promise.all([hostReady, relayReady]).catch(error => {
    closing = true;
    for (const socket of clients) socket.destroy();
    if (server.listening) server.close();
    if (relay?.listening) relay.close();
    throw error;
  });
  let stopped = null;
  return { env, ready,
    // The persistent PTY owner takes over this exact capability after the
    // launch probe. Preserve the address/token already pinned into runner argv.
    launchSpec() { return { executionRoot, profileDirs, maxAttempts, hooks, browsers, token,
      ...(socketPath ? { socketPath } : { port: Number(env.ORBIT_AGENT_HOST_PORT) }),
      ...(http ? { http: { socketPath: http.socketPath, port: httpPort } } : {}) }; },
    close() {
    if (stopped) return stopped;
    closing = true;
    const exited = [...children].map(child => new Promise(resolveExit => child.once('close', resolveExit)));
    for (const child of children) if (child.exitCode == null && child.signalCode == null) child.kill();
    for (const socket of clients) socket.destroy();
    const closed = server.listening ? new Promise(resolveClose => server.close(resolveClose)) : ready;
    const relayClosed = relay ? relayReady.then(() => new Promise(resolveClose => relay.close(resolveClose))) : Promise.resolve();
    stopped = Promise.all([...exited, closed, relayClosed]);
    return stopped;
  } };
}
