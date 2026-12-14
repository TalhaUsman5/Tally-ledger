import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Time-based one-time passwords (RFC 6238 over RFC 4226), as every authenticator
 * app (Google Authenticator, 1Password, Authy, Microsoft Authenticator) expects:
 * HMAC-SHA1, 6 digits, 30-second steps. Small enough to own rather than add a
 * dependency, and checked against the RFC's test vectors.
 */
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps accepted either side of now: phones' clocks drift, and people type slowly. */
export const TOTP_WINDOW = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = BASE32.indexOf(ch);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A 160-bit secret, the length RFC 4226 recommends for SHA-1. */
export const newTotpSecret = (): Buffer => randomBytes(20);

export const timeStep = (at: Date | number = Date.now()): number => Math.floor(Number(at) / 1000 / TOTP_PERIOD_SECONDS);

/** HOTP (RFC 4226 §5.3): dynamic truncation of an HMAC over the counter. */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return code.toString().padStart(digits, '0');
}

export const totp = (secret: Buffer, at: Date | number = Date.now()): string => hotp(secret, timeStep(at));

/**
 * The time step a code belongs to, if it's valid now. Callers must also refuse a
 * step at or before the last one accepted, so an observed code can't be replayed.
 */
export function matchTotp(secret: Buffer, code: string, at: Date | number = Date.now()): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const now = timeStep(at);
  let found: number | null = null;
  // Check every step in the window (no early exit), so timing says nothing.
  for (let step = now - TOTP_WINDOW; step <= now + TOTP_WINDOW; step++) {
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code)) && found === null) found = step;
  }
  return found;
}

/** What authenticator apps scan (Google's Key Uri Format). */
export function otpauthUri(secret: Buffer, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Seals secrets at rest with AES-256-GCM: version byte, 12-byte nonce, 16-byte tag,
 * ciphertext. The associated data (the owner's id) binds a sealed value to its row.
 * The version byte leaves room to rotate the key later.
 */
export class SecretBox {
  private static readonly VERSION = 1;
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('SecretBox needs a 32-byte key');
    this.key = key;
  }

  /** Derives a separate key from another secret (HKDF), so the two never share bytes. */
  static derive(fromSecret: string, purpose: string): SecretBox {
    return new SecretBox(Buffer.from(hkdfSync('sha256', fromSecret, 'idempotent-ledger', purpose, 32)));
  }

  seal(plaintext: Buffer, associatedData: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(associatedData));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([Buffer.from([SecretBox.VERSION]), nonce, cipher.getAuthTag(), body]);
  }

  open(sealed: Buffer, associatedData: string): Buffer {
    if (sealed[0] !== SecretBox.VERSION) throw new Error('unknown sealed-secret version');
    const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.subarray(1, 13));
    decipher.setAAD(Buffer.from(associatedData));
    decipher.setAuthTag(sealed.subarray(13, 29));
    return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]);
  }
}
