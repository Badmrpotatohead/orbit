import { parse } from 'acorn';
import { spawn } from '../src/managed-child-process.js';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const securityTestDirectory = join(repoRoot, 'tests');
const securityTestPattern = /^security.*\.test\.mjs$/;
const uiTestName = 'security-mode.test.mjs';
const eventDirectory = join(repoRoot, '.orbit', 'tmp');
const eventPrefix = join(eventDirectory, `security-test-events-${process.pid}`);
const ledgerReporter = pathToFileURL(join(repoRoot, 'scripts', 'test-result-ledger-reporter.mjs')).href;

async function discoverTests() {
  const files = (await readdir(securityTestDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && securityTestPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  if (!files.length) throw new Error('Security test runner found no security*.test.mjs files.');
  if (!files.includes(uiTestName)) throw new Error(`Security test runner could not find ${uiTestName}.`);
  return files;
}

function skipCount(output) {
  const matches = [...String(output).matchAll(/^\s*(?:#|ℹ)\s+skipped\s+(\d+)\s*$/gim)];
  return matches.reduce((total, match) => total + Number(match[1]), 0);
}

function testCallName(node) {
  if (node?.type === 'Identifier' && ['test', 'it'].includes(node.name)) return node.name;
  if (node?.type !== 'MemberExpression' || node.computed || node.object?.type !== 'Identifier' || node.object.name !== 'test') return null;
  return ['skip', 'todo', 'only'].includes(node.property?.name) ? `test.${node.property.name}` : null;
}

function declaredTests(file) {
  const source = readFileSync(join(repoRoot, 'tests', file), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const names = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' && testCallName(node.callee)) {
      const first = node.arguments?.[0];
      if (!first || first.type !== 'Literal' || typeof first.value !== 'string') throw new Error(`${file} has a test declaration without a static name.`);
      names.push(first.value);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) for (const child of value) visit(child);
      else if (value && typeof value === 'object' && typeof value.type === 'string') visit(value);
    }
  };
  visit(ast);
  if (!names.length) throw new Error(`${file} has no statically declared tests.`);
  return names;
}

function normalizeEventFile(value) {
  const raw = String(value || '');
  if (!raw) return '';
  try { return normalize(raw.startsWith('file:') ? fileURLToPath(raw) : raw); } catch { return normalize(raw); }
}

async function readEvents(logPath) {
  try {
    const text = await readFile(logPath, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error(`Could not read test event ledger: ${error.message}`);
  }
}

function validateLedger(label, files, events) {
  const expected = new Map();
  for (const file of files) for (const name of declaredTests(file)) {
    const key = `${normalize(join(repoRoot, 'tests', file))}\u0000${name}`;
    expected.set(key, (expected.get(key) || 0) + 1);
  }
  const observed = new Map(); const orphaned = [];
  for (const event of events) {
    if (!['pass', 'fail'].includes(event.status)) continue;
    const eventFile = normalizeEventFile(event.file);
    const file = files.find((candidate) => eventFile === normalize(join(repoRoot, 'tests', candidate)) || eventFile.endsWith(`/${candidate}`));
    if (!file || typeof event.name !== 'string') { orphaned.push(`${event.file || '<unknown>'} — ${event.name || '<unknown>'}`); continue; }
    const key = `${normalize(join(repoRoot, 'tests', file))}\u0000${event.name}`;
    observed.set(key, (observed.get(key) || 0) + 1);
    if (!expected.has(key)) orphaned.push(`${file} — ${event.name}`);
  }
  const missing = [];
  for (const [key, count] of expected) if ((observed.get(key) || 0) !== count) {
    const [file, name] = key.split('\u0000');
    missing.push(`${relative(repoRoot, file)} — ${name} (expected ${count}, observed ${observed.get(key) || 0})`);
  }
  if (missing.length || orphaned.length) {
    const details = [
      missing.length ? `missing ${missing.length}: ${missing.slice(0, 12).join('; ')}` : '',
      orphaned.length ? `orphaned ${orphaned.length}: ${orphaned.slice(0, 12).join('; ')}` : '',
    ].filter(Boolean).join(' | ');
    return `${label} event ledger is incomplete (${details}).`;
  }
  return null;
}

function run(label, command, args, eventLog) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ORBIT_TEST_EVENT_LOG: eventLog },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: process.platform === 'win32',
    });
    let output = '';
    const forward = (chunk) => {
      output += chunk.toString();
      process.stdout.write(chunk);
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    child.once('error', (error) => resolve({ label, code: null, signal: null, output, error }));
    child.once('close', (code, signal) => resolve({ label, code, signal, output }));
  });
}

const tests = await discoverTests();
const backendTests = tests.filter((file) => file !== uiTestName).map((file) => join('tests', file));
const uiTest = join('tests', uiTestName);

console.log(`[security tests] discovered ${tests.length} suite(s): ${tests.join(', ')}`);
console.log('[security tests] backend/database suites: existing Electron harness');
await mkdir(eventDirectory, { recursive: true });
const backendLog = `${eventPrefix}-backend.jsonl`;
const uiLog = `${eventPrefix}-ui.jsonl`;
await rm(backendLog, { force: true });
await rm(uiLog, { force: true });
const backend = await run('backend', process.execPath, [
  'scripts/run-electron-node-test.mjs', '--test-timeout=120000', ...backendTests,
], backendLog);
console.log('[security tests] UI suite: host Node for JSDOM compatibility');
const ui = await run('ui', process.execPath, [
  '--test', '--test-timeout=120000', '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${ledgerReporter}`, '--test-reporter-destination=stdout', uiTest,
], uiLog);

const ledgerFailures = [
  validateLedger('backend', tests.filter((file) => file !== uiTestName), await readEvents(backendLog)),
  validateLedger('ui', [uiTestName], await readEvents(uiLog)),
].filter(Boolean);
const failures = [backend, ui].filter((result) => result.error || result.code !== 0 || result.signal || skipCount(result.output) > 0);
for (const result of [backend, ui]) {
  const skips = skipCount(result.output);
  if (skips) console.error(`[security tests] ${result.label} reported ${skips} skipped test(s); skips are not permitted.`);
  if (result.error) console.error(`[security tests] ${result.label} could not start: ${result.error.message}`);
  else if (result.code !== 0 || result.signal) console.error(`[security tests] ${result.label} failed with ${result.code ?? result.signal ?? 'unknown'}.`);
}
for (const failure of ledgerFailures) { console.error(`[security tests] ${failure}`); failures.push({ label: 'ledger' }); }
await rm(backendLog, { force: true });
await rm(uiLog, { force: true });
if (failures.length) process.exit(1);
console.log(`[security tests] PASS ${tests.length} suite(s), no skips`);
