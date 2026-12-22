import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../src/managed-child-process.js';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { __protectedWriteInternals } from '../src/protected-write.js';

const QUEUE_BACKUP_LIMIT = 3;
const PROTECTED_ROLLBACK = 'config.json.bak-promptarchive-20260719';

function inside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function walk(dir) {
  const files = [];
  const dirs = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      dirs.push(path);
      const nested = walk(path);
      files.push(...nested.files);
      dirs.push(...nested.dirs);
    } else if (entry.isFile()) {
      const stats = statSync(path);
      files.push({ path, size: stats.size, mtimeMs: stats.mtimeMs });
    }
  }
  return { files, dirs };
}

function projectName(path, backupRoot) {
  const rel = relative(backupRoot, path);
  const first = rel.split(/[\\/]/)[0];
  return first && first !== basename(path) ? first : '(backups root)';
}

function familyName(name) {
  return /^(.*)\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.bak$/.exec(name)?.[1] || null;
}

function summarize(entries) {
  if (entries.length === 0) return { files: 0, bytes: 0, oldest: null, newest: null };
  const ordered = [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs);
  return {
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    oldest: new Date(ordered[0].mtimeMs).toISOString(),
    newest: new Date(ordered.at(-1).mtimeMs).toISOString(),
  };
}

function buildPlan(backupRoot) {
  const root = resolve(backupRoot);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new Error(`Backup root does not exist: ${root}`);
  if (basename(root).toLowerCase() !== 'backups' || basename(dirname(root)).toLowerCase() !== '.orbit') {
    throw new Error(`Refusing non-Orbit backup root: ${root}`);
  }

  const inventory = walk(root);
  const tempRoots = inventory.dirs.filter((path) => basename(path).startsWith('orbit-completion-log-'));
  const tempRootSet = new Set(tempRoots.map((path) => resolve(path).toLowerCase()));
  const inTempDir = (path) => {
    let current = resolve(path);
    while (inside(current, root) && current !== root) {
      if (tempRootSet.has(current.toLowerCase())) return true;
      current = dirname(current);
    }
    return false;
  };
  const candidates = new Map();
  for (const file of inventory.files.filter((entry) => inTempDir(entry.path))) candidates.set(file.path, file);

  const families = new Map();
  for (const file of inventory.files) {
    if (inTempDir(file.path) || dirname(file.path) === root) continue;
    const family = familyName(basename(file.path));
    if (!family) continue;
    const key = `${dirname(file.path)}\0${family}`;
    const entries = families.get(key) || [];
    entries.push(file);
    families.set(key, entries);
  }
  for (const entries of families.values()) {
    for (const file of __protectedWriteInternals.backupDeletionCandidates(entries)) candidates.set(file.path, file);
  }

  const queueBackups = inventory.files
    .filter((entry) => dirname(entry.path) === root && /^queue\.db\.completion-\d{8}T\d{6}-\d{3}Z\.bak$/.test(basename(entry.path)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  for (const file of queueBackups.slice(QUEUE_BACKUP_LIMIT)) candidates.set(file.path, file);

  const protectedPath = join(root, PROTECTED_ROLLBACK);
  candidates.delete(protectedPath);
  const retained = inventory.files.filter((entry) => !candidates.has(entry.path));
  const projectKeys = new Set([
    ...inventory.files.filter((entry) => !inTempDir(entry.path)).map((entry) => projectName(entry.path, root)),
    ...(tempRoots.length ? ['(completion temp dirs)'] : []),
  ]);
  const projects = [...projectKeys].sort().map((project) => {
    const scopedAll = project === '(completion temp dirs)'
      ? inventory.files.filter((entry) => inTempDir(entry.path))
      : inventory.files.filter((entry) => !inTempDir(entry.path) && projectName(entry.path, root) === project);
    const scopedDeleted = scopedAll.filter((entry) => candidates.has(entry.path));
    const scopedRetained = scopedAll.filter((entry) => !candidates.has(entry.path));
    return { project, delete: summarize(scopedDeleted), retain: summarize(scopedRetained) };
  }).filter((row) => row.delete.files > 0 || row.retain.files > 0);

  return {
    schema: 1,
    mode: 'dry-run',
    backupRoot: root,
    delete: summarize([...candidates.values()]),
    deleteDirectories: tempRoots.length,
    retain: summarize(retained),
    projects,
    candidateFiles: [...candidates.values()].map((entry) => ({
      path: relative(root, entry.path), size: entry.size, mtimeMs: entry.mtimeMs,
    })),
    candidateDirectories: tempRoots.map((path) => relative(root, path)),
    protectedRollbackRetained: existsSync(protectedPath),
  };
}

function assertOrbitStopped() {
  if (process.platform !== 'win32') return;
  const command = "$items = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(electron|node|orbit).*' -and ($_.ExecutablePath -like '*Orbit*' -or $_.CommandLine -like '*Sivants Projects\\Orbit*' -or $_.CommandLine -like '*orbit*server*') }; if ($items) { $items | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress }";
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true }).trim();
  if (output) throw new Error(`Refusing reclaim while Orbit-related processes are running: ${output}`);
}

function executePlan(reportPath) {
  assertOrbitStopped();
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (report?.mode !== 'dry-run' || report?.schema !== 1) throw new Error('A recorded Prompt #5544 dry-run report is required.');
  const root = resolve(report.backupRoot);
  if (basename(root).toLowerCase() !== 'backups' || basename(dirname(root)).toLowerCase() !== '.orbit') {
    throw new Error(`Refusing non-Orbit backup root: ${root}`);
  }
  let reclaimedBytes = 0;
  let deletedFiles = 0;
  for (const candidate of report.candidateFiles) {
    const path = resolve(root, candidate.path);
    if (!inside(path, root) || basename(path) === PROTECTED_ROLLBACK) throw new Error(`Unsafe candidate in report: ${candidate.path}`);
    if (!existsSync(path)) continue;
    const stats = statSync(path);
    unlinkSync(path);
    reclaimedBytes += stats.size;
    deletedFiles++;
  }
  let deletedDirectories = 0;
  for (const candidate of [...report.candidateDirectories].sort((a, b) => b.length - a.length)) {
    const path = resolve(root, candidate);
    if (!inside(path, root) || !basename(path).startsWith('orbit-completion-log-')) throw new Error(`Unsafe directory in report: ${candidate}`);
    if (!existsSync(path)) continue;
    rmSync(path, { recursive: true, force: true });
    deletedDirectories++;
  }
  return { mode: 'execute', backupRoot: root, deletedFiles, deletedDirectories, reclaimedBytes };
}

const args = process.argv.slice(2);
const reportIndex = args.indexOf('--report');
const reportPath = reportIndex >= 0 ? resolve(args[reportIndex + 1] || '') : null;
if (args.includes('--dry-run')) {
  if (!reportPath) throw new Error('--dry-run requires --report <path> so output is recorded before execution.');
  const root = resolve(process.env.ORBIT_BACKUP_ROOT || join(process.env.USERPROFILE || '', '.orbit', 'backups'));
  const plan = buildPlan(root);
  writeFileSync(reportPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ...plan, candidateFiles: undefined, candidateDirectories: undefined }, null, 2));
} else if (args.includes('--execute')) {
  if (!reportPath || !existsSync(reportPath)) throw new Error('--execute requires the existing --report file produced by --dry-run.');
  console.log(JSON.stringify(executePlan(reportPath), null, 2));
} else {
  throw new Error('Use --dry-run --report <path> first, then --execute --report <same-path>.');
}
