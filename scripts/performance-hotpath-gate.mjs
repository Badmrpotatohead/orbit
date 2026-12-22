#!/usr/bin/env node
// Static performance guard for HTTP handlers, timer/poll callbacks, and startup.
// See docs/performance-hotpath-gate.md for the deliberately narrow signals and
// the analysis blind spots. This script never imports or starts Orbit.

import { spawn, spawnSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'espree';
import { KEYS } from 'eslint-visitor-keys';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';
import { changedFilesInRange, listPushedRanges, rangeBaseCommits, readCommitSources } from './git-push-source.mjs';

const REPO_ROOT = process.env.ORBIT_PERFORMANCE_REPO_ROOT
  ? path.resolve(process.env.ORBIT_PERFORMANCE_REPO_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all', 'use']);
const READ_ROUTE_METHODS = new Set(['get', 'head', 'options']);
const TIMER_NAMES = new Set(['setInterval', 'setTimeout', 'setImmediate', 'queueMicrotask']);
const COLLECTION_METHODS = new Set(['map', 'flatMap', 'forEach', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex']);
const SUBPROCESS_NAMES = new Set([
  'spawnSync', 'execSync', 'execFile', 'execFileSync', 'fork',
  // Worker-backed git execution is a subprocess boundary even though its
  // native spawn lives behind the worker module.
  'runGitInWorker',
]);
const DIRECT_GIT_SUBPROCESS_NAMES = new Set(['execSync', 'spawnSync', 'execFileSync', 'exec', 'spawn', 'fork']);
const COMPLETION_LOG_READ_NAMES = new Set(['readFile', 'readFileSync', 'readdir', 'readdirSync', 'createReadStream']);
const ALLOWLIST_KINDS = new Set(['pre_existing', 'migration_temporary', 'approved_permanent_exception']);
const SYNC_FS_NAMES = new Set([
  'appendFileSync', 'copyFileSync', 'cpSync', 'readFileSync', 'readdirSync',
  'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'writeFileSync',
]);
const WRITE_FS_NAMES = new Set([
  'appendFileSync', 'chmodSync', 'chownSync', 'copyFileSync', 'cpSync',
  'mkdirSync', 'renameSync', 'rmSync', 'rmdirSync', 'truncateSync',
  'unlinkSync', 'writeFileSync',
]);
const EXPENSIVE_CRYPTO_NAMES = new Set(['scryptSync', 'pbkdf2Sync', 'generateKeyPairSync']);
const LOOP_NAME_RE = /(?:project|ref|row)/i;
const READ_FUNCTION_RE = /^(?:_?get|_?read|_?list|_?load|_?peek|_?find|_?fetch|_?resolve)/i;
const WRITE_FUNCTION_RE = /^(?:_?save|_?persist[A-Z_]|_?(?:write|append)File|_?update(?:Record|Row|State)|_?delete(?:Record|Row)|_?insert(?:Record|Row)|_?setSecret)[A-Z_]?/;

function normalizeFile(file) {
  return path.relative(REPO_ROOT, path.resolve(REPO_ROOT, file)).replace(/\\/g, '/');
}

function childNodes(node) {
  return (KEYS[node?.type] || []).flatMap((key) => {
    const value = node[key];
    return Array.isArray(value) ? value.filter(Boolean) : value ? [value] : [];
  });
}

function isFunction(node) {
  return node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression');
}

function propertyName(node) {
  if (!node) return null;
  if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  return null;
}

function calleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'ChainExpression') return calleeName(callee.expression);
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') return propertyName(callee.property);
  return null;
}

function objectName(callee) {
  if (callee?.type === 'ChainExpression') return objectName(callee.expression);
  if (callee?.type !== 'MemberExpression') return null;
  if (callee.object?.type === 'Identifier') return callee.object.name;
  return null;
}

function staticText(node, source) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map((part) => part.value.cooked ?? part.value.raw).join(' ');
  if (node.range) return source.slice(node.range[0], node.range[1]);
  return null;
}

function literalString(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function dispatchGuard(ancestors) {
  for (const ancestor of [...ancestors].reverse()) {
    if (ancestor.type !== 'IfStatement' || ancestor.test?.type !== 'BinaryExpression' || !['===', '=='].includes(ancestor.test.operator)) continue;
    const { left, right } = ancestor.test;
    if (left?.type === 'Identifier' && literalString(right) !== null) return { parameter: left.name, value: literalString(right) };
    if (right?.type === 'Identifier' && literalString(left) !== null) return { parameter: right.name, value: literalString(left) };
  }
  return null;
}

function dispatchGuardMatches(guard, bindings) {
  return !guard || !Object.hasOwn(bindings, guard.parameter) || bindings[guard.parameter] === guard.value;
}

function isGitCommand(name, args, source) {
  const command = String(staticText(args[0], source) || '').trim();
  if (name === 'exec' || name === 'execSync') return /^git(?:\s|$)/i.test(command);
  return /^git(?:\.exe)?$/i.test(command);
}

function isCompletionLogPath(args, source) {
  return args.some((argument) => /\bcompletion[_-]?log(?:\.[\w-]+)?\.md\b/i.test(staticText(argument, source) || ''));
}

function stableHash(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function functionName(node, parent, source) {
  if (node.id?.name) return node.id.name;
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') return parent.id.name;
  if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && propertyName(parent.key)) return propertyName(parent.key);
  if (parent?.type === 'AssignmentExpression') return calleeName(parent.left) || '<assigned>';
  const body = node.range ? source.slice(node.range[0], node.range[1]).replace(/\s+/g, ' ') : `${node.loc.start.line}`;
  return `<callback:${stableHash(body)}>`;
}

function isProportionalLoop(node, source, proportionalCollections = new Set()) {
  let expression = null;
  if (node.type === 'ForOfStatement' || node.type === 'ForInStatement') expression = node.right;
  else if (node.type === 'ForStatement') expression = node.test || node.update || node.init;
  else if (node.type === 'WhileStatement' || node.type === 'DoWhileStatement') expression = node.test;
  const text = expression?.range ? source.slice(expression.range[0], expression.range[1]) : '';
  return LOOP_NAME_RE.test(text) || [...proportionalCollections].some((name) => new RegExp(`\\b${name}\\b`).test(text));
}

function isThrottleGuard(ancestors, source) {
  return ancestors.some((node) => {
    if (node.type !== 'IfStatement' || !node.test?.range) return false;
    const text = source.slice(node.test.range[0], node.test.range[1]);
    return /(?:last(?:Autonomy|Sweep|Poll|Run|Refresh)\w*At|throttl|(?:min|minimum).*interval|cadence|process\.env\.)/i.test(text);
  });
}

function isOneShotGuard(ancestors, source) {
  return ancestors.some((node) => {
    if (node.type !== 'IfStatement' || !node.test?.range) return false;
    const text = source.slice(node.test.range[0], node.test.range[1]);
    return /(?:\.changed\b|migrat|initializ|missing|needs?(?:Write|Persist|Save)|existsSync)/i.test(text);
  });
}

function routeLabel(call, method, source) {
  const route = staticText(call.arguments[0], source);
  return `route:${method.toUpperCase()}:${route && route.length < 120 ? route : '<dynamic>'}`;
}

function resolveImport(fromFile, specifier, availableFiles = null) {
  if (!specifier?.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, path.posix.join(base, 'index.js')]) {
    if (availableFiles ? availableFiles.has(candidate) : existsSync(path.join(REPO_ROOT, candidate))) return candidate;
  }
  return null;
}

export function collectSourceFiles(root = REPO_ROOT) {
  const files = [];
  for (const top of ['src', 'electron']) {
    const start = path.join(root, top);
    if (!existsSync(start)) continue;
    const stack = [start];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of readdirSync(current)) {
        const absolute = path.join(current, entry);
        const relative = path.relative(root, absolute).replace(/\\/g, '/');
        const stat = statSync(absolute);
        if (stat.isDirectory()) {
          if (entry !== 'node_modules' && !entry.startsWith('.')) stack.push(absolute);
        } else if (/\.(?:js|mjs)$/i.test(entry)) files.push(relative);
      }
    }
  }
  return files.sort();
}

function stagedSourceFiles() {
  const result = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  if (result.status !== 0) throw new Error((result.stderr || '').trim() || `git exited ${result.status}`);
  return String(result.stdout || '').split(/\r?\n/).map((file) => file.trim()).filter((file) => /^(?:src|electron)\/.*\.(?:js|mjs)$/i.test(file));
}

function parseFiles(files, { sourceByFile = null } = {}) {
  const units = [];
  const parseErrors = [];
  for (const input of files) {
    const file = normalizeFile(input);
    let source;
    if (sourceByFile) {
      if (!sourceByFile.has(file)) continue;
      source = sourceByFile.get(file);
    } else {
      const absolute = path.join(REPO_ROOT, file);
      if (!existsSync(absolute)) continue;
      source = readFileSync(absolute, 'utf8');
    }
    let ast;
    try {
      ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', loc: true, range: true, allowHashBang: true });
    } catch (error) {
      parseErrors.push({
        file,
        line: error.lineNumber || '?',
        column: error.column || '?',
        message: error.message,
      });
      continue;
    }
    units.push({ file, source, ast, imports: new Map(), records: [], nodeToRecord: new Map() });
  }
  return { units, parseErrors };
}

function registerFunctions(unit, availableFiles = null) {
  const program = {
    id: `${unit.file}::<module>`, file: unit.file, name: '<module>', node: unit.ast,
    line: 1, unit, calls: [], callSites: [], sinks: [], roots: [],
    cached: false, parameters: [],
  };
  unit.records.push(program);
  unit.nodeToRecord.set(unit.ast, program);

  const visit = (node, parent, owner) => {
    let nextOwner = owner;
    if (isFunction(node)) {
      const name = functionName(node, parent, unit.source);
      const record = {
        id: `${unit.file}:${node.loc.start.line}:${name}`, file: unit.file, name, node,
        line: node.loc.start.line, unit, calls: [], callSites: [], sinks: [], roots: [], cached: false,
        parameters: node.params.filter((parameter) => parameter.type === 'Identifier').map((parameter) => parameter.name),
      };
      unit.records.push(record);
      unit.nodeToRecord.set(node, record);
      nextOwner = record;
    }
    for (const child of childNodes(node)) visit(child, node, nextOwner);
  };
  for (const child of childNodes(unit.ast)) visit(child, unit.ast, program);

  for (const statement of unit.ast.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const targetFile = resolveImport(unit.file, statement.source.value, availableFiles);
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportSpecifier') unit.imports.set(specifier.local.name, { file: targetFile, name: specifier.imported.name });
      else if (specifier.type === 'ImportDefaultSpecifier') unit.imports.set(specifier.local.name, { file: targetFile, name: 'default' });
    }
  }
}

function functionSource(record) {
  return record.node.range ? record.unit.source.slice(record.node.range[0], record.node.range[1]) : '';
}

function analyzeRecord(record) {
  const { unit } = record;
  const source = unit.source;
  const startNode = record.node.type === 'Program' ? record.node : record.node.body;
  const functionText = functionSource(record);
  record.cached = /\.get\s*\(/.test(functionText) && /\breturn\b/.test(functionText) && /\.set\s*\(/.test(functionText);
  const proportionalCollections = new Set();
  const collectionDeclaration = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*(?:project|ref|row)[^;\n]*)/gi;
  for (const match of functionText.matchAll(collectionDeclaration)) proportionalCollections.add(match[1]);

  const visit = (node, ancestors = [], proportional = false) => {
    if (isFunction(node) && unit.nodeToRecord.get(node) !== record) return;
    const nextAncestors = [...ancestors, node];
    const looped = proportional || isProportionalLoop(node, source, proportionalCollections);
    if (node.type === 'CallExpression') {
      const name = calleeName(node.callee);
      const edgeMetadata = {
        literalArguments: node.arguments.map(literalString),
        argumentNames: node.arguments.map((argument) => argument.type === 'Identifier' ? argument.name : null),
        dispatchGuard: dispatchGuard(ancestors),
      };
      record.callSites.push({
        name,
        line: node.loc.start.line,
        arguments: node.arguments.map((argument) => staticText(argument, source)),
      });
      const method = name?.toLowerCase();
      const routeObject = objectName(node.callee);
      const routeShape = routeObject && /(?:app|router|routes|server)$/i.test(routeObject)
        && (node.arguments[0]?.type === 'Literal' || node.arguments[0]?.type === 'TemplateLiteral' || node.arguments[0]?.type === 'RegExpLiteral');
      const nestedArgs = node.arguments.filter(isFunction);
      const collectionSource = node.callee?.type === 'MemberExpression' && node.callee.object?.range
        ? source.slice(node.callee.object.range[0], node.callee.object.range[1]) : '';
      const collectionLoop = COLLECTION_METHODS.has(method)
        && (LOOP_NAME_RE.test(collectionSource) || [...proportionalCollections].some((item) => new RegExp(`\\b${item}\\b`).test(collectionSource)));
      if (!(ROUTE_METHODS.has(method) && routeShape) && !TIMER_NAMES.has(name)) {
        for (const callback of nestedArgs) {
          const target = unit.nodeToRecord.get(callback);
          if (target) record.calls.push({ targetRecord: target, name: target.name, line: node.loc.start.line, multiplied: looped || collectionLoop, throttled: isThrottleGuard(ancestors, source), ...edgeMetadata });
        }
      }

      if (ROUTE_METHODS.has(method) && routeShape && node.arguments.length >= 2) {
        for (const arg of node.arguments.slice(1)) {
          const target = isFunction(arg) ? unit.nodeToRecord.get(arg) : null;
          const refName = arg.type === 'Identifier' ? arg.name : null;
          if (target) target.roots.push({ kind: 'request', label: routeLabel(node, method, source), read: READ_ROUTE_METHODS.has(method) });
          else if (refName) record.calls.push({ root: { kind: 'request', label: routeLabel(node, method, source), read: READ_ROUTE_METHODS.has(method) }, name: refName, line: node.loc.start.line, multiplied: false, throttled: false, ...edgeMetadata });
        }
      }
      if (TIMER_NAMES.has(name) && node.arguments[0]) {
        const arg = node.arguments[0];
        const target = isFunction(arg) ? unit.nodeToRecord.get(arg) : null;
        const callbackText = arg.range ? source.slice(arg.range[0], arg.range[1]) : '';
        const recurring = name === 'setInterval' || /poll/i.test(callbackText) || /poll/i.test(record.name);
        if (recurring) {
          const root = { kind: 'poll', label: `timer:${name}@${unit.file}:${node.loc.start.line}`, read: false };
          if (target) target.roots.push(root);
          else if (arg.type === 'Identifier') record.calls.push({ root, name: arg.name, line: node.loc.start.line, multiplied: false, throttled: false, ...edgeMetadata });
        }
      }
      if (method === 'listen') record.roots.push({ kind: 'startup', label: `startup:listen@${unit.file}:${node.loc.start.line}`, read: false });

      const directFunctionArg = node.callee?.type === 'FunctionExpression' || node.callee?.type === 'ArrowFunctionExpression';
      if (directFunctionArg) {
        const target = unit.nodeToRecord.get(node.callee);
        if (target) record.calls.push({ targetRecord: target, name: target.name, line: node.loc.start.line, multiplied: looped, throttled: isThrottleGuard(ancestors, source), ...edgeMetadata });
      } else if (name && !(ROUTE_METHODS.has(method) && routeShape) && !TIMER_NAMES.has(name) && !COLLECTION_METHODS.has(method)) {
        record.calls.push({ name, line: node.loc.start.line, multiplied: looped, throttled: isThrottleGuard(ancestors, source), ...edgeMetadata });
      }

      if (name === 'prepare' || name === 'query') {
        const sql = staticText(node.arguments[0], source);
        const materializesRows = ancestors.some((ancestor) => ancestor.type === 'CallExpression' && calleeName(ancestor.callee) === 'all');
        const hasWhere = /\bwhere\b/i.test(sql || '');
        // #7110 — the old rule treated WHERE as a cardinality bound. The
        // Needs You evidence sweep disproved that assumption: its filtered set
        // was monotonic and fed one Git ancestry check per row. Keep the broad
        // detector for wholly unfiltered reads, and explicitly protect this
        // known filtered-fanout shape without turning every point-like WHERE
        // query reached through the conservative call graph into a false hit.
        const filteredCanonicalEvidenceSweep = /status\s+IN\s*\([^)]*partial[^)]*verification_failed/i.test(sql || '')
          && /integration_push_state\s*=\s*['"]integrated-awaiting-push['"]/i.test(sql || '');
        if (materializesRows && sql && /^\s*select\b/i.test(sql) && !/\blimit\b/i.test(sql)
          && (!hasWhere || filteredCanonicalEvidenceSweep)) {
          record.sinks.push({
            rule: 'unbounded-query', line: node.loc.start.line,
            detail: hasWhere ? 'canonical-evidence SELECT has WHERE but no LIMIT' : 'SELECT has no LIMIT',
            filtered: hasWhere, multiplied: looped, dispatchGuard: edgeMetadata.dispatchGuard,
          });
        }
      }
      if (SUBPROCESS_NAMES.has(name)) record.sinks.push({ rule: 'subprocess-in-proportional-loop', line: node.loc.start.line, detail: `${name} subprocess`, multiplied: looped, dispatchGuard: edgeMetadata.dispatchGuard });
      // Keep these fingerprint keys aligned with truth-surface-inventory.json.
      // The pre-commit hook can opt into warning-only migration mode; CI blocks.
      if (DIRECT_GIT_SUBPROCESS_NAMES.has(name) && isGitCommand(name, node.arguments, source) && !/git-executor\.js$/i.test(unit.file)) {
        record.sinks.push({ rule: 'direct-git-invocation', fingerprintRule: 'direct-git', line: node.loc.start.line, detail: `${name} directly invokes git`, advisory: true, dispatchGuard: edgeMetadata.dispatchGuard });
      }
      if (COMPLETION_LOG_READ_NAMES.has(name) && isCompletionLogPath(node.arguments, source)) {
        record.sinks.push({ rule: 'completion-log-runtime-read', fingerprintRule: 'completion-log-read', line: node.loc.start.line, detail: `${name} reads a completion-log path`, advisory: true, dispatchGuard: edgeMetadata.dispatchGuard });
      }
      if (SYNC_FS_NAMES.has(name)) record.sinks.push({ rule: 'sync-work-proportional-to-count', line: node.loc.start.line, detail: `${name} synchronous filesystem call`, multiplied: looped, dispatchGuard: edgeMetadata.dispatchGuard });
      if (EXPENSIVE_CRYPTO_NAMES.has(name)) record.sinks.push({ rule: 'sync-work-proportional-to-count', line: node.loc.start.line, detail: `${name} synchronous crypto call`, multiplied: looped, cacheable: true, dispatchGuard: edgeMetadata.dispatchGuard });
      if (WRITE_FS_NAMES.has(name)) record.sinks.push({ rule: 'write-on-read-path', line: node.loc.start.line, detail: `${name} filesystem write`, multiplied: looped, directOnly: true, guarded: isOneShotGuard(ancestors, source), dispatchGuard: edgeMetadata.dispatchGuard });
      if (READ_FUNCTION_RE.test(record.name) && WRITE_FUNCTION_RE.test(name || '')) {
        record.sinks.push({ rule: 'write-on-read-path', line: node.loc.start.line, detail: `${record.name} directly calls writer ${name}`, multiplied: looped, semantic: true, guarded: isOneShotGuard(ancestors, source), dispatchGuard: edgeMetadata.dispatchGuard });
      }
      if (name === 'exec' || name === 'prepare') {
        const sql = staticText(node.arguments[0], source);
        if (sql && /^\s*(?:insert|update|delete|replace|create|alter|drop)\b/i.test(sql)) {
          record.sinks.push({ rule: 'write-on-read-path', line: node.loc.start.line, detail: `${sql.trim().split(/\s+/).slice(0, 2).join(' ')} database write`, multiplied: looped, directOnly: true, dispatchGuard: edgeMetadata.dispatchGuard });
        }
      }
    }
    for (const child of childNodes(node)) visit(child, nextAncestors, looped);
  };
  visit(startNode);
}

function targetCandidates(edge, record, indexes) {
  if (edge.targetRecord) return [edge.targetRecord];
  const imported = record.unit.imports.get(edge.name);
  if (imported?.file) return indexes.byFileName.get(`${imported.file}|${imported.name}`) || [];
  const local = indexes.byFileName.get(`${record.file}|${edge.name}`) || [];
  if (local.length === 1) return local;
  if (local.length > 1) return [];
  const global = indexes.byName.get(edge.name) || [];
  return global.length === 1 ? global : [];
}

function transferDispatchBindings(edge, target, bindings) {
  if (!target.dispatchParameters.size) return {};
  const next = { ...bindings };
  for (const [index, parameter] of target.parameters.entries()) {
    if (!target.dispatchParameters.has(parameter)) {
      delete next[parameter];
      continue;
    }
    if (edge.literalArguments?.[index] !== null && edge.literalArguments?.[index] !== undefined) next[parameter] = edge.literalArguments[index];
    else if (edge.argumentNames?.[index] && Object.hasOwn(bindings, edge.argumentNames[index])) next[parameter] = bindings[edge.argumentNames[index]];
    else delete next[parameter];
  }
  return next;
}

export function fingerprint(finding) {
  return `${finding.fingerprintRule || finding.rule}|${finding.root.kind}|${finding.sink.file}|${finding.sink.function}`;
}

function isExpiry(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value || '') || /^(?:#?\d+|P\d+(?:-[\w-]+)?)$/i.test(value || '');
}

function loadAllowlist(allowlistPath, allowlistSource = null) {
  if (allowlistSource == null && (!allowlistPath || !existsSync(allowlistPath))) return { entries: new Map(), problems: [] };
  const parsed = JSON.parse(allowlistSource == null ? readFileSync(allowlistPath, 'utf8') : allowlistSource);
  const entries = Array.isArray(parsed) ? parsed : parsed.entries;
  if (!Array.isArray(entries)) throw new Error('performance allowlist must contain an entries array');
  const map = new Map();
  const problems = [];
  for (const entry of entries) {
    if (!entry?.fingerprint || !entry?.reason || !entry?.reviewedBy) throw new Error('every performance allowlist entry needs fingerprint, reason, and reviewedBy');
    if (!ALLOWLIST_KINDS.has(entry.kind)) throw new Error(`performance allowlist entry ${entry.fingerprint} needs a valid kind`);
    if (entry.kind === 'pre_existing' && !entry.removalPhase) throw new Error(`pre_existing allowlist entry ${entry.fingerprint} needs removalPhase`);
    if (entry.kind === 'migration_temporary' && (!entry.owner || !entry.expires || !isExpiry(entry.expires))) throw new Error(`migration_temporary allowlist entry ${entry.fingerprint} needs owner and an ISO date or prompt-number expires value`);
    if (entry.kind === 'approved_permanent_exception' && (!entry.reviewedBy || !entry.reason)) throw new Error(`approved_permanent_exception allowlist entry ${entry.fingerprint} needs reviewedBy and reason`);
    if (entry.kind === 'migration_temporary' && /^\d{4}-\d{2}-\d{2}$/.test(entry.expires) && entry.expires < new Date().toISOString().slice(0, 10)) {
      // An expired exception must never suppress detection. Keep its precise
      // expiry evidence so the non-blocking truth-surface posture can record it.
      problems.push(`migration_temporary allowlist entry ${entry.fingerprint} expired on ${entry.expires}`);
      continue;
    }
    map.set(entry.fingerprint, entry);
  }
  return { entries: map, problems };
}

function seedAllowlistFromInventory(allowlistPath, inventoryPath) {
  const allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
  if (!Array.isArray(allowlist.entries) || !Array.isArray(inventory.entries)) throw new Error('allowlist and inventory must contain entries arrays');
  allowlist.entries = allowlist.entries.map((entry) => entry.kind ? entry : {
    ...entry,
    kind: 'approved_permanent_exception',
  });
  // Replace only the old generated seed. Manual exceptions and later prompts
  // retain their exact entries, including the permanent exception set.
  allowlist.entries = allowlist.entries.filter((entry) => entry.reviewedBy !== 'Prompt #6229 inventory seed');
  const existing = new Set(allowlist.entries.map((entry) => entry.fingerprint));
  const unreachable = inventory.entries.filter((entry) => entry.rootKind === 'unreachable');
  const seen = new Set(existing);
  const seeded = inventory.entries
    .filter((entry) => entry.rootKind !== 'unreachable' && !seen.has(entry.fingerprint) && (seen.add(entry.fingerprint), true))
    .map((entry) => ({
      fingerprint: entry.fingerprint,
      reason: 'Inventory-derived pre-existing truth-surface debt scheduled for migration.',
      reviewedBy: 'Prompt #6229 inventory seed',
      kind: 'pre_existing',
      removalPhase: entry.removalPhase || (entry.kind === 'direct-git' ? 'P1' : 'P3'),
    }));
  allowlist.entries.push(...seeded);
  writeFileSync(allowlistPath, `${JSON.stringify(allowlist, null, 2)}\n`);
  return { seeded: seeded.length, skippedUnreachable: unreachable.length, total: allowlist.entries.length };
}

// This is deliberately exported for adjacent static analyses.  Keeping root
// discovery and call resolution here prevents inventories and gates from
// silently disagreeing about what is reachable.
export function analyzeCallGraph(files, { sourceByFile = null } = {}) {
  const { units, parseErrors } = parseFiles(files, { sourceByFile });
  const availableFiles = sourceByFile ? new Set(sourceByFile.keys()) : null;
  for (const unit of units) registerFunctions(unit, availableFiles);
  const records = units.flatMap((unit) => unit.records);
  for (const record of records) analyzeRecord(record);
  for (const record of records) {
    const dispatchUses = [...record.calls, ...record.sinks];
    record.dispatchParameters = new Set(record.parameters.filter((parameter) => dispatchUses.some((item) => (
      item.dispatchGuard?.parameter === parameter || item.argumentNames?.includes(parameter)
    ))));
  }
  const byName = new Map();
  const byFileName = new Map();
  for (const record of records) {
    if (!byName.has(record.name)) byName.set(record.name, []);
    byName.get(record.name).push(record);
    const key = `${record.file}|${record.name}`;
    if (!byFileName.has(key)) byFileName.set(key, []);
    byFileName.get(key).push(record);
  }
  const indexes = { byName, byFileName };
  const roots = [];
  for (const record of records) for (const root of record.roots) roots.push({ record, root });
  for (const record of records) {
    for (const edge of record.calls.filter((item) => item.root)) {
      for (const target of targetCandidates(edge, record, indexes)) roots.push({ record: target, root: edge.root });
    }
  }
  return {
    units,
    records,
    roots,
    parseErrors,
    resolveTargets(record, edge) {
      return targetCandidates(edge, record, indexes);
    },
  };
}

function loadTruthSurfaceInventory(inventorySource = null) {
  const inventoryPath = path.join(REPO_ROOT, 'truth-surface-inventory.json');
  if (inventorySource == null && !existsSync(inventoryPath)) return [];
  const parsed = JSON.parse(inventorySource == null ? readFileSync(inventoryPath, 'utf8') : inventorySource);
  return Array.isArray(parsed.entries) ? parsed.entries : [];
}

export function analyzeFiles(files, {
  allowlistPath = null,
  allowlistSource = null,
  inventorySource = null,
  sourceByFile = null,
  warnTruthSurface = false,
  includeTruthSurfaceInventory = true,
} = {}) {
  const { records, roots, resolveTargets, parseErrors } = analyzeCallGraph(files, { sourceByFile });
  const inventoryEntries = includeTruthSurfaceInventory && files.some((file) => /^(?:src|electron)\//.test(normalizeFile(file)))
    ? loadTruthSurfaceInventory(inventorySource)
    : [];
  // Unreachable inventory rows are denominator-only migration debt. The gate
  // cannot emit them, so they must not suppress or rehydrate gate findings.
  const reachableInventoryEntries = inventoryEntries.filter((entry) => entry.rootKind !== 'unreachable');
  const inventoryKeys = new Set(reachableInventoryEntries.map((entry) => `${entry.kind}|${entry.file}|${entry.function}`));

  const rawFindings = [];
  for (const { record: rootRecord, root } of roots) {
    const queue = [{ record: rootRecord, multiplierBudget: 0, throttled: false, cached: rootRecord.cached, bindings: {}, path: [rootRecord] }];
    const visited = new Set();
    while (queue.length) {
      const state = queue.shift();
      const stateKey = `${state.record.id}|${state.multiplierBudget}|${state.throttled}|${state.cached}|${JSON.stringify(state.bindings)}`;
      if (visited.has(stateKey)) continue;
      visited.add(stateKey);
      for (const sink of state.record.sinks) {
        if (!dispatchGuardMatches(sink.dispatchGuard, state.bindings)) continue;
        if (sink.advisory && inventoryKeys.has(`${sink.fingerprintRule}|${state.record.file}|${state.record.name}`)) continue;
        const multiplied = state.multiplierBudget > 0 || sink.multiplied;
        const requestIsHot = root.kind !== 'request' || root.read;
        const block = sink.advisory
          || (sink.rule === 'unbounded-query' && root.kind !== 'startup' && requestIsHot)
          || (sink.rule === 'write-on-read-path' && root.read && !sink.guarded && (sink.semantic || state.path.length === 1))
          || (sink.rule === 'subprocess-in-proportional-loop' && requestIsHot && (sink.multiplied || state.multiplierBudget >= 3))
          || (sink.rule === 'sync-work-proportional-to-count'
            && requestIsHot && (sink.cacheable ? (multiplied || /^deriveKey$/i.test(state.record.name)) : sink.multiplied));
        if (!block || (!sink.advisory && (state.throttled || (state.cached && (sink.cacheable || sink.rule === 'subprocess-in-proportional-loop'))))) continue;
        const finding = {
          rule: sink.rule, root, sink: { file: state.record.file, line: sink.line, function: state.record.name },
          detail: sink.detail, advisory: Boolean(sink.advisory) && warnTruthSurface, fingerprintRule: sink.fingerprintRule,
          path: state.path.map((item) => `${item.name} (${item.file}:${item.line})`),
        };
        finding.fingerprint = fingerprint(finding);
        rawFindings.push(finding);
      }
      for (const edge of state.record.calls) {
        if (edge.root) continue;
        if (!dispatchGuardMatches(edge.dispatchGuard, state.bindings)) continue;
        for (const target of resolveTargets(state.record, edge)) {
          queue.push({
            record: target,
            multiplierBudget: edge.multiplied ? 5 : Math.max(0, state.multiplierBudget - 1),
            throttled: state.throttled || edge.throttled,
            cached: state.cached || target.cached,
            bindings: transferDispatchBindings(edge, target, state.bindings),
            path: [...state.path, target],
          });
        }
      }
    }
  }

  // The truth-surface inventory deliberately includes cold/unreachable sites as
  // migration debt. Rehydrate its canonical fingerprints so generated entries
  // are audited against the same gate output, while brand-new sites still flow
  // through the structural traversal above and fail unowned growth.
  for (const entry of reachableInventoryEntries) {
    const rule = entry.kind === 'direct-git' ? 'direct-git-invocation' : 'completion-log-runtime-read';
    rawFindings.push({
      rule,
      root: { kind: entry.rootKind, label: entry.rootDetail || entry.rootKind, read: entry.rootKind === 'request' },
      sink: { file: entry.file, line: entry.line, function: entry.function },
      detail: 'inventory truth-surface finding',
      advisory: warnTruthSurface,
      fingerprintRule: entry.kind,
      path: [`${entry.function} (${entry.file}:${entry.line})`],
      fingerprint: entry.fingerprint,
    });
  }

  const deduped = [...new Map(rawFindings.map((finding) => [finding.fingerprint, finding])).values()];
  const allowlistState = loadAllowlist(allowlistPath, allowlistSource);
  const allowlist = allowlistState.entries;
  const findings = [];
  const advisories = [];
  const allowed = [];
  for (const finding of deduped) {
    const exception = allowlist.get(finding.fingerprint);
    if (exception) allowed.push({ ...finding, exception });
    else if (finding.advisory) advisories.push(finding);
    else findings.push(finding);
  }
  const routeRoots = new Set(roots.filter(({ root }) => root.kind === 'request').map(({ root }) => root.label));
  const candidateRouteRoots = new Set(deduped.filter((finding) => finding.root.kind === 'request').map((finding) => finding.root.label));
  const flaggedRouteRoots = new Set(findings.filter((finding) => finding.root.kind === 'request').map((finding) => finding.root.label));
  const allowlistedRouteRoots = new Set(allowed.filter((finding) => finding.root.kind === 'request').map((finding) => finding.root.label));
  return {
    findings, advisories, allowed, parseErrors, rawFindings: deduped, limitations: [
      'Dynamic dispatch, computed route registration, and runtime-built SQL may be invisible.',
      'The gate covers JavaScript in src/ and electron/; it does not estimate native-addon, remote-I/O, or bounded-query cost.',
      'Cost hidden behind unknown callbacks or third-party libraries requires review or a dedicated test.',
      'Direct Git detection only recognizes statically identifiable git commands; wrappers and dynamically built commands require review.',
      'Completion-log detection only recognizes the named filesystem readers and statically identifiable completion-log paths.',
    ],
    allowlistProblems: allowlistState.problems,
    metrics: {
      routesScanned: routeRoots.size,
      flaggedRouteRoots: flaggedRouteRoots.size,
      candidateRouteRoots: candidateRouteRoots.size,
      allowlistedRouteRoots: allowlistedRouteRoots.size,
      falsePositiveRate: routeRoots.size ? flaggedRouteRoots.size / routeRoots.size : 0,
      candidateRate: routeRoots.size ? candidateRouteRoots.size / routeRoots.size : 0,
      rootsScanned: roots.length,
    },
  };
}

function isTruthSurfaceFinding(finding) {
  return finding.rule === 'direct-git-invocation' || finding.rule === 'completion-log-runtime-read';
}

export async function recordTruthSurfaceConcerns(findings, allowlistProblems, { rowId = Number(process.env.ORBIT_QUEUE_ROW_ID), queueApi = null } = {}) {
  if (!Number.isInteger(rowId) || rowId <= 0) return { recorded: false, reason: 'no queue-row attribution available' };
  try {
    const { initQueue, recordOperatorConcern, clearOperatorConcern } = queueApi || await import('../src/queue.js');
    await initQueue();
    if (!findings.length && !allowlistProblems.length) {
      const cleared = clearOperatorConcern(rowId, 'performance-hotpath-truth-surface');
      return { recorded: false, cleared: cleared.ok && cleared.changed === true };
    }
    const evidence = {
      findings: findings.map((finding) => ({
        rule: finding.rule,
        fingerprint: finding.fingerprint,
        root: finding.root.label,
        sink: `${finding.sink.file}:${finding.sink.line}`,
        path: finding.path,
      })),
      allowlistProblems,
    };
    const recorded = recordOperatorConcern(rowId, 'performance-hotpath-truth-surface', {
      severity: 'warning',
      whatHappened: `Truth-surface gate recorded ${findings.length} new finding(s).`,
      evidenceSummary: `${findings.map((finding) => finding.rule).join(', ') || 'allowlist expiry'}; the run proceeded for integration/operator review.`,
      actionRequired: true,
      action: { label: 'Review truth-surface finding', target: 'pipeline' },
      evidence,
    });
    if (!recorded.ok) throw new Error(recorded.error || 'queue concern was not persisted');
    return { recorded: true, rowId };
  } catch (error) {
    return { recorded: false, reason: error.message };
  }
}

export function analyzeRepository({ allowlistPath = path.join(REPO_ROOT, 'performance-hotpath-allowlist.json'), warnTruthSurface = false } = {}) {
  return analyzeFiles(collectSourceFiles(), { allowlistPath, warnTruthSurface });
}

function printFinding(prefix, finding) {
  console.error(`${prefix} ${finding.sink.file}:${finding.sink.line} [${finding.rule}] ${finding.detail}`);
  console.error(`    root: ${finding.root.label}`);
  console.error(`    path: ${finding.path.join(' -> ')}`);
  console.error(`    allowlist fingerprint: ${finding.fingerprint}`);
}

export function findingBaselineKey(finding) {
  return [
    finding.fingerprint,
    finding.root.label,
    finding.detail,
  ].join('|');
}

export function classifyFindings(findings, baselineFindings) {
  const baselineKeys = new Set(baselineFindings.map(findingBaselineKey));
  return {
    newFindings: findings.filter((finding) => !baselineKeys.has(findingBaselineKey(finding))),
    preExistingFindings: findings.filter((finding) => baselineKeys.has(findingBaselineKey(finding))),
  };
}

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
}

function resolveBaselineRevision() {
  const explicit = argumentValue('--baseline');
  if (explicit) return explicit;
  let candidate;
  if (process.env.GITHUB_BASE_REF) {
    candidate = spawnSync('git', ['merge-base', 'HEAD', `origin/${process.env.GITHUB_BASE_REF}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  } else if (process.env.ORBIT_PERFORMANCE_BASELINE && !/^0+$/.test(process.env.ORBIT_PERFORMANCE_BASELINE)) {
    candidate = spawnSync('git', ['rev-parse', '--verify', `${process.env.ORBIT_PERFORMANCE_BASELINE}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  } else {
    candidate = spawnSync('git', ['rev-parse', '--verify', 'HEAD^'], { cwd: REPO_ROOT, encoding: 'utf8' });
  }
  return candidate.status === 0 ? candidate.stdout.trim() : null;
}

// ── Baseline worktree sweep ──────────────────────────────────
// WHY THIS EXISTS. findingsAtRevision() creates a throwaway worktree and removes it in
// a `finally`. That is correct and it is not enough: a `finally` only runs if the
// process lives to run it, and this gate is routinely killed mid-run — by a stall
// sweep, by quitting Orbit, by Ctrl-C. Every one of those leaks a worktree.
//
// The leak is invisible for a long time and then permanent, because `git worktree
// prune` cannot help: prune only clears registrations whose DIRECTORY is already gone,
// and these directories are all still on disk. Twenty-eight had accumulated before
// anyone looked, and each holds a full checkout of the repository.
//
// So cleanup cannot be only an exit path. It has to be an ENTRY path: sweep before
// creating a new baseline, so the worst case is one leaked tree between runs rather
// than one more forever.
//
// SAFETY. Three rules, because this deletes directories:
//   * only trees matching the baseline prefix, inside this repo's own scratch dir —
//     never a user worktree, never a run worktree, never anything else;
//   * never a LOCKED tree. A lock is somebody claiming it, and removing a locked tree
//     can leave git's registration and the directory in a split state that strands the
//     path permanently;
//   * never a tree younger than the grace period, so a concurrently running gate is not
//     reaped out from under itself. Age is the only concurrency signal available here:
//     a baseline tree carries no owner pid, which is exactly why the ownership record
//     below is stated as unowned rather than invented.
const BASELINE_WORKTREE_PREFIX = 'performance-base-';
const BASELINE_SWEEP_GRACE_MS = 30 * 60 * 1000;

function listBaselineWorktrees() {
  const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  if (listed.status !== 0) return [];
  const entries = [];
  let current = null;
  for (const line of String(listed.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { worktreePath: line.slice('worktree '.length).trim(), locked: false, lockReason: '' };
    } else if (line.startsWith('locked') && current) {
      current.locked = true;
      current.lockReason = line.slice('locked'.length).trim();
    } else if (line === '' && current) {
      entries.push(current);
      current = null;
    }
  }
  if (current) entries.push(current);

  return entries.filter((entry) => {
    const resolved = path.resolve(entry.worktreePath);
    // Shape check, not a substring check: the tree must literally be
    // <anything>/.orbit/tmp/performance-base-*, so a path merely CONTAINING the prefix
    // somewhere cannot qualify.
    //
    // Deliberately NOT restricted to this repo root's own scratch directory. The gate
    // also runs inside dependency-pool slot worktrees, each of which has its own
    // .orbit/tmp, and baselines leaked there were invisible to a root-scoped sweep --
    // eleven of the twenty-six had accumulated in a single slot. Every leaked tree is
    // registered against this same repository, so `git worktree list` sees them all
    // from here and this is the only place they can be reaped from.
    if (!path.basename(resolved).startsWith(BASELINE_WORKTREE_PREFIX)) return false;
    const parent = path.dirname(resolved);
    return path.basename(parent) === 'tmp' && path.basename(path.dirname(parent)) === '.orbit';
  });
}

/**
 * Remove leaked baseline worktrees. Returns a summary rather than throwing: a sweep
 * that cannot clean up must never be the reason a performance run fails.
 */
/**
 * Should this baseline worktree be reaped? Pure, so the policy can be tested without
 * creating real worktrees — the rules are the whole safety story and deserve to be
 * asserted directly rather than inferred from a sweep's side effects.
 *
 * Returns a reason in every case, including the removal case, so a caller can report
 * exactly why a tree was or was not touched.
 */
export function baselineSweepDecision({ locked = false, lockReason = '', ageMs = Infinity, graceMs = BASELINE_SWEEP_GRACE_MS } = {}) {
  if (ageMs < graceMs) return { action: 'skip', reason: 'too-recent' };
  if (locked) {
    // "initializing" is the lock `git worktree add` holds while setting a tree up. Still
    // holding it after the grace period means the creating process died mid-setup, which
    // is a leak rather than a claim. Every other reason is a live claim.
    if (lockReason !== 'initializing') return { action: 'skip', reason: 'locked' };
    return { action: 'unlock-then-remove', reason: 'stale-initializing-lock' };
  }
  return { action: 'remove', reason: 'leaked-baseline' };
}

export function sweepBaselineWorktrees({ graceMs = BASELINE_SWEEP_GRACE_MS, now = Date.now(), log = console.error } = {}) {
  const summary = { considered: 0, removed: 0, skippedLocked: 0, skippedRecent: 0, unlockedStale: 0, failed: 0, failures: [] };
  for (const entry of listBaselineWorktrees()) {
    summary.considered += 1;

    let ageMs = Infinity;
    try {
      ageMs = now - statSync(entry.worktreePath).mtimeMs;
    } catch {
      // The directory is gone but the registration survives — precisely what prune is
      // for, and it is handled by the prune below rather than by a removal here.
      ageMs = Infinity;
    }
    const decision = baselineSweepDecision({
      locked: entry.locked, lockReason: entry.lockReason, ageMs, graceMs,
    });
    if (decision.action === 'skip') {
      if (decision.reason === 'too-recent') summary.skippedRecent += 1;
      else summary.skippedLocked += 1;
      continue;
    }

    // A lock normally means somebody is claiming the tree, and removing a locked
    // worktree is how a path gets stranded in a split state permanently. There is one
    // exception, and it is itself a leak signature: `git worktree add` holds the lock
    // with the reason "initializing" while it sets the tree up, so a tree still marked
    // initializing long after the grace period is one whose creator DIED mid-setup.
    // Nothing legitimately stays initializing for hours — the two found here were 2 and
    // 18 hours old — and because the sweep honours locks, those would otherwise
    // accumulate forever with no path to reclaim them.
    //
    // Any OTHER lock reason is a real claim by something that is still meant to own the
    // tree, and is left alone regardless of age.
    if (decision.action === 'unlock-then-remove') {
      const unlocked = spawnSync('git', ['worktree', 'unlock', entry.worktreePath], {
        cwd: REPO_ROOT, encoding: 'utf8', windowsHide: process.platform === 'win32',
      });
      if (unlocked.status !== 0) {
        summary.skippedLocked += 1;
        continue;
      }
      summary.unlockedStale += 1;
    }

    const removed = removeOwnedWorktree({
      projectRoot: REPO_ROOT,
      worktreePath: entry.worktreePath,
      force: true, // a read-only baseline checkout holds nothing worth keeping
      // A baseline tree has no owning row and no owning process. Saying so explicitly
      // is the honest input; inventing a pid would make the authority's ownership check
      // meaningless.
      ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
      log: () => {},
    });
    if (removed.ok) {
      summary.removed += 1;
    } else {
      summary.failed += 1;
      summary.failures.push({ worktreePath: entry.worktreePath, reason: removed.reason || removed.error || 'unknown' });
    }
  }

  // Clear registrations whose directory has already gone. This is the only thing prune
  // was ever able to do, which is why it was never the answer on its own.
  spawnSync('git', ['worktree', 'prune'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });

  if (summary.removed || summary.failed) {
    log(`[performance-gate] baseline sweep: removed=${summary.removed} stale-locks-cleared=${summary.unlockedStale} locked=${summary.skippedLocked} recent=${summary.skippedRecent} failed=${summary.failed}`);
    for (const failure of summary.failures) {
      log(`[performance-gate] baseline sweep could not remove ${failure.worktreePath}: ${failure.reason}`);
    }
  }
  return summary;
}

export function findingsAtRevision(revision) {
  const scratchRoot = path.join(REPO_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  // Sweep BEFORE creating. The `finally` below is the happy path; this is the one that
  // survives the process being killed, which is how they accumulated in the first place.
  sweepBaselineWorktrees();
  const baselineRoot = mkdtempSync(path.join(scratchRoot, BASELINE_WORKTREE_PREFIX));
  const add = spawnSync('git', ['worktree', 'add', '--detach', baselineRoot, revision], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  if (add.status !== 0) {
    rmSync(baselineRoot, { recursive: true, force: true });
    throw new Error((add.stderr || '').trim() || `git worktree add exited ${add.status}`);
  }
  try {
    const scan = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--all', '--baseline-scan'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: process.platform === 'win32',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: baselineRoot },
    });
    if (scan.status !== 0) throw new Error((scan.stderr || '').trim() || `baseline scan exited ${scan.status}`);
    return JSON.parse(scan.stdout).findings;
  } finally {
    const remove = removeOwnedWorktree({
      projectRoot: REPO_ROOT,
      worktreePath: baselineRoot,
      force: true, // short-lived read-only performance baseline tree
      ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
    });
    if (!remove.ok) console.error(`[performance-gate] warning: retained baseline worktree ${baselineRoot}: ${remove.error || remove.reason}`);
  }
}

function printParseError(error, prefix = '✗ PARSE') {
  console.error(`${prefix} ${error.file}:${error.line}:${error.column}: ${error.message}`);
}

const PUSHED_PATHSPECS = [
  'src',
  'electron',
  'performance-hotpath-allowlist.json',
  'truth-surface-inventory.json',
];

function analyzeCommitSources(sources, { warnTruthSurface }) {
  const files = [...sources.keys()].filter((file) => /^(?:src|electron)\/.*\.(?:js|mjs)$/i.test(file)).sort();
  return analyzeFiles(files, {
    sourceByFile: sources,
    allowlistSource: sources.get('performance-hotpath-allowlist.json') ?? '{"entries":[]}',
    inventorySource: sources.get('truth-surface-inventory.json') ?? '{"entries":[]}',
    warnTruthSurface,
  });
}

// ── Introduced vs inherited, judged once at the pushed tip ───────────────────
// WHY THIS EXISTS. What lands on the remote is the tip tree of the pushed range, so
// that is what this gate reads: one analysis of the tip, compared against one analysis
// of the remote sha the range is measured against. Intermediate commits are never
// analysed separately, and a merge commit is not a special case — it is just whatever
// tip happens to be pushed.
//
// Block only on findings the RANGE introduced: findings that stand at the tip and did
// not already stand on the remote side. A defect that was already on the remote is not
// this push's to answer for, and a defect introduced mid-range and fixed before the tip
// never reaches the remote at all, so a fix commit appended on top is a complete answer.
//
// It is deliberately NOT a same-file filter against changed files. The analysis is
// call-graph based: editing file A can make an existing pattern in untouched file B
// reachable from a hot path, and that IS introduced. Comparing finding SETS catches it;
// comparing file names does not.
//
// COST. Exactly two analyses per pushed ref — the tip and its base — whether the range
// holds one commit or fifty. Before 2026-09-05 this ran once per pushed commit, and
// #7184's 15-commit push spent ~45 minutes here and in the ref-steps runner, longer than
// the interval between landings on master, so the push could never win the race.
function makeCommitAnalyzer({ warnTruthSurface }) {
  const cache = new Map();
  const counter = { analyses: 0, cacheHits: 0 };
  const analyze = (commit, sources = null) => {
    if (cache.has(commit)) {
      counter.cacheHits += 1;
      return cache.get(commit);
    }
    const resolved = sources || readCommitSources(REPO_ROOT, commit, PUSHED_PATHSPECS);
    const result = analyzeCommitSources(resolved, { warnTruthSurface });
    counter.analyses += 1;
    cache.set(commit, result);
    return result;
  };
  return { analyze, counter };
}

// The base side is analysed in a CHILD PROCESS started before the tip analysis begins, so
// the two full-tree analyses overlap instead of running back to back. On this repository
// each is around a minute; serially they were the largest single item in the pre-push
// budget. The child is the same script in --commit-scan mode and returns its findings as
// JSON, the same round trip --baseline-scan already uses for filesystem baselines.
//
// It is also cancelled when the tip turns out to have no findings at all. Base findings can
// only ever SUBTRACT from the tip's — an inherited finding is one that stands on both sides
// — so with nothing at the tip there is nothing the base could change. That is a cost skip,
// never a policy one: the moment the tip has a finding, the base result is awaited and the
// comparison runs, and a base that cannot be read fails closed (everything is reported as
// introduced, which blocks).
function startBaseScan(commit, { warnTruthSurface }) {
  const args = [fileURLToPath(import.meta.url), '--commit-scan', commit];
  if (warnTruthSurface) args.push('--warn-truth-surface');
  const child = spawn(process.execPath, args, {
    // Deliberately NOT the repository being scanned: the child resolves that from
    // ORBIT_PERFORMANCE_REPO_ROOT or its own location, and a child sitting in the scanned
    // directory holds it open on Windows after a cancel, which strands the caller's cleanup.
    cwd: path.dirname(fileURLToPath(import.meta.url)),
    windowsHide: process.platform === 'win32',
    env: { ...process.env },
  });
  let cancelled = false;
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('error', (error) => resolve({ ok: false, reason: error.message }));
    child.on('close', (code) => {
      if (cancelled) return resolve({ ok: false, reason: 'cancelled' });
      if (code !== 0) return resolve({ ok: false, reason: stderr.trim() || `base scan for ${commit} exited ${code}` });
      try {
        return resolve({ ok: true, findings: JSON.parse(stdout).findings });
      } catch (error) {
        return resolve({ ok: false, reason: `unreadable base scan for ${commit}: ${error.message}` });
      }
    });
  });
  return { done, cancel() { cancelled = true; child.kill(); } };
}

async function baseFindingsForScans(bases, scans, { needed }) {
  if (!needed) {
    for (const scan of scans) scan.cancel();
    // Wait for the kill to take effect. The gate must not outlive its own children: on
    // Windows a surviving child holds its working directory open, and the caller's next
    // move is often to delete the repository it was scanning.
    await Promise.all(scans.map((scan) => scan.done));
    return { findings: [], bases, available: true, reason: null, analysed: false };
  }
  const settled = await Promise.all(scans.map((scan) => scan.done));
  const failure = settled.find((outcome) => !outcome.ok);
  // Fail closed: without a complete picture of the base every finding is reported as
  // introduced, which blocks rather than waves work through.
  if (failure) return { findings: [], bases, available: false, reason: failure.reason, analysed: true };
  return { findings: settled.flatMap((outcome) => outcome.findings), bases, available: true, reason: null, analysed: true };
}

async function runPushedCommitMode(refsFile, { explain = false, warnTruthSurface = false } = {}) {
  const ranges = listPushedRanges(REPO_ROOT, refsFile);
  if (!ranges.length) {
    console.error('[performance-gate] OK — push contains no new commits to inspect');
    return;
  }

  const { analyze, counter } = makeCommitAnalyzer({ warnTruthSurface });
  let blocked = false;
  let baseAnalyses = 0;
  for (const snapshot of ranges.map((range) => ({ commit: range.tip, base: range.base }))) {
    let bases = [];
    let basesError = null;
    try {
      bases = rangeBaseCommits(REPO_ROOT, snapshot.commit, snapshot.base);
    } catch (error) {
      basesError = error.message;
    }
    // Started BEFORE the tip analysis so the two overlap; cancelled below if the tip
    // turns out to have nothing that a base comparison could reclassify.
    const scans = bases.map((baseCommit) => startBaseScan(baseCommit, { warnTruthSurface }));
    const result = analyze(snapshot.commit, readCommitSources(REPO_ROOT, snapshot.commit, PUSHED_PATHSPECS));
    let changedFiles;
    try {
      changedFiles = changedFilesInRange(REPO_ROOT, snapshot.commit, snapshot.base);
    } catch {
      // Without a readable base, every file at the tip counts as changed: parse errors
      // anywhere in the pushed tree then block instead of being waved through.
      changedFiles = [...result.parseErrors.map((error) => error.file)];
    }
    const changed = new Set(changedFiles.map(normalizeFile));
    const pushedParseErrors = result.parseErrors.filter((error) => changed.has(error.file));
    const ignoredParseErrors = result.parseErrors.filter((error) => !changed.has(error.file));
    const inherited = basesError
      ? { findings: [], bases: [], available: false, reason: basesError, analysed: false }
      : await baseFindingsForScans(bases, scans, { needed: result.findings.length > 0 });
    if (inherited.analysed) baseAnalyses += bases.length;
    const classification = classifyFindings(result.findings, inherited.findings);
    const findings = classification.newFindings;
    const inheritedFindings = classification.preExistingFindings;
    const advisories = result.advisories;
    for (const error of pushedParseErrors) printParseError(error, '✗ PUSHED PARSE');
    if (ignoredParseErrors.length) {
      console.error(`[performance-gate] tip=${snapshot.commit} ignored_parse_errors_outside_push=${ignoredParseErrors.length}`);
    }
    for (const finding of result.allowed) printFinding('~ ALLOWLISTED', finding);
    for (const finding of advisories) printFinding('! ADVISORY', finding);
    const truthSurfaceFindings = findings.filter(isTruthSurfaceFinding);
    const blockingFindings = findings.filter((finding) => !isTruthSurfaceFinding(finding));
    console.error(`[performance-gate] tip=${snapshot.commit} base=${snapshot.base || '(new ref)'} base_commits=${inherited.bases.length} base_analysis=${inherited.analysed === false ? 'skipped (tip is clean)' : 'run'} routes=${result.metrics.routesScanned} candidates=${result.metrics.candidateRouteRoots} allowlisted_routes=${result.metrics.allowlistedRouteRoots} blocking_routes=${result.metrics.flaggedRouteRoots} false_positive_rate=${(result.metrics.falsePositiveRate * 100).toFixed(2)}% introduced_findings=${findings.length} inherited_findings=${inheritedFindings.length} blocking_findings=${blockingFindings.length} pushed_parse_errors=${pushedParseErrors.length} recorded_truth_surface_findings=${truthSurfaceFindings.length} advisory_findings=${advisories.length}`);
    if (!inherited.available) {
      console.error(`[performance-gate] tip=${snapshot.commit} base comparison unavailable; findings are conservatively reported as introduced: ${inherited.reason}`);
    }
    for (const problem of result.allowlistProblems) console.error(`[performance-gate] ALLOWLIST EXPIRY: ${problem}`);
    if (explain || result.findings.length || pushedParseErrors.length) {
      console.error('[performance-gate] source basis: Git blobs named by the pre-push ref updates');
    }
    const recording = await recordTruthSurfaceConcerns(truthSurfaceFindings, result.allowlistProblems);
    if (truthSurfaceFindings.length || result.allowlistProblems.length) {
      console.error(`[performance-gate] truth-surface recording: ${recording.recorded ? `row=${recording.rowId}` : `unavailable (${recording.reason || 'not requested'})`}`);
    }
    for (const finding of findings) printFinding(isTruthSurfaceFinding(finding) ? '! RECORDED PUSHED' : '✗ PUSHED', finding);
    // Reported, never blocking: this finding already stood on the remote side, so this
    // push is not the one that owes an answer for it.
    for (const finding of inheritedFindings) printFinding('~ INHERITED', finding);
    if (blockingFindings.length || pushedParseErrors.length) blocked = true;
  }
  console.error(`[performance-gate] commit_analyses=${counter.analyses + baseAnalyses} cached_analyses=${counter.cacheHits}`);
  if (blocked) process.exitCode = 1;
  else console.error('[performance-gate] OK — the pushed tip introduces no unreviewed unbounded work');
}

async function main() {
  const all = process.argv.includes('--all');
  const explain = process.argv.includes('--explain');
  const warnTruthSurface = process.argv.includes('--warn-truth-surface');
  const seedFromInventory = process.argv.includes('--seed-from-inventory');
  const baselineScan = process.argv.includes('--baseline-scan');
  const refsFile = argumentValue('--refs-file');
  // Standalone entry point, so leaked trees can be cleaned without running a full gate.
  if (process.argv.includes('--sweep-baselines')) {
    const swept = sweepBaselineWorktrees({ graceMs: 0 });
    console.error(`[performance-gate] swept ${swept.removed} baseline worktree(s); ${swept.skippedLocked} locked, ${swept.failed} failed`);
    return;
  }
  if (seedFromInventory) {
    const seeded = seedAllowlistFromInventory(
      path.join(REPO_ROOT, 'performance-hotpath-allowlist.json'),
      path.join(REPO_ROOT, 'truth-surface-inventory.json'),
    );
    console.error(`[performance-gate] seeded=${seeded.seeded} skipped_unreachable=${seeded.skippedUnreachable} total_allowlist_entries=${seeded.total}`);
    return;
  }
  // The child half of the parallel base analysis: analyse one commit's tree and print its
  // findings as JSON. Same round trip --baseline-scan uses, addressed by commit instead of
  // by worktree, so no checkout is created.
  const commitScan = argumentValue('--commit-scan');
  if (commitScan) {
    const result = analyzeCommitSources(readCommitSources(REPO_ROOT, commitScan, PUSHED_PATHSPECS), { warnTruthSurface });
    process.stdout.write(`${JSON.stringify({ findings: result.findings })}\n`);
    return;
  }
  if (refsFile) {
    await runPushedCommitMode(refsFile, { explain, warnTruthSurface });
    return;
  }

  const optionValues = new Set([argumentValue('--baseline'), refsFile].filter(Boolean));
  const explicit = process.argv.slice(2).filter((arg) => !arg.startsWith('--') && !optionValues.has(arg));
  let files;
  if (explicit.length) files = collectSourceFiles(); // full graph; changed files select blocking paths below
  else if (all) files = collectSourceFiles();
  else {
    const staged = stagedSourceFiles();
    if (!staged.length) return;
    files = collectSourceFiles();
    explicit.push(...staged);
  }
  const result = analyzeFiles(files, { allowlistPath: path.join(REPO_ROOT, 'performance-hotpath-allowlist.json'), warnTruthSurface });
  if (baselineScan) {
    if (result.parseErrors.length) {
      for (const error of result.parseErrors) printParseError(error);
      throw new Error('baseline source contains parse errors');
    }
    process.stdout.write(`${JSON.stringify({ findings: result.findings })}\n`);
    return;
  }
  const changed = new Set(explicit.map(normalizeFile));
  const inScope = (finding) => !changed.size || finding.path.some((part) => changed.has(part.match(/\((.+):\d+\)$/)?.[1])) || changed.has(finding.sink.file);
  const findings = result.findings.filter(inScope);
  const advisories = result.advisories.filter(inScope);
  for (const error of result.parseErrors) printParseError(error);
  for (const finding of result.allowed.filter(inScope)) printFinding('~ ALLOWLISTED', finding);
  for (const finding of advisories) printFinding('! ADVISORY', finding);
  const truthSurfaceFindings = findings.filter(isTruthSurfaceFinding);
  const blockingFindings = findings.filter((finding) => !isTruthSurfaceFinding(finding));
  console.error(`[performance-gate] routes=${result.metrics.routesScanned} candidates=${result.metrics.candidateRouteRoots} allowlisted_routes=${result.metrics.allowlistedRouteRoots} blocking_routes=${result.metrics.flaggedRouteRoots} false_positive_rate=${(result.metrics.falsePositiveRate * 100).toFixed(2)}% blocking_findings=${blockingFindings.length} recorded_truth_surface_findings=${truthSurfaceFindings.length} advisory_findings=${advisories.length}`);
  for (const problem of result.allowlistProblems) console.error(`[performance-gate] ALLOWLIST EXPIRY: ${problem}`);
  if (explain || findings.length) {
    console.error(`[performance-gate] truth-surface rules: ${warnTruthSurface ? 'warning-only for pre-commit compatibility mode' : 'proceed-and-record in CI'}`);
    console.error('  - [direct-git-invocation] reports direct git subprocesses on HTTP, recurring timer, and listen() startup paths; calls through git-executor workers are outside this rule.');
    console.error('  - [completion-log-runtime-read] reports completion-log filesystem reads on those paths; it does not infer dynamic paths or unrecognized reader APIs.');
    console.error('[performance-gate] known blind spots:');
    for (const limitation of result.limitations) console.error(`  - ${limitation}`);
  }
  if (!findings.length) {
    await recordTruthSurfaceConcerns([], result.allowlistProblems);
    if (result.parseErrors.length) {
      process.exitCode = 1;
      return;
    }
    console.error('[performance-gate] OK — no unreviewed unbounded work is reachable from a hot path');
    return;
  }
  let classification = { newFindings: findings, preExistingFindings: [] };
  const baselineRevision = resolveBaselineRevision();
  if (baselineRevision) {
    try {
      classification = classifyFindings(findings, findingsAtRevision(baselineRevision));
      console.error(`[performance-gate] baseline=${baselineRevision} new_findings=${classification.newFindings.length} pre_existing_findings=${classification.preExistingFindings.length}`);
    } catch (error) {
      console.error(`[performance-gate] baseline comparison unavailable; findings are conservatively reported as new: ${error.message}`);
    }
  } else {
    console.error('[performance-gate] baseline comparison unavailable; findings are conservatively reported as new');
  }
  const newTruthSurfaceFindings = classification.newFindings.filter(isTruthSurfaceFinding);
  const recording = await recordTruthSurfaceConcerns(newTruthSurfaceFindings, result.allowlistProblems);
  if (newTruthSurfaceFindings.length || result.allowlistProblems.length) {
    console.error(`[performance-gate] truth-surface recording: ${recording.recorded ? `row=${recording.rowId}` : `unavailable (${recording.reason || 'not requested'})`}`);
  }
  for (const finding of classification.newFindings) printFinding(isTruthSurfaceFinding(finding) ? '! RECORDED NEW' : '✗ NEW', finding);
  for (const finding of classification.preExistingFindings) printFinding('✗ PRE-EXISTING', finding);
  if (blockingFindings.length || result.parseErrors.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
