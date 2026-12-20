import { json, type RequestHandler } from '@sveltejs/kit';
import {
  CHALLENGE_COOKIE,
  CHALLENGE_TTL_SEC,
  NOT_NIP05_ERROR,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  createChallenge,
  lookupAllowedNip05ByPubkey,
  normalizeHexPubkey,
  signToken,
  verifyNip98AuthEvent,
  verifyToken,
  type ChallengePayload,
  type SessionPayload
} from '$lib/monocomposer/nip05Gate.server';

function cookieOpts(url: URL, maxAge: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: url.protocol === 'https:',
    path: '/',
    maxAge
  };
}

function noStoreJson(payload: unknown, status = 200) {
  return json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' }
  });
}

async function handleStatus(
  cookies: Parameters<RequestHandler>[0]['cookies'],
  url: URL
) {
  const session = verifyToken<SessionPayload>(cookies.get(SESSION_COOKIE));
  if (session?.pubkey) {
    // Re-check live registries so revoked NIP-05s lose access immediately.
    const match = await lookupAllowedNip05ByPubkey(session.pubkey);
    if (match) {
      const refreshed: SessionPayload = {
        pubkey: session.pubkey,
        name: match.name,
        domain: match.domain,
        nip05: match.nip05,
        at: session.at,
        exp: session.exp
      };
      cookies.set(SESSION_COOKIE, signToken(refreshed), cookieOpts(url, SESSION_TTL_SEC));
      return noStoreJson({
        ok: true,
        authenticated: true,
        pubkey: session.pubkey,
        name: match.name,
        domain: match.domain,
        nip05: match.nip05
      });
    }
    cookies.delete(SESSION_COOKIE, { path: '/' });
  }
  return noStoreJson({ ok: true, authenticated: false });
}

export const GET: RequestHandler = async ({ cookies, url }) => {
  return handleStatus(cookies, url);
};

export const POST: RequestHandler = async ({ request, cookies, url }) => {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === 'object') {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // Empty or invalid JSON falls through to action handling.
  }

  const action = String(body.action || url.searchParams.get('action') || 'status');

  if (action === 'status') {
    return handleStatus(cookies, url);
  }

  if (action === 'logout') {
    cookies.delete(SESSION_COOKIE, { path: '/' });
    cookies.delete(CHALLENGE_COOKIE, { path: '/' });
    return noStoreJson({ ok: true });
  }

  if (action === 'challenge') {
    const rawPubkey = typeof body.pubkey === 'string' ? body.pubkey.trim() : '';
    let match = null;
    if (rawPubkey !== '') {
      const pubkey = normalizeHexPubkey(rawPubkey);
      if (!pubkey) {
        return noStoreJson({ ok: false, error: 'Invalid public key.' }, 400);
      }
      match = await lookupAllowedNip05ByPubkey(pubkey);
      if (!match) {
        return noStoreJson({ ok: false, code: 'not_nip05', error: NOT_NIP05_ERROR }, 403);
      }
    }

    const challenge = createChallenge();
    cookies.set(CHALLENGE_COOKIE, signToken(challenge), cookieOpts(url, CHALLENGE_TTL_SEC));
    return noStoreJson({
      ok: true,
      nonce: challenge.nonce,
      name: match?.name ?? null,
      domain: match?.domain ?? null,
      nip05: match?.nip05 ?? null
    });
  }

  if (action === 'verify') {
    const challenge = verifyToken<ChallengePayload>(cookies.get(CHALLENGE_COOKIE));
    if (!challenge?.nonce) {
      return noStoreJson(
        { ok: false, error: 'Sign-in challenge expired. Please try again.' },
        400
      );
    }

    const reqHost = request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host;
    const verified = verifyNip98AuthEvent(body.event, {
      expectedNonce: challenge.nonce,
      requestHost: reqHost.split(',')[0].trim()
    });
    if (!verified.ok || !verified.pubkey) {
      return noStoreJson({ ok: false, error: verified.error }, verified.status);
    }

    const match = await lookupAllowedNip05ByPubkey(verified.pubkey);
    if (!match) {
      cookies.delete(CHALLENGE_COOKIE, { path: '/' });
      return noStoreJson({ ok: false, code: 'not_nip05', error: NOT_NIP05_ERROR }, 403);
    }

    cookies.delete(CHALLENGE_COOKIE, { path: '/' });
    const now = Math.floor(Date.now() / 1000);
    const session: SessionPayload = {
      pubkey: verified.pubkey,
      name: match.name,
      domain: match.domain,
      nip05: match.nip05,
      at: now,
      exp: now + SESSION_TTL_SEC
    };
    cookies.set(SESSION_COOKIE, signToken(session), cookieOpts(url, SESSION_TTL_SEC));

    return noStoreJson({
      ok: true,
      pubkey: verified.pubkey,
      name: match.name,
      domain: match.domain,
      nip05: match.nip05
    });
  }

  return noStoreJson({ ok: false, error: 'Unknown action.' }, 400);
};
