'use strict';

// Reference implementations of the signed Reach signup call, returned to an
// agent by reach_wire_signup so it can adapt one into a project's signup path.

function nodeSnippet({ tag, source }) {
  return `// reach.js — tell Reach about a new signup (fire-and-forget).
const crypto = require('node:crypto');

async function notifyReachNewUser(user, { fetchImpl = fetch } = {}) {
  const orgId = process.env.REACH_ORG_ID;
  const secret = process.env.REACH_WEBHOOK_SECRET;
  const url = process.env.REACH_INGEST_URL || 'https://www.studioanchor.app/api/contacts/ingest';
  if (!orgId || !secret) return { ok: false, skipped: true };

  const body = JSON.stringify({
    orgId,
    email: user.email,
    ...(user.firstName ? { firstName: user.firstName } : {}),
    source: ${JSON.stringify(source)},
    marketingOptIn: false,
    tags: [${JSON.stringify(tag)}],
  });
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DanceOS-Signature': signature },
        body,
      });
      if (res.ok) return { ok: true };
      if (res.status !== 429 && res.status < 500) {
        console.error('[reach] signup not accepted', res.status, await res.text().catch(() => ''));
        return { ok: false, status: res.status };
      }
    } catch (err) {
      if (attempt === 4) console.error('[reach] signup notify failed', err.message);
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
  }
  return { ok: false };
}

module.exports = { notifyReachNewUser };

// In the signup handler, AFTER the new account is saved:
//   notifyReachNewUser(newUser).catch(() => {});   // never await on the request path
`;
}

function pythonSnippet({ tag, source }) {
  return `# reach.py — tell Reach about a new signup. Run it off the request path
# (background task / thread / job queue) so signup never waits on Reach.
import hashlib, hmac, json, os, time
import urllib.request, urllib.error

def notify_reach_new_user(email, first_name=None):
    org_id = os.environ.get("REACH_ORG_ID")
    secret = os.environ.get("REACH_WEBHOOK_SECRET")
    url = os.environ.get("REACH_INGEST_URL", "https://www.studioanchor.app/api/contacts/ingest")
    if not org_id or not secret:
        return {"ok": False, "skipped": True}

    payload = {"orgId": org_id, "email": email, "source": ${JSON.stringify(source)},
               "marketingOptIn": False, "tags": [${JSON.stringify(tag)}]}
    if first_name:
        payload["firstName"] = first_name
    body = json.dumps(payload, separators=(",", ":")).encode()
    signature = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()

    for attempt in range(4):
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Content-Type": "application/json", "X-DanceOS-Signature": signature})
        try:
            with urllib.request.urlopen(req, timeout=10):
                return {"ok": True}
        except urllib.error.HTTPError as err:
            if err.code != 429 and err.code < 500:
                return {"ok": False, "status": err.code}
        except Exception:
            pass
        time.sleep(0.5 * 2 ** attempt)
    return {"ok": False}
`;
}

function buildSignupSnippets({ language = 'node', tag, source }) {
  const lang = language === 'python' ? 'python' : 'node';
  return {
    language: lang,
    file: lang === 'python' ? 'reach.py' : 'reach.js',
    source: lang === 'python' ? pythonSnippet({ tag, source }) : nodeSnippet({ tag, source }),
  };
}

module.exports = { buildSignupSnippets };
