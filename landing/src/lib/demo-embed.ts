// Embed flags preserve the demo document's cache key. 760–899px defaults to
// desktop too; pointer type never selects the phone view.
export const PHONE_QUERY = '(max-width: 759px)';
export type DemoMode = 'desktop' | 'phone';
export function detectMode(view?: string | null): DemoMode {
  if (view === 'mobile') return 'phone';
  if (view === 'desktop') return 'desktop';
  return matchMedia(PHONE_QUERY).matches ? 'phone' : 'desktop';
}
export function frameSrc(base: string, mode: DemoMode, clean = false, stop = 1): string {
  const url = new URL(mode === 'phone' ? `${base}mobile/` : base);
  if (clean) url.searchParams.set('clean', '1');
  url.hash = `embed=1&scene=landing&ui=basic${mode === 'desktop' && !clean ? '&tour=1' : ''}`;
  if (mode === 'desktop' && !clean && Number.isInteger(stop) && stop > 1 && stop <= 6) url.hash += `&tour-stop=${stop}`;
  return url.href;
}
export const TOUR_EVENTS = ['demo_tour_started', 'demo_tour_step', 'demo_tour_finished', 'demo_tour_skipped'] as const;
export function demoNavigation(href: unknown, siteOrigin: string): string | null {
  // Accept paths only; reject scheme-relative URLs, backslash URLs and URL-parser normalization tricks.
  if (typeof href !== 'string' || !href.startsWith('/') || href.startsWith('//') || /[\\\x00-\x20]/.test(href)) return null;
  try {
    const url = new URL(href, siteOrigin);
    return url.origin === siteOrigin ? url.pathname + url.search + url.hash : null;
  } catch { return null; }
}
export function frameSize(width: number, height: number, mode: DemoMode) {
  const scale = mode === 'phone' ? width / 390 : Math.max(0.9, Math.min(1, width / 1680));
  return { width: mode === 'phone' ? 390 : Math.max(1280, width / scale), height: height / scale, scale };
}
export function postVisibility(frame: HTMLIFrameElement, origin: string, visible: boolean): void {
  try {
    frame.contentWindow?.postMessage({ type: visible ? 'orbit-demo:visible' : 'orbit-demo:hidden', source: 'orbit-site' }, origin);
  } catch { /* frame navigated away */ }
}
