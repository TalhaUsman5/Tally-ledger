import { Inject, Injectable, Logger } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import { type Currency, exponentOf, isCurrency } from '../common/money.js';
import { Database, type Sql } from '../db/database.js';
import { EXPO_PUSH_TOKEN, PUSH_CLIENT, type PushClient, type PushMessage } from './push.client.js';

export interface OutboxRow {
  id: bigint;
  tenant_id: string;
  topic: string;
  payload: {
    journalId?: string;
    kind?: string;
    vendorId?: string;
    payoutAccountId?: string;
    userId?: string;
    change?: string;
    from?: number;
    to?: number;
    event?: string;
    reason?: string;
    disputeId?: string;
    schedule?: { currency: string; frequency: string; weekday: number | null; minAmount: string };
  };
}

interface Draft {
  vendorId: string;
  kind: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

const SYMBOLS: Record<Currency, string> = { NGN: '₦', USD: '$', GHS: 'GH₵', KES: 'KSh ', ZAR: 'R' };

/** ₦28,800.00 from 2880000 minor units. Exact: no floats. */
export function formatMinor(minor: bigint, currency: string): string {
  const exp = isCurrency(currency) ? exponentOf(currency) : 2;
  const abs = minor < 0n ? -minor : minor;
  const unit = 10n ** BigInt(exp);
  const whole = (abs / unit).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = exp ? `.${(abs % unit).toString().padStart(exp, '0')}` : '';
  const symbol = isCurrency(currency) ? SYMBOLS[currency] : `${currency} `;
  return `${minor < 0n ? '-' : ''}${symbol}${whole}${frac}`;
}

const PUSH_LEASE_SECONDS = 60;
const MAX_PUSH_ATTEMPTS = 5;

/**
 * Turns ledger events into things a vendor wants to hear about.
 *
 *   journal committed ─▶ outbox row ─▶ (relay, same tx) notifications rows ─▶ (push job) Expo
 *
 * The relay is at-least-once, so `notifications` has UNIQUE (outbox_id,
 * user_id): a replayed event inserts nothing. Pushes are sent by a separate
 * job, outside any database transaction: holding row locks across a network
 * call to Expo would stall the relay whenever Expo is slow.
 */
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Why an automatic payout didn't go, for the skips a vendor can act on (others, like a quiet day, stay quiet). */
const AUTO_PAYOUT_SKIPS: Record<string, string> = {
  payout_account_on_hold: 'Your payout bank account changed recently, so withdrawals are on hold. The next automatic payout goes once the hold ends.',
  missing_payout_destination: 'There’s no payout bank account to send to. Add one to keep automatic payouts going.',
  kyc_required: 'Withdrawals need a verified identity (level 1). Verify to keep automatic payouts going.',
  withdrawal_limit_exceeded: 'Today’s withdrawal limit had already been used.',
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PUSH_CLIENT) private readonly push: PushClient,
  ) {}

  /** Called by the outbox relay inside its transaction. Returns rows created. */
  async fromOutbox(sql: Sql, row: OutboxRow): Promise<number> {
    if (row.topic === 'user.security_changed' && row.payload.userId) return this.securityNotice(sql, row);
    let drafts: Draft[] = [];
    if (row.topic === 'ledger.journal_posted' && row.payload.journalId) {
      drafts = await this.draft(sql, row.tenant_id, row.payload.journalId);
    } else if (row.topic === 'vendor.payout_account_changed' && row.payload.payoutAccountId) {
      drafts = await this.draftBankChange(sql, row.tenant_id, row.payload.payoutAccountId);
    } else if (row.topic === 'vendor.auto_payout' && row.payload.vendorId && row.payload.event) {
      drafts = await this.draftAutoPayout(sql, row.tenant_id, row.payload.vendorId, row.payload);
    } else if (row.topic === 'vendor.dispute' && row.payload.disputeId && row.payload.event) {
      drafts = await this.draftDispute(sql, row.tenant_id, row.payload.disputeId, row.payload.event);
    } else if (row.topic === 'vendor.kyc_tier_changed' && row.payload.vendorId && row.payload.to !== undefined) {
      drafts = [draftKycChange(row.payload.vendorId, row.payload.from ?? 0, row.payload.to)];
    }
    let created = 0;
    for (const d of drafts) {
      created += await sql.exec(
        `INSERT INTO notifications (tenant_id, user_id, outbox_id, kind, title, body, data)
         SELECT $1, u.id, $2, $3, $4, $5, $6 FROM users u
         WHERE u.tenant_id = $1 AND u.vendor_id = $7 AND u.disabled_at IS NULL
         ON CONFLICT (outbox_id, user_id) DO NOTHING`,
        [row.tenant_id, row.id.toString(), d.kind, d.title, d.body, d.data, d.vendorId],
      );
    }
    return created;
  }

  /**
   * To the one person whose sign-in security changed (staff included): if it
   * wasn't them, this is the alarm.
   */
  private async securityNotice(sql: Sql, row: OutboxRow): Promise<number> {
    const text: Record<string, { title: string; body: string }> = {
      authenticator_added: {
        title: 'Authenticator app set up',
        body: 'Changes to your payout bank account now need a code from it. If this wasn’t you, contact your marketplace now.',
      },
      authenticator_removed: {
        title: 'Authenticator app removed',
        body: 'Your account no longer has an authenticator app. If this wasn’t you, contact your marketplace now.',
      },
      recovery_code_used: {
        title: 'Recovery code used',
        body: 'One of your recovery codes was just used instead of your authenticator app. If this wasn’t you, contact your marketplace now.',
      },
    };
    const t = text[row.payload.change ?? ''];
    if (!t) return 0;
    return sql.exec(
      `INSERT INTO notifications (tenant_id, user_id, outbox_id, kind, title, body, data)
       SELECT $1, u.id, $2, 'security', $3, $4, $5 FROM users u
       WHERE u.tenant_id = $1 AND u.id = $6 AND u.disabled_at IS NULL
       ON CONFLICT (outbox_id, user_id) DO NOTHING`,
      [row.tenant_id, row.id.toString(), t.title, t.body, { change: row.payload.change, screen: 'profile' }, row.payload.userId],
    );
  }

  /** A buyer's bank disputing a payment, and how it ends. */
  private async draftDispute(sql: Sql, tenantId: string, disputeId: string, event: string): Promise<Draft[]> {
    const d = await sql.maybeOne<{ vendor_id: string; order_id: string; currency: string; amount: bigint; vendor_part: bigint; debt: bigint; due_at: Date | null; marketplace: string }>(
      `SELECT d.vendor_id, d.order_id, d.currency, d.amount, d.vendor_part, d.debt, d.due_at, t.name AS marketplace
       FROM disputes d JOIN tenants t ON t.id = d.tenant_id WHERE d.tenant_id = $1 AND d.id = $2`,
      [tenantId, disputeId],
    );
    if (!d) return [];
    const amount = formatMinor(d.amount, d.currency);
    const base = { vendorId: d.vendor_id, kind: `dispute_${event}`, data: { disputeId, orderId: d.order_id, screen: 'disputes' } };
    switch (event) {
      case 'opened': {
        const by = d.due_at ? ` by ${d.due_at.toLocaleDateString('en-NG', { dateStyle: 'medium', timeZone: 'Africa/Lagos' })}` : '';
        return [{ ...base, title: 'Payment disputed', body: `A buyer’s bank is disputing a ${amount} payment. The money is set aside until the bank decides. Tell ${d.marketplace} what happened${by}: open the dispute to add delivery details.` }];
      }
      case 'answered':
        return [{ ...base, title: 'Dispute answered', body: `${d.marketplace} sent your evidence to the buyer’s bank. We’ll tell you what it decides.` }];
      case 'won':
        return [{ ...base, title: 'Dispute won', body: `The buyer’s bank decided in your favour. The ${amount} set aside is released.` }];
      case 'lost': {
        if (d.vendor_part === 0n) {
          return [{ ...base, title: 'Dispute lost', body: `The buyer’s bank decided for the buyer, who gets the ${amount} back. The order won’t be paid out.` }];
        }
        const owed = d.debt > 0n ? ` Your balance didn’t cover ${formatMinor(d.debt, d.currency)} of it, which comes out of your next sales.` : '';
        return [{ ...base, title: 'Dispute lost', body: `The buyer’s bank decided for the buyer. ${formatMinor(d.vendor_part, d.currency)} came out of your earnings.${owed}` }];
      }
      default:
        return [];
    }
  }

  /** Automatic payouts turned on, changed or off (each could be someone else's doing), or a day skipped. */
  private async draftAutoPayout(sql: Sql, tenantId: string, vendorId: string, p: OutboxRow['payload']): Promise<Draft[]> {
    const data = { screen: 'payouts' };
    if (p.event === 'skipped') {
      const body = p.reason ? AUTO_PAYOUT_SKIPS[p.reason] : undefined;
      return body ? [{ vendorId, kind: 'auto_payout', title: 'Automatic payout skipped', body, data }] : [];
    }
    const t = await sql.one<{ name: string }>(`SELECT name FROM tenants WHERE id = $1`, [tenantId]);
    if (p.event === 'disabled' || !p.schedule) {
      return [{ vendorId, kind: 'auto_payout', title: 'Automatic payouts off', body: `Your balance now stays put until you withdraw it. If this wasn’t you, contact ${t.name}.`, data }];
    }
    // The schedule as it was when changed (the event carries it): it may have changed again since.
    const s = p.schedule;
    const when = s.frequency === 'daily' ? 'Every day' : `Every ${WEEKDAYS[(s.weekday ?? 1) - 1]}`;
    return [
      {
        vendorId,
        kind: 'auto_payout',
        title: p.event === 'enabled' ? 'Automatic payouts on' : 'Automatic payouts changed',
        body: `${when} at 9:00 (Lagos), an available balance of ${formatMinor(BigInt(s.minAmount), s.currency)} or more goes to your payout bank account. If this wasn’t you, contact ${t.name} now.`,
        data,
      },
    ];
  }

  /**
   * Sent to every login of the vendor: if someone else changed the account,
   * this is how the vendor finds out while the hold still protects them.
   */
  private async draftBankChange(sql: Sql, tenantId: string, payoutAccountId: string): Promise<Draft[]> {
    const a = await sql.maybeOne<{ vendor_id: string; bank_name: string | null; account_number: string | null; account_name: string | null; usable_from: Date; marketplace: string }>(
      `SELECT pa.vendor_id, pa.bank_name, pa.account_number, pa.account_name, pa.usable_from, t.name AS marketplace
       FROM payout_accounts pa JOIN tenants t ON t.id = pa.tenant_id WHERE pa.tenant_id = $1 AND pa.id = $2`,
      [tenantId, payoutAccountId],
    );
    if (!a) return [];
    const where = `${a.bank_name ?? 'a new bank'} ••••${(a.account_number ?? '').slice(-4)} (${a.account_name ?? 'unverified'})`;
    const when = a.usable_from.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });
    return [
      {
        vendorId: a.vendor_id,
        kind: 'payout_account_changed',
        title: 'Payout bank account changed',
        body: `Withdrawals will go to ${where} from ${when}. If you didn’t make this change, contact ${a.marketplace} now.`,
        data: { payoutAccountId, screen: 'profile' },
      },
    ];
  }

  private async draft(sql: Sql, tenantId: string, journalId: string): Promise<Draft[]> {
    const journal = await sql.maybeOne<{ kind: string; metadata: Record<string, unknown> }>(
      `SELECT kind, metadata FROM journal_entries WHERE tenant_id = $1 AND id = $2`,
      [tenantId, journalId],
    );
    if (!journal) return [];
    const meta = journal.metadata;
    const data = { journalId, kind: journal.kind, ...pick(meta, ['orderId', 'withdrawalId', 'refundId']) };

    // A completed transfer moves clearing → Paystack; no vendor account is
    // touched, so the vendor comes from the withdrawal itself.
    if (journal.kind === 'withdrawal_completed' && typeof meta.withdrawalId === 'string') {
      const w = await sql.maybeOne<{ vendor_id: string; amount: bigint; currency: string }>(
        `SELECT vendor_id, amount, currency FROM withdrawals WHERE tenant_id = $1 AND id = $2`,
        [tenantId, meta.withdrawalId],
      );
      if (!w) return [];
      return [{ vendorId: w.vendor_id, kind: journal.kind, title: 'Paid out to your bank', body: `${formatMinor(w.amount, w.currency)} has arrived in your bank account.`, data: { ...data, screen: 'withdrawals' } }];
    }

    const deltas = await sql.many<{ vendor_id: string; currency: string; available: bigint; pending: bigint }>(
      `SELECT split_part(a.code, ':', 2) AS vendor_id, p.currency,
              SUM(CASE WHEN a.code LIKE '%:available' THEN -p.amount ELSE 0 END)::bigint AS available,
              SUM(CASE WHEN a.code LIKE '%:pending' THEN -p.amount ELSE 0 END)::bigint AS pending
       FROM postings p JOIN accounts a ON a.id = p.account_id
       WHERE p.journal_id = $1 AND a.code LIKE 'vendor:%'
       GROUP BY 1, 2`,
      [journalId],
    );

    const drafts: Draft[] = [];
    for (const d of deltas) {
      const base = { vendorId: d.vendor_id, kind: journal.kind };
      switch (journal.kind) {
        case 'order_settled':
          if (d.pending > 0n)
            drafts.push({ ...base, title: 'New sale', body: `${formatMinor(d.pending, d.currency)} is in your refund window. It becomes withdrawable once the window closes.`, data: { ...data, screen: 'payouts' } });
          break;
        case 'payout_released':
          if (d.available > 0n)
            drafts.push({ ...base, title: 'Ready to withdraw', body: `${formatMinor(d.available, d.currency)} just moved to your available balance.`, data: { ...data, screen: 'home' } });
          break;
        case 'refund_initiated': {
          const taken = -(d.pending + d.available);
          if (taken > 0n)
            drafts.push({ ...base, title: 'Refund issued', body: `A buyer was refunded. ${formatMinor(taken, d.currency)} came out of your earnings.`, data: { ...data, screen: 'activity' } });
          break;
        }
        case 'withdrawal_failed':
        case 'withdrawal_reversed':
          if (d.available > 0n)
            drafts.push({ ...base, title: 'Withdrawal returned', body: `The bank transfer didn’t go through. ${formatMinor(d.available, d.currency)} is back in your balance.`, data: { ...data, screen: 'withdrawals' } });
          break;
        // fx_conversion and withdrawal_initiated: the vendor just did it themselves.
      }
    }
    return drafts;
  }

  // ---- In-app feed -------------------------------------------------------------

  async list(tenantId: string, userId: string, opts: { limit: number; before?: string }) {
    const scoped = this.db.tenant(tenantId);
    const rows = await scoped.many<{ id: string; kind: string; title: string; body: string; data: unknown; read_at: Date | null; created_at: Date }>(
      `SELECT id, kind, title, body, data, read_at, created_at FROM notifications
       WHERE user_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2)
       ORDER BY created_at DESC, id DESC LIMIT $3`,
      [userId, opts.before ?? null, opts.limit],
    );
    const unread = await scoped.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
      [userId],
    );
    return {
      unread: unread.n,
      data: rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, data: r.data, read: r.read_at !== null, createdAt: r.created_at.toISOString() })),
    };
  }

  async markRead(tenantId: string, userId: string, ids: string[] | 'all'): Promise<number> {
    const scoped = this.db.tenant(tenantId);
    return ids === 'all'
      ? scoped.exec(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [userId])
      : scoped.exec(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL`, [userId, ids]);
  }

  // ---- Devices ---------------------------------------------------------------------

  /** Registers (or re-assigns) a device. A token follows whoever signed in last. */
  async registerDevice(userId: string, token: string, platform: string): Promise<void> {
    if (!EXPO_PUSH_TOKEN.test(token)) throw Errors.validation('Not an Expo push token');
    await this.db.sql.exec(
      `INSERT INTO push_tokens (user_id, token, platform) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform,
                                         disabled_at = NULL, last_seen_at = now()`,
      [userId, token, platform],
    );
  }

  async unregisterDevice(userId: string, token: string): Promise<void> {
    await this.db.sql.exec(`UPDATE push_tokens SET disabled_at = now() WHERE user_id = $1 AND token = $2`, [userId, token]);
  }

  /** Sign-out: the device should stop receiving this user's pushes. */
  async unregisterToken(token: string): Promise<void> {
    await this.db.sql.exec(`UPDATE push_tokens SET disabled_at = now() WHERE token = $1`, [token]);
  }

  // ---- Push delivery (background jobs) -----------------------------------------------

  /** Claims pending notifications with a lease, sends them, records tickets. */
  async sendPending(limit = 100): Promise<number> {
    const batch = await this.db.tx((sql) =>
      sql.many<{ id: string; user_id: string; title: string; body: string; data: Record<string, unknown> }>(
        `UPDATE notifications SET push_locked_until = now() + make_interval(secs => $2), push_attempts = push_attempts + 1
         WHERE id IN (SELECT id FROM notifications
                      WHERE push_status = 'pending' AND (push_locked_until IS NULL OR push_locked_until < now())
                      ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, title, body, data`,
        [limit, PUSH_LEASE_SECONDS],
      ),
    );
    if (!batch.length) return 0;

    const tokens = await this.db.sql.many<{ id: string; user_id: string; token: string }>(
      `SELECT id, user_id, token FROM push_tokens WHERE user_id = ANY($1::uuid[]) AND disabled_at IS NULL`,
      [[...new Set(batch.map((n) => n.user_id))]],
    );
    const sends: Array<{ notificationId: string; tokenId: string; message: PushMessage }> = [];
    for (const n of batch) {
      for (const t of tokens.filter((t) => t.user_id === n.user_id)) {
        sends.push({ notificationId: n.id, tokenId: t.id, message: { to: t.token, title: n.title, body: n.body, data: n.data, sound: 'default', channelId: 'money' } });
      }
    }

    // No devices: the notification still shows in the app's feed.
    const withDevices = new Set(sends.map((s) => s.notificationId));
    const noDevices = batch.filter((n) => !withDevices.has(n.id)).map((n) => n.id);
    if (noDevices.length) {
      await this.db.sql.exec(`UPDATE notifications SET push_status = 'skipped', push_locked_until = NULL WHERE id = ANY($1::uuid[])`, [noDevices]);
    }
    if (!sends.length) return 0;

    let tickets;
    try {
      tickets = await this.push.send(sends.map((s) => s.message));
    } catch (err) {
      // Leave them pending; the lease expires and a later run retries.
      this.logger.warn(`push send failed: ${(err as Error).message}`);
      await this.db.sql.exec(
        `UPDATE notifications SET push_status = 'failed' WHERE id = ANY($1::uuid[]) AND push_attempts >= $2`,
        [[...withDevices], MAX_PUSH_ATTEMPTS],
      );
      return 0;
    }

    await this.db.tx(async (sql) => {
      for (const [i, s] of sends.entries()) {
        const ticket = tickets[i];
        const ok = ticket?.status === 'ok';
        const error = ticket && ticket.status === 'error' ? (ticket.details?.error ?? ticket.message) : 'no ticket';
        await sql.exec(
          `INSERT INTO push_deliveries (notification_id, push_token_id, ticket_id, status, error)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [s.notificationId, s.tokenId, ok ? ticket.id : null, ok ? 'ticketed' : 'error', ok ? null : error],
        );
        if (error === 'DeviceNotRegistered') await sql.exec(`UPDATE push_tokens SET disabled_at = now() WHERE id = $1`, [s.tokenId]);
      }
      await sql.exec(`UPDATE notifications SET push_status = 'sent', push_locked_until = NULL WHERE id = ANY($1::uuid[])`, [[...withDevices]]);
    });
    return sends.length;
  }

  /**
   * A ticket only means Expo accepted the message. The receipt (minutes later)
   * says whether Apple/Google took it; DeviceNotRegistered means the app was
   * uninstalled, so the token is disabled and not used again.
   */
  async checkReceipts(olderThanSeconds = 15 * 60, limit = 1000): Promise<number> {
    const rows = await this.db.sql.many<{ ticket_id: string; push_token_id: string }>(
      `SELECT ticket_id, push_token_id FROM push_deliveries
       WHERE status = 'ticketed' AND created_at < now() - make_interval(secs => $1) ORDER BY created_at LIMIT $2`,
      [olderThanSeconds, limit],
    );
    if (!rows.length) return 0;
    const receipts = await this.push.receipts(rows.map((r) => r.ticket_id));
    await this.db.tx(async (sql) => {
      for (const r of rows) {
        const receipt = receipts[r.ticket_id];
        if (!receipt) continue; // not ready yet
        const error = receipt.status === 'error' ? (receipt.details?.error ?? receipt.message) : null;
        await sql.exec(`UPDATE push_deliveries SET status = $2, error = $3, checked_at = now() WHERE ticket_id = $1`, [r.ticket_id, error ? 'error' : 'delivered', error]);
        if (error === 'DeviceNotRegistered') await sql.exec(`UPDATE push_tokens SET disabled_at = now() WHERE id = $1`, [r.push_token_id]);
      }
    });
    return rows.length;
  }
}

function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
}

const LEVEL_TEXT: Record<number, string> = {
  0: 'Withdrawals are paused until you’re verified again.',
  1: 'Your identity is verified. You can withdraw up to your level 1 limits.',
  2: 'Your business is verified. Your withdrawal limits are now the highest your marketplace offers.',
};

function draftKycChange(vendorId: string, from: number, to: number): Draft {
  return {
    vendorId,
    kind: 'kyc_tier_changed',
    title: to > from ? `Verification level ${to}` : `Verification level lowered to ${to}`,
    body: LEVEL_TEXT[to] ?? `Your verification level is now ${to}.`,
    data: { from, to, screen: 'withdraw' },
  };
}
