// Orbit demo mode (mobile) — Captures. Owner: mobile workstream. Synthetic data only.
//
// Captures.tsx reads /api/captures* with fetch (answered here) but shows the pictures through plain
// <img src="/api/captures/:id/thumb?token=..."> tags and uploads through XMLHttpRequest. Neither goes
// through window.fetch, so two small hooks keep everything in the page:
//   - <img> src rewrite: /api/captures/:id/(thumb|file) becomes a generated SVG "screenshot" (or, for
//     a picture the visitor added in the demo, a blob: URL of their own file, which never leaves the page)
//   - XHR: POST /api/captures/upload and /share-target/save are answered locally with a simulated success
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const fx = demo.fixtures;
  const mins = (m) => new Date(Date.now() - m * 60000).toISOString();
  const notFound = () => ({ __status: 404, __body: { error: 'Capture not found in this demo' } });

  // ── generated screenshots ────────────────────────────────────────────────
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const bar = (x, y, w, h, fill, r = 6, op = 1) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" opacity="${op}"/>`;
  function art(variant, accent, title) {
    const dark = variant === 'dark-sheet' || variant === 'json';
    const bg = dark ? '#16171a' : '#f7f4ee';
    const ink = dark ? '#f2efe9' : '#2a2117';
    const soft = dark ? '#262a31' : '#ffffff';
    const line = dark ? '#343a45' : '#e4dccb';
    let body = '';
    switch (variant) {
      case 'form-error':
        body = [0, 1, 2].map((i) => bar(24, 150 + i * 92, 312, 52, soft, 10) + `<rect x="24" y="${150 + i * 92}" width="312" height="52" rx="10" fill="none" stroke="${i === 1 ? '#d64545' : line}" stroke-width="${i === 1 ? 2 : 1}"/>`).join('')
          + bar(24, 212, 170, 8, '#d64545', 4, 0.9) + bar(24, 440, 312, 50, accent, 12);
        break;
      case 'dark-sheet':
        body = bar(0, 250, 360, 390, soft, 22) + bar(150, 262, 60, 5, line, 3)
          + [0, 1, 2, 3].map((i) => bar(24, 296 + i * 64, 160, 10, ink, 5, 0.85) + bar(24, 316 + i * 64, 110, 8, ink, 4, 0.35) + bar(282, 300 + i * 64, 52, 28, i % 2 ? accent : '#4a5166', 14)).join('');
        break;
      case 'json':
        body = Array.from({ length: 13 }, (_, i) => bar(24 + (i % 3) * 14, 150 + i * 32, 80 + ((i * 53) % 190), 9, i % 4 === 0 ? accent : ink, 4, i % 4 === 0 ? 0.9 : 0.4)).join('');
        break;
      case 'banner':
        body = bar(16, 140, 328, 64, '#fdf2d8', 12) + bar(32, 158, 190, 10, '#8a5a12', 5, 0.8) + bar(32, 178, 140, 8, '#8a5a12', 4, 0.4) + bar(262, 158, 66, 28, '#8a5a12', 14)
          + [0, 1, 2, 3, 4].map((i) => bar(16, 228 + i * 70, 328, 58, soft, 12) + bar(32, 244 + i * 70, 150, 9, ink, 4, 0.8) + bar(32, 262 + i * 70, 230, 8, ink, 4, 0.3)).join('');
        break;
      case 'grid':
        body = [0, 1, 2, 3, 4, 5].map((i) => bar(16 + (i % 2) * 168, 140 + Math.floor(i / 2) * 150, 160, 118, line, 12) + bar(16 + (i % 2) * 168, 266 + Math.floor(i / 2) * 150, 100, 9, ink, 4, 0.6)).join('');
        break;
      case 'error':
        body = `<circle cx="180" cy="250" r="54" fill="${accent}" opacity=".18"/><text x="180" y="266" text-anchor="middle" font-size="44" font-weight="700" font-family="system-ui" fill="${accent}">429</text>`
          + bar(70, 340, 220, 12, ink, 6, 0.8) + bar(100, 366, 160, 9, ink, 4, 0.35) + bar(110, 430, 140, 44, accent, 22);
        break;
      case 'cart':
        body = [0, 1, 2].map((i) => bar(16, 140 + i * 96, 328, 84, soft, 12) + bar(28, 152 + i * 96, 60, 60, line, 10) + bar(104, 160 + i * 96, 140, 10, ink, 5, 0.8) + bar(104, 180 + i * 96, 80, 8, ink, 4, 0.35) + bar(288, 160 + i * 96, 40, 18, accent, 9)).join('')
          + bar(16, 452, 328, 54, accent, 14);
        break;
      case 'empty':
        body = `<circle cx="180" cy="270" r="64" fill="${accent}" opacity=".14"/>` + bar(140, 250, 80, 40, accent, 20, 0.5) + bar(80, 370, 200, 12, ink, 6, 0.7) + bar(104, 394, 152, 9, ink, 4, 0.3);
        break;
      default: // list
        body = [0, 1, 2, 3, 4, 5].map((i) => bar(16, 140 + i * 74, 328, 62, soft, 12) + bar(32, 156 + i * 74, 160 + ((i * 37) % 80), 10, ink, 5, 0.8) + bar(32, 176 + i * 74, 220, 8, ink, 4, 0.3) + (i === 1 ? bar(250, 140 + 74, 94, 62, '#d64545', 12, 0.9) : '')).join('');
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640" width="360" height="640">`
      + `<rect width="360" height="640" fill="${bg}"/>`
      + `<rect width="360" height="44" fill="${dark ? '#0f1013' : '#efe9dc'}"/>` + bar(16, 16, 36, 9, ink, 4, 0.55) + bar(300, 16, 44, 9, ink, 4, 0.55)
      + `<rect y="44" width="360" height="64" fill="${accent}"/>`
      + `<text x="20" y="84" font-family="system-ui,Segoe UI,sans-serif" font-size="19" font-weight="700" fill="#fff">${esc(title).slice(0, 30)}</text>`
      + body + `</svg>`;
  }
  const svgUri = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  // ── data ─────────────────────────────────────────────────────────────────
  const A = { web: '#0EA5E9', api: '#F59E0B', notes: '#10B981' };
  const seed = [
    ['checkout-address-error', 'Checkout address error', 'mobile', 'acme-web', 18, ['bug', 'checkout'], 'Inline validation message shows under the wrong field on small screens.', 'form-error', A.web],
    ['settings-sheet-dark', 'Settings sheet (dark)', 'desktop', 'acme-web', 52, ['design'], 'Reference for #143: the sheet needs its own dark surface tokens.', 'dark-sheet', A.web],
    ['orders-cursor-response', 'Orders API response', 'clipboard', 'acme-api', 130, ['api'], 'Cursor pagination payload from staging.', 'json', A.api],
    ['sync-conflict-banner', 'Sync conflict banner', 'share', 'pocket-notes', 250, ['sync'], 'Shared from the Android build.', 'banner', A.notes],
    ['product-grid-skeleton', 'Product grid skeleton', 'upload', 'acme-web', 60 * 26, ['loading'], '', 'grid', A.web],
    ['rate-limit-429', 'Rate limit 429 page', 'mobile', 'acme-api', 60 * 27, ['bug'], 'Looks fine, but Retry-After is not shown.', 'error', A.api],
    ['note-list-swipe', 'Note list swipe', 'photo_library', 'pocket-notes', 60 * 49, ['ux'], 'Swipe target for the archive action.', 'list', A.notes],
    ['cart-badge-count', 'Cart badge count', 'mobile', 'acme-web', 60 * 74, ['bug'], 'Badge did not update after changing the quantity.', 'cart', A.web],
    ['wishlist-empty-state', 'Wishlist empty state', 'share', 'acme-web', 60 * 99, ['design'], '', 'empty', A.web],
    ['webhook-delivery-log', 'Webhook delivery log', 'desktop', 'acme-api', 60 * 120, ['api', 'webhooks'], 'Retries are spaced as designed.', 'json', A.api],
  ];
  const caps = (S.mobileCaptures = S.mobileCaptures || seed.map(([id, label, source, project, m, tags, notes, variant, accent], i) => ({
    id: `cap-${id}`, originalFilename: `${id}.png`, filename: `${id}.png`, label, source, project, capturedAt: mins(m), savedAt: mins(m - 0.5), createdAt: mins(m),
    fileSize: 180000 + ((i * 73331) % 420000), tags, notes, ext: 'png', _variant: variant, _accent: accent,
  })));
  const publicCap = (c) => { const { _variant, _accent, _blob, ...rest } = c; return rest; };
  const byId = (id) => caps.find((c) => c.id === decodeURIComponent(id));
  const blobs = (S.mobileCaptureBlobs = S.mobileCaptureBlobs || new Map());

  fx['GET /api/captures/token'] = { token: 'demo-upload-token' };
  fx['GET /api/captures'] = () => ({ captures: caps.slice().sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt)).map(publicCap), total: caps.length, limit: 60 });
  fx['GET /api/captures/stats'] = () => ({ total: caps.length, bySource: {}, totalBytes: caps.reduce((a, c) => a + (c.fileSize || 0), 0) });
  demo.route('GET', /^\/api\/captures\/([^/]+)$/, (ctx) => { const c = byId(ctx.match[1]); return c ? publicCap(c) : notFound(); });
  demo.route('PATCH', /^\/api\/captures\/([^/]+)$/, (ctx) => {
    const c = byId(ctx.match[1]);
    if (!c) return notFound();
    const b = ctx.body || {};
    if (Array.isArray(b.tags)) c.tags = b.tags.map(String);
    if (typeof b.notes === 'string') c.notes = b.notes;
    if (typeof b.label === 'string') c.label = b.label;
    return publicCap(c);
  });
  demo.route('DELETE', /^\/api\/captures\/([^/]+)$/, (ctx) => { const i = caps.findIndex((c) => c.id === decodeURIComponent(ctx.match[1])); if (i >= 0) caps.splice(i, 1); return { ok: true }; });

  // ── <img> hook ───────────────────────────────────────────────────────────
  const IMG = /\/api\/captures\/([^/?#]+)\/(?:thumb|file)(?:[?#].*)?$/;
  function imageFor(url) {
    const m = String(url).match(IMG);
    if (!m) return null;
    const id = decodeURIComponent(m[1]);
    if (blobs.has(id)) return blobs.get(id);
    const c = byId(id);
    return svgUri(art(c ? c._variant : 'list', c ? c._accent : '#8d4b00', c ? c.label : 'Capture'));
  }
  const proto = HTMLImageElement.prototype;
  const srcDesc = Object.getOwnPropertyDescriptor(proto, 'src');
  if (srcDesc && srcDesc.set) {
    Object.defineProperty(proto, 'src', { configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get, set(v) { srcDesc.set.call(this, imageFor(v) || v); } });
  }
  const realSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function demoSetAttribute(name, value) {
    if (this instanceof HTMLImageElement && String(name).toLowerCase() === 'src') { const r = imageFor(value); if (r) return realSetAttribute.call(this, name, r); }
    return realSetAttribute.call(this, name, value);
  };

  // ── XHR hook: uploads stay in the page ───────────────────────────────────
  const UPLOAD = /\/(api\/captures\/upload|share-target\/save)(?:[?#].*)?$/;
  const XHR = XMLHttpRequest.prototype;
  const realOpen = XHR.open;
  const realSend = XHR.send;
  XHR.open = function demoOpen(method, url, ...rest) {
    this.__demoUpload = UPLOAD.test(String(url)) && String(method).toUpperCase() === 'POST';
    return realOpen.call(this, this.__demoUpload ? 'GET' : method, this.__demoUpload ? 'about:blank' : url, ...rest);
  };
  XHR.send = function demoSend(body) {
    if (!this.__demoUpload) return realSend.call(this, body);
    const xhr = this;
    let file = null;
    try { if (body instanceof FormData) file = body.get('image') || body.get('file'); } catch { /* none */ }
    const total = (file && file.size) || 200000;
    let sentPct = 0;
    const tick = setInterval(() => {
      sentPct += 24;
      const loaded = Math.min(total, Math.round((sentPct / 100) * total));
      try { if (xhr.upload && typeof xhr.upload.onprogress === 'function') xhr.upload.onprogress({ lengthComputable: true, loaded, total }); } catch { /* ignore */ }
      if (sentPct < 100) return;
      clearInterval(tick);
      const id = `cap-demo-${Date.now().toString(36)}`;
      // POST /api/captures/upload saves with { source: 'mobile' } and a capture-<timestamp>.jpg name (src/routes/captures.js)
      const saved = `capture-${Date.now()}.jpg`;
      caps.unshift({ id, originalFilename: saved, filename: saved, label: null, source: 'mobile', project: null,
        capturedAt: mins(0), savedAt: mins(0), createdAt: mins(0), fileSize: total, tags: ['demo'], notes: 'Uploaded in the demo. This picture never left your device.', ext: 'jpg', _variant: 'list', _accent: '#8d4b00' });
      try { if (file instanceof Blob) blobs.set(id, URL.createObjectURL(file)); } catch { /* keep the generated picture */ }
      Object.defineProperty(xhr, 'status', { value: 200, configurable: true });
      Object.defineProperty(xhr, 'responseText', { value: JSON.stringify({ ok: true, id, demo: true }), configurable: true });
      demo.log.writes.push({ key: 'XHR POST /api/captures/upload', at: Date.now() });
      if (typeof xhr.onload === 'function') xhr.onload(new Event('load'));
    }, 120);
  };
  demo.mobile.captureArt = (variant, accent, title) => svgUri(art(variant, accent, title));
})();
