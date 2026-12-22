import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { spawn } from '../managed-child-process.js';
import { isPathInsideWorkspace, workspacePathFor } from '../mcp-working-session.js';
import { withContainedReadFileSync } from '../mcp-workspace-roots.js';
import { validateExecCommand, SEARCH_OUTPUT_MAX_BYTES } from '../shell-exec-policy.js';
import { NEUTRALISED_SESSION_ENV } from '../agent-sessions/recorded-outcomes.js';
import { commandReferencesOutsideRoot } from '../mcp-command-effects.js';
import { redact } from '../redact.js';
import { killProcessTree } from '../pid-utils.js';
import { APOLLO_TOOL_DISPATCH_TIMEOUT_MS } from './agent-tool-defs.js';

const REPO_READS = new Set(['orbit_read_file', 'orbit_grep_file', 'orbit_list_files', 'orbit_git_status', 'orbit_git_diff', 'orbit_git_log', 'orbit_git_show', 'orbit_exec_shell']);
const REPO_WRITES = new Set(['orbit_write_file', 'orbit_delete_file', 'orbit_edit_file', 'orbit_terminal_start']);

function taskPath(path, workspace, canonical) {
  const supplied = String(path || '.');
  if (supplied.includes('\0') || /^\\\\/.test(supplied) || /:/.test(supplied.replace(/^[a-z]:/i, ''))) throw new Error('Invalid path or alternate data stream.');
  const target = isAbsolute(supplied)
    ? workspacePathFor(supplied, workspace, canonical) || supplied
    : resolve(workspace, supplied);
  if (!isPathInsideWorkspace(target, workspace)) throw new Error('Path is outside this conversation’s task checkout. Use a project-relative path.');
  const parts = relative(workspace, target).split(/[\\/]/);
  if (parts.some(part => /^(?:\.git|\.env(?:\..*)?|.*\.pid|completion_log(?:\.archive)?\.md|\.orbit-session-owner\.json)$/i.test(part))) throw new Error('Credential, Git metadata, completion ledgers and workspace ownership paths are protected.');
  return target;
}

export function applyApolloEdit(workspace, canonical, args) {
  if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string' || !args.path) throw new Error('path, old_string and new_string are required.');
  const path = taskPath(args.path, workspace, canonical);
  let before = '';
  if (existsSync(path)) {
    if (!args.old_string) throw new Error('The file already exists. Read it and supply a unique old_string.');
    before = withContainedReadFileSync(path, [{ path: workspace, kind: 'project' }], ({ fd }) => readFileSync(fd, 'utf8'));
  } else if (args.old_string) throw new Error('The file does not exist. No edit applied.');
  const matches = args.old_string ? before.split(args.old_string).length - 1 : 1;
  if (matches !== 1) throw new Error(`Expected one exact match; found ${matches}. Read the current file before retrying.`);
  const after = args.old_string ? before.replace(args.old_string, () => args.new_string) : args.new_string;
  // Preserve orbit_write_file's existing maximum; patching is not a size bypass.
  if (Buffer.byteLength(after, 'utf8') > 10 * 1024 * 1024) throw new Error('Content exceeds 10MB size limit.');
  mkdirSync(dirname(path), { recursive: true });
  // Recheck physical containment after directory creation, before atomic rename.
  taskPath(path, workspace, canonical);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, after, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporary, path);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  return { written: true, path, workspace, bytes: Buffer.byteLength(after), sha256: createHash('sha256').update(after).digest('hex') };
}

// These are command processes, not a second agent/session owner. Approval stays
// in the existing action gate; workspace ownership stays in the MCP registry.
// The managed spawn policy hides Windows helpers. Results remain available when
// an HTTP turn disconnects, with the same conservative server-loss semantics as
// Agent Sessions: an absent process record is unknown, never a fabricated exit.
export function createApolloAgentExecutor({ getConfig, resolveWorkspace, nativeExecutor, spawnImpl = spawn }) {
  const terminals = new Map();
  const terminalResult = record => {
    const stdout = redact(record.stdout), stderr = redact(record.stderr);
    return {
      terminal_id: record.id, project: record.project, workspace: record.cwd,
      status: record.status, exitCode: record.exitCode, signal: record.signal,
      stdout, stderr,
      stdout_offset: stdout.length, stderr_offset: stderr.length,
      outputTruncated: record.outputTruncated,
    };
  };
  return async function execute({ name, args = {}, conversationId, project, approved = false }) {
    const slug = args.project || args.projectSlug || project;
    if (name === 'orbit_terminal_read' || name === 'orbit_terminal_stop') {
      if (name === 'orbit_terminal_read' && !args.terminal_id) return {
        terminals: [...terminals.values()].filter(record => record.conversationId === conversationId && record.project === slug)
          .map(record => ({ terminal_id: record.id, workspace: record.cwd, status: record.status, exitCode: record.exitCode })),
        note: 'Only retained handles are listed. After a server restart, missing outcomes are unknown; inspect the task checkout before repeating commands.',
      };
      const record = terminals.get(args.terminal_id);
      if (!record || record.conversationId !== conversationId || record.project !== slug) return { error: 'Terminal unavailable in this conversation/project. Its outcome is unknown; inspect the task checkout before starting a replacement.', status: 'unknown' };
      if (name === 'orbit_terminal_stop') {
        if (!approved) return { error: 'Command termination requires approval.' };
        if (record.status === 'running') {
          const stopped = killProcessTree(record.child.pid);
          if (!stopped.ok) return { ...terminalResult(record), error: stopped.error || 'Unable to stop the command tree.' };
        }
      }
      const waitMs = Math.min(APOLLO_TOOL_DISPATCH_TIMEOUT_MS, Math.max(0, Number(args.wait_ms) || 0));
      if (name === 'orbit_terminal_read' && record.status === 'running' && waitMs) {
        await new Promise(resolveWait => {
          let timer;
          const ready = () => { clearTimeout(timer); record.child.off('close', ready); record.child.stdout?.off('data', ready); record.child.stderr?.off('data', ready); resolveWait(); };
          timer = setTimeout(ready, waitMs);
          record.child.once('close', ready);
          record.child.stdout?.once('data', ready);
          record.child.stderr?.once('data', ready);
        });
      }
      const result = terminalResult(record);
      result.stdout = result.stdout.slice(Math.max(0, Number(args.stdout_offset) || 0));
      result.stderr = result.stderr.slice(Math.max(0, Number(args.stderr_offset) || 0));
      return result;
    }
    const config = getConfig();
    if (!REPO_READS.has(name) && !REPO_WRITES.has(name)) return nativeExecutor(config)(name, args);
    if (REPO_WRITES.has(name) && !approved) return { error: 'Repository writes require the Apollo approval gate.' };
    const record = await resolveWorkspace({ conversationId, project: slug, create: REPO_WRITES.has(name) });
    if (!record) return nativeExecutor(config)(name, { ...args, project: slug });
    const workspace = record.worktreePath;
    const canonical = record.projectRoot;
    if (name === 'orbit_edit_file') return { ...applyApolloEdit(workspace, canonical, args), project: slug };
    if (name === 'orbit_terminal_start') {
      const cwd = taskPath(args.cwd || '.', workspace, canonical);
      if (commandReferencesOutsideRoot(args.command, cwd, workspace)) return { error: 'Command references a path outside the task checkout. Use project-relative paths.' };
      const spec = validateExecCommand(args.command, { cwd });
      if (spec.error) return { error: spec.error };
      if (!spec.file) return { error: 'Use the project test runner script rather than bare node --test.' };
      const id = randomUUID();
      const env = { ...(spec.env || process.env) };
      // Reuse Agent Sessions' credential neutralisation; no provider keys or
      // endpoint overrides are introduced by a terminal tool.
      for (const key of Object.keys(NEUTRALISED_SESSION_ENV)) delete env[key];
      const child = spawnImpl(spec.file, spec.args, { cwd, shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const terminal = { id, project: slug, conversationId, cwd, child, status: 'running', exitCode: null, signal: null, stdout: '', stderr: '', outputTruncated: false };
      terminals.set(id, terminal);
      for (const stream of ['stdout', 'stderr']) child[stream]?.on('data', chunk => {
        const output = terminal[stream] + chunk.toString();
        terminal.outputTruncated ||= Buffer.byteLength(output) > SEARCH_OUTPUT_MAX_BYTES;
        terminal[stream] = Buffer.from(output).subarray(0, SEARCH_OUTPUT_MAX_BYTES).toString();
      });
      child.once('error', error => { terminal.status = 'failed'; terminal.stderr += error.message; });
      child.once('close', (code, signal) => {
        terminal.exitCode = code; terminal.signal = signal;
        terminal.status = code === 0 ? 'completed' : 'failed';
      });
      return terminalResult(terminal);
    }
    const scopedConfig = { ...config, projects: { ...config.projects, [slug]: { ...config.projects[slug], path: workspace } } };
    const scopedArgs = { ...args, project: slug };
    if (args.path) scopedArgs.path = taskPath(args.path, workspace, canonical);
    if (name === 'orbit_exec_shell') scopedArgs.cwd = taskPath(args.cwd || '.', workspace, canonical);
    const result = await nativeExecutor(scopedConfig)(name, scopedArgs);
    return { ...result, workspace, project: slug };
  };
}
