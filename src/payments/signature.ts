import { createHmac, timingSafeEqual } from 'node:crypto';

/** Paystack signs the raw request body with HMAC-SHA512 using the secret key. */
export function computePaystackSignature(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha512', secret).update(rawBody).digest('hex');
}

export function verifyPaystackSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || !/^[0-9a-f]+$/i.test(header)) return false;
  const expected = Buffer.from(computePaystackSignature(rawBody, secret), 'hex');
  const given = Buffer.from(header, 'hex');
  // timingSafeEqual needs equal lengths; comparing lengths leaks nothing useful.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
