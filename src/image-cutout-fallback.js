// ============================================================
// Orbit — flat-background cutout fallback
// ============================================================
// Onboarding needs real transparency twice: the moving hero object slides across the board,
// and the X and O pieces sit inside board cells. The model-based remover lives in a separate
// AGPL service that Orbit neither starts nor ships, so when it is not reachable every
// generated image used to be thrown away (the hero fell back to an emoji) or embedded with
// its painted background (a solid square behind each piece).
//
// Image models cannot produce a real alpha channel; asked for "transparent" they paint a
// checkerboard. So onboarding prompts ask for a flat, solid background instead, and this
// module keys it out with sharp alone: no service, no network, no new dependency.
//
// Only background CONNECTED TO THE IMAGE EDGES is removed. A detail inside the subject that
// happens to share the background colour survives. When the border is not a flat colour, or
// the fill would remove almost nothing or almost everything, the keyer refuses rather than
// eating the subject; callers treat a refusal like any other failed cutout.

import sharp from 'sharp';

const DEFAULTS = Object.freeze({
  tolerance: 56,          // RGB distance (0-441) still counted as background
  softness: 40,           // extra distance over which edge pixels fade instead of cutting hard
  minBorderAgreement: 0.6,
  minRemoved: 0.04,
  maxRemoved: 0.96,
});

function distance(data, i, bg) {
  const dr = data[i] - bg[0];
  const dg = data[i + 1] - bg[1];
  const db = data[i + 2] - bg[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function median(values) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Key out a flat background connected to the image edges.
 * @param {Buffer|string} input  PNG/JPEG/WebP buffer or file path
 * @returns {Promise<{ok: boolean, buffer?: Buffer, reason?: string, background?: number[],
 *   removedFraction?: number, alreadyTransparent?: boolean}>}
 */
export async function keyOutFlatBackground(input, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  if (!w || !h || info.channels !== 4) return { ok: false, reason: 'unreadable_image' };

  const border = [];
  for (let x = 0; x < w; x++) { border.push(x); border.push((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { border.push(y * w); border.push(y * w + (w - 1)); }

  // Already a real cutout: most of the edge is transparent. Nothing to do.
  const transparentEdge = border.filter((p) => data[p * 4 + 3] < 16).length;
  if (transparentEdge / border.length >= 0.5) {
    const buffer = await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    return { ok: true, buffer, alreadyTransparent: true };
  }

  const bg = [0, 1, 2].map((c) => median(border.map((p) => data[p * 4 + c])));
  const agreeing = border.filter((p) => distance(data, p * 4, bg) <= opts.tolerance).length;
  if (agreeing / border.length < opts.minBorderAgreement) {
    return { ok: false, reason: 'background_not_flat', background: bg };
  }

  // Flood fill from every edge pixel that matches the background, 4-connected.
  const removed = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  for (const p of border) {
    if (!removed[p] && distance(data, p * 4, bg) <= opts.tolerance) { removed[p] = 1; queue[tail++] = p; }
  }
  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p - x) / w;
    const neighbours = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
    for (const n of neighbours) {
      if (n < 0 || removed[n]) continue;
      if (distance(data, n * 4, bg) <= opts.tolerance) { removed[n] = 1; queue[tail++] = n; }
    }
  }

  const removedFraction = tail / (w * h);
  if (removedFraction < opts.minRemoved) return { ok: false, reason: 'nothing_to_remove', background: bg, removedFraction };
  if (removedFraction > opts.maxRemoved) return { ok: false, reason: 'subject_not_found', background: bg, removedFraction };

  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (removed[p]) { data[i + 3] = 0; continue; }
    // Fade the fringe: a kept pixel touching removed background that is still close to the
    // background colour becomes partly transparent, so edges do not carry a hard coloured halo.
    const x = p % w;
    const touches = (x > 0 && removed[p - 1]) || (x < w - 1 && removed[p + 1])
      || (p >= w && removed[p - w]) || (p < w * (h - 1) && removed[p + w]);
    if (!touches) continue;
    const d = distance(data, i, bg);
    if (d < opts.tolerance + opts.softness) {
      const keep = Math.max(0, Math.min(1, (d - opts.tolerance) / opts.softness));
      data[i + 3] = Math.round(data[i + 3] * keep);
    }
  }

  const buffer = await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { ok: true, buffer, background: bg, removedFraction };
}

// The flat colour onboarding prompts ask for. Magenta is the conventional key colour: rare in
// natural subjects, and the edge-connected fill keeps interior magenta details anyway.
export const FLAT_KEY_BACKGROUND_PROMPT = 'on a plain, flat, solid magenta (#FF00FF) background filling the whole frame, no gradient, no pattern, no checkerboard';
