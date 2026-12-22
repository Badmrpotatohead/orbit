// Shared tiktoken encodings. Vocabulary tables are large native/JS heaps;
// every caller must reuse these frozen process-wide singletons.

const encodings = new Map();
let tiktokenModulePromise = null;

function freezeTokenizer(encoding) {
  if (!encoding || typeof encoding !== 'object') return encoding;
  try { Object.freeze(encoding); } catch { /* some native encodings reject freeze */ }
  return encoding;
}

async function loadTiktoken() {
  if (!tiktokenModulePromise) {
    tiktokenModulePromise = import('tiktoken');
  }
  return tiktokenModulePromise;
}

export async function getSharedTokenizer(name = 'o200k_base') {
  const key = String(name || 'o200k_base');
  if (encodings.has(key)) return encodings.get(key);
  const mod = await loadTiktoken();
  let encoding;
  try {
    encoding = mod.get_encoding(key);
  } catch {
    if (key !== 'cl100k_base') return getSharedTokenizer('cl100k_base');
    throw new Error('tiktoken encodings o200k_base and cl100k_base are unavailable');
  }
  const shared = freezeTokenizer(encoding);
  encodings.set(key, shared);
  return shared;
}

export function peekSharedTokenizer(name = 'o200k_base') {
  return encodings.get(String(name || 'o200k_base')) || null;
}

export function sharedTokenizerCacheSize() {
  return encodings.size;
}
