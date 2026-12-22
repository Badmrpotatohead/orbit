// The Orbit feature explainers behind the unlisted /learn pages and the
// onboarding email sequence. The list lives in src/data/learn-videos.json; an
// episode appears on the site only once it has an entry there, so upcoming
// episodes (Ledger, Apollo Live) need nothing until their videos exist.
import data from '../data/learn-videos.json';

export interface LearnVideo {
  slug: string;
  number: number;
  feature: string;
  question: string;
  title: string;
  description: string;
  durationSeconds: number;
  pageUrl: string;
  posterUrl: string;
  thumbnailUrl: string;
  videoUrls: { '1080p': string; '720p': string };
  captionsUrl: string;
  docs: { label: string; url: string } | null;
}

export const learnVideos: LearnVideo[] = [...(data.videos as LearnVideo[])].sort((a, b) => a.number - b.number);

export function formatDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
