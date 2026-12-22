import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
// #7216b: this used `execFile` directly, which reads as non-blocking and is
// not. On Windows the CreateProcess for `git ls-files` runs to completion on
// the calling thread, and this scan walks every registered project at startup,
// so that cost landed on the server thread once per project. The Git executor
// is the contained authority for read-only Git — it owns the worker pool, the
// deadline, the output ceiling and descendant-process cleanup — so the work
// goes there rather than growing a second authority here.
import { runGitInWorker } from './git-executor.js';

// Paths only: never inspect or report credential values.
export const CREDENTIAL_BEARING_PROJECT_PATHS = Object.freeze([
  '.mcp.json',
  '.codex/config.toml',
  '.orbit/artifacts/',
  '.orbit-artifacts/',
]);

function canonicalPath(value) {
  return String(value || '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function canonicalPathBytes(value) {
  const source = Buffer.isBuffer(value)
    ? value
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const normalized = Buffer.from(source);
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] === 0x5c) normalized[index] = 0x2f;
  }
  let start = normalized.length >= 2 && normalized[0] === 0x2e && normalized[1] === 0x2f ? 2 : 0;
  let end = normalized.length;
  while (end > start && normalized[end - 1] === 0x2f) end -= 1;
  return normalized.subarray(start, end);
}

function isCredentialBearingProjectPathBytes(value) {
  const candidate = canonicalPathBytes(value);
  return CREDENTIAL_BEARING_PROJECT_PATHS.some((entry) => {
    const directory = entry.endsWith('/');
    const protectedPath = canonicalPathBytes(Buffer.from(entry, 'utf8'));
    if (candidate.equals(protectedPath)) return true;
    return directory
      && candidate.length > protectedPath.length
      && candidate.subarray(0, protectedPath.length).equals(protectedPath)
      && candidate[protectedPath.length] === 0x2f;
  });
}

export function isCredentialBearingProjectPath(value) {
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return isCredentialBearingProjectPathBytes(value);
  }
  const candidate = canonicalPath(value);
  return CREDENTIAL_BEARING_PROJECT_PATHS.some((entry) => {
    const protectedPath = canonicalPath(entry);
    return entry.endsWith('/')
      ? candidate === protectedPath || candidate.startsWith(`${protectedPath}/`)
      : candidate === protectedPath;
  });
}

function isGitRepository(projectRoot) {
  return existsSync(join(projectRoot, '.git'));
}

async function gitTrackedPaths(projectRoot) {
  if (!isGitRepository(projectRoot)) return [];
  try {
    // The inherited GIT_* variables are still stripped: this must ask about the
    // project in front of it, not whatever repository an ambient GIT_DIR names.
    const gitEnvironment = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !key.startsWith('GIT_')));
    const result = await runGitInWorker(projectRoot, ['ls-files', '--', ...CREDENTIAL_BEARING_PROJECT_PATHS], {
      label: 'credential-guard-tracked-paths',
      env: gitEnvironment,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
      timeout: 15_000,
    });
    // Null means "could not ask", which is reported as gitUnavailable and is a
    // different answer from "asked, and nothing is tracked". Keeping the two
    // apart is what stops a failed probe from reading as a clean bill of health.
    if (result.status !== 0) return null;
    return String(result.stdout || '').split(/\r?\n/).map(canonicalPath).filter(Boolean);
  } catch {
    return null;
  }
}

export async function protectCredentialBearingProjectPaths(projectRoot) {
  const root = resolve(projectRoot || '');
  if (!isGitRepository(root)) return { repository: false, trackedPaths: [], addedRules: [] };

  const gitignorePath = join(root, '.gitignore');
  let existing = '';
  try { existing = await readFile(gitignorePath, 'utf8'); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const existingRules = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const additions = CREDENTIAL_BEARING_PROJECT_PATHS.map((path) => `/${canonicalPath(path)}`)
    .filter((rule) => !existingRules.has(rule));
  if (additions.length > 0) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    await appendFile(gitignorePath, `${prefix}# Orbit runtime credentials and artifacts — never commit\n${additions.join('\n')}\n`, 'utf8');
  }
  const trackedPaths = await gitTrackedPaths(root);
  return { repository: true, trackedPaths: trackedPaths || [], gitUnavailable: trackedPaths === null, addedRules: additions };
}

export function trackedCredentialWarning(paths) {
  const listed = [...new Set((paths || []).map(canonicalPath).filter(isCredentialBearingProjectPath))];
  return listed.length
    ? `Action required: ${listed.join(', ')} is already tracked. Its credential can be committed again on the next commit; remove it from the index manually after rotating the credential. Ignore rules do not untrack files.`
    : '';
}

export async function scanRegisteredProjectsForTrackedCredentials(config, { log = () => {} } = {}) {
  const projects = config?.projects && typeof config.projects === 'object' ? config.projects : {};
  const targets = [];
  for (const [slug, project] of Object.entries(projects)) {
    if (!project?.path) continue;
    const trackedPaths = await gitTrackedPaths(resolve(project.path));
    if (trackedPaths?.length) {
      const warning = trackedCredentialWarning(trackedPaths);
      log(`[credential-safety] ${slug}: ${warning}`);
      targets.push({ slug, trackedPaths, warning });
    }
  }
  return { targets };
}

export function rejectCredentialBearingStagePaths(paths) {
  return [...new Set((Array.isArray(paths) ? paths : []).map(canonicalPath).filter(isCredentialBearingProjectPath))];
}
