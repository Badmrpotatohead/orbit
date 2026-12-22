import http from 'http';
import crypto from 'crypto';

function buildSuccessHtml(title, headline, body) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      display: flex; align-items: center; justify-content: center;
      height: 100vh; background: #faf9f7;
    }
    .card {
      text-align: center; padding: 3rem 4rem;
      background: white; border-radius: 16px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.08);
    }
    .check { font-size: 3rem; margin-bottom: 1rem; }
    h1 { font-size: 1.4rem; font-weight: 700; color: #1a1a1a; margin-bottom: 0.5rem; }
    p { color: #666; font-size: 0.95rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✓</div>
    <h1>${headline}</h1>
    <p>${body}</p>
  </div>
  <script>setTimeout(() => { try { window.close(); } catch(e){} }, 2000);</script>
</body>
</html>`;
}

const SIVANTS_SUCCESS_HTML = buildSuccessHtml(
  'Signed in to Sivants',
  "You're signed in to Sivants",
  'You can close this tab and return to Orbit.',
);

/**
 * Start a one-shot localhost HTTP listener for the OAuth callback.
 *
 * Options (all optional — defaults preserve the original Sivants flow):
 *   tokenParam:  query param name carrying the success payload (default: 'token').
 *                For providers that return a code-for-token exchange (GitHub),
 *                pass 'code' here and exchange downstream.
 *   callbackPath: URL pathname to accept the callback on (default: '/auth/callback').
 *   successHtml: HTML body shown to the user after a successful callback
 *                (default: Sivants confirmation page).
 *   includeCallbackParams: resolve tokenPromise with { token, params } instead of
 *                the token string, preserving all callback query parameters.
 *
 * Returns a Promise that resolves with:
 *   { port, state, tokenPromise, cancel }
 *
 * - port:         ephemeral port OS assigned (server.listen(0, '127.0.0.1'))
 * - state:        32-byte hex CSRF nonce — caller must include in the auth URL
 *                 so this listener can validate it on the callback.
 * - tokenPromise: Promise<string> resolving with the value of `tokenParam`,
 *                 rejects with Error('cancelled') or Error('timed out')
 * - cancel:       () => void — closes the listener early and rejects tokenPromise
 */
function startOAuthListener(options = {}) {
  const tokenParam = (options && options.tokenParam) || 'token';
  const callbackPath = (options && options.callbackPath) || '/auth/callback';
  const successHtml = (options && options.successHtml) || SIVANTS_SUCCESS_HTML;

  return new Promise((resolveSetup, rejectSetup) => {
    const state = crypto.randomBytes(32).toString('hex');

    let resolveToken;
    let rejectToken;
    const tokenPromise = new Promise((res, rej) => {
      resolveToken = res;
      rejectToken = rej;
    });

    let timeout;
    let settled = false;

    const server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        res.writeHead(400); res.end(); return;
      }

      if (url.pathname !== callbackPath) {
        res.writeHead(404); res.end(); return;
      }

      const receivedState = url.searchParams.get('state');
      const tokenValue = url.searchParams.get(tokenParam);
      const error = url.searchParams.get('error');
      const errorDescription = url.searchParams.get('error_description') || url.searchParams.get('message');

      // CSRF validation — handled internally so callers can rely on it.
      if (!receivedState || receivedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Invalid state</h1><p>This sign-in request is invalid or expired.</p>');
        return;
      }

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Sign-in could not continue</h1><p>Return to Orbit to continue.</p>');
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          res.on('finish', () => server.close());
          const err = new Error(errorDescription || error);
          err.code = error;
          err.status = error === 'invite_required' ? 403 : 400;
          rejectToken(err);
        }
        return;
      }

      if (!tokenValue) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Missing token</h1>');
        return;
      }

      // Success — respond immediately, then shut down
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(successHtml);

      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        // Close server after response is flushed
        res.on('finish', () => server.close());
        if (options && options.includeCallbackParams) {
          resolveToken({ token: tokenValue, params: Object.fromEntries(url.searchParams.entries()) });
        } else {
          resolveToken(tokenValue);
        }
      }
    });

    server.on('error', (err) => {
      if (!settled) {
        settled = true;
        rejectSetup(err);
        rejectToken(err);
      }
    });

    // Bind to 127.0.0.1 only, port 0 = OS picks ephemeral port
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();

      // 5-minute timeout — cancel listener if user abandons flow
      timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          server.close();
          rejectToken(new Error('timed out'));
        }
      }, 5 * 60 * 1000);

      const cancel = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          server.close();
          rejectToken(new Error('cancelled'));
        }
      };

      resolveSetup({ port, state, tokenPromise, cancel });
    });
  });
}

export { startOAuthListener, buildSuccessHtml };
