/**
 * Standalone NIP-46 (Nostr Connect) client + NDK signer bridge for /monocomposer.
 *
 * Ported from sidecar-site's web-nip46.js onto Zap Cooking's bundled nostr-tools:
 * supports pasted bunker:// URIs and client-initiated nostrconnect:// QR pairing,
 * with NIP-44 encryption (automatic NIP-04 fallback) and interactive auth_url prompts.
 */

import {
  SimplePool,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip04,
  nip44,
  utils,
  type Event as NostrEvent,
  type EventTemplate
} from 'nostr-tools';
import { NDKUser, type NDKSigner, type NostrEvent as NdkNostrEvent } from '@nostr-dev-kit/ndk';

export const DEFAULT_CONNECT_RELAYS = [
  'wss://relay.nsec.app',
  'wss://relay.damus.io',
  'wss://relay.primal.net'
];

const PERMS = 'sign_event,nip44_encrypt,nip44_decrypt';

export interface SavedNip46Session {
  clientSecKeyHex: string;
  remoteSignerPubkey: string;
  userPubkey: string;
  relays: string[];
  useNip04: boolean;
}

export interface MonocomposerSigner {
  type: 'nip07' | 'nip46';
  pubkey: string;
  signEvent: (template: EventTemplate) => Promise<NostrEvent>;
  nip44Encrypt?: (peerPubkey: string, plaintext: string) => Promise<string>;
  nip44Decrypt?: (peerPubkey: string, ciphertext: string) => Promise<string>;
  disconnect?: () => void;
  serialize?: () => SavedNip46Session;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = String(hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(nBytes: number): string {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

function normalizeRelay(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!/^wss?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return null;
    return utils.normalizeURL(u.href);
  } catch {
    return null;
  }
}

export function parseBunkerUri(raw: string): {
  remoteSignerPubkey: string;
  relays: string[];
  secret: string;
} {
  const trimmed = String(raw || '').trim();
  if (!/^bunker:\/\//i.test(trimmed)) {
    throw new Error('Enter a valid bunker:// URI.');
  }
  let u: URL;
  try {
    u = new URL(trimmed.replace(/^bunker:\/\//i, 'https://'));
  } catch {
    throw new Error('Could not parse that bunker:// URI.');
  }
  const remoteSignerPubkey = (u.hostname || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(remoteSignerPubkey)) {
    throw new Error('Invalid remote signer public key in bunker:// URI.');
  }
  const relays: string[] = [];
  for (const r of u.searchParams.getAll('relay')) {
    const norm = normalizeRelay(r);
    if (norm && !relays.includes(norm)) relays.push(norm);
  }
  if (!relays.length) {
    throw new Error('The bunker:// URI must include at least one relay parameter.');
  }
  const secret = u.searchParams.get('secret') || '';
  return { remoteSignerPubkey, relays, secret };
}

type HandshakeHandler = (ev: NostrEvent, msg: Record<string, unknown>) => Promise<boolean> | boolean;

export class Nip46Client {
  clientSk: Uint8Array;
  clientPk: string;
  relays: string[];
  remoteSignerPubkey: string;
  userPubkey: string;
  useNip04: boolean;
  onAuthUrl: ((url: string) => void) | null;
  private pool: SimplePool;
  private sub: { close: () => void } | null = null;
  private pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private seenIds = new Set<string>();
  private closed = false;
  private onIncoming: HandshakeHandler | null = null;

  constructor(opts: {
    clientSk: Uint8Array;
    relays: string[];
    remoteSignerPubkey?: string;
    userPubkey?: string;
    useNip04?: boolean;
    onAuthUrl?: ((url: string) => void) | null;
  }) {
    this.clientSk = opts.clientSk;
    this.clientPk = getPublicKey(opts.clientSk);
    this.relays = [...opts.relays];
    this.remoteSignerPubkey = opts.remoteSignerPubkey || '';
    this.userPubkey = opts.userPubkey || '';
    this.useNip04 = !!opts.useNip04;
    this.onAuthUrl = typeof opts.onAuthUrl === 'function' ? opts.onAuthUrl : null;
    this.pool = new SimplePool();
  }

  private convKey(peerPk: string): Uint8Array {
    return nip44.getConversationKey(this.clientSk, peerPk);
  }

  async encryptPayload(peerPk: string, plaintext: string): Promise<string> {
    if (this.useNip04) {
      return nip04.encrypt(this.clientSk, peerPk, plaintext);
    }
    return nip44.encrypt(plaintext, this.convKey(peerPk));
  }

  private async decryptPayload(peerPk: string, ciphertext: string): Promise<string> {
    const looksNip04 = typeof ciphertext === 'string' && ciphertext.includes('?iv=');
    if (looksNip04) {
      const pt = await nip04.decrypt(this.clientSk, peerPk, ciphertext);
      this.useNip04 = true;
      return pt;
    }
    try {
      return nip44.decrypt(ciphertext, this.convKey(peerPk));
    } catch (e) {
      try {
        const pt = await nip04.decrypt(this.clientSk, peerPk, ciphertext);
        this.useNip04 = true;
        return pt;
      } catch {
        throw e;
      }
    }
  }

  startListening(onHandshake?: HandshakeHandler): void {
    if (this.sub) return;
    const since = Math.floor(Date.now() / 1000) - 30;
    this.onIncoming = onHandshake || null;
    this.sub = this.pool.subscribeMany(
      this.relays,
      { kinds: [24133], '#p': [this.clientPk], since },
      {
        onevent: (ev: NostrEvent) => {
          this.handleEvent(ev).catch(() => {});
        }
      }
    );
  }

  private async handleEvent(ev: NostrEvent): Promise<void> {
    if (this.closed || !ev || ev.kind !== 24133) return;
    if (this.seenIds.has(ev.id)) return;
    this.seenIds.add(ev.id);
    if (this.remoteSignerPubkey && ev.pubkey !== this.remoteSignerPubkey) return;

    let msg: Record<string, unknown>;
    try {
      const pt = await this.decryptPayload(ev.pubkey, ev.content);
      msg = JSON.parse(pt);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (this.onIncoming) {
      const handled = await this.onIncoming(ev, msg);
      if (handled) return;
    }

    const id = typeof msg.id === 'string' ? msg.id : '';
    if (!id || !this.pending.has(id)) return;

    if (msg.result === 'auth_url' && typeof msg.error === 'string' && /^https?:\/\//i.test(msg.error)) {
      this.onAuthUrl?.(msg.error);
      return;
    }

    const entry = this.pending.get(id)!;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(String(msg.error)));
    } else {
      entry.resolve(msg.result);
    }
  }

  async rpc(method: string, params: string[] = [], timeoutMs = 90000): Promise<unknown> {
    if (this.closed) throw new Error('NIP-46 session is closed.');
    if (!this.remoteSignerPubkey) throw new Error('Remote signer is not connected.');
    this.startListening();

    const id = randomHex(12);
    const payload = JSON.stringify({ id, method, params });
    const encrypted = await this.encryptPayload(this.remoteSignerPubkey, payload);
    const ev = finalizeEvent(
      {
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', this.remoteSignerPubkey]],
        content: encrypted
      },
      this.clientSk
    );

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Remote signer timed out waiting for approval.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });

      const pubs = this.pool.publish(this.relays, ev);
      Promise.any(pubs).catch(() => {
        if (this.pending.has(id)) {
          const p = this.pending.get(id)!;
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(new Error('Could not reach any NIP-46 relay.'));
        }
      });
    });
  }

  async getPublicKey(): Promise<string> {
    const res = await this.rpc('get_public_key', [], 60000);
    const pk = String(res || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pk)) {
      throw new Error('Remote signer returned an invalid public key.');
    }
    this.userPubkey = pk;
    return pk;
  }

  async signEvent(template: EventTemplate): Promise<NostrEvent> {
    const clean = {
      kind: template.kind,
      created_at: template.created_at || Math.floor(Date.now() / 1000),
      tags: Array.isArray(template.tags) ? template.tags : [],
      content: typeof template.content === 'string' ? template.content : ''
    };
    const raw = await this.rpc('sign_event', [JSON.stringify(clean)], 115000);
    const signed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as NostrEvent;
    if (!signed || !signed.id || !signed.sig || !signed.pubkey) {
      throw new Error('Remote signer returned an invalid signed event.');
    }
    return signed;
  }

  async nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string> {
    const res = await this.rpc('nip44_encrypt', [peerPubkey, String(plaintext)], 60000);
    if (typeof res !== 'string' || !res) {
      throw new Error('NIP-44 encryption failed on remote signer.');
    }
    return res;
  }

  async nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string> {
    const res = await this.rpc('nip44_decrypt', [peerPubkey, String(ciphertext)], 60000);
    if (typeof res !== 'string') {
      throw new Error('NIP-44 decryption failed on remote signer.');
    }
    return res;
  }

  serialize(): SavedNip46Session {
    return {
      clientSecKeyHex: bytesToHex(this.clientSk),
      remoteSignerPubkey: this.remoteSignerPubkey,
      userPubkey: this.userPubkey,
      relays: [...this.relays],
      useNip04: this.useNip04
    };
  }

  disconnect(): void {
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('NIP-46 disconnected.'));
    }
    this.pending.clear();
    try {
      this.sub?.close();
    } catch {
      // ignore
    }
    this.sub = null;
    try {
      this.pool.close(this.relays);
    } catch {
      // ignore
    }
  }
}

export async function connectBunker(
  bunkerUri: string,
  opts: { onAuthUrl?: (url: string) => void } = {}
): Promise<Nip46Client> {
  const { remoteSignerPubkey, relays, secret } = parseBunkerUri(bunkerUri);
  const clientSk = generateSecretKey();
  const client = new Nip46Client({
    clientSk,
    relays,
    remoteSignerPubkey,
    onAuthUrl: opts.onAuthUrl
  });
  client.startListening();
  try {
    const params = secret ? [remoteSignerPubkey, secret, PERMS] : [remoteSignerPubkey, '', PERMS];
    await client.rpc('connect', params, 90000);
    await client.getPublicKey();
    return client;
  } catch (err) {
    client.disconnect();
    throw err;
  }
}

export function startNostrConnect(opts: {
  name?: string;
  url?: string;
  relays?: string[];
  timeoutMs?: number;
  onAuthUrl?: (url: string) => void;
} = {}): {
  uri: string;
  relays: string[];
  promise: Promise<Nip46Client>;
  cancel: () => void;
} {
  const relays =
    Array.isArray(opts.relays) && opts.relays.length ? opts.relays : DEFAULT_CONNECT_RELAYS;
  const clientSk = generateSecretKey();
  const clientPk = getPublicKey(clientSk);
  const secret = randomHex(16);

  const qs = new URLSearchParams();
  for (const r of relays) qs.append('relay', r);
  qs.set('secret', secret);
  qs.set('name', opts.name || 'Zap Cooking Monocomposer');
  qs.set('url', opts.url || (typeof location !== 'undefined' ? location.origin : 'https://zap.cooking'));
  qs.set('perms', PERMS);
  const uri = `nostrconnect://${clientPk}?${qs.toString()}`;

  const client = new Nip46Client({
    clientSk,
    relays,
    onAuthUrl: opts.onAuthUrl
  });

  let settled = false;
  const promise = new Promise<Nip46Client>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.disconnect();
      reject(new Error('Timed out waiting for remote signer to scan the QR code.'));
    }, opts.timeoutMs || 180000);

    client.startListening(async (ev, msg) => {
      if (settled) return false;
      const isSecretMatch = msg.result === secret || msg.result === 'ack';
      const isConnectReq = msg.method === 'connect';
      if (!isSecretMatch && !isConnectReq) return false;

      settled = true;
      clearTimeout(timer);
      client.remoteSignerPubkey = ev.pubkey;

      try {
        if (isConnectReq && typeof msg.id === 'string') {
          const ackPayload = JSON.stringify({ id: msg.id, result: 'ack' });
          const enc = await client.encryptPayload(ev.pubkey, ackPayload);
          const ackEv = finalizeEvent(
            {
              kind: 24133,
              created_at: Math.floor(Date.now() / 1000),
              tags: [['p', ev.pubkey]],
              content: enc
            },
            client.clientSk
          );
          await Promise.any(client['pool'].publish(client.relays, ackEv)).catch(() => {});
        }
        await client.getPublicKey();
        resolve(client);
      } catch (err) {
        client.disconnect();
        reject(err);
      }
      return true;
    });
  });

  return {
    uri,
    relays,
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      client.disconnect();
    }
  };
}

export function restoreNip46Session(
  saved: SavedNip46Session | null | undefined,
  opts: { onAuthUrl?: (url: string) => void } = {}
): Nip46Client | null {
  if (
    !saved ||
    !saved.clientSecKeyHex ||
    !saved.remoteSignerPubkey ||
    !saved.userPubkey ||
    !Array.isArray(saved.relays) ||
    !saved.relays.length
  ) {
    return null;
  }
  const client = new Nip46Client({
    clientSk: hexToBytes(saved.clientSecKeyHex),
    relays: saved.relays,
    remoteSignerPubkey: saved.remoteSignerPubkey,
    userPubkey: saved.userPubkey,
    useNip04: !!saved.useNip04,
    onAuthUrl: opts.onAuthUrl
  });
  client.startListening();
  return client;
}

/**
 * Adapts a MonocomposerSigner (NIP-07 or NIP-46) into an NDKSigner so
 * src/lib/sidecar/host.ts (`ownerSign`) and NDK publish/draft flows sign
 * through the exact authenticated signer.
 */
export function createMonocomposerNdkSigner(signer: MonocomposerSigner): NDKSigner {
  const userObj = new NDKUser({ pubkey: signer.pubkey });
  return {
    async blockUntilReady() {
      return userObj;
    },
    async user() {
      return userObj;
    },
    async sign(event: NdkNostrEvent): Promise<string> {
      const signed = await signer.signEvent({
        kind: event.kind ?? 1,
        created_at: event.created_at ?? Math.floor(Date.now() / 1000),
        tags: event.tags ?? [],
        content: event.content ?? ''
      });
      return signed.sig;
    },
    async encrypt(recipient: NDKUser, value: string): Promise<string> {
      if (!signer.nip44Encrypt) throw new Error('Signer does not support NIP-44 encryption');
      return signer.nip44Encrypt(recipient.pubkey, value);
    },
    async decrypt(sender: NDKUser, value: string): Promise<string> {
      if (!signer.nip44Decrypt) throw new Error('Signer does not support NIP-44 decryption');
      return signer.nip44Decrypt(sender.pubkey, value);
    }
  } as unknown as NDKSigner;
}
