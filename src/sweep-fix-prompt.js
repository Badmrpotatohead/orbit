// #8582 — Sweep fix-prompt refinement is agent work. Orbit validates the
// request the Sweep viewer sends and records it for the connected agent; it
// never sends it to a model. Images are described (type, size, hash), not
// stored: they stay in the Sweep run.
import { createHash } from 'node:crypto';

const KIND = 'sweep_fix_prompt';
const MAX_BRIEF_CHARS = 60_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function describeImage(image, label) {
  const mimeType = String(image?.mimeType || '').trim().toLowerCase();
  const data = String(image?.data || '').trim();
  if (!ALLOWED_IMAGE_TYPES.has(mimeType) || !data) {
    throw Object.assign(new Error(`${label} must be a PNG, JPEG, or WebP image.`), { status: 400 });
  }
  const byteLength = Buffer.byteLength(data, 'base64');
  if (!byteLength || byteLength > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error(`${label} exceeds the 8 MB refinement limit.`), { status: 413 });
  }
  return { mimeType, bytes: byteLength, sha256: createHash('sha256').update(data).digest('hex') };
}

/**
 * Validate a Sweep refinement request and shape it as an agent work item.
 * Returns { project, target, input }. The target is a hash of the brief, so
 * pressing the button twice for the same finding merges into one item.
 */
export function prepareSweepFixPromptWork(body = {}) {
  const brief = String(body.brief || '').trim();
  if (!brief || brief.length > MAX_BRIEF_CHARS) {
    throw Object.assign(new Error('A bounded Sweep refinement brief is required.'), { status: 400 });
  }
  const designImage = describeImage(body.designImage, 'Design image');
  const implementationImage = describeImage(body.implementationImage, 'Implementation image');
  const project = String(body.project || 'orbit').trim().toLowerCase() || 'orbit';
  return {
    project,
    target: `brief:${createHash('sha256').update(brief).digest('hex').slice(0, 24)}`,
    input: {
      brief,
      images: {
        design: designImage,
        implementation: implementationImage,
        note: 'The two screenshots stay in the Sweep run; compare them there.',
      },
    },
  };
}

export const SWEEP_FIX_PROMPT_KIND = KIND;
