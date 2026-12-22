import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const allowlist = JSON.parse(readFileSync(new URL('../duplicate-function-allowlist.json', import.meta.url), 'utf8'));

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found`);
  const start = match.index;
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.notEqual(end, -1, `could not bound ${name}`);
  return source.slice(start, end);
}

test('conflicted sandbox row wires Resolve manually to the three-argument editor contract', () => {
  const context = vm.createContext({
    esc: value => String(value),
    escJsAttr: value => String(value).replaceAll("'", "\\'"),
  });
  vm.runInContext(extractFunction(pipelineSource, 'rpSandboxPostExecHtml'), context);

  const html = context.rpSandboxPostExecHtml({
    status: 'completed',
    project: 'orbit',
    sandboxSessionId: 42,
    sandboxSession: { name: 'conflict-fixture', status: 'conflict' },
  });

  assert.match(html, /sandboxResolveManually\(42,this,'orbit'\)/);
  assert.doesNotMatch(html, /sandboxResolveManually\(42\)/);
});

test('Resolve manually POSTs to open-in-editor and exposes the retry action', async () => {
  const requests = [];
  const toasts = [];
  const tryRow = { style: { display: 'none' } };
  const context = vm.createContext({
    encodeURIComponent,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ opened: true }) };
    },
    document: {
      getElementById(id) {
        return id === 'sandbox-try-again-row-42' ? tryRow : null;
      },
    },
    showToast: (...args) => toasts.push(args),
    userSafeErrorMessage: error => String(error),
    esc: value => String(value),
  });
  vm.runInContext(extractFunction(pipelineSource, 'sandboxResolveManually'), context);

  await context.sandboxResolveManually(42, {}, 'orbit');

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/sandbox/sessions/42/open-in-editor');
  assert.equal(requests[0].options.method, 'POST');
  assert.deepEqual(toasts, [['Opened conflict file in editor', 'success']]);
  assert.equal(tryRow.style.display, '');
});

test('the duplicate declaration and its allowlist exception stay removed', () => {
  assert.doesNotMatch(dashboardSource, /function\s+sandboxResolveManually\s*\(/);
  assert.equal(
    allowlist.collisions.some(entry => entry.name === 'sandboxResolveManually'),
    false,
  );
});
