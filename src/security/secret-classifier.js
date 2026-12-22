// Pure credential classification. Callers supply bounded text from their own
// source authority; results never contain a candidate value or source line.
import { PATTERNS } from '../apollo/secret-scan.js';
import { createHash } from 'node:crypto';

const PLACEHOLDER = /(?:example|placeholder|sample|fixture|dummy|changeme|replace[-_ ]?me|redacted|masked|fake|not[-_ ]?a[-_ ]?real|your[-_ ]?(?:token|key|secret)|\[vault:|process\.env|import\.meta\.env|\$\{|\*{4,}|x{4,})/i;
const CREDENTIAL_NAME = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|credential|secret|bearer)/i;
const NON_SECRET_NAME = /(?:checksum|digest|hash|integrity|uuid|guid|public[_-]?key|signature|nonce)/i;

function entropy(value) {
  if (value.length < 16 || value.length > 2_000 || new Set(value).size < 6) return false;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  return [...counts.values()].reduce((sum, count) => { const p = count / value.length; return sum - p * Math.log2(p); }, 0) >= 2.5;
}
function credible(value) {
  return !PLACEHOLDER.test(value) && entropy(value) && !/^(?:0+|f+|a+|x+)$/i.test(value);
}
function publicFirebase(value, text) {
  return /^AIza[0-9A-Za-z_-]{35}$/.test(value)
    && ['authDomain', 'projectId', 'messagingSenderId', 'appId'].filter(marker => text.includes(marker)).length >= 2;
}
function lineAt(text, offset) { return text.slice(0, offset).split('\n').length; }
function jwtCredential(value) {
  if (PLACEHOLDER.test(value)) return false;
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]{8,}$/.test(part))) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Boolean(header.alg && header.alg !== 'none' && (payload.sub || payload.iss || payload.aud || payload.exp)
      && !PLACEHOLDER.test(JSON.stringify(payload)) && entropy(parts[2]));
  } catch { return false; }
}
function privateKeyEnd(text, index) {
  const tail = text.slice(index);
  const block = /^-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[^\n]*\r?\n((?:[A-Za-z0-9+/=]{16,}\r?\n?){1,})/.exec(tail);
  return block && block[1].replace(/\s+/g, '').length >= 64 && entropy(block[1].replace(/\s+/g, '')) ? index + block[0].length : null;
}
function knownEntries(input) {
  const entries = Array.isArray(input) ? input : input?.status === 'ready' ? input.entries : [];
  return (Array.isArray(entries) ? entries : []).map(entry => typeof entry === 'string' ? { value: entry, provider: 'configured', label: 'secret' } : entry)
    .filter(entry => typeof entry?.value === 'string' && entry.value.length >= 8);
}

export function classifySecrets({ text, relativePath = '', knownSecretsResult } = {}) {
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string') throw new TypeError('bounded text is required');
  if (Buffer.byteLength(text, 'utf8') > 8 * 1024 * 1024) throw new RangeError('text exceeds the existing introduction scan bound');
  const findings = [];
  const seen = new Set();
  const add = (ruleId, index, end = index + 1) => {
    const line = lineAt(text, index);
    const key = `${ruleId}\0${index}\0${end}`;
    if (!seen.has(key)) {
      seen.add(key);
      // Ordinal identity contains no value, digest of a value, or source text.
      // It distinguishes repeated same-line occurrences and survives line shifts.
      const ordinal = findings.filter(item => item.ruleId === ruleId).length;
      const evidenceHash = createHash('sha256').update(JSON.stringify({ ruleId, ordinal })).digest('hex');
      findings.push({ ruleId, line, endLine: lineAt(text, end - 1), evidenceHash });
    }
  };
  const known = knownEntries(knownSecretsResult);
  const knownRanges = [];
  for (const entry of known) {
    let offset = 0;
    while ((offset = text.indexOf(entry.value, offset)) >= 0) {
      knownRanges.push([offset, offset + entry.value.length]);
      add('known-secret', offset, offset + entry.value.length);
      offset += entry.value.length;
    }
  }
  const patterns = PATTERNS.filter(pattern => pattern.label !== 'orbit-path');
  for (const { re, label } of patterns) {
    const regex = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const match of text.matchAll(regex)) {
      const value = match[0]; const index = match.index;
      if (label === 'google-api-key' && publicFirebase(value, text)) continue;
      if (knownRanges.some(([start, end]) => index < end && index + value.length > start)) continue;
      if (index > 0 && /[A-Za-z0-9_]/.test(text[index - 1]) && /^(?:sk-key|aws-access-key|github-|slack-|stripe-|google-)/.test(label)) continue;
      const privateEnd = label === 'private-key-header' ? privateKeyEnd(text, index) : null;
      if (label === 'private-key-header' ? privateEnd
        : label === 'jwt' ? jwtCredential(value)
          : credible(label === 'bearer-token' ? value.replace(/^Bearer\s+/i, '') : label === 'env-style-secret' ? value.replace(/^[^=]+=/, '').replace(/^['"]|['"]$/g, '').trim() : value)) {
        add(label, index, privateEnd || index + value.length);
      }
    }
  }
  // Named assignments cover common source/config syntaxes in every text file.
  // Entropy only raises confidence after a credential name and assignment exist.
  const assignment = /\b([A-Za-z][A-Za-z0-9_-]{2,})\s*(?:=|:)\s*['"]?([A-Za-z0-9_+\-/=]{16,})['"]?/g;
  for (const match of text.matchAll(assignment)) {
    const name = match[1]; const value = match[2];
    const assigned = match[0].slice(match[0].search(/[:=]/) + 1).trim();
    const bareLiteralContext = /^[A-Z][A-Z0-9_]*$/.test(name) || /[_-]/.test(name);
    const looksLikeReference = !/^['"]/.test(assigned) && !bareLiteralContext && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value);
    if (CREDENTIAL_NAME.test(name) && !NON_SECRET_NAME.test(name) && !looksLikeReference && credible(value) && !publicFirebase(value, text)) add('credential-assignment', match.index, match.index + match[0].length);
  }
  return { findings, knownSecretEnrichment: knownSecretsResult?.status === 'ready' || Array.isArray(knownSecretsResult) ? 'ran' : 'unavailable' };
}
