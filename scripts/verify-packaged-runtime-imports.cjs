"use strict";

// Inspect emitted files physically even when invoked by the Electron test
// runtime. Its virtual exists/stat APIs open a cached Windows archive handle.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const { builtinModules } = require("node:module");
const acorn = require("acorn");
const asar = require("@electron/asar");

const SOURCE_EXTENSIONS = [".js", ".mjs", ".cjs", ".json", ".node"];
const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const REQUIRED_SECURITY_TOOL_RESOURCES = ["tools.json", "semgrep.lock.txt", "pip-audit.lock.txt", "rules/semgrep.yml"];
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  "electron",
  "original-fs",
]);

function normalizeArchivePath(value) {
  return String(value || "").replaceAll("\\", "/").replace(/^\/+/, "");
}

function isCodePath(filePath) {
  return CODE_EXTENSIONS.has(path.posix.extname(filePath).toLowerCase());
}

function isRuntimeRoot(filePath) {
  if (/(?:^|\/)__tests__\//.test(filePath) || /\.(?:test|spec)\.[cm]?js$/i.test(filePath)) return false;
  return filePath === "main.js"
    || (/^(?:src|electron)\//.test(filePath) && isCodePath(filePath));
}

function listSourceRuntimeRoots(sourceRoot) {
  const roots = [];
  const walk = (relativeDir) => {
    const absoluteDir = path.join(sourceRoot, ...relativeDir.split("/"));
    if (!fs.existsSync(absoluteDir)) return;
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile() && isRuntimeRoot(relative)) roots.push(relative);
    }
  };
  walk("src");
  walk("electron");
  if (fs.existsSync(path.join(sourceRoot, "main.js"))) roots.push("main.js");
  return roots.sort();
}

function parseStaticSpecifiers(source, importer) {
  let ast;
  const sourceType = importer.endsWith(".cjs") ? "script" : "module";
  try {
    ast = acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType,
      allowHashBang: true,
      locations: true,
    });
  } catch (error) {
    throw new Error(`[packaged-runtime-imports] could not parse ${importer}: ${error.message}`);
  }

  const imports = [];
  const stack = [ast];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;

    if ((node.type === "ImportDeclaration"
        || node.type === "ExportNamedDeclaration"
        || node.type === "ExportAllDeclaration")
        && typeof node.source?.value === "string") {
      imports.push({
        kind: node.type === "ImportDeclaration" ? "import" : "export-from",
        specifier: node.source.value,
        line: node.loc?.start?.line || 0,
      });
    } else if (node.type === "CallExpression"
        && node.callee?.type === "Identifier"
        && node.callee.name === "require"
        && node.arguments?.length === 1
        && typeof node.arguments[0]?.value === "string") {
      imports.push({ kind: "require", specifier: node.arguments[0].value, line: node.loc?.start?.line || 0 });
    } else if (node.type === "CallExpression"
        && node.callee?.type === "MemberExpression"
        && !node.callee.computed
        && node.callee.object?.type === "Identifier"
        && node.callee.object.name === "require"
        && node.callee.property?.name === "resolve"
        && node.arguments?.length === 1
        && typeof node.arguments[0]?.value === "string") {
      imports.push({ kind: "require.resolve", specifier: node.arguments[0].value, line: node.loc?.start?.line || 0 });
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item === "object") stack.push(item);
      } else if (value && typeof value === "object" && typeof value.type === "string") {
        stack.push(value);
      }
    }
  }
  return imports.sort((left, right) => left.line - right.line || left.specifier.localeCompare(right.specifier));
}

/**
 * Where electron-builder actually put the packaged resources for this appOutDir.
 *
 * Windows and Linux emit <appOutDir>/resources/app.asar. macOS nests the same
 * files inside the bundle, at <appOutDir>/<Product>.app/Contents/Resources. This
 * verifier runs from afterPack, which fires on every platform, so assuming the
 * Windows shape failed every mac build with "app.asar was not emitted" while the
 * archive sat one directory deeper — Windows lanes passed and mac lanes did not.
 *
 * Resolved by looking for the archive rather than by branching on
 * process.platform: the packaging host and the target are not always the same
 * machine, and a cross-built mac app has a bundle wherever it was produced. When
 * nothing is found, a bundle directory is still preferred for the error message
 * so the failure names the path that was actually expected.
 */
function resolveResourcesDir(appOutDir) {
  const direct = path.join(appOutDir, "resources");
  if (fs.existsSync(path.join(direct, "app.asar"))) return direct;
  let bundles = [];
  try {
    bundles = fs
      .readdirSync(appOutDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
      .map((entry) => path.join(appOutDir, entry.name, "Contents", "Resources"));
  } catch {}
  return bundles.find((dir) => fs.existsSync(path.join(dir, "app.asar"))) || bundles[0] || direct;
}

function createArchiveReader(appOutDir, asarApi = asar) {
  const resourcesDir = resolveResourcesDir(appOutDir);
  const archivePath = path.join(resourcesDir, "app.asar");
  const unpackedRoot = path.join(resourcesDir, "app.asar.unpacked");
  if (!fs.existsSync(archivePath)) {
    throw new Error(`[packaged-runtime-imports] app.asar was not emitted at ${archivePath}`);
  }

  const entries = new Set(asarApi.listPackage(archivePath).map(normalizeArchivePath));
  // @electron/asar traverses headers with the host path separator. Keep the
  // public/inventory form POSIX-stable, but translate at the API boundary so
  // nested entries resolve on Windows as well as macOS/Linux.
  const archiveApiPath = (filePath) => path.join(...normalizeArchivePath(filePath).split("/"));
  const stat = (filePath) => {
    try {
      const value = asarApi.statFile(archivePath, archiveApiPath(filePath));
      return value && !value.files ? value : null;
    } catch {
      return null;
    }
  };
  const physicalPath = (filePath) => path.join(unpackedRoot, ...normalizeArchivePath(filePath).split("/"));
  const presence = (filePath) => {
    const normalized = normalizeArchivePath(filePath);
    const metadata = stat(normalized);
    if (!metadata) return { present: false, filePath: normalized, reason: "absent from app.asar" };
    if (metadata.unpacked) {
      const emittedPath = physicalPath(normalized);
      if (!fs.existsSync(emittedPath) || !fs.statSync(emittedPath).isFile()) {
        return {
          present: false,
          filePath: normalized,
          reason: `marked unpacked in app.asar but missing at ${emittedPath}`,
        };
      }
      return { present: true, filePath: normalized, unpacked: true, emittedPath };
    }
    return { present: true, filePath: normalized, unpacked: false, emittedPath: archivePath };
  };
  const read = (filePath) => {
    const found = presence(filePath);
    if (!found.present) throw new Error(found.reason);
    return found.unpacked
      ? fs.readFileSync(found.emittedPath, "utf8")
      : asarApi.extractFile(archivePath, archiveApiPath(found.filePath)).toString("utf8");
  };

  return { archivePath, entries, presence, read };
}

function verifyPackagedSecurityTools({ appOutDir, reader, logger = console.log } = {}) {
  const resourcesDir = resolveResourcesDir(appOutDir);
  const toolsRoot = path.join(resourcesDir, "security-tools");
  const missing = REQUIRED_SECURITY_TOOL_RESOURCES.filter((name) => {
    const target = path.join(toolsRoot, name);
    return !fs.existsSync(target) || !fs.statSync(target).isFile();
  });
  if (missing.length) {
    throw new Error(`[packaged-security-tools] missing external resource(s) under ${toolsRoot}: ${missing.join(", ")}`);
  }

  const embedded = REQUIRED_SECURITY_TOOL_RESOURCES.filter((name) => reader.presence(`security-tools/${name}`).present);
  if (embedded.length) {
    throw new Error(`[packaged-security-tools] resource(s) must be outside app.asar: ${embedded.join(", ")}`);
  }

  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(toolsRoot, "tools.json"), "utf8"));
  } catch (error) {
    throw new Error(`[packaged-security-tools] tools.json could not be read: ${error.message}`);
  }
  for (const tool of ["semgrep", "pip-audit"]) {
    const entry = catalog?.[tool];
    if (!entry || typeof entry.version !== "string" || typeof entry.lockFile !== "string") {
      throw new Error(`[packaged-security-tools] tools.json has no complete ${tool} entry`);
    }
    if (!REQUIRED_SECURITY_TOOL_RESOURCES.includes(entry.lockFile)) {
      throw new Error(`[packaged-security-tools] ${tool} references an unexpected lock file: ${entry.lockFile}`);
    }
  }

  logger(`[packaged-security-tools] PASS — catalog, 2 lock files, and Semgrep rules are external to app.asar at ${toolsRoot}.`);
  return { resourcesDir, toolsRoot, files: [...REQUIRED_SECURITY_TOOL_RESOURCES] };
}

function packageNameFromSpecifier(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function candidatePaths(base) {
  const candidates = [base];
  if (!path.posix.extname(base)) {
    for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}${extension}`);
    for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}/index${extension}`);
  }
  return candidates;
}

function firstEmittedCandidate(reader, candidates) {
  for (const candidate of candidates) {
    const found = reader.presence(candidate);
    if (found.present) return { resolved: candidate, presence: found };
    if (found.reason.includes("marked unpacked")) return { resolved: candidate, presence: found };
  }
  return null;
}

function exportTargets(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (value && typeof value === "object") return Object.values(value).flatMap(exportTargets);
  return [];
}

function selectPackageExport(exportsMap, exportKey) {
  if (!exportsMap || typeof exportsMap !== "object" || Array.isArray(exportsMap)) {
    return { value: exportsMap, wildcard: null };
  }
  if (Object.prototype.hasOwnProperty.call(exportsMap, exportKey)) {
    return { value: exportsMap[exportKey], wildcard: null };
  }
  for (const [pattern, value] of Object.entries(exportsMap)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (exportKey.startsWith(prefix) && exportKey.endsWith(suffix)) {
      return { value, wildcard: exportKey.slice(prefix.length, exportKey.length - suffix.length) };
    }
  }
  return { value: undefined, wildcard: null };
}

function resolveRelative(reader, importer, specifier) {
  const cleanSpecifier = specifier.replace(/[?#].*$/, "");
  const base = normalizeArchivePath(path.posix.join(path.posix.dirname(importer), cleanSpecifier));
  if (base === ".." || base.startsWith("../")) {
    return { error: "resolves outside the packaged application" };
  }

  const candidates = candidatePaths(base);
  const direct = firstEmittedCandidate(reader, candidates);
  if (direct) return direct;

  const manifestPath = `${base}/package.json`;
  const manifestPresence = reader.presence(manifestPath);
  if (manifestPresence.present) {
    try {
      const manifest = JSON.parse(reader.read(manifestPath));
      if (typeof manifest.main === "string" && manifest.main) {
        const packageMain = firstEmittedCandidate(reader, candidatePaths(path.posix.join(base, manifest.main)));
        if (packageMain) return packageMain;
      }
    } catch {
      // A malformed package manifest will fail at runtime; the attempted list
      // below keeps the build error centered on the unresolved specifier.
    }
  }
  return { error: `${base} is absent from app.asar`, attempted: candidates };
}

function resolveBare(reader, specifier) {
  if (BUILTINS.has(specifier) || specifier.startsWith("node:")) {
    return { resolved: specifier, external: true };
  }
  const packageName = packageNameFromSpecifier(specifier);
  const packageRoot = `node_modules/${packageName}`;
  const manifestPath = `${packageRoot}/package.json`;
  const manifestPresence = reader.presence(manifestPath);
  if (!manifestPresence.present) {
    return { error: `${manifestPath} is ${manifestPresence.reason}` };
  }

  let manifest;
  try {
    manifest = JSON.parse(reader.read(manifestPath));
  } catch (error) {
    return { error: `${manifestPath} could not be read: ${error.message}` };
  }
  const packageSegments = packageName.split("/").length;
  const subpath = specifier.split("/").slice(packageSegments).join("/");
  const candidates = [];
  if (subpath) candidates.push(...candidatePaths(`${packageRoot}/${subpath}`));

  const exportKey = subpath ? `./${subpath}` : ".";
  let exportValue = manifest.exports;
  let exportWildcard = null;
  if (exportValue && typeof exportValue === "object" && !Array.isArray(exportValue)
      && Object.keys(exportValue).some((key) => key.startsWith("."))) {
    const selected = selectPackageExport(exportValue, exportKey);
    exportValue = selected.value;
    exportWildcard = selected.wildcard;
  } else if (subpath) {
    exportValue = null;
  }
  for (let target of exportTargets(exportValue)) {
    if (exportWildcard !== null) target = target.replaceAll("*", exportWildcard);
    if (target.startsWith("./")) candidates.push(...candidatePaths(path.posix.join(packageRoot, target)));
  }
  if (!subpath) {
    for (const target of [manifest.main, manifest.module, "index.js"]) {
      if (typeof target === "string" && target) {
        candidates.push(...candidatePaths(path.posix.join(packageRoot, target)));
      }
    }
  }

  const found = firstEmittedCandidate(reader, [...new Set(candidates)]);
  if (found) return found;
  return {
    error: `${specifier} has no emitted entry point in ${packageRoot}`,
    attempted: [...new Set(candidates)],
  };
}

function verifyPackagedRuntimeImports({ appOutDir, sourceRoot = null, logger = console.log, asarApi = asar } = {}) {
  if (!appOutDir) throw new Error("[packaged-runtime-imports] appOutDir is required");
  const reader = createArchiveReader(appOutDir, asarApi);
  const securityTools = verifyPackagedSecurityTools({ appOutDir, reader, logger });
  const queue = sourceRoot
    ? listSourceRuntimeRoots(path.resolve(sourceRoot))
    : [...reader.entries].filter(isRuntimeRoot).sort();
  const scanned = new Set();
  const resolvedImports = [];
  const failures = [];

  while (queue.length) {
    const importer = queue.shift();
    if (scanned.has(importer)) continue;
    scanned.add(importer);
    const importerPresence = reader.presence(importer);
    if (!importerPresence.present) {
      failures.push({ importer, line: 0, specifier: importer, reason: importerPresence.reason });
      continue;
    }

    let source;
    try {
      source = reader.read(importer);
    } catch (error) {
      failures.push({ importer, line: 0, specifier: importer, reason: error.message });
      continue;
    }

    for (const imported of parseStaticSpecifiers(source, importer)) {
      const result = imported.specifier.startsWith(".")
        ? resolveRelative(reader, importer, imported.specifier)
        : resolveBare(reader, imported.specifier);
      const record = { importer, ...imported, ...result };
      resolvedImports.push(record);
      if (result.error || result.presence?.present === false) {
        failures.push({
          importer,
          line: imported.line,
          specifier: imported.specifier,
          reason: result.error || result.presence.reason,
          resolved: result.resolved,
        });
      } else if (imported.specifier.startsWith(".")
          && isCodePath(result.resolved)
          && !scanned.has(result.resolved)) {
        queue.push(result.resolved);
      }
    }
  }

  if (failures.length) {
    const detail = failures.map((failure) => {
      const location = `${failure.importer}${failure.line ? `:${failure.line}` : ""}`;
      const target = failure.resolved ? ` (resolved as ${failure.resolved})` : "";
      return `  - ${location} ${failure.specifier === failure.importer ? "is unavailable" : `${failure.specifier}${target}`}: ${failure.reason}`;
    }).join("\n");
    throw new Error(`[packaged-runtime-imports] FAIL — ${failures.length} packaged runtime import mismatch(es):\n${detail}`);
  }

  const relativeImports = resolvedImports.filter((entry) => entry.specifier.startsWith("."));
  const unpackedImports = resolvedImports.filter((entry) => entry.presence?.unpacked);
  logger(`[packaged-runtime-imports] PASS — scanned ${scanned.size} runtime file(s), resolved ${resolvedImports.length} static import(s)/require(s) (${relativeImports.length} relative, ${unpackedImports.length} unpacked).`);
  return {
    archivePath: reader.archivePath,
    securityTools,
    scannedFiles: [...scanned].sort(),
    resolvedImports: resolvedImports.sort((left, right) => (
      left.importer.localeCompare(right.importer)
      || left.line - right.line
      || left.specifier.localeCompare(right.specifier)
    )),
  };
}

function parseCli(argv) {
  const options = { appOutDir: null, sourceRoot: process.cwd(), json: null, list: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--app-out") options.appOutDir = argv[++index];
    else if (arg === "--source-root") options.sourceRoot = argv[++index];
    else if (arg === "--json") options.json = argv[++index];
    else if (arg === "--list") options.list = true;
  }
  return options;
}

if (require.main === module) {
  try {
    const options = parseCli(process.argv.slice(2));
    const appOutDir = path.resolve(options.appOutDir || path.join("dist", "win-unpacked"));
    const result = verifyPackagedRuntimeImports({ appOutDir, sourceRoot: options.sourceRoot });
    if (options.list) {
      for (const entry of result.resolvedImports) {
        console.log(`${entry.importer}:${entry.line} ${entry.kind} ${JSON.stringify(entry.specifier)} -> ${entry.resolved}`);
      }
    }
    if (options.json) {
      const output = path.resolve(options.json);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      console.log(`[packaged-runtime-imports] inventory: ${output}`);
    }
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}

module.exports = {
  createArchiveReader,
  isRuntimeRoot,
  listSourceRuntimeRoots,
  normalizeArchivePath,
  parseStaticSpecifiers,
  resolveRelative,
  verifyPackagedSecurityTools,
  verifyPackagedRuntimeImports,
};
