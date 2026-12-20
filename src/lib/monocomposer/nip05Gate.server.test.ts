import { describe, it, expect } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  formatNip05,
  lookupAllowedNip05ByPubkey,
  signToken,
  verifyNip98AuthEvent,
  verifyToken
} from './nip05Gate.server';

describe('monocomposer NIP-05 gate', () => {
  const pkZap = '1'.repeat(64);
  const pkSidecar = '2'.repeat(64);
  const pkBoth = '3'.repeat(64);
  const pkRoot = '4'.repeat(64);
  const pkUnknown = '5'.repeat(64);

  const sources = {
    loadZapNames: async () => ({
      alice: pkZap,
      daniel: pkBoth
    }),
    loadSidecarNames: async () => ({
      bob: pkSidecar,
      daniel: pkBoth,
      _: pkRoot
    })
  };

  it('allows zap.cooking and sidecar.top NIP-05 pubkeys and rejects others', async () => {
    expect(await lookupAllowedNip05ByPubkey(pkZap, sources)).toEqual({
      name: 'alice',
      domain: 'zap.cooking',
      nip05: 'alice@zap.cooking'
    });
    expect(await lookupAllowedNip05ByPubkey(pkSidecar, sources)).toEqual({
      name: 'bob',
      domain: 'sidecar.top',
      nip05: 'bob@sidecar.top'
    });
    // Prefers zap.cooking when registered on both domains
    expect(await lookupAllowedNip05ByPubkey(pkBoth, sources)).toEqual({
      name: 'daniel',
      domain: 'zap.cooking',
      nip05: 'daniel@zap.cooking'
    });
    expect(await lookupAllowedNip05ByPubkey(pkRoot, sources)).toEqual({
      name: '_',
      domain: 'sidecar.top',
      nip05: '_@sidecar.top'
    });
    expect(await lookupAllowedNip05ByPubkey(pkUnknown, sources)).toBeNull();
    expect(await lookupAllowedNip05ByPubkey('not-a-pubkey', sources)).toBeNull();
    expect(formatNip05('_', 'zap.cooking')).toBe('_@zap.cooking');
  });

  it('signs and verifies HMAC tokens while rejecting tampered or expired tokens', () => {
    const secret = 'test-secret-123';
    const token = signToken({ nonce: 'abc', exp: 2000 }, secret);
    expect(verifyToken<{ nonce: string; exp: number }>(token, 1500, secret)).toEqual({
      nonce: 'abc',
      exp: 2000
    });
    expect(verifyToken(token, 2001, secret)).toBeNull();
    expect(verifyToken(token + 'x', 1500, secret)).toBeNull();
    expect(verifyToken(token, 1500, 'wrong-secret')).toBeNull();
  });

  it('verifies valid NIP-98 auth events and rejects bad host, challenge, timestamp, or sig', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const now = 1_750_000_000;
    const nonce = 'f'.repeat(64);
    const makeEv = (overrides: Partial<{ kind: number; created_at: number; tags: string[][] }> = {}) =>
      finalizeEvent(
        {
          kind: overrides.kind ?? 27235,
          created_at: overrides.created_at ?? now,
          tags: overrides.tags ?? [
            ['u', 'https://zapcooking-monocomposer.vercel.app/api/monocomposer/auth'],
            ['method', 'POST'],
            ['challenge', nonce]
          ],
          content: 'Sign in to Zap Cooking Monocomposer'
        },
        sk
      );

    const good = verifyNip98AuthEvent(makeEv(), {
      expectedNonce: nonce,
      requestHost: 'zapcooking-monocomposer.vercel.app',
      nowSec: now
    });
    expect(good).toEqual({ ok: true, status: 200, pubkey: pk });

    // Wrong host
    expect(
      verifyNip98AuthEvent(makeEv(), {
        expectedNonce: nonce,
        requestHost: 'evil.example',
        nowSec: now
      }).ok
    ).toBe(false);

    // Wrong challenge nonce
    expect(
      verifyNip98AuthEvent(makeEv(), {
        expectedNonce: '0'.repeat(64),
        requestHost: 'zapcooking-monocomposer.vercel.app',
        nowSec: now
      }).ok
    ).toBe(false);

    // Expired timestamp
    expect(
      verifyNip98AuthEvent(makeEv({ created_at: now - 300 }), {
        expectedNonce: nonce,
        requestHost: 'zapcooking-monocomposer.vercel.app',
        nowSec: now
      }).ok
    ).toBe(false);

    // Tampered signature
    const badSig = { ...makeEv(), sig: '0'.repeat(128) };
    const sigRes = verifyNip98AuthEvent(badSig, {
      expectedNonce: nonce,
      requestHost: 'zapcooking-monocomposer.vercel.app',
      nowSec: now
    });
    expect(sigRes.ok).toBe(false);
    expect(sigRes.status).toBe(403);
  });
});
