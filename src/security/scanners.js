import { createHash } from 'node:crypto';
import { spawn } from '../managed-child-process.js';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ts from 'typescript';

import { PATTERNS } from '../apollo/secret-scan.js';
import { classifySecrets } from './secret-classifier.js';
import { runGitInWorker } from '../git-executor.js';
import { resolveSecurityNpmCommand, SECURITY_NPM_AUDIT_ARGS } from './commands.js';
import { auditPythonRequirements } from './python-dependencies.js';
import { auditOsvLockfile, osvLockfileFormat, OSV_SUPPORTED_LOCKFILES } from './osv-dependencies.js';
import { scanConfig } from './config-checks.js';
import { analyzeRouteSource, parseMiddlewareSource } from './route-analysis.js';
import { readSecurityFile } from './safety.js';
import { containerForLine, extractSemanticContainers, parseSemanticSource, semanticFingerprint } from './semantic.js';
import { createSecurityKnownValueRedactor } from './vault-matcher.js';
import { vaultCoverageState, withholdSecuritySourceEvidence } from '../modules/security-coverage.js';
import { compareSecurityPaths, isLikelyBinaryAssetPath } from './file-priority.js';
import { packagedSecurityToolRulePath } from './toolchain-resolver.js';

const IGNORED_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build', 'out',
  '.next', '.nuxt', '.turbo', '.cache', '.orbit', '.worktrees', 'coverage', 'test-results',
]);
const DEFAULT_LIMITS = Object.freeze({ maxFiles: 2_000, maxFileBytes: 512_000, maxBytes: 16_000_000, maxCommandOutputBytes: 4_000_000, commandTimeoutMs: 45_000 });
const SEVERITY_ORDER = { urgent: 0, important: 1, smaller: 2 };
const SECRET_COPY = {
  'aws-access-key': ['AWS access key in source code', 'Remove it from the repository and rotate the key.'],
  'github-pat': ['GitHub access token in source code', 'Revoke the token, remove it from history, and create a replacement.'],
  'github-fine-grained-pat': ['GitHub access token in source code', 'Revoke the token, remove it from history, and create a replacement.'],
  'slack-token': ['Slack token in source code', 'Revoke the token and create a replacement.'],
  'stripe-live-key': ['Stripe live key in source code', 'Roll the live key in Stripe and remove it from the repository.'],
  'google-api-key': ['Google API key in source code', 'Restrict or rotate the key and remove it from the repository.'],
  'private-key-header': ['Private key in source code', 'Replace the key and remove the committed copy.'],
  'env-style-secret': ['Password or token in source code', 'Move it to a secret store, rotate it, and remove it from the repository.'],
};
// Some shared redaction patterns identify sensitive-looking context rather
// than credentials. They remain available to mask output, but must never
// create Security findings by themselves.
const SECRET_DETECTION_PATTERNS = PATTERNS.filter((pattern) => pattern.label !== 'orbit-path');

function limitsFor(options = {}) { return { ...DEFAULT_LIMITS, ...(options.limits || {}) }; }
function normalizeRelative(value) { return value.split(path.sep).join('/'); }
function hashIdentity(parts) { return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32); }
function hashEvidence(parts) { return createHash('sha256').update(parts.join('\0')).digest('hex'); }
function coverage(scanner, relativePath, status, reason, metadata) {
  const record = { id: `${scanner}:${relativePath}`, scanner, path: relativePath, status };
  if (reason) record.reason = reason;
  if (metadata) record.metadata = metadata;
  return record;
}
function cancelled(signal) { return Boolean(signal?.aborted); }
function progress(onProgress, value) { try { onProgress?.(value); } catch { /* reporting is best effort */ } }
function scanLimitReason(relativePath, limit = {}) {
  if (limit.kind === 'file_bytes') return `file exceeds ${limit.limit} byte bound`;
  if (limit.kind === 'total_bytes') return `scan byte budget could not include ${relativePath}`;
  return `scan limit reached before ${relativePath}`;
}
function createLimitReporter(scanner, records, { exactOversized = 12 } = {}) {
  const counts = { files: 0, total_bytes: 0, file_bytes: 0 };
  let shownOversized = 0;
  return {
    note(relativePath, limit = {}) {
      const kind = Object.hasOwn(counts, limit.kind) ? limit.kind : 'files';
      counts[kind] += 1;
      if (kind === 'file_bytes' && shownOversized < exactOversized) {
        shownOversized += 1;
        records.push(coverage(scanner, relativePath, 'gap', scanLimitReason(relativePath, limit), { limit: limit.limit, size: limit.size }));
      }
    },
    flush() {
      const hiddenOversized = Math.max(0, counts.file_bytes - shownOversized);
      const omitted = counts.files + counts.total_bytes + hiddenOversized;
      if (!omitted) return;
      records.push(coverage(scanner, '[remaining lower-priority files]', 'gap', `${omitted} additional lower-priority file${omitted === 1 ? '' : 's'} could not fit within the bounded scan.`, {
        fileCountLimit: counts.files,
        byteBudget: counts.total_bytes,
        oversized: hiddenOversized,
      }));
    },
  };
}
function selectedPath(relativePath, scope) {
  if (!scope?.paths) return true;
  const wanted = Array.isArray(scope.paths) ? scope.paths : [scope.paths];
  return !wanted.length || wanted.some((entry) => {
    const normalized = normalizeRelative(String(entry)).replace(/^\.\//, '').replace(/\/$/, '');
    return relativePath === normalized || relativePath.startsWith(`${normalized}/`);
  });
}
function explicitlySelected(relativePath, scope) {
  if (!scope?.paths) return false;
  const wanted = Array.isArray(scope.paths) ? scope.paths : [scope.paths];
  return wanted.some((entry) => {
    const normalized = normalizeRelative(String(entry)).replace(/^\.\//, '').replace(/\/$/, '');
    return relativePath === normalized || relativePath.startsWith(`${normalized}/`);
  });
}
function canDescend(relativePath, scope) {
  if (!scope?.paths) return true;
  const wanted = Array.isArray(scope.paths) ? scope.paths : [scope.paths];
  if (!wanted.length || relativePath === '') return true;
  return wanted.some((entry) => {
    const normalized = normalizeRelative(String(entry)).replace(/^\.\//, '').replace(/\/$/, '');
    return normalized === relativePath || normalized.startsWith(`${relativePath}/`) || relativePath.startsWith(`${normalized}/`);
  });
}
function selectedRule(ruleId, scope) {
  if (!scope?.rules) return true;
  const wanted = Array.isArray(scope.rules) ? scope.rules : [scope.rules];
  return wanted.map(String).includes(ruleId);
}
function scopeTargets(scope) {
  if (!scope?.paths) return [];
  const paths = Array.isArray(scope.paths) ? scope.paths : [scope.paths];
  return paths.map((entry) => normalizeRelative(String(entry)).replace(/^\.\//, '').replace(/\/$/, '')).filter(Boolean);
}
function scopeTargetCovered(target, records) {
  return records.some((record) => record.path === target || record.path.startsWith(`${target}/`));
}

async function readBounded(root, relativePath, maxBytes) {
  // Keep all scanner reads behind the canonical reader.  A stat followed by
  // handle.readFile() is not a byte bound: a file can grow after stat and
  // readFile allocates for the new size.  readSecurityFile opens the checked
  // inode, reads at most maxBytes, and verifies the path and inode again.
  const result = await readSecurityFile(root, relativePath, { maxBytes, allowBinary: true });
  const buffer = result.buffer || Buffer.from(result.content, 'utf8');
  return { buffer, size: buffer.length };
}

const SAST_SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/i;
const BUNDLED_SAST_RULE_PREFIX = /(?:^|\.)((?:orbit)\.security\.[A-Za-z0-9_.-]+)$/;
const SENSITIVE_CONSOLE_NAMES = new Set(['password', 'passwd', 'token', 'apikey', 'api_key', 'secret', 'credential', 'accesstoken', 'refreshtoken']);

function normalizeSemgrepRuleId(value) {
  const raw = String(value || 'semgrep:unknown');
  const bundled = raw.match(BUNDLED_SAST_RULE_PREFIX);
  return bundled ? bundled[1] : raw.startsWith('orbit.security.') ? raw : `semgrep:${raw.slice(0, 240)}`;
}

function standaloneSensitiveConsole({ relativePath, text, line } = {}) {
  const parsed = parseSemanticSource({ relativePath, text });
  if (!parsed.sourceFile || parsed.diagnostics.length) return false;
  let match = false;
  const visit = (node) => {
    if (match) return;
    if (ts.isExpressionStatement(node)) {
      const startLine = parsed.sourceFile.getLineAndCharacterOfPosition(node.getStart(parsed.sourceFile)).line + 1;
      if (startLine === line && ts.isCallExpression(node.expression) && node.expression.arguments.length === 1 && ts.isPropertyAccessExpression(node.expression.expression)) {
        const receiver = node.expression.expression.expression;
        const method = node.expression.expression.name;
        const identifier = node.expression.arguments[0];
        if (ts.isIdentifier(receiver) && receiver.text === 'console' && ts.isIdentifier(method) && /^(?:log|debug)$/.test(method.text) && ts.isIdentifier(identifier) && SENSITIVE_CONSOLE_NAMES.has(identifier.text.toLowerCase()) && (ts.isBlock(node.parent) || ts.isSourceFile(node.parent))) match = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return match;
}

function relativeMaterializedPath(value, materializedRoot) {
  const raw = String(value || '');
  if (!raw) return null;
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(materializedRoot, raw);
  const relativePath = normalizeRelative(path.relative(materializedRoot, absolute));
  if (!relativePath || relativePath === '..' || relativePath.startsWith('../') || path.isAbsolute(relativePath)) return null;
  return relativePath;
}

function sourceLineAt(text, line) {
  if (typeof text !== 'string') return null;
  const index = Math.max(0, Number(line) - 1);
  const value = text.split(/\r?\n/)[index];
  return value === undefined ? null : value;
}

function semgrepErrorType(error) {
  const type = Array.isArray(error?.type) ? error.type[0] : error?.type;
  return String(type || 'scan error').replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 80) || 'scan error';
}

function semgrepErrorCoverage(error, materializedRoot, materializedFiles) {
  const rawPath = error?.path || error?.file || error?.target;
  const relativePath = relativeMaterializedPath(rawPath, materializedRoot);
  if (!relativePath || !materializedFiles.has(relativePath)) return null;
  const type = semgrepErrorType(error);
  return coverage('sast', relativePath, 'gap', `Semgrep reported a ${type} while scanning this file.`, { engine: 'semgrep', errorType: type });
}

async function materializeSastFiles(root, { signal, scope, limits, includedPaths, onProgress }) {
  const materializedRoot = await fs.mkdtemp(path.join(tmpdir(), 'orbit-security-sast-'));
  const files = new Set(); const seen = new Set(); const coverageRecords = []; let issue = false;
  const addGap = (relativePath, reason) => { issue = true; coverageRecords.push(coverage('sast', relativePath || '.', 'gap', reason)); };
  const limitReporter = createLimitReporter('sast', coverageRecords);
  try {
    const walk = await walkFiles(root, {
      signal, scope, limits, includedPaths, acceptFile: relativePath => SAST_SOURCE_EXTENSIONS.test(relativePath),
      onSymlink: async (relativePath) => addGap(relativePath, 'symlink skipped; target was not scanned'),
      onError: async (relativePath, error) => addGap(relativePath, `read failed: ${error.code || 'error'}`),
      onLimit: async (relativePath, limit) => { issue = true; limitReporter.note(relativePath, limit); },
      onFile: async (absolute, relativePath) => {
        seen.add(relativePath);
        if (!SAST_SOURCE_EXTENSIONS.test(relativePath)) return;
        progress(onProgress, { scanner: 'sast', path: relativePath });
        let read;
        try { read = await readSecurityFile(root, relativePath, { maxBytes: limits.maxFileBytes, allowBinary: true }); }
        catch (error) { addGap(relativePath, `read failed: ${error.code || 'error'}`); return; }
        const buffer = read.buffer || Buffer.from(read.content, 'utf8');
        if (buffer.includes(0)) { coverageRecords.push(coverage('sast', relativePath, 'not_applicable', 'binary file')); return; }
        const destination = path.join(materializedRoot, relativePath);
        try {
          await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
          await fs.writeFile(destination, buffer, { mode: 0o600 });
          files.add(relativePath);
        } catch (error) { addGap(relativePath, `materialization failed: ${error.code || 'error'}`); }
      },
    });
    limitReporter.flush();
    if (walk.cancelled) addGap('.', 'cancelled before the remaining files were materialized');
    const targets = scopeTargets(scope);
    for (const target of targets) {
      if (!seen.has(target) && ![...seen].some((item) => item.startsWith(`${target}/`))) {
        const existingGap = coverageRecords.some((entry) => entry.path === target && entry.status === 'gap');
        if (!existingGap) addGap(target, 'scoped path was not found under the registered root');
      }
    }
    return { materializedRoot, files, seen, coverageRecords, issue, cancelled: Boolean(walk.cancelled) };
  } catch (error) {
    await fs.rm(materializedRoot, { recursive: true, force: true });
    throw error;
  }
}

async function walkFiles(root, { signal, scope, limits, includedPaths = null, acceptFile = () => true, budgetFile = () => true, onFile, onSymlink, onError, onLimit }) {
  const queue = [root]; const candidates = []; let fileCount = 0; let byteCount = 0;
  while (queue.length) {
    if (cancelled(signal)) return { cancelled: true, fileCount, byteCount };
    queue.sort((left, right) => compareSecurityPaths(normalizeRelative(path.relative(root, left)), normalizeRelative(path.relative(root, right))));
    const directory = queue.shift(); let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch (error) { await onError(normalizeRelative(path.relative(root, directory)) || '.', error); continue; }
    entries.sort((left, right) => compareSecurityPaths(
      normalizeRelative(path.relative(root, path.join(directory, left.name))),
      normalizeRelative(path.relative(root, path.join(directory, right.name))),
    ));
    for (const entry of entries) {
      if (cancelled(signal)) return { cancelled: true, fileCount, byteCount };
      const absolute = path.join(directory, entry.name); const relativePath = normalizeRelative(path.relative(root, absolute));
      if (entry.isSymbolicLink()) { await onSymlink(relativePath); continue; }
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name) && canDescend(relativePath, scope)) queue.push(absolute);
        continue;
      }
      if (!entry.isFile() || !selectedPath(relativePath, scope) || (includedPaths && !includedPaths.has(relativePath)) || !acceptFile(relativePath)) continue;
      candidates.push({ absolute, relativePath });
    }
  }
  candidates.sort((left, right) => compareSecurityPaths(left.relativePath, right.relativePath));
  for (const candidate of candidates) {
    if (cancelled(signal)) return { cancelled: true, fileCount, byteCount };
    const { absolute, relativePath } = candidate;
    let stat;
    try { stat = await fs.stat(absolute); } catch (error) { await onError(relativePath, error); continue; }
    const chargeBudget = budgetFile(relativePath);
    if (chargeBudget && fileCount >= limits.maxFiles) { await onLimit(relativePath, { kind:'files', limit:limits.maxFiles }); continue; }
    if (chargeBudget && stat.size > limits.maxFileBytes) { await onLimit(relativePath, { kind:'file_bytes', limit:limits.maxFileBytes, size:stat.size }); continue; }
    if (chargeBudget && byteCount + stat.size > limits.maxBytes) { await onLimit(relativePath, { kind:'total_bytes', limit:limits.maxBytes, size:stat.size }); continue; }
    if (chargeBudget) { fileCount += 1; byteCount += stat.size; }
    await onFile(absolute, relativePath, stat);
  }
  return { fileCount, byteCount, candidateCount: candidates.length };
}

function clonePattern(pattern) { return new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`); }
function safeLabel(value, fallback = 'configured') {
  const label = String(value || fallback).replace(/[^A-Za-z0-9_.:-]+/g, '-').slice(0, 80);
  return label || fallback;
}
function syntheticTestPath(relativePath) {
  return /(?:^|\/)(?:tests?|fixtures?|__tests__|__fixtures__)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i.test(relativePath);
}
function normalizeKnownSecrets(values) {
  if (!Array.isArray(values)) return [];
  return values.map((entry) => {
    if (typeof entry === 'string') {
      return { value: entry, provider: 'configured', label: 'entry' };
    }
    if (!entry || typeof entry !== 'object' || typeof entry.value !== 'string') return null;
    const label = typeof entry.label === 'string' && entry.label ? safeLabel(entry.label, 'secret') : 'entry';
    return { value: entry.value, provider: safeLabel(entry.provider, 'configured'), label };
  }).filter((entry) => entry && entry.value.length >= 8);
}
function knownEntriesFromInput(value) {
  if (value === undefined) return [];
  const state = value && !Array.isArray(value) && typeof value === 'object' ? value : { entries: value };
  return normalizeKnownSecrets(state.entries);
}
function redactScannerResult(result, knownSecrets) {
  if (!knownSecrets.length) return result;
  const redactor = createSecurityKnownValueRedactor(knownSecrets);
  const redacted = redactor(result);
  // `scrubSecurity` intentionally masks words such as `secret` in arbitrary
  // text. Preserve the contract's stable structural fields after applying the
  // known-value redactor, while still dropping any field that literally
  // contains a configured value (including a malicious filename or rule id).
  const containsKnown = (value) => typeof value === 'string' && knownSecrets.some((entry) => value.includes(entry.value));
  const restore = (source, target, keys) => {
    if (!source || !target || typeof source !== 'object' || typeof target !== 'object') return;
    for (const key of keys) {
      if (source[key] !== undefined && !containsKnown(source[key])) target[key] = source[key];
    }
  };
  restore(result, redacted, ['status', 'issue', 'cancelled']);
  if (Array.isArray(result.findings) && Array.isArray(redacted.findings)) {
    result.findings.forEach((finding, index) => restore(finding, redacted.findings[index], ['id', 'fingerprint', 'type', 'scanner', 'ruleId', 'severity', 'container']));
    result.findings.forEach((finding, index) => {
      const target = redacted.findings[index]; const sourceOccurrences = finding.occurrences; const targetOccurrences = target?.occurrences;
      if (!Array.isArray(sourceOccurrences) || !Array.isArray(targetOccurrences)) return;
      sourceOccurrences.forEach((occurrence, occurrenceIndex) => restore(occurrence, targetOccurrences[occurrenceIndex], ['path', 'line', 'evidenceHash']));
    });
  }
  if (Array.isArray(result.coverage) && Array.isArray(redacted.coverage)) {
    result.coverage.forEach((entry, index) => restore(entry, redacted.coverage[index], ['id', 'scanner', 'path', 'status']));
  }
  if (Array.isArray(result.surfaces) && Array.isArray(redacted.surfaces)) {
    result.surfaces.forEach((surface, index) => restore(surface, redacted.surfaces[index], ['id', 'path', 'kind', 'method', 'route', 'container', 'auth', 'inventoryOnly']));
  }
  return redacted;
}
function maskSecrets(text, knownSecrets = []) {
  let masked = text;
  for (const pattern of PATTERNS) masked = masked.replace(clonePattern(pattern), `[redacted ${pattern.label}]`);
  for (const secret of [...knownSecrets].sort((left, right) => right.value.length - left.value.length)) {
    masked = masked.split(secret.value).join(`[redacted ${secret.provider} secret]`);
  }
  return masked.slice(0, 1_000);
}
// PATTERNS are JavaScript regexes while `git grep -E` consumes POSIX ERE.
// Keep history scans explicit so JS-only constructs cannot turn into an
// unreported false-clean result or an opaque Git regex failure.
const HISTORY_PATTERN_SOURCES = Object.freeze({
  'bearer-token': 'Bearer[[:space:]]+[A-Za-z0-9._~+/-]+=*',
  'sk-key': 'sk-[A-Za-z0-9_-]{20,}',
  jwt: 'eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+(\\.[A-Za-z0-9_.+/=]*)?',
  'orbit-path': '[.]orbit[/\\\\]',
  'aws-access-key': 'AKIA[0-9A-Z]{16}',
  'github-pat': 'ghp_[A-Za-z0-9]{36,}',
  'github-fine-grained-pat': 'github_pat_[A-Za-z0-9_]{82,}',
  'slack-token': 'xox[baprs]-[A-Za-z0-9-]{10,}',
  'stripe-live-key': 'sk_live_[A-Za-z0-9]{24,}',
  'google-api-key': 'AIza[0-9A-Za-z_-]{35}',
  'private-key-header': '-----BEGIN (RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----',
  'env-style-secret': "^[A-Z_]+_(SECRET|TOKEN|KEY|PASSWORD)[[:space:]]*=[[:space:]]*[\\\"']?[A-Za-z0-9+/=_-]{20,}[\\\"']?$",
});

function historyPatternSource(pattern) {
  if (Object.hasOwn(HISTORY_PATTERN_SOURCES, pattern.label)) return HISTORY_PATTERN_SOURCES[pattern.label];
  const source = String(pattern.re?.source || '');
  if (/[?]<?|\\[sdwDx]|\\x[0-9a-f]{2}|\\p\{|\\P\{/i.test(source)) return null;
  return source;
}

function secretFinding(label, relativePath, occurrences, container = relativePath, custom = {}) {
  const [title, step] = SECRET_COPY[label] || ['Possible secret in source code', 'Rotate the credential and remove it from the repository.'];
  const ruleId = custom.ruleId || label;
  const semanticName = String(container || `file:${normalizeRelative(relativePath)}`);
  const identityContainer = semanticName.startsWith(`${normalizeRelative(relativePath)}::`)
    ? semanticName : `${normalizeRelative(relativePath)}::${semanticName}`;
  const fingerprint = semanticFingerprint({ type: 'secret', ruleId, relativePath, container: identityContainer });
  return {
    id: fingerprint, fingerprint, type: 'secret', scanner: custom.scanner || 'secrets', ruleId, title: custom.title || title,
    impact: 'Anyone who can read this code may be able to use the credential.', severity: 'urgent',
    path: relativePath, container: identityContainer, occurrences,
    remediation: { summary: custom.summary || step, steps: custom.steps || [step], requiresRotation: true, ...(custom.provider ? { provider: custom.provider } : {}) },
  };
}

export async function scanSecrets({ root, signal, onProgress, scope, limits: suppliedLimits, includedPaths = null, knownSecrets: suppliedKnownSecrets, knownSecretsResult } = {}) {
  const limits = limitsFor({ limits: suppliedLimits }); const findingsByKey = new Map(); const coverageRecords = []; let issue = false;
  const knownInput = knownSecretsResult ?? suppliedKnownSecrets;
  const knownRequested = true;
  const knownState = { ...vaultCoverageState(Array.isArray(knownInput) ? { status: 'ready', entries: knownInput } : knownInput),
    entries: Array.isArray(knownInput) ? knownInput : knownInput?.entries };
  const knownSecrets = normalizeKnownSecrets(knownState.entries);
  const finishPath = (relativePath, status, reason) => coverageRecords.push(coverage('secrets', relativePath || '.', status, reason));
  const finishVault = (relativePath, status, reason) => coverageRecords.push(coverage('vault', relativePath || '.', status, reason));
  const secretLimits = createLimitReporter('secrets', coverageRecords);
  const vaultLimits = createLimitReporter('vault', coverageRecords);
  if (knownRequested && knownState.status !== 'ready') { issue = true; finishVault('.', 'gap', knownState.reason || 'Configured secret values were unavailable to the scanner.'); }
  const walk = await walkFiles(root, {
    signal, scope, limits, includedPaths, budgetFile: relativePath => !isLikelyBinaryAssetPath(relativePath),
    onSymlink: async (relativePath) => { issue = true; finishPath(relativePath, 'gap', 'symlink skipped; target was not scanned'); if (knownRequested) finishVault(relativePath, 'gap', 'symlink skipped; configured secret matching could not inspect the target'); },
    onError: async (relativePath, error) => { issue = true; finishPath(relativePath, 'gap', `read failed: ${error.code || 'error'}`); if (knownRequested) finishVault(relativePath, 'gap', 'configured secret matching could not read this path'); },
    onLimit: async (relativePath, limit) => { issue = true; secretLimits.note(relativePath, limit); if (knownRequested) vaultLimits.note(relativePath, limit); },
    onFile: async (absolute, relativePath) => {
      progress(onProgress, { scanner: 'secrets', path: relativePath });
      if (isLikelyBinaryAssetPath(relativePath)) { finishPath(relativePath, 'not_applicable', 'binary asset'); if (knownRequested) finishVault(relativePath, 'not_applicable', 'binary asset'); return; }
      let read;
      try { read = await readBounded(root, relativePath, limits.maxFileBytes); } catch (error) { issue = true; finishPath(relativePath, 'gap', error.code === 'file_limit' ? `file exceeds ${limits.maxFileBytes} byte bound or is binary` : `read failed: ${error.code || 'error'}`); if (knownRequested) finishVault(relativePath, 'gap', 'configured secret matching could not read this path'); return; }
      if (read.buffer.includes(0)) { finishPath(relativePath, 'not_applicable', 'binary file'); if (knownRequested) finishVault(relativePath, 'not_applicable', 'binary file'); return; }
      const text = read.buffer.toString('utf8'); const lines = new Map();
      const semanticContainers = extractSemanticContainers({ relativePath, text });
      const classified = classifySecrets({ text, relativePath, knownSecretsResult: knownState.status === 'ready' ? knownSecrets : knownState });
      for (const match of classified.findings) {
        if (!selectedRule(match.ruleId, scope)) continue;
        if (match.ruleId !== 'known-secret' && syntheticTestPath(relativePath) && !explicitlySelected(relativePath, scope)) continue;
        const container = containerForLine(semanticContainers, match.line, `file:${relativePath}`);
        const key = `${match.ruleId}\0${relativePath}\0${container}`;
        const occurrence = { path: relativePath, line: match.line, evidenceHash: match.evidenceHash, evidence: match.ruleId === 'known-secret' ? '[redacted Vault secret]' : '[redacted credential]' };
        if (!lines.has(key)) lines.set(key, []); lines.get(key).push(occurrence);
      }
      if (knownRequested && knownState.status === 'ready') finishVault(relativePath, 'scanned');
      for (const [key, occurrences] of lines) {
        const [label, itemPath, container] = key.split('\0');
        const finding = label === 'known-secret'
          ? secretFinding(label, itemPath, occurrences, container, { scanner: 'vault', ruleId: label, title: 'Known credential appears in source code', summary: 'Revoke or rotate the configured credential and remove the committed copy.', steps: ['Revoke or rotate this credential with its provider.', 'Remove the configured credential from the repository and history.'] })
          : secretFinding(label, itemPath, occurrences, container);
        const existing = findingsByKey.get(key);
        if (existing) existing.occurrences.push(...finding.occurrences); else findingsByKey.set(key, finding);
      }
      finishPath(relativePath, 'scanned');
    },
  });
  secretLimits.flush();
  if (knownRequested) vaultLimits.flush();
  if (walk.cancelled) { issue = true; finishPath('.', 'gap', 'cancelled before the remaining files were scanned'); if (knownRequested) finishVault('.', 'gap', 'cancelled before configured secret matching finished'); }
  const targets = scopeTargets(scope);
  for (const target of targets) {
    if (!scopeTargetCovered(target, coverageRecords)) { issue = true; finishPath(target, 'gap', 'scoped path was not found under the registered root'); }
    if (knownRequested && !scopeTargetCovered(target, coverageRecords.filter((entry) => entry.scanner === 'vault'))) { issue = true; finishVault(target, 'gap', 'scoped path was not found under the registered root for configured secret matching'); }
  }
  if (!walk.fileCount && !coverageRecords.length && !targets.length) finishPath('.', 'scanned');
  if (knownRequested && knownState.status === 'ready' && !coverageRecords.some((entry) => entry.scanner === 'vault')) finishVault('.', 'scanned', 'no readable source files matched this scope');
  return redactScannerResult({ findings: [...findingsByKey.values()], coverage: coverageRecords, issue, cancelled: Boolean(walk.cancelled) }, knownSecrets);
}

function severity(value, metadata) {
  const preferred = metadata && (metadata.orbit_severity || metadata.orbitSeverity);
  const normalized = String(preferred || value || '').toLowerCase();
  if (['critical', 'high', 'urgent'].includes(normalized)) return 'urgent';
  if (['error', 'moderate', 'medium', 'important'].includes(normalized)) return 'important';
  return 'smaller';
}
function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim(); if (!text) return null;
  try { return JSON.parse(text); } catch { /* npm may prefix JSON with a warning */ }
  const start = text.indexOf('{'); const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}
function safeFixAvailable(value) {
  if (typeof value === 'boolean') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = {};
  if (typeof value.name === 'string' && value.name.length <= 256) result.name = value.name;
  if (typeof value.version === 'string' && value.version.length <= 256) result.version = value.version;
  if (typeof value.isSemVerMajor === 'boolean') result.isSemVerMajor = value.isSemVerMajor;
  return Object.keys(result).length ? result : undefined;
}
function safeDependencyContext(vulnerability, advisory) {
  const context = {};
  const range = typeof vulnerability?.range === 'string' ? vulnerability.range : advisory?.range;
  const currentVersion = typeof vulnerability?.version === 'string'
    ? vulnerability.version
    : (typeof vulnerability?.currentVersion === 'string' ? vulnerability.currentVersion : advisory?.version);
  if (typeof range === 'string' && range.length <= 512) context.range = range;
  if (typeof currentVersion === 'string' && currentVersion.length <= 256) context.currentVersion = currentVersion;
  if (typeof vulnerability?.isDirect === 'boolean') context.isDirect = vulnerability.isDirect;
  return context;
}
function dependencyFinding({ name, advisory, lockPath, severityValue, vulnerability, fixAvailable }) {
  const source = advisory?.source || advisory?.id || advisory?.url || name; const ruleId = `npm:${source}`; const fingerprint = hashIdentity(['cve', ruleId, lockPath, name]);
  const tier = severity(severityValue || advisory?.severity);
  const remediation = { summary: 'Update the dependency to a version that includes the security fix.', steps: ['Review the advisory and update the locked dependency.', 'Run the project tests.'], advisory: advisory?.url || null };
  const normalizedFix = safeFixAvailable(fixAvailable ?? advisory?.fixAvailable ?? vulnerability?.fixAvailable);
  if (normalizedFix !== undefined) remediation.fixAvailable = normalizedFix;
  Object.assign(remediation, safeDependencyContext(vulnerability, advisory));
  return {
    id: fingerprint, fingerprint, type: 'cve', ruleId, title: advisory?.title || `Vulnerable dependency: ${name}`,
    impact: advisory?.overview || advisory?.description || `This dependency has a known ${tier} vulnerability.`, severity: tier,
    path: lockPath, container: name, occurrences: [{ path: lockPath, line: 1, evidence: `${name} (${tier})` }],
    remediation,
  };
}
function parseAuditFindings(audit, lockPath) {
  const findings = [];
  if (audit?.vulnerabilities && typeof audit.vulnerabilities === 'object') {
    for (const [name, vulnerability] of Object.entries(audit.vulnerabilities)) {
      const advisories = (Array.isArray(vulnerability.via) ? vulnerability.via : []).filter((entry) => entry && typeof entry === 'object');
      if (!advisories.length) advisories.push(vulnerability);
      for (const advisory of advisories) findings.push(dependencyFinding({ name, advisory, vulnerability, fixAvailable: vulnerability.fixAvailable, lockPath, severityValue: advisory.severity || vulnerability.severity }));
    }
  } else if (audit?.advisories && typeof audit.advisories === 'object') {
    for (const [id, advisory] of Object.entries(audit.advisories)) findings.push(dependencyFinding({ name: advisory.module_name || advisory.name || `advisory-${id}`, advisory: { ...advisory, source: advisory.source || id }, vulnerability: advisory, fixAvailable: advisory.fixAvailable, lockPath, severityValue: advisory.severity }));
  }
  return findings;
}

export function runBoundedCommand(command, args, { cwd, env, signal, timeoutMs = DEFAULT_LIMITS.commandTimeoutMs, maxOutputBytes = DEFAULT_LIMITS.maxCommandOutputBytes } = {}) {
  if (command === 'git') return runBoundedGit(args, { cwd, signal, timeoutMs, maxOutputBytes });
  return new Promise((resolve) => {
    let child; try { child = spawn(command, args, { cwd, env: { ...process.env, ...(env || {}) }, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) { resolve({ code: null, signal: null, stdout: '', stderr: '', error }); return; }
    const stdout = []; const stderr = []; let bytes = 0; let done = false; let timer;
    const textResult = () => ({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    function finish(value) { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(value); }
    function abort() { try { child.kill('SIGTERM'); } catch { /* exited */ } finish({ ...textResult(), code: null, signal: 'SIGTERM', cancelled: true }); }
    timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* exited */ } finish({ ...textResult(), code: null, signal: 'SIGTERM', timedOut: true }); }, timeoutMs);
    const collect = (target, chunk) => { bytes += chunk.length; if (bytes > maxOutputBytes) { try { child.kill('SIGKILL'); } catch { /* exited */ } finish({ ...textResult(), code: null, signal: 'SIGKILL', error: new Error('command output exceeded bound') }); return; } target.push(chunk); };
    child.stdout.on('data', (chunk) => collect(stdout, chunk)); child.stderr.on('data', (chunk) => collect(stderr, chunk));
    child.on('error', (error) => finish({ ...textResult(), code: null, signal: null, error }));
    child.on('close', (code, signalName) => finish({ ...textResult(), code, signal: signalName }));
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
}
function runBoundedGit(args, { cwd, signal, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve) => {
    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      resolve(value);
    }
    function abort() { finish({ code: null, status: null, signal: 'SIGTERM', stdout: '', stderr: '', cancelled: true }); }
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    runGitInWorker(cwd, args, {
      label: 'security:git-read', encoding: 'utf8', windowsHide: true,
      timeout: timeoutMs, maxBuffer: maxOutputBytes,
    }).then((result) => finish({ ...result, code: result?.status ?? null }), (error) => finish({ code: null, status: null, stdout: '', stderr: '', error }));
  });
}
async function gitPathInventory(root, { signal, limits }) {
  const result = await runBoundedGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    signal,
    timeoutMs: limits.commandTimeoutMs,
    maxOutputBytes: limits.maxCommandOutputBytes,
  });
  if (result.code !== 0 || result.error || result.cancelled) return { includedPaths: null, ignoredPaths: [], trackedPaths: null };
  // Configuration checks judge what is committed, so they need the tracked
  // list on its own: the `--others` query above also reports untracked files,
  // which must never produce a "committed to Git" finding.
  const trackedResult = await runBoundedGit(['ls-files', '-z', '--cached'], {
    cwd: root,
    signal,
    timeoutMs: limits.commandTimeoutMs,
    maxOutputBytes: limits.maxCommandOutputBytes,
  });
  const ignored = await runBoundedGit([
    // Keep ignored-path evidence bounded at the Git query itself. Enumerating
    // every ignored dependency/cache file can fill the command buffer before
    // a root credential file such as .mcp.json is observed. Root files plus
    // credential-shaped nested files are enough to explain exclusion without
    // reading or persisting entire ignored trees.
    'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--',
    ':(top,glob)*', ':(glob)**/.env*', ':(glob)**/.mcp.json',
    ':(glob)**/credential*', ':(glob)**/secret*',
  ], {
    cwd: root,
    signal,
    timeoutMs: limits.commandTimeoutMs,
    maxOutputBytes: limits.maxCommandOutputBytes,
  });
  return {
    includedPaths: new Set(result.stdout.split('\0').filter(Boolean).map(normalizeRelative)),
    trackedPaths: trackedResult.code === 0 && !trackedResult.error && !trackedResult.cancelled
      ? new Set(trackedResult.stdout.split('\0').filter(Boolean).map(normalizeRelative))
      : null,
    ignoredPaths: ignored.code === 0 && !ignored.error && !ignored.cancelled
      ? ignored.stdout.split('\0').filter(Boolean).map(normalizeRelative)
        .filter((relativePath) => !relativePath.endsWith('/')
          && !relativePath.split('/').some((part) => IGNORED_DIRECTORIES.has(part)))
        .slice(0, Math.min(limits.maxFiles, 200))
      : [],
  };
}
async function invokeCommand(runCommand, command, args, options) {
  try {
    const value = await (runCommand ? runCommand({ command, args, ...options }) : runBoundedCommand(command, args, options));
    return { ...(value || {}), stdout: String(value?.stdout || ''), stderr: String(value?.stderr || ''), code: value?.code ?? value?.status ?? null };
  } catch (error) { return { stdout: '', stderr: '', code: null, error }; }
}
function isPythonRequirementsPath(relativePath) {
  const basename = path.basename(relativePath);
  return basename === 'requirements.txt'
    || /^requirements-[^/]+\.txt$/i.test(basename)
    || /(?:^|\/)requirements\/[^/]+\.txt$/i.test(relativePath);
}

// Manifests Orbit deliberately does not treat as an active dependency list.
// go.sum records checksums for modules that may not be in the selected build
// graph, and go.mod records requirements rather than resolved versions, so
// neither can stand in for the resolved graph.
const UNSUPPORTED_DEPENDENCY_MANIFESTS = new Map([
  ['pyproject.toml', 'pyproject.toml declares requirements rather than resolved versions; the project lockfile is the audited surface.'],
  ['Pipfile', 'Pipfile declares requirements rather than resolved versions; Pipfile.lock is the audited surface.'],
  ['go.mod', 'go.mod records module requirements rather than the resolved build graph, so it is not treated as the active dependency list.'],
  ['go.sum', 'go.sum lists checksums for modules that may not be in the selected build graph, so it cannot be treated as the active dependency list.'],
]);

function isDependencyManifestPath(relativePath) {
  const basename = path.basename(relativePath);
  return /^(?:package-lock\.json|npm-shrinkwrap\.json)$/.test(basename)
    || isPythonRequirementsPath(relativePath)
    || OSV_SUPPORTED_LOCKFILES.includes(basename)
    || UNSUPPORTED_DEPENDENCY_MANIFESTS.has(basename);
}

async function lockfiles(root, options) {
  const found = []; const python = []; const osv = []; const unsupported = []; let issue = false;
  const walked = await walkFiles(root, {
    ...options, acceptFile: isDependencyManifestPath,
    onFile: async (_absolute, relativePath) => {
      if (/^(?:package-lock\.json|npm-shrinkwrap\.json)$/.test(path.basename(relativePath))) found.push(relativePath);
      else if (isPythonRequirementsPath(relativePath)) python.push(relativePath);
      else if (osvLockfileFormat(relativePath)) osv.push(relativePath);
      else if (UNSUPPORTED_DEPENDENCY_MANIFESTS.has(path.basename(relativePath))) unsupported.push(relativePath);
    },
    onSymlink: async () => { issue = true; }, onError: async () => { issue = true; }, onLimit: async () => { issue = true; },
  });
  return { found, python, osv, unsupported, issue, cancelled: Boolean(walked.cancelled) };
}

async function scanHistorySecrets({ root, signal, scope, runCommand, limits, onProgress, knownSecretsResult }) {
  const records = []; const byPath = new Map(); const unsupported = new Set(); const privateBlobCache = new Map(); let issue = false;
  const logResult = await invokeCommand(runCommand, 'git', ['log', '--all', '--format=%H', '--max-count=50'], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:git-history' });
  if (logResult.cancelled) return { findings: [], coverage: [coverage('secrets', 'history', 'gap', 'cancelled during history scan')], issue: true, cancelled: true };
  if (logResult.code !== 0 || logResult.error) return { findings: [], coverage: [coverage('secrets', 'history', 'gap', 'git history is unavailable')], issue: true, cancelled: false };
  const commits = logResult.stdout.split(/\r?\n/).map((value) => value.trim()).filter((value) => /^[0-9a-f]{7,64}$/i.test(value)).slice(0, 50);
  let commandCount = 0;
  const knownState = vaultCoverageState(knownSecretsResult);
  const known = normalizeKnownSecrets(knownSecretsResult?.entries);
  let vaultIssue = !knownState.complete;
  for (const commit of commits) {
    // Known values never enter Git argv. Read bounded blobs under the existing
    // history command/file budgets and classify them in memory instead.
    if (knownState.complete && known.length && selectedRule('known-secret', scope)) {
      const tree = await invokeCommand(runCommand, 'git', ['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:git-history-vault-tree' });
      if (tree.code !== 0 || tree.error) vaultIssue = true;
      else for (const entry of tree.stdout.split('\0').filter(Boolean)) {
        const parsed = /^(\d+) blob [0-9a-f]+\t(.+)$/.exec(entry);
        if (!parsed) { vaultIssue = true; continue; }
        const relativePath = normalizeRelative(parsed[2]);
        if (!selectedPath(relativePath, scope) || isLikelyBinaryAssetPath(relativePath)) continue;
        if (!['100644', '100755'].includes(parsed[1])) { vaultIssue = true; continue; }
        if (commandCount >= limits.maxFiles) { vaultIssue = true; break; }
        commandCount++;
        const blob = await invokeCommand(runCommand, 'git', ['show', `${commit}:${relativePath}`], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxFileBytes, label: 'security:git-history-vault-blob' });
        if (blob.code !== 0 || blob.error) { vaultIssue = true; continue; }
        if (blob.stdout.includes('\0')) continue;
        const matches = classifySecrets({ text: blob.stdout, relativePath, knownSecretsResult }).findings.filter(match => match.ruleId === 'known-secret');
        const key = `known-secret\0${relativePath}`;
        for (const match of matches) {
          if (!byPath.has(key)) byPath.set(key, []);
          const evidenceHash = createHash('sha256').update(JSON.stringify({ commit, relativePath, occurrence: match.evidenceHash })).digest('hex');
          byPath.get(key).push({ path: relativePath, line: match.line, evidenceHash, evidence: '[redacted Vault secret]' });
        }
      }
    }
    for (const pattern of SECRET_DETECTION_PATTERNS) {
      if (!selectedRule(pattern.label, scope)) continue;
      if (commandCount >= limits.maxFiles) { issue = true; break; }
      const grepSource = historyPatternSource(pattern);
      if (!grepSource) { issue = true; unsupported.add(pattern.label); continue; }
      commandCount += 1; progress(onProgress, { scanner: 'secrets', path: 'history', commit });
      const result = await invokeCommand(runCommand, 'git', ['grep', '-n', '-I', '-E', '-e', grepSource, commit, '--'], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:git-history-grep' });
      // git grep exits 1 for no matches; that is a clean check, not a failure.
      if (result.code !== 0 && result.code !== 1) { issue = true; continue; }
      for (const rawLine of result.stdout.split(/\r?\n/)) {
        const parsedLine = rawLine.match(/^[0-9a-f]+:(.+?):(\d+):(.*)$/i); if (!parsedLine) continue;
        let sourceText = parsedLine[3];
        if (pattern.label === 'private-key-header') {
          const blobKey = `${commit}:${parsedLine[1]}`;
          if (!privateBlobCache.has(blobKey)) {
            const blob = await invokeCommand(runCommand, 'git', ['show', blobKey], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: Math.min(limits.maxCommandOutputBytes, limits.maxFileBytes), label: 'security:git-history-private-key' });
            privateBlobCache.set(blobKey, blob.code === 0 && !blob.error ? blob.stdout : null);
            if (blob.code !== 0 || blob.error) issue = true;
          }
          sourceText = privateBlobCache.get(blobKey) || '';
        }
        const credible = classifySecrets({ text: sourceText, relativePath: parsedLine[1] }).findings.filter(match => match.ruleId === pattern.label);
        if (!credible.length) continue;
        const relativePath = normalizeRelative(parsedLine[1]); const line = Number(parsedLine[2]) || 1; const key = `${pattern.label}\0${relativePath}`;
        if (!selectedPath(relativePath, scope) || (syntheticTestPath(relativePath) && !explicitlySelected(relativePath, scope))) continue;
        if (!byPath.has(key)) byPath.set(key, []);
        for (const match of credible) {
          const evidenceHash = createHash('sha256').update(JSON.stringify({ commit, relativePath, line, occurrence: match.evidenceHash })).digest('hex');
          if (!byPath.get(key).some(item => item.evidenceHash === evidenceHash)) byPath.get(key).push({ path: relativePath, line: pattern.label === 'private-key-header' ? match.line : line, evidenceHash, evidence: '[redacted credential]' });
        }
      }
      if (result.error) issue = true;
    }
    if (issue && commandCount >= limits.maxFiles) break;
    if (cancelled(signal)) return { findings: [], coverage: [coverage('secrets', 'history', 'gap', 'cancelled during history scan')], issue: true, cancelled: true };
  }
  for (const [key, occurrences] of byPath) { const [label, relativePath] = key.split('\0'); records.push(secretFinding(label, relativePath, occurrences, relativePath, label === 'known-secret' ? { scanner: 'vault', ruleId: label, title: 'Known credential appears in repository history' } : {})); }
  const reason = issue
    ? (unsupported.size ? `history scan skipped unsupported pattern(s): ${[...unsupported].join(', ')}` : 'history scan reached a command or execution gap')
    : undefined;
  vaultIssue ||= issue;
  return { findings: records, coverage: [coverage('secrets', 'history', issue ? 'gap' : 'scanned', reason, { commits: commits.length, readOnly: true }),
    coverage('vault', 'history', vaultIssue ? 'gap' : 'scanned', vaultIssue ? 'Known-value history matching was unavailable or reached a bounded execution gap.' : undefined)], issue: issue || vaultIssue, cancelled: false };
}

export async function scanDependencies({ root, signal, scope, runCommand, limits: suppliedLimits, includedPaths = null, onProgress, fetchImpl, executionDescriptors = null } = {}) {
  const limits = limitsFor({ limits: suppliedLimits }); const inventory = await lockfiles(root, { signal, scope, limits, includedPaths }); const files = inventory.found; const pythonFiles = inventory.python; const osvFiles = inventory.osv; const findings = []; const coverageRecords = inventory.unsupported.map((relativePath) => coverage('dependencies', relativePath, 'gap', UNSUPPORTED_DEPENDENCY_MANIFESTS.get(path.basename(relativePath)) || 'dependency manifest format is not supported by the bounded scanner')); let issue = inventory.issue || inventory.unsupported.length > 0;
  if (cancelled(signal) || inventory.cancelled) return { findings, coverage: [...coverageRecords, coverage('dependencies', '.', 'gap', 'cancelled before dependency scan')], issue: true, cancelled: true };
  if (!files.length && !pythonFiles.length && !osvFiles.length) return { findings, coverage: coverageRecords.length ? coverageRecords : [coverage('dependencies', '.', issue ? 'gap' : 'not_applicable', issue ? 'dependency inventory was incomplete' : 'no supported dependency manifest found')], issue, cancelled: false };
  for (const relativePath of files) {
    if (cancelled(signal)) return { findings, coverage: [...coverageRecords, coverage('dependencies', relativePath, 'gap', 'cancelled before this lockfile')], issue: true, cancelled: true };
    const cwd = path.join(root, path.dirname(relativePath)); progress(onProgress, { scanner: 'dependencies', path: relativePath });
    let npmCommand;
    try { npmCommand = resolveSecurityNpmCommand(SECURITY_NPM_AUDIT_ARGS); }
    catch (error) {
      issue = true;
      coverageRecords.push(coverage('dependencies', relativePath, 'gap', error?.message || 'npm audit command is unavailable', { command: SECURITY_NPM_AUDIT_ARGS.join(' '), registryNetwork: false, exitCode: null }));
      continue;
    }
    const result = await invokeCommand(runCommand, npmCommand.command, npmCommand.args, { cwd, env: npmCommand.env, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:npm-audit' });
    const parsed = parseJsonOutput(result.stdout); const metadata = { command: [npmCommand.command, ...npmCommand.args].join(' '), registryNetwork: true, exitCode: result.code };
    const auditShape = parsed && (parsed.vulnerabilities || parsed.advisories || parsed.metadata);
    const validExit = result.code === 0 || result.code === 1;
    if (auditShape) findings.push(...parseAuditFindings(parsed, relativePath).filter((finding) => selectedRule(finding.ruleId, scope)));
    const failureReason = result.cancelled ? 'npm audit was cancelled' : result.timedOut ? 'npm audit timed out' : result.error?.message || (!validExit ? `npm audit exited with code ${result.code}` : !auditShape ? 'npm audit returned malformed output' : undefined);
    if (failureReason) { issue = true; coverageRecords.push(coverage('dependencies', relativePath, 'gap', failureReason, metadata)); }
    else coverageRecords.push(coverage('dependencies', relativePath, 'scanned', result.code === 1 ? 'npm reported vulnerabilities' : undefined, metadata));
    if (result.cancelled) return { findings, coverage: coverageRecords, issue: true, cancelled: true };
  }
  for (const relativePath of pythonFiles) {
    if (cancelled(signal)) return { findings, coverage: [...coverageRecords, coverage('dependencies', relativePath, 'gap', 'cancelled before this requirements file')], issue: true, cancelled: true };
    progress(onProgress, { scanner: 'dependencies', path: relativePath });
    let result;
    try {
      result = await auditPythonRequirements({
        root, relativePath, signal, limits,
        executionDescriptor: executionDescriptors?.['pip-audit'] || null,
        runCommand: (args) => invokeCommand(runCommand, args.command, args.args, args),
      });
    } catch {
      result = { findings: [], coverage: [coverage('dependencies', relativePath, 'gap', 'Python dependency scan failed')], issue: true, cancelled: false };
    }
    findings.push(...(result?.findings || []).filter((finding) => selectedRule(finding.ruleId, scope)));
    coverageRecords.push(...(result?.coverage || [coverage('dependencies', relativePath, 'gap', 'Python dependency scan returned no coverage')]));
    issue ||= result?.issue === true || (result?.coverage || []).some((entry) => entry.status === 'gap');
    if (result?.cancelled) return { findings, coverage: coverageRecords, issue: true, cancelled: true };
  }
  for (const relativePath of osvFiles) {
    if (cancelled(signal)) return { findings, coverage: [...coverageRecords, coverage('dependencies', relativePath, 'gap', 'cancelled before this lockfile')], issue: true, cancelled: true };
    progress(onProgress, { scanner: 'dependencies', path: relativePath });
    let result;
    try { result = await auditOsvLockfile({ root, relativePath, signal, limits, ...(fetchImpl ? { fetchImpl } : {}) }); }
    catch { result = { findings: [], coverage: [coverage('dependencies', relativePath, 'gap', 'Lockfile advisory check failed')], issue: true, cancelled: false }; }
    findings.push(...(result?.findings || []).filter((finding) => selectedRule(finding.ruleId, scope)));
    coverageRecords.push(...(result?.coverage || [coverage('dependencies', relativePath, 'gap', 'Lockfile advisory check returned no coverage')]));
    issue ||= result?.issue === true || (result?.coverage || []).some((entry) => entry.status !== 'scanned');
    if (result?.cancelled) return { findings, coverage: coverageRecords, issue: true, cancelled: true };
  }
  return { findings, coverage: coverageRecords, issue, cancelled: false };
}

function semgrepGap(descriptor) {
  const status = descriptor?.status || 'missing';
  if (status === 'missing') return "Code-pattern scanning didn't run: Semgrep is not installed.";
  if (status === 'python-missing') return "Code-pattern scanning didn't run: Semgrep needs a supported Python installation.";
  if (status === 'unsupported-version') return "Code-pattern scanning didn't run: Semgrep has an unsupported version.";
  if (status === 'unsupported-platform') return "Code-pattern scanning didn't run: Semgrep is unsupported on this platform.";
  return "Code-pattern scanning didn't run: Semgrep failed readiness checks.";
}

export async function scanSast({ root, signal, scope, runCommand, limits: suppliedLimits, includedPaths = null, onProgress, executionDescriptors = null } = {}) {
  const limits = limitsFor({ limits: suppliedLimits }); const coverageRecords = []; const findings = [];
  if (cancelled(signal)) return { findings, coverage: [coverage('sast', '.', 'gap', 'cancelled before SAST scan')], issue: true, cancelled: true };
  const config = process.env.ORBIT_IS_PACKAGED === '1'
    ? packagedSecurityToolRulePath('semgrep')
    : fileURLToPath(new URL('./rules/semgrep.yml', import.meta.url));
  const descriptor = executionDescriptors?.semgrep || null;
  if (descriptor && descriptor.status !== 'ready') return { findings, coverage: [coverage('sast', '.', 'gap', semgrepGap(descriptor), { engine: 'semgrep', toolStatus: descriptor.status })], issue: true, cancelled: false };
  if (!descriptor) {
    const version = await invokeCommand(runCommand, 'semgrep', ['--version'], { cwd: root, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: 64_000, label: 'security:semgrep-version' });
    if (version.cancelled) return { findings, coverage: [coverage('sast', '.', 'gap', 'cancelled while checking Semgrep')], issue: true, cancelled: true };
    if (version.code !== 0 || version.error) return { findings, coverage: [coverage('sast', '.', 'gap', "Code-pattern scanning didn't run: Semgrep is not installed.")], issue: true, cancelled: false };
  }
  const materialized = await materializeSastFiles(root, { signal, scope, limits, includedPaths, onProgress });
  try {
    if (materialized.cancelled || cancelled(signal)) {
      return { findings, coverage: [...materialized.coverageRecords, coverage('sast', '.', 'gap', 'cancelled before SAST scan completed')], issue: true, cancelled: true };
    }
    if (!materialized.files.size) {
      if (!materialized.coverageRecords.length) coverageRecords.push(coverage('sast', '.', 'not_applicable', 'no supported source files found'));
      else coverageRecords.push(...materialized.coverageRecords);
      return { findings, coverage: coverageRecords, issue: materialized.issue, cancelled: false };
    }
    progress(onProgress, { scanner: 'sast', path: '.' });
    const result = await invokeCommand(runCommand, descriptor?.command || 'semgrep', [...(descriptor?.prefix || []), '--config', config, '--json', '--metrics=off', '--disable-version-check', '--no-git-ignore', materialized.materializedRoot], { cwd: materialized.materializedRoot, shell: false, signal, timeoutMs: limits.commandTimeoutMs, maxOutputBytes: limits.maxCommandOutputBytes, label: 'security:semgrep' });
    const parsed = parseJsonOutput(result.stdout);
    if (!parsed || !Array.isArray(parsed.results)) return { findings, coverage: [...materialized.coverageRecords, coverage('sast', '.', 'gap', result.error?.message || 'Semgrep returned malformed output')], issue: true, cancelled: Boolean(result.cancelled) };
    const scannedPaths = new Set((Array.isArray(parsed.paths?.scanned) ? parsed.paths.scanned : []).map((value) => relativeMaterializedPath(value, materialized.materializedRoot)).filter(Boolean));
    const skippedPaths = (Array.isArray(parsed.paths?.skipped) ? parsed.paths.skipped : []).map((value) => typeof value === 'object' ? value.path : value).map((value) => relativeMaterializedPath(value, materialized.materializedRoot)).filter(Boolean);
    const semgrepErrors = Array.isArray(parsed.errors) ? parsed.errors : [];
    const skippedRules = Array.isArray(parsed.skipped_rules) ? parsed.skipped_rules : [];
    const semanticByPath = new Map(); const sourceByPath = new Map(); const semanticGaps = []; let semanticIssue = false;
    for (const resultItem of parsed.results) {
      const extra = resultItem.extra || {}; const ruleId = normalizeSemgrepRuleId(resultItem.check_id); if (!selectedRule(ruleId, scope)) continue;
      const relativePath = relativeMaterializedPath(resultItem.path, materialized.materializedRoot); if (!relativePath || !materialized.files.has(relativePath)) continue;
      const line = Number(resultItem.start?.line) || 1; const title = String(extra.message || ruleId).split('\n')[0].slice(0, 300);
      if (!semanticByPath.has(relativePath)) {
        try {
          const source = await readSecurityFile(root, relativePath, { maxBytes: limits.maxFileBytes });
          sourceByPath.set(relativePath, source.content);
          const containers = extractSemanticContainers({ relativePath, text: source.content }); semanticByPath.set(relativePath, containers);
          if (containers.parseGap) { semanticIssue = true; semanticGaps.push(coverage('sast', relativePath, 'gap', containers.parseGap)); }
        }
        catch { sourceByPath.set(relativePath, null); semanticByPath.set(relativePath, []); }
      }
      const semanticName = containerForLine(semanticByPath.get(relativePath), line, `file:${relativePath}`);
      const container = `${relativePath}::${semanticName}`;
      const fingerprint = semanticFingerprint({ type: 'code', ruleId, relativePath, container });
      const remediation = { summary: 'Review the flagged code and apply the rule guidance.', steps: [maskSecrets(String(extra.fix || 'Review the finding in context and add a focused test.'))] };
      if (ruleId === 'orbit.security.innerhtml') {
        remediation.supportedTransform = 'innerHTML-to-textContent';
        remediation.reviewNote = 'Review-only preview changes the assignment to textContent, so markup becomes literal text. Stop if trusted markup is intended.';
      }
      if (ruleId === 'orbit.security.sensitive-console' && standaloneSensitiveConsole({ relativePath, text: sourceByPath.get(relativePath), line })) {
        remediation.mechanical = true;
        remediation.risk = 'low';
        remediation.supportedTransform = 'remove-sensitive-console';
        remediation.summary = 'Remove credential-like values from console logs because logs may be retained or exposed.';
        remediation.steps = ['Remove the standalone console.log/debug call or replace it with a redacted diagnostic that contains no credential value.', 'Review existing log access and retention if a credential may already have been emitted.'];
      }
      const evidence = sourceLineAt(sourceByPath.get(relativePath), line) || extra.lines || `${ruleId} at line ${line}`;
      findings.push({ id: fingerprint, fingerprint, type: 'code', scanner: 'sast', ruleId, title, impact: 'This code pattern may make the application easier to misuse.', severity: severity(extra.severity || resultItem.severity, extra.metadata), path: relativePath, container, occurrences: [{ path: relativePath, line, evidence: maskSecrets(String(evidence)) }], remediation });
    }
    const semgrepErrorCoverageRecords = []; const seenErrorCoverage = new Set();
    for (const error of semgrepErrors) {
      const record = semgrepErrorCoverage(error, materialized.materializedRoot, materialized.files);
      if (!record || seenErrorCoverage.has(record.id)) continue;
      seenErrorCoverage.add(record.id); semgrepErrorCoverageRecords.push(record);
    }
    const notScanned = [...materialized.files].filter((file) => !scannedPaths.has(file));
    const reason = result.cancelled ? 'cancelled during Semgrep scan' : result.error ? result.error.message : result.code !== 0 ? `Semgrep exited with code ${result.code}` : semgrepErrors.length ? 'Semgrep returned scan errors' : skippedPaths.length || skippedRules.length ? 'Semgrep skipped scan targets or rules' : notScanned.length ? 'Semgrep did not report all bounded targets as scanned' : undefined;
    const metadata = { engine: 'semgrep', metrics: 'off', config: 'bundled-local', exitCode: result.code, files: materialized.files.size, scannedFiles: scannedPaths.size, ...(semgrepErrors.length ? { errorCount: semgrepErrors.length, errorPaths: [...new Set(semgrepErrorCoverageRecords.map((entry) => entry.path))] } : {}) };
    coverageRecords.push(...materialized.coverageRecords, ...semanticGaps, ...semgrepErrorCoverageRecords, coverage('sast', '.', reason || semanticIssue ? 'gap' : 'scanned', reason || (semanticIssue ? 'semantic container analysis was incomplete' : undefined), metadata));
    return { findings, coverage: coverageRecords, issue: materialized.issue || semanticIssue || Boolean(reason), cancelled: Boolean(result.cancelled) };
  } finally { await fs.rm(materialized.materializedRoot, { recursive: true, force: true }).catch(() => {}); }
}

function surfaceFor(relativePath, text) {
  const pathCandidate = /(?:routes?|controllers?|handlers?|api|pages)[/\\]/i.test(relativePath) || /(?:server|app|router|handler)\.(?:[cm]?[jt]sx?|py|rb|go)$/i.test(relativePath);
  const codeCandidate = /\b(?:app|router)\.(?:get|post|put|patch|delete|use)\s*\(|\bexpress\s*\(|export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)\b|@app\.route\b|FastAPI\s*\(/.test(text);
  if (!pathCandidate && !codeCandidate) return null;
  return { id: `surface:${hashIdentity([relativePath])}`, path: relativePath, kind: relativePath.toLowerCase().includes('api') ? 'api-route' : 'application-entrypoint', auth: 'unknown', inventoryOnly: true };
}
const MIDDLEWARE_CANDIDATES = ['middleware.ts', 'middleware.js', 'middleware.mjs', 'src/middleware.ts', 'src/middleware.js', 'src/middleware.mjs'];
// Next.js middleware is a project-level file, so route coverage cannot be
// decided from the route file alone.  Read it once, before the walk, so every
// route is judged against the same matcher set regardless of walk order.
async function readNextMiddleware(root, limits, trustedGuards, includedPaths) {
  for (const candidate of MIDDLEWARE_CANDIDATES) {
    if (includedPaths && !includedPaths.has(candidate)) continue;
    try {
      const read = await readBounded(root, candidate, limits.maxFileBytes);
      if (read.buffer.includes(0)) continue;
      return parseMiddlewareSource({ relativePath: candidate, text: read.buffer.toString('utf8'), trustedGuards });
    } catch { /* an absent or unreadable middleware file simply supplies no coverage */ }
  }
  return null;
}
export async function inventorySurfaces({ root, signal, scope, limits: suppliedLimits, includedPaths = null, onProgress, trustedGuards = [] } = {}) {
  const limits = limitsFor({ limits: suppliedLimits }); const surfaces = []; const findings = []; const coverageRecords = []; let issue = false;
  const limitReporter = createLimitReporter('surfaces', coverageRecords);
  const configuredGuards = [...new Set((Array.isArray(trustedGuards) ? trustedGuards : []).map(String).filter(Boolean))];
  const middleware = await readNextMiddleware(root, limits, configuredGuards, includedPaths);
  const observedGuards = new Set();
  const walk = await walkFiles(root, { signal, scope, limits, includedPaths, acceptFile: relativePath => /\.(?:[cm]?[jt]sx?|py|rb|go|json)$/.test(relativePath),
    onSymlink: async (relativePath) => { issue = true; coverageRecords.push(coverage('surfaces', relativePath, 'gap', 'symlink skipped; target was not inspected')); },
    onError: async (relativePath, error) => { issue = true; coverageRecords.push(coverage('surfaces', relativePath, 'gap', `read failed: ${error.code || 'error'}`)); },
    onLimit: async (relativePath, limit) => { issue = true; limitReporter.note(relativePath, limit); },
    onFile: async (absolute, relativePath) => {
      progress(onProgress, { scanner: 'surfaces', path: relativePath });
      let read; try { read = await readBounded(root, relativePath, limits.maxFileBytes); } catch (error) { issue = true; coverageRecords.push(coverage('surfaces', relativePath, 'gap', error.code === 'file_limit' ? `file exceeds ${limits.maxFileBytes} byte bound or is binary` : `read failed: ${error.code || 'error'}`)); return; }
      if (read.buffer.includes(0)) { coverageRecords.push(coverage('surfaces', relativePath, 'not_applicable', 'binary file')); return; }
      const text = read.buffer.toString('utf8').slice(0, 100_000);
      const analysis = analyzeRouteSource({ relativePath, text, trustedGuards: configuredGuards, middleware });
      if (analysis.routes.length) {
        surfaces.push(...analysis.surfaces);
        findings.push(...analysis.findings.filter((finding) => selectedRule(finding.ruleId, scope)));
      } else {
        const item = surfaceFor(relativePath, text); if (item) surfaces.push(item);
      }
      for (const name of analysis.trustedGuardsSeen || []) observedGuards.add(name);
      // A configured guard name is an explicit user assertion.  Record which
      // routes it cleared so the coverage record, not just the surface, shows
      // where trust came from.
      const clearedByTrust = analysis.surfaces.filter((surface) => surface.trustedGuards?.length)
        .map((surface) => ({ container: surface.container, guards: surface.trustedGuards }));
      const metadata = {
        ...(analysis.framework ? { framework: analysis.framework } : {}),
        ...(clearedByTrust.length ? { trustedGuards: clearedByTrust } : {}),
      };
      const hasMetadata = Object.keys(metadata).length > 0;
      if (analysis.gap) { issue = true; coverageRecords.push(coverage('surfaces', relativePath, 'gap', analysis.gap, hasMetadata ? metadata : undefined)); }
      else coverageRecords.push(coverage('surfaces', relativePath, 'scanned', undefined, hasMetadata ? metadata : undefined));
    },
  });
  limitReporter.flush();
  if (walk.cancelled) { issue = true; coverageRecords.push(coverage('surfaces', '.', 'gap', 'cancelled before the remaining files were inventoried')); }
  const unusedGuards = configuredGuards.filter((name) => !observedGuards.has(name));
  if (configuredGuards.length && !walk.cancelled && unusedGuards.length) {
    // A configured name that never appears is an assertion about code that is
    // not there. Say so rather than letting it silently clear nothing.
    issue = true;
    coverageRecords.push(coverage('surfaces', '.', 'gap', `configured trusted guards were never seen in this project: ${unusedGuards.join(', ')}`, { trustedGuardsConfigured: configuredGuards, trustedGuardsUnused: unusedGuards }));
  }
  if (middleware?.unresolved) { issue = true; coverageRecords.push(coverage('surfaces', middleware.path, 'gap', middleware.reason)); }
  if (!coverageRecords.length) coverageRecords.push(coverage('surfaces', '.', 'scanned'));
  return { surfaces, findings, coverage: coverageRecords, issue, cancelled: Boolean(walk.cancelled) };
}

function sortFindings(findings) { return findings.sort((left, right) => (SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]) || left.path.localeCompare(right.path) || left.ruleId.localeCompare(right.ruleId)); }
export async function scanProject({ project, root, signal, profile = 'standard', onProgress, runCommand, scope, limits: suppliedLimits, knownSecrets, knownSecretsResult, fetchImpl, trustedGuards = [], executionDescriptors = null } = {}) {
  const limits = limitsFor({ limits: suppliedLimits }); const empty = { findings: [], coverage: [], surfaces: [], status: 'partial' };
  const knownForRedaction = knownEntriesFromInput(knownSecretsResult ?? knownSecrets);
  const vaultState = vaultCoverageState(knownSecretsResult ?? (Array.isArray(knownSecrets) ? { status: 'ready', entries: knownSecrets } : knownSecrets));
  const redactResult = (result) => redactScannerResult(vaultState.complete ? result : withholdSecuritySourceEvidence(result), knownForRedaction);
  if (typeof root !== 'string' || !root) return redactResult({ ...empty, coverage: [coverage('secrets', '.', 'gap', 'project root is required')] });
  let resolvedRoot;
  try { resolvedRoot = await fs.realpath(root); const stat = await fs.stat(resolvedRoot); if (!stat.isDirectory()) throw new Error('project root is not a directory'); } catch (error) { return redactResult({ ...empty, coverage: [coverage('secrets', '.', 'gap', `project root unavailable: ${error.code || error.message}`)] }); }
  const registered = project?.path || project?.root || project?.projectPath;
  if (registered) {
    try { if (await fs.realpath(registered) !== resolvedRoot) return redactResult({ ...empty, coverage: [coverage('secrets', '.', 'gap', 'scan root is outside the registered project root')] }); }
    catch (error) { return redactResult({ ...empty, coverage: [coverage('secrets', '.', 'gap', `registered project root unavailable: ${error.code || error.message}`)] }); }
  }
  const findings = []; const coverageRecords = []; const surfaces = []; let partial = false;
  const gitPaths = await gitPathInventory(resolvedRoot, { signal, limits });
  const includedPaths = gitPaths.includedPaths;
  // Record exact ignored files as out of repository scope without reading
  // them. This evidence lets persistence retire an older false exposure on
  // that same path while preserving gaps everywhere else.
  for (const ignoredPath of gitPaths.ignoredPaths) coverageRecords.push(coverage('secrets', ignoredPath, 'not_applicable', 'Git-ignored path is outside repository scan scope'));
  const append = (result) => { findings.push(...(result.findings || [])); coverageRecords.push(...(result.coverage || [])); surfaces.push(...(result.surfaces || [])); partial ||= Boolean(result.issue); return result; };
  const secretResult = append(await scanSecrets({ root: resolvedRoot, signal, onProgress, scope, limits, includedPaths, knownSecrets, knownSecretsResult }));
  if (secretResult.cancelled || cancelled(signal)) { coverageRecords.push(coverage('dependencies', '.', 'not_applicable', 'cancelled before dependency scan'), coverage('sast', '.', 'not_applicable', 'cancelled before SAST scan'), coverage('surfaces', '.', 'not_applicable', 'cancelled before surface inventory'), coverage('config', '.', 'not_applicable', 'cancelled before the configuration checks')); return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' }); }
  const dependencyResult = append(await scanDependencies({ root: resolvedRoot, signal, scope, runCommand, onProgress, limits, includedPaths, fetchImpl, executionDescriptors }));
  if (dependencyResult.cancelled || cancelled(signal)) { coverageRecords.push(coverage('sast', '.', 'not_applicable', 'cancelled before SAST scan'), coverage('surfaces', '.', 'not_applicable', 'cancelled before surface inventory'), coverage('config', '.', 'not_applicable', 'cancelled before the configuration checks')); return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' }); }
  const sastResult = append(await scanSast({ root: resolvedRoot, signal, scope, runCommand, onProgress, limits, includedPaths, executionDescriptors }));
  if (sastResult.cancelled || cancelled(signal)) { coverageRecords.push(coverage('surfaces', '.', 'not_applicable', 'cancelled before surface inventory'), coverage('config', '.', 'not_applicable', 'cancelled before the configuration checks')); return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' }); }
  const surfaceResult = append(await inventorySurfaces({ root: resolvedRoot, signal, scope, onProgress, limits, includedPaths, trustedGuards }));
  if (surfaceResult.cancelled || cancelled(signal)) { coverageRecords.push(coverage('config', '.', 'not_applicable', 'cancelled before the configuration checks')); return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' }); }
  const configResult = append(await scanConfig({ root: resolvedRoot, signal, scope, onProgress, limits, trackedPaths: gitPaths.trackedPaths }));
  if (configResult.cancelled) return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' });
  if (profile === 'full' || profile === 'history' || scope?.history === true) {
    const history = await scanHistorySecrets({ root: resolvedRoot, signal, scope, runCommand, onProgress, limits,
      knownSecretsResult: knownSecretsResult ?? (Array.isArray(knownSecrets) ? { status: 'ready', entries: knownSecrets } : knownSecrets) });
    for (const historical of history.findings) {
      const current = findings.find((finding) => finding.fingerprint === historical.fingerprint);
      if (current) current.occurrences.push(...historical.occurrences); else findings.push(historical);
    }
    coverageRecords.push(...history.coverage); partial ||= history.issue;
    if (history.cancelled) return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: 'cancelled' });
  }
  return redactResult({ findings: sortFindings(findings), coverage: coverageRecords, surfaces, status: partial || coverageRecords.some((entry) => entry.status === 'gap') ? 'partial' : 'completed' });
}
export const SCANNER_LIMITS = DEFAULT_LIMITS;
