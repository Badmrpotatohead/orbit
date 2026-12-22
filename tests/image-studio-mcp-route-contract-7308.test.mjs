// Guards the Image Studio MCP relay contract introduced by #1743 and repaired
// after #5461: wrapper routes must remain registered by Image Studio. A missing
// route silently sent agents into dead ends, so an unavailable server source is
// a hard failure rather than a skipped test.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ORBIT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BILLING_PATH = join(ORBIT_ROOT, 'src', 'mcp-tools', 'billing.js');
const IMAGE_STUDIO_SERVER_PATH = 'C:\\Sivants Projects\\Image Studio\\server.js';

function findClosingBrace(source, openBraceIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openBraceIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error(`Unclosed relay object beginning at character ${openBraceIndex}.`);
}

function normalizeToolPath(path) {
  return path.replace(/\/\$\{[^}]+\}/g, '/:param');
}

function normalizeServerPath(path) {
  return path.replace(/:[A-Za-z_$][\w$]*/g, ':param');
}

function toolNameForOffset(source, offset) {
  const beforeCall = source.slice(0, offset);
  const matches = [...beforeCall.matchAll(/if \(name === '(is_[^']+)'\)/g)];
  return matches.at(-1)?.[1] || 'unknown is_* tool';
}

function parseImageStudioToolRoutes(source) {
  const start = source.indexOf('// ── is_health ──');
  const end = source.indexOf('// ── Stripe billing tools');
  assert.ok(start >= 0 && end > start, 'Could not locate the Image Studio wrapper section in billing.js.');

  const section = source.slice(start, end);
  const routes = [];
  const callPattern = /\b(_isRelaySse|_isRelay)\(\{/g;
  for (const match of section.matchAll(callPattern)) {
    const openBrace = start + match.index + match[0].length - 1;
    const closeBrace = findClosingBrace(source, openBrace);
    const relayObject = source.slice(openBrace + 1, closeBrace);
    const pathMatch = relayObject.match(/\bpath\s*:\s*(['`])([\s\S]*?)\1/);
    assert.ok(pathMatch, `Image Studio relay for ${toolNameForOffset(source, openBrace)} has no literal path.`);
    const methodMatch = relayObject.match(/\bmethod\s*:\s*'([A-Z]+)'/);
    routes.push({
      tool: toolNameForOffset(source, openBrace),
      method: methodMatch?.[1] || (match[1] === '_isRelaySse' ? 'POST' : null),
      path: normalizeToolPath(pathMatch[2]),
    });
  }
  assert.ok(routes.length > 0, 'No Image Studio relay paths were parsed from billing.js.');
  assert.ok(routes.every(route => route.method), 'An Image Studio relay did not declare a request method.');
  return routes;
}

function parseRegisteredServerRoutes(source) {
  const routes = new Set();
  const routePattern = /\bapp\.(get|post|put|patch|delete|all)\(\s*(['"`])([^'"`]+)\2/g;
  for (const match of source.matchAll(routePattern)) {
    routes.add(`${match[1].toUpperCase()} ${normalizeServerPath(match[3])}`);
  }
  assert.ok(routes.size > 0, 'No routes were parsed from Image Studio server.js.');
  return routes;
}

test('every Image Studio MCP relay route is registered with the same method', () => {
  assert.ok(existsSync(BILLING_PATH), `Billing wrapper source is unavailable: ${BILLING_PATH}`);
  assert.ok(
    existsSync(IMAGE_STUDIO_SERVER_PATH),
    `Image Studio route contract cannot run: server source is unavailable at ${IMAGE_STUDIO_SERVER_PATH}.`,
  );

  const toolRoutes = parseImageStudioToolRoutes(readFileSync(BILLING_PATH, 'utf8'));
  const serverRoutes = parseRegisteredServerRoutes(readFileSync(IMAGE_STUDIO_SERVER_PATH, 'utf8'));
  const missing = toolRoutes.filter(({ method, path }) => !serverRoutes.has(`${method} ${path}`) && !serverRoutes.has(`ALL ${path}`));

  assert.deepEqual(
    missing,
    [],
    `Unregistered Image Studio MCP routes:\n${missing.map(route => `- ${route.tool}: ${route.method} ${route.path}`).join('\n')}`,
  );
});
