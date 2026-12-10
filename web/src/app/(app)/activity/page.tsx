import { ChevronRight, Receipt } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { ActivityList } from '@/components/activity';
import { Card, EmptyState, PageTitle, Segmented, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';

export const metadata: Metadata = { title: 'Activity' };

export default function ActivityPage({ searchParams }: PageProps<'/activity'>) {
  return (
    <>
      <PageTitle title="Activity" subtitle="Every movement in your wallets, straight from the ledger." />
      <Suspense fallback={<Skeleton className="h-[480px] rounded-3xl" />}>
        <Activity searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Activity({ searchParams }: { searchParams: PageProps<'/activity'>['searchParams'] }) {
  const sp = await searchParams;
  const dir = sp.dir === 'in' || sp.dir === 'out' ? sp.dir : 'all';
  const cursor = typeof sp.cursor === 'string' ? sp.cursor : undefined;
  const page = await me.activity({ direction: dir === 'all' ? undefined : dir, cursor, limit: 30 });

  return (
    <div className="space-y-4">
      <div className="max-w-sm">
        <Segmented
          active={dir}
          items={[
            { label: 'All', value: 'all', href: '/activity' },
            { label: 'Money in', value: 'in', href: '/activity?dir=in' },
            { label: 'Money out', value: 'out', href: '/activity?dir=out' },
          ]}
        />
      </div>
      <Card className="p-5">
        {page.data.length ? (
          <ActivityList items={page.data} />
        ) : (
          <EmptyState icon={Receipt} title="Nothing here yet" body="Try another filter, or simulate a sale from the home screen." />
        )}
        <div className="mt-4 flex justify-between border-t border-line pt-4 text-sm font-semibold">
          {cursor ? (
            <Link href={dir === 'all' ? '/activity' : `/activity?dir=${dir}`} className="touch-target text-brand-700 hover:text-brand-800">
              Back to newest
            </Link>
          ) : (
            <span />
          )}
          {page.nextCursor && (
            <Link
              href={`/activity?${new URLSearchParams({ ...(dir !== 'all' ? { dir } : {}), cursor: page.nextCursor })}`}
              className="touch-target flex items-center gap-1 text-brand-700 hover:text-brand-800"
            >
              Older <ChevronRight className="size-4" aria-hidden />
            </Link>
          )}
        </div>
      </Card>
    </div>
  );
}
