import { savedPairing } from './pairedCredential.js';

let selectedTab: string | null = null;
export const frameTab = () => selectedTab;
let handle: string | null = null;
export const frameHandle = () => handle;
export const mobileCredential = () => handle || savedPairing(localStorage, document);

export function acceptMachineFrame(): Promise<void> {
  return new Promise((resolve, reject) => {
    async function receive(event: MessageEvent) {
      if (event.source !== window.parent || event.data?.type !== 'orbit:machine-ticket') return;
      window.removeEventListener('message', receive);
      try {
        const response = await fetch('/api/mobile/account/redeem', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: event.data.ticket, nonce: event.data.nonce, source: event.data.source, parentOrigin: event.origin }),
        });
        const result = await response.json();
        if (!response.ok || !/^mob_[\w-]{43}$/.test(result.handle)) throw new Error();
        const check = await fetch('/api/auth/validate-token', { method: 'POST', headers: { Authorization: 'Bearer ' + result.handle } });
        if (!check.ok || (await check.json()).ok !== true) throw new Error();
        handle = result.handle;
        selectedTab = typeof event.data.tab === 'string' ? event.data.tab : null;
        window.addEventListener('orbit:mobile-tab', e => window.parent.postMessage({
          type: 'orbit:machine-tab', tab: (e as CustomEvent<string>).detail,
        }, event.origin));
        const unavailable = () => window.parent.postMessage({ type: 'orbit:machine-unavailable' }, event.origin);
        window.addEventListener('orbit:machine-unavailable', unavailable);
        window.addEventListener('orbit:machine-leave', () => window.parent.postMessage({ type: 'orbit:machine-leave' }, event.origin));
        window.parent.postMessage({ type: 'orbit:machine-connected' }, event.origin);
        resolve();
      } catch {
        window.parent.postMessage({ type: 'orbit:machine-unavailable' }, event.origin);
        reject();
      }
    }
    window.addEventListener('message', receive);
  });
}
