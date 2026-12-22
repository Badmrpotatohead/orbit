import { createHash } from 'node:crypto';

import * as ts from 'typescript';

import { analyzeFrameworkSource, FRAMEWORK_ROUTE_DISCLOSURE, frameworkRouteDisclosure, parseMiddlewareSource } from './framework-routes.js';
import { extractSemanticContainers, parseSemanticSource } from './semantic.js';

const ACTION_GUARD = /^(?:auth|authenticate|authorize|authorization|requireAuth|requireUser|verifyToken|validateSession|withAuth|protect|ensureAuthenticated|login_required)$/i;
const PREDICATE_GUARD = /^(?:authenticated|isAuthenticated|checkPermission)$/i;
const SENSITIVE_ROUTE = /(?:^|[/_.-])(?:admin|account|accounts|billing|credentials?|internal|private|payments?|projects?|settings|team|teams|users?|user-data)(?:$|[/_.:-])/i;
const MAX_ROUTES = 200;

function hash(parts) { return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32); }
function normalizePath(value) { return String(value || '').replaceAll('\\', '/'); }
function qualifiedContainer(relativePath, container) { return `${normalizePath(relativePath)}::${container}`; }
function propertyName(node) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return null;
}
function literalRouteValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}
function routeMethod(node) {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const object = propertyName(node.expression.expression); const method = propertyName(node.expression.name)?.toUpperCase();
  if (!['app', 'router'].includes(object) || !/^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ALL)$/.test(method || '')) return null;
  return method;
}
function walkAst(node, visitor, { skipNestedFunctions = false, root = true } = {}) {
  if (!node) return false;
  if (!root && skipNestedFunctions && (ts.isFunctionLike(node) || ts.isArrowFunction(node))) return false;
  if (visitor(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => { if (!found) found = walkAst(child, visitor, { skipNestedFunctions, root: false }); });
  return found;
}
function guardKind(node, { locallyDeclaredGuards = new Set(), importedBindings = new Set(), trustedGuards = new Set(), trustedGuardsSeen = null } = {}) {
  if (ts.isCallExpression(node)) return guardKind(node.expression, { locallyDeclaredGuards, importedBindings, trustedGuards, trustedGuardsSeen });
  const isProperty = ts.isPropertyAccessExpression(node);
  const name = isProperty ? propertyName(node.name) : propertyName(node);
  const qualified = isProperty ? `${propertyName(node.expression)}.${name}` : name;
  if (trustedGuards.has(name) || trustedGuards.has(qualified)) { trustedGuardsSeen?.add(trustedGuards.has(qualified) ? qualified : name); return PREDICATE_GUARD.test(name || '') ? 'predicate' : 'action'; }
  // A property access has no locally grounded implementation in this
  // file.  In particular, `auth.requireAuth` could be an arbitrary object
  // property whose name happens to resemble a guard.
  if (isProperty) return null;
  if (ts.isIdentifier(node) && (locallyDeclaredGuards.has(name) || importedBindings.has(name))) return null;
  if (ACTION_GUARD.test(name || '')) return 'action';
  if (PREDICATE_GUARD.test(name || '')) return 'predicate';
  return null;
}
function routeReceiver(node) { return propertyName(node.expression?.expression); }
function lexicalContext(sourceFile, node) {
  let current = node.parent; let conditional = false;
  while (current && !ts.isSourceFile(current)) {
    if (ts.isIfStatement(current) || ts.isSwitchStatement(current) || ts.isForStatement(current) || ts.isForInStatement(current) || ts.isForOfStatement(current) || ts.isWhileStatement(current) || ts.isDoStatement(current) || ts.isConditionalExpression(current) || ts.isTryStatement(current) || ts.isCatchClause(current)) conditional = true;
    if (ts.isBlock(current)) return { blockId: current.getStart(sourceFile), conditional };
    current = current.parent;
  }
  return { blockId: 0, conditional };
}
function mountApplies(mount, route) {
  if (!mount || mount === '/') return true;
  const normalized = mount.endsWith('/') ? mount.slice(0, -1) : mount;
  return route === normalized || route.startsWith(`${normalized}/`);
}
function statementDenies(statement) {
  if (!statement) return false;
  if (ts.isThrowStatement(statement)) return true;
  if (ts.isReturnStatement(statement)) {
    const expression = statement.expression;
    if (!expression) return false;
    let denies = false;
    walkAst(expression, (node) => {
      if (ts.isNumericLiteral(node) && ['401', '403'].includes(node.text)) denies = true;
      if (ts.isPropertyAccessExpression(node) && /^(?:unauthorized|forbidden)$/.test(propertyName(node.name) || '')) denies = true;
      return false;
    });
    return denies;
  }
  return ts.isBlock(statement) && statement.statements.length === 1 && statementDenies(statement.statements[0]);
}
function predicateGuardDenied(statement, guardContext) {
  if (!statement || !ts.isBlock(statement)) return false;
  const first = statement.statements[0];
  if (first && ts.isIfStatement(first)) {
    let predicate = false;
    let expression = first.expression;
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
    if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken && ts.isCallExpression(expression.operand)) predicate = guardKind(expression.operand, guardContext) === 'predicate';
    return predicate && statementDenies(first.thenStatement);
  }
  return false;
}
function handlerHasGuard(handler, guardContext) {
  if (!handler) return { action: false, predicateDenied: false };
  let action = false;
  let actionSeen = false; let predicateSeen = false;
  const body = handler.body;
  // A guard call nested in an if/loop/try or callback is not known to
  // dominate the route. Only the first direct expression statement is a
  // bounded positive observation; conditional predicates need an explicit
  // denying branch below. A returned/awaited/helper-wrapped call stays
  // unknown because its authorization effect is not established here.
  if (body && ts.isBlock(body)) {
    const firstStatement = body.statements[0];
    const isAsync = Boolean(handler.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword));
    if (ts.isExpressionStatement(firstStatement)) {
      const expression = firstStatement.expression;
      if (ts.isAwaitExpression(expression) && ts.isCallExpression(expression.expression) && guardKind(expression.expression, guardContext) === 'action') action = true;
      if (!isAsync && ts.isCallExpression(expression) && guardKind(expression, guardContext) === 'action') action = true;
    }
  }
  // Expression-bodied handlers are intentionally left unknown: returning a
  // helper's value does not establish that the helper denies unauthorized
  // callers before protected work occurs.
  const predicateDenied = predicateGuardDenied(body, guardContext);
  walkAst(handler, (node) => {
    if (ts.isCallExpression(node)) {
      const kind = guardKind(node, guardContext); actionSeen ||= kind === 'action'; predicateSeen ||= kind === 'predicate';
    }
    return false;
  }, { skipNestedFunctions: true });
  return { action, predicateDenied, uncertain: (actionSeen && !action) || (predicateSeen && !predicateDenied) };
}
function parseJavaScriptRoutes(sourceFile, trustedGuards = new Set(), trustedGuardsSeen = new Set()) {
  const routes = []; const globals = []; const locallyDeclaredGuards = new Set(); const importedBindings = new Set();
  walkAst(sourceFile, (node) => {
    if (ts.isImportDeclaration(node) && node.importClause) {
      if (node.importClause.name) importedBindings.add(node.importClause.name.text);
      const named = node.importClause.namedBindings;
      if (named && ts.isNamespaceImport(named)) importedBindings.add(named.name.text);
      if (named && ts.isNamedImports(named)) for (const element of named.elements) importedBindings.add(element.name.text);
    }
    return false;
  });
  walkAst(sourceFile, (node) => {
    let name = null;
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) name = propertyName(node.name);
    else if (ts.isVariableDeclaration(node)) name = propertyName(node.name);
    else if (ts.isParameter(node)) name = propertyName(node.name);
    if (name && (ACTION_GUARD.test(name) || PREDICATE_GUARD.test(name))) locallyDeclaredGuards.add(name);
    return false;
  });
  walkAst(sourceFile, (node) => {
    if (ts.isCallExpression(node)) {
      const receiver = routeReceiver(node); const method = routeMethod(node); const route = literalRouteValue(node.arguments[0]);
      if (method && route !== null) {
        const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1; const args = node.arguments.slice(1);
        routes.push({ receiver, method, route: route || '/', startLine, start: node.getStart(sourceFile), ...lexicalContext(sourceFile, node), inline: args.some((item) => ts.isFunctionExpression(item) || ts.isArrowFunction(item)), middleware: args.slice(0, -1), handler: args.at(-1) });
      }
      if (ts.isPropertyAccessExpression(node.expression) && propertyName(node.expression.name)?.toLowerCase() === 'use' && ['app', 'router'].includes(receiver)) {
        const args = node.arguments; const mount = literalRouteValue(args[0]); const middleware = mount === null ? args : args.slice(1);
        globals.push({ receiver, mount: mount || '/', start: node.getStart(sourceFile), ...lexicalContext(sourceFile, node), known: middleware.some((item) => guardKind(item, { locallyDeclaredGuards, importedBindings, trustedGuards, trustedGuardsSeen }) === 'action'), unknown: middleware.some((item) => !guardKind(item, { locallyDeclaredGuards, importedBindings, trustedGuards, trustedGuardsSeen }) || guardKind(item, { locallyDeclaredGuards, importedBindings, trustedGuards, trustedGuardsSeen }) === 'predicate') });
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword) && /^(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(node.name.text)) {
      routes.push({ method: node.name.text, route: null, startLine: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, start: node.getStart(sourceFile), ...lexicalContext(sourceFile, node), inline: true, middleware: [], handler: node });
    }
    return false;
  });
  return { routes, globals, locallyDeclaredGuards, importedBindings, trustedGuards, trustedGuardsSeen };
}
function routeGuardStatus(route, parsed) {
  if (!parsed) return { status: 'unknown' };
  const candidate = parsed.routes.find((item) => item.start === route.sourceStart && item.receiver === route.receiver && item.method === route.method && (item.route === route.route || item.route === null));
  if (!candidate) return { status: 'unknown' };
  if (candidate.conditional) return { status: 'unknown', globalGap: 'Route registration is conditional, so authorization ordering could not be established.' };
  const guardContext = { locallyDeclaredGuards: parsed.locallyDeclaredGuards, importedBindings: parsed.importedBindings, trustedGuards: parsed.trustedGuards, trustedGuardsSeen: parsed.trustedGuardsSeen };
  const directKinds = candidate.middleware.map(item => guardKind(item, guardContext)); if (directKinds.includes('action')) return { status: 'present', evidence: 'A recognized authorization middleware call appears before the bounded route handler.' };
  if (directKinds.includes('predicate') || directKinds.some((kind) => kind === null)) return { status: 'unknown' };
  const handlerGuard = handlerHasGuard(candidate.handler, guardContext); if (handlerGuard.uncertain) return { status: 'unknown' };
  if (handlerGuard.action || handlerGuard.predicateDenied) return { status: 'present', evidence: 'A recognized authorization guard or denying predicate branch appears in the bounded route handler.' };
  const globals = parsed.globals.filter((item) => item.receiver === candidate.receiver && item.blockId === candidate.blockId && item.start < candidate.start && mountApplies(item.mount, route.route));
  if (globals.some((item) => item.unknown)) return { status: 'unknown', globalGap: 'An earlier same-receiver global middleware could not be classified for authorization.' };
  if (globals.some((item) => item.known)) return { status: 'present', evidence: 'A recognized authorization middleware was registered before this route on the same receiver.' };
  return candidate.inline ? { status: 'missing', evidence: 'No recognized guard call appears in the bounded route handler.' } : { status: 'unknown' };
}
function pythonAuthStatus(route, lines) {
  const start = Math.max(0, route.startLine - 1); const decorators = [];
  for (let index = start - 1; index >= 0 && lines[index].trim().startsWith('@'); index -= 1) decorators.push(lines[index]);
  if (decorators.some((line) => /@(?:login_required|require_auth|authenticated|authorize|auth_required)\b/i.test(line))) return { status: 'present', evidence: 'A recognized authorization decorator appears above the route handler.' };
  if (!decorators.length) return { status: 'missing', evidence: 'No authorization decorator appears above the route handler.' };
  return { status: 'unknown' };
}
function authStatus(route, relativePath, lines, astRoutes) {
  if (/\.(?:[cm]?jsx?|[cm]?tsx?)$/i.test(relativePath)) return routeGuardStatus(route, astRoutes);
  if (/\.(?:py|pyw)$/i.test(relativePath)) return pythonAuthStatus(route, lines);
  return { status: 'unknown' };
}
function routeIsSensitive(route) { return SENSITIVE_ROUTE.test(`${route.route || ''} ${route.name || ''}`); }
function routeSurface(relativePath, route, auth) {
  const key = `${normalizePath(relativePath)}\0${route.container}`;
  return { id: `surface:${hash([key])}`, path: normalizePath(relativePath), kind: 'route', method: route.method, route: route.route, container: qualifiedContainer(relativePath, route.container), auth: auth.status, inventoryOnly: true, ...(auth.evidence ? { authEvidence: auth.evidence } : {}) };
}
// Copy is deliberately conservative.  Orbit reports only that it could not
// recognize a guard; it never states that a route is unauthenticated, because
// an unrecognized guard and an absent guard look the same from bounded source
// analysis.
const FINDING_TITLE = 'Authorization check not recognized';
const MUTATING_BODY = 'Orbit found a mutating route but could not verify an authorization guard. Review this route manually.';
const SENSITIVE_BODY = 'Orbit found a sensitive route but could not verify an authorization guard. Review this route manually.';
const FINDING_REMEDIATION = {
  summary: 'Require an authenticated, authorized caller before reading protected data or performing this action.',
  steps: ['Add the project’s established authentication and authorization middleware before the handler.', 'Add a focused test for an unauthenticated caller and a caller without access to the resource.'],
};
function findingBody(mutating) { return mutating ? MUTATING_BODY : SENSITIVE_BODY; }
function routeFinding(relativePath, route) {
  const container = qualifiedContainer(relativePath, route.container); const fingerprint = hash(['code', 'orbit.security.authorization.route', normalizePath(relativePath), container]);
  const body = findingBody(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL'].includes(route.method));
  return { id: fingerprint, fingerprint, type: 'code', scanner: 'surfaces', ruleId: 'orbit.security.authorization.route', title: FINDING_TITLE, impact: body, severity: route.method === 'DELETE' || route.method === 'ALL' ? 'urgent' : 'important', path: normalizePath(relativePath), container, occurrences: [{ path: normalizePath(relativePath), line: route.startLine, evidence: body }], remediation: FINDING_REMEDIATION, analysis: 'deterministic-route-control' };
}
function frameworkSurface(relativePath, entry) {
  const key = `${normalizePath(relativePath)}\0${entry.container}`;
  return {
    id: `surface:${hash([key])}`, path: normalizePath(relativePath), kind: entry.kind, method: entry.method,
    route: entry.route, framework: entry.framework, container: qualifiedContainer(relativePath, entry.container),
    auth: entry.status, inventoryOnly: true,
    ...(entry.evidence ? { authEvidence: entry.evidence } : {}),
    ...(entry.trustedGuard ? { trustedGuards: [entry.trustedGuard] } : {}),
  };
}
function frameworkFinding(relativePath, entry) {
  const container = qualifiedContainer(relativePath, entry.container); const fingerprint = hash(['code', 'orbit.security.authorization.route', normalizePath(relativePath), container]);
  const body = findingBody(entry.mutating);
  return {
    id: fingerprint, fingerprint, type: 'code', scanner: 'surfaces', ruleId: 'orbit.security.authorization.route',
    title: FINDING_TITLE, impact: body,
    severity: entry.method === 'DELETE' || entry.method === 'ALL' ? 'urgent' : 'important',
    path: normalizePath(relativePath), container,
    occurrences: [{ path: normalizePath(relativePath), line: entry.startLine, evidence: body }],
    remediation: FINDING_REMEDIATION, analysis: 'deterministic-route-control', framework: entry.framework,
  };
}
function analyzeFrameworkFile({ normalizedPath, boundedText, middleware, trusted, truncated }) {
  const analysis = analyzeFrameworkSource({ relativePath: normalizedPath, text: boundedText, middleware, trustedGuards: [...trusted] });
  if (!analysis) return null;
  const surfaces = []; const findings = []; const gaps = [...analysis.gaps];
  const routes = [];
  for (const entry of analysis.entries) {
    routes.push({ kind: entry.kind, method: entry.method, route: entry.route, container: entry.container, startLine: entry.startLine, framework: entry.framework });
    surfaces.push(frameworkSurface(normalizedPath, entry));
    if (entry.status !== 'missing') continue;
    // Only mutating entry points and sensitive paths are reported.  A safe
    // read on an ordinary path stays inventory, not a finding.
    if (entry.mutating || SENSITIVE_ROUTE.test(`${entry.route || ''} ${entry.container}`)) findings.push(frameworkFinding(normalizedPath, entry));
  }
  for (const item of analysis.unrecognized) gaps.push(`Unrecognized route declaration form: ${item}.`);
  if (truncated) gaps.push('Source length exceeded the bounded route analysis limit.');
  const gap = [...new Set(gaps)].join(' ');
  return {
    routes, surfaces, findings, framework: analysis.framework,
    trustedGuardsSeen: [...analysis.trustedGuardUse.keys()],
    scanned: !gap, ...(gap ? { gap } : {}),
  };
}
export function analyzeRouteSource({ relativePath = '', text = '', maxRoutes = MAX_ROUTES, trustedGuards = [], middleware = null } = {}) {
  const normalizedPath = normalizePath(relativePath); const sourceText = String(text); const boundedText = sourceText.slice(0, 250_000); const lines = boundedText.split(/\r?\n/);
  const trustedNames = new Set(Array.isArray(trustedGuards) ? trustedGuards.map(String) : []);
  // A file Orbit can positively identify as one of the disclosed frameworks is
  // analyzed only by that analyzer, so no route is counted or judged twice.
  const framework = analyzeFrameworkFile({ normalizedPath, boundedText, middleware, trusted: trustedNames, truncated: sourceText.length > boundedText.length });
  if (framework) return framework;
  const containers = extractSemanticContainers({ relativePath: normalizedPath, text: boundedText, maxContainers: maxRoutes * 4 }); const allRoutes = containers.filter((item) => item.kind === 'route'); const routes = allRoutes.slice(0, maxRoutes);
  const parsed = parseSemanticSource({ relativePath: normalizedPath, text: boundedText }); const trusted = new Set(Array.isArray(trustedGuards) ? trustedGuards.map(String) : []); const observedTrusted = new Set(); const astRoutes = parsed.sourceFile && !parsed.diagnostics.length ? parseJavaScriptRoutes(parsed.sourceFile, trusted, observedTrusted) : null;
  if (astRoutes) { astRoutes.trustedGuards = trusted; }
  const parseRequired = /\.(?:[cm]?jsx?|[cm]?tsx?)$/i.test(normalizedPath);
  let gap = null;
  if (parseRequired && parsed.diagnostics.length) gap = 'Source parse diagnostics prevented complete route authorization analysis.';
  else if (containers.parseGap) gap = containers.parseGap;
  else if (containers.containerGap || allRoutes.length > maxRoutes) gap = 'Route analysis limit reached before the file was fully analyzed.';
  else if (sourceText.length > boundedText.length) gap = 'Source length exceeded the bounded route analysis limit.';
  const surfaces = []; const findings = []; const analysisGaps = [];
  for (const route of routes) { const auth = authStatus(route, normalizedPath, lines, astRoutes); surfaces.push(routeSurface(normalizedPath, route, auth)); if (auth.globalGap) analysisGaps.push(auth.globalGap); if (routeIsSensitive(route) && auth.status === 'unknown') analysisGaps.push('Sensitive route authorization could not be established from bounded source analysis.'); if (!gap && auth.status === 'missing' && routeIsSensitive(route)) findings.push(routeFinding(normalizedPath, route)); }
  const combinedGap = gap || [...new Set(analysisGaps)].join(' ');
  return { routes, surfaces, findings, trustedGuardsSeen: [...observedTrusted], scanned: !combinedGap, ...(combinedGap ? { gap: combinedGap } : {}) };
}
export function routeAnalysisRuleIds() { return ['orbit.security.authorization.route']; }
export { parseMiddlewareSource };
// The disclosed surface is exactly what the analyzers above can recognize.
// Nothing here may be widened to a framework-wide claim.
export function routeAnalysisDisclosure() {
  const framework = frameworkRouteDisclosure();
  return {
    frameworks: [...FRAMEWORK_ROUTE_DISCLOSURE],
    alsoRecognized: [
      'Express: app/router .get/.post/.put/.patch/.delete/.all registrations and app/router .use middleware in the same file.',
      'Python: @app/@router route decorators with a recognized authorization decorator above the handler.',
    ],
    unrecognizedPolicy: framework.unrecognizedPolicy,
    claimPolicy: framework.claimPolicy,
  };
}
