// Orbit's public release feed, read from GitHub Releases in the visitor's browser.
//
// Why the browser and not the server: the GitHub API allows 60 unauthenticated
// requests an hour per IP. From Vercel's shared IPs that would run out; from each
// visitor's own IP it never will, and the response allows cross-origin reads.
//
// Why only versions, dates, counts and area names: the release notes are generated
// from commit history and read as internal notes (run IDs, commit hashes, lines cut
// mid-word). The full notes stay one click away on GitHub; the site shows the shape
// of each release, not its raw text.

export const RELEASES_REPO = 'Badmrpotatohead/orbit-releases';
export const RELEASES_PAGE = `https://github.com/${RELEASES_REPO}/releases`;
const API = `https://api.github.com/repos/${RELEASES_REPO}/releases?per_page=15`;
const CACHE_KEY = 'orbit-releases-v3'; /* v1 pre-allowlist labels; v2 dropped maintenance builds */
const CACHE_MS = 10 * 60 * 1000;

export interface Release {
  version: string;   // "2.163.41"
  tag: string;       // "v2.163.41"
  date: string;      // ISO date, "2026-09-14"
  changes: number | null;
  areas: string[];   // "Mobile", "Builds & Releases", ...
  url: string;       // the release on GitHub
  maintenance: boolean; // the notes list no user-facing changes
}

interface GitHubRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
}

/* Only product areas a visitor would recognise. The generated notes also label
   internal work streams ("Office hero round seven", "Reference curation",
   "Alpha tester guide", "Landing", "FAQ"), which do not belong on the public page. */
const PUBLIC_AREAS = ['Mobile', 'Builds & Releases', 'Pipeline & Queue', 'Onboarding', 'Apollo', 'Security', 'Dispatch', 'Fixes'];
const MAX_AREAS = 5;

const parse = (r: GitHubRelease): Release | null => {
  if (r.draft || r.prerelease || !r.published_at) return null;
  const body = (r.body ?? '').replace(/\r/g, '');
  /* A build whose notes list nothing user-facing is still the build people are
     running: v2.163.59 shipped on 2026-09-23 with all seven installers and notes
     reading "0 changes since 2.163.58". Dropping those left the site a week
     behind the latest release, so they are marked, not hidden. */
  const maintenance = /No user-facing changes detected/i.test(body);
  const count = body.match(/_(\d+) changes? since/);
  const highlights = body.match(/### Highlights\s*\n([\s\S]*?)(\n### |$)/);
  const areas: string[] = [];
  if (highlights) {
    for (const line of highlights[1].split('\n')) {
      const m = line.match(/^\s*-\s+([A-Z][A-Za-z &/]{1,30}):\s/);
      if (m && PUBLIC_AREAS.includes(m[1]) && !areas.includes(m[1]) && areas.length < MAX_AREAS) areas.push(m[1]);
    }
  }
  return {
    version: r.tag_name.replace(/^v/i, ''),
    tag: r.tag_name,
    date: r.published_at.slice(0, 10),
    changes: count ? Number(count[1]) : null,
    areas,
    url: r.html_url,
    maintenance,
  };
};

const readCache = (): Release[] | null => {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const { at, releases } = JSON.parse(raw) as { at: number; releases: Release[] };
    return Date.now() - at < CACHE_MS ? releases : null;
  } catch {
    return null;
  }
};

const writeCache = (releases: Release[]) => {
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), releases })); } catch { /* private mode */ }
};

/** The newest `limit` releases, newest first, maintenance builds included and flagged. Throws if GitHub cannot be reached. */
export async function loadReleases(limit = 5): Promise<Release[]> {
  const cached = readCache();
  if (cached) return cached.slice(0, limit);
  const res = await fetch(API, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`GitHub releases ${res.status}`);
  const all = ((await res.json()) as GitHubRelease[]).map(parse).filter((r): r is Release => r !== null);
  writeCache(all);
  return all.slice(0, limit);
}

export const formatDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
