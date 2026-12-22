import { withDeadline } from '../../services/requestDeadline.js';

export interface WebVersionPlatform {
  clipboard?: Pick<Clipboard, 'writeText'>;
  share?: (data: ShareData) => Promise<void>;
}

export type WebVersionActionResult = {
  status: 'shared' | 'copied' | 'cancelled' | 'failed';
  message: string;
};

/** Return the browser app entry point, never carrying PWA route state or secrets. */
export function getWebVersionUrl(origin: string): string {
  return `${new URL('/', origin).origin}/`;
}

export async function copyWebVersionLink(
  url: string,
  clipboard: WebVersionPlatform['clipboard'],
): Promise<WebVersionActionResult> {
  if (!clipboard) return { status: 'failed', message: 'Could not copy the link. Copy it manually instead.' };

  try {
    const write = clipboard.writeText(url);
    await withDeadline(() => write, 8000, 'Copy timed out. Select the clean address to copy it manually.');
    return { status: 'copied', message: 'Web version link copied' };
  } catch {
    return { status: 'failed', message: 'Could not copy the link. Copy it manually instead.' };
  }
}

export async function shareWebVersionLink(
  url: string,
  platform: WebVersionPlatform,
): Promise<WebVersionActionResult> {
  if (typeof platform.share !== 'function') {
    const copied = await copyWebVersionLink(url, platform.clipboard);
    return copied.status === 'copied'
      ? { ...copied, message: 'Sharing is unavailable; web version link copied' }
      : copied;
  }

  try {
    const share = platform.share({ title: 'Orbit', url });
    await withDeadline(() => share, 30_000, 'The share sheet did not finish. The clean address is available to copy.');
    return { status: 'shared', message: 'Share sheet opened' };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return { status: 'cancelled', message: 'Sharing canceled' };
    }

    const copied = await copyWebVersionLink(url, platform.clipboard);
    return copied.status === 'copied'
      ? { ...copied, message: 'Sharing failed; web version link copied instead' }
      : { status: 'failed', message: 'Could not share or copy the link. Select the clean address to copy it manually.' };
  }
}
