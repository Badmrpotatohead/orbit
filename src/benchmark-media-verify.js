// ============================================================================
// Media benchmark A — deterministic artifact conformance module (#7251)
// ----------------------------------------------------------------------------
// This module is the DETERMINISTIC, NO-NETWORK authority on mechanical facts
// about a generated media artifact (container identity, dimensions, duration,
// hash, decodability, blank/black detection). It reads disk and may spawn
// ffprobe/ffmpeg, so it is NOT pure — never describe it as pure.
//
// Campaign invariants (hold across every prompt in this chain):
//   - One benchmark run represents exactly one media artifact.
//   - Mechanical facts have exactly one authority: this module.
//   - Perceptual judgments have exactly one authority: the media review layer.
//   - For image/video work the HUMAN is the final arbiter of output quality;
//     machine scores here are advisory input to a human decision, never the
//     final verdict.
//
// PREREQUISITE: video benchmarks require ffprobe on PATH. When ffprobe is
// absent this is surfaced as an explicit preflight condition on the probe
// result (decodable: 'unknown', probeError explaining why) rather than a
// silent failure, a thrown exception, or a fabricated measurement. Without
// ffprobe, no video run can be accepted (see isMediaArtifactAcceptable).
//
// Normalized request schema that computeMediaConformance compares against.
// Callers normalize into this shape; this module never parses "1080p" or
// other free-form strings.
//   NormalizedMediaRequest = {
//     aspectRatio: "W:H",
//     resolution: { width: number, height: number },
//     durationSec: number | null,
//     container: string | null,
//   }
// ============================================================================

import { createHash } from 'node:crypto';
import { execFile } from './managed-child-process.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import sharp from 'sharp';

import { detectImageContainer } from './benchmark-artifacts.js';

const execFileAsync = promisify(execFile);

const HEAD_SNIFF_BYTES = 4096;
const FFPROBE_MAX_BUFFER = 8 * 1024 * 1024;
const BLANK_LUMINANCE_VARIANCE_THRESHOLD = 4;

const ISO_BMFF_QUICKTIME_BRANDS = new Set(['qt  ']);
const ISO_BMFF_MP4_BRANDS = new Set(['isom', 'mp41', 'mp42', 'avc1', 'mp4v', 'M4V ']);
const EBML_HEADER_ID = 0x1a45dfa3n;
const EBML_DOCTYPE_ID = 0x4282n;

const IMAGE_CONTAINER_EXTENSIONS = new Set(['png', 'jpg', 'gif', 'webp']);
const VIDEO_CONTAINER_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'mkv']);

// ---------------------------------------------------------------------------
// 1. detectMediaContainer
// ---------------------------------------------------------------------------

function readVintLength(firstByte) {
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && !(firstByte & mask)) {
    mask >>= 1;
    length += 1;
  }
  return length <= 8 ? length : null;
}

function readEbmlElementId(bytes, offset) {
  if (offset >= bytes.length) return null;
  const length = readVintLength(bytes[offset]);
  if (!length || offset + length > bytes.length) return null;
  let id = 0n;
  for (let i = 0; i < length; i += 1) id = (id << 8n) | BigInt(bytes[offset + i]);
  return { id, length };
}

function readEbmlVintSize(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  const length = readVintLength(first);
  if (!length || offset + length > bytes.length) return null;
  let value = BigInt(first & (0xff >> length));
  for (let i = 1; i < length; i += 1) value = (value << 8n) | BigInt(bytes[offset + i]);
  const maxValue = (1n << BigInt(7 * length)) - 1n;
  return { length, value: value === maxValue ? null : value };
}

function detectIsoBmffContainer(bytes) {
  if (bytes.length < 12 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const size = bytes.readUInt32BE(0);
  const boxEnd = size >= 8 && size <= bytes.length ? size : bytes.length;
  const brands = new Set([bytes.subarray(8, 12).toString('ascii')]);
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    brands.add(bytes.subarray(offset, offset + 4).toString('ascii'));
  }
  for (const brand of brands) {
    if (ISO_BMFF_QUICKTIME_BRANDS.has(brand)) return { kind: 'video', mediaType: 'video/quicktime', extension: 'mov' };
  }
  for (const brand of brands) {
    if (ISO_BMFF_MP4_BRANDS.has(brand)) return { kind: 'video', mediaType: 'video/mp4', extension: 'mp4' };
  }
  return null;
}

function detectEbmlContainer(bytes) {
  const headerId = readEbmlElementId(bytes, 0);
  if (!headerId || headerId.id !== EBML_HEADER_ID) return null;
  let offset = headerId.length;
  const headerSize = readEbmlVintSize(bytes, offset);
  if (!headerSize) return null;
  offset += headerSize.length;
  const headerEnd = headerSize.value == null
    ? bytes.length
    : Math.min(bytes.length, offset + Number(headerSize.value));

  while (offset < headerEnd) {
    const elementId = readEbmlElementId(bytes, offset);
    if (!elementId) return null;
    offset += elementId.length;
    const elementSize = readEbmlVintSize(bytes, offset);
    if (!elementSize) return null;
    offset += elementSize.length;
    const elementLength = elementSize.value == null ? headerEnd - offset : Number(elementSize.value);
    const elementEnd = Math.min(headerEnd, offset + elementLength);
    if (elementId.id === EBML_DOCTYPE_ID) {
      const docType = bytes.subarray(offset, Math.min(elementEnd, bytes.length)).toString('ascii').replace(/\0+$/, '');
      if (docType === 'webm') return { kind: 'video', mediaType: 'video/webm', extension: 'webm' };
      if (docType === 'matroska') return { kind: 'video', mediaType: 'video/x-matroska', extension: 'mkv' };
      return null;
    }
    offset = elementEnd;
  }
  return null;
}

/**
 * Sniff a media file's container from its leading bytes. Never guesses: an
 * unrecognized brand/DocType returns null rather than a best-effort label.
 * @param {Buffer|Uint8Array} headBytes
 * @returns {{ kind: 'image'|'video', mediaType: string, extension: string } | null}
 */
export function detectMediaContainer(headBytes) {
  const bytes = Buffer.isBuffer(headBytes) ? headBytes : Buffer.from(headBytes || []);
  return detectImageContainer(bytes) || detectIsoBmffContainer(bytes) || detectEbmlContainer(bytes);
}

// ---------------------------------------------------------------------------
// 2. probeMediaArtifact
// ---------------------------------------------------------------------------

function hashAndSniffFile(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    const headChunks = [];
    let headBytesCollected = 0;
    let byteLength = 0;
    stream.on('data', (chunk) => {
      hash.update(chunk);
      byteLength += chunk.length;
      if (headBytesCollected < HEAD_SNIFF_BYTES) {
        const take = chunk.subarray(0, HEAD_SNIFF_BYTES - headBytesCollected);
        headChunks.push(take);
        headBytesCollected += take.length;
      }
    });
    stream.on('end', () => resolvePromise({
      sha256: hash.digest('hex'),
      byteLength,
      headBytes: Buffer.concat(headChunks),
    }));
    stream.on('error', rejectPromise);
  });
}

function parseFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseFiniteFrameCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : null;
}

async function probeImageArtifact(result, filePath) {
  try {
    const metadata = await sharp(filePath).metadata();
    if (!Number.isFinite(metadata.width) || !Number.isFinite(metadata.height)) {
      throw new Error('decoder returned no usable dimensions');
    }
    return {
      ...result,
      decodable: true,
      width: metadata.width,
      height: metadata.height,
      durationSec: null,
      frameCount: null,
      probeError: null,
    };
  } catch (err) {
    return { ...result, decodable: false, probeError: `image decode failed: ${err.message}` };
  }
}

async function probeVideoArtifact(result, filePath, { ffprobeBin = 'ffprobe' } = {}) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(ffprobeBin, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ], { maxBuffer: FFPROBE_MAX_BUFFER }));
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        ...result,
        decodable: 'unknown',
        probeError: 'ffprobe not found on PATH; video benchmarks require ffprobe on PATH',
      };
    }
    return { ...result, decodable: false, probeError: `ffprobe failed: ${String(err.stderr || err.message).slice(0, 500)}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ...result, decodable: false, probeError: 'ffprobe produced unparseable output' };
  }

  const videoStream = Array.isArray(parsed.streams)
    ? parsed.streams.find((s) => s.codec_type === 'video')
    : null;
  if (!videoStream || !Number.isFinite(videoStream.width) || !Number.isFinite(videoStream.height)) {
    return { ...result, decodable: false, probeError: 'no decodable video stream found' };
  }

  const durationSec = parseFiniteNumber(videoStream.duration) ?? parseFiniteNumber(parsed.format?.duration);
  return {
    ...result,
    decodable: true,
    width: videoStream.width,
    height: videoStream.height,
    durationSec,
    frameCount: parseFiniteFrameCount(videoStream.nb_frames),
    probeError: null,
  };
}

/**
 * Mechanically probe one media artifact: existence, size, hash (streamed,
 * never buffered whole into memory), container identity, and decoded facts.
 * @param {string} filePath
 * @param {{ ffprobeBin?: string }} [opts] ffprobeBin override, for tests that
 *   simulate an absent ffprobe deterministically.
 */
export async function probeMediaArtifact(filePath, opts = {}) {
  const base = {
    filePath,
    exists: false,
    byteLength: null,
    sha256: null,
    container: null,
    decodable: false,
    width: null,
    height: null,
    durationSec: null,
    frameCount: null,
    probeError: null,
  };

  let stats;
  try {
    stats = await stat(filePath);
  } catch (err) {
    return { ...base, probeError: `file does not exist: ${err.code || err.message}` };
  }
  if (!stats.isFile()) {
    return { ...base, probeError: 'path is not a regular file' };
  }

  let sniffed;
  try {
    sniffed = await hashAndSniffFile(filePath);
  } catch (err) {
    return { ...base, exists: true, probeError: `failed to read file: ${err.message}` };
  }

  const detected = detectMediaContainer(sniffed.headBytes);
  const result = {
    ...base,
    exists: true,
    byteLength: sniffed.byteLength,
    sha256: sniffed.sha256,
    container: detected ? detected.extension : null,
  };
  if (!detected) {
    return { ...result, decodable: false, probeError: 'file signature did not match a supported image or video container' };
  }
  if (sniffed.byteLength === 0) {
    return { ...result, decodable: false, probeError: 'file is empty' };
  }

  return detected.kind === 'image'
    ? probeImageArtifact(result, filePath)
    : probeVideoArtifact(result, filePath, opts);
}

// ---------------------------------------------------------------------------
// 3. computeMediaConformance
// ---------------------------------------------------------------------------

function parseAspectRatio(value) {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const w = Number(match[1]);
  const h = Number(match[2]);
  return w > 0 && h > 0 ? w / h : null;
}

function checkAspectRatio(probe, requested) {
  const key = 'aspectRatio';
  const requestedValue = requested?.aspectRatio ?? null;
  const requestedRatio = parseAspectRatio(requestedValue);
  if (requestedRatio == null) {
    return { key, requested: requestedValue, measured: null, pass: null, reason: 'requested aspect ratio is missing or malformed' };
  }
  if (!Number.isFinite(probe?.width) || !Number.isFinite(probe?.height) || probe.height === 0) {
    return { key, requested: requestedValue, measured: null, pass: null, reason: 'probe did not measure width/height' };
  }
  const measuredRatio = probe.width / probe.height;
  const measured = `${probe.width}:${probe.height}`;
  const pass = Math.abs(measuredRatio - requestedRatio) <= requestedRatio * 0.01;
  return {
    key,
    requested: requestedValue,
    measured,
    pass,
    reason: pass ? null : `measured ratio ${measuredRatio.toFixed(4)} deviates from requested ${requestedRatio.toFixed(4)} by more than 1%`,
  };
}

function checkResolution(probe, requested) {
  const key = 'resolution';
  const requestedValue = requested?.resolution ?? null;
  const reqW = requestedValue?.width;
  const reqH = requestedValue?.height;
  if (!Number.isFinite(reqW) || !Number.isFinite(reqH)) {
    return { key, requested: requestedValue, measured: null, pass: null, reason: 'requested resolution is missing or malformed' };
  }
  if (!Number.isFinite(probe?.width) || !Number.isFinite(probe?.height)) {
    return { key, requested: requestedValue, measured: null, pass: null, reason: 'probe did not measure width/height' };
  }
  const measured = { width: probe.width, height: probe.height };
  const pass = probe.width === reqW && probe.height === reqH;
  return {
    key,
    requested: requestedValue,
    measured,
    pass,
    reason: pass ? null : `measured ${measured.width}x${measured.height} does not exactly match requested ${reqW}x${reqH}`,
  };
}

function checkDuration(probe, requested) {
  const key = 'durationSec';
  const requestedValue = requested?.durationSec ?? null;
  if (requestedValue == null) {
    return { key, requested: requestedValue, measured: probe?.durationSec ?? null, pass: null, reason: 'no duration requested' };
  }
  if (!Number.isFinite(probe?.durationSec)) {
    return { key, requested: requestedValue, measured: null, pass: null, reason: 'probe did not measure duration' };
  }
  const measured = probe.durationSec;
  const pass = Math.abs(measured - requestedValue) <= 0.5;
  return {
    key,
    requested: requestedValue,
    measured,
    pass,
    reason: pass ? null : `measured duration ${measured}s deviates from requested ${requestedValue}s by more than 0.5s`,
  };
}

function checkContainer(probe, requested) {
  const key = 'container';
  const requestedValue = requested?.container ?? null;
  const measured = probe?.container ?? null;
  if (requestedValue == null) {
    return { key, requested: requestedValue, measured, pass: null, reason: 'no container requested' };
  }
  if (measured == null) {
    return { key, requested: requestedValue, measured, pass: null, reason: 'probe did not measure container' };
  }
  const pass = measured === requestedValue;
  return { key, requested: requestedValue, measured, pass, reason: pass ? null : `measured container "${measured}" does not match requested "${requestedValue}"` };
}

/**
 * Compare measured probe facts against a NormalizedMediaRequest. Any field
 * the probe did not measure yields pass:null with a reason, never a guess.
 * @param {Awaited<ReturnType<typeof probeMediaArtifact>>} probe
 * @param {{ aspectRatio: string, resolution: {width:number,height:number}, durationSec: number|null, container: string|null }} requested
 */
export function computeMediaConformance(probe, requested) {
  return [
    checkAspectRatio(probe, requested),
    checkResolution(probe, requested),
    checkDuration(probe, requested),
    checkContainer(probe, requested),
  ];
}

// ---------------------------------------------------------------------------
// 4. computeMediaHealth
// ---------------------------------------------------------------------------

function luminanceFromChannelStats(channels) {
  if (!Array.isArray(channels) || !channels.length) return null;
  if (channels.length === 1) {
    const [c] = channels;
    return { mean: c.mean, variance: c.stdev * c.stdev };
  }
  const weights = [0.2126, 0.7152, 0.0722];
  const n = Math.min(3, channels.length);
  let mean = 0;
  let variance = 0;
  let weightSum = 0;
  for (let i = 0; i < n; i += 1) {
    mean += channels[i].mean * weights[i];
    variance += weights[i] * (channels[i].stdev * channels[i].stdev);
    weightSum += weights[i];
  }
  return { mean: mean / weightSum, variance: variance / weightSum };
}

async function imageLuminanceStats(filePath) {
  try {
    const { channels } = await sharp(filePath).stats();
    const stats = luminanceFromChannelStats(channels);
    if (!stats) return { meanLuminance: null, luminanceVariance: null, blankFrame: null };
    return {
      meanLuminance: stats.mean,
      luminanceVariance: stats.variance,
      blankFrame: stats.variance <= BLANK_LUMINANCE_VARIANCE_THRESHOLD,
    };
  } catch {
    return { meanLuminance: null, luminanceVariance: null, blankFrame: null };
  }
}

function frameSampleTimestamps(durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [0];
  const epsilon = Math.min(0.1, durationSec / 4);
  return [0, durationSec / 2, Math.max(0, durationSec - epsilon)];
}

function extractVideoFramePng(filePath, timestampSec, ffmpegBin) {
  return new Promise((resolvePromise) => {
    execFile(ffmpegBin, [
      '-v', 'error',
      '-ss', String(timestampSec),
      '-i', filePath,
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      'pipe:1',
    ], { encoding: 'buffer', maxBuffer: FFPROBE_MAX_BUFFER }, (err, stdout) => {
      resolvePromise(err ? null : stdout);
    });
  });
}

async function videoLuminanceStats(filePath, durationSec, ffmpegBin) {
  const timestamps = frameSampleTimestamps(durationSec);
  const frameStats = [];
  for (const timestamp of timestamps) {
    // eslint-disable-next-line no-await-in-loop -- frames must be extracted sequentially, one ffmpeg process at a time
    const png = await extractVideoFramePng(filePath, timestamp, ffmpegBin);
    if (!png || !png.length) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const { channels } = await sharp(png).stats();
      const stats = luminanceFromChannelStats(channels);
      if (stats) frameStats.push(stats);
    } catch {
      // Unreadable sampled frame; skip it rather than fabricate a value.
    }
  }
  if (!frameStats.length) return { meanLuminance: null, luminanceVariance: null, blankFrame: null };
  const meanLuminance = frameStats.reduce((sum, s) => sum + s.mean, 0) / frameStats.length;
  const luminanceVariance = frameStats.reduce((sum, s) => sum + s.variance, 0) / frameStats.length;
  const blankFrame = frameStats.some((s) => s.variance <= BLANK_LUMINANCE_VARIANCE_THRESHOLD);
  return { meanLuminance, luminanceVariance, blankFrame };
}

/**
 * Mechanical blank/black detection from luminance statistics. Images are
 * measured directly; video is sampled at its first, middle and last frames
 * when ffmpeg can extract them. No model calls anywhere in this module.
 * @param {Awaited<ReturnType<typeof probeMediaArtifact>>} probe
 * @param {{ ffmpegBin?: string }} [opts]
 */
export async function computeMediaHealth(probe, { ffmpegBin = 'ffmpeg' } = {}) {
  const empty = { meanLuminance: null, luminanceVariance: null, blankFrame: null };
  if (!probe?.exists || probe.decodable !== true || !probe.filePath) return empty;
  if (IMAGE_CONTAINER_EXTENSIONS.has(probe.container)) return imageLuminanceStats(probe.filePath);
  if (VIDEO_CONTAINER_EXTENSIONS.has(probe.container)) return videoLuminanceStats(probe.filePath, probe.durationSec, ffmpegBin);
  return empty;
}

// ---------------------------------------------------------------------------
// 5. isMediaArtifactAcceptable
// ---------------------------------------------------------------------------

/**
 * True only when the artifact exists, has bytes, has a recognized container,
 * and decoded cleanly. 'unknown' decodability (missing ffprobe) never passes.
 * @param {Awaited<ReturnType<typeof probeMediaArtifact>>} probe
 */
export function isMediaArtifactAcceptable(probe) {
  return !!(probe && probe.exists && Number(probe.byteLength) > 0 && probe.container !== null && probe.decodable === true);
}
