import { realpath } from 'node:fs/promises';
import { normalizeMemtracePath } from './memtrace-workspace.js';

// `workspace show` is a human-readable CLI command (no JSON flag in 1.2.10).
// Fail closed if its roster format changes; never treat an unreadable roster as empty.
export function parseMemtraceWorkspaceMembers(output) {
  const text = String(output).replace(/\x1b\[[0-9;]*m/g, '');
  const count = text.match(/^\s*(\d+) member\(s\):\s*$/m);
  if (!count) throw new Error('Could not read Memtrace workspace members.');
  const members = [...text.matchAll(/^\s*- (.+) \([^\r\n]*\)\s*$/gm)].map(match => match[1]);
  if (members.length !== Number(count[1])) throw new Error('Incomplete Memtrace workspace member list.');
  return members;
}

function parseMemtraceWorkspaceMembersFromResult(result) {
  const stdout = String(result.stdout || '');
  const output = /^\s*\d+ member\(s\):\s*$/m.test(stdout) ? stdout : result.stderr;
  return parseMemtraceWorkspaceMembers(output);
}

export async function canonicalMemtraceMembers(members, { resolvePath = realpath, allowMissing = false } = {}) {
  if (!Array.isArray(members) || members.some(member => typeof member !== 'string' || !member.trim())) {
    throw new Error('Memtrace members must be an array of repository paths.');
  }
  const unique = new Map();
  for (const member of members) {
    let physical;
    try { physical = await resolvePath(member.trim()); }
    catch (error) {
      if (!allowMissing || error.code !== 'ENOENT') throw error;
      physical = member.trim();
    }
    const key = normalizeMemtracePath(physical);
    if (!unique.has(key)) unique.set(key, physical);
  }
  return unique;
}

// Called only by a user config save. This never starts a daemon or touches store data.
export async function syncMemtraceWorkspaceMembers({ workspaceName, members, runCli, resolvePath = realpath }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(workspaceName)) {
    throw new Error('Use letters, numbers, hyphens or underscores for the Memtrace workspace name.');
  }
  const desired = await canonicalMemtraceMembers(members, { resolvePath });
  const run = async args => {
    const result = await runCli(['workspace', ...args]);
    if (result.status !== 0) throw new Error(String(result.stderr || result.stdout || 'Memtrace workspace command failed').trim());
    return result;
  };
  const first = await runCli(['workspace', 'show', workspaceName]);
  const absent = /workspace show: no such workspace /.test(`${first.stdout}\n${first.stderr}`);
  if (first.status !== 0 && !absent) throw new Error(String(first.stderr || first.stdout || 'Memtrace workspace show failed'));
  const currentPaths = absent ? [] : parseMemtraceWorkspaceMembersFromResult(first);
  const current = await canonicalMemtraceMembers(currentPaths, { resolvePath, allowMissing: true });
  const added = [...desired].filter(([key]) => !current.has(key)).map(([, value]) => value);
  if (added.length) await run(['add', workspaceName, ...added]);
  else if (absent) await run(['create', workspaceName]);
  // Use the registry spelling when removing; resolve aliases only for comparison.
  const retained = new Set();
  for (const member of currentPaths) {
    const identity = await canonicalMemtraceMembers([member], { resolvePath, allowMissing: true });
    const key = identity.keys().next().value;
    if (!desired.has(key) || retained.has(key)) await run(['remove', workspaceName, member]);
    else retained.add(key);
  }
  const actual = await canonicalMemtraceMembers(parseMemtraceWorkspaceMembersFromResult(await run(['show', workspaceName])), { resolvePath, allowMissing: true });
  if (actual.size !== desired.size || [...desired.keys()].some(key => !actual.has(key))) {
    throw new Error('Memtrace workspace membership did not match the saved selection. Retry saving.');
  }
  return [...actual.values()];
}
