// Configuration and infrastructure checks.
//
// Every check in this module judges a project's *effective* state, never a
// single file read in isolation:
//   * Supabase migrations are replayed in order, so only the final state of a
//     table produces a finding. A later migration that enables row level
//     security or drops a permissive policy makes the project safe and no
//     finding is emitted.
//   * GitHub Actions permissions are read at the workflow level and the job
//     level together, and the wording never claims a workflow is unsafe when
//     only inherited repository or organization defaults would decide.
//   * Dockerfiles are read stage by stage, so a secret in an intermediate
//     stage is still reported and the final stage's user is judged on the
//     final stage alone.
//
// Anything the parsers cannot interpret is an explicit coverage gap, never a
// clean result, and no secret value is ever placed in evidence.
import { createHash } from 'node:crypto';
import path from 'node:path';

import { PATTERNS } from '../apollo/secret-scan.js';
import { maskSecurityText, readSecurityFile } from './safety.js';

export const CONFIG_SCANNER = 'config';
const DEFAULT_LIMITS = Object.freeze({ maxFileBytes: 512_000, maxFiles: 2_000 });
const MAX_SOURCE_MAP_FINDINGS = 25;
const ENV_FILE_NAMES = new Set(['.env', '.env.local', '.env.production']);
const SOURCE_MAP_PATH = /^(?:.*\/)?(?:dist|build|out)\/.*\.map$/i;
const NEXT_SOURCE_MAP_PATH = /^(?:.*\/)?\.next\/static\/.*\.map$/i;
const SUPABASE_MIGRATION_PATH = /(?:^|\/)supabase\/migrations\/[^/]+\.sql$/i;
const WORKFLOW_PATH = /(?:^|\/)\.github\/workflows\/[^/]+\.(?:ya?ml)$/i;
const FIREBASE_RULES_FILES = new Set(['firestore.rules', 'storage.rules']);
const DOCKERFILE_NAME = /^(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_.-]+)?$|\.Dockerfile$/;

function normalizeRelative(value) { return String(value).split('\\').join('/'); }
function coverage(relativePath, status, reason, metadata) {
  const record = { id: `${CONFIG_SCANNER}:${relativePath}`, scanner: CONFIG_SCANNER, path: relativePath, status };
  if (reason) record.reason = reason;
  if (metadata) record.metadata = metadata;
  return record;
}
function fingerprintOf(ruleId, container) {
  return createHash('sha256').update(['config', ruleId, container].join('\0')).digest('hex').slice(0, 32);
}
function cancelled(signal) { return Boolean(signal?.aborted); }
function pathSelected(relativePath, scope) {
  if (!scope?.paths) return true;
  const wanted = Array.isArray(scope.paths) ? scope.paths : [scope.paths];
  if (!wanted.length) return true;
  return wanted.some((entry) => {
    const normalized = normalizeRelative(entry).replace(/^\.\//, '').replace(/\/$/, '');
    return relativePath === normalized || relativePath.startsWith(`${normalized}/`);
  });
}
function ruleSelected(ruleId, scope) {
  if (!scope?.rules) return true;
  const wanted = Array.isArray(scope.rules) ? scope.rules : [scope.rules];
  return wanted.map(String).includes(ruleId);
}
function evidenceText(value) { return maskSecurityText(String(value ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300); }

function buildFinding({ ruleId, title, impact, severity, relativePath, container, line, evidence, summary, steps }) {
  const fingerprint = fingerprintOf(ruleId, container);
  return {
    id: fingerprint,
    fingerprint,
    type: 'config',
    scanner: CONFIG_SCANNER,
    ruleId,
    title,
    impact,
    severity,
    path: relativePath,
    container,
    occurrences: [{ path: relativePath, line: Math.max(1, Number(line) || 1), evidence: evidenceText(evidence) }],
    remediation: { summary, steps },
  };
}

// -- secret-shaped values ------------------------------------------------------
// Shared redaction patterns include context-only matchers. Only credential
// shapes may raise a severity here, and the matched value is never returned.
const VALUE_PATTERNS = PATTERNS.filter((pattern) => !['orbit-path', 'env-style-secret'].includes(pattern.label));
const PLACEHOLDER_VALUE = /(?:example|placeholder|sample|fixture|dummy|changeme|change[-_ ]?this|replace[-_ ]?me|redacted|masked|fake|test[-_ ]?value|not[-_ ]?a[-_ ]?real|your[-_ ]?(?:token|key|secret|password)|\[vault:|xxxx)/i;
const SECRET_NAME = /(?:secret|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|client[_-]?secret|auth[_-]?key|dsn|connection[_-]?string)/i;
const VARIABLE_REFERENCE = /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\(|\{\{/;

function entropy(value) {
  if (value.length < 16 || value.length > 2_000 || new Set(value).size < 6) return false;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  const bits = [...counts.values()].reduce((sum, count) => { const p = count / value.length; return sum - p * Math.log2(p); }, 0);
  return bits >= 2.5;
}

// Returns a pattern label when the value looks like a real credential, or null.
// The caller must never print the value itself.
export function secretShapedValue(name, value) {
  const candidate = String(value ?? '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
  if (!candidate || PLACEHOLDER_VALUE.test(candidate)) return null;
  if (VARIABLE_REFERENCE.test(candidate)) return null;
  for (const pattern of VALUE_PATTERNS) {
    const flags = pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`;
    if (new RegExp(pattern.re.source, flags).test(candidate)) return pattern.label;
  }
  if (SECRET_NAME.test(String(name || '')) && candidate.length >= 16 && entropy(candidate)) return 'high-entropy-value';
  return null;
}

// -- SQL statement splitting ---------------------------------------------------
// Comments, quoted literals and dollar-quoted bodies are consumed so a `;`
// inside them cannot split a statement. An unterminated construct is reported
// rather than silently truncating the replay.
export function splitSqlStatements(text) {
  const source = String(text ?? '');
  const statements = [];
  let buffer = '';
  let line = 1;
  let startLine = 1;
  let index = 0;
  const push = () => {
    const trimmed = buffer.trim();
    if (trimmed) statements.push({ text: trimmed, line: startLine });
    buffer = '';
    startLine = line;
  };
  while (index < source.length) {
    const char = source[index];
    if (char === '\n') { line += 1; buffer += char; index += 1; if (!buffer.trim()) startLine = line; continue; }
    if (char === '-' && source[index + 1] === '-') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end === -1) return { statements, unterminated: 'a block comment is never closed' };
      line += source.slice(index, end).split('\n').length - 1;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      let cursor = index + 1;
      while (cursor < source.length) {
        if (source[cursor] === char && source[cursor + 1] === char) { cursor += 2; continue; }
        if (source[cursor] === char) break;
        if (source[cursor] === '\n') line += 1;
        cursor += 1;
      }
      if (cursor >= source.length) return { statements, unterminated: 'a quoted literal is never closed' };
      buffer += source.slice(index, cursor + 1);
      index = cursor + 1;
      continue;
    }
    if (char === '$') {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(source.slice(index));
      if (tag) {
        const close = source.indexOf(tag[0], index + tag[0].length);
        if (close === -1) return { statements, unterminated: 'a dollar-quoted body is never closed' };
        const body = source.slice(index, close + tag[0].length);
        line += body.split('\n').length - 1;
        buffer += body;
        index = close + tag[0].length;
        continue;
      }
    }
    if (char === ';') { push(); index += 1; continue; }
    buffer += char;
    index += 1;
  }
  push();
  return { statements, unterminated: null };
}

function unquoteIdentifier(value) {
  const raw = String(value || '').trim().replace(/[,;()]+$/, '');
  if (/^".*"$/.test(raw)) return raw.slice(1, -1);
  return raw.toLowerCase();
}
function qualifiedName(value) {
  const raw = String(value || '').trim().replace(/[,;]+$/, '');
  const parts = raw.match(/"(?:[^"]|"")*"|[^.]+/g) || [raw];
  const name = unquoteIdentifier(parts[parts.length - 1]);
  const schema = parts.length > 1 ? unquoteIdentifier(parts[parts.length - 2]) : 'public';
  return { schema, name, key: `${schema}.${name}` };
}
function balancedAfter(text, startIndex) {
  let depth = 0;
  for (let index = startIndex; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'" || char === '"') {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== char) cursor += 1;
      index = cursor;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') { depth -= 1; if (depth === 0) return text.slice(startIndex + 1, index); }
  }
  return null;
}
function clauseExpression(rest, keyword) {
  const match = new RegExp(`\\b${keyword}\\s*\\(`, 'i').exec(rest);
  if (!match) return undefined;
  const body = balancedAfter(rest, match.index + match[0].length - 1);
  return body === null ? undefined : body.trim();
}
function isLiteralTrue(expression) {
  if (expression === undefined) return false;
  let value = String(expression).trim();
  while (/^\(.*\)$/.test(value)) {
    const inner = balancedAfter(value, 0);
    if (inner === null) break;
    value = inner.trim();
  }
  return /^true$/i.test(value);
}

// Statement heads that can never change table existence, row level security or
// a policy. Anything outside this list and the handled forms below is treated
// as uninterpretable rather than assumed harmless.
const INERT_STATEMENT = /^(?:select|insert|update|delete|with|grant|revoke|comment|set|reset|begin|commit|rollback|start|savepoint|analyze|vacuum|truncate|notify|listen|refresh|copy|explain|prepare|deallocate|discard|lock|checkpoint|create\s+(?:or\s+replace\s+)?(?:unique\s+)?(?:index|extension|schema|function|procedure|trigger|type|sequence|view|materialized\s+view|domain|role|publication|aggregate|cast|collation|operator|rule|server|statistics|text\s+search\s+\w+)|drop\s+(?:if\s+exists\s+)?(?:index|extension|schema|function|procedure|trigger|type|sequence|view|materialized\s+view|domain|role|publication|constraint|column|owned)|alter\s+(?:index|extension|schema|function|procedure|trigger|type|sequence|view|materialized\s+view|domain|role|publication|default\s+privileges|database))\b/i;
const DYNAMIC_STATEMENT = /^(?:do|execute|perform)\b|\bexecute\s+format\s*\(/i;
const ALTER_TABLE_INERT = /^(?:add|drop\s+(?:column|constraint|default|not\s+null)|alter|validate|set|reset|inherit|no\s+inherit|owner\s+to|cluster|rename\s+(?:column|constraint)|attach|detach|replica\s+identity|force\s+row\s+level\s+security|no\s+force\s+row\s+level\s+security|enable\s+(?:always\s+|replica\s+)?trigger|disable\s+trigger|enable\s+rule|disable\s+rule|add\s+constraint)\b/i;

// Replays migrations in file order and returns the final state per table.
export function replayMigrations(files) {
  const tables = new Map();
  const fileGaps = [];
  let globalGap = null;
  const touch = (key, seed) => {
    if (!tables.has(key)) tables.set(key, { ...seed, policies: new Map(), gap: null });
    return tables.get(key);
  };
  for (const file of files) {
    const split = splitSqlStatements(file.text);
    if (split.unterminated) {
      fileGaps.push({ path: file.path, reason: `SQL could not be parsed: ${split.unterminated}.` });
      globalGap ||= `${file.path} could not be parsed, so no table's final state is known.`;
    }
    for (const statement of split.statements) {
      const flat = statement.text.replace(/\s+/g, ' ').trim();
      const record = { path: file.path, line: statement.line, text: statement.text };
      if (DYNAMIC_STATEMENT.test(flat)) {
        const named = [...tables.keys()].filter((key) => {
          const short = key.split('.')[1];
          return new RegExp(`\\b${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(flat);
        });
        if (named.length) for (const key of named) tables.get(key).gap = `${file.path} runs dynamic SQL that names this table, so its final state is unknown.`;
        else globalGap ||= `${file.path} runs dynamic SQL that names no table, so no table's final state is known.`;
        continue;
      }
      let match = /^create\s+(?:unlogged\s+|temp(?:orary)?\s+|global\s+|local\s+)*table\s+(?:if\s+not\s+exists\s+)?("(?:[^"]|"")*"|[^\s(]+)/i.exec(flat);
      if (match) {
        const identity = qualifiedName(match[1]);
        const existing = tables.get(identity.key);
        if (existing) { existing.exists = true; existing.definedIn = record; }
        else touch(identity.key, { ...identity, exists: true, rls: false, definedIn: record, rlsSource: null });
        continue;
      }
      match = /^drop\s+table\s+(?:if\s+exists\s+)?([\s\S]+?)(?:\s+cascade|\s+restrict)?$/i.exec(flat);
      if (match) {
        for (const entry of match[1].split(',')) {
          const identity = qualifiedName(entry);
          if (tables.has(identity.key)) tables.get(identity.key).exists = false;
        }
        continue;
      }
      match = /^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?("(?:[^"]|"")*"|[^\s]+)\s+([\s\S]+)$/i.exec(flat);
      if (match) {
        const identity = qualifiedName(match[1]);
        const rest = match[2].trim();
        const entry = touch(identity.key, { ...identity, exists: true, rls: false, definedIn: record, rlsSource: null });
        const rename = /^rename\s+to\s+("(?:[^"]|"")*"|[^\s]+)$/i.exec(rest);
        if (rename) {
          const next = qualifiedName(`${identity.schema}.${unquoteIdentifier(rename[1])}`);
          tables.delete(identity.key);
          entry.schema = next.schema; entry.name = next.name; entry.key = next.key;
          tables.set(next.key, entry);
          continue;
        }
        if (/^enable\s+row\s+level\s+security$/i.test(rest)) { entry.rls = true; entry.rlsSource = record; continue; }
        if (/^disable\s+row\s+level\s+security$/i.test(rest)) { entry.rls = false; entry.rlsSource = record; continue; }
        if (ALTER_TABLE_INERT.test(rest)) continue;
        entry.gap = `${file.path} line ${statement.line} uses an ALTER TABLE form this check does not interpret.`;
        continue;
      }
      match = /^create\s+policy\s+([\s\S]+?)\s+on\s+("(?:[^"]|"")*"|[^\s]+)([\s\S]*)$/i.exec(flat);
      if (match) {
        const identity = qualifiedName(match[2]);
        const entry = touch(identity.key, { ...identity, exists: true, rls: false, definedIn: record, rlsSource: null });
        const rest = match[3] || '';
        const command = (/\bfor\s+(all|select|insert|update|delete)\b/i.exec(rest)?.[1] || 'all').toLowerCase();
        entry.policies.set(unquoteIdentifier(match[1]), {
          name: unquoteIdentifier(match[1]),
          command,
          using: clauseExpression(rest, 'using'),
          check: clauseExpression(rest, 'with\\s+check'),
          record,
        });
        continue;
      }
      match = /^drop\s+policy\s+(?:if\s+exists\s+)?([\s\S]+?)\s+on\s+("(?:[^"]|"")*"|[^\s]+)/i.exec(flat);
      if (match) {
        const identity = qualifiedName(match[2]);
        tables.get(identity.key)?.policies.delete(unquoteIdentifier(match[1]));
        continue;
      }
      match = /^alter\s+policy\s+([\s\S]+?)\s+on\s+("(?:[^"]|"")*"|[^\s]+)([\s\S]*)$/i.exec(flat);
      if (match) {
        const identity = qualifiedName(match[2]);
        const entry = tables.get(identity.key);
        const policy = entry?.policies.get(unquoteIdentifier(match[1]));
        if (policy) {
          const rest = match[3] || '';
          const using = clauseExpression(rest, 'using');
          const check = clauseExpression(rest, 'with\\s+check');
          if (using !== undefined) policy.using = using;
          if (check !== undefined) policy.check = check;
          policy.record = record;
        }
        continue;
      }
      if (INERT_STATEMENT.test(flat)) continue;
      globalGap ||= `${file.path} line ${statement.line} uses a statement this check does not interpret.`;
    }
  }
  if (globalGap) for (const entry of tables.values()) entry.gap ||= globalGap;
  return { tables, fileGaps, globalGap };
}

// -- minimal YAML ---------------------------------------------------------------
// GitHub workflow files use a small YAML subset. This reader covers block
// mappings, block sequences, block scalars and single-line flow collections.
// Anchors, aliases, tags, merge keys, multi-document files and anything else
// return a gap so the workflow is never judged from a partial reading.
const LINES = Symbol('yaml-lines');
const KEY_LINE = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^:#\s][^:#]*?))\s*:(?:\s+([\s\S]*?)\s*|\s*)$/;

function indentOf(line) { return line.length - line.trimStart().length; }
function isBlank(line) { return !line.trim() || /^\s*#/.test(line); }
function stripComment(value) {
  let quote = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) { if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '#' && (index === 0 || /\s/.test(value[index - 1]))) return value.slice(0, index).trim();
  }
  return value.trim();
}
function splitFlow(body) {
  const parts = [];
  let depth = 0; let quote = null; let current = '';
  for (const char of body) {
    if (quote) { current += char; if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === '[' || char === '{') depth += 1;
    if (char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}
function parseScalar(raw, context) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (/^[&*]/.test(value) || /^!!?/.test(value)) { context.gap ||= 'anchors, aliases and tags are not interpreted'; return null; }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) { context.gap ||= 'a flow sequence spans multiple lines'; return null; }
    return splitFlow(value.slice(1, -1)).map((item) => parseScalar(item, context));
  }
  if (value.startsWith('{')) {
    if (!value.endsWith('}')) { context.gap ||= 'a flow mapping spans multiple lines'; return null; }
    const map = {};
    Object.defineProperty(map, LINES, { value: {}, enumerable: false });
    for (const item of splitFlow(value.slice(1, -1))) {
      const at = item.indexOf(':');
      if (at === -1) { context.gap ||= 'a flow mapping entry has no key'; return map; }
      map[parseScalar(item.slice(0, at), context)] = parseScalar(item.slice(at + 1), context);
    }
    return map;
  }
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) return value.slice(1, -1).replace(/\\(.)/g, '$1');
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  if (/^(?:true|yes|on)$/i.test(value)) return true;
  if (/^(?:false|no|off)$/i.test(value)) return false;
  if (/^(?:null|~)$/i.test(value)) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}
function readBlockScalar(context, parentIndent) {
  const out = [];
  let blockIndent = null;
  while (context.i < context.lines.length) {
    const line = context.lines[context.i];
    if (!line.trim()) { out.push(''); context.i += 1; continue; }
    const indent = indentOf(line);
    if (indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = indent;
    if (indent < blockIndent) break;
    out.push(line.slice(blockIndent));
    context.i += 1;
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}
function skipBlank(context) { while (context.i < context.lines.length && isBlank(context.lines[context.i])) context.i += 1; }
function parseNode(context, indent) {
  skipBlank(context);
  if (context.i >= context.lines.length) return null;
  return /^\s*-(?:\s|$)/.test(context.lines[context.i]) ? parseSequence(context, indent) : parseMapping(context, indent);
}
function parseSequence(context, indent) {
  const items = [];
  Object.defineProperty(items, LINES, { value: [], enumerable: false });
  while (!context.gap) {
    skipBlank(context);
    if (context.i >= context.lines.length) break;
    const line = context.lines[context.i];
    const current = indentOf(line);
    if (current < indent || !/^\s*-(?:\s|$)/.test(line)) break;
    if (current > indent) { context.gap ||= `unexpected indentation at line ${context.i + 1}`; break; }
    const lineNumber = context.i + 1;
    const after = line.slice(current + 1);
    const trimmed = stripComment(after);
    if (!trimmed) {
      context.i += 1;
      skipBlank(context);
      const childIndent = context.i < context.lines.length ? indentOf(context.lines[context.i]) : -1;
      items.push(childIndent > current ? parseNode(context, childIndent) : null);
    } else if (KEY_LINE.test(trimmed)) {
      const childIndent = current + 1 + (after.length - after.trimStart().length);
      context.lines[context.i] = ' '.repeat(childIndent) + after.trimStart();
      items.push(parseMapping(context, childIndent));
    } else {
      items.push(parseScalar(trimmed, context));
      context.i += 1;
    }
    items[LINES].push(lineNumber);
  }
  return items;
}
function parseMapping(context, indent) {
  const map = {};
  Object.defineProperty(map, LINES, { value: {}, enumerable: false });
  while (!context.gap) {
    skipBlank(context);
    if (context.i >= context.lines.length) break;
    const line = context.lines[context.i];
    const current = indentOf(line);
    if (current < indent) break;
    if (current > indent) { context.gap ||= `unexpected indentation at line ${context.i + 1}`; break; }
    if (/^\s*-(?:\s|$)/.test(line)) break;
    const match = KEY_LINE.exec(line.slice(current));
    if (!match) { context.gap ||= `line ${context.i + 1} is not a mapping entry`; break; }
    const key = match[1] ?? match[2]?.replace(/''/g, "'") ?? match[3].trim();
    if (key === '<<') { context.gap ||= 'merge keys are not interpreted'; break; }
    const inline = match[4];
    const lineNumber = context.i + 1;
    context.i += 1;
    if (inline === undefined || stripComment(inline) === '') {
      skipBlank(context);
      const childIndent = context.i < context.lines.length ? indentOf(context.lines[context.i]) : -1;
      map[key] = childIndent > current ? parseNode(context, childIndent) : null;
    } else if (/^[|>][-+]?\d*$/.test(inline.trim())) {
      map[key] = readBlockScalar(context, current);
    } else {
      map[key] = parseScalar(stripComment(inline), context);
    }
    map[LINES][key] = lineNumber;
  }
  return map;
}
export function parseWorkflowYaml(text) {
  const raw = String(text ?? '').split(/\r?\n/);
  if (raw.some((line) => /^\s+/.test(line) && /\t/.test(line.slice(0, indentOf(line))))) return { document: null, gap: 'tab indentation is not interpreted' };
  const lines = [];
  let seenDocument = false;
  for (const line of raw) {
    if (/^(?:---|\.\.\.)\s*$/.test(line)) {
      if (seenDocument) return { document: null, gap: 'multi-document YAML is not interpreted' };
      seenDocument = true;
      lines.push('');
      continue;
    }
    lines.push(line);
  }
  const context = { lines, i: 0, gap: null };
  const document = parseNode(context, 0);
  if (context.gap) return { document: null, gap: context.gap };
  skipBlank(context);
  if (context.i < context.lines.length) return { document: null, gap: `line ${context.i + 1} could not be read` };
  if (!document || typeof document !== 'object' || Array.isArray(document)) return { document: null, gap: 'the workflow is not a mapping' };
  return { document, gap: null };
}
function lineOf(node, key, fallback = 1) {
  const lines = node?.[LINES];
  if (!lines) return fallback;
  const value = Array.isArray(lines) ? lines[key] : lines[key];
  return Number(value) || fallback;
}

// -- checks ---------------------------------------------------------------------
function supabaseChecks({ files, scope, findings, records }) {
  const replay = replayMigrations(files);
  for (const gap of replay.fileGaps) records.push(coverage(gap.path, 'gap', gap.reason));
  for (const file of files) {
    if (replay.fileGaps.some((gap) => gap.path === file.path)) continue;
    records.push(coverage(file.path, 'scanned', undefined, { kind: 'supabase-migration' }));
  }
  for (const entry of [...replay.tables.values()].sort((left, right) => left.key.localeCompare(right.key))) {
    const tablePath = `table:${entry.key}`;
    if (!entry.exists) { records.push(coverage(tablePath, 'not_applicable', 'the table is dropped by a later migration', { kind: 'supabase-table', table: entry.key })); continue; }
    if (entry.gap) { records.push(coverage(tablePath, 'gap', entry.gap, { kind: 'supabase-table', table: entry.key })); continue; }
    if (entry.schema !== 'public') { records.push(coverage(tablePath, 'not_applicable', 'the table is not in the public schema', { kind: 'supabase-table', table: entry.key })); continue; }
    records.push(coverage(tablePath, 'scanned', undefined, { kind: 'supabase-table', table: entry.key, rowLevelSecurity: entry.rls, policies: entry.policies.size }));
    const source = entry.rlsSource || entry.definedIn;
    if (!entry.rls && ruleSelected('config.supabase.rls-disabled', scope)) {
      findings.push(buildFinding({
        ruleId: 'config.supabase.rls-disabled',
        title: `Supabase table ${entry.key} ends the migrations without row level security`,
        impact: 'After every migration is applied this table has no row level security, so any client holding the project\'s anon key can read or change its rows.',
        severity: 'urgent',
        relativePath: source.path,
        container: `supabase::${entry.key}`,
        line: source.line,
        evidence: `final state after ${files.length} migration${files.length === 1 ? '' : 's'}: ${entry.key} row level security not enabled`,
        summary: 'Enable row level security on the table and add the policies its callers need.',
        steps: [`Add a migration with ALTER TABLE ${entry.key} ENABLE ROW LEVEL SECURITY.`, 'Add the policies each role needs, then re-run the audit to confirm the final state.'],
      }));
    }
    for (const policy of [...entry.policies.values()].sort((left, right) => left.name.localeCompare(right.name))) {
      const writeCommand = ['all', 'insert', 'update', 'delete'].includes(policy.command);
      if (!writeCommand) continue;
      const permissiveUsing = isLiteralTrue(policy.using);
      const permissiveCheck = isLiteralTrue(policy.check);
      if (!permissiveUsing && !permissiveCheck) continue;
      if (!ruleSelected('config.supabase.permissive-write-policy', scope)) continue;
      findings.push(buildFinding({
        ruleId: 'config.supabase.permissive-write-policy',
        title: `Supabase write policy ${policy.name} on ${entry.key} allows every caller`,
        impact: `The policy still exists after every migration and its ${permissiveUsing ? 'USING' : 'WITH CHECK'} expression is the literal true, so any caller the policy applies to can write these rows.`,
        severity: 'urgent',
        relativePath: policy.record.path,
        container: `supabase::${entry.key}::${policy.name}`,
        line: policy.record.line,
        evidence: `${policy.command.toUpperCase()} policy ${policy.name} on ${entry.key} with ${permissiveUsing ? 'USING (true)' : 'WITH CHECK (true)'}`,
        summary: 'Replace the always-true expression with a condition that names the caller allowed to write.',
        steps: ['Rewrite the policy so the expression compares the row to auth.uid() or another caller identity.', 'Re-run the audit so the final migration state is checked again.'],
      }));
    }
  }
}

function firebaseRulesChecks({ relativePath, text, scope, findings, records }) {
  const lines = String(text).split(/\r?\n/);
  let flagged = false;
  lines.forEach((line, index) => {
    const match = /^\s*allow\s+([A-Za-z,\s]+?)\s*(?::\s*if\s+(.+?))?\s*;/.exec(line);
    if (!match) return;
    const operations = match[1].split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
    const condition = match[2] === undefined ? 'true' : match[2].trim();
    if (!/^true$/i.test(condition)) return;
    const reachable = operations.filter((value) => ['read', 'write', 'get', 'list', 'create', 'update', 'delete'].includes(value));
    if (!reachable.length) return;
    if (!ruleSelected('config.firebase.public-rule', scope)) return;
    flagged = true;
    findings.push(buildFinding({
      ruleId: 'config.firebase.public-rule',
      title: `${path.basename(relativePath)} allows ${reachable.join(' and ')} with no condition`,
      impact: 'The rule grants access unconditionally, so anyone who can reach the project can use it.',
      severity: 'urgent',
      relativePath,
      container: `firebase::${relativePath}::${index + 1}`,
      line: index + 1,
      evidence: line,
      summary: 'Replace the unconditional allow with a rule that checks the caller.',
      steps: ['Require an authenticated caller, or a document field that names the owner, in place of the literal true.', 'Deploy the rules and re-run the audit.'],
    }));
  });
  records.push(coverage(relativePath, 'scanned', undefined, { kind: 'firebase-rules', unconditional: flagged }));
}

function firebaseDatabaseRulesChecks({ relativePath, text, scope, findings, records }) {
  let document;
  try { document = JSON.parse(String(text).replace(/^\s*\/\/.*$/gm, '')); }
  catch (error) { records.push(coverage(relativePath, 'gap', `the rules file is not readable JSON: ${error.message.slice(0, 120)}`)); return; }
  const hits = [];
  const walk = (node, trail) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === '.read' || key === '.write') && value === true) hits.push({ key, trail: trail.length ? trail.join('/') : '/' });
      else walk(value, [...trail, key]);
    }
  };
  walk(document, []);
  for (const hit of hits) {
    if (!ruleSelected('config.firebase.database-rules-public', scope)) continue;
    findings.push(buildFinding({
      ruleId: 'config.firebase.database-rules-public',
      title: `${path.basename(relativePath)} grants ${hit.key === '.read' ? 'read' : 'write'} to everyone at ${hit.trail}`,
      impact: 'The rule is the literal true, so the data under this path is open to any caller.',
      severity: 'urgent',
      relativePath,
      container: `firebase-db::${relativePath}::${hit.trail}::${hit.key}`,
      line: 1,
      evidence: `"${hit.key}": true at ${hit.trail}`,
      summary: 'Replace true with a rule expression that checks the caller.',
      steps: ['Use auth != null, or a data comparison that names the owner, in place of true.', 'Deploy the rules and re-run the audit.'],
    }));
  }
  records.push(coverage(relativePath, 'scanned', undefined, { kind: 'firebase-database-rules', unconditional: hits.length }));
}

function envFileChecks({ relativePath, text, readError, scope, findings, records }) {
  if (!ruleSelected('config.env.tracked-file', scope)) return;
  let secretLabel = null;
  let secretLine = 1;
  let secretKey = '';
  if (typeof text === 'string') {
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length && !secretLabel; index += 1) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[index]);
      if (!match) continue;
      const label = secretShapedValue(match[1], match[2]);
      if (!label) continue;
      secretLabel = label; secretLine = index + 1; secretKey = match[1];
    }
    records.push(coverage(relativePath, 'scanned', undefined, { kind: 'env-file', secretShaped: Boolean(secretLabel) }));
  } else {
    records.push(coverage(relativePath, 'gap', `the file is tracked but could not be read for secret-shaped values: ${readError || 'read failed'}`, { kind: 'env-file' }));
  }
  findings.push(buildFinding({
    ruleId: 'config.env.tracked-file',
    title: 'environment file committed to Git',
    impact: secretLabel
      ? 'The file is tracked in Git and one of its values has the shape of a real credential, so everyone with repository access can read it.'
      : 'The file is tracked in Git, so its contents travel with every clone. No secret-shaped value was confirmed in it.',
    severity: secretLabel ? 'urgent' : 'important',
    relativePath,
    container: `env::${relativePath}`,
    line: secretLabel ? secretLine : 1,
    evidence: secretLabel ? `${secretKey}=[redacted ${secretLabel}]` : `${relativePath} is tracked in Git`,
    summary: secretLabel
      ? 'Rotate the credential, remove the file from Git, and load the values from an untracked file or a secret store.'
      : 'Remove the file from Git and keep local environment values in an untracked file.',
    steps: secretLabel
      ? ['Rotate the credential with its provider.', `Run git rm --cached ${relativePath} and add the path to .gitignore.`, 'Remove the value from Git history if the repository is shared.']
      : [`Run git rm --cached ${relativePath} and add the path to .gitignore.`, 'Keep an .env.example with placeholder values if contributors need the key names.'],
  }));
}

function sourceMapFinding(relativePath) {
  return buildFinding({
    ruleId: 'config.build.tracked-source-map',
    title: 'tracked production build source map detected',
    impact: 'A source map reconstructs the original source from the built bundle. This check reads the Git tracked-file list only and does not determine whether the file is served to anyone.',
    severity: 'smaller',
    relativePath,
    container: `build-map::${relativePath}`,
    line: 1,
    evidence: `${relativePath} is tracked in Git`,
    summary: 'Decide whether the build output belongs in Git, and whether this map should ship.',
    steps: ['Ignore the build output directory if the artifacts do not need to be committed.', 'If the build output is committed deliberately, confirm your host does not serve the .map file.'],
  });
}

function collectSecretReferences(node, found = { used: false }) {
  if (typeof node === 'string') { if (/\$\{\{\s*secrets\./.test(node)) found.used = true; return found; }
  if (Array.isArray(node)) { for (const item of node) collectSecretReferences(item, found); return found; }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'secrets' && (value === 'inherit' || (value && typeof value === 'object'))) found.used = true;
      collectSecretReferences(value, found);
    }
  }
  return found;
}
function triggerNames(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  if (value && typeof value === 'object') return Object.keys(value);
  return [];
}
const PR_HEAD_REFERENCE = /github\.event\.pull_request\.head|github\.head_ref|refs\/pull\//;

function workflowChecks({ relativePath, text, scope, findings, records }) {
  const parsed = parseWorkflowYaml(text);
  if (!parsed.document) { records.push(coverage(relativePath, 'gap', `the workflow could not be read: ${parsed.gap}.`, { kind: 'github-workflow' })); return; }
  const document = parsed.document;
  const triggers = triggerNames(document.on);
  const hasPullRequestTarget = triggers.includes('pull_request_target');
  const workflowPermissions = Object.hasOwn(document, 'permissions');
  const jobs = document.jobs && typeof document.jobs === 'object' && !Array.isArray(document.jobs) ? document.jobs : {};
  const seenUses = new Set();
  const addUnpinned = (uses, line) => {
    const value = String(uses);
    if (value.startsWith('./') || value.startsWith('../') || value.startsWith('docker://')) return;
    const at = value.lastIndexOf('@');
    const owner = value.split('/')[0].toLowerCase();
    if (['actions', 'github'].includes(owner)) return;
    const ref = at === -1 ? '' : value.slice(at + 1);
    if (/^[0-9a-f]{40}$/i.test(ref)) return;
    if (seenUses.has(value)) return;
    seenUses.add(value);
    if (!ruleSelected('config.actions.unpinned-action', scope)) return;
    findings.push(buildFinding({
      ruleId: 'config.actions.unpinned-action',
      title: `Third-party action ${value.slice(0, at === -1 ? undefined : at)} is not pinned to a commit`,
      impact: 'A tag or branch reference can be moved to different code by whoever owns the action, and the workflow would run that code on the next execution.',
      severity: 'smaller',
      relativePath,
      container: `workflow::${relativePath}::uses::${value}`,
      line,
      evidence: `uses: ${value}`,
      summary: 'Pin the action to the full commit SHA of the release you reviewed.',
      steps: ['Replace the tag with the 40-character commit SHA it points at today.', 'Keep the tag in a trailing comment so the version stays readable.'],
    }));
  };
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) continue;
    const jobPermissions = Object.hasOwn(job, 'permissions');
    const steps = Array.isArray(job.steps) ? job.steps : [];
    steps.forEach((step, index) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return;
      const stepLine = lineOf(steps, index, lineOf(job, 'steps', 1));
      const uses = typeof step.uses === 'string' ? step.uses : null;
      if (uses) addUnpinned(uses, lineOf(step, 'uses', stepLine));
      const run = typeof step.run === 'string' ? step.run : '';
      const withRef = step.with && typeof step.with === 'object' ? [step.with.ref, step.with.repository].filter((value) => typeof value === 'string').join(' ') : '';
      const checksOutHead = Boolean(uses && /^actions\/checkout@/.test(uses) && PR_HEAD_REFERENCE.test(withRef))
        || /git\s+(?:checkout|fetch|merge)[^\n]*github\.event\.pull_request\.head/.test(run);
      if (hasPullRequestTarget && checksOutHead && ruleSelected('config.actions.pull-request-target-checkout', scope)) {
        findings.push(buildFinding({
          ruleId: 'config.actions.pull-request-target-checkout',
          title: `${relativePath} runs on pull_request_target and checks out the pull request head`,
          impact: 'pull_request_target runs with the base repository\'s token and secrets. Checking out the pull request head then executes code a fork author controls with that access.',
          severity: 'urgent',
          relativePath,
          container: `workflow::${relativePath}::${jobId}::pr-target-checkout`,
          line: lineOf(step, 'uses', stepLine),
          evidence: uses ? `${uses} with a pull request head reference` : 'run step checks out the pull request head',
          summary: 'Do not check out untrusted code in a pull_request_target workflow.',
          steps: ['Move the build and test steps to a pull_request workflow that has no secrets.', 'If the base checkout must stay, remove the head ref so only the base branch is used.'],
        }));
      }
      if (/\$\{\{\s*github\.event\./.test(run) && ruleSelected('config.actions.event-interpolation-in-run', scope)) {
        findings.push(buildFinding({
          ruleId: 'config.actions.event-interpolation-in-run',
          title: `${relativePath} interpolates event data into a shell script`,
          impact: 'Event fields such as a title, branch name or body are written by whoever opened the pull request or issue, and the expression is substituted into the script before the shell runs it.',
          severity: 'important',
          relativePath,
          container: `workflow::${relativePath}::${jobId}::${index}::event-run`,
          line: lineOf(step, 'run', stepLine),
          evidence: 'run: script contains ${{ github.event.* }}',
          summary: 'Pass the event value through an environment variable instead of interpolating it.',
          steps: ['Set env: VALUE: ${{ github.event... }} on the step and reference "$VALUE" in the script.', 'Quote the variable so word splitting cannot change the command.'],
        }));
      }
    });
    const usesSecrets = collectSecretReferences(job).used;
    if (usesSecrets && !workflowPermissions && !jobPermissions && ruleSelected('config.actions.no-explicit-permissions', scope)) {
      findings.push(buildFinding({
        ruleId: 'config.actions.no-explicit-permissions',
        title: 'no explicit least-privilege permissions block recognized; repository or organization defaults were not inspected',
        impact: `Job ${jobId} uses secrets and neither the workflow nor the job declares a permissions block, so the token it receives is whatever the repository or organization default grants. This check does not read those defaults.`,
        severity: 'smaller',
        relativePath,
        container: `workflow::${relativePath}::${jobId}::permissions`,
        line: lineOf(jobs, jobId, 1),
        evidence: `job ${jobId} uses secrets with no permissions block in this file`,
        summary: 'Declare the permissions this job needs so the token does not depend on a default you have to look up.',
        steps: ['Add permissions: with only the scopes the job needs, at the workflow or job level.', 'Check the repository and organization default workflow permissions if you want to know what is granted today.'],
      }));
    }
  }
  const topLevelSecrets = collectSecretReferences(document.env).used;
  if (topLevelSecrets && !workflowPermissions && ruleSelected('config.actions.no-explicit-permissions', scope)) {
    findings.push(buildFinding({
      ruleId: 'config.actions.no-explicit-permissions',
      title: 'no explicit least-privilege permissions block recognized; repository or organization defaults were not inspected',
      impact: 'The workflow puts secrets in its top-level env and declares no permissions block, so the token it receives is whatever the repository or organization default grants. This check does not read those defaults.',
      severity: 'smaller',
      relativePath,
      container: `workflow::${relativePath}::workflow::permissions`,
      line: lineOf(document, 'env', 1),
      evidence: 'workflow env uses secrets with no permissions block in this file',
      summary: 'Declare the permissions this workflow needs so the token does not depend on a default you have to look up.',
      steps: ['Add permissions: with only the scopes the workflow needs.', 'Check the repository and organization default workflow permissions if you want to know what is granted today.'],
    }));
  }
  records.push(coverage(relativePath, 'scanned', undefined, {
    kind: 'github-workflow',
    jobs: Object.keys(jobs).length,
    workflowPermissions,
    pullRequestTarget: hasPullRequestTarget,
  }));
}

function dockerInstructions(text) {
  const lines = String(text).split(/\r?\n/);
  const instructions = [];
  let buffer = '';
  let start = 0;
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (!buffer && (!line.trim() || /^\s*#/.test(line))) return;
    if (!buffer) start = index + 1;
    const continues = /\\\s*$/.test(line);
    buffer += line.replace(/\\\s*$/, ' ');
    if (continues) return;
    const trimmed = buffer.trim();
    if (trimmed) instructions.push({ text: trimmed, line: start });
    buffer = '';
  });
  if (buffer.trim()) instructions.push({ text: buffer.trim(), line: start });
  return instructions;
}
function splitAssignments(rest) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const char of rest) {
    if (quote) { current += char; if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (/\s/.test(char)) { if (current) { parts.push(current); current = ''; } continue; }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function dockerfileChecks({ relativePath, text, scope, findings, records }) {
  const instructions = dockerInstructions(text);
  const stages = [];
  for (const instruction of instructions) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(instruction.text);
    if (from) { stages.push({ name: from[2] ? from[2].toLowerCase() : String(stages.length), base: from[1], line: instruction.line, user: false }); continue; }
    if (!stages.length) {
      // ARG before the first FROM is a build-time global; keep it in a stage-less
      // bucket so a literal secret there is still reported.
      stages.push({ name: 'global', base: null, line: instruction.line, user: false, preamble: true });
    }
    const stage = stages[stages.length - 1];
    if (/^USER\s+\S/i.test(instruction.text)) { stage.user = true; continue; }
    const assignment = /^(ENV|ARG)\s+([\s\S]+)$/i.exec(instruction.text);
    if (!assignment) continue;
    if (/--mount=type=secret/i.test(instruction.text)) continue;
    const keyword = assignment[1].toUpperCase();
    const rest = assignment[2].trim();
    const parts = splitAssignments(rest);
    const pairs = [];
    if (parts.every((part) => part.includes('='))) for (const part of parts) { const at = part.indexOf('='); pairs.push([part.slice(0, at), part.slice(at + 1)]); }
    else if (keyword === 'ENV' && parts.length >= 2) pairs.push([parts[0], parts.slice(1).join(' ')]);
    for (const [name, value] of pairs) {
      const label = secretShapedValue(name, value);
      if (!label) continue;
      if (!ruleSelected('config.docker.literal-secret', scope)) continue;
      findings.push(buildFinding({
        ruleId: 'config.docker.literal-secret',
        title: `${keyword} ${name} holds a literal secret-shaped value`,
        impact: `The value is written into the image. Layers from an intermediate stage stay in the build cache and in image history, so a later stage that does not copy the value does not remove it.`,
        severity: 'urgent',
        relativePath,
        container: `docker::${relativePath}::${stage.name}::${name}`,
        line: instruction.line,
        evidence: `${keyword} ${name}=[redacted ${label}]`,
        summary: 'Remove the literal value and rotate the credential.',
        steps: ['Rotate the credential with its provider.', 'Pass the value at run time, or use RUN --mount=type=secret for a build-time secret so it never enters a layer.'],
      }));
    }
  }
  const buildStages = stages.filter((stage) => !stage.preamble);
  const finalStage = buildStages[buildStages.length - 1];
  if (finalStage && !finalStage.user && !/^scratch$/i.test(String(finalStage.base)) && ruleSelected('config.docker.no-final-user', scope)) {
    findings.push(buildFinding({
      ruleId: 'config.docker.no-final-user',
      title: 'The final build stage does not set a USER',
      impact: 'Without a USER instruction the container process runs as root inside the image, which gives a compromised process more of the container than it needs.',
      severity: 'smaller',
      relativePath,
      container: `docker::${relativePath}::final-user`,
      line: finalStage.line,
      evidence: `final stage ${finalStage.name} from ${finalStage.base} sets no USER`,
      summary: 'Add a non-root USER to the final stage.',
      steps: ['Create or reuse an unprivileged account in the final stage and add a USER instruction before the entrypoint.', 'Confirm the application can still write to the paths it needs.'],
    }));
  }
  records.push(coverage(relativePath, 'scanned', undefined, { kind: 'dockerfile', stages: buildStages.length, finalStageUser: Boolean(finalStage?.user) }));
}

// -- entry point ----------------------------------------------------------------
export async function scanConfig({ root, signal, scope, limits: suppliedLimits, trackedPaths, onProgress } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(suppliedLimits || {}) };
  const findings = [];
  const records = [];
  if (cancelled(signal)) return { findings, coverage: [coverage('.', 'gap', 'cancelled before the configuration checks ran')], issue: true, cancelled: true };
  if (!trackedPaths) {
    return { findings, coverage: [coverage('.', 'gap', 'the Git tracked-file list was unavailable, so configuration and infrastructure checks did not run')], issue: true, cancelled: false };
  }
  const tracked = [...trackedPaths].map(normalizeRelative).filter((value) => pathSelected(value, scope)).sort((left, right) => left.localeCompare(right));
  const report = (relativePath) => { try { onProgress?.({ scanner: CONFIG_SCANNER, path: relativePath }); } catch { /* reporting is best effort */ } };
  const read = async (relativePath) => {
    try {
      const result = await readSecurityFile(root, relativePath, { maxBytes: limits.maxFileBytes });
      return { text: result.content };
    } catch (error) { return { error: error.code === 'file_limit' ? `file exceeds the ${limits.maxFileBytes} byte bound` : `read failed: ${error.code || 'error'}` }; }
  };

  const migrationPaths = tracked.filter((value) => SUPABASE_MIGRATION_PATH.test(value));
  const migrationFiles = [];
  for (const relativePath of migrationPaths) {
    if (cancelled(signal)) return { findings, coverage: [...records, coverage('.', 'gap', 'cancelled while reading Supabase migrations')], issue: true, cancelled: true };
    report(relativePath);
    const result = await read(relativePath);
    if (result.error) records.push(coverage(relativePath, 'gap', result.error, { kind: 'supabase-migration' }));
    else migrationFiles.push({ path: relativePath, text: result.text });
  }
  if (migrationPaths.length && migrationFiles.length !== migrationPaths.length) {
    records.push(coverage('supabase/migrations', 'gap', 'at least one migration could not be read, so no table\'s final state is known', { kind: 'supabase-replay' }));
  } else if (migrationFiles.length) {
    supabaseChecks({ files: migrationFiles, scope, findings, records });
  }

  let sourceMaps = 0;
  for (const relativePath of tracked) {
    if (cancelled(signal)) return { findings, coverage: [...records, coverage('.', 'gap', 'cancelled before the remaining configuration files were checked')], issue: true, cancelled: true };
    const basename = path.posix.basename(relativePath);
    if (SOURCE_MAP_PATH.test(relativePath) || NEXT_SOURCE_MAP_PATH.test(relativePath)) {
      sourceMaps += 1;
      if (!ruleSelected('config.build.tracked-source-map', scope)) continue;
      if (sourceMaps <= MAX_SOURCE_MAP_FINDINGS) { findings.push(sourceMapFinding(relativePath)); records.push(coverage(relativePath, 'scanned', undefined, { kind: 'source-map' })); }
      continue;
    }
    if (ENV_FILE_NAMES.has(basename)) {
      report(relativePath);
      const result = await read(relativePath);
      envFileChecks({ relativePath, text: result.text, readError: result.error, scope, findings, records });
      continue;
    }
    if (FIREBASE_RULES_FILES.has(basename)) {
      report(relativePath);
      const result = await read(relativePath);
      if (result.error) records.push(coverage(relativePath, 'gap', result.error, { kind: 'firebase-rules' }));
      else firebaseRulesChecks({ relativePath, text: result.text, scope, findings, records });
      continue;
    }
    if (basename === 'database.rules.json') {
      report(relativePath);
      const result = await read(relativePath);
      if (result.error) records.push(coverage(relativePath, 'gap', result.error, { kind: 'firebase-database-rules' }));
      else firebaseDatabaseRulesChecks({ relativePath, text: result.text, scope, findings, records });
      continue;
    }
    if (WORKFLOW_PATH.test(relativePath)) {
      report(relativePath);
      const result = await read(relativePath);
      if (result.error) records.push(coverage(relativePath, 'gap', result.error, { kind: 'github-workflow' }));
      else workflowChecks({ relativePath, text: result.text, scope, findings, records });
      continue;
    }
    if (DOCKERFILE_NAME.test(basename)) {
      report(relativePath);
      const result = await read(relativePath);
      if (result.error) records.push(coverage(relativePath, 'gap', result.error, { kind: 'dockerfile' }));
      else dockerfileChecks({ relativePath, text: result.text, scope, findings, records });
    }
  }
  if (sourceMaps > MAX_SOURCE_MAP_FINDINGS) {
    records.push(coverage('[remaining tracked source maps]', 'partial', `${sourceMaps - MAX_SOURCE_MAP_FINDINGS} further tracked source map${sourceMaps - MAX_SOURCE_MAP_FINDINGS === 1 ? '' : 's'} were counted but not listed individually.`, { kind: 'source-map', total: sourceMaps }));
  }
  if (!records.length) records.push(coverage('.', 'not_applicable', 'no tracked configuration or infrastructure files were found'));
  const issue = records.some((record) => record.status === 'gap' || record.status === 'partial');
  return { findings, coverage: records, issue, cancelled: false };
}
