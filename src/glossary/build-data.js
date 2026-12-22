// ============================================================
// Orbit Glossary — build script (Subtask A)
// ============================================================
//
// Reads `context/orbit-glossary-v1.md`, parses it via parser.js,
// writes deterministic JSON to `src/glossary/data/glossary.json`.
//
// Run via:
//   node src/glossary/build-data.js
//
// The output file is committed so runtime never has to parse the
// markdown corpus. Re-run this script whenever the corpus changes
// (CI can verify the output is in sync via `--check`).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlossaryStrict } from './parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SOURCE_PATH = path.join(PROJECT_ROOT, 'context', 'orbit-glossary-v1.md');
const OUTPUT_PATH = path.join(__dirname, 'data', 'glossary.json');

function stableStringify(obj, indent = 2) {
  // Deterministic JSON — keys sorted, arrays kept in insertion order.
  const seen = new WeakSet();
  const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      if (seen.has(value)) return null;
      seen.add(value);
      const sorted = {};
      for (const key of Object.keys(value).sort()) {
        sorted[key] = sortKeys(value[key]);
      }
      return sorted;
    }
    return value;
  };
  return JSON.stringify(sortKeys(obj), null, indent) + '\n';
}

export async function buildGlossaryData({ check = false } = {}) {
  const markdown = await fs.readFile(SOURCE_PATH, 'utf8');
  const { entries, errors } = parseGlossaryStrict(markdown);

  // The corpus still owns definitions. The JSON owns editorial Orbit relations,
  // which are shared by the in-app bundle and the public docs export.
  try {
    const existing = JSON.parse(await fs.readFile(OUTPUT_PATH, 'utf8'));
    const relations = new Map(existing.entries.map((entry) => [entry.slug, entry.fullEntry?.orbitRelation]));
    for (const entry of entries) {
      const relation = relations.get(entry.slug);
      if (relation) entry.fullEntry.orbitRelation = relation;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sourcePath: 'context/orbit-glossary-v1.md',
    entryCount: entries.length,
    parseErrors: errors,
    entries,
  };

  // Deterministic content excludes the timestamp so re-builds are stable.
  const stableContent = stableStringify({ ...payload, generatedAt: null });

  if (check) {
    let existing = '';
    try {
      existing = await fs.readFile(OUTPUT_PATH, 'utf8');
    } catch (_err) {
      throw new Error(`buildGlossaryData --check: ${OUTPUT_PATH} does not exist; run without --check first.`);
    }
    const existingNormalized = stableStringify({
      ...JSON.parse(existing),
      generatedAt: null,
    });
    if (existingNormalized !== stableContent) {
      throw new Error(
        `buildGlossaryData --check: ${OUTPUT_PATH} is stale. Re-run \`node src/glossary/build-data.js\`.`
      );
    }
    return { entries, errors, changed: false };
  }

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, stableContent, 'utf8');
  return { entries, errors, changed: true };
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  const args = new Set(process.argv.slice(2));
  buildGlossaryData({ check: args.has('--check') })
    .then((result) => {
      const action = args.has('--check') ? 'verified' : 'wrote';
      // eslint-disable-next-line no-console
      console.log(
        `[glossary] ${action} ${result.entries.length} entries; ${result.errors.length} parse errors`
      );
      if (result.errors.length > 0 && process.env.GLOSSARY_VERBOSE) {
        // eslint-disable-next-line no-console
        for (const err of result.errors) console.log(`  - ${err.term || '(no term)'} :: ${err.issue} (line ${err.line})`);
      }
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[glossary] build failed: ${err.message}`);
      process.exit(1);
    });
}
