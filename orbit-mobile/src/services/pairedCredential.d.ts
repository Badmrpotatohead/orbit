export function savedPairing(storage: Storage, cookies: Pick<Document, 'cookie'>): string | null;
export function openPairing(urlToken: string | null, storage: Storage, cookies: Pick<Document, 'cookie'>): string | null;
