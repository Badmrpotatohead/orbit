// Agent Sessions expose the agent's own configuration without translating it into
// an Orbit policy.  The editor deals in the runner's native text only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import TOML from '@iarna/toml';

import { AGENT_SESSION_CONFIG_DIR_NAME } from './recorded-outcomes.js';
import { resolveConfigIsolation } from '../agent-config-isolation.js';
import { mcpPreallowableReadToolNames } from '../mcp-tool-effects.js';

const RUNNER_ALIASES = Object.freeze({ 'claude-code': 'claude', agy: 'antigravity' });

const RULES = Object.freeze({
  claude: Object.freeze({
    file: 'settings.json', format: 'json', section: 'permissions', measured: true,
    silences: (value) => ['bypassPermissions', 'dontAsk', 'auto'].includes(value?.defaultMode)
      ? `defaultMode = ${JSON.stringify(value.defaultMode)}` : null,
  }),
  codex: Object.freeze({
    file: 'config.toml', format: 'toml', section: 'approval_policy, sandbox_mode', measured: true,
    keys: Object.freeze(['approval_policy', 'sandbox_mode']),
    silences: (value) => value?.approval_policy === 'never' ? 'approval_policy = "never"' : null,
  }),
  // GROK_HOME itself is verified, but the installed CLI did not read config.toml
  // during the measurement recorded in audit-024. Keep this unavailable until its
  // permission section can be demonstrated rather than guessing a file shape.
  grok: Object.freeze({ file: 'config.toml', format: 'toml', section: 'unmeasured', measured: false }),
  // OpenCode's installed CLI resolves this file below XDG_CONFIG_HOME. Its XDG
  // credential isolation remains unverified, so this is deliberately read-only.
  opencode: Object.freeze({
    file: 'opencode/opencode.json', format: 'json', section: 'permission', measured: true,
    silences: (value) => isAllAllow(value) ? 'permission = all allow' : null,
  }),
  antigravity: Object.freeze({ file: 'config.json', format: 'json', section: 'unmeasured', measured: false }),
});

function canonicalRunnerId(runnerId) {
  const id = String(runnerId || '').trim().toLowerCase();
  return RUNNER_ALIASES[id] || id;
}

function isAllAllow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const leaves = Object.values(value);
  return leaves.length > 0 && leaves.every((entry) => entry === 'allow' || isAllAllow(entry));
}

function parseJsonObject(text, label) {
  try {
    const value = text.trim() ? JSON.parse(text) : {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('root must be an object');
    return value;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function parseTomlObject(text, label) {
  try {
    const value = text.trim() ? TOML.parse(text) : {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('root must be a table');
    return value;
  } catch (error) {
    throw new Error(`${label} is not valid TOML: ${error.message}`);
  }
}

function skipJsonWhitespace(text, index) {
  while (index < text.length && /\s/.test(text[index])) index += 1;
  return index;
}

function jsonStringEnd(text, index) {
  if (text[index] !== '"') throw new Error('expected JSON string');
  index += 1;
  while (index < text.length) {
    if (text[index] === '\\') { index += 2; continue; }
    if (text[index] === '"') return index + 1;
    index += 1;
  }
  throw new Error('unterminated JSON string');
}

function jsonValueEnd(text, start) {
  let index = skipJsonWhitespace(text, start);
  if (text[index] === '"') return jsonStringEnd(text, index);
  if (text[index] !== '{' && text[index] !== '[') {
    while (index < text.length && !/[\s,}\]]/.test(text[index])) index += 1;
    return index;
  }
  const closing = text[index] === '{' ? '}' : ']';
  let depth = 0;
  for (; index < text.length; index += 1) {
    if (text[index] === '"') { index = jsonStringEnd(text, index) - 1; continue; }
    if (text[index] === '{' || text[index] === '[') depth += 1;
    if (text[index] === '}' || text[index] === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  throw new Error(`unterminated JSON value (expected ${closing})`);
}

function jsonPropertyRange(text, name) {
  const root = parseJsonObject(text, 'permission file');
  if (!Object.prototype.hasOwnProperty.call(root, name)) return null;
  let index = skipJsonWhitespace(text, 0);
  if (text[index] !== '{') throw new Error('permission file root must be an object');
  index += 1;
  while (true) {
    index = skipJsonWhitespace(text, index);
    if (text[index] === '}') return null;
    const keyStart = index;
    const keyEnd = jsonStringEnd(text, keyStart);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    index = skipJsonWhitespace(text, keyEnd);
    if (text[index] !== ':') throw new Error('expected colon after JSON property');
    const valueStart = skipJsonWhitespace(text, index + 1);
    const valueEnd = jsonValueEnd(text, valueStart);
    if (key === name) return { keyStart, start: valueStart, end: valueEnd };
    index = skipJsonWhitespace(text, valueEnd);
    if (text[index] === ',') { index += 1; continue; }
    if (text[index] === '}') return null;
    throw new Error('expected comma after JSON property');
  }
}

function topLevelTomlRanges(text, names) {
  const ranges = [];
  let inTable = false;
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const trimmed = line.trim();
    if (/^\[\[?.+\]\]?$/.test(trimmed)) inTable = true;
    if (!inTable) {
      const match = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
      if (match && names.includes(match[1])) ranges.push({ key: match[1], start: offset, end: offset + line.length });
    }
    offset += line.length;
  }
  return ranges;
}

function nativeTomlText(text, keys) {
  const parsed = parseTomlObject(text, 'permission rules');
  for (const key of Object.keys(parsed)) {
    if (!keys.includes(key)) throw new Error(`permission rules may only contain ${keys.join(', ')}`);
  }
  return { parsed, text: text.trim() ? text.replace(/\r?\n?$/, '\n') : '' };
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { encoding: 'utf8', flag: 'w' });
  renameSync(temporary, path);
}

function claudeOrbitPermissionGroups(value) {
  const allow = Array.isArray(value?.allow) ? value.allow.filter((entry) => typeof entry === 'string') : [];
  const seededSuffixes = new Set(mcpPreallowableReadToolNames().map((name) => `__${name}`));
  const orbitRules = allow.filter((rule) => /^mcp__[A-Za-z0-9_-]+__orbit_[A-Za-z0-9_]+$/.test(rule));
  return {
    seededOrbitReadRules: orbitRules.filter((rule) => seededSuffixes.has(rule.slice(rule.lastIndexOf('__')))),
    alwaysAllowRules: orbitRules.filter((rule) => !seededSuffixes.has(rule.slice(rule.lastIndexOf('__')))),
  };
}

function removeJsonProperty(source, range) {
  const afterValue = source.slice(range.end);
  const following = /^\s*,/.exec(afterValue);
  if (following) return `${source.slice(0, range.keyStart)}${afterValue.slice(following[0].length)}`;
  const before = source.slice(0, range.keyStart);
  const priorComma = /,\s*$/.exec(before);
  if (priorComma) return `${before.slice(0, priorComma.index)}${afterValue}`;
  return `${before}${afterValue}`;
}

function configHomeFor(id, orbitDir) {
  const root = join(String(orbitDir || ''), AGENT_SESSION_CONFIG_DIR_NAME);
  return id === 'claude' ? root : join(root, id);
}

function availabilityFor(id, rule, homeDir, env) {
  // FOUND IN REVIEW OF #7059: this is the same shape as the earlier runner defect in
  // audit-039 S11: a correct answer to "where would Orbit write this" with no answer to
  // "will the Session read it".
  //
  // This editor writes into Orbit's isolated configuration directory. Since #7059 a
  // Session is only isolated for some runners; the rest reuse the login and the
  // configuration in the operator's own home. So for a shared runner the editor was
  // writing a file the agent would never open - measured: the Codex editor targets
  // .orbit/agent-sessions-config/codex/config.toml while a Codex Session reads
  // %USERPROFILE%\.codex. Editing it looked like it worked and changed nothing.
  //
  // Gated on the SAME decision `recordedLaunchEnvironment` uses, never a second copy of
  // the reasoning - one answer to one question is the whole point of this change.
  //
  // The CONSERVATIVE branch is deliberate. Repointing the editor at the operator's real
  // Codex or OpenCode configuration would mean Orbit writing managed permission rules into
  // files the user owns and other tools share, which needs its own disclosure and consent.
  // That is recorded as the deferred alternative in audit-039 S14, not built here.
  const decision = resolveConfigIsolation({
    runnerId: id,
    env: env || process.env,
    ...(homeDir === undefined ? {} : { homeDir }),
  });
  if (decision.isolate !== true) {
    return {
      editable: false,
      reason: 'This Session uses the configuration file in your own home directory, so these permission rules live there and can be edited there. Orbit does not write into it.',
    };
  }
  if (rule.measured !== true) {
    return { editable: false, reason: 'This agent’s permission-rule file shape has not been measured yet.' };
  }
  return { editable: true, reason: null };
}

/** Return the native permission-rule adapter for one runner and one Orbit config root. */
export function agentPermissionConfigFor(runnerId, { orbitDir, homeDir, env } = {}) {
  const id = canonicalRunnerId(runnerId);
  const rule = RULES[id];
  if (!rule) return null;
  // `homeDir` is injectable for the same reason `startAgentSession` takes one: whether a
  // Session is isolated depends on where the operator's login lives, and a fixture that
  // read the real home would be measuring the test machine rather than the rule.
  const availability = availabilityFor(id, rule, homeDir, env);
  // A shared Claude Session reads the operator's rules. Display those rules read-only;
  // the availability gate below refuses every write into the shared configuration.
  const decision = id === 'claude' ? resolveConfigIsolation({ runnerId: id, homeDir, env: env || process.env }) : null;
  const home = decision && !decision.isolate ? decision.sharedConfigDir : configHomeFor(id, orbitDir);
  const filePath = join(home, rule.file);

  function read() {
    const source = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
    if (rule.format === 'json') {
      const parsed = parseJsonObject(source, 'permission file');
      const range = source ? jsonPropertyRange(source, rule.section) : null;
      const value = parsed[rule.section];
      return {
        text: range ? source.slice(range.start, range.end) : '', silencesAsk: rule.silences?.(value) || null,
        ...(id === 'claude' ? claudeOrbitPermissionGroups(value) : {}),
      };
    }
    const parsed = parseTomlObject(source, 'permission file');
    const ranges = topLevelTomlRanges(source, rule.keys || []);
    const text = ranges.map((range) => source.slice(range.start, range.end)).join('');
    return { text, silencesAsk: rule.silences?.(parsed) || null };
  }

  function write(text) {
    if (!availability.editable) return { ok: false, reason: availability.reason, status: 409 };
    const proposed = String(text ?? '');
    let source;
    try { source = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''; } catch (error) {
      return { ok: false, reason: `Could not read the agent configuration: ${error.message}`, status: 400 };
    }
    try {
      if (rule.format === 'json') {
        const current = parseJsonObject(source, 'permission file');
        const nextValue = proposed.trim() ? JSON.parse(proposed) : undefined;
        const currentSilences = rule.silences?.(current[rule.section]) || null;
        const nextSilences = rule.silences?.(nextValue) || null;
        if (currentSilences !== nextSilences) {
          return { ok: false, reason: 'The setting that makes this agent answer permission questions itself cannot be changed here.', status: 400 };
        }
        const range = source ? jsonPropertyRange(source, rule.section) : null;
        let next;
        if (range) {
          next = proposed.trim() ? `${source.slice(0, range.start)}${proposed}${source.slice(range.end)}` : removeJsonProperty(source, range);
        } else if (!proposed.trim()) {
          next = source || '{}\n';
        } else {
          const closing = source.lastIndexOf('}');
          const prefix = source.slice(0, closing).trimEnd();
          const comma = prefix.endsWith('{') ? '' : ',';
          next = `${prefix}${comma}\n  ${JSON.stringify(rule.section)}: ${proposed}\n}${source.slice(closing + 1)}`;
        }
        parseJsonObject(next, 'permission file');
        atomicWrite(filePath, next);
      } else {
        const current = parseTomlObject(source, 'permission file');
        const next = nativeTomlText(proposed, rule.keys || []);
        const currentSilences = rule.silences?.(current) || null;
        const nextSilences = rule.silences?.(next.parsed) || null;
        if (currentSilences !== nextSilences) {
          return { ok: false, reason: 'The setting that makes this agent answer permission questions itself cannot be changed here.', status: 400 };
        }
        const ranges = topLevelTomlRanges(source, rule.keys || []);
        let nextSource = source;
        for (const range of [...ranges].reverse()) nextSource = `${nextSource.slice(0, range.start)}${nextSource.slice(range.end)}`;
        if (next.text) nextSource = `${nextSource}${nextSource && !nextSource.endsWith('\n') ? '\n' : ''}${next.text}`;
        parseTomlObject(nextSource, 'permission file');
        atomicWrite(filePath, nextSource);
      }
      return { ok: true, ...read() };
    } catch (error) {
      return { ok: false, reason: `Permission rules were not saved: ${error.message}`, status: 400 };
    }
  }

  function updateClaudeAllow(mutator) {
    if (id !== 'claude') return { ok: false, reason: 'This runner has no native Orbit tool-rule format.', status: 409 };
    if (!availability.editable) return { ok: false, reason: availability.reason, status: 409 };
    try {
      const source = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      const current = parseJsonObject(source, 'permission file');
      const permissions = current.permissions == null ? {} : current.permissions;
      const allow = permissions.allow == null ? [] : permissions.allow;
      if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)
        || !Array.isArray(allow) || !allow.every((entry) => typeof entry === 'string')) throw new Error('permissions.allow must be an array of strings');
      const nextAllow = mutator([...allow]);
      if (!Array.isArray(nextAllow) || !nextAllow.every((entry) => typeof entry === 'string')) throw new Error('invalid permission rule update');
      const next = { ...current, permissions: { ...permissions, allow: nextAllow } };
      atomicWrite(filePath, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, ...read() };
    } catch (error) {
      return { ok: false, reason: `Permission rules were not saved: ${error.message}`, status: 400 };
    }
  }

  function stopPreallowingOrbitReads() {
    const suffixes = new Set(mcpPreallowableReadToolNames().map((name) => `__${name}`));
    return updateClaudeAllow((allow) => allow.filter((entry) => !suffixes.has(entry.slice(entry.lastIndexOf('__')))));
  }

  function removeAlwaysAllowRule(toolName) {
    const target = String(toolName || '').trim();
    if (!/^mcp__[A-Za-z0-9_-]+__orbit_[A-Za-z0-9_]+$/.test(target)) return { ok: false, reason: 'Invalid Orbit tool rule.', status: 400 };
    return updateClaudeAllow((allow) => allow.filter((entry) => entry !== target));
  }

  return Object.freeze({
    configHome: (targetOrbitDir) => decision && !decision.isolate ? home : configHomeFor(id, targetOrbitDir),
    file: rule.file,
    format: rule.format,
    section: rule.section,
    read,
    write,
    stopPreallowingOrbitReads,
    removeAlwaysAllowRule,
    availability,
    filePath,
  });
}

export function listAgentPermissionConfigs({ orbitDir } = {}) {
  return Object.keys(RULES).map((runnerId) => ({ runnerId, adapter: agentPermissionConfigFor(runnerId, { orbitDir }) }));
}
