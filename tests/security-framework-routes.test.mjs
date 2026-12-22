import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { analyzeRouteSource, parseMiddlewareSource, routeAnalysisDisclosure } from '../src/security/route-analysis.js';
import { FRAMEWORK_ROUTE_DISCLOSURE } from '../src/security/framework-routes.js';
import { inventorySurfaces } from '../src/security/scanners.js';

const authOf = (result, route) => result.surfaces.find((surface) => surface.route === route)?.auth;

test('the disclosed route declaration forms are exactly the recognized ones', () => {
  const disclosure = routeAnalysisDisclosure();
  assert.deepEqual(disclosure.frameworks, [
    'Next.js App Router: app/**/route.(ts|js) exporting GET, POST, PUT, PATCH, DELETE.',
    'Next.js Pages Router: pages/api/** default-export handlers.',
    'Next.js Server Actions: exported functions in "use server" files, analyzed separately as mutating entry points without URL paths.',
    'Fastify: fastify.get/post/put/patch/delete and fastify.route({ method, url }).',
    'Hono: app.get/post/put/patch/delete and app.on(method, path).',
  ]);
  assert.deepEqual(disclosure.frameworks, [...FRAMEWORK_ROUTE_DISCLOSURE]);
  const text = JSON.stringify(disclosure).toLowerCase();
  assert.equal(/all next\.js|every next\.js|full support|framework-wide|any framework/.test(text), false);
  assert.match(disclosure.claimPolicy, /never reports that a route is unauthenticated/);
});

test('a guard that runs after data access is flagged and a dominating guard is not', () => {
  const late = analyzeRouteSource({ relativePath: 'app/api/records/route.ts', text: `
export async function POST(id) {
  const user = auth();
  const record = await db.get(id);
  if (!user) redirect('/login');
  return Response.json(record);
}` });
  assert.equal(authOf(late, '/api/records'), 'missing');
  assert.equal(late.findings.length, 1);
  assert.equal(late.findings[0].ruleId, 'orbit.security.authorization.route');

  const dominating = analyzeRouteSource({ relativePath: 'app/api/records/route.ts', text: `
export async function POST(request) {
  const user = auth();
  if (!user) redirect('/login');
  const record = await db.get(request.id);
  return Response.json(record);
}` });
  assert.equal(authOf(dominating, '/api/records'), 'present');
  assert.equal(dominating.findings.length, 0);
});

test('App Router paths drop route groups, normalize dynamic segments, and split protected from unguarded', () => {
  const unguarded = analyzeRouteSource({ relativePath: 'src/app/(dashboard)/teams/[teamId]/route.ts', text: `
export async function DELETE(request, { params }) {
  await db.team.delete({ where: { id: params.teamId } });
  return Response.json({ ok: true });
}` });
  assert.equal(unguarded.framework, 'next-app-router');
  assert.equal(unguarded.surfaces[0].route, '/teams/:teamId');
  assert.equal(unguarded.surfaces[0].auth, 'missing');
  assert.equal(unguarded.findings[0].severity, 'urgent');
  assert.equal(unguarded.findings[0].title, 'Authorization check not recognized');
  assert.equal(unguarded.findings[0].impact, 'Orbit found a mutating route but could not verify an authorization guard. Review this route manually.');
  const claim = [unguarded.findings[0].title, unguarded.findings[0].impact, ...unguarded.findings[0].occurrences.map((item) => item.evidence)].join(' ');
  assert.equal(/unauthenticated|unauthorized|no authentication|is not protected/i.test(claim), false);

  const guarded = analyzeRouteSource({ relativePath: 'src/app/(dashboard)/teams/[teamId]/route.ts', text: `
export async function DELETE(request, { params }) {
  const session = await getServerSession();
  if (!session) return new Response(null, { status: 401 });
  await db.team.delete({ where: { id: params.teamId } });
  return Response.json({ ok: true });
}` });
  assert.equal(guarded.surfaces[0].auth, 'present');
  assert.equal(guarded.findings.length, 0);

  const catchAll = analyzeRouteSource({ relativePath: 'app/api/[...slug]/route.ts', text: 'export async function GET() { return Response.json({}); }' });
  assert.equal(catchAll.surfaces[0].route, '/api/:slug*');
});

test('Pages Router default-export handlers are analyzed and clerk-style protect clears them', () => {
  const unguarded = analyzeRouteSource({ relativePath: 'pages/api/admin/keys.ts', text: `
export default async function handler(req, res) {
  const rows = await prisma.key.findMany();
  res.json(rows);
}` });
  assert.equal(unguarded.framework, 'next-pages-router');
  assert.equal(unguarded.surfaces[0].route, '/api/admin/keys');
  assert.equal(unguarded.surfaces[0].auth, 'missing');
  assert.equal(unguarded.findings.length, 1);

  const guarded = analyzeRouteSource({ relativePath: 'pages/api/admin/keys.ts', text: `
export default async function handler(req, res) {
  await auth().protect();
  res.json(await prisma.key.findMany());
}` });
  assert.equal(guarded.surfaces[0].auth, 'present');
  assert.equal(guarded.findings.length, 0);

  const indexRoute = analyzeRouteSource({ relativePath: 'pages/api/index.js', text: 'export default function handler(req, res) { res.json({}); }' });
  assert.equal(indexRoute.surfaces[0].route, '/api');
});

test('Server Actions are analyzed as mutating entry points without URL route logic', () => {
  const result = analyzeRouteSource({ relativePath: 'app/teams/actions.ts', middleware: parseMiddlewareSource({ relativePath: 'middleware.ts', text: `
import { auth } from '@/auth';
export default auth((req) => {});` }), text: `
'use server';
export async function deleteTeam(id) {
  await db.team.delete({ where: { id } });
}
export async function renameTeam(id, name) {
  const { userId } = await auth();
  if (!userId) throw new Error('forbidden');
  await db.team.update({ where: { id }, data: { name } });
}` });
  assert.equal(result.framework, 'next-server-action');
  assert.deepEqual(result.surfaces.map((surface) => surface.kind), ['server-action', 'server-action']);
  // A catch-all middleware never clears a Server Action: it has no URL path.
  assert.deepEqual(result.surfaces.map((surface) => surface.route), [null, null]);
  assert.deepEqual(result.surfaces.map((surface) => surface.auth), ['missing', 'present']);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].container, 'app/teams/actions.ts::action:deleteTeam');
  assert.equal(result.findings[0].impact, 'Orbit found a mutating route but could not verify an authorization guard. Review this route manually.');
});

test('Fastify verb and route-object registrations are analyzed and preHandler trust clears them', () => {
  const result = analyzeRouteSource({ relativePath: 'src/api/server.ts', text: `
import Fastify from 'fastify';
const fastify = Fastify();
fastify.post('/billing/charges', async (request, reply) => { await db.charge.create({ data: request.body }); });
fastify.route({ method: 'DELETE', url: '/teams/:id', handler: async (request) => { await db.team.delete({ where: { id: request.params.id } }); } });` });
  assert.equal(result.framework, 'fastify');
  assert.equal(authOf(result, '/billing/charges'), 'missing');
  assert.equal(authOf(result, '/teams/:id'), 'missing');
  assert.equal(result.findings.length, 2);

  const trusted = analyzeRouteSource({ relativePath: 'src/api/server.ts', trustedGuards: ['verifyJwt'], text: `
import Fastify from 'fastify';
const fastify = Fastify();
fastify.route({ method: ['POST', 'PUT'], url: '/billing/charges', preHandler: verifyJwt, handler: async (request) => { await db.charge.create({ data: request.body }); } });` });
  assert.deepEqual(trusted.surfaces.map((surface) => surface.method), ['POST', 'PUT']);
  assert.deepEqual(trusted.surfaces.map((surface) => surface.auth), ['present', 'present']);
  assert.deepEqual(trusted.surfaces[0].trustedGuards, ['verifyJwt']);
  assert.deepEqual(trusted.trustedGuardsSeen, ['verifyJwt']);
  assert.equal(trusted.findings.length, 0);
});

test('Hono verb and app.on registrations are analyzed and unclassified middleware stays a gap', () => {
  const result = analyzeRouteSource({ relativePath: 'src/hono/app.ts', text: `
import { Hono } from 'hono';
const app = new Hono();
app.post('/admin/users', async (c) => { await db.user.create({ data: await c.req.json() }); return c.json({}); });
app.on('PUT', '/settings', async (c) => {
  const session = await getServerSession();
  if (!session) return c.text('denied', 401);
  await db.settings.update({});
  return c.json({});
});` });
  assert.equal(result.framework, 'hono');
  assert.equal(authOf(result, '/admin/users'), 'missing');
  assert.equal(authOf(result, '/settings'), 'present');
  assert.equal(result.findings.length, 1);

  const unclassified = analyzeRouteSource({ relativePath: 'src/hono/app.ts', text: `
import { Hono } from 'hono';
const app = new Hono();
app.post('/admin/users', someMiddleware, async (c) => { await db.user.create({}); return c.json({}); });` });
  assert.equal(unclassified.surfaces[0].auth, 'unknown');
  assert.equal(unclassified.findings.length, 0);
  assert.match(unclassified.gap, /could not be classified/);
});

test('an unrecognized declaration form becomes coverage, never a clean route', () => {
  const result = analyzeRouteSource({ relativePath: 'src/hono/dynamic.ts', text: `
import { Hono } from 'hono';
const app = new Hono();
app.post(routePath, async (c) => { await db.user.create({}); return c.json({}); });` });
  assert.equal(result.surfaces.length, 0);
  assert.equal(result.findings.length, 0);
  assert.equal(result.scanned, false);
  assert.match(result.gap, /Unrecognized route declaration form/);
});

test('middleware coverage is proven per path and an unresolved matcher is a gap', () => {
  const middleware = parseMiddlewareSource({ relativePath: 'middleware.ts', text: `
import { auth } from '@/auth';
export default auth((request) => {});
export const config = { matcher: ['/dashboard/:path*', '/((?!api|_next/static).*)'] };` });
  assert.equal(middleware.guarded, true);
  assert.equal(middleware.unresolved, false);

  const body = 'export async function POST(request) { await db.settings.update({}); return Response.json({}); }';
  const covered = analyzeRouteSource({ relativePath: 'app/dashboard/settings/route.ts', text: body, middleware });
  assert.equal(covered.surfaces[0].auth, 'present');
  assert.match(covered.surfaces[0].authEvidence, /middleware matcher covers \/dashboard\/settings/);

  // The matcher's own exclusion proves /api is not covered, so the route falls
  // back to its handler, which has no guard.
  const excluded = analyzeRouteSource({ relativePath: 'app/api/settings/route.ts', text: body, middleware });
  assert.equal(excluded.surfaces[0].auth, 'missing');
  assert.equal(excluded.findings.length, 1);

  const unresolved = parseMiddlewareSource({ relativePath: 'middleware.ts', text: `
import { auth } from '@/auth';
export default auth((request) => {});
export const config = { matcher: configuredPaths };` });
  assert.equal(unresolved.unresolved, true);
  const gapped = analyzeRouteSource({ relativePath: 'app/api/settings/route.ts', text: body, middleware: unresolved });
  assert.equal(gapped.surfaces[0].auth, 'unknown');
  assert.equal(gapped.findings.length, 0);
  assert.match(gapped.gap, /could not be resolved/);

  const conditional = parseMiddlewareSource({ relativePath: 'middleware.ts', text: `
import { auth } from '@/auth';
export default auth((request) => {});
export const config = { matcher: [{ source: '/dashboard/:path*', has: [{ type: 'header', key: 'x-beta' }] }] };` });
  assert.equal(conditional.unresolved, true);
});

test('an unguarded read on an ordinary path stays inventory while sensitive and mutating routes are flagged', () => {
  const safe = analyzeRouteSource({ relativePath: 'app/posts/route.ts', text: 'export async function GET() { return Response.json(await db.post.findMany()); }' });
  assert.equal(safe.surfaces[0].auth, 'missing');
  assert.equal(safe.findings.length, 0);

  const sensitive = analyzeRouteSource({ relativePath: 'app/admin/route.ts', text: 'export async function GET() { return Response.json(await db.user.findMany()); }' });
  assert.equal(sensitive.findings.length, 1);
  assert.equal(sensitive.findings[0].impact, 'Orbit found a sensitive route but could not verify an authorization guard. Review this route manually.');
});

test('Express analysis is untouched by framework detection', () => {
  const express = analyzeRouteSource({ relativePath: 'src/routes.js', text: "app.post('/admin/users', (req, res) => { res.json(req.body); });\nrouter.get('/account', requireAuth, accountHandler);" });
  assert.equal(express.framework, undefined);
  assert.equal(express.surfaces.find((surface) => surface.route === '/admin/users').auth, 'missing');
  assert.equal(express.surfaces.find((surface) => surface.route === '/account').auth, 'present');
  assert.equal(express.findings.length, 1);
});

test('a project scan records trusted-guard coverage metadata and warns about a never-seen name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-framework-'));
  try {
    await mkdir(join(root, 'app', 'api', 'teams'), { recursive: true });
    await writeFile(join(root, 'middleware.ts'), "import { auth } from '@/auth';\nexport default auth((request) => {});\nexport const config = { matcher: ['/dashboard/:path*'] };\n");
    await writeFile(join(root, 'app', 'api', 'teams', 'route.ts'), 'export async function POST(request) {\n  await requireTeamAdmin(request);\n  await db.team.update({});\n  return Response.json({});\n}\n');
    const result = await inventorySurfaces({ root, trustedGuards: ['requireTeamAdmin', 'neverUsedGuard'] });
    const surface = result.surfaces.find((item) => item.route === '/api/teams');
    assert.equal(surface.auth, 'present');
    assert.deepEqual(surface.trustedGuards, ['requireTeamAdmin']);
    const record = result.coverage.find((item) => item.path === 'app/api/teams/route.ts');
    assert.equal(record.metadata.framework, 'next-app-router');
    assert.deepEqual(record.metadata.trustedGuards, [{ container: 'app/api/teams/route.ts::route:POST /api/teams', guards: ['requireTeamAdmin'] }]);
    const warning = result.coverage.find((item) => item.reason?.includes('never seen'));
    assert.ok(warning);
    assert.deepEqual(warning.metadata.trustedGuardsUnused, ['neverUsedGuard']);
    assert.equal(result.findings.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
