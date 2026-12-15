import type { Metadata } from 'next';
import { Suspense } from 'react';
import { EarningsChart, SegmentedBar } from '@/components/charts';
import { Card, PageTitle, Segmented, Skeleton } from '@/components/ui';
import { me, type EarningsMonth } from '@/lib/api';
import { monthLabel } from '@/lib/dates';
import { formatMoney } from '@/lib/money';

export const metadata: Metadata = { title: 'Analytics' };

const RANGES = [
  { label: '3 months', value: '3' },
  { label: '6 months', value: '6' },
  { label: '12 months', value: '12' },
];

export default function AnalyticsPage({ searchParams }: PageProps<'/analytics'>) {
  return (
    <>
      <PageTitle title="Earnings" subtitle="What you sold, what you kept, and where the rest went." />
      <Suspense fallback={<AnalyticsSkeleton />}>
        <Analytics searchParams={searchParams} />
      </Suspense>
    </>
  );
}

function sum(months: EarningsMonth[], key: 'gross' | 'commission' | 'vat' | 'refunds' | 'net'): string {
  return months.reduce((s, m) => s + BigInt(m[key]), 0n).toString();
}

async function Analytics({ searchParams }: { searchParams: PageProps<'/analytics'>['searchParams'] }) {
  const sp = await searchParams;
  const range = typeof sp.range === 'string' && ['3', '6', '12'].includes(sp.range) ? sp.range : '6';
  const { balances } = await me.balances();
  const currencies = balances.length ? balances.map((b) => b.currency) : ['NGN'];
  const ccy = typeof sp.ccy === 'string' && currencies.includes(sp.ccy) ? sp.ccy : currencies.includes('NGN') ? 'NGN' : currencies[0]!;
  const { months } = await me.earnings(ccy, Number(range));
  const orders = months.reduce((s, m) => s + m.orders, 0);
  const gross = sum(months, 'gross');
  const refunds = sum(months, 'refunds');
  const vat = sum(months, 'vat');
  const fees = (BigInt(sum(months, 'commission')) + BigInt(vat)).toString();
  const refundRate = BigInt(gross) > 0n ? (Number(refunds) / Number(gross)) * 100 : 0;
  const href = (r: string, c = ccy) => `/analytics?range=${r}&ccy=${c}`;

  return (
    <div className="space-y-5">
      {/* Filters scope everything below them. */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-full sm:w-80">
          <Segmented active={range} items={RANGES.map((r) => ({ ...r, href: href(r.value) }))} />
        </div>
        {currencies.length > 1 && (
          <div className="w-40">
            <Segmented active={ccy} items={currencies.map((c) => ({ label: c, value: c, href: href(range, c) }))} />
          </div>
        )}
      </div>

      <div className="grid grid-cols-3 gap-3">
        <Stat label="Net earnings" value={formatMoney(sum(months, 'net'), ccy, { compact: true })} />
        <Stat label="Orders" value={orders.toLocaleString('en-NG')} />
        <Stat label="Refund rate" value={`${refundRate.toFixed(1)}%`} />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.6fr_1fr]">
        <Card className="p-5">
          <h2 className="text-[15px] font-bold">Net earnings by month</h2>
          <p className="mb-4 text-xs text-muted">
            After commission, VAT and refunds, by settlement month · {monthLabel(months[0]!.month, 'long')} to {monthLabel(months[months.length - 1]!.month, 'long')}
          </p>
          <EarningsChart months={months} currency={ccy} />
        </Card>

        <Card className="p-5">
          <h2 className="text-[15px] font-bold">Where your sales went</h2>
          <p className="mb-5 text-xs text-muted">
            {formatMoney(gross, ccy)} in sales over {range} months
          </p>
          <SegmentedBar
            currency={ccy}
            parts={[
              { label: 'Paid to you', amount: sum(months, 'net'), color: 'var(--color-series-1)' },
              { label: BigInt(vat) > 0n ? 'Commission and VAT' : 'Marketplace commission', amount: fees, color: 'var(--color-series-2)' },
              { label: 'Refunded to buyers', amount: refunds, color: 'var(--color-series-3)' },
            ]}
          />
          <p className="mt-5 rounded-2xl bg-canvas p-3 text-xs text-muted">
            {BigInt(vat) > 0n && (
              <>
                Commission and VAT includes {formatMoney(vat, ccy)} VAT on the commission, which the marketplace pays to the tax authority.{' '}
              </>
            )}
            Paystack’s card fees are paid by the marketplace, so they never come out of your share.
          </p>
        </Card>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 text-xl font-extrabold tracking-tight sm:text-2xl">{value}</p>
    </Card>
  );
}

function AnalyticsSkeleton() {
  return (
    <div className="space-y-5">
      <Skeleton className="h-10 w-80 rounded-full" />
      <div className="grid grid-cols-3 gap-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-20 rounded-3xl" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.6fr_1fr]">
        <Skeleton className="h-80 rounded-3xl" />
        <Skeleton className="h-80 rounded-3xl" />
      </div>
    </div>
  );
}
