import { type NextRequest, NextResponse } from 'next/server';
import { accessToken } from '@/lib/session';

const BASE = process.env.LEDGER_API_URL ?? 'http://localhost:3000';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

/**
 * The CSV download: a plain GET form on /statements submits here, and this
 * streams the API's file through as the vendor. The browser never sees a token.
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams;
  const from = q.get('from') ?? '';
  const to = q.get('to') ?? '';
  const currency = q.get('currency') ?? 'NGN';
  const back = (error: string) => {
    const url = new URL('/statements', request.url);
    url.searchParams.set('from', from);
    url.searchParams.set('to', to);
    url.searchParams.set('error', error);
    return NextResponse.redirect(url, 303);
  };
  if (!DAY.test(from) || !DAY.test(to) || !CURRENCY.test(currency)) return back('Choose a start and an end date.');

  let res: Response;
  try {
    res = await fetch(`${BASE}/v1/me/exports/transactions?${new URLSearchParams({ from, to, currency })}`, {
      headers: { Authorization: `Bearer ${await accessToken()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return back('The ledger API isn’t responding. Try again in a minute.');
  }
  if (res.status === 401) return NextResponse.redirect(new URL('/welcome?ended=1', request.url), 303);
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    return back(json?.error?.message ?? `The export failed (HTTP ${res.status}).`);
  }
  return new Response(res.body, {
    headers: {
      'Content-Type': res.headers.get('Content-Type') ?? 'text/csv; charset=utf-8',
      'Content-Disposition': res.headers.get('Content-Disposition') ?? 'attachment; filename="transactions.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
