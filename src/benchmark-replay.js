import { existsSync, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { orbitDir } from './paths.js';
import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { resolveVerdict } from './queue.js';
import toml from '@iarna/toml';

export const replayStorageDir = join(orbitDir, 'benchmark-replays');
export const bundledReplayDir = fileURLToPath(new URL('../defaults/benchmark-replays/coding/', import.meta.url));
const PIN_WARNING = '#7955 and #8027 tests pin names the prompt never specifies.';
const sha = value => /^[a-f0-9]{40,64}$/i.test(String(value || ''));

function testPath(value) {
  const path = String(value || '').replace(/\\/g, '/');
  if (!path || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')
    || !/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) {
    throw new TypeError(`hidden_tests requires a repository-relative test path: ${path}`);
  }
  return path;
}

/** No test contents are read here. The fix blobs are fetched only after exit. */
export function normalizeReplay(input = {}) {
  const base = input.base_commit ?? input.baseCommit;
  const hidden = input.hidden_tests ?? input.hiddenTests ?? [];
  const fix = input.fix_commit ?? input.fixCommit ?? input.fix_commits?.at(-1);
  const command = input.verify_command ?? input.verifyCommand ?? input.verification_cmd ?? input.verification;
  if (!Array.isArray(hidden)) throw new TypeError('hidden_tests must be an array');
  if (!base && !hidden.length && !fix) return null;
  if (!sha(base)) throw new TypeError('base_commit must be a full Git commit hash');
  if (hidden.length && !sha(fix)) throw new TypeError('fix_commit must be a full Git commit hash for hidden_tests');
  if (hidden.length && !String(command || '').trim()) throw new TypeError('verify_command is required for hidden_tests');
  const verifyEnv = input.verify_env ?? input.verifyEnv ?? {};
  if (!verifyEnv || typeof verifyEnv !== 'object' || Array.isArray(verifyEnv)
    || Object.entries(verifyEnv).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string')) {
    throw new TypeError('verify_env must contain string environment values');
  }
  return { base_commit: base, fix_commit: fix || null,
    hidden_tests: [...new Set(hidden.map(item => testPath(typeof item === 'string' ? item : item?.path)))],
    verify_command: command || null, verify_env: { ...verifyEnv }, replay_id: input.replay_id ?? input.id ?? null };
}

async function gitText(root, args, runGit = defaultRunGitAsync) {
  const result = await runGit(root, args, { timeout: 30_000, trimOutput: false, retainFullOutput: true });
  if (!result.ok) throw new Error(`Replay Git ${args[0]} failed: ${result.stderr || result.error?.message || result.stdout}`);
  if (result.stdoutTruncated) throw new Error('Replay Git output was truncated');
  return result.stdout || '';
}

export async function replayFromCommit({ projectRoot, project, prompt, promptNumber, fixCommit, verifyCommand = null, runGit } = {}) {
  if (!sha(fixCommit)) throw new TypeError('Replay requires a recorded fix commit');
  const base = (await gitText(projectRoot, ['rev-parse', `${fixCommit}^`], runGit)).trim();
  const changed = await gitText(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--diff-filter=AM', fixCommit], runGit);
  const tests = changed.trim().split('\n').filter(Boolean).filter(path => {
    try { testPath(path); return true; } catch { return false; }
  });
  if (!tests.length) throw new TypeError('The fix commit has no added or modified test files');
  // TypeScript/build-dependent tests need their recorded command; ordinary JS
  // tests use Node directly and resolve packages from the main checkout.
  const command = verifyCommand || (tests.every(path => /\.[cm]?js$/.test(path))
    ? `node --test ${tests.map(path => process.platform === 'win32'
      ? `'${path.replaceAll("'", "''")}'` : `'${path.replaceAll("'", "'\\''")}'`).join(' ')}` : null);
  if (!command) throw new TypeError('Choose a verify_command for this replay');
  return { id: `${project}-${promptNumber}`, project, prompt_number: String(promptNumber), prompt_text: prompt,
    ...normalizeReplay({ base_commit: base, fix_commit: fixCommit, hidden_tests: tests, verify_command: command }), notes: PIN_WARNING };
}

export async function importSavedReplays({ sourceDir = bundledReplayDir, storageDir = replayStorageDir } = {}) {
  const target = join(storageDir, 'coding');
  await mkdir(join(target, 'support'), { recursive: true });
  for (const name of ['resolve-fallback.mjs', 'resolve-fallback-hooks.mjs']) {
    await copyFile(join(sourceDir, 'support', name), join(target, 'support', name));
  }
  const tasks = JSON.parse(await readFile(join(sourceDir, 'tasks.json'), 'utf8'));
  const hook = pathToFileURL(join(target, 'support', 'resolve-fallback.mjs')).href;
  const replays = tasks.map(task => ({ ...task,
    ...normalizeReplay({ ...task, hidden_tests: task.tests_added_by_fix }),
    verify_env: { ...task.verify_env, ...(task.verify_env?.NODE_OPTIONS ? { NODE_OPTIONS: `--import=${hook}` } : {}) },
    notes: `${task.notes || ''}\n${PIN_WARNING}`.trim(),
  }));
  await writeFile(join(target, 'tasks.json'), JSON.stringify(replays, null, 2));
  await copyFile(join(sourceDir, 'review.json'), join(target, 'review.json'));
  return replays;
}

export async function listSavedReplays({ storageDir = replayStorageDir } = {}) {
  const path = join(storageDir, 'coding', 'tasks.json');
  if (!existsSync(path)) await importSavedReplays({ storageDir });
  return JSON.parse(await readFile(path, 'utf8'));
}

export function listCompletedReplayPrompts(db, project) {
  return db.prepare(`SELECT * FROM prompts WHERE project = ? AND status IN ('completed', 'failed') ORDER BY id DESC`).all(project)
    .filter(row => resolveVerdict(row) === 'shipped')
    .map(row => ({ id: `prompt-${row.id}`, project, prompt_number: row.prompt_number,
      prompt_text: row.content, fix_commit: row.run_commit_hash || row.commit_verified_hash || row.reported_commit_hash,
      title: String(row.content || '').split('\n')[0] }))
    .filter(row => row.prompt_text && sha(row.fix_commit));
}

export async function resolveSavedReplay({ db, project, projectRoot, replayId, verifyCommand = null, storageDir = replayStorageDir } = {}) {
  const saved = (await listSavedReplays({ storageDir })).find(task => task.id === replayId && task.project === project);
  if (saved) return { ...saved, verify_command: verifyCommand || saved.verify_command, replay_id: replayId };
  const completed = listCompletedReplayPrompts(db, project).find(row => row.id === replayId);
  if (!completed) throw new TypeError('Replay not found for this project');
  return { ...await replayFromCommit({ projectRoot, project, prompt: completed.prompt_text, promptNumber: completed.prompt_number,
    fixCommit: completed.fix_commit, verifyCommand }), replay_id: replayId };
}

/** Validate every destination component: an agent-created junction must never
 * redirect an oracle write into the main checkout or another project. */
export async function installHiddenTests(worktreePath, replay, { projectRoot, runGit } = {}) {
  for (const path of replay.hidden_tests) {
    const parts = path.split('/');
    let current = worktreePath;
    for (const part of parts) {
      current = join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink()) throw new Error(`Hidden test destination is a link: ${path}`);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const bytes = await gitText(projectRoot, ['show', `${replay.fix_commit}:${path}`], runGit);
    await mkdir(dirname(current), { recursive: true });
    await writeFile(current, bytes);
  }
}

export function replayVerificationEnv(replay, projectRoot, storageDir = replayStorageDir) {
  const env = { ...replay.verify_env, BENCH_NODE_MODULES_ROOT: replay.verify_env?.BENCH_NODE_MODULES_ROOT || projectRoot,
    NODE_PATH: replay.verify_env?.NODE_PATH || join(projectRoot, 'node_modules') };
  if (!env.NODE_OPTIONS) env.NODE_OPTIONS = `--import=${pathToFileURL(join(storageDir, 'coding', 'support', 'resolve-fallback.mjs')).href}`;
  return env;
}

export function resolveReplayCodexEntry(command = null) {
  const candidates = [command && /\.[cm]?js$/.test(command) ? command : null,
    command ? join(dirname(command), 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : null,
    process.env.APPDATA && join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    ...String(process.env.PATH || '').split(delimiter).map(path => join(path, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')),
    '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js',
  ].filter(Boolean);
  const entry = candidates.find(path => existsSync(path));
  if (!entry) throw new Error('Replay requires the Codex JS entry (bin/codex.js); no executable-shim fallback');
  return entry;
}

/** Disposable CLI configuration and PATH shims replace the normal benchmark
 * launch environment. These are operational isolation, not an OS jail. */
export async function prepareReplaySandbox({ runner, worktreePath = null, sourceEnv = process.env } = {}) {
  const sessions = join(replayStorageDir, 'sessions');
  await mkdir(sessions, { recursive: true });
  const root = await mkdtemp(join(sessions, 'replay-'));
  try {
    const bin = join(root, 'bin');
    await mkdir(bin);
    const blocked = ['railway', 'vercel', 'gh', 'netlify'];
    for (const name of blocked) {
      await writeFile(join(bin, `${name}.cmd`), `@echo off\r\necho Replay sandbox: ${name} disabled 1>&2\r\nexit /b 126\r\n`);
      await writeFile(join(bin, `${name}.ps1`), `Write-Error 'Replay sandbox: ${name} disabled'\nexit 126\n`);
      await writeFile(join(bin, name), `#!/bin/sh\necho 'Replay sandbox: ${name} disabled' >&2\nexit 126\n`, { mode: 0o755 });
    }
    // Deny all Git transports even if a CLI invokes an absolute git executable.
    // Local commits and reading the local object database still work.
    const path = String(sourceEnv.PATH || sourceEnv.Path || '').split(delimiter).filter(dir =>
      !['git', 'git.cmd'].some(name => {
        const candidate = join(dir, name);
        return existsSync(candidate) && readFileSync(candidate, 'utf8').includes('GIT_INDEX_FILE=');
      })).join(delimiter);
    const env = { PATH: `${bin}${delimiter}${path}`, GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: bin,
      ORBIT_MEMTRACE_DISABLED: '1', ORBIT_BENCH_MEMTRACE_CONDITION: 'off' };
    const mcp = join(root, 'mcp.json');
    await writeFile(mcp, '{"mcpServers":{}}');
    // Claude reads only project/local settings in a replay; this file carries the
    // bypass-permissions acceptance those sources lack (#8670, job #133).
    const claudeSettings = join(root, 'claude-settings.json');
    await writeFile(claudeSettings, JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    const mcpDisableArgs = [];
    if (runner === 'codex') {
      const codexHome = join(root, 'codex');
      await mkdir(codexHome);
      const auth = join(sourceEnv.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
      if (existsSync(auth)) await copyFile(auth, join(codexHome, 'auth.json'));
      await writeFile(join(codexHome, 'config.toml'), '[features]\napps = false\nplugins = false\n[mcp_servers]\n');
      env.CODEX_HOME = codexHome;
      // User configuration is ignored, but a repository can define its own
      // arbitrary server names. Explicitly disable those as well as replacing
      // the table, so project config merge semantics cannot revive a server.
      const projectConfig = worktreePath && join(worktreePath, '.codex', 'config.toml');
      if (projectConfig && existsSync(projectConfig)) {
        const parsed = toml.parse(await readFile(projectConfig, 'utf8'));
        for (const name of Object.keys(parsed.mcp_servers || {})) {
          mcpDisableArgs.push('-c', `mcp_servers.${JSON.stringify(name)}.enabled=false`);
        }
      }
    }
    return { env, mcp, claudeSettings, mcpDisableArgs, root, cleanup: () => removeSandbox(root) };
  } catch (error) { await removeSandbox(root); throw error; }
}

async function removeSandbox(root) {
  // Never traverse reparse points introduced while the CLI was running.
  if ((await lstat(root)).isSymbolicLink()) { await rm(root, { force: true }); return; }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !(await lstat(path)).isSymbolicLink()) await removeSandbox(path);
    else await rm(path, { force: true });
  }
  await rmdir(root);
}
