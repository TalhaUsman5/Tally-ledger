/**
 * Money arrives from the API as integer strings in minor units ("2500000" =
 * ₦25,000.00). We never turn it into a float to *format* it: the minor-unit
 * string becomes an exact decimal string, which Intl.NumberFormat accepts.
 * (Charts are the one place we convert to a number, for pixel positions only.)
 */

const EXPONENT: Record<string, number> = { NGN: 2, GHS: 2, KES: 2, ZAR: 2, USD: 2 };
const LOCALE: Record<string, string> = { NGN: 'en-NG', GHS: 'en-GH', KES: 'en-KE', ZAR: 'en-ZA', USD: 'en-US' };

export const CURRENCY_NAMES: Record<string, string> = {
  NGN: 'Nigerian naira',
  USD: 'US dollar',
  GHS: 'Ghanaian cedi',
  KES: 'Kenyan shilling',
  ZAR: 'South African rand',
};

export function toDecimalString(minor: string, currency: string): string {
  const exp = EXPONENT[currency] ?? 2;
  const negative = minor.startsWith('-');
  const digits = (negative ? minor.slice(1) : minor).padStart(exp + 1, '0');
  const whole = digits.slice(0, digits.length - exp);
  const frac = digits.slice(digits.length - exp);
  return `${negative ? '-' : ''}${whole}${exp ? `.${frac}` : ''}`;
}

type Format = { sign?: boolean; compact?: boolean; noSymbol?: boolean };

export function formatMoney(minor: string, currency: string, opts: Format = {}): string {
  const nf = new Intl.NumberFormat(LOCALE[currency] ?? 'en-US', {
    style: opts.noSymbol ? 'decimal' : 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
    notation: opts.compact ? 'compact' : 'standard',
    minimumFractionDigits: opts.compact ? 0 : (EXPONENT[currency] ?? 2),
    maximumFractionDigits: opts.compact ? 1 : (EXPONENT[currency] ?? 2),
    signDisplay: opts.sign ? 'exceptZero' : 'auto',
  });
  // Exact decimal string input (Intl.NumberFormat v3); no float rounding.
  return nf.format(toDecimalString(minor, currency) as unknown as number);
}

/** Major units as a JS number. For chart geometry only, never for display or arithmetic. */
export function toChartNumber(minor: string, currency: string): number {
  return Number(minor) / 10 ** (EXPONENT[currency] ?? 2);
}

/** "12,500.50" (major units, as typed) → "1250050" (minor units), or null when invalid. */
export function parseMajorInput(value: string, currency: string): string | null {
  const exp = EXPONENT[currency] ?? 2;
  const cleaned = value.replace(/[,\s]/g, '');
  const match = new RegExp(`^(\\d{1,13})(?:\\.(\\d{0,${exp}}))?$`).exec(cleaned);
  if (!match) return null;
  const minor = `${match[1]}${(match[2] ?? '').padEnd(exp, '0')}`.replace(/^0+(?=\d)/, '');
  return /^[1-9]\d*$/.test(minor) ? minor : null;
}

export function compareMinor(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

export const shortId = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8).toUpperCase();
