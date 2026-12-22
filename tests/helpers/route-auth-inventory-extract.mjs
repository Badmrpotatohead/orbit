// Static route-auth-inventory extractor (Prompt #6065, Cleanup S1.6, safety-net series 6 of 6).
//
// Walks src/server.js and src/routes/*.js with a real parser (acorn) and
// records every `app.<method>(path, ...middleware, handler)` registration:
// its HTTP method, its path, and the names of every middleware argument
// between the path and the terminal handler function (the "guard chain").
//
// Why a real parser instead of line/regex scanning: the guard chain can
// contain nested calls (`express.json()`), and the terminal handler is
// itself a multi-line function whose body can contain top-level commas
// (`const x = 1, y = 2;`) that would misleadingly look like new call
// arguments to a naive paren-depth regex. A real AST sidesteps all of that:
// `node.arguments` already gives the exact argument list regardless of what
// text is inside the handler body.
//
// Scope / what this deliberately does NOT cover (call these out rather than
// silently missing them, per the prompt's failure condition):
//   - Only literal `app.<method>(...)` call sites are extracted. This repo's
//     route modules are verified (see below) to register every route via a
//     `mount*Routes({ app, ... })`-style factory that calls `app.get/post/
//     put/patch/delete(...)` directly on the shared Express instance — there
//     is no `express.Router()` sub-router indirection anywhere in
//     src/server.js or src/routes/*.js as of this snapshot. If that ever
//     changes (a route file starts using `router.get(...)` and mounting via
//     `app.use('/prefix', router)`), this extractor will silently miss those
//     routes — grep for `express.Router()` across src/ if this test's route
//     count ever looks suspiciously low after a refactor.
//   - A path argument that isn't a plain string literal (e.g. built from a
//     variable or a template literal with interpolation) is recorded as
//     `<dynamic:...source...>` instead of silently dropped or guessed at.
//     None exist in this repo as of this snapshot (see the dedicated test).
//   - `app.use(...)` and `app.all(...)` registrations are out of scope — the
//     prompt asks for get/post/patch/delete/put only.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as acorn from 'acorn';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

// Generic recursive AST walker — acorn nodes are plain objects; any own
// property whose value is itself a node (has a string `type`) or an array
// of nodes gets recursed into. No acorn-walk dependency required.
function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && typeof item.type === 'string') walk(item, visit);
      }
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      walk(value, visit);
    }
  }
}

function describeArg(arg, src) {
  switch (arg.type) {
    case 'Identifier':
      return arg.name;
    case 'CallExpression':
    case 'MemberExpression':
      return src.slice(arg.start, arg.end).replace(/\s+/g, ' ');
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return '<inline-fn>';
    default:
      return src.slice(arg.start, arg.end).replace(/\s+/g, ' ');
  }
}

// Returns an array of static path strings for a path argument, or null if
// the path can't be statically resolved (see describePath's fallback below,
// which the caller uses to record it as `<dynamic:...>` instead).
function resolveStaticPaths(arg) {
  if (arg.type === 'Literal' && typeof arg.value === 'string') return [arg.value];
  if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0) {
    return [arg.quasis.map((q) => q.value.cooked).join('')];
  }
  // Express accepts an array of path strings registering the same handler
  // chain on all of them (e.g. app.post(['/a', '/b'], ...)) — fully static
  // when every element is itself a plain string literal.
  if (arg.type === 'ArrayExpression' && arg.elements.every((el) => el && el.type === 'Literal' && typeof el.value === 'string')) {
    return arg.elements.map((el) => el.value);
  }
  return null;
}

function describePath(arg, src) {
  const resolved = resolveStaticPaths(arg);
  if (resolved && resolved.length === 1) return resolved[0];
  return `<dynamic:${src.slice(arg.start, arg.end).replace(/\s+/g, ' ')}>`;
}

// Extracts every app.<method>(...) registration from one file's source.
// Returns an array of { method, path, guards, isDynamicPath, loc }.
export function extractRoutesFromSource(src, relFile) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const routes = [];

  walk(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (
      callee.type !== 'MemberExpression' ||
      callee.object.type !== 'Identifier' ||
      callee.object.name !== 'app' ||
      callee.computed ||
      callee.property.type !== 'Identifier' ||
      !HTTP_METHODS.has(callee.property.name)
    ) {
      return;
    }
    const method = callee.property.name;
    const args = node.arguments;
    if (args.length === 0) return; // malformed / not a real route registration
    const pathArg = args[0];
    // Everything between the path and the terminal handler function is a guard.
    // If there's only a path + handler (2 args), the guard chain is empty.
    const middlewareArgs = args.length > 2 ? args.slice(1, -1) : [];
    const guards = middlewareArgs.map((a) => describeArg(a, src));
    const resolvedPaths = resolveStaticPaths(pathArg);
    const paths = resolvedPaths ?? [describePath(pathArg, src)];
    const isDynamicPath = resolvedPaths === null;
    for (const path of paths) {
      routes.push({
        method: method.toUpperCase(),
        path,
        isDynamicPath,
        guards,
        file: relFile,
        line: node.loc.start.line,
      });
    }
  });

  return routes;
}

// Path prefixes served by `app.use('<prefix>', express.static(...))`. Kept
// apart from extractRouteAuthInventory so the #6065 snapshot stays scoped to
// app.<method> routes; consumers that ask "does a request for this path reach
// a handler?" (the dashboard asset gates) need both. Only a literal prefix
// with a direct express.static(...) second argument counts.
export function extractStaticMountPrefixesFromSource(src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });
  const prefixes = [];
  walk(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const { callee, arguments: args } = node;
    if (
      callee.type !== 'MemberExpression' || callee.computed ||
      callee.object.type !== 'Identifier' || callee.object.name !== 'app' ||
      callee.property.type !== 'Identifier' || callee.property.name !== 'use' ||
      args.length < 2
    ) {
      return;
    }
    const served = args[1];
    const isExpressStatic = served.type === 'CallExpression'
      && served.callee.type === 'MemberExpression'
      && !served.callee.computed
      && served.callee.object.type === 'Identifier' && served.callee.object.name === 'express'
      && served.callee.property.type === 'Identifier' && served.callee.property.name === 'static';
    if (!isExpressStatic) return;
    // A root mount ('/') is skipped: crediting it would make every path look
    // routed and turn the asset gates into no-ops.
    for (const prefix of resolveStaticPaths(args[0]) ?? []) {
      const trimmed = prefix.replace(/\/+$/, '');
      if (trimmed.startsWith('/')) prefixes.push(trimmed);
    }
  });
  return prefixes;
}

export function extractStaticMountPrefixes(root) {
  const prefixes = new Set();
  for (const abs of listRouteSourceFiles(root)) {
    for (const prefix of extractStaticMountPrefixesFromSource(readFileSync(abs, 'utf8'))) prefixes.add(prefix);
  }
  return [...prefixes].sort();
}

export function listRouteSourceFiles(root) {
  const files = [join(root, 'src', 'server.js')];
  const routesDir = join(root, 'src', 'routes');
  for (const name of readdirSync(routesDir)) {
    if (!name.endsWith('.js') || name.endsWith('.test.js')) continue;
    files.push(join(routesDir, name));
  }
  return files;
}

// Extracts and returns the full sorted inventory across every route source
// file: an array of { method, path, guards, file, line }, sorted for a
// stable diff (by path, then method, then file).
export function extractRouteAuthInventory(root) {
  const inventory = [];
  for (const abs of listRouteSourceFiles(root)) {
    const rel = relative(root, abs).replace(/\\/g, '/');
    const src = readFileSync(abs, 'utf8');
    inventory.push(...extractRoutesFromSource(src, rel));
  }
  inventory.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.method !== b.method) return a.method < b.method ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });
  // Drop `line` from the snapshot payload itself (kept on the in-memory
  // object for diagnostics/regen output) — line numbers drift on unrelated
  // edits and would make the snapshot noisy without adding review value.
  return inventory.map(({ line, ...rest }) => rest);
}
