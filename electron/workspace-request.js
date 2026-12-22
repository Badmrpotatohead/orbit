import { canonicalLocalOrigin } from '../src/local-origin.js';
import { createWorkspaceDesktopProof } from '../src/workspace-desktop-proof.js';

// Only the trusted main dashboard can ask the main process to authenticate a
// workspace operation. Credentials stay in the main process and never enter
// the page, localStorage, or a child webview.
export function createWorkspaceRequestHandler({
  getWindow, getPort, readOwnership, readSecret, fetchFn = fetch,
}) {
  return async (event, input) => {
    const window = getWindow();
    const port = getPort();
    const origin = canonicalLocalOrigin(port);
    let senderUrl;
    try { senderUrl = new URL(event.senderFrame?.url || ''); } catch { /* refused below */ }
    if (!window || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== event.sender.mainFrame || senderUrl?.origin !== origin
      || !['/', '/dashboard.html'].includes(senderUrl.pathname)) {
      throw new Error('Only the main Orbit dashboard can control node workspaces.');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || !/^[0-9a-f-]{36}$/i.test(String(input.nodeId || ''))
      || !['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(input.method)
      || !/^\/(?!\/)[a-zA-Z0-9/_.~%-]+$/.test(String(input.path || ''))
      || input.path.split('/').some(segment => {
        try {
          const decoded = decodeURIComponent(segment);
          return decoded === '.' || decoded === '..' || /[/\\\x00-\x1f]/.test(decoded);
        } catch { return true; }
      })) {
      throw new Error('Invalid workspace request.');
    }
    const query = new URLSearchParams(Object.entries(input.query || {}).map(([key, value]) => [key, String(value)]));
    const request = { ...input, query: Object.fromEntries(query) };
    const proof = createWorkspaceDesktopProof(request, { readOwnership, readSecret });
    const headers = { 'x-orbit-workspace-desktop-proof': proof };
    if (input.idempotencyKey) headers['x-orbit-workspace-idempotency-key'] = String(input.idempotencyKey);
    if (input.body != null) headers['content-type'] = 'application/json';
    if (input.binding) {
      headers['x-orbit-workspace-project-slug'] = String(input.binding.slug);
      headers['x-orbit-workspace-project-id'] = String(input.binding.projectId);
      headers['x-orbit-workspace-registration-id'] = String(input.binding.registrationId);
      headers['x-orbit-workspace-registration-revision'] = String(input.binding.registrationRevision);
    }
    const response = await fetchFn(`${origin}/api/workspace-nodes/v1/${input.nodeId}${input.path}${query.size ? `?${query}` : ''}`, {
      method: input.method, headers, redirect: 'manual',
      body: input.body == null ? undefined : JSON.stringify(input.body),
    });
    const contentType = response.headers.get('content-type') || 'application/json';
    const raw = await response.text();
    return { status: response.status, contentType, body: /^application\/json(?:;|$)/i.test(contentType) ? JSON.parse(raw) : raw };
  };
}
