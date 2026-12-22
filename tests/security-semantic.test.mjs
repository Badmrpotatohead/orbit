import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { analyzeRouteSource } from '../src/security/route-analysis.js';
import { scanProject, scanSecrets } from '../src/security/scanners.js';
import { containerForLine, extractSemanticContainers } from '../src/security/semantic.js';

test('semantic function containers survive inserted lines and distinguish methods', () => {
  const source = 'function loadUser(value) {\n  return value;\n}\nclass Store {\n  save(value) { return value; }\n}\n';
  const shifted = '// inserted comment\n' + source;
  const first = extractSemanticContainers({ relativePath: 'src/users.js', text: source });
  const second = extractSemanticContainers({ relativePath: 'src/users.js', text: shifted });
  const otherFile = extractSemanticContainers({ relativePath: 'src/admin.js', text: source });
  assert.equal(containerForLine(first, 2, 'file:src/users.js'), 'function:loadUser');
  assert.equal(containerForLine(first, 5, 'file:src/users.js'), 'method:Store.save');
  assert.equal(containerForLine(second, 3, 'file:src/users.js'), 'function:loadUser');
  assert.equal(containerForLine(second, 6, 'file:src/users.js'), 'method:Store.save');
  assert.notEqual(first.find((item) => item.container === 'function:loadUser').identity, otherFile.find((item) => item.container === 'function:loadUser').identity);
});

test('TypeScript AST ignores comment braces, preserves class ancestry, and handles annotations', () => {
  const source = `class Accounts {
  save(value: string): string { /* } */ return \`account:\${value}\`; }
}
class Settings {
  save(value: string): string { return value; }
}
export function handler(request: Request): Response { return new Response(); }
`;
  const first = extractSemanticContainers({ relativePath: 'src/accounts.ts', text: source });
  const reordered = extractSemanticContainers({ relativePath: 'src/accounts.ts', text: `class Settings {
  save(value: string): string { return value; }
}
class Accounts {
  save(value: string): string { /* } */ return \`account:\${value}\`; }
}
export function handler(request: Request): Response { return new Response(); }
` });
  assert.ok(first.some((item) => item.container === 'method:Accounts.save'));
  assert.ok(first.some((item) => item.container === 'method:Settings.save'));
  assert.ok(first.some((item) => item.container === 'function:handler'));
  assert.equal(first.find((item) => item.container === 'method:Accounts.save').endLine, 2);
  assert.equal(first.find((item) => item.container === 'method:Settings.save').endLine, 5);
  assert.equal(first.find((item) => item.container === 'method:Accounts.save').identity, reordered.find((item) => item.container === 'method:Accounts.save').identity);
  assert.equal(first.find((item) => item.container === 'method:Settings.save').identity, reordered.find((item) => item.container === 'method:Settings.save').identity);
});

test('nested function ancestry remains distinct and malformed TypeScript falls back to file scope', () => {
  const source = `function first() { function load() { return 1; } }
function second() { function load() { return 2; } }
`;
  const containers = extractSemanticContainers({ relativePath: 'src/nested.ts', text: source });
  assert.ok(containers.some((item) => item.container === 'function:first.load'));
  assert.ok(containers.some((item) => item.container === 'function:second.load'));
  const malformed = extractSemanticContainers({ relativePath: 'src/broken.ts', text: 'function load(value: string { return value; }' });
  assert.equal(malformed.length, 0);
  assert.ok(malformed.parseGap);
});

test('module TypeScript extensions use the typed parser and route caps remain explicit', () => {
  const moduleContainers = extractSemanticContainers({ relativePath: 'src/handler.mts', text: 'export function handle(value: string): string { return value; }' });
  assert.ok(moduleContainers.some((item) => item.container === 'function:handle'));
  const limited = analyzeRouteSource({ relativePath: 'src/routes.cts', maxRoutes: 1, text: "app.get('/admin/one', one);\napp.get('/admin/two', two);" });
  assert.equal(limited.scanned, false);
  assert.match(limited.gap, /limit/);
});

test('route analysis reports only grounded sensitive handlers and exposes inventory auth state', () => {
  const source = `app.post('/admin/users', (req, res) => { res.json(req.body); });
router.get('/account', requireAuth, accountHandler);
router.get('/public', publicHandler);
router.get('/settings', session, settingsHandler);`;
  const result = analyzeRouteSource({ relativePath: 'src/routes.js', text: source });
  assert.equal(result.routes.length, 4);
  assert.equal(result.surfaces.find((item) => item.route === '/admin/users').auth, 'missing');
  assert.equal(result.surfaces.find((item) => item.route === '/account').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/public').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/settings').auth, 'unknown');
  assert.deepEqual(result.findings.map((item) => item.ruleId), ['orbit.security.authorization.route']);
  assert.equal(result.findings[0].container, 'src/routes.js::route:POST /admin/users');
  assert.ok(!JSON.stringify(result).includes('req.body'));
});

test('same-line routes on different receivers keep their own authorization status', () => {
  const source = "app.get('/admin/users', requireAuth, guarded); router.get('/admin/users', (req, res) => { res.json(req.user); });";
  const result = analyzeRouteSource({ relativePath: 'src/routes.js', text: source });
  assert.equal(result.surfaces.length, 2);
  assert.deepEqual(result.surfaces.map((surface) => surface.auth), ['present', 'missing']);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].container, 'src/routes.js::route:GET /admin/users#2');
});

test('text semantic extraction stops at its declared container work limit', () => {
  const source = Array.from({ length: 10_000 }, (_, index) => `def handler_${index}():\n  pass`).join('\n');
  const result = extractSemanticContainers({ relativePath: 'handlers.py', text: source, maxContainers: 4 });
  assert.equal(result.length, 4);
  assert.match(result.containerGap, /limit/);
  assert.deepEqual(result.map((item) => item.startLine), [1, 3, 5, 7]);
});

test('typed route guards are AST grounded and uninvoked callback guards do not count', () => {
  const source = "router.post('/admin/typed', requireAuth, (req: Request, res: Response) => { res.json(req.body); });\nrouter.post('/admin/callback', (req: Request, res: Response) => { setTimeout(() => requireAuth(), 1); });\nrouter.get(`/admin/${tenant}`, publicHandler);";
  const result = analyzeRouteSource({ relativePath: 'src/typed-routes.ts', text: source });
  assert.equal(result.surfaces.find((item) => item.route === '/admin/typed').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/callback').auth, 'missing');
  assert.equal(result.findings.filter((item) => item.path === 'src/typed-routes.ts').length, 1);
});

test('imported and property-shaped guards stay unknown unless explicitly trusted', () => {
  const source = `import { requireAuth as importedAuth } from './auth.js';
import * as auth from './auth.js';
router.get('/admin/imported', importedAuth, importedHandler);
router.get('/admin/property', auth.requireAuth, propertyHandler);`;
  const result = analyzeRouteSource({ relativePath: 'src/imported-guards.js', text: source });
  assert.deepEqual(result.surfaces.map((surface) => surface.auth), ['unknown', 'unknown']);
  assert.equal(result.findings.length, 0);
  assert.match(result.gap, /could not be established/);

  const trusted = analyzeRouteSource({ relativePath: 'src/imported-guards.js', text: source, trustedGuards: ['importedAuth', 'auth.requireAuth'] });
  assert.deepEqual(trusted.surfaces.map((surface) => surface.auth), ['present', 'present']);
  assert.equal(trusted.findings.length, 0);
});

test('unprotected sensitive Python routes are reported while custom decorators remain unknown', () => {
  const source = `from flask import Flask
from auth import login_required
app = Flask(__name__)

@app.get('/admin/users')
def users():
    return {'users': []}

@login_required
@app.get('/account')
def account():
    return {'account': True}

@custom_auth
@app.get('/settings')
def settings():
    return {'settings': True}
`;
  const result = analyzeRouteSource({ relativePath: 'src/routes.py', text: source });
  assert.equal(result.surfaces.find((surface) => surface.route === '/admin/users').auth, 'missing');
  assert.equal(result.surfaces.find((surface) => surface.route === '/account').auth, 'present');
  assert.equal(result.surfaces.find((surface) => surface.route === '/settings').auth, 'unknown');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].path, 'src/routes.py');
  assert.equal(result.findings[0].occurrences[0].line, 5);
});

test('a locally declared middleware is not trusted only because its name resembles an auth guard', () => {
  const source = `function requireAuth(req, res, next) { next(); }
router.get('/admin/local', requireAuth, (req, res) => { res.json(req.user); });`;
  const result = analyzeRouteSource({ relativePath: 'src/local-guard.js', text: source });
  assert.equal(result.surfaces[0].auth, 'unknown');
  assert.equal(result.findings.length, 0);
  assert.match(result.gap, /could not be established/);
});

test('session retrieval alone does not establish authorization', () => {
  const source = "router.get('/admin/session', (req: Request, res: Response) => { const session = getServerSession(req); res.json(session); });";
  const result = analyzeRouteSource({ relativePath: 'src/session.ts', text: source });
  assert.equal(result.surfaces[0].auth, 'missing');
  assert.equal(result.findings.length, 1);
});

test('global middleware is receiver ordered and unknown middleware keeps a coverage gap', () => {
  const source = `app.use(requireAuth);
app.get('/admin/known', handler);
app.get('/admin/before', beforeHandler);
app.use('/admin/after', authWrapper);
app.get('/admin/after/item', afterHandler);
app.get('/public', publicHandler);
router.get('/admin/router', routerHandler);
if (enabled) { router.use(requireAuth); }
router.get('/admin/conditional-router', conditionalRouterHandler);
function setupRouter() { router.use(requireAuth); }
router.get('/admin/function-router', functionRouterHandler);
router.use(requireAuth);
router.get('/admin/router-after', routerAfterHandler);`;
  const result = analyzeRouteSource({ relativePath: 'src/global.js', text: source });
  assert.equal(result.surfaces.find((item) => item.route === '/admin/known').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/before').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/public').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/after/item').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/router').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/router-after').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/conditional-router').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/function-router').auth, 'unknown');
  assert.match(result.gap, /could not be classified/);
  assert.equal(result.findings.length, 0);
});

test('unused boolean predicates do not satisfy route authorization without a denying branch', () => {
  const source = `router.get('/admin/conditional', (req, res) => { if (req.user) requireAuth(req); res.json(req.body); });
router.get('/admin/unused', (req, res) => { isAuthenticated(req); res.json(req.body); });
router.get('/admin/denied', (req, res) => { if (!checkPermission(req)) throw new Error('forbidden'); res.json(req.body); });
router.get('/admin/late-action', (req, res) => { res.json(req.body); requireAuth(req); });
router.get('/admin/leading-action', (req, res) => { requireAuth(req); res.json(req.body); });
router.get('/admin/expression-action', (req, res) => requireAuth(req));
router.get('/admin/unawaited-action', async (req, res) => { requireAuth(req); res.json(req.body); });
router.get('/admin/awaited-action', async (req, res) => { await requireAuth(req); res.json(req.body); });`;
  const result = analyzeRouteSource({ relativePath: 'src/predicates.js', text: source });
  assert.equal(result.surfaces.find((item) => item.route === '/admin/conditional').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/unused').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/denied').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/late-action').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/leading-action').auth, 'present');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/expression-action').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/unawaited-action').auth, 'unknown');
  assert.equal(result.surfaces.find((item) => item.route === '/admin/awaited-action').auth, 'present');
  assert.equal(result.findings.length, 0);
  assert.match(result.gap, /could not be established/);
});

test('route analysis reports a parse gap instead of inferring authorization from unsupported JSX', () => {
  const result = analyzeRouteSource({ relativePath: 'src/routes.jsx', text: "app.post('/admin/users', (req, res) => <Panel value={req.body} );" });
  assert.equal(result.scanned, false);
  assert.match(result.gap, /parse diagnostics/);
  assert.equal(result.findings.length, 0);
});

test('configured known secret matching emits vault findings with masked evidence and no opaque id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-semantic-'));
  try {
    const value = 'vault-fixture-7F4k9m2Q8pL6zR3X';
    await writeFile(join(root, 'config.js'), `function configure() { return '${value}'; }\n`);
    const result = await scanSecrets({ root, knownSecretsResult: { status: 'ready', entries: [{ id: 'opaque-vault-ref', value, provider: 'Vault', label: 'demo' }] } });
    const finding = result.findings.find((item) => item.scanner === 'vault');
    assert.ok(finding);
    assert.equal(finding.container, 'config.js::function:configure');
    assert.equal(finding.ruleId, 'known-secret');
    assert.equal(result.coverage.some((item) => item.scanner === 'vault' && item.status === 'scanned'), true);
    assert.equal(JSON.stringify(result).includes(value), false);
    assert.equal(JSON.stringify(result).includes('opaque-vault-ref'), false);
    assert.match(finding.occurrences[0].evidence, /redacted Vault secret/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unavailable configured secret matcher leaves an explicit vault gap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-semantic-'));
  try {
    await writeFile(join(root, 'config.js'), 'export const value = "plain fixture";\n');
    const result = await scanSecrets({ root, knownSecretsResult: { status: 'unavailable', reason: 'Vault is locked.' } });
    assert.equal(result.findings.some((item) => item.scanner === 'vault'), false);
    assert.ok(result.coverage.some((item) => item.scanner === 'vault' && item.status === 'gap' && /locked/.test(item.reason)));
    assert.equal(result.issue, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('known value identity wins over a provider pattern for the same credential', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-semantic-'));
  try {
    const value = 'ghp_1234567890abcdefghijklmnopqrstuv';
    await writeFile(join(root, 'config.js'), `export const token = '${value}';\n`);
    const result = await scanSecrets({ root, knownSecretsResult: { status: 'ready', entries: [{ id: 'vault-entry-1', value, provider: 'Vault' }] } });
    assert.equal(result.findings.filter((item) => item.path === 'config.js').length, 1);
    assert.equal(result.findings[0].scanner, 'vault');
    assert.equal(result.findings[0].ruleId, 'known-secret');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('aggregate scanner output redacts a known value returned by a tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-semantic-'));
  try {
    const value = 'vault-tool-fixture-8Kp4vN7xQ2mR9sT6';
    await writeFile(join(root, 'app.js'), 'export function render() { return safeValue; }\n');
    const result = await scanProject({
      project: { path: root }, root,
      knownSecretsResult: { status: 'ready', entries: [{ id: 'opaque', value, provider: 'Vault', label: 'tool' }] },
      runCommand: async ({ command, args }) => {
        if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
        if (command === 'semgrep') return { code: 0, stdout: JSON.stringify({
          results: [{ check_id: 'orbit.security.eval', path: join(args.at(-1), 'app.js'), start: { line: 1 }, extra: { message: `Tool said ${value}`, lines: `eval(${value})`, fix: `replace ${value}` } }],
          paths: { scanned: [join(args.at(-1), 'app.js')] }, errors: [], skipped_rules: [],
        }), stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      },
    });
    assert.ok(result.findings.some((finding) => finding.ruleId === 'orbit.security.eval'));
    assert.equal(JSON.stringify(result).includes(value), false);
    assert.equal(JSON.stringify(result).includes('opaque'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('project scan joins grounded route findings with the inventory and keeps SAST gaps visible', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-semantic-'));
  try {
    await writeFile(join(root, 'routes.js'), "app.post('/admin/users', (req, res) => { res.json(req.body); });\n");
    const result = await scanProject({ project: { path: root }, root, runCommand: async ({ command }) => command === 'semgrep'
      ? { code: 1, stdout: '', stderr: 'semgrep unavailable' }
      : { code: 0, stdout: '', stderr: '' } });
    const finding = result.findings.find((item) => item.ruleId === 'orbit.security.authorization.route');
    assert.ok(finding);
    assert.equal(finding.scanner, 'surfaces');
    assert.equal(finding.container, 'routes.js::route:POST /admin/users');
    assert.equal(result.surfaces.find((item) => item.route === '/admin/users').auth, 'missing');
    assert.ok(result.coverage.some((item) => item.scanner === 'sast' && item.status === 'gap'));
    assert.equal(result.status, 'partial');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
