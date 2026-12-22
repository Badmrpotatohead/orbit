import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

import { scanSecrets, runBoundedCommand } from './scanners.js';
import { containerForLine, extractSemanticContainers, semanticFingerprint } from './semantic.js';
import { createSecurityKnownValueRedactor } from './vault-matcher.js';
import { compareCostAutomationStates } from './cost-automation.js';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_CHANGED_FILES = 2_000;

function cancelled(signal) { return Boolean(signal?.aborted); }
function relativePath(value) { return String(value || '').split(path.sep).join('/'); }
function resultBase(revision = {}) {
  return { findings: [], coverage: [], surfaces: [], status: 'partial', fullHistory: false, introductionsOnly: true, revision };
}
function coverage(pathname, status, reason, metadata) {
  const item = { id: `secrets:${pathname}`, scanner: 'secrets', path: pathname, status };
  if (reason) item.reason = reason;
  if (metadata) item.metadata = metadata;
  return item;
}
function normalizeCommandResult(value) {
  return { ...(value || {}), stdout: String(value?.stdout || ''), stderr: String(value?.stderr || ''), code: value?.code ?? value?.status ?? null };
}
async function command(runCommand, executable, args, options) {
  try {
    const value = await (runCommand ? runCommand({ command: executable, args, ...options }) : runBoundedCommand(executable, args, options));
    return normalizeCommandResult(value);
  } catch (error) { return { stdout: '', stderr: '', code: null, error }; }
}
function checkedRevision(value, label) {
  const candidate = String(value || '').trim();
  return COMMIT_ID.test(candidate) ? candidate : null;
}

async function resolveRevisions({ root, commit, previousCommit, signal, runCommand }) {
  let resolvedCommit = checkedRevision(commit, 'commit');
  if (commit != null && !resolvedCommit) return { error: 'commit must be a hexadecimal Git object id' };
  if (!resolvedCommit) {
    const head = await command(runCommand, 'git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 64_000, label: 'security:ambient-head' });
    if (head.cancelled || cancelled(signal)) return { cancelled: true };
    if (head.code !== 0 || head.error) return { error: 'unable to resolve HEAD' };
    resolvedCommit = checkedRevision(head.stdout.split(/\r?\n/)[0], 'HEAD');
    if (!resolvedCommit) return { error: 'Git returned an invalid HEAD object id' };
  }
  let resolvedPrevious = checkedRevision(previousCommit, 'previousCommit');
  if (previousCommit != null && !resolvedPrevious) return { error: 'previousCommit must be a hexadecimal Git object id' };
  let mergeCommit = false; let initialCommit = false;
  if (!resolvedPrevious) {
    const parent = await command(runCommand, 'git', ['rev-list', '--parents', '-n', '1', resolvedCommit], { cwd: root, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 64_000, label: 'security:ambient-parents' });
    if (parent.cancelled || cancelled(signal)) return { cancelled: true };
    if (parent.code === 0) {
      const parts = parent.stdout.trim().split(/\s+/).filter(Boolean);
      mergeCommit = parts.length > 2;
      initialCommit = parts.length === 1;
      resolvedPrevious = parts[1] || EMPTY_TREE;
    } else {
      return { error: 'unable to resolve the commit parent' };
    }
  } else {
    const parent = await command(runCommand, 'git', ['rev-list', '--parents', '-n', '1', resolvedCommit], { cwd: root, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 64_000, label: 'security:ambient-parents' });
    if (parent.code === 0) mergeCommit = parent.stdout.trim().split(/\s+/).length > 2;
  }
  if (!COMMIT_ID.test(resolvedPrevious) && resolvedPrevious !== EMPTY_TREE) return { error: 'Git returned an invalid parent object id' };
  return { commit: resolvedCommit, previousCommit: resolvedPrevious, mergeCommit, initialCommit };
}

function parseDiff(diff) {
  const files = []; let current = null; let hunk = null; let malformed = false;
  const ensureFile = () => { if (!current) { malformed = true; return false; } return true; };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      if (current) files.push(current);
      const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      current = { path: header?.[2] || null, previousPath: header?.[1] || null, added: [], binary: false, deleted: false, renamed: false, hasHunk: false };
      hunk = null; if (!header) malformed = true; continue;
    }
    if (!ensureFile()) continue;
    if (line.startsWith('new file mode ')) { current.addedFile = true; continue; }
    if (line.startsWith('deleted file mode ')) { current.deleted = true; continue; }
    if (line.startsWith('similarity index ') || line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('copy from ') || line.startsWith('copy to ')) { current.renamed = true; continue; }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { current.binary = true; continue; }
    if (line.startsWith('+++ ')) {
      const match = line.match(/^\+\+\+ (?:b\/)?(.+)$/); if (match && match[1] !== '/dev/null') current.path = match[1];
      continue;
    }
    const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (header) { current.hasHunk = true; hunk = { newLine: Number(header[1]), remaining: Number(header[2] ?? 1) }; continue; }
    if (!hunk || !current.hasHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) { current.added.push({ line: hunk.newLine, text: line.slice(1) }); hunk.newLine += 1; hunk.remaining -= 1; continue; }
    if (line.startsWith(' ')) { hunk.newLine += 1; hunk.remaining -= 1; continue; }
    if (line.startsWith('-')) continue;
    if (line.startsWith('\\ No newline')) continue;
    if (line && !line.startsWith('index ')) malformed = true;
  }
  if (current) files.push(current);
  return { files, malformed };
}

function costRelevant(pathname) {
  const value = relativePath(pathname || '');
  return /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(value) || value.toLowerCase() === 'vercel.json' || /\.[cm]?js$/i.test(value);
}

async function scanChangedCostState(files, { root, commit, previousCommit, policy, thresholds, signal, runCommand }) {
  const beforeFiles = []; const afterFiles = []; const gaps = [];
  for (const file of files) {
    if (!file.path || file.binary || !costRelevant(file.path)) continue;
    const afterPath = relativePath(file.path);
    const beforePath = relativePath(file.previousPath || file.path);
    let parentReadable = true;
    if (!file.addedFile && previousCommit !== EMPTY_TREE) {
      const before = await command(runCommand, 'git', ['show', `${previousCommit}:${beforePath}`], { cwd: root, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 512_000, label: 'security:cost-before' });
      if (before.code === 0 && !before.error) beforeFiles.push({ path: afterPath, text: before.stdout });
      else { parentReadable = false; gaps.push({ scanner: 'cost', path: afterPath, status: 'gap', reason: 'parent-commit automation content could not be read' }); }
    }
    if (!file.deleted) {
      const after = await command(runCommand, 'git', ['show', `${commit}:${afterPath}`], { cwd: root, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 512_000, label: 'security:cost-after' });
      if (after.code === 0 && !after.error && parentReadable) afterFiles.push({ path: afterPath, text: after.stdout });
      else gaps.push({ scanner: 'cost', path: afterPath, status: 'gap', reason: 'shipped-commit automation content could not be read' });
    }
  }
  const compared = compareCostAutomationStates(beforeFiles, afterFiles, { policy, thresholds, commit, previousCommit });
  return { ...compared, coverage: [...compared.coverage, ...gaps] };
}

async function adaptFindings(scan, entries, { root, commit, signal, runCommand }) {
  const bySynthetic = new Map(entries.map((entry, index) => [`file-${index}.txt`, entry]));
  const sourceContainers = new Map();
  const grouped = new Map();
  let bytes = 0;
  for (const finding of scan.findings) {
    const entry = bySynthetic.get(finding.path); if (!entry) continue;
    if (!sourceContainers.has(entry.path)) {
      let containers = [];
      // Only files with introductions need semantic context. The aggregate
      // byte limit is the same budget as the already bounded commit diff.
      if (bytes < MAX_DIFF_BYTES && !cancelled(signal)) {
        const source = await command(runCommand, 'git', ['show', `${commit}:${entry.path}`], {cwd:root,shell:false,signal,timeoutMs:30_000,maxOutputBytes:512_000});
        if (source.code === 0 && !source.error) {
          bytes += Buffer.byteLength(source.stdout, 'utf8');
          containers = extractSemanticContainers({relativePath:entry.path,text:source.stdout});
        }
      }
      sourceContainers.set(entry.path, containers);
    }
    for (const occurrence of finding.occurrences) {
      const source = entry.lines[Number(occurrence.line) - 1];
      const line = source?.line || occurrence.line;
      const name = containerForLine(sourceContainers.get(entry.path), line, `file:${entry.path}`);
      const container = name.startsWith(`${entry.path}::`) ? name : `${entry.path}::${name}`;
      const fingerprint = semanticFingerprint({type:'secret',ruleId:finding.ruleId,relativePath:entry.path,container});
      let item = grouped.get(fingerprint);
      if (!item) { item = {...finding,id:fingerprint,fingerprint,path:entry.path,container,occurrences:[]}; grouped.set(fingerprint,item); }
      item.occurrences.push({path:entry.path,line,evidence:occurrence.evidence,...(occurrence.evidenceHash?{evidenceHash:occurrence.evidenceHash}:{})});
    }
  }
  return [...grouped.values()];
}

async function scanAdded(entries, { signal, root, runCommand, commit, knownSecretsResult }) {
  if (!entries.length) return { findings: [], issue: false, cancelled: false };
  const temporaryRoot = await fs.mkdtemp(path.join(tmpdir(), 'orbit-security-introductions-'));
  try {
    for (let index = 0; index < entries.length; index += 1) {
      if (cancelled(signal)) return { findings: [], issue: true, cancelled: true };
      await fs.writeFile(path.join(temporaryRoot, `file-${index}.txt`), entries[index].lines.map((line) => line.text).join('\n'), 'utf8');
    }
    const scan = await scanSecrets({ root: temporaryRoot, signal, knownSecretsResult, limits: { maxFiles: entries.length, maxFileBytes: 512_000, maxBytes: MAX_DIFF_BYTES } });
    return { findings: await adaptFindings(scan, entries, {root,commit,signal,runCommand}), issue: scan.issue, cancelled: scan.cancelled };
  } finally { await fs.rm(temporaryRoot, { recursive: true, force: true }); }
}

export async function scanSecurityIntroductions({ project, root, commit, previousCommit, signal, runCommand, knownSecretsResult, costPolicy = 'automatic', costThresholds = null } = {}) {
  const initial = resultBase();
  if (typeof root !== 'string' || !root) return { ...initial, coverage: [coverage('.', 'gap', 'project root is required')] };
  let resolvedRoot;
  try {
    resolvedRoot = await fs.realpath(root); const stat = await fs.stat(resolvedRoot); if (!stat.isDirectory()) throw new Error('project root is not a directory');
    const registered = project?.path || project?.root || project?.projectPath;
    if (registered && await fs.realpath(registered) !== resolvedRoot) return { ...initial, coverage: [coverage('.', 'gap', 'scan root is outside the registered project root')] };
  } catch (error) { return { ...initial, coverage: [coverage('.', 'gap', `project root unavailable: ${error.code || error.message}`)] }; }
  const revision = await resolveRevisions({ root: resolvedRoot, commit, previousCommit, signal, runCommand });
  const base = resultBase(revision.commit ? revision : {});
  if (revision.cancelled || cancelled(signal)) return { ...base, coverage: [coverage('.', 'gap', 'cancelled while resolving Git revisions')] , status: 'cancelled' };
  if (revision.error) return { ...base, coverage: [coverage('.', 'gap', revision.error)], status: 'partial' };
  const diffArgs = revision.initialCommit
    ? ['show', '--no-ext-diff', '--no-textconv', '--unified=0', '--format=', revision.commit, '--']
    : ['diff', '--no-ext-diff', '--no-textconv', '--unified=0', revision.previousCommit, revision.commit, '--'];
  const diff = await command(runCommand, 'git', diffArgs, { cwd: resolvedRoot, shell: false, signal, timeoutMs: 45_000, maxOutputBytes: MAX_DIFF_BYTES, label: 'security:ambient-diff' });
  if (diff.cancelled || cancelled(signal)) return { ...base, coverage: [coverage('.', 'gap', 'cancelled while reading Git diff', { commit: revision.commit, previousCommit: revision.previousCommit })], status: 'cancelled' };
  if (diff.error || diff.code !== 0) return { ...base, coverage: [coverage('.', 'gap', 'Git diff could not be read', { commit: revision.commit, previousCommit: revision.previousCommit })] };
  if (Buffer.byteLength(diff.stdout, 'utf8') > MAX_DIFF_BYTES) return { ...base, coverage: [coverage('.', 'gap', 'Git diff exceeded the bounded output limit')] };
  const parsed = parseDiff(diff.stdout); const entries = []; const coverageRecords = [];
  if (parsed.malformed) coverageRecords.push(coverage('.', 'gap', 'Git diff contained an unrecognized record'));
  for (const file of parsed.files.slice(0, MAX_CHANGED_FILES)) {
    if (cancelled(signal)) return { ...base, coverage: [...coverageRecords, coverage(file.path || '.', 'gap', 'cancelled while parsing Git diff')], status: 'cancelled' };
    const filePath = relativePath(file.path || '.');
    if (!file.path) { coverageRecords.push(coverage('.', 'gap', 'Git diff file path was missing')); continue; }
    if (file.binary) { coverageRecords.push(coverage(filePath, 'not_applicable', 'binary file')); continue; }
    if (file.deleted) { coverageRecords.push(coverage(filePath, 'scanned', 'deleted file has no introductions')); continue; }
    if (file.renamed) {
      // A new destination path is an introduction even for a 100% rename/copy.
      const moved = await command(runCommand, 'git', ['show', `${revision.commit}:${filePath}`], { cwd: resolvedRoot, shell: false, signal, timeoutMs: 30_000, maxOutputBytes: 512_000, label: 'security:ambient-destination' });
      if (moved.code !== 0 || moved.error) { coverageRecords.push(coverage(filePath, 'gap', 'destination blob could not be read')); continue; }
      entries.push({ path: filePath, lines: moved.stdout.split(/\r?\n/).map((text, index) => ({ line: index + 1, text })) });
      continue;
    }
    if (!file.added.length) { coverageRecords.push(coverage(filePath, 'scanned', 'no added lines')); continue; }
    entries.push({ path: filePath, lines: file.added });
  }
  if (parsed.files.length > MAX_CHANGED_FILES) coverageRecords.push(coverage('.', 'gap', 'changed-file limit reached'));
  const scanned = await scanAdded(entries, { root: resolvedRoot, signal, runCommand, commit: revision.commit, knownSecretsResult });
    for (const entry of entries) coverageRecords.push(coverage(entry.path, scanned.issue ? 'gap' : 'scanned', scanned.issue ? 'added-line scan was incomplete' : undefined, { commit: revision.commit, previousCommit: revision.previousCommit, mergeCommit: revision.mergeCommit, introductionsOnly: true }));
  const findings = createSecurityKnownValueRedactor(knownSecretsResult?.entries)(scanned.findings);
  const cost = await scanChangedCostState(parsed.files.slice(0, MAX_CHANGED_FILES), { root: resolvedRoot, commit: revision.commit, previousCommit: revision.previousCommit, policy: costPolicy, thresholds: costThresholds, signal, runCommand });
  findings.push(...cost.findings);
  coverageRecords.push(...cost.coverage);
  if (knownSecretsResult) coverageRecords.push({scanner:'vault',path:'.',status:knownSecretsResult.status==='ready'&&!scanned.issue?'scanned':'gap',reason:knownSecretsResult.status==='ready'?'Known values checked in added lines only.':'Known-value introduction coverage is incomplete.'});
  if (scanned.cancelled || cancelled(signal)) return { ...base, findings, coverage: coverageRecords.concat(coverage('.', 'gap', 'cancelled while scanning added lines')), status: 'cancelled' };
  if (!coverageRecords.length) coverageRecords.push(coverage('.', parsed.malformed ? 'gap' : 'scanned', parsed.malformed ? 'diff parse was incomplete' : 'no changed files'));
  const hasGap = coverageRecords.some((item) => item.scanner !== 'cost' && item.status === 'gap');
  return { ...base, findings, coverage: coverageRecords, status: hasGap ? 'partial' : 'completed' };
}

export const AMBIENT_LIMITS = Object.freeze({ maxDiffBytes: MAX_DIFF_BYTES, maxChangedFiles: MAX_CHANGED_FILES });
