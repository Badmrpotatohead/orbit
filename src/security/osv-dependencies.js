import { hash, readSecurityFile, scrubSecurity } from './safety.js';

// Bounded lockfile advisory checks. Every parser below is line- or JSON-bounded
// and produces two lists: entries whose ecosystem, package name and exact
// version are proven from the file, and unresolved entries that are reported as
// an explicit gap. Support is per entry, never per file, so one workspace link
// can neither clear the file nor discard the versions beside it.
export const OSV_QUERYBATCH_URL = 'https://api.osv.dev/v1/querybatch';
export const OSV_VULNERABILITY_URL = 'https://api.osv.dev/v1/vulns/';
const MAX_ENTRIES = 1500;
const MAX_LINES = 200_000;
const MAX_RECORDED_UNRESOLVED = 400;
const PARSE_BUDGET_MS = 10_000;
const OSV_BATCH_SIZE = 100;
const MAX_BATCH_REQUESTS = 20;
const MAX_DETAIL_REQUESTS = 150;
const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_ADVISORIES_PER_ENTRY = 25;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

// Reasons are a closed vocabulary so coverage copy can count them without
// echoing lockfile text back to the operator.
const UNRESOLVED_LABELS = {
  workspace: 'workspace',
  path: 'path or link',
  git: 'git',
  registry: 'alternate-registry',
  version: 'without an exact version',
  name: 'with an unusable package name',
  malformed: 'this parser could not read',
  limit: 'beyond the parser bound',
  network: 'the advisory service did not answer',
};

// -- ecosystem name canonicalization -----------------------------------------
// Each ecosystem gets its own rule. npm, crates.io and RubyGems publish names
// verbatim, so they are validated and preserved rather than lowercased.
export const OSV_ECOSYSTEMS = Object.freeze(['npm', 'PyPI', 'crates.io', 'RubyGems', 'Packagist']);

export function canonicalPackageName(ecosystem, value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 214) return null;
  if (ecosystem === 'npm') {
    // npm keeps historical mixed-case names (JSONStream), so case is preserved.
    return /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) ? raw : null;
  }
  if (ecosystem === 'PyPI') {
    // PEP 503: lowercase and collapse runs of - _ . into a single hyphen.
    const normalized = raw.toLowerCase().replace(/[-_.]+/g, '-');
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(normalized) ? normalized : null;
  }
  if (ecosystem === 'crates.io') {
    // Crate names are exact; - and _ identify different crates.
    return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw) ? raw : null;
  }
  if (ecosystem === 'RubyGems') {
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) ? raw : null;
  }
  if (ecosystem === 'Packagist') {
    // Packagist names are case-insensitive vendor/package pairs; the slash is
    // structural and is kept, never rewritten.
    const normalized = raw.toLowerCase();
    return /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(normalized) ? normalized : null;
  }
  return null;
}

export function canonicalVersion(ecosystem, value) {
  let raw = String(value ?? '').trim();
  if (!raw || raw.length > 128) return null;
  if (ecosystem === 'Packagist') raw = raw.replace(/^v(?=\d)/, '');
  if (ecosystem === 'PyPI') return /^[0-9][0-9A-Za-z.!+_-]*$/.test(raw) ? raw : null;
  if (ecosystem === 'RubyGems') return /^[0-9][0-9A-Za-z.]*$/.test(raw) ? raw : null;
  return /^[0-9][0-9A-Za-z.+_-]*$/.test(raw) ? raw : null;
}

// -- parser plumbing ----------------------------------------------------------
function emptyResult(ecosystem, format) {
  return { format, ecosystem, entries: [], unresolved: [], truncated: false, error: null };
}
function unresolve(result, reason, line) {
  if (result.unresolved.length >= MAX_RECORDED_UNRESOLVED) { result.truncated = true; return; }
  result.unresolved.push(line ? { reason, line } : { reason });
}
function addEntry(result, name, version, line) {
  if (result.entries.length + result.unresolved.length >= MAX_ENTRIES) { result.truncated = true; unresolve(result, 'limit', line); return; }
  const canonicalName = canonicalPackageName(result.ecosystem, name);
  if (!canonicalName) { unresolve(result, 'name', line); return; }
  const canonical = canonicalVersion(result.ecosystem, version);
  if (!canonical) { unresolve(result, 'version', line); return; }
  const key = `${canonicalName}|${canonical}`;
  if (result.entries.some((entry) => entry.key === key)) return;
  result.entries.push({ key, ecosystem: result.ecosystem, name: canonicalName, version: canonical, line: line || 1 });
}
function sourceLines(source, result) {
  const all = String(source).split(/\r?\n/);
  if (all.length > MAX_LINES) { result.truncated = true; return all.slice(0, MAX_LINES); }
  return all;
}
function unquote(value) {
  const raw = String(value).trim();
  return /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw;
}
function hostOf(value) {
  try { return new URL(String(value)).host.toLowerCase(); } catch { return ''; }
}
const NPM_REGISTRY_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);
const PYPI_HOSTS = new Set(['pypi.org', 'files.pythonhosted.org']);
const RUBYGEMS_HOSTS = new Set(['rubygems.org', 'www.rubygems.org']);

// -- pnpm-lock.yaml -----------------------------------------------------------
export function parsePnpmLock(source) {
  const result = emptyResult('npm', 'pnpm-lock.yaml');
  const all = sourceLines(source, result);
  let section = null;
  for (let index = 0; index < all.length; index++) {
    const raw = all[index];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (/^\S/.test(raw)) { section = /^([A-Za-z_][A-Za-z0-9_-]*):\s*$/.exec(raw)?.[1] || null; continue; }
    if (section === 'importers') {
      const local = /^\s+(?:version|specifier):\s*['"]?(link:|workspace:|file:)/.exec(raw);
      if (local) unresolve(result, local[1] === 'workspace:' ? 'workspace' : 'path', index + 1);
      continue;
    }
    if (section !== 'packages') continue;
    const key = /^ {2}(\S.*?):\s*$/.exec(raw);
    if (key) addPnpmKey(result, unquote(key[1]), index + 1);
  }
  return result;
}
function addPnpmKey(result, key, line) {
  // Peer-dependency suffixes (name@1.0.0(react@18.0.0)) are identity, not version.
  let id = key.includes('(') ? key.slice(0, key.indexOf('(')) : key;
  if (/^(?:https?:|file:|link:|git\+|github\.com\/)/i.test(id)) {
    unresolve(result, /^(?:file:|link:)/i.test(id) ? 'path' : /^https?:/i.test(id) ? 'registry' : 'git', line);
    return;
  }
  if (id.startsWith('/')) id = id.slice(1);
  const at = id.lastIndexOf('@');
  let name; let version;
  if (at > 0) { name = id.slice(0, at); version = id.slice(at + 1); }
  else {
    // pnpm v5 keys are /name/version.
    const slash = id.lastIndexOf('/');
    if (slash <= 0) { unresolve(result, 'malformed', line); return; }
    name = id.slice(0, slash); version = id.slice(slash + 1);
  }
  const protocol = /^([a-z+]+):/i.exec(version)?.[1]?.toLowerCase();
  if (protocol) {
    unresolve(result, protocol === 'workspace' ? 'workspace' : protocol.includes('git') ? 'git' : ['file', 'link', 'portal'].includes(protocol) ? 'path' : 'registry', line);
    return;
  }
  addEntry(result, name, version, line);
}

// -- yarn.lock (v1 and berry) -------------------------------------------------
const YARN_FIELD = /^\s+"?(version|resolved|resolution)"?[:\s]\s*(.+?)\s*$/;
export function parseYarnLock(source) {
  const result = emptyResult('npm', 'yarn.lock');
  const all = sourceLines(source, result);
  let header = null; let headerLine = 0; let fields = {};
  const flush = () => {
    if (header) addYarnBlock(result, header, fields, headerLine);
    header = null; fields = {};
  };
  for (let index = 0; index < all.length; index++) {
    const raw = all[index];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (/^\S/.test(raw)) {
      flush();
      const match = /^(.*):\s*$/.exec(raw);
      if (match) { header = match[1].trim(); headerLine = index + 1; }
      continue;
    }
    if (!header) continue;
    const field = YARN_FIELD.exec(raw);
    if (field && fields[field[1]] === undefined) fields[field[1]] = unquote(field[2]);
  }
  flush();
  return result;
}
function addYarnBlock(result, header, fields, line) {
  const first = unquote(header.split(',')[0]);
  if (first === '__metadata' || !first) return;
  const at = first.lastIndexOf('@');
  if (at <= 0) { unresolve(result, 'malformed', line); return; }
  const name = first.slice(0, at);
  const range = first.slice(at + 1);
  const protocol = /^([a-z+]+):/i.exec(range)?.[1]?.toLowerCase() || 'npm';
  if (protocol === 'workspace') { unresolve(result, 'workspace', line); return; }
  if (['file', 'link', 'portal', 'patch', 'exec'].includes(protocol)) { unresolve(result, 'path', line); return; }
  if (protocol.includes('git') || protocol === 'ssh') { unresolve(result, 'git', line); return; }
  const descriptor = String(fields.resolution || fields.resolved || '');
  if (/git\+|\.git(?:#|$)|^(?:git|ssh):/i.test(descriptor)) { unresolve(result, 'git', line); return; }
  if (fields.resolution && !/@npm[:%]/i.test(fields.resolution)) { unresolve(result, 'registry', line); return; }
  if (!fields.resolution && fields.resolved && !NPM_REGISTRY_HOSTS.has(hostOf(fields.resolved))) { unresolve(result, 'registry', line); return; }
  if (protocol !== 'npm' && protocol !== 'semver') { unresolve(result, 'registry', line); return; }
  if (!fields.version) { unresolve(result, 'version', line); return; }
  addEntry(result, name, fields.version, line);
}

// -- shared TOML block reader (poetry.lock, uv.lock, Cargo.lock) --------------
function tomlPackageBlocks(source, result) {
  const all = sourceLines(source, result);
  const blocks = []; let current = null; let sub = null;
  for (let index = 0; index < all.length; index++) {
    const line = all[index].trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '[[package]]') {
      if (blocks.length >= MAX_ENTRIES) { result.truncated = true; break; }
      current = { line: index + 1, fields: new Map(), source: new Map() }; sub = null; blocks.push(current); continue;
    }
    if (line.startsWith('[')) {
      if (/^\[package\.source\]$/.test(line)) { sub = 'source'; continue; }
      if (/^\[\[?package\./.test(line)) { sub = 'other'; continue; }
      current = null; sub = null; continue;
    }
    if (!current || sub === 'other') continue;
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!pair) continue;
    const target = sub === 'source' ? current.source : current.fields;
    if (!target.has(pair[1])) target.set(pair[1], pair[2]);
    if (sub !== 'source' && pair[1] === 'source') for (const [key, value] of inlineTable(pair[2])) if (!current.source.has(key)) current.source.set(key, value);
  }
  return blocks;
}
function inlineTable(value) {
  const raw = String(value).trim();
  if (!raw.startsWith('{')) return [];
  const end = raw.lastIndexOf('}');
  return [...raw.slice(1, end < 0 ? raw.length : end).matchAll(/([A-Za-z0-9_.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}]+)/g)]
    .map((match) => [match[1], unquote(match[2])]);
}
const tomlField = (map, key) => (map.has(key) ? unquote(map.get(key)) : '');

export function parsePoetryLock(source) {
  const result = emptyResult('PyPI', 'poetry.lock');
  for (const block of tomlPackageBlocks(source, result)) {
    const kind = tomlField(block.source, 'type');
    const url = tomlField(block.source, 'url');
    if (kind === 'git') { unresolve(result, 'git', block.line); continue; }
    if (kind === 'directory' || kind === 'file') { unresolve(result, 'path', block.line); continue; }
    if (kind === 'url') { unresolve(result, 'registry', block.line); continue; }
    if (kind === 'legacy' && !PYPI_HOSTS.has(hostOf(url))) { unresolve(result, 'registry', block.line); continue; }
    addEntry(result, tomlField(block.fields, 'name'), tomlField(block.fields, 'version'), block.line);
  }
  return result;
}

export function parseUvLock(source) {
  const result = emptyResult('PyPI', 'uv.lock');
  for (const block of tomlPackageBlocks(source, result)) {
    const registry = tomlField(block.source, 'registry');
    if (block.source.has('git')) { unresolve(result, 'git', block.line); continue; }
    if (block.source.has('virtual') || block.source.has('editable')) { unresolve(result, 'workspace', block.line); continue; }
    if (block.source.has('directory') || block.source.has('path')) { unresolve(result, 'path', block.line); continue; }
    if (block.source.has('url')) { unresolve(result, 'registry', block.line); continue; }
    if (!registry) { unresolve(result, 'malformed', block.line); continue; }
    if (!PYPI_HOSTS.has(hostOf(registry))) { unresolve(result, 'registry', block.line); continue; }
    addEntry(result, tomlField(block.fields, 'name'), tomlField(block.fields, 'version'), block.line);
  }
  return result;
}

export function parseCargoLock(source) {
  const result = emptyResult('crates.io', 'Cargo.lock');
  for (const block of tomlPackageBlocks(source, result)) {
    const origin = tomlField(block.fields, 'source');
    // A Cargo.lock entry with no source is a local workspace member.
    if (!origin) { unresolve(result, 'workspace', block.line); continue; }
    if (/^git\+/i.test(origin)) { unresolve(result, 'git', block.line); continue; }
    if (!/^(?:sparse\+|registry\+)?https:\/\/github\.com\/rust-lang\/crates\.io-index/i.test(origin)
      && !/^(?:sparse\+)?https:\/\/index\.crates\.io\//i.test(origin)) { unresolve(result, 'registry', block.line); continue; }
    addEntry(result, tomlField(block.fields, 'name'), tomlField(block.fields, 'version'), block.line);
  }
  return result;
}

// -- Gemfile.lock -------------------------------------------------------------
export function parseGemfileLock(source) {
  const result = emptyResult('RubyGems', 'Gemfile.lock');
  const all = sourceLines(source, result);
  let section = null; let remote = ''; let inSpecs = false;
  for (let index = 0; index < all.length; index++) {
    const raw = all[index];
    if (!raw.trim()) continue;
    if (/^\S/.test(raw)) { section = raw.trim(); remote = ''; inSpecs = false; continue; }
    const trimmed = raw.trim();
    if (/^remote:/.test(trimmed)) { remote = trimmed.slice('remote:'.length).trim(); continue; }
    if (trimmed === 'specs:') { inSpecs = true; continue; }
    if (!inSpecs) continue;
    // Four-space lines are resolved gems; deeper lines are their constraints.
    const spec = /^ {4}([A-Za-z0-9._-]+) \(([^()]+)\)\s*$/.exec(raw);
    if (!spec) continue;
    if (section !== 'GEM') { unresolve(result, section === 'PATH' ? 'path' : section === 'GIT' ? 'git' : 'registry', index + 1); continue; }
    if (!RUBYGEMS_HOSTS.has(hostOf(remote))) { unresolve(result, 'registry', index + 1); continue; }
    // A dash in a Gemfile.lock version separates the platform, never a prerelease.
    const version = spec[2].includes('-') ? spec[2].slice(0, spec[2].indexOf('-')) : spec[2];
    addEntry(result, spec[1], version, index + 1);
  }
  return result;
}

// -- JSON lockfiles -----------------------------------------------------------
// Line numbers for JSON lockfiles come from a single ordered pass so evidence
// can point at the entry without re-scanning the file per package.
function jsonLineIndex(source, pattern) {
  const map = new Map();
  const text = String(source);
  let line = 1; let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    while (cursor < match.index) { if (text.charCodeAt(cursor) === 10) line++; cursor++; }
    if (!map.has(match[1])) map.set(match[1], line);
  }
  return map;
}
// Pipfile.lock keys the package by name; composer.lock stores it as a value.
const jsonKeyLines = (source) => jsonLineIndex(source, /"((?:[^"\\]|\\.){1,214})"\s*:/g);
const jsonNameValueLines = (source) => jsonLineIndex(source, /"name"\s*:\s*"((?:[^"\\]|\\.){1,214})"/g);

export function parseComposerLock(source) {
  const result = emptyResult('Packagist', 'composer.lock');
  let data;
  try { data = JSON.parse(String(source)); } catch { result.error = 'composer.lock is not valid JSON.'; return result; }
  const lineFor = jsonNameValueLines(source);
  for (const group of ['packages', 'packages-dev']) {
    const list = Array.isArray(data?.[group]) ? data[group] : [];
    for (const item of list) {
      const name = typeof item?.name === 'string' ? item.name : '';
      const version = typeof item?.version === 'string' ? item.version : '';
      const line = lineFor.get(name);
      if (!name || !version) { unresolve(result, 'malformed', line); continue; }
      if (String(item?.dist?.type || '') === 'path' || String(item?.source?.type || '') === 'path') { unresolve(result, 'path', line); continue; }
      if (/^dev-/.test(version) || /^dev-/.test(String(item?.version_normalized || ''))) { unresolve(result, 'version', line); continue; }
      addEntry(result, name, version, line);
    }
  }
  return result;
}

export function parsePipfileLock(source) {
  const result = emptyResult('PyPI', 'Pipfile.lock');
  let data;
  try { data = JSON.parse(String(source)); } catch { result.error = 'Pipfile.lock is not valid JSON.'; return result; }
  const lineFor = jsonKeyLines(source);
  const sources = new Map((Array.isArray(data?._meta?.sources) ? data._meta.sources : [])
    .filter((entry) => entry && typeof entry.name === 'string').map((entry) => [entry.name, String(entry.url || '')]));
  const defaultUrl = sources.size ? [...sources.values()][0] : 'https://pypi.org/simple';
  for (const group of ['default', 'develop']) {
    const packages = data?.[group];
    if (!packages || typeof packages !== 'object' || Array.isArray(packages)) continue;
    for (const [name, spec] of Object.entries(packages)) {
      const line = lineFor.get(name);
      if (!spec || typeof spec !== 'object') { unresolve(result, 'malformed', line); continue; }
      if (spec.git || spec.ref) { unresolve(result, 'git', line); continue; }
      if (spec.path || spec.file || spec.editable) { unresolve(result, 'path', line); continue; }
      const url = spec.index ? sources.get(String(spec.index)) ?? '' : defaultUrl;
      if (!PYPI_HOSTS.has(hostOf(url))) { unresolve(result, 'registry', line); continue; }
      const version = typeof spec.version === 'string' ? spec.version : '';
      if (!/^==[^=\s]/.test(version)) { unresolve(result, 'version', line); continue; }
      addEntry(result, name, version.slice(2), line);
    }
  }
  return result;
}

// -- format registry ----------------------------------------------------------
export const OSV_LOCKFILE_PARSERS = Object.freeze({
  'pnpm-lock.yaml': parsePnpmLock,
  'yarn.lock': parseYarnLock,
  'poetry.lock': parsePoetryLock,
  'uv.lock': parseUvLock,
  'Pipfile.lock': parsePipfileLock,
  'Cargo.lock': parseCargoLock,
  'Gemfile.lock': parseGemfileLock,
  'composer.lock': parseComposerLock,
});
export const OSV_SUPPORTED_LOCKFILES = Object.freeze(Object.keys(OSV_LOCKFILE_PARSERS));

export function osvLockfileFormat(relativePath) {
  const basename = String(relativePath).replaceAll('\\', '/').split('/').pop() || '';
  return Object.prototype.hasOwnProperty.call(OSV_LOCKFILE_PARSERS, basename) ? basename : null;
}

export function parseOsvLockfile(format, source) {
  const parser = OSV_LOCKFILE_PARSERS[format];
  if (!parser) return { ...emptyResult('', String(format)), error: 'Unsupported lockfile format.' };
  const started = Date.now();
  const result = parser(source);
  if (Date.now() - started > PARSE_BUDGET_MS) { result.truncated = true; result.error = result.error || 'Lockfile parsing exceeded its time bound.'; }
  return result;
}

// -- CVSS ---------------------------------------------------------------------
const CVSS3 = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { H: 0.56, L: 0.22, N: 0 },
  PR: { U: { N: 0.85, L: 0.62, H: 0.27 }, C: { N: 0.85, L: 0.68, H: 0.5 } },
};

// CVSS v3.x base score only. Other vector versions are left unparsed rather
// than approximated, which keeps the "severity was not provided" path honest.
export function cvssBaseScore(vector) {
  const raw = String(vector ?? '').trim();
  if (!/^CVSS:3\.[01]\//.test(raw) || raw.length > 200) return null;
  const parts = new Map(raw.split('/').slice(1).map((piece) => piece.split(':')).filter((pair) => pair.length === 2));
  const scope = parts.get('S');
  if (scope !== 'U' && scope !== 'C') return null;
  const av = CVSS3.AV[parts.get('AV')]; const ac = CVSS3.AC[parts.get('AC')];
  const ui = CVSS3.UI[parts.get('UI')]; const pr = CVSS3.PR[scope][parts.get('PR')];
  const c = CVSS3.CIA[parts.get('C')]; const i = CVSS3.CIA[parts.get('I')]; const a = CVSS3.CIA[parts.get('A')];
  if ([av, ac, ui, pr, c, i, a].some((value) => typeof value !== 'number')) return null;
  const iss = 1 - ((1 - c) * (1 - i) * (1 - a));
  const impact = scope === 'U' ? 6.42 * iss : (7.52 * (iss - 0.029)) - (3.25 * Math.pow(iss - 0.02, 15));
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  const base = scope === 'U' ? Math.min(impact + exploitability, 10) : Math.min(1.08 * (impact + exploitability), 10);
  return Math.ceil(Number(base.toFixed(5)) * 10) / 10;
}

export function severityFromAdvisory(vulnerability) {
  const entries = Array.isArray(vulnerability?.severity) ? vulnerability.severity : [];
  for (const entry of entries) {
    if (!entry || typeof entry.score !== 'string') continue;
    if (!/^CVSS_V3/i.test(String(entry.type || ''))) continue;
    const score = cvssBaseScore(entry.score);
    if (score == null) continue;
    return { severity: score >= 7 ? 'urgent' : score >= 4 ? 'important' : 'smaller', score, provided: true };
  }
  // No parseable CVSS: report the advisory at `important` and say so. Other
  // database_specific fields are deliberately not interpreted.
  return { severity: 'important', score: null, provided: false };
}

export function advisoryFixedVersions(vulnerability, ecosystem, name) {
  const affected = Array.isArray(vulnerability?.affected) ? vulnerability.affected : [];
  const fixed = [];
  for (const item of affected.slice(0, 100)) {
    if (String(item?.package?.ecosystem || '').split(':')[0] !== ecosystem) continue;
    if (canonicalPackageName(ecosystem, item?.package?.name) !== name) continue;
    for (const range of (Array.isArray(item.ranges) ? item.ranges : []).slice(0, 50)) {
      for (const event of (Array.isArray(range.events) ? range.events : []).slice(0, 200)) {
        const value = typeof event?.fixed === 'string' ? canonicalVersion(ecosystem, event.fixed) : null;
        if (value && !fixed.includes(value)) fixed.push(value);
      }
    }
  }
  return fixed.slice(0, 20);
}

// -- OSV client ---------------------------------------------------------------
async function boundedJson(response, maxBytes) {
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = String(await response.text());
    if (text.length > maxBytes) throw new Error('OSV response exceeded the response byte bound.');
    return JSON.parse(text);
  }
  const reader = body.getReader();
  const chunks = []; let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? value?.length ?? 0;
      if (total > maxBytes) throw new Error('OSV response exceeded the response byte bound.');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function requestSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('OSV request timed out.')), timeoutMs);
  const abort = () => controller.abort(new Error('Security scan was cancelled.'));
  if (signal?.aborted) abort();
  signal?.addEventListener?.('abort', abort, { once: true });
  return { signal: controller.signal, release: () => { clearTimeout(timer); signal?.removeEventListener?.('abort', abort); } };
}

async function osvPost(fetchImpl, url, body, { signal, timeoutMs, maxResponseBytes }) {
  const scoped = requestSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST', signal: scoped.signal, redirect: 'error',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response || response.ok === false) throw new Error(`OSV request failed with status ${response?.status ?? 'unknown'}.`);
    return await boundedJson(response, maxResponseBytes);
  } finally { scoped.release(); }
}

async function osvGet(fetchImpl, url, { signal, timeoutMs, maxResponseBytes }) {
  const scoped = requestSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, { method: 'GET', signal: scoped.signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (!response || response.ok === false) throw new Error(`OSV request failed with status ${response?.status ?? 'unknown'}.`);
    return await boundedJson(response, maxResponseBytes);
  } finally { scoped.release(); }
}

const VALID_ADVISORY_ID = /^[A-Za-z][A-Za-z0-9._:-]{2,160}$/;

// Every submitted tuple gets exactly one outcome. A short, long, or misordered
// response leaves its tuples unmatched, and unmatched tuples become gaps.
export async function queryOsvBatch({ entries, fetchImpl, signal, timeoutMs, maxResponseBytes, batchSize }) {
  const outcomes = entries.map(() => ({ status: 'gap', reason: 'network', ids: [] }));
  const size = Math.max(1, Math.min(batchSize || OSV_BATCH_SIZE, OSV_BATCH_SIZE));
  const batches = [];
  for (let start = 0; start < entries.length; start += size) batches.push(start);
  if (batches.length > MAX_BATCH_REQUESTS) {
    for (let index = batches[MAX_BATCH_REQUESTS]; index < entries.length; index++) outcomes[index] = { status: 'gap', reason: 'limit', ids: [] };
    batches.length = MAX_BATCH_REQUESTS;
  }
  for (const start of batches) {
    const slice = entries.slice(start, start + size);
    // Only ecosystem, name and version leave the machine. No path, no source,
    // no project identity.
    const queries = slice.map((entry) => ({ package: { ecosystem: entry.ecosystem, name: entry.name }, version: entry.version }));
    let payload;
    try { payload = await osvPost(fetchImpl, OSV_QUERYBATCH_URL, { queries }, { signal, timeoutMs, maxResponseBytes }); }
    catch { continue; }
    const results = Array.isArray(payload?.results) ? payload.results : null;
    if (!results || results.length !== queries.length) continue;
    for (let offset = 0; offset < slice.length; offset++) {
      const vulns = results[offset]?.vulns;
      if (vulns !== undefined && !Array.isArray(vulns)) continue;
      const ids = (Array.isArray(vulns) ? vulns : [])
        .map((item) => (typeof item?.id === 'string' ? item.id : ''))
        .filter((id) => VALID_ADVISORY_ID.test(id));
      if (Array.isArray(vulns) && ids.length !== vulns.length) continue;
      outcomes[start + offset] = ids.length ? { status: 'vulnerable', ids: ids.slice(0, MAX_ADVISORIES_PER_ENTRY) } : { status: 'clean', ids: [] };
    }
  }
  return outcomes;
}

// -- audit --------------------------------------------------------------------
function unresolvedSummary(unresolved) {
  const counts = new Map();
  for (const item of unresolved) counts.set(item.reason, (counts.get(item.reason) || 0) + 1);
  return [...counts.entries()].sort((left, right) => left[0].localeCompare(right[0]))
    .map(([reason, count]) => ({ reason, count, label: UNRESOLVED_LABELS[reason] || reason }));
}

function gapPhrase(summary) {
  return summary.map((item) => `${item.count} ${item.label} ${item.count === 1 ? 'entry' : 'entries'} could not be resolved`).join(' · ');
}

export async function auditOsvLockfile({
  root, relativePath, signal, limits = {}, fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, batchSize = OSV_BATCH_SIZE,
} = {}) {
  const format = osvLockfileFormat(relativePath);
  const findings = [];
  const metadata = { engine: 'osv', format: format || 'unknown', registryNetwork: false, dependencyResolution: 'disabled', scope: 'Only entries whose ecosystem, package name and exact version are proven from this lockfile.' };
  const finish = (status, reason, cancelled = false) => ({
    findings, coverage: [{ id: `dependencies:${relativePath}`, scanner: 'dependencies', path: relativePath, status, ...(reason ? { reason } : {}), metadata }],
    issue: status !== 'scanned', cancelled,
  });
  if (!format) return finish('gap', 'This lockfile format is not supported by the bounded scanner.');
  if (signal?.aborted) return finish('gap', 'Cancelled before this lockfile was checked.', true);

  let source;
  try { source = await readSecurityFile(root, relativePath, { maxBytes: limits.maxFileBytes ?? 2_000_000 }); }
  catch { return finish('gap', 'The lockfile could not be read within the scan boundary.'); }

  const parsed = parseOsvLockfile(format, source.content);
  const summary = unresolvedSummary(parsed.unresolved);
  metadata.ecosystem = parsed.ecosystem;
  metadata.unresolved = parsed.unresolved.length;
  if (summary.length) metadata.unresolvedByReason = Object.fromEntries(summary.map((item) => [item.reason, item.count]));
  if (parsed.error) return finish('gap', `${parsed.error} No entry in this file was checked.`);
  if (!parsed.entries.length) {
    metadata.checked = 0;
    return finish('gap', parsed.unresolved.length
      ? `No entry in this ${format} could be resolved to an exact version · ${gapPhrase(summary)}.`
      : `No dependency entry could be read from this ${format}.`);
  }
  if (typeof fetchImpl !== 'function') {
    metadata.checked = 0;
    return finish('gap', 'No network client was available to reach the advisory service.');
  }

  metadata.registryNetwork = true;
  const outcomes = await queryOsvBatch({
    entries: parsed.entries, fetchImpl, signal, timeoutMs,
    maxResponseBytes: limits.maxCommandOutputBytes ?? MAX_RESPONSE_BYTES, batchSize,
  });
  if (signal?.aborted) return finish('gap', 'This lockfile check was cancelled.', true);

  const details = new Map();
  let detailRequests = 0;
  let detailIssue = false;
  for (let index = 0; index < parsed.entries.length; index++) {
    const outcome = outcomes[index];
    if (outcome.status !== 'vulnerable') continue;
    const entry = parsed.entries[index];
    for (const id of outcome.ids) {
      if (details.has(id)) continue;
      if (detailRequests >= MAX_DETAIL_REQUESTS) { detailIssue = true; details.set(id, null); continue; }
      detailRequests += 1;
      try {
        details.set(id, await osvGet(fetchImpl, `${OSV_VULNERABILITY_URL}${encodeURIComponent(id)}`, { signal, timeoutMs, maxResponseBytes: limits.maxCommandOutputBytes ?? MAX_RESPONSE_BYTES }));
      } catch { details.set(id, null); detailIssue = true; }
    }
    for (const id of outcome.ids) {
      const advisory = details.get(id) || null;
      const rated = advisory ? severityFromAdvisory(advisory) : { severity: 'important', score: null, provided: false };
      const fixVersions = advisory ? advisoryFixedVersions(advisory, entry.ecosystem, entry.name) : [];
      const ruleId = `osv:${id}`;
      const container = `${entry.name}@${entry.version}`;
      const fingerprint = hash(['cve', ruleId, relativePath, container]);
      const impact = advisory && typeof advisory.summary === 'string' && advisory.summary.trim()
        ? advisory.summary
        : 'This locked version has a published security advisory. Review the advisory and its affected behavior.';
      findings.push(scrubSecurity({
        id: fingerprint, fingerprint, type: 'cve', scanner: 'dependencies', ruleId, path: relativePath, container,
        title: `${entry.name} ${entry.version} has a known dependency vulnerability`,
        impact: `${String(impact).slice(0, 700)}${rated.provided ? ` CVSS base score ${rated.score}.` : ' Severity was not provided by the advisory, so this is reported as important.'}`,
        severity: rated.severity,
        occurrences: [{ path: relativePath, line: entry.line, evidence: `${entry.name}@${entry.version} — ${id}` }],
        remediation: {
          ecosystem: entry.ecosystem, currentVersion: entry.version, fixVersions,
          advisory: `https://osv.dev/vulnerability/${encodeURIComponent(id)}`,
          summary: 'Review the advisory and update the locked dependency.',
          steps: [
            fixVersions.length ? `Move to a fixed release (${fixVersions.join(', ')}).` : 'Check the advisory for a fixed release; the advisory record listed none.',
            'Regenerate the lockfile with the project’s own package manager.',
            'Run the project regression tests and re-run the security audit.',
          ],
        },
      }));
    }
  }

  const gapped = outcomes.filter((outcome) => outcome.status === 'gap').length;
  const checked = parsed.entries.length - gapped;
  metadata.checked = checked;
  metadata.queried = parsed.entries.length;
  metadata.unanswered = gapped;
  if (detailIssue) metadata.advisoryDetailIncomplete = true;
  const pieces = [`${checked} exact locked ${checked === 1 ? 'version' : 'versions'} checked`];
  if (summary.length) pieces.push(gapPhrase(summary));
  if (gapped) pieces.push(`${gapped} ${gapped === 1 ? 'entry' : 'entries'} were not answered by the advisory service`);
  if (parsed.truncated) pieces.push('the parser bound was reached before the whole file was read');
  if (detailIssue) pieces.push('some advisory records could not be retrieved, so their severity was not provided');
  if (!checked) return finish('gap', `No entry in this ${format} could be checked · ${pieces.slice(1).join(' · ')}.`);
  // A degraded advisory lookup leaves part of the file unanalyzed, so it is
  // reported as partial rather than fully scanned.
  const partial = Boolean(gapped || parsed.unresolved.length || parsed.truncated || detailIssue);
  return finish(partial ? 'partial' : 'scanned', `${pieces.join(' · ')}.`);
}
