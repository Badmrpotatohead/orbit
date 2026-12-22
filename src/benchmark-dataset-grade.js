// Deterministic case grading, adapted from the Oct 7 standalone harness.
// Scores are fractions; human/judge cases remain explicitly ungraded.
export function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const cands = [];
  if (fenced) cands.push(fenced[1]);
  cands.push(text);
  for (const s of cands) {
    try { return JSON.parse(s.trim()); } catch {}
    const start = s.search(/[[{]/);
    if (start < 0) continue;
    const open = s[start], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { break; } }
    }
  }
  return null;
}

const get = (obj, p) => (p == null ? obj : String(p).split('.').reduce((o, k) => (o == null ? o : o[k]), obj));
function firstNum(obj, paths) {
  for (const p of [].concat(paths || [])) { const raw = get(obj, p); const v = Number(raw); if (raw != null && raw !== '' && Number.isFinite(v)) return v; }
  return null;
}

// minimal JSON-schema check: type, required, properties, items, enum, maxLength, minLength, pattern
export function schemaErrors(v, s, at = '$') {
  if (!s) return [];
  const errs = [];
  const t = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
  const want = [].concat(s.type || []);
  if (want.length && !want.some(w => w === t || (w === 'integer' && Number.isInteger(v)) || (w === 'number' && t === 'number'))) return [`${at}: type ${t} != ${want}`];
  if (s.enum && !s.enum.some(value => JSON.stringify(value) === JSON.stringify(v))) errs.push(`${at}: not in enum`);
  if (t === 'string') {
    if (s.maxLength != null && v.length > s.maxLength) errs.push(`${at}: length ${v.length} > ${s.maxLength}`);
    if (s.minLength != null && v.length < s.minLength) errs.push(`${at}: length ${v.length} < ${s.minLength}`);
    if (s.pattern && !new RegExp(s.pattern).test(v)) errs.push(`${at}: pattern`);
  }
  if (t === 'object') {
    for (const r of s.required || []) if (!Object.hasOwn(v, r)) errs.push(`${at}.${r}: missing`);
    for (const [k, ps] of Object.entries(s.properties || {})) if (Object.hasOwn(v, k)) errs.push(...schemaErrors(v[k], ps, `${at}.${k}`));
    if (s.additionalProperties === false) for (const key of Object.keys(v)) if (!Object.hasOwn(s.properties || {}, key)) errs.push(`${at}.${key}: additional property`);
  }
  if (t === 'array' && s.items) v.forEach((x, i) => errs.push(...schemaErrors(x, s.items, `${at}[${i}]`)));
  return errs;
}

function norm(x) { return String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

function checkRules(text, json, rules = []) {
  const fails = [];
  for (const r of rules) {
    const target = r.field ? String((json ? get(json, r.field) : (r.field === 'message' ? text : '')) ?? '') : text || '';
    const re = r.regex ? new RegExp(r.regex, r.flags ?? 'i') : null;
    const n = re ? (target.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) || []).length : 0;
    let ok = true;
    switch (r.type) {
      case 'max_chars': ok = target.length <= r.value; break;
      case 'min_chars': ok = target.length >= r.value; break;
      case 'forbid': ok = n === 0; break;
      case 'require': ok = n > 0; break;
      case 'max_count': ok = n <= r.value; break;
      case 'max_words': ok = target.split(/\s+/).filter(Boolean).length <= r.value; break;
      case 'json_keys': ok = json != null && (r.keys || []).every(k => Object.hasOwn(json, k)); break;
      case 'regex_absent_first_last_sentence': {
        const sentences = target.split(/(?<=[.!?])\s+/).filter(Boolean);
        ok = !re.test(sentences[0] || '') && !re.test(sentences.at(-1) || ''); break;
      }
      case 'not_endswith': ok = !target.trim().endsWith(r.suffix); break;
      case 'length': ok = (r.min_chars == null || target.length >= r.min_chars)
        && (r.max_chars == null || target.length <= r.max_chars)
        && (r.max_paragraphs == null || target.split(/\n\s*\n/).filter(Boolean).length <= r.max_paragraphs); break;
      default: continue; // human-only rule
    }
    if (!ok) fails.push(r.id || `${r.type}:${r.regex || r.value}`);
  }
  return fails;
}

export function gradeDatasetReply(rec, c) {
  const g = { ok: !rec.error, empty: !rec.error && !String(rec.text || '').trim(), refusal: /^(refusal|content_filter|safety)$/i.test(String(rec.stop)), truncated: /max_tokens|incomplete|length/i.test(String(rec.stop)), grader: c.grader };
  if (!g.ok || g.empty || g.truncated || g.refusal) return { ...g, valid: false, score: 0 };
  // a reply cut off by the token cap is a failed call even if a fragment parses
  const json = c.output === 'json' && !g.truncated ? extractJson(rec.text) : null;
  g.parsed = c.output === 'json' ? json != null : true;
  g.valid = c.output === 'json' ? json != null && schemaErrors(json, c.json_schema).length === 0 : true;
  if (c.output === 'json' && json != null) g.schemaErrors = schemaErrors(json, c.json_schema).slice(0, 5);
  const a = c.grader_args || {};
  g.humanRulesPending = (a.rules || []).filter(r => r.type === 'human').length;
  switch (c.grader) {
    case 'exact_fields': {
      const fields = a.fields || Object.keys(c.expected || {});
      let hit = 0;
      g.fieldResults = {};
      for (const f of fields) {
        const exp = get(c.expected, f), got = get(json, (a.paths || {})[f] ?? f);
        const tol = (a.tolerance || {})[f];
        let ok;
        if (got == null || exp == null) ok = false;
        else if (typeof exp === 'number' && tol != null) ok = Math.abs(Number(got) - exp) <= (tol < 1 ? Math.abs(exp) * tol : tol);
        else if (Array.isArray(exp)) ok = exp.map(norm).includes(norm(got));
        else ok = norm(got) === norm(exp);
        g.fieldResults[f] = ok; if (ok) hit++;
      }
      g.score = fields.length ? hit / fields.length : 0; break;
    }
    case 'nutrition': {
      const e = c.expected, p = a.paths || {};
      const errs = {};
      for (const k of ['calories', 'protein_g', 'fat_g', 'carbs_g']) {
        if (e[k] == null) continue;
        const got = firstNum(json, p[k] || [k]);
        errs[k] = got == null ? null : (got - e[k]);
      }
      g.nutrition = errs;
      g.calPctErr = errs.calories == null ? null : Math.abs(errs.calories) / Math.max(1, e.calories);
      g.score = g.calPctErr == null ? 0 : Math.max(0, 1 - g.calPctErr);
      break;
    }
    case 'label_match': {
      const got = c.output === 'text' ? rec.text : get(json, a.field);
      const exp = get(c.expected, a.expected_field || a.field);
      const map = a.equivalents || {};
      const canon = (x) => norm(map[norm(x)] ?? x);
      g.got = got; g.exp = exp;
      g.score = got != null && exp != null && canon(got) === canon(exp) ? 1 : 0; break;
    }
    case 'rules': {
      g.ruleFails = checkRules(rec.text, json, a.rules);
      const n = (a.rules || []).filter(r => r.type !== 'human').length || 1;
      g.score = 1 - g.ruleFails.length / n; break;
    }
    case 'schema_only': {
      g.ruleFails = checkRules(rec.text, json, a.rules);
      g.score = g.valid && g.ruleFails.length === 0 ? 1 : 0; break;
    }
    default: g.score = null;
  }
  if (!g.valid) g.score = 0;
  return g;
}
