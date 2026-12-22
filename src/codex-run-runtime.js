import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function targetFor(platform, arch) {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  const os = { darwin: 'apple-darwin', linux: 'unknown-linux-musl', win32: 'pc-windows-msvc' }[platform];
  if (!cpu || !os) throw new Error(`Unsupported Codex runtime: ${platform}/${arch}`);
  return `${cpu}-${os}`;
}

async function layout(executablePath, platform, arch) {
  const executable = await realpath(executablePath);
  const filename = platform === 'win32' ? 'codex.exe' : 'codex';
  const packageCandidates = [join(dirname(dirname(executable)), 'package.json'),
    join(dirname(executable), 'node_modules', '@openai', 'codex', 'package.json')];
  for (const packagePath of packageCandidates) {
    const pkg = await json(packagePath);
    if (pkg?.name !== '@openai/codex') continue;
    const target = targetFor(platform, arch);
    const roots = [join(dirname(packagePath), 'vendor', target)];
    try {
      const nativePackage = createRequire(packagePath).resolve(`@openai/codex-${platform}-${arch}/package.json`);
      roots.unshift(join(dirname(nativePackage), 'vendor', target));
    } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    for (const root of roots) {
      const descriptor = await json(join(root, 'codex-package.json'));
      if (descriptor) return describedLayout(root, descriptor, pkg.version);
      // Older official npm distributions kept the native executable here.
      for (const entry of [join('codex', filename), join('bin', filename)]) {
        try { if ((await stat(join(root, entry))).isFile()) return { root, entries: ['.'], entry, version: pkg.version }; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    throw new Error('Codex npm installation has no complete native payload');
  }
  // A signed macOS CLI must stay inside its complete app bundle. Desktop
  // launchers may resolve directly to Contents/MacOS/codex; treating that as
  // a legacy standalone binary produces an immediate, silent SIGKILL.
  const macOS = dirname(executable);
  const contents = dirname(macOS);
  const bundle = dirname(contents);
  if (platform === 'darwin' && basename(macOS) === 'MacOS'
      && basename(contents) === 'Contents' && basename(bundle) === 'CodexCLI.app') {
    const root = dirname(bundle);
    const descriptor = await json(join(root, 'codex-package.json'));
    if (!descriptor) throw new Error('Signed Codex app bundle has no complete package descriptor');
    return describedLayout(root, descriptor);
  }
  // Native release packages can be selected directly, without the npm shim.
  const root = dirname(dirname(executable));
  const descriptor = await json(join(root, 'codex-package.json'));
  if (descriptor) return describedLayout(root, descriptor);
  if (/\.(?:js|cjs|mjs|cmd|ps1)$/i.test(executable)) {
    throw new Error('Cannot isolate an unrecognised Codex launcher; select an official Codex executable');
  }
  // Legacy single-binary installs and their adjacent optional companions.
  const entries = [basename(executable)];
  for (const name of ['codex-code-mode-host', 'codex-code-mode-host.exe', 'codex-resources', 'codex-path']) {
    try { await stat(join(dirname(executable), name)); entries.push(name); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { root: dirname(executable), entries, entry: basename(executable), version: null };
}

function describedLayout(root, descriptor, npmVersion = null) {
  if (descriptor.layoutVersion !== 1 || !descriptor.version || !descriptor.entrypoint
      || !inside(root, resolve(root, descriptor.entrypoint))
      || (npmVersion && descriptor.version !== npmVersion)) {
    throw new Error('Codex package descriptor is unsupported or disagrees with the installed npm version');
  }
  return { root, entries: ['.'], entry: descriptor.entrypoint, version: descriptor.version };
}

// Inventory both sides of the copy. An npm replacement changes inode/ctime;
// a write in place changes ctime even when the extractor preserves mtime.
// Reject a changing source instead of starting a mixed CLI/helper generation.
async function inventory(root, entries) {
  const canonicalRoot = await realpath(root);
  const rows = [];
  let bytes = 0;
  async function visit(path, ancestors = new Set()) {
    const canonical = await realpath(path);
    if (!inside(canonicalRoot, canonical)) throw new Error('Codex payload symlink escapes its runtime');
    const s = await stat(path);
    rows.push([relative(root, path), s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs]);
    if (s.isDirectory()) {
      if (ancestors.has(canonical)) throw new Error('Codex payload contains a symlink cycle');
      const next = new Set(ancestors).add(canonical);
      for (const name of (await readdir(path)).sort()) await visit(join(path, name), next);
    } else if (s.isFile()) bytes += s.size;
    else throw new Error('Codex payload contains a non-file resource');
  }
  for (const entry of entries) await visit(join(root, entry));
  return { signature: JSON.stringify(rows), bytes };
}

/** Extend the existing run-owned disposable runtime, not a global CLI cache.
 * Its broker already keeps this scope alive across server respawn and deletes
 * it after the PTY exits. No updater lock, timer or additional cleanup owner.
 */
export async function prepareCodexRunRuntime({ executablePath, scopeDir, platform = process.platform, arch = process.arch, copy = cp }) {
  if (!isAbsolute(executablePath) || !isAbsolute(scopeDir)) throw new Error('Codex runtime paths must be absolute');
  const source = await layout(executablePath, platform, arch);
  source.root = await realpath(source.root);
  const before = await inventory(source.root, source.entries);
  await mkdir(scopeDir, { recursive: true });
  const destination = await mkdtemp(join(scopeDir, 'codex-'));
  try {
    for (const entry of source.entries) {
      await copy(join(source.root, entry), join(destination, entry), {
        recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE,
        filter: async path => {
          if (!inside(source.root, await realpath(path))) throw new Error('Codex payload changed to an external symlink');
          return true;
        },
      });
    }
    if ((await inventory(source.root, source.entries)).signature !== before.signature) {
      throw new Error('Codex installation changed while its run runtime was being prepared; retry after the update completes');
    }
    const command = join(destination, source.entry);
    if (!(await stat(command)).isFile()) throw new Error('Copied Codex executable is missing');
    return { command, sourceExecutable: executablePath, version: source.version, bytes: before.bytes, directory: destination };
  } catch (cause) {
    await rm(destination, { recursive: true, force: true });
    throw Object.assign(new Error(`Codex run runtime could not be isolated: ${cause.message}`, { cause }), { code: 'ORBIT_CODEX_RUNTIME_CHANGED' });
  }
}

export function codexRunEnvironment(env) {
  const result = { ...env };
  // The npm shim's global package root must not redirect a copied native CLI
  // back to mutable resources. The native package resolves its own descriptor.
  for (const key of ['CODEX_MANAGED_PACKAGE_ROOT', 'CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_BY_BUN',
    'CODEX_MANAGED_BY_PNPM', 'CODEX_MANAGED_BY_VITE_PLUS']) delete result[key];
  return result;
}
