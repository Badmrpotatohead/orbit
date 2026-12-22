import { maskSecurityText } from './safety.js';
import * as ts from 'typescript';

// A patch is offered only when a scanner supplies a bounded, reviewable
// transformation. Security Mode must not guess an authentication or
// authorization change from a finding description.
const MAX_PATCH_BYTES = 64 * 1024;

function validPath(value) {
  const path = String(value || '');
  return path && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..');
}

function scriptKind(path) {
  const value = String(path || '').toLowerCase();
  if (value.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (value.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (value.endsWith('.ts')) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function looksLikeNodeServer(sourceFile) {
  let found = false;
  const visit = node => {
    if (found) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found = /^(?:node:)?(?:http|https|net|tls|express|fastify|koa)$/i.test(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && ts.isStringLiteral(node.arguments[0])) {
      found = /^(?:node:)?(?:http|https|net|tls|express|fastify|koa)$/i.test(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function secretName(name) {
  const value = String(name || '');
  return /(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)/i.test(value);
}

function envName(name) {
  const value = String(name || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return `ORBIT_${value || 'SECRET'}`.slice(0, 120);
}

function highEntropy(value) {
  if (value.length < 16 || value.length > 2_000 || new Set(value).size < 6) return false;
  const counts = new Map(); for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  const entropy = [...counts.values()].reduce((sum, count) => { const p = count / value.length; return sum - p * Math.log2(p); }, 0);
  return entropy >= 2.5 || /^(?:ghp_|github_pat_|AKIA|xox[baprs]-|sk_live_|AIza)/.test(value);
}

function astSecretPatch(content, finding) {
  const path = String(finding?.path || '');
  if (finding?.type !== 'secret' || !validPath(path) || !/\.(?:[cm]?[jt]sx?)$/i.test(path)) return null;
  const sourceFile = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, scriptKind(path));
  if (sourceFile.parseDiagnostics?.length) return null;
  if (!looksLikeNodeServer(sourceFile)) return null;
  const line = Number(finding?.occurrences?.find(item => item?.path === path)?.line);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  let candidate = null;
  const visit = node => {
    if (candidate || !ts.isVariableDeclaration(node) || !node.initializer || !ts.isIdentifier(node.name)) {
      ts.forEachChild(node, visit); return;
    }
    const initializer = node.initializer;
    if (!(ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) || !secretName(node.name.text) || !highEntropy(initializer.text)) {
      ts.forEachChild(node, visit); return;
    }
    const startLine = sourceFile.getLineAndCharacterOfPosition(initializer.getStart(sourceFile)).line + 1;
    if (Number.isSafeInteger(line) && line > 0 && startLine !== line) { ts.forEachChild(node, visit); return; }
    candidate = { initializer, name: node.name.text };
  };
  visit(sourceFile);
  if (!candidate) return null;
  const start = candidate.initializer.getStart(sourceFile); const end = candidate.initializer.end;
  const before = content.slice(start, end); const after = `process.env.${envName(candidate.name)}`;
  if (content.indexOf(before) !== start || content.indexOf(before, end) >= 0) return null;
  return {
    kind: 'supported-replacement', path, before, after, content: content.slice(0, start) + after + content.slice(end),
    source: 'typescript-node-secret-template', requiredEnv: envName(candidate.name),
    notes: [`Set ${envName(candidate.name)} in the server environment before startup.`, 'Revoke or rotate the exposed credential with its provider after verifying the code change.'],
    failure: 'Stop if the server does not already receive this environment variable or if the code requires a non-string credential format.',
  };
}

function explicitInnerHtmlPatch(content, finding) {
  if (finding?.remediation?.supportedTransform !== 'innerHTML-to-textContent') return null;
  const path = String(finding?.path || ''); if (!validPath(path) || !/\.(?:[cm]?[jt]sx?)$/i.test(path)) return null;
  const sourceFile = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, scriptKind(path));
  if (finding?.type !== 'code' || sourceFile.parseDiagnostics?.length) return null;
  const line = Number(finding?.occurrences?.find(item => item?.path === path)?.line); if (!Number.isSafeInteger(line) || line < 1) return null; let candidate = null;
  const visit = node => {
    if (candidate) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'innerHTML') {
      const startLine = sourceFile.getLineAndCharacterOfPosition(node.left.name.getStart(sourceFile)).line + 1;
      if (!Number.isSafeInteger(line) || line === startLine) candidate = node.left.name;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!candidate) return null;
  const start = candidate.getStart(sourceFile); const end = candidate.end; const before = content.slice(start, end);
  if (content.indexOf(before) !== start || content.indexOf(before, end) >= 0) return null;
  return { kind: 'supported-replacement', path, before, after: 'textContent', content: content.slice(0, start) + 'textContent' + content.slice(end), source: 'typescript-explicit-innerhtml-template', notes: ['This renders assigned data as text instead of parsing it as HTML.', 'Retain this transform only when the feature does not intentionally render trusted markup.'], failure: 'Stop if trusted markup rendering is required or if the assignment is not a direct property assignment.' };
}

const SENSITIVE_CONSOLE_IDENTIFIERS = new Set([
  'password', 'passwd', 'token', 'apikey', 'api_key', 'secret',
  'credential', 'accesstoken', 'refreshtoken',
]);

function sensitiveConsolePatch(content, finding) {
  const marker = finding?.remediation || {};
  if (finding?.type !== 'code' || marker.supportedTransform !== 'remove-sensitive-console'
      || marker.mechanical !== true || marker.risk !== 'low') return null;
  const path = String(finding?.path || '');
  if (!validPath(path) || !/\.(?:[cm]?[jt]sx?)$/i.test(path)) return null;
  const sourceFile = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, scriptKind(path));
  if (sourceFile.parseDiagnostics?.length) return null;
  const line = Number(finding?.occurrences?.find(item => item?.path === path)?.line);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const candidates = [];
  const visit = node => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
        && node.expression.arguments.length === 1
        && ts.isPropertyAccessExpression(node.expression.expression)
        && ts.isIdentifier(node.expression.expression.expression)
        && node.expression.expression.expression.text === 'console'
        && ['log', 'debug'].includes(node.expression.expression.name.text)
        && ts.isIdentifier(node.expression.arguments[0])
        && SENSITIVE_CONSOLE_IDENTIFIERS.has(node.expression.arguments[0].text.toLowerCase())) {
      // A statement used as an unbraced if/loop body is not safe to delete by
      // removing its whole source line: the following statement could become
      // the body while the file still parses. Only block/source-file members
      // have a deletion boundary that preserves control flow.
      if (!ts.isSourceFile(node.parent) && !ts.isBlock(node.parent)) return;
      candidates.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (candidates.length !== 1) return null;
  const node = candidates[0];
  const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  if (startLine !== line) return null;
  const start = node.getStart(sourceFile);
  const end = node.end;
  const lineStart = content.lastIndexOf('\n', start - 1) + 1;
  const nextNewline = content.indexOf('\n', end);
  const lineEnd = nextNewline < 0 ? content.length : nextNewline;
  const lineText = content.slice(lineStart, lineEnd);
  if (!/^\s*[^\s].*?\s*$/.test(lineText) || lineText.slice(0, start - lineStart).trim() || lineText.slice(end - lineStart).trim()) return null;
  const removeEnd = nextNewline < 0 ? lineEnd : nextNewline + 1;
  const updated = content.slice(0, lineStart) + content.slice(removeEnd);
  const afterFile = ts.createSourceFile(path, updated, ts.ScriptTarget.Latest, true, scriptKind(path));
  if (afterFile.parseDiagnostics?.length) return null;
  return {
    kind: 'supported-replacement', path,
    before: lineText.trim(), after: '', content: updated,
    source: 'typescript-mechanical-sensitive-console-template',
    notes: ['This removes one standalone console log/debug statement whose only argument is a sensitive identifier.', 'Confirm that the application does not rely on this diagnostic output.'],
    failure: 'Stop if the statement has side effects, more than one argument, a property/call expression, or if diagnostic output is required for safe operation.',
  };
}

export function buildSupportedPatch(content, finding) {
  if (typeof content !== 'string' || content.length > MAX_PATCH_BYTES) return null;
  const astPatch = astSecretPatch(content, finding) || explicitInnerHtmlPatch(content, finding) || sensitiveConsolePatch(content, finding);
  if (astPatch) {
    // The transformed file is an internal construction detail. Returning it in
    // the review DTO can expose unrelated secrets elsewhere in the source file.
    const { content: _secretBearingContent, ...reviewPatch } = astPatch;
    return { ...reviewPatch, before: maskSecurityText(astPatch.before), after: maskSecurityText(astPatch.after) };
  }
  return null;
}

export function recurrenceCount(finding) {
  if (Number.isFinite(Number(finding?.recurrenceCount)) && Number(finding.recurrenceCount) >= 0) return Number(finding.recurrenceCount);
  return (Array.isArray(finding?.history) ? finding.history : []).filter((event) =>
    event?.reason === 'finding introduced by scan' || event?.to === 'regressed' || event?.to_state === 'regressed'
  ).length;
}
