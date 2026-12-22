// Standalone cache warming; the guided tour does not own this lifecycle.
export function warmCache(base: string): void {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!base || connection?.saveData || /^(slow-)?2g$/.test(connection?.effectiveType || '')) return;
  const kind = matchMedia('(max-width: 759px)').matches ? 'mobile' : 'desktop';
  if (document.querySelector(`[data-demo-cache="${kind}"]`)) return;
  const url = new URL('prefetch.html', base);
  url.hash = `kind=${kind}`;
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.dataset.demoCache = kind;
  frame.setAttribute('aria-hidden', 'true');
  frame.title = 'Warm demo cache';
  frame.referrerPolicy = 'no-referrer';
  frame.src = url.href;
  document.body.appendChild(frame);
}
