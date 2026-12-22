// Atlas videos, two ways:
//   1. The usual one: set youtubeId (and uploadDate) for the path's slug in
//      src/data/atlas-paths-meta.json. The title comes from the path and the
//      thumbnail from i.ytimg.com, so the 11-character id is all that's needed.
//   2. A full entry under the path slug in src/data/atlas-videos.json, which
//      wins over (1). Every entry needs title, poster and uploadDate, plus
//      durationSeconds; use an 11-character youtubeId for YouTube, or an HTTPS
//      or root-relative MP4 src and optional VTT captions for file, so changing
//      hosts stays a data edit.

import atlasVideos from '../data/atlas-videos.json' with { type: 'json' };
import atlasMeta from '../data/atlas-paths-meta.json' with { type: 'json' };
import { escapeHtml } from '../../../../src/utils/html.js';

const SITE_ORIGIN = 'https://www.orbitdev.app';
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const HTTPS_OR_ROOT_RELATIVE_URL = /^(?:https:\/\/|\/(?!\/))/i;
const VTT_URL = /\.vtt(?:[?#].*)?$/i;
const MP4_URL = /\.mp4(?:[?#].*)?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isHttpsOrRootRelativeUrl(value) {
  return typeof value === 'string' && HTTPS_OR_ROOT_RELATIVE_URL.test(value);
}

function absoluteUrl(value) {
  return /^https:\/\//i.test(value) ? value : new URL(value, SITE_ORIGIN).href;
}

function isoDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  return `PT${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${remainingSeconds ? `${remainingSeconds}S` : ''}` || 'PT0S';
}

export function youtubeThumbnail(youtubeId) {
  return `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`;
}

function jsonLdHtml(entry, description, transcript) {
  const video = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: entry.title,
    description: String(description || ''),
    thumbnailUrl: absoluteUrl(entry.poster),
  };
  if (entry.uploadDate) video.uploadDate = entry.uploadDate;
  if (entry.durationSeconds) video.duration = isoDuration(entry.durationSeconds);
  if (entry.provider === 'youtube') {
    video.embedUrl = `https://www.youtube-nocookie.com/embed/${entry.youtubeId}`;
    video.contentUrl = `https://www.youtube.com/watch?v=${entry.youtubeId}`;
  } else {
    video.contentUrl = absoluteUrl(entry.src);
  }
  if (transcript) video.transcript = String(transcript);

  const json = JSON.stringify(video).replace(/[<>&]/g, (character) => ({
    '<': '\\u003c',
    '>': '\\u003e',
    '&': '\\u0026',
  })[character]);
  return `<script type="application/ld+json">${json}</script>`;
}

/**
 * The video for a path, or null. `title` names a video configured only by its
 * youtubeId in atlas-paths-meta.json (the path title is the usual choice).
 */
export function getAtlasVideo(slug, { title = '' } = {}) {
  const entry = atlasVideos.videos?.[slug];
  if (entry) return entry;
  const meta = atlasMeta.paths?.[slug];
  const youtubeId = String(meta?.youtubeId || '').trim();
  if (!youtubeId || !YOUTUBE_ID.test(youtubeId)) return null;
  return {
    provider: 'youtube',
    youtubeId,
    title: title || slug,
    poster: youtubeThumbnail(youtubeId),
    ...(meta.uploadDate && { uploadDate: meta.uploadDate }),
  };
}

/** Checks atlas-paths-meta.json: known slugs, sane descriptions, valid video ids. */
export function validateAtlasPathsMeta(data, publicPathSlugs) {
  const failures = [];
  const slugs = publicPathSlugs instanceof Set ? publicPathSlugs : new Set(publicPathSlugs || []);
  const paths = data?.paths;
  if (data?.version !== 1) failures.push('atlas path metadata version must be 1');
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return [...failures, 'paths must be an object'];
  for (const slug of slugs) {
    if (!paths[slug]) failures.push(`atlas path "${slug}" has no metadata entry`);
  }
  for (const [slug, meta] of Object.entries(paths)) {
    const label = `atlas path metadata "${slug}"`;
    if (!slugs.has(slug)) failures.push(`${label} has an unknown Atlas path slug`);
    const description = String(meta?.description || '');
    if (description.length < 50 || description.length > 160) {
      failures.push(`${label} description must be 50-160 characters (has ${description.length})`);
    }
    const youtubeId = String(meta?.youtubeId || '');
    if (youtubeId && !YOUTUBE_ID.test(youtubeId)) failures.push(`${label} has an invalid youtubeId`);
    const uploadDate = String(meta?.uploadDate || '');
    if (uploadDate && !DATE.test(uploadDate)) failures.push(`${label} uploadDate must be YYYY-MM-DD`);
    if (youtubeId && !uploadDate) failures.push(`${label} has a youtubeId but no uploadDate`);
  }
  return failures;
}

export function validateAtlasVideos(data, publicPathSlugs) {
  const failures = [];
  const videos = data?.videos;
  const slugs = publicPathSlugs instanceof Set ? publicPathSlugs : new Set(publicPathSlugs || []);

  if (data?.version !== 1) failures.push('atlas videos version must be 1');
  if (!videos || typeof videos !== 'object' || Array.isArray(videos)) {
    return [...failures, 'videos must be an object'];
  }

  for (const [slug, entry] of Object.entries(videos)) {
    const label = `atlas video "${slug}"`;
    if (!slugs.has(slug)) failures.push(`${label} has an unknown Atlas path slug`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      failures.push(`${label} must be an object`);
      continue;
    }
    if (!['youtube', 'file'].includes(entry.provider)) {
      failures.push(`${label} has an unknown provider "${entry.provider}"`);
    }
    if (!entry.title || !String(entry.title).trim()) failures.push(`${label} is missing title`);
    if (!entry.poster || !String(entry.poster).trim()) failures.push(`${label} is missing poster`);
    else if (!isHttpsOrRootRelativeUrl(entry.poster)) failures.push(`${label} poster must be an HTTPS or root-relative URL`);
    if (!Number.isInteger(entry.durationSeconds) || entry.durationSeconds <= 0) {
      failures.push(`${label} is missing a positive integer durationSeconds`);
    }
    if (!DATE.test(String(entry.uploadDate || ''))) failures.push(`${label} is missing a YYYY-MM-DD uploadDate`);

    if (entry.provider === 'youtube') {
      if ('src' in entry) failures.push(`${label} youtube provider must not include src`);
      if ('captions' in entry) failures.push(`${label} youtube provider must not include captions`);
      if (!YOUTUBE_ID.test(String(entry.youtubeId || ''))) failures.push(`${label} has an invalid youtubeId`);
    }
    if (entry.provider === 'file') {
      if ('youtubeId' in entry) failures.push(`${label} file provider must not include youtubeId`);
      if (!entry.src || !MP4_URL.test(String(entry.src)) || !isHttpsOrRootRelativeUrl(entry.src)) {
        failures.push(`${label} file src must be an HTTPS or root-relative .mp4 URL`);
      }
      if (entry.captions !== undefined && !Array.isArray(entry.captions)) {
        failures.push(`${label} captions must be an array`);
      }
      for (const caption of Array.isArray(entry.captions) ? entry.captions : []) {
        if (!caption || typeof caption !== 'object' || !isHttpsOrRootRelativeUrl(caption.src) || !VTT_URL.test(String(caption.src))) {
          failures.push(`${label} caption src must be an HTTPS or root-relative .vtt URL`);
        }
        if (!caption.srclang) failures.push(`${label} caption is missing srclang`);
        if (!caption.label) failures.push(`${label} caption is missing label`);
      }
    }
  }

  return failures;
}

export function atlasVideoHtml(slug, entry, { description, transcript } = {}) {
  if (!entry) return '';
  const title = escapeHtml(entry.title);
  const poster = escapeHtml(entry.poster);
  const metadata = jsonLdHtml(entry, description, transcript);

  if (entry.provider === 'youtube') {
    const youtubeId = escapeHtml(entry.youtubeId);
    const watchUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
    return `<div class="ga-atlas-video__embed ga-atlas-video__youtube" data-atlas-video-facade data-youtube-id="${youtubeId}" data-youtube-title="${title}"><img src="${poster}" width="1280" height="720" loading="lazy" decoding="async" alt="${title}"><button class="ga-atlas-video__play" type="button" data-atlas-video-play aria-label="Play video: ${title}">Play video: ${title}</button><a class="ga-atlas-video__fallback" href="${watchUrl}">Watch on YouTube</a></div>${metadata}`;
  }

  const src = escapeHtml(entry.src);
  const captions = (entry.captions || []).map((caption, index) => `<track kind="captions" src="${escapeHtml(caption.src)}" srclang="${escapeHtml(caption.srclang)}" label="${escapeHtml(caption.label)}"${index === 0 ? ' default' : ''}>`).join('');
  return `<div class="ga-atlas-video__embed ga-atlas-video__file"><video controls preload="none" playsinline poster="${poster}"><source src="${src}" type="video/mp4">${captions}</video></div>${metadata}`;
}
