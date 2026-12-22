#!/usr/bin/env node
// #7617 — Git spawn attribution: static inventory of every place runtime code
// creates a Git process, and which of those go through a path the attribution
// tracer can see.
//
// Read-only: it parses imports, local helpers and call sites; it never runs the
// code it describes, and it strips comments before matching so an example in a
// doc block is not reported as a call site.
//
//   node scripts/git-spawn-attribution-scan.mjs [--roots=src,electron] [--json=<path>]
//
// Classification per site (see `where` for the human sentence):
//   central    — src/git-executor-worker.js: the pool's own spawn. The job
//                record carries the caller's stack, the process record the
//                worker's argv and duration.
//   facade     — the binding came from src/instrumented-child-process.js, which
//                traces Git programs itself.
//   helper     — the call goes through a function defined in the same file; the
//                helper is the real chokepoint and is listed as its own row.
//   injected   — the binding arrives as a dependency (`deps.spawnSync`) or a
//                destructured parameter, so whether it is traced is decided by
//                the caller, not by this file.
//   bypass     — the binding came straight from node:child_process.
//   unresolved — no import, definition or injection was found for the name.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

const args = new Map(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
  const [key, ...rest] = a.slice(2).split('=');
  return [key, rest.join('=')];
}));
const roots = String(args.get('roots') || 'src,electron').split(',').map(value => value.trim()).filter(Boolean);
const jsonPath = args.get('json') ? resolve(repoRoot, args.get('json')) : null;

const CHILD_PROCESS_API = ['spawn', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync'];
const FACADE = 'instrumented-child-process';
const NODE_CHILD_PROCESS = /^(?:node:)?child_process$/;

// `spawn('git', ...)` / `ns.spawnSync('git.exe', ...)` / `helper('git', ...)`.
// The last form is kept because a local helper is a chokepoint, not a bypass.
const CALL_RE = new RegExp(`(?:(\\w+)\\s*\\.\\s*)?\\b(spawn|exec|execFile|spawnSync|execSync|execFileSync|\\w+)\\s*\\(\\s*['"\`](git(?:\\.exe)?)['"\`]`, 'g');

/** Blank out comments so a doc-block example is never reported as a call site. */
function stripComments(text) {
  let out = '';
  let index = 0;
  let mode = 'code';
  while (index < text.length) {
    const two = text.slice(index, index + 2);
    if (mode === 'code') {
      if (two === '//') { mode = 'line'; out += '  '; index += 2; continue; }
      if (two === '/*') { mode = 'block'; out += '  '; index += 2; continue; }
      // A quote starts a string: skip it whole so `'/*'` inside a string is not
      // mistaken for a comment.
      if (text[index] === '"' || text[index] === "'" || text[index] === '`') {
        const quote = text[index];
        out += quote;
        index += 1;
        while (index < text.length && text[index] !== quote) {
          if (text[index] === '\\') { out += text[index]; index += 1; }
          if (index < text.length) out += text[index];
          index += 1;
        }
        if (index < text.length) { out += text[index]; index += 1; }
        continue;
      }
      out += text[index];
      index += 1;
      continue;
    }
    if (mode === 'line') {
      if (text[index] === '\n') { mode = 'code'; out += '\n'; }
      else out += ' ';
      index += 1;
      continue;
    }
    if (two === '*/') { mode = 'code'; out += '  '; index += 2; continue; }
    out += text[index] === '\n' ? '\n' : ' ';
    index += 1;
  }
  return out;
}

function moduleBindings(text) {
  const bindings = new Map();
  for (const match of text.matchAll(/import\s+\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g)) {
    for (const piece of match[1].split(',')) {
      const [imported, local] = piece.split(/\s+as\s+/).map(value => value.trim());
      if (!imported) continue;
      bindings.set(local || imported, { specifier: match[2], imported });
    }
  }
  for (const match of text.matchAll(/import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g)) {
    bindings.set(match[1], { specifier: match[2], namespace: true });
  }
  for (const match of text.matchAll(/import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g)) {
    bindings.set(match[1], { specifier: match[2], default: true });
  }
  for (const match of text.matchAll(/const\s+\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    for (const piece of match[1].split(',')) {
      const [imported, local] = piece.split(':').map(value => value.trim());
      if (!imported) continue;
      bindings.set(local || imported, { specifier: match[2], imported });
    }
  }
  for (const match of text.matchAll(/const\s+(\w+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    bindings.set(match[1], { specifier: match[2], namespace: true });
  }
  return bindings;
}

function locallyDefinedNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)) names.add(match[1]);
  for (const match of text.matchAll(/^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|function)/gm)) names.add(match[1]);
  return names;
}

function walk(directory, out = []) {
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(directory, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) walk(full, out);
    else if (/\.(?:js|mjs|cjs)$/.test(entry) && !/\.test\.js$/.test(entry)) out.push(full);
  }
  return out;
}

function classify({ file, callee } = {}) {
  if (file === 'src/git-executor-worker.js') {
    return { classification: 'central', where: 'src/git-executor.js worker pool (job record + process record)' };
  }
  return null;
}

const sites = [];
for (const root of roots) {
  let files = [];
  try {
    files = walk(join(repoRoot, root));
  } catch {
    continue;
  }
  for (const file of files) {
    const relativePath = relative(repoRoot, file).replace(/\\/g, '/');
    if (relativePath === 'src/git-spawn-attribution.js') continue;
    const raw = readFileSync(file, 'utf8');
    const text = stripComments(raw);
    const bindings = moduleBindings(text);
    const defined = locallyDefinedNames(text);
    const lines = text.split('\n');
    let enclosing = null;
    lines.forEach((line, index) => {
      const definition = line.match(/^\s*(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\()/);
      if (definition) enclosing = definition[1] || definition[2];
      for (const match of line.matchAll(CALL_RE)) {
        const receiver = match[1] || null;
        const callee = match[2];
        // `x.includes('git')` and `x.has('git')` are not spawns. A site only
        // counts when the callee is a child_process entry point, a function this
        // file defines (a local chokepoint), or a name that reads like a spawn
        // helper — that last clause is what keeps `spawnImpl`/`runGit` visible
        // without also admitting every string test in the tree.
        if (!CHILD_PROCESS_API.includes(callee) && !defined.has(callee) && !/(?:git|spawn|exec)/i.test(callee)) continue;
        const api = receiver && CHILD_PROCESS_API.includes(callee) ? callee : callee;
        const binding = receiver ? bindings.get(receiver) : bindings.get(callee);
        let classification = 'unresolved';
        let where = 'no import, definition or injection found for this name';
        const central = classify({ file: relativePath, callee });
        if (central) {
          ({ classification, where } = central);
        } else if (!receiver && defined.has(callee)) {
          classification = 'helper';
          where = `local helper ${callee}() in this file`;
        } else if (binding && binding.specifier.includes(FACADE)) {
          classification = 'facade';
          where = 'src/instrumented-child-process.js (traces Git programs)';
        } else if (binding && NODE_CHILD_PROCESS.test(binding.specifier)) {
          classification = 'bypass';
          where = `${binding.specifier} — nothing traces this call`;
        } else if (binding && binding.namespace) {
          classification = 'bypass';
          where = `${binding.specifier} namespace — nothing traces this call`;
        } else if (new RegExp(`deps\\.${callee}\\b`).test(text) || new RegExp(`[{,]\\s*${callee}\\s*[,}]`).test(lines.slice(Math.max(0, index - 40), index).join('\n'))) {
          classification = 'injected';
          where = `injected dependency ${callee} — traceability decided by the caller`;
        } else if (receiver) {
          classification = 'bypass';
          where = `${receiver}.${callee} — receiver is not an imported child_process binding`;
        }
        sites.push({
          file: relativePath,
          line: index + 1,
          api,
          receiver,
          callee,
          boundTo: binding ? binding.specifier : null,
          classification,
          where,
          enclosing: enclosing || null,
        });
      }
    });
  }
}

sites.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file.localeCompare(right.file)));
const byClassification = {};
for (const site of sites) byClassification[site.classification] = (byClassification[site.classification] || 0) + 1;
const byFile = {};
for (const site of sites) byFile[site.file] = (byFile[site.file] || 0) + 1;

const report = {
  schema: 'orbit.git-spawn-scan/1',
  roots,
  generatedBy: 'scripts/git-spawn-attribution-scan.mjs',
  totals: { sites: sites.length, byClassification },
  topFilesBySites: Object.entries(byFile).sort((left, right) => right[1] - left[1]).slice(0, 20)
    .map(([file, count]) => ({ file, count })),
  sites,
};
if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ totals: report.totals, topFilesBySites: report.topFilesBySites }, null, 2)}\n`);
