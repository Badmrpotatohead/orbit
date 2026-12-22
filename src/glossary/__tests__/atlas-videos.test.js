import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { atlasVideoHtml, getAtlasVideo, validateAtlasPathsMeta, validateAtlasVideos, youtubeThumbnail } from '../../../landing/orbit-docs/src/lib/atlas-videos.js';

const atlas = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/public-atlas-paths.json', import.meta.url)));
const committedVideos = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/atlas-videos.json', import.meta.url)));
const committedMeta = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/atlas-paths-meta.json', import.meta.url)));
const publicSlugs = atlas.paths.map((path) => path.slug);

const youtubeFixture = {
  provider: 'youtube',
  youtubeId: 'AbCdEfGhI_j',
  title: 'Question <with> & "quotes"',
  poster: '/atlas/example.jpg',
  durationSeconds: 90,
  uploadDate: '2026-09-23',
};

const fileFixture = {
  provider: 'file',
  src: '/video/example.mp4',
  title: 'A local video',
  poster: 'https://cdn.example.test/example.jpg',
  durationSeconds: 90,
  uploadDate: '2026-09-23',
  captions: [{ src: '/video/example.vtt', srclang: 'en', label: 'English' }],
};

function jsonLd(html) {
  const match = html.match(/<script type="application\/ld\+json">([\s\S]+)<\/script>/);
  assert.ok(match, 'VideoObject JSON-LD must be present');
  return JSON.parse(match[1]);
}

test('committed Atlas video data validates and intentionally has no entries', () => {
  assert.deepEqual(committedVideos, { version: 1, videos: {} });
  assert.deepEqual(validateAtlasVideos(committedVideos, publicSlugs), []);
});

test('every current public path has no configured video', () => {
  for (const slug of publicSlugs) assert.equal(getAtlasVideo(slug), null, `${slug} unexpectedly has a video`);
});

test('YouTube facade has no player request before a visitor clicks and escapes content', () => {
  const html = atlasVideoHtml('fixture-path', youtubeFixture, { description: 'Fixture description' });
  assert.ok(!html.includes('<iframe'));
  assert.ok(!html.includes('src="https://www.youtube-nocookie.com'));
  assert.ok(!html.includes('ytimg.com'));
  assert.match(html, /data-atlas-video-play/);
  assert.match(html, /aria-label="Play video: Question &lt;with&gt; &amp; &quot;quotes&quot;"/);
  assert.match(html, /https:\/\/www\.youtube\.com\/watch\?v=AbCdEfGhI_j/);
  assert.ok(html.includes('Question &lt;with&gt; &amp; &quot;quotes&quot;'));
});

test('file video uses lazy native media with caption tracks', () => {
  const html = atlasVideoHtml('fixture-path', fileFixture, { description: 'Fixture description' });
  assert.match(html, /<video controls preload="none" playsinline poster="https:\/\/cdn\.example\.test\/example\.jpg">/);
  assert.match(html, /<track kind="captions" src="\/video\/example\.vtt" srclang="en" label="English" default>/);
});

test('VideoObject JSON-LD includes search metadata', () => {
  const video = jsonLd(atlasVideoHtml('fixture-path', youtubeFixture, { description: 'Fixture description' }));
  assert.equal(video.name, youtubeFixture.title);
  assert.equal(video.thumbnailUrl, 'https://www.orbitdev.app/atlas/example.jpg');
  assert.equal(video.uploadDate, youtubeFixture.uploadDate);
  assert.equal(video.duration, 'PT1M30S');
  assert.equal(video.embedUrl, 'https://www.youtube-nocookie.com/embed/AbCdEfGhI_j');
});

test('video validator rejects invalid routes, providers, media, captions, and required fields', () => {
  const fixtures = {
    unknownSlug: { ...youtubeFixture },
    knownSlug: { ...youtubeFixture, provider: 'vimeo' },
    shortId: { ...youtubeFixture, youtubeId: 'abcdefghij' },
    javascriptSrc: { ...fileFixture, src: 'javascript:alert(1)' },
    httpSrc: { ...fileFixture, src: 'http://example.test/video.mp4' },
    srtCaption: { ...fileFixture, captions: [{ ...fileFixture.captions[0], src: '/video/example.srt' }] },
    missingPoster: { ...youtubeFixture, poster: '' },
  };
  const failures = validateAtlasVideos({
    version: 1,
    videos: {
      'unknown-slug': fixtures.unknownSlug,
      'fixture-path': fixtures.knownSlug,
      'fixture-path-two': fixtures.shortId,
      'fixture-path-three': fixtures.javascriptSrc,
      'fixture-path-four': fixtures.httpSrc,
      'fixture-path-five': fixtures.srtCaption,
      'fixture-path-six': fixtures.missingPoster,
    },
  }, ['fixture-path', 'fixture-path-two', 'fixture-path-three', 'fixture-path-four', 'fixture-path-five', 'fixture-path-six']);
  assert.ok(failures.some((failure) => failure.includes('unknown Atlas path slug')));
  assert.ok(failures.some((failure) => failure.includes('unknown provider')));
  assert.ok(failures.some((failure) => failure.includes('invalid youtubeId')));
  assert.ok(failures.filter((failure) => failure.includes('file src must be an HTTPS or root-relative .mp4 URL')).length >= 2);
  assert.ok(failures.some((failure) => failure.includes('caption src must be an HTTPS or root-relative .vtt URL')));
  assert.ok(failures.some((failure) => failure.includes('missing poster')));
});

test('every Atlas path page always includes a swappable video region before the interactive map', () => {
  const page = readFileSync(new URL('../../../landing/orbit-docs/src/pages/atlas/[slug].astro', import.meta.url), 'utf8');
  const videoRegion = page.indexOf('<div class="ga-atlas-video" data-atlas-swap="video"');
  const interactiveAtlas = page.indexOf('<InteractiveAtlas');
  assert.ok(videoRegion >= 0, 'video region is missing');
  assert.ok(videoRegion < interactiveAtlas, 'video region must precede the interactive Atlas');
  assert.ok(!page.slice(Math.max(0, videoRegion - 100), videoRegion).includes('atlasVideo &&'), 'video region must not be conditional');
});

test('committed Atlas path metadata covers every public path with a description and no video id yet', () => {
  assert.deepEqual(validateAtlasPathsMeta(committedMeta, publicSlugs), []);
  for (const slug of publicSlugs) {
    const description = committedMeta.paths[slug].description;
    assert.ok(description.length >= 140 && description.length <= 160, `${slug} description is ${description.length} chars`);
    assert.equal(committedMeta.paths[slug].youtubeId, '', `${slug} should wait for its uploaded video`);
  }
});

test('YouTube VideoObject carries embed, content and i.ytimg.com thumbnail URLs plus a transcript', () => {
  const entry = { provider: 'youtube', youtubeId: 'AbCdEfGhI_j', title: 'Path title', poster: youtubeThumbnail('AbCdEfGhI_j'), uploadDate: '2026-10-20' };
  const video = jsonLd(atlasVideoHtml('fixture-path', entry, { description: 'Path description', transcript: 'Spoken words.' }));
  assert.equal(video.thumbnailUrl, 'https://i.ytimg.com/vi/AbCdEfGhI_j/hqdefault.jpg');
  assert.equal(video.embedUrl, 'https://www.youtube-nocookie.com/embed/AbCdEfGhI_j');
  assert.equal(video.contentUrl, 'https://www.youtube.com/watch?v=AbCdEfGhI_j');
  assert.equal(video.uploadDate, '2026-10-20');
  assert.equal(video.transcript, 'Spoken words.');
  assert.equal(video.duration, undefined, 'duration is only emitted when known');
});

test('path metadata validator rejects bad ids, dates, missing upload dates and unknown slugs', () => {
  const failures = validateAtlasPathsMeta({
    version: 1,
    paths: {
      'fixture-path': { description: 'x'.repeat(150), youtubeId: 'short', uploadDate: '' },
      'fixture-path-two': { description: 'x'.repeat(150), youtubeId: 'AbCdEfGhI_j', uploadDate: '' },
      'fixture-path-three': { description: 'too short', youtubeId: '', uploadDate: '10/20/2026' },
      'unknown-slug': { description: 'x'.repeat(150), youtubeId: '', uploadDate: '' },
    },
  }, ['fixture-path', 'fixture-path-two', 'fixture-path-three', 'missing-path']);
  assert.ok(failures.some((failure) => failure.includes('"fixture-path" has an invalid youtubeId')));
  assert.ok(failures.some((failure) => failure.includes('"fixture-path-two" has a youtubeId but no uploadDate')));
  assert.ok(failures.some((failure) => failure.includes('"fixture-path-three" description must be')));
  assert.ok(failures.some((failure) => failure.includes('uploadDate must be YYYY-MM-DD')));
  assert.ok(failures.some((failure) => failure.includes('unknown Atlas path slug')));
  assert.ok(failures.some((failure) => failure.includes('"missing-path" has no metadata entry')));
});
