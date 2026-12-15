import { ArrowLeft, Check, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { simulateDisputeOutcome } from '@/app/actions';
import { DisputeEvidenceForm } from '@/components/forms';
import { Card, EmptyState, PageTitle, Skeleton, StatusPill } from '@/components/ui';
import { type Dispute, me } from '@/lib/api';
import { longDate } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { devToolsEnabled } from '@/lib/session';

export const metadata: Metadata = { title: 'Disputes' };

export default function DisputesPage() {
  return (
    <>
      <Link href="/profile" className="touch-target mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Profile
      </Link>
      <PageTitle title="Disputes" subtitle="When a buyer’s bank reverses a card payment (a chargeback)." />
      <Suspense fallback={<Skeleton className="h-80 rounded-3xl" />}>
        <Disputes />
      </Suspense>
    </>
  );
}

async function Disputes() {
  const [{ data }, { balances }] = await Promise.all([me.disputes(), me.balances()]);
  const owed = balances.filter((b) => BigInt(b.owed) > 0n);
  const dev = devToolsEnabled();

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.3fr_1fr]">
      <div className="space-y-4">
        {owed.map((b) => (
          <p key={b.currency} role="status" className="rounded-2xl bg-[#fff4d6] px-4 py-3 text-sm text-warning-ink ring-1 ring-[#f1d58a]">
            You owe {formatMoney(b.owed, b.currency)} from a lost dispute. It comes out of your next sales as they’re paid out.
          </p>
        ))}
        {data.length ? (
          <ul className="space-y-4">
            {data.map((d) => (
              <li key={d.id}>
                <DisputeCard dispute={d} dev={dev} />
              </li>
            ))}
          </ul>
        ) : (
          <Card>
            <EmptyState icon={ShieldCheck} title="No disputes" body="If a buyer’s bank ever disputes a payment, it shows up here and we’ll let you know." />
          </Card>
        )}
      </div>

      <Card className="h-fit p-5">
        <h2 className="text-[15px] font-bold">How disputes work</h2>
        <ol className="mt-3 space-y-3 text-sm text-muted">
          <li>
            <strong className="text-ink">1. The money is set aside.</strong> The disputed amount can’t be withdrawn while the bank looks into it. If the
            sale was already paid out, it comes from your balance, and anything your balance can’t cover is owed from your next sales.
          </li>
          <li>
            <strong className="text-ink">2. You say what happened.</strong> Who bought, what you sent, and how it was delivered. The marketplace sends it
            to the bank.
          </li>
          <li>
            <strong className="text-ink">3. The bank decides.</strong> Won: the money comes back to you. Lost: the buyer is refunded from it.
          </li>
        </ol>
      </Card>
    </div>
  );
}

function DisputeCard({ dispute: d, dev }: { dispute: Dispute; dev: boolean }) {
  const amount = formatMoney(d.amount, d.currency);
  const status =
    d.status === 'won' ? (
      <StatusPill tone="good">Won</StatusPill>
    ) : d.status === 'lost' ? (
      <StatusPill tone="critical">Lost</StatusPill>
    ) : d.response ? (
      <StatusPill tone="pending">With the bank</StatusPill>
    ) : (
      <StatusPill tone="warning">Needs your answer</StatusPill>
    );

  return (
    <Card className="p-5">
      <div className="flex items-start gap-3">
        <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-[#fdeadf] text-[#b4501a]">
          <ShieldAlert className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="tabular text-lg font-bold">{amount}</p>
            {status}
          </div>
          <p className="text-xs text-muted">
            Order {shortId(d.orderId)} · opened {longDate(d.createdAt)}
            {d.reason ? ` · reason given: ${d.reason}` : ''}
          </p>
        </div>
      </div>

      <div className="mt-4 text-sm">
        {d.status === 'open' && !d.response && (
          <div className="space-y-4">
            <p className="text-muted">
              {amount} is set aside until the bank decides.
              {d.dueAt ? (
                <>
                  {' '}
                  Send your side by <strong className="text-ink">{longDate(d.dueAt)}</strong>.
                </>
              ) : null}
            </p>
            <DisputeEvidenceForm dispute={d} />
          </div>
        )}
        {d.status === 'open' && d.response && (
          <p className="text-muted">
            The marketplace {d.response === 'contested' ? 'sent your evidence to the bank' : 'accepted the dispute'}
            {d.respondedAt ? ` on ${longDate(d.respondedAt)}` : ''}. We’ll tell you what the bank decides.
          </p>
        )}
        {d.status === 'won' && (
          <p className="text-muted">The bank decided in your favour{d.resolvedAt ? ` on ${longDate(d.resolvedAt)}` : ''}. The money set aside is yours again.</p>
        )}
        {d.status === 'lost' && (
          <p className="text-muted">
            The bank decided for the buyer{d.resolvedAt ? ` on ${longDate(d.resolvedAt)}` : ''}.{' '}
            {BigInt(d.vendorPart) > 0n
              ? `${formatMoney(d.vendorPart, d.currency)} came out of your earnings${BigInt(d.debt) > 0n ? `, ${formatMoney(d.debt, d.currency)} of it from your next sales` : ''}.`
              : 'The sale won’t be paid out.'}
          </p>
        )}
      </div>

      {dev && d.status === 'open' && (
        <form action={simulateDisputeOutcome} className="mt-4 flex gap-2">
          <input type="hidden" name="disputeId" value={d.id} />
          <button name="outcome" value="won" className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-3 py-1.5 text-[11px] font-bold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100">
            <Check className="size-3" aria-hidden /> Bank sides with you
          </button>
          <button name="outcome" value="lost" className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-[11px] font-bold text-critical-ink ring-1 ring-[#f3c4c4] hover:bg-[#fdf2f2]">
            <X className="size-3" aria-hidden /> Bank sides with the buyer
          </button>
          <span className="self-center text-[10px] text-subtle">demo</span>
        </form>
      )}
    </Card>
  );
}
