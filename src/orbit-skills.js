import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { watch } from 'chokidar';
import { parse as parseYaml } from 'yaml';
import { getDefaultsRootDir } from './context.js';

const MARKER = '.orbit-managed';
const LEGACY_SEED_MARKER = '.skills-seeded';
const SEED_HISTORY = '.skills-seeded-names';
// The old marker had no inventory. Treat all bundles that shipped before
// per-name tracking as seen so an intentional deletion survives migration.
const LEGACY_BUNDLED_SKILLS = new Set([
  'blind-app-critique',
  'blind-game-critique',
  'orbit-benchmark',
  'orbit-brainstorm',
]);
const TARGETS = {
  claude: ['.claude', 'skills'],
  agents: ['.agents', 'skills'],
  codex: ['.codex', 'skills'],
  gemini: ['.gemini', 'skills'],
  opencode: ['.config', 'opencode', 'skills'],
  grok: ['.grok', 'skills'],
  // agy reads both the shared Gemini folder and these two global locations.
  // https://antigravity.google/docs/customization-discovery?tab=cli
  antigravityCli: ['.gemini', 'antigravity-cli', 'skills'],
  antigravityShared: ['.gemini', 'config', 'skills'],
};

async function statIfPresent(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Check every component so a target under a symlink or junction is never used.
async function directoryUnderHome(home, parts, create = false) {
  let path = home;
  for (const part of parts) {
    path = join(path, part);
    if (create) {
      await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
    const stat = await statIfPresent(path);
    if (!stat) return null;
    if (!stat.isDirectory()) throw new Error(`Expected a real directory at ${path}`);
  }
  return path;
}

function sameDirectory(stat, marker) {
  return stat?.isDirectory() && marker?.device === String(stat.dev) && marker?.inode === String(stat.ino);
}

async function snapshot(root, { managed = false } = {}) {
  const entries = [];
  async function walk(parts) {
    const path = join(root, ...parts);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      if (parts.length) entries.push({ parts });
      for (const name of (await readdir(path)).sort()) {
        if (!parts.length && name.toLowerCase() === MARKER) {
          if (managed && name === MARKER) continue;
          throw new Error(`Reserved ownership marker at ${join(path, name)}`);
        }
        await walk([...parts, name]);
      }
    } else if (stat.isFile() && parts.length) {
      entries.push({ parts, data: await readFile(path) });
    } else {
      throw new Error(`Unsupported file type at ${path}`);
    }
  }
  await walk([]);
  const hash = createHash('sha256');
  for (const { parts, data } of entries) {
    hash.update(JSON.stringify([parts, data ? createHash('sha256').update(data).digest('hex') : null]));
  }
  const skillFile = entries.find(entry => entry.parts.length === 1 && entry.parts[0] === 'SKILL.md');
  return { entries, hash: hash.digest('hex'), skillFile: skillFile?.data };
}

function descriptionFor(skillFile) {
  const frontmatter = skillFile?.toString('utf8').match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1];
  if (!frontmatter) return null;
  try {
    const description = parseYaml(frontmatter, { maxAliasCount: 0 })?.description;
    return typeof description === 'string' ? description.trim() : null;
  } catch {
    return null;
  }
}

async function createCopy(path, tree, managed) {
  // Exclusive mkdir and writes ensure a folder that appears during sync is
  // never adopted. Write the marker last, after all the content is in place.
  await mkdir(path);
  const stat = await lstat(path, { bigint: true });
  for (const { parts, data } of tree.entries) {
    const entry = join(path, ...parts);
    if (data) await writeFile(entry, data, { flag: 'wx' });
    else await mkdir(entry);
  }
  if (managed) {
    const marker = { hash: tree.hash, device: String(stat.dev), inode: String(stat.ino) };
    await writeFile(join(path, MARKER), `${JSON.stringify(marker)}\n`, { flag: 'wx' });
  }
}

export async function seedOrbitSkills({ home = homedir(), defaults = join(getDefaultsRootDir(), 'skills') } = {}) {
  const source = await directoryUnderHome(home, ['.orbit', 'skills'], true);
  const history = await directoryUnderHome(home, ['.orbit', SEED_HISTORY], true);
  const legacy = await statIfPresent(join(home, '.orbit', LEGACY_SEED_MARKER));
  for (const name of await readdir(defaults)) {
    const marker = join(history, name);
    if (await statIfPresent(marker)) continue;
    if (!legacy || !LEGACY_BUNDLED_SKILLS.has(name)) {
      const path = join(defaults, name);
      if (!(await statIfPresent(path))?.isDirectory()) continue;
      const tree = await snapshot(path);
      if (!tree.skillFile) continue;
      const destination = join(source, name);
      if (!(await statIfPresent(destination))) await createCopy(destination, tree, false);
    }
    // A preexisting local copy counts as seen, too. Independent markers
    // let later releases add names without rewriting earlier history.
    await writeFile(marker, '', { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
}

async function inspectCopy(path) {
  const stat = await statIfPresent(path);
  if (!stat) return { status: 'missing' };
  if (!stat.isDirectory()) return { status: 'unmanaged' };
  const markerPath = join(path, MARKER);
  const markerStat = await statIfPresent(markerPath);
  if (!markerStat) return { status: 'unmanaged' };
  if (!markerStat.isFile() || markerStat.size > 1024n) return { status: 'conflict', reason: 'Invalid ownership marker' };
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    if (!sameDirectory(stat, marker)) return { status: 'conflict', reason: 'Ownership marker belongs to another directory' };
    const tree = await snapshot(path, { managed: true });
    if (tree.hash !== marker.hash) return { status: 'conflict', reason: 'Managed copy has local edits' };
    return { status: 'managed', marker };
  } catch (error) {
    return { status: 'conflict', reason: error.message };
  }
}

async function replaceOrRemove(target, path, old, tree) {
  const backup = await mkdtemp(join(target, '.orbit-skill-'));
  const saved = join(backup, 'previous');
  let keepBackup = false;
  try {
    await rename(path, saved);
    keepBackup = true;
    // Recheck the exact directory moved, including edits made since the scan.
    const moved = await inspectCopy(saved);
    if (!sameDirectory(await statIfPresent(saved), old.marker) || moved.marker?.hash !== old.marker.hash) {
      if (await statIfPresent(path)) throw new Error(`Skill changed during sync. Preserved at ${saved}`);
      await rename(saved, path);
      keepBackup = false;
      return { status: 'conflict', reason: 'Skill changed during sync' };
    }
    if (tree) {
      try {
        await createCopy(path, tree, true);
      } catch (error) {
        if (!(await statIfPresent(path))) {
          await rename(saved, path);
          keepBackup = false;
        }
        throw error;
      }
    }
    if ((await inspectCopy(saved)).marker?.hash !== old.marker.hash) {
      return { status: 'conflict', reason: `Copy edited during sync. Preserved at ${saved}` };
    }
    keepBackup = false;
    return { status: tree ? 'in_sync' : 'missing' };
  } catch (error) {
    if (keepBackup) throw new Error(`${error.message}. Previous copy preserved at ${saved}`);
    throw error;
  } finally {
    if (!keepBackup) await rm(backup, { recursive: true });
  }
}

async function readSource(path) {
  try {
    const tree = await snapshot(path);
    return tree.skillFile ? { tree } : { reason: 'Source SKILL.md is missing' };
  } catch (error) {
    return { reason: error.message };
  }
}

async function assessTarget({ home, parts, root, path, skill, apply }) {
  if (!root) return { status: 'target_missing' };
  const old = await inspectCopy(path);
  if (old.status === 'unmanaged' || old.status === 'conflict') return old;
  if (skill.reason) return { status: 'source_invalid', reason: skill.reason };
  if (old.marker?.hash === skill.tree?.hash) return { status: skill.tree ? 'in_sync' : 'missing' };
  if (!apply) return { status: old.status === 'missing' ? 'missing' : 'out_of_sync' };
  if (!(await directoryUnderHome(home, parts))) return { status: 'target_missing' };
  if (old.status === 'managed') return replaceOrRemove(root, path, old, skill.tree);
  await createCopy(path, skill.tree, true);
  return { status: 'in_sync' };
}

async function scanOrbitSkills(home, apply) {
  const sourceDir = join(home, '.orbit', 'skills');
  const source = await directoryUnderHome(home, ['.orbit', 'skills']);
  const skills = new Map();
  if (source) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const path = join(source, entry.name);
      skills.set(entry.name, await readSource(path));
    }
  }

  const targets = {};
  for (const [id, parts] of Object.entries(TARGETS)) {
    const path = join(home, ...parts);
    try {
      const root = await directoryUnderHome(home, parts);
      targets[id] = { path, status: root ? 'present' : 'missing' };
      if (!root) continue;
      // Keep orphaned managed copies visible, even when their source is gone.
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || skills.has(entry.name) || entry.name.startsWith('.orbit-skill-')) continue;
        if (source && await statIfPresent(join(source, entry.name))) continue;
        if (await statIfPresent(join(root, entry.name, MARKER))) skills.set(entry.name, {});
      }
    } catch (error) {
      targets[id] = { path, status: 'error', reason: error.message };
    }
  }

  const results = [];
  for (const [name, skill] of skills) {
    const sync = {};
    for (const [id, target] of Object.entries(targets)) {
      const path = join(target.path, name);
      try {
        const result = target.status === 'error' ? { status: 'error', reason: target.reason }
          : await assessTarget({ home, parts: TARGETS[id], root: target.status === 'present' ? target.path : null, path, skill, apply });
        sync[id] = { path, ...result };
      } catch (error) {
        sync[id] = { path, status: 'error', reason: error.message };
      }
    }
    const sourceMissing = !skill.tree && !skill.reason;
    if (sourceMissing && Object.values(sync).every(({ status }) => ['missing', 'target_missing', 'unmanaged'].includes(status))) continue;
    results.push({ name, description: descriptionFor(skill.tree?.skillFile), path: join(sourceDir, name, 'SKILL.md'), sourceMissing, sync });
  }
  results.sort((left, right) => left.name.localeCompare(right.name));
  return { sourceDir, targets, skills: results };
}

export function listOrbitSkills({ home = homedir() } = {}) {
  return scanOrbitSkills(home, false);
}

export function syncOrbitSkills({ home = homedir() } = {}) {
  return scanOrbitSkills(home, true);
}

export async function startOrbitSkillSync({ home = homedir(), defaults, log = console.warn } = {}) {
  try {
    await seedOrbitSkills({ home, defaults });
  } catch (error) {
    log(`[skills] Seeding failed: ${error.message}`);
  }
  const source = await directoryUnderHome(home, ['.orbit', 'skills']);
  if (!source) throw new Error('Orbit skills directory is unavailable');
  const watcher = watch(source, { ignoreInitial: true, followSymlinks: false, persistent: false });
  let pending = false;
  let running;
  let closed = false;
  function schedule() {
    if (closed) return;
    pending = true;
    running ??= (async () => {
      while (pending && !closed) {
        pending = false;
        try {
          const { targets, skills } = await syncOrbitSkills({ home });
          for (const entry of [...Object.values(targets), ...skills.flatMap(skill => Object.values(skill.sync))]) {
            if (['conflict', 'unmanaged', 'source_invalid', 'error'].includes(entry.status)) {
              log(`[skills] ${entry.status} at ${entry.path}${entry.reason ? `: ${entry.reason}` : ''}`);
            }
          }
        } catch (error) {
          log(`[skills] Sync failed: ${error.message}`);
        }
      }
    })().finally(() => { running = undefined; });
    return running;
  }
  watcher.on('all', schedule);
  watcher.on('error', error => log(`[skills] Watch failed: ${error.message}`));
  // Reconcile again once the initial watch is established to cover edits during startup.
  watcher.once('ready', schedule);
  await schedule();
  return async () => {
    closed = true;
    await watcher.close();
    await running;
  };
}
