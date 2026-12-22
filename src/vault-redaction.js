// Exact-match vault secret redaction shared by MCP responses and persistence
// boundaries. Values are registered by src/vault.js whenever the decrypted
// vault cache is loaded or saved.

let vaultEntries = [];

// The vault is also used as a plain key/value store for app state (plugin flags such
// as `tray-introduced: true`, `last-selected: orbit-discord`), so its values are NOT
// all secrets. Registering those as redaction targets rewrote ordinary words across
// every MCP response — `"queued": true` became `"queued": [VAULT:...]`. A value that
// cannot plausibly be a secret must never enter the corpus.
//
// Trade-off, stated plainly: this under-redacts a genuinely short secret rather than
// over-redacting common text. Over-redaction corrupts every response systemically;
// under-redaction of a <12-char value is bounded, and secrets should reach processes
// via vaultEnv injection rather than by appearing in tool output at all.
export const MIN_SECRET_LENGTH = 12;
const NON_SECRET_LITERALS = new Set([
  'true', 'false', 'null', 'undefined', 'none', 'nan', 'yes', 'no',
  'on', 'off', 'enabled', 'disabled', 'dismissed',
]);

export function isRedactableSecretValue(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length < MIN_SECRET_LENGTH) return false;
  if (NON_SECRET_LITERALS.has(v.toLowerCase())) return false;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return false; // pure number

  // Known secret token prefixes are always secrets
  if (/^(?:sk[_-]|ghp[_-]|gho[_-]|rpa[_-]|xai[_-]|hf[_-]|AIza)/i.test(v)) return true;

  // Plain lower-case hyphenated slugs (e.g. orbit-discord, orbit-plugins).
  //
  // Digits are excluded DELIBERATELY. This predicate is the gate in
  // normalizeEntries, so returning false does not merely skip a match -- it
  // DELETES the entry from the redaction list, and every later occurrence of
  // that value is emitted in full. A registered secret can be slug-shaped
  // (measured: 'relay-token-6408' and 'oauth-secret-6408' both matched the
  // digit-permitting form of this rule and leaked unredacted through
  // redactVaultToolResult). Human-readable identifiers do not carry digit
  // segments; credential material routinely does. Narrower is the safe
  // direction here: the worst case is redacting a slug, never leaking a key.
  if (/^[a-z]{1,20}(?:-[a-z]{1,20})+$/.test(v) && v.length <= 30) return false;

  // Usernames or single-word title-case identifiers without digits (e.g. Badmrpotatohead)
  if (/^[A-Z][a-z0-9]+$/.test(v) && !/\d/.test(v)) return false;

  return true;
}

function normalizeEntries(entries) {
  const byValue = new Map();
  for (const entry of entries || []) {
    const value = typeof entry?.value === 'string' ? entry.value : '';
    const service = String(entry?.service || '').trim().toLowerCase();
    if (!value || !service || byValue.has(value)) continue;
    if (!isRedactableSecretValue(value)) continue;
    byValue.set(value, { service, value });
  }
  return [...byValue.values()].sort((a, b) => (
    b.value.length - a.value.length || a.service.localeCompare(b.service)
  ));
}

export function setVaultRedactionEntries(entries) {
  vaultEntries = normalizeEntries(entries);
  return vaultEntries.length;
}

export function getVaultRedactionEntries() {
  return vaultEntries.map((entry) => ({ ...entry }));
}

function preparedEntries(entries, exemptServices = []) {
  const prepared = entries === vaultEntries ? vaultEntries : normalizeEntries(entries);
  const exemptions = new Set((exemptServices || []).map((service) => String(service || '').trim().toLowerCase()));
  return exemptions.size ? prepared.filter((entry) => !exemptions.has(entry.service)) : prepared;
}

export function countVaultSecretMatches(text, entries = vaultEntries) {
  const source = String(text ?? '');
  const counts = {};
  let total = 0;
  for (const { service, value } of preparedEntries(entries)) {
    let count = 0;
    let offset = 0;
    while (value && offset <= source.length - value.length) {
      const index = source.indexOf(value, offset);
      if (index === -1) break;
      count += 1;
      offset = index + value.length;
    }
    if (!count) continue;
    counts[service] = (counts[service] || 0) + count;
    total += count;
  }
  return { total, services: counts };
}

function redactPlainText(text, prepared) {
  let output = String(text ?? '');
  for (const { service, value } of prepared) {
    if (!output.includes(value)) continue;
    output = output.split(value).join(`[VAULT:${service}]`);
  }
  return output;
}

// Walk a parsed JSON tree, rewriting STRING VALUES only. Keys, booleans, numbers,
// null and the JSON structure itself are never touched. A secret embedded inside a
// larger string (a log line, an error message) is still replaced in place, which is
// the case redaction actually exists for.
function redactStructured(node, prepared) {
  if (typeof node === 'string') return redactPlainText(node, prepared);
  if (Array.isArray(node)) return node.map((child) => redactStructured(child, prepared));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(node)) out[key] = redactStructured(child, prepared);
    return out; // key is copied verbatim — never redacted
  }
  return node; // boolean / number / null pass through untouched
}

export function redactVaultSecrets(text, entries = vaultEntries, { exemptServices = [] } = {}) {
  const source = String(text ?? '');
  const prepared = preparedEntries(entries, exemptServices);
  if (!prepared.length || !source) return source;
  // Structural path for JSON payloads. Blind string replacement over serialized JSON
  // rewrote structural tokens and non-string literals — turning `"queued": true` into
  // `"queued": [VAULT:...]`, which is not valid JSON. That corruption then made the
  // downstream truncator's JSON.parse throw, silently degrading it to plain-text
  // handling. Redacting the parsed tree keeps the document well-formed by construction.
  const head = source.trimStart();
  if (head.startsWith('{') || head.startsWith('[')) {
    try {
      const parsed = JSON.parse(source);
      if (parsed && typeof parsed === 'object') {
        const indent = /\n[ \t]/.test(source) ? 2 : 0; // preserve pretty vs compact
        return JSON.stringify(redactStructured(parsed, prepared), null, indent);
      }
    } catch { /* not JSON after all — fall through to text redaction */ }
  }
  return redactPlainText(source, prepared);
}

export function redactVaultToolResult(handlerResult, { allowUnmasked = false, exemptServices = [] } = {}) {
  if (allowUnmasked || !handlerResult || !Array.isArray(handlerResult.content)) return handlerResult;
  let changed = false;
  const content = handlerResult.content.map((item) => {
    if (!item || item.type !== 'text') return item;
    const text = redactVaultSecrets(item.text, vaultEntries, { exemptServices });
    if (text === String(item.text ?? '')) return item;
    changed = true;
    return { ...item, text };
  });
  return changed ? { ...handlerResult, content } : handlerResult;
}
