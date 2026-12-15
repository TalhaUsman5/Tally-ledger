import { ChevronRight, Download, FileText } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { Card, IconBadge, PageTitle, Segmented, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';
import { dayKey, monthLabel } from '@/lib/dates';

export const metadata: Metadata = { title: 'Statements' };

export default function StatementsPage({ searchParams }: PageProps<'/statements'>) {
  return (
    <>
      <PageTitle title="Statements" subtitle="Every movement in your balance, month by month, ready to print or hand to your accountant." />
      <Suspense fallback={<Skeleton className="h-96 rounded-3xl" />}>
        <Statements searchParams={searchParams} />
      </Suspense>
    </>
  );
}

/** The last 12 months, this one first, as YYYY-MM in Lagos time. */
function recentMonths(today: string): string[] {
  let y = Number(today.slice(0, 4));
  let m = Number(today.slice(5, 7));
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (--m === 0) {
      m = 12;
      y--;
    }
  }
  return out;
}

async function Statements({ searchParams }: { searchParams: PageProps<'/statements'>['searchParams'] }) {
  const sp = await searchParams;
  const { balances } = await me.balances();
  const currencies = balances.length ? balances.map((b) => b.currency) : ['NGN'];
  const ccy = typeof sp.ccy === 'string' && currencies.includes(sp.ccy) ? sp.ccy : currencies.includes('NGN') ? 'NGN' : currencies[0]!;
  const today = dayKey(new Date());
  const from = typeof sp.from === 'string' && sp.from ? sp.from : `${today.slice(0, 7)}-01`;
  const to = typeof sp.to === 'string' && sp.to ? sp.to : today;
  const error = typeof sp.error === 'string' ? sp.error : null;

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.2fr_1fr]">
      <Card className="p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-[15px] font-bold">Monthly statements</h2>
          {currencies.length > 1 && (
            <div className="w-40">
              <Segmented active={ccy} items={currencies.map((c) => ({ label: c, value: c, href: `/statements?ccy=${c}` }))} />
            </div>
          )}
        </div>
        <ul className="divide-y divide-line/70">
          {recentMonths(today).map((month, i) => (
            <li key={month}>
              <Link href={`/statements/${month}?ccy=${ccy}`} className="flex items-center gap-3 py-3 hover:bg-canvas/60">
                <IconBadge icon={FileText} tone="gray" />
                <span className="flex-1 text-sm font-semibold">
                  {monthLabel(month, 'long')}
                  {i === 0 && <span className="ml-2 text-xs font-normal text-subtle">so far</span>}
                </span>
                <span className="text-xs text-subtle">{ccy}</span>
                <ChevronRight className="size-4 text-subtle" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </Card>

      <Card className="h-fit p-5">
        <h2 className="text-[15px] font-bold">Download transactions</h2>
        <p className="mb-4 text-xs text-muted">A CSV file for any dates up to a year apart (Lagos time), with each sale’s commission and VAT.</p>
        {/* A plain GET form: works without JavaScript and downloads straight from the route handler. */}
        <form action="/statements/export" method="get" className="space-y-3">
          <input type="hidden" name="currency" value={ccy} />
          <div className="grid grid-cols-2 gap-3">
            <DateField name="from" label="From" value={from} max={today} />
            <DateField name="to" label="To" value={to} max={today} />
          </div>
          {error && (
            <p role="alert" className="rounded-2xl bg-red-50 p-3 text-xs text-red-800 ring-1 ring-red-200">
              {error}
            </p>
          )}
          <button className="touch-target flex w-full items-center justify-center gap-2 rounded-full bg-brand-800 px-4 py-3 text-sm font-bold text-white hover:bg-brand-900">
            <Download className="size-4" aria-hidden />
            Download CSV ({ccy})
          </button>
        </form>
      </Card>
    </div>
  );
}

function DateField({ name, label, value, max }: { name: string; label: string; value: string; max: string }) {
  return (
    <div>
      <label htmlFor={name} className="text-xs font-semibold text-muted">
        {label}
      </label>
      <input
        id={name}
        name={name}
        type="date"
        required
        defaultValue={value}
        max={max}
        className="mt-1.5 w-full rounded-2xl bg-canvas px-3 py-3 text-sm font-semibold ring-1 ring-line outline-none focus:ring-2 focus:ring-brand-600"
      />
    </div>
  );
}
