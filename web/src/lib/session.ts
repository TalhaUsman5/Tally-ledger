import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ACCESS_COOKIE } from './tokens';

/**
 * The vendor's own sign-in, held by this server ("backend for frontend").
 * The browser only has two httpOnly cookies it can't read; this app calls the
 * ledger API as the vendor with the access token, so the API, not this app,
 * decides what the vendor may see and move. src/proxy.ts refreshes the access
 * token before it expires.
 */
export { ACCESS_COOKIE, REFRESH_COOKIE } from './tokens';

/** The signed-in vendor's access token, or a trip to the sign-in page. */
export async function accessToken(): Promise<string> {
  const token = (await cookies()).get(ACCESS_COOKIE)?.value;
  if (!token) redirect('/welcome');
  return token;
}

export const devToolsEnabled = () => process.env.LEDGER_DEV_TOOLS !== 'false';
