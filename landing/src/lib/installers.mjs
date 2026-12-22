// Share the existing /install release resolver with the signup block.
export const RELEASES_REPO = 'Badmrpotatohead/orbit-releases';
export const RELEASES_PAGE = `https://github.com/${RELEASES_REPO}/releases/latest`;

export async function loadInstallers() {
  const result = { version: '', windows: RELEASES_PAGE, mac: RELEASES_PAGE };
  try {
    const response = await fetch(`https://api.github.com/repos/${RELEASES_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orbitdev-app-install' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return result;
    const release = await response.json();
    result.version = String(release.tag_name || '').replace(/^v/, '');
    for (const asset of release.assets || []) {
      if (!String(asset.browser_download_url).startsWith(`https://github.com/${RELEASES_REPO}/releases/download/`)) continue;
      if (/\.exe$/i.test(asset.name)) result.windows = asset.browser_download_url;
      if (/arm64\.dmg$/i.test(asset.name)) result.mac = asset.browser_download_url;
    }
  } catch { /* Keep the existing releases-page fallback. */ }
  return result;
}
