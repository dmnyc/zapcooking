/**
 * Server-side NIP-05 gate & NIP-98 cryptographic authentication for the
 * standalone /monocomposer route.
 *
 * Mirrors sidecar.top/composer/auth.php, expanded to allow accounts holding
 * an active NIP-05 on either `zap.cooking` or `sidecar.top`.
 *
 * Uses stateless HMAC-SHA256 signed HttpOnly cookies so challenge + session
 * verification work reliably across serverless Vercel invocations.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { getEventHash, verifyEvent, type Event as NostrEvent } from 'nostr-tools';
import { loadHandleDirectory } from '$lib/handleDirectory.server';

export type AllowedNip05Domain = 'zap.cooking' | 'sidecar.top';

export interface AllowedNip05Match {
  name: string;
  domain: AllowedNip05Domain;
  nip05: string;
}

export interface ChallengePayload {
  nonce: string;
  exp: number;
}

export interface SessionPayload {
  pubkey: string;
  name: string;
  domain: AllowedNip05Domain;
  nip05: string;
  at: number;
  exp: number;
}

export const CHALLENGE_COOKIE = 'zc_mono_challenge';
export const SESSION_COOKIE = 'zc_mono_session';
export const CHALLENGE_TTL_SEC = 300;
export const SESSION_TTL_SEC = 60 * 60 * 24;
export const AUTH_TIMESTAMP_SKEW_SEC = 180;

export const NOT_NIP05_ERROR =
  'This composer is gated to accounts with a zap.cooking or sidecar.top NIP-05.';

const SIDECAR_NOSTR_JSON = 'https://sidecar.top/.well-known/nostr.json';
const ZAPCOOKING_NOSTR_JSON = 'https://zap.cooking/.well-known/nostr.json';
const REMOTE_CACHE_TTL_MS = 60 * 1000;

let sidecarCache: { names: Record<string, string>; fetchedAt: number } | null = null;
let sidecarInFlight: Promise<Record<string, string>> | null = null;
let zapFallbackCache: { names: Record<string, string>; fetchedAt: number } | null = null;
let zapFallbackInFlight: Promise<Record<string, string>> | null = null;

// Ephemeral fallback secret for local dev when no env secret is configured.
const EPHEMERAL_FALLBACK_SECRET = bytesToHex(randomBytes(32));

export function normalizeHexPubkey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : null;
}

export function formatNip05(name: string, domain: AllowedNip05Domain): string {
  return name === '_' ? `_@${domain}` : `${name}@${domain}`;
}

function getSigningSecret(): string {
  return (
    process.env.MONOCOMPOSER_AUTH_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.VERCEL_PROJECT_ID ||
    EPHEMERAL_FALLBACK_SECRET
  );
}

const textDecoder = new TextDecoder();

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function hmacSha256(secret: string, data: string): Uint8Array {
  return hmac(sha256, utf8ToBytes(secret), utf8ToBytes(data));
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Uint8Array | null {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function signToken<T extends object>(payload: T, secret = getSigningSecret()): string {
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = base64UrlEncode(hmacSha256(secret, body));
  return `${body}.${sig}`;
}

export function verifyToken<T extends { exp?: number }>(
  token: string | undefined | null,
  nowSec = Math.floor(Date.now() / 1000),
  secret = getSigningSecret()
): T | null {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const sigStr = token.slice(dot + 1);
  const expectedSig = hmacSha256(secret, body);
  const actualSig = base64UrlDecode(sigStr);
  if (!actualSig || !constantTimeEqual(expectedSig, actualSig)) return null;

  const decoded = base64UrlDecode(body);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(textDecoder.decode(decoded)) as T;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.exp === 'number' && nowSec > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createChallenge(nowSec = Math.floor(Date.now() / 1000)): ChallengePayload {
  return {
    nonce: bytesToHex(randomBytes(32)),
    exp: nowSec + CHALLENGE_TTL_SEC
  };
}

async function fetchNostrJsonNames(url: string, fetcher: typeof fetch = fetch): Promise<Record<string, string>> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return {};
    const data = await res.json();
    if (data && typeof data === 'object' && data.names && typeof data.names === 'object') {
      return data.names as Record<string, string>;
    }
  } catch {
    // Upstream unreachable — handled by caller.
  }
  return {};
}

async function loadSidecarNames(fetcher: typeof fetch = fetch): Promise<Record<string, string>> {
  if (sidecarCache && Date.now() - sidecarCache.fetchedAt < REMOTE_CACHE_TTL_MS) {
    return sidecarCache.names;
  }
  if (sidecarInFlight) return sidecarInFlight;
  sidecarInFlight = fetchNostrJsonNames(SIDECAR_NOSTR_JSON, fetcher).then((names) => {
    sidecarCache = { names, fetchedAt: Date.now() };
    sidecarInFlight = null;
    return names;
  });
  return sidecarInFlight;
}

async function loadZapFallbackNames(fetcher: typeof fetch = fetch): Promise<Record<string, string>> {
  if (zapFallbackCache && Date.now() - zapFallbackCache.fetchedAt < REMOTE_CACHE_TTL_MS) {
    return zapFallbackCache.names;
  }
  if (zapFallbackInFlight) return zapFallbackInFlight;
  zapFallbackInFlight = fetchNostrJsonNames(ZAPCOOKING_NOSTR_JSON, fetcher).then((names) => {
    zapFallbackCache = { names, fetchedAt: Date.now() };
    zapFallbackInFlight = null;
    return names;
  });
  return zapFallbackInFlight;
}

function findNameByPubkey(names: Record<string, string>, pubkey: string): string | null {
  let rootFallback: string | null = null;
  for (const [name, pk] of Object.entries(names)) {
    if (typeof pk !== 'string') continue;
    if (pk.trim().toLowerCase() === pubkey) {
      if (name === '_') {
        rootFallback = '_';
      } else {
        return name;
      }
    }
  }
  return rootFallback;
}

export interface DirectorySources {
  loadZapNames?: () => Promise<Record<string, string>>;
  loadSidecarNames?: () => Promise<Record<string, string>>;
}

/**
 * Look up a pubkey across `zap.cooking` and `sidecar.top` NIP-05 directories.
 * Prefers `zap.cooking` if the same pubkey is registered on both domains.
 */
export async function lookupAllowedNip05ByPubkey(
  rawPubkey: string,
  sources?: DirectorySources
): Promise<AllowedNip05Match | null> {
  const pubkey = normalizeHexPubkey(rawPubkey);
  if (!pubkey) return null;

  const [zapNames, sidecarNames] = await Promise.all([
    sources?.loadZapNames
      ? sources.loadZapNames()
      : loadHandleDirectory().then(async (primary) => {
          if (findNameByPubkey(primary, pubkey)) return primary;
          const fallback = await loadZapFallbackNames();
          return { ...fallback, ...primary };
        }),
    sources?.loadSidecarNames ? sources.loadSidecarNames() : loadSidecarNames()
  ]);

  const zapName = findNameByPubkey(zapNames, pubkey);
  if (zapName !== null) {
    return { name: zapName, domain: 'zap.cooking', nip05: formatNip05(zapName, 'zap.cooking') };
  }

  const sidecarName = findNameByPubkey(sidecarNames, pubkey);
  if (sidecarName !== null) {
    return { name: sidecarName, domain: 'sidecar.top', nip05: formatNip05(sidecarName, 'sidecar.top') };
  }

  return null;
}

export interface VerifyAuthEventResult {
  ok: boolean;
  status: number;
  error?: string;
  pubkey?: string;
}

/**
 * Validate a signed NIP-98 (kind 27235) authentication event against the
 * issued challenge nonce and request host/path.
 */
export function verifyNip98AuthEvent(
  rawEvent: unknown,
  opts: {
    expectedNonce: string;
    requestHost: string;
    expectedPathSuffix?: string;
    nowSec?: number;
  }
): VerifyAuthEventResult {
  if (!rawEvent || typeof rawEvent !== 'object') {
    return { ok: false, status: 400, error: 'Missing signed authentication event.' };
  }
  const ev = rawEvent as Record<string, unknown>;
  const id = typeof ev.id === 'string' ? ev.id.toLowerCase() : '';
  const pubkey = typeof ev.pubkey === 'string' ? ev.pubkey.toLowerCase() : '';
  const sig = typeof ev.sig === 'string' ? ev.sig.toLowerCase() : '';
  const kind = typeof ev.kind === 'number' && Number.isInteger(ev.kind) ? ev.kind : -1;
  const createdAt =
    typeof ev.created_at === 'number' && Number.isInteger(ev.created_at) ? ev.created_at : 0;
  const tags = Array.isArray(ev.tags) ? ev.tags : null;
  const content = typeof ev.content === 'string' ? ev.content : null;

  if (
    kind !== 27235 ||
    tags === null ||
    content === null ||
    !/^[0-9a-f]{64}$/.test(id) ||
    !/^[0-9a-f]{64}$/.test(pubkey) ||
    !/^[0-9a-f]{128}$/.test(sig)
  ) {
    return { ok: false, status: 400, error: 'Malformed authentication event.' };
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - createdAt) > AUTH_TIMESTAMP_SKEW_SEC) {
    return { ok: false, status: 400, error: 'Authentication event timestamp is out of range.' };
  }

  let uTag: string | null = null;
  let methodTag: string | null = null;
  let challengeTag: string | null = null;
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    if (tag[0] === 'u') uTag = String(tag[1]);
    else if (tag[0] === 'method') methodTag = String(tag[1]).toUpperCase();
    else if (tag[0] === 'challenge') challengeTag = String(tag[1]);
  }

  let parsedU: URL | null = null;
  if (uTag) {
    try {
      parsedU = new URL(uTag);
    } catch {
      parsedU = null;
    }
  }
  const reqHost = opts.requestHost.toLowerCase().replace(/:\d+$/, '');
  const uHost = parsedU ? parsedU.hostname.toLowerCase() : '';
  const uPath = parsedU ? parsedU.pathname : '';
  const suffix = opts.expectedPathSuffix ?? '/api/monocomposer/auth';

  if (!parsedU || !uHost || uHost !== reqHost || !uPath.endsWith(suffix)) {
    return { ok: false, status: 400, error: 'Authentication URL mismatch.' };
  }
  if (methodTag !== 'POST') {
    return { ok: false, status: 400, error: 'Authentication method mismatch.' };
  }

  const expectedBuf = utf8ToBytes(opts.expectedNonce);
  const actualBuf = utf8ToBytes(challengeTag ?? '');
  if (!challengeTag || !constantTimeEqual(expectedBuf, actualBuf)) {
    return { ok: false, status: 400, error: 'Authentication challenge mismatch.' };
  }

  const normalizedEv: NostrEvent = {
    id,
    pubkey,
    created_at: createdAt,
    kind,
    tags: tags as string[][],
    content,
    sig
  };

  const expectedId = getEventHash({
    pubkey,
    created_at: createdAt,
    kind,
    tags: tags as string[][],
    content
  });
  if (!constantTimeEqual(utf8ToBytes(expectedId), utf8ToBytes(id))) {
    return { ok: false, status: 400, error: 'Event hash verification failed.' };
  }

  if (!verifyEvent(normalizedEv)) {
    return { ok: false, status: 403, error: 'Invalid Schnorr signature.' };
  }

  return { ok: true, status: 200, pubkey };
}

export function resetNip05GateCachesForTests(): void {
  sidecarCache = null;
  sidecarInFlight = null;
  zapFallbackCache = null;
  zapFallbackInFlight = null;
}
