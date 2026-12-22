import { lstat, realpath } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  BENCHMARK_ARTIFACT_BASE_DIR, benchmarkJobArtifactRoot, assertStrictContainment,
  assertOwnedDirectory, openReadNoFollow,
} from './benchmark-artifacts.js';
import { detectMediaContainer, isMediaArtifactAcceptable } from './benchmark-media-verify.js';

// Single ranges only. Malformed, multiple and unsatisfiable ranges fail closed.
export function mediaByteRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) throw new Error('Invalid range');
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ([first, last].some((n) => n !== null && !Number.isSafeInteger(n))) throw new Error('Invalid range');
  const start = first === null ? Math.max(0, size - last) : first;
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  if (start < 0 || start >= size || end < start) throw new Error('Unsatisfiable range');
  return { start, end };
}

async function openArtifact(jobId, artifact, baseDir) {
  // Never use filePath: only the archived relative path owned by this run.
  const parts = typeof artifact?.path === 'string' ? artifact.path.split('/') : [];
  if (parts.length < 2 || parts.some((part) => !part || part === '.' || part === '..'
    || /[\\<>:"|?*\u0000-\u001f\u007f]/.test(part) || /[. ]$/.test(part))) throw new Error('Unsafe path');
  const base = await realpath(baseDir);
  const root = benchmarkJobArtifactRoot(jobId, base);
  await assertOwnedDirectory(root, 'Artifact root');
  assertStrictContainment(base, await realpath(root), 'Artifact root');
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    await assertOwnedDirectory(parent, 'Artifact directory');
    if (relative(resolve(parent), await realpath(parent)) !== '') throw new Error('Changed artifact directory');
  }
  const path = join(parent, parts.at(-1));
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Not a regular artifact');
  assertStrictContainment(root, await realpath(path), 'Artifact');
  const file = await openReadNoFollow(path);
  try {
    const opened = await file.stat();
    const current = await lstat(path);
    assertStrictContainment(root, await realpath(path), 'Artifact');
    if (!opened.isFile() || current.isSymbolicLink() || opened.ino !== info.ino || opened.dev !== info.dev
      || current.ino !== opened.ino || current.dev !== opened.dev) throw new Error('Artifact changed');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const detected = detectMediaContainer(head.subarray(0, bytesRead));
    if (!detected || opened.size < 1 || (artifact.rawBytes != null && opened.size !== artifact.rawBytes)) throw new Error('Invalid artifact');
    return { file, size: opened.size, mediaType: detected.mediaType };
  } catch (error) { await file.close(); throw error; }
}

export function createMediaArtifactHandler({ getJob, getRuns, artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR }) {
  return async (req, res) => {
    const jobId = Number(req.params.id);
    const runId = Number(req.params.runId);
    if (![jobId, runId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      return res.status(400).json({ error: 'Invalid job or run identifier.' });
    }
    let file;
    try {
      const job = getJob(jobId);
      const run = job && getRuns(jobId).find((item) => item.id === runId && item.jobId === jobId);
      if (!run || (job.type ?? job.config?.type) !== 'media') return res.status(404).json({ error: 'Media artifact not found.' });
      if (run.status !== 'done' || !isMediaArtifactAcceptable(run.mediaHealth?.probe)) {
        return res.status(409).json({ error: 'This run has no accepted media artifact.' });
      }
      const artifact = run.artifacts?.length === 1 ? run.artifacts[0] : null;
      if (!artifact) return res.status(404).json({ error: 'Media artifact not found.' });
      const opened = await openArtifact(jobId, artifact, artifactBaseDir);
      file = opened.file;
      const { size, mediaType } = opened;
      let range;
      try { range = mediaByteRange(req.headers.range, size); }
      catch { return res.status(416).set('Content-Range', `bytes */${size}`).end(); }
      res.set({ 'Content-Type': mediaType, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store', 'Content-Length': String(range ? range.end - range.start + 1 : size) });
      if (range) res.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      if (req.method === 'HEAD') return res.end();
      await pipeline(file.createReadStream({ ...(range || { start: 0 }), autoClose: false }), res);
    } catch {
      // Filesystem and decoder diagnostics must never expose local paths.
      if (res.headersSent) res.destroy();
      else res.status(404).json({ error: 'Media artifact is unavailable or could not be read safely.' });
    } finally { await file?.close(); }
  };
}
