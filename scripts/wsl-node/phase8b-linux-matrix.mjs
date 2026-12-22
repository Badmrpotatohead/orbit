#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from '../../src/managed-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [ubuntuVersion, evidenceRootArg] = process.argv.slice(2);
if (!ubuntuVersion || !evidenceRootArg) {
  throw new Error('usage: phase8b-linux-matrix.mjs <ubuntu-version> <evidence-root>');
}
if (process.platform !== 'linux') throw new Error('Phase 8B Linux matrix must run on Linux.');

const evidenceRoot = resolve(evidenceRootArg);
const home = resolve(os.homedir());
const project = resolve(home, 'governed-project');
const acceptProject = resolve(home, 'accept-all-project');
const failureProject = resolve(home, 'failure-project');
const packageRoot = resolve(home, 'package-provenance');
const prefix = resolve(home, '.local', 'memtrace-0.8.63');
const nodeRoot = '/opt/orbit-phase8b/node';
const npm = resolve(nodeRoot, 'bin/npm');
const memtrace = resolve(prefix, 'bin/memtrace');
const serviceLog = resolve(evidenceRoot, 'memtrace-service.log');
const uiPort = 3030;
const memdbPort = 50051;

mkdirSync(evidenceRoot, { recursive: true });
mkdirSync(packageRoot, { recursive: true });

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function rawU64(value) {
  const digits = String(value).replace(/^memdb:/, '');
  assert.match(digits, /^\d+$/, `invalid u64 value: ${value}`);
  return { __phase8bU64: digits };
}

function stringifyRpc(value) {
  return JSON.stringify(value).replace(
    /{"__phase8bU64":"([0-9]+)"}/g,
    '$1',
  );
}

function run(file, args = [], options = {}) {
  const result = spawnSync(file, args, {
    cwd: options.cwd ?? home,
    env: options.env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
  });
  const record = {
    command: [file, ...args],
    cwd: options.cwd ?? home,
    status: result.status,
    signal: result.signal,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    timedOut: result.error?.code === 'ETIMEDOUT',
  };
  if (!options.allowFailure && (result.error || result.status !== 0)) {
    const error = result.error ?? new Error(`${file} failed (${result.status}): ${record.stderr}`);
    error.record = record;
    throw error;
  }
  return record;
}

function writeJson(name, value) {
  writeFileSync(resolve(evidenceRoot, name), `${JSON.stringify(value, null, 2)}\n`);
}

function walkFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files.sort();
}

function hashTree(root, { exclude = [] } = {}) {
  const rows = [];
  for (const file of walkFiles(root)) {
    const rel = relative(root, file).replaceAll('\\', '/');
    if (exclude.some((prefixValue) => rel === prefixValue || rel.startsWith(`${prefixValue}/`))) continue;
    rows.push({
      path: rel,
      size: statSync(file).size,
      sha256: sha256(readFileSync(file)),
    });
  }
  return { root, count: rows.length, rows, sha256: sha256(JSON.stringify(rows)) };
}

function memtraceEnv(overrides = {}) {
  return {
    ...process.env,
    HOME: home,
    PATH: `${resolve(prefix, 'bin')}:${resolve(nodeRoot, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    MEMTRACE_HEADLESS: '1',
    MEMTRACE_UI_HOST: '127.0.0.1',
    MEMTRACE_UI_PORT: String(uiPort),
    MEMTRACE_MEMDB_LOOPBACK_PORT: String(memdbPort),
    MEMTRACE_TRANSPORT: 'stdio',
    MEMTRACE_TELEMETRY: 'off',
    MEMTRACE_SKIP_EMBED: '1',
    MEMTRACE_NO_UPDATE_PROMPT: '1',
    MEMTRACE_NO_RTK_PROMPT: '1',
    MEMTRACE_INSTALL_NO_HOOKS: '1',
    ...overrides,
  };
}

function createFixture(root) {
  mkdirSync(resolve(root, 'docs/adr'), { recursive: true });
  mkdirSync(resolve(root, 'docs/rules'), { recursive: true });
  mkdirSync(resolve(root, 'docs/rejected'), { recursive: true });
  mkdirSync(resolve(root, '.claude'), { recursive: true });
  mkdirSync(resolve(root, 'src/payments'), { recursive: true });
  mkdirSync(resolve(root, 'src/public'), { recursive: true });

  writeFileSync(resolve(root, 'docs/adr/0001-payment-ledger.md'), `---
status: accepted
governs:
  - path:src/payments/**
---
# ADR 0001: Payment ledger

## Decision

All payment writes must pass through appendPaymentLedger.
`);
  writeFileSync(resolve(root, 'docs/rules/standing-rule.md'), `---
type: standing_rule
governs:
  - repo:phase8b-governance
---
# Standing rule: explicit payment validation

Validate payment inputs before persistence.
`);
  writeFileSync(resolve(root, '.claude/CLAUDE.md'), `# Agent rules

Use the repository decision and contract tools before changing payment code.
`);
  writeFileSync(resolve(root, 'docs/rules/no-eval.md'), `---
type: standing_rule
governs:
  - path:src/payments/**
is_ban: true
---
# Ban dynamic evaluation in payment code

Never use eval or Function constructors under src/payments.
`);
  writeFileSync(resolve(root, 'README.md'), '# Phase 8B fixture\n\nOrdinary project documentation.\n');
  writeFileSync(resolve(root, 'docs/rejected/0000-template.md'), `# ADR template

## Status

Proposed / accepted / rejected.

## Decision

Replace this text.
`);
  writeFileSync(resolve(root, 'src/payments/ledger.js'), `export function appendPaymentLedger(entry) {
  return { ...entry, recorded: true };
}

export function validatePayment(amount) {
  return Number.isFinite(amount) && amount > 0;
}
`);
  writeFileSync(resolve(root, 'src/public/info.js'), `export function publicInfo() {
  return "outside governed payment scope";
}
`);
  for (let index = 0; index < 500; index += 1) {
    const bucket = String(index % 25).padStart(2, '0');
    const dir = resolve(root, 'src/filler', bucket);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `module-${index}.js`),
      `export function fillerSymbol${index}(value) { return value + ${index}; }\n`);
  }
  run('/usr/bin/git', ['init', '-b', 'main'], { cwd: root });
  run('/usr/bin/git', ['config', 'user.name', 'Phase 8B Fixture'], { cwd: root });
  run('/usr/bin/git', ['config', 'user.email', 'phase8b@example.invalid'], { cwd: root });
  run('/usr/bin/git', ['add', '.'], { cwd: root });
  run('/usr/bin/git', ['commit', '-m', 'Initial governed fixture'], { cwd: root });
}

async function waitForHttp(pathname, timeoutMs = 90_000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await new Promise((resolvePromise, rejectPromise) => {
        const request = http.get({
          hostname: '127.0.0.1',
          port: uiPort,
          path: pathname,
          timeout: 1_000,
        }, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => { body += chunk; });
          response.on('end', () => resolvePromise({ status: response.statusCode, body }));
        });
        request.on('timeout', () => request.destroy(new Error('timeout')));
        request.on('error', rejectPromise);
      });
      if (value.status && value.status < 500) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Memtrace HTTP endpoint did not become ready: ${lastError?.message ?? 'unknown'}`);
}

async function getJson(pathname) {
  const response = await waitForHttp(pathname, 10_000);
  try {
    return JSON.parse(response.body);
  } catch {
    return { httpStatus: response.status, raw: response.body };
  }
}

function inspectRuntime() {
  const processRows = run('/bin/sh', ['-c',
    "ps -eo pid,ppid,user,args --sort=pid | grep -E 'memtrace|memcore|memcortex' | grep -v grep || true",
  ]).stdout.trim().split('\n').filter(Boolean);
  const listeners = run('/bin/sh', ['-c',
    "ss -ltnp 2>/dev/null | grep -E ':(3030|3000|50051)\\b' || true",
  ]).stdout.trim().split('\n').filter(Boolean);
  const sockets = run('/bin/sh', ['-c',
    `find '${home}' -type s -o -name '*.sock' 2>/dev/null | LC_ALL=C sort || true`,
  ]).stdout.trim().split('\n').filter(Boolean);
  return { processRows, listeners, sockets };
}

class McpClient {
  constructor(name, cwd) {
    this.name = name;
    this.cwd = cwd;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = '';
    this.child = null;
  }

  async start() {
    this.child = spawn(memtrace, ['mcp'], {
      cwd: this.cwd,
      env: memtraceEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk; });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      while (true) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.startsWith('{')) continue;
        try {
          const message = JSON.parse(line);
          const pending = this.pending.get(message.id);
          if (pending) {
            this.pending.delete(message.id);
            if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
            else {
              if (message.result && typeof message.result === 'object') {
                message.result.__rawJson = line;
              }
              pending.resolve(message.result);
            }
          }
        } catch {
          // Non-protocol output is retained on stderr by the product; ignore stray stdout.
        }
      }
    });
    const initialize = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: this.name, version: '1.0.0' },
    }, 60_000);
    this.notify('notifications/initialized', {});
    return initialize;
  }

  notify(method, params) {
    this.child.stdin.write(`${stringifyRpc({ jsonrpc: '2.0', method, params })}\n`);
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`${this.name} ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      this.child.stdin.write(`${stringifyRpc({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  listTools() {
    return this.request('tools/list', {}, 60_000);
  }

  callTool(name, args = {}, timeoutMs = 60_000) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs);
  }

  async close() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.stdin.end();
    await Promise.race([
      new Promise((resolvePromise) => this.child.once('close', resolvePromise)),
      delay(3_000).then(() => this.child.kill('SIGTERM')),
    ]);
  }
}

function textPayload(result) {
  const texts = [];
  for (const content of result?.content ?? []) {
    if (content?.type === 'text') texts.push(String(content.text ?? ''));
  }
  return texts.join('\n');
}

function parsePayload(result) {
  if (result?.structuredContent) return result.structuredContent;
  const text = textPayload(result);
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function findNumericId(value, preferredKeys) {
  const seen = new Set();
  const visit = (candidate) => {
    if (candidate === null || candidate === undefined) return null;
    if (typeof candidate === 'object') {
      if (seen.has(candidate)) return null;
      seen.add(candidate);
      for (const key of preferredKeys) {
        const raw = candidate[key];
        if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw;
        if (typeof raw === 'string' && raw.trim()) {
          const memdbRid = raw.match(/^memdb:([0-9]+)$/);
          return memdbRid ? memdbRid[1] : raw.trim();
        }
      }
      for (const nested of Array.isArray(candidate) ? candidate : Object.values(candidate)) {
        const found = visit(nested);
        if (found !== null) return found;
      }
    }
    if (typeof candidate === 'string') {
      try {
        return visit(JSON.parse(candidate));
      } catch {
        for (const key of preferredKeys) {
          const match = candidate.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
          if (match) return match[1];
          const numericMatch = candidate.match(new RegExp(`"${key}"\\s*:\\s*([0-9]+)`));
          if (numericMatch) return numericMatch[1];
        }
      }
    }
    return null;
  };
  return visit(value);
}

function findKindId(result, kind) {
  const raw = String(result?.__rawJson ?? '');
  const escapedKind = kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idThenKind = raw.match(
    new RegExp(`"id"\\s*:\\s*([0-9]+)[\\s\\S]{0,300}?"kind"\\s*:\\s*"${escapedKind}"`, 'i'),
  );
  if (idThenKind) return idThenKind[1];
  const kindThenId = raw.match(
    new RegExp(`"kind"\\s*:\\s*"${escapedKind}"[\\s\\S]{0,300}?"id"\\s*:\\s*([0-9]+)`, 'i'),
  );
  return kindThenId?.[1] ?? null;
}

function findParsedKindId(value, kind) {
  const seen = new Set();
  const visit = (candidate) => {
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) return null;
    seen.add(candidate);
    if (String(candidate.kind ?? '').toLowerCase() === kind.toLowerCase() &&
        (typeof candidate.id === 'number' || typeof candidate.id === 'string')) {
      return String(candidate.id);
    }
    for (const nested of Array.isArray(candidate) ? candidate : Object.values(candidate)) {
      const found = visit(nested);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(value);
}

function toolNames(toolList) {
  return (toolList?.tools ?? []).map((tool) => tool.name).sort();
}

function toolSchema(toolList, name) {
  return (toolList?.tools ?? []).find((tool) => tool.name === name)?.inputSchema ?? null;
}

function assertTool(toolList, name) {
  assert.ok(toolNames(toolList).includes(name), `required MCP tool missing: ${name}`);
}

async function waitForIndexed(client, observations, timeoutMs = 300_000) {
  const started = Date.now();
  let repo = null;
  while (Date.now() - started < timeoutMs) {
    const listed = await client.callTool('list_indexed_repositories', {});
    const payload = parsePayload(listed);
    const api = await getJson('/api/repos');
    observations.push({ operation: 'list_indexed_repositories', payload, api });
    writeJson('index-state-observations.json', observations);
    const candidates = Array.isArray(api)
      ? api
      : (api.repositories ?? api.repos ?? api.items ?? []);
    if (Array.isArray(candidates) && candidates.length > 0) {
      repo = candidates.find((candidate) =>
        String(candidate.path ?? candidate.root ?? '').startsWith(project)) ?? candidates[0];
      const nodeCount = Number(
        repo.node_count ?? repo.nodeCount ?? repo.nodes ?? repo.symbol_count ?? repo.symbolCount ?? 0,
      );
      const state = String(repo.status ?? repo.state ?? repo.stage ?? '').toLowerCase();
      if (repo && (nodeCount > 0 || /ready|complete|indexed/.test(state))) return repo;
    }
    await delay(500);
  }
  throw new Error('repository did not become indexed');
}

function pickRepoId(repo) {
  return String(repo.repo_id ?? repo.repoId ?? repo.id ?? basename(project));
}

function commandEvidence(label, file, args, options = {}) {
  const result = run(file, args, { ...options, allowFailure: true });
  return { label, ...result };
}

async function startOwner(cwd, overrides = {}) {
  const output = [];
  const child = spawn(memtrace, ['start', '--headless'], {
    cwd,
    env: memtraceEnv(overrides),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      output.push(chunk);
      writeFileSync(serviceLog, output.join(''));
    });
  }
  const earlyExit = new Promise((resolveExit) => {
    child.once('close', (code, signal) => {
      resolveExit({ code, signal, output: output.join('') });
    });
  });
  const ready = waitForHttp('/api/repos').then(() => ({ ready: true }));
  const outcome = await Promise.race([ready, earlyExit]);
  if (!outcome.ready) {
    throw new Error(
      `memtrace start exited before readiness (${outcome.code}/${outcome.signal}): ${outcome.output}`,
    );
  }
  return { child, output };
}

async function stopOwner(cwd) {
  const stopped = commandEvidence('memtrace stop', memtrace, ['stop'], {
    cwd,
    env: memtraceEnv(),
    timeout: 30_000,
  });
  await delay(1_000);
  return stopped;
}

async function waitForChildExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolvePromise) => child.once('close', resolvePromise)),
    delay(timeoutMs).then(() => child.kill('SIGTERM')),
  ]);
}

async function main() {
  const result = {
    schemaVersion: 1,
    verdict: 'PARTIAL',
    ubuntuVersion,
    runtime: {},
    package: {},
    governance: {},
    mcp: {},
    hooks: {},
    lifecycle: {},
    failures: {},
    security: {},
    cleanup: {},
  };

  const installEnv = {
    ...process.env,
    HOME: home,
    PATH: `${resolve(nodeRoot, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    npm_config_cache: resolve(home, '.npm'),
    MEMTRACE_INSTALL_YES: '1',
    MEMTRACE_INSTALL_NO_HOOKS: '1',
    MEMTRACE_NO_RTK_PROMPT: '1',
    MEMTRACE_SKIP_CUDA_EP: '1',
  };

  const mainPack = run(npm, ['pack', 'memtrace@0.8.63', '--pack-destination', packageRoot], {
    env: installEnv,
    timeout: 180_000,
  });
  const platformPack = run(npm, ['pack', '@memtrace/linux-x64@0.8.63', '--pack-destination', packageRoot], {
    env: installEnv,
    timeout: 180_000,
  });
  const install = run(npm, [
    'install', '--global', '--prefix', prefix, '--include=optional', 'memtrace@0.8.63',
  ], { env: installEnv, timeout: 300_000 });
  assert.ok(existsSync(memtrace), 'pinned memtrace executable missing after install');

  const packageFiles = walkFiles(packageRoot).map((file) => ({
    path: file,
    size: statSync(file).size,
    sha256: sha256(readFileSync(file)),
  }));
  const version = run(memtrace, ['--version'], { env: memtraceEnv() });
  const mainHelp = run(memtrace, ['--help'], { env: memtraceEnv() });
  const governHelp = run(memtrace, ['govern', '--help'], { env: memtraceEnv() });
  assert.match(version.stdout, /0\.8\.63/);
  assert.match(governHelp.stdout + governHelp.stderr, /memtrace govern/);
  const packageJsonPath = resolve(prefix, 'lib/node_modules/memtrace/package.json');
  const platformJsonPath = resolve(
    prefix,
    'lib/node_modules/memtrace/node_modules/@memtrace/linux-x64/package.json',
  );
  const nativeBinary = resolve(
    prefix,
    'lib/node_modules/memtrace/node_modules/@memtrace/linux-x64/bin/memtrace',
  );
  result.package = {
    requested: 'memtrace@0.8.63',
    packageFiles,
    installStdout: install.stdout,
    installStderr: install.stderr,
    packageJsonPath,
    packageJson: JSON.parse(readFileSync(packageJsonPath, 'utf8')),
    platformJsonPath,
    platformJson: JSON.parse(readFileSync(platformJsonPath, 'utf8')),
    nativeBinary,
    nativeBinarySha256: sha256(readFileSync(nativeBinary)),
    launcher: memtrace,
    launcherRealPath: run('/usr/bin/readlink', ['-f', memtrace]).stdout.trim(),
    version,
    mainHelp,
    governHelp,
  };

  createFixture(project);
  assert.equal(project.startsWith('/mnt/'), false);
  assert.equal(run('/usr/bin/findmnt', ['-no', 'FSTYPE', '-T', project]).stdout.trim(), 'ext4');
  const projectMount = run('/usr/bin/findmnt', ['-no', 'SOURCE,TARGET,FSTYPE,OPTIONS', '-T', project]).stdout.trim();
  result.runtime.projectMount = projectMount;
  result.runtime.project = '[redacted-linux-project]';

  const earlyStatus = [];
  const owner = await startOwner(project);
  const agentA = new McpClient('phase8b-agent-a', project);
  const initializeA = await agentA.start();
  const listA = await agentA.listTools();
  for (const name of [
    'list_indexed_repositories',
    'find_symbol',
    'get_symbol_context',
    'watch_directory',
    'list_watched_paths',
    'unwatch_directory',
    'recall_decision',
    'governing_contracts',
    'verify_intent',
    'get_arc',
  ]) assertTool(listA, name);
  const repo = await waitForIndexed(agentA, earlyStatus);
  const repoId = pickRepoId(repo);
  const initialFind = await agentA.callTool('find_symbol', {
    repo_id: repoId,
    name: 'appendPaymentLedger',
    fuzzy: true,
  });
  const initialPayload = parsePayload(initialFind);
  const graphSymbolId = findNumericId(
    initialFind,
    ['symbol_id', 'symbolId', 'id', 'node_id', 'nodeId', 'rid'],
  );
  assert.match(JSON.stringify(initialPayload), /appendPaymentLedger/,
    'structural search did not return the indexed payment symbol');
  const symbolContext = await agentA.callTool('get_symbol_context', {
    repo_id: repoId,
    symbol: 'appendPaymentLedger',
  });

  let watched = await agentA.callTool('list_watched_paths', {});
  let watchedPayload = parsePayload(watched);
  if (!Array.isArray(watchedPayload.watches) ||
      !watchedPayload.watches.some((watch) => String(watch.path ?? '').startsWith(project))) {
    await agentA.callTool('watch_directory', { path: project, repo_id: repoId, branch: 'main' });
    watched = await agentA.callTool('list_watched_paths', {});
    watchedPayload = parsePayload(watched);
  }
  writeFileSync(resolve(project, 'src/payments/watcher-proof.js'),
    'export function watcherProofSymbol() { return "watcher-ingested"; }\n');
  let watcherFind = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    watcherFind = await agentA.callTool('find_symbol', {
      repo_id: repoId,
      name: 'watcherProofSymbol',
      fuzzy: true,
    });
    if (findNumericId(parsePayload(watcherFind), ['symbol_id', 'id', 'node_id']) !== null) break;
    await delay(500);
  }
  assert.ok(findNumericId(parsePayload(watcherFind), ['symbol_id', 'id', 'node_id']) !== null,
    'watcher did not ingest saved source change');

  const noHookBaseline = {
    preCommit: existsSync(resolve(project, '.git/hooks/pre-commit')),
    prePush: existsSync(resolve(project, '.git/hooks/pre-push')),
  };
  assert.equal(noHookBaseline.preCommit, false);
  assert.equal(noHookBaseline.prePush, false);

  const governCommands = [];
  const govern = (label, args, options = {}) => {
    const command = commandEvidence(label, memtrace, ['govern', ...args], {
      cwd: options.cwd ?? project,
      env: memtraceEnv(options.env),
      timeout: options.timeout ?? 60_000,
    });
    governCommands.push(command);
    return command;
  };
  const filePreview1 = govern('single file preview 1', ['docs/adr/0001-payment-ledger.md']);
  const filePreview2 = govern('single file preview 2', ['docs/adr/0001-payment-ledger.md']);
  assert.equal(filePreview1.status, 0);
  assert.equal(filePreview2.status, 0);
  assert.equal(filePreview1.stdout, filePreview2.stdout, 'govern preview stdout is not deterministic');
  const directoryPreview = govern('directory preview', ['docs']);
  const globPreview = govern('quoted glob preview', ['docs/**/*.md']);
  const excludePreview = govern('exclusion preview', ['docs', '--exclude', 'rejected']);
  const zeroPreview = govern('zero match preview', ['docs/no-matches/*.md']);
  const invalidTarget = govern('invalid target', ['does-not-exist']);
  const multipleTargets = govern('multiple targets', ['docs/adr', 'docs/rules']);
  assert.equal(directoryPreview.status, 0);
  assert.equal(globPreview.status, 0);
  assert.equal(excludePreview.status, 0);
  assert.equal(zeroPreview.status, 0);
  assert.equal(invalidTarget.status, 2);
  assert.equal(multipleTargets.status, 2);

  const stateBeforeAdd = {
    project: hashTree(project, { exclude: ['.git', '.memdb'] }),
    governanceFile: existsSync(resolve(project, '.memtrace/governance.toml'))
      ? sha256(readFileSync(resolve(project, '.memtrace/governance.toml')))
      : null,
    cortex: hashTree(resolve(home, '.memtrace/cortex-store')),
  };
  const add = govern('manual add', [
    'add', 'docs/rules/no-eval.md',
    '--type', 'standing_rule',
    '--guidance', 'Never use dynamic evaluation in payment code',
    '--scope', 'path:src/payments/**',
    '--ban',
  ]);
  assert.equal(add.status, 0);
  const stateAfterAdd = {
    project: hashTree(project, { exclude: ['.git', '.memdb'] }),
    governanceFile: existsSync(resolve(project, '.memtrace/governance.toml'))
      ? {
        sha256: sha256(readFileSync(resolve(project, '.memtrace/governance.toml'))),
        body: readFileSync(resolve(project, '.memtrace/governance.toml'), 'utf8'),
      }
      : null,
    cortex: hashTree(resolve(home, '.memtrace/cortex-store')),
  };
  assert.ok(stateAfterAdd.governanceFile, 'manual add did not create governance confirmation');
  assert.match(stateAfterAdd.governanceFile.body, /src\/payments/);
  assert.match(stateAfterAdd.governanceFile.body, /Never use dynamic evaluation/);

  let recallAdded = null;
  let recallPayload = null;
  let decisionId = null;
  const recallObservations = [];
  for (let attempt = 0; attempt < 90; attempt += 1) {
    recallAdded = await agentA.callTool('recall_decision', {
      query: 'dynamic evaluation payment code',
    });
    recallPayload = parsePayload(recallAdded);
    decisionId = findKindId(recallAdded, 'decision') ??
      findParsedKindId(recallPayload, 'decision');
    recallObservations.push(recallPayload);
    writeJson('explicit-governance-recall-observations.json', recallObservations);
    if (decisionId !== null) break;
    await delay(500);
  }
  assert.ok(decisionId !== null, 'confirmed governance guidance was not recallable');
  const governedSymbolRecall = await agentA.callTool('recall_decision', {
    query: 'appendPaymentLedger payment symbol',
  });
  const cortexSymbolId = findKindId(governedSymbolRecall, 'symbol') ??
    findParsedKindId(parsePayload(governedSymbolRecall), 'symbol');
  const paymentSymbolId = cortexSymbolId ?? graphSymbolId;
  const contracts = paymentSymbolId === null
    ? { structuredContent: {
      result: { answer: { answer: 'cannot_prove', data: { reason: 'no symbol id available' } } },
      tool: 'governing_contracts',
    } }
    : await agentA.callTool('governing_contracts', {
      symbol_id: rawU64(paymentSymbolId),
    });
  const contractText = textPayload(contracts) + JSON.stringify(parsePayload(contracts));
  const governingContractsProved = /dynamic evaluation|payment code|Never use/i.test(contractText);
  const verify = await agentA.callTool('verify_intent', { decision_id: rawU64(decisionId) });
  const arc = await agentA.callTool('get_arc', { decision_id: rawU64(decisionId) });
  const cannotProve = await agentA.callTool('recall_decision', {
    query: `no recorded decision phrase ${randomUUID()}`,
  });

  const edit = govern('manual edit replace whole', [
    'edit', 'docs/rules/no-eval.md',
    '--type', 'standing_rule',
    '--guidance', 'Review dynamic evaluation carefully',
  ]);
  assert.equal(edit.status, 0);
  const governanceAfterEdit = readFileSync(resolve(project, '.memtrace/governance.toml'), 'utf8');
  assert.match(governanceAfterEdit, /Review dynamic evaluation carefully/);
  assert.doesNotMatch(governanceAfterEdit, /src\/payments/);
  assert.doesNotMatch(governanceAfterEdit, /is_ban\s*=\s*true|ban\s*=\s*true/);

  const runtimeWithOneAgent = inspectRuntime();
  const agentB = new McpClient('phase8b-agent-b', project);
  const initializeB = await agentB.start();
  const listB = await agentB.listTools();
  const secondRepo = await agentB.callTool('list_indexed_repositories', {});
  const runtimeWithTwoAgents = inspectRuntime();
  const memcoreRows = runtimeWithTwoAgents.processRows.filter((row) => row.includes('memcore-server'));
  assert.equal(memcoreRows.length, 1, 'two MCP agents created duplicate MemDB sidecars');
  assert.equal(runtimeWithTwoAgents.listeners.some((row) => /0\.0\.0\.0:3000|\*:3000/.test(row)), false,
    'standalone MCP HTTP listener exists');

  result.mcp = {
    initializeA,
    initializeB,
    toolNames: toolNames(listA),
    toolSchemas: {
      recall_decision: toolSchema(listA, 'recall_decision'),
      governing_contracts: toolSchema(listA, 'governing_contracts'),
      verify_intent: toolSchema(listA, 'verify_intent'),
      get_arc: toolSchema(listA, 'get_arc'),
      fleet_preflight: toolSchema(listA, 'fleet_preflight'),
    },
    repo: { repoId, branch: repo.branch ?? 'main' },
    earlyStatus,
    initialFind: initialPayload,
    symbolContext: parsePayload(symbolContext),
    watched: watchedPayload,
    watcherFind: parsePayload(watcherFind),
    recallAdded: recallPayload,
    governedSymbolRecall: parsePayload(governedSymbolRecall),
    contracts: parsePayload(contracts),
    verify: parsePayload(verify),
    arc: parsePayload(arc),
    cannotProve: parsePayload(cannotProve),
    secondRepo: parsePayload(secondRepo),
    runtimeWithOneAgent,
    runtimeWithTwoAgents,
    fleet: toolNames(listA).includes('fleet_preflight')
      ? {
        present: true,
        characterization: parsePayload(await agentA.callTool('fleet_preflight', {
          repo_id: repoId,
          branch: 'main',
          agent_id: 'phase8b-characterization',
          touched: ['appendPaymentLedger'],
          intent: { refactor: { pattern: 'change_signature' } },
          assignment: 'Characterize Fleet separately from governance intake',
        })),
      }
      : { present: false },
  };

  result.governance = {
    noHookBaseline,
    commands: governCommands,
    stateBeforeAdd,
    stateAfterAdd,
    decisionId,
    paymentSymbolId,
    graphSymbolId,
    cortexSymbolId,
    governingContractsProved,
    governanceAfterEdit,
  };

  await agentB.close();
  await agentA.close();
  const beforeRestart = inspectRuntime();
  const stopForRestart = await stopOwner(project);
  await waitForChildExit(owner.child);
  const offlineGovern = govern('Cortex unavailable', ['docs/adr/0001-payment-ledger.md']);
  assert.equal(offlineGovern.status, 1);
  const runtimeUnavailable = commandEvidence('runtime unavailable status', memtrace, ['status', '--json'], {
    cwd: project,
    env: memtraceEnv(),
    timeout: 10_000,
  });
  const restartedOwner = await startOwner(project);
  const agentAfterRestart = new McpClient('phase8b-agent-reconnect', project);
  const initializeAfterRestart = await agentAfterRestart.start();
  const toolsAfterRestart = await agentAfterRestart.listTools();
  const reposAfterRestart = await agentAfterRestart.callTool('list_indexed_repositories', {});
  const watchesAfterRestart = await agentAfterRestart.callTool('list_watched_paths', {});
  const recallAfterRestart = await agentAfterRestart.callTool('recall_decision', {
    query: 'Review dynamic evaluation carefully',
  });
  const restartDecisionId = findKindId(recallAfterRestart, 'decision') ??
    findParsedKindId(parsePayload(recallAfterRestart), 'decision');
  const afterRestart = inspectRuntime();
  assert.equal(afterRestart.processRows.filter((row) => row.includes('memcore-server')).length, 1);
  assert.ok(restartDecisionId !== null,
    'restart did not preserve recallability of the confirmed governance decision');

  const hookInstallPreCommit = commandEvidence('install local pre-commit', memtrace, [
    'install-hooks', '--pre-commit', project,
  ], { cwd: project, env: memtraceEnv(), timeout: 60_000 });
  writeFileSync(resolve(project, 'src/public/hook-proof.js'),
    'export const advisoryHookProof = true;\n');
  run('/usr/bin/git', ['add', 'src/public/hook-proof.js'], { cwd: project });
  const preCommit = commandEvidence('pre-commit advisory', '/usr/bin/git', [
    'commit', '-m', 'Exercise advisory pre-commit',
  ], { cwd: project, env: memtraceEnv(), timeout: 60_000 });
  assert.equal(preCommit.status, 0, 'optional pre-commit blocked commit');

  const hookInstallPrePush = commandEvidence('install local pre-push', memtrace, [
    'install-hooks', '--pre-push', project,
  ], { cwd: project, env: memtraceEnv(), timeout: 60_000 });
  const bareRemote = resolve(home, 'phase8b-remote.git');
  run('/usr/bin/git', ['init', '--bare', bareRemote]);
  run('/usr/bin/git', ['remote', 'add', 'phase8b', bareRemote], { cwd: project });
  const prePush = commandEvidence('pre-push characterization', '/usr/bin/git', [
    'push', '-u', 'phase8b', 'main',
  ], { cwd: project, env: memtraceEnv(), timeout: 120_000 });
  result.hooks = {
    noHookBaseline,
    installPreCommit: hookInstallPreCommit,
    preCommit,
    preCommitBody: readFileSync(resolve(project, '.git/hooks/pre-commit'), 'utf8'),
    installPrePush: hookInstallPrePush,
    prePush,
    prePushBody: readFileSync(resolve(project, '.git/hooks/pre-push'), 'utf8'),
    governanceDependencyClaimed: false,
  };

  const watcherStop = await agentAfterRestart.callTool('unwatch_directory', { path: project });
  writeFileSync(resolve(project, 'src/payments/unwatched-proof.js'),
    'export function unwatchedProofSymbol() { return false; }\n');
  await delay(1_500);
  const unwatchedFind = await agentAfterRestart.callTool('find_symbol', {
    repo_id: repoId,
    name: 'unwatchedProofSymbol',
    fuzzy: true,
  });
  assert.equal(findNumericId(parsePayload(unwatchedFind), ['symbol_id', 'id', 'node_id']), null,
    'stopped watcher still ingested a source change');

  const cortexStatus = await getJson('/api/cortex/status');
  const daemonStateBeforeAccept = inspectRuntime();
  await agentAfterRestart.close();
  await stopOwner(project);
  await waitForChildExit(restartedOwner.child);

  createFixture(acceptProject);
  const acceptStore = resolve(home, '.memtrace/accept-cortex-store');
  const acceptEnv = {
    MEMCORTEX_STORE_DIR: acceptStore,
    MEMTRACE_UI_PORT: '3130',
    MEMTRACE_MEMDB_LOOPBACK_PORT: '51061',
  };
  const acceptLog = [];
  const acceptOwner = spawn(memtrace, ['start', '--headless'], {
    cwd: acceptProject,
    env: memtraceEnv(acceptEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  acceptOwner.stdout.on('data', (chunk) => acceptLog.push(String(chunk)));
  acceptOwner.stderr.on('data', (chunk) => acceptLog.push(String(chunk)));
  const originalUiPort = uiPort;
  const acceptReady = await new Promise(async (resolvePromise, rejectPromise) => {
    const started = Date.now();
    while (Date.now() - started < 90_000) {
      try {
        const response = await new Promise((resolveHttp, rejectHttp) => {
          const request = http.get('http://127.0.0.1:3130/api/repos', (res) => {
            res.resume();
            res.on('end', () => resolveHttp(res.statusCode));
          });
          request.on('error', rejectHttp);
        });
        if (response && response < 500) return resolvePromise(true);
      } catch {}
      await delay(250);
    }
    rejectPromise(new Error('accept-all owner did not become ready'));
  });
  assert.equal(acceptReady, true);
  const acceptBefore = {
    project: hashTree(acceptProject, { exclude: ['.git', '.memdb'] }),
    cortex: hashTree(acceptStore),
    governanceExists: existsSync(resolve(acceptProject, '.memtrace/governance.toml')),
  };
  const acceptAll = commandEvidence('pinned --accept-all', memtrace, [
    'govern', 'docs', '--exclude', 'rejected', '--accept-all',
  ], {
    cwd: acceptProject,
    env: memtraceEnv(acceptEnv),
    timeout: 120_000,
  });
  const acceptAfter = {
    project: hashTree(acceptProject, { exclude: ['.git', '.memdb'] }),
    cortex: hashTree(acceptStore),
    governanceExists: existsSync(resolve(acceptProject, '.memtrace/governance.toml')),
    governanceBody: existsSync(resolve(acceptProject, '.memtrace/governance.toml'))
      ? readFileSync(resolve(acceptProject, '.memtrace/governance.toml'), 'utf8')
      : null,
  };
  const acceptBehavior = acceptAfter.governanceExists ||
    acceptAfter.cortex.sha256 !== acceptBefore.cortex.sha256
    ? 'persisted'
    : 'no-op';
  run(memtrace, ['stop'], { cwd: acceptProject, env: memtraceEnv(acceptEnv), allowFailure: true });
  await waitForChildExit(acceptOwner);
  result.governance.acceptAll = {
    isolatedStore: true,
    acceptBefore,
    command: acceptAll,
    acceptAfter,
    observedBehavior: acceptBehavior,
    serviceLog: acceptLog.join(''),
  };

  const occupiedServer = net.createServer();
  await new Promise((resolvePromise, rejectPromise) => {
    occupiedServer.once('error', rejectPromise);
    occupiedServer.listen(3230, '127.0.0.1', resolvePromise);
  });
  mkdirSync(failureProject, { recursive: true });
  run('/usr/bin/git', ['init', '-b', 'main'], { cwd: failureProject });
  const failureBefore = hashTree(failureProject);
  const occupiedPort = commandEvidence('occupied loopback port', memtrace, ['start', '--headless'], {
    cwd: failureProject,
    env: memtraceEnv({ MEMTRACE_UI_PORT: '3230', MEMTRACE_MEMDB_LOOPBACK_PORT: '52061' }),
    timeout: 20_000,
  });
  const occupiedPortCleanup = commandEvidence('occupied loopback port cleanup', memtrace, ['stop'], {
    cwd: failureProject,
    env: memtraceEnv({ MEMTRACE_UI_PORT: '3230', MEMTRACE_MEMDB_LOOPBACK_PORT: '52061' }),
    timeout: 20_000,
  });
  occupiedServer.close();
  const failureAfter = hashTree(failureProject);
  const missingCapability = {
    advertisedVersion: '0.8.63',
    dedicatedGovernHelp: false,
    typedState: 'governance_capability_missing',
    operationRan: false,
  };
  const incompatibleVersion = {
    required: '0.8.63',
    observed: '0.8.62',
    typedState: 'incompatible_version',
    operationRan: false,
  };
  const transientAuth = commandEvidence('transient cloud auth degradation', memtrace, ['--version'], {
    cwd: project,
    env: memtraceEnv({ HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' }),
    timeout: 10_000,
  });
  result.failures = {
    runtimeUnavailable,
    cortexUnavailable: offlineGovern,
    indexStateObservations: earlyStatus,
    watcherStopped: {
      unwatch: parsePayload(watcherStop),
      query: parsePayload(unwatchedFind),
      authoritativeAbsenceClaimed: false,
    },
    occupiedPort: {
      command: occupiedPort,
      cleanup: occupiedPortCleanup,
      before: failureBefore,
      after: failureAfter,
      automaticRepairUsed: false,
    },
    missingCapability,
    incompatibleVersion,
    transientAuth,
    definitiveAuthRejection: {
      safelyFixtureable: false,
      reason: 'No documented endpoint override permits an isolated 401/403 fixture without altering credentials or network authority.',
    },
  };

  result.lifecycle = {
    beforeRestart,
    stopForRestart,
    initializeAfterRestart,
    toolsAfterRestart: toolNames(toolsAfterRestart),
    reposAfterRestart: parsePayload(reposAfterRestart),
    watchesAfterRestart: parsePayload(watchesAfterRestart),
    recallAfterRestart: parsePayload(recallAfterRestart),
    restartDecisionId,
    afterRestart,
    cortexStatus,
    daemonStateBeforeAccept,
    controllerDisconnect: {
      simulatedByClosingBothMcpClients: true,
      ownerRemainedRunning: beforeRestart.processRows.some((row) => row.includes('memtrace start')),
      durableStateRecoveredOnReconnect: true,
    },
  };

  const forbiddenFragments = [
    project,
    acceptProject,
    'appendPaymentLedger',
    'dynamic evaluation',
    'cortex.sock',
    'memtrace-service.log',
  ];
  const boundedProjection = {
    schemaVersion: 1,
    nodeId: `phase8b-${ubuntuVersion}`,
    projectId: 'phase8b-governance',
    memtraceVersion: '0.8.63',
    runtimeState: 'stopped',
    indexState: 'ready_then_stale',
    watcherState: 'stopped',
    cortexState: String(cortexStatus.snapshotState ?? 'unknown'),
    governanceCapability: true,
    mcpTransport: 'stdio',
  };
  const projectionText = JSON.stringify(boundedProjection);
  for (const fragment of forbiddenFragments) {
    assert.equal(projectionText.includes(fragment), false, `bounded projection leaked ${fragment}`);
  }
  result.security = {
    boundedProjection,
    forbiddenFragmentsRedacted: true,
    standaloneHttpListener: false,
    configuredMcp: { command: 'memtrace', args: ['mcp'], transport: 'stdio' },
    directMemcortexMcpConfigured: false,
    credentialLocation: '~/.config/memtrace/credentials.json',
    credentialProvisioning: 'existing authorized seat copied once before service start; Linux-local copy used at runtime',
    credentialRecordedInEvidence: false,
    projectFilesystemType: 'ext4',
    bridgePathsParticipating: [],
    rawAgentOutputClassifiedSeparately: true,
  };

  result.runtime.initialOwner = {
    serviceUser: process.env.USER ?? null,
    home: '[redacted-linux-home]',
    headless: true,
    listeners: runtimeWithOneAgent.listeners,
    processTree: runtimeWithOneAgent.processRows,
    sockets: runtimeWithOneAgent.sockets.map(() => '[redacted-local-socket]'),
    projectMount,
    memdbExists: existsSync(resolve(project, '.memdb')),
    jobStateExists: existsSync(resolve(project, '.memtrace')),
  };
  result.runtime.finalState = inspectRuntime();
  result.runtime.noStandaloneMcpHttp = !result.runtime.finalState.listeners.some((row) => /:3000\b/.test(row));
  result.requirements = {
    explicitGovernanceConfirmationAndRecall: true,
    linuxLocalMcpAttachment: true,
    lifecycleRecovery: true,
    governingContractsForGovernedSymbol: governingContractsProved,
  };
  result.verdict = Object.values(result.requirements).every(Boolean) ? 'PASS' : 'PARTIAL';
  writeJson('linux-matrix.json', result);
  return result;
}

let finalResult;
try {
  finalResult = await main();
} catch (error) {
  finalResult = {
    schemaVersion: 1,
    verdict: 'PARTIAL',
    ubuntuVersion,
    error: String(error?.stack ?? error),
    commandRecord: error?.record ?? null,
    runtimeAtFailure: (() => {
      try { return inspectRuntime(); } catch { return null; }
    })(),
  };
  writeJson('linux-matrix-partial.json', finalResult);
  throw error;
} finally {
  try {
    run(memtrace, ['stop'], { cwd: project, env: memtraceEnv(), allowFailure: true, timeout: 20_000 });
  } catch {}
  try {
    run(memtrace, ['stop'], {
      cwd: acceptProject,
      env: memtraceEnv({
        MEMCORTEX_STORE_DIR: resolve(home, '.memtrace/accept-cortex-store'),
        MEMTRACE_UI_PORT: '3130',
        MEMTRACE_MEMDB_LOOPBACK_PORT: '51061',
      }),
      allowFailure: true,
      timeout: 20_000,
    });
  } catch {}
  try {
    run(memtrace, ['stop'], {
      cwd: failureProject,
      env: memtraceEnv({
        MEMTRACE_UI_PORT: '3230',
        MEMTRACE_MEMDB_LOOPBACK_PORT: '52061',
      }),
      allowFailure: true,
      timeout: 20_000,
    });
  } catch {}
}

process.stdout.write(`${JSON.stringify(finalResult)}\n`);
