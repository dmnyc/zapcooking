import type { PageServerLoad } from './$types';
import {
  SESSION_COOKIE,
  lookupAllowedNip05ByPubkey,
  verifyToken,
  type AllowedNip05Domain,
  type SessionPayload
} from '$lib/monocomposer/nip05Gate.server';

export interface MonocomposerInitialAuth {
  authenticated: boolean;
  pubkey?: string;
  name?: string;
  domain?: AllowedNip05Domain;
  nip05?: string;
}

export const load: PageServerLoad = async ({ cookies }) => {
  const session = verifyToken<SessionPayload>(cookies.get(SESSION_COOKIE));
  if (session?.pubkey) {
    const match = await lookupAllowedNip05ByPubkey(session.pubkey);
    if (match) {
      return {
        initialAuth: {
          authenticated: true,
          pubkey: session.pubkey,
          name: match.name,
          domain: match.domain,
          nip05: match.nip05
        } satisfies MonocomposerInitialAuth
      };
    }
    cookies.delete(SESSION_COOKIE, { path: '/' });
  }

  return {
    initialAuth: { authenticated: false } satisfies MonocomposerInitialAuth
  };
};
