// Regression guard for Orbit's recurring block-scope trap (2026-07-21).
//
// broadcastDeployEvent is declared INSIDE createApp (server.js ~10746-59529).
// Code that lives after that function — startup sweeps, interval guardrails —
// cannot see it. Calling it bare throws ReferenceError, and every one of these
// sites sits inside a try/catch, so the throw is swallowed and the symptom is
// silence rather than a crash.
//
// Three live instances found today, all invisible in normal operation:
//   * runVerdictInvariantSweep — logged
//     "[ORBIT_VERDICT_INVARIANT_BREACH] sweep_error=broadcastDeployEvent is not defined"
//     on every sweep that found a breach. Flags were written but the dashboard was
//     never told to refresh, and the sweep returned 0 instead of the real count —
//     so a verdict invariant breach stayed invisible in the UI, which is precisely
//     what that guardrail exists to surface.
//   * the hourly file-lock sweep and the startup stale-lock cleanup — released
//     locks never reached the UI.
//
// The established fix is the app._broadcastDeployEvent bridge (assigned at the end
// of createApp). This test parses server.js and fails if any bare call escapes the
// declaring scope again. Grep cannot do this: line position does not imply scope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

const FN = 'broadcastDeployEvent';
const file = fileURLToPath(new URL('../src/server.js', import.meta.url));
const code = readFileSync(file, 'utf8');
const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

function walk(node, visit, fnStack = []) {
  if (!node || typeof node.type !== 'string') return;
  const stack = /Function/.test(node.type) ? [...fnStack, node] : fnStack;
  visit(node, fnStack);
  for (const key in node) {
    const value = node[key];
    if (Array.isArray(value)) value.forEach(child => walk(child, visit, stack));
    else if (value && typeof value.type === 'string') walk(value, visit, stack);
  }
}

let declaringFn = null;
walk(ast, (node, fnStack) => {
  if (node.type === 'FunctionDeclaration' && node.id?.name === FN) {
    declaringFn = fnStack[fnStack.length - 1] || null;
  }
});

test(`${FN} is block-scoped inside a single enclosing function`, () => {
  assert.ok(declaringFn, `${FN} declaration not found — was it moved to module scope? If so this whole class of bug is gone and this test can be deleted.`);
});

test(`every bare ${FN}() call is inside that scope`, () => {
  const escaped = [];
  walk(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    if (node.callee?.type !== 'Identifier' || node.callee.name !== FN) return;
    const inside = node.start >= declaringFn.start && node.end <= declaringFn.end;
    if (!inside) escaped.push(node.loc.start.line);
  });

  assert.deepEqual(escaped, [],
    escaped.length
      ? `These call sites throw ReferenceError at runtime and are swallowed by their try/catch. `
        + `Use app._${FN}?.(...) instead. Lines: ${escaped.join(', ')}\n`
        + escaped.map(l => `  ${l}: ${code.split(/\r?\n/)[l - 1].trim().slice(0, 100)}`).join('\n')
      : undefined);
});

test('the app bridge that out-of-scope callers depend on still exists', () => {
  // If this assignment is ever removed or renamed, every app._broadcastDeployEvent?.()
  // call silently becomes a no-op — optional chaining means it will not even throw.
  assert.match(code, new RegExp(`app\\._${FN}\\s*=\\s*${FN}`),
    `app._${FN} = ${FN} is gone; the optional-chained bridge calls would silently do nothing`);
});
