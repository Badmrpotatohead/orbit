// qa-module-integrity.mjs (Universal QA — runs from project's cwd)
// Catches the bug class from Orbit #1638 / #1646: `import { X }` where X
// was never exported from the target. `node --check` passes these silently.
//
// Project-agnostic. Discovers source dirs and entry points from the project
// at process.cwd(). TypeScript files are out of scope for now.

import { spawnSync } from '../../../src/managed-child-process.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';

const start = Date.now();
const BUDGET_MS = 2000;
const PROBE_TIMEOUT_MS = 500;
// Cap how many entry points we runtime-probe. The static export scan is the
// authoritative check; probes are a defensive backstop. On Windows, node
// startup alone is ~150ms per spawn, so 3 probes ≈ 1s plus the scan ≈ 1s
// keeps us inside the 2s budget on a 130-file project.
const MAX_PROBE_COUNT = 3;
const checks = [];
const failed = [];
const notes = {};

const ROOT = process.cwd();
const SOURCE_DIR_CANDIDATES = ['src', 'lib', 'app', 'backend', 'frontend', 'www', 'electron', 'scripts', 'pages', 'components'];
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'build', '.next', 'coverage', 'out', '.git', '.cache', '.turbo']);
const RUNTIME_PROBE_PATH_BLOCKLIST = ['dashboard.html', 'renderer/', 'src/dashboard/'];
const ENTRY_POINT_CAP = 10;
const FRAMEWORK_TOOLS = new Set([
  'cap', 'vite', 'next', 'expo', 'webpack', 'esbuild', 'rollup', 'parcel',
  'serve', 'tsc', 'electron', 'electron-builder', 'tailwindcss', 'nodemon',
  'pm2', 'gatsby', 'remix', 'astro', 'svelte-kit', 'nuxt'
]);
const VANILLA_DIR_CANDIDATES = ['www', 'public', 'static'];
const VANILLA_FILE_NAMES = ['app.js', 'index.js', 'main.js'];
const FRAMEWORK_BACKEND_DEFAULTS = [
  'server.js', 'backend/server.js', 'backend/index.js',
  'api/index.js', 'functions/index.js'
];
const API_SOURCE_FALLBACK_DEFAULTS = ['src/index.js', 'src/server.js', 'src/main.js'];
const FAILURE_PATTERNS = [
  /SyntaxError/i,
  /ReferenceError/i,
  /TypeError/i,
  /Cannot find module/i,
  /does not provide an export named/i,
  /is not exported from/i,
  /ERR_MODULE_NOT_FOUND/,
];

function rel(file) {
  return relative(ROOT, file).replace(/\\/g, '/');
}

function elapsed() {
  return Date.now() - start;
}

function budgetExceeded() {
  return elapsed() > BUDGET_MS;
}

function emitAndExit(payload, code) {
  console.log(JSON.stringify(payload));
  process.exit(code);
}

function addCheck(name, pass, message) {
  checks.push({ name, pass: !!pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function stripComments(source) {
  // Order matters: strip line comments FIRST so a glob like `// foo/*.mjs`
  // doesn't trigger the block-comment regex below (the `/*` inside a line
  // comment would otherwise eat content up to the next `*/`, swallowing real
  // exports). Then strip block comments anchored at line start (typical JSDoc).
  return source
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, '');
}

// Read package.json safely; returns null if missing/invalid.
function readPackageJson() {
  const pkgPath = join(ROOT, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

// Extract a local script path (.js/.mjs/.cjs) from a script value.
// Strips leading `node `, env vars (FOO=bar ...), and flags (--max-old-space=...)
// before testing the first remaining token.
function extractScriptPath(scriptValue) {
  if (typeof scriptValue !== 'string' || !scriptValue) return null;
  const tokens = scriptValue.trim().split(/\s+/);
  for (const tok of tokens) {
    if (!tok) continue;
    if (/^[A-Z_][A-Z0-9_]*=/.test(tok)) continue; // env var
    if (tok === 'node' || tok === 'node.exe') continue;
    if (tok.startsWith('-')) continue; // flag
    if (/\.(m|c)?js$/.test(tok)) return tok.replace(/^[.\/\\]+/, '').replace(/\\/g, '/');
    return null; // first non-special token wasn't a JS path
  }
  return null;
}

function isFrameworkScript(scriptValue) {
  if (typeof scriptValue !== 'string') return false;
  const tokens = scriptValue.trim().split(/\s+/);
  for (const tok of tokens) {
    if (!tok) continue;
    if (/^[A-Z_][A-Z0-9_]*=/.test(tok)) continue;
    if (tok.startsWith('-')) continue;
    if (tok === 'node' || tok === 'node.exe' || tok === 'npx' || tok === 'cd') continue;
    if (tok === '&&' || tok === '||' || tok === ';') continue;
    const bare = tok.replace(/\.exe$/, '').replace(/^.*[\/\\]/, '');
    return FRAMEWORK_TOOLS.has(bare) || FRAMEWORK_TOOLS.has(tok);
  }
  return false;
}

function pkgUsesFrameworkRunner(pkg) {
  if (!pkg?.scripts || typeof pkg.scripts !== 'object') return false;
  const watched = ['start', 'dev', 'serve', 'build', 'preview'];
  for (const key of watched) {
    if (isFrameworkScript(pkg.scripts[key])) return true;
  }
  return false;
}

function acceptCandidate(c) {
  if (!c) return false;
  const full = join(ROOT, c);
  if (!existsSync(full)) return false;
  if (!/\.(m|c)?js$/.test(c)) return false;
  if (RUNTIME_PROBE_PATH_BLOCKLIST.some(b => c.includes(b))) return false;
  return true;
}

function addIfAccepted(set, candidate) {
  if (acceptCandidate(candidate)) set.add(candidate);
}

function dedupeAndCap(set) {
  const out = [];
  for (const c of set) {
    out.push(c);
    if (out.length >= ENTRY_POINT_CAP) break;
  }
  return out;
}

function listTopLevelInDir(dirRel, fileNames) {
  const out = [];
  const dirAbs = join(ROOT, dirRel);
  if (!existsSync(dirAbs)) return out;
  for (const name of fileNames) {
    const rel = `${dirRel}/${name}`.replace(/\\/g, '/');
    if (acceptCandidate(rel)) out.push(rel);
  }
  return out;
}

function listTopLevelJsAtRoot(maxCount) {
  const out = [];
  let entries;
  try { entries = readdirSync(ROOT); } catch { return out; }
  entries.sort();
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry)) continue;
    const full = join(ROOT, entry);
    let stats;
    try { stats = statSync(full); } catch { continue; }
    if (!stats.isFile()) continue;
    const ext = extname(entry);
    if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs') continue;
    if (RUNTIME_PROBE_PATH_BLOCKLIST.some(b => entry.includes(b))) continue;
    out.push(entry);
    if (out.length >= maxCount) break;
  }
  return out;
}

function discoverEntryPoints(pkg) {
  const candidates = new Set();
  let discoveryFallback = null;
  let mainPointsAtMissingDist = false;

  if (pkg) {
    if (typeof pkg.main === 'string') {
      const main = pkg.main.replace(/\\/g, '/');
      candidates.add(main);
      // Track API/serverless shape: main points at dist/ that doesn't exist.
      if (/^dist\//i.test(main) && !existsSync(join(ROOT, main))) {
        mainPointsAtMissingDist = true;
      }
    }
    if (pkg.bin && typeof pkg.bin === 'object') {
      for (const v of Object.values(pkg.bin)) {
        if (typeof v === 'string') candidates.add(v.replace(/^[.\/\\]+/, '').replace(/\\/g, '/'));
      }
    } else if (typeof pkg.bin === 'string') {
      candidates.add(pkg.bin.replace(/^[.\/\\]+/, '').replace(/\\/g, '/'));
    }
    if (pkg.scripts && typeof pkg.scripts === 'object') {
      for (const v of Object.values(pkg.scripts)) {
        const p = extractScriptPath(v);
        if (p) candidates.add(p);
      }
    }
  }

  // Default common entry-point names.
  const defaults = ['index.js', 'src/index.js', 'src/server.js', 'src/main.js', 'electron/main.js', 'www/app.js', 'www/index.js'];
  for (const d of defaults) {
    if (existsSync(join(ROOT, d))) candidates.add(d);
  }

  // Primary filter pass.
  const accepted = new Set();
  for (const c of candidates) {
    if (acceptCandidate(c)) accepted.add(c);
  }

  // Fallback Tier A — API/serverless: pkg.main → dist/ that doesn't exist.
  // Fall back to source equivalents (src/index.js etc.).
  if (mainPointsAtMissingDist && accepted.size === 0) {
    for (const def of API_SOURCE_FALLBACK_DEFAULTS) {
      addIfAccepted(accepted, def);
    }
    if (accepted.size > 0) discoveryFallback = 'api-source-fallback';
  }

  // Fallback Tier B — Capacitor / framework: start/dev script references a
  // build tool (cap, vite, next, expo, etc.). Add common backend defaults if
  // present so we have SOMETHING to scan.
  if (accepted.size === 0 && pkgUsesFrameworkRunner(pkg)) {
    for (const def of FRAMEWORK_BACKEND_DEFAULTS) {
      addIfAccepted(accepted, def);
    }
    if (accepted.size > 0) discoveryFallback = 'capacitor-framework-defaults';
  }

  // Fallback Tier C — Vanilla single-file: no usable main, no local-path
  // scripts, no framework-default hits. Scan www/, public/, static/ top level
  // plus root for app.js / index.js / main.js.
  if (accepted.size === 0) {
    const vanillaHits = [];
    for (const dir of VANILLA_DIR_CANDIDATES) {
      vanillaHits.push(...listTopLevelInDir(dir, VANILLA_FILE_NAMES));
    }
    for (const name of VANILLA_FILE_NAMES) {
      if (acceptCandidate(name)) vanillaHits.push(name);
    }
    if (vanillaHits.length > 0) {
      for (const v of vanillaHits) accepted.add(v);
      discoveryFallback = 'vanilla-www-scan';
    }
  }

  // Fallback Tier D — Last resort: top-level .js/.mjs/.cjs scan, max 3.
  // Guarantees the runtime probe runs against SOMETHING for any project shape.
  if (accepted.size === 0) {
    for (const f of listTopLevelJsAtRoot(3)) accepted.add(f);
    if (accepted.size > 0) discoveryFallback = 'top-level-scan';
  }

  notes.discoveryFallback = discoveryFallback;
  return dedupeAndCap(accepted);
}

function walkJsFiles(dir) {
  const root = resolve(ROOT, dir);
  if (!existsSync(root)) return [];
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    if (budgetExceeded()) break;
    const current = stack.pop();
    let entries;
    try { entries = readdirSync(current); } catch { continue; }
    for (const entry of entries) {
      if (SKIP_DIR_NAMES.has(entry)) continue;
      const full = join(current, entry);
      let stats;
      try { stats = statSync(full); } catch { continue; }
      if (stats.isDirectory()) {
        stack.push(full);
      } else if (stats.isFile()) {
        const ext = extname(full);
        if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
          files.push(full);
        }
        // .ts/.tsx intentionally excluded
      }
    }
  }
  return files;
}

function walkTopLevelJsFiles() {
  const files = [];
  let entries;
  try { entries = readdirSync(ROOT); } catch { return files; }
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry)) continue;
    const full = join(ROOT, entry);
    let stats;
    try { stats = statSync(full); } catch { continue; }
    if (stats.isFile()) {
      const ext = extname(full);
      if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        files.push(full);
      }
    }
  }
  return files;
}

function discoverSourceFiles() {
  const all = [];
  for (const candidate of SOURCE_DIR_CANDIDATES) {
    if (existsSync(join(ROOT, candidate))) {
      all.push(...walkJsFiles(candidate));
    }
  }
  all.push(...walkTopLevelJsFiles());
  // Dedupe
  return Array.from(new Set(all));
}

function shouldSkipRuntimeProbe(filePath) {
  const norm = rel(filePath);
  if (RUNTIME_PROBE_PATH_BLOCKLIST.some(b => norm.includes(b))) return true;
  // Heuristic: if file source uses window./document. outside of comments → skip
  let source;
  try { source = readFileSync(filePath, 'utf8'); } catch { return false; }
  const clean = stripComments(source);
  if (/\b(window|document)\s*\./.test(clean)) return true;
  return false;
}

function resolveImportTarget(importer, specifier) {
  const base = resolve(dirname(importer), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    join(base, 'index.js'),
    join(base, 'index.mjs'),
    join(base, 'index.cjs'),
  ];
  return candidates.find(candidate => {
    try { return existsSync(candidate) && statSync(candidate).isFile(); }
    catch { return false; }
  }) || null;
}

function parseNamedImports(source) {
  const imports = [];
  const importPattern = /import\s+(?!type\b)(?:[\w*\s]*,\s*)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]/g;
  let match;
  while ((match = importPattern.exec(source)) !== null) {
    const namesBlock = match[1];
    const specifier = match[2];
    if (!namesBlock || !specifier || !specifier.startsWith('.')) continue;
    const names = namesBlock
      .split(',')
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => part.replace(/\s+/g, ' '))
      .map(part => {
        const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
        return aliasMatch ? aliasMatch[1] : part;
      })
      .filter(name => /^[A-Za-z_$][\w$]*$/.test(name));
    if (names.length > 0) imports.push({ specifier, names });
  }
  return imports;
}

function exportedNames(source) {
  const exports = new Set();
  const clean = stripComments(source);
  let match;

  const declarationPattern = /export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((match = declarationPattern.exec(clean)) !== null) {
    exports.add(match[1]);
  }

  const listPattern = /export\s*\{([\s\S]*?)\}/g;
  while ((match = listPattern.exec(clean)) !== null) {
    for (const rawPart of match[1].split(',')) {
      const part = rawPart.trim();
      const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      const directMatch = /^([A-Za-z_$][\w$]*)$/.exec(part);
      if (aliasMatch) exports.add(aliasMatch[2]);
      if (directMatch) exports.add(directMatch[1]);
    }
  }

  if (/export\s+default\b/.test(clean)) exports.add('default');
  // `export * from '...'` re-exports — treat as wildcard (skip strict checking against this target)
  if (/export\s*\*\s+from/.test(clean)) exports.add('*');
  return exports;
}

function runEntryPointLoadChecks(entryPoints, isEsmProject) {
  const errors = [];
  const probed = [];

  for (const entry of entryPoints) {
    if (budgetExceeded()) break;
    if (probed.length >= MAX_PROBE_COUNT) break;
    const file = resolve(ROOT, entry);
    if (!existsSync(file)) continue;
    if (shouldSkipRuntimeProbe(file)) continue;

    // Use dynamic import — works for both ESM and CJS in modern Node.
    // For pure-CJS projects, dynamic import still resolves CJS modules.
    const escapedPath = entry.replace(/\\/g, '/');
    const args = isEsmProject
      ? ['--input-type=module', '-e', `import('./${escapedPath}').then(()=>process.exit(0)).catch(e=>{console.error(e&&e.stack||e&&e.message||String(e));process.exit(1)})`]
      : ['-e', `(async()=>{try{await import('./${escapedPath}');process.exit(0)}catch(e){console.error(e&&e.stack||e&&e.message||String(e));process.exit(1)}})()`];

    const remaining = Math.max(50, BUDGET_MS - elapsed());
    const result = spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: Math.min(PROBE_TIMEOUT_MS, remaining),
      env: { ...process.env, ORBIT_QA_DRY_LOAD: '1' },
    });

    probed.push(entry);

    // Timeout / killed → assume the module loaded successfully but its
    // top-level code is long-running (server, watcher). Missing-export errors
    // surface within milliseconds of import resolution, so a timeout here is
    // a non-signal — treat as pass.
    if (result.error?.code === 'ETIMEDOUT' || result.status === null) continue;

    const stderr = (result.stderr || '').trim();
    if (result.status !== 0 && stderr && FAILURE_PATTERNS.some(pattern => pattern.test(stderr))) {
      errors.push({ file: entry, error: stderr.split(/\r?\n/).slice(0, 8).join('\n') });
    }
  }

  notes.entryPointsProbed = probed;
  addCheck(
    `module load entry points (${probed.length}/${entryPoints.length})`,
    errors.length === 0,
    errors.map(error => `[module-integrity] ${error.file} failed dry-load:\n${error.error}`).join('\n\n')
  );
}

function runNamedExportScan() {
  const files = discoverSourceFiles();
  const exportCache = new Map();
  const errors = [];

  for (const file of files) {
    if (budgetExceeded()) break;
    let source;
    try { source = stripComments(readFileSync(file, 'utf8')); } catch { continue; }
    for (const imported of parseNamedImports(source)) {
      const target = resolveImportTarget(file, imported.specifier);
      if (!target) {
        // Relative imports must resolve to a real on-disk module. Missing
        // targets are almost always a real bug (rename / delete / typo).
        errors.push(`[module-integrity] ${rel(file)} imports { ${imported.names.join(', ')} } from '${imported.specifier}' but that module does not exist on disk`);
        continue;
      }
      if (!exportCache.has(target)) {
        try {
          exportCache.set(target, exportedNames(readFileSync(target, 'utf8')));
        } catch {
          exportCache.set(target, new Set());
        }
      }
      const targetExports = exportCache.get(target);
      // If target re-exports via `export *`, we can't statically verify — skip.
      if (targetExports.has('*')) continue;
      for (const name of imported.names) {
        if (!targetExports.has(name)) {
          errors.push(`[module-integrity] ${rel(file)} imports { ${name} } from '${imported.specifier}' but ${name} is not exported from ${rel(target)}`);
        }
      }
    }
  }

  notes.sourceFilesScanned = files.length;
  notes.filesProbed = files.length;
  addCheck(
    `named export scan ${files.length} file(s)`,
    errors.length === 0,
    errors.join('\n')
  );
}

// ── Main ─────────────────────────────────────────────────────────────────────

const pkg = readPackageJson();

// TS-primary projects: skip cleanly until TS support lands.
if (pkg && typeof pkg.main === 'string' && /\.tsx?$/.test(pkg.main)) {
  emitAndExit({
    script: 'qa-module-integrity',
    pass: false,
    checks: [],
    failed: [],
    skipped: 'typescript project, not yet supported',
    environment_error: null,
    duration_ms: elapsed(),
    notes,
  }, 0);
}

const entryPoints = discoverEntryPoints(pkg);
notes.entryPoints = entryPoints;
const isEsmProject = !!(pkg && pkg.type === 'module');

try {
  runNamedExportScan();
  if (!budgetExceeded()) {
    runEntryPointLoadChecks(entryPoints, isEsmProject);
  } else {
    addCheck('runtime probes', false, `runtime budget exceeded after ${elapsed()}ms — skipped entry-point dry-loads`);
  }
} catch (err) {
  emitAndExit({
    script: 'qa-module-integrity',
    pass: false,
    checks,
    failed,
    skipped: false,
    environment_error: `qa-module-integrity crashed: ${err.message}`,
    duration_ms: elapsed(),
    notes,
  }, 1);
}

if (budgetExceeded()) {
  emitAndExit({
    script: 'qa-module-integrity',
    pass: false,
    checks,
    failed,
    skipped: false,
    environment_error: `runtime budget exceeded after ${elapsed()}ms (limit ${BUDGET_MS}ms)`,
    duration_ms: elapsed(),
    notes,
  }, 1);
}

const pass = failed.length === 0;
emitAndExit({
  script: 'qa-module-integrity',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms: elapsed(),
  notes,
}, pass ? 0 : 1);
