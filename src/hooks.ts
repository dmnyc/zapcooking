import type { Reroute } from '@sveltejs/kit';
import { env } from '$env/dynamic/public';

/**
 * On dedicated standalone Monocomposer deployments (PUBLIC_MONOCOMPOSER_ROOT=1),
 * serve the /monocomposer route directly at / while keeping the browser URL at /.
 */
export const reroute: Reroute = ({ url }) => {
  if (env.PUBLIC_MONOCOMPOSER_ROOT === '1' && url.pathname === '/') {
    return '/monocomposer';
  }
};
