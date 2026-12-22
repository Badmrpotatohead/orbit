#!/usr/bin/env node
// Enforce src/git-executor.js as the only main-thread transport for git.
//
// The allowlist is intentionally a commented debt ledger, not a blanket file
// exemption. Every surviving entry is a COLD path with a one-line reason and
// must also appear in context/audits/git-spawn-inventory.md.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import * as espree from 'espree';

const ROOT = path.resolve(process.cwd());
const SRC_ROOT = path.join(ROOT, 'src');
const ALLOWLIST_PATH = path.join(ROOT, 'scripts', 'direct-git-spawn-allowlist.txt');
const INVENTORY_PATH = path.join(ROOT, 'context', 'audits', 'git-spawn-inventory.md');
const BASELINE_PATH = path.join(ROOT, 'scripts', 'git-spawn-baseline.json');
const EXEMPT_FILES = new Set(['src/git-executor.js', 'src/git-executor-worker.js']);
const DIRECT_APIS = new Set(['execFileSync', 'execSync', 'spawnSync', 'spawn', 'execFile']);

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

function relPath(file) {
  return path.relative(ROOT, file).replaceAll(path.sep, '/');
}

function isExactGitLiteral(node) {
  if (node?.type === 'Literal') return /^(?:git|git\.exe)$/i.test(String(node.value || '').trim());
  return node?.type === 'TemplateLiteral'
    && node.expressions.length === 0
    && /^(?:git|git\.exe)$/i.test(node.quasis[0]?.value?.cooked?.trim() || '');
}

function isGitShellCommand(node) {
  let command = null;
  if (node?.type === 'Literal') command = String(node.value || '');
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    command = node.quasis[0]?.value?.cooked || '';
  }
  return command != null && /^\s*(?:"git(?:\.exe)?"|git(?:\.exe)?)(?:\s|$)/i.test(command);
}

function directApiName(callee) {
  if (callee?.type === 'Identifier' && DIRECT_APIS.has(callee.name)) return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed
      && callee.property?.type === 'Identifier' && DIRECT_APIS.has(callee.property.name)) {
    return callee.property.name;
  }
  return null;
}

function visit(node, callback, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  callback(node, ancestors);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
    if (Array.isArray(value)) value.forEach(child => visit(child, callback, [...ancestors, node]));
    else if (value && typeof value === 'object') visit(value, callback, [...ancestors, node]);
  }
}

function enclosingName(ancestors) {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (node.type === 'FunctionDeclaration' && node.id?.name) return node.id.name;
    if ((node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')) {
      const parent = ancestors[index - 1];
      if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') return parent.id.name;
      if (parent?.type === 'Property' && !parent.computed) return parent.key?.name || parent.key?.value || '<callback>';
      if (parent?.type === 'MethodDefinition') return parent.key?.name || '<method>';
      return '<callback>';
    }
  }
  return '<module>';
}

function scanFile(file) {
  const relative = relPath(file);
  if (EXEMPT_FILES.has(relative)) return [];
  const source = fs.readFileSync(file, 'utf8');
  const ast = espree.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    loc: true,
    allowHashBang: true,
  });
  const hits = [];
  visit(ast, (node, ancestors) => {
    if (node.type !== 'CallExpression') return;
    const mechanism = directApiName(node.callee);
    if (!mechanism) return;
    const direct = mechanism === 'execSync'
      ? isGitShellCommand(node.arguments[0])
      : isExactGitLiteral(node.arguments[0]);
    if (!direct) return;
    hits.push({
      file: relative,
      line: node.loc.start.line,
      mechanism,
      context: enclosingName(ancestors),
      key: `${relative}:${node.loc.start.line}:${mechanism}`,
    });
  });
  return hits;
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST_PATH)) return { entries: new Map(), errors: ['allowlist file is missing'] };
  const entries = new Map();
  const errors = [];
  let reason = null;
  for (const [index, raw] of fs.readFileSync(ALLOWLIST_PATH, 'utf8').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const match = line.match(/^#\s*COLD:\s*(\S.*)$/);
      reason = match?.[1] || null;
      continue;
    }
    if (!reason) {
      errors.push(`line ${index + 1}: every entry needs an immediately preceding \"# COLD: reason\" comment`);
      continue;
    }
    if (entries.has(line)) errors.push(`line ${index + 1}: duplicate entry ${line}`);
    entries.set(line, reason);
    reason = null;
  }
  return { entries, errors };
}

const hits = walk(SRC_ROOT).flatMap(scanFile).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
if (process.argv.includes('--inventory-json')) {
  console.log(JSON.stringify(hits, null, 2));
  process.exit(0);
}
const { entries: allowlist, errors } = loadAllowlist();
const hitKeys = new Set(hits.map(hit => hit.key));
const inventory = fs.existsSync(INVENTORY_PATH) ? fs.readFileSync(INVENTORY_PATH, 'utf8') : '';

for (const key of allowlist.keys()) {
  if (!hitKeys.has(key)) errors.push(`stale allowlist entry: ${key}`);
  const [file, line, mechanism] = key.match(/^(.*):(\d+):([^:]+)$/)?.slice(1) || [];
  const inventoryRow = `| \`${file}\` | ${line} | ${mechanism} | COLD |`;
  if (!inventory.includes(inventoryRow)) errors.push(`inventory is missing allowlisted site: ${key}`);
}

const violations = hits.filter(hit => !allowlist.has(hit.key));

// The COLD allowlist asserts "this site is fine forever", and every entry costs an
// inventory row and a line-number key that rots the moment anything above it moves.
// That is the right instrument for a handful of reviewed exceptions and the wrong one
// for 92 unmigrated sites, so those are tracked as COUNTS instead — the same shape
// lint-report.mjs uses for the ESLint scope rules, and for the same reason: it lets
// the gate land before the migration finishes.
//
// git-executor is worker-based and fully async, while 87 of these are spawnSync /
// execFileSync. Migrating them is a control-flow change through queue.js and
// sandbox-lifecycle.js, not a mechanical substitution — so it lands incrementally.
// Until then the rule is a one-way ratchet: the count per file may fall, never rise,
// and a site in a file with no budget fails immediately.
const counts = {};
for (const hit of violations) {
  (counts[hit.file] ??= {});
  counts[hit.file][hit.mechanism] = (counts[hit.file][hit.mechanism] ?? 0) + 1;
}
const total = violations.length;

const payload = {
  _readme:
    'Known-debt counts for direct git spawns still awaiting migration to src/git-executor.js. '
    + 'Counts only, keyed by file and mechanism, because line numbers rot on every edit above a '
    + 'call site. The gate fails when a count RISES or a new file appears; it never fails on a '
    + 'count that falls. Regenerate with `npm run lint:no-direct-git-spawn -- --write` only when '
    + 'the number is deliberately moving DOWN.',
  counts,
  total,
};
const serialized = `${JSON.stringify(payload, null, 2)}\n`;

if (process.argv.includes('--write')) {
  fs.writeFileSync(BASELINE_PATH, serialized);
  console.log(`Wrote ${path.relative(ROOT, BASELINE_PATH)} — ${total} known-debt site(s).`);
  process.exit(0);
}

const baseline = fs.existsSync(BASELINE_PATH)
  ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')).counts ?? {}
  : {};

const regressions = [];
let budgeted = 0;
let improved = 0;
for (const file of new Set([...Object.keys(counts), ...Object.keys(baseline)])) {
  const mechanisms = new Set([...Object.keys(counts[file] ?? {}), ...Object.keys(baseline[file] ?? {})]);
  for (const mechanism of mechanisms) {
    const now = counts[file]?.[mechanism] ?? 0;
    const allowed = baseline[file]?.[mechanism] ?? 0;
    if (now > allowed) regressions.push({ file, mechanism, now, allowed });
    else if (now < allowed) improved += allowed - now;
    budgeted += Math.min(now, allowed);
  }
}

for (const error of errors) console.error(`allowlist error: ${error}`);

if (regressions.length || errors.length) {
  for (const regression of regressions) {
    console.error(`NEW direct git spawn: ${regression.file} now has ${regression.now} ${regression.mechanism} call(s), baseline allows ${regression.allowed}`);
    for (const hit of violations.filter(h => h.file === regression.file && h.mechanism === regression.mechanism)) {
      console.error(`    ${hit.key}`);
    }
  }
  if (regressions.length) {
    console.error('');
    console.error('Route git through src/git-executor.js instead. If this genuinely cannot be async,');
    console.error('add a reviewed COLD allowlist entry with an inventory row — do not raise the baseline.');
  }
  console.error(`Found ${regressions.length} new direct git spawn site(s) and ${errors.length} ledger error(s).`);
  process.exit(1);
}

if (improved > 0) {
  console.log(`[no-direct-git-spawn] ${improved} site(s) migrated since the baseline — rerun with --write to bank it.`);
}
console.log(`[no-direct-git-spawn] OK — no new direct git spawns (${budgeted} known-debt site(s) still pending migration).`);
