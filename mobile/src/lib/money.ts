/**
 * Money arrives as integer strings in minor units ("2500000" = ₦25,000.00).
 * Formatting is done on the digit string itself: no floats, and no reliance on
 * Intl currency features that differ between Hermes (the app's JS engine) and
 * browsers. Charts are the only place amounts become numbers (pixels only).
 */

const EXPONENT: Record<string, number> = { NGN: 2, GHS: 2, KES: 2, ZAR: 2, USD: 2 };
const SYMBOL: Record<string, string> = { NGN: '₦', USD: '$', GHS: 'GH₵', KES: 'KSh ', ZAR: 'R' };

export const CURRENCY_NAMES: Record<string, string> = {
  NGN: 'Nigerian naira',
  USD: 'US dollar',
  GHS: 'Ghanaian cedi',
  KES: 'Kenyan shilling',
  ZAR: 'South African rand',
};

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function formatMoney(minor: string, currency: string, opts: { sign?: boolean; compact?: boolean } = {}): string {
  const exp = EXPONENT[currency] ?? 2;
  const negative = minor.startsWith('-');
  const digits = (negative ? minor.slice(1) : minor).replace(/^0+(?=\d)/, '').padStart(exp + 1, '0');
  const whole = digits.slice(0, digits.length - exp);
  const frac = digits.slice(digits.length - exp);
  const sign = negative ? '-' : opts.sign && minor !== '0' ? '+' : '';
  const symbol = SYMBOL[currency] ?? `${currency} `;
  if (opts.compact) return `${sign}${symbol}${compact(BigInt(whole))}`;
  return `${sign}${symbol}${group(whole)}${exp ? `.${frac}` : ''}`;
}

function compact(n: bigint): string {
  const units: [bigint, string][] = [
    [1_000_000_000n, 'B'],
    [1_000_000n, 'M'],
    [1_000n, 'K'],
  ];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const tenths = (n * 10n) / size; // floor to one decimal, exactly
      const s = `${tenths / 10n}${tenths % 10n ? `.${tenths % 10n}` : ''}`;
      return `${s}${suffix}`;
    }
  }
  return group(n.toString());
}

/** For chart geometry only. */
export const toChartNumber = (minor: string, currency: string) => Number(minor) / 10 ** (EXPONENT[currency] ?? 2);

/** "12,500.50" (as typed) → "1250050" (minor units), or null when not a valid positive amount. */
export function parseMajorInput(value: string, currency: string): string | null {
  const exp = EXPONENT[currency] ?? 2;
  const cleaned = value.replace(/[,\s]/g, '');
  const match = new RegExp(`^(\\d{1,13})(?:\\.(\\d{0,${exp}}))?$`).exec(cleaned);
  if (!match) return null;
  const minor = `${match[1]}${(match[2] ?? '').padEnd(exp, '0')}`.replace(/^0+(?=\d)/, '');
  return /^[1-9]\d*$/.test(minor) ? minor : null;
}

/** Minor units → plain major string for an input field ("1250050" → "12500.50"). */
export function toInputString(minor: string, currency: string): string {
  const exp = EXPONENT[currency] ?? 2;
  const digits = minor.padStart(exp + 1, '0');
  return `${digits.slice(0, digits.length - exp)}${exp ? `.${digits.slice(digits.length - exp)}` : ''}`;
}

export const shortId = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8).toUpperCase();
