import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../src/common/errors.js';
import { parseBankStatement, parseDay } from '../src/recon/bank-statement.js';
import { Client, createTestApp, type TestApp, type UserClient } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

/** A Lagos day `days` from today, YYYY-MM-DD (Lagos is UTC+1 all year). */
const lagosDay = (days = 0) => new Date(Date.now() + 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
/** As a Nigerian bank prints it: DD/MM/YYYY. */
const bankDate = (day: string) => day.split('-').reverse().join('/');

function upload(staff: UserClient, csv: string, expectStatus = 200) {
  return request(t.app.getHttpServer())
    .post('/v1/ops/bank-statements?currency=NGN&fileName=gtbank-dec.csv')
    .set('Authorization', `Bearer ${staff.tokens.accessToken}`)
    .set('Content-Type', 'text/csv')
    .send(csv)
    .expect(expectStatus);
}

async function settlementsOf(staff: UserClient) {
  return (await staff.get('/v1/ops/settlements').expect(200)).body;
}

/** A statement with an account header, the given credits, and some unrelated traffic. */
function statement(rows: Array<{ day: string; narration: string; credit?: string; debit?: string }>) {
  const lines = [
    'Account Name,TEST MARKETPLACE LTD',
    'Account Number,0123456789',
    '',
    'Trans Date,Value Date,Narration,Debit,Credit,Balance',
    `${bankDate(lagosDay(-1))},${bankDate(lagosDay(-1))},Opening Balance,,,"100,000.00"`,
    ...rows.map((r) => `${bankDate(r.day)},${bankDate(r.day)},"${r.narration}",${r.debit ? `"${r.debit}"` : ''},${r.credit ? `"${r.credit}"` : ''},`),
    ',,Total,,,',
  ];
  return lines.join('\r\n');
}

const naira = (minor: string) => (Number(minor) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 });

describe('three-way settlement reconciliation', () => {
  it('ledger, Paystack and bank agree: settlement in transit, then matched to its deposit', async () => {
    const c = await Client.forNewTenant(t, { vatBps: 750 });
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const a = await c.paidOrder(vendorId, '1000000'); // fee ₦150
    const b = await c.paidOrder(vendorId, '2000000'); // fee ₦300
    const refund = await c.post(`/v1/orders/${b.id}/refunds`, { amount: '500000' }).expect(201);
    await c.dev(`/paystack/refunds/${refund.body.providerRefundId}/processed`).expect(200);
    await t.jobs.runAllOnce();

    await c.dev('/paystack/settle', { on: lagosDay() }).expect(200);
    const listed = await settlementsOf(staff);
    expect(listed.data).toHaveLength(1);
    const s = listed.data[0];
    // ₦10,000 − ₦150 + ₦20,000 − ₦300 − ₦5,000 refunded.
    expect(s).toMatchObject({ amount: '2455000', gross: '3000000', fees: '45000', deductions: '500000', status: 'in_transit', breaks: 0 });
    expect(s.bank.state).toBe('awaiting_statement');
    expect(listed.inTransit).toEqual([{ currency: 'NGN', amount: '2455000', settlements: 1 }]);
    const detail = (await staff.get(`/v1/ops/settlements/${s.id}`).expect(200)).body;
    expect(detail.lines.map((l: { kind: string; result: string }) => `${l.kind}:${l.result}`).sort()).toEqual(['charge:matched', 'charge:matched', 'refund:matched']);
    expect(detail.lines.find((l: { reference: string }) => l.reference === a.paystackReference)).toMatchObject({ amount: '1000000', fees: '15000' });
    await c.expectReconciled();

    const csv = statement([
      { day: lagosDay(1), narration: 'POS PURCHASE SHOPRITE LEKKI', debit: '5,000.00' },
      { day: lagosDay(1), narration: `PAYSTACK SETTLEMENT ${s.providerSettlementId}`, credit: naira(s.amount) },
      { day: lagosDay(2), narration: 'TRANSFER FROM OKAFOR EMEKA', credit: '1,000.00' },
    ]);
    const imported = await upload(staff, csv);
    expect(imported.body).toMatchObject({ lines: 3, newLines: 3, credits: 2, matched: 1, periodFrom: lagosDay(1), periodTo: lagosDay(2) });

    const after = await settlementsOf(staff);
    expect(after.data[0]).toMatchObject({ status: 'deposited', bank: { state: 'deposited', postedOn: lagosDay(1) } });
    expect(after.inTransit).toEqual([]);
    expect(after.unmatchedCredits.map((l: { narration: string }) => l.narration)).toEqual(['TRANSFER FROM OKAFOR EMEKA']);
    await c.expectReconciled();

    // The next statement overlaps this one: nothing is imported twice.
    const again = await upload(staff, csv);
    expect(again.body).toMatchObject({ newLines: 0, matched: 0 });
    await c.expectReconciled();
  });

  it('reports lines the ledger disagrees with, and a settlement the bank never received', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const a = await c.paidOrder(vendorId, '1000000');

    // Paystack's report says a higher fee than it charged us, and has a charge we never saw.
    const day = lagosDay();
    const made = (await t.fake.settle(day)).find((s) => s.lines.some((l) => l.reference === a.paystackReference))!;
    const line = made.lines.find((l) => l.reference === a.paystackReference)!;
    line.fees += 100n;
    made.lines.push({ kind: 'charge', reference: 'ord-not-ours', amount: 5000n, fees: 0n });
    made.amount += 5000n - 100n;
    await t.fake.addSettlement(made); // the fake hands out copies: store the tampered one
    await staff.post('/v1/ops/settlements/sync', { from: day, to: day }, null).expect(200);

    const s = (await settlementsOf(staff)).data[0];
    expect(s.breaks).toBe(2);
    const detail = (await staff.get(`/v1/ops/settlements/${s.id}`).expect(200)).body;
    expect(detail.lines.slice(0, 2).map((l: { result: string }) => l.result).sort()).toEqual(['mismatch', 'unknown']);
    expect(detail.lines.find((l: { result: string }) => l.result === 'mismatch').details.ledger).toMatchObject({ fees: '15000' });

    let recon = (await c.get('/v1/reconciliation').expect(200)).body;
    const check = (name: string) => recon.checks.find((x: { name: string }) => x.name === name);
    expect(check('settlement_lines').breaks).toHaveLength(2);
    expect(check('settlements_in_transit').ok).toBe(true);

    // A statement covering the days the money was due, without it.
    await upload(staff, statement([{ day: lagosDay(4), narration: 'TRANSFER FROM OKAFOR EMEKA', credit: '1,000.00' }]));
    expect((await settlementsOf(staff)).data[0].bank.state).toBe('missing');
    recon = (await c.get('/v1/reconciliation').expect(200)).body;
    expect(check('settlement_deposits').breaks).toEqual([expect.objectContaining({ provider_settlement_id: s.providerSettlementId })]);
  });

  it('a lost chargeback is a deduction the ledger recognises', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const a = await c.paidOrder(vendorId, '1000000');
    const b = await c.paidOrder(vendorId, '3000000');
    const opened = await c.dev(`/paystack/charges/${a.paystackReference}/dispute`).expect(200);
    await t.jobs.runAllOnce();
    await c.dev(`/paystack/disputes/${opened.body.disputeId}/lost`).expect(200);
    await t.jobs.runAllOnce();

    await c.dev('/paystack/settle', { on: lagosDay() }).expect(200);
    const s = (await settlementsOf(staff)).data[0];
    // ₦10,000 − ₦150 + ₦30,000 − ₦450 − ₦10,000 charged back.
    expect(s).toMatchObject({ amount: '2940000', deductions: '1000000', breaks: 0 });
    expect(b.status).toBe('paid');
    await c.expectReconciled();
  });

  it('flags a captured charge that a later settlement left out', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    await c.paidOrder(vendorId, '1000000');
    await c.dev('/paystack/settle', { on: lagosDay() }).expect(200);
    const missing = await c.paidOrder(vendorId, '2000000');
    await c.paidOrder(vendorId, '3000000');

    const later = lagosDay(3);
    const made = (await t.fake.settle(later)).find((s) => s.lines.some((l) => l.reference === missing.paystackReference))!;
    const dropped = made.lines.find((l) => l.reference === missing.paystackReference)!;
    made.lines.splice(made.lines.indexOf(dropped), 1);
    made.amount -= dropped.amount - dropped.fees;
    await t.fake.addSettlement(made);
    await staff.post('/v1/ops/settlements/sync', { from: later, to: later }, null).expect(200);

    // Settled three days after the charge: it should have been in it.
    const recon = (await c.get('/v1/reconciliation').expect(200)).body;
    const check = recon.checks.find((x: { name: string }) => x.name === 'charges_settled');
    expect(check.breaks).toEqual([expect.objectContaining({ order_id: missing.id })]);
  });

  it('a settlement whose lines belong to two marketplaces goes to a person', async () => {
    const c1 = await Client.forNewTenant(t);
    const c2 = await Client.forNewTenant(t);
    const a = await c1.paidOrder(await c1.vendor(), '1000000');
    const b = await c2.paidOrder(await c2.vendor(), '1000000');
    const id = `mixed-${Date.now()}`;
    await t.fake.addSettlement({
      settlementId: id,
      currency: 'NGN',
      settledOn: lagosDay(),
      state: 'paid',
      amount: 1_970_000n,
      lines: [a, b].map((o) => ({ kind: 'charge' as const, reference: o.paystackReference, amount: 1_000_000n, fees: 15_000n })),
    });
    const staff = await c1.user(null, 'ops');
    await staff.post('/v1/ops/settlements/sync', { from: lagosDay(), to: lagosDay() }, null).expect(200);
    const row = await t.db.sql.maybeOne(`SELECT kind FROM recon_exceptions WHERE reference = $1`, [`paystack:${id}`]);
    expect(row).toEqual({ kind: 'settlement_unattributed' });
    expect((await settlementsOf(staff)).data.find((s: { providerSettlementId: string }) => s.providerSettlementId === id)).toBeUndefined();
  });

  it('refuses a statement it cannot read', async () => {
    const c = await Client.forNewTenant(t);
    const staff = await c.user(null, 'ops');
    const res = await upload(staff, 'Date,Narration,Credit\n31/02/2026,PAYSTACK,100.00\n', 400);
    expect(res.body.error).toMatchObject({ code: 'invalid_statement', message: expect.stringContaining('Line 2') });
    await upload(staff, 'just,some,words\n', 400);
  });
});

describe('reading bank statements', () => {
  it('finds the header under the account details and reads credits, debits and day-first dates', () => {
    const csv = [
      '﻿Account Name,ADA FOODS LTD',
      'Period,01-Dec-2026 to 31-Dec-2026',
      'Tran Date,Narration,Debit (NGN),Credit (NGN),Balance (NGN)',
      '01-Dec-2026,Opening balance,,,"1,000.00"',
      '02/12/2026,"PAYSTACK SETTLEMENT, BATCH 7000001",,"45,250.50","46,250.50"',
      '03-12-26,SMS ALERT CHARGES,4.00,,"46,246.50"',
      ',,"4.00","45,250.50",',
    ].join('\n');
    const parsed = parseBankStatement(csv, 'NGN');
    expect(parsed).toEqual({
      periodFrom: '2026-12-02',
      periodTo: '2026-12-03',
      lines: [
        { postedOn: '2026-12-02', narration: 'PAYSTACK SETTLEMENT, BATCH 7000001', amount: 4_525_050n, balance: 4_625_050n },
        { postedOn: '2026-12-03', narration: 'SMS ALERT CHARGES', amount: -400n, balance: 4_624_650n },
      ],
    });
  });

  it('reads one signed amount column, ISO dates and bracketed negatives', () => {
    const csv = 'Date,Description,Amount\n2026-12-05,Paystack payout,"₦1,200.00"\n2026-12-06,Bank charge,(25.5)\n5 December 2026,Refund,-10\n';
    expect(parseBankStatement(csv, 'NGN').lines.map((l) => [l.postedOn, l.amount])).toEqual([
      ['2026-12-05', 120_000n],
      ['2026-12-06', -2_550n],
      ['2026-12-05', -1_000n],
    ]);
  });

  it('says which line it could not read', () => {
    const read = (csv: string) => {
      try {
        parseBankStatement(csv, 'NGN');
        return null;
      } catch (err) {
        return err instanceof AppError ? err.message : String(err);
      }
    };
    expect(read('Date,Narration,Credit\n02/12/2026,X,12.345\n')).toContain('Line 2');
    expect(read('Date,Narration,Credit\nyesterday,X,12.00\n')).toContain('Line 2');
    expect(read('Narration,Credit\nX,1\n')).toContain('No header row');
    expect(read('Date,Narration,Credit\n')).toContain('no transactions');
    expect(parseDay('29/02/2028')).toBe('2028-02-29');
    expect(parseDay('29/02/2026')).toBeNull();
    expect(parseDay('12/13/2026')).toBeNull();
  });
});
