export function parseApolloCTAs(messageText) {
  const src = String(messageText == null ? '' : messageText);
  const ctaRegex = /\[CTA:([a-z0-9_-]+)\|([^\]\n]+)\]/g;
  const found = [];
  const cleanText = src.replace(ctaRegex, (_match, id, label) => {
    found.push({ id, label: String(label).trim() });
    return '';
  });

  const seenIds = new Set();
  const unique = [];
  for (let i = found.length - 1; i >= 0; i--) {
    if (!seenIds.has(found[i].id)) {
      seenIds.add(found[i].id);
      unique.unshift(found[i]);
    }
  }

  return { cleanText: cleanText.trim(), ctaButtons: unique };
}
