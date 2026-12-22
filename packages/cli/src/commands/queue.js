import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiRequest } from '../api.js';
import { printRows } from '../output/table.js';

function rowId(item) {
  const match = String(item.id || '').match(/^queued-[^-]+-(\d+)$/);
  return match ? match[1] : item.id;
}

function argvOption(name) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0) {
    const next = process.argv[idx + 1];
    if (next && !next.startsWith('--')) return next;
    return true;
  }
  return undefined;
}

function argvQueueAddArgs() {
  const addIdx = process.argv.indexOf('add');
  if (addIdx < 0) return [];
  const knownWithValues = new Set(['--server', '--project', '--complexity', '--depends-on', '--file']);
  const knownFlags = new Set(['--yes', '--editor']);
  const args = [];
  for (let i = addIdx + 1; i < process.argv.length; i++) {
    const value = process.argv[i];
    if (knownWithValues.has(value)) {
      i++;
      continue;
    }
    if (knownFlags.has(value)) continue;
    if (value.startsWith('--')) continue;
    args.push(value);
  }
  return args;
}

async function readStdin() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function readEditor() {
  const editor = process.env.EDITOR;
  if (!editor) throw new Error('--editor requires EDITOR to be set.');
  const path = join(tmpdir(), `orbit-prompt-${Date.now()}.md`);
  writeFileSync(path, '', 'utf8');
  const result = spawnSync(editor, [path], { stdio: 'inherit', shell: true });
  if (result.status !== 0) throw new Error(`Editor exited with code ${result.status}`);
  const content = readFileSync(path, 'utf8');
  unlinkSync(path);
  return content;
}

async function readPromptContent(opts) {
  if (opts.args?.length) throw new Error('Prompt content cannot be passed as a raw argument. Use --file, --editor, or piped stdin.');
  if (opts.file && opts.editor) throw new Error('Use only one input mode: --file or --editor.');
  if (opts.file) {
    if (!existsSync(opts.file)) throw new Error(`File not found: ${opts.file}`);
    return readFileSync(opts.file, 'utf8');
  }
  if (opts.editor) return readEditor();
  const piped = await readStdin();
  if (piped != null && !opts.yes) throw new Error('Piped input requires --yes flag. Add --yes to confirm non-interactively.');
  if (piped != null) return piped;
  throw new Error('No prompt content provided. Use --file, --editor, or piped stdin.');
}

export function addQueueCommand(program) {
  const queue = program.command('queue')
    .option('--server <url>', 'Orbit server URL')
    .option('--project <slug>', 'project slug')
    .option('--status <status>', 'pending, waiting, running, or all', 'pending')
    .allowExcessArguments(false)
    .action(opts => cmdQueue({ ...program.opts(), ...opts }));

  queue.command('add')
    .option('--server <url>', 'Orbit server URL')
    .option('--project <slug>', 'project slug', 'orbit')
    .option('--complexity <level>', 'low, medium, or high', 'low')
    .option('--depends-on <n>', 'dependency prompt number')
    .option('--yes', 'confirm non-interactive stdin')
    .option('--file <path>', 'read prompt from file')
    .option('--editor', 'open EDITOR')
    .allowUnknownOption(false)
    .allowExcessArguments(true)
    .action((opts, command) => {
      const cmd = command || opts;
      const localOpts = typeof cmd?.opts === 'function' ? cmd.opts() : opts;
      return cmdQueueAdd({ ...program.opts(), ...localOpts, args: cmd.args || [] });
    });
}

export async function cmdQueue(opts) {
  const data = await apiRequest('/queue/all?all=true&activeOnly=true', { server: opts.server });
  const wanted = opts.status || 'pending';
  const rows = (data.items || [])
    .filter(item => !opts.project || item.project === opts.project)
    .filter(item => wanted === 'all' || item.status === wanted || (wanted === 'pending' && item.status === 'pending_approval'))
    .map(item => [item.promptNumber || '', item.project || '', item.complexity || '', item.description || '', item.status || '']);
  printRows(['#', 'project', 'complexity', 'description', 'status'], rows, opts);
}

export async function cmdQueueAdd(opts) {
  opts = {
    ...opts,
    server: opts.server || argvOption('server'),
    project: opts.project || argvOption('project') || 'orbit',
    complexity: opts.complexity || argvOption('complexity') || 'low',
    dependsOn: opts.dependsOn || argvOption('depends-on'),
    file: opts.file || argvOption('file'),
    editor: opts.editor || argvOption('editor') === true,
    yes: opts.yes || argvOption('yes') === true,
    args: (opts.args && opts.args.length) ? opts.args : argvQueueAddArgs(),
  };
  const complexity = String(opts.complexity || 'low').toLowerCase();
  if (!['low', 'medium', 'high'].includes(complexity)) throw new Error('--complexity must be low, medium, or high.');
  let content = (await readPromptContent(opts)).trim();
  if (!content) throw new Error('Prompt content is empty.');
  if (!/^complexity\s*:/im.test(content.split(/\r?\n/).slice(0, 10).join('\n'))) {
    content = content.replace(/^([^\r\n]+)/, `$1\ncomplexity: ${complexity}`);
  }
  if (opts.dependsOn && !/^depends_on\s*:/im.test(content.split(/\r?\n/).slice(0, 10).join('\n'))) {
    content = content.replace(/^([^\r\n]+(?:\r?\ncomplexity:[^\r\n]+)?)/i, `$1\ndepends_on: ${opts.dependsOn}`);
  }
  const data = await apiRequest(`/prompt/${encodeURIComponent(opts.project)}`, {
    method: 'POST',
    server: opts.server,
    body: JSON.stringify({ content, complexity, source: 'cli' }),
  });
  console.log(data.assignedNumber ? `Queued #${data.assignedNumber}` : `Queued row ${data.id}`);
}

export async function cmdApprove(number, opts) {
  const data = await apiRequest('/queue/all?all=true&activeOnly=true', { server: opts.server });
  const matches = (data.items || []).filter(item =>
    String(item.promptNumber) === String(number) && (!opts.project || item.project === opts.project)
  );
  if (matches.length === 0) throw new Error(`Prompt #${number} not found.`);
  if (matches.length > 1) throw new Error(`Prompt #${number} exists in multiple projects. Re-run with --project.`);
  const item = matches[0];
  await apiRequest(`/queue/${encodeURIComponent(item.project)}/${rowId(item)}/approve`, {
    method: 'POST',
    server: opts.server,
  });
  console.log(`Policy auto-approved #${number}`);
}
