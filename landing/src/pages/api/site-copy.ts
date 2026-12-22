// Local editing path for /admin — dev server only.
//
// When you run `npm run dev`, the admin page talks to this instead of
// api.sivants.com: it reads and writes src/content/site.json in your working
// copy directly. No auth, no GitHub, no deploy — you edit, the page hot-reloads,
// and you commit whenever you like.
//
// Hard-disabled outside dev. `import.meta.env.DEV` is inlined as `false` at
// build time, so in a deployed build the guard is a constant and this route can
// only ever return 404.

import type { APIRoute } from 'astro';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_DOC_BYTES, validateShape } from '../../lib/validate-copy';
import { getPostHogServer } from '../../lib/posthog-server';

export const prerender = false;

const CONTENT_FILE = path.resolve(process.cwd(), 'src/content/site.json');

const notFound = () => new Response('Not found', { status: 404 });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export const GET: APIRoute = async () => {
  if (!import.meta.env.DEV) return notFound();
  try {
    const raw = await readFile(CONTENT_FILE, 'utf8');
    return json({ content: JSON.parse(raw), sha: 'local', path: 'src/content/site.json', branch: 'working copy' });
  } catch (error) {
    return json({ error: 'read_failed', detail: String(error) }, 500);
  }
};

export const PUT: APIRoute = async ({ request }) => {
  if (!import.meta.env.DEV) return notFound();

  let submitted: any;
  try {
    submitted = await request.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }

  const content = submitted?.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return json({ error: 'content_required' }, 400);
  }

  let currentDoc: unknown;
  try {
    currentDoc = JSON.parse(await readFile(CONTENT_FILE, 'utf8'));
  } catch (error) {
    return json({ error: 'read_failed', detail: String(error) }, 500);
  }

  const problems = validateShape(currentDoc, content);
  if (problems.length) return json({ error: 'invalid_shape', problems: problems.slice(0, 20) }, 400);

  const serialized = `${JSON.stringify(content, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DOC_BYTES) {
    return json({ error: 'content_too_large' }, 400);
  }

  const posthog = getPostHogServer();
  const distinctId = request.headers.get('X-PostHog-Distinct-Id');
  const sessionId = request.headers.get('X-PostHog-Session-Id');

  try {
    await writeFile(CONTENT_FILE, serialized, 'utf8');
  } catch (error) {
    if (posthog && distinctId) {
      posthog.captureException(error, distinctId, {
        $session_id: sessionId || undefined,
        operation: 'site_copy_update',
        source: 'api',
      });
      await posthog.flush();
    }
    return json({ error: 'write_failed', detail: String(error) }, 500);
  }

  if (posthog && distinctId) {
    posthog.capture({
      distinctId,
      event: 'site_copy_updated',
      properties: {
        $session_id: sessionId || undefined,
        content_bytes: Buffer.byteLength(serialized, 'utf8'),
        source: 'api',
      },
    });
    await posthog.flush();
  }

  return json({ ok: true, sha: 'local', local: true });
};
