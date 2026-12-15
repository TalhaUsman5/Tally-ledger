import { LogOut } from 'lucide-react';
import { Suspense } from 'react';
import { signOut } from '@/app/actions';
import { BottomTabs, Sidebar } from '@/components/nav';
import { Avatar, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';

export default function AppLayout({ children }: LayoutProps<'/'>) {
  return (
    <div className="flex min-h-dvh">
      <Sidebar
        footer={
          <Suspense fallback={<Skeleton className="h-14" />}>
            <VendorChip />
          </Suspense>
        }
      />
      <main className="min-w-0 flex-1 px-4 pt-6 pb-28 sm:px-6 lg:px-10 lg:pt-10 lg:pb-12 print:p-0">
        <div className="mx-auto max-w-md lg:max-w-5xl print:max-w-none">{children}</div>
      </main>
      <BottomTabs />
    </div>
  );
}

async function VendorChip() {
  const vendor = await me.profile();
  return (
    <div className="flex items-center gap-3 rounded-2xl bg-white p-3 ring-1 ring-line">
      <Avatar name={vendor.name} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-ink">{vendor.name}</p>
        <p className="text-[11px] text-subtle">Vendor account</p>
      </div>
      <form action={signOut}>
        <button className="grid size-8 place-items-center rounded-full text-subtle hover:bg-brand-50 hover:text-ink" aria-label="Sign out">
          <LogOut className="size-4" aria-hidden />
        </button>
      </form>
    </div>
  );
}
