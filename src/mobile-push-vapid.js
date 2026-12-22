import webPush from 'web-push';
import { getOrCreateSecretRecord } from './vault.js';

export const WEB_PUSH_VAPID_SERVICE = 'web-push-vapid';
export const WEB_PUSH_VAPID_SUBJECT = 'https://sivants.com';

function validKey(value) {
  return typeof value === 'string' && value.length >= 32 && value.length <= 512;
}

export class MobilePushVapidService {
  constructor({ webPushClient = webPush, getOrCreateRecord = getOrCreateSecretRecord } = {}) {
    this.webPushClient = webPushClient;
    this.getOrCreateRecord = getOrCreateRecord;
    this.inFlight = null;
  }

  async getKeyPair() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.#loadOrCreate();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async #loadOrCreate() {
    try {
      const result = await this.getOrCreateRecord(WEB_PUSH_VAPID_SERVICE, () => {
        const generated = this.webPushClient.generateVAPIDKeys();
        if (!validKey(generated?.privateKey) || !validKey(generated?.publicKey)) {
          throw new Error('web-push returned an invalid VAPID key pair.');
        }
        const createdAt = new Date().toISOString();
        return {
          // The vault's generic `key` accessor is used by user-facing vault
          // tools, so it deliberately contains only the public value. The
          // private key lives solely in the encrypted server-side record.
          key: generated.publicKey,
          label: 'Web Push VAPID private key',
          metadata: { privateKey: generated.privateKey, publicKey: generated.publicKey, createdAt },
        };
      }, { label: 'Web Push VAPID private key' });

      const record = result?.record;
      if (!validKey(record?.privateKey) || !validKey(record?.publicKey)) {
        return {
          available: false,
          code: 'VAPID_RECORD_INVALID',
          error: 'The persisted VAPID key record is incomplete. Repair the encrypted vault entry before enabling push notifications.',
        };
      }
      return {
        available: true,
        privateKey: record.privateKey,
        publicKey: record.publicKey,
        createdAt: record.createdAt || null,
      };
    } catch {
      return {
        available: false,
        code: 'VAULT_UNAVAILABLE',
        error: 'Push notifications are unavailable because the encrypted vault is locked or unavailable.',
      };
    }
  }

  async getPublicKey() {
    const pair = await this.getKeyPair();
    if (!pair.available) return pair;
    return { available: true, publicKey: pair.publicKey, createdAt: pair.createdAt };
  }
}
