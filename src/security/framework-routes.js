// Route authorization analysis for the frameworks named in
// FRAMEWORK_ROUTE_DISCLOSURE.  Express and Python decorators stay in
// route-analysis.js; this module owns files it can positively identify as one
// of the disclosed forms so the two analyzers never claim the same route.
//
// The contract everywhere below: a route is `present` only when a guard is
// proven to dominate the first data access, `missing` only when the absence is
// proven, and `unknown` in every other case.  An `unknown` route is a coverage
// gap; it is never a finding and never reported as clean.

import * as ts from 'typescript';

import { parseSemanticSource } from './semantic.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);
const ROUTE_EXPORT_NAME = /^(?:GET|POST|PUT|PATCH|DELETE)$/;
const HTTP_VERB = /^(?:get|post|put|patch|delete)$/;
// Framework helpers whose authorization meaning is fixed by the framework, so
// they need no local declaration to be trusted.  Everything else must arrive
// through the user-configured trustedGuards list.
const SESSION_CALL = /^(?:getServerSession|auth|currentUser)$/;
const SESSION_MEMBER_CALL = /(?:^|\.)auth\.getUser$/;
const DATA_RECEIVER = /^(?:db|database|prisma|sql|supabase|knex|pool|pg|mongo|mongoose|redis|drizzle|orm|repository|repo|store)$/i;
const DATA_METHOD = /^(?:find|findOne|findMany|findUnique|findFirst|create|createMany|update|updateMany|upsert|delete|deleteMany|destroy|insert|insertOne|save|query|aggregate)$/;
// Receivers that carry the inbound request or the outbound response.  Reading
// them is request parsing, not protected data access.
const REQUEST_RECEIVER = /^(?:request|req|res|reply|response|ctx|c|context|params|searchParams|headers|cookies|console|JSON|Object|Array|String|Number|Math|Date|Promise|NextResponse|Response|Error|URL|URLSearchParams)$/;
const DENY_CALL = /^(?:redirect|notFound|unauthorized|forbidden|permanentRedirect)$/;

export const FRAMEWORK_ROUTE_DISCLOSURE = Object.freeze([
  'Next.js App Router: app/**/route.(ts|js) exporting GET, POST, PUT, PATCH, DELETE.',
  'Next.js Pages Router: pages/api/** default-export handlers.',
  'Next.js Server Actions: exported functions in "use server" files, analyzed separately as mutating entry points without URL paths.',
  'Fastify: fastify.get/post/put/patch/delete and fastify.route({ method, url }).',
  'Hono: app.get/post/put/patch/delete and app.on(method, path).',
]);

function normalizePath(value) { return String(value || '').replaceAll('\\', '/'); }
function propertyName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return null;
}
function literalValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}
function unwrapAwait(node) {
  let current = node;
  while (current && (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current))) current = current.expression;
  return current;
}
function qualifiedName(node) {
  const parts = [];
  let current = node;
  while (current && ts.isPropertyAccessExpression(current)) { const name = propertyName(current.name); if (!name) return null; parts.unshift(name); current = current.expression; }
  if (!current || !ts.isIdentifier(current)) return null;
  parts.unshift(current.text);
  return parts.join('.');
}
function isExported(node) { return Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)); }
function startLineOf(sourceFile, node) { return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1; }
function bindingNames(name, into) {
  if (!name) return;
  if (ts.isIdentifier(name)) { into.add(name.text); return; }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) { if (ts.isBindingElement(element)) bindingNames(element.name, into); }
  }
}

/* ------------------------------------------------------------------ paths */

function normalizeSegment(segment) {
  if (!segment) return null;
  if (/^\(.+\)$/.test(segment)) return null;   // route group: no URL effect
  if (segment.startsWith('@')) return null;    // parallel route slot: no URL effect
  let match = segment.match(/^\[\[\.\.\.(.+)\]\]$/); if (match) return `:${match[1]}*`;
  match = segment.match(/^\[\.\.\.(.+)\]$/); if (match) return `:${match[1]}*`;
  match = segment.match(/^\[(.+)\]$/); if (match) return `:${match[1]}`;
  return segment;
}
function segmentsToPath(raw) {
  const pieces = String(raw || '').split('/').filter(Boolean).map(normalizeSegment).filter((piece) => piece !== null);
  return `/${pieces.join('/')}`.replace(/\/+$/, '') || '/';
}
export function appRouterPath(relativePath) {
  const match = normalizePath(relativePath).match(/(?:^|\/)app\/(?:(.*)\/)?route\.[cm]?[jt]sx?$/i);
  return match ? segmentsToPath(match[1] || '') : null;
}
export function pagesApiPath(relativePath) {
  const match = normalizePath(relativePath).match(/(?:^|\/)pages\/api\/(.*)\.[cm]?[jt]sx?$/i);
  if (!match) return null;
  const trimmed = match[1].replace(/\/index$/i, '').replace(/^index$/i, '');
  return segmentsToPath(`api/${trimmed}`);
}

/* ------------------------------------------------- Next.js middleware.ts */

// Convert one Next matcher into an anchored regular expression.  Parenthesised
// regex fragments (the documented negative-lookahead exclusion form) pass
// through verbatim; `:param` tokens become segment or multi-segment matches.
// Anything else returns null, which the caller reports as an unresolved
// matcher rather than as coverage.
function matcherToRegExp(pattern) {
  const source = String(pattern || '');
  if (!source.startsWith('/')) return null;
  let out = '';
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(') {
      let depth = 0; let end = index;
      for (; end < source.length; end += 1) {
        if (source[end] === '(') depth += 1;
        else if (source[end] === ')') { depth -= 1; if (!depth) break; }
      }
      if (depth) return null;
      out += source.slice(index, end + 1);
      index = end;
      continue;
    }
    if (character === ':') {
      const name = source.slice(index + 1).match(/^[A-Za-z_]\w*/);
      if (!name) return null;
      index += name[0].length;
      const modifier = source[index + 1];
      if (modifier === '*') { out += '.*'; index += 1; }
      else if (modifier === '+') { out += '.+'; index += 1; }
      else if (modifier === '?') { out += '[^/]*'; index += 1; }
      else out += '[^/]+';
      continue;
    }
    if (character === '*' || character === '{' || character === '}' || character === '[' || character === ']' || character === '+' || character === '?') return null;
    out += /[.\\^$|]/.test(character) ? `\\${character}` : character;
  }
  try { return new RegExp(`^${out}$`); } catch { return null; }
}
function middlewareGuardPresent(sourceFile, context) {
  let guarded = false; let token = false;
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      if (actionGuardCall(node, context) || sessionCall(node)) { guarded = true; token = true; }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { guarded, token };
}
export function parseMiddlewareSource({ relativePath = '', text = '', trustedGuards = [] } = {}) {
  const path = normalizePath(relativePath);
  const parsed = parseSemanticSource({ relativePath: path, text });
  if (!parsed.sourceFile || parsed.diagnostics.length) {
    return { path, guarded: false, unresolved: true, reason: 'Middleware source parse diagnostics prevented matcher analysis.' };
  }
  const context = { trusted: new Set((trustedGuards || []).map(String)), used: new Map() };
  const guard = middlewareGuardPresent(parsed.sourceFile, context);
  let config = null; let matcherFound = false; let unresolved = false;
  const patterns = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && propertyName(node.name) === 'config' && node.initializer && ts.isObjectLiteralExpression(node.initializer)) config = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  if (config) {
    const property = config.properties.find((item) => ts.isPropertyAssignment(item) && propertyName(item.name) === 'matcher');
    if (property && ts.isPropertyAssignment(property)) {
      matcherFound = true;
      const values = ts.isArrayLiteralExpression(property.initializer) ? property.initializer.elements : [property.initializer];
      for (const element of values) {
        if (ts.isObjectLiteralExpression(element)) {
          const hasCondition = element.properties.some((item) => ['has', 'missing'].includes(propertyName(item.name) || ''));
          const sourceProperty = element.properties.find((item) => ts.isPropertyAssignment(item) && propertyName(item.name) === 'source');
          const literal = sourceProperty && ts.isPropertyAssignment(sourceProperty) ? literalValue(sourceProperty.initializer) : null;
          if (hasCondition || !literal) { unresolved = true; continue; }
          patterns.push(literal);
          continue;
        }
        const literal = literalValue(element);
        if (literal === null) { unresolved = true; continue; }
        patterns.push(literal);
      }
    }
  }
  const expressions = [];
  for (const pattern of patterns) {
    const expression = matcherToRegExp(pattern);
    if (!expression) { unresolved = true; continue; }
    expressions.push({ pattern, expression });
  }
  return {
    path,
    guarded: guard.guarded,
    guardToken: guard.token,
    matcherDeclared: matcherFound,
    matchers: expressions,
    unresolved,
    ...(unresolved ? { reason: `Middleware matcher in ${path} could not be resolved to a concrete path set.` } : {}),
  };
}
// 'covered' | 'not-covered' | 'unresolved'
export function middlewareCoverage(middleware, urlPath) {
  if (!middleware) return 'not-covered';
  if (middleware.unresolved) return 'unresolved';
  if (!middleware.matcherDeclared) return 'covered';   // Next runs middleware on every request when no matcher is declared
  if (!middleware.matchers.length) return 'unresolved';
  return middleware.matchers.some((item) => item.expression.test(urlPath)) ? 'covered' : 'not-covered';
}

/* ------------------------------------------------------- guard detection */

function sessionCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const qualified = qualifiedName(node.expression);
  if (!qualified) return false;
  if (SESSION_CALL.test(qualified)) return true;
  return SESSION_MEMBER_CALL.test(qualified);
}
function actionGuardCall(node, context) {
  if (!ts.isCallExpression(node)) return false;
  const qualified = qualifiedName(node.expression);
  if (qualified) {
    const bare = qualified.split('.').at(-1);
    if (context.trusted.has(qualified)) { context.used.set(qualified, (context.used.get(qualified) || 0) + 1); return qualified; }
    if (context.trusted.has(bare)) { context.used.set(bare, (context.used.get(bare) || 0) + 1); return bare; }
  }
  // auth().protect() is the one framework helper that both reads and denies.
  if (ts.isPropertyAccessExpression(node.expression) && propertyName(node.expression.name) === 'protect') {
    const target = unwrapAwait(node.expression.expression);
    if (target && ts.isCallExpression(target) && qualifiedName(target.expression) === 'auth') return 'auth().protect';
  }
  return false;
}
function dataAccessCall(node, { awaited = false } = {}) {
  if (!ts.isCallExpression(node)) return false;
  const qualified = qualifiedName(node.expression);
  if (!qualified) return awaited ? 'ambiguous' : false;
  const parts = qualified.split('.');
  if (REQUEST_RECEIVER.test(parts[0])) return false;
  if (parts.length > 1 && DATA_RECEIVER.test(parts[0])) return 'data';
  if (parts.length > 1 && DATA_METHOD.test(parts.at(-1))) return 'data';
  if (qualified === 'fetch') return 'data';
  return awaited ? 'ambiguous' : false;
}
function scanStatement(statement, context) {
  const flags = { guardToken: false, data: false, ambiguous: false, nested: false };
  const visit = (node, inNested, awaited) => {
    if (!node) return;
    const nestedHere = inNested || (node !== statement && ts.isFunctionLike(node));
    if (ts.isCallExpression(node)) {
      if (actionGuardCall(node, context) || sessionCall(node)) { flags.guardToken = true; if (nestedHere) flags.nested = true; }
      else {
        const access = dataAccessCall(node, { awaited });
        if (access === 'data') { if (nestedHere) flags.nested = true; else flags.data = true; }
        else if (access === 'ambiguous') flags.ambiguous = true;
      }
    }
    ts.forEachChild(node, (child) => visit(child, nestedHere, ts.isAwaitExpression(node) || (awaited && ts.isParenthesizedExpression(node))));
  };
  visit(statement, false, false);
  return flags;
}
function statementDenies(statement) {
  if (!statement) return false;
  if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement)) return true;
  if (ts.isExpressionStatement(statement)) {
    const expression = unwrapAwait(statement.expression);
    return Boolean(expression && ts.isCallExpression(expression) && DENY_CALL.test(qualifiedName(expression.expression)?.split('.').at(-1) || ''));
  }
  if (ts.isBlock(statement)) return statement.statements.length > 0 && statement.statements.every((item) => statementDenies(item) || ts.isExpressionStatement(item));
  return false;
}
function referencesSession(expression, sessions) {
  let found = false;
  const visit = (node) => {
    if (ts.isIdentifier(node) && sessions.has(node.text)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
}
function denialCheck(statement, sessions) {
  if (!ts.isIfStatement(statement) || !sessions.size) return false;
  let expression = statement.expression;
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  const negated = ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken
    ? expression.operand
    : (ts.isBinaryExpression(expression) && [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken].includes(expression.operatorToken.kind) ? expression.left : null);
  if (!negated) return false;
  if (!referencesSession(negated, sessions)) return false;
  return statementDenies(statement.thenStatement);
}

/**
 * Linear, control-flow ordered proof over one handler body.  The scan returns
 * as soon as it reaches a statement it cannot order, so a guard buried in a
 * branch produces `unknown` rather than a claim in either direction.
 */
export function analyzeHandlerBody(handler, context) {
  const body = handler?.body;
  if (!body || !ts.isBlock(body)) return { status: 'unknown', reason: 'Handler body is not a bounded block, so authorization ordering could not be established.' };
  const sessions = new Set();
  let anyToken = false;
  for (const statement of body.statements) {
    if (ts.isExpressionStatement(statement)) {
      const expression = unwrapAwait(statement.expression);
      if (expression && ts.isCallExpression(expression)) {
        const guard = actionGuardCall(expression, context);
        if (guard) return { status: 'present', reason: 'A recognized authorization guard runs before the first data access in this handler.', guard };
        if (sessionCall(expression)) { anyToken = true; continue; }
      }
    }
    if (ts.isVariableStatement(statement)) {
      let sessionRead = false; let guard = false;
      for (const declaration of statement.declarationList.declarations) {
        const initializer = unwrapAwait(declaration.initializer);
        if (!initializer || !ts.isCallExpression(initializer)) continue;
        const action = actionGuardCall(initializer, context);
        if (action) { guard = action; continue; }
        if (sessionCall(initializer)) { sessionRead = true; bindingNames(declaration.name, sessions); }
      }
      if (guard) return { status: 'present', reason: 'A recognized authorization guard runs before the first data access in this handler.', guard };
      if (sessionRead) { anyToken = true; continue; }
    }
    if (denialCheck(statement, sessions)) return { status: 'present', reason: 'A session read is followed by a denying check before the first data access in this handler.' };
    const flags = scanStatement(statement, context);
    anyToken ||= flags.guardToken;
    if (flags.nested || flags.ambiguous || (flags.guardToken && !ts.isExpressionStatement(statement))) {
      return { status: 'unknown', reason: 'A statement before the first proven guard could not be ordered against data access.' };
    }
    if (flags.data) return { status: 'missing', reason: 'Data is read or written before any recognized authorization guard in this handler.' };
    if (flags.guardToken) return { status: 'unknown', reason: 'A recognized authorization helper appears without a provable denying outcome.' };
  }
  return anyToken
    ? { status: 'unknown', reason: 'An authorization helper appears in this handler without a provable denying outcome.' }
    : { status: 'missing', reason: 'No recognized authorization guard appears in this handler.' };
}

/* ------------------------------------------------ framework declarations */

function fileUsesServerDirective(sourceFile) {
  for (const statement of sourceFile.statements) {
    if (!ts.isExpressionStatement(statement)) break;
    const literal = literalValue(statement.expression);
    if (literal === null) break;
    if (literal === 'use server') return true;
  }
  return false;
}
function detectInstances(sourceFile) {
  const hono = new Set(); const fastify = new Set();
  let honoImported = false; let fastifyImported = false;
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const moduleName = literalValue(node.moduleSpecifier);
      if (moduleName === 'hono' || String(moduleName || '').startsWith('hono/')) honoImported = true;
      if (moduleName === 'fastify') fastifyImported = true;
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const name = propertyName(node.name);
      const initializer = unwrapAwait(node.initializer);
      if (name && initializer && ts.isNewExpression(initializer) && qualifiedName(initializer.expression) === 'Hono') hono.add(name);
      if (name && initializer && ts.isCallExpression(initializer)) {
        const callee = qualifiedName(initializer.expression);
        if (callee && /^(?:Fastify|fastify)$/.test(callee)) fastify.add(name);
        if (callee === 'require' && literalValue(initializer.arguments[0]) === 'fastify') fastifyImported = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (honoImported && !hono.size) hono.add('app');
  if (fastifyImported && !fastify.size) fastify.add('fastify');
  return { hono, fastify, honoImported, fastifyImported };
}
function lastFunctionArgument(args) {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const argument = args[index];
    if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) return { handler: argument, before: args.slice(0, index) };
  }
  return { handler: null, before: args.slice(0, -1) };
}
function collectInstanceRoutes(sourceFile, instances, framework, entries, unrecognized) {
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = propertyName(node.expression.expression);
      const member = propertyName(node.expression.name);
      if (receiver && instances.has(receiver)) {
        if (member && HTTP_VERB.test(member)) {
          const route = literalValue(node.arguments[0]);
          if (route === null) unrecognized.push(`${framework} ${member.toUpperCase()} registration with a non-literal path at line ${startLineOf(sourceFile, node)}`);
          else {
            const { handler, before } = lastFunctionArgument(node.arguments.slice(1));
            entries.push({ framework, kind: 'route', method: member.toUpperCase(), route, handler, guardArgs: before, startLine: startLineOf(sourceFile, node) });
          }
        } else if (framework === 'fastify' && member === 'route') {
          const options = node.arguments[0];
          if (!options || !ts.isObjectLiteralExpression(options)) unrecognized.push(`fastify.route with non-literal options at line ${startLineOf(sourceFile, node)}`);
          else {
            const read = (key) => { const item = options.properties.find((property) => ts.isPropertyAssignment(property) && propertyName(property.name) === key); return item && ts.isPropertyAssignment(item) ? item.initializer : null; };
            const url = literalValue(read('url'));
            const methodNode = read('method');
            const methods = methodNode && ts.isArrayLiteralExpression(methodNode) ? methodNode.elements.map(literalValue) : [literalValue(methodNode)];
            const handlerNode = read('handler');
            const handler = handlerNode && (ts.isArrowFunction(handlerNode) || ts.isFunctionExpression(handlerNode)) ? handlerNode : null;
            const preHandler = read('preHandler');
            const guardArgs = preHandler ? (ts.isArrayLiteralExpression(preHandler) ? [...preHandler.elements] : [preHandler]) : [];
            if (url === null || methods.some((method) => method === null)) unrecognized.push(`fastify.route without a literal method and url at line ${startLineOf(sourceFile, node)}`);
            else for (const method of methods) entries.push({ framework, kind: 'route', method: String(method).toUpperCase(), route: url, handler, guardArgs, startLine: startLineOf(sourceFile, node) });
          }
        } else if (framework === 'hono' && member === 'on') {
          const methodNode = node.arguments[0];
          const methods = methodNode && ts.isArrayLiteralExpression(methodNode) ? methodNode.elements.map(literalValue) : [literalValue(methodNode)];
          const route = literalValue(node.arguments[1]);
          if (route === null || methods.some((method) => method === null)) unrecognized.push(`app.on with a non-literal method or path at line ${startLineOf(sourceFile, node)}`);
          else {
            const { handler, before } = lastFunctionArgument(node.arguments.slice(2));
            for (const method of methods) entries.push({ framework, kind: 'route', method: String(method).toUpperCase(), route, handler, guardArgs: before, startLine: startLineOf(sourceFile, node) });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}
function exportedFunctions(sourceFile) {
  const found = [];
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && isExported(statement)) found.push({ name: statement.name.text, node: statement, statement });
    if (ts.isVariableStatement(statement) && isExported(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = propertyName(declaration.name);
        const initializer = declaration.initializer;
        if (name && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) found.push({ name, node: initializer, statement });
      }
    }
  }
  return found;
}
function defaultExportHandler(sourceFile) {
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return { node: statement, statement, name: statement.name?.text || 'default' };
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = statement.expression;
      if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return { node: expression, statement, name: 'default' };
      if (ts.isIdentifier(expression)) {
        const declared = sourceFile.statements.flatMap((item) => ts.isVariableStatement(item) ? item.declarationList.declarations : []).find((declaration) => propertyName(declaration.name) === expression.text);
        const initializer = declared?.initializer;
        if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) return { node: initializer, statement, name: expression.text };
        const declaredFunction = sourceFile.statements.find((item) => ts.isFunctionDeclaration(item) && item.name?.text === expression.text);
        if (declaredFunction) return { node: declaredFunction, statement, name: expression.text };
        return { node: null, statement, name: expression.text };
      }
    }
  }
  return null;
}

/**
 * Identify which disclosed framework, if any, owns this file.  Returns null
 * when the file is not one of the disclosed forms, which leaves it to the
 * Express/Python analyzer.
 */
export function frameworkFileKind(relativePath, sourceFile) {
  const appRoute = appRouterPath(relativePath);
  if (appRoute !== null) return { framework: 'next-app-router', route: appRoute };
  const pagesRoute = pagesApiPath(relativePath);
  if (pagesRoute !== null) return { framework: 'next-pages-router', route: pagesRoute };
  if (sourceFile && fileUsesServerDirective(sourceFile)) return { framework: 'next-server-action', route: null };
  if (sourceFile) {
    const instances = detectInstances(sourceFile);
    if (instances.hono.size) return { framework: 'hono', route: null, instances: instances.hono };
    if (instances.fastify.size) return { framework: 'fastify', route: null, instances: instances.fastify };
  }
  return null;
}

/* --------------------------------------------------------------- analysis */

function containerFor(entry) {
  if (entry.kind === 'server-action') return `action:${entry.name}`;
  return `route:${entry.method} ${entry.route}`;
}
function entryIsMutating(entry) { return entry.kind === 'server-action' || MUTATING_METHODS.has(entry.method); }

function guardArgumentStatus(entry, context) {
  for (const argument of entry.guardArgs || []) {
    if (!argument) continue;
    if (ts.isCallExpression(argument)) {
      const guard = actionGuardCall(argument, context);
      if (guard) return { status: 'present', reason: 'A recognized authorization guard runs before this handler.', guard };
    }
    const qualified = qualifiedName(argument);
    const bare = qualified ? qualified.split('.').at(-1) : null;
    if (qualified && (context.trusted.has(qualified) || context.trusted.has(bare))) {
      const name = context.trusted.has(qualified) ? qualified : bare;
      context.used.set(name, (context.used.get(name) || 0) + 1);
      return { status: 'present', reason: 'A configured trusted guard runs before this handler.', guard: name };
    }
    if (ts.isIdentifier(argument) || ts.isPropertyAccessExpression(argument) || ts.isCallExpression(argument)) {
      return { status: 'unknown', reason: 'A handler-level middleware argument could not be classified for authorization.' };
    }
  }
  return null;
}

export function analyzeFrameworkSource({ relativePath = '', text = '', middleware = null, trustedGuards = [] } = {}) {
  const path = normalizePath(relativePath);
  const parsed = parseSemanticSource({ relativePath: path, text });
  if (!parsed.sourceFile) return null;
  const detected = frameworkFileKind(path, parsed.diagnostics.length ? null : parsed.sourceFile);
  if (!detected && parsed.diagnostics.length) return null;
  if (!detected) return null;
  if (parsed.diagnostics.length) {
    return { framework: detected.framework, entries: [], unrecognized: [], gaps: ['Source parse diagnostics prevented complete route authorization analysis.'], trustedGuardUse: new Map() };
  }
  const context = { trusted: new Set((trustedGuards || []).map(String)), used: new Map() };
  const sourceFile = parsed.sourceFile;
  const entries = []; const unrecognized = []; const gaps = [];

  if (detected.framework === 'next-app-router') {
    for (const exported of exportedFunctions(sourceFile)) {
      if (!ROUTE_EXPORT_NAME.test(exported.name)) continue;
      entries.push({ framework: detected.framework, kind: 'route', method: exported.name, route: detected.route, handler: exported.node, guardArgs: [], startLine: startLineOf(sourceFile, exported.statement) });
    }
    if (!entries.length) unrecognized.push(`${path} is an App Router route file with no recognized GET/POST/PUT/PATCH/DELETE export`);
  } else if (detected.framework === 'next-pages-router') {
    const handler = defaultExportHandler(sourceFile);
    if (!handler) unrecognized.push(`${path} is a Pages Router API file with no recognized default export handler`);
    else entries.push({ framework: detected.framework, kind: 'route', method: 'ALL', route: detected.route, handler: handler.node, guardArgs: [], startLine: startLineOf(sourceFile, handler.statement) });
  } else if (detected.framework === 'next-server-action') {
    for (const exported of exportedFunctions(sourceFile)) {
      entries.push({ framework: detected.framework, kind: 'server-action', method: 'ACTION', route: null, name: exported.name, handler: exported.node, guardArgs: [], startLine: startLineOf(sourceFile, exported.statement) });
    }
    if (!entries.length) unrecognized.push(`${path} declares "use server" with no recognized exported action`);
  } else {
    collectInstanceRoutes(sourceFile, detected.instances, detected.framework, entries, unrecognized);
    if (!entries.length && !unrecognized.length) unrecognized.push(`${path} constructs a ${detected.framework} instance with no recognized route registration`);
  }

  const usesUrlMiddleware = ['next-app-router', 'next-pages-router'].includes(detected.framework);
  for (const entry of entries) {
    entry.container = containerFor(entry);
    entry.mutating = entryIsMutating(entry);
    const fromArguments = guardArgumentStatus(entry, context);
    let middlewareGap = null;
    if (usesUrlMiddleware && middleware) {
      const coverage = middlewareCoverage(middleware, entry.route);
      if (coverage === 'unresolved') middlewareGap = middleware.reason || 'A middleware matcher could not be resolved, so route coverage was not proven.';
      else if (coverage === 'covered' && middleware.guarded) {
        entry.status = 'present';
        entry.evidence = `A guarded Next.js middleware matcher covers ${entry.route}.`;
        continue;
      } else if (coverage === 'covered' && middleware.guardToken) middlewareGap = 'Middleware covers this path but its authorization outcome could not be classified.';
    }
    if (fromArguments?.status === 'present') { entry.status = 'present'; entry.evidence = fromArguments.reason; if (fromArguments.guard) entry.trustedGuard = fromArguments.guard; continue; }
    const body = entry.handler ? analyzeHandlerBody(entry.handler, context) : { status: 'unknown', reason: 'The handler implementation was not resolvable in this file.' };
    if (body.status === 'present') {
      entry.status = 'present'; entry.evidence = body.reason;
      if (body.guard && context.trusted.has(body.guard)) entry.trustedGuard = body.guard;
      continue;
    }
    if (middlewareGap || fromArguments?.status === 'unknown') { entry.status = 'unknown'; entry.evidence = middlewareGap || fromArguments.reason; gaps.push(entry.evidence); continue; }
    entry.status = body.status;
    entry.evidence = body.reason;
    if (body.status === 'unknown') gaps.push(body.reason);
  }
  return { framework: detected.framework, entries, unrecognized, gaps, trustedGuardUse: context.used };
}

export function frameworkRouteDisclosure() {
  return {
    frameworks: [...FRAMEWORK_ROUTE_DISCLOSURE],
    unrecognizedPolicy: 'Route declaration forms outside this list are recorded as unrecognized in coverage and are never assumed to be authorized.',
    claimPolicy: 'Orbit reports that an authorization guard was not recognized. It never reports that a route is unauthenticated.',
  };
}
