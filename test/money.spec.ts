import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/common/hash.js';
import { commissionOf, convertMinor, parseDecimal, parseMinor, settlementSplit, splitPlatformPart, splitRefund } from '../src/common/money.js';
import { computePaystackSignature, verifyPaystackSignature } from '../src/payments/signature.js';

describe('money', () => {
  it('parses only positive integer minor units', () => {
    expect(parseMinor('1050000')).toBe(1_050_000n);
    for (const bad of ['0', '-1', '1.5', '1e3', ' 1', '01', '']) expect(() => parseMinor(bad)).toThrow();
  });

  it('rounds commission down', () => {
    expect(commissionOf(999n, 1000)).toBe(99n);
  });

  it('converts exactly with bigint maths', () => {
    // 1 NGN = 1/1550 USD
    expect(convertMinor(155_000n, 'NGN', 'USD', { num: 100n, den: 155_000n })).toBe(100n);
    expect(parseDecimal('1550.25')).toEqual({ num: 155_025n, den: 100n });
  });

  it('refund splits always add up exactly, however the refunds are sliced', () => {
    fc.assert(
      fc.property(
        fc.bigInt(1n, 10_000_000n),
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(fc.double({ min: 0.01, max: 1, noNaN: true }), { minLength: 1, maxLength: 8 }),
        (T, bps, weights) => {
          const C = commissionOf(T, bps);
          const V = T - C;
          // Slice T into refunds proportional to the weights; the last takes the remainder.
          const total = weights.reduce((a, b) => a + b, 0);
          const slices: bigint[] = [];
          let left = T;
          for (const w of weights.slice(0, -1)) {
            const s = BigInt(Math.floor((Number(T) * w) / total));
            if (s > 0n && s < left) {
              slices.push(s);
              left -= s;
            }
          }
          slices.push(left);

          let refundedTotal = 0n;
          let vendorRefunded = 0n;
          for (const amount of slices) {
            const { vendorPart, feePart } = splitRefund({ amount, settledAmount: T, commissionAmount: C, refundedTotal, vendorRefunded });
            expect(vendorPart + feePart).toBe(amount);
            expect(vendorPart >= 0n && feePart >= 0n).toBe(true);
            refundedTotal += amount;
            vendorRefunded += vendorPart;
            expect(vendorRefunded <= V).toBe(true);
            expect(refundedTotal - vendorRefunded <= C).toBe(true);
          }
          expect(vendorRefunded).toBe(V);
          expect(refundedTotal - vendorRefunded).toBe(C);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('VAT on top of the commission: ₦10,000 at 10% and 7.5% pays the vendor ₦8,925', () => {
    expect(settlementSplit(1_000_000n, 1000, 750)).toEqual({ commission: 100_000n, vat: 7_500n, vendor: 892_500n });
    expect(settlementSplit(1_000_000n, 1000, 0)).toEqual({ commission: 100_000n, vat: 0n, vendor: 900_000n });
  });

  it('with VAT, refunds return the vendor share, the commission and the VAT exactly, however sliced', () => {
    fc.assert(
      fc.property(
        fc.bigInt(1n, 10_000_000n),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(fc.double({ min: 0.01, max: 1, noNaN: true }), { minLength: 1, maxLength: 8 }),
        (T, bps, vatBps, weights) => {
          const split = settlementSplit(T, bps, vatBps);
          expect(split.vendor >= 0n).toBe(true);
          expect(split.commission + split.vat + split.vendor).toBe(T);
          const total = weights.reduce((a, b) => a + b, 0);
          const slices: bigint[] = [];
          let left = T;
          for (const w of weights.slice(0, -1)) {
            const s = BigInt(Math.floor((Number(T) * w) / total));
            if (s > 0n && s < left) {
              slices.push(s);
              left -= s;
            }
          }
          slices.push(left);

          let refundedTotal = 0n;
          let vendorRefunded = 0n;
          let vatRefunded = 0n;
          for (const amount of slices) {
            const platform = split.commission + split.vat;
            const { vendorPart, feePart } = splitRefund({ amount, settledAmount: T, commissionAmount: platform, refundedTotal, vendorRefunded });
            const { commissionPart, vatPart } = splitPlatformPart({
              feePart,
              feeRefundedBefore: refundedTotal - vendorRefunded,
              commission: split.commission,
              vat: split.vat,
              vatRefunded,
            });
            expect(commissionPart + vatPart).toBe(feePart);
            expect(commissionPart >= 0n && vatPart >= 0n).toBe(true);
            refundedTotal += amount;
            vendorRefunded += vendorPart;
            vatRefunded += vatPart;
            expect(vatRefunded <= split.vat).toBe(true);
            expect(refundedTotal - vendorRefunded - vatRefunded <= split.commission).toBe(true);
          }
          expect(vendorRefunded).toBe(split.vendor);
          expect(vatRefunded).toBe(split.vat);
          expect(refundedTotal - vendorRefunded - vatRefunded).toBe(split.commission);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('hashing and signatures', () => {
  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: [2n, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2n, { c: 2, d: 1 }], b: 1 }));
  });

  it('verifies Paystack HMAC-SHA512 signatures', () => {
    const body = Buffer.from('{"event":"charge.success"}');
    const sig = computePaystackSignature(body, 'secret');
    expect(verifyPaystackSignature(body, sig, 'secret')).toBe(true);
    expect(verifyPaystackSignature(body, sig, 'other')).toBe(false);
    expect(verifyPaystackSignature(Buffer.from('{"event":"charge.failed"}'), sig, 'secret')).toBe(false);
    expect(verifyPaystackSignature(body, undefined, 'secret')).toBe(false);
    expect(verifyPaystackSignature(body, 'zz', 'secret')).toBe(false);
  });
});
