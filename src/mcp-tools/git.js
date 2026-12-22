import { basename, resolve } from 'node:path';

import { spawnAgent } from '../spawn-helpers.js';
import { resolveStash } from '../tools/stash-resolver.js';

export const GIT_TOOL_NAMES = Object.freeze([
  'orbit_git_status',
  'orbit_stash_resolve',
  'orbit_git_diff',
  'orbit_git_log',
  'orbit_git_show',
]);

export function createGitToolCategory({ config, setQueuePauseState, broadcastDeployEvent } = {}) {
  const resolveProject = (slug) => {
    if (!slug) return { error: '"project" parameter is required.' };
    const project = config.projects[slug];
    if (!project) return { error: `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}` };
    return { project };
  };
  const GIT_OUTPUT_LIMIT_BYTES = 50 * 1024;
  const clipGitOutput = (text) => {
    const raw = String(text ?? '');
    const buf = Buffer.from(raw, 'utf8');
    if (buf.length <= GIT_OUTPUT_LIMIT_BYTES) return { text: raw, truncated: false };
    return { text: `${buf.subarray(0, GIT_OUTPUT_LIMIT_BYTES).toString('utf8')}\n\n[truncated at 50KB]`, truncated: true };
  };
  const gitToolError = (result, projectSlug, operation) => {
    if (result?.error?.code === 'ENOENT' || /not found/i.test(result?.error?.message || '')) return 'Git is not available on this system.';
    const output = String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
    if (/not a git repository/i.test(output)) return `Project '${projectSlug}' is not a git repository.`;
    if (/unknown revision|ambiguous argument/i.test(output)) return `git ${operation} failed: ${output || 'unknown revision'}`;
    if (output) return `git ${operation} failed: ${output}`;
    const code = result?.status ?? result?.error?.code ?? 'unknown';
    return `git ${operation} failed with exit code ${code}.`;
  };
  const runGitReadOnly = async (projectPath, gitArgs, timeoutMs = 15_000) => {
    const cwd = resolve(projectPath);
    try {
      const result = await spawnAgent({ cmd: 'git', args: gitArgs, cwd, projectRoot: cwd, timeoutMs, label: `git-${String(gitArgs?.[0] || 'op')}:${basename(cwd)}` });
      return { status: result.code, stdout: result.stdout, stderr: result.stderr };
    } catch (err) {
      return { status: -1, stdout: '', stderr: String(err?.message || err), error: err };
    }
  };
  const parseGitLogOneline = (output) => String(output || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line) => {
    const match = line.match(/^([0-9a-f]+)\s+(.*)$/i);
    return match ? { hash: match[1], message: match[2] } : { hash: '', message: line };
  });

  return {
    category: 'git',
    toolNames: GIT_TOOL_NAMES,
    async execute(name, args = {}) {
      // ── orbit_git_status ──
      if (name === 'orbit_git_status') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const result = await runGitReadOnly(project.path, ['status', '--short']);
        if (result.error || result.status !== 0) {
          return { content: [{ type: 'text', text: gitToolError(result, args.project, 'status') }], isError: true };
        }
        const status = String(result.stdout || '');
        return { content: [{ type: 'text', text: JSON.stringify({ status, isClean: status.trim().length === 0 }, null, 2) }] };
      }

      // ── orbit_git_diff ──
      if (name === 'orbit_stash_resolve') {
        const payload = await resolveStash({
          action: args.action,
          project: args.project,
          stashId: args.stash_id ?? args.stash_index,
          config,
          setQueuePauseState,
          broadcast: broadcastDeployEvent,
        });
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: !payload.success };
      }

      if (name === 'orbit_git_diff') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const result = await runGitReadOnly(project.path, args.stat ? ['diff', '--stat', 'HEAD'] : ['diff', 'HEAD']);
        if (result.error || result.status !== 0) {
          return { content: [{ type: 'text', text: gitToolError(result, args.project, 'diff') }], isError: true };
        }
        const clipped = clipGitOutput(result.stdout || '');
        return { content: [{ type: 'text', text: JSON.stringify({ diff: clipped.text, stat: !!args.stat, truncated: clipped.truncated }, null, 2) }] };
      }

      // ── orbit_git_log ──
      if (name === 'orbit_git_log') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const rawCount = typeof args.count === 'number' && Number.isFinite(args.count) ? args.count : 10;
        const count = Math.max(1, Math.min(50, Math.trunc(rawCount)));
        const result = await runGitReadOnly(project.path, ['log', '--oneline', `-${count}`]);
        if (result.error || result.status !== 0) {
          return { content: [{ type: 'text', text: gitToolError(result, args.project, 'log') }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ entries: parseGitLogOneline(result.stdout || '') }, null, 2) }] };
      }

      // ── orbit_git_show ──
      if (name === 'orbit_git_show') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const hash = args.hash ? String(args.hash).trim() : 'HEAD';
        const result = await runGitReadOnly(project.path, ['show', '--stat', hash]);
        if (result.error || result.status !== 0) {
          return { content: [{ type: 'text', text: gitToolError(result, args.project, 'show') }], isError: true };
        }
        const clipped = clipGitOutput(result.stdout || '');
        return { content: [{ type: 'text', text: JSON.stringify({ show: clipped.text, hash, truncated: clipped.truncated }, null, 2) }] };
      }


      return undefined;
    },
  };
}
