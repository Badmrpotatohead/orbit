// Immutable saved datasets and job-owned copies of their image inputs.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { benchmarkDatasetsDir } from './paths.js';

const GRADERS = new Set(['exact_fields', 'nutrition', 'label_match', 'schema_only', 'rules', 'human', 'judge']);
const RULES = new Set(['max_chars', 'min_chars', 'max_words', 'forbid', 'require', 'max_count', 'human', 'json_keys', 'regex_absent_first_last_sentence', 'not_endswith', 'length']);
const hash = data => createHash('sha256').update(data).digest('hex');
const bundledRoot = fileURLToPath(new URL('./benchmark-datasets/haiku55-2026-10-07/', import.meta.url));

export function datasetAssetPath(root, value) {
  if (typeof value !== 'string' || !value.startsWith('assets/') || value.includes('\\') || value.includes(':')) throw new Error('dataset image path must be relative to assets/');
  const target = resolve(root, value);
  const rel = relative(resolve(root), target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('dataset image path escaped storage');
  if (existsSync(target)) {
    const real = relative(realpathSync(root), realpathSync(target));
    if (real.startsWith('..') || isAbsolute(real)) throw new Error('dataset image symlink escaped storage');
  }
  return target;
}

export function parseDatasetJsonl(jsonl) {
  const ids = new Set();
  const cases = String(jsonl).replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    let c;
    try { c = JSON.parse(line); } catch { throw new Error(`dataset line ${index + 1}: invalid JSON`); }
    if (!c || typeof c !== 'object' || typeof c.task !== 'string' || !c.task.trim() || typeof c.id !== 'string' || !c.id.trim()) throw new Error(`dataset line ${index + 1}: task and id required`);
    const key = JSON.stringify([c.task, c.id]);
    if (ids.has(key)) throw new Error(`duplicate dataset case ${c.task}/${c.id}`);
    ids.add(key);
    if (!GRADERS.has(c.grader)) throw new Error(`unknown dataset grader: ${c.grader}`);
    if (!['json', 'text'].includes(c.output) || !Number.isSafeInteger(c.max_tokens) || c.max_tokens < 1) throw new Error(`case ${c.id}: output and positive max_tokens required`);
    if (typeof c.system !== 'string' || !Array.isArray(c.messages) || !c.messages.length) throw new Error(`case ${c.id}: system and messages required`);
    for (const m of c.messages) {
      if (!['user', 'assistant', 'system'].includes(m.role)) throw new Error(`case ${c.id}: invalid message role`);
      if (typeof m.content === 'string') continue;
      if (!Array.isArray(m.content) || !m.content.length) throw new Error(`case ${c.id}: invalid message content`);
      for (const p of m.content) {
        if (p.type === 'image') datasetAssetPath(resolve('.'), p.path);
        else if (p.type !== 'text' || typeof p.text !== 'string') throw new Error(`case ${c.id}: invalid content part`);
      }
    }
    if (['exact_fields', 'nutrition', 'label_match'].includes(c.grader) && (!c.expected || typeof c.expected !== 'object')) throw new Error(`case ${c.id}: answer key required`);
    for (const r of c.grader_args?.rules || []) {
      if (!r.type) {
        r.type = { regex_absent: 'forbid', regex_present: 'require', judge: 'human' }[r.kind] || r.kind;
        if (r.pattern) r.regex = r.pattern;
        if (r.max != null) r.value = r.max;
      }
      if (!RULES.has(r.type)) throw new Error(`case ${c.id}: unknown rule ${r.type}`);
      if (r.regex) new RegExp(r.regex, r.flags ?? 'i');
    }
    return c;
  });
  if (!cases.length) throw new Error('dataset must contain cases');
  return cases;
}

export function saveBenchmarkDataset({ name, jsonl, assets = [] }, { dir = benchmarkDatasetsDir } = {}) {
  const cases = parseDatasetJsonl(jsonl);
  const images = new Map();
  for (const a of assets) {
    datasetAssetPath(dir, a.path);
    if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extname(a.path).toLowerCase())) throw new Error('unsupported dataset image format');
    if (images.has(a.path)) throw new Error('duplicate dataset asset');
    const bytes = Buffer.isBuffer(a.data) ? a.data : Buffer.from(String(a.data), 'base64');
    if (!bytes.length) throw new Error('empty dataset image');
    images.set(a.path, bytes);
  }
  for (const c of cases) for (const m of c.messages) for (const p of Array.isArray(m.content) ? m.content : []) {
    if (p.type === 'image' && !images.has(p.path)) throw new Error(`missing dataset image: ${p.path}`);
  }
  const normalized = cases.map(c => JSON.stringify(c)).join('\n') + '\n';
  const imageHashes = [...images].map(([path, data]) => [path, hash(data)]).sort((a, b) => a[0].localeCompare(b[0]));
  const id = hash(normalized + JSON.stringify(imageHashes));
  const target = join(dir, id);
  const metadata = { id, name: String(name || cases[0].task), caseCount: cases.length, tasks: [...new Set(cases.map(c => c.task))], imageHashes };
  if (!existsSync(target)) {
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `.import-${id}-${process.pid}`);
    mkdirSync(temp, { recursive: true });
    try {
      writeFileSync(join(temp, 'cases.jsonl'), normalized);
      for (const [path, data] of images) {
        const dest = datasetAssetPath(temp, path);
        mkdirSync(resolve(dest, '..'), { recursive: true });
        writeFileSync(dest, data);
      }
      writeFileSync(join(temp, 'metadata.json'), JSON.stringify(metadata, null, 2));
      renameSync(temp, target);
    } finally { if (existsSync(temp)) rmSync(temp, { recursive: true, force: true }); }
  }
  return JSON.parse(readFileSync(join(target, 'metadata.json'), 'utf8'));
}

export function importBenchmarkDatasetFolder(root, { dir = benchmarkDatasetsDir } = {}) {
  const saved = [];
  for (const file of readdirSync(join(root, 'datasets')).filter(f => f.endsWith('.jsonl'))) {
    const jsonl = readFileSync(join(root, 'datasets', file), 'utf8');
    if (file.endsWith('.incumbent.jsonl')) {
      const aux = join(dir, 'reference-outputs');
      mkdirSync(aux, { recursive: true });
      if (!existsSync(join(aux, file))) writeFileSync(join(aux, file), jsonl);
      continue;
    }
    const cases = parseDatasetJsonl(jsonl);
    const paths = new Set(cases.flatMap(c => c.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === 'image').map(p => p.path) : [])));
    saved.push(saveBenchmarkDataset({ name: file.replace(/\.jsonl$/, ''), jsonl,
      assets: [...paths].map(path => ({ path, data: readFileSync(datasetAssetPath(root, path)) })) }, { dir }));
  }
  return saved;
}

export function ensureBundledBenchmarkDatasets({ dir = benchmarkDatasetsDir } = {}) {
  const marker = join(dir, '.haiku55-imported');
  if (!existsSync(marker)) {
    importBenchmarkDatasetFolder(bundledRoot, { dir });
    writeFileSync(marker, 'Imported Oct 7 dataset bundle\n');
  }
}

export function listBenchmarkDatasets({ dir = benchmarkDatasetsDir } = {}) {
  ensureBundledBenchmarkDatasets({ dir });
  return readdirSync(dir).filter(id => /^[a-f0-9]{64}$/.test(id)).map(id => JSON.parse(readFileSync(join(dir, id, 'metadata.json'), 'utf8')));
}

export function getBenchmarkDataset(id, { dir = benchmarkDatasetsDir } = {}) {
  if (!/^[a-f0-9]{64}$/.test(String(id))) throw new Error('invalid dataset id');
  ensureBundledBenchmarkDatasets({ dir });
  const root = join(dir, id);
  if (!existsSync(root)) throw new Error('saved dataset not found');
  const metadata = JSON.parse(readFileSync(join(root, 'metadata.json'), 'utf8'));
  const source = readFileSync(join(root, 'cases.jsonl'), 'utf8');
  if (hash(source + JSON.stringify(metadata.imageHashes)) !== id) throw new Error('saved dataset integrity failure');
  for (const [path, expected] of metadata.imageHashes) if (hash(readFileSync(datasetAssetPath(root, path))) !== expected) throw new Error('dataset image integrity failure');
  return { ...metadata, cases: parseDatasetJsonl(source), root };
}

export function datasetMessages(c, datasetId, options) {
  const { root } = getBenchmarkDataset(datasetId, options);
  return c.messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : m.content.map(p => p.type === 'text' ? { type: 'text', text: p.text } : {
    type: 'image', data: readFileSync(datasetAssetPath(root, p.path)).toString('base64'),
    mimeType: { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }[extname(p.path).toLowerCase()] || 'image/jpeg',
  }) }));
}
