import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { PrintButton } from '@/components/print-button';
import { Skeleton } from '@/components/ui';
import { ApiError, me, type Statement, type StatementLine } from '@/lib/api';
import { longDate, monthLabel, timeOfDay } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';

/** YYYY-MM with a real month; anything else is a 404. */
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function generateMetadata({ params }: PageProps<'/statements/[month]'>): Promise<Metadata> {
  const { month } = await params;
  return { title: MONTH.test(month) ? `Statement · ${monthLabel(month, 'long')}` : 'Statement' };
}

export default function StatementPage({ params, searchParams }: PageProps<'/statements/[month]'>) {
  return (
    <Suspense fallback={<Skeleton className="h-[32rem] rounded-3xl" />}>
      <StatementView params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function StatementView({ params, searchParams }: PageProps<'/statements/[month]'>) {
  const { month } = await params;
  const sp = await searchParams;
  const ccy = typeof sp.ccy === 'string' ? sp.ccy : 'NGN';
  if (!MONTH.test(month)) notFound();
  let s: Statement;
  try {
    s = await me.statement(month, ccy);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 400 || e.status === 404)) notFound();
    throw e;
  }
  const money = (v: string) => formatMoney(v, s.currency);
  const signed = (v: string) => formatMoney(v, s.currency, { sign: true });
  const [y, m] = month.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();

  return (
    <article className="statement space-y-6 text-ink">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href={`/statements?ccy=${s.currency}`} className="touch-target inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700">
          <ArrowLeft className="size-4" aria-hidden /> Statements
        </Link>
        <PrintButton />
      </div>

      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-bold tracking-wide text-muted uppercase">{s.marketplace}</p>
          <h1 className="mt-1 text-2xl font-extrabold tracking-tight">Account statement</h1>
          <p className="mt-1 text-sm text-muted">
            {s.vendor.name} · {s.currency}
          </p>
        </div>
        <div className="text-right text-sm">
          <p className="font-semibold">
            1 to {lastDay} {monthLabel(month, 'long')}
          </p>
          <p className="text-xs text-subtle">Times in Lagos (WAT)</p>
        </div>
      </header>

      <section aria-label="Summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4 print:grid-cols-4">
        <Figure label="Opening balance" value={money(s.opening.total)} />
        <Figure label="Your share of sales" value={signed(s.totals.sales)} />
        <Figure label="Refunds, withdrawals and other" value={signed(String(BigInt(s.totals.refunds) + BigInt(s.totals.withdrawals) + BigInt(s.totals.other)))} />
        <Figure label="Closing balance" value={money(s.closing.total)} strong />
      </section>

      <section aria-label="Sales" className="rounded-2xl bg-canvas p-4 text-sm print:bg-transparent print:ring-1 print:ring-line">
        <h2 className="mb-2 font-bold">Sales this month</h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-4 print:grid-cols-4">
          <Pair label="Buyers paid" value={money(s.totals.gross)} />
          <Pair label="Commission" value={money(s.totals.commission)} />
          <Pair label="VAT on commission" value={money(s.totals.vat)} />
          <Pair label="Your share" value={money(s.totals.sales)} />
        </dl>
      </section>

      <section aria-label="Transactions">
        <h2 className="mb-2 text-[15px] font-bold">Transactions</h2>
        {s.lines.length === 0 ? (
          <p className="text-sm text-subtle">Nothing moved this month.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="tabular w-full min-w-[560px] text-sm">
              <thead className="text-left text-xs text-subtle">
                <tr className="border-b border-line">
                  <th className="py-2 font-semibold">Date</th>
                  <th className="font-semibold">Description</th>
                  <th className="font-semibold">Reference</th>
                  <th className="text-right font-semibold">Amount</th>
                  <th className="text-right font-semibold">Balance</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-line/60 text-muted">
                  <td className="py-2">1 {monthLabel(month)}</td>
                  <td colSpan={3}>Opening balance</td>
                  <td className="text-right">{money(s.opening.total)}</td>
                </tr>
                {s.lines.map((l) => (
                  <Line key={l.journalId} line={l} currency={s.currency} />
                ))}
                <tr className="font-bold">
                  <td className="py-2">
                    {lastDay} {monthLabel(month)}
                  </td>
                  <td colSpan={3}>Closing balance</td>
                  <td className="text-right">{money(s.closing.total)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </section>

      <footer className="border-t border-line pt-4 text-xs text-subtle">
        <p>
          The closing balance is {money(s.closing.available)} available to withdraw plus {money(s.closing.pending)} still in the refund window. Amounts
          come straight from the double-entry ledger: opening balance plus every line equals the closing balance.
        </p>
        <p className="mt-1">Generated {longDate(s.generatedAt)} at {timeOfDay(s.generatedAt)}.</p>
      </footer>
    </article>
  );
}

function Line({ line: l, currency }: { line: StatementLine; currency: string }) {
  const fmt = (v: string) => formatMoney(v, currency);
  const sale = l.gross !== null && l.commission !== null;
  return (
    <tr className="border-b border-line/60 align-top break-inside-avoid">
      <td className="py-2 whitespace-nowrap">
        {new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short' }).format(new Date(l.at))}
        <span className="ml-1 text-xs text-subtle">{timeOfDay(l.at)}</span>
      </td>
      <td className="py-2">
        {l.description}
        {sale && (
          <p className="text-xs text-subtle">
            {fmt(l.gross!)} less {fmt(l.commission!)} commission{l.vat && BigInt(l.vat) > 0n ? ` and ${fmt(l.vat)} VAT` : ''}
          </p>
        )}
      </td>
      <td className="py-2 text-xs text-muted">{l.reference ? `#${shortId(l.reference)}` : ''}</td>
      <td className="py-2 text-right">{BigInt(l.amount) === 0n ? <span className="text-subtle">no change</span> : formatMoney(l.amount, currency, { sign: true })}</td>
      <td className="py-2 text-right">{fmt(l.balance)}</td>
    </tr>
  );
}

function Figure({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-2xl bg-white p-4 ring-1 ring-line">
      <p className="text-xs text-muted">{label}</p>
      <p className={strong ? 'mt-1 text-lg font-extrabold' : 'mt-1 text-lg font-bold'}>{value}</p>
    </div>
  );
}

function Pair({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="font-semibold">{value}</dd>
    </div>
  );
}
