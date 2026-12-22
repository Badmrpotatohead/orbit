// Pre-trust only Orbit's exact Codex heartbeat hook. Codex stores trust by
// absolute hooks.json path plus the normalized handler identity.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import TOML from '@iarna/toml';
import { reportHelperPath } from './run-report-file.js';
import { runLaunchWorkerTask } from './launch-worker-tasks.js';

const EVENT_NAMES = new Map([
  ['PreToolUse', 'pre_tool_use'], ['PermissionRequest', 'permission_request'],
  ['PostToolUse', 'post_tool_use'], ['PreCompact', 'pre_compact'],
  ['PostCompact', 'post_compact'], ['SessionStart', 'session_start'],
  ['SessionEnd', 'session_end'], ['UserPromptSubmit', 'user_prompt_submit'],
  ['SubagentStart', 'subagent_start'], ['SubagentStop', 'subagent_stop'],
  ['Stop', 'stop'], ['Interrupt', 'interrupt'],
]);
const CONTEXT_EVENTS = new Set(['pre_tool_use', 'post_tool_use', 'session_start', 'user_prompt_submit', 'subagent_start']);
const SHORT_TIMEOUT_EVENTS = new Set(['session_end', 'interrupt']);
// Hash the repository-normalized LF content so Windows CRLF and POSIX LF
// checkouts of the same approved script share one pinned identity.
export const ORBIT_HEARTBEAT_HELPER_SHA256 = 'sha256:20e25351f67f641cb3907d8f9741c099eb8de3af8ed58e4ab806e566509cf0d8';

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]));
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function parseToml(path) {
  if (!fs.existsSync(path)) return {};
  return TOML.parse(fs.readFileSync(path, 'utf8'));
}

function sourceDigest(path) {
  return sha256(fs.readFileSync(path, 'utf8').replace(/\r\n/g, '\n'));
}

function normalizedCommand(handler, eventName) {
  const command = process.platform === 'win32' && handler.commandWindows ? handler.commandWindows : handler.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  const timeout = Math.max(1, Number(handler.timeout) || (SHORT_TIMEOUT_EVENTS.has(eventName) ? 3 : 600));
  const config = { type: 'command', command, async: eventName === 'session_end' ? false : handler.async === true, timeout: SHORT_TIMEOUT_EVENTS.has(eventName) ? Math.min(timeout, 3) : timeout };
  if (typeof handler.statusMessage === 'string') config.statusMessage = handler.statusMessage;
  if (CONTEXT_EVENTS.has(eventName) && Number.isInteger(handler.additionalContextLimit) && handler.additionalContextLimit !== 2500) config.additionalContextLimit = handler.additionalContextLimit;
  return config;
}

function hookIdentityHash(eventName, group, handler) {
  // This is Codex 0.153.4's version_for_toml() identity after normalization.
  const normalized = handler?.type === 'command' ? normalizedCommand(handler, eventName) : null;
  if (!normalized) return null;
  const identity = { event_name: eventName, hooks: [normalized] };
  if (typeof group.matcher === 'string' && group.matcher.trim()) identity.matcher = group.matcher;
  return sha256(JSON.stringify(canonicalJson(identity)));
}

function validateHeartbeatHelper(helperPath) {
  if (!helperPath || !isAbsolute(helperPath)) {
    return { ok: false, error: `heartbeat helper path is not absolute: ${helperPath || '<empty>'}` };
  }
  let stat;
  try { stat = fs.lstatSync(helperPath); } catch (error) {
    return { ok: false, error: `heartbeat helper is unavailable at ${helperPath}: ${error.message}` };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { ok: false, error: `heartbeat helper must be a regular file: ${helperPath}` };
  }
  let digest;
  try { digest = sourceDigest(helperPath); } catch (error) {
    return { ok: false, error: `heartbeat helper could not be hashed at ${helperPath}: ${error.message}` };
  }
  if (digest !== ORBIT_HEARTBEAT_HELPER_SHA256) {
    return { ok: false, error: `heartbeat helper content hash mismatch at ${helperPath}: expected ${ORBIT_HEARTBEAT_HELPER_SHA256}, got ${digest}` };
  }
  return { ok: true, helperPath, digest };
}

function validateNodeExecutable(nodeExecutable) {
  if (!nodeExecutable || !isAbsolute(nodeExecutable)) {
    return { ok: false, error: `heartbeat Node executable path is not absolute: ${nodeExecutable || '<empty>'}` };
  }
  let stat;
  try { stat = fs.statSync(nodeExecutable); } catch (error) {
    return { ok: false, error: `heartbeat Node executable is unavailable at ${nodeExecutable}: ${error.message}` };
  }
  if (!stat.isFile() || !/^node(?:\.exe)?$/i.test(basename(nodeExecutable))) {
    return { ok: false, error: `heartbeat Node executable is not an approved node binary path: ${nodeExecutable}` };
  }
  return { ok: true, nodeExecutable };
}

function isExactHeartbeatGroup(group, expectedHandler) {
  if (!group || typeof group !== 'object' || Array.isArray(group)) return false;
  if (Object.keys(group).length !== 1 || !Array.isArray(group.hooks) || group.hooks.length !== 1) return false;
  return JSON.stringify(canonicalJson(group.hooks[0])) === JSON.stringify(canonicalJson(expectedHandler));
}

function heartbeatHandler(nodeExecutable, helper) {
  const handler = { type: 'command', command: `"${nodeExecutable}" "${helper}"` };
  if (process.platform === 'win32') {
    // Codex uses the turn's shell, which can be PowerShell or cmd.exe. Launch
    // an explicit shell with an encoded, literal invocation so neither outer
    // shell needs to interpret the quoted executable path or a call operator.
    const literal = (value) => `'${value.replace(/'/g, "''")}'`;
    const script = `$ErrorActionPreference = 'Stop'; & ${literal(nodeExecutable)} ${literal(helper)}; exit $LASTEXITCODE`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    handler.commandWindows = `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }
  return handler;
}

function refuseHeartbeatTrust(message) {
  const error = new Error(message);
  error.code = 'CODEX_HEARTBEAT_PRETRUST_REFUSED';
  throw error;
}

function hookCandidates(sourcePath) {
  if (!fs.existsSync(sourcePath)) return [];
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(sourcePath, 'utf8')); } catch { return []; }
  const events = parsed?.hooks;
  if (!events || typeof events !== 'object') return [];
  const candidates = [];
  for (const [eventLabel, eventName] of EVENT_NAMES) {
    const groups = events[eventLabel];
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (!group || !Array.isArray(group.hooks)) return;
      group.hooks.forEach((handler, handlerIndex) => {
        const hash = hookIdentityHash(eventName, group, handler);
        if (hash) candidates.push({ key: `${resolve(sourcePath)}:${eventName}:${groupIndex}:${handlerIndex}`, hash, sourcePath });
      });
    });
  }
  return candidates;
}

/**
 * Before each Codex spawn, verify the shipped heartbeat helper bytes and exact
 * hooks.json handler, then pin only that normalized identity in config.toml.
 * Pure sync fs + CPU hashing, no DB and no live handles, which is exactly what
 * the `codex_hook_trust` launch-hold measurements (#7297) attributed to this
 * call. Called from the server main thread it hops through the scan-executor
 * worker seam instead of blocking the event loop other launches depend on;
 * called from inside that worker (or a test) it just runs in place.
 */
export function pretrustCodexHooks(options = {}) {
  if (isMainThread) return runLaunchWorkerTask('codex-hook-trust', options);
  return pretrustCodexHooksImpl(options);
}

function pretrustCodexHooksImpl({ codexHome, nodeExecutable } = {}) {
  const home = resolve(codexHome || process.env.CODEX_HOME || join(process.env.USERPROFILE || '', '.codex'));
  const configPath = join(home, 'config.toml');
  const hooksPath = join(home, 'hooks.json');
  const helper = reportHelperPath('touch-run-heartbeat');
  const helperValidation = validateHeartbeatHelper(helper);
  if (!helperValidation.ok) refuseHeartbeatTrust(helperValidation.error);
  const nodeValidation = validateNodeExecutable(nodeExecutable);
  if (!nodeValidation.ok) refuseHeartbeatTrust(nodeValidation.error);
  const handler = heartbeatHandler(nodeExecutable, helper);
  const absoluteLegacyHandler = { type: 'command', command: `"${nodeExecutable}" "${helper}"` };
  const legacyHandler = { type: 'command', command: `node "${helper}"` };
  const heartbeatHash = hookIdentityHash('post_tool_use', {}, handler);
  let config;
  try { config = parseToml(configPath); } catch (error) { refuseHeartbeatTrust(`invalid config.toml: ${error.message}`); }
  const existing = config?.hooks?.state && typeof config.hooks.state === 'object' ? config.hooks.state : {};
  let document = {};
  if (fs.existsSync(hooksPath)) {
    try { document = JSON.parse(fs.readFileSync(hooksPath, 'utf8')); } catch (error) {
      refuseHeartbeatTrust(`invalid hooks.json: ${error.message}`);
    }
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    refuseHeartbeatTrust('hooks.json root must be an object');
  }
  document.hooks ||= {};
  if (!document.hooks || typeof document.hooks !== 'object' || Array.isArray(document.hooks)) {
    refuseHeartbeatTrust('hooks.json hooks must be an object');
  }
  document.hooks.PostToolUse ||= [];
  if (!Array.isArray(document.hooks.PostToolUse)) {
    refuseHeartbeatTrust('hooks.json PostToolUse must be an array');
  }
  const exactGroups = document.hooks.PostToolUse
    .map((group, index) => ({ group, index }))
    .filter(({ group }) => isExactHeartbeatGroup(group, handler));
  const legacyGroups = document.hooks.PostToolUse
    .map((group, index) => ({ group, index }))
    .filter(({ group }) => isExactHeartbeatGroup(group, legacyHandler)
      || (!isExactHeartbeatGroup(group, handler) && isExactHeartbeatGroup(group, absoluteLegacyHandler)));
  const conflictingShape = document.hooks.PostToolUse.some((group) => (
    group?.hooks?.some((hook) => hook?.command === handler.command || hook?.command === legacyHandler.command)
    && !isExactHeartbeatGroup(group, handler)
    && !isExactHeartbeatGroup(group, legacyHandler)
    && !isExactHeartbeatGroup(group, absoluteLegacyHandler)
  ));
  if (conflictingShape || exactGroups.length + legacyGroups.length > 1) {
    refuseHeartbeatTrust('heartbeat command exists with an unexpected or duplicate hook shape; refusing to trust it');
  }
  let groupIndex;
  let hooksChanged = false;
  if (exactGroups.length === 1) {
    groupIndex = exactGroups[0].index;
  } else if (legacyGroups.length === 1) {
    groupIndex = legacyGroups[0].index;
    document.hooks.PostToolUse[groupIndex] = { hooks: [handler] };
    hooksChanged = true;
  } else {
    groupIndex = document.hooks.PostToolUse.length;
    document.hooks.PostToolUse.push({ hooks: [handler] });
    hooksChanged = true;
  }
  if (hooksChanged) {
    try {
      fs.mkdirSync(home, { recursive: true });
      const tmp = `${hooksPath}.orbit-${randomUUID()}`;
      fs.writeFileSync(tmp, JSON.stringify(document, null, 2));
      fs.renameSync(tmp, hooksPath);
    } catch (error) {
      refuseHeartbeatTrust(`hooks.json write failed: ${error.message}`);
    }
  }
  const key = `${resolve(hooksPath)}:post_tool_use:${groupIndex}:0`;
  const heartbeat = { key, hash: heartbeatHash, nodeExecutable, helperPath: helper, helperDigest: helperValidation.digest };
  if (existing[key]?.trusted_hash === heartbeatHash) {
    return { ok: true, changed: false, configPath, hooksPath, entries: [], heartbeat };
  }
  const entry = { key, hash: heartbeatHash, sourcePath: hooksPath, reason: 'orbit-heartbeat-hook' };
  config.hooks ||= {};
  config.hooks.state ||= {};
  config.hooks.state[key] = { ...config.hooks.state[key], trusted_hash: heartbeatHash };
  try {
    fs.mkdirSync(home, { recursive: true });
    const tmp = `${configPath}.orbit-hook-pretrust-${randomUUID()}`;
    fs.writeFileSync(tmp, TOML.stringify(config), 'utf8');
    fs.renameSync(tmp, configPath);
  } catch (error) {
    refuseHeartbeatTrust(`config.toml write failed: ${error.message}`);
  }
  return { ok: true, changed: true, configPath, hooksPath, entries: [entry], heartbeat };
}

export const __test__ = { hookCandidates, hookIdentityHash, isExactHeartbeatGroup, heartbeatHandler, sourceDigest, validateHeartbeatHelper, validateNodeExecutable };
