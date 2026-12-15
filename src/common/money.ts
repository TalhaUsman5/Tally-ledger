/**
 * Money is an integer count of minor units (kobo, cents, pesewas) held in a
 * bigint. There are no floats anywhere on the money path; every division says
 * how it rounds.
 */

export const CURRENCY_EXPONENTS = { NGN: 2, GHS: 2, KES: 2, ZAR: 2, USD: 2 } as const;
export type Currency = keyof typeof CURRENCY_EXPONENTS;
export const SUPPORTED_CURRENCIES = Object.keys(CURRENCY_EXPONENTS) as Currency[];

export function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && Object.hasOwn(CURRENCY_EXPONENTS, value);
}

export function exponentOf(currency: Currency): number {
  return CURRENCY_EXPONENTS[currency];
}

/** Positive minor-unit amount written as a decimal string, e.g. "1050000" = ₦10,500.00. */
export const MINOR_AMOUNT_PATTERN = /^[1-9][0-9]{0,15}$/;

export function parseMinor(value: string): bigint {
  if (!MINOR_AMOUNT_PATTERN.test(value)) {
    throw new RangeError(`"${value}" is not a positive integer amount in minor units`);
  }
  return BigInt(value);
}

/** floor(a * b / c) for non-negative a, b and positive c. */
export function mulDivFloor(a: bigint, b: bigint, c: bigint): bigint {
  if (a < 0n || b < 0n || c <= 0n) throw new RangeError('mulDivFloor expects a, b >= 0 and c > 0');
  return (a * b) / c;
}

/** Platform commission on `amount`, rounded down (in the vendor's favour). */
export function commissionOf(amount: bigint, bps: number): bigint {
  return mulDivFloor(amount, BigInt(bps), 10_000n);
}

/**
 * How a settled sale divides: the marketplace's commission, VAT on that
 * commission (charged on top, to the vendor: the commission is the marketplace's
 * service to them), and what's left for the vendor. Both round down, in the
 * vendor's favour; the vendor share takes the remainder, so the three always add up.
 */
export function settlementSplit(settled: bigint, commissionBps: number, vatBps: number): { commission: bigint; vat: bigint; vendor: bigint } {
  const commission = commissionOf(settled, commissionBps);
  // At extreme rates commission + VAT could pass the sale itself: the vendor's
  // share bottoms out at zero rather than going negative.
  const uncapped = mulDivFloor(commission, BigInt(vatBps), 10_000n);
  const vat = uncapped < settled - commission ? uncapped : settled - commission;
  return { commission, vat, vendor: settled - commission - vat };
}

/**
 * Divides the marketplace's part of a refund (from splitRefund) between commission
 * and VAT, in proportion to what was charged. Cumulative, like splitRefund: VAT
 * refunded so far is topped up to floor(platform refunded × VAT / (commission + VAT)),
 * so once the whole order is refunded both are back to zero exactly.
 */
export function splitPlatformPart(p: {
  feePart: bigint;
  /** The marketplace's part refunded before this refund (commission and VAT). */
  feeRefundedBefore: bigint;
  commission: bigint;
  vat: bigint;
  vatRefunded: bigint;
}): { commissionPart: bigint; vatPart: bigint } {
  const platform = p.commission + p.vat;
  if (platform === 0n || p.vat === 0n) return { commissionPart: p.feePart, vatPart: 0n };
  const vatTarget = mulDivFloor(p.feeRefundedBefore + p.feePart, p.vat, platform);
  let vatPart = vatTarget - p.vatRefunded;
  if (vatPart < 0n) vatPart = 0n;
  if (vatPart > p.feePart) vatPart = p.feePart;
  if (vatPart > p.vat - p.vatRefunded) vatPart = p.vat - p.vatRefunded;
  return { commissionPart: p.feePart - vatPart, vatPart };
}

/** An exact exchange rate, num/den major units of `to` per major unit of `from`. */
export interface Rational {
  num: bigint;
  den: bigint;
}

export function parseDecimal(value: string): Rational {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) throw new RangeError(`"${value}" is not a decimal number`);
  const fraction = match[2] ?? '';
  return { num: BigInt(match[1]! + fraction), den: 10n ** BigInt(fraction.length) };
}

/** Converts minor units of `from` to minor units of `to` at `rate`, rounding down. */
export function convertMinor(amount: bigint, from: Currency, to: Currency, rate: Rational): bigint {
  const toScale = 10n ** BigInt(exponentOf(to));
  const fromScale = 10n ** BigInt(exponentOf(from));
  return mulDivFloor(amount * rate.num, toScale, rate.den * fromScale);
}

export function formatRational(rate: Rational, places = 8): string {
  const scaled = mulDivFloor(rate.num, 10n ** BigInt(places), rate.den).toString().padStart(places + 1, '0');
  return `${scaled.slice(0, -places)}.${scaled.slice(-places)}`;
}

/**
 * Splits a post-settlement refund between the vendor's pending share and the
 * platform's commission, pro rata to the original split.
 *
 * Rounding each refund on its own drifts: three refunds of 1/3 each would
 * not add up to the full amount. Instead we compute the *cumulative* commission
 * that should have been returned after this refund, and take the difference
 * from what was actually returned so far. However the refunds are sliced, a
 * full refund returns exactly the vendor's share and exactly the commission.
 */
export function splitRefund(params: {
  amount: bigint;
  settledAmount: bigint; // T
  commissionAmount: bigint; // C
  refundedTotal: bigint; // refunded so far (not failed)
  vendorRefunded: bigint; // part of refundedTotal taken from the vendor
}): { vendorPart: bigint; feePart: bigint } {
  const { amount, settledAmount: T, commissionAmount: C, refundedTotal, vendorRefunded } = params;
  if (amount <= 0n) throw new RangeError('refund amount must be positive');
  const after = refundedTotal + amount;
  if (after > T) throw new RangeError('refund exceeds the settled amount');
  const vendorTargetAfter = mulDivFloor(after, T - C, T);
  const feeTargetAfter = after - vendorTargetAfter; // = ceil(after * C / T) <= C
  const feeSoFar = refundedTotal - vendorRefunded;
  let feePart = feeTargetAfter - feeSoFar;
  if (feePart < 0n) feePart = 0n;
  if (feePart > amount) feePart = amount;
  if (feePart > C - feeSoFar) feePart = C - feeSoFar;
  return { vendorPart: amount - feePart, feePart };
}
