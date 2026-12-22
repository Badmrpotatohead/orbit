#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'espree';

const DISPOSITIONS = new Set([
  'KEEP_INSIDE_AUTHORITY',
  'REROUTE_TO_INTENT',
  'PROPOSAL_ONLY',
  'DOWNSTREAM_ONLY',
  'DELETE_AFTER_CUTOVER',
  'JUSTIFIED_NON_PUBLICATION',
]);
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const DEFAULT_ROOTS = ['src', 'electron', 'scripts'];
const EXCLUDED_SEGMENTS = new Set([
  'node_modules', 'test', 'tests', 'fixtures', '__fixtures__', 'generated', 'dist', 'vendor',
  'coverage', '.orbit', '.git', 'qa', 'smoke', 'benchmark-fixtures',
]);
const GENERATED_FILE_RE = /(?:\.generated\.|-generated\.|generated-|bundle(?:\.min)?\.|\.min\.)/i;
const EVIDENCE_FIELDS = new Set([
  'integrated_commit_hash', 'run_commit_hash', 'integration_method', 'integration_push_state',
  'push_confirmed_at', 'push_ref', 'reported_commit_hash', 'commit_verified_hash',
  'publication_evidence', 'terminal_reason', 'report_status', 'verdict', 'status',
]);
const PUBLICATION_CONTEXT_RE = /publish|publication|integrat|canonical|run.?branch|push|git.?truth|finaliz|recover.*(?:git|branch)|reconcil.*(?:git|branch)/i;
const GIT_EXECUTOR_RE = /(?:^|\.)(?:_?runGit(?:Async|Impl|Result)?|git|gitSync|execGit|execGitInWorker|execFile|execFileSync|execFileAsync|spawn|spawnSync|_shipGit|_runFinalizationGit|defaultRunGit|runGitTaskInWorker)$/i;
const GENERIC_PROCESS_EXECUTOR_RE = /(?:^|\.)(?:execFile|execFileSync|execFileAsync|spawn|spawnSync)$/i;
const GIT_MUTATIONS = [
  ['GIT_REF_WRITE', /(?:^|\s)(?:update-ref|branch(?!\s+--show-current)|tag\s+(?:-f|-d)|checkout\s+(?:-[bB]|--orphan)|switch\s+-[cC])(?:\s|$)/i],
  ['GIT_INTEGRATION', /(?:^|\s)(?:merge|rebase|cherry-pick|commit|am|apply|read-tree|reset\s+--hard|checkout\s+--detach|clean\s+-)(?:\s|$)/i],
  ['GIT_PUSH', /(?:^|\s)push(?:\s|$)/i],
];

function parseArgs(argv) {
  const options = {
    root: process.cwd(),
    roots: [...DEFAULT_ROOTS],
    manifest: 'context/audits/evidence/single-publication-authority-phase0-dispositions.json',
    json: 'context/audits/evidence/single-publication-authority-phase0-census.json',
    report: 'context/audits/single-publication-authority-phase0.md',
    findings: 'context/audits/evidence/single-publication-authority-phase0-findings.md',
    write: false,
    check: false,
    stdout: false,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => argv[++index];
    if (arg === '--root') options.root = take();
    else if (arg === '--source-root') options.roots.push(take());
    else if (arg === '--only-source-root') options.roots = [take()];
    else if (arg === '--manifest') options.manifest = take();
    else if (arg === '--json') options.json = take();
    else if (arg === '--report') options.report = take();
    else if (arg === '--findings') options.findings = take();
    else if (arg === '--write') options.write = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--stdout') options.stdout = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  options.root = resolve(options.root);
  for (const key of ['manifest', 'json', 'report', 'findings']) {
    options[key] = resolve(options.root, options[key]);
  }
  options.roots = [...new Set(options.roots.map(item => String(item).replaceAll('\\', '/')))];
  return options;
}

function normalizedPath(root, file) {
  return relative(root, file).split(sep).join('/');
}

function collectFiles(root, sourceRoots) {
  const files = [];
  const visit = (absolute, relativePath) => {
    if (!existsSync(absolute)) return;
    const stats = statSync(absolute);
    if (stats.isDirectory()) {
      const segment = relativePath.split('/').at(-1);
      if (EXCLUDED_SEGMENTS.has(segment)) return;
      for (const entry of readdirSync(absolute).sort()) {
        visit(resolve(absolute, entry), relativePath ? `${relativePath}/${entry}` : entry);
      }
      return;
    }
    if (!SOURCE_EXTENSIONS.has(extname(absolute).toLowerCase())) return;
    if (/(?:^|[.-])(?:test|spec)\.(?:c|m)?js$/i.test(relativePath)) return;
    if (/(?:^|\/)(?:test-|verify-)[^/]*\.(?:c|m)?js$/i.test(relativePath)) return;
    if (/^scripts\/wsl-node\/phase[^/]*\.(?:c|m)?js$/i.test(relativePath)) return;
    if (GENERATED_FILE_RE.test(relativePath)) return;
    files.push(absolute);
  };
  for (const sourceRoot of sourceRoots) visit(resolve(root, sourceRoot), sourceRoot);
  return files.sort((left, right) => normalizedPath(root, left).localeCompare(normalizedPath(root, right)));
}

function propertyName(node) {
  if (!node) return '';
  if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') return node.name;
  if (node.type === 'Literal') return String(node.value ?? '');
  return '';
}

function calleeName(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    return [calleeName(node.object), propertyName(node.property)].filter(Boolean).join('.');
  }
  if (node.type === 'ChainExpression') return calleeName(node.expression);
  return '';
}

function bindingName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value ?? '');
  return null;
}

function functionName(node, parent) {
  if (node.id?.name) return node.id.name;
  if (parent?.type === 'VariableDeclarator') return bindingName(parent.id) || '<anonymous>';
  if (parent?.type === 'Property' || parent?.type === 'MethodDefinition') return propertyName(parent.key) || '<anonymous>';
  if (parent?.type === 'AssignmentExpression') return calleeName(parent.left) || '<anonymous>';
  return '<anonymous>';
}

function evaluateStatic(node, bindings, seen = new Set()) {
  if (!node) return { text: '', dynamic: false };
  if (node.type === 'Literal') return { text: String(node.value ?? ''), dynamic: false };
  if (node.type === 'TemplateLiteral') {
    let text = '';
    let dynamic = false;
    for (let index = 0; index < node.quasis.length; index += 1) {
      text += node.quasis[index].value.cooked ?? '';
      if (index < node.expressions.length) {
        const value = evaluateStatic(node.expressions[index], bindings, seen);
        text += value.dynamic || !value.text ? '${dynamic}' : value.text;
        dynamic ||= value.dynamic || !value.text;
      }
    }
    return { text, dynamic };
  }
  if (node.type === 'ArrayExpression') {
    const values = node.elements.map(item => evaluateStatic(item, bindings, seen));
    return { text: values.map(item => item.text).join(' '), dynamic: values.some(item => item.dynamic) };
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = evaluateStatic(node.left, bindings, seen);
    const right = evaluateStatic(node.right, bindings, seen);
    return { text: `${left.text}${right.text}`, dynamic: left.dynamic || right.dynamic };
  }
  if (node.type === 'Identifier' && bindings.has(node.name) && !seen.has(node.name)) {
    const nextSeen = new Set(seen).add(node.name);
    return evaluateStatic(bindings.get(node.name), bindings, nextSeen);
  }
  if (node.type === 'ObjectExpression') {
    const values = node.properties.map(item => evaluateStatic(item.value, bindings, seen));
    return { text: values.map(item => item.text).join(' '), dynamic: values.some(item => item.dynamic) };
  }
  return { text: '${dynamic}', dynamic: true };
}

function sqlEvidence(text) {
  if (!/\b(?:UPDATE|INSERT\s+INTO|REPLACE\s+INTO)\b/i.test(text)) return [];
  return [...EVIDENCE_FIELDS].filter(field => new RegExp(`\\b${field}\\b`, 'i').test(text)).sort();
}

function commandSignature(text) {
  return String(text || '')
    .replaceAll('\\', '/')
    .replace(/\$\{dynamic\}/g, '<dynamic>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function stableId(entry) {
  const identity = [entry.file, entry.enclosingSymbol, entry.mutationClass, entry.primitive, entry.signature, entry.semanticOrdinal].join('|');
  return `pa-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function analyzeFile(root, file) {
  const source = readFileSync(file, 'utf8');
  let ast;
  try {
    ast = parse(source, {
      ecmaVersion: 'latest',
      sourceType: extname(file).toLowerCase() === '.cjs' ? 'script' : 'module',
      loc: true,
      range: true,
      allowHashBang: true,
      ecmaFeatures: { globalReturn: true },
    });
  } catch (error) {
    throw new Error(`${normalizedPath(root, file)}:${error.lineNumber || '?'} AST parse failed: ${error.message}`);
  }
  const bindings = new Map();
  const aliases = new Map();
  const entries = [];
  const callers = [];
  const filePath = normalizedPath(root, file);

  function emit({ mutationClass, node, symbol, primitive, signature, evidence = [], unresolved = false }) {
    entries.push({
      mutationClass,
      file: filePath,
      line: node.loc.start.line,
      column: node.loc.start.column + 1,
      enclosingSymbol: symbol,
      primitive: aliases.get(primitive) || primitive,
      signature: commandSignature(signature),
      evidenceWritten: [...new Set(evidence)].sort(),
      unresolved,
    });
  }

  function walk(node, parent = null, symbolStack = ['<module>']) {
    if (!node || typeof node !== 'object') return;
    const isFunction = /Function/.test(node.type) || node.type === 'MethodDefinition';
    const nextStack = isFunction ? [...symbolStack, functionName(node, parent)] : symbolStack;
    const symbol = nextStack.at(-1);

    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) bindings.set(node.id.name, node.init);
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers || []) {
        const local = specifier.local?.name;
        const imported = specifier.imported?.name || specifier.local?.name;
        if (local) aliases.set(local, `${node.source.value}#${imported}`);
      }
    }
    if (node.type === 'VariableDeclarator' && node.init?.type === 'CallExpression' && calleeName(node.init.callee) === 'require') {
      const moduleName = evaluateStatic(node.init.arguments[0], bindings).text;
      if (node.id?.type === 'ObjectPattern') {
        for (const property of node.id.properties || []) aliases.set(property.value?.name, `${moduleName}#${property.key?.name}`);
      } else if (node.id?.type === 'Identifier') aliases.set(node.id.name, moduleName);
    }

    if (node.type === 'CallExpression') {
      const callee = calleeName(node.callee);
      const primitive = callee.split('.').at(-1) || callee || '<dynamic-call>';
      const evaluated = node.arguments.map(argument => evaluateStatic(argument, bindings));
      const combined = evaluated.map(item => item.text).join(' ');
      const dynamic = evaluated.some(item => item.dynamic);
      const explicitGitBinary = /(?:^|\.)(?:execFile|execFileSync|execFileAsync|spawn|spawnSync)$/i.test(callee)
        && /(?:^|\s)git(?:\.exe)?(?:\s|$)/i.test(combined);
      const looksGitExecutor = GIT_EXECUTOR_RE.test(callee)
        && (!GENERIC_PROCESS_EXECUTOR_RE.test(callee) || explicitGitBinary);
      const gitCapable = looksGitExecutor || explicitGitBinary;
      let mutationDetected = false;
      if (gitCapable) {
        for (const [mutationClass, pattern] of GIT_MUTATIONS) {
          if (!pattern.test(combined)) continue;
          if (mutationClass === 'GIT_PUSH' && /(?:^|\s)stash\s+push(?:\s|$)/i.test(combined)) continue;
          if (mutationClass === 'GIT_REF_WRITE' && /(?:^|\s)branch\s+(?:-r|-a|--all|--contains|--list|--show-current)(?:\s|$)/i.test(combined)) continue;
          if (mutationClass === 'GIT_INTEGRATION' && /(?:^|\s)(?:merge|rebase|cherry-pick)\s+--abort(?:\s|$)/i.test(combined)) continue;
          emit({ mutationClass, node, symbol, primitive: callee, signature: combined });
          mutationDetected = true;
          if (mutationClass === 'GIT_INTEGRATION' && /run.?branch|refs\/heads\/run|cherry-pick|--no-ff/i.test(`${symbol} ${combined}`)) {
            emit({ mutationClass: 'RUN_BRANCH_LANDING', node, symbol, primitive: callee, signature: combined });
          }
        }
        const staticCommandText = combined.replace(/\$\{dynamic\}/g, ' ').replace(/\s+/g, ' ').trim();
        const knownGitCommand = /(?:^|\s)(?:rev-parse|rev-list|merge-base|status|diff|diff-tree|show|show-ref|log|config|cat-file|ls-tree|ls-files|cherry|patch-id|for-each-ref|remote|fetch|worktree|add|write-tree|commit-tree|bundle|clean|rm|restore|checkout-index|hash-object|notes|stash)(?:\s|$)/i.test(staticCommandText);
        if (!mutationDetected && dynamic && !knownGitCommand && PUBLICATION_CONTEXT_RE.test(`${filePath} ${symbol} ${callee}`)) {
          emit({ mutationClass: 'DYNAMIC_GIT_WRITER', node, symbol, primitive: callee, signature: combined, unresolved: true });
        }
      }

      const evidence = sqlEvidence(combined);
      if (evidence.length) {
        const identity = evidence.filter(field => !['status', 'verdict', 'report_status', 'terminal_reason'].includes(field));
        const terminal = evidence.filter(field => ['status', 'verdict', 'report_status', 'terminal_reason'].includes(field));
        if (identity.length) emit({ mutationClass: 'PUBLICATION_IDENTITY_WRITE', node, symbol, primitive: callee, signature: combined, evidence: identity });
        if (terminal.length && PUBLICATION_CONTEXT_RE.test(`${filePath} ${symbol}`)) {
          emit({ mutationClass: 'TERMINAL_PUBLICATION_WRITE', node, symbol, primitive: callee, signature: combined, evidence: terminal });
        }
      }

      if (callee) callers.push({ caller: symbol, callee: primitive, file: filePath, line: node.loc.start.line });
    }

    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'range', 'tokens', 'comments'].includes(key)) continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) walk(child, node, nextStack);
      } else if (value?.type) {
        walk(value, node, nextStack);
      }
    }
  }

  walk(ast);
  return { entries, callers };
}

function attachStableIdentity(rawEntries) {
  const counts = new Map();
  return rawEntries
    .sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.mutationClass.localeCompare(right.mutationClass))
    .map(entry => {
      const semantic = [entry.file, entry.enclosingSymbol, entry.mutationClass, entry.primitive, entry.signature].join('|');
      const semanticOrdinal = (counts.get(semantic) || 0) + 1;
      counts.set(semantic, semanticOrdinal);
      const withOrdinal = { ...entry, semanticOrdinal };
      return { id: stableId(withOrdinal), ...withOrdinal };
    });
}

function loadManifest(path) {
  if (!existsSync(path)) return { schemaVersion: 1, entries: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
    throw new Error(`Disposition manifest is invalid: ${path}`);
  }
  return parsed;
}

function callerPath(entry, callers) {
  const direct = callers
    .filter(call => call.callee === entry.enclosingSymbol && !(call.file === entry.file && call.caller === entry.enclosingSymbol))
    .map(call => `${call.file}#${call.caller}`)
    .sort();
  return direct.length ? direct : [`${entry.file}#${entry.enclosingSymbol}`];
}

function applyDispositions(entries, manifest, callers) {
  return entries.map(entry => {
    const reviewed = manifest.entries[entry.id] || null;
    return {
      ...entry,
      repositorySerializationDomain: reviewed?.repositorySerializationDomain || 'UNREVIEWED',
      currentCallerPath: reviewed?.currentCallerPath || callerPath(entry, callers),
      currentEvidenceWritten: reviewed?.currentEvidenceWritten || entry.evidenceWritten,
      canAdvanceGit: reviewed?.canAdvanceGit ?? ['GIT_REF_WRITE', 'GIT_INTEGRATION', 'RUN_BRANCH_LANDING', 'DYNAMIC_GIT_WRITER'].includes(entry.mutationClass),
      canPush: reviewed?.canPush ?? entry.mutationClass === 'GIT_PUSH',
      canTerminalize: reviewed?.canTerminalize ?? entry.mutationClass === 'TERMINAL_PUBLICATION_WRITE',
      bypassesSerializedPublicationQueue: reviewed?.bypassesSerializedPublicationQueue ?? false,
      targetDisposition: reviewed?.targetDisposition || null,
      rationale: reviewed?.rationale || null,
      verificationOwner: reviewed?.verificationOwner || null,
      authorityDestination: reviewed?.authorityDestination || null,
      reviewedDynamicDisposition: reviewed?.reviewedDynamicDisposition === true,
    };
  });
}

function validate(entries, manifest) {
  const errors = [];
  const detectedIds = new Set(entries.map(entry => entry.id));
  for (const entry of entries) {
    if (!DISPOSITIONS.has(entry.targetDisposition)) errors.push(`${entry.id} ${entry.file}:${entry.line} has no reviewed target disposition`);
    if (!entry.rationale) errors.push(`${entry.id} ${entry.file}:${entry.line} has no binding-spec rationale`);
    if (!entry.verificationOwner) errors.push(`${entry.id} ${entry.file}:${entry.line} has no verification owner/test`);
    if (entry.repositorySerializationDomain === 'UNREVIEWED') errors.push(`${entry.id} ${entry.file}:${entry.line} has no reviewed serialization domain`);
    if (entry.unresolved && !entry.reviewedDynamicDisposition) errors.push(`${entry.id} ${entry.file}:${entry.line} is an unresolved dynamic writer without explicit reviewed disposition`);
  }
  for (const [id, reviewed] of Object.entries(manifest.entries).sort()) {
    if (!detectedIds.has(id) && reviewed.deletionDecision !== true) errors.push(`${id} disappeared from the AST census without an explicit deletion decision`);
  }
  const authorities = new Map();
  for (const entry of entries) {
    if (entry.targetDisposition !== 'KEEP_INSIDE_AUTHORITY' || (!entry.canAdvanceGit && !entry.canPush)) continue;
    const domain = entry.repositorySerializationDomain;
    const destinations = authorities.get(domain) || new Set();
    destinations.add(entry.authorityDestination || `${entry.file}#${entry.enclosingSymbol}`);
    authorities.set(domain, destinations);
  }
  for (const [domain, destinations] of authorities) {
    if (destinations.size > 1) errors.push(`serialization domain ${domain} has multiple approved publication authorities: ${[...destinations].sort().join(', ')}`);
  }
  return errors;
}

function renderHumanReport(census, findings = '') {
  const lines = [
    '# Single Publication Authority Phase 0 — Executable Writer Census',
    '',
    `AST parser: ${census.parser.name} ${census.parser.version}. Production roots: ${census.productionRoots.map(item => `\`${item}\``).join(', ')}.`,
    '',
    `Detected ${census.summary.totalEntries} mutation sites across ${census.summary.filesWithEntries} files. Guard errors: ${census.guard.errors.length}.`,
    '',
  ];
  const groups = new Map();
  for (const entry of census.entries) {
    const list = groups.get(entry.mutationClass) || [];
    list.push(entry);
    groups.set(entry.mutationClass, list);
  }
  for (const mutationClass of [...groups.keys()].sort()) {
    lines.push(`## ${mutationClass}`, '');
    for (const entry of groups.get(mutationClass)) {
      lines.push(`### ${entry.id} — \`${entry.file}:${entry.line}\``, '');
      lines.push(`- Enclosing symbol: \`${entry.enclosingSymbol}\``);
      lines.push(`- Primitive/delegate: \`${entry.primitive}\``);
      lines.push(`- Serialization domain: ${entry.repositorySerializationDomain}`);
      lines.push(`- Caller path: ${entry.currentCallerPath.map(item => `\`${item}\``).join(' → ')}`);
      lines.push(`- Evidence: ${entry.currentEvidenceWritten.length ? entry.currentEvidenceWritten.map(item => `\`${item}\``).join(', ') : 'none'}`);
      lines.push(`- Capabilities: advance Git=${entry.canAdvanceGit}; push=${entry.canPush}; terminalize=${entry.canTerminalize}; bypasses serialized queue=${entry.bypassesSerializedPublicationQueue}`);
      lines.push(`- Disposition: **${entry.targetDisposition || 'UNREVIEWED'}**`);
      lines.push(`- Rationale: ${entry.rationale || 'UNREVIEWED'}`);
      lines.push(`- Verification owner/test: ${entry.verificationOwner || 'UNREVIEWED'}`, '');
    }
  }
  if (census.guard.errors.length) {
    lines.push('## Guard failures', '', ...census.guard.errors.map(error => `- ${error}`), '');
  }
  if (String(findings || '').trim()) lines.push(String(findings).trim());
  return `${lines.join('\n').replace(/\n+$/g, '')}\n`;
}

export function buildPublicationAuthorityCensus(options = {}) {
  const root = resolve(options.root || process.cwd());
  const roots = options.roots || DEFAULT_ROOTS;
  const manifestPath = resolve(root, options.manifest || 'context/audits/evidence/single-publication-authority-phase0-dispositions.json');
  const files = collectFiles(root, roots);
  const rawEntries = [];
  const callers = [];
  for (const file of files) {
    const analyzed = analyzeFile(root, file);
    rawEntries.push(...analyzed.entries);
    callers.push(...analyzed.callers);
  }
  const manifest = loadManifest(manifestPath);
  const entries = applyDispositions(attachStableIdentity(rawEntries), manifest, callers);
  const errors = validate(entries, manifest);
  const filesWithEntries = new Set(entries.map(entry => entry.file)).size;
  return {
    schemaVersion: 1,
    sourceRevision: options.sourceRevision || null,
    parser: { name: 'espree', version: '10.x (repository ESLint dependency)' },
    productionRoots: roots,
    excludedKinds: ['comments', 'tests', 'fixtures', 'generated files', 'vendor', 'QA and smoke scripts'],
    summary: {
      totalEntries: entries.length,
      filesScanned: files.length,
      filesWithEntries,
      unresolvedDynamicWriters: entries.filter(entry => entry.unresolved).length,
      mutationClasses: Object.fromEntries([...new Set(entries.map(entry => entry.mutationClass))].sort().map(kind => [kind, entries.filter(entry => entry.mutationClass === kind).length])),
      dispositions: Object.fromEntries([...DISPOSITIONS].sort().map(kind => [kind, entries.filter(entry => entry.targetDisposition === kind).length])),
    },
    guard: { passed: errors.length === 0, errors },
    entries,
  };
}

function sourceRevision(root) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase();
  } catch {
    return null;
  }
}

function revisionIsAncestor(root, revision) {
  if (!revision) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', revision, 'HEAD'], {
      cwd: root, windowsHide: true, stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function main() {
  const options = parseArgs(process.argv);
  const census = buildPublicationAuthorityCensus({ ...options, sourceRevision: sourceRevision(options.root) });
  const json = `${JSON.stringify(census, null, 2)}\n`;
  const findings = existsSync(options.findings) ? readFileSync(options.findings, 'utf8') : '';
  const report = renderHumanReport(census, findings);
  if (options.write) {
    writeFileSync(options.json, json);
    writeFileSync(options.report, report);
  }
  if (options.check) {
    if (!existsSync(options.json)) census.guard.errors.push(`committed census JSON is missing: ${normalizedPath(options.root, options.json)}`);
    else {
      const committed = JSON.parse(readFileSync(options.json, 'utf8'));
      if (!revisionIsAncestor(options.root, committed.sourceRevision)) {
        census.guard.errors.push('committed census source revision is not an ancestor of the checked revision');
      }
      const comparableCensus = {
        ...census,
        sourceRevision: committed.sourceRevision,
        summary: { ...census.summary, filesScanned: committed.summary.filesScanned },
      };
      if (JSON.stringify(comparableCensus) !== JSON.stringify(committed)) {
        census.guard.errors.push('committed census JSON differs from deterministic AST regeneration');
      }
    }
    if (census.guard.errors.length) {
      for (const error of census.guard.errors) console.error(`CENSUS_GUARD: ${error}`);
      process.exitCode = 1;
    }
  }
  if (options.stdout || (!options.write && !options.check)) process.stdout.write(json);
  else process.stdout.write(`publication-authority census: ${census.entries.length} entries, ${census.guard.errors.length} guard error(s)\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
