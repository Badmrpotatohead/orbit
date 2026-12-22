export const attributionKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'];
const storageKey = 'orbit:first-touch';

// Keep the URL intact for Vercel Analytics. Storage restrictions never block signup.
export function captureAttribution(window) {
  const sanitize = (value) => typeof value === 'string' ? value.slice(0, 256) : null;
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(storageKey));
    if (saved && attributionKeys.every((key) => saved[key] === null || typeof saved[key] === 'string') && saved.utm_source) {
      return Object.fromEntries(attributionKeys.map((key) => [key, sanitize(saved[key])]));
    }
  } catch { /* Private browsing, blocked storage, or invalid prior data. */ }
  const query = new URLSearchParams(window.location.search);
  let source = 'direct';
  try { source = new URL(window.document.referrer).hostname || source; } catch { /* No referrer. */ }
  const values = Object.fromEntries(attributionKeys.map((key) => [key, sanitize(query.get(key)) || null]));
  values.utm_source ||= source;
  try { window.sessionStorage.setItem(storageKey, JSON.stringify(values)); } catch { /* Use in-memory attribution. */ }
  return values;
}

export function attachAttribution(form, attribution) {
  for (const key of attributionKeys) {
    let input = form.querySelector(`input[name="${key}"]`);
    if (!input) {
      input = form.ownerDocument.createElement('input');
      input.type = 'hidden';
      input.name = key;
      form.append(input);
    }
    input.value = attribution[key] || '';
  }
}
