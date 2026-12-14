import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normaliseName } from '../src/marketplace/payout-accounts.service.js';
import { FAKE_BANKS } from '../src/payments/paystack.fake.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

/** A vendor with no payout account yet, ₦5,000 available, and a vendor login. */
async function vendorWithFunds(c: Client) {
  const vendor = await c.post('/v1/vendors', { name: 'Adaeze Fabrics' }, null).expect(201);
  const vendorId: string = vendor.body.id;
  const order = await c.paidOrder(vendorId, '500000');
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await c.releasePayouts();
  return { vendorId, me: await c.user(vendorId) };
}

const withdraw = (me: Awaited<ReturnType<Client['user']>>, amount = '100000') =>
  me.post('/v1/me/withdrawals', { currency: 'NGN', amount });

describe('bank account checks', () => {
  it('asks the bank who holds an account before anything is saved', async () => {
    const c = await Client.forNewTenant(t);
    const { me } = await vendorWithFunds(c);

    const banks = (await me.get('/v1/banks').expect(200)).body.data;
    expect(banks.map((b: { code: string }) => b.code).sort()).toEqual(FAKE_BANKS.map((b) => b.code).sort());

    t.fake.registerAccount('058', '0123456789', 'ADAEZE  OKAFOR-NWOSU');
    const found = await me.post('/v1/banks/resolve', { bankCode: '058', accountNumber: '0123456789' }, null).expect(200);
    expect(found.body).toEqual({ bank: { code: '058', name: 'Guaranty Trust Bank' }, accountNumber: '0123456789', accountName: 'ADAEZE  OKAFOR-NWOSU' });

    const missing = await me.post('/v1/banks/resolve', { bankCode: '058', accountNumber: '0123450000' }, null).expect(422);
    expect(missing.body.error.code).toBe('account_not_found');
    await me.post('/v1/banks/resolve', { bankCode: '999', accountNumber: '0123456789' }, null).expect(400);
    await me.post('/v1/banks/resolve', { bankCode: '058', accountNumber: '12345' }, null).expect(400);
    await c.post('/v1/banks/resolve', { bankCode: '058', accountNumber: '0123456789' }, null).expect(200); // the marketplace's API key too
  });

  it('saves an account only under the name the bank gives, and the first one is usable at once', async () => {
    const c = await Client.forNewTenant(t);
    const { vendorId, me } = await vendorWithFunds(c);
    expect((await withdraw(me).expect(422)).body.error.code).toBe('missing_payout_destination');

    t.fake.registerAccount('057', '2034567891', 'Adaeze Okafor');
    const wrong = await me.put('/v1/me/payout-account', { bankCode: '057', accountNumber: '2034567891', accountName: 'Chidi Okafor' }).expect(409);
    expect(wrong.body.error).toMatchObject({ code: 'account_name_mismatch', details: { accountName: 'Adaeze Okafor' } });
    expect((await me.get('/v1/me/payout-account').expect(200)).body.payoutAccount).toBeNull();

    // Case and spacing don't matter; the name does.
    const saved = await me.put('/v1/me/payout-account', { bankCode: '057', accountNumber: '2034567891', accountName: ' ADAEZE okafor ' }).expect(200);
    expect(saved.body).toMatchObject({
      changed: true,
      payoutAccount: { source: 'verified', bankName: 'Zenith Bank', accountNumber: '••••7891', accountName: 'Adaeze Okafor', onHold: false },
    });
    expect(saved.body.payoutAccount.recipientCode).toMatch(/^RCP_/);

    const w = await withdraw(me).expect(201);
    const row = await t.db.sql.one<{ payout_account_id: string; recipient_code: string }>(
      `SELECT payout_account_id, recipient_code FROM withdrawals WHERE id = $1`,
      [w.body.id],
    );
    expect(row).toEqual({ payout_account_id: saved.body.payoutAccount.id, recipient_code: saved.body.payoutAccount.recipientCode });
    expect((await c.get(`/v1/vendors/${vendorId}`).expect(200)).body.payoutAccount).toMatchObject({ bankName: 'Zenith Bank' });
    await c.expectReconciled();
  });

  it('holds withdrawals after a change, tells the vendor, and keeps the old account on record', async () => {
    const c = await Client.forNewTenant(t);
    const { vendorId, me } = await vendorWithFunds(c);
    const ops = await c.user(null, 'ops');
    t.fake.registerAccount('057', '2034567891', 'ADAEZE OKAFOR');
    t.fake.registerAccount('044', '0698765432', 'ADAEZE OKAFOR');
    await me.put('/v1/me/payout-account', { bankCode: '057', accountNumber: '2034567891', accountName: 'ADAEZE OKAFOR' }).expect(200);

    const before = Date.now();
    const changed = await me.put('/v1/me/payout-account', { bankCode: '044', accountNumber: '0698765432', accountName: 'ADAEZE OKAFOR' }).expect(200);
    expect(changed.body.payoutAccount).toMatchObject({ bankName: 'Access Bank', onHold: true });
    const unlocks = Date.parse(changed.body.payoutAccount.usableFrom);
    expect(unlocks - before).toBeGreaterThan(23.9 * 3600_000);
    expect(unlocks - before).toBeLessThan(24.1 * 3600_000);

    const balance = await c.balances(vendorId);
    const held = await withdraw(me).expect(409);
    expect(held.body.error).toMatchObject({ code: 'payout_account_on_hold', details: { usableFrom: changed.body.payoutAccount.usableFrom } });
    expect(await c.balances(vendorId)).toEqual(balance); // nothing was taken

    // Saving the same account again changes nothing and doesn't restart the hold.
    const same = await me.put('/v1/me/payout-account', { bankCode: '044', accountNumber: '0698765432', accountName: 'ADAEZE OKAFOR' }).expect(200);
    expect(same.body).toMatchObject({ changed: false, payoutAccount: { id: changed.body.payoutAccount.id, usableFrom: changed.body.payoutAccount.usableFrom } });

    await t.jobs.runAllOnce();
    const feed = (await me.get('/v1/me/notifications').expect(200)).body.data;
    expect(feed).toContainEqual(expect.objectContaining({ title: 'Payout bank account changed' }));
    expect(feed.find((n: { title: string }) => n.title === 'Payout bank account changed').body).toMatch(/Access Bank ••••5432 \(ADAEZE OKAFOR\)/);

    const audit = (await ops.get('/v1/ops/audit').expect(200)).body.data.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['payout_account.added', 'payout_account.changed']));
    const history = await t.db.sql.many<{ bank_name: string; status: string }>(
      `SELECT bank_name, status FROM payout_accounts WHERE vendor_id = $1 ORDER BY created_at`,
      [vendorId],
    );
    expect(history).toEqual([
      { bank_name: 'Zenith Bank', status: 'replaced' },
      { bank_name: 'Access Bank', status: 'active' },
    ]);
  });

  it("uses the marketplace's hold length, which can be zero", async () => {
    const c = await Client.forNewTenant(t);
    await t.db.sql.exec(`UPDATE tenants SET bank_change_hold_seconds = 0 WHERE id = $1`, [c.tenant.id]);
    const { vendorId, me } = await vendorWithFunds(c);
    t.fake.registerAccount('033', '1122334455', 'ADAEZE FABRICS LTD');
    // The marketplace's API can set it too.
    await c.put(`/v1/vendors/${vendorId}/payout-account`, { bankCode: '033', accountNumber: '1122334455', accountName: 'Adaeze Fabrics Ltd' }).expect(200);
    t.fake.registerAccount('057', '2034567891', 'ADAEZE FABRICS LTD');
    const changed = await me.put('/v1/me/payout-account', { bankCode: '057', accountNumber: '2034567891', accountName: 'Adaeze Fabrics Ltd' }).expect(200);
    expect(changed.body.payoutAccount.onHold).toBe(false);
    await withdraw(me).expect(201);
  });

  it('is enforced by the database too', async () => {
    const c = await Client.forNewTenant(t);
    const { vendorId, me } = await vendorWithFunds(c);
    t.fake.registerAccount('057', '2034567891', 'ADAEZE OKAFOR');
    t.fake.registerAccount('044', '0698765432', 'ADAEZE OKAFOR');
    const first = await me.put('/v1/me/payout-account', { bankCode: '057', accountNumber: '2034567891', accountName: 'ADAEZE OKAFOR' }).expect(200);
    const second = await me.put('/v1/me/payout-account', { bankCode: '044', accountNumber: '0698765432', accountName: 'ADAEZE OKAFOR' }).expect(200);

    const fail = async (sql: string, params: unknown[]) => {
      try {
        await t.db.sql.exec(sql, params);
      } catch (err) {
        return err as DatabaseError;
      }
      throw new Error('expected the database to refuse');
    };
    const insert = (accountId: string, recipient: string) =>
      fail(
        `INSERT INTO withdrawals (id, tenant_id, vendor_id, idempotency_key, currency, amount, recipient_code, payout_account_id, status, hold_journal_id)
         SELECT gen_random_uuid(), $1, $2, gen_random_uuid()::text, 'NGN', 1, $3, $4, 'funds_held', id FROM journal_entries WHERE tenant_id = $1 LIMIT 1`,
        [c.tenant.id, vendorId, recipient, accountId],
      );
    expect((await insert(second.body.payoutAccount.id, second.body.payoutAccount.recipientCode)).constraint).toBe('payout_account_on_hold');
    expect((await insert(first.body.payoutAccount.id, first.body.payoutAccount.recipientCode)).constraint).toBe('payout_account_current');

    const edit = await fail(`UPDATE payout_accounts SET recipient_code = 'RCP_attacker' WHERE id = $1`, [second.body.payoutAccount.id]);
    expect(edit.constraint).toBe('payout_account_immutable');
    const remove = await fail(`DELETE FROM payout_accounts WHERE id = $1`, [first.body.payoutAccount.id]);
    expect(remove.message).toMatch(/never deleted/);
  });

  it('compares names the way banks write them', () => {
    expect(normaliseName("  Ada  O'Brien-Okafor ")).toBe('ADA O BRIEN OKAFOR');
    expect(normaliseName('ADA O BRIEN OKAFOR')).toBe(normaliseName("Ada O'Brien Okafor"));
  });
});
